import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getYtDlpAsset, getYtDlpCachePath, parseSha256Sum, readYtDlpProbeCache, writeYtDlpProbeCache } from '../src/yt-dlp.js';
import { extractFirstSearchVideo, extractYouTubeVideoId, parseYouTubeDurationText } from '../src/youtube.js';

test('getYtDlpAsset maps supported platforms', () => {
  assert.equal(getYtDlpAsset('linux', 'x64'), 'yt-dlp_linux');
  assert.equal(getYtDlpAsset('linux', 'arm64'), 'yt-dlp_linux_aarch64');
  assert.equal(getYtDlpAsset('win32', 'x64'), 'yt-dlp.exe');
  assert.equal(getYtDlpAsset('darwin', 'arm64'), 'yt-dlp_macos');
  assert.equal(getYtDlpAsset('freebsd', 'x64'), null);
});

test('getYtDlpCachePath stays inside the persistent data directory', () => {
  const target = getYtDlpCachePath('yt-dlp_linux');
  assert.ok(target);
  assert.equal(path.basename(target), 'yt-dlp_linux');
  assert.equal(path.basename(path.dirname(target)), 'bin');
});

test('parseSha256Sum matches exact asset filename', () => {
  const sumA = 'a'.repeat(64);
  const sumB = 'b'.repeat(64);
  const body = `${sumA}  yt-dlp\n${sumB} *yt-dlp_linux\n`;
  assert.equal(parseSha256Sum(body, 'yt-dlp_linux'), sumB);
  assert.equal(parseSha256Sum(body, 'yt-dlp'), sumA);
  assert.equal(parseSha256Sum(body, 'yt-dlp_macos'), null);
});

test('extractYouTubeVideoId handles single video URLs (including watch+list) and skips playlist pages', () => {
  assert.equal(extractYouTubeVideoId('https://youtu.be/QLJSDPC9Wks'), 'QLJSDPC9Wks');
  assert.equal(extractYouTubeVideoId('https://www.youtube.com/watch?v=QLJSDPC9Wks'), 'QLJSDPC9Wks');
  assert.equal(extractYouTubeVideoId('https://music.youtube.com/watch?v=QLJSDPC9Wks&t=30'), 'QLJSDPC9Wks');
  assert.equal(extractYouTubeVideoId('https://www.youtube.com/shorts/QLJSDPC9Wks'), 'QLJSDPC9Wks');
  assert.equal(extractYouTubeVideoId('https://www.youtube.com/live/QLJSDPC9Wks'), 'QLJSDPC9Wks');
  assert.equal(extractYouTubeVideoId('https://www.youtube.com/embed/QLJSDPC9Wks'), 'QLJSDPC9Wks');
  assert.equal(extractYouTubeVideoId('https://www.youtube.com/watch?v=V9PVRfjEBTI&list=RDKhqNTjbQ71A&index=10'), 'V9PVRfjEBTI');
  assert.equal(extractYouTubeVideoId('https://www.youtube.com/watch?v=V9PVRfjEBTI&list=PL1234567890&index=2'), 'V9PVRfjEBTI');
  assert.equal(extractYouTubeVideoId('https://youtu.be/QLJSDPC9Wks?list=RD123456'), 'QLJSDPC9Wks');
  assert.equal(extractYouTubeVideoId('https://www.youtube.com/playlist?list=PL1234567890'), null);
  assert.equal(extractYouTubeVideoId('not a url'), null);
});

test('parseYouTubeDurationText and extractFirstSearchVideo parse lightweight metadata', () => {
  assert.equal(parseYouTubeDurationText('3:34'), 214);
  assert.equal(parseYouTubeDurationText('1:02:03'), 3723);
  assert.equal(parseYouTubeDurationText('Live'), 0);
  const payload = JSON.stringify({
    contents: {
      twoColumnSearchResultsRenderer: {
        primaryContents: {
          sectionListRenderer: {
            contents: [{
              itemSectionRenderer: {
                contents: [{
                  videoRenderer: {
                    videoId: 'dQw4w9WgXcQ',
                    title: { runs: [{ text: 'Never Gonna Give You Up' }] },
                    ownerText: { runs: [{ text: 'Rick Astley' }] },
                    lengthText: { simpleText: '3:34' },
                    thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg' }] },
                  },
                }],
              },
            }],
          },
        },
      },
    },
  });
  const track = extractFirstSearchVideo(`<script>var ytInitialData = ${payload};</script>`, 'tester');
  assert.equal(track.title, 'Never Gonna Give You Up');
  assert.equal(track.artist, 'Rick Astley');
  assert.equal(track.durationSec, 214);
  assert.equal(track.url, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
});

test('yt-dlp probe cache validates file metadata and nodePath', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'superbot-probe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'yt-dlp');
  const cacheFile = path.join(dir, 'yt-dlp-probe.json');
  await writeFile(bin, 'dummy-binary');

  assert.equal(await readYtDlpProbeCache(cacheFile, 'node-a'), null);
  assert.equal(await writeYtDlpProbeCache({ path: bin, args: ['--js-runtimes', 'node:a'] }, cacheFile, 'node-a'), true);

  const hit = await readYtDlpProbeCache(cacheFile, 'node-a');
  assert.deepEqual(hit, { path: bin, args: ['--js-runtimes', 'node:a'] });
  assert.equal(await readYtDlpProbeCache(cacheFile, 'node-b'), null);

  await writeFile(bin, 'updated-binary-content');
  assert.equal(await readYtDlpProbeCache(cacheFile, 'node-a'), null);
});