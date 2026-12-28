FROM node:24-bookworm-slim

ENV NODE_ENV=production

# Install ffmpeg for audio transcoding, plus python3 and curl to download yt-dlp
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    python3 \
    ca-certificates \
    curl \
    && curl -fSL --retry 3 https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
    && chmod a+rx /usr/local/bin/yt-dlp \
    && apt-get purge -y curl \
    && apt-get autoremove -y \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --include=optional
RUN node --input-type=module -e "import '@discordjs/voice'" && yt-dlp --version && ffmpeg -version

COPY src ./src
COPY assets ./assets

# Run as a non-root user
RUN useradd -m -u 1001 botuser && mkdir -p /app/data && chown -R botuser:botuser /app
USER botuser

CMD ["node", "src/index.js"]