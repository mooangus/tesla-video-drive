/* Shared media/player helpers for Tesla Video Drive clients. */
(function (root) {
  'use strict';
  function $(id) { return document.getElementById(id); }
  function lsGet(key, fallback) { try { var v = localStorage.getItem(key); return v == null ? fallback : v; } catch (e) { return fallback; } }
  function lsSet(key, value) { try { localStorage.setItem(key, value); } catch (e) {} }
  function readJsonList(key) { try { var a = JSON.parse(localStorage.getItem(key) || '[]'); return Array.isArray(a) ? a : []; } catch (e) { return []; } }
  function writeJsonList(key, value) { try { localStorage.setItem(key, JSON.stringify(value || [])); } catch (e) {} }
  function escapeHtml(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }
  function fmtCount(n) {
    n = parseInt(n, 10) || 0;
    if (n >= 1000000) return (n / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
    if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
    return String(n);
  }
  function fmtDur(s) {
    s = parseInt(s, 10);
    if (!(s > 0)) return '';
    var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(sec).padStart(2, '0');
  }
  function wsUrl(path) { return (location.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + location.host + path; }

  function createPlayer(opts) {
    opts = opts || {};
    var audio = opts.audio;
    var canvas = opts.canvas;
    var onStatus = opts.onStatus || function () {};
    var onError = opts.onError || function () {};
    var onEnded = opts.onEnded || function () {};
    var onVideo = opts.onVideo || function () {};
    var player = null, watch = null, sync = null, hookedSock = null, token = 0, mode = '';

    function stop() {
      token++;
      if (watch) { clearInterval(watch); watch = null; }
      if (sync) { clearInterval(sync); sync = null; }
      if (player) { try { player.destroy(); } catch (e) {} player = null; }
      hookedSock = null;
      mode = '';
      if (audio) {
        try { audio.onplaying = null; audio.onerror = null; audio.onended = null; audio.pause(); audio.removeAttribute('src'); audio.load(); } catch (e) {}
      }
    }

    function hookSocket() {
      var src = player && player.source;
      var sock = src && src.socket;
      if (!sock || sock === hookedSock || !sock.onmessage) return;
      var prev = sock.onmessage;
      sock.onmessage = function (ev) {
        if (typeof ev.data === 'string') {
          try {
            var m = JSON.parse(ev.data);
            if (m && m.type === 'error') onError(m.message || 'Stream error');
            else if (m && m.type === 'status') onStatus(m.message || '');
            else if (m && m.type === 'offset' && opts.onOffset) opts.onOffset(m.offset || 0);
          } catch (e) {}
        }
        return prev.call(this, ev);
      };
      hookedSock = sock;
    }

    function startAudio(my, args) {
      if (!audio || !args.audioUrl) return;
      audio.volume = typeof args.volume === 'number' ? args.volume : 1;
      audio.muted = !!args.muted;
      audio.onplaying = function () { if (my === token && opts.onAudioPlaying) opts.onAudioPlaying(); };
      audio.onerror = function () { if (my === token && opts.onAudioError) opts.onAudioError(); };
      audio.onended = function () { if (my === token && opts.onAudioEnded) opts.onAudioEnded(); };
      audio.src = args.audioUrl;
      try { audio.load(); audio.play().catch(function () { if (my === token && opts.onAudioBlocked) opts.onAudioBlocked(); }); } catch (e) {}
    }

    function startMpeg1(my, args) {
      mode = 'mpeg1';
      player = new JSMpeg.Player(args.mpegUrl, {
        canvas: canvas, audio: false, streaming: true, autoplay: true, reconnectInterval: 0,
        maxBufferSize: 1024 * 1024, pauseWhenHidden: false, preserveDrawingBuffer: true,
        onVideoDecode: function () { if (my === token) onVideo(player); },
      });
      hookSocket();
      watch = setInterval(function () {
        if (my !== token) return;
        hookSocket();
        var socket = player && player.source && player.source.socket;
        if (socket && socket.readyState === 3) onEnded();
      }, 500);
      sync = setInterval(function () {
        if (my !== token || !player || !audio || audio.paused) return;
        try {
          var vt = player.currentTime;
          if (typeof vt === 'number' && isFinite(vt) && audio.readyState >= 2 && audio.buffered.length) {
            var end = audio.buffered.end(audio.buffered.length - 1);
            if (Math.abs(audio.currentTime - vt) > 0.8 && vt >= audio.buffered.start(0) && vt <= end) audio.currentTime = vt;
          }
        } catch (e) {}
      }, 1000);
    }

    function startWebCodecs(my, args) {
      var WC = root.TVDWebCodecsPlayer;
      if (!WC || !WC.canUse()) { startMpeg1(my, args); return; }
      mode = 'webcodecs';
      player = new WC.Player({
        url: args.mpegUrl,
        canvas: canvas,
        onStatus: function (m) { if (my === token) onStatus(m); },
        onError: function (m) { if (my === token) { if (m === '__closed__') onEnded(); else onError(m); } },
        onFrame: function () { if (my === token) onVideo(player); },
        onFallback: function () { if (my === token) { try { player && player.destroy(); } catch (e) {} player = null; startMpeg1(my, args); } },
      });
      player.start();
    }

    function start(args) {
      stop();
      var my = token;
      startAudio(my, args || {});
      var useWebCodecs = !!(args && args.preferWebCodecs && root.TVDWebCodecsPlayer && root.TVDWebCodecsPlayer.canUse());
      if (useWebCodecs) startWebCodecs(my, args);
      else startMpeg1(my, args || {});
      return { token: my, mode: mode };
    }

    return { start: start, stop: stop, getPlayer: function () { return player; }, getMode: function () { return mode; } };
  }

  root.TVDMedia = {
    $: $, lsGet: lsGet, lsSet: lsSet, readJsonList: readJsonList, writeJsonList: writeJsonList,
    escapeHtml: escapeHtml, fmtCount: fmtCount, fmtDur: fmtDur, wsUrl: wsUrl, createPlayer: createPlayer,
  };
})(window);
