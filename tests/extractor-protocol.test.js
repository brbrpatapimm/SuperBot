import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

test('Python helper rejects malformed IDs, handles failures and returns only audio fields', t => {
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const dir = mkdtempSync(join(tmpdir(), 'superbot-helper-'));
  const fixture = join(dir, 'yt_dlp.py');
  writeFileSync(fixture, `class YoutubeDL:
    def __init__(self, options):
        assert options['noplaylist']
    def __enter__(self):
        return self
    def __exit__(self, *args):
        return False
    def get_info_extractor(self, key):
        assert key == 'Youtube'
    def extract_info(self, url, download, ie_key):
        assert not download
        print('diagnostic')
        video = url.split('=')[-1]
        if video == '12345678901':
            raise ValueError('unavailable')
        return dict(id=video, protocol='https', url='https://r.googlevideo.com/fixture',
                    asr=48000, acodec='opus', audio_channels=2, private='hidden')
`);
  t.after(() => { unlinkSync(fixture); rmdirSync(dir); });
  const result = spawnSync(python, ['-I', '-B', '-u', fileURLToPath(new URL('../src/extractor.py', import.meta.url)), dir], {
    input: 'bad input\n12345678901\nabcdefghijk\n', encoding: 'utf8', windowsHide: true, timeout: 5000,
  });
  if (result.error?.code === 'ENOENT') return t.skip('Python not installed');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line)), [
    { ready: true }, null, null,
    { url: 'https://r.googlevideo.com/fixture', asr: 48000, acodec: 'opus', audio_channels: 2 },
  ]);
});