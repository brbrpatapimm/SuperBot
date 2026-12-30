import { monitor } from './health.js';
import { handleAfk } from './afk.js';
import { MusicManager } from './manager.js';
import { openStore } from './storage.js';
import { queuePage } from './queue-page.js';
import { handleComponentInteraction } from './interactions.js';
import { buildHelpPayload, buildNowPlayingPayload, buildQueueComponents } from './ui.js';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  PermissionsBitField,
} from "discord.js";
import { config, validateBotConfig } from "./config.js";
import { formatDuration, resolveSpotifyAudio } from './player.js';
import { playbackMetrics } from './playback-metrics.js';
import { isSpotifyInput, resolveSpotify } from "./spotify.js";
import { createPrewarmPipeline, extractYouTubeVideoId, isYouTubeUrl, looksLikeUrl, resolveYouTube } from "./youtube.js";

validateBotConfig();

const client = new Client({
  allowedMentions: { parse: [], repliedUser: false },
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});

const music = new MusicManager(await openStore(config.queueDb));
const shutdown = monitor(client, music);

function replyEphemeral(interaction, content) {
  if (interaction.deferred || interaction.replied) {
    return interaction.editReply({ content });
  }
  return interaction.reply({ content, flags: MessageFlags.Ephemeral });
}

function checkSameVoiceChannel(interaction, queue) {
  const memberChannel = interaction.member?.voice?.channel;
  if (!memberChannel) {
    return "Join a voice channel first.";
  }
  if (queue?.voiceChannelId && memberChannel.id !== queue.voiceChannelId) {
    return "Join the same voice channel as the bot.";
  }
  return null;
}

function queueShortcutRow(count) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("sb:queue")
      .setLabel(count > 0 ? `Queue (${count})` : "Queue")
      .setStyle(ButtonStyle.Secondary)
  );
}

