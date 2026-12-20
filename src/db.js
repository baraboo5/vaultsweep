import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DB_FILENAME } from './constants.js';

export const SCHEMA_VERSION = 2;

const SCHEMA_V2 = `
CREATE TABLE IF NOT EXISTS assets (
  immich_id TEXT PRIMARY KEY,
  filename TEXT NOT NULL DEFAULT '',
  media_type TEXT NOT NULL DEFAULT 'IMAGE'
    CHECK (media_type IN ('IMAGE', 'VIDEO')),
  created_at TEXT,
  analysis_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (analysis_status IN ('pending', 'analyzing', 'safe', 'flagged', 'uncertain', 'error')),
  verdict TEXT CHECK (verdict IS NULL OR verdict IN ('safe', 'flagged', 'uncertain')),
  confidence REAL CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  categories_json TEXT NOT NULL DEFAULT '[]',
  reason TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  prompt_version TEXT NOT NULL DEFAULT '',
  analyzed_at TEXT,
  analysis_attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  last_error TEXT,
  review_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (review_status IN ('pending', 'kept', 'lock_queued', 'locked', 'lock_failed')),
  lock_requested_at TEXT,
  locked_at TEXT,
  lock_error TEXT,
  first_seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_assets_analysis
  ON assets (analysis_status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_assets_review
  ON assets (review_status, analysis_status, verdict, confidence);
CREATE INDEX IF NOT EXISTS idx_assets_created
  ON assets (created_at);
CREATE INDEX IF NOT EXISTS idx_assets_review_updated
  ON assets (review_status, updated_at);

CREATE TABLE IF NOT EXISTS scan_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  state TEXT NOT NULL
    CHECK (state IN ('queued', 'running', 'paused', 'completed', 'failed', 'cancelled')),
  phase TEXT NOT NULL DEFAULT 'enumerate'
    CHECK (phase IN ('enumerate', 'analyze', 'done')),
  cursor TEXT,
  force INTEGER NOT NULL DEFAULT 0 CHECK (force IN (0, 1)),
  discovered INTEGER NOT NULL DEFAULT 0,
  analyzed INTEGER NOT NULL DEFAULT 0,
  flagged INTEGER NOT NULL DEFAULT 0,
  uncertain INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  password_fingerprint TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_expires
  ON sessions (expires_at);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export class DatabaseError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'DatabaseError';
  }
}

export function openDatabase({ dataDir, filename = DB_FILENAME }) {
  if (!dataDir) {
    throw new DatabaseError('dataDir is required');
  }
  mkdirSync(dataDir, { recursive: true });
  const path = join(dataDir, filename);
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA busy_timeout = 5000');
    migrate(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

export function migrate(db) {
  const row = db.prepare('PRAGMA user_version').get();
  const current = Number(row?.user_version ?? 0);
  if (current > SCHEMA_VERSION) {
    throw new DatabaseError(
      `Database schema version ${current} is newer than this app supports (${SCHEMA_VERSION}).`,
    );
  }
  if (current === 0) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(SCHEMA_V2);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Preserve the original migration error.
      }
      throw error;
    }
    return;
  }
  if (current === 1) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(
        "ALTER TABLE assets ADD COLUMN media_type TEXT NOT NULL DEFAULT 'IMAGE' CHECK (media_type IN ('IMAGE', 'VIDEO'))",
      );
      db.exec('PRAGMA user_version = 2');
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Preserve the original migration error.
      }
      throw error;
    }
  }
}

export function withTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Preserve the original error.
    }
    throw error;
  }
}

export function getMeta(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function setMeta(db, key, value) {
  db.prepare(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, String(value));
}
