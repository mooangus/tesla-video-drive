# Tesla Video Drive

Stream live video in your Tesla while driving — bypassing the Drive Mode browser restriction.

A diagnostic **probe** to map Tesla browser capabilities, a fully-functional **Twitch live stream client**, a **YouTube browser**, an **IPTV client**, and a **Stremio add-on client** that all play through the same canvas/WebCodecs pipeline — using only what the embedded Chromium provides.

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
                     ┌────────────────────────┐
                     │     Tesla Browser      │
                     │   (QtWebEngine)        │
                     │                        │
                     │  ┌──────────────────┐  │
                     │  │ TVDMedia         │  │
                     │  │ WebCodecs player │  │
                     │  │ H.264/H.265 →canvas │
                     │  │ AAC → WebAudio   │  │
                     │  └────────┬─────────┘  │
                     └───────────┼────────────┘
                                 │ one WSS stream
                                 │ (MPEG-TS: video + audio)
                    ┌────────────┴────────────┐
                    │    Node.js (Express)    │
                    │                         │
                    │  ┌───────────────────┐  │
                    │  │ yt-dlp → source   │  │
                    │  │ ffmpeg → H.264/   │──┼──→ WSS
                    │  │  H.265-TS + AAC   │  │
                    │  └───────────────────┘  │
                    └─────────────────────────┘
```

Pages:

| URL | Description |
|-----|-------------|
| `/probe/` | Browser capability diagnostic — tests APIs, codecs, WebGL, mic |
| `/twitch-client/` | Full Twitch client — browse live/games, search, follows, saved channels, single-stream WebCodecs canvas video + audio, queue |
| `/youtube/` | YouTube browser & player — browse popular videos by category, search, play through the shared WebCodecs canvas player |
| `/iptv/` | Xtream-compatible IPTV (with iptv-org fallback) — Live TV, Movies, Series, EPG, favorites and recent history through the shared canvas player |
| `/stremio/` | Stremio add-on client — Cinemeta and user-configured add-ons for catalogs, metadata, episodes and streams; direct HTTP(S)/HLS sources play through the shared canvas player |

## Requirements

- Node.js 18+
- ffmpeg and ffprobe (with libx264, libx265 and aac support plus the `zscale`, `tonemap` and `lut3d` filters for HDR/Dolby Vision conversion)
- [yt-dlp](https://github.com/yt-dlp/yt-dlp) (install via `pip install yt-dlp`)

## Installation

### 1. System dependencies

The server requires **ffmpeg** (with **ffprobe**) and **yt-dlp** on your system:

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

Verify they are available:
```bash
ffmpeg -version | head -1
ffprobe -version | head -1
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

Copy `.env.example` to `.env` and add any Twitch/Google OAuth, YouTube API, or Stremio add-on settings you use. Keep `.env` private and never commit it; Compose loads it as an optional environment file. IPTV provider settings are managed in the web app (**IPTV → IPTV settings**).

```bash
docker compose up -d
```

The [`docker-compose.yml`](docker-compose.yml) pulls `ghcr.io/mooangus/tesla-video-drive:latest` and also has a `build:` section for building the local `Dockerfile` on demand. It maps host port `8742` (override with `TVD_PORT=8080`, bind address with `TVD_BIND=127.0.0.1`), stores probe reports in the `tesla-reports` named volume, stores YouTube OAuth tokens, user-added Stremio add-ons and in-app IPTV settings in the `tesla-oauth` named volume, and restarts unless stopped. The image tag can be overridden with `TVD_IMAGE`.

```bash
docker compose pull && docker compose up -d   # use the latest published image
docker compose up -d --build                  # or build the local Dockerfile and start
docker compose logs -f                        # follow logs
docker compose down                           # stop and remove the container (volumes are kept)
```

#### Docker run

```bash
docker run -d --name tesla-video-drive -p 8742:8742 \
  --env-file .env \
  -v tesla-reports:/app/probe-reports \
  -v tesla-oauth:/app/data \
  ghcr.io/mooangus/tesla-video-drive:latest
```

Images are tagged `latest`, `sha-<commit>` and, for releases, the git tag. You can also build locally — the `Dockerfile` bundles Node, ffmpeg and yt-dlp (with the YouTube challenge-solver cache pre-seeded):

```bash
docker build --platform linux/arm64 -t tesla-video-drive:latest .
docker run -d --name tesla-video-drive -p 8742:8742 \
  --env-file .env \
  -v tesla-reports:/app/probe-reports \
  -v tesla-oauth:/app/data \
  tesla-video-drive:latest
```

Use named volumes (not bind mounts) for `/app/probe-reports` and `/app/data` — the container runs as the unprivileged `node` user. The `/app/data` volume holds `youtube-oauth.json` (the optional YouTube account token store) and `stremio-addons.json` (the user-added Stremio add-on list); in Docker, `YOUTUBE_OAUTH_STORE` defaults to `/app/data/youtube-oauth.json` and `STREMIO_ADDONS_STORE` defaults to `/app/data/stremio-addons.json`. If you want a YouTube Data API key, add `YOUTUBE_API_KEY=...` to `.env` (or pass `-e YOUTUBE_API_KEY=...`).

### Apache reverse proxy (optional)

If you want HTTPS (required for WebSocket on Tesla):

```
ProxyPreserveHost On
ProxyPass / http://127.0.0.1:8742/
RewriteCond %{HTTP:Upgrade} =websocket [NC]
RewriteCond %{HTTP:Connection} =upgrade [NC]
RewriteRule /(.*) ws://127.0.0.1:8742/$1 [P,L]
ProxyTimeout 300
```

If your proxy cannot preserve the original `Host` header, forward it with `X-Forwarded-Host`/`Forwarded` or list your public origin in `ALLOWED_ORIGINS` (e.g. `ALLOWED_ORIGINS=https://tesla.moo.pics`) so WebSocket upgrades pass the same-origin check.

## Configuration

