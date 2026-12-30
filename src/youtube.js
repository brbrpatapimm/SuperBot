import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Slots } from './sessions.js';
import { AudioStarts, MetadataCache } from './audio-cache.js';
import { openPipeline } from './pipeline.js';
import { getYtDlpCachePath, resetYtDlpCache, resolveYtDlp } from './yt-dlp.js';
import { extractor, parseAudioEntry, WORKER_START_MS, WORKER_LOOKUP_MS } from './extractor.js';
import { trackChild } from './cpu.js';
import { config } from "./config.js";

const execAsync = promisify(execFile);
function execute(binary, args, options) {
  const pending = execAsync(binary, args, options);
  const probe = args[0] === '-version' || args[0] === '--version';
  trackChild(pending.child, probe ? 'binary-probe' : args.includes('--print') ? 'yt-dlp-url' : 'yt-dlp-metadata');
  return pending;
}

const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
]);
const YOUTUBE_FETCH_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Accept-Language": "en-US,en;q=0.9",
};

const DIRECT_URL_TTL_MS = 90_000;

// Reuse signed URLs for replays, but never past the server's expiry margin.
export function directCacheExpiry(url, now = Date.now()) {
  const expiry = Number(new URL(url).searchParams.get('expire')) * 1000;
  return Number.isFinite(expiry) && expiry > 0
    ? Math.min(now + 600_000, expiry - 15_000)
    : now + DIRECT_URL_TTL_MS;
}
const DIRECT_URL_CACHE_MAX = 32;
const DIRECT_403_COOLDOWN_MS = 10 * 60_000;
const DIRECT_CRASH_COOLDOWN_MS = 3 * 60_000;
const directUrlCache = new Map();
let innerTubeBlockedUntil = 0;
let ytDlpDirectBlockedUntil = 0;

let cachedFfmpegPath = null;
let ffmpegProbePromise = null;
let ffmpegProbedAt = 0;
let audioCheck = null;
export const searches = new Slots(config.maxSearches);
export const streams = new Slots(config.maxStreams);
const starts = new AudioStarts(Math.min(config.maxAudioStarts, config.maxStreams));
const metadata = new MetadataCache();

