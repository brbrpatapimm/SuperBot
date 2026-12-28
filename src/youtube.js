import { execFileSync, spawn } from "node:child_process";
import { config } from "./config.js";

const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
]);

let cachedFfmpegPath = null;

export function isYouTubeUrl(input) {
  try {
    const parsed = new URL(input.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    return YOUTUBE_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function looksLikeUrl(input) {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(input.trim());
}

export async function resolveFfmpegPath() {
  if (cachedFfmpegPath) return cachedFfmpegPath;

  if (config.ffmpegPath) {
    cachedFfmpegPath = config.ffmpegPath;
    return cachedFfmpegPath;
  }

  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore", timeout: 4_000 });
    cachedFfmpegPath = "ffmpeg";
    return cachedFfmpegPath;
  } catch {
    // Fall back to ffmpeg-static when system ffmpeg is unavailable.
  }

  try {
    const mod = await import("ffmpeg-static");
    const bin = mod.default ?? mod;
    if (typeof bin === "string" && bin.length > 0) {
      cachedFfmpegPath = bin;
      return cachedFfmpegPath;
    }
  } catch {
    // Fall through to report a setup error below.
  }

  throw new Error(
    "FFmpeg was not found. Install ffmpeg, install ffmpeg-static, or set FFMPEG_PATH in .env."
  );
}

function appendBounded(current, chunk, maxLen = 1024) {
  const next = current + chunk.toString("utf8");
  return next.length > maxLen ? next.slice(next.length - maxLen) : next;
}

function runYtDlpJson(args, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const proc = spawn(config.ytDlpPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const stdoutChunks = [];
    let stderrText = "";
    let finished = false;

    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      proc.kill("SIGKILL");
      reject(new Error("YouTube lookup timed out."));
    }, timeoutMs);

    proc.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    proc.stderr.on("data", (chunk) => {
      stderrText = appendBounded(stderrText, chunk);
    });

    proc.on("error", (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (err.code === "ENOENT") {
        reject(
          new Error(
            `yt-dlp was not found at ${config.ytDlpPath}. Install yt-dlp or set YT_DLP_PATH in .env.`
          )
        );
        return;
      }
      reject(new Error(`Failed to run yt-dlp: ${err.message}`));
    });

    proc.on("close", (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);

      if (code !== 0) {
        const detail = stderrText.trim().split("\n").pop() || `exit code ${code}`;
        reject(new Error(`yt-dlp failed to read track metadata: ${detail}`));
        return;
      }

      try {
        const raw = Buffer.concat(stdoutChunks).toString("utf8");
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("yt-dlp returned invalid JSON metadata."));
      }
    });
  });
}

function normalizeYouTubeEntry(entry, requestedBy) {
  if (!entry) return null;
  const title = (entry.title ?? "").trim();
  if (!title || title === "[Private video]" || title === "[Deleted video]") {
    return null;
  }

  let url = entry.webpage_url ?? entry.url ?? "";
  if (url && !/^https?:\/\//i.test(url)) {
    const id = entry.id ?? url;
    url = `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`;
  }
  if (!url || !isYouTubeUrl(url)) return null;

  const thumbnail =
    entry.thumbnail ??
    (Array.isArray(entry.thumbnails) && entry.thumbnails.length > 0
      ? entry.thumbnails[entry.thumbnails.length - 1]?.url ?? null
      : null);

  return {
    title,
    artist: (entry.uploader ?? entry.channel ?? "YouTube").trim() || "YouTube",
    durationSec: Number.isFinite(entry.duration) ? Math.max(0, Math.round(entry.duration)) : 0,
    url,
    displayUrl: url,
    thumbnail,
    source: "youtube",
    query: null,
    requestedBy,
  };
}

