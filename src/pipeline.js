import { spawn } from 'node:child_process';
import { Transform } from 'node:stream';

function appendTail(prev, chunk) {
  const next = prev + String(chunk);
  return next.length > 2048 ? next.slice(-2048) : next;
}

export function openPipeline(source, decoder, url, slots, {
  signal, offset = 0, paused = () => false, fail = () => {},
  launch = spawn, startup = 60000, stall = 20000, interval = 1000,
  sourceArgs = [],
  onLog = message => console.warn(message)
} = {}) {
  signal?.throwIfAborted();
  const release = slots.take();
  const children = new Set();
  let closed = false;
  let last = Date.now();
  let started = false;
  const startupLimit = offset > 0 ? Math.min(180000, startup + offset * 100) : startup;
  let timer;
  let input;
  let output;
  const stream = new Transform({
    transform(chunk, encoding, next) {
      started = true;
      last = Date.now();
      next(null, chunk);
    }
  });

  function cleanup() {
    if (closed) return;
    closed = true;
    clearInterval(timer);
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

  function child(bin, args, stdin, label) {
    const proc = launch(bin, args, { windowsHide: true, stdio: [stdin, 'pipe', 'pipe'] });
    let stderrTail = '';
    children.add(proc);
    proc.stderr?.on('data', chunk => { stderrTail = appendTail(stderrTail, chunk); });
    proc.stderr?.on('error', () => {});
    proc.on('error', err => {
      if (!closed) onLog(`[${label}] spawn error: ${err?.code ?? err?.message ?? err}`);
      failed();
    });
    proc.stdout.on('error', failed);
    // Handle EPIPE if skip or stop closes the pipe early.
    proc.stdin?.on('error', failed);
    proc.once('close', code => {
      children.delete(proc);
      if (!children.size) release();
      if (closed) return;
      if (code !== 0 || (proc === output && !started)) {
        const line = stderrTail.trim().split('\n').pop();
        if (line) onLog(`[${label}] exit ${code}: ${line}`);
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
    input = child(source, ['--ignore-config', '--force-ipv4', '--socket-timeout', '20', ...sourceArgs, '-f', 'bestaudio/best', '--no-playlist', '--no-warnings', '-o', '-', '--', url], 'ignore', 'yt-dlp');
    const seek = offset > 0 ? ['-ss', String(Math.floor(offset))] : [];
    output = child(decoder, ['-loglevel', 'error', '-i', 'pipe:0', ...seek, '-vn', '-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1'], 'pipe', 'ffmpeg');
    signal?.addEventListener('abort', cleanup, { once: true });
    input.stdout.pipe(output.stdin);
    output.stdout.pipe(stream, { end: false });
    timer = setInterval(() => {
      if (paused()) last = Date.now();
      else if (Date.now() - last >= (started ? stall : startupLimit)) failed();
    }, interval);
    timer.unref();
    return { stream, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}
