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
    // Fallback ke ffmpeg-static bila sistem tidak punya ffmpeg (mis. Windows / panel ringan)
  }

  try {
    const mod = await import("ffmpeg-static");
    const bin = mod.default ?? mod;
    if (typeof bin === "string" && bin.length > 0) {
      cachedFfmpegPath = bin;
      return cachedFfmpegPath;
    }
  } catch {
    // Lanjut lempar error informatif di bawah
  }

  throw new Error(
    "FFmpeg tidak ditemukan. Instal ffmpeg di sistem, pasang ffmpeg-static, atau isi FFMPEG_PATH di .env."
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
      reject(new Error("Pencarian YouTube melewati batas waktu."));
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
            `yt-dlp tidak ditemukan (${config.ytDlpPath}). Instal yt-dlp atau isi YT_DLP_PATH di .env.`
          )
        );
        return;
      }
      reject(new Error(`Gagal menjalankan yt-dlp: ${err.message}`));
    });

    proc.on("close", (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);

      if (code !== 0) {
        const detail = stderrText.trim().split("\n").pop() || `exit code ${code}`;
        reject(new Error(`yt-dlp gagal membaca lagu: ${detail}`));
        return;
      }

      try {
        const raw = Buffer.concat(stdoutChunks).toString("utf8");
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Hasil metadata dari yt-dlp tidak valid."));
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
    throw new Error("Masukkan judul lagu atau tautan YouTube/Spotify.");
  }

  const isUrl = isYouTubeUrl(trimmed);
  if (looksLikeUrl(trimmed) && !isUrl) {
    throw new Error("Tautan tidak didukung. Gunakan tautan YouTube atau Spotify.");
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
    throw new Error("Lagu tidak ditemukan di YouTube.");
  }

  const label = data?.title && tracks.length > 1 ? data.title : tracks[0].title;
  return { label, tracks };
}

export async function spawnAudioPipeline(videoUrl) {
  if (!isYouTubeUrl(videoUrl)) {
    throw new Error("URL audio bukan tautan YouTube yang valid.");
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

  // Hindari uncaught EPIPE ketika skip/stop menutup pipe lebih dulu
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