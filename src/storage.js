import { SessionStore } from './sessions.js';

export async function openStore(file, url = process.env.DATABASE_URL?.trim()) {
  if (!url) {
    console.log(`[storage] using SQLite (${file})`);
    return new SessionStore(file);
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
