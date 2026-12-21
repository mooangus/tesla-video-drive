# Tesla Video Drive

Stream live video in your Tesla while driving — bypassing the Drive Mode browser restriction.

A diagnostic **probe** to map Tesla browser capabilities, a fully-functional **Twitch live stream client**, and a **YouTube browser** that plays any YouTube video through the same pipeline — using only what the embedded Chromium provides.

**Disclaimer**: Watching video while driving is **dangerous and illegal** in most jurisdictions. This project is purely a technical research exercise to explore the limits of Tesla's Drive Mode browser restrictions. Do not use it while operating a vehicle. The author assumes no responsibility for misuse.

---

## Background

The Tesla browser runs on **QtWebEngine** (embedded Chromium). It is accessible in both Park and Drive modes — but with restrictions:

- `<video>` elements are **paused** immediately in Drive (last frame frozen, audio continues)
- `getUserMedia` returns an error (microphone blocked at compile time)
- Certain Chromium APIs are limited or missing

This project demonstrates how to work around these limitations using only what the browser provides.

## Architecture

```
                     ┌──────────────────────┐
                     │    Tesla Browser      │
                     │  (QtWebEngine)        │
                     │                       │
                     │  ┌─────────────────┐  │
                     │  │  JSMpeg (WebGL)  │  │
                     │  │  render → canvas │  │
                     │  └────────┬────────┘  │
                     │           │           │
                     │  ┌────────┴────────┐  │
                     │  │  <audio> MP3    │  │
                     │  └────────┬────────┘  │
                     └───────────┼───────────┘
                                 │ WSS / HTTP
                                 │
                    ┌────────────┴────────────┐
                    │    Node.js (Express)     │
                    │                         │
                    │  ┌───────────────────┐  │
                    │  │ yt-dlp → Twitch   │  │
                    │  │ ffmpeg → MPEG1-TS │──┼──→ WSS
                    │  │ ffmpeg → MP3 audio│──┼──→ HTTP
                    │  └───────────────────┘  │
                    └─────────────────────────┘
```

Pages:

| URL | Description |
|-----|-------------|
| `/probe/` | Browser capability diagnostic — tests APIs, codecs, WebGL, mic |
| `/twitch-client/` | Full Twitch client — JSMpeg 30fps, OAuth, audio sync |
| `/youtube/` | YouTube browser & player — browse popular videos by category, search, play via JSMpeg |

## Requirements

