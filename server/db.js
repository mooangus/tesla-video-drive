'use strict';

// SQLite-backed multi-user store.
//
// One SQLite database holds users, revocable app login sessions, per-user
// provider logins (YouTube/Twitch/Trakt), per-user IPTV settings/M3U
// playlists, per-user Stremio add-ons/backups and per-user page settings.
//
// The database file is created with mode 0600 (it contains server-side OAuth
// tokens and IPTV credentials). App session cookies are only ever stored as
// SHA-256 hashes.

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

function resolveDbPath() {
  const explicit = process.env.DATABASE_PATH || process.env.TVD_DB_PATH;
  if (explicit) return path.resolve(String(explicit));
  if (process.env.AUTH_SESSIONS_STORE) {
    return path.join(path.dirname(path.resolve(String(process.env.AUTH_SESSIONS_STORE))), 'tesla-video-drive.sqlite');
  }
  return path.join(__dirname, '..', 'data', 'tesla-video-drive.sqlite');
}

function createStore(options) {
  options = options || {};
  const dbPath = path.resolve(options.path || resolveDbPath());
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  try { db.pragma('busy_timeout = 5000'); } catch (e) {}
  try { db.pragma('foreign_keys = ON'); } catch (e) {}
  try { db.pragma('journal_mode = DELETE'); } catch (e) {}
  try { db.pragma('synchronous = NORMAL'); } catch (e) {}
  try { fs.chmodSync(dbPath, 0o600); } catch (e) {}

  db.exec(`
    CREATE TABLE IF NOT EXISTS app_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      google_sub TEXT,
      email TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL DEFAULT '',
      picture TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub
      ON users(google_sub) WHERE google_sub IS NOT NULL AND google_sub <> '';
    CREATE INDEX IF NOT EXISTS idx_users_email ON users(email COLLATE NOCASE);

    CREATE TABLE IF NOT EXISTS auth_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL,
      method TEXT NOT NULL,
      tag TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      ip TEXT NOT NULL DEFAULT '',
      user_agent TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_auth_sessions_expires ON auth_sessions(expires_at);

    CREATE TABLE IF NOT EXISTS youtube_accounts (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      refresh_token TEXT NOT NULL,
      access_token TEXT NOT NULL DEFAULT '',
      expires_at INTEGER NOT NULL DEFAULT 0,
      scope TEXT NOT NULL DEFAULT '',
      user_json TEXT NOT NULL DEFAULT '{}',
      session_hash TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_youtube_accounts_session ON youtube_accounts(session_hash);

    CREATE TABLE IF NOT EXISTS twitch_accounts (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      access_token TEXT NOT NULL,
      user_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS trakt_accounts (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      access_token TEXT NOT NULL,
      refresh_token TEXT NOT NULL,
      expires_at INTEGER NOT NULL DEFAULT 0,
      scope TEXT NOT NULL DEFAULT '',
      user_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_settings (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      page TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, page, key)
    );

    CREATE TABLE IF NOT EXISTS stremio_addons (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      url TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, url)
    );

    CREATE TABLE IF NOT EXISTS stremio_backups (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      envelope TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_stremio_backups_user ON stremio_backups(user_id, created_at);

    CREATE TABLE IF NOT EXISTS iptv_settings (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      data TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS iptv_m3u (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      playlist_id TEXT NOT NULL,
      data TEXT NOT NULL,
      added_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (user_id, playlist_id)
    );
  `);
  try { fs.chmodSync(dbPath, 0o600); } catch (e) {}

  const stmts = {
    insertUser: db.prepare(`INSERT INTO users (id, kind, google_sub, email, name, picture, created_at, updated_at)
      VALUES (@id, @kind, @google_sub, @email, @name, @picture, @created_at, @updated_at)`),
    updateUser: db.prepare(`UPDATE users SET google_sub = @google_sub, email = @email, name = @name, picture = @picture, updated_at = @updated_at WHERE id = @id`),
    userById: db.prepare('SELECT * FROM users WHERE id = ?'),
    userByGoogleSub: db.prepare("SELECT * FROM users WHERE google_sub = ? AND google_sub IS NOT NULL AND google_sub <> ''"),
    userByEmail: db.prepare("SELECT * FROM users WHERE lower(email) = lower(?) AND email <> '' ORDER BY created_at ASC LIMIT 1"),

    insertSession: db.prepare(`INSERT INTO auth_sessions
      (id, user_id, token_hash, method, tag, created_at, last_seen_at, expires_at, ip, user_agent)
      VALUES (@id, @user_id, @token_hash, @method, @tag, @created_at, @last_seen_at, @expires_at, @ip, @user_agent)`),
    sessionById: db.prepare('SELECT * FROM auth_sessions WHERE id = ?'),
    sessionWithUser: db.prepare(`SELECT s.*, u.email AS user_email, u.name AS user_name, u.picture AS user_picture,
        u.kind AS user_kind, u.google_sub AS user_google_sub
      FROM auth_sessions s LEFT JOIN users u ON u.id = s.user_id WHERE s.id = ?`),
    touchSession: db.prepare('UPDATE auth_sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?'),
    deleteSession: db.prepare('DELETE FROM auth_sessions WHERE id = ?'),
    deleteSessionsForUser: db.prepare('DELETE FROM auth_sessions WHERE user_id = ?'),
    deleteSessionsForUserExcept: db.prepare('DELETE FROM auth_sessions WHERE user_id = ? AND id <> ?'),
    sessionsForUser: db.prepare(`SELECT s.*, u.email AS user_email, u.name AS user_name, u.picture AS user_picture,
        u.kind AS user_kind FROM auth_sessions s LEFT JOIN users u ON u.id = s.user_id
      WHERE s.user_id = ? AND s.expires_at > ? ORDER BY s.last_seen_at DESC`),
    allSessionIds: db.prepare('SELECT id, last_seen_at FROM auth_sessions ORDER BY last_seen_at ASC'),
    pruneExpiredSessions: db.prepare('DELETE FROM auth_sessions WHERE expires_at <= ?'),
    countSessions: db.prepare('SELECT COUNT(*) AS n FROM auth_sessions'),
    updateSessionTag: db.prepare('UPDATE auth_sessions SET tag = ? WHERE id = ?'),

    getYouTube: db.prepare('SELECT * FROM youtube_accounts WHERE user_id = ?'),
    getYouTubeBySessionHash: db.prepare('SELECT * FROM youtube_accounts WHERE session_hash = ? LIMIT 1'),
    upsertYouTube: db.prepare(`INSERT INTO youtube_accounts
      (user_id, refresh_token, access_token, expires_at, scope, user_json, session_hash, created_at, updated_at)
      VALUES (@user_id, @refresh_token, @access_token, @expires_at, @scope, @user_json, @session_hash, @created_at, @updated_at)
      ON CONFLICT(user_id) DO UPDATE SET
        refresh_token = excluded.refresh_token,
        access_token = excluded.access_token,
        expires_at = excluded.expires_at,
        scope = excluded.scope,
        user_json = excluded.user_json,
        session_hash = excluded.session_hash,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at`),
    updateYouTubeTokens: db.prepare(`UPDATE youtube_accounts SET access_token = ?, expires_at = ?, scope = ?,
      refresh_token = ?, updated_at = ? WHERE user_id = ?`),
    deleteYouTube: db.prepare('DELETE FROM youtube_accounts WHERE user_id = ?'),

    getTwitch: db.prepare('SELECT * FROM twitch_accounts WHERE user_id = ?'),
    upsertTwitch: db.prepare(`INSERT INTO twitch_accounts (user_id, access_token, user_json, created_at, updated_at)
      VALUES (@user_id, @access_token, @user_json, @created_at, @updated_at)
      ON CONFLICT(user_id) DO UPDATE SET access_token = excluded.access_token,
        user_json = excluded.user_json, updated_at = excluded.updated_at`),
    deleteTwitch: db.prepare('DELETE FROM twitch_accounts WHERE user_id = ?'),

    getTrakt: db.prepare('SELECT * FROM trakt_accounts WHERE user_id = ?'),
    upsertTrakt: db.prepare(`INSERT INTO trakt_accounts
      (user_id, access_token, refresh_token, expires_at, scope, user_json, created_at, updated_at)
      VALUES (@user_id, @access_token, @refresh_token, @expires_at, @scope, @user_json, @created_at, @updated_at)
      ON CONFLICT(user_id) DO UPDATE SET
        access_token = excluded.access_token,
        refresh_token = excluded.refresh_token,
        expires_at = excluded.expires_at,
        scope = excluded.scope,
        user_json = excluded.user_json,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at`),
    updateTraktTokens: db.prepare(`UPDATE trakt_accounts SET access_token = ?, refresh_token = ?,
      expires_at = ?, scope = ?, updated_at = ? WHERE user_id = ?`),
    deleteTrakt: db.prepare('DELETE FROM trakt_accounts WHERE user_id = ?'),

    getSettingsForPage: db.prepare('SELECT key, value FROM user_settings WHERE user_id = ? AND page = ? ORDER BY key'),
    getAllSettings: db.prepare('SELECT page, key, value FROM user_settings WHERE user_id = ? ORDER BY page, key'),
    upsertSetting: db.prepare(`INSERT INTO user_settings (user_id, page, key, value, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(user_id, page, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`),
    deleteSetting: db.prepare('DELETE FROM user_settings WHERE user_id = ? AND page = ? AND key = ?'),
    deletePageSettings: db.prepare('DELETE FROM user_settings WHERE user_id = ? AND page = ?'),

    getStremioAddons: db.prepare('SELECT url FROM stremio_addons WHERE user_id = ? ORDER BY created_at ASC, url ASC'),
    deleteStremioAddons: db.prepare('DELETE FROM stremio_addons WHERE user_id = ?'),
    insertStremioAddon: db.prepare('INSERT OR IGNORE INTO stremio_addons (user_id, url, created_at) VALUES (?, ?, ?)'),

    insertBackup: db.prepare('INSERT INTO stremio_backups (id, user_id, envelope, created_at) VALUES (?, ?, ?, ?)'),
    getBackup: db.prepare('SELECT id, user_id, envelope, created_at FROM stremio_backups WHERE id = ? AND user_id = ?'),
    deleteBackup: db.prepare('DELETE FROM stremio_backups WHERE id = ? AND user_id = ?'),
    backupsForUser: db.prepare('SELECT id, created_at FROM stremio_backups WHERE user_id = ? ORDER BY created_at DESC'),

    getIptvSettings: db.prepare('SELECT data FROM iptv_settings WHERE user_id = ?'),
    upsertIptvSettings: db.prepare(`INSERT INTO iptv_settings (user_id, data, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`),
    getM3u: db.prepare('SELECT data FROM iptv_m3u WHERE user_id = ? ORDER BY added_at ASC, playlist_id ASC'),
    deleteM3u: db.prepare('DELETE FROM iptv_m3u WHERE user_id = ?'),
    insertM3u: db.prepare('INSERT OR REPLACE INTO iptv_m3u (user_id, playlist_id, data, added_at) VALUES (?, ?, ?, ?)'),

    metaGet: db.prepare('SELECT value FROM app_meta WHERE key = ?'),
    metaSet: db.prepare('INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
  };

  function rowToUser(row) {
    if (!row) return null;
    return {
      id: row.id,
      kind: row.kind,
      googleSub: row.google_sub || '',
      email: row.email || '',
      name: row.name || '',
      picture: row.picture || '',
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function ensureUser(user) {
    user = user || {};
    const now = Date.now();
    const id = String(user.id || '').trim();
    if (!id) throw new Error('User id is required');
    const existing = stmts.userById.get(id);
    const kind = user.kind || (existing && existing.kind) || 'local';
    const email = String(user.email == null ? (existing && existing.email) || '' : user.email).slice(0, 254);
    const name = String(user.name == null ? (existing && existing.name) || '' : user.name).slice(0, 120);
    const picture = /^https:\/\//i.test(String(user.picture == null ? (existing && existing.picture) || '' : user.picture))
      ? String(user.picture).slice(0, 1000) : '';
    const googleSub = user.googleSub != null ? String(user.googleSub).slice(0, 255)
      : (existing && existing.google_sub) || null;
    if (existing) {
      if (email !== existing.email || name !== existing.name || picture !== existing.picture || (googleSub || null) !== (existing.google_sub || null)) {
        stmts.updateUser.run({ id: id, google_sub: googleSub || null, email: email, name: name, picture: picture, updated_at: now });
      }
      return rowToUser(stmts.userById.get(id));
    }
    stmts.insertUser.run({
      id: id,
      kind: kind,
      google_sub: googleSub || null,
      email: email,
      name: name,
      picture: picture,
      created_at: now,
      updated_at: now,
    });
    return rowToUser(stmts.userById.get(id));
  }

  function getUser(id) {
    return rowToUser(stmts.userById.get(String(id || '')));
  }

  function findGoogleUser(sub, email) {
    if (sub) {
      const bySub = rowToUser(stmts.userByGoogleSub.get(String(sub)));
      if (bySub) return bySub;
    }
    if (email) {
      const byEmail = rowToUser(stmts.userByEmail.get(String(email)));
      if (byEmail && byEmail.kind === 'google') return byEmail;
    }
    return null;
  }

  function rowToSession(row) {
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      tokenHash: row.token_hash,
      method: row.method,
      tag: row.tag || '',
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
      expiresAt: row.expires_at,
      ip: row.ip || '',
      userAgent: row.user_agent || '',
      email: row.user_email || '',
      name: row.user_name || '',
      picture: row.user_picture || '',
    };
  }

  function insertSession(rec) {
    stmts.insertSession.run({
      id: rec.id,
      user_id: rec.userId,
      token_hash: rec.tokenHash,
      method: rec.method,
      tag: rec.tag || '',
      created_at: rec.createdAt,
      last_seen_at: rec.lastSeenAt,
      expires_at: rec.expiresAt,
      ip: rec.ip || '',
      user_agent: rec.userAgent || '',
    });
  }

  function pruneSessions(now, max) {
    const t = now == null ? Date.now() : now;
    stmts.pruneExpiredSessions.run(t);
    if (max && max > 0) {
      const count = stmts.countSessions.get().n;
      if (count > max) {
        const rows = stmts.allSessionIds.all();
        const remove = count - max;
        for (let i = 0; i < remove && i < rows.length; i++) stmts.deleteSession.run(rows[i].id);
      }
    }
  }

  const store = {
    db: db,
    path: dbPath,
    close: function () { try { db.close(); } catch (e) {} },

    metaGet: function (key) {
      const row = stmts.metaGet.get(String(key));
      return row ? row.value : null;
    },
    metaSet: function (key, value) {
      stmts.metaSet.run(String(key), String(value));
    },

    ensureUser: ensureUser,
    getUser: getUser,
    findGoogleUser: findGoogleUser,

    createSession: function (rec) {
      insertSession(rec);
      return store.getSession(rec.id);
    },
    getSession: function (id) {
      return rowToSession(stmts.sessionById.get(String(id || '')));
    },
    touchSession: function (id, lastSeenAt, expiresAt) {
      stmts.touchSession.run(lastSeenAt, expiresAt, id);
    },
    deleteSession: function (id) {
      const info = stmts.deleteSession.run(String(id || ''));
      return info.changes > 0;
    },
    deleteSessionsForUser: function (userId, exceptId) {
      if (exceptId) return stmts.deleteSessionsForUserExcept.run(String(userId), String(exceptId)).changes;
      return stmts.deleteSessionsForUser.run(String(userId)).changes;
    },
    listSessionsForUser: function (userId, now) {
      const t = now == null ? Date.now() : now;
      return stmts.sessionsForUser.all(String(userId), t).map(rowToSession);
    },
    pruneSessions: pruneSessions,

    getYouTubeAccount: function (userId) {
      const row = stmts.getYouTube.get(String(userId || ''));
      if (!row) return null;
      let user;
      try { user = JSON.parse(row.user_json || '{}') || {}; } catch (e) { user = {}; }
      if (!user || typeof user !== 'object') user = {};
      return {
        userId: row.user_id,
        refreshToken: row.refresh_token,
        accessToken: row.access_token || '',
        expiresAt: Number(row.expires_at) || 0,
        scope: row.scope || '',
        user: user,
        sessionHash: row.session_hash || '',
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    },
    getYouTubeAccountBySessionHash: function (hash) {
      const row = stmts.getYouTubeBySessionHash.get(String(hash || ''));
      if (!row) return null;
      let user;
      try { user = JSON.parse(row.user_json || '{}') || {}; } catch (e) { user = {}; }
      if (!user || typeof user !== 'object') user = {};
      return {
        userId: row.user_id,
        refreshToken: row.refresh_token,
        accessToken: row.access_token || '',
        expiresAt: Number(row.expires_at) || 0,
        scope: row.scope || '',
        user: user,
        sessionHash: row.session_hash || '',
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    },
    upsertYouTubeAccount: function (userId, rec) {
      const now = Date.now();
      stmts.upsertYouTube.run({
        user_id: String(userId),
        refresh_token: rec.refreshToken,
        access_token: rec.accessToken || '',
        expires_at: Number(rec.expiresAt) || 0,
        scope: rec.scope || '',
        user_json: JSON.stringify(rec.user || {}),
        session_hash: rec.sessionHash || '',
        created_at: Number(rec.createdAt) || now,
        updated_at: Number(rec.updatedAt) || now,
      });
    },
    updateYouTubeTokens: function (userId, rec) {
      stmts.updateYouTubeTokens.run(
        rec.accessToken || '',
        Number(rec.expiresAt) || 0,
        rec.scope || '',
        rec.refreshToken,
        Date.now(),
        String(userId)
      );
    },
    deleteYouTubeAccount: function (userId) {
      return stmts.deleteYouTube.run(String(userId || '')).changes > 0;
    },

    getTwitchAccount: function (userId) {
      const row = stmts.getTwitch.get(String(userId || ''));
      if (!row) return null;
      let user;
      try { user = JSON.parse(row.user_json || '{}') || {}; } catch (e) { user = {}; }
      if (!user || typeof user !== 'object') user = {};
      return {
        userId: row.user_id,
        accessToken: row.access_token,
        user: user,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    },
    upsertTwitchAccount: function (userId, rec) {
      const now = Date.now();
      stmts.upsertTwitch.run({
        user_id: String(userId),
        access_token: rec.accessToken,
        user_json: JSON.stringify(rec.user || {}),
        created_at: Number(rec.createdAt) || now,
        updated_at: now,
      });
    },
    deleteTwitchAccount: function (userId) {
      return stmts.deleteTwitch.run(String(userId || '')).changes > 0;
    },

    getTraktAccount: function (userId) {
      const row = stmts.getTrakt.get(String(userId || ''));
      if (!row) return null;
      let user;
      try { user = JSON.parse(row.user_json || '{}') || {}; } catch (e) { user = {}; }
      if (!user || typeof user !== 'object') user = {};
      return {
        userId: row.user_id,
        accessToken: row.access_token || '',
        refreshToken: row.refresh_token || '',
        expiresAt: Number(row.expires_at) || 0,
        scope: row.scope || '',
        user: user,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    },
    upsertTraktAccount: function (userId, rec) {
      const now = Date.now();
      stmts.upsertTrakt.run({
        user_id: String(userId),
        access_token: rec.accessToken || '',
        refresh_token: rec.refreshToken || '',
        expires_at: Number(rec.expiresAt) || 0,
        scope: rec.scope || '',
        user_json: JSON.stringify(rec.user || {}),
        created_at: Number(rec.createdAt) || now,
        updated_at: Number(rec.updatedAt) || now,
      });
    },
    updateTraktTokens: function (userId, rec) {
      stmts.updateTraktTokens.run(
        rec.accessToken || '',
        rec.refreshToken || '',
        Number(rec.expiresAt) || 0,
        rec.scope || '',
        Date.now(),
        String(userId)
      );
    },
    deleteTraktAccount: function (userId) {
      return stmts.deleteTrakt.run(String(userId || '')).changes > 0;
    },

    getPageSettings: function (userId, page) {
      const out = {};
      stmts.getSettingsForPage.all(String(userId), String(page)).forEach(function (row) {
        out[row.key] = row.value;
      });
      return out;
    },
    getAllSettings: function (userId) {
      const out = {};
      stmts.getAllSettings.all(String(userId)).forEach(function (row) {
        if (!out[row.page]) out[row.page] = {};
        out[row.page][row.key] = row.value;
      });
      return out;
    },
    putPageSettings: function (userId, page, values) {
      const now = Date.now();
      const tx = db.transaction(function () {
        Object.keys(values).forEach(function (key) {
          stmts.upsertSetting.run(String(userId), String(page), String(key), String(values[key]), now);
        });
      });
      tx();
      return store.getPageSettings(userId, page);
    },
    deleteSetting: function (userId, page, key) {
      return stmts.deleteSetting.run(String(userId), String(page), String(key)).changes > 0;
    },
    deletePageSettings: function (userId, page) {
      return stmts.deletePageSettings.run(String(userId), String(page)).changes;
    },

    getStremioAddons: function (userId) {
      return stmts.getStremioAddons.all(String(userId)).map(function (row) { return row.url; });
    },
    setStremioAddons: function (userId, urls) {
      const now = Date.now();
      const tx = db.transaction(function () {
        stmts.deleteStremioAddons.run(String(userId));
        urls.forEach(function (url) {
          stmts.insertStremioAddon.run(String(userId), String(url), now);
        });
      });
      tx();
    },
    insertStremioBackup: function (userId, id, envelope, createdAt) {
      stmts.insertBackup.run(String(id), String(userId), String(envelope), Number(createdAt) || Date.now());
    },
    getStremioBackup: function (userId, id) {
      const row = stmts.getBackup.get(String(id), String(userId));
      return row ? { id: row.id, userId: row.user_id, envelope: row.envelope, createdAt: row.created_at } : null;
    },
    deleteStremioBackup: function (userId, id) {
      return stmts.deleteBackup.run(String(id), String(userId)).changes > 0;
    },
    pruneStremioBackups: function (userId, max, cutoffMs) {
      const rows = stmts.backupsForUser.all(String(userId));
      let removed = 0;
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if ((cutoffMs && row.created_at < cutoffMs) || i >= max) {
          stmts.deleteBackup.run(row.id, String(userId));
          removed++;
        }
      }
      return removed;
    },

    getIptvSettings: function (userId) {
      const row = stmts.getIptvSettings.get(String(userId || ''));
      if (!row) return null;
      try { return JSON.parse(row.data); } catch (e) { return null; }
    },
    setIptvSettings: function (userId, data) {
      stmts.upsertIptvSettings.run(String(userId), JSON.stringify(data), Date.now());
    },
    getM3uPlaylists: function (userId) {
      const out = [];
      stmts.getM3u.all(String(userId)).forEach(function (row) {
        try {
          const parsed = JSON.parse(row.data);
          if (parsed && typeof parsed === 'object' && Array.isArray(parsed.channels)) out.push(parsed);
        } catch (e) {}
      });
      return out;
    },
    setM3uPlaylists: function (userId, playlists) {
      const tx = db.transaction(function () {
        stmts.deleteM3u.run(String(userId));
        playlists.forEach(function (p) {
          if (!p || typeof p !== 'object' || !Array.isArray(p.channels)) return;
          stmts.insertM3u.run(String(userId), String(p.id || ''), JSON.stringify(p), String(p.addedAt || ''));
        });
      });
      tx();
    },
  };
  return store;
}

let singleton = null;
function getStore() {
  if (!singleton) singleton = createStore();
  return singleton;
}

module.exports = {
  createStore: createStore,
  getStore: getStore,
  resolveDbPath: resolveDbPath,
};
