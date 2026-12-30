import http from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as wait } from 'node:timers/promises';
import { config } from './config.js';
import { playbackMetrics } from './playback-metrics.js';
import { checkAudio, warmExtractor, streams, searches } from './youtube.js';
import { extractor } from './extractor.js';
import { cpuBusy, noteWork, startCpuMonitor } from './cpu.js';

export function monitor(client, music) {
  let audio = false;
  let lastAudio;
  const prepare = () => {
    if (audio && !music.closing && !cpuBusy()) void warmExtractor(music).catch(() => {});
  };
  const retryWarmup = setInterval(prepare, 60000);
  retryWarmup.unref();
  const probe = async () => {
    if (music.closing) return;
    noteWork('audio-probe');
    audio = await checkAudio();
    if (audio !== lastAudio) console.log('[health] audio=' + audio);
    lastAudio = audio;
    prepare();
  };
  // Skip periodic yt-dlp --version subprocess spawns when no HTTP health endpoint is enabled.
  let checks = null;
  let warmup = null;
  if (config.port) {
    void probe();
    checks = setInterval(probe, 300_000);
  } else {
    // Defer pre-warm slightly so Discord login and recovery do not spike CPU together.
    warmup = setTimeout(() => {
      if (music.closing) return;
      if (!streams.used && !searches.used && !music.jobs?.map.size) void probe();
      else warmup.refresh();
    }, 5000);
    warmup.unref();
  }
  const loopDelay = monitorEventLoopDelay({ resolution: 20 });
  loopDelay.enable();
  const stopCpu = startCpuMonitor(() => {
    let playing = 0, prewarming = 0, starting = 0;
    for (const queue of music.queues.values()) {
      if (queue.player?.state?.status === 'playing') playing++;
      else if (queue.attempt && !queue.paused) starting++;
      if (queue.prewarm) prewarming++;
    }
    return {
      playing, starting, prewarming, streams: streams.used, searches: searches.used,
      lookup: Boolean(extractor.pending), loopMaxMsSinceCheckpoint: Math.round(loopDelay.max / 1e6),
    };
  }, config.cpuHighPercent);
  let lastLoopP95Ms = 0;
  let lastLagLogAt = 0;
  const checkpoint = setInterval(() => {
    noteWork('checkpoint');
    music.checkpoint();
    const playback = playbackMetrics.report();
    if (playback) console.log('[perf] playback ' + JSON.stringify(playback));
    const p95Ms = Math.round(loopDelay.percentile(95) / 1e6);
    const maxMs = Math.round(loopDelay.max / 1e6);
    loopDelay.reset();
    lastLoopP95Ms = Number.isFinite(p95Ms) ? p95Ms : 0;
    const now = Date.now();
    if ((lastLoopP95Ms >= 100 || maxMs >= 200) && now - lastLagLogAt >= 30_000) {
      lastLagLogAt = now;
      const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
      console.warn(`[perf] eventLoop p95=${lastLoopP95Ms}ms max=${maxMs}ms rss=${rssMb}MB queues=${music.queues.size} streams=${streams.used} searches=${searches.used}`);
    }
  }, 15000);
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    const live = pathname === '/health/live';
    if (!live && !['/', '/health', '/health/ready'].includes(pathname)) {
      res.writeHead(404).end();
      return;
    }
    const ready = !music.closing && (live || (client.isReady() && audio && !music.failed.size));
    res.writeHead(ready ? 200 : 503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: ready ? 'ok' : 'unavailable', audio, discord: client.isReady(),
      storage: !music.failed.size, queues: music.queues.size, streams: streams.used,
      searches: searches.used, rss: process.memoryUsage().rss, cpu: process.cpuUsage(),
      eventLoopP95Ms: lastLoopP95Ms, uptimeSec: Math.round(process.uptime())
    }));
  });
  server.on('error', err => {
    console.error('[health]', err.code);
    void shutdown(1);
  });
  if (config.port) server.listen(config.port, '0.0.0.0');

  async function shutdown(code = 0) {
    if (music.closing) return;
    process.exitCode = code;
    const limit = setTimeout(() => process.exit(1), 15000);
    clearInterval(retryWarmup);
    extractor.stop();
    if (checks) clearInterval(checks);
    if (warmup) clearTimeout(warmup);
    clearInterval(checkpoint);
    stopCpu();
    loopDelay.disable();
    if (server.listening) {
      server.close();
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
    }
    try {
      await music.close();
      await client.destroy();
      for (let n = 0; n < 80 && (streams.used || searches.used); n++) await wait(100);
      if (streams.used || searches.used || music.failed.size) process.exitCode = 1;
    } catch (err) {
      console.error('[shutdown]', err.name);
      process.exitCode = 1;
    } finally {
      clearTimeout(limit);
    }
  }
  return shutdown;
}
