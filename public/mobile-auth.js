(function () {
  'use strict';
  var active = null;

  function ensureStyles() {
    if (document.getElementById('tvdMobileAuthStyles')) return;
    var style = document.createElement('style');
    style.id = 'tvdMobileAuthStyles';
    style.textContent = '.tvd-ma-backdrop{position:fixed;inset:0;z-index:10000;display:flex;align-items:center;justify-content:center;padding:18px;background:rgba(0,0,0,.78)}'
      + '.tvd-ma-dialog{position:relative;width:min(430px,100%);max-height:calc(100dvh - 36px);overflow:auto;padding:26px 22px 22px;border:1px solid #3c3c46;border-radius:20px;background:#1a1a22;color:#f5f5f7;box-shadow:0 20px 70px #000b;text-align:center;font-family:system-ui,-apple-system,Segoe UI,sans-serif}'
      + '.tvd-ma-title{margin:0 38px 8px 0;text-align:left;font-size:21px;line-height:1.3}.tvd-ma-close{position:absolute;right:13px;top:13px;width:40px;height:40px;border:0;border-radius:50%;background:#2b2b34;color:#fff;font-size:25px;cursor:pointer}'
      + '.tvd-ma-copy{margin:0 0 16px;color:#c4c4ce;text-align:left;font-size:14px;line-height:1.5}.tvd-ma-qr{display:block;width:min(280px,76vw);height:auto;margin:10px auto 16px;padding:8px;border-radius:12px;background:#fff}.tvd-ma-status{min-height:22px;margin:6px 0 14px;color:#c4c4ce;font-size:14px;line-height:1.4}.tvd-ma-direct{display:flex;min-height:46px;align-items:center;justify-content:center;padding:10px 14px;border:1px solid #555561;border-radius:12px;color:#fff;font-size:14px;font-weight:650;text-decoration:none}.tvd-ma-direct:active,.tvd-ma-close:active{opacity:.75}.tvd-ma-exp{margin:14px 0 0;color:#92929e;font-size:12px;line-height:1.45}.tvd-ma-dialog[data-provider="youtube"] .tvd-ma-title{color:#ff5148}.tvd-ma-dialog[data-provider="twitch"] .tvd-ma-title{color:#b99aff}';
    document.head.appendChild(style);
  }

  function open(provider, options) {
    options = options || {};
    provider = provider === 'youtube' ? 'youtube' : 'twitch';
    var name = provider === 'youtube' ? 'Google / YouTube' : 'Twitch';
    var directUrl = options.directUrl || (provider === 'youtube' ? '/api/youtube/login' : '/api/twitch/login');
    if (active) active.close(true);
    ensureStyles();

    var backdrop = document.createElement('div');
    backdrop.className = 'tvd-ma-backdrop';
    backdrop.setAttribute('role', 'presentation');
    var dialog = document.createElement('section');
    dialog.className = 'tvd-ma-dialog';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'tvdMaTitle');
    dialog.dataset.provider = provider;
    var closeBtn = document.createElement('button');
    closeBtn.className = 'tvd-ma-close'; closeBtn.type = 'button'; closeBtn.setAttribute('aria-label', 'Close sign-in'); closeBtn.textContent = '\u00d7';
    var title = document.createElement('h2'); title.className = 'tvd-ma-title'; title.id = 'tvdMaTitle'; title.textContent = 'Sign in to ' + name;
    var copy = document.createElement('p'); copy.className = 'tvd-ma-copy'; copy.textContent = 'Scan this QR code with your phone camera. Approve access on your phone, and this screen will sign in automatically.';
    var qr = document.createElement('img'); qr.className = 'tvd-ma-qr'; qr.alt = 'QR code to sign in to ' + name + ' on your phone'; qr.hidden = true;
    var status = document.createElement('div'); status.className = 'tvd-ma-status'; status.setAttribute('role', 'status'); status.textContent = 'Creating a secure sign-in link…';
    var direct = document.createElement('a'); direct.className = 'tvd-ma-direct'; direct.href = directUrl; direct.textContent = 'Continue on this device';
    var expiry = document.createElement('p'); expiry.className = 'tvd-ma-exp'; expiry.textContent = 'The QR code expires after 10 minutes. Your provider password is never entered on this screen.';
    dialog.appendChild(closeBtn); dialog.appendChild(title); dialog.appendChild(copy); dialog.appendChild(qr); dialog.appendChild(status); dialog.appendChild(direct); dialog.appendChild(expiry); backdrop.appendChild(dialog); document.body.appendChild(backdrop);

    var pair = null, timer = null, closed = false, completed = false;
    var keyHandler = function (e) { if (e.key === 'Escape' && !closed) closeDialog(false); };
    function stopTimer() { if (timer) { clearTimeout(timer); timer = null; } }
    function cancelPair() {
      if (!pair || completed) return;
      fetch('/api/mobile-auth/cancel?id=' + encodeURIComponent(pair.id), { method: 'POST', headers: { Authorization: 'Bearer ' + pair.pollToken }, credentials: 'same-origin' }).catch(function () {});
    }
    function closeDialog(silent) {
      if (closed) return;
      closed = true; stopTimer(); cancelPair(); document.removeEventListener('keydown', keyHandler);
      if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
      if (active && active.dialog === dialog) active = null;
      if (!silent && options.onClose) options.onClose();
    }
    function poll() {
      if (closed || !pair) return;
      fetch('/api/mobile-auth/status?id=' + encodeURIComponent(pair.id), { headers: { Authorization: 'Bearer ' + pair.pollToken }, credentials: 'same-origin', cache: 'no-store' })
        .then(function (r) {
          if (r.status === 410) throw new Error('This QR code expired. Close this window and try again.');
          if (r.status === 401) throw new Error('Sign-in link could not be verified. Please try again.');
          if (!r.ok) throw new Error('Waiting for sign-in…');
          return r.json();
        }).then(function (data) {
          if (closed) return;
          if (data.status === 'complete') {
            completed = true; stopTimer(); status.textContent = 'Signed in. Finishing up…';
            closeDialog(true);
            if (options.onComplete) options.onComplete(provider);
            return;
          }
          if (data.status === 'failed') status.textContent = 'Sign-in was cancelled on your phone. You can scan again or continue here.';
          else status.textContent = 'Waiting for you to approve sign-in on your phone…';
          timer = setTimeout(poll, 1600);
        }).catch(function (e) {
          if (closed) return;
          if (/expired|could not be verified/.test(e.message)) { status.textContent = e.message; stopTimer(); return; }
          status.textContent = 'Connection interrupted; reconnecting…';
          timer = setTimeout(poll, 2600);
        });
    }
    closeBtn.onclick = function () { closeDialog(false); };
    backdrop.addEventListener('click', function (e) { if (e.target === backdrop) closeDialog(false); });
    document.addEventListener('keydown', keyHandler);
    active = { dialog: dialog, close: closeDialog };

    fetch('/api/mobile-auth/start?provider=' + encodeURIComponent(provider), { method: 'POST', credentials: 'same-origin', cache: 'no-store' })
      .then(function (r) { return r.json().then(function (data) { if (!r.ok) throw new Error(data.error || 'Could not start sign-in.'); return data; }); })
      .then(function (data) {
        if (closed) return;
        pair = data;
        qr.src = data.qr; qr.hidden = false;
        status.textContent = 'Ready. Scan the code with your phone camera.';
        poll();
      }).catch(function (e) { if (!closed) status.textContent = e.message || 'Could not create the QR code. Try continuing on this device.'; });
    closeBtn.focus();
    return { close: closeDialog };
  }

  window.TVDMobileAuth = { open: open };
})();
