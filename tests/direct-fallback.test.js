import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { Slots, SessionStore } from '../src/sessions.js';
import { openPipeline } from '../src/pipeline.js';
import { MusicManager } from '../src/manager.js';
import { GuildQueue } from '../src/player.js';

function fakeLaunch(calls) {
  return (bin, args) => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill() { this.emit('close', null); },
    });
    calls.push({ bin, args, proc });
    return proc;
  };
}

test('pipeline reports fromDirect=true when directUrl fails after first audio byte', () => {
  const slots = new Slots(1);
  const calls = [];
  const fails = [];
  const pipe = openPipeline('yt-dlp', 'ffmpeg', 'https://youtu.be/Rht8rS4cR1s', slots, {
    launch: fakeLaunch(calls),
    directUrl: 'https://rr1.googlevideo.com/videoplayback?id=test',
    prebufferBytes: 4,
    prebufferMs: 500,
    onLog: () => {},
    fail: info => fails.push(info),
  });
  assert.equal(pipe.isDirect(), true);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].args.includes('-compression_level'));
  assert.equal(calls[0].args[calls[0].args.indexOf('-compression_level') + 1], '0');

  calls[0].proc.stdout.write(Buffer.alloc(8));
  calls[0].proc.stderr.write('HTTP error 403 Forbidden\n');
  calls[0].proc.emit('close', 1);

  assert.equal(fails.length, 1);
  assert.equal(fails[0]?.fromDirect, true);
  assert.equal(slots.used, 0);
});

test('GuildQueue retries direct failure via yt-dlp pipe from current position without failing', async t => {
  const store = new SessionStore(':memory:');
  const manager = new MusicManager(store);
  const q = new GuildQueue(manager, 'g', { send: async () => { sent.push('msg'); } });
  const sent = [];
  manager.queues.set('g', q);
  q.voiceChannelId = 'v';
  t.after(() => manager.close());

  const attempts = [];
  q.playTrack = async (track, attempt) => {
    attempts.push({ title: track.title, offset: q.offset, skipDirect: Boolean(attempt.skipDirect), announced: Boolean(attempt.announced) });
    if (attempts.length === 1) {
      attempt.usedDirect = true;
      attempt.announced = true;
      q.activeResource = { playbackDuration: 15_000 };
    }
  };

  q.enqueue([{ title: 'Multo', durationSec: 240, url: 'https://www.youtube.com/watch?v=Rht8rS4cR1s', requestedBy: 'test' }]);
  q.playNext();
  await Promise.resolve();

  const firstAttempt = q.attempt;
  assert.equal(firstAttempt.usedDirect, true);
  assert.equal(q.retryDirectFallback(firstAttempt), true);
  await Promise.resolve();

  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].offset, 15);
  assert.equal(attempts[1].skipDirect, true);
  assert.equal(attempts[1].announced, true);
  assert.equal(sent.length, 0);
  assert.equal(q.current.title, 'Multo');
  assert.equal(q.consecutiveFailures, 0);
});

test('direct stream pre-byte fallback works when direct ffmpeg has null stdin', () => {
  const slots = new Slots(1);
  const calls = [];
  const fails = [];
  const launch = (bin, args, opts) => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: opts?.stdio?.[0] === 'ignore' ? null : new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill() { this.emit('close', null); },
    });
    calls.push({ bin, args, opts, proc });
    return proc;
  };
  const pipe = openPipeline('yt-dlp', 'ffmpeg', 'https://youtu.be/tGv7CUutzqU', slots, {
    launch,
    directUrl: 'https://rr1.googlevideo.com/videoplayback?id=test',
    prebufferBytes: 4,
    prebufferMs: 500,
    playerClients: [{ client: 'ios_producer', sourceArgs: [] }],
    onLog: () => {},
    fail: info => fails.push(info),
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].proc.stdin, null);

  calls[0].proc.stderr.write('HTTP error 403 Forbidden\n');
  calls[0].proc.emit('close', 1);

  assert.equal(fails.length, 0);
  assert.equal(pipe.isDirect(), false);
  assert.equal(calls.length, 3);
  assert.equal(calls[1].bin, 'yt-dlp');
  assert.equal(calls[2].bin, 'ffmpeg');
  assert.ok(calls[2].proc.stdin);

  pipe.cleanup();
});