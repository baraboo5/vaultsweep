import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase, getMeta, setMeta, SCHEMA_VERSION, withTransaction } from '../src/db.js';

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'vaultsweep-db-'));
  return dir;
}

test('openDatabase creates the persistent schema and is idempotent', (t) => {
  const dataDir = tempDir();
  t.after(() => rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 }));
  let db = openDatabase({ dataDir });
  assert.equal(existsSync(join(dataDir, 'vaultsweep.db')), true);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((row) => row.name);
  assert.deepEqual(tables, ['assets', 'meta', 'scan_runs', 'sessions']);
  setMeta(db, 'probe', 'kept');
  db.close();

  db = openDatabase({ dataDir });
  assert.equal(getMeta(db, 'probe'), 'kept');
  assert.equal(getMeta(db, 'missing', 'fallback'), 'fallback');
  db.close();
});

test('database constraints reject invalid analysis and review states', (t) => {
  const dataDir = tempDir();
  const db = openDatabase({ dataDir });
  t.after(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
  });
  const insert = db.prepare(
    `INSERT INTO assets
      (immich_id, analysis_status, review_status, first_seen_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  assert.throws(
    () => insert.run('a1', 'definitely-safe', 'pending', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => insert.run('a2', 'safe', 'published', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
    /CHECK constraint failed/,
  );
  insert.run('a3', 'pending', 'pending', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM assets').get().count, 1);
});

test('a schema v1 database migrates to media_type without losing its existing assets', (t) => {
  const dataDir = tempDir();
  let db = null;
  t.after(() => {
    try {
      db?.close();
    } catch {
      // It may already be closed.
    }
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
  });
  const filename = join(dataDir, 'vaultsweep.db');
  const old = new DatabaseSync(filename);
  old.exec(`
    CREATE TABLE assets (
      immich_id TEXT PRIMARY KEY,
      filename TEXT NOT NULL DEFAULT '',
      created_at TEXT
    );
    INSERT INTO assets (immich_id, filename, created_at)
      VALUES ('old-image', 'old.jpg', '2025-12-31T00:00:00.000Z');
    PRAGMA user_version = 1;
  `);
  old.close();

  db = openDatabase({ dataDir });
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
  const columns = db.prepare('PRAGMA table_info(assets)').all().map((column) => column.name);
  assert.ok(columns.includes('media_type'));
  const row = db.prepare("SELECT immich_id, filename, media_type FROM assets WHERE immich_id = 'old-image'").get();
  assert.deepEqual({ ...row }, { immich_id: 'old-image', filename: 'old.jpg', media_type: 'IMAGE' });
});

test('withTransaction commits successful work and rolls back failures', (t) => {
  const dataDir = tempDir();
  const db = openDatabase({ dataDir });
  t.after(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
  });
  withTransaction(db, () => setMeta(db, 'committed', 'yes'));
  assert.equal(getMeta(db, 'committed'), 'yes');
  assert.throws(
    () =>
      withTransaction(db, () => {
        setMeta(db, 'aborted', 'yes');
        throw new Error('stop');
      }),
    /stop/,
  );
  assert.equal(getMeta(db, 'aborted'), null);
});