export function isYouTubeUrl(input) {
  try {
    const parsed = new URL(input.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    return !parsed.username && !parsed.password && !parsed.port && YOUTUBE_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function extractYouTubeVideoId(input) {
  if (!isYouTubeUrl(input)) return null;
  try {
    const parsed = new URL(input.trim());
    const host = parsed.hostname.toLowerCase();
    let candidate = null;
    if (host === "youtu.be") {
      candidate = parsed.pathname.split("/").filter(Boolean)[0] ?? null;
    } else if (parsed.pathname === "/watch") {
      candidate = parsed.searchParams.get("v");
    } else {
      const match = parsed.pathname.match(/^\/(?:shorts|live|embed)\/([A-Za-z0-9_-]{11})(?:\/|$)/);
      candidate = match?.[1] ?? null;
    }
    return candidate && /^[A-Za-z0-9_-]{11}$/.test(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

export function looksLikeUrl(input) {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(input.trim());
}

export async function resolveFfmpegPath() {
  if (cachedFfmpegPath) return cachedFfmpegPath;
  if (ffmpegProbePromise) return ffmpegProbePromise;

  ffmpegProbePromise = (async () => {
    if (config.ffmpegPath) {
      cachedFfmpegPath = config.ffmpegPath;
      return cachedFfmpegPath;
    }

    try {
      const mod = await import("ffmpeg-static");
      const bin = mod.default ?? mod;
      if (typeof bin === "string" && bin.length > 0) {
        const info = await stat(bin);
        if (info.isFile() && info.size > 0) {
          await execute(bin, ['-version'], { windowsHide: true, timeout: 12000, killSignal: 'SIGKILL' });
          ffmpegProbedAt = Date.now();
          cachedFfmpegPath = bin;
          return cachedFfmpegPath;
        }
      }
    } catch {
      // Fall back to system ffmpeg when ffmpeg-static is missing.
    }

    try {
      await execute('ffmpeg', ['-version'], { windowsHide: true, timeout: 12_000, killSignal: 'SIGKILL' });
      ffmpegProbedAt = Date.now();
      cachedFfmpegPath = "ffmpeg";
      return cachedFfmpegPath;
    } catch (err) {
      const detail = err?.killed ? 'timed out after 12000ms' : (err?.code || err?.message || 'unknown');
      console.warn(`[ffmpeg] probe failed: ${String(detail).slice(0, 160)}`);
    }

    throw new Error(
      "FFmpeg was not found. Install ffmpeg, install ffmpeg-static, or set FFMPEG_PATH in .env."
    );
  })();

  try {
    return await ffmpegProbePromise;
  } finally {
    ffmpegProbePromise = null;
  }
}

async function runYtDlpJson(args, signal) {
  signal?.throwIfAborted();
  const release = searches.take();
  const startedAt = Date.now();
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
    // Metadata lookups skip --js-runtimes so low-CPU hosts avoid spawning Node for player JS solving.
    const { stdout } = await execute(
      ytDlp.path,
      ['--ignore-config', '--no-warnings', '--force-ipv4', '--socket-timeout', '12', '--retries', '1', ...args],
      {
        signal,
        timeout: 30_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        killSignal: 'SIGKILL',
      }
    );
    return JSON.parse(stdout);
  } catch (err) {
    signal?.throwIfAborted();
    if (err.code === 'YT_DLP_UNAVAILABLE') throw err;
    if (err.code === 'ENOENT') resetYtDlpCache();
    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
    const stderrLine = String(err.stderr ?? '').trim().split(/\r?\n/).filter(Boolean).pop();
    const detail = err.killed
      ? `timed out after ${elapsed}s${stderrLine ? `: ${stderrLine}` : ''}`
      : (stderrLine || err.message || err.code);
    if (detail) console.warn('[yt-dlp] metadata error: ' + String(detail).slice(0, 300));
    if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw Error('Track metadata exceeded the size limit.');
    if (err.killed) throw Error('The search timed out.');
    throw Error('Could not read YouTube metadata. Check yt-dlp and the source.');
  } finally { release(); }
}

export function checkAudio() {
  audioCheck ??= checkAudioBinaries().finally(() => { audioCheck = null; });
  return audioCheck;
}

// Require a real execution on boot and every 30 minutes. Between probes, a
// changed or missing executable must trigger a fresh check immediately.
const verifiedTools = new Map();
async function checkExecutable(label, path, flag, probedAt, opts) {
  const now = Date.now();
  const previous = verifiedTools.get(label);
  const info = isAbsolute(path) ? await stat(path) : null;
  const identity = info && [path, info.dev, info.ino, info.mode, info.size, info.mtimeMs, info.ctimeMs].join('|');
  if (identity && previous?.identity === identity && now - previous.at < 1800000) return;
  if (previous || !(probedAt >= now - 15000)) await execute(path, [flag], opts);
  if (identity) verifiedTools.set(label, { identity, at: now });
}

async function checkAudioBinaries() {
  const opts = { timeout: 15_000, windowsHide: true, killSignal: 'SIGKILL' };
  try {
    const [binary, ytDlp] = await Promise.all([resolveFfmpegPath(), resolveYtDlp()]);
    await checkExecutable('ffmpeg', binary, '-version', ffmpegProbedAt, opts);
    await checkExecutable('yt-dlp', ytDlp.path, '--version', ytDlp.probedAt, opts);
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

function fetchSignal(signal, ms) {
  const limit = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, limit]) : limit;
}

export function parseYouTubeDurationText(text) {
  if (typeof text !== "string") return 0;
  const parts = text.trim().split(":").map(Number);
  if (!parts.length || parts.some(n => !Number.isInteger(n) || n < 0)) return 0;
  return parts.reduce((total, value) => total * 60 + value, 0);
}

export function extractFirstSearchVideo(html, requestedBy) {
  const marker = "var ytInitialData = ";
  const start = html.indexOf(marker);
  if (start === -1) return null;
  const jsonStart = start + marker.length;
  const end = html.indexOf(";</script>", jsonStart);
  if (end === -1) return null;
  let data;
  try {
    data = JSON.parse(html.slice(jsonStart, end));
  } catch {
    return null;
  }
  const contents = data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents;
  if (!Array.isArray(contents)) return null;
  for (const section of contents) {
    const items = section?.itemSectionRenderer?.contents;
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      const video = item?.videoRenderer;
      if (!video?.videoId || !/^[A-Za-z0-9_-]{11}$/.test(video.videoId)) continue;
      const title = Array.isArray(video.title?.runs)
        ? video.title.runs.map(r => r?.text ?? "").join("").trim()
        : "";
      if (!title) continue;
      const artist = video.ownerText?.runs?.[0]?.text ?? video.longBylineText?.runs?.[0]?.text ?? "YouTube";
      const thumbs = video.thumbnail?.thumbnails;
      const thumbnail = Array.isArray(thumbs) && thumbs.length > 0 ? thumbs[thumbs.length - 1]?.url ?? null : null;
      return normalizeYouTubeEntry({
        id: video.videoId,
        title,
        uploader: artist,
        duration: parseYouTubeDurationText(video.lengthText?.simpleText),
        url: `https://www.youtube.com/watch?v=${video.videoId}`,
        thumbnail,
      }, requestedBy);
    }
  }
  return null;
}

const INNERTUBE_PLAYER_URL = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false";
const INNERTUBE_ANDROID_HEADERS = {
  "Content-Type": "application/json",
  "User-Agent": "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip",
  "X-YouTube-Client-Name": "3",
  "X-YouTube-Client-Version": "20.10.38",
};
const INNERTUBE_ANDROID_CLIENT = {
  clientName: "ANDROID",
  clientVersion: "20.10.38",
  osName: "Android",
  osVersion: "14",
  androidSdkVersion: 34,
  hl: "en",
  gl: "US",
};

export function selectDirectAudioUrl(streamingData) {
  return selectDirectAudioEntry(streamingData)?.url ?? null;
}

export function selectDirectAudioEntry(streamingData) {
  const adaptive = Array.isArray(streamingData?.adaptiveFormats) ? streamingData.adaptiveFormats : [];
  const candidates = adaptive
    .filter(fmt => typeof fmt?.mimeType === "string" && fmt.mimeType.startsWith("audio/") && typeof fmt.url === "string")
    .sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));
  for (const fmt of candidates) {
    try {
      const parsed = new URL(fmt.url);
      if (parsed.protocol !== 'https:') continue;
      const opus = /(?:^|;)\s*codecs\s*=\s*(?:"opus"|opus)\s*(?:;|$)/i.test(fmt.mimeType) &&
        Number(fmt.audioSampleRate) === 48000 && Number(fmt.audioChannels) === 2;
      return { ...makeDirectEntry(parsed.href, 'innertube'), opus };
    } catch {
      // Ignore malformed candidate URLs.
    }
  }
  return null;
}

async function requestInnerTubePlayer(videoId, signal) {
  const res = await fetch(INNERTUBE_PLAYER_URL, {
    method: "POST",
    headers: INNERTUBE_ANDROID_HEADERS,
    body: JSON.stringify({
      context: { client: INNERTUBE_ANDROID_CLIENT },
      videoId,
      contentCheckOk: true,
      racyCheckOk: true,
    }),
    signal: fetchSignal(signal, 3500),
  });
  if (!res.ok) return null;
  return res.json();
}

async function fetchYouTubeInnerTubeMeta(videoId, signal) {
  const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
  const data = await requestInnerTubePlayer(videoId, signal);
  const details = data?.videoDetails;
  if (!details?.title) return null;
  const thumbs = details.thumbnail?.thumbnails;
  const thumbnail = Array.isArray(thumbs) && thumbs.length > 0 ? thumbs[thumbs.length - 1]?.url ?? null : null;
  const duration = Number(details.lengthSeconds);
  const directUrl = data?.playabilityStatus?.status === "OK" ? selectDirectAudioEntry(data?.streamingData) : null;
  return {
    id: videoId,
    title: details.title,
    uploader: details.author,
    duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
    url: watchUrl,
    thumbnail,
    directUrl,
  };
}

async function fetchYouTubeOEmbed(videoId, signal) {
  const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
  const endpoint = `https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`;
  const res = await fetch(endpoint, { headers: YOUTUBE_FETCH_HEADERS, signal: fetchSignal(signal, 4000) });
  if (!res.ok) return null;
  const data = await res.json();
  if (!data?.title) return null;
  return {
    id: videoId,
    title: data.title,
    uploader: data?.author_name,
    duration: 0,
    url: watchUrl,
    thumbnail: data?.thumbnail_url ?? null,
  };
}

// Only race a second, lightweight metadata request if the primary is slow.
// Both branches return raw metadata, never a requester or a signed URL in queue state.
async function lookupVideoMeta(videoId, signal) {
  const cancel = new AbortController();
  const bounded = signal ? AbortSignal.any([signal, cancel.signal]) : cancel.signal;
  const primary = fetchYouTubeInnerTubeMeta(videoId, bounded).catch(() => null);
  let timer;
  try {
    const slow = Symbol('slow');
    const first = await Promise.race([primary, new Promise(resolve => {
      timer = setTimeout(resolve, 900, slow);
    })]);
    bounded.throwIfAborted();
    if (first && first !== slow) return first;
    const backup = fetchYouTubeOEmbed(videoId, bounded).catch(() => null);
    if (!first) return await backup;
    const result = await Promise.race([primary, backup]);
    return result || (await primary) || (await backup);
  } finally {
    clearTimeout(timer);
    cancel.abort();
  }
}

async function fetchYouTubeSearch(query, requestedBy, signal) {
  const endpoint = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=EgIQAQ%3D%3D`;
  const res = await fetch(endpoint, { headers: YOUTUBE_FETCH_HEADERS, signal: fetchSignal(signal, 5000) });
  if (!res.ok) return null;
  const html = await res.text();
  return extractFirstSearchVideo(html, requestedBy);
}

export async function resolveYouTube(input, requestedBy, maxTracks = config.maxQueueSize, signal) {
  const trimmed = input.trim();
  const id = extractYouTubeVideoId(trimmed);
  const single = id || !isYouTubeUrl(trimmed);
  const key = id ? `video:${id}` : looksLikeUrl(trimmed) ? `url:${trimmed}`
    : `input:${trimmed.replace(/\s+/g, ' ').toLowerCase()}`;
  // Playlist size and contents can change. Never cache or coalesce whole playlists.
  if (!single) return lookupYouTube(trimmed, requestedBy, maxTracks, signal);
  const result = await metadata.get(key, async shared => {
    const found = await lookupYouTube(trimmed, null, 1, shared);
    const track = found.tracks[0];
    const matchedId = !id && track?.durationSec > 0 && extractYouTubeVideoId(track.url);
    if (matchedId && !shared.aborted) metadata.remember(`video:${matchedId}`, found);
    return found;
  }, signal);
  signal?.throwIfAborted();
  return { label: result.label, tracks: result.tracks.map(track => ({ ...track, requestedBy })) };
}

async function lookupYouTube(trimmed, requestedBy, maxTracks, signal) {
  if (!trimmed) {
    throw new Error("Enter a song title or a YouTube/Spotify URL.");
  }

  const isUrl = isYouTubeUrl(trimmed);
  if (looksLikeUrl(trimmed) && !isUrl) {
    throw new Error("Unsupported URL. Use a YouTube or Spotify link.");
  }

  const limit = Math.max(1, Math.min(maxTracks, config.maxQueueSize));
  const videoId = isUrl ? extractYouTubeVideoId(trimmed) : null;

  if (videoId) {
    // The player response already contains title, duration and optional stream info.
    const meta = await lookupVideoMeta(videoId, signal);
    signal?.throwIfAborted();
    if (config.innerTubeDirect && meta?.directUrl) cacheDirectAudioUrl(meta.url, meta.directUrl);
    try {
      const normalized = meta && normalizeYouTubeEntry(meta, requestedBy);
      if (normalized) {
        return { label: normalized.title, tracks: [normalized] };
      }
    } catch {
      signal?.throwIfAborted();
    }
    // Fall back to flat yt-dlp search before invoking full URL extraction.
    try {
      const searchData = await runYtDlpJson([
        "--dump-single-json",
        "--flat-playlist",
        "--playlist-end",
        "1",
        "--",
        `ytsearch1:${videoId}`,
      ], signal);
      const match = (Array.isArray(searchData?.entries) ? searchData.entries : [searchData])
        .find(entry => entry?.id === videoId || extractYouTubeVideoId(entry?.webpage_url ?? entry?.url ?? "") === videoId);
      const normalized = normalizeYouTubeEntry(match, requestedBy);
      if (normalized) {
        return { label: normalized.title, tracks: [normalized] };
      }
    } catch (err) {
      signal?.throwIfAborted();
      if (err.code === 'YT_DLP_UNAVAILABLE') throw err;
    }
  } else if (!isUrl) {
    try {
      const normalized = await fetchYouTubeSearch(trimmed, requestedBy, signal);
      if (normalized) {
        return { label: normalized.title, tracks: [normalized] };
      }
    } catch {
      signal?.throwIfAborted();
    }
  }

  const effectiveLimit = videoId ? 1 : limit;
  const target = videoId
    ? `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`
    : (isUrl ? trimmed : `ytsearch1:${trimmed}`);

  const data = await runYtDlpJson([
    "--dump-single-json",
    ...(videoId ? ["--no-playlist"] : ["--flat-playlist"]),
    "--skip-download",
    "--no-check-formats",
    "--playlist-end",
    String(effectiveLimit),
    "--",
    target,
  ], signal);

  const rawEntries = Array.isArray(data?.entries) ? data.entries : [data];
  const tracks = [];
  for (const entry of rawEntries) {
    if (tracks.length >= effectiveLimit) break;
    const normalized = normalizeYouTubeEntry(entry, requestedBy);
    if (normalized) tracks.push(normalized);
  }

  if (tracks.length === 0) {
    throw new Error("No matching track was found on YouTube.");
  }

  const label = data?.title && tracks.length > 1 ? data.title : tracks[0].title;
  return { label, tracks };
}

function canonicalizeVideoUrl(videoUrl) {
  const id = extractYouTubeVideoId(videoUrl);
  return id ? `https://www.youtube.com/watch?v=${id}` : videoUrl;
}

function pruneDirectUrlCache() {
  const now = Date.now();
  for (const [key, entry] of directUrlCache) {
    if (entry.expiresAt <= now) directUrlCache.delete(key);
  }
  while (directUrlCache.size >= DIRECT_URL_CACHE_MAX) {
    const oldest = directUrlCache.keys().next().value;
    if (oldest === undefined) break;
    directUrlCache.delete(oldest);
  }
}

export function isDirectAudioBlocked(source = 'innertube', now = Date.now()) {
  if (source === 'yt-dlp') return now < ytDlpDirectBlockedUntil;
  return now < innerTubeBlockedUntil;
}

export function noteDirectAudioFailure(source, detail, now = Date.now()) {
  const text = String(detail ?? '');
  const is403 = /\b403\b|forbidden/i.test(text);
  const isCrash = /\bsignal\s+\w+|exit\s+null/i.test(text);
  if (!is403 && !isCrash) return false;
  const cooldownMs = is403 ? DIRECT_403_COOLDOWN_MS : DIRECT_CRASH_COOLDOWN_MS;
  const until = now + cooldownMs;
  if (source === 'yt-dlp') {
    if (ytDlpDirectBlockedUntil < now) {
      console.warn(`[direct] skipping yt-dlp direct audio for ${Math.round(cooldownMs / 60_000)}m after: ${text.slice(0, 120)}`);
    }
    ytDlpDirectBlockedUntil = until;
  } else {
    if (innerTubeBlockedUntil < now) {
      console.warn(`[direct] skipping innertube direct audio for ${Math.round(cooldownMs / 60_000)}m after: ${text.slice(0, 120)}`);
    }
    innerTubeBlockedUntil = until;
  }
  return true;
}

export function resetDirectAudioBlock() {
  innerTubeBlockedUntil = 0;
  ytDlpDirectBlockedUntil = 0;
}

export function invalidateDirectAudioUrl(videoUrl) {
  if (!videoUrl) return;
  directUrlCache.delete(videoUrl);
  directUrlCache.delete(canonicalizeVideoUrl(videoUrl));
}

function makeDirectEntry(url, source) {
  if (!url) return null;
  if (typeof url === 'object' && url.url) return url;
  return {
    url,
    source,
    userAgent: source === 'innertube' ? INNERTUBE_ANDROID_HEADERS['User-Agent'] : null,
  };
}

function cacheDirectAudioUrl(videoUrl, directUrl, source = 'innertube') {
  if (!videoUrl || !directUrl || isDirectAudioBlocked(source)) return;
  const entry = makeDirectEntry(directUrl, source);
  const key = canonicalizeVideoUrl(videoUrl);
  pruneDirectUrlCache();
  directUrlCache.set(key, {
    promise: Promise.resolve(entry),
    expiresAt: directCacheExpiry(entry.url),
  });
}

async function fetchInnerTubeDirectAudioUrl(videoUrl) {
  if (!config.innerTubeDirect || isDirectAudioBlocked('innertube')) return null;
  const videoId = extractYouTubeVideoId(videoUrl);
  if (!videoId) return null;
  const startedAt = Date.now();
  try {
    const data = await requestInnerTubePlayer(videoId);
    const status = data?.playabilityStatus?.status;
    if (status !== 'OK') {
      console.warn('[innertube] direct url unavailable (' + (status || 'unknown') + ') in ' + (Date.now() - startedAt) + 'ms');
      return null;
    }
    const directUrl = selectDirectAudioEntry(data?.streamingData);
    if (!directUrl) {
      console.warn('[innertube] direct url missing in ' + (Date.now() - startedAt) + 'ms');
      return null;
    }
    console.log('[innertube] direct url ok in ' + (Date.now() - startedAt) + 'ms');
    return directUrl;
  } catch (err) {
    console.warn('[innertube] direct url failed in ' + (Date.now() - startedAt) + 'ms: ' + String(err?.message ?? err).slice(0, 160));
    return null;
  }
}

async function fetchDirectAudioUrl(ytDlpPath, videoUrl, signal) {
  if (isDirectAudioBlocked('yt-dlp')) return null;
  const startedAt = Date.now();
  try {
    const { stdout } = await execute(
      ytDlpPath,
      [
        '--ignore-config',
        '--force-ipv4',
        '--socket-timeout', '15',
        '--no-warnings',
        '--no-playlist',
        '--extractor-args', 'youtube:player_client=ios_producer',
        '-f', 'bestaudio[acodec=opus]/bestaudio/best',
        '--print', '%(acodec)s %(asr)s %(audio_channels)s %(url)s',
        '--', videoUrl,
      ],
      {
        signal,
        timeout: 20_000,
        maxBuffer: 256 * 1024,
        windowsHide: true,
        killSignal: 'SIGKILL',
      }
    );
    const lines = stdout.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (lines.length !== 1) {
      console.warn('[yt-dlp] direct url unexpected output (' + lines.length + ' lines) in ' + (Date.now() - startedAt) + 'ms');
      return null;
    }
    const [acodec, asr, audio_channels, url] = lines[0].split(/\s+/);
    return parseAudioEntry({ acodec, asr, audio_channels, url });
  } catch (err) {
    if (signal?.aborted) return null;
    const elapsed = Date.now() - startedAt;
    const stderrLine = String(err?.stderr ?? '').trim().split(/\r?\n/).filter(Boolean).pop();
    const detail = err?.killed
      ? 'timed out after ' + elapsed + 'ms' + (stderrLine ? ': ' + stderrLine : '')
      : (stderrLine || err?.message || err?.code || 'unknown');
    noteDirectAudioFailure('yt-dlp', detail);
    console.warn('[yt-dlp] direct url failed in ' + elapsed + 'ms: ' + String(detail).slice(0, 200));
    return null;
  }
}

function getOrStartDirectAudioUrl(videoUrl, { allowYtDlpFallback = false, signal, workerPath } = {}) {
  const key = canonicalizeVideoUrl(videoUrl);
  const existing = directUrlCache.get(key);
  if (existing && existing.expiresAt > Date.now()) {
    return existing.promise.then(entry => (entry && isDirectAudioBlocked(entry.source) ? null : entry));
  }
  pruneDirectUrlCache();
  const promise = fetchInnerTubeDirectAudioUrl(videoUrl)
    .then(async entry => {
      if (entry || isDirectAudioBlocked('yt-dlp')) return entry;
      const id = extractYouTubeVideoId(videoUrl);
      if (id && workerPath && !extractor.ready) {
        // Share an import already in progress without giving joiners ownership of it.
        if (extractor.starting) await awaitWithSignal(extractor.starting, signal);
        else await extractor.startForPlayback(workerPath, signal);
      }
      if (id && extractor.ready) {
        // After a worker miss, go straight to the playable pipe. A CLI URL
        // probe would repeat the same extraction before the pipe can start.
        if (!extractor.pending && Date.now() >= extractor.retryAt) return extractor.lookup(id, signal);
      }
      if (workerPath || !allowYtDlpFallback || signal?.aborted) return null;
      const release = searches.take();
      try {
        const ytDlp = await resolveYtDlp();
        return await fetchDirectAudioUrl(ytDlp.path, videoUrl, signal);
      } finally { release(); }
    })
    .then(entry => {
      const cached = directUrlCache.get(key);
      if (cached?.promise === promise) {
        if (!entry) directUrlCache.delete(key);
        else {
          cached.expiresAt = directCacheExpiry(entry.url);
        }
      }
      return entry;
    })
    .catch(() => {
      if (directUrlCache.get(key)?.promise === promise) {
        directUrlCache.delete(key);
      }
      return null;
    });
  directUrlCache.set(key, { promise, expiresAt: Date.now() + DIRECT_URL_TTL_MS });
  return promise;
}

export function prefetchDirectAudioUrl(videoUrl, options = {}) {
  if (!videoUrl || !isYouTubeUrl(videoUrl)) return;
  void getOrStartDirectAudioUrl(videoUrl, options);
}

function awaitWithSignal(promise, signal) {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      err => { signal.removeEventListener('abort', onAbort); reject(err); }
    );
  });
}

