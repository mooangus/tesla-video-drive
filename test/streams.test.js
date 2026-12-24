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
  'n=1',
  'if [ -f "$FAKE_YTDLP_COUNT" ]; then n=$(cat "$FAKE_YTDLP_COUNT"); n=$((n + 1)); fi',
  'echo "$n" > "$FAKE_YTDLP_COUNT"',
  'echo "https://rr1---sn.googlevideo.com/videoplayback?token=$n"',
  '',
].join('\n'));
fs.chmodSync(fakeYtdlp, 0o755);

const fakeFfmpeg = path.join(bin, 'ffmpeg');
fs.writeFileSync(fakeFfmpeg, [
  '#!/bin/sh',
  'echo "$@" >> "$FAKE_FFMPEG_LOG"',
  'prev=""',
  'inp=""',
  'for a in "$@"; do',
  '  if [ "$prev" = "-i" ]; then inp="$a"; fi',
  '  prev="$a"',
  'done',
  'case "$inp" in',
  '  *token=1*) echo "HTTP error 403 Forbidden" >&2; exit 1;;',
  'esac',
  "printf 'FAKE-MEDIA'",
  'exit 0',
  '',
].join('\n'));
fs.chmodSync(fakeFfmpeg, 0o755);

process.env.YT_DLP = fakeYtdlp;
process.env.PATH = bin + path.delimiter + (process.env.PATH || '');
process.env.FAKE_YTDLP_LOG = ytLog;
process.env.FAKE_FFMPEG_LOG = ffLog;
process.env.FAKE_YTDLP_COUNT = ytCount;
process.env.PROBE_REPORTS_DIR = path.join(tmp, 'probes');
delete process.env.AUTH_TOKEN;
delete process.env.MAX_STREAMS;
process.env.YOUTUBE_API_KEY = '';

const srv = require('../server/server');
let server, base, wsBase;

