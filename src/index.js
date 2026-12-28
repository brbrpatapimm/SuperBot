import { AudioPlayerStatus } from '@discordjs/voice';
import { monitor } from './health.js';
import { MusicManager } from './manager.js';
import { openStore } from './storage.js';
import { queuePage } from './queue-page.js';
import {
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  MessageFlags,
  PermissionsBitField,
} from "discord.js";
import { config, validateBotConfig } from "./config.js";
import { formatDuration } from './player.js';
import { isSpotifyInput, resolveSpotify } from "./spotify.js";
import { extractYouTubeVideoId, isYouTubeUrl, looksLikeUrl, prefetchDirectAudioUrl, resolveYouTube } from "./youtube.js";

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

async function handlePlay(interaction) {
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
  try {
    await interaction.deferReply();
    job.signal.throwIfAborted();
    const query = interaction.options.getString('query', true).trim();
    const by = interaction.user.tag ?? interaction.user.username;
    const count = music.get(id)?.tracks.length ?? music.saved.get(id)?.tracks.length ?? 0;
    const remaining = config.maxQueueSize - count;
    if (remaining <= 0) throw Error('Queue full. Use /resume or /stop.');
    const isSpotify = isSpotifyInput(query);
    if (looksLikeUrl(query) && !isSpotify && !isYouTubeUrl(query)) {
      throw new Error('Unsupported URL. Use a YouTube or Spotify link.');
    }
    const resolve = isSpotify ? resolveSpotify : resolveYouTube;
    const hadQueue = Boolean(music.get(id));
    const willPlayNow = !music.get(id)?.current && !music.saved.get(id)?.current;
    if (willPlayNow && !isSpotify && extractYouTubeVideoId(query)) {
      prefetchDirectAudioUrl(query);
    }
    // Resolve metadata, prefetch direct audio URL, and join voice in parallel.
    const resolveTask = resolve(query, by, remaining, job.signal).then(res => {
      if (willPlayNow && res?.tracks?.[0]?.url) prefetchDirectAudioUrl(res.tracks[0].url);
      return res;
    });
    const [resolveOutcome, attachOutcome] = await Promise.allSettled([
      resolveTask,
      music.attach(job, memberChannel, interaction.channel, valid),
    ]);
    if (resolveOutcome.status === 'rejected') {
      if (attachOutcome.status === 'fulfilled') {
        const q = attachOutcome.value;
        if (!hadQueue && !q.current && !q.tracks.length) q.destroy(true, { cancelJobs: false });
      }
      throw resolveOutcome.reason;
    }
    if (attachOutcome.status === 'rejected') throw attachOutcome.reason;
    const result = resolveOutcome.value;
    const queue = attachOutcome.value;
    job.signal.throwIfAborted();
    if (!valid() || queue.destroyed) throw Error('The session changed.');
    const info = queue.enqueue(result.tracks);
    if (info.started) queue.playNext();
    job.signal.throwIfAborted();
    const label = String(result.label).slice(0, 250);
    const note = music.failed.has(id) ? ' Session storage is pending.' : '';
    job.release();
    const first = result.tracks[0];
    const pausedNote = queue.paused ? ' Session is paused — use `/resume` to play.' : '';
    let reply;
    if (info.addedCount === 1 && first) {
      const title = String(first.title).slice(0, 250);
      const dur = formatDuration(first.durationSec);
      reply = !queue.paused && info.started
        ? `Playing **${title}** (${dur}).`
        : `Added to queue (#${info.position}): **${title}** (${dur}).${pausedNote}`;
    } else {
      const extra = info.truncated ? ` (capped at ${config.maxQueueSize})` : '';
      reply = `Added **${info.addedCount} tracks** from **${label}** to the queue${extra}.${pausedNote}`;
    }
    await interaction.editReply(reply + note);
  } catch (error) {
    if (error.name === 'AbortError' && job.signal.aborted) throw Error('Request cancelled.');
    throw error;
  } finally {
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
  const guild = newState.guild ?? oldState.guild;
  const queue = music.get(guild.id);
  if (!queue || !queue.voiceChannelId) return;

  // Retain the session if the bot disconnects from voice.
  if (
    newState.id === client.user?.id &&
    oldState.channelId &&
    !newState.channelId
  ) {
    queue.destroy(true);
    return;
  }

  // Track the new channel when the bot is moved.
  if (newState.id === client.user?.id && newState.channelId) {
    queue.voiceChannelId = newState.channelId;
    if (queue.current || queue.tracks.length) queue.persist();
  }

  const channel = guild.channels.cache.get(queue.voiceChannelId);
  if (!channel || !("members" in channel)) return;

  const humans = channel.members.filter((m) => !m.user.bot).size;
  queue.setEmpty(humans === 0);
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand() || !interaction.guildId || music.closing) return;

  try {
    const id = interaction.guildId;
    let queue = music.get(id);
    if (!queue && interaction.commandName === 'queue' && music.saved.has(id)) {
      const state = music.saved.get(id);
      const page = queuePage(state, interaction.options.getInteger('page') ?? 1, formatDuration);
      page.title += ' · Saved';
      await interaction.reply({ embeds: [page] });
      return;
    }
    if (!queue && interaction.commandName === 'resume' && music.saved.has(id)) {
      const channel = interaction.member?.voice?.channel;
      if (!channel || channel.id !== music.channel(id)) throw Error('Join the voice channel of the saved session first.');
      const job = music.reserve(id, channel.id);
      try {
        await interaction.deferReply();
        queue = await music.attach(job, channel, interaction.channel, () => interaction.member?.voice?.channelId === channel.id);
        job.signal.throwIfAborted();
        if (queue.paused && !queue.resume()) throw Error('Could not resume the session.');
        await interaction.editReply('Session restored. Preparing audio.');
        return;
      } finally { job.release(); }
    }

    switch (interaction.commandName) {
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
        await interaction.editReply('Stopped playback and cleared the queue.');
        return;
      }

      case "queue": {
        if (!queue || (!queue.current && queue.tracks.length === 0)) {
          await replyEphemeral(interaction, "The queue is empty.");
          return;
        }
        const page = queuePage(queue, interaction.options.getInteger('page') ?? 1, formatDuration);
        await interaction.reply({ embeds: [page] });
        return;
      }

      case "nowplaying": {
        if (!queue?.current) {
          await replyEphemeral(interaction, "Nothing is currently playing.");
          return;
        }
        const track = queue.current;
        const status = queue.paused ? 'Paused' :
          queue.player.state.status === AudioPlayerStatus.Playing ? 'Playing' : 'Preparing';
        const embed = new EmbedBuilder()
          .setColor(track.source === "spotify" ? 0x1db954 : 0xff0000)
          .setTitle(status)
          .setDescription(
            track.displayUrl ? `[${track.title}](${track.displayUrl})` : track.title
          )
          .addFields(
            { name: "Artist / Channel", value: track.artist || "-", inline: true },
            { name: "Duration", value: formatDuration(track.durationSec), inline: true },
            { name: "Volume / Loop", value: `${queue.volume}% / ${queue.loopMode}`, inline: true }
          );
        if (track.thumbnail) embed.setThumbnail(track.thumbnail);
        await interaction.reply({ embeds: [embed] });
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
