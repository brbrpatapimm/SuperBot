import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} from "@discordjs/voice";
import { EmbedBuilder } from "discord.js";
import { config } from "./config.js";
import { resolveYouTube, spawnAudioPipeline } from "./youtube.js";

const MAX_CONSECUTIVE_FAILURES = 5;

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

export class GuildQueue {
  constructor(manager, guildId, textChannel) {
    this.manager = manager;
    this.guildId = guildId;
    this.textChannel = textChannel;
    this.voiceChannelId = null;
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
    this.idleTimer = null;
    this.isTransitioning = false;
    this.skipLoopOnce = false;
    this.destroyed = false;
    this.consecutiveFailures = 0;

    this.player.on(AudioPlayerStatus.Idle, () => {
      if (this.destroyed || this.isTransitioning) return;
      this.handleTrackEnd();
    });

    this.player.on("error", (err) => {
      console.error(`[player:${this.guildId}] error: ${err.message}`);
      this.safeSend(`Gagal memutar lagu: ${err.message}`);
      if (!this.destroyed && !this.isTransitioning) {
        this.consecutiveFailures += 1;
        this.cleanupActiveStream();
        if (this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          this.safeSend("Terlalu banyak lagu gagal diputar berurutan. Pemutaran dihentikan.");
          this.destroy();
          return;
        }
        this.current = null;
        this.playNext();
      }
    });
  }

  safeSend(payload) {
    if (!this.textChannel || this.destroyed) return;
    const message = typeof payload === "string" ? { content: payload } : payload;
    this.textChannel.send(message).catch(() => {});
  }

