import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/server.js';
import { PROMPT_VERSION } from '../src/constants.js';

const PASSWORD = 'correct-horse-battery';
const SILENT = { info() {}, warn() {}, error() {} };

function envFor(dataDir, overrides = {}) {
  return {
    APP_PASSWORD: PASSWORD,
    IMMICH_URL: 'http://immich.test:2283',
    IMMICH_API_KEY: 'immich-secret',
    IMMICH_TIMEOUT_MS: '5000',
    OPENAI_BASE_URL: 'http://model.test:11434/v1',
    OPENAI_MODEL: 'test-vision-model',
    OPENAI_API_KEY: 'model-secret',
    MODEL_TIMEOUT_MS: '5000',
    DATA_DIR: dataDir,
    ...overrides,
  };
}

async function makeApp(t, envOverrides = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'vaultsweep-server-'));
  const config = loadConfig(envFor(dataDir, envOverrides));
  const db = openDatabase({ dataDir });
  const app = createApp({ config, db, logger: SILENT });
  const address = await app.listen(0, '127.0.0.1');
  t.after(async () => {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
  });
  return { app, config, dataDir, baseUrl: address.url };
}

function cookieFrom(response) {
  const header = response.headers.get('set-cookie');
  return header ? header.split(';')[0] : '';
}

async function login(baseUrl, password = PASSWORD) {
  const response = await fetch(`${baseUrl}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: baseUrl,
    },
    body: new URLSearchParams({ password }),
  });
  return { response, cookie: cookieFrom(response) };
}

async function api(baseUrl, path, { cookie = '', method, body, origin = baseUrl, marker = true } = {}) {
  const headers = { accept: 'application/json' };
  if (cookie) {
    headers.cookie = cookie;
  }
  if (marker) {
    headers['x-vaultsweep-request'] = '1';
  }
  if (origin) {
    headers.origin = origin;
  }
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(`${baseUrl}${path}`, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try {
    json = await response.json();
  } catch {
    json = null;
  }
  return { response, json };
}

function seedReviewItems(app, config) {
  const scan = app.store.createScan();
  app.store.applySearchPage(scan.id, {
    items: [
      {
        id: 'asset-a',
        filename: '<script>alert("x")</script>.jpg',
        createdAt: '2026-01-02T00:00:00.000Z',
        ownerId: 'owner-1',
        visibility: 'timeline',
      },
      {
        id: 'asset-b',
        filename: 'beach-day.jpg',
        createdAt: '2026-01-01T00:00:00.000Z',
        ownerId: 'owner-1',
        visibility: 'timeline',
      },
    ],
    nextCursor: null,
    model: config.openai.model,
    promptVersion: PROMPT_VERSION,
  });
  let claimed = app.store.claimPendingAnalysis();
  app.store.completeAnalysis(claimed.immich_id, {
    verdict: 'flagged',
    confidence: 0.94,
    categories: ['explicit_nudity'],
    reason: 'Visible explicit content.',
    model: config.openai.model,
    promptVersion: PROMPT_VERSION,
  }, { runId: scan.id });
  claimed = app.store.claimPendingAnalysis();
  app.store.completeAnalysis(claimed.immich_id, {
    verdict: 'uncertain',
    confidence: 0.66,
    categories: [],
    reason: 'Image was too blurry to tell.',
    model: config.openai.model,
    promptVersion: PROMPT_VERSION,
  }, { runId: scan.id });
  app.store.completeScanIfIdle(scan.id);
  return scan;
}

test('health is public, app pages require login, and security headers are set', async (t) => {
  const { baseUrl } = await makeApp(t);

  const health = await fetch(`${baseUrl}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, version: '0.1.2' });
  assert.match(health.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(health.headers.get('x-frame-options'), 'DENY');
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(health.headers.get('referrer-policy'), 'same-origin');

  const page = await fetch(`${baseUrl}/`, { redirect: 'manual' });
  assert.equal(page.status, 303);
  assert.equal(page.headers.get('location'), '/login');
  const anonymousApi = await api(baseUrl, '/api/status', { marker: false, origin: '' });
  assert.equal(anonymousApi.response.status, 401);
  assert.equal(anonymousApi.json.error, 'unauthorized');

  const loginPage = await fetch(`${baseUrl}/login`);
  assert.equal(loginPage.status, 200);
  assert.match(await loginPage.text(), /Sign in to your review desk/);
  assert.equal(loginPage.headers.get('cache-control'), 'no-store, max-age=0');
});

