import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Slots } from '../src/sessions.js';
import { openPipeline } from '../src/pipeline.js';

const bundled = await import('ffmpeg-static').then(mod => mod.default).catch(() => null);
const binary = process.env.FFMPEG_PATH || (bundled && spawnSync(bundled, ['-version'], { windowsHide: true, timeout: 5000 }).status === 0 ? bundled : 'ffmpeg');
const available = spawnSync(binary, ['-version'], {windowsHide:true, timeout:5000}).status === 0;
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