  async connect(voiceChannel) {
    if (
      this.connection &&
      this.voiceChannelId === voiceChannel.id &&
      this.connection.state.status !== VoiceConnectionStatus.Destroyed
    ) {
      return;
    }

    if (this.connection) {
      try {
        this.connection.destroy();
      } catch {}
    }

    this.voiceChannelId = voiceChannel.id;
    const connection = joinVoiceChannel({
      channelId: voiceChannel.id,
      guildId: voiceChannel.guild.id,
      adapterCreator: voiceChannel.guild.voiceAdapterCreator,
      selfDeaf: true,
      selfMute: false,
      daveEncryption: true,
    });

    this.connection = connection;
    connection.subscribe(this.player);

    connection.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
        ]);
      } catch {
        if (!this.destroyed) {
          this.destroy();
        }
      }
    });

    connection.on(VoiceConnectionStatus.Destroyed, () => {
      if (!this.destroyed) {
        this.destroy();
      }
    });

    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 15_000);
    } catch {
      this.destroy();
      throw new Error("Gagal terhubung ke ruang suara. Periksa izin Connect dan Speak bot.");
    }
  }

  cleanupActiveStream() {
    this.activeResource = null;
    if (this.activeCleanup) {
      const fn = this.activeCleanup;
      this.activeCleanup = null;
      fn();
    }
  }

  clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  scheduleIdleDisconnect(reason = "Antrean kosong") {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      if (this.destroyed) return;
      this.safeSend(`${reason}. Bot keluar dari ruang suara.`);
      this.destroy();
    }, config.idleDisconnectMs);
    this.idleTimer.unref();
  }

  enqueue(newTracks) {
    this.clearIdleTimer();
    const available = Math.max(0, config.maxQueueSize - this.tracks.length);
    if (available === 0) {
      throw new Error(`Antrean penuh (maksimal ${config.maxQueueSize} lagu).`);
    }
    const added = newTracks.slice(0, available);
    this.tracks.push(...added);

    const shouldStart = !this.current && this.player.state.status === AudioPlayerStatus.Idle;
    return {
      addedCount: added.length,
      truncated: newTracks.length > added.length,
      started: shouldStart,
      position: shouldStart ? 0 : this.tracks.length - added.length + 1,
    };
  }

  async handleTrackEnd() {
    this.cleanupActiveStream();
    if (!this.current) {
      await this.playNext();
      return;
    }

    if (this.skipLoopOnce) {
      this.skipLoopOnce = false;
      this.current = null;
      await this.playNext();
      return;
    }

    if (this.loopMode === "track") {
      await this.playTrack(this.current);
      return;
    }

    if (this.loopMode === "queue") {
      this.tracks.push({ ...this.current });
    }

    this.current = null;
    await this.playNext();
  }

  async playNext() {
    if (this.destroyed || this.isTransitioning) return;
    this.clearIdleTimer();

    if (this.tracks.length === 0) {
      this.current = null;
      this.cleanupActiveStream();
      this.scheduleIdleDisconnect("Antrean selesai");
      return;
    }

    const next = this.tracks.shift();
    await this.playTrack(next);
  }

  async playTrack(track) {
    if (this.destroyed) return;
    this.isTransitioning = true;
    this.cleanupActiveStream();
    this.clearIdleTimer();
    this.current = track;

    try {
      // Lazy resolve untuk lagu Spotify agar playlist tidak membebani YouTube sekaligus
      if (!track.url && track.source === "spotify" && track.query) {
        const resolved = await resolveYouTube(track.query, track.requestedBy, 1);
        const match = resolved.tracks[0];
        if (!match?.url) {
          throw new Error(`Tidak menemukan audio YouTube untuk "${track.title}".`);
        }
        track.url = match.url;
        if (!track.durationSec) track.durationSec = match.durationSec;
        if (!track.thumbnail) track.thumbnail = match.thumbnail;
      }

      if (this.destroyed) return;
      if (!track.url) throw new Error(`URL audio kosong untuk "${track.title}".`);

      const { stream, cleanup } = await spawnAudioPipeline(track.url);
      if (this.destroyed) {
        cleanup();
        return;
      }

      this.activeCleanup = cleanup;
      const resource = createAudioResource(stream, {
        inputType: StreamType.Raw,
        inlineVolume: true,
      });
      resource.volume?.setVolumeLogarithmic(this.volume / 100);
      this.activeResource = resource;

      this.player.play(resource);
      this.consecutiveFailures = 0;

      const embed = new EmbedBuilder()
        .setColor(track.source === "spotify" ? 0x1db954 : 0xff0000)
        .setTitle("Sedang memutar")
        .setDescription(
          track.displayUrl ? `[${track.title}](${track.displayUrl})` : track.title
        )
        .addFields(
          { name: "Artis/Channel", value: track.artist || "-", inline: true },
          { name: "Durasi", value: formatDuration(track.durationSec), inline: true },
          { name: "Diminta oleh", value: track.requestedBy || "-", inline: true }
        );
      if (track.thumbnail) embed.setThumbnail(track.thumbnail);
      this.safeSend({ embeds: [embed] });
    } catch (err) {
      this.cleanupActiveStream();
      this.consecutiveFailures += 1;
      this.safeSend(`Gagal memutar **${track.title}**: ${err.message}`);
      this.current = null;
      this.isTransitioning = false;

      if (this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        this.safeSend("Terlalu banyak kegagalan berurutan. Pemutaran dihentikan.");
        this.destroy();
        return;
      }
      await this.playNext();
      return;
    } finally {
      this.isTransitioning = false;
    }
  }

  pause() {
    return this.player.pause(true);
  }

  resume() {
    return this.player.unpause();
  }

  skip() {
    if (!this.current && this.tracks.length === 0) return false;
    if (this.loopMode === "track") {
      this.skipLoopOnce = true;
    }
    this.player.stop(true);
    return true;
  }

  setVolume(level) {
    const clamped = Math.min(150, Math.max(1, Math.round(level)));
    this.volume = clamped;
    this.activeResource?.volume?.setVolumeLogarithmic(clamped / 100);
    return clamped;
  }

  setLoopMode(mode) {
    if (!["off", "track", "queue"].includes(mode)) {
      throw new Error("Mode loop harus off, track, atau queue.");
    }
    this.loopMode = mode;
    return mode;
  }

  shuffle() {
    for (let i = this.tracks.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [this.tracks[i], this.tracks[j]] = [this.tracks[j], this.tracks[i]];
    }
    return this.tracks.length;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.clearIdleTimer();
    this.cleanupActiveStream();
    this.tracks = [];
    this.current = null;
    try {
      this.player.stop(true);
    } catch {}
    if (this.connection && this.connection.state.status !== VoiceConnectionStatus.Destroyed) {
      try {
        this.connection.destroy();
      } catch {}
    }
    this.connection = null;
    this.manager.delete(this.guildId);
  }
}

export class MusicManager {
  constructor() {
    this.queues = new Map();
  }

  get(guildId) {
    return this.queues.get(guildId) ?? null;
  }

  getOrCreate(guildId, textChannel) {
    let queue = this.queues.get(guildId);
    if (!queue) {
      queue = new GuildQueue(this, guildId, textChannel);
      this.queues.set(guildId, queue);
    } else if (textChannel) {
      queue.textChannel = textChannel;
    }
    return queue;
  }

  delete(guildId) {
    this.queues.delete(guildId);
  }

  destroyAll() {
    for (const queue of [...this.queues.values()]) {
      queue.destroy();
    }
  }
}