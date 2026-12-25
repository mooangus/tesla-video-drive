/* Shared canvas stream player for Tesla Video Drive clients.
 * The server sends one MPEG-TS stream carrying both video and audio, so JSMpeg
 * decodes/renders video to the canvas and plays audio from the same clock. */
(function (root) {
  'use strict';

  function audioRunning(player) {
    var ctx = player && player.audioOut && player.audioOut.context;
    return !ctx || ctx.state === 'running';
  }

  function resumeAudio(player) {
    var ctx = player && player.audioOut && player.audioOut.context;
    if (!ctx || ctx.state === 'running') return Promise.resolve(true);
    if (!ctx.resume) return Promise.resolve(false);
    try {
      return ctx.resume().then(function () { return audioRunning(player); }, function () { return false; });
    } catch (e) {
      return Promise.resolve(false);
    }
  }

  function nowSeconds() {
    return (root.performance && root.performance.now ? root.performance.now() : Date.now()) / 1000;
  }

  // While an AudioContext is suspended (autoplay blocked), JSMpeg's decoded
  // audio buffers would still be scheduled into the frozen context and then all
  // play from the start after unlock, leaving audio far behind video. Skip
  // scheduling until the context runs, advancing only the wall-clock cursor so
  // currentTime/enqueuedTime stay accurate and playback resumes at the live edge.
  function guardSuspendedAudio(player) {
    var out = player && player.audioOut;
    if (!out || !out.context || typeof out.play !== 'function') return;
    var origPlay = out.play;
    var wasSuspended = false;
    out.play = function (sampleRate, left, right) {
      if (this.context && this.context.state !== 'running') {
        wasSuspended = true;
        var now = nowSeconds();
        var duration = (sampleRate && left && left.length) ? left.length / sampleRate : 0;
        if (this.wallclockStartTime < now) this.wallclockStartTime = now;
        this.wallclockStartTime += duration;
        return;
      }
      if (wasSuspended) {
        wasSuspended = false;
        this.startTime = this.context.currentTime;
        this.wallclockStartTime = nowSeconds();
      }
      return origPlay.apply(this, arguments);
    };
  }

  function createStreamPlayer(opts) {
    opts = opts || {};
    var raw = new root.JSMpeg.Player(opts.url, {
      canvas: opts.canvas,
      audio: true,
      volume: typeof opts.volume === 'number' ? opts.volume : 1,
      streaming: true,
      autoplay: true,
      reconnectInterval: 0,
      maxBufferSize: 1024 * 1024,
      audioBufferSize: 131072,
      pauseWhenHidden: false,
      preserveDrawingBuffer: true,
      onVideoDecode: function () { if (opts.onVideoDecode) opts.onVideoDecode(raw); },
    });
    guardSuspendedAudio(raw);

    // Surface the server's JSON control frames (status/offset/error). JSMpeg
    // may create its WebSocket asynchronously after the WASM module loads, so
    // hook both an already-created socket and the future source.start() call.
    var hooked = false;
    function hookSocket() {
      if (hooked || !opts.onMessage || !raw.source) return;
      var sock = raw.source.socket;
      if (!sock || typeof sock.onmessage !== 'function') return;
      hooked = true;
      var prev = sock.onmessage;
      // Keep JSMpeg's binary handler for media chunks, but consume text control
      // frames here so the TS demuxer never sees JSON.
      sock.onmessage = function (ev) {
        if (typeof ev.data === 'string') {
          try { opts.onMessage(JSON.parse(ev.data)); } catch (e) {}
          return;
        }
        return prev.call(this, ev);
      };
    }
    if (opts.onMessage && raw.source && typeof raw.source.start === 'function') {
      var origStart = raw.source.start;
      raw.source.start = function () {
        var result = origStart.apply(this, arguments);
        hookSocket();
        return result;
      };
    }
    hookSocket();

    // On browsers with an autoplay-blocked AudioContext, resume() may stay
    // pending until a gesture. Notify the UI if sound is still suspended, and
    // let any gesture unlock audio (not just the explicit sound button).
    var blocked = false;
    function markUnlocked() {
      if (!blocked) return;
      blocked = false;
      if (opts.onAudioUnlocked) opts.onAudioUnlocked();
    }
    function tryUnlock() {
      return resumeAudio(raw).then(function (ok) {
        if (ok || audioRunning(raw)) { markUnlocked(); return true; }
        return false;
      });
    }
    function onGesture() { tryUnlock(); }
    var gestureEvents = ['pointerdown', 'touchstart', 'keydown'];
    gestureEvents.forEach(function (name) {
      root.document.addEventListener(name, onGesture, { passive: true, capture: true });
    });
    var origDestroy = raw.destroy;
    raw.destroy = function () {
      gestureEvents.forEach(function (name) {
        root.document.removeEventListener(name, onGesture, { passive: true, capture: true });
      });
      return origDestroy.apply(this, arguments);
    };

    tryUnlock();
    setTimeout(function () {
      if (!audioRunning(raw)) {
        blocked = true;
        if (opts.onAudioBlocked) opts.onAudioBlocked();
      } else {
        markUnlocked();
      }
    }, 350);
    return raw;
  }

  root.TVDMedia = {
    createStreamPlayer: createStreamPlayer,
    resumeAudio: resumeAudio,
    audioRunning: audioRunning,
  };
})(window);