async function handlePlay(interaction, queryOverride) {
  const startedAt = Date.now();
  const memberChannel = interaction.member?.voice?.channel;
  if (!memberChannel) {
    await replyEphemeral(interaction, "Join a voice channel before using `/play`.");
    return;
  }

  const botMember = interaction.guild?.members?.me;
  const perms = memberChannel.permissionsFor(botMember ?? client.user);
  if (
    !perms?.has(PermissionsBitField.Flags.Connect) ||
    !perms?.has(PermissionsBitField.Flags.Speak)
  ) {
    await replyEphemeral(
      interaction,
      "The bot lacks **Connect** or **Speak** permission in that voice channel."
    );
    return;
  }

  const id = interaction.guildId;
  const job = music.reserve(id, memberChannel.id);
  const valid = () => interaction.member?.voice?.channelId === memberChannel.id;
  let prewarm = null;
  const preparation = new AbortController();
  const cancelPrewarm = () => {
    preparation.abort();
    if (prewarm) {
      prewarm.cancel();
      prewarm = null;
    }
  };
  let acknowledgement;
  const onJobAbort = () => cancelPrewarm();
  job.signal.addEventListener('abort', onJobAbort, { once: true });
  try {
    acknowledgement = interaction.reply({ content: 'Preparing audio…' }).then(() => {
      const elapsed = Date.now() - startedAt;
      playbackMetrics.record('ack', elapsed);
      console.log(`[play] ${id} ack=${elapsed}ms`);
      return null;
    }, error => {
      cancelPrewarm();
      playbackMetrics.record('ack', null);
      return error;
    });
    job.signal.throwIfAborted();
    const query = (queryOverride ?? interaction.options.getString('query', true)).trim();
    const by = interaction.user.tag ?? interaction.user.username;
    const count = music.get(id)?.tracks.length ?? music.saved.get(id)?.tracks.length ?? 0;
    const remaining = config.maxQueueSize - count;
    if (remaining <= 0) throw Error('Queue full. Use /resume or /stop.');
    const isSpotify = isSpotifyInput(query);
    if (looksLikeUrl(query) && !isSpotify && !isYouTubeUrl(query)) {
      throw new Error('Unsupported URL. Use a YouTube or Spotify link.');
    }
    const source = isSpotify ? 'spotify' : 'youtube';
    const resolve = isSpotify ? resolveSpotify : resolveYouTube;
    const request = interaction.commandName === 'play';
    const willPlayNow = !music.get(id)?.current && !music.saved.get(id)?.current;
    // Start metadata and voice while Discord acknowledges the request.
    // Commit the queue only after the acknowledgement succeeds.
    const resolveStartedAt = startedAt;
    const resolveTask = resolve(query, by, remaining, job.signal).then(
      res => {
        console.log(`[play] ${id} resolve=${source} tracks=${res?.tracks?.length ?? 0} ${Date.now() - resolveStartedAt}ms`);
        return res;
      },
      err => {
        const detail = err?.name === 'AbortError' ? 'aborted' : (err?.message ?? err?.name ?? 'unknown');
        console.warn(`[play] ${id} resolve=${source} failed ${Date.now() - resolveStartedAt}ms: ${String(detail).slice(0, 200)}`);
        throw err;
      }
    );
    const attachSettled = music.attach(job, memberChannel, interaction.channel, valid, { request }).then(
      value => {
        console.log(`[play] ${id} attached=${Date.now() - startedAt}ms`);
        return { status: 'fulfilled', value };
      },
      reason => {
        cancelPrewarm();
        return { status: 'rejected', reason };
      }
    );
    let result;
    try {
      const canWarm = () => {
        const q = music.get(id);
        const saved = music.saved.get(id);
        if (preparation.signal.aborted || !valid() || q?.destroyed) return false;
        if (request && (!q || q.restoring) && !q?.attempt && !q?.activeResource) return true;
        return willPlayNow && !q?.current && !saved?.current && !q?.paused &&
          !saved?.paused && !q?.tracks.length && !saved?.tracks.length;
      };
      const warm = url => createPrewarmPipeline(url, {
        extraBuffer: Date.now() < (music.get(id)?.bufferBoostUntil ?? 0),
        offset: 0,
        volume: music.get(id)?.volume ?? music.saved.get(id)?.volume ?? config.defaultVolume,
        onLog: message => console.warn('[' + id + '] ' + message),
      });
      // Only a single foreground reservation may start before metadata arrives.
      const videoId = !isSpotify && extractYouTubeVideoId(query);
      if (videoId && !config.innerTubeDirect && music.jobs.map.get(id)?.size === 1 && canWarm()) {
        prewarm = warm('https://www.youtube.com/watch?v=' + videoId);
      }
      result = await resolveTask;
      await job.wait();
      const first = result.tracks[0];
      if (canWarm() && first?.source === 'spotify' && !first.url) {
        await resolveSpotifyAudio(first, preparation.signal).catch(() => {});
      }
      if (prewarm && (!canWarm() || prewarm.url !== first?.url)) {
        prewarm.cancel();
        prewarm = null;
      }
      if (!prewarm && first?.url && canWarm()) prewarm = warm(first.url);
      const replyError = await acknowledgement;
      if (replyError) throw replyError;
    } catch (resolveErr) {
      cancelPrewarm();
      // Finish the voice reservation in FIFO order, even if the song lookup failed.
      await attachSettled;
      throw resolveErr;
    }
    const first = result.tracks[0];
    const attachOutcome = await attachSettled;
    if (attachOutcome.status === 'rejected') throw attachOutcome.reason;
    const queue = attachOutcome.value;
    job.signal.throwIfAborted();
    if (!valid() || queue.destroyed) throw Error('The session changed.');
    const avatarUrl =
      typeof interaction.user.displayAvatarURL === "function"
        ? interaction.user.displayAvatarURL({ extension: "png", size: 256 })
        : null;
    if (avatarUrl) {
      for (const track of result.tracks) {
        if (track && !track.requestedByAvatar) track.requestedByAvatar = avatarUrl;
      }
    }
    const info = queue.enqueue(result.tracks, { request });
    console.log(`[play] ${id} action=${info.started ? 'start' : 'queue'} paused=${queue.paused} position=${info.position} restored=${Boolean(info.prioritized)}`);
    if (info.started) {
      if (prewarm) {
        job.signal.removeEventListener('abort', onJobAbort);
        queue.setPrewarm(prewarm);
        prewarm = null;
      }
      queue.playNext('request', startedAt);
    } else {
      cancelPrewarm();
    }
    job.signal.throwIfAborted();
    const label = String(result.label).slice(0, 250);
    const note = music.failed.has(id) ? ' Session storage is pending.' : '';
    job.release();
    const pausedNote = queue.paused ? ' Session is paused — use `/resume` to play.' : '';
    if (info.addedCount === 1 && first) {
      const title = String(first.title).slice(0, 250);
      const dur = formatDuration(first.durationSec);
      const starting = !queue.paused && info.started;
      const content = starting
        ? `Starting **${title}** (${dur})${note}`
        : `Queued **#${info.position}** · **${title}** (${dur})${pausedNote}${note}`;
      await interaction.editReply(
        starting ? { content } : { content, components: [queueShortcutRow(queue.tracks.length)] }
      );
    } else {
      const extra = info.truncated ? ` (capped at ${config.maxQueueSize})` : '';
      await interaction.editReply({
        content: `Added **${info.addedCount} tracks** from **${label}** to the queue${extra}.${pausedNote}${note}`,
        components: [queueShortcutRow(queue.tracks.length)],
      });
    }
  } catch (error) {
    await acknowledgement;
    if (error.name === 'AbortError' && job.signal.aborted) throw Error('Request cancelled.');
    throw error;
  } finally {
    job.signal.removeEventListener('abort', onJobAbort);
    cancelPrewarm();
    job.release();
  }
}

