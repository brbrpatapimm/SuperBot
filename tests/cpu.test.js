import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { cpuBusy, cpuPolicy, cpuWindow, parseChildUsec, parseCpuStat, startCpuMonitor, trackChild } from '../src/cpu.js';
import { GuildQueue } from '../src/player.js';

test('Linux counters handle process names with spaces and parentheses', () => {
  assert.deepEqual(parseCpuStat('usage_usec 1700000\nuser_usec 100\nnr_throttled 8\n'), { usage: 1700000, throttled: 8 });
  assert.equal(parseCpuStat('bad data'), null);
  assert.equal(parseChildUsec('42 (a ) b) R 1 2 3 4 5 6 7 8 9 10 12 3 4'), 150000);
  assert.equal(parseChildUsec('gone'), null);
});

test('container total includes children once, even with delayed timer and new jobs', () => {
  const prev = { time: 100, node: 50000, group: { usage: 100000, throttled: 9 },
    jobs: new Map([[1, { usec: 50000 }]]) };
  const next = { time: 2600, node: 150000, group: { usage: 900000, throttled: 12 }, trackJobs: true,
    jobs: new Map([
      [1, { label: 'ffmpeg-encode', usec: 450000 }],
      [2, { label: 'ffmpeg-encode', usec: 100000, started: 200 }],
      [3, { label: 'extractor', usec: 990000, started: 20 }],
    ]) };
  assert.deepEqual(cpuWindow(prev, next), {
    ms: 2500, scope: 'cgroup', node: 4, total: 32, throttled: 3, byJob: { 'ffmpeg-encode': 20 },
  });
  next.group.usage = 1;
  assert.equal(cpuWindow(prev, next).total, 24);
  assert.equal(cpuWindow(prev, next).scope, 'tracked');
  assert.equal(cpuWindow(prev, prev), null);
});

test('CPU changes, sustained load, recovery and throttling use comparable samples', () => {
  const decide = cpuPolicy();
  const step = (total, time, throttled = 0, scope = 'cgroup') => decide({ total, scope, throttled }, time);
  assert.equal(step(5, 0).reason, undefined);
  assert.equal(step(17, 2000).reason, 'rise');
  assert.equal(step(7, 4000).reason, 'drop');
  assert.equal(step(32, 6000).reason, 'high');
  assert.equal(step(31, 8000).reason, undefined);
  assert.equal(step(30, 36000).reason, 'sustained');
  assert.equal(step(21, 38000).reason, undefined);
  assert.equal(step(19, 40000).reason, 'recovered');
  assert.equal(step(15, 42000, 1).pressure, true);
  assert.equal(step(1, 44000, null, 'node').delta, null);
});

test('CPU monitor logs short jobs, defers speculative playback and releases on shutdown', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const log = t.mock.method(console, 'log', () => {});
  let n = 0;
  const stop = startCpuMonitor(() => ({ playing: 1 }), 25, () => ({
    time: performance.now() + n * 2000, node: n++ * 600000, jobs: new Map(),
  }));
  t.after(stop);
  await Promise.resolve();
  const child = Object.assign(new EventEmitter(), { pid: 1234, spawnargs: ['secret'] });
  trackChild(child, 'yt-dlp-url');
  child.emit('close');
  t.mock.timers.tick(2000);
  await Promise.resolve();
  assert.equal(cpuBusy(), true);
  const line = log.mock.calls[0].arguments[0];
  assert.match(line, /^\[perf\] cpu /);
  assert.match(line, /yt-dlp-url/);
  assert.doesNotMatch(line, /secret/);
  const q = new GuildQueue({}, 'fixture', null);
  q.current = { durationSec: 15 };
  q.attempt = { controller: new AbortController() };
  q.tracks = [{ url: 'fixture' }];
  let launches = 0;
  q.prewarmTrack = () => launches++;
  q.maybePrefetchNext();
  assert.equal(launches, 0);
  stop();
  assert.equal(cpuBusy(), false);
  q.maybePrefetchNext();
  assert.equal(launches, 1);
  t.mock.timers.tick(20000);
  assert.equal(n, 2);
});