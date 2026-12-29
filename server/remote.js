'use strict';

// ============================================================
// PHONE REMOTE: QR pairing + command relay.
// The TV screen creates a short-lived channel (QR / 6-digit code),
// the phone pairs and sends commands (open a page, control playback),
// and the screen polls for pending commands. Nothing here can access
// the filesystem or provider credentials: commands are limited to
// same-origin navigation and player controls.
// ============================================================
const crypto = require('crypto');
const express = require('express');
const QRCode = require('qrcode');

const CHANNEL_TTL_MS = 12 * 60 * 60 * 1000; // pairing lives up to 12h
const SCREEN_IDLE_MS = 10 * 60 * 1000; // screen must poll at least this often
const MAX_PENDING = 100;
const MAX_CHANNELS = 50;
const MAX_PAIR_ATTEMPTS = 10;

function cleanPath(value, max) {
  const s = String(value == null ? '' : value).slice(0, max || 2048);
  // Same-origin navigation only: relative path, no protocol, credentials,
  // whitespace or control characters.
  if (!s || s.charAt(0) !== '/' || s.slice(0, 2) === '//') return '';
  // eslint-disable-next-line no-control-regex -- reject control characters
  if (/[\u0000-\u001f\u007f]/.test(s) || /[:\\\s]/.test(s)) return '';
  return s;
}

