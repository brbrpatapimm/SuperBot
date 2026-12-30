import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  createAudioPlayer,
  createAudioResource,
} from "@discordjs/voice";
import { buildNowPlayingPayload } from "./ui.js";
import { config } from "./config.js";
import { createPrewarmPipeline, invalidateDirectAudioUrl, prefetchDirectAudioUrl, resolveYouTube, spawnAudioPipeline, streams } from './youtube.js';
import { connectVoice, formatVoicePing } from './voice.js';
import { playbackMetrics } from './playback-metrics.js';
import { cpuBusy, noteWork } from './cpu.js';

const MAX_CONSECUTIVE_FAILURES = 5;
const PREFETCH_LEAD_SEC = 65;
// Cover a 13.5s cold CLI start plus the polling interval.
const PREWARM_LEAD_SEC = 18;

export function formatDuration(totalSec) {
  const sec = Math.max(0, Math.floor(Number(totalSec) || 0));
  if (sec === 0) return "Live / -";
  const hours = Math.floor(sec / 3600);
  const minutes = Math.floor((sec % 3600) / 60);
  const seconds = sec % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export async function resolveSpotifyAudio(track, signal) {
  if (track?.url || track?.source !== 'spotify' || !track.query) return;
  const resolved = await resolveYouTube(track.query, track.requestedBy, 1, signal);
  signal?.throwIfAborted();
  const match = resolved.tracks[0];
  if (!match?.url) throw new Error(`Could not find YouTube audio for "${track.title}".`);
  track.url = match.url;
  if (!track.durationSec) track.durationSec = match.durationSec;
  if (!track.thumbnail) track.thumbnail = match.thumbnail;
}

export class GuildQueue {
  constructor(manager, guildId, textChannel) {
    this.manager = manager;
    this.guildId = guildId;
    this.textChannel = textChannel;
    this.voiceChannelId = null;
    this.afk = false;
    this.restoring = false;
    this.connection = null;
    this.player = createAudioPlayer({
      behaviors: {
        noSubscriber: NoSubscriberBehavior.Pause,
      },
    });
    this.tracks = [];
    this.current = null;
    this.volume = config.defaultVolume;
    this.loopMode = "off"; // "off" | "track" | "queue"
    this.activeResource = null;
    this.activeCleanup = null;
    this.destroyed = false;
    this.consecutiveFailures = 0;
    this.offset = 0;
    this.paused = false;
    this.attempt = null;
    this.nowPlayingMessage = null;
    this.panelTimer = null;
    this.lastTrack = null;
    this.advancedExpanded = false;
    this.prewarm = null;
    this.player.on(AudioPlayerStatus.Idle, old => {
      if (old?.resource && old.resource === this.activeResource) this.finish('end');
    });
    this.player.on('error', err => {
      if (!this.attempt || (err.resource && err.resource !== this.activeResource)) return;
      console.warn(`[play] ${this.guildId} player error: ${err?.message ?? err}`);
      if (this.attempt.usedDirect && !this.attempt.retriedDirect) {
        this.retryDirectFallback(this.attempt);
        return;
      }
      this.finish('error');
    });
    this.player.on(AudioPlayerStatus.Buffering, (oldState, newState) => {
      if (newState.resource !== this.activeResource) return;
      const attempt = this.attempt;
      if (!attempt || !attempt.announced || oldState?.status !== AudioPlayerStatus.Playing) return;
      attempt.bufferCount = (attempt.bufferCount ?? 0) + 1;
      const now = Date.now();
      attempt.bufferStartedAt = now;
      if (now - (attempt.lastBufferWarnAt ?? 0) >= 5000) {
        attempt.lastBufferWarnAt = now;
        const ping = formatVoicePing(this.connection);
        console.warn(`[play] ${this.guildId} buffering #${attempt.bufferCount} at=${this.position}s${ping ? ` ${ping}` : ''}`);
      }
    });
    this.player.on(AudioPlayerStatus.AutoPaused, (oldState, newState) => {
      if (newState.resource !== this.activeResource) return;
      const attempt = this.attempt;
      if (!attempt || !attempt.announced || oldState?.status !== AudioPlayerStatus.Playing) return;
      attempt.autoPausedCount = (attempt.autoPausedCount ?? 0) + 1;
      console.warn(`[play] ${this.guildId} autopaused #${attempt.autoPausedCount} at=${this.position}s`);
    });
    this.player.on(AudioPlayerStatus.Playing, (_, state) => {
      if (state.resource !== this.activeResource) return;
      const attempt = this.attempt;
      if (!attempt) return;
      this.restoring = false;
      attempt.lastReadAt = null;
      if (!attempt.startRecorded && attempt.kind) {
        attempt.startRecorded = true;
        playbackMetrics.record(attempt.kind, Date.now() - attempt.startedAt);
      }
      this.startPrefetchTimer();
      if (attempt.announced) {
        if (attempt.bufferStartedAt != null) {
          const waitMs = Date.now() - attempt.bufferStartedAt;
          attempt.bufferStartedAt = null;
          attempt.bufferTotalMs = (attempt.bufferTotalMs ?? 0) + waitMs;
          if (waitMs >= 1000) {
            console.warn(`[play] ${this.guildId} resumed after ${waitMs}ms buffering`);
          }
        }
        return;
      }
      attempt.announced = true;
      if (attempt.startedAt) {
        const elapsed = Date.now() - attempt.startedAt;
        const stats = attempt.getStats?.();
        const stages = Object.entries(stats?.stages ?? {}).filter(([key]) => key !== 'startedAt')
          .map(([key, time]) => time < attempt.startedAt
            ? `${key}Lead=${attempt.startedAt - time}ms`
            : `${key}=${time - attempt.startedAt}ms`).join(' ');
        console.log(`[play] ${this.guildId} kind=${attempt.kind} mode=${stats?.mode ?? 'unknown'} playing=${elapsed}ms ${stages}`);
      }
      this.announce(this.current);
    });
  }

  safeSend(payload) {
    if (!this.textChannel || this.destroyed) return null;
    const message = typeof payload === "string" ? { content: payload } : payload;
    if (typeof this.textChannel.send === 'function') {
      return Promise.resolve(
        this.textChannel.send({ ...message, allowedMentions: { parse: [] } })
      ).catch(() => null);
    }
    return null;
  }

  clearPanelTimer() {
    if (this.panelTimer) {
      clearInterval(this.panelTimer);
      this.panelTimer = null;
    }
  }

  startPrefetchTimer() {
    if (this.prefetchTimer || this.paused || !this.current?.durationSec || this.destroyed) return;
    this.prefetchTimer = setInterval(() => this.maybePrefetchNext(), 2000);
    this.prefetchTimer.unref();
    this.maybePrefetchNext();
  }

  stopPrefetchTimer() {
    clearInterval(this.prefetchTimer);
    this.prefetchTimer = null;
  }

  maybePrefetchNext() {
    const attempt = this.attempt;
    if (this.destroyed || this.paused || !this.current?.durationSec || !attempt) return;
    const left = this.current.durationSec - this.position;
    if (left > PREFETCH_LEAD_SEC) return;
    const next = this.loopMode === 'track' ? this.current
      : this.tracks[0] ?? (this.loopMode === 'queue' ? this.current : null);
    if (this.prewarm && !this.prewarm.matches(next?.url, 0, this.volume)) this.clearPrewarm();
    if (!next || next.savedPlayback?.paused) return;
    // Retry on the next timer tick. User requests and queue transitions bypass this guard.
    if (cpuBusy()) {
      noteWork('prefetch-deferred');
      return;
    }
    const signal = attempt.controller.signal;
    if (!next.url && next.source === 'spotify' && attempt.spotifyLookup !== next) {
      noteWork('spotify-prefetch');
      attempt.spotifyLookup = next;
      void resolveSpotifyAudio(next, signal).then(() => {
        if (attempt === this.attempt && next.url) this.maybePrefetchNext();
      }).catch(() => {}); // Playback retries a failed speculative lookup.
    }
    if (!next.url) return;
    if (left <= PREWARM_LEAD_SEC && left > 0 && streams.used < streams.limit && !this.prewarm) {
      // URL-only prefetch has no pipeline handle. Don't retry it every timer tick.
      if (!config.prewarmAudio && attempt.finalPrefetchUrl === next.url) return;
      noteWork(config.prewarmAudio ? 'prewarm' : 'url-prefetch');
      attempt.finalPrefetchUrl = next.url;
      this.prewarmTrack(next);
    } else if (left > PREWARM_LEAD_SEC + 22 && attempt.prefetchedUrl !== next.url) {
      noteWork('url-prefetch');
      attempt.prefetchedUrl = next.url;
      prefetchDirectAudioUrl(next.url, { allowYtDlpFallback: false, signal });
    }
  }

  startPanelTimer() {
    this.clearPanelTimer();
    if (!this.nowPlayingMessage || this.destroyed || this.paused) return;
    this.panelTimer = setInterval(() => {
      if (this.destroyed || this.paused || !this.current || !this.nowPlayingMessage) {
        this.clearPanelTimer();
        return;
      }
      void this.refreshPanel();
    }, 20_000);
    this.panelTimer.unref?.();
  }

  panelState() {
    if (this.destroyed) return 'stopped';
    if (!this.current) return 'ended';
    if (this.paused) return 'paused';
    return this.player.state.status === AudioPlayerStatus.Playing ? 'playing' : 'preparing';
  }

  refreshPanel({ state, trackOverride } = {}) {
    const msg = this.nowPlayingMessage;
    if (!msg || typeof msg.edit !== 'function') return null;
    const payload = buildNowPlayingPayload(this, {
      state: state ?? this.panelState(),
      formatDuration,
      trackOverride: trackOverride ?? this.current ?? this.lastTrack,
      includeBannerFile: false,
    });
    return Promise.resolve(msg.edit({ ...payload, allowedMentions: { parse: [] } })).catch(() => {
      if (this.nowPlayingMessage === msg) {
        this.nowPlayingMessage = null;
        this.clearPanelTimer();
      }
      return null;
    });
  }

  retirePanel(state = 'ended') {
    const msg = this.nowPlayingMessage;
    const track = this.current ?? this.lastTrack;
    this.nowPlayingMessage = null;
    this.advancedExpanded = false;
    this.clearPanelTimer();
    if (!msg || typeof msg.edit !== 'function' || !track) return;
    const payload = buildNowPlayingPayload(this, {
      state,
      formatDuration,
      trackOverride: track,
      includeBannerFile: false,
    });
    void Promise.resolve(msg.edit({ ...payload, allowedMentions: { parse: [] } })).catch(() => {});
  }

  connect(channel) { return connectVoice(this, channel); }

  get position() {
    return this.current?.durationSec ? this.offset + Math.floor((this.activeResource?.playbackDuration ?? 0) / 1000) : 0;
  }

  persist() {
    if (!this.destroyed) this.manager.save(this);
  }

  cleanupActiveStream() {
    this.stopPrefetchTimer();
    const previous = this.attempt;
    this.attempt = null;
    this.activeResource = null;
    previous?.controller.abort();
    this.activeCleanup?.();
    this.activeCleanup = null;
    this.player.stop(true);
  }

  enqueue(newTracks, { request = true } = {}) {
    const available = Math.max(0, config.maxQueueSize - this.tracks.length);
    if (available === 0) {
      throw new Error(`Queue is full (maximum ${config.maxQueueSize} tracks).`);
    }
    const added = newTracks.slice(0, available);
    // Only a silent restore can yield to /play. An ordinary request that is
    // buffering, a manual pause and a recovery already playing all keep FIFO.
    const prioritized = Boolean(request && added.length && this.current && this.restoring &&
      !this.attempt?.announced && !this.attempt?.startRecorded && !this.activeResource?.playbackDuration);
    let position = this.tracks.length + 1;
    if (prioritized) {
      const previous = this.current;
      const offset = this.position;
      const sameTrack = (previous.url && previous.url === added[0].url) ||
        (previous.displayUrl && previous.displayUrl === added[0].displayUrl);
      this.clearPrewarm();
      this.cleanupActiveStream();
      if (!sameTrack) {
        this.tracks.unshift({ ...previous, savedPlayback: { offset, paused: this.paused, loopMode: this.loopMode } });
      }
      this.current = added[0];
      this.tracks.unshift(...added.slice(1));
      this.restoring = false;
      this.paused = false;
      this.offset = 0;
      this.loopMode = 'off';
    } else {
      // Later requests must not get stranded behind a parked, paused session.
      const parked = this.tracks.findIndex(track => track.savedPlayback?.paused);
      if (parked !== -1) position = parked + 1;
      this.tracks.splice(position - 1, 0, ...added);
    }
    this.persist();

    const shouldStart = prioritized || (!this.current && this.player.state.status === AudioPlayerStatus.Idle);
    if (shouldStart) this.consecutiveFailures = 0;
    if (!shouldStart) {
      // Do not wait for the next two-second tick when the first successor arrives.
      if (this.prefetchTimer && added.length && this.tracks.length === added.length) {
        this.maybePrefetchNext();
      }
      void this.refreshPanel();
    }
    return {
      ...(prioritized ? { prioritized: true } : {}),
      addedCount: added.length,
      truncated: newTracks.length > added.length,
      started: shouldStart,
      position: shouldStart ? 0 : position,
    };
  }

  finish(reason) {
    if (this.destroyed || (!this.attempt && !(reason === 'skip' && this.paused))) return;
    const transitionStartedAt = Date.now();
    const track = this.current;
    const played = this.activeResource?.playbackDuration ?? 0;
    if (reason === 'end' && played === 0 && this.attempt?.usedDirect && !this.attempt.retriedDirect) {
      this.retryDirectFallback(this.attempt);
      return;
    }
    const finalReason = reason === 'end' && played === 0 ? 'error' : reason;
    const activeAttempt = this.attempt;
    if (finalReason === 'error' && activeAttempt?.kind && !activeAttempt.startRecorded) {
      playbackMetrics.record(activeAttempt.kind, null);
    }
    if (activeAttempt && !activeAttempt.loggedSummary && (activeAttempt.announced || played > 0 || finalReason === 'error')) {
      activeAttempt.loggedSummary = true;
      const stats = activeAttempt.getStats?.();
      const mode = stats?.mode ?? (activeAttempt.usedDirect ? 'direct' : 'pipe');
      const bufCount = activeAttempt.bufferCount ?? 0;
      const bufMs = activeAttempt.bufferTotalMs ?? 0;
      const autoPause = activeAttempt.autoPausedCount ?? 0;
      const stallPart = stats ? ` stalls=${stats.stallCount} maxGap=${stats.maxGapMs}ms kb=${Math.round(stats.bytes / 1024)}` : '';
      const ping = formatVoicePing(this.connection);
      const frames = ` emptyReads=${activeAttempt.emptyReads ?? 0} lateReads=${activeAttempt.lateReads ?? 0} maxReadGap=${activeAttempt.maxReadGap ?? 0}ms`;
      console.log(`[play] ${this.guildId} summary reason=${finalReason} mode=${mode} played=${Math.round(played / 1000)}s buf=${bufCount} bufMs=${bufMs} autoPause=${autoPause}${stallPart}${frames}${ping ? ` ${ping}` : ''}`);
    }
    this.restoring = false;
    this.lastTrack = track;
    this.retirePanel('ended');
    this.cleanupActiveStream();
    this.current = null;
    this.offset = 0;
    this.paused = false;
    reason = finalReason;
    if (played >= 10_000) this.consecutiveFailures = 0;
    if (reason === 'error') {
      this.safeSend('Playback failed. Check the source and audio tools.');
      if (++this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        this.safeSend('Queue cleared after five consecutive failures. Staying in voice.');
        this.tracks.length = 0;
        this.consecutiveFailures = 0;
      }
    } else if (reason === 'end') {
      this.consecutiveFailures = 0;
      if (this.loopMode === 'track') this.tracks.unshift(track);
      if (this.loopMode === 'queue') this.tracks.push(track);
    } else if (reason === 'skip' && this.loopMode === 'queue' && this.tracks.length) {
      this.tracks.push(track);
    }
    this.playNext('transition', transitionStartedAt);
  }

  retryDirectFallback(attempt) {
    if (this.destroyed || this.attempt !== attempt || attempt.retriedDirect || !this.current) return false;
    const resumeAt = this.position;
    if (this.current.url) invalidateDirectAudioUrl(this.current.url);
    console.warn(`[play] ${this.guildId} direct stream failed at ${resumeAt}s, retrying via yt-dlp pipe`);
    const wasAnnounced = Boolean(attempt.announced);
    this.clearPrewarm();
    this.cleanupActiveStream();
    this.offset = resumeAt;
    this.paused = false;
    this.persist();
    const nextAttempt = {
      controller: new AbortController(),
      startedAt: wasAnnounced ? Date.now() : attempt.startedAt,
      kind: wasAnnounced ? 'retry' : attempt.kind,
      announced: wasAnnounced,
      retriedDirect: true,
      skipDirect: true,
      usedDirect: false,
    };
    this.attempt = nextAttempt;
    this.playTrack(this.current, nextAttempt).catch(error => {
      if (this.attempt !== nextAttempt) return;
      if (error.code === 'BUSY') {
        playbackMetrics.record(nextAttempt.kind, null);
        console.warn(`[play] ${this.guildId} direct fallback busy`);
        this.safeSend('All audio slots are busy. Use /resume to retry.');
        this.paused = true;
        this.cleanupActiveStream();
        this.persist();
        return;
      }
      console.warn(`[play] ${this.guildId} direct fallback failed: ${String(error?.message ?? error).slice(0, 200)}`);
      this.finish('error');
    });
    return true;
  }

  playNext(kind = 'resume', startedAt = Date.now()) {
    if (this.destroyed || this.attempt || this.paused) return;
    this.current ??= this.tracks.shift() ?? null;
    const saved = this.current?.savedPlayback;
    if (saved) {
      delete this.current.savedPlayback;
      this.offset = saved.offset;
      this.loopMode = saved.loopMode;
      this.restoring = true;
      if (saved.paused) {
        this.clearPrewarm();
        this.paused = true;
        this.persist();
        this.safeSend('Saved session paused. Use /resume to continue or /play to start another track.');
        return;
      }
    }
    this.persist();
    if (!this.current) {
      this.clearPrewarm();
      this.lastTrack = null;
      console.log(`[voice] ${this.guildId} idle, staying connected`);
      return;
    }
    const attempt = { controller: new AbortController(), startedAt, kind };
    this.attempt = attempt;
    this.playTrack(this.current, attempt).catch(error => {
      if (this.attempt !== attempt) return;
      if (error.code === 'BUSY') {
        playbackMetrics.record(attempt.kind, null);
        console.warn(`[play] ${this.guildId} audio slots busy`);
        this.safeSend('All audio slots are busy. Use /resume to retry.');
        this.paused = true;
        this.cleanupActiveStream();
        this.persist();
        return;
      }
      console.warn(`[play] ${this.guildId} playNext failed: ${String(error?.message ?? error).slice(0, 200)}`);
      this.finish('error');
    });
  }

  async playTrack(track, attempt) {
    const signal = attempt.controller.signal;
    // Resolve Spotify tracks lazily so loading a playlist does not burst YouTube requests.
    if (!track.url && track.source === 'spotify') await resolveSpotifyAudio(track, signal);

    if (this.destroyed) return;
    if (!track.url) throw new Error(`Missing audio URL for "${track.title}".`);

    const pipelineOpts = {
      signal,
      offset: this.offset,
      volume: this.volume,
      skipDirect: Boolean(attempt.skipDirect),
      extraBuffer: Date.now() < (this.bufferBoostUntil ?? 0),
      paused: () => this.paused || this.player.state.status === AudioPlayerStatus.AutoPaused,
      onLog: message => console.warn(`[${this.guildId}] ${message}`),
      startedAt: attempt.startedAt,
      fail: info => {
        if (this.attempt !== attempt) return;
        if ((info?.fromDirect ?? attempt.usedDirect) && !attempt.retriedDirect) {
          this.retryDirectFallback(attempt);
          return;
        }
        this.finish('error');
      }
    };
    let prewarmed = null;
    if (!attempt.skipDirect && this.prewarm) {
      const candidate = this.prewarm;
      this.prewarm = null;
      if (candidate.matches(track.url, this.offset, this.volume)) {
        prewarmed = await candidate.take(pipelineOpts);
        if (prewarmed) console.log(`[play] ${this.guildId} prewarm=hit`);
      } else {
        candidate.cancel();
      }
    }
    const { stream, cleanup, outputFormat, ready, isDirect, getStats } = prewarmed ?? await spawnAudioPipeline(track.url, pipelineOpts);
    // A direct decoder can switch to a pipe after the resource is attached.
    Object.defineProperty(attempt, 'usedDirect', { configurable: true, get: () => Boolean(isDirect?.()) });
    attempt.getStats = getStats ?? null;
    if (this.attempt !== attempt) {
      cleanup();
      return;
    }

    this.activeCleanup = cleanup;
    if (ready) {
      await ready;
      if (this.attempt !== attempt || this.destroyed) {
        cleanup();
        return;
      }
    }
    const isOggOpus = outputFormat === 'ogg-opus';
    const resource = createAudioResource(stream, {
      inputType: isOggOpus ? StreamType.OggOpus : StreamType.Raw,
      inlineVolume: !isOggOpus,
    });
    if (!isOggOpus) resource.volume?.setVolumeLogarithmic(this.volume / 100);
    // Measure reads by the voice player, not FFmpeg's bursty stdout writes.
    const read = resource.read.bind(resource);
    resource.read = () => {
      const now = performance.now();
      const gap = now - (attempt.lastReadAt ?? now);
      attempt.lastReadAt = now;
      if (gap >= 50) {
        noteWork('late-frame');
        attempt.lateReads = (attempt.lateReads ?? 0) + 1;
        attempt.maxReadGap = Math.max(attempt.maxReadGap ?? 0, Math.round(gap));
      }
      const packet = read();
      if (!packet && !resource.ended) {
        noteWork('empty-frame');
        attempt.emptyReads = (attempt.emptyReads ?? 0) + 1;
        this.bufferBoostUntil = Date.now() + 300_000;
      }
      return packet;
    };
    this.activeResource = resource;

    this.player.play(resource);
  }

  announce(track) {
    try {
      if (!track) return;
      this.lastTrack = track;
      this.retirePanel('ended');
      this.advancedExpanded = false;
      const payload = buildNowPlayingPayload(this, {
        state: this.paused ? 'paused' : 'playing',
        formatDuration,
        trackOverride: track,
        includeBannerFile: true,
      });
      const sent = this.safeSend(payload);
      if (sent?.then) {
        void sent.then(msg => {
          if (!msg || typeof msg.edit !== 'function') return;
          if (this.destroyed || this.current !== track) {
            const retired = buildNowPlayingPayload(this, {
              state: this.destroyed ? 'stopped' : 'ended',
              formatDuration,
              trackOverride: track,
              includeBannerFile: false,
            });
            void Promise.resolve(msg.edit({ ...retired, allowedMentions: { parse: [] } })).catch(() => {});
            return;
          }
          this.nowPlayingMessage = msg;
          this.startPanelTimer();
        });
      }
    } catch {
      this.safeSend('Playback started.');
    }
  }

  pause() {
    if (this.paused || !this.player.pause(true)) return false;
    this.restoring = false;
    this.paused = true;
    this.stopPrefetchTimer();
    this.clearPrewarm();
    this.clearPanelTimer();
    this.persist();
    void this.refreshPanel({ state: 'paused' });
    return true;
  }

  resume() {
    if (!this.paused || !this.current) return false;
    if (this.attempt && !this.player.unpause()) return false;
    this.restoring = false;
    this.paused = false;
    if (!this.attempt) this.playNext();
    else {
      this.persist();
      this.startPanelTimer();
      this.startPrefetchTimer();
      void this.refreshPanel({ state: 'playing' });
    }
    return true;
  }

  skip() {
    if (!this.current) return false;
    if (!this.attempt && !this.paused) return false;
    this.finish('skip');
    return true;
  }

  setVolume(level) {
    const clamped = Math.min(150, Math.max(1, Math.round(level)));
    if (this.volume !== clamped) this.clearPrewarm();
    this.volume = clamped;
    this.activeResource?.volume?.setVolumeLogarithmic(clamped / 100);
    this.persist();
    void this.refreshPanel();
    return clamped;
  }

  setLoopMode(mode) {
    if (!["off", "track", "queue"].includes(mode)) {
      throw new Error("Loop mode must be off, track, or queue.");
    }
    this.loopMode = mode;
    if (this.prefetchTimer) this.maybePrefetchNext();
    this.persist();
    void this.refreshPanel();
    return mode;
  }

  shuffle() {
    for (let i = this.tracks.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [this.tracks[i], this.tracks[j]] = [this.tracks[j], this.tracks[i]];
    }
    if (this.prefetchTimer) this.maybePrefetchNext();
    this.persist();
    void this.refreshPanel();
    return this.tracks.length;
  }

  setPrewarm(prewarm) {
    if (this.prewarm && this.prewarm !== prewarm) this.prewarm.cancel();
    this.prewarm = prewarm ?? null;
  }

  prewarmTrack(track, { offset = 0, volume = this.volume } = {}) {
    if (!track?.url || this.destroyed) return null;
    if (!config.prewarmAudio) {
      prefetchDirectAudioUrl(track.url, { allowYtDlpFallback: false });
      return null;
    }
    if (this.prewarm?.matches(track.url, offset, volume)) return this.prewarm;
    this.clearPrewarm();
    const prewarm = createPrewarmPipeline(track.url, {
      extraBuffer: Date.now() < (this.bufferBoostUntil ?? 0),
      offset,
      volume,
      onLog: message => console.warn(`[${this.guildId}] ${message}`),
    });
    this.prewarm = prewarm;
    return prewarm;
  }

  clearPrewarm() {
    if (this.prewarm) {
      this.prewarm.cancel();
      this.prewarm = null;
    }
  }

  stopPlayback() {
    this.restoring = false;
    this.clearPrewarm();
    this.retirePanel('stopped');
    this.cleanupActiveStream();
    this.tracks = [];
    this.current = null;
    this.lastTrack = null;
    this.offset = 0;
    this.paused = false;
    this.loopMode = 'off';
    this.consecutiveFailures = 0;
    this.advancedExpanded = false;
  }

  destroy(preserve = false, { cancelJobs = true } = {}) {
    if (this.destroyed) return;
    if (preserve && (this.current || this.tracks.length)) this.persist();
    else if (!preserve) this.manager.clear(this.guildId);
    if (cancelJobs) this.manager.jobs.cancel(this.guildId);
    this.destroyed = true;
    this.afk = false;
    this.stopPlayback();
    if (this.connection && this.connection.state.status !== 'destroyed') {
      try {
        this.connection.destroy();
      } catch {}
    }
    this.connection = null;
    if (this.manager.get(this.guildId) === this) this.manager.queues.delete(this.guildId);
  }
}
