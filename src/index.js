import http from "node:http";
import {
  AudioPlayerStatus,
  VoiceConnectionStatus,
} from "@discordjs/voice";
import {
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  MessageFlags,
  PermissionsBitField,
} from "discord.js";
import { config, validateBotConfig } from "./config.js";
import { MusicManager, formatDuration } from "./player.js";
import { isSpotifyInput, resolveSpotify } from "./spotify.js";
import { resolveYouTube } from "./youtube.js";

validateBotConfig();

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});

const music = new MusicManager();

function replyEphemeral(interaction, content) {
  if (interaction.deferred || interaction.replied) {
    return interaction.editReply({ content });
  }
  return interaction.reply({ content, flags: MessageFlags.Ephemeral });
}

function checkSameVoiceChannel(interaction, queue) {
  const memberChannel = interaction.member?.voice?.channel;
  if (!memberChannel) {
    return "Kamu harus masuk ke ruang suara terlebih dahulu.";
  }
  if (queue?.voiceChannelId && memberChannel.id !== queue.voiceChannelId) {
    return "Kamu harus berada di ruang suara yang sama dengan bot.";
  }
  return null;
}

async function handlePlay(interaction) {
  const memberChannel = interaction.member?.voice?.channel;
  if (!memberChannel) {
    await replyEphemeral(interaction, "Masuk ke ruang suara dulu sebelum memakai `/play`.");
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
      "Bot tidak punya izin **Connect** atau **Speak** di ruang suara itu."
    );
    return;
  }

  const existingQueue = music.get(interaction.guildId);
  if (existingQueue?.voiceChannelId && memberChannel.id !== existingQueue.voiceChannelId) {
    await replyEphemeral(interaction, "Bot sedang aktif di ruang suara lain.");
    return;
  }

  await interaction.deferReply();

  const query = interaction.options.getString("query", true).trim();
  const requestedBy = interaction.user.tag ?? interaction.user.username;

  const remaining = existingQueue
    ? Math.max(0, config.maxQueueSize - existingQueue.tracks.length)
    : config.maxQueueSize;
  if (remaining === 0) {
    await interaction.editReply(
      `Antrean sudah penuh (maksimal ${config.maxQueueSize} lagu).`
    );
    return;
  }

  const result = isSpotifyInput(query)
    ? await resolveSpotify(query, requestedBy, remaining)
    : await resolveYouTube(query, requestedBy, remaining);

  const queue = music.getOrCreate(interaction.guildId, interaction.channel);
  await queue.connect(memberChannel);

  const info = queue.enqueue(result.tracks);
  if (info.started) {
    await queue.playNext();
  }

  if (info.addedCount === 1) {
    const first = result.tracks[0];
    const msg = info.started
      ? `Memutar **${first.title}** (${formatDuration(first.durationSec)}).`
      : `Ditambahkan ke antrean (#${info.position}): **${first.title}** (${formatDuration(first.durationSec)}).`;
    await interaction.editReply(msg);
    return;
  }

  const extra = info.truncated
    ? ` (dibatasi sampai kapasitas antrean ${config.maxQueueSize})`
    : "";
  await interaction.editReply(
    `Menambahkan **${info.addedCount} lagu** dari **${result.label}** ke antrean${extra}.`
  );
}

function buildQueueEmbed(queue) {
  const currentText = queue.current
    ? `**${queue.current.title}** (${formatDuration(queue.current.durationSec)}) - diminta oleh ${queue.current.requestedBy}`
    : "Tidak ada lagu yang sedang diputar.";

  const upcoming = queue.tracks.slice(0, 15);
  const upcomingText =
    upcoming.length > 0
      ? upcoming
          .map(
            (t, idx) =>
              `${idx + 1}. **${t.title}** (${formatDuration(t.durationSec)})`
          )
          .join("\n")
      : "Antrean kosong.";

  const overflow =
    queue.tracks.length > upcoming.length
      ? `\n...dan ${queue.tracks.length - upcoming.length} lagu lainnya.`
      : "";

  return new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle("Antrean SuperBot")
    .addFields(
      { name: "Sedang diputar", value: currentText },
      { name: `Berikutnya (${queue.tracks.length})`, value: `${upcomingText}${overflow}` },
      { name: "Volume", value: `${queue.volume}%`, inline: true },
      { name: "Loop", value: queue.loopMode, inline: true }
    );
}

client.once(Events.ClientReady, (readyClient) => {
  console.log(
    `SuperBot aktif sebagai ${readyClient.user.tag} di ${readyClient.guilds.cache.size} server.`
  );
});

