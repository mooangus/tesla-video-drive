/* Minimal WebCodecs H.264 Annex-B canvas player for Tesla Video Drive.
 * Expects raw H.264 Annex B bytes over WebSocket (ffmpeg -f h264).
 * Falls back by calling options.onFallback(error). */
(function (root) {
  'use strict';

  function canUse() {
    return typeof root.VideoDecoder === 'function' && typeof root.EncodedVideoChunk === 'function';
  }

  function splitNalUnits(buffer) {
    // buffer is Uint8Array containing Annex B start codes.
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
    // nal includes start code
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

  function concat(chunks) {
    var total = 0, i;
    for (i = 0; i < chunks.length; i++) total += chunks[i].length;
    var out = new Uint8Array(total), off = 0;
    for (i = 0; i < chunks.length; i++) { out.set(chunks[i], off); off += chunks[i].length; }
    return out;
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
    this.pending = [];
    this.sps = null;
    this.pps = null;
    this.frameCount = 0;
    this.ts = 0;
    this.currentTime = null;
    this._startWall = 0;
    this._buf = [];
    this._bufLen = 0;
    this.source = { socket: null };
  }

  Player.prototype.destroy = function () {
    this.closed = true;
    if (this.ws) { try { this.ws.onclose = null; this.ws.onmessage = null; this.ws.onerror = null; this.ws.close(); } catch (e) {} this.ws = null; }
    if (this.decoder) { try { this.decoder.close(); } catch (e) {} this.decoder = null; }
    this.pending = [];
    this._buf = [];
    this._bufLen = 0;
  };

  Player.prototype._fail = function (msg) {
    if (this.closed) return;
    var err = new Error(msg || 'WebCodecs playback failed');
    this.destroy();
    this.onFallback(err);
  };

  Player.prototype._configure = function () {
    if (this.configured || !this.sps || !this.pps) return false;
    var self = this;
    var desc = concat([this.sps, this.pps]); // annexb description
    try {
      this.decoder = new root.VideoDecoder({
        output: function (frame) {
          if (self.closed) { try { frame.close(); } catch (e) {} return; }
          try {
            if (self.canvas.width !== frame.displayWidth || self.canvas.height !== frame.displayHeight) {
              self.canvas.width = frame.displayWidth;
              self.canvas.height = frame.displayHeight;
            }
            self.ctx.drawImage(frame, 0, 0, self.canvas.width, self.canvas.height);
        self.frameCount++;
        // Leave currentTime null so legacy aggressive A/V sync loops don't seek audio into loops.
        // WebCodecs output is rendered in realtime; audio is a separate live MP3 stream.
        self.onFrame(frame);
          } catch (e) {}
          try { frame.close(); } catch (e) {}
        },
        error: function (e) { self._fail(e && e.message ? e.message : 'Video decode error'); }
      });
      var config = {
        codec: 'avc1.42E01F',
        optimizeForLatency: true,
      };
      // Try annexb first (Chrome 106+ / some WebKit builds), then avc.
      var tryConfigs = [
        { codec: 'avc1.42E01F', optimizeForLatency: true, avc: { format: 'annexb' } },
        { codec: 'avc1.42001f', optimizeForLatency: true, avc: { format: 'annexb' } },
        { codec: 'avc1.42E01F', optimizeForLatency: true },
      ];
      var configured = false;
      for (var i = 0; i < tryConfigs.length && !configured; i++) {
        try {
          this.decoder.configure(tryConfigs[i]);
          configured = true;
          this._config = tryConfigs[i];
        } catch (e) {}
      }
      if (!configured) { this._fail('H.264 decoder configuration not supported'); return false; }
      this.configured = true;
      return true;
    } catch (e) {
      this._fail(e.message || 'VideoDecoder unavailable');
      return false;
    }
  };

  Player.prototype._decodeNal = function (nal) {
    if (this.closed || !this.decoder || this.decoder.state !== 'configured') return;
    var type = nalType(nal);
    if (type === 9) return; // access unit delimiter
    var isKey = type === 5;
    try {
      var chunk = new root.EncodedVideoChunk({
        type: isKey ? 'key' : 'delta',
        timestamp: this.ts,
        data: nal,
      });
      this.ts += 33333; // ~30fps
      this.decoder.decode(chunk);
    } catch (e) {
      // If annexb format is not accepted, fall back.
      this._fail('WebCodecs could not decode H.264 stream');
    }
  };

  Player.prototype._flushAccessUnit = function (units) {
    if (this.closed || !units.length) return;
    var i, nal, type;
    var hasVcl = false;
    for (i = 0; i < units.length; i++) {
      nal = units[i];
      type = nalType(nal);
      if (type === 7) this.sps = nal;
      else if (type === 8) this.pps = nal;
      else if (type === 5 || type === 1) hasVcl = true;
    }
    if (!this.configured) {
      if (!this.sps || !this.pps) { this.pending = this.pending.concat(units); return; }
      if (!this._configure()) return;
      var pending = this.pending.concat(units);
      this.pending = [];
      units = pending;
    }
    if (!hasVcl) return;
    for (i = 0; i < units.length; i++) this._decodeNal(units[i]);
  };

  Player.prototype._handleData = function (data) {
    if (this.closed) return;
    var chunk = new Uint8Array(data);
    if (!chunk.length) return;
    // Append to buffer and split into NAL units. Keep last partial NAL buffered.
    this._buf.push(chunk);
    this._bufLen += chunk.length;
    if (this._bufLen > 2 * 1024 * 1024) {
      // safety cap
      this._buf = [concat(this._buf)];
      this._bufLen = this._buf[0].length;
    }
    var buf = this._buf.length === 1 ? this._buf[0] : concat(this._buf);
    var nals = splitNalUnits(buf);
    if (nals.length < 2) { this._buf = [buf]; this._bufLen = buf.length; return; }
    // Keep last NAL as it may be incomplete.
    var complete = nals.slice(0, nals.length - 1);
    var tail = nals[nals.length - 1];
    this._buf = [tail];
    this._bufLen = tail.length;

    // Group into access units by VCL NAL boundaries (simple: flush on IDR/non-IDR).
    var au = [];
    for (var i = 0; i < complete.length; i++) {
      var nal = complete[i];
      var type = nalType(nal);
      if ((type === 1 || type === 5) && au.length) {
        // If previous AU already has VCL, flush it.
        var hasVcl = false;
        for (var j = 0; j < au.length; j++) { var t = nalType(au[j]); if (t === 1 || t === 5) { hasVcl = true; break; } }
        if (hasVcl) { this._flushAccessUnit(au); au = []; }
      }
      au.push(nal);
    }
    if (au.length) this._flushAccessUnit(au);
  };

  Player.prototype.start = function () {
    var self = this;
    if (!canUse()) { this._fail('WebCodecs is not available'); return; }
    this.onStatus('Connecting video stream…');
    var ws;
    try { ws = new root.WebSocket(this.url); } catch (e) { this._fail('WebSocket unavailable'); return; }
    this.ws = ws;
    this.source.socket = ws;
    this._startWall = Date.now();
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
    ws.onclose = function () { if (!self.closed) { self.closed = true; self.onError('__closed__'); } };
  };

  root.TVDWebCodecsPlayer = { canUse: canUse, Player: Player };
})(window);