client.once(Events.ClientReady, (readyClient) => {
  console.log(
    `SuperBot online as ${readyClient.user.tag} in ${readyClient.guilds.cache.size} server(s).`
  );
  music.recover(readyClient).catch(err => console.error('[recovery]', err.name));
});

client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  if (newState.id !== client.user?.id) return;
  const guild = newState.guild ?? oldState.guild;
  const queue = music.get(guild.id);
  if (!queue || !queue.voiceChannelId) return;

  // Retain the session if the bot disconnects from voice.
  if (oldState.channelId === queue.voiceChannelId && !newState.channelId) {
    queue.destroy(true);
    return;
  }

  // Track the new channel when the bot is moved.
  if (newState.channelId && newState.channelId !== queue.voiceChannelId) {
    queue.voiceChannelId = newState.channelId;
    if (queue.current || queue.tracks.length) queue.persist();
  }

});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.guildId || music.closing) return;
  if (!interaction.isChatInputCommand()) {
    await handleComponentInteraction(interaction, music);
    return;
  }

  try {
    const id = interaction.guildId;
    let queue = music.get(id);
    if (!queue && interaction.commandName === 'queue' && music.saved.has(id) && !interaction.options.getString('song')?.trim()) {
      const state = music.saved.get(id);
      const page = queuePage(state, 1, formatDuration);
      page.title += ' · Saved';
      await interaction.reply({
        embeds: [page],
        components: buildQueueComponents(state, 1, { saved: true }),
      });
      return;
    }
    if (!queue && interaction.commandName === 'resume' && music.saved.has(id)) {
      const channel = interaction.member?.voice?.channel;
      if (!channel || channel.id !== music.channel(id)) throw Error('Join the voice channel of the saved session first.');
      const job = music.reserve(id, channel.id);
      try {
        await interaction.deferReply();
        queue = await music.attach(job, channel, interaction.channel, () => interaction.member?.voice?.channelId === channel.id, { resume: true });
        job.signal.throwIfAborted();
        if (queue.paused && !queue.resume()) throw Error('Could not resume the session.');
        await interaction.editReply('Session restored. Preparing audio.');
        return;
      } finally { job.release(); }
    }

    switch (interaction.commandName) {
      case "afk":
        await handleAfk(interaction, music);
        return;

      case "play":
        await handlePlay(interaction);
        return;

      case "pause": {
        if (!queue?.current) {
          await replyEphemeral(interaction, "Nothing is currently playing.");
          return;
        }
        const err = checkSameVoiceChannel(interaction, queue);
        if (err) {
          await replyEphemeral(interaction, err);
          return;
        }
        if (!queue.pause()) throw Error('The track is not ready or is already paused.');
        await interaction.reply("Playback paused.");
        return;
      }

      case "resume": {
        if (!queue?.current) {
          await replyEphemeral(interaction, "Nothing is paused.");
          return;
        }
        const err = checkSameVoiceChannel(interaction, queue);
        if (err) {
          await replyEphemeral(interaction, err);
          return;
        }
        if (!queue.resume()) throw Error('The track is not paused.');
        await interaction.reply("Playback resumed.");
        return;
      }

      case "skip": {
        if (!queue?.current && !queue?.tracks.length) {
          await replyEphemeral(interaction, "Nothing to skip.");
          return;
        }
        const err = checkSameVoiceChannel(interaction, queue);
        if (err) {
          await replyEphemeral(interaction, err);
          return;
        }
        const skippedTitle = String(queue.current?.title ?? 'track').slice(0, 250);
        if (!queue.skip()) throw Error('Nothing to skip.');
        await interaction.reply(`Skipped **${skippedTitle}**.`);
        return;
      }

      case "stop": {
        const target = music.channel(id);
        if (!target) throw Error('No active session or search.');
        const detached = !queue;
        const admin = interaction.memberPermissions?.has(PermissionsBitField.Flags.ManageGuild);
        if (interaction.member?.voice?.channelId !== target && !(detached && admin)) {
          throw Error('Join the voice channel for this session first.');
        }
        const stopped = music.stop(id);
        const results = await Promise.allSettled([stopped, interaction.deferReply()]);
        for (const result of results) if (result.status === 'rejected') throw result.reason;
        await interaction.editReply(queue?.afk
          ? 'Stopped playback and cleared the queue. AFK is on. Use /afk enabled:false to leave voice.'
          : 'Stopped playback and cleared the queue.');
        return;
      }

      case "queue": {
        const song = interaction.options.getString('song')?.trim();
        if (song) {
          await handlePlay(interaction, song);
          return;
        }
        if (!queue || (!queue.current && queue.tracks.length === 0)) {
          await replyEphemeral(interaction, "The queue is empty.");
          return;
        }
        const page = queuePage(queue, 1, formatDuration);
        await interaction.reply({
          embeds: [page],
          components: buildQueueComponents(queue, 1),
        });
        return;
      }

      case "nowplaying": {
        if (!queue?.current) {
          await replyEphemeral(interaction, "Nothing is currently playing.");
          return;
        }
        await interaction.reply(
          buildNowPlayingPayload(queue, { state: queue.panelState(), formatDuration })
        );
        return;
      }

      case "volume": {
        if (!queue) {
          await replyEphemeral(interaction, "The bot is not playing right now.");
          return;
        }
        const err = checkSameVoiceChannel(interaction, queue);
        if (err) {
          await replyEphemeral(interaction, err);
          return;
        }
        const level = interaction.options.getInteger("level", true);
        const applied = queue.setVolume(level);
        const note = queue.activeResource && !queue.activeResource.volume ? ' (applies on the next track)' : '';
        await interaction.reply(`Volume set to **${applied}%**${note}.`);
        return;
      }

      case "loop": {
        if (!queue) {
          await replyEphemeral(interaction, "The bot is not playing right now.");
          return;
        }
        const err = checkSameVoiceChannel(interaction, queue);
        if (err) {
          await replyEphemeral(interaction, err);
          return;
        }
        const mode = interaction.options.getString("mode", true);
        queue.setLoopMode(mode);
        await interaction.reply(`Loop mode set to **${mode}**.`);
        return;
      }

      case "shuffle": {
        if (!queue || queue.tracks.length < 2) {
          await replyEphemeral(interaction, "Need at least 2 queued tracks to shuffle.");
          return;
        }
        const err = checkSameVoiceChannel(interaction, queue);
        if (err) {
          await replyEphemeral(interaction, err);
          return;
        }
        const count = queue.shuffle();
        await interaction.reply(`Shuffled **${count} tracks** in the queue.`);
        return;
      }

      case "help": {
        await interaction.reply({
          ...buildHelpPayload("overview"),
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      default:
        await replyEphemeral(interaction, "Unknown command.");
    }
  } catch (err) {
    console.error(`[cmd:${interaction.commandName}]`, err?.message ?? err);
    const msg = err instanceof Error ? err.message.slice(0, 1800) : 'An unexpected error occurred.';
    await replyEphemeral(interaction, msg).catch(() => {});
  }
});

process.once('SIGINT', () => shutdown());
process.once('SIGTERM', () => shutdown());
client.login(config.discordToken).catch(err => {
  console.error('Discord login failed', err.name);
  shutdown(1);
});
