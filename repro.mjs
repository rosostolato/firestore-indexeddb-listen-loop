// Automated reproduction. Run via `npm run repro` (wraps this in
// `firebase emulators:exec --only firestore`).
//
// For each mode (control, writes-fail) it:
//   1. resets the emulator and seeds a few documents,
//   2. opens the page in a fresh Chrome profile and waits for the snapshots,
//   3. (writes-fail mode only) makes IndexedDB readwrite transactions on the
//      Firestore databases fail with QuotaExceededError (fault-injection.js),
//   4. writes one document server-side so the client must persist a new
//      watch snapshot,
//   5. measures Listen stream restarts / addTarget requests for N seconds.
import { createServer } from 'vite';
import { chromium } from 'playwright';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PROJECT = 'demo-repro';
const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
const DOCS = `http://${EMULATOR}/v1/projects/${PROJECT}/databases/(default)/documents`;
const MEASURE_SECONDS = Number(process.env.MEASURE_SECONDS || 10);
const HEADLESS = process.env.HEADED ? false : true;

async function emulatorWrite(path, fields) {
  const res = await fetch(`${DOCS}/${path}`, {
    method: 'PATCH',
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields })
  });
  if (!res.ok) throw new Error(`write ${path}: ${res.status} ${await res.text()}`);
}

async function resetAndSeed() {
  await fetch(
    `http://${EMULATOR}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`,
    { method: 'DELETE' }
  );
  for (let i = 0; i < 20; i++) {
    await emulatorWrite(`items/i${i}`, { n: { integerValue: String(i) } });
  }
  for (let i = 0; i < 5; i++) {
    await emulatorWrite(`docs/d${i}`, { n: { integerValue: String(i) } });
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function run(mode, url) {
  await resetAndSeed();
  const profile = mkdtempSync(join(tmpdir(), 'fs-repro-'));
  const context = await chromium.launchPersistentContext(profile, { headless: HEADLESS });
  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto(url);
  await page.waitForFunction(() => window.__repro?.itemsCount === 20, null, { timeout: 30000 });
  await sleep(2000); // let the initial snapshot settle and persist

  if (mode === 'writes-fail') {
    // See fault-injection.js: readwrite transactions on the firestore/*
    // IndexedDB databases now fail with QuotaExceededError; reads still work.
    await page.evaluate(() => window.setFailIndexedDbWrites(true));
  }

  const before = await page.evaluate(() => ({
    streams: window.__repro.stats.streams,
    addTargets: window.__repro.stats.addTargets,
    retries: window.__repro.stats.retries
  }));

  // One server-side change, so the client has to persist a new watch snapshot.
  await emulatorWrite('items/changed', { at: { stringValue: new Date().toISOString() } });

  await sleep(MEASURE_SECONDS * 1000);

  const after = await page.evaluate(() => ({
    streams: window.__repro.stats.streams,
    addTargets: window.__repro.stats.addTargets,
    retries: window.__repro.stats.retries,
    tokens: [...window.__repro.stats.tokens],
    lastToken: window.__repro.stats.lastToken,
    firstRaiseSnapshotFailure: window.__repro.stats.firstRaiseSnapshotFailure ?? null
  }));
  await context.close();
  rmSync(profile, { recursive: true, force: true });

  const d = k => after[k] - before[k];
  const result = {
    mode,
    seconds: MEASURE_SECONDS,
    listenStreamsOpened: d('streams'),
    addTargetRequests: d('addTargets'),
    indexedDbRetries: d('retries'),
    streamsPerSecond: +(d('streams') / MEASURE_SECONDS).toFixed(1),
    addTargetsPerSecond: +(d('addTargets') / MEASURE_SECONDS).toFixed(1),
    distinctResumeTokensForFirstTarget: after.tokens.length,
    lastResumeTokenForFirstTarget: after.lastToken,
    firstRaiseSnapshotFailure: after.firstRaiseSnapshotFailure?.slice(0, 300) ?? null
  };
  console.log(`[${mode}]`, JSON.stringify(result, null, 2));
  return result;
}

const server = await createServer({ logLevel: 'error', server: { port: 5173, strictPort: true } });
await server.listen();
const url = 'http://localhost:5173/';
try {
  const control = await run('control', url);
  const failing = await run('writes-fail', url);
  console.log('\nSummary (measured over %ds after one server-side write):', MEASURE_SECONDS);
  console.table([control, failing].map(r => ({
    mode: r.mode,
    'Listen streams/s': r.streamsPerSecond,
    'addTarget/s': r.addTargetsPerSecond,
    'IndexedDB retries': r.indexedDbRetries,
    'distinct resume tokens (the items query target)': r.distinctResumeTokensForFirstTarget
  })));
} finally {
  await server.close();
}
