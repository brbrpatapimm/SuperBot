import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Slots } from '../src/sessions.js';
import { openPipeline } from '../src/pipeline.js';
import { AudioPlayerStatus, VoiceConnectionStatus, entersState } from '@discordjs/voice';
import { GuildQueue } from '../src/player.js';
import { createPrewarmPipeline, checkAudio } from '../src/youtube.js';
import { config } from '../src/config.js';
import { resetYtDlpCache, resolveYtDlp } from '../src/yt-dlp.js';

const bundled = await import('ffmpeg-static').then(mod => mod.default).catch(() => null);
const binary = process.env.FFMPEG_PATH || (bundled && spawnSync(bundled, ['-version'], { windowsHide: true, timeout: 5000 }).status === 0 ? bundled : 'ffmpeg');
const available = spawnSync(binary, ['-version'], {windowsHide:true, timeout:5000}).status === 0;
test('health probes share startup work and recheck on the next cycle', { skip: !available, timeout: 15000 }, async t => {
  const previous = { ytDlpPath: config.ytDlpPath, ffmpegPath: config.ffmpegPath };
  t.after(() => { Object.assign(config, previous); resetYtDlpCache(); });
  config.ytDlpPath = process.execPath;
  config.ffmpegPath = binary;
  const check = checkAudio();
  assert.equal(checkAudio(), check);
  assert.equal(await check, true);
  const probe = await resolveYtDlp();
  assert.ok(probe.probedAt > 0);
  const next = checkAudio();
  assert.notEqual(next, check);
  assert.equal(await next, true);
});

test('FFmpeg decodes two seconds of silence and resumes at second one', {skip:!available, timeout:15000}, async () => {
  const slots = new Slots(1);
  let failed = false;
  const pipeline = openPipeline('fixture', binary, 'silent', slots, {
    offset:1, outputFormat:'pcm', fail:()=>{failed=true;},
    launch(bin,args,opts) {
      if (bin !== 'fixture') return spawn(bin,args,opts);
      return spawn(binary,['-loglevel','error','-f','lavfi','-i','anullsrc=r=48000:cl=stereo','-t','2','-c:a','pcm_s16le','-f','matroska','pipe:1'],opts);
    }
  });
  let bytes=0;
  try {
    for await (const chunk of pipeline.stream) {
      assert(!chunk.some(n=>n));
      bytes+=chunk.length;
    }
  } finally { pipeline.cleanup(); }
  assert.equal(failed,false);
  assert.equal(bytes,192000);
  const { stages } = pipeline.getStats();
  assert.ok(stages.firstByte >= stages.ytdlpSpawn);
  assert.ok(stages.firstAudio >= stages.firstByte);
  assert.ok(stages.ffmpegReady >= stages.firstAudio);
  assert.equal(slots.used,0);
});

test('Discord player switches from Ogg Opus to prewarmed inline PCM without a panel', { skip: !available, timeout: 15000 }, async t => {
  const slots = new Slots(2);
  const q = new GuildQueue({ save() {}, clear() {}, get() {}, jobs: { cancel() {} } }, 'offline', null);
  const voice = {
    state: { status: VoiceConnectionStatus.Ready },
    prepareAudioPacket() {}, dispatchAudio() {}, setSpeaking() {}, onSubscriptionRemoved() {},
  };
  const subscription = q.player.subscribe(voice);
  t.after(() => { q.destroy(); subscription.unsubscribe(); });
  const tracks = ['aaaaaaaaaaa', 'bbbbbbbbbbb'].map(id => ({ title: id, url: `https://youtu.be/${id}`, durationSec: 3 }));
  const launched = [];
  q.prewarmTrack = track => {
    const candidate = createPrewarmPipeline(track.url, {
      volume: q.volume,
      launcher(url, opts) {
        launched.push(url);
        return openPipeline('fixture', binary, url, slots, {
          ...opts, outputFormat: track === tracks[0] ? 'ogg-opus' : 'pcm',
          launch(bin, args, options) {
            if (bin !== 'fixture') return spawn(bin, args, options);
            return spawn(binary, ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '3', '-c:a', 'pcm_s16le', '-f', 'matroska', 'pipe:1'], options);
          },
        });
      },
    });
    q.setPrewarm(candidate);
    return candidate;
  };
  q.enqueue([tracks[0]]);
  q.prewarmTrack(tracks[0]);
  q.playNext('request');
  await entersState(q.player, AudioPlayerStatus.Playing, 5000);
  assert.equal(q.current, tracks[0]);
  assert.equal(q.prewarm, null);
  q.enqueue([tracks[1]]);
  assert.equal(q.prewarm?.url, tracks[1].url);
  assert.ok(q.skip());
  await entersState(q.player, AudioPlayerStatus.Playing, 5000);
  assert.equal(q.current, tracks[1]);
  assert.deepEqual(launched, tracks.map(track => track.url));
  const resource = q.activeResource;
  q.setVolume(100);
  assert.equal(resource.volume.volume, 1);
  q.setVolume(50);
  assert.ok(resource.volume.volume > 0 && resource.volume.volume < 1);
  assert.equal(q.activeResource, resource);
  q.destroy();
  for (let i = 0; i < 100 && slots.used; i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(slots.used, 0);
});

