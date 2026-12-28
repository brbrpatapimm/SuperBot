import http from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { config } from './config.js';
import { checkAudio, resolveFfmpegPath, streams, searches } from './youtube.js';
import { resolveYtDlp } from './yt-dlp.js';

export function monitor(client, music) {
  let audio = false;
  const probe = async () => { audio = await checkAudio(); };
  // Skip periodic yt-dlp --version subprocess spawns when no HTTP health endpoint is enabled.
  let checks = null;
  let warmup = null;
  if (config.port) {
    void probe();
    checks = setInterval(probe, 300_000);
  } else {
    // Defer pre-warm slightly so Discord login and recovery do not spike CPU together.
    warmup = setTimeout(() => {
      void resolveYtDlp().catch(() => {});
      void resolveFfmpegPath().catch(() => {});
    }, 5000);
    warmup.unref();
  }
  const checkpoint = setInterval(() => music.checkpoint(), 15000);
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
      uptimeSec: Math.round(process.uptime())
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
    if (checks) clearInterval(checks);
    if (warmup) clearTimeout(warmup);
    clearInterval(checkpoint);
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
