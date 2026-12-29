import http from 'node:http';
import net from 'node:net';
import { monitor } from '../src/health.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import { SessionStore, Reservations, Slots } from '../src/sessions.js';
import { MusicManager, eligible } from '../src/manager.js';
import { GuildQueue } from '../src/player.js';
import { queuePage } from '../src/queue-page.js';
import { openPipeline } from '../src/pipeline.js';
import { config } from '../src/config.js';
import { resolveSpotify } from '../src/spotify.js';

const song = title => ({ title, durationSec: 300, requestedBy: 'test' });
function setup(t) {
  const store = new SessionStore(':memory:');
  const manager = new MusicManager(store);
  const q = new GuildQueue(manager, 'g', null);
  manager.queues.set('g', q);
  q.voiceChannelId = 'v';
  q.playTrack = async () => {};
  t.after(() => manager.close());
  return { store, manager, q };
}

test('100 competing guilds isolate channels, FIFO and cancellation', async () => {
  const jobs = new Reservations();
  await Promise.all(Array.from({ length: 100 }, async (_, id) => {
    const one = jobs.reserve(id, 'a');
    assert.throws(() => jobs.reserve(id, 'b'));
    const two = jobs.reserve(id, 'a');
    const three = jobs.reserve(id, 'a');
    two.release();
    let entered = false;
    const done = three.wait().then(() => { entered = true; });
    await one.wait();
    assert.equal(entered, false);
    one.release();
    await done;
    assert.equal(entered, true);
    jobs.cancel(id);
    assert(three.signal.aborted);
    three.release();
  }));
  assert.equal(jobs.map.size, 0);
});

test('stop cancels pending work and removes stored state', async t => {
  const { manager, q, store } = setup(t);
  const job = manager.reserve('g', 'v');
  q.enqueue([song('one')]);
  q.playNext();
  const signal = q.attempt.controller.signal;
  await manager.stop('g');
  await assert.rejects(job.wait(), { name: 'AbortError' });
  job.release();
  assert(signal.aborted);
  assert.equal(manager.get('g'), undefined);
  assert.deepEqual(store.all(), []);
});

test('skip while loading ignores late rejection and stays in voice after the last skip', async t => {
  const { q, manager } = setup(t);
  let reject;
  q.playTrack = track => track.title === 'first' ? new Promise((_, fail) => { reject = fail; }) : Promise.resolve();
  q.enqueue([song('first'), song('second')]);
  q.playNext();
  const old = q.attempt;
  assert(q.skip());
  reject(Error('late'));
  await wait(0);
  assert(old.controller.signal.aborted);
  assert.equal(q.current.title, 'second');
  assert.equal(q.consecutiveFailures, 0);
  q.setLoopMode('queue');
  q.skip();
  assert.equal(q.current, null);
  assert.equal(q.tracks.length, 0);
  assert.equal(manager.get('g'), q);
  assert.equal(q.destroyed, false);
});

