import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveYouTube, directCacheExpiry, startupBuffer, createPrewarmPipeline } from '../src/youtube.js';
import { GuildQueue } from '../src/player.js';
import { config } from '../src/config.js';

test('title variants and subsequent URL reuse one result without leaking requester', async t => {
  const videoRenderer = { videoId: 'abcdef01234', title: { runs: [{ text: 'Test' }] }, lengthText: { simpleText: '3:00' } };
  const payload = { contents: { twoColumnSearchResultsRenderer: { primaryContents: {
    sectionListRenderer: { contents: [{ itemSectionRenderer: { contents: [{ videoRenderer }] } }] }
  } } } };
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    new Response(`var ytInitialData = ${JSON.stringify(payload)};</script>`));
  const first = await resolveYouTube('Sample   Song', 'A');
  first.tracks[0].title = 'mutated';
  const second = await resolveYouTube('sample song', 'B');
  const replay = await resolveYouTube('https://youtu.be/abcdef01234', 'C');
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(second.tracks[0].requestedBy, 'B');
  assert.equal(replay.tracks[0].requestedBy, 'C');
  assert.equal(replay.tracks[0].title, 'Test');
  assert.equal(replay.tracks[0].durationSec, 180);
});

test('slow video metadata races oEmbed and cancels the losing request', { timeout: 4000 }, async t => {
  let aborted = false;
  const fetch = t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    if (url.includes('/oembed?')) return Response.json({ title: 'Backup' });
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => {
      aborted = true;
      reject(signal.reason);
    }, { once: true }));
  });
  const result = await resolveYouTube('https://youtu.be/slow0000001', 'A');
  assert.equal(result.tracks[0].title, 'Backup');
  assert.equal(result.tracks[0].requestedBy, 'A');
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(aborted, true);
});

test('signed URL reuse respects expiry, cap and unknown expiry', () => {
  const url = 'https://test.googlevideo.com/audio';
  assert.equal(directCacheExpiry(url, 1000), 91000);
  assert.equal(directCacheExpiry(url + '?expire=51', 1000), 36000);
  assert.equal(directCacheExpiry(url + '?expire=8000', 1000), 601000);
});

test('healthy buffer stays small, and prewarm carries the recovery setting', async () => {
  assert.deepEqual(startupBuffer(false), { prebufferBytes: 4096, prebufferMs: 150 });
  assert.deepEqual(startupBuffer(false, true), { prebufferBytes: 8192, prebufferMs: 300 });
  assert.equal(startupBuffer(true, true).prebufferBytes, 49152);
  let options;
  const warm = createPrewarmPipeline('https://youtu.be/abcdef01234', {
    extraBuffer: true, launcher: (url, opts) => { options = opts; return null; }
  });
  await Promise.resolve();
  warm.cancel();
  assert.equal(options.extraBuffer, true);
});

test('URL-only preparation does not run every two seconds for the same track', { skip: config.prewarmAudio }, () => {
  const q = new GuildQueue({}, 'fixture', null);
  q.current = { durationSec: 60 };
  q.offset = 45;
  q.attempt = { controller: new AbortController() };
  q.tracks = [{ url: 'https://youtu.be/abcdef01234' }];
  const calls = [];
  q.prewarmTrack = track => calls.push(track.url);
  q.maybePrefetchNext();
  q.maybePrefetchNext();
  q.tracks = [{ url: 'https://youtu.be/12345678901' }];
  q.maybePrefetchNext();
  assert.deepEqual(calls, ['https://youtu.be/abcdef01234', 'https://youtu.be/12345678901']);
});