import { MAX_JSON_BODY_BYTES } from './constants.js';

export class HttpError extends Error {
  constructor(status, message, code = 'http_error', headers = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function parseCookies(header) {
  const cookies = {};
  if (!header) {
    return cookies;
  }
  for (const part of String(header).split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) {
      continue;
    }
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (!name || cookies[name] !== undefined) {
      continue;
    }
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

export function serializeCookie(name, value, options = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  if (options.maxAge !== undefined) {
    parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAge))}`);
  }
  if (options.path) {
    parts.push(`Path=${options.path}`);
  }
  if (options.httpOnly !== false) {
    parts.push('HttpOnly');
  }
  if (options.sameSite) {
    parts.push(`SameSite=${options.sameSite}`);
  }
  if (options.secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function clientIp(req, trustProxy = false) {
  if (trustProxy && typeof req.headers['x-forwarded-for'] === 'string') {
    const first = req.headers['x-forwarded-for'].split(',')[0].trim();
    if (first) {
      return first;
    }
  }
  return req.socket?.remoteAddress ?? 'unknown';
}

export async function readBody(req, limit = MAX_JSON_BODY_BYTES) {
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > limit) {
    throw new HttpError(413, 'Request body is too large.', 'body_too_large');
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) {
      throw new HttpError(413, 'Request body is too large.', 'body_too_large');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function readJsonBody(req, limit = MAX_JSON_BODY_BYTES) {
  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!contentType.startsWith('application/json')) {
    throw new HttpError(415, 'Expected an application/json request body.', 'unsupported_media_type');
  }
  const buffer = await readBody(req, limit);
  if (buffer.length === 0) {
    return {};
  }
  try {
    const value = JSON.parse(buffer.toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('not an object');
    }
    return value;
  } catch {
    throw new HttpError(400, 'Request body must be a JSON object.', 'invalid_json');
  }
}

export async function readFormBody(req, limit = 16 * 1024) {
  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!contentType.startsWith('application/x-www-form-urlencoded')) {
    throw new HttpError(415, 'Expected a form submission.', 'unsupported_media_type');
  }
  const buffer = await readBody(req, limit);
  return new URLSearchParams(buffer.toString('utf8'));
}

export function commonSecurityHeaders({ secure = false } = {}) {
  const headers = {
    'content-security-policy':
      "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
    'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
  };
  if (secure) {
    headers['strict-transport-security'] = 'max-age=31536000; includeSubDomains';
  }
  return headers;
}

export function send(res, status, body, headers = {}) {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8');
  res.writeHead(status, {
    'content-length': buffer.length,
    ...headers,
  });
  res.end(buffer);
}

export function sendJson(res, status, value, headers = {}) {
  send(
    res,
    status,
    JSON.stringify(value),
    {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store, max-age=0',
      ...headers,
    },
  );
}

export function sendHtml(res, status, html, headers = {}) {
  send(
    res,
    status,
    html,
    {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store, max-age=0',
      ...headers,
    },
  );
}

export function sendText(res, status, text, headers = {}) {
  send(
    res,
    status,
    text,
    {
      'content-type': 'text/plain; charset=utf-8',
      ...headers,
    },
  );
}

export function sendRedirect(res, location, status = 303, headers = {}) {
  send(res, status, '', {
    location,
    'cache-control': 'no-store, max-age=0',
    ...headers,
  });
}

export function requestHost(req, trustProxy = false) {
  if (trustProxy && typeof req.headers['x-forwarded-host'] === 'string') {
    const first = req.headers['x-forwarded-host'].split(',')[0].trim();
    if (first) {
      return first.toLowerCase();
    }
  }
  return String(req.headers.host ?? '').toLowerCase();
}

/**
 * Same-origin guard for browser mutations. API calls also require the custom
 * header (which triggers CORS preflight for cross-origin scripts; this server
 * never grants cross-origin access).
 */
export function assertMutationAllowed(req, { trustProxy = false, requireCustomHeader = true } = {}) {
  const host = requestHost(req, trustProxy);
  const customHeaderOk = req.headers['x-vaultsweep-request'] === '1';
  let hasBrowserOrigin = false;
  const origin = req.headers.origin;
  const referer = req.headers.referer;
  for (const candidate of [origin, referer]) {
    if (typeof candidate !== 'string' || !candidate) {
      continue;
    }
    hasBrowserOrigin = true;
    let candidateHost = '';
    try {
      candidateHost = new URL(candidate).host.toLowerCase();
    } catch {
      // Invalid origins never match.
    }
    if (!host || candidateHost !== host) {
      throw new HttpError(403, 'Cross-origin request refused.', 'cross_origin_refused');
    }
  }
  if (requireCustomHeader) {
    if (!customHeaderOk) {
      throw new HttpError(403, 'Missing same-origin request marker.', 'cross_origin_refused');
    }
    return;
  }
  if (!hasBrowserOrigin && !customHeaderOk) {
    throw new HttpError(403, 'Origin check failed.', 'cross_origin_refused');
  }
}
