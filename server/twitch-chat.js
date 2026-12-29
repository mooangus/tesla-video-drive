'use strict';

// ============================================================
// TWITCH CHAT: read-only chat relay.
// The server joins a channel as an anonymous "justinfan" over Twitch's
// public IRC WebSocket and keeps a small ring buffer per channel. The
// browser polls /api/twitch/chat — this avoids embedded-player domain
// restrictions in the Tesla browser and never exposes credentials.
// Connections with no viewers for 5 minutes are closed automatically.
// ============================================================
const WebSocket = require('ws');

const MAX_BUFFER = 80;
const IDLE_CLOSE_MS = 5 * 60 * 1000;
const CHAT_ORIGIN = 'wss://irc-ws.chat.twitch.tv:443';

function unescapeIrc(text) {
  return String(text)
    .replace(/\\s/g, ' ')
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\:/g, ';')
    .replace(/\\\\/g, '\\');
}

function parseIrcMessage(line) {
  // ":user!user@user.tmi.twitch.tv PRIVMSG #channel :hello"
  const idx = line.indexOf(' ');
  if (idx < 0 || line.charAt(0) !== ':') return null;
  const prefix = line.slice(1, idx);
  const rest = line.slice(idx + 1);
  const sp = rest.indexOf(' ');
  if (sp < 0) return null;
  const command = rest.slice(0, sp);
  if (command !== 'PRIVMSG') return null;
  const after = rest.slice(sp + 1);
  const colon = after.indexOf(' :');
  if (colon < 0) return null;
  const user = prefix.split('!')[0].toLowerCase();
  const text = after.slice(colon + 2).replace(/\r$/, '');
  if (!user || !text) return null;
  return { user: user, text: unescapeIrc(text).slice(0, 400) };
}

function createTwitchChat() {
  const rooms = new Map(); // login -> { sock, buffer, seq, lastPoll, connecting, failed }

  function room(login) {
    let r = rooms.get(login);
    if (!r) {
      r = { sock: null, buffer: [], seq: 0, lastPoll: Date.now(), connecting: false, failed: false };
      rooms.set(login, r);
    }
    return r;
  }

  function ensureConnected(login) {
    const r = room(login);
    r.lastPoll = Date.now();
    if (r.sock || r.connecting) return;
    r.connecting = true;
    r.failed = false;
    let sock;
    try {
      sock = new WebSocket(CHAT_ORIGIN);
    } catch (e) {
      r.connecting = false;
      r.failed = true;
      return;
    }
    r.sock = sock;
    let joined = false;
    sock.on('open', function () {
      // Read-only chat must never keep the Node process alive on its own
      // (tests, graceful shutdown); unref the underlying TCP socket.
      try { if (sock._socket && sock._socket.unref) sock._socket.unref(); } catch (e) {}
      try {
        sock.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
        sock.send('PASS SCHMOOPIIE');
        sock.send('NICK justinfan' + String(10000 + Math.floor(Math.random() * 80000)));
        sock.send('JOIN #' + login);
        joined = true;
      } catch (e) {}
    });
    sock.on('message', function (data) {
      const raw = String(data);
      raw.split(/\r\n/).forEach(function (line) {
        if (!line) return;
        if (line.slice(0, 4) === 'PING') { try { sock.send('PONG' + line.slice(4)); } catch (e) {} return; }
        const parsed = parseIrcMessage(line);
        if (!parsed) return;
        r.seq++;
        r.buffer.push({ user: parsed.user, text: parsed.text, seq: r.seq, at: Date.now() });
        while (r.buffer.length > MAX_BUFFER) r.buffer.shift();
      });
    });
    const cleanup = function () {
      if (r.sock === sock) r.sock = null;
      r.connecting = false;
      if (joined && r.sock !== sock) { try { sock.terminate(); } catch (e) {} }
    };
    sock.on('close', cleanup);
    sock.on('error', function () {
      r.failed = true;
      cleanup();
      try { sock.terminate(); } catch (e) {}
    });
  }

  function sweepIdle() {
    const now = Date.now();
    rooms.forEach(function (r, login) {
      if (now - r.lastPoll > IDLE_CLOSE_MS) {
        if (r.sock) { try { r.sock.terminate(); } catch (e) {} }
        rooms.delete(login);
      } else if (r.sock && r.sock.readyState === 3) {
        r.sock = null;
      }
    });
  }
  const sweeper = setInterval(sweepIdle, 60 * 1000);
  if (sweeper.unref) sweeper.unref();

  function attach(app) {
    app.get('/api/twitch/chat', function (req, res) {
      const login = String(req.query.channel || '').toLowerCase().trim();
      if (!/^[a-z0-9_]{1,60}$/.test(login)) return res.status(400).json({ error: 'Invalid channel name' });
      const after = parseInt(req.query.after, 10) || 0;
      const r = room(login);
      ensureConnected(login);
      const connected = !!(r.sock && r.sock.readyState === 1);
      res.set('Cache-Control', 'no-store').json({
        channel: login,
        connected: connected,
        connecting: !!r.connecting && !connected,
        failed: !!r.failed && !connected,
        messages: r.buffer.filter(function (m) { return m.seq > after; }),
        seq: r.seq,
      });
    });
  }

  function stop() {
    rooms.forEach(function (r) { if (r.sock) { try { r.sock.terminate(); } catch (e) {} } });
    rooms.clear();
    clearInterval(sweeper);
  }

  return { attach: attach, stop: stop };
}

module.exports = createTwitchChat;
module.exports.unescapeIrc = unescapeIrc;
module.exports.parseIrcMessage = parseIrcMessage;
