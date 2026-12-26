'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public', 'shared', 'media-core.js'), 'utf8');

function loadMediaCore(cfg) {
  const wsInstances = [];
  const audioContexts = [];
  const messages = [];
  let videoDecoderOutput = null;
  let onVideoDecodeCalls = 0;
  let audioBlockedCalls = 0;
  let closeCalls = 0;

  const sandbox = {
    console: console,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    document: { addEventListener: function () {}, removeEventListener: function () {} },
    WebSocket: class MockWS {
      constructor(url) {
        this.url = url;
        this.readyState = 0;
        this.closed = false;
        wsInstances.push(this);
      }
      close() {
        this.closed = true;
        this.readyState = 3;
      }
    },
    EncodedVideoChunk: class {
      constructor(init) {
        this.type = init.type;
        this.timestamp = init.timestamp;
        this.byteLength = init.data ? init.data.byteLength : 0;
      }
    },
    EncodedAudioChunk: class {
      constructor(init) {
        this.type = init.type;
        this.timestamp = init.timestamp;
        this.byteLength = init.data ? init.data.byteLength : 0;
      }
    },
    VideoDecoder: class {
      constructor(init) {
        this.output = init.output;
        this.error = init.error;
        videoDecoderOutput = init.output;
      }
      static isConfigSupported(config) {
        return Promise.resolve({ supported: cfg.videoSupported(config), config: config });
      }
      configure() {}
      decode() { return Promise.resolve(); }
      close() {}
    },
    AudioDecoder: class {
      constructor(init) {
        this.output = init.output;
        this.error = init.error;
      }
      configure() { return Promise.resolve(); }
      decode() { return Promise.resolve(); }
      close() {}
    },
    AudioContext: function MockAudioContext() {
      const ctx = {
        state: 'running',
        currentTime: 0,
        destination: {},
        closed: false,
        gains: [],
        createGain: function () {
          const g = { gain: { value: 1 }, connect: function () {} };
          ctx.gains.push(g);
          return g;
        },
        createBuffer: function () { throw new Error('unused'); },
        createBufferSource: function () { throw new Error('unused'); },
        suspend: function () { ctx.state = 'suspended'; return Promise.resolve(); },
        resume: function () { ctx.state = 'running'; return Promise.resolve(); },
        close: function () { ctx.closed = true; return Promise.resolve(); },
      };
      audioContexts.push(ctx);
      return ctx;
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox);

  const canvas = { width: 0, height: 0, getContext: function () { return { drawImage: function () {} }; } };
  const api = sandbox.TVDMedia.createStreamPlayer({
    url: 'ws://test/ws/stream?v=1&quality=720&codec=h265',
    canvas: canvas,
    volume: 0.3,
    codec: 'h265',
    onVideoDecode: function () { onVideoDecodeCalls++; },
    onMessage: function (m) { messages.push(m); },
    onClose: function () { closeCalls++; },
    onAudioBlocked: function () { audioBlockedCalls++; },
  });
  return {
    api: api,
    wsInstances: wsInstances,
    audioContexts: audioContexts,
    messages: messages,
    counts: function () {
      return { onVideoDecodeCalls: onVideoDecodeCalls, audioBlockedCalls: audioBlockedCalls, closeCalls: closeCalls };
    },
    emitFrame: function () {
      if (videoDecoderOutput) videoDecoderOutput({ displayWidth: 64, displayHeight: 48, close: function () {} });
    },
  };
}

test('H.265 players fall back to H.264 without firing onClose or dropping volume', async () => {
  const h = loadMediaCore({ videoSupported: function (config) { return config.codec !== 'hev1.1.6.L93.B0'; } });
  await new Promise(function (resolve) { setTimeout(resolve, 25); });

  assert.equal(h.wsInstances.length, 2, 'should open a fallback WebSocket');
  assert.match(h.wsInstances[0].url, /codec=h265/);
  assert.match(h.wsInstances[1].url, /codec=h264/);
  assert.equal(h.wsInstances[0].closed, true, 'old H.265 socket should be closed');
  assert.equal(h.counts().closeCalls, 0, 'closing the old player must not look like stream end');
  assert.equal(h.api.source.socket, h.wsInstances[1], 'api.source should point at the fallback socket');

  assert.equal(h.audioContexts.length, 2);
  assert.equal(h.audioContexts[0].closed, true, 'old audio context should be closed');
  assert.equal(h.audioContexts[1].gains[0].gain.value, 0.3, 'fallback inherits current volume');

  h.api.volume = 0.7;
  assert.equal(h.audioContexts[1].gains[0].gain.value, 0.7, 'volume updates reach the fallback player');
  assert.equal(h.api.volume, 0.7);

  // Events from the retired WebSocket must be ignored.
  h.wsInstances[0].onmessage({ data: '{"type":"error","message":"stale"}' });
  assert.ok(!h.messages.some(function (m) { return /stale/.test(m.message || ''); }));

  // Remote close of the fallback player still reaches the UI.
  h.wsInstances[1].onclose();
  assert.equal(h.counts().closeCalls, 1);

  h.api.destroy();
  assert.equal(h.wsInstances[1].closed, true);
  assert.equal(h.audioContexts[1].closed, true);
});

test('onVideoDecode fires once per decoder output frame', async () => {
  const h = loadMediaCore({ videoSupported: function () { return true; } });
  await new Promise(function (resolve) { setTimeout(resolve, 15); });
  assert.equal(h.wsInstances.length, 1);
  h.emitFrame();
  h.emitFrame();
  assert.equal(h.counts().onVideoDecodeCalls, 2);
  assert.equal(h.counts().audioBlockedCalls, 0);
  h.api.destroy();
});

test('pause() freezes rendering and suspends audio; resume() restores both', async () => {
  const h = loadMediaCore({ videoSupported: function () { return true; } });
  await new Promise(function (resolve) { setTimeout(resolve, 15); });
  assert.equal(h.wsInstances.length, 1);

  h.emitFrame();
  assert.equal(h.counts().onVideoDecodeCalls, 1);
  assert.equal(h.api.paused, false);

  h.api.pause();
  assert.equal(h.api.paused, true, 'api.paused should report the frozen state');
  assert.equal(h.audioContexts[0].state, 'suspended', 'pause must suspend the AudioContext');

  // Frames decoded while paused are discarded, not rendered to the canvas.
  h.emitFrame();
  h.emitFrame();
  assert.equal(h.counts().onVideoDecodeCalls, 1, 'no onVideoDecode while paused');

  const resumed = h.api.resume();
  assert.equal(h.api.paused, false);
  await resumed;
  assert.equal(h.audioContexts[0].state, 'running', 'resume must restart the AudioContext');

  h.emitFrame();
  assert.equal(h.counts().onVideoDecodeCalls, 2, 'rendering resumes after resume()');

  // Pausing twice and resuming after destroy must stay harmless.
  h.api.pause();
  h.api.pause();
  assert.equal(h.api.paused, true);
  h.api.destroy();
  h.api.resume();
  assert.equal(h.wsInstances[0].closed, true);
});
