import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setImmediate as tick } from 'node:timers/promises';
import { AudioStarts, MetadataCache } from '../src/audio-cache.js';
import { createPrewarmPipeline, resolveYouTube } from '../src/youtube.js';
import { openPipeline } from '../src/pipeline.js';
import { Slots } from '../src/sessions.js';
import { GuildQueue } from '../src/player.js';
import { resolveYtDlp } from '../src/yt-dlp.js';
import { config } from '../src/config.js';
import { PlaybackMetrics } from '../src/playback-metrics.js';

test('rolling p95 separates requests, transitions and failures', () => {
  const metrics = new PlaybackMetrics(20);
  metrics.record('request', 9000);
  for (let ms = 20; ms > 0; ms--) metrics.record('request', ms);
  metrics.record('transition', null);
  metrics.record('ack', -1);
  assert.deepEqual(metrics.report(), {
    request: { attempts: 20, failed: 0, p95Ms: 19 },
    transition: { attempts: 1, failed: 1, p95Ms: null },
  });
  assert.equal(metrics.report(), null);
  metrics.record('transition', 10);
  assert.deepEqual(metrics.report().transition, { attempts: 2, failed: 1, p95Ms: 10 });
});

const url = 'https://youtu.be/abcdefghijk';
const queue = () => new GuildQueue({
  save() {}, clear() {}, get() {}, jobs: { cancel() {} },
}, 'fixture', null);

function fixture(slots, children, extra = {}) {
  return createPrewarmPipeline(url, {
    volume: config.defaultVolume,
    launcher: async (_, opts) => {
      const pipeline = openPipeline('source', 'decoder', url, slots, {
        ...opts, ...extra, onLog() {},
        launch(bin, args) {
          const proc = Object.assign(new EventEmitter(), {
            bin, args, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
            kill() { this.emit('close', null); },
          });
          children.add(proc);
          proc.once('close', () => children.delete(proc));
          return proc;
        },
      });
      await tick();
      return pipeline;
    },
  });
}

test('100 cycles each of skip, stop and abort during pending prewarm leave no children or slots', async () => {
  const slots = new Slots(1);
  const children = new Set();
  for (let i = 0; i < 100; i++) {
    for (const action of ['skip', 'stop', 'abort']) {
      const candidate = fixture(slots, children);
      const q = queue();
      if (action === 'abort') {
        const controller = new AbortController();
        const taken = candidate.take({ signal: controller.signal });
        await Promise.resolve();
        assert.equal(children.size, 2);
        controller.abort();
        await assert.rejects(taken, { name: 'AbortError' });
      } else {
        q.enqueue([{ title: 'test', url, durationSec: 30 }]);
        q.setPrewarm(candidate);
        q.playNext();
        await tick();
        assert.equal(slots.used, 1);
        if (action === 'skip') assert.ok(q.skip());
        else q.destroy();
      }
      await tick();
      q.destroy();
      assert.equal(slots.used, 0);
      assert.equal(children.size, 0);
    }
  }
});

test('direct failure while waiting for audio switches once and pipe error ends the attempt', async t => {
  const q = queue();
  t.after(() => q.destroy());
  const slots = new Slots(1);
  const children = new Set();
  q.retryDirectFallback = () => assert.fail('duplicate fallback');
  q.setPrewarm(fixture(slots, children, { directUrl: 'https://example.invalid/audio' }));
  q.enqueue([{ title: 'test', url }]);
  q.playNext();
  await tick();
  await tick();
  assert.equal(q.attempt.usedDirect, true);
  [...children][0].emit('close', 1);
  assert.equal(q.attempt.usedDirect, false);
  assert.equal(children.size, 2);
  [...children].find(p => p.bin === 'decoder').emit('close', 1);
  assert.equal(q.consecutiveFailures, 1);
  assert.equal(slots.used, 0);
});