test('login sets an HttpOnly SameSite cookie and rejects bad passwords', async (t) => {
  const { baseUrl } = await makeApp(t);

  const bad = await login(baseUrl, 'not the password');
  assert.equal(bad.response.status, 401);
  assert.equal(bad.cookie, '');
  assert.match(await bad.response.text(), /Incorrect password/);

  const good = await login(baseUrl);
  assert.equal(good.response.status, 303);
  assert.equal(good.response.headers.get('location'), '/');
  assert.match(good.cookie, /^vaultsweep_session=/);
  const setCookie = good.response.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Path=\//);

  const noOrigin = await fetch(`${baseUrl}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ password: PASSWORD }),
  });
  assert.equal(noOrigin.status, 403);
});

test('review queue renders escaped assets, blurred thumbnails, and protected previews', async (t) => {
  const { app, config, baseUrl } = await makeApp(t);
  seedReviewItems(app, config);
  const { cookie } = await login(baseUrl);

  const queue = await fetch(`${baseUrl}/queue`, { headers: { cookie } });
  assert.equal(queue.status, 200);
  const html = await queue.text();
  assert.match(html, /Review queue/);
  assert.match(html, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;\.jpg/);
  assert.doesNotMatch(html, /<script>alert\("x"\)<\/script>/);
  assert.match(html, /class="thumb sensitive"/);
  assert.match(html, /data-action="lock"/);
  assert.match(html, /data-action="keep"/);
  assert.match(html, /id="lock-dialog"/);
  assert.match(html, /data-badge="pendingReview">2</);
  assert.doesNotMatch(html, /style=/);

  const overview = await fetch(`${baseUrl}/`, { headers: { cookie } });
  const overviewHtml = await overview.text();
  assert.match(overviewHtml, /Your library, screened locally/);
  assert.match(overviewHtml, /data-stat="pendingReview">2</);
  assert.match(overviewHtml, /data-action="scan-start"/);
  assert.match(overviewHtml, /test-vision-model/);
  assert.doesNotMatch(overviewHtml, /immich-secret|model-secret|correct-horse-battery/);

  app.immich.fetchPreview = async (id) => ({ buffer: Buffer.from([1, 2, 3, 4]), contentType: 'image/png' });
  const preview = await fetch(`${baseUrl}/api/assets/asset-a/thumbnail`, { headers: { cookie } });
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('content-type'), 'image/png');
  assert.match(preview.headers.get('cache-control'), /no-store/);
  assert.deepEqual([...new Uint8Array(await preview.arrayBuffer())], [1, 2, 3, 4]);

  const anonymous = await fetch(`${baseUrl}/api/assets/asset-a/thumbnail`);
  assert.equal(anonymous.status, 401);

  app.immich.fetchPreview = async () => {
    throw new Error('upstream exploded');
  };
  const unavailable = await fetch(`${baseUrl}/api/assets/asset-a/thumbnail`, { headers: { cookie } });
  assert.equal(unavailable.status, 502);
  assert.equal((await unavailable.json()).error, 'preview_unavailable');
});

test('review, keep, return, and scan APIs enforce auth and same-origin markers', async (t) => {
  const { app, config, baseUrl } = await makeApp(t);
  seedReviewItems(app, config);
  const { cookie } = await login(baseUrl);

  const missingMarker = await api(baseUrl, '/api/review/keep', {
    cookie,
    body: { ids: ['asset-b'] },
    marker: false,
  });
  assert.equal(missingMarker.response.status, 403);
  assert.equal(missingMarker.json.error, 'cross_origin_refused');

  const wrongOrigin = await api(baseUrl, '/api/review/keep', {
    cookie,
    body: { ids: ['asset-b'] },
    origin: 'https://evil.example',
  });
  assert.equal(wrongOrigin.response.status, 403);

  const anonymous = await api(baseUrl, '/api/review/keep', {
    body: { ids: ['asset-b'] },
    origin: '',
  });
  assert.equal(anonymous.response.status, 401);

  const removed = await api(baseUrl, '/api/review/lock', { cookie, body: { ids: ['asset-a'] } });
  assert.equal(removed.response.status, 200);
  assert.deepEqual(removed.json, {
    requested: 1,
    queued: 1,
    alreadyQueued: 0,
    alreadyLocked: 0,
    skipped: 0,
  });
  let status = await api(baseUrl, '/api/status', { cookie, origin: '' });
  assert.equal(status.json.counts.lockQueued, 1);
  assert.equal(status.json.currentScan, null);
  assert.equal(status.json.latestScan.state, 'completed');

  // Simulate the worker's confirmed Immich move.
  assert.equal(app.store.nextQueuedLock().immich_id, 'asset-a');
  app.store.markLocked('asset-a');

  const lockedPreview = await fetch(`${baseUrl}/api/assets/asset-a/thumbnail`, { headers: { cookie } });
  assert.equal(lockedPreview.status, 404);

  const activity = await fetch(`${baseUrl}/activity?filter=locked`, { headers: { cookie } });
  const activityHtml = await activity.text();
  assert.match(activityHtml, /Locked/);
  assert.match(activityHtml, /Protected in Immich by its PIN/);

  const kept = await api(baseUrl, '/api/review/keep', { cookie, body: { ids: ['asset-b'] } });
  assert.equal(kept.response.status, 200);
  assert.deepEqual(kept.json, { kept: 1, skipped: 0, requested: 1 });
  status = await api(baseUrl, '/api/status', { cookie, origin: '' });
  assert.equal(status.json.counts.pendingReview, 0);
  assert.equal(status.json.counts.kept, 1);

  const returned = await api(baseUrl, '/api/review/return', { cookie, body: { id: 'asset-b' } });
  assert.equal(returned.response.status, 200);
  assert.equal((await api(baseUrl, '/api/review/return', { cookie, body: { id: 'asset-b' } })).response.status, 409);
  assert.equal((await api(baseUrl, '/api/review/lock', { cookie, body: { ids: [] } })).response.status, 400);
});

test('scan controls validate state transitions', async (t) => {
  const { baseUrl } = await makeApp(t);
  const { cookie } = await login(baseUrl);

  assert.equal((await api(baseUrl, '/api/scan/pause', { cookie, body: {} })).response.status, 409);
  assert.equal((await api(baseUrl, '/api/scan', { cookie, body: { force: 'yes' } })).response.status, 400);
  const started = await api(baseUrl, '/api/scan', { cookie, body: {} });
  assert.equal(started.response.status, 201);
  assert.equal(started.json.scan.state, 'queued');
  assert.equal((await api(baseUrl, '/api/scan', { cookie, body: {} })).response.status, 409);
  const paused = await api(baseUrl, '/api/scan/pause', { cookie, body: {} });
  assert.equal(paused.response.status, 200);
  assert.equal(paused.json.scan.state, 'paused');
  const resumed = await api(baseUrl, '/api/scan/resume', { cookie, body: {} });
  assert.equal(resumed.response.status, 200);
  assert.equal(resumed.json.scan.state, 'queued');
  const cancelled = await api(baseUrl, '/api/scan/cancel', { cookie, body: {} });
  assert.equal(cancelled.response.status, 200);
  assert.equal(cancelled.json.scan.state, 'cancelled');
  assert.equal((await api(baseUrl, '/api/status', { cookie, origin: '' })).json.currentScan, null);
});

test('diagnostics and error recovery endpoints surface actionable results', async (t) => {
  const { app, baseUrl } = await makeApp(t);
  const { cookie } = await login(baseUrl);

  app.immich.diagnose = async () => ({
    ok: true,
    version: 'v4.0.0',
    versionSupported: true,
    apiKeyName: 'VaultSweep',
    permissions: ['asset.read', 'asset.view', 'asset.update', 'user.read'],
    requiredPermissions: ['asset.read', 'asset.view', 'asset.update', 'user.read'],
    missingPermissions: [],
    ownerId: 'owner-1',
    errors: [],
  });
  app.openai.testConnection = async () => ({ ok: true, model: 'test-vision-model', reply: 'OK' });
  const diagnostics = await api(baseUrl, '/api/diagnostics', { cookie, origin: '' });
  assert.equal(diagnostics.response.status, 200);
  assert.equal(diagnostics.json.ok, true);
  assert.equal(diagnostics.json.model.reply, 'OK');
  assert.equal(diagnostics.json.immich.ownerId, 'owner-1');

  app.store.applySearchPage(app.store.createScan().id, {
    items: [{ id: 'failed-asset', filename: 'broken.jpg', createdAt: null, ownerId: 'owner-1', visibility: 'timeline' }],
    nextCursor: null,
    model: 'test-vision-model',
    promptVersion: PROMPT_VERSION,
  });
  const claimed = app.store.claimPendingAnalysis();
  app.store.failAnalysis(claimed.immich_id, {
    error: 'Model returned invalid output.',
    retryable: false,
    maxAttempts: 2,
    runId: app.store.getCurrentScan().id,
  });
  app.store.completeScanIfIdle(app.store.getCurrentScan().id);

  const page = await fetch(`${baseUrl}/activity?filter=needs_attention`, { headers: { cookie } });
  const html = await page.text();
  assert.match(html, /Analysis error/);
  assert.match(html, /Model returned invalid output/);
  assert.match(html, /data-action="retry-analysis"/);

  const retried = await api(baseUrl, '/api/review/retry-analysis', { cookie, body: { id: 'failed-asset' } });
  assert.equal(retried.response.status, 200);
  assert.equal(retried.json.run.phase, 'analyze');
  assert.equal(app.store.getAsset('failed-asset').analysis_status, 'pending');
  assert.equal(
    (await api(baseUrl, '/api/review/retry-analysis', { cookie, body: { id: 'failed-asset' } })).response.status,
    409,
  );

  app.openai.testConnection = async () => {
    throw new Error('Model is down at model-secret');
  };
  const failedDiagnostics = await api(baseUrl, '/api/diagnostics', { cookie, origin: '' });
  assert.equal(failedDiagnostics.json.ok, false);
  assert.doesNotMatch(JSON.stringify(failedDiagnostics.json), /model-secret/);
});

test('logout revokes the session and clears the cookie', async (t) => {
  const { baseUrl } = await makeApp(t);
  const { cookie } = await login(baseUrl);
  const status = await api(baseUrl, '/api/status', { cookie, origin: '' });
  assert.equal(status.response.status, 200);

  const logout = await fetch(`${baseUrl}/logout`, {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie, origin: baseUrl },
  });
  assert.equal(logout.status, 303);
  assert.equal(logout.headers.get('location'), '/login');
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0/);

  const after = await api(baseUrl, '/api/status', { cookie, origin: '' });
  assert.equal(after.response.status, 401);
  const loginAgain = await fetch(`${baseUrl}/login`, { redirect: 'manual', headers: { cookie } });
  assert.equal(loginAgain.status, 200);
});
