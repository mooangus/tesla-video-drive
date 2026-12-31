(function () {
  'use strict';
  // TV-side phone remote: shows a pairing QR and polls for commands from a
  // paired phone. The channel survives navigation within this tab via
  // sessionStorage, so "open on screen" links keep the remote connected.
  var SS_ID = 'tvd_remote_id';
  var SS_SECRET = 'tvd_remote_secret';
  var pollTimer = null;
  var lastSeq = 0;
  var navigatedByRemote = false;

  function savePair(id, secret) {
    try {
      sessionStorage.setItem(SS_ID, id);
      sessionStorage.setItem(SS_SECRET, secret);
    } catch (e) {}
  }
  function loadPair() {
    try {
      var id = sessionStorage.getItem(SS_ID);
      var secret = sessionStorage.getItem(SS_SECRET);
      return id && secret ? { id: id, secret: secret } : null;
    } catch (e) { return null; }
  }

  function ensureToast() {
    var t = document.getElementById('tvdRemoteToast');
    if (t) return t;
    t = document.createElement('div');
    t.id = 'tvdRemoteToast';
    t.style.cssText = 'position:fixed;left:50%;bottom:26px;transform:translateX(-50%);z-index:30000;background:#1c1c28;color:#fff;padding:12px 22px;border-radius:22px;font:500 14px system-ui,-apple-system,Segoe UI,sans-serif;box-shadow:0 8px 30px #000a;max-width:86vw;text-align:center;opacity:0;transition:opacity .25s;pointer-events:none';
    document.body.appendChild(t);
    return t;
  }
  var toastTimer = null;
  function showToast(text) {
    var t = ensureToast();
    t.textContent = text;
    t.style.opacity = '1';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.style.opacity = '0'; }, 3000);
  }

  function execute(cmd) {
    if (!cmd || !cmd.type) return;
    if (cmd.type === 'open' && cmd.payload && cmd.payload.path) {
      navigatedByRemote = true;
      var path = cmd.payload.path;
      // Enforce same-origin page navigation only (matches server's cleanPath):
      // absolute path must start with '/' and have no protocol prefix.
      if (!path || path.charAt(0) !== '/' || path.slice(0, 2) === '//') return;
      try { location.assign(path); } catch (e) { window.location = path; }
      return;
    }
    if (cmd.type === 'control') {
      var c = cmd.payload && cmd.payload.cmd;
      if (c === 'reload') { location.reload(); return; }
      if (c === 'back') { history.back(); return; }
      var p = null;
      try { p = window.TVDLastPlayer || null; } catch (e) { /* player tracking unavailable */ }
      if (c === 'pause') { try { if (p) p.pause(); } catch (e) {} showToast('Paused from phone'); return; }
      if (c === 'play') {
        try { if (p && p.resume) p.resume(); } catch (e) {}
        try { if (window.TVDMedia) window.TVDMedia.resumeAudio(p); } catch (e) {}
        showToast('Playing from phone');
        return;
      }
      return;
    }
    if (cmd.type === 'toast' && cmd.payload && cmd.payload.text) {
      showToast('Phone: ' + cmd.payload.text);
    }
  }

  function poll() {
    var pair = loadPair();
    if (!pair) return;
    var path = (location.pathname + (location.hash || '')).slice(0, 280);
    var url = '/api/remote/pending?id=' + encodeURIComponent(pair.id)
      + '&secret=' + encodeURIComponent(pair.secret)
      + '&since=' + encodeURIComponent(lastSeq)
      + '&path=' + encodeURIComponent(path);
    fetch(url, { cache: 'no-store' }).then(function (r) {
      if (r.status === 404 || r.status === 410) throw { gone: true };
      if (!r.ok) throw new Error('poll');
      return r.json();
    }).then(function (d) {
      (d.commands || []).forEach(function (cmd) {
        if (cmd.seq > lastSeq) lastSeq = cmd.seq;
        execute(cmd);
      });
      if (!navigatedByRemote) schedule(2000);
    }).catch(function (e) {
      if (e && e.gone) { clearPair(); return; }
      schedule(4000);
    });
  }
  function schedule(ms) {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = setTimeout(poll, ms || 2000);
  }
  function clearPair() {
    try { sessionStorage.removeItem(SS_ID); sessionStorage.removeItem(SS_SECRET); } catch (e) {}
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  }
  function disconnect(pair) {
    if (!pair) return;
    fetch('/api/remote/disconnect?id=' + encodeURIComponent(pair.id) + '&secret=' + encodeURIComponent(pair.secret), { method: 'POST' }).catch(function () {});
  }

  function ensureStyles() {
    if (document.getElementById('tvdRemoteStyles')) return;
    var style = document.createElement('style');
    style.id = 'tvdRemoteStyles';
    style.textContent = '.tvd-remote-backdrop{position:fixed;inset:0;z-index:10000;display:flex;align-items:center;justify-content:center;padding:18px;background:rgba(0,0,0,.78)}'
      + '.tvd-remote-dialog{position:relative;width:min(430px,100%);max-height:calc(100dvh - 36px);overflow:auto;padding:26px 22px 22px;border:1px solid #3c3c46;border-radius:20px;background:#1a1a22;color:#f5f5f7;box-shadow:0 20px 70px #000b;text-align:center;font-family:system-ui,-apple-system,Segoe UI,sans-serif}'
      + '.tvd-remote-title{margin:0 38px 8px 0;text-align:left;font-size:21px;line-height:1.3}.tvd-remote-close{position:absolute;right:13px;top:13px;width:40px;height:40px;border:0;border-radius:50%;background:#2b2b34;color:#fff;font-size:25px;cursor:pointer}'
      + '.tvd-remote-copy{margin:0 0 14px;color:#c4c4ce;text-align:left;font-size:14px;line-height:1.5}'
      + '.tvd-remote-qr{display:block;width:min(250px,70vw);height:auto;margin:8px auto 10px;padding:8px;border-radius:12px;background:#fff}'
      + '.tvd-remote-code{margin:0 0 16px;font-size:34px;font-weight:800;letter-spacing:.35em;color:#00d4ff;text-align:center}'
      + '.tvd-remote-status{min-height:22px;margin:4px 0 12px;color:#c4c4ce;font-size:14px;line-height:1.4}.tvd-remote-exp{margin:14px 0 0;color:#92929e;font-size:12px;line-height:1.45;text-align:left}';
    document.head.appendChild(style);
  }

  function openDialog() {
    ensureStyles();
    var backdrop = document.createElement('div');
    backdrop.className = 'tvd-remote-backdrop';
    var dialog = document.createElement('section');
    dialog.className = 'tvd-remote-dialog';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    var closeBtn = document.createElement('button');
    closeBtn.className = 'tvd-remote-close'; closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Close phone remote'); closeBtn.textContent = '\u00d7';
    var title = document.createElement('h2'); title.className = 'tvd-remote-title'; title.textContent = 'Phone remote';
    var copy = document.createElement('p'); copy.className = 'tvd-remote-copy';
    copy.textContent = 'Scan this QR code with your phone camera to pair a remote. Your phone can search everything, open results on this screen, and pause or resume playback.';
    var qr = document.createElement('img'); qr.className = 'tvd-remote-qr'; qr.alt = 'QR code to pair the phone remote';
    var codeEl = document.createElement('p'); codeEl.className = 'tvd-remote-code';
    var status = document.createElement('div'); status.className = 'tvd-remote-status'; status.textContent = 'Creating a secure pairing link\u2026';
    var exp = document.createElement('p'); exp.className = 'tvd-remote-exp';
    exp.textContent = 'The pairing stays connected while this screen stays open (up to 12 hours) and survives opening links from your phone. Pairing again replaces the old code.';
    dialog.appendChild(closeBtn); dialog.appendChild(title); dialog.appendChild(copy);
    dialog.appendChild(qr); dialog.appendChild(codeEl); dialog.appendChild(status); dialog.appendChild(exp);
    backdrop.appendChild(dialog);
    document.body.appendChild(backdrop);

    var closed = false;
    function close() {
      if (closed) return;
      closed = true;
      if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
      schedule(1500);
    }
    closeBtn.onclick = close;
    backdrop.addEventListener('click', function (e) { if (e.target === backdrop) close(); });

    // Replace any previous channel so the phone always pairs with the newest code.
    var old = loadPair();
    disconnect(old);
    clearPair();
    lastSeq = 0;
    fetch('/api/remote/channels', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.error || 'Could not start the remote.'); return d; }); })
      .then(function (d) {
        if (closed) return;
        savePair(d.id, d.secret);
        if (d.qr) { qr.src = d.qr; } else { qr.hidden = true; }
        codeEl.textContent = d.code || '';
        status.textContent = 'Ready. Scan the QR or enter the code at /remote/ on your phone.';
        poll();
      }).catch(function (e) { if (!closed) status.textContent = e.message || 'Could not create the QR code.'; });
  }

  window.TVDRemote = { openDialog: openDialog };

  // Resume an existing pairing (keeps the remote working after the phone
  // navigates the screen to another page).
  if (loadPair()) {
    lastSeq = 0;
    poll();
  }
})();
