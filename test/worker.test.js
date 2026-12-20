import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';
import { Store } from '../src/store.js';
import { Worker } from '../src/worker.js';
import { UpstreamError } from '../src/errors.js';
import { PROMPT_VERSION } from '../src/constants.js';

const SILENT = { info() {}, warn() {}, error() {} };

function baseConfig(overrides = {}) {
  return {
    immich: { apiKey: 'immich-secret' },
    openai: { model: 'vision-test', apiKey: 'model-secret' },
    worker: { pollMs: 10, retryBaseMs: 1000, maxAnalysisAttempts: 2 },
    ...overrides,
  };
}

function setup(t, { configOverrides = {} } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'vaultsweep-worker-'));
  const state = {
    dataDir,
    db: openDatabase({ dataDir }),
    clock: { now: Date.parse('2026-12-19T12:00:00.000Z') },
  };
  state.store = new Store(state.db, { now: () => state.clock.now });
  state.config = baseConfig(configOverrides);
  state.workerFor = (immich, model, extra = {}) =>
    new Worker({
      store: state.store,
      immich,
      model,
      config: state.config,
      logger: SILENT,
      now: () => state.clock.now,
      ...extra,
    });
  t.after(() => {
    try {
      state.db.close();
    } catch {
      // It may already be closed by a restart test.
    }
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
  });
  return state;
}

function item(id, extra = {}) {
  return {
    id,
    filename: `${id}.jpg`,
    mediaType: 'IMAGE',
    createdAt: '2026-01-01T00:00:00.000Z',
    ownerId: 'owner-1',
    visibility: 'timeline',
    ...extra,
  };
}

function verdict(verdict, confidence, reason = 'Test classification.') {
  return {
    verdict,
    confidence,
    categories: verdict === 'safe' ? [] : ['explicit_nudity'],
    reason,
    model: 'vision-test',
    promptVersion: PROMPT_VERSION,
  };
}

function fakeImmich({
  pages = () => ({ items: [], nextCursor: null }),
  previews = {},
  lockImpl,
  videoFiles = {},
} = {}) {
  const calls = { searches: [], previews: [], locks: [], users: 0, videos: [] };
  return {
    calls,
    api: {
      async getCurrentUser() {
        calls.users += 1;
        return { id: 'owner-1' };
      },
      async searchMediaPage(options) {
        calls.searches.push(options.cursor);
        const page = typeof pages === 'function' ? await pages(options, calls.searches.length) : pages;
        return { items: [], nextCursor: null, rawCount: 0, ...(page ?? {}) };
      },
      async fetchPreview(id) {
        calls.previews.push(id);
        if (previews[id] instanceof Error) {
          throw previews[id];
        }
        return { buffer: Buffer.from(previews[id] ?? id), contentType: 'image/jpeg' };
      },
      async downloadVideo(id, destination) {
        calls.videos.push(id);
        const value = videoFiles[id] ?? id;
        writeFileSync(destination, Buffer.from(value));
        return { bytes: Buffer.byteLength(value) };
      },
      async lockAssets(ids) {
        calls.locks.push([...ids]);
        if (lockImpl) {
          await lockImpl(ids, calls);
        }
      },
    },
  };
}

function fakeModel(results = {}) {
  const calls = [];
  return {
    calls,
    results,
    api: {
      async classifyImage({ buffer }) {
        const id = buffer.toString();
        calls.push(id);
        const result = results[id];
        if (result instanceof Error) {
          throw result;
        }
        if (typeof result === 'function') {
          return result(id);
        }
        return result ?? verdict('safe', 0.99);
      },
    },
  };
}

async function drain(worker, { maxSteps = 500 } = {}) {
  let steps = 0;
  while (await worker.runOnce()) {
    steps += 1;
    if (steps >= maxSteps) {
      throw new Error(`worker did not become idle within ${maxSteps} steps`);
    }
  }
  return steps;
}

