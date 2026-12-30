import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import test from 'node:test';
import { openPipeline } from '../src/pipeline.js';
import { Slots } from '../src/sessions.js';
import { isDirectAudioBlocked, noteDirectAudioFailure, resetDirectAudioBlock } from '../src/youtube.js';

function fakeChild() {
  const proc = new EventEmitter();
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.kill = signal => {
    setImmediate(() => proc.emit('close', null, signal));
    return true;
  };
  return proc;
}

test('openPipeline pipes directFetcher response into ffmpeg stdin with copyOpus and never passes https URL to ffmpeg', async () => {
  const calls = [];
  const pipe = openPipeline('yt-dlp', 'ffmpeg', 'https://www.youtube.com/watch?v=jNQXAC9IVRw', new Slots(2), {
    directUrl: 'https://rr1---sn.googlevideo.com/videoplayback?expire=9999999999',
    directOpus: true,
    directSource: 'yt-dlp',
    volume: 100,
    directFetcher: async (url, opts) => {
      assert.match(url, /^https:\/\/rr1---sn\.googlevideo\.com\//);
      assert.ok(opts.signal instanceof AbortSignal);
      return {
        ok: true,
        status: 200,
        body: Readable.toWeb(Readable.from([Buffer.from('opus-chunk')])),
      };
    },
    launch: (cmd, args) => {
      calls.push({ cmd, args });
      const proc = fakeChild();
      proc.stdin.on('data', chunk => proc.stdout.write(chunk));
      proc.stdin.on('end', () => {
        proc.stdout.end();
        proc.emit('close', 0, null);
      });
      return proc;
    },
    onLog: () => {},
  });

  const chunks = [];
  for await (const chunk of pipe.stream) chunks.push(chunk);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'ffmpeg');
  assert.ok(calls[0].args.includes('pipe:0'));
  assert.ok(!calls[0].args.some(a => a.startsWith('https://')));
  assert.ok(calls[0].args.includes('copy'));
  assert.equal(Buffer.concat(chunks).toString(), 'opus-chunk');
  assert.equal(pipe.getStats().mode, 'direct');
});

test('openPipeline falls back to yt-dlp pipe and logs signal when direct copyOpus ffmpeg dies on signal', async () => {
  const calls = [];
  const logs = [];
  const directFailures = [];
  const pipe = openPipeline('yt-dlp', 'ffmpeg', 'https://www.youtube.com/watch?v=jNQXAC9IVRw', new Slots(2), {
    directUrl: 'https://rr1---sn.googlevideo.com/videoplayback?expire=9999999999',
    directOpus: true,
    directSource: 'yt-dlp',
    volume: 100,
    directFetcher: async () => ({
      ok: true,
      status: 200,
      body: Readable.toWeb(new PassThrough()),
    }),
    probePipeOpus: true,
    onDirectFailure: info => directFailures.push(info),
    onLog: msg => logs.push(msg),
    launch: (cmd, args) => {
      calls.push({ cmd, args });
      const proc = fakeChild();
      if (calls.length === 1) {
        setImmediate(() => proc.emit('close', null, 'SIGSEGV'));
      } else if (cmd === 'yt-dlp') {
        setImmediate(() => {
          proc.stdout.end(Buffer.from('ytdlp-audio'));
          proc.emit('close', 0, null);
        });
      } else {
        proc.stdin.on('data', chunk => proc.stdout.write(chunk));
        proc.stdin.on('end', () => {
          proc.stdout.end();
          proc.emit('close', 0, null);
        });
      }
      return proc;
    },
  });

  const chunks = [];
  for await (const chunk of pipe.stream) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString(), 'ytdlp-audio');
  assert.equal(directFailures.length, 1);
  assert.equal(calls.length, 3);
  assert.ok(calls[2].args.includes('libopus')); // The failed direct URL's metadata is stale.
  assert.equal(directFailures[0].line, 'signal SIGSEGV');
  assert.ok(logs.some(line => line.includes('signal SIGSEGV')));
  assert.equal(pipe.getStats().mode, 'pipe');
});

test('pipe probing retries an empty 403 and aborts before launching a decoder', async () => {
  const slots = new Slots(1);
  const controller = new AbortController();
  const children = [];
  const pipe = openPipeline('source', 'decoder', 'fixture', slots, {
    probePipeOpus: true, signal: controller.signal, playerClients: ['first', 'second'], retryDelayMs: 1,
    onLog() {}, launch(bin) {
      const child = fakeChild();
      children.push({ bin, child });
      return child;
    },
  });
  const first = children[0].child;
  first.stderr.write('HTTP Error 403');
  first.stdout.end();
  first.emit('close', 1);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(children.map(c => c.bin), ['source', 'source']);
  const second = children[1].child;
  second.stdout.write(Buffer.alloc(16));
  controller.abort();
  second.stdout.end();
  await pipe.ready;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(children.length, 2);
  assert.equal(slots.used, 0);
});

test('noteDirectAudioFailure applies 3m cooldown on signal/exit null and 10m on 403', () => {
  resetDirectAudioBlock();
  const base = 1_000_000;
  assert.equal(noteDirectAudioFailure('yt-dlp', 'signal SIGSEGV', base), true);
  assert.equal(isDirectAudioBlocked('yt-dlp', base + 2 * 60_000), true);
  assert.equal(isDirectAudioBlocked('yt-dlp', base + 4 * 60_000), false);
  assert.equal(isDirectAudioBlocked('innertube', base), false);

  resetDirectAudioBlock();
  assert.equal(noteDirectAudioFailure('yt-dlp', 'exit null', base), true);
  assert.equal(isDirectAudioBlocked('yt-dlp', base + 2 * 60_000), true);
  assert.equal(isDirectAudioBlocked('yt-dlp', base + 4 * 60_000), false);

  resetDirectAudioBlock();
  assert.equal(noteDirectAudioFailure('yt-dlp', 'HTTP 403 Forbidden', base), true);
  assert.equal(isDirectAudioBlocked('yt-dlp', base + 9 * 60_000), true);
  assert.equal(isDirectAudioBlocked('yt-dlp', base + 11 * 60_000), false);
  resetDirectAudioBlock();
});