import http from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { APP_VERSION } from './constants.js';
import { ConfigError, loadConfig } from './config.js';
import { openDatabase } from './db.js';
import { Store, StoreError, uniqueIds } from './store.js';
import { AuthService } from './auth.js';
import { ImmichClient } from './immich.js';
import { OpenAIClient } from './model.js';
import { Worker } from './worker.js';
import {
  HttpError,
  assertMutationAllowed,
  clientIp,
  commonSecurityHeaders,
  parseCookies,
  readFormBody,
  readJsonBody,
  send,
  sendHtml,
  sendJson,
  sendRedirect,
  serializeCookie,
} from './http-utils.js';
import {
  activityPage,
  dashboardPage,
  errorPage,
  forbiddenPage,
  loginPage,
  queuePage,
  setupPage,
} from './pages.js';
import { redact } from './util.js';
import { UpstreamError } from './errors.js';

const COOKIE_NAME = 'vaultsweep_session';
const QUEUE_PAGE_SIZE = 24;
const ACTIVITY_PAGE_SIZE = 25;
const STATIC_FILE_DEFINITIONS = {
  '/static/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/static/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/static/favicon.svg': ['favicon.svg', 'image/svg+xml'],
};

function serializeScan(scan) {
  if (!scan) {
    return null;
  }
  return {
    id: scan.id,
    state: scan.state,
    phase: scan.phase,
    force: Boolean(scan.force),
    discovered: scan.discovered,
    analyzed: scan.analyzed,
    flagged: scan.flagged,
    uncertain: scan.uncertain,
    errors: scan.errors,
    error: scan.error,
    createdAt: scan.created_at,
    startedAt: scan.started_at,
    finishedAt: scan.finished_at,
    updatedAt: scan.updated_at,
  };
}

