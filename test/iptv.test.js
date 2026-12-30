'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { ReadableStream } = require('node:stream/web');
const WebSocket = require('ws');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tvd-iptv-'));
const bin = path.join(tmp, 'bin');
const ffLog = path.join(tmp, 'ffmpeg.log');
fs.mkdirSync(bin);
const fakeFfmpeg = path.join(bin, 'ffmpeg');
fs.writeFileSync(fakeFfmpeg, [
  '#!/bin/sh',
  'echo "$@" >> "$FAKE_FFMPEG_LOG"',
  "printf 'FAKE-IPTV-MEDIA'",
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

process.env.PROBE_REPORTS_DIR = path.join(tmp, 'probes');
process.env.IPTV_SETTINGS_STORE = path.join(tmp, 'iptv-settings.json');
process.env.AUTH_SESSIONS_STORE = path.join(tmp, 'auth-sessions.json');
process.env.IPTV_BASE_URL = 'http://provider.test:8080';
process.env.IPTV_STREAM_BASE_URL = 'http://streams.provider.test:8090';
process.env.IPTV_USERNAME = 'test-user';
process.env.IPTV_PASSWORD = 'test-password';
process.env.IPTV_EPG_URL_TEMPLATE = 'http://epg.test/xmltv-{cc}.xml.gz';
process.env.FAKE_FFMPEG_LOG = ffLog;
process.env.PATH = bin + path.delimiter + (process.env.PATH || '');
delete process.env.AUTH_TOKEN;
// Blank (do not delete) so a developer's .env cannot enable Google app login in tests.
process.env.GOOGLE_ALLOWED_EMAILS = '';
process.env.GOOGLE_ALLOWED_DOMAINS = '';

const realFetch = global.fetch;
const upstreamCalls = [];
function jsonResponse(data) {
  return { ok: true, status: 200, json: async function () { return data; } };
}
global.fetch = async function (input, init) {
  const url = new URL(String(input));
  if (url.hostname === 'provider.test' && url.pathname === '/player_api.php') {
    const username = url.searchParams.get('username');
    const password = url.searchParams.get('password');
    const action = url.searchParams.get('action') || '';
    upstreamCalls.push({ username: username, password: password, action: action });
    if (action === 'get_live_categories') return jsonResponse([{ category_id: '10', category_name: 'News', parent_id: 0 }]);
    if (action === 'get_vod_categories') return jsonResponse([{ category_id: '20', category_name: 'Movies', parent_id: 0 }]);
    if (action === 'get_series_categories') return jsonResponse([{ category_id: '30', category_name: 'Series', parent_id: 0 }]);
    if (action === 'get_live_streams') return jsonResponse([
      { stream_id: 123, name: 'Live One', stream_icon: 'https://img.example/live.png', category_id: '10', epg_channel_id: 'live.one' },
      { stream_id: 124, name: 'Live No EPG', stream_icon: 'https://img.example/live2.png', category_id: '10', epg_channel_id: 'live.noepg.uk' },
      { stream_id: 125, name: 'Live Missing EPG id', stream_icon: 'https://img.example/live3.png', category_id: '10', epg_channel_id: '' },
    ]);
    if (action === 'get_vod_streams') return jsonResponse([{ stream_id: 456, name: 'Movie One', stream_icon: 'https://img.example/movie.png', category_id: '20', container_extension: 'm3u8', info: { duration: '1:30:00', plot: 'A test movie', releaseDate: '2024' } }]);
    if (action === 'get_series') return jsonResponse([{ series_id: 789, name: 'Series One', cover: 'https://img.example/series.png', category_id: '30' }]);
    if (action === 'get_series_info') return jsonResponse({ info: { name: 'Series One', plot: 'A test series', cover: 'https://img.example/series.png' }, episodes: { '1': [{ id: 987, episode_num: 1, title: 'Episode One', container_extension: 'mp4', info: { duration: '45:00', plot: 'Pilot' } }] } });
    if (action === 'get_short_epg') {
      const streamId = url.searchParams.get('stream_id');
      if (streamId === '124') return jsonResponse({ epg_list: [] });
      return jsonResponse({ epg_list: [{ title: 'Current Show', description: 'Now playing', start_timestamp: String(Math.floor(Date.now() / 1000) - 60), stop_timestamp: String(Math.floor(Date.now() / 1000) + 1800) }] });
    }
    return jsonResponse({ user_info: { auth: 1, username: username, status: 'Active', exp_date: '1900000000', max_connections: '2', allowed_output_formats: ['ts', 'm3u8'] } });
  }
  if (url.hostname === 'epg.test' && url.pathname === '/xmltv-uk.xml.gz') {
    // Public XMLTV fallback feed: the provider returns no EPG for stream 124,
    // so its guide must be filled from here (channel id live.noepg.uk).
    const nowSec = Math.floor(Date.now() / 1000);
    const fmt = function (t) {
      return new Date(t * 1000).toISOString().replace(/[-:]/g, '').replace('T', '').slice(0, 14) + ' +0000';
    };
    const xml = '<?xml version="1.0" encoding="UTF-8"?><tv>'
      + '<channel id="live.noepg.uk"><display-name>Live No EPG</display-name></channel>'
      + '<programme start="' + fmt(nowSec - 1800) + '" stop="' + fmt(nowSec + 900) + '" channel="live.noepg.uk"><title lang="en">Fallback Show</title><desc lang="en">Filled from the XMLTV guide &amp; cached.</desc></programme>'
      + '<programme start="' + fmt(nowSec + 900) + '" stop="' + fmt(nowSec + 3600) + '" channel="live.noepg.uk"><title lang="en">Fallback Next</title></programme>'
      + '<programme start="' + fmt(nowSec + 3600) + '" stop="' + fmt(nowSec + 7200) + '" channel="other.uk"><title>Unrelated</title></programme>'
      + '</tv>';
    const gz = zlib.gzipSync(xml);
    // Stream the gzip feed in tiny pieces so the server's gunzip hands the
    // XMLTV parser chunks that split programme bodies/tags mid-element.
    const stream = new ReadableStream({
      start: function (controller) {
        for (let i = 0; i < gz.length; i += 7) {
          controller.enqueue(new Uint8Array(gz.subarray(i, i + 7)));
        }
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'application/gzip' } });
  }
  if (url.hostname === 'epg.test') return new Response('not found', { status: 404 });
  if (url.hostname === 'iptv-org.github.io' && url.pathname === '/iptv/index.m3u') {
    return new Response(PUBLIC_PLAYLIST, { status: 200, headers: { 'content-type': 'audio/x-mpegurl' } });
  }
  return realFetch(input, init);
};

// Small iptv-org-style playlist: plain entry, multi-group entry with
// #EXTVLCOPT headers, inline http-user-agent attribute, an entry without a
// group, and entries that must be dropped (private/loopback IP, duplicate
// URL, non-HTTP protocol).
const PUBLIC_PLAYLIST = [
  '#EXTM3U x-tvg-url="https://epg.example/guide.xml.gz"',
  '#EXTINF:-1 tvg-id="AlphaOne.us" tvg-logo="https://img.example/alpha.png" group-title="News",Alpha One (720p)',
  'https://cdn.example.com/alpha/index.m3u8',
  '#EXTINF:-1 tvg-id="BetaTwo.us" tvg-logo="https://img.example/beta.png" group-title="News;Business",Beta Two (1080p)',
  '#EXTVLCOPT:http-user-agent=BetaAgent/1.0',
  '#EXTVLCOPT:http-referrer=https://ref.example/beta',
  'https://cdn.example.com/beta/index.m3u8',
  '#EXTINF:-1 tvg-id="GammaThree.us" http-user-agent="GammaAgent/2.0" group-title="Kids",Gamma Three',
  'https://cdn.example.com/gamma/index.m3u8',
  '#EXTINF:-1 tvg-id="NoGroup.us",No Group Channel',
  'https://cdn.example.com/nogroup/index.m3u8',
  '#EXTINF:-1 tvg-id="Private.home" group-title="News",Private Network',
  'http://192.168.1.5/secret/index.m3u8',
  '#EXTINF:-1 tvg-id="Loop.home" group-title="News",Loopback',
  'http://127.0.0.1:8080/x/index.m3u8',
  '#EXTINF:-1 tvg-id="Dup.us" group-title="News",Duplicate URL',
  'https://cdn.example.com/alpha/index.m3u8',
  '#EXTINF:-1 tvg-id="Ftp.us" group-title="News",FTP Protocol',
  'ftp://cdn.example.com/x.m3u8',
  '',
].join('\n');

const srv = require('../server/server');
let server, base, wsBase;
test.before(async () => {
  server = await srv.start(0, '127.0.0.1', { warm: false });
  const addr = server.address();
  base = 'http://127.0.0.1:' + addr.port;
  wsBase = 'ws://127.0.0.1:' + addr.port;
});
test.after(async () => {
  global.fetch = realFetch;
  await srv.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function wsPlay(url) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    const messages = [];
    const binaries = [];
    const timer = setTimeout(function () { ws.terminate(); resolve({ messages: messages, binaries: binaries, timeout: true }); }, 4000);
    ws.on('message', function (data, binary) {
      if (binary) {
        binaries.push(Buffer.from(data));
        if (binaries.length >= 3) ws.close();
      } else { try { messages.push(JSON.parse(data.toString())); } catch (e) {} }
    });
    ws.on('close', function () { clearTimeout(timer); resolve({ messages: messages, binaries: binaries }); });
    ws.on('error', function () { clearTimeout(timer); resolve({ messages: messages, binaries: binaries, error: true }); });
  });
}

test('IPTV client is served and credentials stay server-side while catalogs are exposed', async () => {
  const page = await fetch(base + '/iptv/');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Live TV/);
  assert.match(html, /Program Guide/);
  assert.match(html, /Movies/);
  assert.match(html, /Series/);
  assert.match(html, /renderGlobalResults/);
  assert.match(html, /epgGrid/);
  assert.match(html, /TVDMedia\.createStreamPlayer/);
  assert.match(html, /\/shared\/media-core\.js/);
  assert.match(html, /iptv-org/);
  assert.match(html, /source=public/);
  assert.match(html, /class="masthead"/);
  assert.match(html, /class="pcontrols"/);
  assert.match(html, /id="fsBtn"/);
  assert.match(html, /id="watchSide"/);
  assert.match(html, /renderRecentSide/);
  assert.ok(!html.includes('/api/live-audio'));
  assert.ok(!html.includes('test-password'));

  const account = await fetch(base + '/api/iptv/account');
  assert.equal(account.status, 200);
  const a = await account.json();
  assert.equal(a.connected, true);
  assert.equal(a.username, 'test-user');
  assert.ok(!JSON.stringify(a).includes('test-password'));

  const categories = await fetch(base + '/api/iptv/categories?type=live');
  assert.deepEqual((await categories.json()).categories, [{ id: '10', name: 'News', parentId: '' }]);
  const channels = await fetch(base + '/api/iptv/list?type=live&category_id=10');
  const c = await channels.json();
  assert.equal(c.items[0].name, 'Live One');
  assert.equal(c.items[0].epgId, 'live.one');
  assert.equal(c.items[0].duration, null, 'live channels have no duration');
  assert.ok(!JSON.stringify(c).includes('test-password'));
  assert.ok(upstreamCalls.every((call) => call.username === 'test-user' && call.password === 'test-password'));
});

