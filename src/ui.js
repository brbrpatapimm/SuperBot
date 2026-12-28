import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";

const COLOR_PLAYING_SPOTIFY = 0x1db954;
const COLOR_PLAYING_YOUTUBE = 0xef4444;
const COLOR_DEFAULT = 0x5865f2;
const COLOR_NEUTRAL = 0x2b2d31;

const LOOP_LABELS = {
  off: "Off",
  track: "Track",
  queue: "Queue",
};

const HELP_CATEGORIES = [
  {
    id: "overview",
    label: "Overview",
    description: "Ringkasan semua 11 slash command",
  },
  {
    id: "playback",
    label: "Playback",
    description: "Kontrol putar, jeda, lanjut, lewati, berhenti",
  },
  {
    id: "queue",
    label: "Queue & Audio",
    description: "Antrean, info lagu, shuffle, loop, dan volume",
  },
  {
    id: "tips",
    label: "Controls & Tips",
    description: "Tombol panel interaktif, link didukung, dan pemulihan sesi",
  },
];

export function clipText(value, size) {
  const text = String(value ?? "");
  return text.length <= size ? text : `${text.slice(0, Math.max(0, size - 1)).toWellFormed()}…`;
}

export function nextLoopMode(mode) {
  if (mode === "off") return "track";
  if (mode === "track") return "queue";
  return "off";
}

export function buildProgressBar(positionSec, durationSec, length = 14) {
  const total = Math.floor(Number(durationSec) || 0);
  if (total <= 0) return "LIVE  `━━━━━━━━━━━━━━`";
  const current = Math.max(0, Math.min(Math.floor(Number(positionSec) || 0), total));
  const ratio = current / total;
  const knob = Math.min(length - 1, Math.max(0, Math.round(ratio * (length - 1))));
  const before = "━".repeat(knob);
  const after = "─".repeat(length - 1 - knob);
  return `\`${before}●${after}\``;
}

function accentColor(track, state) {
  if (state === "paused" || state === "ended" || state === "stopped") return COLOR_NEUTRAL;
  if (track?.source === "spotify") return COLOR_PLAYING_SPOTIFY;
  if (track?.source === "youtube") return COLOR_PLAYING_YOUTUBE;
  return COLOR_DEFAULT;
}

function sourceLabel(track) {
  if (track?.source === "spotify") return "Spotify";
  if (track?.source === "youtube") return "YouTube";
  return "Audio";
}

function statusHeader(state, track, loopMode) {
  const label =
    state === "paused"
      ? "PAUSED"
      : state === "preparing"
        ? "PREPARING"
        : state === "stopped"
          ? "STOPPED"
          : state === "ended"
            ? "ENDED"
            : "NOW PLAYING";
  const parts = [label, sourceLabel(track)];
  if (loopMode && loopMode !== "off" && state !== "stopped" && state !== "ended") {
    parts.push(`LOOP: ${LOOP_LABELS[loopMode]?.toUpperCase() ?? loopMode.toUpperCase()}`);
  }
  return parts.join(" · ");
}

