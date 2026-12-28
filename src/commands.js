import { SlashCommandBuilder } from "discord.js";

export const commandDefinitions = [
  new SlashCommandBuilder()
    .setName("play")
    .setDescription("Putar musik dari judul, link YouTube, atau link Spotify")
    .addStringOption((opt) =>
      opt
        .setName("query")
        .setDescription("Judul lagu, URL YouTube, atau URL track/album/playlist Spotify")
        .setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName("pause")
    .setDescription("Jeda lagu yang sedang diputar"),
  new SlashCommandBuilder()
    .setName("resume")
    .setDescription("Lanjutkan lagu yang dijeda"),
  new SlashCommandBuilder()
    .setName("skip")
    .setDescription("Lewati lagu yang sedang diputar"),
  new SlashCommandBuilder()
    .setName("stop")
    .setDescription("Hentikan musik, hapus antrean, dan keluar dari ruang suara"),
  new SlashCommandBuilder()
    .setName("queue")
    .setDescription("Tampilkan lagu yang sedang diputar dan antrean berikutnya"),
  new SlashCommandBuilder()
    .setName("nowplaying")
    .setDescription("Lihat detail lagu yang sedang diputar"),
  new SlashCommandBuilder()
    .setName("volume")
    .setDescription("Atur volume pemutaran (1-150)")
    .addIntegerOption((opt) =>
      opt
        .setName("level")
        .setDescription("Tingkat volume dalam persen (1-150)")
        .setMinValue(1)
        .setMaxValue(150)
        .setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName("loop")
    .setDescription("Atur mode putar ulang")
    .addStringOption((opt) =>
      opt
        .setName("mode")
        .setDescription("Pilih mode putar ulang")
        .setRequired(true)
        .addChoices(
          { name: "Off (Mati)", value: "off" },
          { name: "Track (Ulang 1 lagu)", value: "track" },
          { name: "Queue (Ulang seluruh antrean)", value: "queue" }
        )
    ),
  new SlashCommandBuilder()
    .setName("shuffle")
    .setDescription("Acak urutan lagu di antrean"),
].map((cmd) => cmd.toJSON());