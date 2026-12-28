import { config, hasSpotifyCredentials } from "./config.js";

const SPOTIFY_API_BASE = "https://api.spotify.com/v1";
const SPOTIFY_TOKEN_URL = "https://accounts.spotify.com/api/token";
const SPOTIFY_ID_RE = /^[A-Za-z0-9]{15,30}$/;
const SPOTIFY_SHORT_HOSTS = new Set(["spotify.link", "spoti.fi"]);
const SPOTIFY_HOSTS = new Set(["open.spotify.com"]);

let tokenCache = {
  accessToken: "",
  expiresAt: 0,
};

export function isSpotifyInput(input) {
  const trimmed = input.trim();
  if (/^spotify:(track|album|playlist):[A-Za-z0-9]{15,30}$/i.test(trimmed)) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    const host = parsed.hostname.toLowerCase();
    return SPOTIFY_HOSTS.has(host) || SPOTIFY_SHORT_HOSTS.has(host);
  } catch {
    return false;
  }
}

function timeout(signal, ms) {
  const limit = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, limit]) : limit;
}

async function resolveShortSpotifyUrl(rawUrl, signal) {
  if (parseSpotifyResource(rawUrl)) return rawUrl;
  let url;
  try { url = new URL(rawUrl); } catch { return rawUrl; }
  for (let hop = 0; hop < 4; hop++) {
    if (url.username || url.password || url.port || url.protocol !== 'https:') break;
    if (SPOTIFY_HOSTS.has(url.hostname)) return url.href;
    if (!SPOTIFY_SHORT_HOSTS.has(url.hostname)) break;
    const response = await fetch(url, { method: 'HEAD', redirect: 'manual', signal: timeout(signal, 8000) });
    const destination = response.headers.get('location');
    if (!destination || response.status < 300 || response.status >= 400) break;
    url = new URL(destination, url);
  }
  throw Error('Invalid Spotify short link.');
}

export function parseSpotifyResource(rawInput) {
  const trimmed = rawInput.trim();
  const uriMatch = trimmed.match(/^spotify:(track|album|playlist):([A-Za-z0-9]{15,30})$/i);
  if (uriMatch) {
    return { type: uriMatch[1].toLowerCase(), id: uriMatch[2] };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.port || !SPOTIFY_HOSTS.has(parsed.hostname)) return null;

  // Matches both /track/<id> and locale-prefixed paths like /intl-id/track/<id>.
  const parts = parsed.pathname.split("/").filter(Boolean);
  const typeIndex = parts.findIndex((p) => p === "track" || p === "album" || p === "playlist");
  if (typeIndex === -1 || !parts[typeIndex + 1]) return null;

  const type = parts[typeIndex].toLowerCase();
  const id = parts[typeIndex + 1];
  if (!SPOTIFY_ID_RE.test(id)) return null;

  return { type, id };
}

async function getAccessToken(signal) {
  if (!hasSpotifyCredentials()) {
    throw new Error(
      "Spotify credentials are missing. Set SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET in .env or your host environment."
    );
  }

  const now = Date.now();
  if (tokenCache.accessToken && now < tokenCache.expiresAt) {
    return tokenCache.accessToken;
  }

  const basic = Buffer.from(
    `${config.spotifyClientId}:${config.spotifyClientSecret}`,
    "utf8"
  ).toString("base64");

  const response = await fetch(SPOTIFY_TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
    redirect: 'error',
    signal: timeout(signal, 10000),
  });

  if (!response.ok) {
    throw new Error(`Spotify API authentication failed (HTTP ${response.status}).`);
  }

  const data = await response.json();
  if (!data.access_token) throw Error('Spotify did not return an access token.');
  const expiresInMs = Math.max(60, Number(data.expires_in) || 3600) * 1000;
  tokenCache = {
    accessToken: data.access_token,
    expiresAt: now + expiresInMs - 60_000,
  };
  return tokenCache.accessToken;
}

