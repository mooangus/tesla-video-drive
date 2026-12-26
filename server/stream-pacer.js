'use strict';

// Client streaming players render video as fast as frames arrive and schedule
// decoded audio immediately, so bursty server output causes skipped/uneven
// video and audio gaps/resets. Live HLS inputs (Twitch) deliver 2-second
// segments in bursts and stall between playlist updates, and ffmpeg `-re` only
// throttles an input that is ahead: it cannot fill gaps or prevent the startup
// burst. This pacer parses the muxed MPEG-TS (PES presentation timestamps) and
// releases each PES at its real-time PTS, while applying backpressure to
// ffmpeg when the queue grows too far ahead. That keeps a small live buffer
// that absorbs segment stalls without ever sending a burst to clients.

const { performance } = require('perf_hooks');

const PACKET_SIZE = 188;
const PTS_CLOCK = 90000;
const PTS_WRAP = 8589934592; // 2^33

function readPesPts(pkt, payloadOffset) {
  if (payloadOffset + 14 > PACKET_SIZE) return null;
  if (pkt[payloadOffset] !== 0 || pkt[payloadOffset + 1] !== 0 || pkt[payloadOffset + 2] !== 1) return null;
  if ((pkt[payloadOffset + 7] & 0x80) === 0) return null;
  const b = payloadOffset + 9;
  return (((pkt[b] >> 1) & 0x07) * 1073741824)
    + (pkt[b + 1] << 22)
    + (((pkt[b + 2] >> 1) & 0x7f) << 15)
    + (pkt[b + 3] << 7)
    + ((pkt[b + 4] >> 1) & 0x7f);
}

