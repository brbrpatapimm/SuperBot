import { spawn } from 'node:child_process';
import { Transform } from 'node:stream';

const RETRYABLE_YTDLP_ERROR = /HTTP Error 403|No video formats found|Requested format is not available/i;

function appendTail(prev, chunk) {
  const next = prev + String(chunk);
  return next.length > 2048 ? next.slice(-2048) : next;
}

function resolveClientSpec(entry, defaultSourceArgs) {
  if (typeof entry === 'string') return { name: entry, args: defaultSourceArgs };
  if (entry && typeof entry === 'object') {
    return {
      name: entry.client ?? null,
      args: Array.isArray(entry.sourceArgs) ? entry.sourceArgs : defaultSourceArgs,
    };
  }
  return { name: null, args: defaultSourceArgs };
}

function buildDecoderArgs(seek, outputFormat, volume) {
  const base = ['-loglevel', 'error', '-probesize', '128k', '-analyzeduration', '0', '-i', 'pipe:0', ...seek, '-vn'];
  const clamped = Math.min(150, Math.max(1, Math.round(Number(volume) || 100)));
  if (outputFormat === 'ogg-opus') {
    const filter = clamped === 100
      ? []
      : ['-af', `volume=${Math.pow(clamped / 100, 1.660964).toFixed(3)}`];
    return [
      ...base,
      ...filter,
      '-ar', '48000',
      '-ac', '2',
      '-c:a', 'libopus',
      '-b:a', '96k',
      '-vbr', 'on',
      '-compression_level', '5',
      '-frame_duration', '20',
      '-application', 'audio',
      '-f', 'ogg',
      '-page_duration', '20000',
      'pipe:1'
    ];
  }
  return [...base, '-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1'];
}

function buildSourceArgs(url, sourceArgs, clientName) {
  const clientArgs = clientName ? ['--extractor-args', `youtube:player_client=${clientName}`] : [];
  return [
    '--ignore-config',
    '--force-ipv4',
    '--socket-timeout', '20',
    '--no-progress',
    ...sourceArgs,
    ...clientArgs,
    '-f', 'bestaudio/best',
    '--no-playlist',
    '--no-warnings',
    '-o', '-',
    '--', url
  ];
}

export function openPipeline(source, decoder, url, slots, {
  signal, offset = 0, paused = () => false, fail = () => {},
  launch = spawn, startup = 60000, stall = 20000, interval = 1000,
  sourceArgs = [],
  playerClients = [],
  retryDelayMs = 1000,
  volume = 100,
  outputFormat = 'ogg-opus',
  highWaterMark = outputFormat === 'ogg-opus' ? 128 * 1024 : 256 * 1024,
  onFirstChunk = null,
  onLog = message => console.warn(message)
} = {}) {
  signal?.throwIfAborted();
  const release = slots.take();
  const children = new Set();
  const clients = playerClients.length > 0 ? playerClients : [null];
  let clientIndex = 0;
  let closed = false;
  let last = Date.now();
  let started = false;
  const startupLimit = offset > 0 ? Math.min(180000, startup + offset * 100) : startup;
  let timer;
  let retryTimer;
  let input;
  let output;
  const stream = new Transform({
    highWaterMark,
    transform(chunk, encoding, next) {
      if (!started) {
        started = true;
        onFirstChunk?.();
      }
      last = Date.now();
      next(null, chunk);
    }
  });

  function cleanup() {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    clearTimeout(retryTimer);
    signal?.removeEventListener('abort', cleanup);
    input?.stdout?.unpipe();
    output?.stdin?.destroy();
    output?.stdout?.unpipe();
    stream.destroy();
    for (const proc of children) {
      try { proc.kill('SIGTERM'); } catch {}
    }
    if (!children.size) release();
    else setTimeout(() => {
      for (const proc of children) {
        try { proc.kill('SIGKILL'); } catch {}
      }
    }, 1500).unref();
  }

  function failed() {
    if (closed) return;
    cleanup();
    fail();
  }

  function spawnInput() {
    const clientSpec = resolveClientSpec(clients[clientIndex], sourceArgs);
    const proc = launch(source, buildSourceArgs(url, clientSpec.args, clientSpec.name), { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderrTail = '';
    input = proc;
    children.add(proc);
    proc.stderr?.on('data', chunk => { stderrTail = appendTail(stderrTail, chunk); });
    proc.stderr?.on('error', () => {});
    proc.on('error', err => {
      if (!closed) onLog(`[yt-dlp] spawn error: ${err?.code ?? err?.message ?? err}`);
      failed();
    });
    proc.stdout.on('error', failed);
    if (output) proc.stdout.pipe(output.stdin, { end: false });
    proc.once('close', code => {
      children.delete(proc);
      if (closed) {
        if (!children.size) release();
        return;
      }
      if (code !== 0) {
        const line = stderrTail.trim().split('\n').pop();
        if (!started && clientIndex + 1 < clients.length && RETRYABLE_YTDLP_ERROR.test(stderrTail)) {
          if (output) proc.stdout.unpipe(output.stdin);
          const nextClient = resolveClientSpec(clients[++clientIndex], sourceArgs);
          last = Date.now();
          onLog(`[yt-dlp] retrying with ${nextClient.name ?? 'default'} after: ${line || `exit ${code}`}`);
          retryTimer = setTimeout(() => {
            retryTimer = null;
            if (closed) return;
            last = Date.now();
            try {
              spawnInput();
            } catch (err) {
              onLog(`[yt-dlp] retry spawn error: ${err?.code ?? err?.message ?? err}`);
              failed();
            }
          }, retryDelayMs);
          retryTimer.unref?.();
          return;
        }
        if (!children.size) release();
        if (line) onLog(`[yt-dlp] exit ${code}: ${line}`);
        return failed();
      }
      if (output && !output.stdin?.destroyed) output.stdin.end();
      if (!children.size) {
        release();
        clearInterval(timer);
        stream.end();
      }
    });
    return proc;
  }

  function spawnOutput(seek) {
    const proc = launch(decoder, buildDecoderArgs(seek, outputFormat, volume), { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderrTail = '';
    children.add(proc);
    proc.stderr?.on('data', chunk => { stderrTail = appendTail(stderrTail, chunk); });
    proc.stderr?.on('error', () => {});
    proc.on('error', err => {
      if (!closed) onLog(`[ffmpeg] spawn error: ${err?.code ?? err?.message ?? err}`);
      failed();
    });
    proc.stdout.on('error', failed);
    // Handle EPIPE if skip or stop closes the pipe early.
    proc.stdin?.on('error', failed);
    proc.once('close', code => {
      children.delete(proc);
      if (!children.size) release();
      if (closed) return;
      if (code !== 0 || !started) {
        const line = stderrTail.trim().split('\n').pop();
        if (line) onLog(`[ffmpeg] exit ${code}: ${line}`);
        return failed();
      }
      if (!children.size) {
        clearInterval(timer);
        stream.end();
      }
    });
    return proc;
  }

  try {
    stream.on('error', failed);
    input = spawnInput();
    const seek = offset > 0 ? ['-ss', String(Math.floor(offset))] : [];
    output = spawnOutput(seek);
    signal?.addEventListener('abort', cleanup, { once: true });
    input.stdout.pipe(output.stdin, { end: false });
    output.stdout.pipe(stream, { end: false });
    timer = setInterval(() => {
      if (paused()) last = Date.now();
      else if (Date.now() - last >= (started ? stall : startupLimit)) failed();
    }, interval);
    timer.unref();
    return { stream, cleanup, outputFormat };
  } catch (err) {
    cleanup();
    throw err;
  }
}
