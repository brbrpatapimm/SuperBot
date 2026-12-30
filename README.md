# SuperBot

SuperBot plays YouTube audio and Spotify track, album, or playlist links inside Discord voice channels without a separate Lavalink server. It runs on Node.js with `yt-dlp` and FFmpeg.

## Quick Start

You need Node.js 24 or newer, `yt-dlp`, and FFmpeg. The bot supports both system FFmpeg and the optional `ffmpeg-static` package.

```sh
git clone https://github.com/brbrpatapimm/SuperBot.git
cd SuperBot
cp .env.example .env
npm ci --include=optional
npm run register
npm start
```

Before running the last two commands, add `DISCORD_TOKEN` and `DISCORD_CLIENT_ID` to `.env`. On Windows PowerShell, copy the template with `Copy-Item .env.example .env`.

## Discord and Spotify Setup

1. Open the Discord Developer Portal (`https://discord.com/developers/applications`), create an app, and copy the Application ID into `DISCORD_CLIENT_ID`.
2. In the **Bot** tab, copy or reset the token into `DISCORD_TOKEN`.
3. In **OAuth2 -> URL Generator**, select `bot` and `applications.commands`, grant `View Channels`, `Send Messages`, `Embed Links`, `Connect`, and `Speak`, then invite the bot to your server.
4. Optional for Spotify links: create an app in the Spotify Developer Dashboard (`https://developer.spotify.com/dashboard`) and set `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET` in `.env`.

`.gitignore` excludes `.env` so tokens are not committed.

## Commands

- `/play <query>`: search YouTube by title, play a YouTube video or playlist URL, or load a Spotify track, album, or playlist link (`open.spotify.com`, `spotify.link`, `spoti.fi`, or `spotify:` URI).
- `/pause` and `/resume`: pause or resume the current track.
- `/skip`: advance past the current track.
- `/afk` joins your voice channel without starting music. It stays connected even after `/stop` or when everyone leaves. Repeat `/afk` to keep it on. Use `/afk enabled:false` to turn it off and disconnect if idle. Turning it off during playback keeps the queue intact.
- `/stop` stops playback and clears the queue. It also disconnects unless AFK is on.
- `/queue [page]`: show the current track and up to 10 upcoming tracks per page, plus current volume and loop mode.
- `/nowplaying`: show details for the current track.
- `/volume <level>`: set playback volume from `1` to `150` using logarithmic scaling.
- `/loop <mode>`: repeat `off`, `track`, or `queue`.
- `/shuffle`: shuffle the queued tracks.

## Configuration

All variables are listed in `.env.example`:

- `DISCORD_TOKEN` (required): bot token from Discord.
- `DISCORD_CLIENT_ID` (required for `npm run register`): Discord application ID.
- `DISCORD_GUILD_ID` (optional): register slash commands immediately in one server instead of globally.
- `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET` (optional): required only for Spotify links and URIs.
- `YT_DLP_PATH` (default `yt-dlp`): custom path to the `yt-dlp` binary.
- `FFMPEG_PATH` (optional): custom path to FFmpeg. If unset, the bot checks `ffmpeg-static` and then `ffmpeg` in `PATH`.
- `MAX_QUEUE_SIZE` (default `100`, range `1` to `500`): maximum queued tracks per server.
- `DEFAULT_VOLUME` (default `50`, range `1` to `150`): starting volume percentage.
- `PORT` (optional, range `0` to `65535`): when set above `0`, starts an HTTP server on `0.0.0.0` serving `/` and `/health` with JSON status (`200` when ready, `503` while starting).

- `MAX_SEARCHES` (default `3`) limits concurrent yt-dlp searches.
- `MAX_STREAMS` (default `4`) limits simultaneous audio pipelines.
- `MAX_AUDIO_STARTS` (default `2`) limits pipelines starting up until their initial buffer is ready. The effective limit never exceeds `MAX_STREAMS`.
- `CPU_HIGH_PERCENT` defaults to `25` percent of one logical CPU. `CPU_AVERAGE_PERCENT` defaults to `10` over a rolling minute, starting after 30 seconds of samples. Either threshold or CPU throttling defers speculative next-track preparation for six seconds after the last high sample. Explicit playback and queue transitions continue. These settings are local scheduling thresholds and do not enforce a CPU cap.

### CPU diagnostics

Filter the console for `[perf] cpu`. Samples run every two seconds. A log appears on a change of at least 10 percentage points, high CPU, recovery below 80% of the threshold, or after 30 seconds of sustained pressure. `previous`, `total`, `delta` and `ms` describe the change and measurement window. `throttled` counts periods when Linux enforced a CPU quota.

`trend` reports the elapsed-time weighted CPU average (`avg`), sample peak (`peak`), milliseconds at or above the high threshold (`highMs`), and averages for Node and observed jobs (`avgNode`, `avgByJob`). `windowMs` covers up to 60 seconds and resets when measurement scope changes. The monitor also logs average threshold crossings and periodic summaries during activity.

`scope=cgroup` measures the quota-limited cgroup v2 container. `scope=tracked` estimates Node plus observed child processes on Linux x64 and arm64. `scope=node` covers only Node. Compare `node` with `byJob` for FFmpeg copy, encoding, PCM, extractor and yt-dlp CPU percentages. Processes that exit between samples may be missing from `byJob`. `activity` records concurrent work and audio symptoms such as `late-frame` and `empty-frame`. These labels alone cannot establish causality.

