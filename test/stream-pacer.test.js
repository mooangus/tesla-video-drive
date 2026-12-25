'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { createStreamPacer, readPesPts } = require('../server/stream-pacer');

function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

function ptsBytes(pts) {
  const b = Buffer.alloc(5);
  b[0] = 0x21 | ((Math.floor(pts / 1073741824) & 0x07) << 1);
  b[1] = Math.floor(pts / 4194304) & 0xff;
  b[2] = 0x01 | ((Math.floor(pts / 32768) & 0x7f) << 1);
  b[3] = Math.floor(pts / 128) & 0xff;
  b[4] = 0x01 | ((pts & 0x7f) << 1);
  return b;
}

function pesPacket(pid, streamId, pts, fill) {
  const pkt = Buffer.alloc(188, fill);
  pkt[0] = 0x47;
  pkt[1] = 0x40 | ((pid >> 8) & 0x1f);
  pkt[2] = pid & 0xff;
  pkt[3] = 0x10;
  pkt[4] = 0;
  pkt[5] = 0;
  pkt[6] = 1;
  pkt[7] = streamId;
  pkt[8] = 0;
  pkt[9] = 0;
  pkt[10] = 0x80;
  pkt[11] = 0x80;
  pkt[12] = 5;
  ptsBytes(pts).copy(pkt, 13);
  return pkt;
}

function continuationPacket(pid, fill) {
  const pkt = Buffer.alloc(188, fill);
  pkt[0] = 0x47;
  pkt[1] = (pid >> 8) & 0x1f;
  pkt[2] = pid & 0xff;
  pkt[3] = 0x10;
  return pkt;
}

test('pacer passes non-TS data through immediately (legacy behavior)', () => {
  const sent = [];
  const pacer = createStreamPacer({ send: function (b) { sent.push(Buffer.from(b)); } });
  pacer.write(Buffer.from('FAKE-MEDIA'));
  assert.deepEqual(sent.map(function (b) { return b.toString(); }), ['FAKE-MEDIA']);
  let ended = false;
  pacer.end(function () { ended = true; });
  assert.equal(ended, true);
  pacer.write(Buffer.from('ignored'));
  assert.equal(sent.length, 1);
});

test('pacer prebuffers, emits TS PES at PTS cadence, and ends after draining', async () => {
  const sent = [];
  const interval = 0.1;
  const pacer = createStreamPacer({
    prebufferSeconds: 0.05,
    maxBufferSeconds: 2,
    startTimeoutMs: 1000,
    send: function (buf) {
      sent.push({ at: performance.now(), pts: readPesPts(buf, 4), len: buf.length });
    },
  });
  const pieces = [];
  for (let i = 0; i < 6; i++) {
    pieces.push(pesPacket(0x100, 0xe0, Math.round(i * interval * 90000), i));
    if (i === 0) pieces.push(continuationPacket(0x100, 0xaa));
  }
  const wroteAt = performance.now();
  pacer.write(Buffer.concat(pieces));
  assert.equal(sent.length, 1, 'the first PES is emitted at the start of pacing');
  assert.equal(sent[0].pts, 0);
  assert.equal(sent[0].len, 2 * 188, 'continuation TS packets stay grouped with their PES');

  let endAt = 0;
  pacer.end(function () { endAt = performance.now(); });

  await sleep(230);
  assert.ok(sent.length >= 2 && sent.length <= 4, 'PES frames are spread over time, not burst: ' + sent.length);
  assert.equal(endAt, 0, 'end callback waits for the queued PES to drain');

  await sleep(520);
  assert.ok(endAt > 0, 'end callback runs after the queue drains');
  assert.ok(endAt - wroteAt >= 450, 'drain took roughly the PTS span (' + Math.round(endAt - wroteAt) + 'ms)');
  assert.equal(sent.length, 6);
  assert.deepEqual(sent.map(function (s) { return s.pts; }), [0, 9000, 18000, 27000, 36000, 45000]);
  for (let i = 1; i < sent.length; i++) {
    const gap = sent[i].at - sent[i - 1].at;
    assert.ok(gap >= 45, 'PES ' + i + ' should not arrive early (' + Math.round(gap) + 'ms)');
  }
});

test('pacer applies backpressure when ffmpeg runs ahead and resumes as it drains', async () => {
  const sent = [];
  let pauses = 0;
  let resumes = 0;
  const pacer = createStreamPacer({
    prebufferSeconds: 0.05,
    maxBufferSeconds: 0.3,
    resumeBufferSeconds: 0.15,
    startTimeoutMs: 1000,
    pause: function () { pauses++; },
    resume: function () { resumes++; },
    send: function (buf) { sent.push({ at: performance.now(), pts: readPesPts(buf, 4) }); },
  });
  const pieces = [];
  for (let i = 0; i < 12; i++) pieces.push(pesPacket(0x100, 0xe0, Math.round(i * 0.1 * 90000), i));
  const wroteAt = performance.now();
  pacer.write(Buffer.concat(pieces));
  assert.ok(pauses >= 1, 'a full 1-second burst should pause ffmpeg when the buffer limit is exceeded');

  await sleep(1180);
  assert.equal(sent.length, 11);
  assert.ok(resumes >= 1, 'ffmpeg resumes after the queue drains below the low-water mark');
  assert.ok(sent[sent.length - 1].at - wroteAt >= 850, 'queued frames were paced out instead of dumped');
  assert.ok(sent[sent.length - 1].at - wroteAt <= 1450);
  pacer.stop();
});
