import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/server.js';
import { readJsonBody, sendJson, startHttpServer } from './helpers.js';

const PASSWORD = 'e2e-password-long';
const SILENT = { info() {}, warn() {}, error() {} };
const REQUIRED_PERMISSIONS = ['asset.read', 'asset.view', 'asset.update', 'user.read'];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check, { timeoutMs = 10000, intervalMs = 25, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) {
        return value;
      }
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

function completion(content) {
  return { choices: [{ index: 0, message: { role: 'assistant', content } }] };
}

function makeAsset(id, filename, visibility = 'timeline') {
  return {
    id,
    type: 'IMAGE',
    ownerId: 'owner-1',
    visibility,
    isOffline: false,
    isTrashed: false,
    originalFileName: filename,
    fileCreatedAt: `2026-01-0${id.slice(-1) || '1'}T00:00:00.000Z`,
  };
}

async function startFakeImmich({ initialAssets, failLockOnce = [] }) {
  const state = {
    assets: new Map(initialAssets.map((asset) => [asset.id, { ...asset }])),
    searches: [],
    previews: [],
    lockAttempts: [],
    failLockOnce: new Set(failLockOnce),
  };
  const server = await startHttpServer(async (req, res) => {
    if (req.headers['x-api-key'] !== 'immich-secret') {
      return sendJson(res, 401, { message: 'Invalid API key' });
    }
    const url = new URL(req.url, 'http://fake-immich');
    if (req.method === 'GET' && url.pathname === '/api/server/version') {
      return sendJson(res, 200, { major: 4, minor: 0, patch: 0 });
    }
    if (req.method === 'GET' && url.pathname === '/api/api-keys/me') {
      return sendJson(res, 200, { name: 'VaultSweep E2E', permissions: REQUIRED_PERMISSIONS });
    }
    if (req.method === 'GET' && url.pathname === '/api/users/me') {
      return sendJson(res, 200, { id: 'owner-1', email: 'private@example.test' });
    }
    if (req.method === 'POST' && url.pathname === '/api/search/metadata') {
      const body = await readJsonBody(req);
      state.searches.push(body);
      if (Object.hasOwn(body, 'withDeleted')) {
        return sendJson(res, 400, {
          message: 'Deprecated field withDeleted cannot be combined with filter/orderBy',
        });
      }
      if (
        !body.filter?.type?.in?.includes('IMAGE') ||
        !body.filter?.type?.in?.includes('VIDEO') ||
        !body.filter?.visibility?.notIn?.includes('locked')
      ) {
        return sendJson(res, 400, { message: 'Unexpected search filter' });
      }
      const eligible = [...state.assets.values()].filter(
        (asset) =>
          ['IMAGE', 'VIDEO'].includes(asset.type) &&
          asset.isOffline !== true &&
          asset.isTrashed !== true &&
          ['timeline', 'archive'].includes(asset.visibility) &&
          body.filter.visibility.notIn.includes(asset.visibility) === false,
      );
      const start = body.cursor ? Number.parseInt(body.cursor, 10) : 0;
      const pageSize = 2;
      const page = eligible.slice(start, start + pageSize);
      const next = start + pageSize < eligible.length ? String(start + pageSize) : null;
      return sendJson(res, 200, {
        assets: { count: page.length, items: page, nextPage: null, nextCursor: next },
      });
    }
    const preview = url.pathname.match(/^\/api\/assets\/([^/]+)\/thumbnail$/);
    if (req.method === 'GET' && preview) {
      const asset = state.assets.get(preview[1]);
      if (!asset || asset.visibility === 'locked') {
        return sendJson(res, 403, { message: 'not accessible' });
      }
      state.previews.push(asset.id);
      res.writeHead(200, { 'content-type': 'image/jpeg' });
      return res.end(Buffer.from(`IMG:${asset.id}`));
    }
    if (req.method === 'PATCH' && url.pathname === '/api/assets') {
      const body = await readJsonBody(req);
      state.lockAttempts.push(body);
      const denied = body.ids.find((id) => state.failLockOnce.has(id));
      if (denied) {
        state.failLockOnce.delete(denied);
        return sendJson(res, 500, { message: `Temporary Immich failure for ${denied}` });
      }
      for (const id of body.ids) {
        const asset = state.assets.get(id);
        if (asset) {
          asset.visibility = body.visibility;
        }
      }
      res.writeHead(204);
      return res.end();
    }
    return sendJson(res, 404, { message: 'fake route not found' });
  });
  return { ...server, state };
}

