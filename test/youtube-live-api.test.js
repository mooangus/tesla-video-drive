'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tvd-youtube-live-api-'));
process.env.PROBE_REPORTS_DIR = path.join(tmp, 'probes');
process.env.IPTV_SETTINGS_STORE = path.join(tmp, 'iptv-settings.json');
process.env.AUTH_SESSIONS_STORE = path.join(tmp, 'auth-sessions.json');
process.env.YOUTUBE_API_KEY = 'test-youtube-api-key';
delete process.env.AUTH_TOKEN;
// Blank (do not delete) so a developer's .env cannot enable Google app login in tests.
process.env.GOOGLE_ALLOWED_EMAILS = '';
process.env.GOOGLE_ALLOWED_DOMAINS = '';

const realFetch = global.fetch;
const calls = [];
const videoDetails = {
  LIVEtop0001: { id: 'LIVEtop0001', snippet: { title: 'Second Live', channelTitle: 'Channel Two', liveBroadcastContent: 'live' }, liveStreamingDetails: { actualStartTime: '2026-01-01T00:00:00Z', concurrentViewers: '450' }, statistics: { viewCount: '9000' } },
  LIVEtop0002: { id: 'LIVEtop0002', snippet: { title: 'Top Live', channelTitle: 'Channel One', liveBroadcastContent: 'live' }, liveStreamingDetails: { actualStartTime: '2026-01-01T00:00:00Z', concurrentViewers: '12000' }, statistics: { viewCount: '7000' } },
};
function response(obj) {
  return { ok: true, status: 200, json: async function () { return obj; } };
}
global.fetch = async function (input, init) {
  const url = new URL(String(input));
  if (url.hostname === 'www.googleapis.com' && url.pathname === '/youtube/v3/search') {
    calls.push({ endpoint: 'search', params: url.searchParams });
    return response({ items: [
      { id: { videoId: 'LIVEtop0001' } },
      { id: { videoId: 'LIVEtop0002' } },
    ] });
  }
  if (url.hostname === 'www.googleapis.com' && url.pathname === '/youtube/v3/videos') {
    calls.push({ endpoint: 'videos', params: url.searchParams });
    const ids = String(url.searchParams.get('id') || '').split(',');
    return response({ items: ids.map(function (id) { return videoDetails[id]; }).filter(Boolean) });
  }
  return realFetch(input, init);
};

const srv = require('../server/server');
let server, base;
test.before(async () => {
  server = await srv.start(0, '127.0.0.1', { warm: false });
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(async () => {
  global.fetch = realFetch;
  await srv.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('Top Live catalog uses YouTube live search and ranks active channels by concurrent viewers', async () => {
  const r = await fetch(base + '/api/youtube/catalog?category=live&limit=24');
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.source, 'youtube-api');
  assert.equal(d.category, 'live');
  assert.ok(d.categories.some((c) => c.id === 'live' && c.name === 'Live'));
  assert.deepEqual(d.items.map((x) => x.id), ['LIVEtop0002', 'LIVEtop0001']);
  assert.equal(d.items[0].live, true);
  assert.equal(d.items[0].viewers, 12000);
  assert.equal(d.items[0].liveUrl, 'https://www.youtube.com/watch?v=LIVEtop0002');
  const search = calls.find((x) => x.endpoint === 'search').params;
  assert.equal(search.get('eventType'), 'live');
  assert.equal(search.get('order'), 'viewCount');
  assert.equal(search.get('type'), 'video');
  assert.equal(calls.find((x) => x.endpoint === 'videos').params.get('part'), 'snippet,contentDetails,statistics,liveStreamingDetails');
});
