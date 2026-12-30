import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { AudioExtractor, parseAudioEntry } from '../src/extractor.js';

const info = { url: 'https://rr1.googlevideo.com/videoplayback?id=fixture',
  acodec: 'opus', asr: 48000, audio_channels: 2 };
const id = '12345678901';

function setup(t, timeout = 2500, start = true) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), kills: 0,
    kill() { this.kills++; },
  });
  const worker = new AudioExtractor({ launch: () => child, timeout });
  if (start) worker.start('fixture');
  t.after(() => worker.stop());
  return { child, worker, send: value => child.stdout.write(JSON.stringify(value) + '\n') };
}

test('slow imports survive 8 seconds and a stuck worker still backs off', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { worker, child, send } = setup(t, 2500, false);
  const first = worker.startForPlayback('fixture');
  const shared = worker.starting;
  t.mock.timers.tick(9500);
  assert.equal(child.kills, 0);
  send({ ready: true });
  assert.equal(await first, true);
  assert.equal(await shared, true);
  assert.equal(worker.starting, null);
  const stuck = setup(t, 2500, false);
  const waiting = stuck.worker.startForPlayback('fixture');
  t.mock.timers.tick(18000);
  assert.equal(await waiting, false);
  assert.equal(stuck.child.kills, 1);
  assert.ok(stuck.worker.retryAt > Date.now());
  assert.equal(child.kills, 0);
});

test('only first playback starts the worker and waits for readiness', async t => {
  const { worker, send, child } = setup(t, 2500, false);
  const launch = t.mock.method(worker, 'launch');
  const first = worker.startForPlayback('fixture');
  assert.equal(await worker.startForPlayback('fixture'), false);
  send({ ready: true });
  assert.equal(await first, true);
  assert.equal(await worker.startForPlayback('fixture'), true);
  assert.equal(launch.mock.callCount(), 1);
  const pending = worker.lookup(id);
  assert.equal(child.stdin.read().toString(), id + '\n');
  send(info);
  assert.equal((await pending).opus, true);
});

test('cold startup releases on stop, failure and abort with cooldown only for failures', async t => {
  for (const event of ['stop', 'exit', 'AbortError', 'TimeoutError']) {
    const { worker, child } = setup(t, 2500, false);
    const controller = new AbortController();
    const starting = worker.startForPlayback('fixture', controller.signal);
    if (event === 'stop') worker.stop();
    else if (event === 'exit') child.emit('exit', 1);
    else controller.abort(new DOMException('cancelled', event));
    if (controller.signal.aborted) await assert.rejects(starting, { name: event });
    else assert.equal(await starting, false);
    assert.equal(worker.child, null);
    assert.equal(child.kills, 1);
    assert.equal(worker.retryAt > Date.now(), event === 'TimeoutError' || event === 'exit');
  }
});

test('worker accepts only unexpired HTTPS media and validates passthrough format', () => {
  assert.equal(parseAudioEntry(info).opus, true);
  assert.equal(parseAudioEntry({ ...info, audio_channels: 1 }).opus, false);
  for (const url of ['http://a.googlevideo.com', 'file:///a', 'https://fakegooglevideo.com',
    'https://a.googlevideo.com.evil.invalid', 'https://a.googlevideo.com:8888/',
    'https://me@a.googlevideo.com', info.url + '&expire=1']) {
    assert.equal(parseAudioEntry({ url }), null);
  }
});

test('worker never queues behind startup or another request and can be reused', async t => {
  const { worker, child, send } = setup(t);
  assert.equal(await worker.lookup(id), null);
  send({ ready: true });
  assert.equal(await worker.lookup('not an id'), null);
  const first = worker.lookup(id);
  assert.equal(await worker.lookup(id), null);
  assert.equal(child.stdin.read().toString(), id + '\n');
  const line = JSON.stringify(info);
  child.stdout.write(line.slice(0, 5));
  child.stdout.write(line.slice(5) + '\n');
  assert.deepEqual(await first, parseAudioEntry(info));
  const second = worker.lookup(id);
  send(null);
  assert.equal(await second, null);
  assert.equal(await worker.lookup(id), null);
  assert.ok(worker.retryAt > Date.now());
  assert.equal(worker.pending, null);
});

test('cancellation kills pending extraction and ignores stale responses', async t => {
  const { worker, child, send } = setup(t);
  send({ ready: true });
  const abort = new AbortController();
  const pending = worker.lookup(id, abort.signal);
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  send(info);
  assert.equal(worker.ready, false);
  assert.equal(child.kills, 1);
  assert.equal(worker.pending, null);
});

test('deadline, process loss and malformed replies all release the caller', async t => {
  for (const outcome of ['exit', 'invalid', 'timeout']) {
    const { worker, child, send } = setup(t, 20);
    send({ ready: true });
    const pending = worker.lookup(id);
    if (outcome === 'exit') child.emit('exit', 1);
    if (outcome === 'invalid') child.stdout.write('broken\n');
    assert.equal(await pending, null);
    assert.equal(child.kills, 1);
    assert.equal(worker.child, null);
    assert.equal(worker.pending, null);
  }
});