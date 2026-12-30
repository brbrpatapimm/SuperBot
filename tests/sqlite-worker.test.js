import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../src/storage.js';
import { SessionStore } from '../src/sessions.js';

test('SQLite worker reads existing sessions, drains writes in order and persists deletes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'superbot-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'queue.sqlite');
  const state = { version: 1, voice: 'v', tracks: [], offset: 1 };
  const legacy = new SessionStore(file);
  legacy.save('g', state);
  legacy.close();
  const db = await openStore(file, '');
  try {
    assert.deepEqual(db.all(), [['g', state]]);
    await assert.rejects(db.save('g', { invalid: 1n }));
    // The main thread must be able to release a write lock while a save waits.
    const locker = new SessionStore(file);
    try {
      locker.db.exec('BEGIN IMMEDIATE');
      const release = setTimeout(() => locker.db.exec('ROLLBACK'), 100);
      try {
        await db.save('g', { ...state, offset: 2 });
        assert.equal(locker.all()[0][1].offset, 2);
      } finally { clearTimeout(release); }
    } finally { locker.close(); }
    await Promise.all([db.save('g', state), db.save('g', { ...state, offset: 22 }),
      db.save('b', state), db.save('b', null), db.close()]);
    await assert.rejects(db.save('g', null), /closed/);
  } finally { await db.close(); }
  const reopened = new SessionStore(file);
  try { assert.deepEqual(reopened.all(), [['g', { ...state, offset: 22 }]]); }
  finally { reopened.close(); }
});