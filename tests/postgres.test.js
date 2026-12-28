import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openStore } from '../src/storage.js';

const url=process.env.SUPERBOT_TEST_DATABASE_URL;
test('PostgreSQL persists and deletes one isolated fixture', {skip:!url}, async () => {
  const id='test-'+randomUUID();
  const state={version:1,voice:'v',tracks:[],offset:12};
  const store=await openStore(null,url);
  try {
    await store.save(id,state);
    const restored=await openStore(null,url);
    try { assert.deepEqual(new Map(restored.all()).get(id),state); }
    finally { await restored.close(); }
    await store.save(id,null);
    const empty=await openStore(null,url);
    try { assert(!new Map(empty.all()).has(id)); }
    finally { await empty.close(); }
  } finally {
    await store.save(id,null);
    await store.close();
  }
});