test('pipe probes the actual audio once and preserves short and multi-chunk input', { skip: !available, timeout: 20000 }, async () => {
  for (const [codec, layout, volume, offset, expected, duration] of [
    ['libopus', 'stereo', 100, 0, 'copy', 1],
    ['libopus', 'stereo', 100, 0, 'copy', 9],
    ['libopus', 'mono', 100, 0, 'libopus', 1],
    ['libopus', 'stereo', 50, 0, 'libopus', 1],
    ['libopus', 'stereo', 100, 1, 'libopus', 2],
    ['pcm_s16le', 'stereo', 100, 0, 'libopus', 2],
  ]) {
    const slots = new Slots(1);
    const decoders = [];
    let sources = 0;
    const pipe = openPipeline('fixture', binary, 'local', slots, {
      probePipeOpus: true, volume, offset,
      launch(bin, args, opts) {
        if (bin === 'fixture') {
          sources++;
          return spawn(binary, ['-v', 'error', '-f', 'lavfi', '-i', `anullsrc=r=48000:cl=${layout}`, '-t', String(duration), '-c:a', codec, '-f', codec === 'libopus' ? 'webm' : 'matroska', 'pipe:1'], opts);
        }
        decoders.push(args[args.indexOf('-c:a') + 1]);
        return spawn(bin, args, opts);
      },
    });
    const chunks = [];
    try { for await (const chunk of pipe.stream) chunks.push(chunk); } finally { pipe.cleanup(); }
    assert.equal(sources, 1);
    assert.deepEqual(decoders, [expected]);
    const decoded = spawnSync(binary, ['-v', 'error', '-i', 'pipe:0', '-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1'],
      { input: Buffer.concat(chunks), maxBuffer: 3000000, windowsHide: true });
    assert.equal(decoded.status, 0, String(decoded.stderr));
    assert.ok(Math.abs(decoded.stdout.length - 192000 * (duration - offset)) <= 3840, String(decoded.stdout.length));
    assert.equal(slots.used, 0);
  }
});

test('real FFmpeg remuxes stereo Opus at 100% and re-encodes at 50%', { skip: !available, timeout: 15000 }, async t => {
  const fixture = spawnSync(binary, ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '1', '-c:a', 'libopus', '-f', 'webm', 'pipe:1'], { windowsHide: true });
  assert.equal(fixture.status, 0, String(fixture.stderr));
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'audio/webm', 'Content-Length': fixture.stdout.length });
    res.end(fixture.stdout);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  for (const volume of [100, 50]) {
    const slots = new Slots(1);
    const pipe = openPipeline('unused', binary, 'fixture', slots, {
      directUrl: `http://127.0.0.1:${server.address().port}/test.webm`, directOpus: true, volume,
      launch(bin, args, opts) {
        assert.equal(bin, binary);
        assert.equal(args[args.indexOf('-c:a') + 1], volume === 100 ? 'copy' : 'libopus');
        return spawn(bin, args, opts);
      },
    });
    const chunks = [];
    try { for await (const chunk of pipe.stream) chunks.push(chunk); } finally { pipe.cleanup(); }
    const input = Buffer.concat(chunks);
    assert.equal(input.toString('ascii', 0, 4), 'OggS');
    const decoded = spawnSync(binary, ['-v', 'error', '-i', 'pipe:0', '-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1'], { input, windowsHide: true });
    assert.equal(decoded.status, 0, String(decoded.stderr));
    assert.ok(Math.abs(decoded.stdout.length - 192000) <= 3840, String(decoded.stdout.length));
    assert.equal(slots.used, 0);
  }
});