function createStreamPacer(opts) {
  opts = opts || {};
  const emitNow = opts.send || function () {};
  const pauseSource = opts.pause || function () {};
  const resumeSource = opts.resume || function () {};
  const clock = opts.now || function () { return performance.now(); };

  const prebufferSeconds = opts.prebufferSeconds != null ? opts.prebufferSeconds : 1.0;
  const maxBufferSeconds = opts.maxBufferSeconds != null ? opts.maxBufferSeconds : 3.0;
  const resumeBufferSeconds = opts.resumeBufferSeconds != null ? opts.resumeBufferSeconds : 1.8;
  const startTimeoutMs = opts.startTimeoutMs != null ? opts.startTimeoutMs : 3000;
  const maxLatenessSeconds = opts.maxLatenessSeconds != null ? opts.maxLatenessSeconds : 0.25;

  let mode = null; // null = undecided, 'ts' = paced transport stream, 'raw' = pass through
  let input = Buffer.alloc(0);
  let stopped = false;
  let ending = false;
  let endCallback = null;
  let timer = null;
  let paused = false;

  let lastRawPts = null;
  let wrapOffset = 0;
  const states = new Map(); // PID -> current PES being assembled
  const lastPidPts = new Map();
  let queue = []; // sorted PES items: { pts, packets }
  let firstQueuedAt = 0;
  let latestPts = null;
  let started = false;
  let epochPts = 0;
  let epochWall = 0;

  function emit(buf) {
    if (!buf || !buf.length || stopped) return;
    emitNow(buf);
  }

  function schedule(delayMs) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(function () {
      timer = null;
      update();
    }, Math.max(0, delayMs));
  }

  function normalizePts(raw) {
    if (lastRawPts != null) {
      const diff = raw - lastRawPts;
      if (diff < -(PTS_WRAP / 2)) wrapOffset += PTS_WRAP;
      else if (diff > (PTS_WRAP / 2)) wrapOffset -= PTS_WRAP;
    }
    lastRawPts = raw;
    return raw + wrapOffset;
  }

  function enqueue(state) {
    if (!state || !state.packets || !state.packets.length) return;
    const item = { pts: state.pts, packets: state.packets };
    let idx = queue.length;
    while (idx > 0 && queue[idx - 1].pts > item.pts) idx--;
    queue.splice(idx, 0, item);
    if (!firstQueuedAt) firstQueuedAt = clock();
    if (latestPts === null || item.pts > latestPts) latestPts = item.pts;
  }

  function checkBackpressure(now) {
    if (!started || latestPts === null) return;
    if (ending) {
      if (paused) {
        paused = false;
        try { resumeSource(); } catch (e) {}
      }
      return;
    }
    const lead = (latestPts - epochPts) / PTS_CLOCK - (now - epochWall) / 1000;
    if (!paused && lead > maxBufferSeconds) {
      paused = true;
      try { pauseSource(); } catch (e) {}
    } else if (paused && lead < resumeBufferSeconds) {
      paused = false;
      try { resumeSource(); } catch (e) {}
    }
  }

  function finishEnd() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (paused) {
      paused = false;
      try { resumeSource(); } catch (e) {}
    }
    const cb = endCallback;
    endCallback = null;
    ending = false;
    stopped = true;
    input = Buffer.alloc(0);
    queue = [];
    if (cb) { try { cb(); } catch (e) {} }
  }

  function update() {
    if (stopped) return;
    const now = clock();
    if (!started) {
      if (!queue.length) {
        if (ending) finishEnd();
        return;
      }
      const span = (queue[queue.length - 1].pts - queue[0].pts) / PTS_CLOCK;
      const waited = now - firstQueuedAt;
      if (ending || span >= prebufferSeconds || waited >= startTimeoutMs) {
        started = true;
        epochPts = queue[0].pts;
        epochWall = now;
      } else {
        if (timer) clearTimeout(timer);
        timer = setTimeout(function () { timer = null; update(); }, Math.max(0, startTimeoutMs - waited));
        return;
      }
    }
    while (queue.length) {
      const item = queue[0];
      const due = epochWall + ((item.pts - epochPts) / PTS_CLOCK) * 1000;
      const late = now - due;
      if (late < 0) {
        schedule(-late);
        break;
      }
      if (late > maxLatenessSeconds * 1000) {
        // The input stalled longer than the buffer: re-anchor the clock to
        // this PES instead of dumping the backlog as a burst.
        epochWall = now - ((item.pts - epochPts) / PTS_CLOCK) * 1000;
      }
      queue.shift();
      emit(Buffer.concat(item.packets));
    }
    checkBackpressure(now);
    if (ending && !queue.length) finishEnd();
  }

  function handlePacket(pkt) {
    const pid = ((pkt[1] & 0x1f) << 8) | pkt[2];
    if (pid === 0x1fff) return;
    const pusi = (pkt[1] & 0x40) !== 0;
    const afc = (pkt[3] >> 4) & 3;
    let off = 4;
    if (afc & 2) {
      if (off >= PACKET_SIZE) return;
      off += 1 + pkt[4];
    }
    const hasPayload = (afc & 1) !== 0 && off < PACKET_SIZE;

    if (pusi) {
      let streamId = -1;
      let pts = null;
      if (hasPayload && off + 4 <= PACKET_SIZE && pkt[off] === 0 && pkt[off + 1] === 0 && pkt[off + 2] === 1) {
        streamId = pkt[off + 3];
        if (streamId >= 0xbc) pts = readPesPts(pkt, off);
      }
      if (streamId >= 0xbc) {
        const prev = states.get(pid);
        if (prev && prev.hasPes) enqueue(prev);
        let norm;
        if (pts != null) {
          norm = normalizePts(pts);
        } else {
          const step = (streamId >= 0xc0 && streamId <= 0xdf) ? 2351 : 3913;
          const base = lastPidPts.get(pid);
          norm = base != null ? base + step : (latestPts != null ? latestPts : 0);
        }
        lastPidPts.set(pid, norm);
        states.set(pid, { hasPes: true, pts: norm, packets: [Buffer.from(pkt)] });
        return;
      }
      const prev = states.get(pid);
      if (prev && prev.hasPes) {
        enqueue(prev);
        states.set(pid, { hasPes: false });
      }
      // PAT/PMT and other PSI sections go through immediately so the client
      // can set up its demuxer while the first media PES is still prebuffering.
      emit(Buffer.from(pkt));
      return;
    }

    const st = states.get(pid);
    if (st && st.hasPes) st.packets.push(Buffer.from(pkt));
    else emit(Buffer.from(pkt));
  }

  function write(chunk) {
    if (stopped || ending || !chunk || !chunk.length) return;
    if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(chunk);
    if (mode === null) mode = chunk[0] === 0x47 ? 'ts' : 'raw';
    if (mode === 'raw') {
      emit(chunk);
      return;
    }
    const buf = input.length ? Buffer.concat([input, chunk]) : chunk;
    let off = 0;
    while (off + PACKET_SIZE <= buf.length) {
      if (buf[off] !== 0x47) { off++; continue; }
      handlePacket(buf.subarray(off, off + PACKET_SIZE));
      off += PACKET_SIZE;
    }
    input = off < buf.length ? Buffer.from(buf.subarray(off)) : Buffer.alloc(0);
    update();
  }

  function flushStates() {
    for (const st of states.values()) {
      if (st.hasPes) enqueue(st);
    }
    states.clear();
  }

  function end(callback) {
    if (stopped) { if (callback) callback(); return; }
    if (ending) {
      if (callback) endCallback = callback;
      return;
    }
    ending = true;
    endCallback = callback || null;
    if (mode === 'raw') {
      finishEnd();
      return;
    }
    if (mode === 'ts') flushStates();
    if (!queue.length) {
      finishEnd();
      return;
    }
    if (timer) { clearTimeout(timer); timer = null; }
    update();
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    ending = false;
    endCallback = null;
    if (timer) { clearTimeout(timer); timer = null; }
    queue = [];
    states.clear();
    input = Buffer.alloc(0);
    if (paused) {
      paused = false;
      try { resumeSource(); } catch (e) {}
    }
  }

  return { write: write, end: end, stop: stop };
}

module.exports = { createStreamPacer: createStreamPacer, readPesPts: readPesPts };
