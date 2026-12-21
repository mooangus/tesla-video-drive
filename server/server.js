const express = require('express');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 8742;
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const YT_DLP = process.env.YT_DLP || 'yt-dlp';

// Twitch OAuth
const TWITCH_CLIENT_ID = process.env.TWITCH_CLIENT_ID || '';
const TWITCH_CLIENT_SECRET = process.env.TWITCH_CLIENT_SECRET || '';
const TWITCH_REDIRECT_URI = process.env.TWITCH_REDIRECT_URI || 'http://localhost:8742/api/twitch/callback';

// YouTube (catalog browsing uses the official Data API v3 when a key is set,
// otherwise falls back to yt-dlp search scraping — no key required)
const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY || '';
const YOUTUBE_REGION = process.env.YOUTUBE_REGION || 'US';
// Fast path: no JS runtime, resolves in ~1-2s and covers H.264 up to 1080p.
const YTDLP_YT_ARGS = ['--no-warnings', '--no-playlist'];
// Fallback path: let yt-dlp use Node as JS runtime to solve YouTube JS
// challenges and pull the EJS challenge-solver component (cached on disk).
// Only used when the fast path fails, since it adds several seconds.
const YTDLP_YT_ARGS_JS = YTDLP_YT_ARGS.concat(['--js-runtimes', 'node', '--remote-components', 'ejs:github']);

if (!fs.existsSync(PUBLIC_DIR)) {
  fs.mkdirSync(PUBLIC_DIR, { recursive: true });
}

app.use(express.static(PUBLIC_DIR));

// ============================================================
// PROBE: diagnostic report receiver
// ============================================================
app.post('/api/probe-report', express.json({ limit: '1mb' }), (req, res) => {
  const data = req.body || {};
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const reportsDir = path.join(__dirname, '..', 'probe-reports');
  const filename = path.join(reportsDir, `probe-${timestamp}.json`);
  fs.mkdirSync(reportsDir, { recursive: true });
  fs.writeFileSync(filename, JSON.stringify(data, null, 2));
  console.log(`Probe report saved: ${filename}`);
  res.json({ ok: true, file: filename });
});

// ============================================================
// YOUTUBE: catalog browsing, search, metadata
// ============================================================
const { execFile, spawn } = require('child_process');

// Curated categories for the keyless catalog. Each maps to a YouTube search
// sorted by view count + uploaded this week ("popular this week").
const YT_CATEGORIES = [
  { id: 'music', name: 'Music', query: 'music' },
  { id: 'gaming', name: 'Gaming', query: 'gaming' },
  { id: 'news', name: 'News', query: 'news' },
  { id: 'movies', name: 'Movies', query: 'movie trailers' },
  { id: 'comedy', name: 'Comedy', query: 'comedy' },
  { id: 'sports', name: 'Sports', query: 'sports highlights' },
  { id: 'tech', name: 'Tech', query: 'technology' },
  { id: 'learning', name: 'Learning', query: 'science documentary' },
  { id: 'podcasts', name: 'Podcasts', query: 'podcast' },
  { id: 'cars', name: 'Cars', query: 'car review' },
  { id: 'food', name: 'Food', query: 'cooking recipe' },
  { id: 'travel', name: 'Travel', query: 'travel vlog' },
  { id: 'fitness', name: 'Fitness', query: 'workout' },
  { id: 'animals', name: 'Animals', query: 'animals' },
];
const YT_TRENDING = { id: 'trending', name: 'Trending', query: '' };
const YT_MAX_DURATION = 3 * 60 * 60; // skip multi-hour mixes/streams in browse grids

function isYouTubeId(s) {
  return /^[A-Za-z0-9_-]{11}$/.test(s || '');
}

function ytdlp(args, opts) {
  return new Promise((resolve, reject) => {
    execFile(YT_DLP, args, Object.assign({ timeout: 45000, maxBuffer: 32 * 1024 * 1024 }, opts || {}), (err, stdout, stderr) => {
      if (err) {
        const e = new Error(lastLine(stderr) || err.message);
        e.code = err.code;
        return reject(e);
      }
      resolve(String(stdout || ''));
    });
  });
}

