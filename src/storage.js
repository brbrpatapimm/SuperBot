import { Worker } from 'node:worker_threads';

// Keep SQLite locks and disk flushes off Discord's 20 ms audio scheduler.
async function openSQLite(file) {
  const worker = new Worker(new URL('./sqlite-worker.js', import.meta.url), { workerData: file });
  const ready = Promise.withResolvers();
  const exited = Promise.withResolvers();
  const pending = new Map();
  let seq = 0;
  let failure;
  let closing = false;
  function fail(error) {
    failure ??= error;
    ready.reject(failure);
    for (const request of pending.values()) request.reject(failure);
    pending.clear();
  }
  worker.on('message', ({ initial, seq, error }) => {
    if (initial) return ready.resolve(initial);
    const request = pending.get(seq);
    if (!request) return;
    pending.delete(seq);
    if (error) request.reject(Object.assign(new Error(error.message), { code: error.code }));
    else request.resolve();
  });
  worker.once('error', fail);
  worker.once('exit', code => {
    if (!closing || code || pending.size) fail(new Error(`SQLite worker stopped (${code})`));
    exited.resolve();
  });
  const rows = new Map(await ready.promise);
  return {
    all: () => [...rows],
    async save(id, state) {
      if (failure) throw failure;
      if (closing) throw new Error('SQLite store closed');
      const key = ++seq;
      const request = Promise.withResolvers();
      pending.set(key, request);
      try {
        worker.postMessage({ seq: key, id, state });
        await request.promise;
        if (state) rows.set(id, state);
        else rows.delete(id);
      } finally { pending.delete(key); }
    },
    async close() {
      if (!closing && !failure) worker.postMessage({ close: true });
      closing = true;
      await exited.promise;
      if (failure) throw failure;
    }
  };
}

export async function openStore(file, url = process.env.DATABASE_URL?.trim()) {
  if (!url) {
    console.log(`[storage] using SQLite (${file})`);
    return openSQLite(file);
  }
  const { default: postgres } = await import('postgres');
  const sql = postgres(url, { max: 3, connect_timeout: 5, idle_timeout: 30,
    connection: { statement_timeout: 5000 } });
  try {
    await sql.unsafe('CREATE TABLE IF NOT EXISTS superbot_sessions (guild TEXT PRIMARY KEY, body JSONB NOT NULL)');
    console.log('[storage] using PostgreSQL (superbot_sessions)');
    const rows = await sql.unsafe('SELECT guild, body FROM superbot_sessions');
    const initial = rows.filter(({body}) => body?.version === 1 && body.voice && Array.isArray(body.tracks));
    if (initial.length !== rows.length) console.warn('[storage] invalid sessions skipped');
    return {
      all: () => initial.splice(0).map(row => [row.guild, row.body]),
      async save(id, state) {
        if (!state) await sql.unsafe('DELETE FROM superbot_sessions WHERE guild = $1', [id]);
        else await sql.unsafe(
          'INSERT INTO superbot_sessions(guild,body) VALUES($1,$2::text::jsonb) ON CONFLICT(guild) DO UPDATE SET body=excluded.body',
          [id, JSON.stringify(state)]
        );
      },
      close: () => sql.end({timeout: 5})
    };
  } catch (err) {
    await sql.end({timeout: 1});
    throw err;
  }
}