test('idle voice survives a day without holding audio and reuses the connection until manual stop', async t => {
  const { q, manager, store } = setup(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let leaves = 0, cleaned = 0, cancelled = 0;
  const connection = q.connection = { state: { status: 'ready' }, destroy() { leaves++; } };
  q.enqueue([song('first')]);
  q.playNext();
  q.activeResource = { playbackDuration: 300000 };
  q.activeCleanup = () => cleaned++;
  q.startPrefetchTimer();
  q.setPrewarm({ cancel() { cancelled++; } });
  q.finish('end');
  t.mock.timers.tick(86400000);
  assert.deepEqual([cleaned, cancelled, leaves], [1, 1, 0]);
  assert.deepEqual(store.all(), []);
  assert.equal(q.prefetchTimer, null);
  assert.equal(q.attempt, null);
  assert.equal(q.activeResource, null);
  assert.equal(manager.get('g'), q);
  await q.connect({ id: 'v' });
  assert.equal(q.connection, connection);
  assert(q.enqueue([song('again')]).started);
  q.playNext();
  assert.equal(q.current.title, 'again');
  await manager.stop('g');
  assert.equal(leaves, 1);
});

test('five consecutive playback failures clear only this queue and retain voice', t => {
  const { manager, q } = setup(t);
  const other = manager.reserve('other', 'room');
  q.enqueue(Array.from({length: 6}, (_, i) => song(String(i))));
  q.playNext();
  for (let i = 0; i < 5; i++) q.player.emit('error', Error('simulated'));
  assert.equal(q.destroyed, false);
  assert.equal(manager.get('g'), q);
  assert.equal(manager.saved.has('g'), false);
  assert.equal(q.tracks.length, 0);
  assert.equal(q.current, null);
  assert.equal(q.consecutiveFailures, 0);
  assert(q.enqueue([song('retry')]).started);
  q.playNext();
  assert.equal(q.current.title, 'retry');
  assert(!other.signal.aborted);
  other.release();
});

test('SQLite keeps pause, order and progress, no join with only bots', async t => {
  const { q, store, manager } = setup(t);
  q.enqueue([song('a'), song('b')]);
  q.playNext();
  q.activeResource = { playbackDuration: 17000 };
  q.paused = true;
  q.setVolume(66);
  q.destroy(true);
  const state = store.all()[0][1];
  assert.deepEqual([state.current.title,state.tracks[0].title,state.offset,state.volume,state.paused], ['a','b',17,66,true]);
  const room = { id:'v', guild:{ id:'g', members:{ me:{} } }, isVoiceBased:()=>true,
    permissionsFor:()=>({has:()=>true}), members:[{user:{bot:true}}] };
  const client = {guilds:{cache:new Map([['g',{ channels:{cache:new Map([['v',room]])}}]])}};
  assert(!eligible(room));
  await manager.recover(client);
  assert(!manager.get('g'));
  assert(manager.saved.has('g'));
  room.members.push({user:{bot:false}});
  assert(eligible(room));
  t.mock.method(GuildQueue.prototype,'connect',async function(channel) { this.voiceChannelId = channel.id; });
  await manager.recover(client);
  assert.equal(manager.get('g'), undefined);
  const job = manager.reserve('g', 'v');
  const restored = await manager.attach(job, room, null, () => true);
  job.release();
  assert(restored.paused);
  assert.equal(restored.attempt,null);
  assert.equal(restored.offset,17);
  assert.equal(restored.tracks.length,1);
  await manager.stop('g');
  await manager.recover(client);
  assert(!manager.get('g'));
});

test('queue fields fit 1024 and pages retain indexes', () => {
  const track = song('X'.repeat(2000));
  const queue = {tracks:Array(21).fill(track),current:track,volume:50,loopMode:'off'};
  const page = queuePage(queue,2,String);
  assert(page.fields.every(f=>f.value.length<=1024));
  assert(page.fields[1].value.startsWith('11.'));
  assert.throws(()=>queuePage(queue,4,String));
});

function fakeLaunch(children) {
  return () => {
    const p = Object.assign(new EventEmitter(), { stdin:new PassThrough(),stdout:new PassThrough(),
      kill() { this.emit('close',null); } });
    children.push(p);
    return p;
  };
}

test('100 pipeline aborts release each slot exactly once', () => {
  const slots = new Slots(1);
  for(let n=0;n<100;n++) {
    const controller = new AbortController();
    const pipeline = openPipeline('a','b','x',slots,{ launch:fakeLaunch([]),signal:controller.signal });
    assert.throws(()=>slots.take(),{code:'BUSY'});
    controller.abort();
    pipeline.cleanup();
    assert.equal(slots.used,0);
    assert(pipeline.stream.destroyed);
  }
});

test('startup timeout respects pause, process error reported once', async () => {
  const slots = new Slots(1);
  let paused=true, failures=0;
  const opts={launch:fakeLaunch([]),paused:()=>paused,fail:()=>failures++,interval:5,startup:10};
  openPipeline('a','b','x',slots,opts);
  await wait(30);
  assert.equal(failures,0);
  paused=false;
  await wait(60);
  assert.equal(failures,1);
  const children=[];
  openPipeline('a','b','x',slots,{...opts,launch:fakeLaunch(children)});
  children[0].emit('close',1);
  children[1].emit('error',Error('late'));
  assert.equal(failures,2);
  assert.equal(slots.used,0);
});

test('Spotify retries 401 once, follows album pages and rejects cycles', async t => {
  const original = { ...config };
  t.after(()=>Object.assign(config, original));
  config.spotifyClientId='fixture';
  config.spotifyClientSecret='fixture';
  let tokens=0, requests=0;
  const next='https://api.spotify.com/v1/albums/test/tracks?offset=1';
  const replies=[null,{tracks:{items:[{name:'a'}],next}},{items:[{name:'b'}]},
    {items:{items:[{item:{name:'c'}},{track:{name:'d'}},{is_local:true,track:{name:'e'}}]}},
    {tracks:{items:[],next}},{items:[],next},{tracks:{items:[],next:'https://example.invalid/'}}];
  t.mock.method(globalThis,'fetch',async url=>{
    if(String(url).includes('accounts.spotify.com')) return Response.json({access_token:'fixture'+(++tokens),expires_in:3600});
    const data=replies[requests++];
    return data ? Response.json(data) : new Response(null,{status:401});
  });
  const id='1234567890123456789012';
  const resolve=type=>resolveSpotify('spotify:'+type+':'+id,'test',10);
  assert.deepEqual((await resolve('album')).tracks.map(t=>t.title),['a','b']);
  assert.equal(tokens,2);
  assert.deepEqual((await resolve('playlist')).tracks.map(t=>t.title),['c','d']);
  await assert.rejects(resolve('album'),/repeated/);
  await assert.rejects(resolve('album'),/URL/);
  assert.equal(requests,7);
});

test('async storage orders writes and confirms deletion before stop returns', async () => {
  const events = [];
  const manager = new MusicManager({all:()=>[],async save(id,state) {
    if (state) await wait(10);
    events.push(state?.name ?? 'delete');
  }, close() {events.push('close');}});
  manager.write('g',{name:'first'});
  manager.write('g',{name:'second'});
  await manager.stop('g');
  assert.deepEqual(events, ['first','second','delete']);
  await manager.close();
  assert.equal(events.at(-1),'close');
});

test('recovery starts active session once only when a listener remains', async t => {
  const store = new SessionStore(':memory:');
  store.save('g', {version:1,voice:'v',current:song('a'),tracks:[song('b')],paused:false,offset:23,volume:45,loopMode:'off'});
  const manager = new MusicManager(store);
  t.after(()=>manager.close());
  const room = {id:'v',guild:{id:'g',members:{me:{}}},permissionsFor:()=>({has:()=>true}),
    isVoiceBased:()=>true,members:[{user:{bot:false}}]};
  const client={guilds:{cache:new Map([['g',{channels:{cache:new Map([['v',room]])}}]])}};
  t.mock.method(GuildQueue.prototype,'connect',async function(c){this.voiceChannelId=c.id;});
  const played=[];
  t.mock.method(GuildQueue.prototype,'playTrack',async function(track){played.push([track.title,this.offset]);});
  await Promise.all([manager.recover(client),manager.recover(client)]);
  assert.deepEqual(played,[['a',23]]);
  assert.deepEqual(manager.get('g').tracks.map(t=>t.title),['b']);
});

test('pipeline logs last stderr line on unexpected exit and stays silent on abort', () => {
  const slots = new Slots(1);
  const logs = [];
  const children = [];
  const launch = () => {
    const p = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kill() { this.emit('close', null); }
    });
    children.push(p);
    return p;
  };
  openPipeline('a', 'b', 'x', slots, { launch, onLog: msg => logs.push(msg) });
  children[0].stderr.write('first warning\nHTTP Error 403: Forbidden\n');
  children[0].emit('close', 1);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^\[yt-dlp\] exit 1: HTTP Error 403: Forbidden$/);
  assert.equal(slots.used, 0);

  const controller = new AbortController();
  children.length = 0;
  openPipeline('a', 'b', 'x', slots, { launch, signal: controller.signal, onLog: msg => logs.push(msg) });
  children[0].stderr.write('should not log\n');
  controller.abort();
  children[0].emit('close', 1);
  assert.equal(logs.length, 1);
  assert.equal(slots.used, 0);
});