export async function resolveYouTube(input, requestedBy, maxTracks = config.maxQueueSize) {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error("Enter a song title or a YouTube/Spotify URL.");
  }

  const isUrl = isYouTubeUrl(trimmed);
  if (looksLikeUrl(trimmed) && !isUrl) {
    throw new Error("Unsupported URL. Use a YouTube or Spotify link.");
  }

  const limit = Math.max(1, Math.min(maxTracks, config.maxQueueSize));
  const target = isUrl ? trimmed : `ytsearch1:${trimmed}`;

  const data = await runYtDlpJson([
    "--dump-single-json",
    "--no-warnings",
    "--flat-playlist",
    "--playlist-end",
    String(limit),
    "--",
    target,
  ]);

  const rawEntries = Array.isArray(data?.entries) ? data.entries : [data];
  const tracks = [];
  for (const entry of rawEntries) {
    if (tracks.length >= limit) break;
    const normalized = normalizeYouTubeEntry(entry, requestedBy);
    if (normalized) tracks.push(normalized);
  }

  if (tracks.length === 0) {
    throw new Error("No matching track was found on YouTube.");
  }

  const label = data?.title && tracks.length > 1 ? data.title : tracks[0].title;
  return { label, tracks };
}

export async function spawnAudioPipeline(videoUrl) {
  if (!isYouTubeUrl(videoUrl)) {
    throw new Error("Audio URL is not a valid YouTube link.");
  }

  const ffmpegBin = await resolveFfmpegPath();

  const ytDlp = spawn(
    config.ytDlpPath,
    [
      "-f",
      "bestaudio/best",
      "--no-playlist",
      "--no-warnings",
      "-o",
      "-",
      "--",
      videoUrl,
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    }
  );

  const ffmpeg = spawn(
    ffmpegBin,
    [
      "-loglevel",
      "error",
      "-i",
      "pipe:0",
      "-analyzeduration",
      "0",
      "-f",
      "s16le",
      "-ar",
      "48000",
      "-ac",
      "2",
      "pipe:1",
    ],
    {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    }
  );

  let ytErr = "";
  let ffErr = "";
  let cleaned = false;

  ytDlp.stderr.on("data", (chunk) => {
    ytErr = appendBounded(ytErr, chunk);
  });
  ffmpeg.stderr.on("data", (chunk) => {
    ffErr = appendBounded(ffErr, chunk);
  });

  // Ignore EPIPE when skip or stop closes the pipe early.
  ffmpeg.stdin.on("error", () => {});
  ytDlp.stdout.on("error", () => {});

  ytDlp.stdout.pipe(ffmpeg.stdin);

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      ytDlp.stdout.unpipe(ffmpeg.stdin);
    } catch {}
    try {
      ffmpeg.stdin.destroy();
    } catch {}
    try {
      ffmpeg.stdout.destroy();
    } catch {}
    if (!ytDlp.killed) {
      try {
        ytDlp.kill("SIGTERM");
      } catch {}
    }
    if (!ffmpeg.killed) {
      try {
        ffmpeg.kill("SIGTERM");
      } catch {}
    }
    setTimeout(() => {
      try {
        if (ytDlp.exitCode === null) ytDlp.kill("SIGKILL");
      } catch {}
      try {
        if (ffmpeg.exitCode === null) ffmpeg.kill("SIGKILL");
      } catch {}
    }, 1500).unref();
  };

  ytDlp.on("error", (err) => {
    console.error(`[yt-dlp] spawn error: ${err.message}`);
    cleanup();
  });

  ffmpeg.on("error", (err) => {
    console.error(`[ffmpeg] spawn error: ${err.message}`);
    cleanup();
  });

  ytDlp.on("close", (code) => {
    if (code && code !== 0 && !cleaned) {
      const line = ytErr.trim().split("\n").pop();
      if (line) console.warn(`[yt-dlp] exit ${code}: ${line}`);
    }
  });

  ffmpeg.on("close", (code) => {
    if (code && code !== 0 && !cleaned) {
      const line = ffErr.trim().split("\n").pop();
      if (line) console.warn(`[ffmpeg] exit ${code}: ${line}`);
    }
    cleanup();
  });

  return { stream: ffmpeg.stdout, cleanup };
}