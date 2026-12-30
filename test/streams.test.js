'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

// Fake yt-dlp / ffmpeg on PATH/YTD_LP so the streaming path can be tested
// without network access or real binaries.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tvd-streams-'));
const bin = path.join(tmp, 'bin');
fs.mkdirSync(bin);
const ytLog = path.join(tmp, 'ytdlp.log');
const ffLog = path.join(tmp, 'ffmpeg.log');
const ytCount = path.join(tmp, 'ytdlp.count');

const fakeYtdlp = path.join(bin, 'yt-dlp');
fs.writeFileSync(fakeYtdlp, [
  '#!/bin/sh',
  'echo "$@" >> "$FAKE_YTDLP_LOG"',
  'case "$*" in',
  '  *BADBADBADBA*) echo "ERROR: [youtube] BADBADBADBA: Video unavailable" >&2; exit 1;;',
  '  *EVILVIDEOID*) echo "https://evil.example/video"; exit 0;;',
  'esac',
  '# Deterministic per-request token. A shared counter file raced once video',
  '# and audio URL resolution went concurrent (both processes read the same',
  '# count and returned the same token). Tokens: 720p video=1, audio=2,',
  '# JS-solver retry video=3/audio=4, 480p video=5.',
  'case "$*" in',
  '  *bestaudio*)',
  '    case "$*" in *--js-runtimes*) n=4;; *) n=2;; esac;;',
  '  *"height<=480"*)',
  '    case "$*" in *--js-runtimes*) n=7;; *) n=5;; esac;;',
  '  *)',
  '    case "$*" in *--js-runtimes*) n=3;; *) n=1;; esac;;',
  'esac',
  'echo "https://rr1---sn.googlevideo.com/videoplayback?token=$n"',
  '',
].join('\n'));
fs.chmodSync(fakeYtdlp, 0o755);

const fakeFfmpeg = path.join(bin, 'ffmpeg');
fs.writeFileSync(fakeFfmpeg, [
  '#!/bin/sh',
  'echo "$@" >> "$FAKE_FFMPEG_LOG"',
  'for a in "$@"; do',
  '  case "$a" in *token=1*) echo "HTTP error 403 Forbidden" >&2; exit 1;; esac',
  'done',
  "printf 'FAKE-MEDIA'",
  'exit 0',
  '',
].join('\n'));
fs.chmodSync(fakeFfmpeg, 0o755);

const fakeFfprobe = path.join(bin, 'ffprobe');
fs.writeFileSync(fakeFfprobe, [
  '#!/bin/sh',
  'printf \'%s\' \'{"streams":[{}]}\'',
  '',
].join('\n'));
fs.chmodSync(fakeFfprobe, 0o755);

process.env.YT_DLP = fakeYtdlp;
process.env.PATH = bin + path.delimiter + (process.env.PATH || '');
process.env.FAKE_YTDLP_LOG = ytLog;
process.env.FAKE_FFMPEG_LOG = ffLog;
process.env.FAKE_YTDLP_COUNT = ytCount;
process.env.PROBE_REPORTS_DIR = path.join(tmp, 'probes');
process.env.IPTV_SETTINGS_STORE = path.join(tmp, 'iptv-settings.json');
process.env.AUTH_SESSIONS_STORE = path.join(tmp, 'auth-sessions.json');
delete process.env.AUTH_TOKEN;
// Blank (do not delete) so a developer's .env cannot enable Google app login in tests.
process.env.GOOGLE_ALLOWED_EMAILS = '';
process.env.GOOGLE_ALLOWED_DOMAINS = '';
delete process.env.MAX_STREAMS;
process.env.YOUTUBE_API_KEY = '';

const srv = require('../server/server');
let server, wsBase;

test.before(async () => {
  server = await srv.start(0, '127.0.0.1', { warm: false });
  const addr = server.address();
  wsBase = 'ws://127.0.0.1:' + addr.port;
});

