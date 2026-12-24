/* WebCodecs H.264 Annex-B canvas player for Tesla Video Drive.
 * Receives raw H.264 Annex B over WebSocket (ffmpeg -f h264) and renders
 * decoded frames to a canvas with a paced render queue (no fast-forward
 * bursts). Falls back via options.onFallback when WebCodecs is unusable. */
(function (root) {
  'use strict';

  var FRAME_US = 43478; // ~23 fps

  function canUse() {
    return typeof root.VideoDecoder === 'function' && typeof root.EncodedVideoChunk === 'function';
  }

  function concat(chunks) {
    var total = 0, i;
    for (i = 0; i < chunks.length; i++) total += chunks[i].length;
    var out = new Uint8Array(total), off = 0;
    for (i = 0; i < chunks.length; i++) { out.set(chunks[i], off); off += chunks[i].length; }
    return out;
  }

  function splitNalUnits(buffer) {
    var units = [];
    var i = 0, n = buffer.length, start = -1;
    function startCodeLen(pos) {
      if (pos + 3 < n && buffer[pos] === 0 && buffer[pos + 1] === 0 && buffer[pos + 2] === 0 && buffer[pos + 3] === 1) return 4;
      if (pos + 2 < n && buffer[pos] === 0 && buffer[pos + 1] === 0 && buffer[pos + 2] === 1) return 3;
      return 0;
    }
    while (i < n) {
      var len = startCodeLen(i);
      if (len) {
        if (start >= 0) units.push(buffer.slice(start, i));
        start = i;
        i += len;
      } else {
        i++;
      }
    }
    if (start >= 0) units.push(buffer.slice(start, n));
    return units;
  }

  function nalType(nal) {
    var i = 0;
    if (nal.length > 4 && nal[0] === 0 && nal[1] === 0 && nal[2] === 0 && nal[3] === 1) i = 4;
    else if (nal.length > 3 && nal[0] === 0 && nal[1] === 0 && nal[2] === 1) i = 3;
    return nal[i] & 0x1f;
  }

  function nalBody(nal) {
    if (nal.length > 4 && nal[0] === 0 && nal[1] === 0 && nal[2] === 0 && nal[3] === 1) return nal.slice(4);
    if (nal.length > 3 && nal[0] === 0 && nal[1] === 0 && nal[2] === 1) return nal.slice(3);
    return nal;
  }

  // avc1.PPCCLL from the SPS: profile_idc, constraint flags, level_idc.
  function spsCodecString(sps) {
    var b = nalBody(sps);
    if (b.length < 4) return 'avc1.42E01F';
    function h(n) { var s = (n & 0xff).toString(16).toUpperCase(); return s.length < 2 ? '0' + s : s; }
    return 'avc1.' + h(b[1]) + h(b[2]) + h(b[3]);
  }

  function Player(opts) {
    this.url = opts.url;
    this.canvas = opts.canvas;
    this.ctx = this.canvas.getContext('2d');
    this.onStatus = opts.onStatus || function () {};
    this.onError = opts.onError || function () {};
    this.onFrame = opts.onFrame || function () {};
    this.onFallback = opts.onFallback || function () {};
    this.ws = null;
    this.decoder = null;
    this.configured = false;
    this.closed = false;
    this.failed = false;
    this.sps = null;
    this.pps = null;
    this.gotKey = false;
    this.ts = 0;
    this.frameCount = 0;
    this.currentTime = null; // wall-clock since first rendered frame (set on first draw)
    this._buf = [];
    this._bufLen = 0;
    this._queue = [];
    this._raf = false;
    this._firstFrameAt = 0;
    this.source = { socket: null };
  }

  Player.prototype.destroy = function () {
    this.closed = true;
    var q = this._queue;
    this._queue = [];
    for (var i = 0; i < q.length; i++) { try { q[i].close(); } catch (e) {} }
    if (this.ws) {
      try { this.ws.onclose = null; this.ws.onmessage = null; this.ws.onerror = null; this.ws.close(); } catch (e) {}
      this.ws = null;
    }
    this.source.socket = null;
    if (this.decoder) { try { this.decoder.close(); } catch (e) {} this.decoder = null; }
    this._buf = [];
    this._bufLen = 0;
  };

  Player.prototype._fail = function (msg) {
    if (this.closed || this.failed) return;
    this.failed = true;
    this.destroy();
    this.onFallback(new Error(msg || 'WebCodecs playback failed'));
  };

  Player.prototype._configure = function () {
    if (this.configured) return true;
    if (!this.sps) return false;
    var self = this;
    var codec = spsCodecString(this.sps);
    var dec;
    try {
      dec = new root.VideoDecoder({
        output: function (frame) { self._enqueue(frame); },
        error: function (e) { self._fail(e && e.message ? e.message : 'Video decode error'); },
      });
    } catch (e) {
      this._fail(e.message || 'VideoDecoder unavailable');
      return false;
    }
    var ok = false;
    var configs = [
      { codec: codec, optimizeForLatency: true, avc: { format: 'annexb' } },
      { codec: codec, optimizeForLatency: true },
      { codec: 'avc1.42E01F', optimizeForLatency: true, avc: { format: 'annexb' } },
    ];
    for (var i = 0; i < configs.length && !ok; i++) {
      try { dec.configure(configs[i]); ok = true; } catch (e) {}
    }
    if (!ok) {
      try { dec.close(); } catch (e) {}
      this._fail('H.264 decoder configuration not supported');
      return false;
    }
    this.decoder = dec;
    this.configured = true;
    return true;
  };

  // Paced rendering: frames are drawn on rAF from a short queue so bursty
  // network delivery cannot fast-forward playback; decoding that runs ahead
  // of the render clock drops to the live edge instead of building latency.
  Player.prototype._enqueue = function (frame) {
    if (this.closed) { try { frame.close(); } catch (e) {} return; }
    this._queue.push(frame);
    while (this._queue.length > 3) { try { this._queue.shift().close(); } catch (e) {} }
    this._scheduleRender();
  };

  Player.prototype._scheduleRender = function () {
    if (this._raf || this.closed) return;
    this._raf = true;
    var self = this;
    root.requestAnimationFrame(function () { self._renderTick(); });
  };

  Player.prototype._renderTick = function () {
    this._raf = false;
    if (this.closed) return;
    var q = this._queue;
    if (q.length) {
      var frame = q.shift();
      try {
        if (this.canvas.width !== frame.displayWidth || this.canvas.height !== frame.displayHeight) {
          this.canvas.width = frame.displayWidth;
          this.canvas.height = frame.displayHeight;
        }
        this.ctx.drawImage(frame, 0, 0, this.canvas.width, this.canvas.height);
        this.frameCount++;
        if (!this._firstFrameAt) this._firstFrameAt = Date.now();
        // JSMpeg-compatible position: 0 at the first decoded frame, advancing
        // with the wall clock. The paced render queue keeps this smooth, which
        // is what prevents the old repeated-seek echo.
        this.currentTime = (Date.now() - this._firstFrameAt) / 1000;
        this.onFrame(frame);
      } catch (e) {}
      try { frame.close(); } catch (e) {}
    }
    if (q.length) this._scheduleRender();
  };

  Player.prototype._decodeAu = function (units) {
    if (this.closed) return;
    var i, type, hasKey = false, hasVcl = false;
    for (i = 0; i < units.length; i++) {
      type = nalType(units[i]);
      if (type === 7) this.sps = units[i];
      else if (type === 8) this.pps = units[i];
      else if (type === 5) { hasKey = true; hasVcl = true; }
      else if (type === 1) hasVcl = true;
    }
    if (!hasVcl) return;
    if (!this.gotKey) {
      if (!hasKey) return; // drop the partial GOP before the first keyframe
      if (!this._configure()) return;
      this.gotKey = true;
    }
    if (!this.decoder || this.decoder.state !== 'configured') return;
    // If the decoder is backed up (bursty delivery), let it drain before
    // feeding more deltas; always allow keyframes so the stream can resync.
    var qsz = 0;
    try { qsz = this.decoder.decodeQueueSize; } catch (e) {}
    if (qsz > 12 && !hasKey) return;
    for (i = 0; i < units.length; i++) {
      type = nalType(units[i]);
      if (type !== 1 && type !== 5 && type !== 7 && type !== 8) continue;
      try {
        var chunk = new root.EncodedVideoChunk({
          type: type === 5 ? 'key' : 'delta',
          timestamp: this.ts,
          data: units[i],
        });
        this.ts += FRAME_US;
        this.decoder.decode(chunk);
      } catch (e) {
        this._fail('WebCodecs could not decode the H.264 stream');
        return;
      }
    }
  };

  Player.prototype._handleData = function (data) {
    if (this.closed) return;
    var chunk = new Uint8Array(data);
    if (!chunk.length) return;
    this._buf.push(chunk);
    this._bufLen += chunk.length;
    if (this._bufLen > 2 * 1024 * 1024) {
      this._buf = [concat(this._buf)];
      this._bufLen = this._buf[0].length;
    }
    var buf = this._buf.length === 1 ? this._buf[0] : concat(this._buf);
    var nals = splitNalUnits(buf);
    if (nals.length < 2) { this._buf = [buf]; this._bufLen = buf.length; return; }
    var complete = nals.slice(0, nals.length - 1);
    var tail = nals[nals.length - 1];
    this._buf = [tail];
    this._bufLen = tail.length;

    var au = [];
    for (var i = 0; i < complete.length; i++) {
      var type = nalType(complete[i]);
      if ((type === 1 || type === 5) && au.length) {
        var hasVcl = false;
        for (var j = 0; j < au.length; j++) { var t = nalType(au[j]); if (t === 1 || t === 5) { hasVcl = true; break; } }
        if (hasVcl) { this._decodeAu(au); au = []; }
      }
      au.push(complete[i]);
    }
    if (au.length) this._decodeAu(au);
  };

  Player.prototype.start = function () {
    var self = this;
    if (!canUse()) { this._fail('WebCodecs is not available'); return; }
    this.onStatus('Connecting video stream…');
    var ws;
    try { ws = new root.WebSocket(this.url); } catch (e) { this._fail('WebSocket unavailable'); return; }
    this.ws = ws;
    this.source.socket = ws;
    ws.binaryType = 'arraybuffer';
    ws.onmessage = function (ev) {
      if (self.closed) return;
      if (typeof ev.data === 'string') {
        try {
          var m = JSON.parse(ev.data);
          if (m && m.type === 'error') self.onError(m.message || 'Stream error');
          else if (m && m.type === 'status') self.onStatus(m.message || '');
          else if (m && m.type === 'offset' && self.onOffset) self.onOffset(m.offset || 0);
        } catch (e) {}
        return;
      }
      self._handleData(ev.data);
    };
    ws.onerror = function () { /* close will follow */ };
    ws.onclose = function () {
      if (!self.closed) { self.closed = true; self.onError('__closed__'); }
    };
  };

  root.TVDWebCodecsPlayer = { canUse: canUse, Player: Player };
})(window);