function formatTime(sec) {
  const total = Math.max(0, Math.floor(Number(sec) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function buildNowPlayingPayload(queue, { state = "playing", formatDuration, trackOverride } = {}) {
  const track = trackOverride ?? queue?.current;
  const active = state !== "stopped" && state !== "ended";
  const fmt = formatDuration ?? formatTime;

  if (!track) {
    const embed = new EmbedBuilder()
      .setColor(COLOR_NEUTRAL)
      .setTitle(state === "stopped" ? "Playback stopped" : "Nothing playing")
      .setDescription("Use `/play <query or URL>` to start a track.");
    return { embeds: [embed], components: [] };
  }

  const posSec = active ? Math.max(0, Number(queue?.position) || 0) : 0;
  const durSec = Math.max(0, Math.floor(Number(track.durationSec) || 0));
  const progressLine =
    durSec > 0
      ? `\`${formatTime(Math.min(posSec, durSec))}\`  ${buildProgressBar(posSec, durSec)}  \`${fmt(durSec)}\``
      : `${buildProgressBar(0, 0)}  \`${fmt(0)}\``;

  const upNextTrack = queue?.tracks?.[0];
  const upNext = active
    ? upNextTrack
      ? `Up next: ${clipText(upNextTrack.title, 48)}`
      : "Queue empty"
    : state === "stopped"
      ? "Session cleared"
      : "Finished playing";

  const metaParts = [`Vol ${queue?.volume ?? 50}%`, upNext];
  const descLines = [
    track.artist ? `**${clipText(track.artist, 100)}**` : null,
    "",
    progressLine,
    metaParts.join(" · "),
  ].filter((line) => line !== null);

  const embed = new EmbedBuilder()
    .setColor(accentColor(track, state))
    .setAuthor({ name: statusHeader(state, track, queue?.loopMode) })
    .setTitle(clipText(track.title || "Untitled track", 256))
    .setDescription(clipText(descLines.join("\n"), 4096))
    .setFooter({
      text: clipText(
        `Requested by ${track.requestedBy || "-"}${active && queue?.tracks?.length ? ` · ${queue.tracks.length} queued` : ""}`,
        2048
      ),
    });

  if (track.displayUrl) embed.setURL(track.displayUrl);
  if (track.thumbnail) embed.setThumbnail(track.thumbnail);

  const paused = state === "paused" || Boolean(queue?.paused);
  const loopMode = queue?.loopMode ?? "off";
  const queuedCount = queue?.tracks?.length ?? 0;
  const vol = queue?.volume ?? 50;

  const transportRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("sb:toggle")
      .setLabel(paused ? "Resume" : "Pause")
      .setStyle(paused ? ButtonStyle.Success : ButtonStyle.Secondary)
      .setDisabled(!active),
    new ButtonBuilder()
      .setCustomId("sb:skip")
      .setLabel("Skip")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!active),
    new ButtonBuilder()
      .setCustomId("sb:loop")
      .setLabel(`Loop: ${LOOP_LABELS[loopMode] ?? "Off"}`)
      .setStyle(loopMode === "off" ? ButtonStyle.Secondary : ButtonStyle.Primary)
      .setDisabled(!active),
    new ButtonBuilder()
      .setCustomId("sb:shuffle")
      .setLabel("Shuffle")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!active || queuedCount < 2),
    new ButtonBuilder()
      .setCustomId("sb:stop")
      .setLabel("Stop")
      .setStyle(ButtonStyle.Danger)
      .setDisabled(!active)
  );

  const utilityRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("sb:vol_down")
      .setLabel("Vol -15")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!active || vol <= 1),
    new ButtonBuilder()
      .setCustomId("sb:vol_up")
      .setLabel("Vol +15")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!active || vol >= 150),
    new ButtonBuilder()
      .setCustomId("sb:vol_set")
      .setLabel("Set Vol")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!active),
    new ButtonBuilder()
      .setCustomId("sb:queue")
      .setLabel(queuedCount > 0 ? `Queue (${queuedCount})` : "Queue")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!active),
    new ButtonBuilder()
      .setCustomId("sb:refresh")
      .setLabel("Refresh")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!active)
  );

  return { embeds: [embed], components: [transportRow, utilityRow] };
}

export function buildQueueComponents(queue, page, { saved = false } = {}) {
  const pages = Math.max(1, Math.ceil((queue?.tracks?.length ?? 0) / 10));
  const clamped = Math.max(1, Math.min(page, pages));
  const prefix = saved ? "sb:qs" : "sb:q";
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`${prefix}_prev:${Math.max(1, clamped - 1)}`)
      .setLabel("Prev")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(clamped <= 1),
    new ButtonBuilder()
      .setCustomId(`${prefix}_pos:${clamped}`)
      .setLabel(`${clamped} / ${pages}`)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true),
    new ButtonBuilder()
      .setCustomId(`${prefix}_next:${Math.min(pages, clamped + 1)}`)
      .setLabel("Next")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(clamped >= pages),
    new ButtonBuilder()
      .setCustomId(`${prefix}_refresh:${clamped}`)
      .setLabel("Refresh")
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`sb:q_shuffle:${clamped}`)
      .setLabel("Shuffle")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(saved || (queue?.tracks?.length ?? 0) < 2)
  );
  return [row];
}

export function buildVolumeModal(currentVolume = 50) {
  const modal = new ModalBuilder()
    .setCustomId("sb:vol_modal")
    .setTitle("Set Playback Volume");
  const input = new TextInputBuilder()
    .setCustomId("level")
    .setLabel("Volume percentage (1-150)")
    .setStyle(TextInputStyle.Short)
    .setPlaceholder("50")
    .setValue(String(Math.min(150, Math.max(1, Math.round(currentVolume)))))
    .setMinLength(1)
    .setMaxLength(3)
    .setRequired(true);
  modal.addComponents(new ActionRowBuilder().addComponents(input));
  return modal;
}