test('bounded cache expires and evicts, clears errors and cancels only the last waiter', async () => {
  let now = 0;
  const cache = new MetadataCache({ max: 1, ttl: 5, now: () => now });
  let calls = 0;
  const load = () => ++calls;
  assert.equal(await cache.get('a', load), 1);
  assert.equal(await cache.get('a', load), 1);
  now = 5;
  assert.equal(await cache.get('a', load), 2);
  await cache.get('b', load);
  assert.equal(await cache.get('a', load), 4);
  await assert.rejects(cache.get('c', () => { throw Error('failed'); }));
  assert.equal(await cache.get('c', load), 5);
  const first = new AbortController();
  const second = new AbortController();
  let shared;
  const pending = signal => new Promise((_, reject) => {
    shared = signal;
    signal.addEventListener('abort', () => reject(signal.reason));
  });
  const one = cache.get('d', pending, first.signal);
  const two = cache.get('d', pending, second.signal);
  first.abort();
  await assert.rejects(one);
  assert.equal(shared.aborted, false);
  second.abort();
  await assert.rejects(two);
  assert.ok(shared.aborted);
});

test('single video lookup shares metadata across URLs without sharing requester or mutable fields', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return Response.json({ videoDetails: { title: 'fixture', lengthSeconds: '99' } });
  });
  const [a, b] = await Promise.all([resolveYouTube(url, 'A'), resolveYouTube('https://www.youtube.com/watch?v=abcdefghijk', 'B')]);
  a.tracks[0].title = 'changed';
  assert.equal(b.tracks[0].requestedBy, 'B');
  assert.equal(b.tracks[0].title, 'fixture');
  assert.equal((await resolveYouTube(url, 'C')).tracks[0].requestedBy, 'C');
  assert.equal(calls, 1);
});

test('queued startup permits cancel cleanly and double release cannot exceed limit', async () => {
  const starts = new AudioStarts(1);
  const release = await starts.acquire();
  const controller = new AbortController();
  const cancelled = starts.acquire(controller.signal);
  const queued = starts.acquire();
  controller.abort();
  await assert.rejects(cancelled);
  release();
  release();
  const done = await queued;
  assert.equal(starts.used, 1);
  done();
  assert.equal(starts.used, 0);
});

test('concurrent startup probes share one resolution', async t => {
  const original = config.ytDlpPath;
  t.after(() => { config.ytDlpPath = original; });
  config.ytDlpPath = process.execPath;
  const one = resolveYtDlp({ autoDownload: false });
  assert.equal(one, resolveYtDlp({ autoDownload: false }));
  assert.equal((await one).path, process.execPath);
});

test('prefetch works without Discord panel and warms only the next track', () => {
  const q = queue();
  q.current = { title: 'playing', durationSec: 80 };
  q.offset = 75;
  q.tracks = [{ url }, { url: 'https://youtu.be/12345678901' }];
  q.attempt = { controller: new AbortController() };
  const calls = [];
  q.prewarmTrack = track => calls.push(track.url);
  q.startPrefetchTimer();
  assert.deepEqual(calls, [url]);
  q.destroy();
  assert.equal(q.prefetchTimer, null);
});
test('late enqueue warms one successor immediately and reuses it across timer ticks', t => {
  const q = queue();
  t.after(() => q.destroy());
  q.current = { title: 'playing', durationSec: 80 };
  q.offset = 79;
  q.attempt = { controller: new AbortController() };
  const calls = [];
  q.prewarmTrack = track => {
    calls.push(track.url);
    q.setPrewarm({ matches: candidate => candidate === track.url, cancel() {} });
  };
  q.startPrefetchTimer();
  assert.deepEqual(calls, []);
  q.enqueue([{ url }]);
  assert.deepEqual(calls, [url]);
  q.enqueue([{ url: 'https://youtu.be/12345678901' }]);
  q.maybePrefetchNext();
  assert.deepEqual(calls, [url]);
});
