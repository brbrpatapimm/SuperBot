import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate as tick } from 'node:timers/promises';
import { VoiceConnectionStatus as Status } from '@discordjs/voice';
import { connectVoice } from '../src/voice.js';

async function connected(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const bot = { voice: { channelId: 'room' } };
  const channel = { id: 'room', guild: { id: 'guild', members: { me: bot } } };
  const connection = Object.assign(new EventEmitter(), {
    state: { status: Status.Ready }, attempts: 0,
    subscribe() {},
    rejoin() { this.attempts++; },
    move(status) {
      const before = this.state;
      this.state = { status };
      this.emit('stateChange', before, this.state);
      this.emit(status);
    },
  });
  const q = {
    guildId: 'guild', destroyed: false,
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      connection.move(Status.Destroyed);
    },
  };
  await connectVoice(q, channel, {
    join: () => connection,
    waitFor: async (c, status) => { if (c.state.status !== status) throw Error('timeout'); },
  });
  return { q, connection, bot };
}

test('temporary voice loss retries after three waits, then cancels backoff on recovery', async t => {
  const { q, connection } = await connected(t);
  connection.move(Status.Disconnected);
  connection.emit('error', Error('duplicate'));
  await tick();
  assert.equal(connection.attempts, 2);
  assert.equal(q.destroyed, false);
  t.mock.timers.tick(10000);
  await tick();
  assert.equal(connection.attempts, 4);
  connection.move(Status.Ready);
  t.mock.timers.tick(100000);
  await tick();
  assert.equal(connection.attempts, 4);
  assert.equal(q.destroyed, false);
});

test('no rejoin after moderator removal or manual shutdown during backoff', async t => {
  const { q, connection, bot } = await connected(t);
  bot.voice.channelId = null;
  connection.move(Status.Disconnected);
  await tick();
  assert.equal(connection.attempts, 0);
  assert.equal(q.destroyed, true);
});

test('manual shutdown cancels a scheduled retry', async t => {
  const { q, connection } = await connected(t);
  connection.move(Status.Disconnected);
  await tick();
  q.destroy();
  t.mock.timers.tick(100000);
  await tick();
  assert.equal(connection.attempts, 2);
});