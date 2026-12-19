import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  LOGIN_FAILURE_WINDOW_MS,
  MAX_LOGIN_FAILURES,
} from './constants.js';
import { getMeta, setMeta } from './db.js';

function sha256(value) {
  return createHash('sha256').update(value).digest();
}

export class AuthService {
  constructor({ db, config, now = () => Date.now() }) {
    this.db = db;
    this.config = config;
    this.now = now;
    this.passwordFingerprint = sha256(config.appPassword).toString('hex');
    this.failures = new Map();
  }

  syncPasswordFingerprint() {
    const stored = getMeta(this.db, 'password_fingerprint');
    if (stored !== this.passwordFingerprint) {
      this.db.exec('DELETE FROM sessions');
      setMeta(this.db, 'password_fingerprint', this.passwordFingerprint);
      return true;
    }
    return false;
  }

  verifyPassword(candidate) {
    if (typeof candidate !== 'string' || !candidate) {
      return false;
    }
    const expected = sha256(this.config.appPassword);
    const supplied = sha256(candidate);
    return timingSafeEqual(expected, supplied);
  }

  #recentFailures(ip) {
    const now = this.now();
    const entry = this.failures.get(ip);
    if (!entry) {
      return [];
    }
    const recent = entry.filter((timestamp) => now - timestamp < LOGIN_FAILURE_WINDOW_MS);
    if (recent.length === 0) {
      this.failures.delete(ip);
    } else {
      this.failures.set(ip, recent);
    }
    return recent;
  }

  checkLoginAllowed(ip) {
    const recent = this.#recentFailures(ip);
    if (recent.length >= MAX_LOGIN_FAILURES) {
      const retryAfterMs = Math.max(0, recent[0] + LOGIN_FAILURE_WINDOW_MS - this.now());
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
      };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  recordFailure(ip) {
    const recent = this.#recentFailures(ip);
    recent.push(this.now());
    this.failures.set(ip, recent);
  }

  clearFailures(ip) {
    this.failures.delete(ip);
  }

  async login(candidate, { ip = 'unknown' } = {}) {
    const gate = this.checkLoginAllowed(ip);
    if (!gate.allowed) {
      return { ok: false, rateLimited: true, retryAfterSeconds: gate.retryAfterSeconds };
    }
    if (!this.verifyPassword(candidate)) {
      this.recordFailure(ip);
      return { ok: false, rateLimited: false, retryAfterSeconds: 0 };
    }
    this.clearFailures(ip);
    const token = randomBytes(32).toString('base64url');
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const nowMs = this.now();
    const expiresAt = new Date(nowMs + this.config.sessionTtlMs).toISOString();
    const nowTs = new Date(nowMs).toISOString();
    this.db
      .prepare('DELETE FROM sessions WHERE expires_at <= ?')
      .run(nowTs);
    this.db
      .prepare(
        `INSERT INTO sessions (token_hash, password_fingerprint, created_at, expires_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(tokenHash, this.passwordFingerprint, nowTs, expiresAt, nowTs);
    return {
      ok: true,
      token,
      maxAgeSeconds: Math.max(1, Math.floor(this.config.sessionTtlMs / 1000)),
      expiresAt,
    };
  }

  getSession(token) {
    if (typeof token !== 'string' || !token) {
      return null;
    }
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const row = this.db
      .prepare('SELECT * FROM sessions WHERE token_hash = ?')
      .get(tokenHash);
    if (!row) {
      return null;
    }
    const nowMs = this.now();
    const expiresMs = Date.parse(row.expires_at);
    if (
      !Number.isFinite(expiresMs) ||
      expiresMs <= nowMs ||
      row.password_fingerprint !== this.passwordFingerprint
    ) {
      this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
      return null;
    }
    const nowTs = new Date(nowMs).toISOString();
    this.db
      .prepare('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?')
      .run(nowTs, tokenHash);
    return { tokenHash, expiresAt: row.expires_at };
  }

  logout(token) {
    if (typeof token !== 'string' || !token) {
      return false;
    }
    const tokenHash = createHash('sha256').update(token).digest('hex');
    return Number(this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash).changes) > 0;
  }
}
