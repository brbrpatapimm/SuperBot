import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export class SessionStore {
  constructor(file) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS sessions (guild TEXT PRIMARY KEY, body TEXT NOT NULL)');
    this.upsert = this.db.prepare('INSERT INTO sessions(guild,body) VALUES(?,?) ON CONFLICT(guild) DO UPDATE SET body=excluded.body');
    this.remove = this.db.prepare('DELETE FROM sessions WHERE guild=?');
  }

  save(id, state) {
    if (state) this.upsert.run(id, JSON.stringify(state));
    else this.remove.run(id);
  }

  all() {
    const sessions = [];
    for (const row of this.db.prepare('SELECT guild,body FROM sessions').all()) {
      try {
        const s = JSON.parse(row.body);
        if (s.version !== 1 || !s.voice || !Array.isArray(s.tracks)) throw Error('format');
        sessions.push([row.guild, s]);
      } catch {
        console.warn('[session] invalid row', row.guild);
      }
    }
    return sessions;
  }

  close() { this.db.close(); }
}

export class Slots {
  constructor(limit) {
    this.limit = limit;
    this.used = 0;
  }

  take() {
    if (this.used >= this.limit) throw Object.assign(Error('The server is busy. Try again shortly.'), { code: 'BUSY' });
    this.used++;
    let released = false;
    return () => {
      if (!released) this.used--;
      released = true;
    };
  }
}

export class Reservations {
  map = new Map();

  reserve(id, channel) {
    const prev = this.map.get(id);
    if (prev && prev.channel !== channel) throw Error('The bot is already active in another voice channel.');
    if (prev && prev.size >= 3) throw Error('Too many searches in this server. Try again shortly.');
    const group = prev ?? { channel, size: 0, controller: new AbortController(), tail: Promise.resolve() };
    this.map.set(id, group);
    group.size++;
    const before = group.tail;
    let finish;
    group.tail = new Promise(resolve => { finish = resolve; });
    const signal = group.controller.signal;
    let done = false;
    return {
      signal,
      wait: async () => { await before; signal.throwIfAborted(); },
      release: () => {
        if (done) return;
        done = true;
        before.then(finish);
        if (--group.size === 0 && this.map.get(id) === group) this.map.delete(id);
      }
    };
  }

  cancel(id) {
    const group = this.map.get(id);
    this.map.delete(id);
    group?.controller.abort();
  }
}