test('global IPTV search returns matches from Live TV, Movies and Series', async () => {
  const r = await fetch(base + '/api/iptv/search?q=One');
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.query, 'one');
  assert.deepEqual(d.groups.live.map((x) => x.name), ['Live One']);
  assert.deepEqual(d.groups.vod.map((x) => x.name), ['Movie One']);
  assert.deepEqual(d.groups.series.map((x) => x.name), ['Series One']);
  assert.equal(d.total, 3);
  assert.ok(!JSON.stringify(d).includes('test-password'));
  assert.equal((await fetch(base + '/api/iptv/search?q=x')).status, 400);
});

test('IPTV VOD, series episodes and EPG endpoints return normalized items', async () => {
  let r = await fetch(base + '/api/iptv/list?type=vod&category_id=20');
  let d = await r.json();
  assert.equal(d.items[0].id, '456');
  assert.equal(d.items[0].extension, 'm3u8');
  assert.equal(d.items[0].duration, 5400, 'VOD "1:30:00" maps to seconds for the seek bar');
  assert.equal(d.items[0].year, '2024');

  r = await fetch(base + '/api/iptv/list?type=series&category_id=30');
  d = await r.json();
  assert.equal(d.items[0].id, '789');
  r = await fetch(base + '/api/iptv/series/789');
  d = await r.json();
  assert.equal(d.series.name, 'Series One');
  assert.equal(d.episodes[0].id, '987');
  assert.equal(d.episodes[0].season, 1);
  assert.equal(d.episodes[0].duration, 2700, 'episode "45:00" maps to seconds');

  r = await fetch(base + '/api/iptv/epg?stream_id=123');
  d = await r.json();
  assert.equal(d.items[0].title, 'Current Show');
  assert.equal(d.items[0].now, true);
  assert.equal(d.source, 'provider');

  // Provider EPG is empty for stream 124, so the guide must fall back to the
  // public XMLTV source using its epg_channel_id (live.noepg.uk).
  r = await fetch(base + '/api/iptv/epg?stream_id=124');
  d = await r.json();
  assert.equal(d.source, 'xmltv');
  assert.equal(d.items[0].title, 'Fallback Show');
  assert.equal(d.items[0].now, true);
  assert.equal(d.items[0].description, 'Filled from the XMLTV guide & cached.');
  assert.equal(d.items[1].title, 'Fallback Next');
  assert.ok(!JSON.stringify(d).includes('test-password'));

  r = await fetch(base + '/api/iptv/epg/grid?category_id=10&offset=0&limit=24');
  assert.equal(r.status, 200);
  d = await r.json();
  assert.deepEqual(d.channels.map((ch) => ch.name), ['Live One', 'Live No EPG']);
  assert.equal(d.channels[0].id, '123');
  assert.equal(d.channels[0].programs[0].title, 'Current Show');
  assert.equal(d.channels[1].id, '124');
  assert.equal(d.channels[1].programs[0].title, 'Fallback Show');
  assert.equal(d.channels[1].programs[0].now, true);
  assert.equal(d.checked, 2);
  assert.equal(d.totalCandidates, 2);
  assert.equal(d.hasMore, false);
  assert.ok(!JSON.stringify(d).includes('test-password'));
});

