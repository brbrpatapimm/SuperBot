import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { Slots } from '../src/sessions.js';
import { openPipeline } from '../src/pipeline.js';
import { formatVoicePing } from '../src/voice.js';
import { selectDirectAudioUrl } from '../src/youtube.js';

function fakeLaunch(calls) {
  return (bin, args, opts) => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: opts?.stdio?.[0] === 'ignore' ? null : new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill() { this.emit('close', null); },
    });
    calls.push({ bin, args, proc });
    return proc;
  };
}

test('pipeline logs throttled chunk gaps, filtered ffmpeg warnings, and tracks stats', () => {
  const slots = new Slots(1);
  const calls = [];
  const logs = [];
  let clock = 1000;
  const pipe = openPipeline('yt-dlp', 'ffmpeg', 'https://youtu.be/Rht8rS4cR1s', slots, {
    launch: fakeLaunch(calls),
    directUrl: 'https://rr1.googlevideo.com/videoplayback?id=test',
    stallWarnMs: 2000,
    warnThrottleMs: 5000,
    now: () => clock,
    onLog: message => logs.push(message),
  });
  const ffmpeg = calls[0].proc;
  assert.ok(calls[0].args.includes('-loglevel'));
  assert.equal(calls[0].args[calls[0].args.indexOf('-loglevel') + 1], 'warning');

  pipe.stream.on('data', () => {});
  ffmpeg.stdout.write(Buffer.alloc(100));
  clock += 2500;
  ffmpeg.stdout.write(Buffer.alloc(100));
  clock += 2200;
  ffmpeg.stdout.write(Buffer.alloc(100)); // throttled
  clock += 5100;
  ffmpeg.stdout.write(Buffer.alloc(100)); // logged again

  const gapLogs = logs.filter(m => m.includes('[pipeline] slow chunk gap='));
  assert.equal(gapLogs.length, 2);

  ffmpeg.stderr.write('unrelated info line\n');
  ffmpeg.stderr.write('Will reconnect at 1024 in 0 second(s).\n');
  ffmpeg.stderr.write('Will reconnect at 2048 in 0 second(s).\n'); // throttled
  const warnLogs = logs.filter(m => m.includes('[ffmpeg] warn:'));
  assert.equal(warnLogs.length, 1);
  assert.match(warnLogs[0], /reconnect/i);

  const stats = pipe.getStats();
  assert.equal(stats.mode, 'direct');
  assert.equal(stats.bytes, 400);
  assert.equal(stats.stallCount, 3);
  assert.equal(stats.maxGapMs, 5100);

  pipe.cleanup();
  assert.equal(slots.used, 0);
});

test('pipeline prefers error line over trailing warning when ffmpeg exits non-zero', () => {
  const slots = new Slots(1);
  const calls = [];
  const logs = [];
  const pipe = openPipeline('yt-dlp', 'ffmpeg', 'https://youtu.be/Rht8rS4cR1s', slots, {
    launch: fakeLaunch(calls),
    directUrl: 'https://rr1.googlevideo.com/videoplayback?id=test',
    warnThrottleMs: 5000,
    onLog: message => logs.push(message),
    fail: () => {},
  });
  const ffmpeg = calls[0].proc;
  ffmpeg.stdout.write(Buffer.alloc(8));
  ffmpeg.stderr.write('HTTP error 403 Forbidden\nLast message repeated 1 times\n');
  ffmpeg.emit('close', 1);

  const exitLog = logs.find(m => m.startsWith('[ffmpeg] exit 1:'));
  assert.ok(exitLog);
  assert.match(exitLog, /403 Forbidden/);
  assert.equal(slots.used, 0);
});

test('pipeline ignores backpressure in stall watchdog and warns once drained', async () => {
  const slots = new Slots(1);
  const calls = [];
  const logs = [];
  let clock = 1000;
  let failedCalled = false;
  const pipe = openPipeline('yt-dlp', 'ffmpeg', 'https://youtu.be/Rht8rS4cR1s', slots, {
    launch: fakeLaunch(calls),
    directUrl: 'https://rr1.googlevideo.com/videoplayback?id=test',
    interval: 40,
    stallWarnMs: 200,
    stall: 500,
    warnThrottleMs: 1000,
    now: () => clock,
    onLog: message => logs.push(message),
    fail: () => { failedCalled = true; },
  });
  try {
    const ffmpeg = calls[0].proc;
    ffmpeg.stdout.write(Buffer.alloc(32 * 1024));
    clock += 600;
    await new Promise(resolve => setTimeout(resolve, 110));
    assert.equal(failedCalled, false);
    assert.equal(logs.filter(m => m.includes('[pipeline] stalled')).length, 0);

    pipe.stream.on('data', () => {});
    await new Promise(resolve => setTimeout(resolve, 60));
    clock += 250;
    await new Promise(resolve => setTimeout(resolve, 100));
    const stalledLogs = logs.filter(m => m.includes('[pipeline] stalled'));
    assert.equal(stalledLogs.length, 1);
    assert.match(stalledLogs[0], /buf=0KB/);
  } finally {
    pipe.cleanup();
  }
  assert.equal(slots.used, 0);
});

test('formatVoicePing formats finite ws and udp latencies cleanly', () => {
  assert.equal(formatVoicePing({ ping: { ws: 41.6, udp: 22.1 } }), 'ws=42ms udp=22ms');
  assert.equal(formatVoicePing({ ping: { ws: 55, udp: -1 } }), 'ws=55ms');
  assert.equal(formatVoicePing({ ping: null }), '');
  assert.equal(formatVoicePing(null), '');
});

test('selectDirectAudioUrl picks highest bitrate https audio format and skips cipher/http', () => {
  const result = selectDirectAudioUrl({
    adaptiveFormats: [
      { mimeType: 'video/mp4; codecs="avc1"', bitrate: 900000, url: 'https://rr1.googlevideo.com/video' },
      { mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128000, url: 'https://rr1.googlevideo.com/m4a' },
      { mimeType: 'audio/webm; codecs="opus"', bitrate: 160000, url: 'http://rr1.googlevideo.com/insecure' },
      { mimeType: 'audio/webm; codecs="opus"', bitrate: 155000, signatureCipher: 's=abc' },
      { mimeType: 'audio/webm; codecs="opus"', bitrate: 145000, url: 'https://rr1.googlevideo.com/opus' },
    ],
  });
  assert.equal(result, 'https://rr1.googlevideo.com/opus');
  assert.equal(selectDirectAudioUrl({ adaptiveFormats: [] }), null);
  assert.equal(selectDirectAudioUrl(null), null);
});