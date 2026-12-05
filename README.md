# Firestore web SDK: Listen stream restarts in a tight loop when IndexedDB writes fail

Minimal reproduction for a bug in the Firestore web SDK (`@firebase/firestore`,
tested on **4.20.0 / `firebase` 13.4.0**, the latest at the time of writing).

When the SDK fails to persist a watch snapshot because IndexedDB **writes** fail
(for example `QuotaExceededError` once the origin is over its storage quota)
while IndexedDB **reads** still work, `RemoteStore.disableNetworkUntilRecovery()`
takes the network offline and then immediately brings it back:

1. `onWatchStreamChange()` -> `raiseWatchSnapshot()` -> `applyRemoteEvent` fails with `IndexedDbTransactionError`.
2. `disableNetworkUntilRecovery()` adds `OfflineCause.IndexedDbFailed`, disables the network, and enqueues a
   retryable "probe" op: `localStoreGetLastRemoteSnapshotVersion()`, which is a **read**.
3. The read succeeds on the first try, so the cause is removed and `enableNetworkInternal()` runs at once.
   The AsyncQueue backoff (`retryNextOp()`) only kicks in when the op throws, so there is no delay at all.
4. The watch stream is reopened, every target is re-sent with `addTarget`, the server answers, the snapshot
   cannot be persisted, go to 1.

Against the emulator this produces **~110 Listen stream restarts and ~675 `addTarget` requests per second**
from a page with 6 listeners, forever, from a single server-side document change.

## Requirements

- Node.js 20+ (tested with 24.23.0)
- Java 11+ for the Firestore emulator (tested with OpenJDK 21)
- Chromium for Playwright (downloaded by the `postinstall` script; if your npm skips install scripts, run
  `npx playwright install chromium`)
- No Firebase project or credentials: the emulator runs with the `demo-repro` project id

## Run it (automated)

```sh
npm install
npm run repro
```

`npm run repro` starts the Firestore emulator (`firebase emulators:exec`), serves the page with Vite and drives it
with Playwright twice, each time in a fresh Chrome profile:

- **control**: the page loads, one document is changed server-side, Listen traffic is measured for 10 s.
- **writes-fail**: same, but IndexedDB `readwrite` transactions on the Firestore databases fail with
  `QuotaExceededError` (see [How IndexedDB failure is simulated](#how-indexeddb-failure-is-simulated)) before the
  server-side change.

Listen streams and `addTarget` requests are counted from the SDK's own debug log (public `onLog()` hook).

### Expected

Both runs behave alike: after the server-side change no new Listen stream is opened, or the SDK backs off while
IndexedDB is failing.

### Actual (real output)

```
[control] {
  "mode": "control",
  "seconds": 10,
  "listenStreamsOpened": 0,
  "addTargetRequests": 0,
  "indexedDbRetries": 0,
  "streamsPerSecond": 0,
  "addTargetsPerSecond": 0,
  "distinctResumeTokensForFirstTarget": 1,
  "lastResumeTokenForFirstTarget": "(none)",
  "firstRaiseSnapshotFailure": null
}
[writes-fail] {
  "mode": "writes-fail",
  "seconds": 10,
  "listenStreamsOpened": 1125,
  "addTargetRequests": 6750,
  "indexedDbRetries": 1125,
  "streamsPerSecond": 112.5,
  "addTargetsPerSecond": 675,
  "distinctResumeTokensForFirstTarget": 1126,
  "lastResumeTokenForFirstTarget": "CgkI8M69m9q8mAM=",
  "firstRaiseSnapshotFailure": "Firestore (13.4.0): RemoteStore Failed to raise snapshot: {\"code\":\"unavailable\",\"name\":\"IndexedDbTransactionError\"}"
}

Summary (measured over 10s after one server-side write):
┌─────────┬───────────────┬──────────────────┬─────────────┬───────────────────┬─────────────────────────────────────────────────┐
│ (index) │ mode          │ Listen streams/s │ addTarget/s │ IndexedDB retries │ distinct resume tokens (the items query target) │
├─────────┼───────────────┼──────────────────┼─────────────┼───────────────────┼─────────────────────────────────────────────────┤
│ 0       │ 'control'     │ 0                │ 0           │ 0                 │ 1                                               │
│ 1       │ 'writes-fail' │ 112.5            │ 675         │ 1125              │ 1126                                            │
└─────────┴───────────────┴──────────────────┴─────────────┴───────────────────┴─────────────────────────────────────────────────┘
```

Every Listen stream restart is preceded by exactly one `Retrying IndexedDB access` (the recovery probe succeeding).
The rate depends on the machine and on emulator latency (a second run from a fresh clone gave 81.6 streams/s and
490 `addTarget`/s); the control run is always 0.

Note on resume tokens: against the emulator the resume token changes on every cycle, because the emulator mints a
new token per read time and `raiseWatchSnapshot()` updates the in-memory `listenTargets` token before
`applyRemoteEvent` fails. Against production Firestore we observed the opposite signature (every re-sent
`addTarget` carried the **same** `resumeToken`). The loop is the same either way.

## Run it (manual)

```sh
npm install
npm run emulator   # terminal 1
npm run dev        # terminal 2, then open http://localhost:5173
```

1. Wait for the counters to settle (6 targets, 1 Listen stream).
2. Tick **"Make IndexedDB writes fail"**.
3. Click **"Change a document on the server"**.
4. Watch "Listen streams opened (last second)" jump to ~100 and stay there. The Network tab shows the
   `google.firestore.v1.Firestore/Listen/channel` requests. Untick the box and the loop stops.

## How IndexedDB failure is simulated

[`fault-injection.js`](fault-injection.js) wraps `IDBDatabase.prototype.transaction`: while enabled, opening a
`readwrite` transaction on a database whose name starts with `firestore/` throws
`DOMException('...', 'QuotaExceededError')`. Read-only transactions are untouched. The Firestore SDK is not
modified.

This matches what a browser does once an origin is over quota: writes fail with `QuotaExceededError`, reads keep
working. Inside the SDK the error takes the same route as a real quota abort:
`SimpleDbTransaction.open()` wraps it in `IndexedDbTransactionError`, `SimpleDb.runTransaction()` retries it and
rejects with it, and `RemoteStore` handles it as `OfflineCause.IndexedDbFailed`.

We first tried to shrink the quota for real with the Chrome DevTools Protocol
(`Storage.overrideQuotaForOrigin`, the command behind DevTools > Application > Storage > "Simulate custom storage
quota"), but in Chrome 159 (headless shell, `chromium` and `chrome` channels) the override had no visible effect:
`navigator.storage.estimate().quota` stayed at ~10 GB and a 2 MB IndexedDB write still committed. So the repro
injects the failure at the IndexedDB API instead.

## Files

- `index.html`, `main.js`: the page. `persistentLocalCache({ tabManager: persistentSingleTabManager() })`,
  `connectFirestoreEmulator`, one collection listener and five document listeners, plus on-screen counters.
- `fault-injection.js`: makes IndexedDB writes fail on demand.
- `repro.mjs`: the Playwright driver behind `npm run repro`.
- `firebase.json`, `firestore.rules`: emulator config (open rules, demo project only).