test('IPTV playback uses opaque client tokens and one paced muxed MPEG-TS/WebSocket flow', async () => {
  let r = await fetch(base + '/api/iptv/play?type=live&id=123', { method: 'POST' });
  assert.equal(r.status, 200);
  const live = await r.json();
  assert.ok(live.token);
  assert.ok(!JSON.stringify(live).includes('test-password'));

  let ws = await wsPlay(wsBase + '/ws/stream?iptv=' + encodeURIComponent(live.token) + '&quality=720');
  assert.ok(!ws.timeout && !ws.error, JSON.stringify(ws));
  assert.equal(Buffer.concat(ws.binaries).toString(), 'FAKE-IPTV-MEDIA');
  let ff = fs.readFileSync(ffLog, 'utf8').trim().split('\n');
  let args = ff[ff.length - 1];
  assert.match(args, /streams\.provider\.test:8090\/live\/test-user\/test-password\/123\.ts/);
  assert.match(args, /-rw_timeout 15000000/);
  assert.ok(!/(^| )-reconnect( |$)/.test(args), 'live IPTV must not auto-reconnect (it loops provider content)');
  assert.match(args, /(^| )-re( |$)/, 'live IPTV input is paced and the output pacer smooths delivery');
  assert.match(args, /-map 0:v:0 -map 0:a:0\? -c:v libx264/);
  assert.match(args, /-c:a aac -b:a 128k -ar 44100 -ac 2/);
  assert.match(args, /-protocol_whitelist http,https,tcp,tls,crypto/);
  assert.ok(!args.includes('-max_redirects'), 'static-ffmpeg 7.1 rejects -max_redirects as an unknown option');
  assert.match(args, /-f mpegts/);
  const liveCount = ff.length;

  r = await fetch(base + '/api/iptv/play?type=vod&id=456&extension=m3u8', { method: 'POST' });
  assert.equal(r.status, 200);
  const vod = await r.json();
  ws = await wsPlay(wsBase + '/ws/stream?iptv=' + encodeURIComponent(vod.token) + '&quality=720');
  assert.ok(!ws.timeout && !ws.error, JSON.stringify(ws));
  assert.equal(Buffer.concat(ws.binaries).toString(), 'FAKE-IPTV-MEDIA');
  ff = fs.readFileSync(ffLog, 'utf8').trim().split('\n');
  assert.equal(ff.length, liveCount + 1, 'each playback should use one shared ffmpeg job, not separate audio/video pipes');
  args = ff[ff.length - 1];
  assert.match(args, /streams\.provider\.test:8090\/movie\/test-user\/test-password\/456\.m3u8/);
  assert.ok(!/(^| )-re( |$)/.test(args), 'IPTV VOD reads ahead into the output pacer instead of stalling on input -re');
  assert.match(args, /-map 0:v:0 -map 0:a:0\? -c:v libx264/);
  assert.match(args, /-c:a aac/);
});