function pageNumber(raw, fallback = 1) {
  const parsed = Number.parseInt(String(raw ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function assetIdFromBody(body) {
  const id = body?.id;
  if (typeof id !== 'string' || id.length === 0 || id.length > 100) {
    throw new HttpError(400, 'A valid asset id is required.', 'invalid_asset_id');
  }
  return id;
}

function safeErrorText(error, config) {
  return redact(
    error instanceof Error ? error.message : String(error ?? 'Unknown error'),
    [config.immich.apiKey, config.openai.apiKey],
  );
}

function formatListenUrl(host, port) {
  const displayHost = host === '0.0.0.0' || host === '::' ? 'localhost' : host;
  const formatted = displayHost.includes(':') && !displayHost.startsWith('[') ? `[${displayHost}]` : displayHost;
  return `http://${formatted}:${port}`;
}

export function createApp({
  config,
  db,
  fetchImpl = globalThis.fetch,
  logger = console,
  now = () => Date.now(),
}) {
  const store = new Store(db, { now });
  store.reconcileOnStartup();
  const auth = new AuthService({ db, config, now });
  auth.syncPasswordFingerprint();
  const immich = new ImmichClient(config, { fetchImpl });
  const openai = new OpenAIClient(config, { fetchImpl });
  const worker = new Worker({ store, immich, model: openai, config, logger, now });
  const staticRoot = new URL('./static/', import.meta.url);
  const staticFiles = new Map(
    Object.entries(STATIC_FILE_DEFINITIONS).map(([route, [filename, contentType]]) => [
      route,
      { body: readFileSync(new URL(filename, staticRoot)), contentType },
    ]),
  );

  function currentSession(req) {
    const cookies = parseCookies(req.headers.cookie);
    return auth.getSession(cookies[COOKIE_NAME]);
  }

  function setSessionCookie(res, token, maxAgeSeconds) {
    res.setHeader(
      'set-cookie',
      serializeCookie(COOKIE_NAME, token, {
        maxAge: maxAgeSeconds,
        path: '/',
        httpOnly: true,
        sameSite: 'Lax',
        secure: config.cookieSecure,
      }),
    );
  }

  function clearSessionCookie(res) {
    res.setHeader(
      'set-cookie',
      serializeCookie(COOKIE_NAME, '', {
        maxAge: 0,
        path: '/',
        httpOnly: true,
        sameSite: 'Lax',
        secure: config.cookieSecure,
      }),
    );
  }

  async function runDiagnostics() {
    const immichResult = await immich.diagnose();
    let modelResult;
    try {
      modelResult = await openai.testConnection();
    } catch (error) {
      modelResult = {
        ok: false,
        model: config.openai.model,
        error: safeErrorText(error, config),
      };
    }
    return {
      ok: Boolean(immichResult.ok && modelResult.ok),
      immich: immichResult,
      model: modelResult,
    };
  }

  async function handleApi(req, res, { method, pathname, url }) {
    if (method === 'GET' && pathname === '/api/status') {
      return sendJson(res, 200, {
        counts: store.getCounts(),
        currentScan: serializeScan(store.getCurrentScan()),
        latestScan: serializeScan(store.getLatestScan()),
      });
    }

    if (method === 'GET' && pathname === '/api/diagnostics') {
      return sendJson(res, 200, await runDiagnostics());
    }

    const thumbnailMatch = pathname.match(/^\/api\/assets\/([A-Za-z0-9_-]+)\/thumbnail$/);
    if (method === 'GET' && thumbnailMatch) {
      const assetId = thumbnailMatch[1];
      const asset = store.getAsset(assetId);
      if (!asset) {
        throw new HttpError(404, 'Asset not found.', 'not_found');
      }
      if (asset.review_status === 'locked') {
        throw new HttpError(404, 'Locked images are not previewed here.', 'not_found');
      }
      let preview;
      try {
        preview = await immich.fetchPreview(assetId);
      } catch (error) {
        if (error instanceof UpstreamError && error.status === 404) {
          throw new HttpError(404, 'Preview not found in Immich.', 'not_found');
        }
        throw new HttpError(502, 'Preview unavailable from Immich.', 'preview_unavailable');
      }
      return send(res, 200, preview.buffer, {
        'content-type': preview.contentType,
        'cache-control': 'private, no-store, max-age=0',
      });
    }

    if (method === 'POST') {
      assertMutationAllowed(req, { trustProxy: config.trustProxy, requireCustomHeader: true });
    }

    if (pathname === '/api/scan') {
      if (method !== 'POST') {
        throw new HttpError(405, 'Use POST to start a scan.', 'method_not_allowed');
      }
      const body = await readJsonBody(req);
      if (body.force !== undefined && typeof body.force !== 'boolean') {
        throw new HttpError(400, 'force must be true or false.', 'invalid_force');
      }
      let scan;
      try {
        scan = store.createScan({ force: body.force === true });
      } catch (error) {
        if (error instanceof StoreError && error.code === 'SCAN_ACTIVE') {
          throw new HttpError(409, error.message, 'scan_active');
        }
        throw error;
      }
      return sendJson(res, 201, { scan: serializeScan(scan), counts: store.getCounts() });
    }

    if (pathname === '/api/scan/pause' || pathname === '/api/scan/resume' || pathname === '/api/scan/cancel') {
      if (method !== 'POST') {
        throw new HttpError(405, 'Use POST for scan controls.', 'method_not_allowed');
      }
      const action = pathname.slice('/api/scan/'.length);
      const scan =
        action === 'pause'
          ? store.pauseScan()
          : action === 'resume'
            ? store.resumeScan()
            : store.cancelScan();
      if (!scan) {
        throw new HttpError(409, `There is no scan that can be ${action === 'resume' ? 'resumed' : `${action}d`}.`, 'invalid_scan_state');
      }
      return sendJson(res, 200, { scan: serializeScan(scan), counts: store.getCounts() });
    }

    if (pathname === '/api/review/keep') {
      if (method !== 'POST') {
        throw new HttpError(405, 'Use POST to keep images.', 'method_not_allowed');
      }
      const body = await readJsonBody(req);
      let ids;
      try {
        ids = uniqueIds(body.ids);
      } catch (error) {
        throw new HttpError(400, error.message, 'invalid_ids');
      }
      return sendJson(res, 200, store.keepAssets(ids));
    }

    if (pathname === '/api/review/lock') {
      if (method !== 'POST') {
        throw new HttpError(405, 'Use POST to queue Locked moves.', 'method_not_allowed');
      }
      const body = await readJsonBody(req);
      let ids;
      try {
        ids = uniqueIds(body.ids);
      } catch (error) {
        throw new HttpError(400, error.message, 'invalid_ids');
      }
      return sendJson(res, 200, store.queueLockAssets(ids));
    }

    if (pathname === '/api/review/return') {
      if (method !== 'POST') {
        throw new HttpError(405, 'Use POST to return a kept image to review.', 'method_not_allowed');
      }
      const body = await readJsonBody(req);
      const id = assetIdFromBody(body);
      if (!store.returnKeptToQueue(id)) {
        throw new HttpError(409, 'Only kept flagged or uncertain images can be returned to review.', 'invalid_review_state');
      }
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/review/retry-analysis') {
      if (method !== 'POST') {
        throw new HttpError(405, 'Use POST to retry analysis.', 'method_not_allowed');
      }
      const body = await readJsonBody(req);
      const id = assetIdFromBody(body);
      const result = store.requeueFailedAnalysis(id);
      if (!result.requeued) {
        throw new HttpError(409, 'Only failed analyses that are still waiting can be retried.', 'invalid_review_state');
      }
      return sendJson(res, 200, { ok: true, run: serializeScan(result.run) });
    }

    throw new HttpError(404, 'API route not found.', 'not_found');
  }

  async function handlePage(req, res, { method, pathname, url }) {
    if (method !== 'GET') {
      throw new HttpError(405, 'Method not allowed for this page.', 'method_not_allowed');
    }
    const counts = store.getCounts();
    if (pathname === '/') {
      return sendHtml(
        res,
        200,
        dashboardPage({
          counts,
          currentScan: store.getCurrentScan(),
          latestScan: store.getLatestScan(),
          config,
        }),
      );
    }
    if (pathname === '/queue') {
      const requestedFilter = url.searchParams.get('filter') ?? 'all';
      const filter = ['all', 'flagged', 'uncertain'].includes(requestedFilter) ? requestedFilter : 'all';
      const verdict = filter === 'all' ? null : filter;
      const total = store.countReviewQueue({ verdict });
      const pages = Math.max(1, Math.ceil(total / QUEUE_PAGE_SIZE));
      const page = Math.min(pageNumber(url.searchParams.get('page'), 1), pages);
      const assets = store.listReviewQueue({
        verdict,
        limit: QUEUE_PAGE_SIZE,
        offset: (page - 1) * QUEUE_PAGE_SIZE,
      });
      return sendHtml(res, 200, queuePage({ assets, counts, filter, page, pages, total }));
    }
    if (pathname === '/activity') {
      const requestedFilter = url.searchParams.get('filter') ?? 'all';
      const filter = ['all', 'locked', 'kept', 'needs_attention'].includes(requestedFilter)
        ? requestedFilter
        : 'all';
      const total = store.countActivity(filter);
      const pages = Math.max(1, Math.ceil(total / ACTIVITY_PAGE_SIZE));
      const page = Math.min(pageNumber(url.searchParams.get('page'), 1), pages);
      const assets = store.listActivity({
        filter,
        limit: ACTIVITY_PAGE_SIZE,
        offset: (page - 1) * ACTIVITY_PAGE_SIZE,
      });
      const tabCounts = {
        all: store.countActivity('all'),
        needs_attention: store.countActivity('needs_attention'),
        locked: store.countActivity('locked'),
        kept: store.countActivity('kept'),
      };
      return sendHtml(
        res,
        200,
        activityPage({ assets, counts, filter, page, pages, total, tabCounts }),
      );
    }
    if (pathname === '/setup') {
      return sendHtml(res, 200, setupPage({ config, counts }));
    }
    throw new HttpError(404, 'That page does not exist.', 'not_found');
  }

  async function route(req, res) {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://vaultsweep.internal');
    const pathname = url.pathname;

    if (method === 'GET' && staticFiles.has(pathname)) {
      const file = staticFiles.get(pathname);
      return send(res, 200, file.body, {
        'content-type': file.contentType,
        'cache-control': 'public, max-age=300',
      });
    }
    if (pathname.startsWith('/static/')) {
      throw new HttpError(404, 'Static file not found.', 'not_found');
    }

    if (pathname === '/healthz') {
      if (method !== 'GET') {
        throw new HttpError(405, 'Use GET for health checks.', 'method_not_allowed');
      }
      try {
        db.prepare('SELECT 1 AS ok').get();
        return sendJson(res, 200, { ok: true, version: APP_VERSION });
      } catch {
        return sendJson(res, 503, { ok: false, version: APP_VERSION });
      }
    }

    if (pathname === '/login') {
      if (method === 'GET') {
        if (currentSession(req)) {
          return sendRedirect(res, '/', 303);
        }
        return sendHtml(res, 200, loginPage());
      }
      if (method === 'POST') {
        assertMutationAllowed(req, {
          trustProxy: config.trustProxy,
          requireCustomHeader: false,
        });
        const form = await readFormBody(req);
        const result = await auth.login(form.get('password') ?? '', {
          ip: clientIp(req, config.trustProxy),
        });
        if (result.ok) {
          setSessionCookie(res, result.token, result.maxAgeSeconds);
          return sendRedirect(res, '/', 303);
        }
        if (result.rateLimited) {
          res.setHeader('retry-after', String(result.retryAfterSeconds));
          return sendHtml(
            res,
            429,
            loginPage({
              error: `Too many sign-in attempts. Try again in ${result.retryAfterSeconds} seconds.`,
            }),
          );
        }
        return sendHtml(res, 401, loginPage({ error: 'Incorrect password. Try again.' }));
      }
      throw new HttpError(405, 'Method not allowed for sign in.', 'method_not_allowed');
    }

    if (pathname === '/logout') {
      if (method !== 'POST') {
        throw new HttpError(405, 'Use POST to sign out.', 'method_not_allowed');
      }
      assertMutationAllowed(req, {
        trustProxy: config.trustProxy,
        requireCustomHeader: false,
      });
      const cookies = parseCookies(req.headers.cookie);
      auth.logout(cookies[COOKIE_NAME]);
      clearSessionCookie(res);
      return sendRedirect(res, '/login', 303);
    }

    const isApi = pathname === '/api' || pathname.startsWith('/api/');
    const session = currentSession(req);
    if (!session) {
      if (isApi) {
        return sendJson(res, 401, { error: 'unauthorized', message: 'Sign in to continue.' });
      }
      return sendRedirect(res, '/login', 303);
    }

    if (isApi) {
      return handleApi(req, res, { method, pathname, url });
    }
    return handlePage(req, res, { method, pathname, url });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://vaultsweep.internal');
    const isApi = url.pathname === '/api' || url.pathname.startsWith('/api/');
    for (const [name, value] of Object.entries(commonSecurityHeaders({ secure: config.cookieSecure }))) {
      res.setHeader(name, value);
    }
    try {
      await route(req, res);
    } catch (error) {
      if (res.headersSent) {
        try {
          res.end();
        } catch {
          // The connection may already be closed.
        }
        return;
      }
      if (error instanceof HttpError) {
        for (const [name, value] of Object.entries(error.headers ?? {})) {
          res.setHeader(name, value);
        }
        if (isApi) {
          return sendJson(res, error.status, { error: error.code, message: error.message });
        }
        if (error.status === 403) {
          return sendHtml(res, 403, forbiddenPage(error.message));
        }
        return sendHtml(
          res,
          error.status,
          errorPage({
            status: error.status,
            title: error.status === 404 ? 'Page not found' : 'Request failed',
            message: error.message,
          }),
        );
      }
      if (error instanceof StoreError) {
        const status = error.code === 'VALIDATION' ? 400 : 409;
        if (isApi) {
          return sendJson(res, status, { error: error.code, message: error.message });
        }
        return sendHtml(res, status, errorPage({ status, title: 'Request failed', message: error.message }));
      }
      const message = safeErrorText(error, config);
      logger.error(`[VaultSweep] Request failed: ${message}`);
      if (isApi) {
        return sendJson(res, 500, {
          error: 'internal_error',
          message: 'An unexpected server error occurred.',
        });
      }
      return sendHtml(
        res,
        500,
        errorPage({
          status: 500,
          title: 'Something went wrong',
          message: 'An unexpected server error occurred. Check the container logs for details.',
        }),
      );
    }
  });

  async function listen(port = config.port, host = config.host) {
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
    const address = server.address();
    const actualPort = typeof address === 'object' && address ? address.port : port;
    return {
      host,
      port: actualPort,
      url: formatListenUrl(host, actualPort),
    };
  }

  async function close() {
    await worker.stop();
    if (server.listening) {
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
    try {
      db.close();
    } catch {
      // Already closed or never opened completely.
    }
  }

  return {
    config,
    db,
    store,
    auth,
    immich,
    openai,
    worker,
    server,
    listen,
    start: () => worker.start(),
    close,
  };
}

async function main() {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(`[VaultSweep] ${error.message}`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }

  let db;
  let app;
  try {
    db = openDatabase({ dataDir: config.dataDir });
    app = createApp({ config, db });
    const address = await app.listen();
    app.start();
    console.log(`[VaultSweep] ${APP_VERSION} listening on ${address.url}`);
    console.log(`[VaultSweep] Immich: ${config.immich.url} · Model: ${config.openai.model}`);
  } catch (error) {
    console.error(`[VaultSweep] Failed to start: ${safeErrorText(error, config)}`);
    if (app) {
      await app.close();
    } else {
      try {
        db?.close();
      } catch {
        // Preserve the startup error.
      }
    }
    process.exitCode = 1;
    return;
  }

  let stopping = false;
  const shutdown = async (signal) => {
    if (stopping) {
      return;
    }
    stopping = true;
    console.log(`[VaultSweep] Received ${signal}; shutting down.`);
    try {
      await app.close();
      process.exitCode = 0;
    } catch (error) {
      console.error(`[VaultSweep] Shutdown failed: ${safeErrorText(error, config)}`);
      process.exitCode = 1;
    }
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

const directEntry =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (directEntry) {
  main().catch((error) => {
    console.error(`[VaultSweep] Fatal startup error: ${error?.message ?? error}`);
    process.exitCode = 1;
  });
}