client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  const guild = newState.guild ?? oldState.guild;
  const queue = music.get(guild.id);
  if (!queue || !queue.voiceChannelId) return;

  // Jika bot di-kick / keluar manual dari voice channel
  if (
    newState.id === client.user?.id &&
    oldState.channelId &&
    !newState.channelId
  ) {
    queue.destroy();
    return;
  }

  // Jika bot dipindahkan ke channel lain
  if (newState.id === client.user?.id && newState.channelId) {
    queue.voiceChannelId = newState.channelId;
  }

  const channel = guild.channels.cache.get(queue.voiceChannelId);
  if (!channel || !("members" in channel)) return;

  const humans = channel.members.filter((m) => !m.user.bot).size;
  if (humans === 0) {
    queue.scheduleIdleDisconnect("Ruang suara kosong");
  } else if (queue.current || queue.tracks.length > 0) {
    queue.clearIdleTimer();
  }
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand() || !interaction.guildId) return;

  try {
    const queue = music.get(interaction.guildId);

    switch (interaction.commandName) {
      case "play":
        await handlePlay(interaction);
        return;

      case "pause": {
        if (!queue?.current) {
          await replyEphemeral(interaction, "Tidak ada lagu yang sedang diputar.");
          return;
        }
        const err = checkSameVoiceChannel(interaction, queue);
        if (err) {
          await replyEphemeral(interaction, err);
          return;
        }
        queue.pause();
        await interaction.reply("Lagu dijeda.");
        return;
      }

      case "resume": {
        if (!queue?.current) {
          await replyEphemeral(interaction, "Tidak ada lagu yang dijeda.");
          return;
        }
        const err = checkSameVoiceChannel(interaction, queue);
        if (err) {
          await replyEphemeral(interaction, err);
          return;
        }
        queue.resume();
        await interaction.reply("Lagu dilanjutkan.");
        return;
      }

      case "skip": {
        if (!queue?.current && !queue?.tracks.length) {
          await replyEphemeral(interaction, "Tidak ada lagu untuk dilewati.");
          return;
        }
        const err = checkSameVoiceChannel(interaction, queue);
        if (err) {
          await replyEphemeral(interaction, err);
          return;
        }
        const skippedTitle = queue.current?.title ?? "lagu";
        queue.skip();
        await interaction.reply(`Melewati **${skippedTitle}**.`);
        return;
      }

      case "stop": {
        if (!queue) {
          await replyEphemeral(interaction, "Bot tidak sedang berada di ruang suara.");
          return;
        }
        const err = checkSameVoiceChannel(interaction, queue);
        if (err) {
          await replyEphemeral(interaction, err);
          return;
        }
        queue.destroy();
        await interaction.reply("Musik dihentikan dan antrean dibersihkan.");
        return;
      }

      case "queue": {
        if (!queue || (!queue.current && queue.tracks.length === 0)) {
          await replyEphemeral(interaction, "Antrean masih kosong.");
          return;
        }
        await interaction.reply({ embeds: [buildQueueEmbed(queue)] });
        return;
      }

      case "nowplaying": {
        if (!queue?.current) {
          await replyEphemeral(interaction, "Tidak ada lagu yang sedang diputar.");
          return;
        }
        const track = queue.current;
        const status =
          queue.player.state.status === AudioPlayerStatus.Paused ? "Dijeda" : "Diputar";
        const embed = new EmbedBuilder()
          .setColor(track.source === "spotify" ? 0x1db954 : 0xff0000)
          .setTitle(`Sedang ${status}`)
          .setDescription(
            track.displayUrl ? `[${track.title}](${track.displayUrl})` : track.title
          )
          .addFields(
            { name: "Artis/Channel", value: track.artist || "-", inline: true },
            { name: "Durasi", value: formatDuration(track.durationSec), inline: true },
            { name: "Volume / Loop", value: `${queue.volume}% / ${queue.loopMode}`, inline: true }
          );
        if (track.thumbnail) embed.setThumbnail(track.thumbnail);
        await interaction.reply({ embeds: [embed] });
        return;
      }

      case "volume": {
        if (!queue) {
          await replyEphemeral(interaction, "Bot tidak sedang memutar musik.");
          return;
        }
        const err = checkSameVoiceChannel(interaction, queue);
        if (err) {
          await replyEphemeral(interaction, err);
          return;
        }
        const level = interaction.options.getInteger("level", true);
        const applied = queue.setVolume(level);
        await interaction.reply(`Volume diatur ke **${applied}%**.`);
        return;
      }

      case "loop": {
        if (!queue) {
          await replyEphemeral(interaction, "Bot tidak sedang memutar musik.");
          return;
        }
        const err = checkSameVoiceChannel(interaction, queue);
        if (err) {
          await replyEphemeral(interaction, err);
          return;
        }
        const mode = interaction.options.getString("mode", true);
        queue.setLoopMode(mode);
        await interaction.reply(`Mode loop diatur ke **${mode}**.`);
        return;
      }

      case "shuffle": {
        if (!queue || queue.tracks.length < 2) {
          await replyEphemeral(interaction, "Butuh minimal 2 lagu di antrean untuk diacak.");
          return;
        }
        const err = checkSameVoiceChannel(interaction, queue);
        if (err) {
          await replyEphemeral(interaction, err);
          return;
        }
        const count = queue.shuffle();
        await interaction.reply(`Mengacak **${count} lagu** di antrean.`);
        return;
      }

      default:
        await replyEphemeral(interaction, "Perintah tidak dikenali.");
    }
  } catch (err) {
    console.error(`[cmd:${interaction.commandName}]`, err?.message ?? err);
    const msg = err instanceof Error ? err.message : "Terjadi kesalahan tak terduga.";
    await replyEphemeral(interaction, msg).catch(() => {});
  }
});

let healthServer = null;
if (config.port > 0) {
  healthServer = http.createServer((req, res) => {
    if (req.url === "/health" || req.url === "/") {
      const ready = client.isReady();
      res.writeHead(ready ? 200 : 503, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: ready ? "ok" : "starting",
          guilds: client.guilds.cache.size,
          activeVoices: [...music.queues.values()].filter(
            (q) => q.connection?.state.status === VoiceConnectionStatus.Ready
          ).length,
          uptimeSec: Math.round(process.uptime()),
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  healthServer.listen(config.port, "0.0.0.0", () => {
    console.log(`Health check aktif di port ${config.port}.`);
  });
}

function shutdown(signal) {
  console.log(`Menerima ${signal}, mematikan SuperBot...`);
  music.destroyAll();
  healthServer?.close();
  client.destroy();
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

client.login(config.discordToken).catch((err) => {
  console.error("Gagal login ke Discord:", err?.message ?? err);
  process.exit(1);
});