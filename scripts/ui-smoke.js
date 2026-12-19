/**
 * Optional developer smoke test for the review UI.
 *
 * Requires Microsoft Edge or Google Chrome installed locally. It starts the real
 * server with seeded demo data and stubbed previews/diagnostics, drives a
 * headless browser over the DevTools protocol, and writes screenshots under
 * docs/screenshots/. No real Immich or model endpoint is contacted.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/server.js';
import { PROMPT_VERSION } from '../src/constants.js';

const PASSWORD = 'ui-smoke-password';
const SILENT = { info() {}, warn() {}, error() {} };

function findBrowser() {
  if (process.env.BROWSER_PATH && existsSync(process.env.BROWSER_PATH)) {
    return process.env.BROWSER_PATH;
  }
  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/microsoft-edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

function demoPreview(index) {
  const palettes = [
    ['#1f4b56', '#0b1e2d', '#f4c56a'],
    ['#473b63', '#18233f', '#f2a9a0'],
    ['#224c39', '#0c201e', '#9ed9a5'],
    ['#5b3a2e', '#241416', '#f0b97a'],
    ['#2a4867', '#121a2f', '#9bc7ef'],
  ];
  const [mid, dark, glow] = palettes[index % palettes.length];
  const sunX = 760 + (index % 3) * 70;
  const hillShift = index * 35;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 900">
    <defs>
      <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="${dark}"/><stop offset="0.62" stop-color="${mid}"/>
      </linearGradient>
      <linearGradient id="water" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="${mid}"/><stop offset="1" stop-color="${dark}"/>
      </linearGradient>
    </defs>
    <rect width="1200" height="900" fill="url(#sky)"/>
    <circle cx="${sunX}" cy="255" r="92" fill="${glow}" opacity="0.8"/>
    <path d="M0 590 Q ${240 + hillShift} 420 540 560 T1200 500 L1200 900 L0 900 Z" fill="${dark}" opacity="0.9"/>
    <path d="M0 690 Q 280 ${560 + hillShift} 660 680 T1200 620 L1200 900 L0 900 Z" fill="url(#water)"/>
    <g opacity="0.28" fill="none" stroke="${glow}" stroke-width="3">
      <path d="M80 760 Q 260 720 ${470 + hillShift} 760 T 900 748 T 1140 766"/>
      <path d="M160 812 Q 340 778 ${560 + hillShift} 814 T 1010 806"/>
    </g>
    <g fill="${glow}" opacity="0.55">
      <circle cx="170" cy="150" r="5"/><circle cx="332" cy="98" r="3"/><circle cx="470" cy="191" r="4"/>
      <circle cx="960" cy="112" r="3"/><circle cx="1070" cy="200" r="4"/><circle cx="610" cy="90" r="2.5"/>
    </g>
  </svg>`;
}

function seedDemoData(app, config) {
  const assets = [
    ['demo-1', 'IMG_1042.HEIC', '2026-11-02T18:42:00.000Z'],
    ['demo-2', 'lake_trip.jpg', '2026-10-19T13:10:00.000Z'],
    ['demo-3', 'studio_portrait.jpg', '2026-09-08T10:27:00.000Z'],
    ['demo-4', 'family_dinner.jpg', '2026-08-23T19:02:00.000Z'],
    ['demo-5', 'screenshot_2026.png', '2026-07-11T22:05:00.000Z'],
    ['demo-6', 'old_export_001.jpg', '2026-06-14T16:20:00.000Z'],
    ['demo-7', 'birthday_party.jpg', '2026-05-03T20:15:00.000Z'],
    ['demo-8', 'corrupt_preview.heic', '2026-04-22T08:40:00.000Z'],
  ];
  const verdicts = {
    'demo-1': { verdict: 'flagged', confidence: 0.96, categories: ['explicit_nudity'], reason: 'Explicit sexual content is visible.' },
    'demo-2': { verdict: 'uncertain', confidence: 0.64, categories: [], reason: 'The image is very blurry and partly obscured.' },
    'demo-3': { verdict: 'safe', confidence: 0.99, categories: [], reason: 'Ordinary portrait; nothing explicit is visible.' },
    'demo-4': { verdict: 'flagged', confidence: 0.88, categories: ['sexual_act'], reason: 'Visible sexual activity.' },
    'demo-5': { verdict: 'uncertain', confidence: 0.58, categories: ['suggestive'], reason: 'Ambiguous framing; a person should review it.' },
    'demo-6': { verdict: 'flagged', confidence: 0.92, categories: ['explicit_nudity'], reason: 'Explicit content is visible.' },
    'demo-7': { verdict: 'flagged', confidence: 0.87, categories: ['explicit_nudity'], reason: 'Explicit content is visible.' },
  };
  const scan = app.store.createScan();
  app.store.applySearchPage(scan.id, {
    items: assets.map(([id, filename, createdAt]) => ({
      id,
      filename,
      createdAt,
      ownerId: 'demo-owner',
      visibility: 'timeline',
    })),
    nextCursor: null,
    model: config.openai.model,
    promptVersion: PROMPT_VERSION,
  });
  for (let index = 0; index < assets.length; index += 1) {
    const claimed = app.store.claimPendingAnalysis();
    const result = verdicts[claimed.immich_id];
    if (!result) {
      app.store.failAnalysis(claimed.immich_id, {
        runId: scan.id,
        error: 'Local model returned invalid JSON after 2 attempts.',
        retryable: false,
        maxAttempts: 2,
      });
      continue;
    }
    app.store.completeAnalysis(claimed.immich_id, {
      ...result,
      model: config.openai.model,
      promptVersion: PROMPT_VERSION,
    }, { runId: scan.id });
  }
  app.store.queueLockAssets(['demo-6']);
  app.store.markLocked('demo-6');
  app.store.queueLockAssets(['demo-7']);
  app.store.markLockFailed('demo-7', 'Immich timed out while confirming the move.');
  app.store.completeScanIfIdle(scan.id);
  const preview = (index) => Buffer.from(demoPreview(index), 'utf8');
  app.immich.fetchPreview = async (assetId) => {
    const index = assets.findIndex(([id]) => id === assetId);
    return {
      buffer: preview(Math.max(0, index)),
      contentType: 'image/svg+xml',
    };
  };
  app.immich.diagnose = async () => ({
    ok: true,
    version: 'v4.0.0',
    versionSupported: true,
    apiKeyName: 'VaultSweep (demo stub)',
    permissions: ['asset.read', 'asset.view', 'asset.update', 'user.read'],
    requiredPermissions: ['asset.read', 'asset.view', 'asset.update', 'user.read'],
    missingPermissions: [],
    ownerId: 'demo-owner',
    errors: [],
  });
  app.openai.testConnection = async () => ({
    ok: true,
    model: config.openai.model,
    reply: 'OK',
  });
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.waiters = [];
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) {
          return;
        }
        this.pending.delete(message.id);
        if (message.error) {
          pending.reject(new Error(message.error.message ?? 'CDP error'));
        } else {
          pending.resolve(message.result ?? {});
        }
        return;
      }
      for (const waiter of [...this.waiters]) {
        if (waiter.method === message.method) {
          this.waiters = this.waiters.filter((candidate) => candidate !== waiter);
          waiter.resolve(message.params ?? {});
          break;
        }
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 15000);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  waitEvent(method, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const waiter = {
        method,
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((candidate) => candidate !== waiter);
        reject(new Error(`Timed out waiting for browser event ${method}`));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }
}

async function openWebSocket(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WebSocket open timed out')), 10000);
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('WebSocket connection failed'));
    }, { once: true });
  });
  return ws;
}

async function run() {
  const browserPath = findBrowser();
  assert.ok(browserPath, 'No Edge/Chrome browser found. Set BROWSER_PATH to run the UI smoke test.');
  const root = resolve(import.meta.dirname, '..');
  const screenshotsDir = join(root, 'docs', 'screenshots');
  mkdirSync(screenshotsDir, { recursive: true });

  const dataDir = mkdtempSync(join(tmpdir(), 'vaultsweep-ui-data-'));
  const browserProfile = mkdtempSync(join(tmpdir(), 'vaultsweep-ui-browser-'));
  const config = loadConfig({
    APP_PASSWORD: PASSWORD,
    IMMICH_URL: 'http://immich.demo.invalid:2283',
    IMMICH_API_KEY: 'demo-immich-key',
    OPENAI_BASE_URL: 'http://model.demo.invalid:11434/v1',
    OPENAI_MODEL: 'demo-vision-model',
    DATA_DIR: dataDir,
  });
  const app = createApp({ config, db: openDatabase({ dataDir }), logger: SILENT });
  seedDemoData(app, config);
  const address = await app.listen(0, '127.0.0.1');
  const baseUrl = address.url;
  let browser = null;
  let cdp = null;
  let browserCdp = null;
  try {
    browser = spawn(
      browserPath,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--disable-background-networking',
        '--hide-scrollbars',
        '--remote-debugging-port=0',
        '--remote-allow-origins=*',
        `--user-data-dir=${browserProfile}`,
        '--window-size=1440,1050',
        'about:blank',
      ],
      { stdio: 'ignore', windowsHide: true },
    );
    const portFile = join(browserProfile, 'DevToolsActivePort');
    let port = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (existsSync(portFile)) {
        const firstLine = readFileSync(portFile, 'utf8').split(/\r?\n/)[0];
        if (/^\d+$/.test(firstLine)) {
          port = Number(firstLine);
          break;
        }
      }
      await delay(100);
    }
    assert.ok(port, 'headless browser did not expose a DevTools port');
    let target = null;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((response) => response.json());
      target = targets.find((candidate) => candidate.type === 'page');
      if (target?.webSocketDebuggerUrl) {
        break;
      }
      await delay(100);
    }
    assert.ok(target?.webSocketDebuggerUrl, 'no page target found in headless browser');
    const versionInfo = await fetch(`http://127.0.0.1:${port}/json/version`).then((response) => response.json());
    cdp = new Cdp(await openWebSocket(target.webSocketDebuggerUrl));
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 1050,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const evaluate = async (expression) => {
      const result = await cdp.send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.text ?? 'browser evaluation failed');
      }
      return result.result?.value;
    };
    const navigate = async (path) => {
      const loaded = cdp.waitEvent('Page.loadEventFired');
      await cdp.send('Page.navigate', { url: `${baseUrl}${path}` });
      await loaded;
      await delay(250);
    };
    const screenshot = async (filename) => {
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
      writeFileSync(join(screenshotsDir, filename), Buffer.from(data, 'base64'));
      console.log(`wrote docs/screenshots/${filename}`);
    };
    const waitExpression = async (expression, timeoutMs = 10000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await evaluate(expression)) {
          return true;
        }
        await delay(100);
      }
      throw new Error(`Browser condition timed out: ${expression}`);
    };

    await navigate('/login');
    await evaluate(`(() => {
      const input = document.querySelector('#password');
      input.value = ${JSON.stringify(PASSWORD)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return input.value.length;
    })()`);
    const loginLoaded = cdp.waitEvent('Page.loadEventFired');
    const loginRequestEvent = cdp.waitEvent('Network.requestWillBeSent');
    await evaluate("document.querySelector('.stack-form button[type=submit]').click()");
    const loginRequest = (await loginRequestEvent).request;
    await loginLoaded;
    await delay(250);
    const pathAfterLogin = await evaluate('location.pathname');
    if (pathAfterLogin === '/login') {
      const bodyText = await evaluate('document.body.innerText');
      throw new Error(
        `Browser login failed: ${String(bodyText).slice(0, 300)}\nPOST headers: origin=${loginRequest.headers.origin ?? loginRequest.headers.Origin ?? '(none)'} referer=${loginRequest.headers.referer ?? loginRequest.headers.Referer ?? '(none)'} host=${loginRequest.headers.host ?? loginRequest.headers.Host ?? '(none)'}`,
      );
    }
    console.log(`Browser login form succeeded at ${pathAfterLogin}`);

    await navigate('/queue');
    assert.equal(await evaluate("document.querySelectorAll('.review-card').length"), 4);
    assert.match(await evaluate("getComputedStyle(document.querySelector('.thumb.sensitive')).filter"), /blur/);
    assert.equal(await evaluate("document.querySelector('#reveal-toggle').getAttribute('aria-pressed')"), 'false');
    assert.equal(await evaluate("document.querySelector('#bulk-lock').disabled"), true);
    await screenshot('queue-blurred.png');

    await evaluate("document.querySelector('#reveal-toggle').click()");
    assert.equal(await evaluate("document.querySelector('#review-grid').classList.contains('is-revealed')"), true);
    assert.equal(await evaluate("document.querySelector('#reveal-toggle').getAttribute('aria-pressed')"), 'true');
    await delay(450);
    assert.equal(await evaluate("getComputedStyle(document.querySelector('.thumb.sensitive')).filter"), 'none');
    await evaluate("(() => { const cb = document.querySelector('[data-select-asset]'); cb.checked = true; cb.dispatchEvent(new Event('change', { bubbles: true })); })()");
    assert.equal(await evaluate("document.querySelector('#bulk-lock').disabled"), false);
    assert.equal(await evaluate("document.querySelector('#selection-count').textContent"), '1 selected');
    await screenshot('queue-revealed.png');

    await evaluate("document.querySelector('[data-action=\"lock\"]').click()");
    await waitExpression("document.querySelector('#lock-dialog').open === true");
    await screenshot('lock-dialog.png');
    await evaluate("document.querySelector('#lock-cancel').click()");
    assert.equal(await evaluate("document.querySelector('#lock-dialog').open"), false);

    const cardsBeforeKeep = await evaluate("document.querySelectorAll('.review-card').length");
    const keptLoad = cdp.waitEvent('Page.loadEventFired');
    await evaluate("document.querySelector('[data-action=\"keep\"]').click()");
    await keptLoad;
    await delay(250);
    const cardsAfterKeep = await evaluate("document.querySelectorAll('.review-card').length");
    assert.equal(cardsAfterKeep, cardsBeforeKeep - 1, 'Keep should remove the card after reload');

    await navigate('/activity?filter=all');
    assert.equal(await evaluate("document.querySelectorAll('.activity-row').length >= 3"), true);
    await screenshot('activity.png');

    await navigate('/');
    assert.equal(await evaluate("document.querySelector('[data-stat=\"pendingReview\"]').textContent"), '3');
    await screenshot('overview.png');

    await navigate('/setup');
    await evaluate("document.querySelector('[data-action=\"diagnostics\"]').click()");
    await waitExpression("document.querySelectorAll('.diagnostic-card').length === 2");
    await screenshot('setup.png');

    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await navigate('/queue');
    assert.equal(await evaluate("document.querySelectorAll('.review-card').length"), 3);
    assert.equal(await evaluate('document.documentElement.scrollWidth <= window.innerWidth + 1'), true);
    await screenshot('queue-mobile.png');

    console.log('UI smoke test passed: browser password login, blur/reveal, selection, lock dialog, keep action, diagnostics, and mobile reflow.');

    // Graceful browser shutdown.
    if (versionInfo.webSocketDebuggerUrl) {
      try {
        browserCdp = new Cdp(await openWebSocket(versionInfo.webSocketDebuggerUrl));
        await browserCdp.send('Browser.close');
      } catch {
        // The fallback process kill below handles any remaining browser.
      }
    }
    cdp.ws.close();
    browserCdp?.ws.close();
  } finally {
    if (browser && browser.exitCode === null) {
      browser.kill();
    }
    await app.close();
    await delay(200);
    try {
      rmSync(browserProfile, { recursive: true, force: true, maxRetries: 10 });
    } catch {
      // A transient browser process may still be releasing its profile lock.
    }
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 8 });
  }
}

run().catch((error) => {
  console.error(`UI smoke test failed: ${error?.stack ?? error}`);
  process.exitCode = 1;
});
