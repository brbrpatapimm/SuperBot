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

async function resolveShortSpotifyUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  if (!SPOTIFY_SHORT_HOSTS.has(parsed.hostname.toLowerCase())) {
    return rawUrl;
  }
  const response = await fetch(parsed.toString(), {
    method: "HEAD",
    redirect: "follow",
    signal: AbortSignal.timeout(8_000),
  });
  const finalUrl = new URL(response.url);
  if (!SPOTIFY_HOSTS.has(finalUrl.hostname.toLowerCase())) {
    throw new Error("Short Spotify link did not redirect to open.spotify.com.");
  }
  return finalUrl.toString();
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
  if (!SPOTIFY_HOSTS.has(parsed.hostname.toLowerCase())) return null;

  // Matches both /track/<id> and locale-prefixed paths like /intl-id/track/<id>.
  const parts = parsed.pathname.split("/").filter(Boolean);
  const typeIndex = parts.findIndex((p) => p === "track" || p === "album" || p === "playlist");
  if (typeIndex === -1 || !parts[typeIndex + 1]) return null;

  const type = parts[typeIndex].toLowerCase();
  const id = parts[typeIndex + 1];
  if (!SPOTIFY_ID_RE.test(id)) return null;

  return { type, id };
}

async function getAccessToken() {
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
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    throw new Error(`Spotify API authentication failed (HTTP ${response.status}).`);
  }

  const data = await response.json();
  const expiresInMs = Math.max(60, Number(data.expires_in) || 3600) * 1000;
  tokenCache = {
    accessToken: data.access_token,
    expiresAt: now + expiresInMs - 60_000,
  };
  return tokenCache.accessToken;
}

async function spotifyFetchJson(path) {
  const token = await getAccessToken();
  const url = path.startsWith("http") ? path : `${SPOTIFY_API_BASE}${path}`;
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(12_000),
  });

  if (response.status === 404) {
    throw new Error("Spotify track, album, or playlist was not found or is private.");
  }
  if (!response.ok) {
    throw new Error(`Spotify API returned an error (HTTP ${response.status}).`);
  }
  return response.json();
}

function normalizeSpotifyTrack(item, requestedBy) {
  if (!item || !item.name || item.is_local) return null;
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

export async function resolveSpotify(rawInput, requestedBy, maxTracks = config.maxQueueSize) {
  const expanded = await resolveShortSpotifyUrl(rawInput.trim());
  const resource = parseSpotifyResource(expanded);
  if (!resource) {
    throw new Error("Unsupported Spotify link. Use a track, album, or playlist link.");
  }

  const limit = Math.max(1, Math.min(maxTracks, config.maxQueueSize));

  if (resource.type === "track") {
    const data = await spotifyFetchJson(`/tracks/${resource.id}`);
    const track = normalizeSpotifyTrack(data, requestedBy);
    if (!track) throw new Error("Spotify track metadata is invalid or local-only.");
    return { label: track.title, tracks: [track] };
  }

  if (resource.type === "album") {
    const data = await spotifyFetchJson(`/albums/${resource.id}`);
    const tracks = [];
    const albumThumb = data.images?.[0]?.url ?? null;
    for (const item of data.tracks?.items ?? []) {
      if (tracks.length >= limit) break;
      const track = normalizeSpotifyTrack(item, requestedBy);
      if (track) {
        track.thumbnail = track.thumbnail ?? albumThumb;
        tracks.push(track);
      }
    }
    if (tracks.length === 0) throw new Error("This Spotify album is empty.");
    return { label: data.name ?? "Spotify Album", tracks };
  }

  // Follow playlist pagination until the queue limit is reached.
  const data = await spotifyFetchJson(`/playlists/${resource.id}?fields=name,tracks(items(track(name,duration_ms,external_urls,artists(name),album(images))),next)`);
  const tracks = [];
  let nextUrl = data.tracks?.next ?? null;
  for (const entry of data.tracks?.items ?? []) {
    if (tracks.length >= limit) break;
    const track = normalizeSpotifyTrack(entry?.track, requestedBy);
    if (track) tracks.push(track);
  }

  while (nextUrl && tracks.length < limit) {
    try {
      const nextParsed = new URL(nextUrl);
      if (nextParsed.protocol !== "https:" || nextParsed.hostname !== "api.spotify.com") break;
    } catch {
      break;
    }
    const page = await spotifyFetchJson(nextUrl);
    for (const entry of page.items ?? []) {
      if (tracks.length >= limit) break;
      const track = normalizeSpotifyTrack(entry?.track, requestedBy);
      if (track) tracks.push(track);
    }
    nextUrl = page.next ?? null;
  }

  if (tracks.length === 0) {
    throw new Error("This Spotify playlist is empty or has no playable tracks.");
  }
  return { label: data.name ?? "Spotify Playlist", tracks };
}