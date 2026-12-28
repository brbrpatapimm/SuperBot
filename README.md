# SuperBot

Bot musik Discord ringan berbasis **Node.js (`discord.js` v14 + `@discordjs/voice` dengan DAVE)**, **`yt-dlp`**, **`FFmpeg`**, dan **Spotify Web API**. Tanpa server Lavalink sehingga hemat RAM dan cocok untuk hosting gratis.

## Fitur

- `/play <query>`: cari judul lagu, putar link/playlist YouTube, atau baca track/album/playlist Spotify (metadata Spotify dicocokkan ke audio YouTube secara lazy saat akan diputar).
- `/pause`, `/resume`, `/skip`, `/stop`: kendali pemutaran dan pembersihan antrean.
- `/queue`, `/nowplaying`: lihat antrean dan lagu aktif.
- `/volume <1-150>`, `/loop <off|track|queue>`, `/shuffle`: atur volume, mode ulang, dan acak antrean.
- Otomatis keluar saat ruang suara kosong atau antrean selesai (`IDLE_DISCONNECT_MS`).
- Endpoint health check opsional aktif otomatis jika environment `PORT` disetel oleh platform hosting.

## Persiapan Kunci (Wajib Aman)

1. **Discord Developer Portal** (`https://discord.com/developers/applications`):
   - Buat aplikasi baru -> salin **Application ID** ke `DISCORD_CLIENT_ID`.
   - Menu **Bot** -> Reset/salin token ke `DISCORD_TOKEN`.
   - Menu **OAuth2 -> URL Generator**: centang `bot` dan `applications.commands`, izin bot minimal: `View Channels`, `Send Messages`, `Embed Links`, `Connect`, `Speak`. Undang bot ke server.
2. **Spotify Developer Dashboard** (`https://developer.spotify.com/dashboard`, opsional untuk link Spotify):
   - Buat aplikasi -> salin **Client ID** ke `SPOTIFY_CLIENT_ID` dan **Client Secret** ke `SPOTIFY_CLIENT_SECRET`.

Jangan pernah memasukkan file `.env` ke GitHub (sudah diblokir oleh `.gitignore`).

## Menjalankan Lokal (Pengembangan)

```powershell
Copy-Item .env.example .env
# Edit .env lalu isi DISCORD_TOKEN dan DISCORD_CLIENT_ID
npm install
npm run register
npm start
```

Catatan lokal Windows: pastikan `yt-dlp` terpasang (mis. `winget install yt-dlp.yt-dlp`). `FFmpeg` akan memakai `ffmpeg` sistem jika ada, atau fallback ke `ffmpeg-static`.

## Deploy Online Gratis

### 1. Railway Free (tanpa kartu, paling cepat)
- Hubungkan repo GitHub `brbrpatapimm/SuperBot` ke proyek Railway baru; `Dockerfile` akan terdeteksi otomatis.
- Isi environment variables (`DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, opsional `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET`, `DISCORD_GUILD_ID`).
- Jalankan `npm run register` satu kali dari PC lokal (atau lewat shell/one-off command) untuk mendaftarkan slash commands.
- Catatan: paket Free memberi kredit `$5/bulan` dan berhenti jika kredit habis sebelum siklus berikutnya.

### 2. Oracle Cloud Always Free (paling lega untuk 24/7)
- Buat VM Ubuntu ARM (Ampere A1 Always Free) lalu pasang Docker.
- Clone repo, buat `.env`, lalu build & jalankan container:

```bash
docker build -t superbot .
docker run -d --name superbot --restart unless-stopped --env-file .env superbot
docker exec superbot npm run register
```

### 3. Panel Bot Gratis (Wispbyte / Bot-Hosting)
- Deploy dari repo GitHub, pastikan runtime Node.js 20+, `yt-dlp`, dan `ffmpeg` tersedia (atau gunakan `ffmpeg-static`).
- Isi environment variables di panel dan jalankan `npm run register` sekali.