### Audio and storage settings

- `YTDLP_WORKER` (default `1`) starts one reusable Python helper on demand for the managed Linux `data/bin/yt-dlp` zip application. Playback requests share up to 18 seconds of helper startup time, with 6 seconds for lookup. Other requests can use the CLI during a busy lookup. Set to `0` to save RAM. Signed URLs stay in memory for up to 10 minutes with an expiry margin, or 90 seconds without an expiry.
- At 100% volume without seeking or inline volume, the yt-dlp pipe inspects up to 4 KiB for stereo 48 kHz Opus before starting FFmpeg. The `[pipeline]` log reports `audio=copy`, `audio=encode` or `audio=pcm`. Unknown headers use encoding.
- `PREWARM_AUDIO` defaults to `0` for URL-only preparation. Set to `1` to allow a second audio pipeline near the end of a track.
- `INNERTUBE_DIRECT` (default `0`) enables direct InnerTube audio when set to `1`. Leave it off on hosts that return HTTP 403 for those streams. Metadata lookup still uses InnerTube.
- `INLINE_VOLUME` (default `0`) enables immediate volume changes with `1`. This uses PCM and software encoding, so check CPU usage before enabling it on a shared host. At `0`, changes apply on the next track and compatible direct stereo Opus streams can bypass encoding at 100% volume without seeking.
- `QUEUE_DB` (default `data/superbot.sqlite`) must be writable and persistent.
- `DATABASE_URL` selects PostgreSQL instead of SQLite. Use a dedicated database with TLS and certificate verification. The bot creates `superbot_sessions` on first use.

Playback logs separate `kind=request`, `kind=recovery`, `kind=transition` and `kind=resume`. Stage times use the start of that operation. A `Lead` suffix means the stage completed before the transition. `firstAudio` measures FFmpeg output and `playing` records the Discord player state. Neither measures when a listener hears audio.

The `[perf] playback` summary covers the last 200 attempts per category since startup. It reports p95 for successful starts, with failed starts counted separately. `ack` measures the initial Discord response. Player metrics begin counting attempts when the player receives a track, so they exclude metadata and voice failures before enqueue. Skips and cancellations before playback are excluded. A successful start does not imply uninterrupted playback.

## Session recovery

After joining, SuperBot stays connected when the last listener leaves, the queue ends, or the final track is skipped. Playback continues in an empty room. Five consecutive failures clear the queue and leave voice connected. The next `/play` in that room reuses the connection. To switch rooms, turn off AFK with `/afk enabled:false` and use `/stop` if music is still queued. Discord can still remove the bot, and a shutdown or restart ends idle connections. The old `IDLE_DISCONNECT_MS` setting is ignored.

Run one instance per database. Queue changes are saved per server and progress is checkpointed every 15 seconds. After a restart the bot only rejoins a channel with a human listener and voice permissions. AFK ends on bot restart or removal from voice. Music saved during AFK requires a manual `/resume` after restart. Paused sessions stay paused. Use `/resume` in the original channel to recover a waiting session, or `/stop` to delete it. Seeking through a pipe may take time for long tracks. Live streams return to the live edge.

Members with **Manage Server** can run `/stop` on a disconnected saved session even from another channel. Use the SQLite backup API or stop the bot before copying its data directory. For PostgreSQL use `pg_dump` and test restores in a separate database.

With `PORT` disabled, background audio checks are off. With `PORT` enabled, the bot checks audio tools at startup and revisits them every five minutes when idle. Unchanged binaries at absolute paths can reuse a successful check for 30 minutes. `/health/live` reports process availability. `/health/ready` also checks Discord readiness, the latest FFmpeg and yt-dlp probes, and storage errors. Run `npm run register` after deploying the new code to register `/afk` and update the command descriptions.

## Deploy with Docker

The `Dockerfile` builds on `node:24-bookworm-slim` with system `ffmpeg`, `python3`, and the latest `yt-dlp` binary downloaded during image build. It includes optional npm packages so `@snazzah/davey` native voice bindings are installed, and runs as non-root user `botuser`.

```sh
docker build -t superbot .
docker run -d --name superbot --restart unless-stopped --env-file .env -v superbot-data:/app/data superbot
docker exec superbot npm run register
```

On platforms that detect Dockerfiles automatically (such as Railway), set the environment variables in the dashboard and run `npm run register` once. On panel hosts like Wispbyte or Bot-Hosting, make sure Node.js 24+, `yt-dlp`, and FFmpeg (or `ffmpeg-static`) are available.

## Verification

Run syntax checks across all files in `src/` with:

```sh
npm run check
npm test
```

The FFmpeg test uses synthetic silence and skips if the binary is unavailable. Set `SUPERBOT_TEST_DATABASE_URL` to an isolated test database for the PostgreSQL integration test. CI provides both services.

## Limitations

- Audio never streams from Spotify directly. SuperBot reads metadata via the Spotify Web API and searches YouTube right before each track plays.
- YouTube frequently rate-limits or blocks cloud hosting IPs, and YouTube changes require updating `yt-dlp`.
- Playback uses Discord end-to-end voice encryption (DAVE) via `@discordjs/voice` (`^0.19.2`) and `@snazzah/davey` (`^0.2.1`); live Discord voice streaming is not verified by `npm run check`.
- Free hosting tiers carry usage limits (for example, Railway Free stops when its monthly credit runs out, and free panels often require periodic logins or renewals).
