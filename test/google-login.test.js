'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tvd-google-login-'));
process.env.PROBE_REPORTS_DIR = path.join(tmp, 'probes');
process.env.IPTV_SETTINGS_STORE = path.join(tmp, 'iptv-settings.json');
process.env.GOOGLE_CLIENT_ID = 'login-client-id';
process.env.GOOGLE_CLIENT_SECRET = 'login-client-secret';
process.env.YOUTUBE_REDIRECT_URI = 'http://localhost:8742/api/youtube/callback';
process.env.GOOGLE_ALLOWED_EMAILS = 'allowed@example.com';
process.env.GOOGLE_ALLOWED_DOMAINS = 'example.org';
delete process.env.AUTH_TOKEN;
delete process.env.YOUTUBE_API_KEY;

const realFetch = global.fetch;
const USERS = {
  good: { sub: 'sub-1', email: 'allowed@example.com', email_verified: true, name: 'Allowed User', picture: 'https://lh3.googleusercontent.com/a/test' },
  domain: { sub: 'sub-2', email: 'someone@example.org', email_verified: true, name: 'Domain User' },
  other: { sub: 'sub-3', email: 'outsider@other.test', email_verified: true, name: 'Outsider' },
  unverified: { sub: 'sub-4', email: 'allowed@example.com', email_verified: false, name: 'Unverified' },
};
const tokenCalls = [];
global.fetch = async function (input, init) {
  const url = new URL(String(input));
  if (url.hostname === 'oauth2.googleapis.com' && url.pathname === '/token') {
    const body = new URLSearchParams(String((init && init.body) || ''));
    tokenCalls.push({ code: body.get('code'), redirect: body.get('redirect_uri'), clientId: body.get('client_id') });
    if (body.get('code') === 'bad') return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
    return new Response(JSON.stringify({ access_token: 'access-' + body.get('code'), expires_in: 3600 }), { status: 200 });
  }
  if (url.hostname === 'openidconnect.googleapis.com' && url.pathname === '/v1/userinfo') {
    const auth = String((init && init.headers && init.headers.Authorization) || '');
    const code = auth.replace(/^Bearer access-/, '');
    const user = USERS[code];
    if (!user) return new Response(JSON.stringify({ error: 'invalid_token' }), { status: 401 });
    return new Response(JSON.stringify(user), { status: 200 });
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
  await srv.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function setCookies(res) {
  if (typeof res.headers.getSetCookie === 'function') return res.headers.getSetCookie();
  const single = res.headers.get('set-cookie');
  return single ? [single] : [];
}

function cookieHeader(res, names) {
  return setCookies(res)
    .map(function (c) { return c.split(';')[0]; })
    .filter(function (c) { return !names || names.some(function (n) { return c.startsWith(n + '='); }); })
    .join('; ');
}

async function startGoogle(next) {
  const r = await fetch(base + '/auth/google' + (next ? '?next=' + encodeURIComponent(next) : ''), { redirect: 'manual' });
  assert.equal(r.status, 302);
  const loc = new URL(r.headers.get('location'));
  assert.equal(loc.origin, 'https://accounts.google.com');
  return { res: r, state: loc.searchParams.get('state'), loc: loc, cookies: cookieHeader(r, ['tvd_auth_google_state', 'tvd_auth_google_next']) };
}

async function callback(start, code, stateOverride) {
  const state = stateOverride === undefined ? start.state : stateOverride;
  return fetch(base + '/api/youtube/callback?state=' + encodeURIComponent(state) + '&code=' + encodeURIComponent(code), {
    redirect: 'manual',
    headers: { Cookie: start.cookies },
  });
}

test('Google login gates pages and APIs with a branded sign-in page', async () => {
  let r = await fetch(base + '/');
  assert.equal(r.status, 401);
  let html = await r.text();
  assert.match(html, /Sign in to continue/);
  assert.match(html, /Continue with Google/);
  assert.match(html, /\/auth\/google\?next=/);
  assert.match(html, /Passenger or safely parked use only/);
  assert.ok(!/name="token"/.test(html), 'token form is hidden when AUTH_TOKEN is not configured');

  r = await fetch(base + '/api/status');
  assert.equal(r.status, 401);
  assert.deepEqual(await r.json(), { error: 'Unauthorized' });

  r = await fetch(base + '/auth?error=not_allowed');
  assert.equal(r.status, 200);
  html = await r.text();
  assert.match(html, /not allowed to sign in/);
  assert.ok(!html.includes('undefined'));
});

test('Google login redirects to Google with the existing OAuth client and redirect URI', async () => {
  const start = await startGoogle('/youtube/');
  assert.equal(start.loc.searchParams.get('client_id'), 'login-client-id');
  assert.equal(start.loc.searchParams.get('redirect_uri'), 'http://localhost:8742/api/youtube/callback');
  assert.equal(start.loc.searchParams.get('response_type'), 'code');
  assert.equal(start.loc.searchParams.get('scope'), 'openid email profile');
  assert.equal(start.loc.searchParams.get('prompt'), 'select_account');
  assert.match(start.state, /^[a-f0-9]{48}$/);
  const set = setCookies(start.res).join('\n');
  assert.match(set, /tvd_auth_google_state=[a-f0-9]{48}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600/);
  assert.match(set, /tvd_auth_google_next=%2Fyoutube%2F; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600/);
});

test('allowed Google accounts sign in and receive a signed session cookie', async () => {
  const start = await startGoogle('/youtube/');
  const cb = await callback(start, 'good');
  assert.equal(cb.status, 302);
  assert.equal(cb.headers.get('location'), '/youtube/');
  const sessionCookie = cookieHeader(cb, ['tvd_auth_google']);
  assert.match(sessionCookie, /^tvd_auth_google=/);
  const set = setCookies(cb).join('\n');
  assert.match(set, /tvd_auth_google=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000/);
  assert.match(set, /tvd_auth_google_state=; Path=\/; HttpOnly; SameSite=Lax; Max-Age=0/);
  assert.ok(tokenCalls.some(function (c) { return c.code === 'good' && c.redirect === 'http://localhost:8742/api/youtube/callback' && c.clientId === 'login-client-id'; }));

  const r = await fetch(base + '/', { headers: { Cookie: sessionCookie } });
  assert.equal(r.status, 200);
  assert.match(await r.text(), /Tesla Video Drive/);

  const me = await fetch(base + '/api/auth/me', { headers: { Cookie: sessionCookie } });
  assert.equal(me.status, 200);
  const body = await me.json();
  assert.equal(body.loginRequired, true);
  assert.equal(body.googleLogin, true);
  assert.equal(body.method, 'google');
  assert.equal(body.user.email, 'allowed@example.com');
  assert.equal(body.user.name, 'Allowed User');
  assert.ok(!JSON.stringify(body).includes('login-client-secret'));

  // A domain allowlisted account also works.
  const start2 = await startGoogle('/');
  const cb2 = await callback(start2, 'domain');
  assert.equal(cb2.status, 302);
  assert.equal(cb2.headers.get('location'), '/');
  assert.match(cookieHeader(cb2, ['tvd_auth_google']), /^tvd_auth_google=/);
});

test('login rejects disallowed, unverified, cancelled and forged callbacks', async () => {
  let start = await startGoogle('/');
  let cb = await callback(start, 'other');
  assert.equal(cb.status, 302);
  assert.equal(cb.headers.get('location'), '/auth?error=not_allowed');
  assert.equal(cookieHeader(cb, ['tvd_auth_google']), '');

  start = await startGoogle('/');
  cb = await callback(start, 'unverified');
  assert.equal(cb.headers.get('location'), '/auth?error=unverified');
  assert.equal(cookieHeader(cb, ['tvd_auth_google']), '');

  start = await startGoogle('/');
  cb = await fetch(base + '/api/youtube/callback?error=access_denied&state=' + encodeURIComponent(start.state), {
    redirect: 'manual', headers: { Cookie: start.cookies },
  });
  assert.equal(cb.status, 302);
  assert.equal(cb.headers.get('location'), '/auth?error=access_denied');
  assert.equal(cookieHeader(cb, ['tvd_auth_google']), '');

  start = await startGoogle('/');
  cb = await callback(start, 'good', 'f'.repeat(48));
  assert.equal(cb.status, 302);
  assert.equal(cb.headers.get('location'), '/auth?error=expired');
  assert.equal(cookieHeader(cb, ['tvd_auth_google']), '');

  start = await startGoogle('/');
  cb = await callback(start, 'bad');
  assert.equal(cb.headers.get('location'), '/auth?error=failed');
  assert.equal(cookieHeader(cb, ['tvd_auth_google']), '');

  // Tampered or forged cookies never authenticate.
  for (const forged of ['tvd_auth_google=abc.def', 'tvd_auth_google=' + 'a'.repeat(40) + '.' + 'b'.repeat(43)]) {
    const r = await fetch(base + '/api/status', { headers: { Cookie: forged } });
    assert.equal(r.status, 401, 'forged cookie must not authenticate: ' + forged.slice(0, 30));
  }
});

test('next targets stay on the same origin and logout clears the cookie', async () => {
  let start = await startGoogle('//evil.example/phish');
  let cb = await callback(start, 'good');
  assert.equal(cb.headers.get('location'), '/');
  let session = cookieHeader(cb, ['tvd_auth_google']);
  assert.ok(session);

  // Even if the next cookie were tampered with, the redirect stays local.
  start = await startGoogle('/');
  cb = await fetch(base + '/api/youtube/callback?state=' + encodeURIComponent(start.state) + '&code=good', {
    redirect: 'manual',
    headers: { Cookie: start.cookies + '; tvd_auth_google_next=' + encodeURIComponent('https://evil.example/') },
  });
  assert.equal(cb.status, 302);
  assert.equal(cb.headers.get('location'), '/');
  session = cookieHeader(cb, ['tvd_auth_google']);

  const out = await fetch(base + '/auth/logout', { redirect: 'manual', headers: { Cookie: session } });
  assert.equal(out.status, 302);
  assert.equal(out.headers.get('location'), '/auth');
  assert.match(setCookies(out).join('\n'), /tvd_auth_google=; Path=\/; HttpOnly; SameSite=Lax; Max-Age=0/);
  const after = await fetch(base + '/', { headers: { Cookie: cookieHeader(out, ['tvd_auth_google']) || 'x=y' } });
  assert.equal(after.status, 401);
});
