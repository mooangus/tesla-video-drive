'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tvd-youtube-live-'));
const bin = path.join(tmp, 'bin');
const log = path.join(tmp, 'yt-dlp.log');
fs.mkdirSync(bin);
const fakeYtdlp = path.join(bin, 'yt-dlp');
fs.writeFileSync(fakeYtdlp, [
  '#!/bin/sh',
  'echo "$@" >> "$FAKE_YTDLP_LOG"',
  'case "$*" in',
  '  *ytsearch48:live*)',
  '    echo \'{"id":"LIVEabc1234","title":"Live Alpha","channel":"Alpha Channel","live_status":"is_live","is_live":true,"concurrent_view_count":1234}\'',
  '    echo \'{"id":"VODabc12345","title":"A recorded video","channel":"VOD Channel","live_status":"not_live","duration":300}\'',
  '    echo \'{"id":"UPCOMabc123","title":"Upcoming stream","channel":"Upcoming Channel","live_status":"is_upcoming"}\'',
  '    exit 0;;',
  '  *@testlive/live*) echo \'{"id":"LIVEabc1234","title":"Alpha Live Now","channel":"Alpha Channel","live_status":"is_live","is_live":true,"concurrent_view_count":1234}\'; exit 0;;',
  '  *@offline/live*) echo \'{"id":"OFFLabc1234","title":"Offline Channel","channel":"Offline Channel","live_status":"not_live"}\'; exit 0;;',
  '  *@upcoming/live*) echo \'{"id":"UPCOMabc123","title":"Upcoming Stream","channel":"Upcoming Channel","live_status":"is_upcoming"}\'; exit 0;;',
  'esac',
  'echo "unexpected yt-dlp invocation" >&2',
  'exit 1',
  '',
].join('\n'));
fs.chmodSync(fakeYtdlp, 0o755);

process.env.PROBE_REPORTS_DIR = path.join(tmp, 'probes');
process.env.IPTV_SETTINGS_STORE = path.join(tmp, 'iptv-settings.json');
process.env.AUTH_SESSIONS_STORE = path.join(tmp, 'auth-sessions.json');
process.env.YT_DLP = fakeYtdlp;
process.env.FAKE_YTDLP_LOG = log;
process.env.YOUTUBE_API_KEY = '';
delete process.env.AUTH_TOKEN;
// Blank (do not delete) so a developer's .env cannot enable Google app login in tests.
process.env.GOOGLE_ALLOWED_EMAILS = '';
process.env.GOOGLE_ALLOWED_DOMAINS = '';

const srv = require('../server/server');
let server, base;

test.before(async () => {
  server = await srv.start(0, '127.0.0.1', { warm: false });
  base = 'http://127.0.0.1:' + server.address().port;
});

test.after(async () => {
  await srv.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('YouTube client exposes Live browsing and accepts live-channel links', async () => {
  const r = await fetch(base + '/youtube/');
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /Top live channels/);
  assert.match(html, /normalizeLiveChannelUrl/);
  assert.match(html, /#live=/);
  assert.match(html, /live=1/);
  assert.match(html, /\/shared\/media-core\.js/);
  assert.match(html, /TVDMedia\.createStreamPlayer/);
  assert.ok(!html.includes('/api/live-audio'));
  assert.doesNotMatch(html, /WebCodecsPlayer|alignAudio/);
});

test('keyless Live catalog lists active live channels only', async () => {
  const r = await fetch(base + '/api/youtube/catalog?category=live&limit=24');
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.source, 'yt-dlp');
  assert.equal(d.category, 'live');
  assert.ok(d.categories.some((c) => c.id === 'live' && c.name === 'Live'));
  assert.deepEqual(d.items.map((x) => x.id), ['LIVEabc1234']);
  assert.equal(d.items[0].live, true);
  assert.equal(d.items[0].viewers, 1234);
  assert.equal(d.items[0].liveUrl, 'https://www.youtube.com/watch?v=LIVEabc1234');
});

test('channel links resolve the current live broadcast and normalize channel roots', async () => {
  const url = encodeURIComponent('https://m.youtube.com/@testlive/');
  const r = await fetch(base + '/api/youtube/live/resolve?url=' + url);
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.item.id, 'LIVEabc1234');
  assert.equal(d.item.live, true);
  assert.equal(d.item.duration, null);
  assert.equal(d.item.liveUrl, 'https://www.youtube.com/@testlive/live');
  assert.equal(d.item.channel, 'Alpha Channel');
  const args = fs.readFileSync(log, 'utf8');
  assert.match(args, /--dump-single-json https:\/\/www\.youtube\.com\/@testlive\/live/);
});

test('direct live resolution rejects unrelated hosts, offline channels and upcoming streams', async () => {
  let r = await fetch(base + '/api/youtube/live/resolve?url=' + encodeURIComponent('https://evil.example/@testlive/live'));
  assert.equal(r.status, 400);
  r = await fetch(base + '/api/youtube/live/resolve?url=' + encodeURIComponent('https://www.youtube.com/@offline/live'));
  assert.equal(r.status, 404);
  r = await fetch(base + '/api/youtube/live/resolve?url=' + encodeURIComponent('https://www.youtube.com/@upcoming/live'));
  assert.equal(r.status, 409);
});