test('IPTV VOD accepts a start offset that input-seeks the provider file; live ignores it', async () => {
  let r = await fetch(base + '/api/iptv/play?type=vod&id=456&extension=m3u8', { method: 'POST' });
  assert.equal(r.status, 200);
  const vod = await r.json();
  const ws = await wsPlay(wsBase + '/ws/stream?iptv=' + encodeURIComponent(vod.token) + '&quality=720&start=123');
  assert.ok(!ws.timeout && !ws.error, JSON.stringify(ws));
  assert.equal(Buffer.concat(ws.binaries).toString(), 'FAKE-IPTV-MEDIA');
  let ff = fs.readFileSync(ffLog, 'utf8').trim().split('\n');
  let args = ff[ff.length - 1];
  assert.match(args, /-ss 123 -protocol_whitelist http,https,tcp,tls,crypto -i https?:\/\/streams\.provider\.test:8090\/movie\/test-user\/test-password\/456\.m3u8/);
  assert.ok(!/(^| )-re( |$)/.test(args), 'a seeked VOD still reads ahead into the output pacer');

  // A different offset input-seeks to that point instead.
  const wsOther = await wsPlay(wsBase + '/ws/stream?iptv=' + encodeURIComponent(vod.token) + '&quality=720&start=456');
  assert.ok(!wsOther.timeout && !wsOther.error, JSON.stringify(wsOther));
  ff = fs.readFileSync(ffLog, 'utf8').trim().split('\n');
  assert.match(ff[ff.length - 1], /-ss 456 /);

  // Live channels always join at the live edge: start is dropped entirely.
  r = await fetch(base + '/api/iptv/play?type=live&id=123', { method: 'POST' });
  const live = await r.json();
  const liveCount = ff.length;
  const wsLive = await wsPlay(wsBase + '/ws/stream?iptv=' + encodeURIComponent(live.token) + '&quality=720&start=999');
  assert.ok(!wsLive.timeout && !wsLive.error, JSON.stringify(wsLive));
  ff = fs.readFileSync(ffLog, 'utf8').trim().split('\n');
  assert.equal(ff.length, liveCount + 1);
  const liveArgs = ff[ff.length - 1];
  assert.ok(!liveArgs.includes('-ss'), 'live streams must never receive a seek offset');
  assert.match(liveArgs, /-re /);
  assert.match(liveArgs, /\/live\/test-user\/test-password\/123\.ts/);
});