test('a scan enumerates every page, analyzes images, queues flags, and never locks during scanning', async (t) => {
  const state = setup(t);
  const immich = fakeImmich({
    pages: (options) => {
      if (options.cursor === null) {
        return { items: [item('a'), item('b')], nextCursor: 'page-2' };
      }
      return { items: [item('c')], nextCursor: null };
    },
  });
  const model = fakeModel({
    a: verdict('flagged', 0.95),
    b: verdict('uncertain', 0.72),
    c: verdict('safe', 0.98),
  });
  state.store.reconcileOnStartup();
  const scan = state.store.createScan();
  const worker = state.workerFor(immich.api, model.api);
  await drain(worker);

  const finished = state.store.getScan(scan.id);
  assert.equal(finished.state, 'completed');
  assert.equal(finished.phase, 'done');
  assert.equal(finished.discovered, 3);
  assert.equal(finished.analyzed, 3);
  assert.equal(finished.flagged, 1);
  assert.equal(finished.uncertain, 1);
  assert.equal(finished.errors, 0);
  assert.deepEqual(immich.calls.searches, [null, 'page-2']);
  assert.deepEqual(new Set(immich.calls.previews), new Set(['a', 'b', 'c']));
  assert.deepEqual(immich.calls.locks, []);
  assert.equal(immich.calls.users, 1);
  assert.equal(state.store.getMeta('immich_owner_id'), 'owner-1');

  const queue = state.store.listReviewQueue();
  assert.deepEqual(queue.map((asset) => asset.immich_id), ['a', 'b']);
  assert.equal(queue[0].verdict, 'flagged');
  assert.deepEqual(queue[0].categories, ['explicit_nudity']);
  assert.equal(queue[1].verdict, 'uncertain');
  assert.equal(state.store.getCounts().safe, 1);
  assert.equal(state.store.getCounts().pendingReview, 2);
});

test('videos are downloaded, sampled into frames, classified, and reduced to one review result', async (t) => {
  const state = setup(t, { configOverrides: { video: { frameCount: 3, frameWidth: 960 } } });
  const immich = fakeImmich({
    pages: {
      items: [
        item('vid-1', { filename: 'clip-one.mp4', mediaType: 'VIDEO' }),
        item('vid-2', { filename: 'clip-two.mp4', mediaType: 'VIDEO' }),
        item('img-1'),
      ],
      nextCursor: null,
    },
  });
  const model = fakeModel({
    'vid-1:frame0': verdict('safe', 0.99),
    'vid-1:frame1': { ...verdict('flagged', 0.94, 'Latex hood and harness visible.'), categories: ['fetish_attire', 'bdsm_gear'] },
    'vid-1:frame2': verdict('safe', 0.97),
    'vid-2:frame0': verdict('safe', 0.98),
    'vid-2:frame1': { ...verdict('uncertain', 0.72, 'Possible sex toy in the frame.'), categories: ['sex_toy'] },
    'vid-2:frame2': verdict('safe', 0.99),
    'img-1': verdict('safe', 0.99),
  });
  const frameCalls = [];
  const videoProcessor = {
    async extractFrames(filePath, options) {
      const id = readFileSync(filePath, 'utf8');
      frameCalls.push({ id, options });
      return {
        durationSeconds: 12,
        frames: [0, 3, 6].map((atSeconds, index) => ({
          buffer: Buffer.from(`${id}:frame${index}`),
          contentType: 'image/jpeg',
          atSeconds,
        })),
      };
    },
  };
  state.store.reconcileOnStartup();
  const scan = state.store.createScan();
  const worker = state.workerFor(immich.api, model.api, { videoProcessor });
  await drain(worker);

  assert.equal(state.store.getScan(scan.id).state, 'completed');
  assert.deepEqual(immich.calls.videos, ['vid-1', 'vid-2']);
  assert.deepEqual(immich.calls.previews, ['img-1']);
  assert.deepEqual(frameCalls.map((call) => call.id), ['vid-1', 'vid-2']);
  assert.equal(frameCalls[0].options.count, 3);
  assert.equal(frameCalls[0].options.width, 960);
  assert.equal(state.store.getAsset('vid-1').media_type, 'VIDEO');
  assert.equal(state.store.getAsset('img-1').media_type, 'IMAGE');

  const flagged = state.store.getAsset('vid-1');
  assert.equal(flagged.analysis_status, 'flagged');
  assert.equal(flagged.verdict, 'flagged');
  assert.equal(flagged.confidence, 0.94);
  assert.deepEqual(flagged.categories, ['fetish_attire', 'bdsm_gear']);
  assert.equal(flagged.reason, 'Frame 2/3 at 0:03: Latex hood and harness visible.');

  const uncertain = state.store.getAsset('vid-2');
  assert.equal(uncertain.analysis_status, 'uncertain');
  assert.equal(uncertain.reason, 'Frame 2/3 at 0:03: Possible sex toy in the frame.');
  assert.deepEqual(uncertain.categories, ['sex_toy']);
  assert.equal(state.store.getAsset('img-1').analysis_status, 'safe');
  assert.deepEqual(state.store.listReviewQueue().map((asset) => asset.immich_id), ['vid-1', 'vid-2']);
});