test.after(async () => {
  await srv.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function logLines(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
  } catch (e) { return []; }
}

function runVideoWs(url) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    const texts = [], binaries = [];
    let settled = false;
    const timer = setTimeout(() => { try { ws.terminate(); } catch (e) {} done({ timedOut: true }); }, 5000);
    function done(extra) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(Object.assign({ texts, binaries }, extra));
    }
    ws.on('message', (data, isBinary) => {
      if (isBinary) binaries.push(Buffer.from(data));
      else {
        try { texts.push(JSON.parse(data.toString())); } catch (e) { texts.push({ raw: data.toString() }); }
      }
    });
    ws.on('close', () => done({ closed: true }));
    ws.on('error', (e) => done({ error: e.message }));
  });
}

test('video: muxes video + audio in one MPEG-TS, resolves URLs once, seeks with -ss, retries expired URL', async () => {
  // First resolution returns video token=1 and audio token=2; the fake ffmpeg
  // rejects token=1, so the server invalidates both and resolves fresh URLs.
  const r1 = await runVideoWs(wsBase + '/ws/stream?video=AAAAAAAAAAA&quality=720&start=42');
  assert.equal(r1.closed, true, JSON.stringify(r1));
  assert.ok(r1.texts.some((m) => m.type === 'offset' && m.offset === 42), JSON.stringify(r1.texts));
  assert.ok(r1.texts.some((m) => m.type === 'status' && m.message === 'Streaming'), JSON.stringify(r1.texts));
  assert.equal(Buffer.concat(r1.binaries).toString(), 'FAKE-MEDIA');

  const yt1 = logLines(ytLog);
  assert.equal(yt1.length, 4, 'initial video+audio resolve followed by a refresh of both');
  // Video and audio URLs resolve concurrently now, so the order within each
  // pair is not fixed; require both to be present in each pair.
  const firstPair = yt1.slice(0, 2);
  const secondPair = yt1.slice(2, 4);
  assert.ok(firstPair.some((l) => l.includes('-g') && l.includes('AAAAAAAAAAA') && l.includes('bestvideo')), JSON.stringify(firstPair));
  assert.ok(firstPair.some((l) => l.includes('-g') && l.includes('AAAAAAAAAAA') && l.includes('bestaudio')), JSON.stringify(firstPair));
  assert.ok(secondPair.some((l) => l.includes('bestvideo')), JSON.stringify(secondPair));
  assert.ok(secondPair.some((l) => l.includes('bestaudio')), JSON.stringify(secondPair));

  const ff1 = logLines(ffLog);
  assert.equal(ff1.length, 2);
  assert.match(ff1[0], /-ss 42 .*-re .*-i https:\/\/rr1---sn\.googlevideo\.com\/videoplayback\?token=1 .*-ss 42 .*-re .*-i https:\/\/rr1---sn\.googlevideo\.com\/videoplayback\?token=2/);
  assert.match(ff1[0], /-map 0:v:0 -map 1:a:0\? -c:v libx264/);
  assert.match(ff1[0], /-c:a aac -b:a 128k -ar 44100 -ac 2/);
  assert.match(ff1[0], /scale=1280:720.*-f mpegts/);
  assert.match(ff1[1], /videoplayback\?token=3 .*-ss 42 .*-re .*-i https:\/\/rr1---sn\.googlevideo\.com\/videoplayback\?token=4/);

  // A seek in the same video reuses the cached URLs (no extra yt-dlp calls)
  // and passes the new offset to both inputs.
  const r2 = await runVideoWs(wsBase + '/ws/stream?video=AAAAAAAAAAA&quality=720&start=10');
  assert.equal(r2.closed, true, JSON.stringify(r2));
  assert.ok(r2.texts.some((m) => m.type === 'offset' && m.offset === 10), JSON.stringify(r2.texts));
  assert.equal(Buffer.concat(r2.binaries).toString(), 'FAKE-MEDIA');
  assert.equal(logLines(ytLog).length, 4, 'cached URLs should avoid a new yt-dlp resolve');
  const ff2 = logLines(ffLog);
  assert.equal(ff2.length, 3);
  assert.match(ff2[2], /-ss 10 .*-re .*-i https:\/\/rr1---sn\.googlevideo\.com\/videoplayback\?token=3 .*-ss 10 .*-re .*-i https:\/\/rr1---sn\.googlevideo\.com\/videoplayback\?token=4/);

  // A different quality resolves a new video URL; audio is cached without a quality.
  const r3 = await runVideoWs(wsBase + '/ws/stream?video=AAAAAAAAAAA&quality=480&start=5');
  assert.equal(r3.closed, true, JSON.stringify(r3));
  assert.equal(Buffer.concat(r3.binaries).toString(), 'FAKE-MEDIA');
  assert.equal(logLines(ytLog).length, 5);
  const ff3 = logLines(ffLog);
  assert.match(ff3[3], /-ss 5 .*-re .*-i https:\/\/rr1---sn\.googlevideo\.com\/videoplayback\?token=5 .*-ss 5 .*-re .*-i https:\/\/rr1---sn\.googlevideo\.com\/videoplayback\?token=4/);
  assert.match(ff3[3], /scale=854:480/);
});