async function startFakeOpenAI({ verdicts }) {
  const state = {
    classified: [],
    textChecks: 0,
    allRequests: 0,
  };
  const server = await startHttpServer(async (req, res) => {
    const url = new URL(req.url, 'http://fake-model');
    if (req.method !== 'POST' || url.pathname !== '/v1/chat/completions') {
      return sendJson(res, 404, { error: { message: 'not found' } });
    }
    if (req.headers.authorization !== 'Bearer model-secret') {
      return sendJson(res, 401, { error: { message: 'bad model key' } });
    }
    const body = await readJsonBody(req);
    state.allRequests += 1;
    let imageUrl = null;
    for (const message of body.messages ?? []) {
      if (!Array.isArray(message.content)) {
        continue;
      }
      for (const part of message.content) {
        if (part?.type === 'image_url') {
          imageUrl = part.image_url?.url ?? null;
        }
      }
    }
    if (!imageUrl) {
      state.textChecks += 1;
      return sendJson(res, 200, completion('OK'));
    }
    const match = imageUrl.match(/^data:image\/jpeg;base64,(.+)$/);
    if (!match) {
      return sendJson(res, 400, { error: { message: 'invalid image payload' } });
    }
    const decoded = Buffer.from(match[1], 'base64').toString('utf8');
    const id = decoded.replace(/^IMG:/, '');
    state.classified.push(id);
    const result = verdicts[id] ?? {
      verdict: 'safe',
      confidence: 0.99,
      categories: [],
      reason: 'Nothing explicit is visible.',
    };
    const modelVerdict = result.verdict === 'flagged' ? 'nsfw' : result.verdict;
    return sendJson(
      res,
      200,
      completion(
        JSON.stringify({
          verdict: modelVerdict,
          confidence: result.confidence,
          categories: result.categories ?? [],
          reason: result.reason ?? 'Model result.',
        }),
      ),
    );
  });
  return { ...server, state };
}

function cookieFrom(response) {
  const header = response.headers.get('set-cookie');
  return header ? header.split(';')[0] : '';
}

