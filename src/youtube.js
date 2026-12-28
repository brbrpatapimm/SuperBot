import { execFile } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Slots } from './sessions.js';
import { openPipeline } from './pipeline.js';
import { resetYtDlpCache, resolveYtDlp } from './yt-dlp.js';
const execute = promisify(execFile);
import { config } from "./config.js";

const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
]);

let cachedFfmpegPath = null;
export const searches = new Slots(config.maxSearches);
export const streams = new Slots(config.maxStreams);

export function isYouTubeUrl(input) {
  try {
    const parsed = new URL(input.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    return !parsed.username && !parsed.password && !parsed.port && YOUTUBE_HOSTS.has(parsed.hostname.toLowerCase());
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
    await execute('ffmpeg', ['-version'], { windowsHide: true, timeout: 4000 });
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

async function runYtDlpJson(args, signal) {
  signal?.throwIfAborted();
  const release = searches.take();
  try {
    let ytDlp;
    try {
      ytDlp = await resolveYtDlp();
    } catch (err) {
      signal?.throwIfAborted();
      const detail = err?.message || err?.code || 'unknown error';
      console.warn('[yt-dlp] unavailable: ' + String(detail).slice(0, 300));
      const unavailable = Error('yt-dlp is unavailable or still downloading. Try again in a moment.');
      unavailable.code = 'YT_DLP_UNAVAILABLE';
      throw unavailable;
    }
    const { stdout } = await execute(ytDlp.path, ['--ignore-config', ...ytDlp.args, ...args], {
      signal, timeout: 35_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, killSignal: 'SIGKILL'
    });
    return JSON.parse(stdout);
  } catch (err) {
    signal?.throwIfAborted();
    if (err.code === 'YT_DLP_UNAVAILABLE') throw err;
    if (err.code === 'ENOENT') resetYtDlpCache();
    const stderrLine = String(err.stderr ?? '').trim().split(/\r?\n/).filter(Boolean).pop();
    const detail = stderrLine || err.message || err.code;
    if (detail) console.warn('[yt-dlp] metadata error: ' + String(detail).slice(0, 300));
    if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw Error('Track metadata exceeded the size limit.');
    if (err.killed) throw Error('The search timed out.');
    throw Error('Could not read YouTube metadata. Check yt-dlp and the source.');
  } finally { release(); }
}

export async function checkAudio() {
  const opts = { timeout: 15_000, windowsHide: true, killSignal: 'SIGKILL' };
  try {
    const [binary, ytDlp] = await Promise.all([resolveFfmpegPath(), resolveYtDlp()]);
    await Promise.all([execute(binary, ['-version'], opts), execute(ytDlp.path, ['--version'], opts)]);
    return true;
  } catch {
    return false;
  }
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

export async function resolveYouTube(input, requestedBy, maxTracks = config.maxQueueSize, signal) {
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
  ], signal);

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

export async function spawnAudioPipeline(videoUrl, options = {}) {
  if (!isYouTubeUrl(videoUrl)) throw Error('Invalid audio URL.');
  const [binary, ytDlp] = await Promise.all([resolveFfmpegPath(), resolveYtDlp()]);
  // Give a previous stream time to exit after /skip before rejecting a full pool.
  for (let n = 0; n < 40 && streams.used >= streams.limit; n++) {
    await wait(50, undefined, { signal: options.signal });
  }
  options.signal?.throwIfAborted();
  return openPipeline(ytDlp.path, binary, videoUrl, streams, { ...options, sourceArgs: ytDlp.args });
}
