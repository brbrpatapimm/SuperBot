import { spawn } from 'node:child_process';
import { noteWork, trackChild } from './cpu.js';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./extractor.py', import.meta.url));
// A quota-limited host may need more than 8s to import the yt-dlp zip.
export const WORKER_START_MS = 18_000;
export const WORKER_LOOKUP_MS = 6_000;

// Never send arbitrary worker output to FFmpeg or log signed media URLs.
export function parseAudioEntry(info) {
  if (typeof info?.url !== 'string' || info.url.length > 16384) return null;
  let url;
  try { url = new URL(info.url); } catch { return null; }
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.googlevideo.com') ||
      url.username || url.password || url.port) return null;
  const expiry = url.searchParams.get('expire');
  if (expiry !== null && !(Number(expiry) * 1000 > Date.now() + 15000)) return null;
  return {
    url: url.href, source: 'yt-dlp', userAgent: null,
    opus: info.acodec === 'opus' && Number(info.asr) === 48000 && Number(info.audio_channels) === 2,
  };
}

// One worker per bot. Never queue foreground playback behind another lookup.
export class AudioExtractor {
  constructor({ launch = spawn, timeout = WORKER_LOOKUP_MS } = {}) {
    this.launch = launch;
    this.timeout = timeout;
    this.retryAt = 0;
  }

  start(path) {
    if (this.child || Date.now() < this.retryAt) return;
    const started = Date.now();
    const child = this.launch('python3', ['-I', '-B', '-u', script, path], {
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    });
    trackChild(child, 'extractor');
    noteWork('extractor-start');
    this.child = child;
    this.ready = false;
    const { promise, resolve } = Promise.withResolvers();
    this.starting = promise;
    this.finishStart = resolve;
    const failed = () => {
      if (this.child !== child) return;
      this.stop(60000);
      console.warn('[extractor] worker unavailable, using CLI');
    };
    this.startTimer = setTimeout(() => {
      if (this.child !== child || this.ready) return;
      console.warn(`[extractor] startup timeout after ${Date.now() - started}ms, cooldown=60s`);
      this.stop(60000);
    }, WORKER_START_MS);
    this.startTimer.unref();
    child.once('error', failed);
    child.once('exit', failed);
    child.stdin.on('error', failed);
    child.stdout.on('error', failed);
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (this.child !== child) return;
      buffer += chunk;
      if (buffer.length > 32768) return failed();
      if (!buffer.includes('\n')) return;
      if (buffer.indexOf('\n') !== buffer.length - 1) return failed();
      let message;
      try { message = JSON.parse(buffer); } catch { return failed(); }
      buffer = '';
      if (!this.ready && message?.ready === true) {
        clearTimeout(this.startTimer);
        this.ready = true;
        this.starting = null;
        this.finishStart(true);
        this.finishStart = null;
        console.log(`[extractor] ready in ${Date.now() - started}ms`);
      } else if (this.pending) {
        const entry = parseAudioEntry(message);
        if (!entry) this.retryAt = Date.now() + 60000;
        this.pending(entry);
      } else failed();
    });
    return promise;
  }

  // Only the request that launched a cold worker waits for it. Other callers
  // keep the non-queuing lookup behaviour and can fall back to the CLI.
  async startForPlayback(path, signal) {
    signal?.throwIfAborted();
    if (this.child || Date.now() < this.retryAt) return this.ready === true;
    const startup = this.start(path);
    const child = this.child;
    const cancel = () => {
      if (this.child === child && !this.ready) this.stop(signal.reason?.name === 'TimeoutError' ? 60000 : 0);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const ready = await startup;
      signal?.throwIfAborted();
      return ready && this.child === child;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }

  async lookup(id, signal) {
    signal?.throwIfAborted();
    if (!this.ready || this.pending || Date.now() < this.retryAt || !/^[\w-]{11}$/.test(id)) return null;
    const started = Date.now();
    noteWork('extractor-lookup');
    const result = await new Promise(resolve => {
      const abort = () => this.stop();
      const timer = setTimeout(() => {
        console.warn(`[extractor] lookup timeout after ${Date.now() - started}ms, cooldown=60s`);
        this.stop(60000);
      }, this.timeout);
      this.pending = entry => {
        this.pending = null;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        resolve(entry);
      };
      signal?.addEventListener('abort', abort, { once: true });
      this.child.stdin.write(id + '\n');
    });
    signal?.throwIfAborted();
    console.log(`[extractor] ${result ? 'hit' : 'fallback'} ${Date.now() - started}ms`);
    return result;
  }

  stop(delay = 0) {
    const child = this.child;
    this.child = null;
    this.ready = false;
    this.retryAt = Date.now() + delay;
    clearTimeout(this.startTimer);
    this.starting = null;
    this.finishStart?.(false);
    this.finishStart = null;
    this.pending?.(null);
    child?.kill('SIGKILL');
  }
}

export const extractor = new AudioExtractor();