test('pipeline retries next player client on HTTP 403 before audio starts', async () => {
  const slots = new Slots(1);
  const successful = [];
  const logs = [];
  const calls = [];
  const children = [];
  const launch = (bin, args) => {
    const p = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kill() { this.emit('close', null); }
    });
    calls.push({ bin, args });
    children.push(p);
    return p;
  };
  let failed = 0;
  const pipe = openPipeline('yt-dlp', 'ffmpeg', 'https://youtu.be/QLJSDPC9Wks', slots, {
    launch,
    playerClients: ['ios_producer', 'default,-visionos'],
    retryDelayMs: 5,
    fail: () => failed++,
    onClientReady: name => successful.push(name),
    onLog: msg => logs.push(msg),
  });
  children[0].stderr.write('ERROR: unable to download video data: HTTP Error 403: Forbidden\n');
  children[0].emit('close', 1);
  await wait(25);
  assert.equal(failed, 0);
  assert.equal(children.length, 3);
  assert.ok(calls[0].args.includes('youtube:player_client=ios_producer'));
  assert.ok(calls[2].args.includes('youtube:player_client=default,-visionos'));
  assert.match(logs[0], /^\[yt-dlp\] retrying with default,-visionos after:/);

  assert.deepEqual(successful, []);
  children[1].stdout.write(Buffer.alloc(4));
  assert.deepEqual(successful, ['default,-visionos']);
  children[2].emit('close', 0);
  await wait(10);
  children[1].emit('close', 0);
  assert.equal(failed, 0);
  assert.equal(slots.used, 0);
  pipe.cleanup();

  const abortSlots = new Slots(1);
  const abortCalls = [];
  const abortChildren = [];
  const abortController = new AbortController();
  openPipeline('yt-dlp', 'ffmpeg', 'https://youtu.be/QLJSDPC9Wks', abortSlots, {
    launch: (bin, args) => {
      const p = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        kill() { this.emit('close', null); }
      });
      abortCalls.push({ bin, args });
      abortChildren.push(p);
      return p;
    },
    playerClients: ['ios_producer', 'default,-visionos'],
    retryDelayMs: 40,
    signal: abortController.signal,
    onLog: () => {},
  });
  abortChildren[0].stderr.write('HTTP Error 403: Forbidden\n');
  abortChildren[0].emit('close', 1);
  abortController.abort();
  await wait(60);
  assert.equal(abortCalls.length, 2);
  assert.equal(abortSlots.used, 0);
});

