import { GuildQueue } from './player.js';
import { Reservations } from './sessions.js';
import { PermissionsBitField } from 'discord.js';

export function mayJoin(channel) {
  const me = channel?.guild?.members?.me;
  const perms = me && channel.permissionsFor?.(me);
  const { Connect, Speak, ViewChannel } = PermissionsBitField.Flags;
  return Boolean(channel?.isVoiceBased?.() && perms?.has([ViewChannel, Connect, Speak]));
}

export function eligible(channel) {
  return mayJoin(channel) && channel.members.some(m => m.user && !m.user.bot);
}

export class MusicManager {
  queues = new Map();
  jobs = new Reservations();
  failed = new Set();
  writes = new Map();
  closing = false;

  constructor(store) {
    this.store = store;
    this.saved = new Map(store.all());
  }

  get(id) { return this.queues.get(id); }

  channel(id) {
    return this.get(id)?.voiceChannelId ?? this.jobs.map.get(id)?.channel ?? this.saved.get(id)?.voice;
  }

  write(id, state) {
    if (state) this.saved.set(id, state);
    else this.saved.delete(id);
    const ok = () => { this.failed.delete(id); };
    const fail = e => {
      this.failed.add(id);
      console.error('[storage]', id, e.code ?? e.name);
    };
    const save = () => this.store.save(id, state);
    try {
      const previous = this.writes.get(id);
      const result = previous ? previous.then(save) : save();
      if (!result?.then) return ok();
      const pending = result.then(ok, fail).finally(() => {
        if (this.writes.get(id) === pending) this.writes.delete(id);
      });
      this.writes.set(id, pending);
    } catch (e) { fail(e); }
  }

  clear(id) { this.write(id, null); }

  save(q) {
    if (!q.voiceChannelId || this.get(q.guildId) !== q) return;
    if (!q.current && !q.tracks.length) return this.clear(q.guildId);
    this.write(q.guildId, {
      version: 1, voice: q.voiceChannelId, text: q.textChannel?.id,
      current: q.current && { ...q.current }, tracks: q.tracks.map(track => ({ ...track })),
      volume: q.volume, loopMode: q.loopMode, paused: q.paused,
      // Keep the music available for /resume, but never auto-join for an AFK session.
      ...(q.afk ? { manualResume: true } : {}),
      offset: q.position, updatedAt: Date.now()
    });
  }

  checkpoint() {
    for (const id of this.failed) this.write(id, this.saved.get(id) ?? null);
    for (const q of this.queues.values()) if (q.current) q.persist();
  }

  reserve(id, channel) {
    if (this.closing) throw Error('The bot is shutting down.');
    const target = this.channel(id);
    if (target && channel !== target) throw Error('This queue belongs to another voice channel.');
    return this.jobs.reserve(id, channel);
  }

  async attach(job, channel, text, valid, { afk = false, request = false, resume = false } = {}) {
    const id = channel.guild.id;
    const startedAt = Date.now();
    await job.wait();
    job.signal.throwIfAborted();
    if (this.closing || !valid() || !mayJoin(channel)) throw Error('The voice channel or permissions changed.');
    let q = this.get(id);
    if (q && q.voiceChannelId !== channel.id) throw Error('The voice channel changed.');
    const fresh = !q;
    if (fresh) {
      q = new GuildQueue(this, id, text);
      this.queues.set(id, q);
    }
    try {
      const pendingState = fresh && this.saved.get(id);
      if (!afk && !request && pendingState?.current?.url && !pendingState.paused) {
        const pendingOffset = pendingState.current.durationSec
          ? Math.max(0, Math.min(pendingState.offset || 0, pendingState.current.durationSec - 1))
          : 0;
        q.prewarmTrack(pendingState.current, { offset: pendingOffset, volume: pendingState.volume });
      }
      await q.connect(channel);
      job.signal.throwIfAborted();
      if (q.destroyed || this.get(id) !== q || q.voiceChannelId !== channel.id || !valid() || !mayJoin(channel)) {
        throw Error('The session or voice channel changed.');
      }
      if (text && (!afk || fresh)) q.textChannel = text;
      const state = fresh && this.saved.get(id);
      if (state) {
        q.current = state.current ? { ...state.current } : null;
        q.tracks = state.tracks.map(track => ({ ...track }));
        q.volume = state.volume;
        q.loopMode = state.loopMode;
        q.paused = Boolean(state.paused && q.current);
        q.offset = q.current?.durationSec ? Math.max(0, Math.min(state.offset || 0, q.current.durationSec - 1)) : 0;
        // Keep a saved session available until /play has a validated, acknowledged
        // request. Never start an old decoder just to cancel it on enqueue.
        q.restoring = !resume;
        if (afk || request) {
          q.current ??= q.tracks.shift() ?? null;
          q.paused = Boolean(q.current);
        } else q.playNext('recovery', startedAt);
        if (!q.current) q.restoring = false;
      }
      if (afk && !q.afk) {
        q.afk = true;
        if (q.current || q.tracks.length) q.persist();
      }
      return q;
    } catch (err) {
      if (fresh) q.destroy(true, { cancelJobs: false });
      throw err;
    }
  }

  async stop(id) {
    this.jobs.cancel(id);
    const q = this.get(id);
    if (q?.afk) {
      q.stopPlayback();
      this.clear(id);
    } else if (q) q.destroy();
    else this.clear(id);
    await this.writes.get(id);
    if (this.failed.has(id)) throw Error('Playback stopped, but the stored session could not be deleted. Retrying.');
  }

  async recover(client) {
    const ids = [...this.saved.keys()];
    const worker = async () => {
      while (!this.closing && ids.length) {
        const id = ids.shift();
        const state = this.saved.get(id);
        if (!state || this.get(id) || this.jobs.map.has(id)) continue;
        let job;
        try {
          const channels = client.guilds.cache.get(id)?.channels.cache;
          const voice = channels?.get(state.voice);
          if (state.paused || state.manualResume || !eligible(voice)) continue;
          job = this.reserve(id, state.voice);
          await this.attach(job, voice, channels.get(state.text), () => eligible(voice));
        } catch (err) {
          if (!job?.signal.aborted) console.warn('[recovery]', id, err.name);
        } finally { job?.release(); }
      }
    };
    await Promise.all([worker(), worker()]);
  }

  async close() {
    this.closing = true;
    for (const id of this.jobs.map.keys()) this.jobs.cancel(id);
    for (const q of [...this.queues.values()]) q.destroy(true);
    this.checkpoint();
    await Promise.all(this.writes.values());
    await this.store.close();
  }
}