test('public iptv-org fallback serves a filtered catalog, opaque tokens and header-aware ffmpeg args', async () => {
  // Catalog + categories: multi-group entries appear under every group,
  // ungrouped channels land in Other, and hostile entries are dropped.
  let r = await fetch(base + '/api/iptv/categories?type=live&source=public');
  assert.equal(r.status, 200);
  let d = await r.json();
  assert.deepEqual(d.categories.map(function (c) { return c.id; }), ['Business', 'Kids', 'News', 'Other']);
  assert.ok(!JSON.stringify(d).includes('cdn.example.com'), 'categories must not leak stream URLs');

  r = await fetch(base + '/api/iptv/list?type=live&source=public&limit=2');
  d = await r.json();
  assert.equal(d.type, 'live');
  assert.equal(d.total, 4, 'private/loopback/duplicate/ftp entries must be dropped');
  assert.equal(d.items.length, 2);
  assert.equal(d.hasMore, true);
  assert.ok(d.items.every(function (item) { return /^[0-9a-f]{12}$/.test(item.id); }), 'ids are opaque 12-hex hashes');
  assert.ok(!JSON.stringify(d.items).includes('cdn.example.com'), 'list items must not leak stream URLs');
  assert.ok(!JSON.stringify(d.items).includes('BetaAgent'), 'list items must not leak channel headers');

  r = await fetch(base + '/api/iptv/list?type=live&source=public&category_id=' + encodeURIComponent('Business'));
  d = await r.json();
  assert.equal(d.items.map(function (item) { return item.name; }).join(), 'Beta Two (1080p)');

  r = await fetch(base + '/api/iptv/list?type=live&source=public&q=alpha');
  d = await r.json();
  assert.equal(d.items.map(function (item) { return item.name; }).join(), 'Alpha One (720p)');

  r = await fetch(base + '/api/iptv/list?type=live&source=public&category_id=' + encodeURIComponent('News'));
  d = await r.json();
  const names = d.items.map(function (item) { return item.name; });
  assert.ok(!names.includes('Private Network') && !names.includes('Loopback') && !names.includes('Duplicate URL') && !names.includes('FTP Protocol'), JSON.stringify(names));

  // Global search: live-only group, same shape the page already renders.
  r = await fetch(base + '/api/iptv/search?q=two&source=public');
  d = await r.json();
  assert.deepEqual(Object.keys(d.groups), ['live']);
  assert.equal(d.groups.live[0].name, 'Beta Two (1080p)');

  // Playback: opaque token -> ffmpeg reads the exact playlist URL, live-paced,
  // and replays the channel's declared headers.
  const beta = (await (await fetch(base + '/api/iptv/list?type=live&source=public&category_id=' + encodeURIComponent('Business'))).json()).items[0];
  r = await fetch(base + '/api/iptv/play?type=live&id=' + beta.id + '&source=public', { method: 'POST' });
  assert.equal(r.status, 200);
  const granted = await r.json();
  assert.equal(granted.source, 'public');
  assert.equal(granted.type, 'live');
  assert.ok(!JSON.stringify(granted).includes('cdn.example.com'), 'the play response must not leak the stream URL');

  const ws = await wsPlay(wsBase + '/ws/stream?iptv=' + encodeURIComponent(granted.token) + '&quality=480');
  assert.ok(!ws.timeout && !ws.error, JSON.stringify(ws));
  assert.equal(Buffer.concat(ws.binaries).toString(), 'FAKE-IPTV-MEDIA');
  // The -headers argument legitimately contains a CRLF; the fake ffmpeg's
  // `echo "$@"` splits its log line there, so rejoin before matching.
  function publicFfArgs() {
    const raw = fs.readFileSync(ffLog, 'utf8').replace(/\r\n/g, '');
    const lines = raw.trim().split('\n').filter(Boolean);
    return lines[lines.length - 1];
  }
  let args = publicFfArgs();
  assert.match(args, /-re -rw_timeout 15000000 -user_agent BetaAgent\/1.0 -headers Referer: https:\/\/ref\.example\/beta -protocol_whitelist/);
  assert.match(args, /-i https:\/\/cdn\.example\.com\/beta\/index\.m3u8/);
  assert.ok(!args.includes('-ss'), 'public channels are live-only and never seek');

  // Inline EXTINF header attributes are replayed too.
  const gamma = (await (await fetch(base + '/api/iptv/list?type=live&source=public&category_id=' + encodeURIComponent('Kids'))).json()).items[0];
  r = await fetch(base + '/api/iptv/play?type=live&id=' + gamma.id + '&source=public&codec=h265', { method: 'POST' });
  const gammaGrant = await r.json();
  assert.equal(gammaGrant.codec, 'h265');
  await wsPlay(wsBase + '/ws/stream?iptv=' + encodeURIComponent(gammaGrant.token) + '&quality=480&codec=h265');
  args = publicFfArgs();
  assert.match(args, /-user_agent GammaAgent\/2.0/);
  assert.match(args, /-c:v libx265/);

  // Unknown or malformed ids are rejected; the stream URL is never guessable.
  r = await fetch(base + '/api/iptv/play?type=live&id=000000000000&source=public', { method: 'POST' });
  assert.equal(r.status, 404);
  r = await fetch(base + '/api/iptv/play?type=live&id=not-a-hash&source=public', { method: 'POST' });
  assert.equal(r.status, 400);
  r = await fetch(base + '/api/iptv/play?type=live&id=000000000000&source=public&codec=h266', { method: 'POST' });
  assert.equal(r.status, 400);
  const bad = await wsPlay(wsBase + '/ws/stream?iptv=' + '0'.repeat(48) + '&quality=480');
  assert.ok(bad.messages.some(function (m) { return m.type === 'error'; }), JSON.stringify(bad));

  // The Xtream endpoints stay untouched when source=public is absent.
  r = await fetch(base + '/api/iptv/categories?type=live');
  assert.equal(r.status, 200);
  d = await r.json();
  assert.ok(d.categories.some(function (c) { return c.name === 'News'; }), 'provider categories still served without source=public');
});

