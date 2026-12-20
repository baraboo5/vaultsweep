import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ImmichClient, SCAN_FILTER } from '../src/immich.js';
import { UpstreamError } from '../src/errors.js';
import { readJsonBody, sendJson, startHttpServer } from './helpers.js';

function clientFor(url, overrides = {}) {
  return new ImmichClient({
    immich: {
      apiUrl: `${url}/api`,
      apiKey: 'immich-secret',
      timeoutMs: 5000,
      ...overrides,
    },
  });
}

test('diagnose checks Immich v4, permissions, and owner identity', async (t) => {
  const seen = [];
  const server = await startHttpServer(async (req, res) => {
    seen.push({ method: req.method, path: req.url, key: req.headers['x-api-key'] });
    if (req.url === '/api/server/version') {
      return sendJson(res, 200, { major: 4, minor: 0, patch: 0 });
    }
    if (req.url === '/api/api-keys/me') {
      return sendJson(res, 200, {
        name: 'VaultSweep',
        permissions: ['asset.read', 'asset.view', 'asset.update', 'user.read'],
      });
    }
    if (req.url === '/api/users/me') {
      return sendJson(res, 200, { id: 'owner-1', email: 'private@example.test' });
    }
    return sendJson(res, 404, { message: 'not found' });
  });
  t.after(server.close);

  const report = await clientFor(server.url).diagnose();
  assert.equal(report.ok, true);
  assert.equal(report.version, 'v4.0.0');
  assert.equal(report.ownerId, 'owner-1');
  assert.deepEqual(report.missingPermissions, []);
  assert.deepEqual(report.errors, []);
  assert.ok(seen.every((request) => request.key === 'immich-secret'));
  assert.deepEqual(seen.map((request) => request.path), [
    '/api/server/version',
    '/api/api-keys/me',
    '/api/users/me',
  ]);
});

test('diagnose rejects older Immich versions and reports missing permissions', async (t) => {
  let userLookupCount = 0;
  const server = await startHttpServer(async (req, res) => {
    if (req.url === '/api/server/version') {
      return sendJson(res, 200, { major: 3, minor: 4, patch: 2 });
    }
    if (req.url === '/api/api-keys/me') {
      return sendJson(res, 200, { name: 'Old key', permissions: ['asset.read'] });
    }
    if (req.url === '/api/users/me') {
      userLookupCount += 1;
      return sendJson(res, 200, { id: 'owner-1' });
    }
    return sendJson(res, 404, {});
  });
  t.after(server.close);

  const report = await clientFor(server.url).diagnose();
  assert.equal(report.ok, false);
  assert.equal(report.versionSupported, false);
  assert.deepEqual(report.missingPermissions, ['asset.view', 'asset.update', 'user.read']);
  assert.ok(report.errors.some((message) => message.includes('Immich v4.x is required')));
  assert.ok(report.errors.some((message) => message.includes('asset.update')));
  assert.equal(userLookupCount, 0);
});

test('diagnose maps a rejected API key into an actionable failure', async (t) => {
  const server = await startHttpServer(async (req, res) => {
    if (req.url === '/api/server/version') {
      return sendJson(res, 200, { major: 4, minor: 0, patch: 0 });
    }
    return sendJson(res, 401, { message: 'Invalid API key: immich-secret' });
  });
  t.after(server.close);

  const report = await clientFor(server.url).diagnose();
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((message) => message.includes('rejected the API key')));
  assert.doesNotMatch(report.errors.join(' '), /immich-secret/);
});

test('searchMediaPage sends the v4 filter and clamps results to own eligible images and videos', async (t) => {
  let requestBody;
  let method;
  const baseAsset = {
    type: 'IMAGE',
    ownerId: 'owner-1',
    visibility: 'timeline',
    isOffline: false,
    isTrashed: false,
  };
  const server = await startHttpServer(async (req, res) => {
    method = req.method;
    requestBody = await readJsonBody(req);
    return sendJson(res, 200, {
      assets: {
        count: 8,
        items: [
          { ...baseAsset, id: 'own-1', originalFileName: 'one.jpg', fileCreatedAt: '2026-01-02T00:00:00Z' },
          { ...baseAsset, id: 'own-2', visibility: 'archive', originalFileName: 'two.jpg', fileCreatedAt: '2026-01-01T00:00:00Z' },
          { ...baseAsset, id: 'partner', ownerId: 'other-user', originalFileName: 'partner.jpg' },
          { ...baseAsset, id: 'hidden', visibility: 'hidden', originalFileName: 'hidden.jpg' },
          { ...baseAsset, id: 'video', type: 'VIDEO', originalFileName: 'clip.mp4' },
          { ...baseAsset, id: 'audio', type: 'AUDIO', originalFileName: 'voice.m4a' },
          { ...baseAsset, id: 'offline', isOffline: true, originalFileName: 'offline.jpg' },
          { ...baseAsset, id: 'trashed', isTrashed: true, originalFileName: 'trashed.jpg' },
          { ...baseAsset, id: 'own-3', originalFileName: 'three.jpg', fileCreatedAt: '2025-12-31T00:00:00Z' },
        ],
        nextCursor: 'cursor-2',
      },
    });
  });
  t.after(server.close);

  const page = await clientFor(server.url).searchMediaPage({
    ownerId: 'owner-1',
    cursor: 'cursor-1',
    limit: 50,
  });
  assert.equal(method, 'POST');
  assert.deepEqual(requestBody.filter, SCAN_FILTER);
  assert.equal(requestBody.cursor, 'cursor-1');
  assert.equal(requestBody.size, 50);
  assert.equal(requestBody.withStacked, true);
  assert.equal(requestBody.withExif, false);
  assert.equal(Object.hasOwn(requestBody, 'withDeleted'), false);
  assert.deepEqual(requestBody.orderBy, { field: 'fileCreatedAt', direction: 'desc' });
  assert.deepEqual(page.items.map((item) => item.id), ['own-1', 'own-2', 'video', 'own-3']);
  assert.equal(page.items[2].mediaType, 'VIDEO');
  assert.deepEqual(page.items[0], {
    id: 'own-1',
    filename: 'one.jpg',
    mediaType: 'IMAGE',
    createdAt: '2026-01-02T00:00:00Z',
    ownerId: 'owner-1',
    visibility: 'timeline',
  });
  assert.equal(page.nextCursor, 'cursor-2');
  assert.equal(page.rawCount, 9);
});

