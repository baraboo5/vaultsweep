import test from 'node:test';
import assert from 'node:assert/strict';
import { ConfigError, loadConfig, publicConfig, redactConfigForLog } from '../src/config.js';

function validEnv(overrides = {}) {
  return {
    APP_PASSWORD: 'correct horse battery staple',
    IMMICH_URL: 'http://immich.local:2283',
    IMMICH_API_KEY: 'immich-secret',
    OPENAI_BASE_URL: 'http://model.local:11434/v1',
    OPENAI_MODEL: 'qwen2.5-vl',
    ...overrides,
  };
}

test('loadConfig normalizes URLs and applies safe defaults', () => {
  const config = loadConfig(
    validEnv({
      IMMICH_URL: 'http://immich.local:2283/api/',
      OPENAI_BASE_URL: 'http://model.local:11434/v1/chat/completions/',
    }),
  );

  assert.equal(config.immich.url, 'http://immich.local:2283');
  assert.equal(config.immich.apiUrl, 'http://immich.local:2283/api');
  assert.equal(config.openai.baseUrl, 'http://model.local:11434/v1');
  assert.equal(config.openai.chatCompletionsUrl, 'http://model.local:11434/v1/chat/completions');
  assert.equal(config.port, 8080);
  assert.equal(config.dataDir, './data');
  assert.equal(config.cookieSecure, false);
  assert.equal(config.openai.apiKey, '');
  assert.equal(config.openai.maxTokens, 300);
});

test('loadConfig accepts a base URL with a deployment sub-path', () => {
  const config = loadConfig(
    validEnv({
      IMMICH_URL: 'https://example.test/immich',
      OPENAI_BASE_URL: 'https://example.test/model/v1',
    }),
  );
  assert.equal(config.immich.apiUrl, 'https://example.test/immich/api');
  assert.equal(config.openai.chatCompletionsUrl, 'https://example.test/model/v1/chat/completions');
});

test('loadConfig reports every missing or invalid required value together', () => {
  assert.throws(
    () =>
      loadConfig({
        APP_PASSWORD: 'short',
        IMMICH_URL: 'ftp://bad',
        OPENAI_BASE_URL: 'not a url',
        PORT: '99999',
        COOKIE_SECURE: 'sometimes',
      }),
    (error) => {
      assert.ok(error instanceof ConfigError);
      const joined = error.issues.join('\n');
      assert.match(joined, /APP_PASSWORD must be at least 8 characters/);
      assert.match(joined, /IMMICH_API_KEY is required/);
      assert.match(joined, /IMMICH_URL must use http or https/);
      assert.match(joined, /OPENAI_MODEL is required/);
      assert.match(joined, /OPENAI_BASE_URL must be a valid http\(s\) URL/);
      assert.match(joined, /PORT must be between 1 and 65535/);
      assert.match(joined, /COOKIE_SECURE must be true or false/);
      return true;
    },
  );
});

test('loadConfig rejects credentials embedded in upstream URLs', () => {
  assert.throws(
    () => loadConfig(validEnv({ IMMICH_URL: 'http://user:pass@immich.local:2283' })),
    /IMMICH_URL must not contain credentials/,
  );
});

test('loadConfig validates model token and worker limits', () => {
  const config = loadConfig(
    validEnv({
      MODEL_MAX_TOKENS: '512',
      MAX_ANALYSIS_ATTEMPTS: '3',
      MODEL_TIMEOUT_MS: '240000',
      SESSION_TTL_HOURS: '24',
    }),
  );
  assert.equal(config.openai.maxTokens, 512);
  assert.equal(config.worker.maxAnalysisAttempts, 3);
  assert.equal(config.openai.timeoutMs, 240000);
  assert.equal(config.sessionTtlMs, 24 * 60 * 60 * 1000);
});

test('loadConfig applies video sampling defaults and accepts overrides', () => {
  const defaults = loadConfig(validEnv());
  assert.equal(defaults.video.frameCount, 6);
  assert.equal(defaults.video.frameWidth, 1280);
  assert.equal(defaults.video.maxBytes, 512 * 1024 * 1024);
  assert.equal(defaults.video.downloadTimeoutMs, 300000);
  assert.equal(defaults.video.frameTimeoutMs, 30000);
  assert.equal(defaults.video.ffmpegPath, 'ffmpeg');
  assert.equal(defaults.video.ffprobePath, 'ffprobe');
  assert.equal(publicConfig(defaults).videoFrameCount, 6);

  const custom = loadConfig(validEnv({
    VIDEO_FRAME_COUNT: '9',
    VIDEO_FRAME_WIDTH: '960',
    VIDEO_MAX_MB: '128',
    VIDEO_DOWNLOAD_TIMEOUT_MS: '120000',
    VIDEO_FRAME_TIMEOUT_MS: '20000',
    FFMPEG_PATH: '/opt/ffmpeg',
    FFPROBE_PATH: '/opt/ffprobe',
  }));
  assert.equal(custom.video.frameCount, 9);
  assert.equal(custom.video.frameWidth, 960);
  assert.equal(custom.video.maxBytes, 128 * 1024 * 1024);
  assert.equal(custom.video.downloadTimeoutMs, 120000);
  assert.equal(custom.video.frameTimeoutMs, 20000);
  assert.equal(custom.video.ffmpegPath, '/opt/ffmpeg');
  assert.equal(custom.video.ffprobePath, '/opt/ffprobe');
  assert.throws(() => loadConfig(validEnv({ VIDEO_FRAME_COUNT: '0' })), /VIDEO_FRAME_COUNT must be between 1 and 12/);
});

test('public and log views never expose secrets', () => {
  const config = loadConfig(validEnv({ OPENAI_API_KEY: 'openai-secret' }));
  for (const view of [publicConfig(config), redactConfigForLog(config)]) {
    const serialized = JSON.stringify(view);
    assert.doesNotMatch(serialized, /immich-secret/);
    assert.doesNotMatch(serialized, /openai-secret/);
    assert.doesNotMatch(serialized, /correct horse/);
  }
  assert.equal(publicConfig(config).immichApiKeyConfigured, true);
  assert.equal(publicConfig(config).openaiApiKeyConfigured, true);
});
