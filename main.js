import { setFailIndexedDbWrites } from './fault-injection.js';
import { initializeApp, onLog } from 'firebase/app';
import {
  initializeFirestore,
  connectFirestoreEmulator,
  persistentLocalCache,
  persistentSingleTabManager,
  collection,
  doc,
  onSnapshot,
  setLogLevel
} from 'firebase/firestore';

// ---- Instrumentation: count Listen stream opens / addTarget requests by
// ---- reading the SDK's own debug logs (no SDK internals are touched).
const stats = {
  streams: 0,
  addTargets: 0,
  retries: 0,
  raiseSnapshotFailures: 0,
  tokens: new Set(),
  lastToken: null,
  snapshots: 0
};
const events = []; // [timestamp, kind]
const recentLogs = [];
window.__repro = { stats, events, recentLogs };

// onLog() is the public @firebase/app logging hook.
onLog(
  ({ level, message }) => {
    const now = performance.now();
    recentLogs.push(`${level} ${message.slice(0, 500)}`);
    if (recentLogs.length > 200) recentLogs.shift();
    if (/Creating RPC 'Listen' stream/.test(message)) {
      stats.streams++;
      events.push([now, 'stream']);
    } else if (/RPC 'Listen' stream \S+ sending:/.test(message)) {
      let req;
      try {
        req = JSON.parse(message.slice(message.indexOf('{')));
      } catch {}
      if (req?.addTarget) {
        stats.addTargets++;
        events.push([now, 'addTarget']);
        // Track the resume tokens sent for the first target (the
        // `items` collection query).
        stats.firstTargetId ??= req.addTarget.targetId;
        if (req.addTarget.targetId === stats.firstTargetId) {
          const t = req.addTarget.resumeToken ?? '(none)';
          stats.lastToken = typeof t === 'string' ? t : JSON.stringify(t);
          stats.tokens.add(stats.lastToken);
        }
      }
    } else if (/Retrying IndexedDB access/.test(message)) {
      stats.retries++;
      events.push([now, 'retry']);
    }
    if (/Failed to raise snapshot/.test(message)) {
      stats.firstRaiseSnapshotFailure ??= message;
    }
    if (/Failed to raise snapshot/.test(message)) stats.raiseSnapshotFailures++;
  },
  { level: 'debug' }
);
setLogLevel('debug');

// ---- App setup
const app = initializeApp({ projectId: 'demo-repro', apiKey: 'demo-key' });
const db = initializeFirestore(app, {
  localCache: persistentLocalCache({ tabManager: persistentSingleTabManager() })
});
connectFirestoreEmulator(db, '127.0.0.1', 8080);

// A handful of listeners, like a real app (one target each).
const onErr = e => console.error('listener error', e);
onSnapshot(collection(db, 'items'), s => {
  stats.snapshots++;
  window.__repro.itemsCount = s.size;
}, onErr);
for (let i = 0; i < 5; i++) {
  onSnapshot(doc(db, 'docs', `d${i}`), () => stats.snapshots++, onErr);
}

// ---- Controls
const $ = id => document.getElementById(id);
$('failWrites').addEventListener('change', e => {
  setFailIndexedDbWrites(e.target.checked);
});
$('serverWrite').addEventListener('click', async () => {
  // Server-side write through the emulator REST API (bypasses this client),
  // so the client has to persist a new watch snapshot.
  await fetch(
    'http://127.0.0.1:8080/v1/projects/demo-repro/databases/(default)/documents/items/changed',
    {
      method: 'PATCH',
      headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { at: { stringValue: new Date().toISOString() } } })
    }
  );
});

// ---- On-screen rates (sliding 1 s window)
setInterval(() => {
  const now = performance.now();
  const recent = events.filter(e => now - e[0] <= 1000);
  const count = k => recent.filter(e => e[1] === k).length;
  $('streamsPerSec').textContent = count('stream');
  $('addTargetsPerSec').textContent = count('addTarget');
  $('retriesPerSec').textContent = count('retry');
  $('streams').textContent = stats.streams;
  $('addTargets').textContent = stats.addTargets;
  $('raiseFailures').textContent = stats.raiseSnapshotFailures;
  $('tokens').textContent = stats.tokens.size;
  $('token').textContent = stats.lastToken ?? '-';
}, 250);
