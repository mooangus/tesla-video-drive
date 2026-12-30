(function () {
  'use strict';
  // Server-backed per-user page settings.
  //
  // Every page keeps its settings (codec, quality, volume, queues, recent and
  // favorite lists) in localStorage for instant synchronous reads, but the
  // server copy in the signed-in user's account is authoritative:
  //
  //  - keys are namespaced per user (tvd:<userId>:<page>:<key>) so two people
  //    sharing a browser never see each other's data;
  //  - writes are debounced and pushed to PUT /api/settings/<page>;
  //  - on load the page hydrates from GET /api/settings/<page> — when the
  //    signed-in user changed since the last visit the local cache is wiped
  //    and the page reloads with the new user's settings;
  //  - the very first run adopts the old unprefixed localStorage values and
  //    uploads them to the user's account (one-time legacy migration).
  var OWNER_KEY = 'tvd_settings_owner';
  var FLUSH_MS = 1200;

  function lsRaw(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }
  function lsWrite(key, value) {
    try {
      if (value == null) localStorage.removeItem(key);
      else localStorage.setItem(key, String(value));
    } catch (e) { /* private mode / quota: keep going with in-memory copy */ }
  }
  function lsRemove(key) {
    try { localStorage.removeItem(key); } catch (e) {}
  }

  function forPage(page, keys) {
    keys = keys || [];
    var storedOwner = lsRaw(OWNER_KEY) || '';
    var dirty = {};
    var flushTimer = null;
    var hydrating = false;

    function fullKey(key) { return 'tvd:' + (storedOwner || 'anon') + ':' + page + ':' + key; }

    function get(key, fallback) {
      var v = lsRaw(fullKey(key));
      if (v == null && !storedOwner) v = lsRaw(key); // legacy unprefixed value
      return v == null ? fallback : v;
    }

    function set(key, value) {
      var v = String(value);
      lsWrite(fullKey(key), v);
      lsRemove(key); // drop the legacy unprefixed copy, if any
      dirty[key] = v;
      scheduleFlush();
    }

    function remove(key) {
      lsWrite(fullKey(key), null);
      lsRemove(key);
      delete dirty[key];
      try {
        fetch('/api/settings/' + page + '?key=' + encodeURIComponent(key), { method: 'DELETE', cache: 'no-store' }).catch(function () {});
      } catch (e) {}
    }

    function scheduleFlush() {
      if (flushTimer) return;
      flushTimer = setTimeout(flush, FLUSH_MS);
    }

    function flush() {
      flushTimer = null;
      var payload = dirty;
      dirty = {};
      var body = JSON.stringify({ settings: payload });
      if (!Object.keys(payload).length) return;
      fetch('/api/settings/' + page, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: body,
        cache: 'no-store',
      }).then(function (r) {
        if (!r.ok) throw new Error('settings sync failed');
      }).catch(function () {
        // Offline / auth expired: keep the values for the next successful flush.
        Object.keys(payload).forEach(function (k) {
          if (!(k in dirty)) dirty[k] = payload[k];
        });
      });
    }

    function adoptLegacyValues(serverSettings) {
      // First run after the multi-user upgrade: the old unprefixed local
      // values belong to whoever used this browser last, which is normally
      // the same person signing in now. Upload them for keys the server
      // does not have yet.
      var uploaded = {};
      keys.forEach(function (k) {
        if (serverSettings[k] != null) return;
        var v = lsRaw(fullKey(k));
        if (v == null && !storedOwner) v = lsRaw(k);
        if (v == null) return;
        lsWrite(fullKey(k), v);
        uploaded[k] = v;
      });
      return uploaded;
    }

    function applyServerSettings(serverSettings) {
      keys.forEach(function (k) {
        if (serverSettings[k] != null) lsWrite(fullKey(k), serverSettings[k]);
      });
    }

    function hydrate() {
      if (hydrating) return;
      hydrating = true;
      fetch('/api/auth/me', { cache: 'no-store' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (me) {
          var uid = me && me.userId ? String(me.userId) : 'open';
          if (storedOwner === uid) return hydrateFromServer(uid, false);
          // The signed-in user changed: wipe every cached copy for this page
          // (it belongs to the previous user), then load the new user's
          // settings and reload so the page boots with the right values.
          wipeLocalKeys();
          storedOwner = uid;
          lsWrite(OWNER_KEY, uid);
          return hydrateFromServer(uid, true);
        })
        .catch(function () { hydrating = false; });
    }

    function hydrateFromServer(uid, reload) {
      return fetch('/api/settings/' + page, { cache: 'no-store' })
        .then(function (r) { return r.ok ? r.json() : { settings: {} }; })
        .then(function (d) {
          var server = (d && d.settings) || {};
          var uploaded = adoptLegacyValues(server);
          applyServerSettings(server);
          Object.assign(dirty, uploaded);
          flush();
          hydrating = false;
          if (reload && typeof location !== 'undefined' && typeof location.reload === 'function') {
            try { sessionStorage.setItem('tvd_settings_switched', '1'); } catch (e) {}
            location.reload();
          }
        })
        .catch(function () { hydrating = false; });
    }

    function wipeLocalKeys() {
      try {
        var doomed = [];
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i);
          if (k && k.indexOf('tvd:') === 0 && k.indexOf(':' + page + ':') >= 0) doomed.push(k);
        }
        doomed.forEach(lsRemove);
        keys.forEach(lsRemove); // legacy unprefixed copies too
      } catch (e) {}
    }

    if (typeof window !== 'undefined') {
      try {
        if (sessionStorage.getItem('tvd_settings_switched') === '1') sessionStorage.removeItem('tvd_settings_switched');
      } catch (e) {}
      hydrate();
    }

    return { get: get, set: set, remove: remove, flush: flush };
  }

  window.TVDUserSettings = { forPage: forPage };
}());