test('review decisions gate the lock queue and lock writes are not duplicated', async (t) => {
  const state = setup(t);
  const immich = fakeImmich({
    pages: { items: [item('a'), item('b'), item('c')], nextCursor: null },
  });
  const model = fakeModel({
    a: verdict('flagged', 0.95),
    b: verdict('uncertain', 0.7),
    c: verdict('safe', 0.99),
  });
  state.store.reconcileOnStartup();
  const scan = state.store.createScan();
  const worker = state.workerFor(immich.api, model.api);
  await drain(worker);
  assert.equal(state.store.getScan(scan.id).state, 'completed');
  assert.deepEqual(immich.calls.locks, []);

  const first = state.store.queueLockAssets(['a', 'c', 'missing']);
  assert.deepEqual(first, {
    requested: 3,
    queued: 1,
    alreadyQueued: 0,
    alreadyLocked: 0,
    skipped: 2,
  });
  const duplicate = state.store.queueLockAssets(['a']);
  assert.deepEqual(duplicate, {
    requested: 1,
    queued: 0,
    alreadyQueued: 1,
    alreadyLocked: 0,
    skipped: 0,
  });
  assert.deepEqual(state.store.keepAssets(['b', 'c']), { kept: 1, skipped: 1, requested: 2 });
  assert.deepEqual(immich.calls.locks, [], 'queueing an approval must not call Immich');

  assert.equal(await worker.runOnce(), true);
  assert.deepEqual(immich.calls.locks, [['a']]);
  assert.equal(state.store.getAsset('a').review_status, 'locked');
  assert.equal(state.store.getAsset('b').review_status, 'kept');
  assert.equal(await worker.runOnce(), false);

  const secondWorker = state.workerFor(immich.api, model.api);
  assert.equal(await secondWorker.runOnce(), false);
  assert.equal(immich.calls.locks.length, 1);

  assert.deepEqual(state.store.queueLockAssets(['a']).alreadyLocked, 1);
  assert.deepEqual(state.store.keepAssets(['a']), { kept: 0, skipped: 1, requested: 1 });
  assert.equal(state.store.returnKeptToQueue('b'), true);
  assert.equal(state.store.returnKeptToQueue('b'), false);
  assert.equal(state.store.getAsset('b').review_status, 'pending');
  assert.equal(state.store.getCounts().kept, 0);
  assert.equal(state.store.getCounts().pendingReview, 1);
  assert.deepEqual(state.store.listActivity({ filter: 'locked' }).map((a) => a.immich_id), ['a']);
});