test('IPTV routes validate identifiers and deny malformed playback grants', async () => {
  let r = await fetch(base + '/api/iptv/list?type=bogus');
  assert.equal(r.status, 400);
  r = await fetch(base + '/api/iptv/play?type=live&id=../../etc/passwd', { method: 'POST' });
  assert.equal(r.status, 400);
  const expired = await wsPlay(wsBase + '/ws/stream?iptv=not-a-valid-token');
  assert.ok(expired.messages.some((m) => m.type === 'error' && /expired/i.test(m.message)), JSON.stringify(expired));
  r = await fetch(base + '/api/iptv/epg/grid?category_id=../../bad');
  assert.equal(r.status, 400);
});

test('IPTV /api/iptv/play accepts a codec parameter', async () => {
  let r = await fetch(base + '/api/iptv/play?type=live&id=123&codec=h265', { method: 'POST' });
  assert.equal(r.status, 200);
  const live = await r.json();
  assert.equal(live.codec, 'h265');
  assert.ok(!JSON.stringify(live).includes('test-password'));
});

test('IPTV /api/iptv/play defaults to h264 when no codec specified', async () => {
  let r = await fetch(base + '/api/iptv/play?type=live&id=123', { method: 'POST' });
  assert.equal(r.status, 200);
  const live = await r.json();
  assert.equal(live.codec, 'h264');
  assert.ok(!JSON.stringify(live).includes('test-password'));
});