| Variable | Description |
|----------|-------------|
| `PORT` | Server port (default: 8742) |
| `HOST` | Bind address (default: `0.0.0.0` in Docker, `127.0.0.1` when run directly) |
| `TWITCH_CLIENT_ID` | Twitch app client ID |
| `TWITCH_CLIENT_SECRET` | Twitch app client secret |
| `TWITCH_REDIRECT_URI` | OAuth redirect URI (default: `http://localhost:8742/api/twitch/callback`) |
| `GOOGLE_CLIENT_ID` | Optional Google OAuth Web client ID — enables YouTube account sign-in (subscriptions, playlists, liked videos) and Google account login for the app |
| `GOOGLE_CLIENT_SECRET` | Google OAuth Web client secret (server-side only); also keys app login session validation unless `AUTH_SESSION_SECRET` is set |
| `YOUTUBE_REDIRECT_URI` | Google OAuth redirect URI (default: `http://localhost:8742/api/youtube/callback`; must match the Google Cloud client exactly). Also used by app login |
| `TRAKT_CLIENT_ID` | Optional Trakt API application client ID ([trakt.tv/oauth/applications](https://trakt.tv/oauth/applications)). Enables Trakt PKCE sign-in, watch history/progress badges and scrobbling in IPTV Movies/Series and Stremio Movies/Series |
| `TRAKT_CLIENT_SECRET` | Optional Trakt application client secret (not needed for PKCE sign-in; only included in device-token/refresh/revoke requests when set) |
| `TRAKT_REDIRECT_URI` | Optional public callback URL for Trakt PKCE sign-in, e.g. `https://your-host/api/trakt/callback`. Defaults to the request origin + `/api/trakt/callback`; must exactly match a Redirect URI configured in the Trakt app. Plain `http://` is accepted only for loopback development hosts |
| `GOOGLE_ALLOWED_EMAILS` | Comma/space-separated Google accounts allowed to sign in to the app (e.g. `you@gmail.com,partner@gmail.com`), or `*` to allow any verified Google account. Enables Google login when `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` are also set |
| `GOOGLE_ALLOWED_DOMAINS` | Optional comma/space-separated email domains allowed to sign in (e.g. `example.com`). Alias: `GOOGLE_ALLOWED_DOMAIN` |
| `AUTH_SESSION_SECRET` | Optional secret used to validate Google app login sessions. Defaults to `GOOGLE_CLIENT_SECRET`; changing it invalidates existing Google app sessions |
| `AUTH_SESSION_DAYS` | How long an app login session lasts on a device, in days (default `90`, 1–3650). Sessions renew automatically while in use and can be revoked at any time |
| `DATABASE_PATH` | Path to the SQLite database holding all per-user state (app login sessions, YouTube/Twitch/Trakt OAuth tokens, IPTV settings/M3U playlists, Stremio add-ons/backups and page settings). Default `./data/tesla-video-drive.sqlite` (Docker: `/app/data/tesla-video-drive.sqlite`), mode `0600`. Set this to a persistent volume so users' logins and settings survive restarts |
| `AUTH_SESSIONS_STORE` | Legacy JSON store for revocable app login sessions. Read once on first boot to migrate existing sessions into the SQLite database, then ignored |
| `YOUTUBE_OAUTH_STORE` | Legacy JSON store for YouTube OAuth tokens. Read once on first boot to migrate existing tokens into the per-user SQLite database, then ignored |
| `YOUTUBE_FEED_CHANNELS` | Max subscribed channels checked for the latest-uploads feed, 1–200 (default: `50`) |
| `YT_DLP` | yt-dlp binary path (default: `yt-dlp`) |
| `YOUTUBE_API_KEY` | Optional YouTube Data API v3 key — enables **Trending**, ranked **Top live** results and faster/cleaner search. Without it, live results and playback use yt-dlp |
| `YOUTUBE_REGION` | Region code for the YouTube Data API (default: `US`, only used with `YOUTUBE_API_KEY`) |
| `IPTV_SETTINGS_STORE` | Legacy JSON store for in-app IPTV provider settings. Read once on first boot to migrate existing settings into the per-user SQLite database, then ignored. Managed from **IPTV → IPTV settings** in the web app |
| `IPTV_BASE_URL` | Legacy one-time seed for the Xtream-compatible provider base URL, e.g. `https://provider.example:8080`. Migrated into the app settings store on first boot and ignored afterwards |
| `IPTV_STREAM_BASE_URL` | Legacy one-time seed for a separate Xtream stream/CDN base URL; defaults to the provider URL |
| `IPTV_USERNAME` / `IPTV_PASSWORD` | Legacy one-time seed for Xtream account credentials; stored server-side and never returned to the browser |
| `IPTV_EPG_URL_TEMPLATE` | Legacy one-time seed for the public XMLTV fallback used when a provider's EPG API returns no data for a channel that carries an `epg_channel_id`. `"{cc}"` is replaced with the channel's country code (uk, us, ca, …). Defaults to `https://iptv-epg.org/files/epg-{cc}.xml.gz`; guides are streamed, parsed in memory and cached for 6 hours |
| `IPTV_PUBLIC_PLAYLIST_URL` | Legacy one-time seed for the free public channel list used when no provider is configured or the subscription has expired. Defaults to `https://iptv-org.github.io/iptv/index.m3u`; it is fetched and parsed server-side, filtered (HTTP(S) only, private/loopback hosts dropped) and cached for 6 hours |
| `STREMIO_DEFAULT_ADDON` | Built-in Stremio catalog/metadata add-on manifest URL (default: `https://v3-cinemeta.strem.io/manifest.json`). Set to `off`/`none` to disable the built-in add-on |
| `STREMIO_ADDONS` | Optional comma/space-separated list of extra Stremio add-on manifest URLs configured by the server operator. Add-on URLs stay server-side; the browser only receives opaque keys and normalized data |
| `STREMIO_ADDONS_STORE` | Persistent JSON store for add-ons added in the `/stremio/` UI (default: `./stremio-addons.json`, mode `0600`; Docker: `/app/data/stremio-addons.json`, git-ignored) |
| `STREMIO_MAX_ADDONS` | Max user-added Stremio add-ons from the UI, 1–100 (default: `20`) |
| `STREMIO_ALLOW_PRIVATE_HOSTS` | Set to `1`/`true` only on a trusted network to allow add-ons/streams on localhost or private LAN hosts. Default off — public HTTP(S) hosts only |
| `AUTH_TOKEN` | Optional shared secret that protects every page, API and WebSocket. When set, sign in at `/auth` (or open `/?auth=TOKEN` once) to receive a long-lived, revocable session cookie. Can be combined with Google login. Strongly recommended for any non-localhost deployment |
| `ALLOWED_ORIGINS` | Optional comma-separated extra browser origins allowed to open WebSocket streams (e.g. `https://tesla.moo.pics`). Only needed when a reverse proxy rewrites the `Host` header and does not forward `X-Forwarded-Host`/`Forwarded` and the browser does not send `Sec-Fetch-Site: same-origin` |
| `TRUST_PROXY` | Express `trust proxy` is enabled so the server sees the client address behind a reverse proxy; the proxy must set `X-Forwarded-For` (already the case for the bundled Docker/Caddy setup) |
| `MAX_STREAMS` | Max concurrent transcode pipelines (shared Twitch/IP-TV jobs and YouTube streams). Default `8` |
| `PROBE_REPORTS_DIR` | Directory for probe reports (default: `./probe-reports`, i.e. `/app/probe-reports` in Docker) |
| `PROBE_REPORT_MAX_FILES` | Max saved probe reports retained (oldest pruned first). Default `200` |

### Hardening notes

- Responses carry `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, a restrictive Content-Security-Policy and (over HTTPS) HSTS; `X-Powered-By` is disabled.
- Built-in per-IP limits: API requests 600/min, probe reports 30/min, `/auth` POSTs and `/auth/google` starts 20 per 15 min, WebSocket upgrades 120/min. Without `TRUST_PROXY=1` (only for a trusted reverse proxy that sets `X-Forwarded-For`) clients behind a proxy share its address; the limits are intentionally generous for normal use.
- App login sessions are server-side and revocable (SQLite database, mode `0600`, only SHA-256 hashes of random cookie secrets stored; max 100 sessions). The default lifetime is 90 days with sliding renewal while in use. Logout, the hub **Sessions** panel, allowlist removal and `AUTH_TOKEN`/`AUTH_SESSION_SECRET` changes revoke access server-side; deleting the database and restarting revokes everything. The browser never receives session hashes or secrets in API responses.
- WebSocket upgrades with an `Origin` header must be same-origin with `Host` (or `X-Forwarded-Host`/`Forwarded`, an entry in `ALLOWED_ORIGINS`, or carry `Sec-Fetch-Site: same-origin` when a proxy rewrites `Host`); non-browser clients that omit `Origin` are allowed. This prevents cross-site WebSocket hijacking.
- FFmpeg inputs are restricted to `http,https,tcp,tls,crypto` protocols so upstream playlists cannot reference local files. ffmpeg/yt-dlp error messages shown to the browser have URLs (which may include signed tokens or IPTV credentials) redacted.
- Stremio add-on manifests, catalogs and stream URLs are fetched and validated server-side. Add-on URLs and direct stream URLs/headers never reach the browser; streams are identified by opaque, expiring tokens. Outbound add-on and stream URLs must be HTTP(S) without embedded credentials, and localhost/private/link-local/metadata-style hosts are blocked unless `STREMIO_ALLOW_PRIVATE_HOSTS=1` is explicitly set. Redirects are re-validated at every hop. Add-on `externalUrl` links are surfaced for opening in a separate browser tab, not proxied or played by this server. Torrent `infoHash` streams are listed as unavailable unless a debrid/proxy add-on returns a direct URL; peer-to-peer streaming is not implemented.
- Probe reports are accepted only from authenticated clients when `AUTH_TOKEN` is set, rate-limited, capped at 256 KB and pruned to `PROBE_REPORT_MAX_FILES` (default 200). Still keep `AUTH_TOKEN` set whenever the port is reachable beyond localhost and prefer binding `127.0.0.1` (`TVD_BIND=127.0.0.1` in Compose) when a reverse proxy/tunnel is in front.
- Docker builds pin the Node base image, static ffmpeg image and yt-dlp version; bump the `yt-dlp==...` pin in the `Dockerfile` when YouTube extraction changes.

### Access control (`AUTH_TOKEN` and Google login)

By default the server trusts everyone who can reach it. To require a login, configure either `AUTH_TOKEN`, Google login, or both. The same branded sign-in page (`/auth`) is shown for every protected page and API.

**Google account login**

1. Reuse the Google OAuth Web client from [Setting up Google OAuth](#setting-up-google-oauth-youtube-account) (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `YOUTUBE_REDIRECT_URI`). No extra redirect URI is needed — app login uses the existing `…/api/youtube/callback` URI with only the `openid email profile` scopes, and never requests YouTube access.
2. Add the accounts that may sign in to `.env`:
   ```bash
   GOOGLE_ALLOWED_EMAILS=you@gmail.com,partner@gmail.com
   # or allow an entire Workspace domain:
   GOOGLE_ALLOWED_DOMAINS=yourcompany.com
   # or, to allow any verified Google account:
   # GOOGLE_ALLOWED_EMAILS=*
   ```
3. Restart. Visiting any page now redirects to `/auth`, which shows **Continue with Google**. After Google approval the server checks that the email is verified and allowlisted, then creates a server-side login session and sets an `HttpOnly`, `SameSite=Strict` session cookie (`tvd_auth_session`, 90 days by default via `AUTH_SESSION_DAYS`, `Secure` over HTTPS). The cookie contains an opaque random secret; only its SHA-256 hash is stored in `auth-sessions.json` (mode `0600`, `/app/data/auth-sessions.json` in Docker).
4. Sessions are long-lived and renew automatically while in use. **Sessions** in the hub header lists every active device (browser, account, IP, last active, expiry) and lets you revoke one device, **Revoke other sessions**, or **Sign out everywhere**. Revocation takes effect on the next request. **Sign out** (`/auth/logout`) revokes the current session on the server and clears the cookie, so replaying an old cookie fails; **Sign out everywhere** revokes all sessions through the authenticated sessions API. Removing an account or domain from the allowlist also invalidates its sessions on the next request, and changing `AUTH_SESSION_SECRET` invalidates all Google sessions. To revoke every session without signing in (for example after losing a device), delete `auth-sessions.json` and restart the server.

Google login is enabled only when both the Google client credentials **and** an allowlist (`GOOGLE_ALLOWED_EMAILS` or `GOOGLE_ALLOWED_DOMAINS`) are configured; otherwise `/auth/google` returns to the sign-in page with a setup hint, so a misconfigured server never opens itself up.

**Access token**

- Set `AUTH_TOKEN` in `.env` (or pass `-e AUTH_TOKEN=...`) to also enable the token form on `/auth`; the submitted token is exchanged for the same long-lived, revocable `HttpOnly`, `SameSite=Strict` session cookie (marked `Secure` over HTTPS). Changing `AUTH_TOKEN` invalidates existing token sessions.
- With the token form shown, **Scan QR code** on the `/auth` page lets you type the token on a phone instead: the screen generates a QR, the phone opens the pairing link, submits the token there, and the screen polls with its private secret to auto-fill the token form and sign in. The value crosses the network only once (phone → server → screen poll response) and is never stored on the server.
- Opening `https://your-server/?auth=TOKEN` once creates a session cookie and redirects to the same URL with the token removed, so you can bookmark a one-click link on the Tesla browser.
- APIs return `401 {"error":"Unauthorized"}` without a valid session cookie, `X-Auth-Token` header or `?auth=TOKEN`; WebSocket upgrades are rejected with `401` unless the session cookie or `?auth=TOKEN` is present. Google sessions also authenticate WebSocket upgrades via the same-origin cookie.
- WebSocket clients on the Tesla browser send the same-origin cookie automatically, so playback keeps working with no URL changes.
- The hub header shows the signed-in account (or **Access token**) with **Sessions** and **Sign out** links when login is enabled.

### Stream security notes

- `?url=` on `/ws/stream` (direct stream passthrough) is restricted to the streaming CDN allowlist (`twitch.tv`, `ttvnw.net`, `youtube.com`, `googlevideo.com`, `ytimg.com`) on standard ports; `file://`, localhost/private IPs, arbitrary hosts and URLs with credentials are rejected. Resolved yt-dlp URLs are checked against the same allowlist before ffmpeg sees them.
- yt-dlp/ffmpeg are always launched with argument arrays (no shell interpolation), and channel names are sanitized to `[A-Za-z0-9_]`.
- Twitch and Google sign-in can be completed on a phone: the TV/browser shows a locally generated QR code, the phone completes the provider's normal OAuth flow, and the original screen polls with a separate random secret to receive its `HttpOnly` session cookie. The QR contains only a short-lived pairing ID; it never contains provider tokens or the screen's polling secret. Mobile pairing expires after 10 minutes. With `AUTH_TOKEN` enabled, only the high-entropy pairing page/authorization and a matching server-issued OAuth callback are reachable without the app cookie; creating a pairing and polling for the resulting session remain protected by separate credentials.
- The Twitch OAuth access token is kept in an `HttpOnly` cookie set by the callback; it is not placed in redirect URLs, `localStorage`, or any page-readable location. `/api/twitch/follows`, `/api/twitch/following`, and `/api/twitch/account` read it from the cookie (or an `Authorization: Bearer` header). `/api/twitch/logout` clears it. Standard OAuth CSRF `state` and the post-login local redirect target are bound to short-lived `HttpOnly` cookies and validated on callback. App-only Helix calls (top streams, games, search, live status) use a server-side client-credentials token that is cached in memory and never sent to the browser.
- YouTube account tokens (access + refresh) are stored **server-side** in `youtube-oauth.json` with mode `0600`, keyed by the SHA-256 of an opaque `HttpOnly`, `SameSite=Strict` session cookie (`tvd_yt_session`, 30 days, `Secure` over HTTPS). Tokens are never sent to the browser or placed in `localStorage`; the same-device OAuth path binds CSRF state to a short-lived `HttpOnly` cookie, while the QR path validates against a short-lived server-side state record. Redirect targets are restricted to local paths. Access tokens are refreshed automatically; a revoked/expired refresh token deletes the session. `/api/youtube/logout` removes the stored session and clears the cookie. Set `YOUTUBE_OAUTH_STORE` to a private path/volume and restrict filesystem access on the host.
- Probe reports accept only JSON objects up to 256 KB, are written with random suffixes, are rate-limited, pruned to 200 files by default, and the response no longer leaks the server-side file path.
- IPTV provider credentials are embedded in ffmpeg's input URL argument, so they are visible in the container/host process list (`ps`) to local users. Run the service on a trusted host or restrict process visibility if that matters; credentials are never sent to the browser or included in API responses/errors.

### Setting up Twitch OAuth

1. Go to [dev.twitch.tv/console/apps](https://dev.twitch.tv/console/apps)
2. Click **Register Your Application**
3. Name: anything (e.g. "Tesla Browser")
4. OAuth Redirect URL: `http://YOUR_SERVER:8742/api/twitch/callback`
5. Category: **Application Integration**
6. Copy **Client ID** and **Client Secret** into `.env` (`TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`)

In `/twitch-client/`, **Sign in with Twitch** opens a QR code that can be scanned with a phone; after approval, the screen signs in and imports your follows. The QR flow uses Twitch's standard authorization-code OAuth endpoint—Twitch does not provide a separate device-code login for this app. You can also choose **Continue on this device**.

Setting both values enables the Twitch Helix-backed views in `/twitch-client/`: **Live now**, **Browse games**, **Search**, live status on **Saved channels**, and your **Following** list after signing in with Twitch. The app token used for public data is obtained with the client-credentials flow and cached in memory; reading your own follows additionally asks for the read-only `user:read:follows` scope. Without these values the legacy yt-dlp live/status fallbacks still work and saved channels can still be played, but directory/search/follows views are unavailable.

### Setting up Google OAuth (YouTube account)

This optional integration lets you sign in with Google to browse your own **subscriptions** (latest uploads feed), **playlists** and **liked videos** inside `/youtube/`. It uses the official YouTube Data API v3 with the read-only scope `https://www.googleapis.com/auth/youtube.readonly` — the app cannot modify your account.

#### 1. Create/select a Google Cloud project

1. Open the [Google Cloud Console](https://console.cloud.google.com/) and sign in with the Google account that owns the YouTube subscription/playlist data you want to browse.
2. At the top bar, click the project selector → **New Project** (or pick an existing project). Give it a name such as `Tesla Video Drive` and click **Create**.
3. Make sure the new project is selected.

#### 2. Enable the YouTube Data API v3

1. Go to **APIs & Services → Library** (or search "API Library" in the top search bar).
2. Search for **YouTube Data API v3**, open it, and click **Enable**.
3. Wait until it shows **Manage** (enabled). Billing is not required for normal personal use within the free daily quota (10,000 units/day by default).

#### 3. Configure the OAuth consent screen

The console labels move occasionally between **APIs & Services → OAuth consent screen** and **Google Auth Platform → Branding/Audience**.

1. Open the OAuth consent screen / Google Auth Platform setup.
2. Choose **External** user type (unless you have a Google Workspace organization and want **Internal**, which avoids the 7-day testing refresh-token expiry).
3. Fill in the required fields: **App name** (e.g. `Tesla Video Drive`), **User support email**, **Developer contact email**. Save and continue.
4. On **Scopes** / **Data access**, click **Add or remove scopes**, add `https://www.googleapis.com/auth/youtube.readonly` (you can paste it into the "Manually add scopes" box), and save.
5. On **Test users** (Audience), click **Add users** and add the Google account(s) that will sign in while the app is in **Testing** mode.
6. For long-lived sign-in, publish the app: on the **Audience** / **Publishing status** section click **Publish app** (or **Back to testing** to revert). While unpublished in **Testing**, Google expires refresh tokens after **7 days**, so you will need to sign in again weekly. Google may show an "unverified app" warning or require verification/sensitive-scope review before allowing external users beyond your test users; the app only requests read-only access.

#### 4. Create the OAuth client credentials

1. Go to **APIs & Services → Credentials → Create credentials → OAuth client ID**.
2. Application type: **Web application**.
3. Name: e.g. `Tesla Video Drive Web`.
4. Under **Authorized redirect URIs**, click **Add URI** and enter the exact redirect URI:
   - Local server: `http://localhost:8742/api/youtube/callback` (or the port/host you actually use).
   - If you open the app from another device/Tesla over LAN or a domain, add that exact URI too (e.g. `https://your-domain.example/api/youtube/callback`) and set `YOUTUBE_REDIRECT_URI` to it. Google requires **HTTPS** for non-localhost redirect URIs — terminate HTTPS with a reverse proxy such as Apache/Caddy/nginx.
   - The URI here must match `YOUTUBE_REDIRECT_URI` **character-for-character** (scheme, host, port, path, no trailing slash differences), otherwise Google returns `redirect_uri_mismatch`.
5. (Optional, not required for this server-side flow) **Authorized JavaScript origins** can be left empty or set to `http://localhost:8742`.
6. Click **Create** and copy the **Client ID** and **Client secret**.

#### 5. Put the credentials in `.env`

```dotenv
GOOGLE_CLIENT_ID=1234567890-abc.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=GOCSPX-your-secret
YOUTUBE_REDIRECT_URI=http://localhost:8742/api/youtube/callback
# Optional:
# YOUTUBE_OAUTH_STORE=./youtube-oauth.json
# YOUTUBE_FEED_CHANNELS=50
```

Restart the server (`npm start`, or `docker compose up -d` for Docker). In Docker the token store lives in the `tesla-oauth` volume, so sign-ins survive container restarts.

#### 6. Sign in and use it

1. Open `/youtube/` and find the **You** section at the top of the sidebar.
2. Click **Sign in with Google**. Scan the on-screen QR code with your phone camera, choose the Google account you added as a test user, and approve the read-only YouTube permission. The screen completes sign-in automatically; **Continue on this device** is available as an alternative.
3. You are redirected back to `/youtube/`; the sidebar shows your channel and **Subscriptions**, **Playlists**, **Liked videos** and **Sign out**.
4. **Subscriptions** loads the latest uploads across your subscribed channels (first `YOUTUBE_FEED_CHANNELS`, 2 recent videos each, cached in memory for 30 minutes). **Playlists** lists your playlists; click one to open its videos. **Liked videos** lists your liked videos. All of these play through the same player, queue, resume and seek pipeline as the rest of the app.
5. **Sign out** deletes the stored session on the server and clears the cookie. If a refresh token is revoked or expires, the next request clears the session and the page asks you to sign in again.

The setup page at `/api/youtube/login` repeats the configuration steps if `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` are missing.

#### Troubleshooting Google sign-in

| Symptom | Fix |
|---------|-----|
| `redirect_uri_mismatch` | The **Authorized redirect URI** in Google Cloud must exactly equal `YOUTUBE_REDIRECT_URI` including scheme/host/port/path. Localhost can use `http://`; other hosts need `https://`. |
| "Access blocked: This app's request is invalid" / app not verified | Add the Google account to **Test users** while in Testing, or publish the app. External unverified apps show a warning you can bypass via **Advanced → Go to app**. |
| You must sign in again every 7 days | The OAuth app is still in **Testing**; refresh tokens from Testing apps expire after 7 days. Publish the app (or use an Internal Workspace app) to keep long-lived sessions. |
| `403` quota exceeded in the UI | The YouTube Data API v3 default quota is 10,000 units/day per project. The subscriptions feed uses roughly one unit per subscription plus playlist/video lookups (up to ~100 units per refresh, cached 30 minutes); lower `YOUTUBE_FEED_CHANNELS` if needed or request more quota in Google Cloud. |
| API not enabled errors | Enable **YouTube Data API v3** for the same Google Cloud project that owns the OAuth client. |
| Works on desktop but not from Tesla | Use the same hostname/port to open the app as the redirect URI; non-localhost needs HTTPS via a reverse proxy, and any `AUTH_TOKEN` login must be completed on the device first. |

### Setting up Trakt (watch history and scrobbling)

Trakt is optional and works in the signed-in IPTV and Stremio clients. It shows what you have watched and paused on Movies/Series (badges, progress bars, watched episodes and **Resume** buttons), adds a **Continue watching** shelf, and scrobbles playback start/pause/stop back to Trakt.

1. Create an API application at [trakt.tv/oauth/applications](https://trakt.tv/oauth/applications) and add the Redirect URI `https://YOUR_SERVER/api/trakt/callback` (the exact path; for local development `http://localhost:8742/api/trakt/callback` is accepted by Trakt Development apps). Use `https://` for any public deployment.
2. Put `TRAKT_CLIENT_ID` in `.env` and restart the server. Sign-in uses **PKCE**, so no `TRAKT_CLIENT_SECRET` is required. If your server is behind a reverse proxy and the public origin differs from the request origin, set `TRAKT_REDIRECT_URI` to the same callback URL registered at Trakt.
3. Open `/iptv/` or `/stremio/` and click **Trakt** in the sidebar, then **Connect Trakt**. Scan the QR code or open the Trakt sign-in link, approve access, and keep the dialog open until it completes. The authorize URL uses a server-generated PKCE `S256` challenge and the one-time `code_verifier` stays server-side. A **Use TV code instead** fallback uses Trakt's device-code flow.
4. Once approved, the dialog shows your Trakt account and the page refreshes with your history and progress. **Disconnect** revokes both tokens at Trakt and deletes the local account.

Access and refresh tokens are stored server-side in the per-user SQLite database (mode `0600`) and are never sent to the browser. The PKCE callback is authenticated by its single-use server-side state, compares the stored redirect URI on refresh, and never includes `client_secret` in the authorization-code exchange. Refresh tokens are rotated automatically on expiry and the local account is removed if Trakt rejects the grant. Scrobbles stop saving below 1% progress and are marked watched above 80%; duplicate/rejected scrobbles are ignored gracefully. Trakt history is not included in shareable Stremio backups.

## Multi-user

Each person who signs in (Google account or `AUTH_TOKEN`) gets their own private storage in the SQLite database, so multiple people can share one server and one browser without seeing each other's data:

- **App login sessions** are per user. Each user's active sessions are listed in the hub **Sessions** panel; a user can only revoke their own sessions. Revoking a session invalidates its cookie on the next request.
- **Provider logins** (YouTube Google-account OAuth, Twitch OAuth, Trakt PKCE/device-code OAuth) are stored per user and never sent to the browser. Two people can be signed into different YouTube/Twitch/Trakt accounts at the same time.
- **Page settings** (codec, quality, volume, queues, recent/favorite lists) are per user per page, kept server-side and synced to each client. Changing settings as one user never affects another.
- **IPTV** provider settings and imported M3U playlists are per user. Provider credentials and stream URLs always stay server-side; playback uses opaque, user-bound tokens.
- **Stremio** add-on lists and encrypted backups/restores are per user.

The database file (`tesla-video-drive.sqlite`, mode `0600`) holds everything, so set `DATABASE_PATH` to a persistent volume (Docker: `/app/data/tesla-video-drive.sqlite`) to keep users' logins and settings across restarts. Legacy JSON stores (`auth-sessions.json`, `youtube-oauth.json`, `iptv-settings.json`, `iptv-m3u.json`, `stremio-addons.json`) are read once on first boot to migrate existing data into the per-user database, then ignored.

Because settings are keyed to the signed-in user, two people sharing a browser each see their own queues, codec preferences and provider accounts once they sign in — signing out clears the client-side cache for the next user.

## API Endpoints

### Probe

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET`/`POST` | `/auth` | Branded sign-in page (Google button and/or `AUTH_TOKEN` form) / token exchange |
| `GET` | `/auth/google?next=/local/path` | Starts Google account login (`openid email profile`); `next` is restricted to local paths |
| `GET`/`POST` | `/auth/logout` | Revokes the current app session, clears the cookie and returns to `/auth` |
| `GET` | `/api/auth/me` | Current app login state: `{loginRequired, googleLogin, method, session, user}` (never exposes tokens) |
| `GET` | `/api/auth/sessions` | List active revocable app sessions (current device first; includes browser, method, account, IP, timestamps; never returns secrets) |
| `DELETE` | `/api/auth/sessions/:id` | Revoke one session immediately (if it is the current session, the cookie is cleared too) |
| `DELETE` | `/api/auth/sessions[?others=1]` | Revoke all sessions (or all other sessions with `others=1`); revoking the current session clears the cookie |
| `POST` | `/api/probe-report` | Receive browser diagnostic data (JSON object body, max 256 KB; responds `{ok:true}`, never returns a file path) |

### Twitch

| Method | Endpoint | Description |
|--------|----------|-------------|
| `WS` | `/ws/stream?channel=X&quality=720[&codec=h264\|h265]` | Muxed MPEG-TS stream (H.264/H.265 video + AAC audio) via WebSocket (one shared ffmpeg per channel+quality+codec, fanned out to all viewers) |
| `GET` | `/api/twitch/live?channel=X` | Check if channel is live (Helix when configured, yt-dlp fallback) |
| `GET` | `/api/twitch/status?channel=X` | Channel live status, title and viewer count (Helix when configured, yt-dlp fallback) |
| `GET` | `/api/twitch/streams?channels=a,b,c` | Batch channel lookup with live status, title, game, viewers, avatars and thumbnails (`channel=` still accepted; max 100) |
| `GET` | `/api/twitch/top?first=24[&game_id=ID][&after=CURSOR]` | Top live streams overall or for a game (Helix) |
| `GET` | `/api/twitch/games?first=12` | Top Twitch games/categories for the Browse games list (Helix) |
| `GET` | `/api/twitch/search?q=QUERY` | Search Twitch channels (Helix) |
| `GET` | `/api/twitch/login?next=/local/path` | OAuth login redirect with CSRF state cookie; `next` is restricted to local paths |
| `GET` | `/api/twitch/callback` | OAuth callback (validates state, sets HttpOnly token cookie and redirects to the saved local `next`, default `/twitch-client/?login=success`) |
| `GET` | `/api/twitch/account` | Twitch login/config status and signed-in user profile (`{configured, loggedIn, user?}`) |
| `GET` | `/api/twitch/follows` | Fetch followed channel logins (cookie or `Authorization: Bearer` token) |
| `GET` | `/api/twitch/following` | Followed channels enriched with live status, title, game, viewers, avatar and thumbnail, sorted live-first |
| `POST` | `/api/twitch/logout` | Clear the Twitch token cookie |

### Mobile OAuth handoff (shared by YouTube and Twitch)

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/mobile-auth/start?provider=youtube\|twitch` | Authenticated screen creates a 10-minute pairing, returning a locally generated QR image and a private polling secret |
| `GET` | `/mobile-login/:id` | Phone landing page for the high-entropy QR pairing ID |
| `GET` | `/api/mobile-auth/:id/authorize` | Starts the provider OAuth flow on the phone; provider credentials return only to the server |
| `GET` | `/api/mobile-auth/status?id=ID` | Poll using `Authorization: Bearer <pollToken>`; on completion sets the provider's HttpOnly cookie on the original screen |
| `POST` | `/api/mobile-auth/cancel?id=ID` | Cancel a pairing using the same bearer polling secret |

### YouTube

| Method | Endpoint | Description |
|--------|----------|-------------|
| `WS` | `/ws/stream?video=ID&quality=720[&start=SECONDS][&live=1][&codec=h264\|h265]` | Muxed MPEG-TS stream (H.264/H.265 video + AAC audio) over WebSocket; use `live=1` for an active YouTube live broadcast (no VOD seeking) |
| `GET` | `/api/youtube/catalog?category=music&offset=0&limit=24` | Popular videos this week in a category, or `category=live` for top live channels; returns `{source, category, categories, total, offset, items, hasMore}` |
| `GET` | `/api/youtube/live/resolve?url=CHANNEL_LIVE_URL` | Resolve a YouTube channel `/live` link to its current live video; returns `404` if offline and `409` if scheduled but not yet live |
| `GET` | `/api/youtube/search?q=QUERY` | Search YouTube |
| `GET` | `/api/youtube/video?id=ID` | Video metadata (title, channel, duration, views) |

#### YouTube account (Google OAuth, read-only)

Requires `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` and a signed-in `tvd_yt_session` cookie. Tokens stay server-side; responses contain only public account/video metadata. Errors are `401` when not signed in or the session expired, `503` when OAuth is not configured, and `502` for upstream YouTube API failures.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/youtube/account` | `{configured, loggedIn, user?}` account status (refreshes an expired access token if needed) |
| `GET` | `/api/youtube/login` | Redirects to Google OAuth consent (`youtube.readonly`, `access_type=offline`, `prompt=consent`); shows setup instructions if unconfigured |
| `GET` | `/api/youtube/callback` | Validates OAuth state cookie, exchanges the code, stores tokens in `youtube-oauth.json`, sets the HttpOnly session cookie and redirects to `/youtube/?youtube_login=success` |
| `POST` | `/api/youtube/logout` | Deletes the stored session and clears the session cookie |
| `GET` | `/api/youtube/subscriptions` | Subscribed channels (`subscriptions.list`, supports `maxResults`, `pageToken`) |
| `GET` | `/api/youtube/subscriptions/videos` | Latest uploads across subscribed channels (`YOUTUBE_FEED_CHANNELS`, 2 latest per channel, cached 30 min) |
| `GET` | `/api/youtube/playlists` | The signed-in user's playlists (`playlists.list`, first 50) |
| `GET` | `/api/youtube/playlist?playlistId=ID` | Videos in one playlist (`playlistItems.list` + `videos.list`, first 50) |
| `GET` | `/api/youtube/liked` | Videos the user liked (`videos.list?myRating=like`, first 50) |

### IPTV (Xtream-compatible provider)

Configure the provider in the web app: open `/iptv/` and choose **IPTV settings** in the sidebar. Enter the provider URL, username, password, and (optionally) a separate stream/CDN base URL, the public channel playlist and the XMLTV fallback template. Settings are validated server-side (public HTTP(S) URLs only, no embedded credentials), saved in `iptv-settings.json` (mode `0600`, `/app/data/iptv-settings.json` in Docker) and applied immediately without a restart. The password is never sent back to the browser; leave it blank when updating other fields to keep the saved password. Legacy `IPTV_*` environment variables are migrated once into this store on first boot if it does not exist yet and are not read afterwards. The provider password and full playback URLs are not returned by the API; `/api/iptv/play` returns a short-lived opaque playback token used by the single muxed stream.

When no provider is configured — or the account check reports an expired subscription — the IPTV page automatically falls back to the free [iptv-org](https://iptv-org.github.io/) public channel list (Live TV only; Movies, Series and the guide need a provider). Channels are referenced by opaque ids, playback URLs are minted server-side into short-lived tokens, and playlist entries pointing at private networks or non-HTTP protocols are dropped. Some entries declare a required user agent / referrer; ffmpeg replays those headers for the stream to accept the request.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/iptv/settings` | Current in-app IPTV settings (provider URL, username, custom playlist/guide URLs, whether a password is saved); never returns the password |
| `PUT` | `/api/iptv/settings` | Save provider settings from `{"baseUrl":"https://...","username":"...","password":"...","streamBaseUrl":"","publicPlaylistUrl":"","epgUrlTemplate":""}`; validates public URLs/credentials, clears caches and takes effect immediately |
| `DELETE` | `/api/iptv/settings` | Remove the saved provider and custom URLs, reverting to free public channels (the empty store is kept so legacy env vars are not re-imported) |
| `GET` | `/api/iptv/account` | Provider connection status and account expiry/connections (never returns the password) |
| `GET` | `/api/iptv/categories?type=live\|vod\|series` | Categories/groups for Live TV, Movies or Series |
| `GET` | `/api/iptv/list?type=live\|vod\|series[&category_id=ID&q=TEXT&offset=0&limit=60]` | Paginated channel/movie/series catalog |
| `GET` | `/api/iptv/channel?type=live\|vod\|series&id=ID[&source=public]` | Resolve one channel/movie/series by opaque id for deep links (returns the normalized item only; never URLs or headers) |
| `GET` | `/api/iptv/series/ID` | Series seasons and episodes |
| `GET` | `/api/iptv/epg?stream_id=ID` | Short now/next program guide for a live channel |
| `POST` | `/api/iptv/play?type=live\|vod\|series&id=ID[&extension=EXT][&codec=h264\|h265]` | Create an opaque playback token; use it with `/ws/stream?iptv=TOKEN&quality=720` (audio is AAC) |
| `POST` | `/api/iptv/m3u` | Import an M3U playlist from `{"url":"https://.../list.m3u","name":"..."}`; downloaded with SSRF/redirect/size checks, parsed server-side and stored in `iptv-m3u.json` (0600). Up to 5 playlists / 10,000 channels; channel URLs are never returned |
| `GET` | `/api/iptv/m3u` | Imported playlists with channel counts and group names (never URLs) |
| `GET` | `/api/iptv/m3u/channels?playlist=ID[&group=...&q=...&offset=0&limit=60]` | Paginated channels of a playlist with the group list |
| `POST` | `/api/iptv/m3u/refresh` | Re-download and re-parse a playlist by id |
| `DELETE` | `/api/iptv/m3u?id=ID` | Remove an imported playlist |
| `POST` | `/api/iptv/m3u/play?id=CHANNEL[&codec=h264\|h265]` | Mint an opaque playback token for a playlist channel (same `/ws/stream?iptv=TOKEN` pipeline; declared `#EXTVLCOPT` user agents are replayed) |

### Phone remote, global search and Twitch chat

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/remote/` | Mobile page: pair with the 6-digit code or QR shown on the car screen, search every source and send results to the screen, plus pause/play/back/reload controls |
| `POST` | `/api/remote/channels` | The screen creates a 12-hour pairing channel; response includes a QR image, the 6-digit code and a screen-side polling secret |
| `POST` | `/api/remote/pair` | Phone pairs with `{"code":"123456"}`; receives a bearer token (rate-limited, lockout after 10 bad codes) |
| `GET` | `/api/remote/pending?id=&secret=&since=&path=` | Screen poll for queued commands; `path` reports what the screen is showing |
| `GET` | `/api/remote/state` | Phone check of the screen's current path and pairing expiry |
| `POST` | `/api/remote/command` | Phone sends `{"type":"open","path":"/youtube/#v=..."}` (same-origin paths only), `{"type":"control","cmd":"pause\|play\|reload\|back"}` or `{"type":"toast","text":"..."}` |
| `POST` | `/api/remote/disconnect` | Either side revokes the pairing immediately |
| `GET` | `/api/search?q=TEXT` | One search across YouTube, Twitch, IPTV (provider or free public channels) and Stremio add-ons; returns deep-link paths per result, per-source errors never fail the whole search |
| `GET` | `/api/top` | Top picks for the hub shelves: trending YouTube videos, top live Twitch streams, IPTV live channels (provider or public list) and popular Stremio movies/series. Same item shape and deep links as `/api/search`; per-source errors never fail the response |
| `GET` | `/api/twitch/chat?channel=LOGIN&after=SEQ` | Read-only Twitch chat relayed server-side from the public IRC WebSocket (anonymous `justinfan` join, 80-message ring buffer, idle connections closed after 5 minutes) |

The remote button (📱) in each client's header opens the pairing QR. The channel lives in `sessionStorage`, so it survives the phone navigating the screen between pages. Player pause/play control uses the most recently created WebCodecs player; pages without an active player fall back to navigation-only commands.

### Stremio (add-ons)

Cinemeta is configured by default for movie/series catalogs, metadata and episode lists. Add stream add-ons that return direct HTTP(S)/HLS URLs via `STREMIO_ADDONS` or the **Manage add-ons** panel in `/stremio/`. The panel can also import a remote plain-text add-on list: Enter a public HTTP(S) URL to a text file containing one manifest URL or `stremio://` install link per line (blank lines and `#` comments are ignored; comma/space-separated entries also work). The list file is fetched with the same SSRF/redirect/size protections as add-on manifests, each entry's manifest is validated, duplicates are skipped, and the user add-on limit is enforced. **Backup & restore** in the same panel uploads your user-added add-ons and browser settings (favorites, recent history, codec and volume) as an AES-256-GCM encrypted envelope to dpaste.com, returning a short `https://dpaste.com/ID#k=...` link (key held in the URL fragment) that expires after 365 days; pasting that link in **Restore backup** restores the add-ons and settings. Manifest URLs are stored server-side (the UI store is `stremio-addons.json`, mode `0600`); API responses expose only an opaque add-on key and normalized metadata/stream descriptions. Direct stream URLs stay server-side behind opaque tokens.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/stremio/addons` | Configured add-ons with status, resources, types and normalized catalogs (never manifest URLs) |
| `POST` | `/api/stremio/addons` | Validate and persist a user add-on URL (`{"url":"https://.../manifest.json"}` or `stremio://...`); fetches and validates the manifest first |
| `POST` | `/api/stremio/addons/import` | Fetch a plain-text add-on list from `{"url":"https://.../addons.txt"}`, validate manifests and persist valid new user add-ons. The list URL/entries are never returned; response summarizes `added`, `alreadyConfigured`, `invalid`, `failed`, `limitSkipped` and per-entry errors |
| `DELETE` | `/api/stremio/addons?key=KEY` | Remove a user-added add-on (built-ins cannot be removed) |
| `POST` | `/api/stremio/backup` | Encrypt user add-ons plus sanitized browser `settings` (`stremio_favorites`, `stremio_recent`, `stremio_format`, `stremio_vol`) and store at dpaste.com; if dpaste.com is unreachable it falls back to encrypted storage on this server. Returns a short link valid for 365 days with the decryption key in the URL fragment and a `storage` field (`dpaste`/`server`) |
| `GET` | `/api/stremio/backup/ID` | Serves a server-stored encrypted backup envelope by its 32-hex id (404 once expired/pruned) |
| `POST` | `/api/stremio/restore` | Decrypt a backup link from `{"url":"..."}` — dpaste.com links are fetched from dpaste; `/api/stremio/backup/ID#k=...` links (absolute or relative) are read from this server, or fetched with SSRF checks when created on another instance. Replaces user-added add-ons and returns sanitized settings for the browser to apply |
| `GET` | `/api/stremio/catalog?type=...&id=...[&addon=KEY&genre=...&search=...&skip=0]` | Normalized catalog page with `hasMore`/`nextSkip`; follows validated redirects and caches responses in memory |
| `GET` | `/api/stremio/search?q=TEXT` | Aggregate search across catalogs that support search (at least 2 characters) |
| `GET` | `/api/stremio/meta?type=...&id=...[&addon=KEY]` | Normalized metadata including episode list (`videos`), runtime seconds, cast/director and images |
| `GET` | `/api/stremio/streams?type=...&id=...` | Query stream add-ons; returns safe stream descriptions with `kind` (`direct`/`torrent`/`external`/`unavailable`), `playable` and an opaque selection token for direct sources |
| `POST` | `/api/stremio/play?stream=SELECTION_TOKEN[&codec=h264\|h265]` | Mint an opaque 8-hour playback token for a playable stream; use it with `/ws/stream?stremio=TOKEN&quality=720[&start=SECONDS][&codec=...]` |

Stremio `movie` and `series` sources are VOD (seekable with `start=SECONDS`); other Stremio types are treated as live and ignore `start`. User-Agent/Referer hints from `behaviorHints.proxyHeaders` are sanitized and replayed to ffmpeg when present. A stream with `externalUrl` (or a YouTube id) is shown as an **Open** link instead of canvas playback. Torrent `infoHash`/`magnet` streams are shown as unavailable with an explanation because this server does not implement BitTorrent.

### Trakt (watch history and scrobbling)

Trakt enrichment is attached to IPTV Movies/Series (`/api/iptv/list`, `/api/iptv/search`, `/api/iptv/channel`, `/api/iptv/series/ID`) and Stremio Movies/Series (`/api/stremio/catalog`, `/api/stremio/search`, `/api/stremio/meta`): matching items and episodes gain a normalized `trakt` object with IDs, watched state, progress, resume offset, runtime and next/last episode info. A 60-second per-user snapshot cache avoids repeated Trakt requests; scrobbles invalidate it.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/trakt/status` | Whether Trakt is configured and connected, plus the public account profile (never tokens) |
| `POST` | `/api/trakt/auth/start` | Start a PKCE login; returns an opaque flow state, Trakt authorize URL, redirect URI and QR data URL (the `code_verifier` stays server-side) |
| `GET` | `/api/trakt/auth/status?id=ID` | Poll a PKCE login: `pending`, `connected` or `failed` |
| `POST` | `/api/trakt/auth/cancel` | Cancel a pending PKCE login |
| `GET` | `/api/trakt/callback` | Trakt OAuth redirect target; validates single-use state, exchanges the code with the server-side verifier and stores tokens server-side |
| `POST` | `/api/trakt/device/start` | Start a device-code login fallback; returns an opaque flow id, user code, verification URL and QR data URL |
| `GET` | `/api/trakt/device/status?id=ID` | Poll a device login: `pending`, `connected`, `expired`, `denied` or `failed` |
| `POST` | `/api/trakt/device/cancel` | Cancel a pending device login |
| `POST` | `/api/trakt/disconnect` | Revoke tokens at Trakt and delete the local account |
| `GET` | `/api/trakt/continue?source=iptv\|stremio&type=movie\|vod\|series` | Continue-watching shelf built from Trakt watched/playback state, enriched with the relevant IPTV or Stremio metadata |
| `POST` | `/api/trakt/scrobble` | Scrobble playback (`action: start\|pause\|stop`, `progress: 0-100`, movie or episode identifiers); resolves missing Trakt IDs server-side and returns `skipped`/`duplicate` for no-op updates |

### Resume offsets, seeking, concurrency and shutdown

- `start=SECONDS` seeks both video and audio with ffmpeg `-ss SECONDS` before their inputs (HTTP range seek) in the same single-stream transcode. The WebSocket emits `{"type":"offset","offset":N}` when output begins.
- Direct stream URLs are resolved once per YouTube video (per quality for video) with `yt-dlp -g` and cached in memory for an hour. Playback and every seek/scrub then run ffmpeg directly against the cached CDN URL, so yt-dlp is not spawned again on each seek. If ffmpeg rejects a cached URL (expired/403), the server invalidates it, re-resolves once with the JS challenge solver, and retries from the same offset.
- Twitch channel streams are shared: all viewers of the same channel+quality receive chunks from a single `yt-dlp → ffmpeg` pipeline, which is killed when the last viewer disconnects. Direct-URL streams are shared the same way.
- `MAX_STREAMS` caps the total number of concurrent transcode jobs; extra requests get a WebSocket `error` frame. Slow WebSocket clients that fall far behind have chunks dropped rather than buffering unbounded data.
- Errors are reported cleanly and every child process is tracked: `SIGTERM`/`SIGINT` stops all jobs, kills helper processes, terminates WebSocket clients and closes the HTTP server (with a 3s forced-exit fallback). Control connections send `status`/`error` JSON frames; ffmpeg is spawned with `SIGKILL` cleanup.

### Quality presets

`?quality=360|480|720|1080` maps to ffmpeg scale `640:360|854:480|1280:720|1920:1080`.

For YouTube, `source` in catalog responses is `"api"` when `YOUTUBE_API_KEY` is set and `"yt-dlp"` in keyless mode. Video-only and audio-only direct CDN URLs are resolved with `yt-dlp -g` (fast attempt ~1–3 s, automatically retried with the Node-based JS challenge solver for videos that need it) and cached for an hour; one ffmpeg process reads both URLs and muxes H.264/H.265 video + AAC audio into one MPEG-TS. Twitch live streams still use `yt-dlp -g` per shared channel+quality job and pipe the resolved URL into one ffmpeg process that muxes both tracks.

## How it works

### Hub (`/`)

The landing page groups everything like an entertainment dashboard: a hero with direct entries into the clients, **Top right now** shelves loaded from `/api/top` with horizontal rails of trending YouTube videos, live Twitch streams, IPTV channels and popular Stremio titles (each card deep-links straight into the matching client, with posters for Stremio and 16:9 thumbnails elsewhere), a **Watch** card grid (YouTube, Twitch, IPTV & Live TV, Stremio), a three-step **From your phone to your Tesla** section explaining the phone remote, a **one-search-everything** box wired to `/api/search` (results deep-link straight into the matching client), a **Built for the cabin** shelf (charge break, M3U playlists, Twitch chat, HDR/Dolby Vision, privacy, encrypted backups) and a passenger/parked-only safety footer.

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

Uses one single-stream pipeline to bypass the `<video>` restriction:

**One stream, one player**: `yt-dlp` resolves the Twitch stream URL → `ffmpeg` encodes video to H.264/H.265 and audio to AAC in the **same MPEG-TS** → WebSocket binary → the **WebCodecs player** (`/shared/media-core.js`) decodes video to the `<canvas>` via `VideoDecoder` and AAC audio through `AudioDecoder` + WebAudio. Both tracks share one ffmpeg clock, so there is no separate audio request, no drift correction loop and no audio/video reconnection mismatch. The transcode is shared per channel+quality, so additional viewers join the existing pipeline instead of spawning another ffmpeg. Output video is limited to 23 fps.

Twitch's live HLS input is not throttled with ffmpeg `-re` and does not use HTTP reconnect loops; instead a server-side MPEG-TS pacer prebuffers about a second, releases each PES video/audio frame at its real-time PTS, and pauses ffmpeg when the queue runs too far ahead. That absorbs Twitch's 2-second segment bursts and stalls before they reach the player. Volume/mute control `player.volume`; if the browser blocks audio autoplay, a **Tap to enable sound** button resumes the `AudioContext`.

- **Layout**: Twitch-style dark UI with masthead, search box (recent searches in `tc_searches`), sidebar/guide with Live now, Saved channels, account, Browse games, and an off-canvas drawer on narrow screens; loading skeletons, channel avatar/thumbnail cards, and a **Recently watched** row (`tc_recent`).
- **Browse**: **Live now** loads top streams from Twitch Helix with pagination ("Show more"), **Browse games** chips and sidebar entries load the top live channels for a game, and **Search** queries Twitch channels with horizontal result rows. Without Twitch API credentials, the app explains what to configure and falls back to saved channels (legacy yt-dlp `/api/twitch/live` and `/api/twitch/status` still work).
- **Saved channels**: channels are still stored in `localStorage` under `tc` (compatible with the legacy client). Add a channel name or `twitch.tv/...` URL, remove saved channels from their cards, and refresh live status in a batch via `/api/twitch/streams`. Remove and refresh controls stay in the saved-channels toolbar.
- **Following / account**: the sidebar **You** section shows Twitch sign-in status. **Sign in with Twitch** displays a QR code for phone approval (with a continue-on-this-device option); the original screen signs in and imports your follows into saved channels on first login (deduplicated), then opens a **Following** view with live channels first, offline channels in a second section, and refresh. The account row shows your avatar/name and a **Sign out** action; login uses an HttpOnly cookie so the page never sees the access token.
- **Watch page**: `#c=<login>` deep-linkable. The player has back, restart, LIVE indicator, mute + volume, quality selector (360p/480p/720p/1080p, persisted as `tc_quality`), and fullscreen. Below it: stream title, channel avatar/name, game/viewers metadata, action pills (**Save channel**, **Queue**, **Share** copies the deep link, **Twitch** opens the channel on twitch.tv), a status line and a **Tap to enable sound** button when autoplay is blocked. Errors/offline channels show a message with **Retry** and **Browse** buttons.
- **Queue & Up next**: queue channels from any card or from the watch page (persisted as `tc_queue`, reorder ↑↓, remove ✕, tap to play), and see queue items followed by other channels from the current list/recent history under **Up next**, each with a + queue button. Live streams do not auto-advance.
- **Chat**: while watching, a read-only chat panel in the side column relays the channel's Twitch chat. The server joins as an anonymous `justinfan` over Twitch's public IRC WebSocket and the browser polls a small buffer — no embedded-player domains, no accounts, no message sending. Hide/show with the Chat toggle; it stops when playback stops and idle relays close after 5 minutes.
- **Audio/video sync**: both tracks are muxed in the same MPEG-TS and decoded by the client from one clock, so no manual sync or drift chasing is needed. Quality changes restart the single stream at the selected resolution using the shared per-channel+quality transcode.

### IPTV Client (`/iptv/`)

The Xtream client uses the same server-side FFmpeg → muxed MPEG-TS (H.264/H.265 video + AAC audio) over WebSocket → WebCodecs canvas/WebAudio flow. Configure the provider inside the app via **IPTV settings** in the sidebar; settings persist server-side in `iptv-settings.json` (mode 0600) and never expose the password to the browser. Use **Save & test** or **Test saved connection** to check the account, and **Remove provider** to fall back to free public channels and M3U playlists.

- **Live TV**: browse provider categories, use the global search across Live TV/Movies/Series, mark favorites, view recently watched items, and open a short now/next EPG for a channel when the provider supplies it. Categories come from Xtream's category APIs; if a live socket drops, the client reconnects the single stream with backoff so only one provider connection is opened. Live input keeps ffmpeg `-re`, and the shared output pacer smooths bursty provider segments into real-time PTS-paced PES frames. When the provider's EPG API (`get_short_epg`) returns no data for a channel that carries an `epg_channel_id`, the Program Guide falls back to a public XMLTV source (default `iptv-epg.org`, configurable via `IPTV_EPG_URL_TEMPLATE`): the country file is streamed, parsed for the requested channel ids, and cached in memory for 6 hours, so the guide fills in channels the provider does not cover.
- **Movies & Series**: browse VOD groups and movie entries; open series details and episodes, then play through the same single-stream WebCodecs canvas/audio player. IPTV VOD/series read ahead without `-re` and are paced by the same output pacer (with ffmpeg backpressure), avoiding network-stall jitter. Provider durations are normalized to seconds, so movies and episodes show a YouTube-style seek bar with scrub-to-seek (plus ±10 second skip buttons and play/pause); the player controls overlay the video like the YouTube section, including fullscreen.
- **Playback security**: the browser receives only an opaque, expiring playback token. The Xtream password and full stream URLs stay on the server. Configure an exact trusted stream base URL; do not broaden the general stream allowlist to arbitrary hosts.
- **IPTV settings**: the sidebar **IPTV settings** panel configures the Xtream provider URL, username, password, optional separate stream/CDN base URL, custom public channel playlist URL and XMLTV fallback guide template. Saving validates URLs (public HTTP(S) only, no embedded credentials, SSRF-safe), persists them on the server with mode 0600, clears cached catalogs/EPG/public channels, and immediately tests the connection. The saved password is never pre-filled or returned; leaving the password field blank keeps the current one. **Remove provider** clears the provider and custom URLs while keeping M3U playlists and free public channels.
- **My playlists (M3U)**: import public http(s) M3U playlists next to Xtream. The file is downloaded server-side with the same SSRF/redirect/size checks used elsewhere, parsed into channels grouped by `group-title`, and stored in `iptv-m3u.json` (0600). Channel URLs never reach the browser; playback mints the same opaque tokens and rides the same FFmpeg pipeline, including declared `#EXTVLCOPT` user agents. Playlists can be refreshed or removed; the view supports group filtering and search.

### Stremio Client (`/stremio/`)

A first-class Stremio add-on client that speaks the add-on protocol on the server and plays direct stream URLs through the same WebCodecs canvas/WebAudio pipeline. It does not use Stremio's own player or DRM modules.

- **Add-ons**: Cinemeta is built in for catalogs, metadata and series episodes. Add extra manifest URLs with `STREMIO_ADDONS` or **Manage add-ons** in the sidebar, or use **Import add-ons from a list** with a URL to a plain-text file of add-on URLs (`stremio://` links also accepted; blank lines and `#` comments ignored). Install links (`stremio://...`), bare hosts and manifest URLs are normalized; manifests are fetched server-side and validated. Localhost, private-network, link-local, credential-bearing and non-HTTP(S) URLs are rejected unless the operator opts in with `STREMIO_ALLOW_PRIVATE_HOSTS=1`. Catalog redirects and list-file redirects are followed only after re-validating each hop. Catalogs, metadata and searches are cached in memory with bounded in-flight deduplication.
- **Backup & restore**: **Create backup link** encrypts your user add-ons and browser settings and stores them at dpaste.com for 365 days; if dpaste.com cannot be reached (blocked network, rate limit, outage), the encrypted envelope is stored on the server itself and the short link points at `/api/stremio/backup/ID` instead, so backups always succeed. The returned link is portable but includes the key after `#`, so anyone who has it can restore your data; restoring replaces current user add-ons and settings while server-configured add-ons (Cinemeta, `STREMIO_ADDONS`) remain unchanged. Only dpaste.com is contacted for off-device storage, and content is encrypted before upload.
- **Browse, details & episodes**: catalog chips group each add-on's catalogs for Movies and Series, with genre filters, paging (**Show more**) and aggregate search across searchable catalogs. Opening a title shows poster, rating, runtime, genres, description and credits; series get a season selector and episode rows. Favorites and recently watched history live in `localStorage`.
- **Streams**: the stream picker lists results from every configured stream add-on with add-on name, title/description and playability. Direct HTTP(S)/HLS links get an opaque selection token; the browser never sees the raw URL or proxy headers. `externalUrl` streams open in a separate browser tab. Torrent/infoHash sources are clearly marked unavailable with guidance to use a debrid/proxy add-on; no peer-to-peer code exists in this project.
- **Watch page**: canvas rendering, HUD, pause/resume, **±10 s** skip, restart, mute/volume, quality selector (360p/480p/720p/1080p), H.264/H.265 toggle, fullscreen, tap-to-enable-sound and a **More streams** side list. Movies show a scrub bar when Cinemeta supplies a runtime; series episodes without runtime metadata still support ±10 s seeking/restart. Live-style add-on types reconnect with backoff and ignore seek offsets. Pause tears down the VOD transcode and resumes at the remembered offset; ffmpeg receives `-ss` for seeks, `-re` for live types, and only whitelisted input protocols.
- **Safety**: the page keeps the parked-use-only warning and asks users to connect only add-ons and streams they are authorized to access. It does not bypass DRM or payment systems; DRM-protected services are outside the scope of the canvas pipeline.

### YouTube Browser (`/youtube/`)

The same single-stream pipeline, driven by yt-dlp:

- **Layout (YouTube-style dark UI)**: masthead with search bar (recent-search suggestions), left guide with Home + Explore categories and icons on wide screens (hamburger collapses it to an icon rail), an off-canvas drawer on narrow screens, rounded category chips, 16:9 thumbnail cards with channel avatars on a borderless grid, and loading skeletons while fetching. Search results render as horizontal rows like YouTube search.
- **Google account ("You")**: the sidebar includes a **You** section. Signed out, **Sign in with Google** opens a phone-scannable QR code (or continue on this device); after approval, the original screen signs in. Signed in, it shows your channel avatar/name plus **Subscriptions** (latest uploads across your subscriptions), **Playlists** (open a playlist to play its videos, with a back button), **Liked videos** and **Sign out**. Account views play through the same player, queue, resume and seek pipeline. Setup is optional — see [Setting up Google OAuth](#setting-up-google-oauth-youtube-account).
- **Browse**: category chips / sidebar include **Live** (top live channels), plus Music, Gaming, News, Tech, … categories for "popular this week" videos. The search box searches videos; paste a YouTube channel URL such as `https://www.youtube.com/@NASA/live` (or just `@NASA`) to open its current live broadcast directly. A YouTube Data API key gives ranked live results; without one the app uses yt-dlp live search. Thumbnails come from `i.ytimg.com`, click a card to play. The catalog scroll position is restored when you come back from a video. Every thumbnail has a **+ queue** button, and a **Continue watching** row above the catalog shows recently played VODs with their progress.
- **Watch page**: `#v=<id>` VOD and `#live=<channel URL>` live links are deep-linkable. Live channels use the same single muxed stream and live reconnect handling, display a **LIVE** state instead of a VOD timeline, and do not seek, resume or auto-advance as if a broadcast were a finished video. The player has a YouTube-style control bar (back, restart/reconnect, elapsed/total time for VOD, mute + volume, quality gear, fullscreen). Below it: title, channel avatar/name, views/viewers + duration, action pills (**Like** stored locally, **Share** copies the deep link, **Open on YouTube**), an info box with stream status, and a side column with the **Queue** (reorder ▲▼, remove ✕, tap to play now) and **Up next** suggestions (each with a + queue button). The queue header has a **⚡ Charge break** button: enter how many minutes you have and it trims the queue to the videos that fit (skipping live/unknown durations) and starts playing them back to back.
- **Queue & auto-advance**: queued videos play before the rest of the current list. When a video finishes, a 5-second countdown shows the next title with **Play now** / **Cancel**; without a queue the next item from the current category/search list plays automatically. Queue and history persist in `localStorage` (`yt_queue`, `yt_history`).
- **Resume playback**: progress is saved every couple of seconds (`yt_positions`) and on tab hide/unload, so reloading, returning after the car sleeps, or opening from **Continue watching** resumes where you left off (the player sends `start=` to the single muxed stream; **Restart** always starts from 0).
- **Scrubbing / seek**: drag or tap the progress bar in the player controls (a thumb tracks the position, the time preview follows your finger, and taps within 1.5 s of the current position are ignored to avoid accidental restarts). Releasing restarts the muxed stream at the chosen offset using the cached direct URLs and ffmpeg `-ss`, showing **Seeking to m:ss…** until the first frame decodes. The focused progress bar also supports ←/→ (or ↑/↓) to jump ±10 s. Works from the finished state too (restarts from the chosen point).
- **Play**: `yt-dlp -g` resolves the video-only and audio-only direct URLs once per video (cached for an hour), then one ffmpeg process reads both URLs directly and muxes H.264/H.265 video + AAC audio into a single MPEG-TS → WebSocket → WebCodecs canvas + WebAudio.
- **Audio/video sync**: both tracks arrive in the same MPEG-TS and the client decodes them from one clock, so they stay in sync automatically; there is no separate audio request or drift-correction loop. If the browser blocks audio autoplay, **Tap to enable sound** resumes the `AudioContext`.
- **Quality**: 360p / 480p / 720p / 1080p selector (saved in `localStorage` as `yt_quality`).

With no `YOUTUBE_API_KEY`, the catalog uses yt-dlp on YouTube search results filtered to "this week" and limited to 3 hours; Trending requires the API key, while Live uses yt-dlp live search. The default catalog is pre-warmed at server startup; other categories take ~10 seconds on first load and are cached in memory. Each category loads up to 48 entries — the first page shows 24 and **Show more** reveals the rest.

### HDR and Dolby Vision

The canvas player renders 8-bit SDR H.264/H.265, so the server checks the first video stream with `ffprobe` when a stream starts (result cached for 30 minutes) and tone-maps wide-gamut/HDR sources before encoding:

- **HDR10 (PQ / SMPTE 2084) and HLG**: converted with `zscale` to linear light and BT.709 primaries, tone-mapped with `tonemap=hable`, then encoded as BT.709 limited-range `yuv420p`.
- **Dolby Vision Profile 8**: uses the backwards-compatible base layer (HDR10 or HLG) with the same tone-mapper; no Dolby-specific step is needed. Profile 8 streams whose base layer is SDR (compatibility id 2) play as SDR.
- **Dolby Vision Profile 5**: pixels are stored in IPTPQc2 with no compatible transfer/primaries tags, which is why naive decoders produce the green/purple cast. The server converts the decoded BT.2020 planes through the bundled 33³ 3D LUT [`server/dv-p5-iptpqc2.cube`](server/dv-p5-iptpqc2.cube) (IPTPQc2 → BT.2020 PQ RGB) and then applies the same HDR-to-SDR tone-mapper. Regenerate the LUT with `node scripts/generate-iptpqc2-lut.js [size] [output]` if you want a larger grid (e.g. 49 or 65) or to audit the transform.
- **SDR streams pay nothing**: the probe is skipped if it fails/times out and the original fast `scale` filter is used. Probe failures, missing `ffprobe`, and unparseable metadata all fall back to the SDR path rather than blocking playback.

Limitations: converting P5 ignores dynamic per-scene RPU metadata (the static IPTPQc2 transform is applied), and HDR10+/DV dynamic metadata is not used; DRM-protected Dolby Vision sources cannot be decoded by this pipeline. The extra filters and 3D LUT cost CPU — expect lower throughput than the plain SDR path, especially on low-power hosts.

### Why H.264/H.265 over WebSocket?

Modern video codecs decoded with the browser's native WebCodecs API beat raw-frame approaches on quality per bit:

| Metric | JPEG frames | H.264/H.265 + WebCodecs |
|--------|:-----------:|:--------------:|
| FPS | 25 | **30** |
| Bandwidth | ~1.4 Mbps | **~0.8–1.5 Mbps** |
| Inter-frame compression | No | Yes |
| Hardware decode | No | Yes (VideoDecoder) |

### Key bypass insight

The `<video>` element is hooked by Tesla's system — they call `video.pause()` at the OS level, and `drawImage(video, canvas)` produces a black frame when the source is paused. The solution: **never use `<video>`**. Send an MPEG-TS transport stream over WebSocket, decode it client-side with WebCodecs, and render on a `<canvas>`.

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
- **Audio autoplay**: browsers may suspend the WebAudio `AudioContext` until a user gesture; the player shows **Tap to enable sound** to resume it. Video can still render on the canvas while audio is unlocking.
- **No native controls**: Volume, playback, and seeking must be controlled via the custom UI
- **ffmpeg dependency**: The server requires ffmpeg/ffprobe on the path with libx264, libx265, aac and the `zscale`/`tonemap`/`lut3d` filters (used for HDR/Dolby Vision sources)
- **HDR/Dolby Vision CPU cost**: HDR10/HLG and especially Dolby Vision Profile 5 streams run extra colour-conversion filters (including a software 3D LUT) and are not dynamically tone-mapped from RPU metadata; see [HDR and Dolby Vision](#hdr-and-dolby-vision)
- **YouTube VOD**: scrubbing/seek and resume restart the single stream at the target offset (`ffmpeg -ss` HTTP range seek on cached direct URLs); expect roughly 1–4 s before playback resumes, and seeking lands on the nearest keyframe, so the actual restart point can be a few seconds off. Live channel links are resolved when opened and only play while the channel is actively broadcasting. Without a YouTube Data API key, Live results come from yt-dlp search and may be less complete; Trending is unavailable. Some videos still need yt-dlp's JS challenge solver, adding a few seconds to the first play of that video.
- **Resume accuracy**: seeking cuts at a keyframe near the requested offset, so the actual restart point can be a few seconds off; video and audio are muxed from the same offset.

## Testing

Tests run with Node's built-in runner and need no network, ffmpeg, or yt-dlp:

```bash
npm install
npm test
```

- `test/helpers.test.js` — URL allowlist (SSRF/private-host rejection), YouTube ID validation, channel sanitizing, resume-offset parsing, bitrate mapping.
- `test/api.test.js` — boots the server on an ephemeral port and checks static serving, probe-report validation/persistence (no path leak), input validation, and WebSocket rejection of missing/invalid/SSRF URL parameters.
- `test/auth.test.js` — with `AUTH_TOKEN` set: page/API `401`s, login form, 90-day HttpOnly session cookie, `?auth=` one-time login, open-redirect protection, WebSocket auth via cookie/query, session listing/revocation, server-side logout and sign-out-everywhere.
- `test/google-login.test.js` — with mocked Google token/userinfo endpoints: branded login page, Google redirect using the existing OAuth client/redirect URI, allowlisted email/domain sign-in with a 90-day revocable HttpOnly session cookie, rejection of disallowed/unverified/cancelled/forged callbacks, local-only `next` redirects, `/api/auth/me`, session listing/revocation, and logout.
- `test/streams.test.js` — with stub `yt-dlp`/`ffmpeg` binaries: single-stream video+audio muxing, direct URL resolution caching for video (per quality) and audio, VOD `-ss` seeking, live-mode reconnect flags, offset JSON frames, expired/403 URL invalidation + re-resolve retry, and rejected resolutions (unavailable video, non-allowlisted URL).
- `test/youtube-live.test.js` and `test/youtube-live-api.test.js` — keyless live-result filtering and channel `/live` URL resolution, plus mocked Data API top-live ranking and viewer counts.
- `test/iptv.test.js` — mocked Xtream account/categories/Live/VOD/Series/EPG responses, secret-free API objects, opaque playback grants, single-stream muxed WebSocket playback through the shared FFmpeg paths, and one-time migration of legacy `IPTV_*` environment settings.
- `test/iptv-settings.test.js` — in-app IPTV settings API: validation/SSRF rejection, 0600 persistence, password never returned and kept when blank, cache invalidation, custom public playlist/guide URLs, provider connection test, and clear/fallback behavior.
- `test/remote.test.js` — phone-remote pairing/command relay (code pairing, lockouts, same-origin path validation, screen reporting, disconnect revocation), global search aggregation across mocked YouTube/Twitch/IPTV/Stremio sources with deep-link paths, and Twitch chat endpoint validation.
- `test/m3u.test.js` — M3U playlist import (SSRF/redirect rejection, dupe/private/orphan skipping, group/search pagination, no URL leakage), opaque playback tokens through the shared FFmpeg pipeline with `#EXTVLCOPT` user-agent replay, refresh and delete.
- `test/stremio.test.js` — add-on URL normalization/private-host blocking, add-on add/remove/persistence with opaque keys, remote text-list import (redirect validation, size cap, duplicate/invalid/failed reporting, user limit), encrypted backup/restore for both dpaste.com and the server-hosted fallback (link parsing, wrong key/missing/damaged paste rejection, settings sanitization, add-on replacement, envelope serving by id), mocked manifests/catalogs (including redirects)/search/meta/episodes/streams, secret-free API responses, stream classification (direct/torrent/external/unsafe), opaque playback grants, VOD-seek/header/live ffmpeg arguments through `/ws/stream?stremio=`, and HDR10/HLG/Dolby Vision Profile 5 & 8 filter selection plus probe-failure SDR fallback.
- `test/youtube-oauth.test.js` — with a mocked Google OAuth/YouTube Data API (`global.fetch`) and a temp token store: login redirect/scope/state cookie, callback state validation and 0600 token persistence, account status, signed-in subscriptions feed (aggregation/cache), playlists, playlist videos, liked videos, automatic access-token refresh, revoked-refresh-token cleanup, and logout.

CI runs the same suite on Node 20 and 22 via [`.github/workflows/test.yml`](.github/workflows/test.yml). The Docker image build remains in its own workflow.

## License

MIT
