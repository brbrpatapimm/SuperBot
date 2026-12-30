import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { AudioPlayerStatus } from '@discordjs/voice';
import { SessionStore } from '../src/sessions.js';
import { MusicManager } from '../src/manager.js';
import { GuildQueue } from '../src/player.js';

const song = title => ({ title, url: `https://www.youtube.com/watch?v=${title}`, durationSec: 180 });
const requested = 'K3Qzzggn--s';

function setup(t, paused = false) {
  const store = new SessionStore(':memory:');
  store.save('g', { version: 1, voice: 'room', paused, current: song('old'), tracks: [song('tail')],
    offset: 37, loopMode: 'track', volume: 100 });
  const music = new MusicManager(store);
  t.after(() => music.close());
  const channel = { id: 'room', guild: { id: 'g', members: { me: {} } },
    isVoiceBased: () => true, permissionsFor: () => ({ has: () => true }) };
  const calls = [];
  t.mock.method(GuildQueue.prototype, 'connect', async function () { this.voiceChannelId = 'room'; });
  t.mock.method(GuildQueue.prototype, 'prewarmTrack', () => null);
  t.mock.method(GuildQueue.prototype, 'playTrack', async function (track, attempt) {
    calls.push([track.title, this.offset, attempt.kind]);
    await new Promise((resolve, reject) => attempt.controller.signal.addEventListener('abort',
      () => reject(new Error('cancelled decoder')), { once: true }));
  });
  async function attach(options) {
    const job = music.reserve('g', 'room');
    try { return await music.attach(job, channel, null, () => true, options); }
    finally { job.release(); }
  }
  return { music, calls, attach };
}

function play(q, ...titles) {
  const info = q.enqueue(titles.map(song), { request: true });
  if (info.started) q.playNext('request');
  return info;
}

for (const mode of ['afk', 'saved-paused', 'saved-active', 'pending']) {
  test(`first /play starts without /stop after ${mode}`, async t => {
    const { music, calls, attach } = setup(t, mode === 'saved-paused');
    if (mode === 'afk') await attach({ afk: true });
    if (mode === 'pending') await attach({});
    const q = await attach({ request: true });
    const old = q.attempt;
    assert.equal(calls.length, mode === 'pending' ? 1 : 0);
    assert.equal(play(q, requested).started, true);
    await tick();
    if (old) assert.ok(old.controller.signal.aborted);
    assert.equal(q.afk, mode === 'afk');
    assert.equal(q.paused, false);
    assert.equal(q.loopMode, 'off');
    assert.equal(q.current.title, requested);
    assert.deepEqual(calls.at(-1), [requested, 0, 'request']);
    assert.equal(music.saved.get('g').tracks[0].savedPlayback.offset, 37);
    assert.equal(play(q, 'next').started, false);
    if (mode !== 'pending') {
      assert.deepEqual(q.tracks.map(s => s.title), ['next', 'old', 'tail']);
      q.skip();
      assert.equal(q.current.title, 'next');
    }
    q.skip();
    assert.equal(q.current.title, 'old');
    assert.equal(q.offset, 37);
    assert.equal(q.loopMode, 'track');
    if (mode !== 'pending') {
      assert.equal(q.paused, true);
      assert.ok(q.resume());
    }
    assert.deepEqual(calls.at(-1).slice(0, 2), ['old', 37]);
  });
}

test('active playback, manual pause and explicit resume keep FIFO', async t => {
  const { attach, calls } = setup(t);
  const q = await attach({});
  q.activeResource = { playbackDuration: 0 };
  q.player.emit(AudioPlayerStatus.Playing, {}, { resource: q.activeResource });
  assert.equal(play(q, 'first').started, false);
  t.mock.method(q.player, 'pause', () => true);
  assert.ok(q.pause());
  assert.equal(play(q, 'second').started, false);
  assert.equal(q.paused, true);
  assert.deepEqual(q.tracks.map(s => s.title), ['tail', 'first', 'second']);
  assert.equal(calls.length, 1);
  q.destroy(true);
  const resumed = await attach({ resume: true });
  assert.ok(resumed.resume());
  assert.equal(play(resumed, 'third').started, false);
  assert.equal(resumed.current.title, 'old');
});

test('queue-only request leaves recovery alone, same-song /play restarts once at zero', async t => {
  const { attach, calls } = setup(t, true);
  const q = await attach({ afk: true });
  assert.equal(q.enqueue([song('later')], { request: false }).started, false);
  assert.equal(q.paused, true);
  assert.equal(play(q, 'old', 'second').started, true);
  assert.deepEqual(calls, [['old', 0, 'request']]);
  assert.deepEqual(q.tracks.map(s => s.title), ['second', 'tail', 'later']);
});