function lastLine(text) {
  const lines = String(text || '').trim().split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1].replace(/^ERROR:\s*/i, '').slice(0, 180) : '';
}

function parseYtdlpJsonLines(out) {
  const items = [];
  for (const line of String(out || '').split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try { items.push(JSON.parse(s)); } catch (e) { /* ignore partial lines */ }
  }
  return items;
}

function ytItem(entry) {
  if (!entry || !isYouTubeId(entry.id)) return null;
  return {
    id: entry.id,
    title: entry.title || entry.id,
    channel: entry.channel || entry.uploader || '',
    duration: typeof entry.duration === 'number' ? Math.round(entry.duration) : null,
    views: typeof entry.view_count === 'number' ? entry.view_count : null,
  };
}

function parseISODuration(s) {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(s || '');
  if (!m) return null;
  return Math.round((+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0));
}

function ytItemFromApi(v) {
  const sn = v.snippet || {};
  const cd = v.contentDetails || {};
  const st = v.statistics || {};
  return {
    id: v.id,
    title: sn.title || v.id,
    channel: sn.channelTitle || sn.videoOwnerChannelTitle || '',
    duration: parseISODuration(cd.duration),
    views: st.viewCount != null ? parseInt(st.viewCount, 10) : null,
  };
}

async function youtubeApi(endpoint, params) {
  const qs = new URLSearchParams(Object.assign({}, params, { key: YOUTUBE_API_KEY }));
  const r = await fetch('https://www.googleapis.com/youtube/v3/' + endpoint + '?' + qs.toString(), {
    signal: AbortSignal.timeout(15000),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((body.error && body.error.message) || ('YouTube API error ' + r.status));
  return body;
}

async function youtubeApiSearch(query, order, publishedAfter, maxResults) {
  const params = { part: 'snippet', type: 'video', maxResults: String(maxResults || 24), q: query, regionCode: YOUTUBE_REGION };
  if (order) params.order = order;
  if (publishedAfter) params.publishedAfter = publishedAfter;
  const sr = await youtubeApi('search', params);
  const ids = (sr.items || []).map((i) => i.id && i.id.videoId).filter(Boolean);
  if (!ids.length) return [];
  const vr = await youtubeApi('videos', { part: 'snippet,contentDetails,statistics', id: ids.join(','), maxResults: '50' });
  const byId = new Map((vr.items || []).map((v) => [v.id, v]));
  return ids.map((id) => byId.get(id)).filter(Boolean).map(ytItemFromApi);
}

// Small in-memory TTL cache with in-flight request dedupe
const ytCache = new Map();
function cachedYt(key, ttlMs, fn) {
  const now = Date.now();
  const hit = ytCache.get(key);
  if (hit && hit.expires > now) return hit.promise;
  const promise = Promise.resolve().then(fn);
  const entry = { expires: now + ttlMs, promise };
  ytCache.set(key, entry);
  promise.catch(() => { if (ytCache.get(key) === entry) ytCache.delete(key); });
  while (ytCache.size > 100) ytCache.delete(ytCache.keys().next().value);
  return promise;
}

function ytCategories() {
  return YOUTUBE_API_KEY ? [YT_TRENDING].concat(YT_CATEGORIES) : YT_CATEGORIES;
}

function ytSource() {
  return YOUTUBE_API_KEY ? 'youtube-api' : 'yt-dlp';
}

function dedupeItems(items) {
  const seen = new Set();
  return items.filter((it) => {
    if (!it || seen.has(it.id)) return false;
    seen.add(it.id);
    return true;
  });
}

// Fetch enough entries per category that the first page shows 24 and "Load more"
// can extend to 48 without another yt-dlp/API round-trip.
const YT_CATALOG_FETCH = 48;
function getCatalog(categoryId) {
  const cats = ytCategories();
  const cat = cats.find((c) => c.id === categoryId) || cats[0];
  return cachedYt('catalog:' + cat.id + ':' + ytSource(), 10 * 60 * 1000, async () => {
    let items;
    if (YOUTUBE_API_KEY) {
      if (cat.id === 'trending') {
        const r = await youtubeApi('videos', {
          part: 'snippet,contentDetails,statistics', chart: 'mostPopular', maxResults: String(YT_CATALOG_FETCH), regionCode: YOUTUBE_REGION,
        });
        items = (r.items || []).map(ytItemFromApi);
      } else {
        const weekAgo = new Date(Date.now() - 7 * 86400000).toISOString();
        items = await youtubeApiSearch(cat.query, 'viewCount', weekAgo, YT_CATALOG_FETCH);
      }
    } else {
      const url = 'https://www.youtube.com/results?search_query=' + encodeURIComponent(cat.query) + '&sp=CAMSAhAB';
      const out = await ytdlp(YTDLP_YT_ARGS.concat(['--flat-playlist', '--dump-json', '--playlist-end', String(YT_CATALOG_FETCH), url]));
      items = parseYtdlpJsonLines(out).map(ytItem)
        .filter((x) => x && x.duration != null && x.duration <= YT_MAX_DURATION);
    }
    return { category: cat.id, items: dedupeItems(items).slice(0, YT_CATALOG_FETCH) };
  });
}

function searchYouTube(q) {
  return cachedYt('search:' + q.toLowerCase() + ':' + ytSource(), 5 * 60 * 1000, async () => {
    let items;
    if (YOUTUBE_API_KEY) {
      items = await youtubeApiSearch(q);
    } else {
      const out = await ytdlp(YTDLP_YT_ARGS.concat(['--flat-playlist', '--dump-json', 'ytsearch24:' + q]));
      items = parseYtdlpJsonLines(out).map(ytItem);
    }
    return dedupeItems(items).slice(0, 24);
  });
}

function getYouTubeVideo(id) {
  return cachedYt('video:' + id + ':' + ytSource(), 10 * 60 * 1000, async () => {
    if (YOUTUBE_API_KEY) {
      const r = await youtubeApi('videos', { part: 'snippet,contentDetails,statistics', id });
      const v = (r.items || [])[0];
      if (!v) throw new Error('Video not found');
      return ytItemFromApi(v);
    }
    const args = ['--skip-download', '--dump-single-json', 'https://www.youtube.com/watch?v=' + id];
    let out;
    try {
      out = await ytdlp(YTDLP_YT_ARGS.concat(args));
    } catch (e) {
      out = await ytdlp(YTDLP_YT_ARGS_JS.concat(args));
    }
    const item = ytItem(JSON.parse(out));
    if (!item) throw new Error('Video not found');
    return item;
  });
}

app.get('/api/youtube/catalog', async (req, res) => {
  try {
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const limit = Math.min(YT_CATALOG_FETCH, Math.max(1, parseInt(req.query.limit, 10) || 24));
    const data = await getCatalog(String(req.query.category || ''));
    res.json({
      source: ytSource(),
      category: data.category,
      categories: ytCategories().map((c) => ({ id: c.id, name: c.name })),
      total: data.items.length,
      offset,
      items: data.items.slice(offset, offset + limit),
      hasMore: offset + limit < data.items.length,
    });
  } catch (e) {
    res.status(502).json({ error: e.message || 'Failed to load catalog' });
  }
});

app.get('/api/youtube/search', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 120);
  if (!q) return res.status(400).json({ error: 'Missing search query' });
  try {
    const items = await searchYouTube(q);
    res.json({ source: ytSource(), query: q, items });
  } catch (e) {
    res.status(502).json({ error: e.message || 'Search failed' });
  }
});