async function login(baseUrl) {
  const response = await fetch(`${baseUrl}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: baseUrl,
    },
    body: new URLSearchParams({ password: PASSWORD }),
  });
  assert.equal(response.status, 303);
  return cookieFrom(response);
}

async function request(baseUrl, path, { cookie = '', method, body } = {}) {
  const verb = method ?? (body === undefined ? 'GET' : 'POST');
  const headers = { accept: 'application/json' };
  if (cookie) {
    headers.cookie = cookie;
  }
  if (verb !== 'GET') {
    headers['x-vaultsweep-request'] = '1';
    headers.origin = baseUrl;
  }
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(`${baseUrl}${path}`, {
    method: verb,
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

test('full scan → private review → approved Locked moves → restart → incremental scan → lock retry', async (t) => {
  const fakeImmich = await startFakeImmich({
    initialAssets: [
      makeAsset('e1', 'flagged-one.jpg'),
      makeAsset('e2', 'uncertain-two.jpg'),
      makeAsset('e3', 'safe-three.jpg'),
      makeAsset('e4', 'flagged-four.jpg'),
    ],
  });
  const fakeModel = await startFakeOpenAI({
    verdicts: {
      e1: { verdict: 'flagged', confidence: 0.96, categories: ['explicit_nudity'], reason: 'Explicit content is visible.' },
      e2: { verdict: 'uncertain', confidence: 0.68, categories: [], reason: 'Image is too blurry to tell.' },
      e3: { verdict: 'safe', confidence: 0.99, categories: [], reason: 'Ordinary portrait.' },
      e4: { verdict: 'flagged', confidence: 0.91, categories: ['sexual_act'], reason: 'Explicit scene is visible.' },
      e5: { verdict: 'flagged', confidence: 0.93, categories: ['explicit_nudity'], reason: 'Explicit content is visible.' },
    },
  });
  const dataDir = mkdtempSync(join(tmpdir(), 'vaultsweep-e2e-'));
  const config = loadConfig({
    APP_PASSWORD: PASSWORD,
    IMMICH_URL: fakeImmich.url,
    IMMICH_API_KEY: 'immich-secret',
    IMMICH_TIMEOUT_MS: '5000',
    OPENAI_BASE_URL: `${fakeModel.url}/v1`,
    OPENAI_API_KEY: 'model-secret',
    OPENAI_MODEL: 'e2e-vision-model',
    MODEL_TIMEOUT_MS: '5000',
    DATA_DIR: dataDir,
    WORKER_POLL_MS: '50',
    RETRY_BASE_MS: '40',
    MAX_ANALYSIS_ATTEMPTS: '2',
  });

  const state = { app: null };
  t.after(async () => {
    await state.app?.close();
    await fakeModel.close();
    await fakeImmich.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 8 });
  });

  async function launch() {
    const app = createApp({ config, db: openDatabase({ dataDir }), logger: SILENT });
    const address = await app.listen(0, '127.0.0.1');
    app.start();
    state.app = app;
    return { app, baseUrl: address.url };
  }

  let { app, baseUrl } = await launch();
  const cookie = await login(baseUrl);

  const diagnostics = await request(baseUrl, '/api/diagnostics', { cookie });
  assert.equal(diagnostics.response.status, 200);
  assert.equal(diagnostics.json.ok, true);
  assert.equal(diagnostics.json.model.reply, 'OK');
  assert.equal(diagnostics.json.immich.ownerId, 'owner-1');
  assert.equal(fakeModel.state.textChecks, 1);

  const started = await request(baseUrl, '/api/scan', { cookie, method: 'POST', body: {} });
  assert.equal(started.response.status, 201);
  assert.equal(started.json.scan.state, 'queued');

  await waitFor(async () => {
    const status = await request(baseUrl, '/api/status', { cookie });
    const latest = status.json.latestScan;
    return (
      status.json.counts.awaitingAnalysis === 0 &&
      status.json.currentScan === null &&
      latest?.state === 'completed' &&
      latest.analyzed === 4
    );
  }, { label: 'first scan to complete' });

  let status = (await request(baseUrl, '/api/status', { cookie })).json;
  assert.deepEqual(
    {
      pendingReview: status.counts.pendingReview,
      flaggedPending: status.counts.flaggedPending,
      uncertainPending: status.counts.uncertainPending,
      safe: status.counts.safe,
      locked: status.counts.locked,
      kept: status.counts.kept,
      awaitingAnalysis: status.counts.awaitingAnalysis,
    },
    {
      pendingReview: 3,
      flaggedPending: 2,
      uncertainPending: 1,
      safe: 1,
      locked: 0,
      kept: 0,
      awaitingAnalysis: 0,
    },
  );
  assert.deepEqual(new Set(fakeModel.state.classified), new Set(['e1', 'e2', 'e3', 'e4']));
  assert.deepEqual(fakeImmich.state.lockAttempts, [], 'scanning must not write to Immich');
  assert.equal(fakeImmich.state.searches.length, 2);
  assert.equal(fakeImmich.state.searches[1].cursor, '2');

  const queueBefore = await fetch(`${baseUrl}/queue`, { headers: { cookie } });
  const queueHtml = await queueBefore.text();
  assert.match(queueHtml, /Review queue/);
  assert.match(queueHtml, /flagged-one\.jpg/);
  assert.match(queueHtml, /uncertain-two\.jpg/);
  assert.doesNotMatch(queueHtml, /safe-three\.jpg/);
  assert.match(queueHtml, /explicit_content|explicit content|Explicit content is visible/);
  assert.match(queueHtml, /class="thumb sensitive"/);

  const kept = await request(baseUrl, '/api/review/keep', { cookie, body: { ids: ['e2'] } });
  assert.equal(kept.response.status, 200);
  assert.equal(kept.json.kept, 1);
  assert.deepEqual(fakeImmich.state.lockAttempts, [], 'keeping must not write to Immich');

  const queued = await request(baseUrl, '/api/review/lock', { cookie, body: { ids: ['e1', 'e4'] } });
  assert.equal(queued.response.status, 200);
  assert.equal(queued.json.queued, 2);

  await waitFor(async () => {
    const current = (await request(baseUrl, '/api/status', { cookie })).json;
    return current.counts.locked === 2 && current.counts.lockQueued === 0 && current.currentScan === null;
  }, { label: 'approved assets to be locked' });

  assert.equal(fakeImmich.state.assets.get('e1').visibility, 'locked');
  assert.equal(fakeImmich.state.assets.get('e4').visibility, 'locked');
  assert.equal(fakeImmich.state.assets.get('e2').visibility, 'timeline');
  assert.equal(fakeImmich.state.assets.get('e3').visibility, 'timeline');
  assert.deepEqual(
    fakeImmich.state.lockAttempts.map((body) => body.ids).flat().sort(),
    ['e1', 'e4'],
  );
  assert.ok(fakeImmich.state.lockAttempts.every((body) => body.visibility === 'locked'));

  const lockedThumb = await fetch(`${baseUrl}/api/assets/e1/thumbnail`, { headers: { cookie } });
  assert.equal(lockedThumb.status, 404, 'the app should not keep serving previews of locked assets');
  const activity = await fetch(`${baseUrl}/activity?filter=locked`, { headers: { cookie } });
  const activityHtml = await activity.text();
  assert.match(activityHtml, /flagged-one\.jpg/);
  assert.match(activityHtml, /flagged-four\.jpg/);
  assert.doesNotMatch(activityHtml, /<img[^>]+data-thumb/);

  await app.close();
  state.app = null;
  ({ app, baseUrl } = await launch());

  // Sessions and review history are persisted; the old cookie still works.
  status = (await request(baseUrl, '/api/status', { cookie })).json;
  assert.equal(status.counts.locked, 2);
  assert.equal(status.counts.kept, 1);
  assert.equal(status.counts.pendingReview, 0);
  assert.equal(status.counts.awaitingAnalysis, 0);

  // A new flagged image arrives. An incremental scan reanalyzes only it.
  fakeImmich.state.assets.set('e5', makeAsset('e5', 'new-five.jpg'));
  const secondStart = await request(baseUrl, '/api/scan', { cookie, method: 'POST', body: {} });
  assert.equal(secondStart.response.status, 201);
  const firstScanId = status.latestScan.id;
  await waitFor(async () => {
    const current = (await request(baseUrl, '/api/status', { cookie })).json;
    return (
      current.latestScan?.id > firstScanId &&
      current.latestScan.state === 'completed' &&
      current.counts.awaitingAnalysis === 0
    );
  }, { label: 'incremental scan to complete' });
  assert.equal(fakeModel.state.classified.filter((id) => id === 'e5').length, 1);
  assert.equal(fakeModel.state.classified.length, 5, 'incremental scan must not reanalyze completed work');
  status = (await request(baseUrl, '/api/status', { cookie })).json;
  assert.equal(status.counts.pendingReview, 1);
  assert.equal(status.counts.locked, 2);
  assert.equal(status.counts.kept, 1);

  // A transient Immich failure is visible and a user retry completes the move.
  fakeImmich.state.failLockOnce.add('e5');
  const firstLock = await request(baseUrl, '/api/review/lock', { cookie, body: { ids: ['e5'] } });
  assert.equal(firstLock.response.status, 200);
  assert.equal(firstLock.json.queued, 1);
  await waitFor(async () => {
    const current = (await request(baseUrl, '/api/status', { cookie })).json;
    return current.counts.lockFailed === 1 && current.counts.lockQueued === 0;
  }, { label: 'failed Locked move to surface' });
  const failedActivity = await fetch(`${baseUrl}/activity?filter=needs_attention`, { headers: { cookie } });
  const failedHtml = await failedActivity.text();
  assert.match(failedHtml, /Move failed/);
  assert.match(failedHtml, /Temporary Immich failure for e5/);
  assert.match(failedHtml, /data-action="retry-lock"/);

  const retry = await request(baseUrl, '/api/review/lock', { cookie, body: { ids: ['e5'] } });
  assert.equal(retry.response.status, 200);
  assert.equal(retry.json.queued, 1);
  await waitFor(async () => {
    const current = (await request(baseUrl, '/api/status', { cookie })).json;
    return (
      current.counts.locked === 3 &&
      current.counts.lockQueued === 0 &&
      current.counts.needsAttention === 0
    );
  }, { label: 'retried Locked move to complete' });

  assert.equal(fakeImmich.state.assets.get('e5').visibility, 'locked');
  const allAttempts = fakeImmich.state.lockAttempts.flatMap((body) => body.ids);
  assert.deepEqual([...new Set(allAttempts)].sort(), ['e1', 'e4', 'e5']);
  assert.equal(allAttempts.length, 4, 'e5 is attempted once failed and once successfully; e1/e4 once each');
  assert.equal(fakeImmich.state.assets.get('e2').visibility, 'timeline');
  assert.equal(fakeImmich.state.assets.get('e3').visibility, 'timeline');

  const finalStatus = (await request(baseUrl, '/api/status', { cookie })).json;
  assert.deepEqual(
    {
      pendingReview: finalStatus.counts.pendingReview,
      awaitingAnalysis: finalStatus.counts.awaitingAnalysis,
      locked: finalStatus.counts.locked,
      kept: finalStatus.counts.kept,
      safe: finalStatus.counts.safe,
      needsAttention: finalStatus.counts.needsAttention,
    },
    { pendingReview: 0, awaitingAnalysis: 0, locked: 3, kept: 1, safe: 1, needsAttention: 0 },
  );

  await app.close();
  state.app = null;
  const persistedFiles = readdirSync(dataDir).sort();
  assert.ok(persistedFiles.includes('vaultsweep.db'));
  assert.ok(
    persistedFiles.every((name) => ['vaultsweep.db', 'vaultsweep.db-wal', 'vaultsweep.db-shm'].includes(name)),
    `unexpected non-database files persisted: ${persistedFiles.join(', ')}`,
  );
});
