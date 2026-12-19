import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';
import { AuthService } from '../src/auth.js';
import { MAX_LOGIN_FAILURES, LOGIN_FAILURE_WINDOW_MS } from '../src/constants.js';

function setup(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'vaultsweep-auth-'));
  const db = openDatabase({ dataDir });
  t.after(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
  });
  const clock = { now: Date.parse('2026-12-19T12:00:00.000Z') };
  const config = {
    appPassword: 'a-long-enough-password',
    sessionTtlMs: 60 * 60 * 1000,
  };
  const auth = new AuthService({ db, config, now: () => clock.now });
  auth.syncPasswordFingerprint();
  return { db, config, auth, clock };
}

test('login creates a hashed server-side session and logout revokes it', async (t) => {
  const { db, auth, clock } = setup(t);
  assert.equal(auth.verifyPassword('a-long-enough-password'), true);
  assert.equal(auth.verifyPassword('wrong password'), false);
  const result = await auth.login('a-long-enough-password', { ip: '192.0.2.10' });
  assert.equal(result.ok, true);
  assert.ok(result.token.length >= 40);
  assert.equal(result.expiresAt, new Date(clock.now + 60 * 60 * 1000).toISOString());

  const stored = db.prepare('SELECT * FROM sessions').all();
  assert.equal(stored.length, 1);
  assert.notEqual(stored[0].token_hash, result.token);
  assert.equal(stored[0].token_hash.length, 64);
  assert.ok(auth.getSession(result.token));
  assert.equal(auth.getSession(`${result.token}-tampered`), null);

  assert.equal(auth.logout(result.token), true);
  assert.equal(auth.getSession(result.token), null);
  assert.equal(auth.logout(result.token), false);
});

test('sessions expire and password changes invalidate all existing sessions', async (t) => {
  const { db, config, auth, clock } = setup(t);
  const first = await auth.login('a-long-enough-password');
  clock.now += config.sessionTtlMs + 1;
  assert.equal(auth.getSession(first.token), null);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM sessions').get().count, 0);

  const second = await auth.login('a-long-enough-password');
  const samePassword = new AuthService({ db, config, now: () => clock.now });
  assert.equal(samePassword.syncPasswordFingerprint(), false);
  assert.ok(samePassword.getSession(second.token));

  const changedPassword = new AuthService({
    db,
    config: { ...config, appPassword: 'a-different-long-password' },
    now: () => clock.now,
  });
  assert.equal(changedPassword.syncPasswordFingerprint(), true);
  assert.equal(samePassword.getSession(second.token), null);
});

test('repeated wrong passwords throttle even a later correct attempt', async (t) => {
  const { auth, clock } = setup(t);
  const ip = '192.0.2.25';
  for (let index = 0; index < MAX_LOGIN_FAILURES; index += 1) {
    const result = await auth.login('wrong', { ip });
    assert.equal(result.ok, false);
    assert.equal(result.rateLimited, false);
  }
  const blocked = await auth.login('a-long-enough-password', { ip });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.rateLimited, true);
  assert.ok(blocked.retryAfterSeconds > 0);

  // Another client is unaffected.
  assert.equal((await auth.login('a-long-enough-password', { ip: '198.51.100.9' })).ok, true);

  clock.now += LOGIN_FAILURE_WINDOW_MS + 1;
  assert.equal((await auth.login('a-long-enough-password', { ip })).ok, true);
});