test('a failed lock is visible, leaves the asset un-locked, and can be retried', async (t) => {
  const state = setup(t);
  let failFirst = true;
  const immich = fakeImmich({
    pages: { items: [item('a')], nextCursor: null },
    async lockImpl() {
      if (failFirst) {
        failFirst = false;
        throw new UpstreamError('immich', 'network', 'Immich is temporarily unavailable.', { retryable: true });
      }
    },
  });
  const model = fakeModel({ a: verdict('flagged', 0.9) });
  state.store.reconcileOnStartup();
  state.store.createScan();
  const worker = state.workerFor(immich.api, model.api);
  await drain(worker);

  state.store.queueLockAssets(['a']);
  assert.equal(await worker.runOnce(), true);
  let asset = state.store.getAsset('a');
  assert.equal(asset.review_status, 'lock_failed');
  assert.match(asset.lock_error, /temporarily unavailable/);
  assert.equal(asset.locked_at, null);
  assert.equal(state.store.getCounts().needsAttention, 1);
  assert.deepEqual(state.store.listActivity({ filter: 'needs_attention' }).map((a) => a.immich_id), ['a']);

  assert.equal(await worker.runOnce(), false);
  assert.equal(immich.calls.locks.length, 1);
  assert.equal(state.store.queueLockAssets(['a']).queued, 1);
  assert.equal(await worker.runOnce(), true);
  asset = state.store.getAsset('a');
  assert.equal(asset.review_status, 'locked');
  assert.match(asset.locked_at, /^2026-/);
  assert.equal(asset.lock_error, null);
  assert.equal(immich.calls.locks.length, 2);
});

test('incremental scans skip completed work, changed policy reanalyzes pending review items, and force skips decisions', async (t) => {
  const state = setup(t);
  let items = [item('a'), item('b')];
  const immich = fakeImmich({ pages: () => ({ items, nextCursor: null }) });
  const model = fakeModel({
    a: verdict('flagged', 0.94),
    b: verdict('uncertain', 0.8),
    c: verdict('safe', 0.98),
  });
  state.store.reconcileOnStartup();
  state.store.createScan();
  const worker = state.workerFor(immich.api, model.api);
  await drain(worker);
  assert.deepEqual(model.calls, ['a', 'b']);
  state.store.keepAssets(['b']);
  assert.equal(state.store.getCounts().kept, 1);

  items = [item('a'), item('b'), item('c')];
  state.store.createScan();
  await drain(worker);
  assert.deepEqual(model.calls, ['a', 'b', 'c']);
  assert.equal(state.store.getCounts().safe, 1);

  state.config.openai.model = 'vision-test-v2';
  state.store.createScan();
  await drain(worker);
  assert.deepEqual(model.calls, ['a', 'b', 'c', 'a', 'c']);
  const countsAfterPolicy = state.store.getCounts();
  assert.equal(countsAfterPolicy.kept, 1);
  assert.equal(countsAfterPolicy.pendingReview, 1);
  assert.equal(countsAfterPolicy.safe, 1);

  state.store.createScan({ force: true });
  await drain(worker);
  assert.deepEqual(model.calls, ['a', 'b', 'c', 'a', 'c', 'a', 'c']);
  assert.equal(state.store.getCounts().kept, 1, 'kept decisions survive force rescan');
});