test('pipeline skips default sourceArgs for client override and passes fast ffmpeg probe flags', async () => {
  const slots = new Slots(1);
  const calls = [];
  const children = [];
  const logs = [];
  let firstChunks = 0;
  const pipe = openPipeline('yt-dlp', 'ffmpeg', 'https://youtu.be/QLJSDPC9Wks', slots, {
    launch: (bin, args) => {
      const p = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        kill() { this.emit('close', null); }
      });
      calls.push({ bin, args });
      children.push(p);
      return p;
    },
    sourceArgs: ['--js-runtimes', 'node:test', '--remote-components', 'ejs:github'],
    playerClients: [{ client: 'ios_producer', sourceArgs: [] }, 'default,-visionos'],
    retryDelayMs: 5,
    onFirstChunk: () => firstChunks++,
    onLog: msg => logs.push(msg),
  });
  assert.ok(calls[0].args.includes('--no-progress'));
  assert.ok(!calls[0].args.includes('--js-runtimes'));
  assert.ok(calls[1].args.includes('-probesize'));
  assert.ok(calls[1].args.includes('128k'));
  assert.ok(calls[1].args.includes('-analyzeduration'));
  assert.ok(calls[1].args.includes('0'));
  assert.ok(calls[1].args.includes('libopus'));
  assert.ok(calls[1].args.includes('ogg'));
  assert.equal(pipe.outputFormat, 'ogg-opus');
  assert.equal(pipe.stream.readableHighWaterMark, 256 * 1024);

  children[0].stderr.write('HTTP Error 403: Forbidden\n');
  children[0].emit('close', 1);
  await wait(25);
  assert.equal(calls.length, 3);
  assert.ok(calls[2].args.includes('--js-runtimes'));
  assert.ok(calls[2].args.includes('youtube:player_client=default,-visionos'));
  assert.match(logs[0], /^\[yt-dlp\] retrying with default,-visionos after:/);

  children[1].stdout.write(Buffer.alloc(4));
  children[1].stdout.write(Buffer.alloc(4));
  await wait(10);
  assert.equal(firstChunks, 1);
  pipe.cleanup();
  assert.equal(slots.used, 0);
});

test('pipeline applies logarithmic volume filter only when volume differs from 100%', () => {
  const slots = new Slots(1);
  const calls = [];
  const p1 = openPipeline('yt-dlp', 'ffmpeg', 'https://youtu.be/QLJSDPC9Wks', slots, {
    launch: (bin, args) => {
      const p = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        kill() { this.emit('close', null); }
      });
      calls.push({ bin, args });
      return p;
    },
    volume: 50,
  });
  const afIndex = calls[1].args.indexOf('-af');
  assert.notEqual(afIndex, -1);
  assert.equal(calls[1].args[afIndex + 1], `volume=${Math.pow(0.5, 1.660964).toFixed(3)}`);
  p1.cleanup();

  const calls2 = [];
  const p2 = openPipeline('yt-dlp', 'ffmpeg', 'https://youtu.be/QLJSDPC9Wks', slots, {
    launch: (bin, args) => {
      const p = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        kill() { this.emit('close', null); }
      });
      calls2.push({ bin, args });
      return p;
    },
    volume: 100,
  });
  assert.equal(calls2[1].args.indexOf('-af'), -1);
  p2.cleanup();
});

