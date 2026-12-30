import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { config } from './config.js';
import { trackChild } from './cpu.js';

const execAsync = promisify(execFile);
function execute(binary, args, options) {
  const pending = execAsync(binary, args, options);
  trackChild(pending.child, 'binary-probe');
  return pending;
}
const RELEASES_URL = 'https://github.com/yt-dlp/yt-dlp/releases';
const MAX_BINARY_BYTES = 80 * 1024 * 1024;
const METADATA_TIMEOUT_MS = 30_000;
const IDLE_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 180_000;
const DOWNLOAD_ATTEMPTS = 2;
const RETRY_COOLDOWN_MS = 30_000;
const PROBE_TIMEOUT_MS = 15_000;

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

export function getYtDlpProbeCachePath() {
  const dbDir = config.queueDb && config.queueDb !== ':memory:'
    ? path.dirname(config.queueDb)
    : 'data';
  return path.resolve(dbDir, 'bin', 'yt-dlp-probe.json');
}

export async function readYtDlpProbeCache(cacheFile = getYtDlpProbeCachePath(), nodePath = process.execPath) {
  try {
    const raw = JSON.parse(await readFile(cacheFile, 'utf8'));
    if (!raw || typeof raw.path !== 'string' || !Array.isArray(raw.args)) return null;
    if (raw.nodePath !== nodePath) return null;
    if (!Number.isFinite(raw.size) || !Number.isFinite(raw.mtimeMs)) return null;
    const info = await stat(raw.path);
    if (!info.isFile() || info.size !== raw.size || info.mtimeMs !== raw.mtimeMs) return null;
    return { path: raw.path, args: raw.args.filter(a => typeof a === 'string') };
  } catch {
    return null;
  }
}

export async function writeYtDlpProbeCache(result, cacheFile = getYtDlpProbeCachePath(), nodePath = process.execPath) {
  try {
    const info = await stat(result.path);
    if (!info.isFile() || info.size <= 0) return false;
    await mkdir(path.dirname(cacheFile), { recursive: true });
    await writeFile(cacheFile, JSON.stringify({
      path: result.path,
      args: result.args,
      size: info.size,
      mtimeMs: info.mtimeMs,
      nodePath,
    }));
    return true;
  } catch {
    return false;
  }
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

async function hasPython3() {
  if (process.platform !== 'linux') return false;
  try {
    await execute('python3', ['--version'], {
      timeout: 3000,
      windowsHide: true,
      killSignal: 'SIGKILL',
    });
    return true;
  } catch {
    return false;
  }
}

async function probeBinary(binary) {
  const opts = { timeout: PROBE_TIMEOUT_MS, windowsHide: true, killSignal: 'SIGKILL' };
  // A successful help command verifies execution and discovers supported flags in one process.
  let args = [];
  try {
    const { stdout } = await execute(binary, ['--help'], { ...opts, maxBuffer: 2 * 1024 * 1024 });
    if (stdout.includes('--js-runtimes')) {
      args = ['--js-runtimes', `node:${process.execPath}`];
    }
    if (stdout.includes('--remote-components')) {
      args.push('--remote-components', 'ejs:github');
    }
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'EACCES' || err.killed) throw err;
    await execute(binary, ['--version'], opts);
  }
  return { path: binary, args, probedAt: Date.now() };
}