test.before(async () => {
  server = await srv.start(0, '127.0.0.1', { warm: false });
  const addr = server.address();
  base = 'http://127.0.0.1:' + addr.port;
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

test('video: resolves direct URL once, seeks with -ss, retries expired URL', async () => {
  // First resolution returns token=1, which the fake ffmpeg rejects; the
  // server must invalidate, re-resolve (token=2), and stream successfully.
  const r1 = await runVideoWs(wsBase + '/ws/mpeg1?video=AAAAAAAAAAA&quality=720&start=42');
  assert.equal(r1.closed, true, JSON.stringify(r1));
  assert.ok(r1.texts.some((m) => m.type === 'offset' && m.offset === 42), JSON.stringify(r1.texts));
  assert.ok(r1.texts.some((m) => m.type === 'status' && m.message === 'Streaming'), JSON.stringify(r1.texts));
  assert.equal(Buffer.concat(r1.binaries).toString(), 'FAKE-MEDIA');

  const yt1 = logLines(ytLog);
  assert.equal(yt1.length, 2);
  assert.ok(yt1[0].includes('-g') && yt1[0].includes('AAAAAAAAAAA'));
  assert.ok(yt1[1].includes('-g') && yt1[1].includes('AAAAAAAAAAA'));

  const ff1 = logLines(ffLog);
  assert.equal(ff1.length, 2);
  assert.match(ff1[0], /-ss 42 .*-re .*-i https:\/\/rr1---sn\.googlevideo\.com\/videoplayback\?token=1/);
  assert.match(ff1[1], /-ss 42 .*-re .*-i https:\/\/rr1---sn\.googlevideo\.com\/videoplayback\?token=2/);

  // A seek in the same video reuses the cached URL (no extra yt-dlp call)
  // and passes the new offset to ffmpeg.
  const r2 = await runVideoWs(wsBase + '/ws/mpeg1?video=AAAAAAAAAAA&quality=720&start=10');
  assert.equal(r2.closed, true, JSON.stringify(r2));
  assert.ok(r2.texts.some((m) => m.type === 'offset' && m.offset === 10), JSON.stringify(r2.texts));
  assert.equal(Buffer.concat(r2.binaries).toString(), 'FAKE-MEDIA');
  assert.equal(logLines(ytLog).length, 2, 'cached URL should avoid a new yt-dlp resolve');
  const ff2 = logLines(ffLog);
  assert.equal(ff2.length, 3);
  assert.match(ff2[2], /-ss 10 .*-re .*-i https:\/\/rr1---sn\.googlevideo\.com\/videoplayback\?token=2/);

  // A different quality has its own cache entry.
  const r3 = await runVideoWs(wsBase + '/ws/mpeg1?video=AAAAAAAAAAA&quality=480&start=5');
  assert.equal(r3.closed, true, JSON.stringify(r3));
  assert.equal(Buffer.concat(r3.binaries).toString(), 'FAKE-MEDIA');
  assert.equal(logLines(ytLog).length, 3);
  const ff3 = logLines(ffLog);
  assert.match(ff3[3], /-ss 5 .*-re .*-i https:\/\/rr1---sn\.googlevideo\.com\/videoplayback\?token=3/);
});

test('audio: caches resolved URL and seeks with -ss', async () => {
  const before = logLines(ytLog).length;
  const r1 = await fetch(base + '/api/live-audio?video=AAAAAAAAAAA&start=17');
  assert.equal(r1.status, 200);
  assert.equal(await r1.text(), 'FAKE-MEDIA');
  assert.equal(logLines(ytLog).length, before + 1);

  let ff = logLines(ffLog);
  const audioArgs1 = ff[ff.length - 1];
  assert.match(audioArgs1, /-ss 17 .*-i https:\/\/rr1---sn\.googlevideo\.com\/videoplayback\?token=\d+/);
  assert.ok(!audioArgs1.includes(' -re '), 'audio should not use -re');

  const r2 = await fetch(base + '/api/live-audio?video=AAAAAAAAAAA&start=3');
  assert.equal(r2.status, 200);
  assert.equal(await r2.text(), 'FAKE-MEDIA');
  assert.equal(logLines(ytLog).length, before + 1, 'cached audio URL should avoid a new yt-dlp resolve');
  ff = logLines(ffLog);
  assert.match(ff[ff.length - 1], /-ss 3 .*-i https:\/\/rr1---sn\.googlevideo\.com\/videoplayback/);
});

test('Twitch live audio/video avoid forced realtime and tiny-probe settings', async () => {
  const audio = await fetch(base + '/api/live-audio?channel=cliptest');
  assert.equal(audio.status, 200);
  assert.equal(await audio.text(), 'FAKE-MEDIA');
  let ff = logLines(ffLog);
  let args = ff[ff.length - 1];
  assert.ok(!/(^| )-re( |$)/.test(args), 'live Twitch audio must not be throttled with -re');
  assert.ok(!args.includes('nobuffer') && !args.includes('low_delay') && !args.includes('-probesize'), 'use normal Twitch input probing/buffering');
  assert.match(args, /-c:a libmp3lame -b:a 96k -ar 44100 -ac 2/);
  assert.match(args, /alimiter=limit=0\.65:level=false:latency=true/);

  const video = await runVideoWs(wsBase + '/ws/mpeg1?channel=cliptest&quality=480');
  assert.equal(video.closed, true, JSON.stringify(video));
  assert.equal(Buffer.concat(video.binaries).toString(), 'FAKE-MEDIA');
  ff = logLines(ffLog);
  args = ff[ff.length - 1];
  assert.ok(!/(^| )-re( |$)/.test(args), 'live Twitch video must not be throttled with -re');
  assert.match(args, /-b:v 1000k/);
  assert.match(args, /fps=30,scale=854:480/);
  const yt = logLines(ytLog);
  assert.ok(yt.some((line) => line.includes('best[height<=480]') && line.includes('https://www.twitch.tv/cliptest')));
});

test('YouTube live mode uses live reconnect inputs without VOD seeking or realtime throttling', async () => {
  const audio = await fetch(base + '/api/live-audio?video=LIVEabc1234&live=1');
  assert.equal(audio.status, 200);
  assert.equal(await audio.text(), 'FAKE-MEDIA');
  let ff = logLines(ffLog);
  let args = ff[ff.length - 1];
  assert.match(args, /-reconnect 1 -reconnect_at_eof 1/);
  assert.ok(!/(^| )-re( |$)/.test(args));
  assert.ok(!args.includes('-ss'), 'live audio must not receive VOD offsets');

  const live = await runVideoWs(wsBase + '/ws/mpeg1?video=LIVEabc1234&quality=720&live=1');
  assert.equal(live.closed, true, JSON.stringify(live));
  assert.ok(live.texts.some((m) => m.type === 'offset' && m.offset === 0));
  assert.equal(Buffer.concat(live.binaries).toString(), 'FAKE-MEDIA');
  ff = logLines(ffLog);
  args = ff[ff.length - 1];
  assert.match(args, /-reconnect 1 -reconnect_at_eof 1/);
  assert.ok(!/(^| )-re( |$)/.test(args));
  assert.ok(!args.includes('-ss'), 'live video must not receive VOD offsets');
});

test('resolution failures and non-allowlisted URLs are rejected', async () => {
  const a = await fetch(base + '/api/live-audio?video=BADBADBADBA');
  assert.equal(a.status, 502);
  assert.match((await a.json()).error, /Video unavailable/);

  const v = await runVideoWs(wsBase + '/ws/mpeg1?video=BADBADBADBA');
  assert.ok(v.texts.some((m) => m.type === 'error' && /Video unavailable/.test(m.message)), JSON.stringify(v.texts));

  const evil = await fetch(base + '/api/live-audio?video=EVILVIDEOID');
  assert.equal(evil.status, 502);
  assert.match((await evil.json()).error, /playable stream URL/);
});