test('Twitch live stream muxes H.264 video + AAC audio without input reconnect loops or forced realtime', async () => {
  const video = await runVideoWs(wsBase + '/ws/stream?channel=cliptest&quality=480');
  assert.equal(video.closed, true, JSON.stringify(video));
  assert.equal(Buffer.concat(video.binaries).toString(), 'FAKE-MEDIA');
  const ff = logLines(ffLog);
  const args = ff[ff.length - 1];
  assert.ok(!/(^| )-re( |$)/.test(args), 'live Twitch stream must not be throttled with -re');
  assert.ok(!args.includes('-reconnect') && !args.includes('-reconnect_at_eof'), 'Twitch HLS is not a file/EOF reconnect source');
  assert.match(args, /-rw_timeout 15000000/);
  assert.ok(!args.includes('nobuffer') && !args.includes('low_delay'), 'use normal Twitch input probing/buffering');
  assert.match(args, /-map 0:v:0 -map 0:a:0\? -c:v libx264/);
  assert.match(args, /-b:v 1000k/);
  assert.match(args, /-c:a aac -b:a 128k -ar 44100 -ac 2/);
  assert.match(args, /scale=854:480/);
  assert.match(args, /-f mpegts/);
  const yt = logLines(ytLog);
  assert.ok(yt.some((line) => line.includes('best[height<=480]') && line.includes('https://www.twitch.tv/cliptest')));
});

test('YouTube live mode uses HLS-safe inputs without VOD seeking or realtime throttling', async () => {
  const live = await runVideoWs(wsBase + '/ws/stream?video=LIVEabc1234&quality=720&live=1');
  assert.equal(live.closed, true, JSON.stringify(live));
  assert.ok(live.texts.some((m) => m.type === 'offset' && m.offset === 0));
  assert.equal(Buffer.concat(live.binaries).toString(), 'FAKE-MEDIA');
  const ff = logLines(ffLog);
  const args = ff[ff.length - 1];
  // ffmpeg's -reconnect* options make googlevideo HLS live inputs loop on
  // "End of file" without producing output; HLS renews its own playlists.
  assert.ok(!args.includes('-reconnect') && !args.includes('-reconnect_at_eof') && !args.includes('-reconnect_streamed'));
  // Each input (video, then audio) carries the browser's User-Agent so
  // googlevideo does not 403 requests that lack a browser-like UA.
  assert.equal((args.match(/-user_agent /g) || []).length, 2, 'both inputs carry the user agent');
  assert.ok(args.includes('-user_agent Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'));
  assert.ok(!/(^| )-re( |$)/.test(args));
  assert.ok(!args.includes('-ss'), 'live video must not receive VOD offsets');
  assert.match(args, /-map 0:v:0 -map 1:a:0\? -c:v libx264/);
  assert.match(args, /-c:a aac -b:a 128k/);
});

test('resolution failures and non-allowlisted URLs are rejected', async () => {
  const v = await runVideoWs(wsBase + '/ws/stream?video=BADBADBADBA');
  assert.ok(v.texts.some((m) => m.type === 'error' && /Video unavailable/.test(m.message)), JSON.stringify(v.texts));

  const evil = await runVideoWs(wsBase + '/ws/stream?video=EVILVIDEOID');
  assert.ok(evil.texts.some((m) => m.type === 'error' && /playable stream URL/.test(m.message)), JSON.stringify(evil.texts));
});
