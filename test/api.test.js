'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const probes = fs.mkdtempSync(path.join(os.tmpdir(), 'tvd-probe-'));
process.env.PROBE_REPORTS_DIR = probes;
process.env.IPTV_SETTINGS_STORE = path.join(probes, 'iptv-settings.json');
process.env.AUTH_SESSIONS_STORE = path.join(probes, 'auth-sessions.json');
process.env.PROBE_REPORT_MAX_FILES = '2';
delete process.env.AUTH_TOKEN;
// Blank (do not delete) so a developer's .env cannot enable Google app login in tests.
process.env.GOOGLE_ALLOWED_EMAILS = '';
process.env.GOOGLE_ALLOWED_DOMAINS = '';
delete process.env.MAX_STREAMS;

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
  fs.rmSync(probes, { recursive: true, force: true });
});

function wsMessages(url, opts) {
  return new Promise((resolve) => {
    const msgs = [];
    let settled = false;
    let timer = null;
    const done = (extra) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(Object.assign({ msgs }, extra));
    };
    const ws = new WebSocket(url, opts);
    timer = setTimeout(() => { try { ws.terminate(); } catch (e) {} done({ timedOut: true }); }, 4000);
    ws.on('unexpected-response', (req, res) => {
      res.resume();
      done({ status: res.statusCode });
    });
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      try { msgs.push(JSON.parse(data.toString())); } catch (e) {}
    });
    ws.on('close', (code) => done({ code }));
    ws.on('error', () => done({ error: true }));
  });
}

test('serves the home page with baseline security headers', async () => {
  const r = await fetch(base + '/');
  assert.equal(r.status, 200);
  assert.match(await r.text(), /Tesla Video Drive/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
  assert.match(r.headers.get('content-security-policy') || '', /default-src 'self'/);
  assert.match(r.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
  assert.equal(r.headers.get('x-powered-by'), null);
});

test('probe report saves a JSON object and never reveals the file path', async () => {
  const r = await fetch(base + '/api/probe-report', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ua: 'test-agent', isTesla: true }),
  });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true });

  const files = fs.readdirSync(probes).filter((f) => f.endsWith('.json')).sort();
  assert.equal(files.length, 1);
  const saved = JSON.parse(fs.readFileSync(path.join(probes, files[0]), 'utf8'));
  assert.deepEqual(saved, { ua: 'test-agent', isTesla: true });
});

test('probe report accepts text/plain sendBeacon bodies', async () => {
  const r = await fetch(base + '/api/probe-report', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
    body: JSON.stringify({ beacon: true }),
  });
  assert.equal(r.status, 200);
  const files = fs.readdirSync(probes).filter((f) => f.endsWith('.json'));
  const all = files.map((f) => fs.readFileSync(path.join(probes, f), 'utf8')).join('\n');
  assert.match(all, /"beacon": true/);
});

test('probe report retention prunes the oldest files beyond the cap', async () => {
  for (let i = 0; i < 3; i++) {
    const r = await fetch(base + '/api/probe-report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ seq: i }),
    });
    assert.equal(r.status, 200);
  }
  const files = fs.readdirSync(probes).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 2, 'PROBE_REPORT_MAX_FILES=2 should cap retained reports');
});

test('probe report rejects arrays and malformed JSON', async () => {
  const arr = await fetch(base + '/api/probe-report', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '[1,2,3]',
  });
  assert.equal(arr.status, 400);

  const bad = await fetch(base + '/api/probe-report', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{not json',
  });
  assert.equal(bad.status, 400);
  const body = await bad.json();
  assert.match(body.error, /Invalid JSON/);
});

test('input validation on API endpoints', async () => {
  let r = await fetch(base + '/api/youtube/video?id=bad');
  assert.equal(r.status, 400);

  r = await fetch(base + '/api/youtube/search?q=');
  assert.equal(r.status, 400);

  r = await fetch(base + '/api/live-audio?video=bad');
  assert.equal(r.status, 404, 'separate audio pipe endpoint is removed');

  r = await fetch(base + '/api/twitch/follows');
  assert.equal(r.status, 401);

  r = await fetch(base + '/api/twitch/live');
  assert.deepEqual(await r.json(), { live: false, error: 'Missing channel' });

  r = await fetch(base + '/api/twitch/status');
  assert.deepEqual(await r.json(), { error: 'Missing channel' });
});

test('websocket rejects cross-origin upgrades and allows same-origin', async () => {
  let res = await wsMessages(wsBase + '/ws/stream', { headers: { Origin: 'https://evil.example' } });
  assert.equal(res.status, 403, 'mismatched Origin must be rejected before upgrade');
  assert.ok(!res.msgs.length, 'rejected upgrade must not deliver messages');

  res = await wsMessages(wsBase + '/ws/stream', { headers: { Origin: base } });
  assert.ok(res.msgs.some((m) => m.type === 'error' && /Missing \?channel/.test(m.message)), JSON.stringify(res));
});

test('websocket rejects missing/invalid stream parameters', async () => {
  let res = await wsMessages(wsBase + '/ws/stream');
  assert.ok(res.msgs.some((m) => m.type === 'error' && /Missing \?channel/.test(m.message)), JSON.stringify(res));

  res = await wsMessages(wsBase + '/ws/stream?video=bad');
  assert.ok(res.msgs.some((m) => m.type === 'error' && /Invalid \?video= id/.test(m.message)), JSON.stringify(res));

  res = await wsMessages(wsBase + '/ws/stream?channel=***');
  assert.ok(res.msgs.some((m) => m.type === 'error' && /Invalid channel/.test(m.message)), JSON.stringify(res));
});

test('websocket blocks SSRF and non-allowlisted stream URLs', async () => {
  const urls = [
    'http://127.0.0.1:8742/api/probe-report',
    'http://localhost/x',
    'https://evil.example/x',
    'file:///etc/passwd',
  ];
  for (const u of urls) {
    const res = await wsMessages(wsBase + '/ws/stream?url=' + encodeURIComponent(u));
    assert.ok(
      res.msgs.some((m) => m.type === 'error' && /Stream URL not allowed/.test(m.message)),
      'expected rejection for ' + u + ' got ' + JSON.stringify(res)
    );
  }
});