test('searchMediaPage rejects malformed search responses', async (t) => {
  const server = await startHttpServer(async (req, res) => sendJson(res, 200, { assets: {} }));
  t.after(server.close);
  await assert.rejects(
    () => clientFor(server.url).searchMediaPage({ ownerId: 'owner-1' }),
    (error) => error instanceof UpstreamError && error.kind === 'protocol' && error.service === 'immich',
  );
});

test('fetchPreview streams image bytes and rejects non-image content', async (t) => {
  const server = await startHttpServer(async (req, res) => {
    if (req.url === '/api/assets/a1/thumbnail?size=preview') {
      res.writeHead(200, { 'content-type': 'image/jpeg; charset=binary' });
      return res.end(Buffer.from([0xff, 0xd8, 0xff]));
    }
    if (req.url === '/api/assets/a2/thumbnail?size=preview') {
      return sendJson(res, 200, { not: 'an image' });
    }
    return sendJson(res, 404, { message: 'Asset not found' });
  });
  t.after(server.close);
  const client = clientFor(server.url);

  const preview = await client.fetchPreview('a1');
  assert.equal(preview.contentType, 'image/jpeg');
  assert.deepEqual([...preview.buffer], [0xff, 0xd8, 0xff]);

  await assert.rejects(
    () => client.fetchPreview('a2'),
    (error) => error instanceof UpstreamError && error.kind === 'protocol',
  );
  await assert.rejects(
    () => client.fetchPreview('missing'),
    (error) => error instanceof UpstreamError && error.kind === 'not_found' && error.retryable === false,
  );
});

test('downloadVideo streams the playback endpoint to a private file and enforces the size limit', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'vaultsweep-download-'));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  const seen = [];
  const server = await startHttpServer(async (req, res) => {
    seen.push({ path: req.url, key: req.headers['x-api-key'], accept: req.headers.accept });
    if (req.url === '/api/assets/video-1/video/playback') {
      res.writeHead(200, { 'content-type': 'video/mp4' });
      return res.end(Buffer.from('fake-video-bytes'));
    }
    if (req.url === '/api/assets/video-2/video/playback') {
      res.writeHead(200, { 'content-type': 'video/mp4' });
      res.write(Buffer.alloc(60, 1));
      return res.end(Buffer.alloc(60, 2));
    }
    return sendJson(res, 404, { message: 'not found' });
  });
  t.after(server.close);
  const client = clientFor(server.url);
  const smallPath = join(directory, 'small.mp4');
  const result = await client.downloadVideo('video-1', smallPath);
  assert.equal(result.bytes, 16);
  assert.equal(readFileSync(smallPath, 'utf8'), 'fake-video-bytes');
  assert.equal(seen[0].path, '/api/assets/video-1/video/playback');
  assert.equal(seen[0].key, 'immich-secret');
  assert.match(seen[0].accept, /video\//);

  const largePath = join(directory, 'large.mp4');
  await assert.rejects(
    () => client.downloadVideo('video-2', largePath, { maxBytes: 100 }),
    (error) => error instanceof UpstreamError && error.kind === 'too_large' && error.retryable === false,
  );
});

test('lockAssets performs only the minimal locked-visibility PATCH', async (t) => {
  let captured;
  const server = await startHttpServer(async (req, res) => {
    captured = {
      method: req.method,
      path: req.url,
      key: req.headers['x-api-key'],
      body: await readJsonBody(req),
    };
    res.writeHead(204);
    res.end();
  });
  t.after(server.close);

  await clientFor(server.url).lockAssets(['asset-1']);
  assert.deepEqual(captured, {
    method: 'PATCH',
    path: '/api/assets',
    key: 'immich-secret',
    body: { ids: ['asset-1'], visibility: 'locked' },
  });
});

test('Immich errors classify retryable failures and redact credentials', async (t) => {
  let status = 500;
  const server = await startHttpServer(async (req, res) => {
    sendJson(res, status, { message: `upstream echoed immich-secret (${status})` });
  });
  t.after(server.close);
  const client = clientFor(server.url);

  await assert.rejects(
    () => client.lockAssets(['asset-1']),
    (error) => {
      assert.ok(error instanceof UpstreamError);
      assert.equal(error.status, 500);
      assert.equal(error.retryable, true);
      assert.doesNotMatch(error.message, /immich-secret/);
      return true;
    },
  );

  status = 403;
  await assert.rejects(
    () => client.lockAssets(['asset-1']),
    (error) => error instanceof UpstreamError && error.kind === 'permission' && error.retryable === false,
  );
});

test('lockAssets validates its input before making a request', async () => {
  let called = false;
  const client = clientFor('http://127.0.0.1:1', {
    apiUrl: 'http://127.0.0.1:1/api',
  });
  client.fetchImpl = async () => {
    called = true;
    throw new Error('should not be called');
  };
  await assert.rejects(() => client.lockAssets([]), /At least one asset ID/);
  assert.equal(called, false);
});
