import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { getYtDlpAsset, getYtDlpCachePath, parseSha256Sum } from '../src/yt-dlp.js';
import { extractYouTubeVideoId } from '../src/youtube.js';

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

test('extractYouTubeVideoId handles single video URLs and skips playlists', () => {
  assert.equal(extractYouTubeVideoId('https://youtu.be/QLJSDPC9Wks'), 'QLJSDPC9Wks');
  assert.equal(extractYouTubeVideoId('https://www.youtube.com/watch?v=QLJSDPC9Wks'), 'QLJSDPC9Wks');
  assert.equal(extractYouTubeVideoId('https://music.youtube.com/watch?v=QLJSDPC9Wks&t=30'), 'QLJSDPC9Wks');
  assert.equal(extractYouTubeVideoId('https://www.youtube.com/shorts/QLJSDPC9Wks'), 'QLJSDPC9Wks');
  assert.equal(extractYouTubeVideoId('https://www.youtube.com/live/QLJSDPC9Wks'), 'QLJSDPC9Wks');
  assert.equal(extractYouTubeVideoId('https://www.youtube.com/embed/QLJSDPC9Wks'), 'QLJSDPC9Wks');
  assert.equal(extractYouTubeVideoId('https://www.youtube.com/watch?v=V9PVRfjEBTI&list=RDKhqNTjbQ71A&index=10'), null);
  assert.equal(extractYouTubeVideoId('https://www.youtube.com/playlist?list=PL1234567890'), null);
  assert.equal(extractYouTubeVideoId('not a url'), null);
});