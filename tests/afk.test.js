import test from 'node:test';
import assert from 'node:assert/strict';
import { handleAfk } from '../src/afk.js';
import { MusicManager } from '../src/manager.js';
import { GuildQueue } from '../src/player.js';
import { SessionStore } from '../src/sessions.js';

function setup(t) {
  const store = new SessionStore(':memory:');
  const music = new MusicManager(store);
  const voice = {
    id: 'room', guild: { id: 'g', members: { me: {} } },
    isVoiceBased: () => true, permissionsFor: () => ({ has: () => true }),
    members: [{ user: { bot: false } }],
  };
  const member = { voice: { channel: voice, channelId: voice.id } };
  let disconnected = 0;
  t.mock.method(GuildQueue.prototype, 'connect', async function (channel) {
    this.voiceChannelId = channel.id;
    this.connection ??= { state: { status: 'ready' }, destroy() { disconnected++; } };
  });
  const afk = enabled => handleAfk({
    guildId: 'g', member, channel: { id: 'chat' },
    options: { getBoolean: () => enabled ?? null },
    deferReply: async () => {}, editReply: async () => {},
  }, music);
  t.after(() => music.close());
  return { afk, music, store, voice, member, disconnects: () => disconnected };
}

test('/afk joins silently, stays idle for a day, is idempotent and can be disabled', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { afk, music, store, disconnects } = setup(t);
  await afk();
  const q = music.get('g');
  assert.equal(q.afk, true);
  assert.equal(q.attempt, null);
  assert.equal(q.prewarm, null);
  assert.equal(q.voiceChannelId, 'room');
  await afk();
  t.mock.timers.tick(86400000);
  music.checkpoint();
  assert.equal(music.get('g'), q);
  assert.deepEqual(store.all(), []);
  assert.equal(disconnects(), 0);
  await afk(false);
  assert.equal(disconnects(), 1);
  assert.equal(music.get('g'), undefined);
  await afk(false);
  assert.equal(music.jobs.map.size, 0);
  assert.equal(music.get('g'), undefined);
});

test('AFK preserves playback on enable, /stop clears audio but keeps voice for the next song', async t => {
  const { afk, music, store, disconnects } = setup(t);
  const q = new GuildQueue(music, 'g', { id: 'old' });
  music.queues.set('g', q);
  q.voiceChannelId = 'room';
  const controller = new AbortController();
  q.attempt = { controller };
  q.current = { title: 'first', durationSec: 30 };
  q.tracks = [{ title: 'second' }];
  await afk();
  assert.equal(q.textChannel.id, 'old');
  assert.equal(q.current.title, 'first');
  assert.equal(controller.signal.aborted, false);
  await music.stop('g');
  assert.equal(controller.signal.aborted, true);
  assert.equal(q.current, null);
  assert.equal(q.tracks.length, 0);
  assert.equal(q.afk, true);
  assert.equal(music.get('g'), q);
  assert.deepEqual(store.all(), []);
  assert.equal(disconnects(), 0);
  assert.equal(q.enqueue([{ title: 'next' }]).started, true);
  await afk(false);
  assert.equal(q.afk, false);
  assert.equal(q.tracks.length, 1);
  assert.equal(store.all()[0][1].manualResume, undefined);
  await music.stop('g');
  assert.equal(disconnects(), 1);
});

test('AFK does not play a saved song or automatically join after restart', async t => {
  const { afk, music, store, voice, disconnects } = setup(t);
  music.write('g', { version: 1, voice: 'room', volume: 100, loopMode: 'off',
    current: { title: 'saved', durationSec: 90 }, offset: 20, tracks: [] });
  await afk();
  const q = music.get('g');
  assert.equal(q.paused, true);
  assert.equal(q.attempt, null);
  assert.equal(q.offset, 20);
  q.paused = false;
  q.destroy(true);
  assert.equal(q.afk, false);
  assert.equal(disconnects(), 1);
  const saved = store.all()[0][1];
  assert.equal(saved.paused, false);
  assert.equal(saved.manualResume, true);
  assert.equal(saved.afk, undefined);
  const restarted = new MusicManager(store);
  const channels = new Map([['room', voice]]);
  await restarted.recover({ guilds: { cache: new Map([['g', { channels: { cache: channels } }]]) } });
  assert.equal(restarted.get('g'), undefined);
  assert.equal(restarted.saved.get('g').current.title, 'saved');
});

test('AFK rejects missing voice, permissions and cross-channel changes without leaking jobs', async t => {
  const { afk, music, member, voice } = setup(t);
  member.voice.channel = null;
  await assert.rejects(afk(), /Join a voice/);
  member.voice.channel = voice;
  const allowed = voice.permissionsFor;
  voice.permissionsFor = () => null;
  await assert.rejects(afk(), /permissions/);
  assert.equal(music.jobs.map.size, 0);
  voice.permissionsFor = allowed;
  await afk();
  member.voice = { channel: { ...voice, id: 'other' }, channelId: 'other' };
  await assert.rejects(afk(false), /another voice channel/);
  assert.equal(music.get('g').afk, true);
  assert.equal(music.jobs.map.size, 0);
});