test('pipeline streams directUrl without yt-dlp and falls back to pipe if ffmpeg fails before first byte', async () => {
  const slots = new Slots(1);
  const calls = [];
  const children = [];
  const logs = [];
  const pipe = openPipeline('yt-dlp', 'ffmpeg', 'https://youtu.be/QLJSDPC9Wks', slots, {
    launch: (bin, args) => {
      const p = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        kill() { this.emit('close', null); }
      });
      calls.push({ bin, args });
      children.push(p);
      return p;
    },
    directUrl: 'https://rr1.googlevideo.com/videoplayback?id=test',
    offset: 12,
    prebufferBytes: 8,
    prebufferMs: 500,
    playerClients: [{ client: 'ios_producer', sourceArgs: [] }],
    onLog: msg => logs.push(msg),
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bin, 'ffmpeg');
  assert.ok(calls[0].args.includes('-reconnect'));
  assert.ok(calls[0].args.indexOf('-ss') < calls[0].args.indexOf('-i'));

  // Simulate direct stream rejecting before any audio bytes arrive.
  children[0].stderr.write('HTTP error 403 Forbidden\n');
  children[0].emit('close', 1);
  assert.equal(calls.length, 3);
  assert.equal(calls[1].bin, 'yt-dlp');
  assert.equal(calls[2].bin, 'ffmpeg');
  assert.ok(calls[2].args.includes('pipe:0'));
  assert.match(logs[0], /falling back to yt-dlp pipe/);

  let readyFired = false;
  pipe.ready.then(() => { readyFired = true; });
  children[2].stdout.write(Buffer.alloc(4));
  await wait(10);
  assert.equal(readyFired, false);
  children[2].stdout.write(Buffer.alloc(4));
  await wait(10);
  assert.equal(readyFired, true);
  pipe.cleanup();
  assert.equal(slots.used, 0);
});

test('failed fresh attach does not cancel queued reservation in same guild', async t => {
  const store = new SessionStore(':memory:');
  const manager = new MusicManager(store);
  t.after(() => manager.close());
  const room = { id: 'v', guild: { id: 'g', members: { me: {} } }, isVoiceBased: () => true, permissionsFor: () => ({ has: () => true }) };
  let calls = 0;
  t.mock.method(GuildQueue.prototype, 'connect', async function(c) {
    if (++calls === 1) {
      this.destroy(true, { cancelJobs: false });
      throw Error('connect timeout');
    }
    this.voiceChannelId = c.id;
  });
  const one = manager.reserve('g', 'v');
  const two = manager.reserve('g', 'v');
  await assert.rejects(manager.attach(one, room, null, () => true), /connect timeout/);
  one.release();
  assert.equal(two.signal.aborted, false);
  const q = await manager.attach(two, room, null, () => true);
  two.release();
  assert.equal(q.voiceChannelId, 'v');
});

test('health monitor accepts query strings and closes keep-alive sockets on shutdown', async t => {
  const originalPort = config.port;
  t.after(() => { config.port = originalPort; });
  const port = await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port: p } = probe.address();
      probe.close(() => resolve(p));
    });
  });
  config.port = port;
  const music = {
    closing: false, failed: new Set(), queues: new Map(),
    checkpoint() {}, async close() { this.closing = true; }
  };
  const client = { isReady: () => true, async destroy() {} };
  const shutdown = monitor(client, music);
  const agent = new http.Agent({ keepAlive: true });
  t.after(() => agent.destroy());
  let res;
  for (let i = 0; i < 20; i++) {
    try {
      res = await new Promise((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port, path: '/health/live?_=1', agent }, resolve);
        req.on('error', reject);
      });
      break;
    } catch { await wait(25); }
  }
  assert.equal(res.statusCode, 200);
  res.resume();
  await shutdown(0);
  assert.equal(music.closing, true);
  assert.equal(process.exitCode ?? 0, 0);
});
