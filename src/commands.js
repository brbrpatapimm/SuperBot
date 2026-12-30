import { SlashCommandBuilder } from "discord.js";

export const commandDefinitions = [
  new SlashCommandBuilder()
    .setName("play")
    .setDescription("Play audio from a search query, YouTube link, or Spotify link")
    .addStringOption((opt) =>
      opt
        .setName("query")
        .setDescription("Song title, YouTube URL, or Spotify track, album, or playlist URL")
        .setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName("pause")
    .setDescription("Pause the current track"),
  new SlashCommandBuilder()
    .setName("resume")
    .setDescription("Resume the paused track"),
  new SlashCommandBuilder()
    .setName("skip")
    .setDescription("Skip the current track"),
  new SlashCommandBuilder()
    .setName("stop")
    .setDescription("Stop playback and clear the queue. Leave voice unless AFK is on"),
  new SlashCommandBuilder()
    .setName("afk")
    .setDescription("Join your voice channel and stay until the bot restarts, even after /stop")
    .addBooleanOption(opt => opt.setName("enabled")
      .setDescription("Defaults to on. Select false to turn off AFK and leave if idle")
      .setRequired(false)),
  new SlashCommandBuilder()
    .setName("queue")
    .setDescription("Show the queue, or add a song by title, YouTube URL, or Spotify URL")
    .addStringOption((opt) =>
      opt
        .setName("song")
        .setDescription("Song title, YouTube URL, or Spotify URL to add to the queue")
        .setRequired(false)
    ),
  new SlashCommandBuilder()
    .setName("nowplaying")
    .setDescription("Show details for the current track"),
  new SlashCommandBuilder()
    .setName("volume")
    .setDescription("Set playback volume (1-150)")
    .addIntegerOption((opt) =>
      opt
        .setName("level")
        .setDescription("Volume percentage (1-150)")
        .setMinValue(1)
        .setMaxValue(150)
        .setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName("loop")
    .setDescription("Set the repeat mode")
    .addStringOption((opt) =>
      opt
        .setName("mode")
        .setDescription("Repeat mode to use")
        .setRequired(true)
        .addChoices(
          { name: "Off", value: "off" },
          { name: "Track (repeat current song)", value: "track" },
          { name: "Queue (repeat whole queue)", value: "queue" }
        )
    ),
  new SlashCommandBuilder()
    .setName("shuffle")
    .setDescription("Shuffle queued tracks"),
  new SlashCommandBuilder()
    .setName("help")
    .setDescription("Show available commands and player controls"),
].map((cmd) => cmd.toJSON());
