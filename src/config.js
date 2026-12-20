import { parseBoolean, parseInteger, normalizeHttpUrl } from './util.js';

export class ConfigError extends Error {
  constructor(issues) {
    super(`Invalid configuration:\n- ${issues.join('\n- ')}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

function normalizeImmichUrl(value, issues) {
  try {
    let base = normalizeHttpUrl(value, 'IMMICH_URL');
    if (base.endsWith('/api')) {
      base = base.slice(0, -4);
    }
    return {
      url: base,
      apiUrl: `${base}/api`,
    };
  } catch (error) {
    issues.push(error.message);
    return { url: '', apiUrl: '' };
  }
}

function normalizeOpenAIBaseUrl(value, issues) {
  try {
    let base = normalizeHttpUrl(value, 'OPENAI_BASE_URL');
    if (base.endsWith('/chat/completions')) {
      base = base.slice(0, -'/chat/completions'.length);
    }
    return {
      baseUrl: base,
      chatCompletionsUrl: `${base}/chat/completions`,
    };
  } catch (error) {
    issues.push(error.message);
    return { baseUrl: '', chatCompletionsUrl: '' };
  }
}

/**
 * Parse environment variables into a validated configuration object.
 * Secrets are accepted here but never logged. `assertConfig` is separate so
 * callers (tests, diagnostics) can inspect all issues at once.
 */
export function loadConfig(environment = process.env) {
  const issues = [];
  const env = environment ?? {};
  const text = (key) => (typeof env[key] === 'string' ? env[key].trim() : '');
  const int = (key, options) => {
    try {
      return parseInteger(env[key], key, options);
    } catch (error) {
      issues.push(error.message);
      return options.defaultValue;
    }
  };
  const bool = (key, defaultValue) => {
    try {
      return parseBoolean(env[key], key, defaultValue);
    } catch (error) {
      issues.push(error.message);
      return defaultValue;
    }
  };

  const appPassword = env.APP_PASSWORD ?? '';
  if (!appPassword) {
    issues.push('APP_PASSWORD is required');
  } else if (appPassword.length < 8) {
    issues.push('APP_PASSWORD must be at least 8 characters');
  }

  const immich = normalizeImmichUrl(env.IMMICH_URL, issues);
  const immichApiKey = text('IMMICH_API_KEY');
  if (!immichApiKey) {
    issues.push('IMMICH_API_KEY is required');
  }

  const openai = normalizeOpenAIBaseUrl(env.OPENAI_BASE_URL, issues);
  const model = text('OPENAI_MODEL');
  if (!model) {
    issues.push('OPENAI_MODEL is required');
  }

  const port = int('PORT', { defaultValue: 8080, min: 1, max: 65535 });
  const config = {
    env: text('NODE_ENV') || 'development',
    host: text('HOST') || '0.0.0.0',
    port,
    dataDir: text('DATA_DIR') || (text('NODE_ENV') === 'production' ? '/config' : './data'),
    appPassword,
    cookieSecure: bool('COOKIE_SECURE', false),
    trustProxy: bool('TRUST_PROXY', false),
    immich: {
      ...immich,
      apiKey: immichApiKey,
      timeoutMs: int('IMMICH_TIMEOUT_MS', { defaultValue: 30000, min: 1000, max: 300000 }),
    },
    openai: {
      ...openai,
      model,
      apiKey: text('OPENAI_API_KEY'),
      timeoutMs: int('MODEL_TIMEOUT_MS', { defaultValue: 180000, min: 1000, max: 900000 }),
      maxTokens: int('MODEL_MAX_TOKENS', { defaultValue: 300, min: 32, max: 4096 }),
    },
    worker: {
      pollMs: int('WORKER_POLL_MS', { defaultValue: 1000, min: 50, max: 60000 }),
      retryBaseMs: int('RETRY_BASE_MS', { defaultValue: 2000, min: 0, max: 600000 }),
      maxAnalysisAttempts: int('MAX_ANALYSIS_ATTEMPTS', { defaultValue: 2, min: 1, max: 10 }),
    },
    video: {
      ffmpegPath: text('FFMPEG_PATH') || 'ffmpeg',
      ffprobePath: text('FFPROBE_PATH') || 'ffprobe',
      frameCount: int('VIDEO_FRAME_COUNT', { defaultValue: 6, min: 1, max: 12 }),
      frameWidth: int('VIDEO_FRAME_WIDTH', { defaultValue: 1280, min: 320, max: 4096 }),
      maxBytes: int('VIDEO_MAX_MB', { defaultValue: 512, min: 10, max: 4096 }) * 1024 * 1024,
      downloadTimeoutMs: int('VIDEO_DOWNLOAD_TIMEOUT_MS', { defaultValue: 300000, min: 1000, max: 1800000 }),
      frameTimeoutMs: int('VIDEO_FRAME_TIMEOUT_MS', { defaultValue: 30000, min: 1000, max: 300000 }),
    },
    sessionTtlMs: int('SESSION_TTL_HOURS', { defaultValue: 168, min: 1, max: 24 * 365 }) * 60 * 60 * 1000,
  };

  if (issues.length) {
    throw new ConfigError(issues);
  }
  return config;
}

export function publicConfig(config) {
  const video = config.video ?? {};
  return {
    host: config.host,
    port: config.port,
    dataDir: config.dataDir,
    cookieSecure: config.cookieSecure,
    trustProxy: config.trustProxy,
    immichUrl: config.immich.url,
    immichApiKeyConfigured: Boolean(config.immich.apiKey),
    openaiBaseUrl: config.openai.baseUrl,
    openaiModel: config.openai.model,
    openaiApiKeyConfigured: Boolean(config.openai.apiKey),
    modelTimeoutMs: config.openai.timeoutMs,
    immichTimeoutMs: config.immich.timeoutMs,
    maxAnalysisAttempts: config.worker.maxAnalysisAttempts,
    videoFrameCount: video.frameCount ?? 6,
    videoMaxMb: Math.round((video.maxBytes ?? 512 * 1024 * 1024) / (1024 * 1024)),
    sessionTtlHours: Math.round(config.sessionTtlMs / (60 * 60 * 1000)),
  };
}

export function redactConfigForLog(config) {
  return {
    host: config.host,
    port: config.port,
    dataDir: config.dataDir,
    immichUrl: config.immich.url,
    openaiBaseUrl: config.openai.baseUrl,
    openaiModel: config.openai.model,
    cookieSecure: config.cookieSecure,
    trustProxy: config.trustProxy,
  };
}
