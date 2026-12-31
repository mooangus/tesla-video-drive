(function () {
  'use strict';

  // Shared Trakt client: server-side PKCE (and device-code fallback) OAuth,
  // connection status, Continue-watching shelves and playback scrobbles.
  // Tokens never reach the browser; only the account summary and normalized
  // progress are returned.

  var statusCache = null;
  var listeners = [];
  var modal = null;
  var pollTimer = null;
  var activeFlow = null;
  var activeOpts = null;
  var styleAdded = false;

  function req(url, opts) {
    opts = opts || {};
    var init = { method: opts.method || 'GET', headers: { Accept: 'application/json' } };
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
      if (opts.keepalive) init.keepalive = true;
    }
    return fetch(url, init).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        if (!r.ok) {
          var err = new Error((d && d.error) || ('Request failed (' + r.status + ')'));
          err.status = r.status;
          err.data = d;
          throw err;
        }
        return d;
      });
    });
  }

  function getStatus(force) {
    if (!force && statusCache) return Promise.resolve(statusCache);
    return req('/api/trakt/status').then(function (d) {
      statusCache = d && typeof d === 'object' ? d : { configured: false, connected: false };
      return statusCache;
    }).catch(function (e) {
      statusCache = { configured: false, connected: false, error: e.message };
      return statusCache;
    });
  }

  function notify() {
    listeners.forEach(function (fn) {
      try { fn(statusCache); } catch (e) {}
    });
  }

  function onChange(fn) { if (typeof fn === 'function') listeners.push(fn); }
  function status() { return statusCache || { configured: false, connected: false }; }
  function isConnected() { return !!(statusCache && statusCache.connected); }

  function traktInfo(item) {
    return item && item.trakt && typeof item.trakt === 'object' ? item.trakt : null;
  }
  function progressOf(t) {
    var p = Number(t && t.progress);
    return isFinite(p) && p > 0 ? Math.min(100, p) : 0;
  }
  function resumeSeconds(item) {
    var t = traktInfo(item);
    if (!t) return 0;
    if (t.resume != null && Number(t.resume) > 5) return Math.floor(Number(t.resume));
    if (progressOf(t) > 0 && item) {
      var dur = Number(t.runtime || item.duration || item.runtimeSeconds || 0);
      if (dur > 0) return Math.floor(dur * progressOf(t) / 100);
    }
    return 0;
  }
  function resumeLabel(item) {
    var t = traktInfo(item);
    if (!t) return '';
    if (t.episode && t.episode.season != null && t.episode.number != null) {
      return 'S' + t.episode.season + ' E' + t.episode.number;
    }
    return '';
  }
  function badgeLabel(item) {
    var t = traktInfo(item);
    if (!t) return '';
    if (progressOf(t) > 0) {
      var ep = resumeLabel(item);
      return (ep ? ep + ' \u00b7 ' : '') + Math.round(progressOf(t)) + '%';
    }
    if (t.watched) return 'Watched';
    return '';
  }

  // Scrobble playback progress. target: { kind, ids/title/year } for movies or
  // { kind:'episode', show:{...}, episode:{season,number} } for episodes.
  function scrobble(action, progress, target) {
    if (!isConnected()) return Promise.resolve(null);
    var body = Object.assign({ action: action, progress: progress }, target || {});
    return req('/api/trakt/scrobble', { method: 'POST', body: body, keepalive: action === 'stop' })
      .then(function (d) { return d; })
      .catch(function (e) {
        if (e && e.status === 401) {
          getStatus(true).then(notify);
        }
        return null;
      });
  }

  function ensureStyle() {
    if (styleAdded) return;
    styleAdded = true;
    var css = ''
      + '.tkt-overlay{position:fixed;inset:0;z-index:200;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(0,0,0,.68)}'
      + '.tkt-modal{width:100%;max-width:460px;max-height:90vh;overflow:auto;background:#151515;border:1px solid #303030;border-radius:16px;padding:20px;box-shadow:0 18px 60px rgba(0,0,0,.6);color:#f1f1f1}'
      + '.tkt-head{display:flex;align-items:center;gap:10px;margin-bottom:8px}'
      + '.tkt-head h2{font-size:18px;font-weight:700;margin:0;flex:1}'
      + '.tkt-close{width:34px;height:34px;border-radius:50%;border:none;background:#272727;color:#f1f1f1;font-size:18px;cursor:pointer;line-height:1}'
      + '.tkt-sub{font-size:13px;line-height:1.5;color:#aaa;margin-bottom:14px}'
      + '.tkt-row{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-top:12px}'
      + '.tkt-btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;height:38px;padding:0 16px;border-radius:19px;border:none;background:#272727;color:#f1f1f1;font-size:14px;font-weight:600;cursor:pointer;text-decoration:none;font-family:inherit}'
      + '.tkt-btn.accent{background:#8b7cff;color:#101114}'
      + '.tkt-btn.danger{background:#3a1d22;color:#f0b4bf}'
      + '.tkt-btn:disabled{opacity:.5}'
      + '.tkt-code{font-size:30px;font-weight:800;letter-spacing:4px;text-align:center;margin:14px 0 6px;font-family:ui-monospace,Menlo,monospace;color:#fff}'
      + '.tkt-qr{display:block;width:220px;height:220px;margin:8px auto 12px;border-radius:12px;background:#fff;padding:8px}'
      + '.tkt-status{font-size:13px;color:#b8e7d9;min-height:20px;margin-top:10px}'
      + '.tkt-status.err{color:#f0b4bf}'
      + '.tkt-shelf{margin:0 0 18px}'
      + '.tkt-shelf-head{display:flex;align-items:baseline;gap:10px;margin:0 0 10px;font-size:15px;font-weight:700;color:#f1f1f1}'
      + '.tkt-shelf-meta{font-size:12px;font-weight:400;color:#aaa}'
      + '.tkt-shelf-row{display:flex;gap:12px;overflow-x:auto;padding:2px 0 8px;scrollbar-width:thin}'
      + '.tkt-scard{flex:none;width:148px;display:flex;flex-direction:column;gap:6px;text-align:left;background:none;border:none;padding:0;color:inherit;cursor:pointer;font:inherit;min-width:0}'
      + '.tkt-s-thumb{position:relative;aspect-ratio:16/9;border-radius:10px;overflow:hidden;background:#181818;display:flex;align-items:center;justify-content:center;color:#666;font-weight:700;font-size:20px}'
      + '.tkt-scard.poster .tkt-s-thumb{aspect-ratio:2/3}'
      + '.tkt-s-thumb img{display:block;width:100%;height:100%;object-fit:cover}'
      + '.tkt-scard.poster .tkt-s-thumb img{object-fit:cover}'
      + '.tkt-s-title{font-size:12.5px;font-weight:600;line-height:1.3;color:#f1f1f1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}'
      + '.tkt-s-meta{font-size:11px;color:#aaa;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}'
      + '.tkt-prog{height:3px;border-radius:2px;background:#303030;overflow:hidden}'
      + '.tkt-prog>i{display:block;height:100%;background:#8b7cff;border-radius:2px}'
      + '.tkt-watched-pill{display:inline-block;margin-left:8px;padding:1px 6px;border-radius:4px;background:#173b32;color:#b8e7d9;font-size:10.5px;font-weight:700;vertical-align:middle}'
      + '.tkt-progress-pill{display:inline-block;margin-left:8px;padding:1px 6px;border-radius:4px;background:#221d45;color:#c9c3ff;font-size:10.5px;font-weight:700;vertical-align:middle}'
      + '.tkt-inline-prog{height:3px;width:120px;max-width:100%;margin-top:6px;border-radius:2px;background:#303030;overflow:hidden}'
      + '.tkt-inline-prog>i{display:block;height:100%;background:#8b7cff}'
      + '.tkt-thumb-badge{position:absolute;left:6px;top:6px;z-index:2;background:rgba(0,0,0,.78);color:#fff;font-size:10.5px;font-weight:700;padding:2px 6px;border-radius:4px;line-height:1.3;max-width:calc(100% - 48px);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'
      + '.tkt-thumb-prog{position:absolute;left:0;right:0;bottom:0;height:4px;background:rgba(0,0,0,.55);z-index:2}'
      + '.tkt-thumb-prog>i{display:block;height:100%;background:#8b7cff}';
    var st = document.createElement('style');
    st.id = 'tkt-style';
    st.textContent = css;
    document.head.appendChild(st);
  }

  function stopPolling() {
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  }

  function ensureModal() {
    if (modal) return modal;
    ensureStyle();
    modal = document.createElement('div');
    modal.className = 'tkt-overlay';
    modal.hidden = true;
    modal.innerHTML = '<div class="tkt-modal" role="dialog" aria-modal="true" aria-label="Trakt account">'
      + '<div class="tkt-head"><h2>Trakt</h2><button type="button" class="tkt-close" aria-label="Close">\u00d7</button></div>'
      + '<div class="tkt-body"></div></div>';
    modal.addEventListener('click', function (e) { if (e.target === modal) closeDialog(); });
    modal.querySelector('.tkt-close').onclick = closeDialog;
    document.body.appendChild(modal);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && modal && !modal.hidden) closeDialog();
    });
    return modal;
  }

  function bodyEl() { return ensureModal().querySelector('.tkt-body'); }

  function cancelActiveFlow() {
    stopPolling();
    var flow = activeFlow;
    activeFlow = null;
    if (!flow || !flow.id) return;
    var path = flow.kind === 'pkce' ? '/api/trakt/auth/cancel' : '/api/trakt/device/cancel';
    req(path, { method: 'POST', body: { id: flow.id } }).catch(function () {});
  }

  function closeDialog() {
    cancelActiveFlow();
    if (modal) modal.hidden = true;
  }

  function finishConnected() {
    activeFlow = null;
    stopPolling();
    statusCache = null;
    return getStatus(true).then(function (fresh) {
      notify();
      if (activeOpts && typeof activeOpts.onChanged === 'function') activeOpts.onChanged('connected');
      renderAccount(fresh);
      var row = document.createElement('div');
      row.className = 'tkt-status';
      row.textContent = 'Trakt connected.';
      bodyEl().appendChild(row);
    });
  }

  function renderLoading(text) {
    var b = bodyEl();
    b.innerHTML = '';
    var p = document.createElement('div');
    p.className = 'tkt-sub';
    p.textContent = text || 'Checking Trakt connection\u2026';
    b.appendChild(p);
  }

  function renderMessage(text, err) {
    var b = bodyEl();
    b.innerHTML = '';
    var p = document.createElement('div');
    p.className = 'tkt-status' + (err ? ' err' : '');
    p.textContent = text;
    b.appendChild(p);
  }

  function renderAccount(st) {
    var b = bodyEl();
    b.innerHTML = '';
    var p = document.createElement('div');
    p.className = 'tkt-sub';
    b.appendChild(p);
    var row = document.createElement('div');
    row.className = 'tkt-row';
    b.appendChild(row);
    if (!st.configured) {
      p.textContent = 'Trakt is not configured on this server. Set TRAKT_CLIENT_ID in the server environment and restart to connect an account.';
      return;
    }
    if (st.connected) {
      var who = st.account && (st.account.username || st.account.name) ? ' as @' + (st.account.username || st.account.name) : '';
      p.textContent = 'Connected to Trakt' + who + '. Watched history and playback progress sync to IPTV Movies/Series and Stremio Movies/Series.';
      var dis = document.createElement('button');
      dis.type = 'button'; dis.className = 'tkt-btn danger'; dis.textContent = 'Disconnect Trakt';
      dis.onclick = function () {
        if (!window.confirm('Disconnect Trakt from this account?')) return;
        dis.disabled = true;
        req('/api/trakt/disconnect', { method: 'POST', body: {} }).then(function () {
          statusCache = null;
          return getStatus(true);
        }).then(function (fresh) {
          notify();
          if (activeOpts && typeof activeOpts.onChanged === 'function') activeOpts.onChanged('disconnected');
          renderAccount(fresh);
        }).catch(function (e) {
          dis.disabled = false;
          renderMessage(e.message || 'Could not disconnect Trakt', true);
        });
      };
      row.appendChild(dis);
      return;
    }
    p.textContent = 'Connect your Trakt account to see watched badges, resume partially watched titles, and keep watch history in sync across IPTV and Stremio. Sign-in uses PKCE, so no password is shared with this app.';
    var con = document.createElement('button');
    con.type = 'button'; con.className = 'tkt-btn accent'; con.textContent = 'Connect Trakt';
    con.onclick = function () { startPkceFlow(con); };
    row.appendChild(con);
    var tv = document.createElement('button');
    tv.type = 'button'; tv.className = 'tkt-btn'; tv.textContent = 'Use TV code instead';
    tv.onclick = function () { startDeviceFlow(tv); };
    row.appendChild(tv);
  }

  function startPkceFlow(btn) {
    cancelActiveFlow();
    if (btn) { btn.disabled = true; btn.textContent = 'Starting\u2026'; }
    renderMessage('Starting Trakt sign-in\u2026', false);
    var source = activeOpts && activeOpts.source ? activeOpts.source : '';
    req('/api/trakt/auth/start', { method: 'POST', body: { source: source } }).then(function (d) {
      activeFlow = {
        kind: 'pkce',
        id: d.id,
        expiresAt: Date.now() + (parseInt(d.expiresIn, 10) || 600) * 1000
      };
      renderPkce(d);
      schedulePkcePoll(activeFlow);
    }).catch(function (e) {
      if (btn) { btn.disabled = false; btn.textContent = 'Connect Trakt'; }
      renderMessage(e.message || 'Could not start Trakt sign-in', true);
    });
  }

  function renderPkce(d) {
    var b = bodyEl();
    b.innerHTML = '';
    var p = document.createElement('div');
    p.className = 'tkt-sub';
    p.textContent = 'Scan the QR code or open the Trakt sign-in link, approve access, and keep this dialog open until it completes.';
    b.appendChild(p);
    if (d.qr) {
      var qr = document.createElement('img');
      qr.className = 'tkt-qr'; qr.alt = 'Trakt sign-in QR code'; qr.src = d.qr;
      b.appendChild(qr);
    }
    var linkRow = document.createElement('div');
    linkRow.className = 'tkt-row';
    var link = document.createElement('a');
    link.className = 'tkt-btn accent';
    link.href = d.authorizeUrl || 'https://auth.trakt.tv/oauth/authorize';
    link.target = '_blank'; link.rel = 'noopener noreferrer';
    link.textContent = 'Open Trakt sign-in';
    linkRow.appendChild(link);
    var cancel = document.createElement('button');
    cancel.type = 'button'; cancel.className = 'tkt-btn'; cancel.textContent = 'Cancel';
    cancel.onclick = function () { closeDialog(); renderAccount(status()); openDialog(activeOpts); };
    linkRow.appendChild(cancel);
    b.appendChild(linkRow);
    var st = document.createElement('div');
    st.className = 'tkt-status'; st.id = 'tktPkceStatus';
    st.textContent = 'Waiting for Trakt approval\u2026';
    b.appendChild(st);
    var altRow = document.createElement('div');
    altRow.className = 'tkt-row';
    var tv = document.createElement('button');
    tv.type = 'button'; tv.className = 'tkt-btn'; tv.textContent = 'Use TV code instead';
    tv.onclick = function () { startDeviceFlow(tv); };
    altRow.appendChild(tv);
    b.appendChild(altRow);
  }

  function setPkceStatus(text, err) {
    var n = document.getElementById('tktPkceStatus');
    if (!n) return;
    n.textContent = text;
    n.className = 'tkt-status' + (err ? ' err' : '');
  }

  function schedulePkcePoll(flow) {
    stopPolling();
    pollTimer = setTimeout(function () {
      pollTimer = null;
      if (!activeFlow || activeFlow !== flow) return;
      if (flow.expiresAt <= Date.now()) { setPkceStatus('Sign-in expired. Close and try again.', true); return; }
      req('/api/trakt/auth/status?id=' + encodeURIComponent(flow.id)).then(function (d) {
        if (!activeFlow || activeFlow !== flow) return;
        if (d.status === 'pending') {
          setPkceStatus('Waiting for Trakt approval\u2026');
          schedulePkcePoll(flow);
          return;
        }
        if (d.status === 'connected') {
          finishConnected();
          return;
        }
        activeFlow = null;
        setPkceStatus(d.error || 'Trakt sign-in failed.', true);
        var row = bodyEl().querySelector('.tkt-row');
        if (row) {
          var again = document.createElement('button');
          again.type = 'button'; again.className = 'tkt-btn accent'; again.textContent = 'Try again';
          again.onclick = function () { startPkceFlow(again); };
          row.replaceChild(again, row.querySelector('a') || row.firstChild);
        }
      }).catch(function (e) {
        if (!activeFlow || activeFlow !== flow) return;
        if (e && (e.status === 404 || e.status === 410)) {
          activeFlow = null;
          setPkceStatus(e.message || 'Sign-in expired. Try again.', true);
          return;
        }
        setPkceStatus(e.message || 'Waiting for Trakt approval\u2026', true);
        schedulePkcePoll(flow);
      });
    }, 2000);
  }

  function startDeviceFlow(btn) {
    cancelActiveFlow();
    if (btn) { btn.disabled = true; btn.textContent = 'Starting\u2026'; }
    renderMessage('Requesting a Trakt sign-in code\u2026', false);
    req('/api/trakt/device/start', { method: 'POST', body: {} }).then(function (d) {
      activeFlow = {
        kind: 'device',
        id: d.id,
        interval: Math.max(5, parseInt(d.interval, 10) || 5),
        expiresAt: Date.now() + (parseInt(d.expiresIn, 10) || 600) * 1000
      };
      renderDevice(d);
      schedulePoll(activeFlow);
    }).catch(function (e) {
      if (btn) { btn.disabled = false; btn.textContent = 'Use TV code instead'; }
      renderMessage(e.message || 'Could not start Trakt sign-in', true);
    });
  }

  function renderDevice(d) {
    var b = bodyEl();
    b.innerHTML = '';
    var p = document.createElement('div');
    p.className = 'tkt-sub';
    p.textContent = 'On your phone or computer, open the verification link below and enter this code (or scan the QR code). Keep this dialog open until it completes.';
    b.appendChild(p);
    var code = document.createElement('div');
    code.className = 'tkt-code';
    code.textContent = d.userCode || '';
    b.appendChild(code);
    if (d.qr) {
      var qr = document.createElement('img');
      qr.className = 'tkt-qr'; qr.alt = 'Trakt verification QR code'; qr.src = d.qr;
      b.appendChild(qr);
    }
    var linkRow = document.createElement('div');
    linkRow.className = 'tkt-row';
    var link = document.createElement('a');
    link.className = 'tkt-btn accent';
    link.href = d.verificationUrl || 'https://auth.trakt.tv/activate';
    link.target = '_blank'; link.rel = 'noopener noreferrer';
    link.textContent = 'Open Trakt activation page';
    linkRow.appendChild(link);
    var cancel = document.createElement('button');
    cancel.type = 'button'; cancel.className = 'tkt-btn'; cancel.textContent = 'Cancel';
    cancel.onclick = function () { closeDialog(); renderAccount(status()); openDialog(activeOpts); };
    linkRow.appendChild(cancel);
    b.appendChild(linkRow);
    var st = document.createElement('div');
    st.className = 'tkt-status'; st.id = 'tktDeviceStatus';
    st.textContent = 'Waiting for authorization\u2026';
    b.appendChild(st);
  }

  function setDeviceStatus(text, err) {
    var n = document.getElementById('tktDeviceStatus');
    if (!n) return;
    n.textContent = text;
    n.className = 'tkt-status' + (err ? ' err' : '');
  }

  function schedulePoll(flow) {
    stopPolling();
    var delay = Math.max(5, flow.interval || 5) * 1000;
    pollTimer = setTimeout(function () {
      pollTimer = null;
      if (!activeFlow || activeFlow !== flow) return;
      if (flow.expiresAt <= Date.now()) { setDeviceStatus('Code expired. Close and start again.', true); return; }
      req('/api/trakt/device/status?id=' + encodeURIComponent(flow.id)).then(function (d) {
        if (!activeFlow || activeFlow !== flow) return;
        if (d.status === 'pending') {
          if (d.interval) flow.interval = Math.max(5, parseInt(d.interval, 10) || flow.interval);
          setDeviceStatus('Waiting for authorization\u2026');
          schedulePoll(flow);
          return;
        }
        if (d.status === 'connected') {
          finishConnected();
          return;
        }
        activeFlow = null;
        setDeviceStatus(d.error || 'Trakt sign-in failed.', true);
        var row = bodyEl().querySelector('.tkt-row');
        if (row) {
          var again = document.createElement('button');
          again.type = 'button'; again.className = 'tkt-btn accent'; again.textContent = 'Try again';
          again.onclick = function () { startDeviceFlow(again); };
          row.replaceChild(again, row.querySelector('a') || row.firstChild);
        }
      }).catch(function (e) {
        if (!activeFlow || activeFlow !== flow) return;
        setDeviceStatus(e.message || 'Waiting for authorization\u2026', true);
        schedulePoll(flow);
      });
    }, delay);
  }

  function openDialog(opts) {
    activeOpts = opts || {};
    ensureModal();
    modal.hidden = false;
    renderLoading('Checking Trakt connection\u2026');
    getStatus(true).then(renderAccount);
  }

  function renderShelf(container, opts) {
    opts = opts || {};
    if (!container) return Promise.resolve([]);
    return getStatus().then(function (st) {
      if (!st.connected) { container.hidden = true; container.innerHTML = ''; return []; }
      var type = opts.type === 'series' || opts.type === 'show' || opts.type === 'shows' ? 'series' : 'movie';
      return req('/api/trakt/continue?source=' + encodeURIComponent(opts.source || 'stremio') + '&type=' + type).then(function (d) {
        var items = (d && Array.isArray(d.items)) ? d.items : [];
        container.innerHTML = '';
        if (!items.length) { container.hidden = true; return []; }
        container.hidden = false;
        var head = document.createElement('div');
        head.className = 'tkt-shelf-head';
        head.appendChild(document.createTextNode('Continue watching on Trakt'));
        var meta = document.createElement('span');
        meta.className = 'tkt-shelf-meta';
        meta.textContent = items.length + ' title' + (items.length === 1 ? '' : 's');
        head.appendChild(meta);
        container.appendChild(head);
        var row = document.createElement('div');
        row.className = 'tkt-shelf-row';
        items.forEach(function (item) {
          var tr = traktInfo(item) || {};
          var btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'tkt-scard' + (opts.poster ? ' poster' : '');
          var thumb = document.createElement('div');
          thumb.className = 'tkt-s-thumb';
          var imgSrc = item.poster || item.logo || '';
          if (imgSrc) {
            var img = document.createElement('img');
            img.loading = 'lazy'; img.alt = ''; img.referrerPolicy = 'no-referrer'; img.src = imgSrc;
            img.onerror = function () { img.remove(); thumb.textContent = (item.name || '?').charAt(0).toUpperCase(); };
            thumb.appendChild(img);
          } else {
            thumb.textContent = (item.name || '?').charAt(0).toUpperCase();
          }
          btn.appendChild(thumb);
          var title = document.createElement('div');
          title.className = 'tkt-s-title';
          title.textContent = item.name || 'Untitled';
          btn.appendChild(title);
          var bits = [];
          var ep = resumeLabel(item);
          if (ep) bits.push(ep);
          var pr = progressOf(tr);
          if (pr > 0) bits.push(Math.round(pr) + '% watched');
          else if (tr.watched) bits.push('Watched');
          var sub = document.createElement('div');
          sub.className = 'tkt-s-meta';
          sub.textContent = bits.join(' \u00b7 ') || (item.releaseInfo || '');
          btn.appendChild(sub);
          if (pr > 0) {
            var bar = document.createElement('div');
            bar.className = 'tkt-prog';
            var fill = document.createElement('i');
            fill.style.width = pr.toFixed(1) + '%';
            bar.appendChild(fill);
            btn.appendChild(bar);
          }
          btn.onclick = function () { if (typeof opts.onPick === 'function') opts.onPick(item); };
          row.appendChild(btn);
        });
        container.appendChild(row);
        return items;
      }).catch(function () {
        container.hidden = true; container.innerHTML = ''; return [];
      });
    });
  }

  window.TVDTrakt = {
    getStatus: getStatus,
    status: status,
    isConnected: isConnected,
    onChange: onChange,
    openDialog: openDialog,
    scrobble: scrobble,
    renderShelf: renderShelf,
    traktInfo: traktInfo,
    progressOf: progressOf,
    resumeSeconds: resumeSeconds,
    resumeLabel: resumeLabel,
    badgeLabel: badgeLabel
  };
})();