- Node.js 18+
- ffmpeg (with libmp3lame and mpeg1video support)
- [yt-dlp](https://github.com/yt-dlp/yt-dlp) (install via `pip install yt-dlp`)

## Installation

### 1. System dependencies

The server requires **ffmpeg** and **yt-dlp** on your system:

```bash
# Debian/Ubuntu
sudo apt install ffmpeg
pip install yt-dlp

# macOS
brew install ffmpeg yt-dlp

# Windows (scoop)
scoop install ffmpeg yt-dlp
# or download manually: https://ffmpeg.org / https://github.com/yt-dlp/yt-dlp
```

Verify both are available:
```bash
ffmpeg -version | head -1
yt-dlp --version
```

### 2. Node dependencies

```bash
git clone https://github.com/madpowah/tesla-video-drive.git
cd tesla-video-drive
npm install
cp .env.example .env
```

Edit `.env` with your Twitch app credentials (see [Configuration](#configuration)).

### 3. Start

```bash
npm start
```

The server starts on `http://localhost:8742`.

### Docker

Prebuilt multi-arch images (`linux/amd64`, `linux/arm64`) are published to GitHub Container Registry by the [`Publish Docker image`](.github/workflows/docker-publish.yml) workflow on every push to `main` (and on `v*` tags).

#### Docker Compose (recommended)

Copy `.env.example` to `.env` if you want Twitch or YouTube Data API credentials (it is optional — the file is ignored if absent), then:

```bash
docker compose up -d
```

The [`docker-compose.yml`](docker-compose.yml) pulls `ghcr.io/mooangus/tesla-video-drive:latest`, maps host port `8742` (override with `TVD_PORT=8080`), stores probe reports in the `tesla-reports` named volume, and restarts unless stopped. The image can be overridden with `TVD_IMAGE` (e.g. `TVD_IMAGE=tesla-video-drive:latest` to run a local build).

```bash
docker compose pull && docker compose up -d   # update to the latest image
docker compose logs -f                        # follow logs
docker compose down                           # stop and remove the container (volume is kept)
```

#### Docker run

```bash
docker run -d --name tesla-video-drive -p 8742:8742 \
  --env-file .env \
  -v tesla-reports:/app/probe-reports \
  ghcr.io/mooangus/tesla-video-drive:latest
```

Images are tagged `latest`, `sha-<commit>` and, for releases, the git tag. You can also build locally — the `Dockerfile` bundles Node, ffmpeg and yt-dlp (with the YouTube challenge-solver cache pre-seeded):

```bash
docker build --platform linux/arm64 -t tesla-video-drive:latest .
docker run -d --name tesla-video-drive -p 8742:8742 \
  --env-file .env \
  -v tesla-reports:/app/probe-reports \
  tesla-video-drive:latest
```

Use a named volume (not a bind mount) for `/app/probe-reports` — the container runs as the unprivileged `node` user. If you want a YouTube Data API key, add `YOUTUBE_API_KEY=...` to `.env` (or pass `-e YOUTUBE_API_KEY=...`).

### Apache reverse proxy (optional)

If you want HTTPS (required for WebSocket on Tesla):

```
ProxyPass / http://127.0.0.1:8742/
RewriteCond %{HTTP:Upgrade} =websocket [NC]
RewriteCond %{HTTP:Connection} =upgrade [NC]
RewriteRule /(.*) ws://127.0.0.1:8742/$1 [P,L]
ProxyTimeout 300
```

## Configuration

| Variable | Description |
|----------|-------------|
| `PORT` | Server port (default: 8742) |
| `HOST` | Bind address (default: `0.0.0.0` in Docker, `127.0.0.1` when run directly) |
| `TWITCH_CLIENT_ID` | Twitch app client ID |
| `TWITCH_CLIENT_SECRET` | Twitch app client secret |
| `TWITCH_REDIRECT_URI` | OAuth redirect URI (default: `http://localhost:8742/api/twitch/callback`) |
| `YT_DLP` | yt-dlp binary path (default: `yt-dlp`) |
| `YOUTUBE_API_KEY` | Optional YouTube Data API v3 key — enables real **Trending** and faster/cleaner search. Without it the YouTube browser works keyless via yt-dlp |
| `YOUTUBE_REGION` | Region code for the YouTube Data API (default: `US`, only used with `YOUTUBE_API_KEY`) |

### Setting up Twitch OAuth

1. Go to [dev.twitch.tv/console/apps](https://dev.twitch.tv/console/apps)
2. Click **Register Your Application**
3. Name: anything (e.g. "Tesla Browser")
4. OAuth Redirect URL: `http://YOUR_SERVER:8742/api/twitch/callback`
5. Category: **Application Integration**
6. Copy **Client ID** and **Client Secret** into `.env`

## API Endpoints

### Probe

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/probe-report` | Receive browser diagnostic data (JSON body) |

### Twitch

| Method | Endpoint | Description |
|--------|----------|-------------|
| `WS` | `/ws/mpeg1?channel=X&quality=720` | MPEG1-TS video stream via WebSocket |
| `GET` | `/api/live-audio?channel=X` | MP3 audio stream |
| `GET` | `/api/twitch/live?channel=X` | Check if channel is live |
| `GET` | `/api/twitch/status?channel=X` | Channel title and viewer count |
| `GET` | `/api/twitch/login` | OAuth login redirect |
| `GET` | `/api/twitch/callback` | OAuth callback |
| `GET` | `/api/twitch/follows?token=X` | Fetch followed channels |

### YouTube

| Method | Endpoint | Description |
|--------|----------|-------------|
| `WS` | `/ws/mpeg1?video=ID&quality=720` | MPEG1-TS video stream via WebSocket for a YouTube video (text frames carry JSON `status` / `error` messages) |
| `GET` | `/api/live-audio?video=ID` | MP3 audio stream for a YouTube video |
| `GET` | `/api/youtube/catalog?category=music&offset=0&limit=24` | Popular videos this week in a category (`category` optional, defaults to `music`); returns `{source, category, categories, total, offset, items, hasMore}` |
| `GET` | `/api/youtube/search?q=QUERY` | Search YouTube |
| `GET` | `/api/youtube/video?id=ID` | Video metadata (title, channel, duration, views) |

### Quality presets

`?quality=360|480|720|1080` maps to ffmpeg scale `640:360|854:480|1280:720|1920:1080`.

For YouTube, `source` in catalog responses is `"api"` when `YOUTUBE_API_KEY` is set and `"yt-dlp"` in keyless mode. Playback goes through the same `yt-dlp → ffmpeg` pipe for both Twitch and YouTube: `yt-dlp -o -` streams the selected format to stdout and ffmpeg transcodes it (the direct googlevideo URLs from `yt-dlp -g` are rejected by ffmpeg with HTTP 403). The server first tries a fast yt-dlp resolve (~1.5s, no JS runtime) and automatically retries with the Node-based JS challenge solver for videos that need it.

## How it works

### Probe (`/probe/`)

A standalone diagnostic page that systematically tests the Tesla browser's capabilities:

- User-Agent, Chromium/WebKit version
- WebSocket, WebGL, Canvas 2D, createImageBitmap
- MediaSource Extensions, VideoDecoder (WebCodecs)
- WebAssembly, ServiceWorker, AudioContext
- H.264, H.265, VP8, VP9 codec support
- Microphone access (getUserMedia)
- Auto-submits a report to the server via `sendBeacon`

### Twitch Client (`/twitch-client/`)

Uses a two-pipe architecture to bypass the `<video>` restriction:

**Video**: `yt-dlp` resolves the Twitch stream URL → `ffmpeg` encodes to MPEG1-TS → WebSocket binary → **JSMpeg** (pure JS + WebGL decoder) → canvas at 30fps

**Audio**: Separate HTTP stream → `ffmpeg` encodes to low-bitrate MP3 → native `<audio>` element (Tesla doesn't block audio). A fast peak limiter keeps hot source audio below full scale to reduce crackle/clipping during MP3 encoding/playback.

The video waits for audio to start playing before launching, then compensates for the audio endpoint's ~5s buffer delay by seeking forward.

### YouTube Browser (`/youtube/`)

The same two-pipe pipeline, driven by yt-dlp:

- **Layout (YouTube-style dark UI)**: masthead with search bar (recent-search suggestions), left guide with Home + Explore categories and icons on wide screens (hamburger collapses it to an icon rail), an off-canvas drawer on narrow screens, rounded category chips, 16:9 thumbnail cards with channel avatars on a borderless grid, and loading skeletons while fetching. Search results render as horizontal rows like YouTube search.
- **Browse**: category chips / sidebar (Music, Gaming, News, Tech, …) load "popular this week" videos; the search box queries anything. Thumbnails come from `i.ytimg.com`, click a card to play. The catalog scroll position is restored when you come back from a video.
- **Watch page**: `#v=<id>` deep-linkable. The player has a YouTube-style control bar (back, restart, elapsed/total time with progress bar, audio −0.5s/+0.5s, mute + volume, quality gear, fullscreen). Below it: title, channel avatar/name, views + duration, action pills (**Like** stored locally, **Share** copies the deep link, **Open on YouTube**), an info box with stream status, and an **Up next** column of other videos from the current list that you can click to switch to.
- **Play**: `yt-dlp` pipes the H.264 video-only stream into ffmpeg → MPEG1-TS → WebSocket → JSMpeg canvas; a second `yt-dlp` fetches the audio-only stream → ffmpeg → MP3 over `/api/live-audio?video=...` → native `<audio>`.
- **Audio sync**: the page continuously compares `audio.currentTime` with JSMpeg's decoded video clock (`player.currentTime`) and keeps them aligned:
  - Audio is not paced (`-re` removed) so it usually starts a little before the first video frame; on the first decoded frame it is rewound to the video position.
  - If audio starts *later* than the video (slow audio resolve, or autoplay blocked until you tap **Tap to enable sound**), it is advanced to the video position, or fast-forwarded in steps to the edge of the buffered range until it catches up.
  - During playback, drift over 0.3 s is corrected (at most every 3 s, only while the video is actually advancing).
  - Measured in headless Chrome: drift stays around ±0.05 s over 40 s of playback. There is no content-based lip-sync (no audio/video correlation), so a small constant offset of a frame or two is possible.
  - Fine-tune by ear with the ±0.5 s **Audio** buttons (within the buffered range); doing so pauses automatic sync until **Restart** or the next video.
- **Quality**: 360p / 480p / 720p / 1080p selector (saved in `localStorage` as `yt_quality`).

With no `YOUTUBE_API_KEY`, the catalog uses yt-dlp on YouTube search results filtered to "this week" and limited to 3 hours; Trending is only available with an API key (yt-dlp cannot scrape the Trending feed). The default catalog is pre-warmed at server startup; other categories take ~10 seconds on first load and are cached in memory. Each category loads up to 48 entries — the first page shows 24 and **Show more** reveals the rest.

### Why MPEG1?

MPEG1 with inter-frame compression (P-frames) is ~5x more efficient than sending full JPEG/WebP frames:

| Metric | JPEG frames | MPEG1 + JSMpeg |
|--------|:-----------:|:--------------:|
| FPS | 25 | **30** |
| Bandwidth | ~1.4 Mbps | **~0.8 Mbps** |
| Inter-frame compression | No | Yes |
| GPU acceleration | No | WebGL |

### Key bypass insight

The `<video>` element is hooked by Tesla's system — they call `video.pause()` at the OS level, and `drawImage(video, canvas)` produces a black frame when the source is paused. The solution: **never use `<video>`**. Send individual frames (or MPEG1 transport stream) over WebSocket, decode client-side, and render on a `<canvas>`.

## Probe results (Tesla Chromium)

| API | Status |
|-----|:------:|
| WebSocket | Available |
| Canvas 2D | Available |
| WebGL | Available |
| createImageBitmap | Available |
| MediaSource (MSE) | Limited codecs |
| WebCodecs | Not available |
| WebRTC | Not available |
| getUserMedia | Blocked (compile-time) |
| WebAssembly | Available |

## Known limitations

- **Microphone**: `getUserMedia` is blocked at the Chromium compilation level. Not bypassable from JavaScript.
- **Audio latency**: ~5s delay between video and audio (separate HTTP endpoint buffering)
- **No native controls**: Volume, playback, and sync must be controlled via the custom UI
- **ffmpeg dependency**: The server requires ffmpeg on the path with mpeg1video and libmp3lame support
- **YouTube**: playback starts from the beginning of the video (no arbitrary seek), live streams are not supported, and the keyless catalog can only show popular *searches* (not the Trending feed). Some videos still need yt-dlp's JS challenge solver, adding a few seconds to startup. Audio fine-tuning is limited to the buffered range.

## License

MIT