test('retryable analysis failures defer and retry, then surface as errors rather than safe', async (t) => {
  const state = setup(t);
  let mode = 'fail';
  const immich = fakeImmich({ pages: { items: [item('x')], nextCursor: null } });
  const model = fakeModel({
    x: () => {
      if (mode === 'fail') {
        return Promise.reject(
          new UpstreamError('model', 'network', 'Local model timed out.', { retryable: true }),
        );
      }
      return verdict('flagged', 0.9);
    },
  });
  state.store.reconcileOnStartup();
  const scan = state.store.createScan();
  const worker = state.workerFor(immich.api, model.api);

  await drain(worker);
  let asset = state.store.getAsset('x');
  assert.equal(asset.analysis_status, 'pending');
  assert.equal(asset.analysis_attempts, 1);
  assert.equal(asset.next_attempt_at, new Date(state.clock.now + 1000).toISOString());
  assert.equal(state.store.getScan(scan.id).state, 'running');
  assert.deepEqual(state.store.listReviewQueue(), []);
  assert.equal(immich.calls.locks.length, 0);

  state.clock.now += 1000;
  await drain(worker);
  asset = state.store.getAsset('x');
  assert.equal(asset.analysis_status, 'error');
  assert.equal(asset.analysis_attempts, 2);
  assert.equal(asset.verdict, null);
  assert.match(asset.last_error, /timed out/);
  assert.equal(state.store.getScan(scan.id).state, 'completed');
  assert.equal(state.store.getScan(scan.id).errors, 1);
  assert.equal(state.store.getCounts().analysisErrors, 1);
  assert.equal(state.store.getCounts().safe, 0);

  mode = 'ok';
  const retry = state.store.requeueFailedAnalysis('x');
  assert.equal(retry.requeued, true);
  assert.equal(retry.run.phase, 'analyze');
  await drain(worker);
  assert.equal(state.store.getAsset('x').analysis_status, 'flagged');
  assert.equal(state.store.getScan(retry.run.id).state, 'completed');
});

test('non-retryable analysis failures do not retry', async (t) => {
  const state = setup(t);
  const immich = fakeImmich({ pages: { items: [item('x')], nextCursor: null } });
  const model = fakeModel({
    x: new UpstreamError('model', 'auth', 'Local model rejected the API key.', { retryable: false }),
  });
  state.store.reconcileOnStartup();
  const scan = state.store.createScan();
  const worker = state.workerFor(immich.api, model.api);
  await drain(worker);
  const asset = state.store.getAsset('x');
  assert.equal(asset.analysis_status, 'error');
  assert.equal(asset.analysis_attempts, 1);
  assert.equal(model.calls.length, 1);
  assert.equal(state.store.getScan(scan.id).state, 'completed');
});

test('pause halts new analysis, resume continues, and cancel stops a scan without touching Immich', async (t) => {
  const state = setup(t);
  const immich = fakeImmich({
    pages: (options) => {
      if (options.cursor === null) {
        return { items: [item('a')], nextCursor: 'p2' };
      }
      return { items: [item('b')], nextCursor: null };
    },
  });
  const model = fakeModel({
    a: verdict('safe', 0.95),
    b: verdict('safe', 0.95),
  });
  state.store.reconcileOnStartup();
  state.store.createScan();
  const worker = state.workerFor(immich.api, model.api);
  assert.equal(await worker.runOnce(), true); // enumerate page 1
  assert.equal(await worker.runOnce(), true); // enumerate page 2
  assert.equal(await worker.runOnce(), true); // analyze a
  assert.equal(state.store.pauseScan().state, 'paused');
  assert.equal(await worker.runOnce(), false);
  assert.deepEqual(model.calls, ['a']);
  assert.equal(state.store.resumeScan().state, 'queued');
  await drain(worker);
  assert.deepEqual(model.calls, ['a', 'b']);
  assert.equal(state.store.getLatestScan().state, 'completed');
  assert.equal(immich.calls.locks.length, 0);

  const immich2 = fakeImmich({
    pages: (options) =>
      options.cursor === null
        ? { items: [item('c')], nextCursor: 'more' }
        : { items: [item('d')], nextCursor: null },
  });
  const worker2 = state.workerFor(immich2.api, model.api);
  state.store.createScan();
  assert.equal(await worker2.runOnce(), true);
  assert.equal(state.store.cancelScan().state, 'cancelled');
  assert.equal(await worker2.runOnce(), false);
  assert.deepEqual(immich2.calls.previews, []);
  assert.equal(state.store.getCounts().awaitingAnalysis, 1);
  state.store.createScan();
  await drain(worker2);
  assert.equal(state.store.getLatestScan().state, 'completed');
});