app.get('/api/youtube/video', async (req, res) => {
  const id = String(req.query.id || '');
  if (!isYouTubeId(id)) return res.status(400).json({ error: 'Invalid video id' });
  try {
    res.json({ source: ytSource(), video: await getYouTubeVideo(id) });
  } catch (e) {
    res.status(502).json({ error: e.message || 'Failed to load video' });
  }
});

// ============================================================
// TWITCH: live check
// ============================================================
app.get('/api/twitch/live', (req, res) => {
  var ch = (req.query.channel || '').replace(/[^a-zA-Z0-9_]/g, '');
  if (!ch) return res.json({ live: false, error: 'Missing channel' });
  const { exec } = require('child_process');
  exec(`${YT_DLP} --format 'best[height<=720]' -g 'https://www.twitch.tv/${ch}'`, {
    timeout: 15000,
  }, (err, stdout) => {
    var live = !err && stdout && stdout.trim().length > 0;
    res.json({ channel: ch, live: live });
  });
});

// ============================================================
// TWITCH: channel status (title, viewers)
// ============================================================
app.get('/api/twitch/status', (req, res) => {
  const { execSync } = require('child_process');
  const channel = (req.query.channel || '').replace(/[^a-zA-Z0-9_]/g, '');
  if (!channel) return res.json({ error: 'Missing channel' });
  try {
    const out = execSync(
      `${YT_DLP} --print "%(title)s|%(view_count)s" "https://www.twitch.tv/${channel}"`,
      { timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] }
    ).toString().trim();
    const parts = out.split('|');
    res.json({ live: true, channel, title: parts[0] || 'Live', viewers: parseInt(parts[1]) || 0 });
  } catch (e) {
    const stderr = e.stderr ? e.stderr.toString() : '';
    if (stderr.includes('not currently live') || stderr.includes('offline')) {
      res.json({ live: false, channel });
    } else {
      res.json({ live: false, channel, error: stderr.slice(0, 80) });
    }
  }
});

