# syntax=docker/dockerfile:1

# Pin base images by manifest-list digest for reproducible multi-arch builds.
FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e

# OCI metadata (links the GHCR package to its source repository)
LABEL org.opencontainers.image.source="https://github.com/mooangus/tesla-video-drive" \
      org.opencontainers.image.title="tesla-video-drive" \
      org.opencontainers.image.description="Probe, Twitch live-stream client and YouTube browser/player for the Tesla browser."

# ffmpeg  -> H.264/H.265 video + AAC audio transcoding to MPEG-TS (static build)
# tini    -> PID 1 init so `docker stop` reaches Node
# python3 -> isolated venv for yt-dlp
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        python3 \
        python3-venv \
        tini \
    && rm -rf /var/lib/apt/lists/*

COPY --from=mwader/static-ffmpeg:7.1@sha256:a8090df5f5608daef387e1b2e93b98aaacb4d92153ad904e7d715c725724fca4 /ffmpeg /usr/local/bin/
COPY --from=mwader/static-ffmpeg:7.1@sha256:a8090df5f5608daef387e1b2e93b98aaacb4d92153ad904e7d715c725724fca4 /ffprobe /usr/local/bin/

# yt-dlp pinned in its own venv, exposed on PATH. Bump the version explicitly
# when updating (the YouTube extractor changes frequently).
RUN python3 -m venv /opt/yt-dlp \
    && /opt/yt-dlp/bin/pip install --no-cache-dir 'yt-dlp==2026.12.12' \
    && ln -s /opt/yt-dlp/bin/yt-dlp /usr/local/bin/yt-dlp

WORKDIR /app

ARG GIT_COMMIT=unknown
ENV TVD_GIT_COMMIT=${GIT_COMMIT}

# Install dependencies from the lockfile for reproducible builds
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
    && npm cache clean --force

COPY --chown=node:node server ./server
COPY --chown=node:node public ./public

# Probe reports and the optional YouTube OAuth token store are written at runtime
RUN mkdir -p /app/probe-reports /app/data && chown node:node /app/probe-reports /app/data

# Pre-seed yt-dlp's YouTube challenge-solver cache (normally downloaded from
# GitHub on first use) so the container works at runtime without that fetch.
USER node
RUN yt-dlp --js-runtimes node --remote-components ejs:github --skip-download --no-warnings \
      --print "%(id)s" "https://www.youtube.com/watch?v=jNQXAC9IVRw" >/dev/null 2>&1 || true

ENV NODE_ENV=production \
    PORT=8742 \
    HOST=0.0.0.0 \
    # Single SQLite database for all per-user state (app login sessions,
    # YouTube/Twitch OAuth tokens, IPTV settings/M3U playlists, Stremio
    # add-ons/backups, page settings). Created with mode 0600.
    DATABASE_PATH=/app/data/tesla-video-drive.sqlite \
    # Legacy JSON store paths are only read once for a one-time migration
    # on first boot; after that everything lives in the SQLite DB above.
    AUTH_SESSIONS_STORE=/app/data/auth-sessions.json \
    YOUTUBE_OAUTH_STORE=/app/data/youtube-oauth.json \
    STREMIO_ADDONS_STORE=/app/data/stremio-addons.json \
    IPTV_SETTINGS_STORE=/app/data/iptv-settings.json \
    IPTV_M3U_STORE=/app/data/iptv-m3u.json

EXPOSE 8742

USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8742) + '/').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server/server.js"]