test('enumeration failures stop safely and can be retried; cursor loops are rejected', async (t) => {
  const state = setup(t);
  let failOnce = true;
  const immich = fakeImmich({
    pages: async () => {
      if (failOnce) {
        failOnce = false;
        throw new UpstreamError('immich', 'network', 'Immich is unreachable.', { retryable: true });
      }
      return { items: [item('a')], nextCursor: null };
    },
  });
  const model = fakeModel({ a: verdict('safe', 0.95) });
  state.store.reconcileOnStartup();
  const scan = state.store.createScan();
  const worker = state.workerFor(immich.api, model.api);
  assert.equal(await worker.runOnce(), true);
  assert.equal(state.store.getScan(scan.id).state, 'failed');
  assert.match(state.store.getScan(scan.id).error, /unreachable/);
  assert.equal(await worker.runOnce(), false);
  assert.equal(state.store.resumeScan().state, 'queued');
  await drain(worker);
  assert.equal(state.store.getLatestScan().state, 'completed');

  const loopState = setup(t);
  const looping = fakeImmich({
    pages: (options) =>
      options.cursor === null
        ? { items: [item('x')], nextCursor: 'same' }
        : { items: [], nextCursor: 'same' },
  });
  loopState.store.createScan();
  const loopWorker = loopState.workerFor(looping.api, fakeModel().api);
  assert.equal(await loopWorker.runOnce(), true);
  assert.equal(await loopWorker.runOnce(), true);
  const failed = loopState.store.getLatestScan();
  assert.equal(failed.state, 'failed');
  assert.match(failed.error, /same search cursor/);
  assert.equal(await loopWorker.runOnce(), false);
});

test('restart reconciliation resumes interrupted analysis and queued locks', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'vaultsweep-restart-'));
  const state = { db: null };
  t.after(() => {
    try {
      state.db?.close();
    } catch {
      // Already closed.
    }
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
  });

  let clockNow = Date.parse('2026-12-19T12:00:00.000Z');
  state.db = openDatabase({ dataDir });
  let store = new Store(state.db, { now: () => clockNow });
  const firstImmich = fakeImmich({
    pages: { items: [item('a')], nextCursor: null },
  });
  const model = fakeModel({ a: verdict('flagged', 0.93) });
  const scan = store.createScan();
  store.applySearchPage(scan.id, {
    items: [item('a')],
    nextCursor: null,
    model: 'vision-test',
    promptVersion: PROMPT_VERSION,
  });
  store.markScanRunning(scan.id);
  state.db
    .prepare("UPDATE assets SET analysis_status = 'analyzing', analysis_attempts = 1 WHERE immich_id = 'a'")
    .run();
  state.db.close();
  state.db = null;

  state.db = openDatabase({ dataDir });
  store = new Store(state.db, { now: () => clockNow });
  assert.equal(store.reconcileOnStartup().resetInterruptedAnalyses, 1);
  assert.equal(store.getCurrentScan().state, 'queued');
  assert.equal(store.getAsset('a').analysis_status, 'pending');
  const worker = new Worker({
    store,
    immich: firstImmich.api,
    model: model.api,
    config: baseConfig(),
    logger: SILENT,
    now: () => clockNow,
  });
  await drain(worker);
  assert.equal(store.getAsset('a').analysis_status, 'flagged');
  assert.equal(store.getLatestScan().state, 'completed');
  assert.deepEqual(firstImmich.calls.locks, []);

  // The lock intent is persisted before the process disappears.
  store.queueLockAssets(['a']);
  state.db.close();
  state.db = null;
  state.db = openDatabase({ dataDir });
  store = new Store(state.db, { now: () => clockNow });
  store.reconcileOnStartup();
  assert.equal(store.getAsset('a').review_status, 'lock_queued');
  const secondImmich = fakeImmich();
  const secondWorker = new Worker({
    store,
    immich: secondImmich.api,
    model: model.api,
    config: baseConfig(),
    logger: SILENT,
    now: () => clockNow,
  });
  assert.equal(await secondWorker.runOnce(), true);
  assert.deepEqual(secondImmich.calls.locks, [['a']]);
  assert.equal(store.getAsset('a').review_status, 'locked');
});
