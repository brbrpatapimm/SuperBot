import "dotenv/config";

function parsePositiveInt(value, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const num = Number.parseInt(value ?? "", 10);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

export const config = {
  discordToken: (process.env.DISCORD_TOKEN ?? "").trim(),
  discordClientId: (process.env.DISCORD_CLIENT_ID ?? "").trim(),
  discordGuildId: (process.env.DISCORD_GUILD_ID ?? "").trim(),
  spotifyClientId: (process.env.SPOTIFY_CLIENT_ID ?? "").trim(),
  spotifyClientSecret: (process.env.SPOTIFY_CLIENT_SECRET ?? "").trim(),
  ytDlpPath: (process.env.YT_DLP_PATH ?? "yt-dlp").trim() || "yt-dlp",
  ffmpegPath: (process.env.FFMPEG_PATH ?? "").trim(),
  maxQueueSize: parsePositiveInt(process.env.MAX_QUEUE_SIZE, 100, 1, 500),
  defaultVolume: parsePositiveInt(process.env.DEFAULT_VOLUME, 100, 1, 150),
  port: parsePositiveInt(process.env.PORT, 0, 0, 65535),
  queueDb: process.env.QUEUE_DB?.trim() || 'data/superbot.sqlite',
  maxSearches: parsePositiveInt(process.env.MAX_SEARCHES, 3, 1, 32),
  maxStreams: parsePositiveInt(process.env.MAX_STREAMS, 4, 1, 64),
  maxAudioStarts: parsePositiveInt(process.env.MAX_AUDIO_STARTS, 2, 1, 32),
  innerTubeDirect: process.env.INNERTUBE_DIRECT === '1',
  inlineVolume: process.env.INLINE_VOLUME === '1',
  prewarmAudio: process.env.PREWARM_AUDIO === '1',
  cpuHighPercent: parsePositiveInt(process.env.CPU_HIGH_PERCENT, 25, 1, 6400),
  cpuAveragePercent: parsePositiveInt(process.env.CPU_AVERAGE_PERCENT, 10, 1, 6400),
  nowPlayingBannerUrl: (process.env.NOWPLAYING_BANNER_URL ?? "").trim(),
};

export function hasSpotifyCredentials() {
  return Boolean(config.spotifyClientId && config.spotifyClientSecret);
}

export function validateBotConfig({ requireClientId = false } = {}) {
  const missing = [];
  if (!config.discordToken) missing.push("DISCORD_TOKEN");
  if (requireClientId && !config.discordClientId) missing.push("DISCORD_CLIENT_ID");
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variable(s): ${missing.join(", ")}. Copy .env.example to .env and set them before starting.`
    );
  }
}