test('IPTV WebSocket with codec=h265 produces libx265 args', async () => {
  let r = await fetch(base + '/api/iptv/play?type=live&id=123&codec=h265', { method: 'POST' });
  assert.equal(r.status, 200);
  const live = await r.json();
  const ws = await wsPlay(wsBase + '/ws/stream?iptv=' + encodeURIComponent(live.token) + '&quality=720&codec=h265');
  assert.ok(!ws.timeout && !ws.error, JSON.stringify(ws));
  let ff = fs.readFileSync(ffLog, 'utf8').trim().split('\n');
  let args = ff[ff.length - 1];
  assert.match(args, /-c:v libx265/, 'H.265 WebSocket must use libx265 encoder');
  assert.match(args, /-f mpegts/, 'must still produce MPEG-TS');
});

test('legacy IPTV environment settings migrate once into the app settings store', async () => {
  const r = await fetch(base + '/api/iptv/settings');
  assert.equal(r.status, 200);
  const raw = await r.text();
  assert.ok(!raw.includes('test-password'), 'password must never be returned');
  const d = JSON.parse(raw).settings;
  assert.equal(d.configured, true);
  assert.equal(d.source, 'app');
  assert.equal(d.baseUrl, 'http://provider.test:8080');
  assert.equal(d.streamBaseUrl, 'http://streams.provider.test:8090');
  assert.equal(d.username, 'test-user');
  assert.equal(d.hasPassword, true);
  assert.equal(d.epgUrlTemplate, 'http://epg.test/xmltv-{cc}.xml.gz');
  const Database = require('better-sqlite3');
  const dbPath = require('../server/db').resolveDbPath();
  assert.equal(fs.statSync(dbPath).mode & 0o777, 0o600);
  const db = new Database(dbPath, { readonly: true });
  const row = db.prepare("SELECT data FROM iptv_settings WHERE user_id = 'local'").get();
  db.close();
  assert.equal(JSON.parse(row.data).provider.password, 'test-password');

  // Removing the provider writes an empty store instead of deleting it, so
  // the legacy environment variables are not re-imported.
  const del = await fetch(base + '/api/iptv/settings', { method: 'DELETE' });
  assert.equal(del.status, 200);
  assert.equal((await del.json()).settings.configured, false);
  const after = await (await fetch(base + '/api/iptv/settings')).json();
  assert.equal(after.settings.configured, false);
  assert.equal(after.settings.username, '');
  const db2 = new Database(dbPath, { readonly: true });
  const row2 = db2.prepare("SELECT data FROM iptv_settings WHERE user_id = 'local'").get();
  db2.close();
  assert.equal(JSON.parse(row2.data).provider, null, 'cleared settings persist so env values are not re-imported');
});
