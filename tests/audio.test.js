import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { Slots } from '../src/sessions.js';
import { openPipeline } from '../src/pipeline.js';

const binary = process.env.FFMPEG_PATH || 'ffmpeg';
const available = spawnSync(binary, ['-version'], {windowsHide:true, timeout:5000}).status === 0;
test('FFmpeg decodes two seconds of silence and resumes at second one', {skip:!available, timeout:15000}, async () => {
  const slots = new Slots(1);
  let failed = false;
  const pipeline = openPipeline('fixture', binary, 'silent', slots, {
    offset:1, fail:()=>{failed=true;},
    launch(bin,args,opts) {
      if (bin !== 'fixture') return spawn(bin,args,opts);
      return spawn(binary,['-loglevel','error','-f','lavfi','-i','anullsrc=r=48000:cl=stereo','-t','2','-f','wav','pipe:1'],opts);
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
  assert.equal(slots.used,0);
});