async function fetchWithTimeout(url, init = {}, timeoutMs = METADATA_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function resolveLatestTag() {
  const res = await fetchWithTimeout(`${RELEASES_URL}/latest`, { redirect: 'manual' }, METADATA_TIMEOUT_MS);
  const location = res.headers.get('location') ?? res.url ?? '';
  await res.body?.cancel().catch(() => {});
  const match = location.match(/\/releases\/tag\/([A-Za-z0-9._-]+)$/);
  if (!match) {
    throw new Error(`Could not resolve latest yt-dlp release tag (status ${res.status}).`);
  }
  return match[1];
}

async function downloadAsset(dest, asset, base, expectedHash) {
  await mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
  let size = 0;
  let abortReason = null;
  const controller = new AbortController();
  const abortWith = reason => {
    if (!abortReason) abortReason = reason;
    controller.abort();
  };
  const totalTimer = setTimeout(
    () => abortWith(`total timeout after ${Math.round(DOWNLOAD_TIMEOUT_MS / 1000)}s`),
    DOWNLOAD_TIMEOUT_MS
  );
  let idleTimer = setTimeout(
    () => abortWith(`stalled for ${Math.round(IDLE_TIMEOUT_MS / 1000)}s`),
    IDLE_TIMEOUT_MS
  );
  const resetIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(
      () => abortWith(`stalled for ${Math.round(IDLE_TIMEOUT_MS / 1000)}s`),
      IDLE_TIMEOUT_MS
    );
  };

  try {
    const binRes = await fetch(`${base}/${asset}`, { signal: controller.signal });
    if (!binRes.ok || !binRes.body) {
      throw new Error(`Failed to download ${asset} (${binRes.status}).`);
    }
    resetIdle();
    const hash = createHash('sha256');
    const meter = new Transform({
      transform(chunk, encoding, next) {
        size += chunk.length;
        if (size > MAX_BINARY_BYTES) {
          next(new Error('Downloaded yt-dlp binary exceeded size limit.'));
          return;
        }
        resetIdle();
        hash.update(chunk);
        next(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(binRes.body), meter, createWriteStream(tmp));
    const actualHash = hash.digest('hex');
    if (actualHash !== expectedHash) {
      throw new Error(`SHA-256 mismatch for ${asset}.`);
    }
    if (process.platform !== 'win32') {
      await chmod(tmp, 0o755);
    }
    await rename(tmp, dest);
    return size;
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    if (abortReason) {
      throw new Error(`${asset} download aborted: ${abortReason} (${size} bytes received).`);
    }
    throw err;
  } finally {
    clearTimeout(totalTimer);
    clearTimeout(idleTimer);
  }
}

async function downloadWithRetry(dest, asset, base, expectedHash) {
  let lastErr;
  for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt++) {
    try {
      return await downloadAsset(dest, asset, base, expectedHash);
    } catch (err) {
      lastErr = err;
      if (attempt < DOWNLOAD_ATTEMPTS) {
        console.warn(`[yt-dlp] download attempt ${attempt} failed for ${asset}: ${err?.message ?? err}`);
        await wait(1500);
      }
    }
  }
  throw lastErr;
}

async function downloadYtDlp(candidates) {
  const startedAt = Date.now();
  let tag;
  try {
    tag = await resolveLatestTag();
  } catch (err) {
    throw new Error(`tag lookup failed: ${err?.message ?? err}`);
  }
  const base = `${RELEASES_URL}/download/${encodeURIComponent(tag)}`;

  let sumsText;
  try {
    const sumsRes = await fetchWithTimeout(`${base}/SHA2-256SUMS`, {}, METADATA_TIMEOUT_MS);
    if (!sumsRes.ok) {
      await sumsRes.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${sumsRes.status}`);
    }
    sumsText = await sumsRes.text();
  } catch (err) {
    throw new Error(`checksum fetch failed: ${err?.message ?? err}`);
  }

  let lastErr;
  for (const asset of candidates) {
    const expectedHash = parseSha256Sum(sumsText, asset);
    if (!expectedHash) {
      lastErr = new Error(`Checksum entry missing for ${asset} in release ${tag}.`);
      continue;
    }
    const dest = getYtDlpCachePath(asset);
    if (!dest) continue;
    try {
      const bytes = await downloadWithRetry(dest, asset, base, expectedHash);
      const result = await probeBinary(dest);
      await writeYtDlpProbeCache(result);
      const mb = (bytes / (1024 * 1024)).toFixed(1);
      const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
      console.log(`[yt-dlp] downloaded ${asset} (${tag}, ${mb} MiB in ${elapsed}s) to ${dest}`);
      return result;
    } catch (err) {
      lastErr = err;
      await rm(dest, { force: true }).catch(() => {});
      console.warn(`[yt-dlp] candidate ${asset} failed: ${err?.message ?? err}`);
    }
  }
  throw lastErr ?? new Error('No compatible yt-dlp asset could be installed.');
}

async function getDownloadCandidates() {
  const standalone = getYtDlpAsset();
  const candidates = [];
  if (await hasPython3()) {
    candidates.push('yt-dlp');
  }
  if (standalone) {
    candidates.push(standalone);
  }
  return candidates;
}

export function resetYtDlpCache({ clearCooldown = false } = {}) {
  cached = null;
  if (clearCooldown) lastFailureAt = 0;
}

const probes = new Map();

export function resolveYtDlp({ autoDownload = true } = {}) {
  if (cached) return Promise.resolve(cached);
  if (!probes.has(autoDownload)) {
    const task = locateYtDlp(autoDownload).finally(() => probes.delete(autoDownload));
    probes.set(autoDownload, task);
  }
  return probes.get(autoDownload);
}

async function locateYtDlp(autoDownload) {

  const configured = config.ytDlpPath;
  const isDefault = configured === 'yt-dlp';

  if (isDefault) {
    const persisted = await readYtDlpProbeCache();
    if (persisted) {
      cached = persisted;
      return cached;
    }
  }

  try {
    cached = await probeBinary(configured);
    return cached;
  } catch (err) {
    if (!isDefault) {
      throw err;
    }
  }

  const candidates = await getDownloadCandidates();
  if (candidates.length === 0) {
    throw new Error(`yt-dlp was not found and no prebuilt binary matches ${process.platform}/${process.arch}.`);
  }

  for (const asset of candidates) {
    const dest = getYtDlpCachePath(asset);
    if (!dest) continue;
    try {
      const info = await stat(dest);
      if (info.isFile() && info.size > 0) {
        cached = await probeBinary(dest);
        await writeYtDlpProbeCache(cached);
        return cached;
      }
    } catch {
      // Cache miss or unusable binary; try next candidate or download.
    }
  }

  if (!autoDownload) {
    throw new Error('yt-dlp was not found.');
  }

  if (inFlight) return inFlight;
  if (Date.now() - lastFailureAt < RETRY_COOLDOWN_MS) {
    throw new Error('yt-dlp auto-download is cooling down after a recent failure.');
  }

  inFlight = downloadYtDlp(candidates)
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