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

  // WebCodecs H.265 player: connects to the same MPEG-TS WebSocket and
  // decodes H.265 video via native VideoDecoder, rendering to a 2D canvas
  // (Tesla shows no WebGL2). Falls back to the JSMpeg player when the
  // browser does not support the HEVC VideoDecoder.
  function createWebCodecsPlayer(opts) {
    'use strict';
    var canvas = opts.canvas;
    if (!canvas || !canvas.getContext) { return createStreamPlayer(opts); }
    var ctx = canvas.getContext('2d');
    var H264_CODEC = 'avc1.64001f';  // H.264 High profile (libx264 default), level 3.1
    var H265_CODEC = 'hev1.1.6.L93.B0';
    var volume = typeof opts.volume === 'number' ? opts.volume : 1;

    // AudioContext for optional audio playback (unlock on gesture).
    var audioCtx = new (root.AudioContext || root.webkitAudioContext)();
    var audioGain = audioCtx.createGain();
    audioGain.gain.value = volume;
    audioGain.connect(audioCtx.destination);

    // Render decoded frames to the canvas using 2D context.
    function renderFrame(frame) {
      if (!frame || !ctx) return;
      var w = frame.displayWidth || frame.codedWidth || canvas.width || 1280;
      var h = frame.displayHeight || frame.codedHeight || canvas.height || 720;
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      try { ctx.drawImage(frame, 0, 0, w, h); } catch (e) {}
      if (opts.onVideoDecode) { try { opts.onVideoDecode(api); } catch (e) {} }
    }

    // Audio playback helper.
    var audioCursor = 0;
    // The AudioData.copyTo signature changed across Chromium versions:
    //   older: copyTo(dest, { format, planeIndex })  (options is the 2nd arg)
    //   newer: copyTo(dest, planeIndex, { format? })
    // A mismatched call throws and leaves the destination zero-filled, which
    // scheduled as perfect silence — so try each form until one works.
    function copyAudioChannel(ad, dest, ch) {
      var fmt = ad.format || 'f32-planar';
      try { ad.copyTo(dest, { format: fmt, planeIndex: ch }); return true; } catch (e1) {}
      try { ad.copyTo(dest, ch, { format: fmt }); return true; } catch (e2) {}
      try { ad.copyTo(dest, ch); return true; } catch (e3) {}
      return false;
    }
    function playAudioData(ad) {
      if (!ad || audioCtx.state !== 'running') return;
      var frames = ad.numberOfFrames;
      if (!frames || frames <= 0) return;
      var channels = ad.numberOfChannels || 1;
      var rate = ad.sampleRate || 44100;
      var buf;
      try { buf = audioCtx.createBuffer(channels, frames, rate); } catch (e) { return; }
      if (String(ad.format || 'f32-planar').indexOf('planar') >= 0) {
        var tmp = new Float32Array(frames);
        for (var ch = 0; ch < channels; ch++) {
          if (!copyAudioChannel(ad, tmp, ch)) continue;
          buf.getChannelData(ch).set(tmp);
        }
      } else {
        // Packed formats deliver all channels interleaved in plane 0.
        var packed = new Float32Array(frames * channels);
        if (copyAudioChannel(ad, packed, 0)) {
          for (var ch2 = 0; ch2 < channels; ch2++) {
            var cd = buf.getChannelData(ch2);
            for (var i = 0; i < frames; i++) cd[i] = packed[i * channels + ch2];
          }
        }
      }
      var src = audioCtx.createBufferSource();
      src.buffer = buf;
      src.connect(audioGain);
      var t = Math.max(audioCtx.currentTime, audioCursor);
      try { src.start(t); } catch (e) {}
      audioCursor = t + frames / rate;
    }

    // HEVC keyframe detection: scan NAL units for IRAP (types 16..23).
    function isHevcKey(data) {
      var i = 0;
      while (i + 4 < data.length) {
        if (data[i] === 0 && data[i+1] === 0 && data[i+2] === 1) {
          var nalType = (data[i+3] >> 1) & 0x3f;
          if (nalType >= 16 && nalType <= 23) return true;
          i += 4;
        } else { i++; }
      }
      return false;
    }

    // H.264 keyframe detection: IDR NAL type 5 (nal_ref_idc>0), also type 7 SPS/8 PPS precede.
    function isAvcKey(data) {
      var i = 0;
      while (i + 4 < data.length) {
        if (data[i] === 0 && data[i+1] === 0 && data[i+2] === 1) {
          var nalType = data[i+3] & 0x1f;
          if (nalType === 5) return true;
          i += 4;
        } else { i++; }
      }
      return false;
    }

    // Minimal MPEG-TS demux: discover PAT/PMT to locate the video PID and
    // feed video PES payloads to the VideoDecoder via EncodedVideoChunk.
    var pmtPid = -1;
    var videoPid = -1;
    var audioPid = -1;
    var audioType = -1;
    var pesByPid = {};
    var gotKey = false;
    var videoResets = 0;
    var audioResets = 0;

    function ptsToUs(pts) {
      return Math.round((pts || 0) * 1000000 / 90000);
    }

    // Play raw PCM s16le interleaved stereo audio from a PES payload chunk.
    // Uses a relative wall-clock cursor (like playAudioData) so streams with
    // non-zero PTS bases don't schedule playback far into the future.
    function playPcmAudio(data, ptsUs) {
      if (!audioCtx || audioCtx.state !== 'running') return;
      var frames = Math.floor(data.length / 4);   // Ensure complete frames only (4 bytes per frame)
      if (frames <= 0) return;
      try {
        var buf = audioCtx.createBuffer(2, frames, 44100);
        var channelData = buf.getChannelData(0);
        for (var i = 0; i < frames; i++) {
          // Read signed 16-bit little-endian, properly sign-extend
          var raw = data[i * 4] | (data[i * 4 + 1] << 8);
          if (raw >= 0x8000) raw -= 0x10000;
          channelData[i] = raw / 32768.0;
        }
        channelData = buf.getChannelData(1);
        for (var i = 0; i < frames; i++) {
          // Read signed 16-bit little-endian, properly sign-extend
          var raw = data[i * 4 + 2] | (data[i * 4 + 3] << 8);
          if (raw >= 0x8000) raw -= 0x10000;
          channelData[i] = raw / 32768.0;
        }
        var src = audioCtx.createBufferSource();
        src.buffer = buf;
        src.connect(audioGain);
        var t = Math.max(audioCtx.currentTime, audioCursor);
        src.start(t);
        audioCursor = t + frames / 44100;
      } catch (e) {}
    }

    // Split an ADTS AAC payload (MPEG-TS carries AAC as ADTS) into one
    // EncodedAudioChunk per frame and hand each raw frame to the AudioDecoder.
    // WebCodecs expects the ES sample data without the 7-byte ADTS header
    // (9 bytes when a CRC protection field is present). Each AAC frame holds
    // 1024 samples (~23.2 ms @ 44100 Hz).
    function feedAac(data, baseUs) {
      if (!audioDecoder) return;
      var frameUs = 1024 * 1000000 / 44100;
      var i = 0, n = 0;
      while (i < data.length - 6) {
        if (data[i] !== 0xff || (data[i+1] & 0xf0) !== 0xf0) { i++; continue; }
        var len = ((data[i+3] & 0x03) << 11) | (data[i+4] << 3) | ((data[i+5] & 0xe0) >> 5);
        if (len < 7 || i + len > data.length) break;
        // protection_absent: bit0 of byte1; 1 = no CRC (7-byte header), 0 = CRC (9-byte header)
        var hdr = (data[i+1] & 0x01) ? 7 : 9;
        var frame = data.subarray(i + hdr, i + len);
        try {
          audioDecoder.decode(new root.EncodedAudioChunk({
            type: 'key',
            timestamp: Math.round(baseUs + n * frameUs),
            data: frame
          })).catch(function () {});
        } catch (e) {}
        n++;
        i += len;
      }
    }

    function flushPes(pid) {
      var p = pesByPid[pid];
      if (!p) return;
      if (pid === videoPid) {
        if (!videoDecoder) { delete pesByPid[pid]; return; }
        // Feed exactly the PES payload, not the full backing allocation.
        var view = p.buf.subarray(0, p.used);
        var isKey = opts.codec === 'h264' ? isAvcKey(view) : isHevcKey(view);
        if (!isKey && !gotKey) { delete pesByPid[pid]; return; }
        if (!isKey && (videoDecoder.decodeQueueSize | 0) > 60) {
          // Decoder fell >2.5s behind (slow CPU): skip ahead to the next
          // keyframe instead of letting the backlog grow without bound.
          delete pesByPid[pid];
          return;
        }
        if (isKey) { gotKey = true; videoResets = 0; }
        if (p.pts > 0) {
          if (firstPts == null) firstPts = p.pts;
          lastPts = p.pts;
        }
        try {
          var chunk = new root.EncodedVideoChunk({
            type: isKey ? 'key' : 'delta',
            timestamp: ptsToUs(p.pts),
            data: view
          });
          videoDecoder.decode(chunk).catch(function () {});
          if (opts.onVideoDecode) { try { opts.onVideoDecode(api); } catch (e) {} }
        } catch (e) {}
      } else if (pid === audioPid) {
        if (audioType === 0x0f || audioType === 0x15) { // AAC-LC ADTS frames in MPEG-TS
          feedAac(p.buf.subarray(0, p.used), ptsToUs(p.pts));
        } else {
          playPcmAudio(p.buf.subarray(0, p.used), ptsToUs(p.pts));
        }
      }
      delete pesByPid[pid];
    }

    function appendPes(pid, d, start) {
      var p = pesByPid[pid];
      if (!p) return;
      var n = d.length - start;
      if (n <= 0) return;
      for (var i = 0; i < n; i++) {
        if (p.used >= p.buf.length) {
          var nb = new Uint8Array(p.buf.length * 2);
          nb.set(p.buf.subarray(0, p.used));
          p.buf = nb;
        }
        p.buf[p.used++] = d[start + i];
        p.total++;
      }
      if (p.need > 0 && p.total >= p.need) flushPes(pid);
    }

    function startPes(pid, d, start) {
      if (d[start] !== 0 || d[start+1] !== 0 || d[start+2] !== 1) return;
      // Flush any previous incomplete PES for this pid (new access unit).
      if (pesByPid[pid] && pesByPid[pid].total > 0) flushPes(pid);
      var pesLen = (d[start+4] << 8) | d[start+5];
      var hlen = d[start+8];
      var pts = 0;
      if (d[start+7] & 0x80) {
        var b = start + 9;
        // PTS: 3 bits, then 8, 7, 8, 7 bits; avoid 32-bit shift overflow with multiplication
        pts = ((d[b] & 0x0e) >> 1) * 1073741824 + d[b+1] * 4194304 +
              ((d[b+2] & 0xfe) >> 1) * 32768 + d[b+3] * 128 + ((d[b+4] & 0xfe) >> 1);
      }
      var payloadLen = pesLen > 0 ? pesLen - 3 - hlen : -1;
      pesByPid[pid] = { buf: new Uint8Array(8192), used: 0, total: 0, need: payloadLen, pts: pts };
      var s = start + 9 + hlen;
      if (s < d.length) appendPes(pid, d, s);
    }

    function parsePat(d, off) {
      // off points at payload start; first byte is the pointer_field (PUSI)
      var ptr = d[off];
      off = off + 1 + ptr;
      if (d[off] !== 0x00) return;          // PAT table_id = 0
      var secLen = ((d[off+1] & 0x0f) << 8) | d[off+2];
      var end = off + 3 + secLen - 4;
      // 8-byte section header precedes program entries
      for (var k = off + 8; k + 4 <= end; k += 4) {
        var prog = (d[k] << 8) | d[k+1];
        if (prog !== 0) { pmtPid = ((d[k+2] & 0x1f) << 8) | d[k+3]; break; }
      }
    }

    function parsePmt(d, off) {
      // off points at payload start; first byte is the pointer_field (PSI)
      var ptr = d[off];
      off = off + 1 + ptr;
      if (d[off] !== 0x02) return;         // PMT table_id = 2
      var secLen = ((d[off+1] & 0x0f) << 8) | d[off+2];
      var end = off + 3 + secLen - 4;
      // stream_length(2) + program_loop_length(2) + version/current_next(1) + section_number(1) + last_section_number(1) + PCR_PID(2) + program_info_length(2) = 12 bytes header before entries
      var pil = ((d[off+10] & 0x0f) << 8) | d[off+11];
      var esStart = off + 12 + pil;
      for (var k = esStart; k + 5 <= end; ) {
        var type = d[k];
        var pid = ((d[k+1] & 0x1f) << 8) | d[k+2];
        if (type === 0x1b || type === 0x24 || type === 0x36) videoPid = pid;
        else if (type === 0x0f || type === 0x15 || type === 0x03 || type === 0x06) { audioPid = pid; audioType = type; }
        var esil = ((d[k+3] & 0x0f) << 8) | d[k+4];
        k += 5 + esil;
      }
    }

    var raw = new root.WebSocket(opts.url);
    raw.binaryType = 'arraybuffer';
    // WebSocket messages can split a 188-byte TS packet in half. Buffer the
    // trailing partial packet and prepend it to the next message; dropping it
    // would corrupt every PES crossing a message boundary, which eventually
    // wedges the VideoDecoder (video plays a couple of seconds, then freezes).
    var tsCarry = null;
    raw.onmessage = function (ev) {
      if (typeof ev.data === 'string') {
        if (opts.onMessage) { try { opts.onMessage(JSON.parse(ev.data)); } catch (e) {} }
        return;
      }
      var buf = ev.data;
      if (!buf) return;
      var incoming = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
      var bytes = incoming;
      if (tsCarry && tsCarry.length) {
        bytes = new Uint8Array(tsCarry.length + incoming.length);
        bytes.set(tsCarry, 0);
        bytes.set(incoming, tsCarry.length);
      }
      tsCarry = null;
      var i = 0;
      while (i + 188 <= bytes.length) {
        if (bytes[i] === 0x47) {
          var p = bytes.subarray(i, i + 188);
          var pid = ((p[1] & 0x1f) << 8) | p[2];
          var pusi = (p[1] & 0x40) !== 0;
          var afc = (p[3] & 0x30) >> 4;
          var off = 4;
          if (afc & 2) off += 1 + p[4];
          if (afc & 1) {
            if (pid === 0 && pusi) { parsePat(p, off); i += 188; continue; }
            if (pid === pmtPid && pusi) { parsePmt(p, off); i += 188; continue; }
            if (pid === videoPid || pid === audioPid) {
              if (pusi) startPes(pid, p, off);
              else if (pesByPid[pid]) appendPes(pid, p, off);
            }
          }
          i += 188;
        } else { i++; }
      }
      if (i < bytes.length) tsCarry = bytes.slice(i);
    };
    raw.onopen = function () {};
    raw.onerror = function () { if (opts.onAudioBlocked) opts.onAudioBlocked(); };
    raw.onclose = function () {};

    // Expose an API compatible with the JSMpeg player surface used by the UI.
    var api = {
      destroy: function () {
        gestureEvents.forEach(function (name) {
          root.document.removeEventListener(name, onGesture, { passive: true, capture: true });
        });
        try { if (videoDecoder) videoDecoder.close(); } catch (e) {}
        try { if (audioDecoder) audioDecoder.close(); } catch (e) {}
        try { raw.close(); } catch (e) {}
        try { audioCtx.close(); } catch (e) {}
      },
      setVolume: function (v) {
        volume = Math.max(0, Math.min(1, Number(v) || 0));
        if (audioGain) audioGain.gain.value = volume;
      },
      audioOut: {
        context: audioCtx,
        resume: function () { return audioCtx.resume(); },
        running: function () { return audioCtx.state === 'running'; }
      }
    };
    // The UIs assign player.volume = x (property style, like JSMpeg); expose
    // volume as a getter/setter so assignment reaches the AudioContext gain
    // instead of clobbering the property.
    Object.defineProperty(api, 'volume', {
      get: function () { return volume; },
      set: function (v) { api.setVolume(v); },
      configurable: true,
      enumerable: true
    });
    // The UIs also read player.currentTime (as JSMpeg exposes) to advance the
    // clock/seek bar. Track stream-relative seconds from decoded chunk PTS.
    var firstPts = null;
    var lastPts = 0;
    Object.defineProperty(api, 'currentTime', {
      get: function () {
        if (firstPts == null) return 0;
        var d = lastPts - firstPts;
        return d > 0 ? d / 90000 : 0;
      },
      configurable: true,
      enumerable: true
    });

    // VideoDecoder/AudioDecoder constructors need output + error callbacks.
    var videoDecoder = null;
    var audioDecoder = null;
    // h264 prefers 'avc1' for AVC1 NAL units (MPEG-TS stream type 0x1b);
    // h265 uses HEVC IRAP NAL units (stream type 0x24).
    var VID_CODEC = opts.codec === 'h264' ? H264_CODEC : H265_CODEC;
    try {
      root.VideoDecoder.isConfigSupported({ codec: VID_CODEC }).then(function (r) {
        if (!r || !r.supported) { fallbackToJsmpeg(); return; }
        videoDecoder = new root.VideoDecoder({
          codec: VID_CODEC,
          output: function (frame) {
            try { renderFrame(frame); } catch (e) {}
            try { frame.close(); } catch (e) {}
          },
          error: function (e) {
            try { opts.onMessage({ type: 'error', message: 'VideoDecoder: ' + e.message }); } catch (err) {}
            // A decode error closes the decoder and would freeze video
            // forever. Reconfigure it and wait for the next keyframe
            // (x264/x265 repeat their parameter sets before each IDR).
            if (videoResets >= 5) return;
            videoResets++;
            gotKey = false;
            try { videoDecoder.configure({ codec: VID_CODEC }); } catch (e2) {}
          }
        });
        videoDecoder.configure({ codec: VID_CODEC });
        // AAC audio decode requires AudioDecoder. A browser without it (or
        // one whose configure rejects the AAC config) cannot play sound on
        // this path; fall back to the JSMpeg player so the stream still has
        // audio (MPEG-1 video + MP2) instead of silent HD video.
        try {
          if (!root.AudioDecoder) throw new Error('AudioDecoder unavailable');
          audioDecoder = new root.AudioDecoder({
            codec: 'mp4a.40.2',
            sampleRate: 44100,
            numberOfChannels: 2,
            output: function (ad) { playAudioData(ad); try { ad.close(); } catch (e) {} },
            error: function () {
              if (audioResets >= 3) return;
              audioResets++;
              try {
                audioDecoder.configure({ codec: 'mp4a.40.2', sampleRate: 44100, numberOfChannels: 2, description: new Uint8Array([0x12, 0x10]) });
              } catch (e) {}
            }
          });
          // AudioSpecificConfig for AAC-LC 44100 stereo: 0x12 0x10
          var audioCfg = audioDecoder.configure({ codec: 'mp4a.40.2', sampleRate: 44100, numberOfChannels: 2, description: new Uint8Array([0x12, 0x10]) });
          if (audioCfg && audioCfg.catch) audioCfg.catch(function () {
            try { opts.onMessage({ type: 'status', message: 'AAC audio decode unsupported here; switching to MPEG-1' }); } catch (e) {}
            fallbackToJsmpeg();
          });
        } catch (e2) {
          audioDecoder = null;
          try { opts.onMessage({ type: 'status', message: 'AudioDecoder unavailable; switching to MPEG-1' }); } catch (e) {}
          fallbackToJsmpeg();
        }
      }).catch(function () { fallbackToJsmpeg(); });
    } catch (e) { fallbackToJsmpeg(); }

    var fellBack = false;
    function fallbackToJsmpeg() {
      if (fellBack) return;
      fellBack = true;
      try { raw.close(); } catch (e) {}
      var u = String(opts.url || '').replace(/([?&])codec=(h265|h264)/g, '$1codec=mpeg1');
      opts.codec = 'mpeg1';
      opts.url = u;
      try {
        var fb = createStreamPlayer(opts);
        // The fallback player lives inside this closure; re-route the exposed
        // api (unlock button, volume, teardown) to it so the page keeps
        // controlling the stream that is actually playing.
        if (fb) {
          if (fb.audioOut) api.audioOut = fb.audioOut;
          if (typeof fb.setVolume === 'function') {
            api.setVolume = function (v) {
              volume = Math.max(0, Math.min(1, Number(v) || 0));
              try { fb.setVolume(volume); } catch (e) {}
            };
          }
          if (typeof fb.destroy === 'function') {
            api.destroy = function () {
              try { fb.destroy(); } catch (e) {}
              try { if (videoDecoder) videoDecoder.close(); } catch (e) {}
              try { if (audioDecoder) audioDecoder.close(); } catch (e) {}
              try { raw.close(); } catch (e) {}
              try { audioCtx.close(); } catch (e) {}
              gestureEvents.forEach(function (name) {
                root.document.removeEventListener(name, onGesture, { passive: true, capture: true });
              });
            };
          }
        }
      } catch (e) {}
    }

    // Audio unlock: same gesture wiring as the JSMpeg path.
    function tryUnlock() {
      return resumeAudio(api).then(function (ok) {
        if (ok || audioRunning(api)) {
          if (blocked) { blocked = false; if (opts.onAudioUnlocked) opts.onAudioUnlocked(); }
          return true;
        }
        return false;
      });
    }
    function onGesture() { tryUnlock(); }
    var blocked = false;
    var gestureEvents = ['pointerdown', 'touchstart', 'keydown'];
    gestureEvents.forEach(function (name) {
      root.document.addEventListener(name, onGesture, { passive: true, capture: true });
    });

    // Autoplay-blocked detection (mirrors the JSMpeg path): if the context is
    // still suspended shortly after startup, tell the UI so it can show the
    // "Tap to enable sound" button. Without this the WebCodecs path played
    // silent video with no hint that a tap would unlock it.
    setTimeout(function () {
      if (!audioRunning(api)) {
        blocked = true;
        if (opts.onAudioBlocked) opts.onAudioBlocked();
      }
    }, 350);

    return api;
  }

  function createStreamPlayer(opts) {
    opts = opts || {};
    if (opts.codec === 'h265' || opts.codec === 'h264') return createWebCodecsPlayer(opts);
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
