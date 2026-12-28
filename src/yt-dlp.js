import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { chmod, mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { config } from './config.js';

const execute = promisify(execFile);
const RELEASES_URL = 'https://github.com/yt-dlp/yt-dlp/releases';
const MAX_BINARY_BYTES = 80 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const RETRY_COOLDOWN_MS = 5 * 60_000;

let cached = null;
let inFlight = null;
let lastFailureAt = 0;

export function getYtDlpAsset(platform = process.platform, arch = process.arch) {
  if (platform === 'linux') {
    if (arch === 'x64') return 'yt-dlp_linux';
    if (arch === 'arm64') return 'yt-dlp_linux_aarch64';
    return null;
  }
  if (platform === 'win32') {
    return arch === 'x64' ? 'yt-dlp.exe' : null;
  }
  if (platform === 'darwin') {
    return arch === 'x64' || arch === 'arm64' ? 'yt-dlp_macos' : null;
  }
  return null;
}

export function getYtDlpCachePath(asset = getYtDlpAsset()) {
  if (!asset) return null;
  const dbDir = config.queueDb && config.queueDb !== ':memory:'
    ? path.dirname(config.queueDb)
    : 'data';
  return path.resolve(dbDir, 'bin', asset);
}

export function parseSha256Sum(text, asset) {
  for (const line of String(text).split(/\r?\n/)) {
    const match = line.trim().match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (match && match[2].trim() === asset) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

async function probeBinary(binary) {
  const opts = { timeout: 5000, windowsHide: true, killSignal: 'SIGKILL' };
  await execute(binary, ['--version'], opts);
  let args = [];
  try {
    const { stdout } = await execute(binary, ['--help'], {
      ...opts,
      maxBuffer: 2 * 1024 * 1024,
    });
    if (stdout.includes('--js-runtimes')) {
      args = ['--js-runtimes', `node:${process.execPath}`];
    }
  } catch {
    // Keep empty extra args when help output cannot be inspected.
  }
  return { path: binary, args };
}

async function fetchWithTimeout(url, init = {}, timeoutMs = DOWNLOAD_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function resolveLatestTag() {
  const res = await fetchWithTimeout(`${RELEASES_URL}/latest`, { redirect: 'manual' }, 15_000);
  const location = res.headers.get('location') ?? '';
  await res.body?.cancel().catch(() => {});
  const match = location.match(/\/releases\/tag\/([A-Za-z0-9._-]+)$/);
  if (!match) {
    throw new Error(`Could not resolve latest yt-dlp release tag (status ${res.status}).`);
  }
  return match[1];
}

async function downloadYtDlp(dest, asset) {
  const tag = await resolveLatestTag();
  const base = `${RELEASES_URL}/download/${encodeURIComponent(tag)}`;

  const sumsRes = await fetchWithTimeout(`${base}/SHA2-256SUMS`, {}, 15_000);
  if (!sumsRes.ok) {
    await sumsRes.body?.cancel().catch(() => {});
    throw new Error(`Failed to fetch yt-dlp checksums (${sumsRes.status}).`);
  }
  const expectedHash = parseSha256Sum(await sumsRes.text(), asset);
  if (!expectedHash) {
    throw new Error(`Checksum entry missing for ${asset} in release ${tag}.`);
  }

  await mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.tmp`;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
    try {
      const binRes = await fetch(`${base}/${asset}`, { signal: controller.signal });
      if (!binRes.ok || !binRes.body) {
        throw new Error(`Failed to download ${asset} (${binRes.status}).`);
      }
      const hash = createHash('sha256');
      let size = 0;
      const meter = new Transform({
        transform(chunk, encoding, next) {
          size += chunk.length;
          if (size > MAX_BINARY_BYTES) {
            next(new Error('Downloaded yt-dlp binary exceeded size limit.'));
            return;
          }
          hash.update(chunk);
          next(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(binRes.body), meter, createWriteStream(tmp));
      const actualHash = hash.digest('hex');
      if (actualHash !== expectedHash) {
        throw new Error(`SHA-256 mismatch for ${asset}.`);
      }
    } finally {
      clearTimeout(timer);
    }

    if (process.platform !== 'win32') {
      await chmod(tmp, 0o755);
    }
    await rename(tmp, dest);
    console.log(`[yt-dlp] downloaded ${asset} (${tag}) to ${dest}`);
    return await probeBinary(dest);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

export function resetYtDlpCache({ clearCooldown = false } = {}) {
  cached = null;
  if (clearCooldown) lastFailureAt = 0;
}

export async function resolveYtDlp({ autoDownload = true } = {}) {
  if (cached) return cached;

  const configured = config.ytDlpPath;
  const isDefault = configured === 'yt-dlp';

  try {
    cached = await probeBinary(configured);
    return cached;
  } catch (err) {
    if (!isDefault) {
      throw err;
    }
  }

  const asset = getYtDlpAsset();
  const dest = getYtDlpCachePath(asset);
  if (!asset || !dest) {
    throw new Error(`yt-dlp was not found and no prebuilt binary matches ${process.platform}/${process.arch}.`);
  }

  try {
    const info = await stat(dest);
    if (info.isFile() && info.size > 0) {
      cached = await probeBinary(dest);
      return cached;
    }
  } catch {
    // Cache miss or unusable binary; fall through to download.
  }

  if (!autoDownload) {
    throw new Error('yt-dlp was not found.');
  }

  if (inFlight) return inFlight;
  if (Date.now() - lastFailureAt < RETRY_COOLDOWN_MS) {
    throw new Error('yt-dlp auto-download is cooling down after a recent failure.');
  }

  inFlight = downloadYtDlp(dest, asset)
    .then(result => {
      cached = result;
      lastFailureAt = 0;
      return result;
    })
    .catch(err => {
      lastFailureAt = Date.now();
      console.warn(`[yt-dlp] auto-download failed: ${err?.message ?? err}`);
      throw err;
    })
    .finally(() => {
      inFlight = null;
    });

  return inFlight;
}