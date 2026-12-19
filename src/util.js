export function nowIso(now = Date.now()) {
  return new Date(now).toISOString();
}

export function sleep(ms, signal) {
  if (!signal) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

export function truncate(value, max) {
  const text = typeof value === 'string' ? value : String(value ?? '');
  if (text.length <= max) {
    return text;
  }
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

export function redact(text, secrets = []) {
  let result = String(text ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      result = result.split(secret).join('[redacted]');
    }
  }
  return result.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]');
}

export function parseBoolean(value, name, defaultValue = false) {
  if (value === undefined || value === null || value === '') {
    return defaultValue;
  }
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) {
    return true;
  }
  if (['0', 'false', 'no', 'off'].includes(normalized)) {
    return false;
  }
  throw new Error(`${name} must be true or false`);
}

export function parseInteger(value, name, { defaultValue, min, max }) {
  if (value === undefined || value === null || value === '') {
    return defaultValue;
  }
  if (!/^-?\d+$/.test(String(value).trim())) {
    throw new Error(`${name} must be an integer`);
  }
  const parsed = Number.parseInt(String(value).trim(), 10);
  if (parsed < min || parsed > max) {
    throw new Error(`${name} must be between ${min} and ${max}`);
  }
  return parsed;
}

export function normalizeHttpUrl(value, name, { allowEmpty = false } = {}) {
  const raw = String(value ?? '').trim();
  if (!raw) {
    if (allowEmpty) {
      return '';
    }
    throw new Error(`${name} is required`);
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${name} must be a valid http(s) URL`);
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error(`${name} must use http or https`);
  }
  if (url.username || url.password) {
    throw new Error(`${name} must not contain credentials in the URL`);
  }
  url.hash = '';
  url.search = '';
  return url.toString().replace(/\/+$/, '');
}

export function safeJsonParse(text, fallback = null) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function isRetryableStatus(status) {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

export function asErrorMessage(error) {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error ?? 'Unknown error');
}