// ============================================================
// TWITCH: audio stream (MP3)
// ============================================================
app.get('/api/live-audio', (req, res) => {
  if (req.query.video) return streamYouTubeAudio(req, res);
  const { spawn, execSync } = require('child_process');
  const channel = (req.query.channel || '').replace(/[^a-zA-Z0-9_]/g, '');
  res.writeHead(200, {
    'Content-Type': 'audio/mpeg',
    'Cache-Control': 'no-cache, no-store',
    'Access-Control-Allow-Origin': '*',
  });
  try {
    const streamUrl = execSync(
      `${YT_DLP} -g --format "best[height<=720]" "https://www.twitch.tv/${channel}"`,
      { timeout: 20000 }
    ).toString().trim().split('\n')[0];
    if (streamUrl && streamUrl.startsWith('http')) {
      const ffmpeg = spawn('ffmpeg', [
        '-re', '-reconnect', '1', '-reconnect_at_eof', '1',
        '-reconnect_streamed', '1', '-reconnect_delay_max', '30',
        '-i', streamUrl, '-vn',
        '-fflags', 'nobuffer', '-flags', 'low_delay',
        '-analyzeduration', '0', '-probesize', '32',
        '-c:a', 'libmp3lame', '-b:a', '48k', '-ar', '22050', '-ac', '1',
        '-af', 'alimiter=limit=0.65:level=false:latency=true',
        '-f', 'mp3', '-',
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
      ffmpeg.stdout.pipe(res);
      ffmpeg.stderr.on('data', () => {});
      ffmpeg.on('exit', () => { try { res.end(); } catch (e) {} });
      req.on('close', () => ffmpeg.kill());
    } else {
      res.end();
    }
  } catch (e) {
    res.status(500).end();
  }
});

// ============================================================
// YOUTUBE: audio stream (MP3)
// yt-dlp fetches the audio-only stream to stdout, piped into ffmpeg.
// ============================================================
function streamYouTubeAudio(req, res) {
  const videoId = String(req.query.video || '');
  if (!isYouTubeId(videoId)) return res.status(400).json({ error: 'Invalid video id' });

  res.writeHead(200, {
    'Content-Type': 'audio/mpeg',
    'Cache-Control': 'no-cache, no-store',
    'Access-Control-Allow-Origin': '*',
  });

  let closed = false, done = false, attempt = null;

  function finish() {
    if (done) return;
    done = true;
    if (!closed) { try { res.end(); } catch (e) {} }
  }

  function start(withJs) {
    if (closed) return;
    const ytdlp = spawn(YT_DLP, (withJs ? YTDLP_YT_ARGS_JS : YTDLP_YT_ARGS).concat([
      '-f', 'bestaudio[protocol^=http]/bestaudio/best',
      '-o', '-', 'https://www.youtube.com/watch?v=' + videoId,
    ]), { stdio: ['ignore', 'pipe', 'pipe'] });
    // No -re here: let ffmpeg push audio to the browser as fast as it arrives.
    // The browser buffers ahead and plays at 1x, and this fills Chrome's initial
    // (~5s) media buffer in well under a second instead of 5 real seconds.
    const ffmpeg = spawn('ffmpeg', [
      '-hide_banner', '-loglevel', 'error',
      '-i', 'pipe:0', '-vn',
      '-c:a', 'libmp3lame', '-b:a', '48k', '-ar', '22050', '-ac', '1',
      '-af', 'alimiter=limit=0.65:level=false:latency=true',
      '-f', 'mp3', '-',
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
    attempt = { ytdlp: ytdlp, ffmpeg: ffmpeg };
    let produced = false;

    ytdlp.stdout.pipe(ffmpeg.stdin);
    ffmpeg.stdin.on('error', () => {});
    ytdlp.stdout.on('error', () => {});
    ytdlp.stderr.resume();
    ffmpeg.stderr.resume();
    ffmpeg.stdout.on('data', (chunk) => {
      produced = true;
      if (!closed) res.write(chunk);
    });
    ytdlp.on('error', () => { try { ytdlp.kill('SIGKILL'); } catch (e) {} });
    ffmpeg.on('error', finish);
    ffmpeg.on('close', () => {
      if (closed || attempt.ffmpeg !== ffmpeg) return;
      if (!produced && !withJs) {
        // Fast attempt produced no audio: retry with the JS challenge solver
        try { ytdlp.kill('SIGKILL'); } catch (e) {}
        start(true);
        return;
      }
      finish();
    });
  }

  res.on('close', () => {
    closed = true;
    if (attempt) {
      try { attempt.ffmpeg.kill('SIGKILL'); } catch (e) {}
      try { attempt.ytdlp.kill('SIGKILL'); } catch (e) {}
    }
  });

  start(false);
}

// ============================================================
// TWITCH: OAuth login
// ============================================================
app.get('/api/twitch/login', (req, res) => {
  if (!TWITCH_CLIENT_ID) {
    return res.send(`<html><body style="background:#0a0a0f;color:#e0e0e0;font-family:sans-serif;padding:20px;">
      <h1 style="color:#9146ff;">Twitch Login</h1>
      <p>Set <b>TWITCH_CLIENT_ID</b> and <b>TWITCH_CLIENT_SECRET</b> in your .env file.</p>
      <ol>
        <li>Go to <a href="https://dev.twitch.tv/console/apps" style="color:#9146ff;">dev.twitch.tv</a></li>
        <li>Register an Application (redirect URI: <b>${TWITCH_REDIRECT_URI}</b>)</li>
        <li>Copy Client ID and Client Secret into .env</li>
      </ol>
      <p style="color:#888;">No payment info required — it's free.</p>
    </body></html>`);
  }
  var url = 'https://id.twitch.tv/oauth2/authorize'
    + '?client_id=' + TWITCH_CLIENT_ID
    + '&redirect_uri=' + encodeURIComponent(TWITCH_REDIRECT_URI)
    + '&response_type=code'
    + '&scope=user:read:follows';
  res.redirect(url);
});

// ============================================================
// TWITCH: OAuth callback
// ============================================================
app.get('/api/twitch/callback', (req, res) => {
  var code = req.query.code;
  if (!code) return res.status(400).send('Missing code');
  const https = require('https');
  var data = 'client_id=' + TWITCH_CLIENT_ID
    + '&client_secret=' + TWITCH_CLIENT_SECRET
    + '&code=' + encodeURIComponent(code)
    + '&grant_type=authorization_code'
    + '&redirect_uri=' + encodeURIComponent(TWITCH_REDIRECT_URI);
  var req2 = https.request({
    hostname: 'id.twitch.tv',
    method: 'POST',
    path: '/oauth2/token',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  }, (res2) => {
    var body = '';
    res2.on('data', (chunk) => body += chunk);
    res2.on('end', () => {
      try {
        var token = JSON.parse(body);
        if (token.access_token) {
          res.redirect('/twitch-client/?token=' + token.access_token + '&login=success');
        } else {
          res.send('OAuth error: ' + JSON.stringify(token));
        }
      } catch (e) {
        res.send('Parse error: ' + body);
      }
    });
  });
  req2.write(data);
  req2.end();
});

// ============================================================
// TWITCH: followed channels
// ============================================================
app.get('/api/twitch/follows', (req, res) => {
  var token = req.query.token;
  if (!token) return res.json({ error: 'Missing token' });
  const https = require('https');
  https.get({
    hostname: 'api.twitch.tv',
    path: '/helix/users',
    headers: {
      'Client-ID': TWITCH_CLIENT_ID,
      'Authorization': 'Bearer ' + token,
    },
  }, (res2) => {
    var body = '';
    res2.on('data', (c) => body += c);
    res2.on('end', () => {
      try {
        var user = JSON.parse(body);
        if (!user.data || !user.data[0]) return res.json({ error: 'No user' });
        var userId = user.data[0].id;
        https.get({
          hostname: 'api.twitch.tv',
          path: '/helix/channels/followed?user_id=' + userId + '&first=100',
          headers: {
            'Client-ID': TWITCH_CLIENT_ID,
            'Authorization': 'Bearer ' + token,
          },
        }, (res3) => {
          var body2 = '';
          res3.on('data', (c) => body2 += c);
          res3.on('end', () => {
            try {
              var follows = JSON.parse(body2);
              var channels = (follows.data || []).map(function (f) {
                return f.broadcaster_name ? f.broadcaster_name.toLowerCase() : null;
              }).filter(Boolean);
              res.json({ ok: true, channels: channels, total: follows.total || channels.length });
            } catch (e) {
              res.json({ error: 'Parse error', data: body2.slice(0, 200) });
            }
          });
        });
      } catch (e) {
        res.json({ error: 'Parse error', data: body.slice(0, 200) });
      }
    });
  });
});

// ============================================================
// WEBSOCKET: MPEG1 stream
// ============================================================
const { WebSocketServer } = require('ws');
const wss = new WebSocketServer({ noServer: true, perMessageDeflate: true });

const server = app.listen(PORT, HOST, () => {
  console.log(`Tesla Browser Bypass running on http://${HOST}:${PORT}`);
  console.log(`Static files served from: ${PUBLIC_DIR}`);
  console.log(`YouTube catalog source: ${ytSource()}`);
  // Warm the default YouTube catalog so the first page load is instant
  getCatalog('').catch(() => {});
});

server.on('upgrade', (req, socket, head) => {
  const url = require('url').parse(req.url, true);
  if (url.pathname === '/ws/mpeg1') {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  } else {
    socket.destroy();
  }
});

wss.on('connection', (ws, req) => {
  const url = require('url').parse(req.url, true);
  var channelOrUrl = url.query.channel || url.query.url || '';
  var videoId = String(url.query.video || '');
  var quality = parseInt(url.query.quality) || 720;
  var qualMap = { 360: '640:360', 480: '854:480', 720: '1280:720', 1080: '1920:1080' };
  var scale = qualMap[quality] || '1280:720';

  if (videoId) {
    if (!isYouTubeId(videoId)) {
      ws.send(JSON.stringify({ type: 'error', message: 'Invalid ?video= id' }));
      ws.close();
      return;
    }
    streamYouTube(ws, videoId, quality);
    return;
  }

  if (!channelOrUrl) {
    ws.send(JSON.stringify({ type: 'error', message: 'Missing ?channel=, ?url= or ?video=' }));
    ws.close();
    return;
  }

  streamMpeg1(ws, channelOrUrl, scale);
});

// ============================================================
// YOUTUBE: MPEG1 stream over WebSocket
// yt-dlp fetches the video-only stream to stdout, piped into ffmpeg.
// ============================================================
function streamYouTube(ws, videoId, quality) {
  const q = ({ 360: 360, 480: 480, 720: 720, 1080: 1080 })[quality] || 720;
  const scale = ({ 360: '640:360', 480: '854:480', 720: '1280:720', 1080: '1920:1080' })[q];
  const bitrate = ({ 360: '700k', 480: '1000k', 720: '1500k', 1080: '2800k' })[q];
  // Prefer H.264 video-only DASH streams up to the requested height; fall back
  // to any codec / any format so older videos without DASH still play.
  const fmt = 'bestvideo[height<=' + q + '][vcodec^=avc1][protocol^=http]'
    + '/bestvideo[height<=' + q + '][protocol^=http]'
    + '/best[height<=' + q + '][protocol^=http]'
    + '/best[height<=' + q + ']/best';

  ws.send(JSON.stringify({ type: 'status', message: 'Resolving YouTube video...' }));

  let started = false, closed = false, attempt = null;

  function cleanup() {
    if (closed) return;
    closed = true;
    if (attempt) {
      try { attempt.ytdlp.kill('SIGKILL'); } catch (e) {}
      try { attempt.ffmpeg.kill('SIGKILL'); } catch (e) {}
    }
  }
  function fail(message) {
    if (closed) return;
    if (ws.readyState === 1) {
      try { ws.send(JSON.stringify({ type: 'error', message: message })); } catch (e) {}
    }
    cleanup();
    try { ws.close(); } catch (e) {}
  }

  function start(withJs) {
    if (closed) return;
    const ytdlp = spawn(YT_DLP, (withJs ? YTDLP_YT_ARGS_JS : YTDLP_YT_ARGS).concat([
      '-f', fmt, '-o', '-', 'https://www.youtube.com/watch?v=' + videoId,
    ]), { stdio: ['ignore', 'pipe', 'pipe'] });
    const ffmpeg = spawn('ffmpeg', [
      '-hide_banner', '-loglevel', 'error',
      '-re', '-i', 'pipe:0', '-an',
      '-c:v', 'mpeg1video', '-q:v', '5', '-b:v', bitrate, '-bf', '0',
      '-vf', 'fps=30,scale=' + scale,
      '-f', 'mpegts', '-muxdelay', '0.1', '-muxpreload', '0', '-',
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
    attempt = { ytdlp: ytdlp, ffmpeg: ffmpeg };
    let ytdlpErr = '', ffmpegErr = '';

    ytdlp.stdout.pipe(ffmpeg.stdin);
    ffmpeg.stdin.on('error', () => {});
    ytdlp.stdout.on('error', () => {});
    ytdlp.stderr.on('data', (d) => { ytdlpErr = (ytdlpErr + d.toString()).slice(-2000); });
    ffmpeg.stderr.on('data', (d) => { ffmpegErr = (ffmpegErr + d.toString()).slice(-2000); });

    ffmpeg.stdout.on('data', (chunk) => {
      if (!started) {
        started = true;
        try { ws.send(JSON.stringify({ type: 'status', message: 'Streaming' })); } catch (e) {}
      }
      if (ws.readyState === 1) ws.send(chunk);
    });

    ytdlp.on('error', (e) => { if (attempt.ytdlp === ytdlp) fail('yt-dlp failed to start: ' + e.message); });
    ffmpeg.on('error', (e) => { if (attempt.ffmpeg === ffmpeg) fail('ffmpeg failed to start: ' + e.message); });

    ffmpeg.on('close', (code) => {
      if (closed || attempt.ffmpeg !== ffmpeg) return;
      if (!started && !withJs) {
        // Fast attempt produced no video: retry with the JS challenge solver
        try { ytdlp.kill('SIGKILL'); } catch (e) {}
        start(true);
        return;
      }
      if (!started && code !== 0) {
        fail(lastLine(ytdlpErr) || lastLine(ffmpegErr) || ('ffmpeg exited with code ' + code));
        return;
      }
      if (started && code !== 0 && ws.readyState === 1) {
        // Stream cut short mid-playback: tell the client so it doesn't look like
        // a normal end-of-video close.
        const msg = lastLine(ytdlpErr) || lastLine(ffmpegErr) || ('video stream interrupted (code ' + code + ')');
        try { ws.send(JSON.stringify({ type: 'error', message: msg })); } catch (e) {}
      }
      cleanup();
      try { ws.close(); } catch (e) {}
    });
  }

  ws.on('close', cleanup);
  ws.on('error', cleanup);
  start(false);
}

function streamMpeg1(ws, channelOrUrl, scale) {
  const { spawn, exec } = require('child_process');
  scale = scale || '1280:720';
  var bitrate = scale.endsWith('480') ? '800k' : scale.endsWith('720') ? '1500k' : '2500k';

  var isDirect = channelOrUrl.startsWith('http');
  if (isDirect) {
    doStream(channelOrUrl);
  } else {
    var channel = channelOrUrl.replace(/[^a-zA-Z0-9_]/g, '');
    ws.send(JSON.stringify({ type: 'status', message: 'Resolving ' + channel + '...' }));
    var cmd = `${YT_DLP} --format "best[height<=720]" -g "https://www.twitch.tv/${channel}"`;
    exec(cmd, { timeout: 20000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout || !stdout.trim()) {
        ws.send(JSON.stringify({ type: 'error', message: 'Channel offline or not found' }));
        ws.close();
        return;
      }
      doStream(stdout.trim().split('\n')[0]);
    });
  }

  function doStream(streamUrl) {
    ws.send(JSON.stringify({ type: 'status', message: 'Starting MPEG1 stream...' }));
    try {
      const ffmpeg = spawn('ffmpeg', [
        '-re', '-reconnect', '1', '-reconnect_at_eof', '1',
        '-reconnect_streamed', '1', '-reconnect_delay_max', '30',
        '-i', streamUrl, '-an',
        '-c:v', 'mpeg1video', '-q:v', '5', '-b:v', bitrate,
        '-bf', '0',
        '-vf', 'fps=30,scale=' + scale,
        '-f', 'mpegts',
        '-muxdelay', '0.1', '-muxpreload', '0',
        '-',
      ], { stdio: ['ignore', 'pipe', 'pipe'] });

      ffmpeg.stdout.on('data', (chunk) => {
        if (ws.readyState === 1) ws.send(chunk);
      });

      ffmpeg.stderr.on('data', () => {});

      ffmpeg.on('close', (code) => {
        if (code !== 0) {
          try { ws.send(JSON.stringify({ type: 'status', message: 'Stream ended (code ' + code + ')' })); } catch (e) {}
        }
        try { ws.close(); } catch (e) {}
      });
      ffmpeg.on('error', (e) => {
        ws.send(JSON.stringify({ type: 'error', message: e.message.slice(0, 100) }));
      });

      ws.on('close', () => {
        try { ffmpeg.kill(); } catch (e) {}
      });
    } catch (e) {
      ws.send(JSON.stringify({ type: 'error', message: e.message.slice(0, 100) }));
      ws.close();
    }
  }
}
