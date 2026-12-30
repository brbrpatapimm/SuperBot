import { spawn } from 'node:child_process';
import { trackChild } from './cpu.js';
import { PassThrough, Readable, Transform } from 'node:stream';
import { demuxProbe, StreamType } from '@discordjs/voice';

const RETRYABLE_YTDLP_ERROR = /HTTP Error 403|No video formats found|Requested format is not available/i;
const FFMPEG_WARN_RE = /reconnect|corrupt|invalid data|truncat|non-monoton|dts|pts|buffer|underflow|overrun|drop|queue input is backward/i;
const FFMPEG_ERR_RE = /error|fail|invalid|forbidden|timed?\s*out|denied|\b(?:403|404|429|5\d\d)\b/i;

function appendTail(prev, chunk) {
  const next = prev + String(chunk);
  return next.length > 2048 ? next.slice(-2048) : next;
}

function extractErrorLine(tail) {
  const lines = tail.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (FFMPEG_ERR_RE.test(lines[i])) return lines[i];
  }
  return lines.at(-1) ?? '';
}

function formatExitDetail(code, signal) {
  if (code !== null && code !== undefined) return `exit ${code}`;
  if (signal) return `signal ${signal}`;
  return 'exit null';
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

// Probe a disposable prefix. demuxProbe pushes bytes back onto its input,
// which can reorder buffered data or fail if the original pipe already ended.
async function probeOpus(prefix) {
  const sample = new PassThrough();
  try {
    const probe = demuxProbe(sample, prefix.length, head =>
      head.length >= 19 && head.toString('latin1', 0, 8) === 'OpusHead' &&
      head[8] === 1 && head[9] === 2 && head.readUInt32LE(12) === 48000 && head[18] === 0);
    sample.write(prefix);
    const { type } = await probe;
    return type === StreamType.WebmOpus || type === StreamType.OggOpus;
  } catch {
    return false;
  } finally {
    sample.destroy();
  }
}

// Five 20ms frames per page reduce Ogg headers and demux work in Node.
const OGG_OUTPUT = ['-f', 'ogg', '-page_duration', '100000', 'pipe:1'];

function buildDecoderArgs(seek, outputFormat, volume, inputTarget = 'pipe:0', userAgent = null, directOpus = false, copyOpus = false) {
  const isDirect = inputTarget !== 'pipe:0';
  const uaFlags = isDirect && userAgent ? ['-user_agent', userAgent] : [];
  const inputFlags = isDirect
    ? ['-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5', '-rw_timeout', '15000000', ...uaFlags, '-probesize', '64k', '-analyzeduration', '0', ...seek, '-i', inputTarget, '-vn']
    : ['-probesize', '128k', '-analyzeduration', '0', '-i', 'pipe:0', ...seek, '-vn'];
  const base = ['-loglevel', 'warning', '-filter_threads', '1', '-threads', '1', ...inputFlags];
  const clamped = Math.min(150, Math.max(1, Math.round(Number(volume) || 100)));
  if (outputFormat === 'ogg-opus') {
    if (((isDirect && directOpus) || copyOpus) && clamped === 100 && !seek.length) {
      return [...base, '-map', '0:a:0', '-c:a', 'copy', ...OGG_OUTPUT];
    }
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
      '-compression_level', '0',
      '-frame_duration', '20',
      '-application', 'audio',
      ...OGG_OUTPUT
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
    '-f', 'bestaudio[acodec=opus]/bestaudio/best',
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
  highWaterMark = 256 * 1024,
  directUrl = null,
  directUserAgent = null,
  directSource = null,
  directOpus = false,
  probePipeOpus = false,
  directFetcher = null,
  prebufferBytes = 0,
  prebufferMs = 350,
  stallWarnMs = 2000,
  warnThrottleMs = 5000,
  now = Date.now,
  startedAt = now(),
  onFirstChunk = null,
  onClientReady = null,
  onDirectFailure = null,
  onLog = message => console.warn(message)
} = {}) {
  signal?.throwIfAborted();
  const release = slots.take();
  const children = new Set();
  const stages = { startedAt };
  const clients = playerClients.length > 0 ? playerClients : [null];
  const seek = offset > 0 ? ['-ss', String(Math.floor(offset))] : [];
  const probePipe = probePipeOpus && outputFormat === 'ogg-opus' && volume === 100 && !seek.length;
  let clientIndex = 0;
  let closed = false;
  let last = now();
  let started = false;
  let usingDirect = Boolean(directUrl);
  let directAbort = null;
  let directReadable = null;
  let directFetchTimer = null;
  let bufferedBytes = 0;
  let bytes = 0;
  let stallCount = 0;
  let maxGapMs = 0;
  let lastGapWarnAt = 0;
  let lastFfmpegWarnAt = 0;
  let activeGapLogged = false;
  let readySettled = false;
  let prebufferTimer;
  let resolveReady;
  const ready = new Promise(resolve => { resolveReady = resolve; });
  const settleReady = () => {
    if (readySettled) return;
    readySettled = true;
    if (started && !closed) stages.ffmpegReady = now();
    clearTimeout(prebufferTimer);
    resolveReady();
  };
  const startupLimit = offset > 0 ? Math.min(180000, startup + offset * 100) : startup;
  const backpressureThreshold = Math.min(highWaterMark, 16 * 1024);
  let timer;
  let retryTimer;
  let input;
  let output;
  const isBackpressured = () => (
    started && (
      Boolean(output?.stdout?.isPaused?.())
      || stream.writableNeedDrain
      || stream.readableLength + stream.writableLength >= backpressureThreshold
    )
  );
  const stream = new Transform({
    highWaterMark,
    transform(chunk, encoding, next) {
      const t = now();
      if (!started) {
        started = true;
        stages.firstAudio = t;
        if (!usingDirect) onClientReady?.(resolveClientSpec(clients[clientIndex], sourceArgs).name);
        onFirstChunk?.();
        if (prebufferBytes > 0 && prebufferMs > 0) {
          prebufferTimer = setTimeout(settleReady, prebufferMs);
          prebufferTimer.unref?.();
        }
      } else if (!paused() && !isBackpressured()) {
        const gap = t - last;
        if (gap > maxGapMs) maxGapMs = gap;
        if (stallWarnMs > 0 && gap >= stallWarnMs && !activeGapLogged) {
          stallCount += 1;
          if (t - lastGapWarnAt >= warnThrottleMs) {
            lastGapWarnAt = t;
            onLog(`[pipeline] slow chunk gap=${gap}ms mode=${usingDirect ? 'direct' : 'pipe'}`);
          }
        }
      }
      activeGapLogged = false;
      bytes += chunk.length;
      bufferedBytes += chunk.length;
      if (bufferedBytes >= prebufferBytes) settleReady();
      last = t;
      next(null, chunk);
    },
    flush(done) {
      settleReady();
      done();
    }
  });

  function clearDirectResources() {
    clearTimeout(directFetchTimer);
    directFetchTimer = null;
    directAbort?.abort();
    directAbort = null;
    directReadable?.destroy();
    directReadable = null;
  }

  function cleanup() {
    if (closed) return;
    closed = true;
    settleReady();
    clearInterval(timer);
    clearTimeout(retryTimer);
    clearDirectResources();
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

  function failed(info) {
    if (closed) return;
    cleanup();
    fail(info);
  }

  function retireOutput() {
    if (output) {
      const prev = output;
      prev._retiredOutput = true;
      output = null;
      prev.stdin?.destroy();
      prev.stdout?.unpipe();
      try { prev.kill('SIGTERM'); } catch {}
    }
  }

  function fallbackToPipe(detail) {
    if (closed || !usingDirect || started) return;
    usingDirect = false;
    clearDirectResources();
    retireOutput();
    onDirectFailure?.({ source: directSource, line: detail });
    onLog(`[ffmpeg] direct stream failed (${detail}), falling back to yt-dlp pipe`);
    last = now();
    activeGapLogged = false;
    try {
      spawnInput();
    } catch (err) {
      onLog(`[yt-dlp] fallback spawn error: ${err?.code ?? err?.message ?? err}`);
      failed();
    }
  }

  function connectDecoder(proc, copyOpus, prefix) {
    if (!output) {
      output = spawnOutput(seek, 'pipe:0', { copyOpus });
      output.stdout.pipe(stream, { end: false });
    }
    if (prefix) output.stdin.write(prefix);
    proc.stdout.pipe(output.stdin, { end: false });
  }

  async function connectProbedInput(proc) {
    const chunks = [];
    let size = 0;
    for await (const chunk of proc.stdout.iterator({ destroyOnReturn: false })) {
      if (!size) stages.firstByte = now();
      chunks.push(chunk);
      size += chunk.length;
      if (size >= 4096) break;
    }
    if (!size || closed || input !== proc) return;
    const prefix = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size);
    const copy = await probeOpus(prefix.subarray(0, 4096));
    if (closed || input !== proc) return;
    connectDecoder(proc, copy, prefix);
  }

  function spawnInput() {
    const clientSpec = resolveClientSpec(clients[clientIndex], sourceArgs);
    const proc = launch(source, buildSourceArgs(url, clientSpec.args, clientSpec.name), { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderrTail = '';
    trackChild(proc, 'yt-dlp-pipe');
    input = proc;
    children.add(proc);
    stages.ytdlpSpawn = now();
    delete stages.firstByte;
    if (!probePipe) proc.stdout.once('data', () => { stages.firstByte = now(); });
    proc.stderr?.on('data', chunk => { stderrTail = appendTail(stderrTail, chunk); });
    proc.stderr?.on('error', () => {});
    proc.on('error', err => {
      if (!closed) onLog(`[yt-dlp] spawn error: ${err?.code ?? err?.message ?? err}`);
      failed();
    });
    proc.stdout.on('error', failed);
    let connecting;
    if (probePipe) {
      connecting = connectProbedInput(proc).catch(err => {
        if (closed || input !== proc) return;
        onLog(`[pipeline] pipe setup failed (${err?.code ?? 'stream error'})`);
        failed();
      });
    }
    proc.once('close', async code => {
      if (code === 0 && connecting && !closed) await connecting;
      children.delete(proc);
      if (closed) {
        if (!children.size) release();
        return;
      }
      if (code !== 0) {
        const line = stderrTail.trim().split('\n').pop();
        if (!started && clientIndex + 1 < clients.length && RETRYABLE_YTDLP_ERROR.test(stderrTail)) {
          input = null;
          // A retry may select a different codec. Never feed it to a decoder
          // that already consumed the failed client's header.
          if (probePipe && output) {
            proc.stdout.unpipe(output.stdin);
            retireOutput();
          }
          if (output?.stdin) proc.stdout.unpipe(output.stdin);
          const nextClient = resolveClientSpec(clients[++clientIndex], sourceArgs);
          last = now();
          onLog(`[yt-dlp] retrying with ${nextClient.name ?? 'default'} after: ${line || `exit ${code}`}`);
          retryTimer = setTimeout(() => {
            retryTimer = null;
            if (closed) return;
            last = now();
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
      if (!output) return failed();
      if (output.stdin && !output.stdin.destroyed) output.stdin.end();
      if (!children.size) {
        release();
        clearInterval(timer);
        stream.end();
      }
    });
    if (!probePipe) connectDecoder(proc, false);
    return proc;
  }

  function spawnOutput(seek, inputTarget = 'pipe:0', { copyOpus = false, directAttempt = false } = {}) {
    const isDirect = inputTarget !== 'pipe:0';
    const isDirectAttempt = isDirect || directAttempt;
    const args = buildDecoderArgs(seek, outputFormat, volume, inputTarget, directUserAgent, directOpus, copyOpus);
    const proc = launch(
      decoder,
      args,
      { windowsHide: true, stdio: [isDirect ? 'ignore' : 'pipe', 'pipe', 'pipe'] }
    );
    let stderrTail = '';
    const mode = outputFormat === 'ogg-opus' ? (args.includes('copy') ? 'copy' : 'encode') : 'pcm';
    trackChild(proc, `ffmpeg-${mode}`);
    if (probePipeOpus) onLog(`[pipeline] input=${isDirectAttempt ? 'direct' : 'pipe'} audio=${mode}`);
    stages.ffmpegSpawn = now();
    let stderrLineBuf = '';
    children.add(proc);
    proc.stderr?.on('data', chunk => {
      const text = String(chunk).replace(/https?:\/\/\S+/gi, '[media]');
      stderrTail = appendTail(stderrTail, text);
      stderrLineBuf += text;
      const lines = stderrLineBuf.split(/\r?\n/);
      stderrLineBuf = lines.pop() ?? '';
      if (stderrLineBuf.length > 1024) stderrLineBuf = stderrLineBuf.slice(-1024);
      for (const raw of lines) {
        const line = raw.trim();
        if (!line || !FFMPEG_WARN_RE.test(line)) continue;
        const t = now();
        if (!closed && t - lastFfmpegWarnAt >= warnThrottleMs) {
          lastFfmpegWarnAt = t;
          onLog(`[ffmpeg] warn: ${line.slice(0, 180)}`);
        }
      }
    });
    proc.stderr?.on('error', () => {});
    proc.on('error', err => {
      if (proc._retiredOutput) return;
      if (!closed) onLog(`[ffmpeg] spawn error: ${err?.code ?? err?.message ?? err}`);
      failed({ fromDirect: usingDirect });
    });
    proc.stdout.on('error', () => {
      if (proc._retiredOutput) return;
      failed({ fromDirect: usingDirect });
    });
    // Handle EPIPE if skip or stop closes the pipe early.
    proc.stdin?.on('error', () => {
      if (proc._retiredOutput) return;
      if (isDirectAttempt && usingDirect && !started) return;
      failed({ fromDirect: usingDirect });
    });
    proc.once('close', (code, procSignal) => {
      children.delete(proc);
      if (proc._retiredOutput) {
        if (!children.size && closed) release();
        else if (!children.size && started) {
          release();
          clearInterval(timer);
          stream.end();
        }
        return;
      }
      if (closed) {
        if (!children.size) release();
        return;
      }
      const exitDetail = formatExitDetail(code, procSignal);
      if (isDirectAttempt && usingDirect && !started) {
        const line = extractErrorLine(stderrTail);
        const detail = /\b403\b|forbidden/i.test(stderrTail) ? 'HTTP 403 Forbidden' : line || exitDetail;
        fallbackToPipe(detail);
        return;
      }
      if (!children.size) release();
      if (code !== 0 || !started) {
        const line = extractErrorLine(stderrTail);
        if (isDirectAttempt && usingDirect) onDirectFailure?.({ source: directSource, line: line || exitDetail });
        if (line) onLog(`[ffmpeg] ${exitDetail}: ${line}`);
        return failed({ fromDirect: usingDirect });
      }
      if (!children.size) {
        clearInterval(timer);
        stream.end();
      }
    });
    return proc;
  }

  function spawnDirectFetch(seek) {
    const controller = new AbortController();
    directAbort = controller;
    output = spawnOutput(seek, 'pipe:0', { copyOpus: directOpus, directAttempt: true });
    output.stdout.pipe(stream, { end: false });
    const headers = directUserAgent ? { 'User-Agent': directUserAgent } : {};
    stages.directFetch = now();
    directFetchTimer = setTimeout(() => controller.abort(new Error('direct fetch timeout')), 12_000);
    directFetchTimer.unref?.();
    Promise.resolve()
      .then(() => directFetcher(directUrl, { signal: controller.signal, headers }))
      .then(res => {
        clearTimeout(directFetchTimer);
        directFetchTimer = null;
        if (closed || !usingDirect || controller.signal.aborted || directAbort !== controller) {
          res?.body?.cancel?.().catch(() => {});
          return;
        }
        if (!res?.ok || !res.body) {
          const status = res?.status ?? 'error';
          fallbackToPipe(status === 403 ? 'HTTP 403 Forbidden' : `HTTP ${status}`);
          return;
        }
        const body = typeof res.body.getReader === 'function' ? Readable.fromWeb(res.body) : res.body;
        directReadable = body;
        let gotFirst = false;
        body.on('data', () => {
          if (!gotFirst) {
            gotFirst = true;
            stages.firstByte = now();
          }
        });
        body.on('error', err => {
          if (closed || !usingDirect || signal?.aborted || directAbort !== controller) return;
          const detail = err?.name === 'AbortError' ? 'direct fetch aborted' : (err?.message || 'direct fetch error');
          if (!started) fallbackToPipe(detail);
          else failed({ fromDirect: true });
        });
        if (output?.stdin && !output.stdin.destroyed) {
          body.pipe(output.stdin);
        } else {
          body.destroy();
        }
      })
      .catch(err => {
        clearTimeout(directFetchTimer);
        directFetchTimer = null;
        if (closed || !usingDirect || signal?.aborted || directAbort !== controller) return;
        const detail = err?.message || err?.name || 'direct fetch failed';
        if (!started) fallbackToPipe(detail);
        else failed({ fromDirect: true });
      });
  }

  try {
    stream.on('error', () => failed({ fromDirect: usingDirect }));
    if (usingDirect) {
      if (directFetcher) {
        spawnDirectFetch(seek);
      } else {
        output = spawnOutput(seek, directUrl, { directAttempt: true });
        output.stdout.pipe(stream, { end: false });
      }
    } else {
      spawnInput();
    }
    signal?.addEventListener('abort', cleanup, { once: true });
    timer = setInterval(() => {
      const t = now();
      if (paused() || isBackpressured()) {
        last = t;
        activeGapLogged = false;
        return;
      }
      const idle = t - last;
      if (started && stallWarnMs > 0 && idle >= stallWarnMs && !activeGapLogged && t - lastGapWarnAt >= warnThrottleMs) {
        activeGapLogged = true;
        stallCount += 1;
        if (idle > maxGapMs) maxGapMs = idle;
        lastGapWarnAt = t;
        const bufferedKb = Math.round((stream.readableLength + stream.writableLength) / 1024);
        onLog(`[pipeline] stalled ${idle}ms mode=${usingDirect ? 'direct' : 'pipe'} buf=${bufferedKb}KB`);
      }
      if (idle >= (started ? stall : startupLimit)) failed({ fromDirect: usingDirect });
    }, interval);
    timer.unref();
    return {
      stream,
      cleanup,
      outputFormat,
      ready,
      isDirect: () => usingDirect,
      getStats: () => ({ mode: usingDirect ? 'direct' : 'pipe', bytes, stallCount, maxGapMs, stages: { ...stages } }),
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}