async function resolveDirectAudioUrl(videoUrl, signal, offset, toolPath) {
  // Only the managed Linux zip application can be imported by extractor.py.
  const workerPath = process.platform === 'linux' && process.env.YTDLP_WORKER !== '0' &&
    toolPath === getYtDlpCachePath('yt-dlp') && !extractor.ready && Date.now() >= extractor.retryAt
    ? toolPath : null;
  // For long seeks a seekable HTTPS input avoids decoding the whole prefix.
  const seek = offset >= 30;
  const lookupMs = workerPath || extractor.ready ? WORKER_LOOKUP_MS + 200 : seek ? 6000 : 1000;
  const budget = AbortSignal.timeout((workerPath ? WORKER_START_MS : 0) + lookupMs);
  const bounded = signal ? AbortSignal.any([signal, budget]) : budget;
  try {
    return await awaitWithSignal(getOrStartDirectAudioUrl(videoUrl, {
      allowYtDlpFallback: seek, signal: bounded, workerPath,
    }), bounded);
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

export function warmupAudioTools() {
  return Promise.allSettled([resolveFfmpegPath(), resolveYtDlp()]);
}

export async function spawnAudioPipeline(videoUrl, options = {}) {
  if (!isYouTubeUrl(videoUrl)) throw Error('Invalid audio URL.');
  const { skipDirect = false, ...pipelineOptions } = options;
  const [binary, ytDlp] = await Promise.all([resolveFfmpegPath(), resolveYtDlp()]);
  // Give a previous stream time to exit after /skip before rejecting a full pool.
  for (let n = 0; n < 40 && streams.used >= streams.limit; n++) {
    await wait(50, undefined, { signal: pipelineOptions.signal });
  }
  pipelineOptions.signal?.throwIfAborted();
  // Reuse the on-demand worker for direct HTTPS. Keep the multi-client pipe fallback.
  const bothBlocked = isDirectAudioBlocked('innertube') && isDirectAudioBlocked('yt-dlp');
  const directWaitStart = Date.now();
  const directEntry = (skipDirect || bothBlocked) ? null : await resolveDirectAudioUrl(videoUrl, pipelineOptions.signal, pipelineOptions.offset, ytDlp.path);
  if (!skipDirect && !bothBlocked) console.log(`[play] direct=${Boolean(directEntry)} wait=${Date.now() - directWaitStart}ms`);
  pipelineOptions.signal?.throwIfAborted();
  const release = await starts.acquire(pipelineOptions.signal);
  try {
    const pipe = launchStream(ytDlp, binary, videoUrl, directEntry, pipelineOptions);
    pipe.ready.then(release, release);
    return pipe;
  } catch (error) {
    release();
    throw error;
  }
}

// Prefer the most recent working pipe client for ten minutes, retaining all fallbacks.
const pipeClients = [{ client: 'ios_producer', sourceArgs: [] }, 'default,-visionos', 'web_embedded'];
let preferredClient = null;
let preferredUntil = 0;

function launchStream(ytDlp, binary, videoUrl, directEntry, pipelineOptions) {
  const playerClients = [...pipeClients];
  const index = playerClients.findIndex(spec => (spec.client ?? spec) === preferredClient);
  if (index > 0 && Date.now() < preferredUntil) playerClients.unshift(...playerClients.splice(index, 1));
  const callerOnDirectFailure = pipelineOptions.onDirectFailure;
  return openPipeline(ytDlp.path, binary, videoUrl, streams, {
    outputFormat: config.inlineVolume ? 'pcm' : 'ogg-opus',
    // Limit how far FFmpeg can encode ahead before backpressure reaches it.
    // 32 KiB still holds about 2s of 96 kbps Opus with Ogg framing.
    highWaterMark: config.inlineVolume ? 256 * 1024 : 32 * 1024,
    ...pipelineOptions,
    directOpus: directEntry?.opus === true,
    probePipeOpus: true,
    directFetcher: (process.env.DIRECT_TRANSPORT === 'ffmpeg' || typeof globalThis.fetch !== 'function')
      ? null
      : (targetUrl, fetchOpts) => globalThis.fetch(targetUrl, fetchOpts),
    directUrl: directEntry?.url ?? null,
    directUserAgent: directEntry?.userAgent ?? null,
    directSource: directEntry?.source ?? null,
    onDirectFailure: info => {
      invalidateDirectAudioUrl(videoUrl);
      noteDirectAudioFailure(info?.source, info?.line);
      callerOnDirectFailure?.(info);
    },
    ...startupBuffer(config.inlineVolume, pipelineOptions.extraBuffer),
    sourceArgs: ytDlp.args,
    playerClients,
    onClientReady(client) {
      preferredClient = client;
      preferredUntil = Date.now() + 600_000;
    },
  });
}

export function startupBuffer(pcm, extraBuffer = false) {
  const base = pcm ? 24 * 1024 : 4 * 1024;
  return { prebufferBytes: extraBuffer ? base * 2 : base, prebufferMs: extraBuffer ? 300 : 150 };
}

export function createPrewarmPipeline(videoUrl, {
  extraBuffer = false,
  offset = 0,
  volume = 100,
  onLog = message => console.warn(message),
  launcher = spawnAudioPipeline,
} = {}) {
  if (!videoUrl || !isYouTubeUrl(videoUrl)) return null;
  const controller = new AbortController();
  const startedAt = Date.now();
  let cancelled = false;
  let consumed = false;
  let transferred = false;
  let settledPipe = null;
  function cancel() {
    if (cancelled || transferred) return;
    cancelled = true;
    controller.abort();
    settledPipe?.cleanup?.();
    settledPipe = null;
  }
  let failed = false;
  let failureInfo = null;
  let firstAudioMs = null;
  const callbacks = {
    paused: () => false,
    fail: info => { failed = true; failureInfo = info; },
    onFirstChunk: null,
    onLog,
  };
  const promise = Promise.resolve().then(() => cancelled ? null : launcher(videoUrl, {
    signal: controller.signal,
    extraBuffer,
    startedAt,
    offset,
    volume,
    paused: () => callbacks.paused(),
    onLog: message => callbacks.onLog(message),
    onFirstChunk: () => {
      if (firstAudioMs == null) firstAudioMs = Date.now() - startedAt;
      callbacks.onFirstChunk?.(firstAudioMs);
    },
    fail: info => {
      callbacks.fail(info);
    },
  })).then(pipe => {
    if (cancelled) {
      pipe?.cleanup?.();
      return null;
    }
    settledPipe = pipe;
    return pipe;
  }, err => {
    if (!cancelled) {
      failed = true;
      failureInfo = err;
    }
    return null;
  });

  return {
    url: videoUrl,
    offset,
    volume,
    startedAt,
    get firstAudioMs() { return firstAudioMs; },
    get failed() { return failed; },
    get failureInfo() { return failureInfo; },
    matches(url, nextOffset, nextVolume) {
      return !cancelled && !consumed && this.url === url && this.offset === nextOffset && this.volume === nextVolume;
    },
    async take({ signal, paused, fail, onFirstChunk, onLog: nextOnLog } = {}) {
      if (cancelled || consumed) return null;
      consumed = true;
      if (nextOnLog) callbacks.onLog = nextOnLog;
      if (paused) callbacks.paused = paused;
      try {
        const pipe = await awaitWithSignal(promise, signal);
        signal?.throwIfAborted();
        if (!pipe || cancelled || failed) {
          cancel();
          return null;
        }
        if (fail) callbacks.fail = fail;
        if (onFirstChunk) callbacks.onFirstChunk = onFirstChunk;
        if (firstAudioMs != null) callbacks.onFirstChunk?.(firstAudioMs);
        signal?.throwIfAborted();
        transferred = true;
        settledPipe = null;
        return pipe;
      } catch (error) {
        cancel();
        throw error;
      }
    },
    cancel,
  };
}