export function buildHelpPayload(category = "overview") {
  const selected = HELP_CATEGORIES.some((c) => c.id === category) ? category : "overview";
  const embed = new EmbedBuilder().setColor(COLOR_DEFAULT);

  if (selected === "playback") {
    embed
      .setAuthor({ name: "SUPERBOT HELP · PLAYBACK" })
      .setTitle("Playback Commands")
      .setDescription(
        [
          "`/play <query>` — Putar dari judul pencarian, tautan YouTube, atau tautan Spotify (track, album, playlist).",
          "`/pause` — Jeda lagu yang sedang diputar.",
          "`/resume` — Lanjutkan lagu yang dijeda atau pulihkan sesi tersimpan.",
          "`/skip` — Lewati lagu aktif ke antrean berikutnya.",
          "`/stop` — Hentikan pemutaran, kosongkan antrean, dan keluar dari voice channel.",
        ].join("\n\n")
      );
  } else if (selected === "queue") {
    embed
      .setAuthor({ name: "SUPERBOT HELP · QUEUE & AUDIO" })
      .setTitle("Queue & Audio Commands")
      .setDescription(
        [
          "`/queue [page]` — Lihat lagu aktif dan antrean per halaman dengan navigasi tombol.",
          "`/nowplaying` — Tampilkan kartu lagu aktif lengkap dengan progress bar dan kontrol.",
          "`/shuffle` — Acak urutan lagu yang ada di antrean.",
          "`/loop <mode>` — Ubah mode ulang: `off`, `track`, atau `queue`.",
          "`/volume <level>` — Atur volume pemutaran dari `1` sampai `150`.",
        ].join("\n\n")
      );
  } else if (selected === "tips") {
    embed
      .setAuthor({ name: "SUPERBOT HELP · TIPS" })
      .setTitle("Controls & Usage Notes")
      .setDescription(
        [
          "**Live player controls** — Semua tombol di kartu Now Playing mengontrol sesi langsung tanpa mengetik ulang command.",
          "**Akses kontrol** — Pengaturan (Pause, Skip, Loop, Shuffle, Volume, Stop) memerlukan kamu berada di voice channel yang sama dengan bot.",
          "**Volume** — Klik `Vol -15`, `Vol +15`, atau `Set Vol` untuk angka presisi. Pada stream Ogg Opus langsung, perubahan volume berlaku pada lagu berikutnya.",
          "**Sesi & recovery** — Antrean dan posisi lagu disimpan otomatis saat restart/reconnect.",
          "**Sumber didukung** — Pencarian teks, tautan YouTube, serta tautan Spotify track/album/playlist.",
        ].join("\n\n")
      );
  } else {
    embed
      .setAuthor({ name: "SUPERBOT HELP" })
      .setTitle("Command Reference (11)")
      .setDescription("Pilih kategori di menu bawah untuk melihat detail penggunaan dan tips kontrol.")
      .addFields(
        {
          name: "Playback",
          value: [
            "`/play <query>` — Putar musik / tambah antrean",
            "`/pause` · `/resume` — Jeda / lanjutkan",
            "`/skip` — Lewati lagu aktif",
            "`/stop` — Hentikan & keluar voice",
          ].join("\n"),
        },
        {
          name: "Queue & Audio",
          value: [
            "`/queue [page]` — Lihat antrean",
            "`/nowplaying` — Panel lagu aktif",
            "`/shuffle` — Acak antrean",
            "`/loop <mode>` — `off` / `track` / `queue`",
            "`/volume <level>` — Atur volume (1–150)",
          ].join("\n"),
        },
        {
          name: "Help",
          value: "`/help` — Tampilkan panduan ini",
        }
      );
  }

  embed.setFooter({ text: "Tip: gunakan tombol langsung di kartu Now Playing untuk kontrol cepat." });

  const select = new StringSelectMenuBuilder()
    .setCustomId("sb:help_cat")
    .setPlaceholder("Pilih kategori bantuan")
    .addOptions(
      HELP_CATEGORIES.map((item) => ({
        label: item.label,
        value: item.id,
        description: item.description,
        default: item.id === selected,
      }))
    );

  return {
    embeds: [embed],
    components: [new ActionRowBuilder().addComponents(select)],
  };
}