function createRemote() {
  const channels = new Map(); // channelId -> channel
  const pairAttempts = new Map(); // ip -> { count, resetAt }

  function pruneChannels() {
    const now = Date.now();
    channels.forEach(function (ch, id) {
      if (!ch || ch.expiresAt <= now || now - ch.lastSeen > SCREEN_IDLE_MS) channels.delete(id);
    });
    while (channels.size > MAX_CHANNELS) channels.delete(channels.keys().next().value);
  }

  function pairAllowed(ip, res) {
    const now = Date.now();
    let entry = pairAttempts.get(ip);
    if (!entry || now > entry.resetAt) {
      entry = { count: 0, resetAt: now + 60 * 1000 };
      pairAttempts.set(ip, entry);
    }
    entry.count++;
    if (entry.count > 20) {
      res.status(429).json({ error: 'Too many pairing attempts; wait a minute and try again' });
      return false;
    }
    return true;
  }

  function channelById(id) {
    const ch = channels.get(String(id || ''));
    if (!ch || ch.expiresAt <= Date.now()) {
      if (ch) channels.delete(ch.id);
      return null;
    }
    return ch;
  }

  function screenChannel(req) {
    const id = /^[a-f0-9]{1,64}$/.test(String((req.query && req.query.id) || '')) ? String(req.query.id) : '';
    const secret = String((req.query && req.query.secret) || '').slice(0, 128);
    const ch = channelById(id);
    if (!ch || secret.length !== ch.secret.length
      || !crypto.timingSafeEqual(Buffer.from(ch.secret), Buffer.from(secret))) return null;
    return ch;
  }

  function phoneChannel(req) {
    const header = String((req.headers && req.headers.authorization) || '');
    const token = header.indexOf('Bearer ') === 0 ? header.slice(7).trim() : '';
    if (!token || token.length > 128) return null;
    for (const ch of channels.values()) {
      if (ch.tokens.has(token)) return ch;
    }
    return null;
  }

  function requestOrigin(req) {
    const origin = String((req.headers && req.headers.origin) || '').trim().slice(0, 300);
    if (/^https?:\/\/[^\s/]+$/.test(origin)) return origin.replace(/\/+$/, '');
    const host = String((req.headers && req.headers.host) || '').trim().slice(0, 300);
    const proto = String((req.headers && req.headers['x-forwarded-proto']) || req.protocol || 'http')
      .split(',')[0].trim().slice(0, 10) || 'http';
    if (host && /^[\w.-]+(:\d+)?$/.test(host)) return proto + '://' + host;
    return '';
  }

  function pushCommand(ch, type, payload) {
    ch.seq++;
    ch.commands.push({ seq: ch.seq, type: type, payload: payload, at: Date.now() });
    while (ch.commands.length > MAX_PENDING) ch.commands.shift();
  }

  function attach(app) {
    // The screen creates a channel and shows the QR / code.
    app.post('/api/remote/channels', express.json({ limit: '4kb' }), async function (req, res) {
      pruneChannels();
      const id = crypto.randomBytes(9).toString('hex');
      const secret = crypto.randomBytes(24).toString('hex');
      const code = String(Math.floor(100000 + Math.random() * 900000));
      const ch = {
        id: id,
        secret: secret,
        code: code,
        tokens: new Set(),
        commands: [],
        seq: 0,
        failedPairs: 0,
        screenPath: '',
        createdAt: Date.now(),
        lastSeen: Date.now(),
        expiresAt: Date.now() + CHANNEL_TTL_MS,
      };
      channels.set(id, ch);
      const origin = requestOrigin(req);
      const url = origin + '/remote/?c=' + code;
      let qr = '';
      try { qr = await QRCode.toDataURL(url, { margin: 1, width: 240 }); } catch (e) { /* phone can pair manually */ }
      res.set('Cache-Control', 'no-store').json({
        id: id,
        secret: secret,
        code: code,
        url: url,
        qr: qr,
        expiresAt: new Date(ch.expiresAt).toISOString(),
      });
    });

    // The phone pairs with the 6-digit code shown on screen (or embedded in the QR).
    app.post('/api/remote/pair', express.json({ limit: '4kb' }), function (req, res) {
      pruneChannels();
      const ip = String(req.socket && req.socket.remoteAddress || 'local');
      if (!pairAllowed(ip, res)) return;
      const code = String((req.body && req.body.code) || '').replace(/\D/g, '').slice(0, 6);
      if (!code) return res.status(400).json({ error: 'Enter the 6-digit code shown on the screen' });
      for (const ch of channels.values()) {
        if (ch.code !== code) continue;
        if (ch.failedPairs >= MAX_PAIR_ATTEMPTS) {
          channels.delete(ch.id);
          return res.status(410).json({ error: 'This pairing was locked out; create a new code on the screen' });
        }
        const token = crypto.randomBytes(24).toString('hex');
        ch.tokens.add(token);
        return res.set('Cache-Control', 'no-store').json({
          token: token,
          screenPath: ch.screenPath,
          expiresAt: new Date(ch.expiresAt).toISOString(),
        });
      }
      return res.status(404).json({ error: 'Code not found. Check the code on the screen and try again' });
    });

    // The screen polls for commands (also reports what it is showing).
    app.get('/api/remote/pending', function (req, res) {
      const ch = screenChannel(req);
      if (!ch) return res.status(404).json({ error: 'Pairing expired; open the phone remote again' });
      const since = parseInt(req.query.since, 10) || 0;
      // The screen-reported path is display-only for the phone; it is never
      // executed, so spaces/colons are allowed. Only control characters and
      // non-path strings are rejected.
      const rawPath = String(req.query.path || '').slice(0, 300);
      // eslint-disable-next-line no-control-regex -- reject control characters
      const path = rawPath && rawPath.charAt(0) === '/' && rawPath.slice(0, 2) !== '//' && !/[\u0000-\u001f\u007f]/.test(rawPath) ? rawPath : '';
      ch.lastSeen = Date.now();
      if (path) ch.screenPath = path;
      res.set('Cache-Control', 'no-store').json({
        commands: ch.commands.filter(function (c) { return c.seq > since; }),
        seq: ch.seq,
        expiresAt: new Date(ch.expiresAt).toISOString(),
      });
    });

    // The phone checks what the screen is doing.
    app.get('/api/remote/state', function (req, res) {
      const ch = phoneChannel(req);
      if (!ch) return res.status(401).json({ error: 'Pairing expired; pair again with a new code' });
      ch.lastSeen = Date.now();
      res.set('Cache-Control', 'no-store').json({
        ok: true,
        screenPath: ch.screenPath,
        paired: true,
        expiresAt: new Date(ch.expiresAt).toISOString(),
      });
    });

    // The phone sends a command to the screen.
    app.post('/api/remote/command', express.json({ limit: '4kb' }), function (req, res) {
      const ch = phoneChannel(req);
      if (!ch) return res.status(401).json({ error: 'Pairing expired; pair again with a new code' });
      const type = String((req.body && req.body.type) || '');
      if (type === 'open') {
        const path = cleanPath(req.body && req.body.path, 2048);
        if (!path) return res.status(400).json({ error: 'Only same-origin page paths can be opened' });
        pushCommand(ch, 'open', { path: path });
      } else if (type === 'control') {
        const cmd = String((req.body && req.body.cmd) || '');
        if (['pause', 'play', 'reload', 'back'].indexOf(cmd) < 0) {
          return res.status(400).json({ error: 'Unknown control command' });
        }
        pushCommand(ch, 'control', { cmd: cmd });
      } else if (type === 'toast') {
        const text = String((req.body && req.body.text) || '').slice(0, 200)
          // eslint-disable-next-line no-control-regex -- strip control characters
          .replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
        if (!text) return res.status(400).json({ error: 'Empty message' });
        pushCommand(ch, 'toast', { text: text });
      } else {
        return res.status(400).json({ error: 'Unknown command type' });
      }
      res.set('Cache-Control', 'no-store').json({ ok: true, seq: ch.seq });
    });

    // Either side can revoke the pairing.
    app.post('/api/remote/disconnect', function (req, res) {
      const tokenHeader = String((req.headers && req.headers.authorization) || '');
      const token = tokenHeader.indexOf('Bearer ') === 0 ? tokenHeader.slice(7).trim() : '';
      let removed = false;
      const id = String((req.query && req.query.id) || '').slice(0, 64);
      if (id && channels.has(id)) {
        const ch = channels.get(id);
        const secret = String((req.query && req.query.secret) || '').slice(0, 128);
        if (secret.length === ch.secret.length
          && crypto.timingSafeEqual(Buffer.from(ch.secret), Buffer.from(secret))) {
          channels.delete(id);
          removed = true;
        }
      }
      if (!removed && token) {
        for (const ch of channels.values()) {
          if (ch.tokens.has(token)) { channels.delete(ch.id); removed = true; break; }
        }
      }
      res.set('Cache-Control', 'no-store').json({ ok: removed });
    });
  }

  return { attach: attach };
}

module.exports = createRemote;