async function spotifyFetchJson(path, signal, retry = true) {
  const url = new URL(path.startsWith('/') ? SPOTIFY_API_BASE + path : path);
  if (url.origin !== 'https://api.spotify.com' || !url.pathname.startsWith('/v1/') || url.username || url.password) {
    throw Error('Invalid Spotify page URL.');
  }
  const token = await getAccessToken(signal);
  const response = await fetch(url, {
    headers: { Authorization: 'Bearer ' + token },
    redirect: 'error', signal: timeout(signal, 12000)
  });
  if (response.status === 401) {
    if (tokenCache.accessToken === token) tokenCache.expiresAt = 0;
    if (retry) return spotifyFetchJson(path, signal, false);
  }
  if (response.status === 403) throw Error('The Spotify app cannot access this content.');
  if (response.status === 429) throw Error('Spotify rate limit reached. Try again later.');
  if (response.status === 404) {
    throw new Error("Spotify track, album, or playlist was not found or is private.");
  }
  if (!response.ok) {
    throw new Error(`Spotify API returned an error (HTTP ${response.status}).`);
  }
  return response.json();
}

function normalizeSpotifyTrack(item, requestedBy) {
  if (!item?.name || item.is_local || item.is_playable === false || (item.type && item.type !== 'track')) return null;
  const artist = Array.isArray(item.artists)
    ? item.artists.map((a) => a?.name).filter(Boolean).join(", ")
    : "Unknown Artist";
  const durationSec = Number.isFinite(item.duration_ms)
    ? Math.max(0, Math.round(item.duration_ms / 1000))
    : 0;
  const query = artist ? `${artist} - ${item.name} audio` : `${item.name} audio`;

  return {
    title: item.name,
    artist: artist || "Unknown Artist",
    durationSec,
    url: null, // Resolved lazily via YouTube right before playback to avoid upfront rate limits.
    displayUrl: item.external_urls?.spotify ?? null,
    thumbnail: item.album?.images?.[0]?.url ?? null,
    source: "spotify",
    query,
    requestedBy,
  };
}

export async function resolveSpotify(rawInput, requestedBy, maxTracks = config.maxQueueSize, parentSignal) {
  const signal = timeout(parentSignal, 45000);
  signal.throwIfAborted();
  const expanded = await resolveShortSpotifyUrl(rawInput.trim(), signal);
  const resource = parseSpotifyResource(expanded);
  if (!resource) {
    throw new Error("Unsupported Spotify link. Use a track, album, or playlist link.");
  }

  const limit = Math.max(1, Math.min(maxTracks, config.maxQueueSize));

  if (resource.type === "track") {
    const data = await spotifyFetchJson('/tracks/' + resource.id, signal);
    const track = normalizeSpotifyTrack(data, requestedBy);
    if (!track) throw new Error("Spotify track metadata is invalid or local-only.");
    return { label: track.title, tracks: [track] };
  }

  const album = resource.type === 'album';
  const data = await spotifyFetchJson('/' + resource.type + 's/' + resource.id, signal);
  let page = album ? data.tracks : (data.items ?? data.tracks);
  if (!page) throw Error('The Spotify app cannot access the track list.');
  const tracks = [];
  const seen = new Set();
  // Follow album and playlist pages up to the track limit.
  while (page) {
    const items = Array.isArray(page) ? page : page.items;
    if (!Array.isArray(items)) throw Error('Unexpected Spotify page format.');
    for (const entry of items) {
      if (tracks.length >= limit) break;
      if (!entry || entry.is_local) continue;
      const track = normalizeSpotifyTrack(album ? entry : entry.item ?? entry.track, requestedBy);
      if (!track) continue;
      if (album) track.thumbnail ??= data.images?.[0]?.url ?? null;
      tracks.push(track);
    }
    if (!page.next || tracks.length >= limit) break;
    if (seen.has(page.next) || seen.size >= 24) throw Error('Spotify returned too many pages or repeated a page.');
    seen.add(page.next);
    page = await spotifyFetchJson(page.next, signal);
  }
  if (!tracks.length) throw Error('No playable Spotify tracks found.');
  return { label: data.name ?? 'Spotify', tracks };
}
