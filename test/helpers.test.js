'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const srv = require('../server/server');

test('isYouTubeId accepts 11-char ids and rejects everything else', () => {
  assert.equal(srv.isYouTubeId('dQw4w9WgXcQ'), true);
  assert.equal(srv.isYouTubeId('abc_-123XYZ'), true);
  assert.equal(srv.isYouTubeId('short'), false);
  assert.equal(srv.isYouTubeId('dQw4w9WgXcQ!'), false);
  assert.equal(srv.isYouTubeId(''), false);
  assert.equal(srv.isYouTubeId(null), false);
});

test('isAllowedStreamUrl only allows known streaming CDN hosts', () => {
  // Allowed
  assert.equal(srv.isAllowedStreamUrl('https://www.youtube.com/watch?v=x'), true);
  assert.equal(srv.isAllowedStreamUrl('https://rr1---sn.googlevideo.com/videoplayback?id=1'), true);
  assert.equal(srv.isAllowedStreamUrl('https://video-weaver.fra02.hls.ttvnw.net/v1/playlist'), true);
  assert.equal(srv.isAllowedStreamUrl('https://www.twitch.tv/videos/1'), true);
  assert.equal(srv.isAllowedStreamUrl('http://twitch.tv/x'), true);

  // SSRF / localhost / private networks / spoofing / weird schemes
  const rejected = [
    'http://127.0.0.1:8742/api/probe-report',
    'http://localhost/x',
    'http://[::1]/x',
    'http://10.0.0.1/x',
    'http://192.168.1.1/x',
    'http://169.254.169.254/latest/meta-data/',
    'https://evil.example/twitch.tv',
    'https://twitch.tv.evil.example/x',
    'https://twitch.tv@evil.example/x',
    'https://user:pass@twitch.tv/x',
    'https://twitch.tv:8080/x',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/plain,hi',
    '',
    null,
    undefined,
    'https://' + 'a'.repeat(3000),
  ];
  for (const url of rejected) {
    assert.equal(srv.isAllowedStreamUrl(url), false, 'should reject ' + String(url).slice(0, 60));
  }
});

test('parseStart clamps and validates resume offsets', () => {
  assert.equal(srv.parseStart('60'), 60);
  assert.equal(srv.parseStart(125.9), 125);
  assert.equal(srv.parseStart('0'), 0);
  assert.equal(srv.parseStart('-5'), 0);
  assert.equal(srv.parseStart('abc'), 0);
  assert.equal(srv.parseStart(undefined), 0);
  assert.equal(srv.parseStart('999999'), 6 * 60 * 60);
});

test('sanitizeChannel strips unsafe characters', () => {
  assert.equal(srv.sanitizeChannel('Shroud'), 'Shroud');
  assert.equal(srv.sanitizeChannel('foo bar;rm -rf /'), 'foobarrmrf');
  assert.equal(srv.sanitizeChannel('../../etc/passwd'), 'etcpasswd');
  assert.equal(srv.sanitizeChannel(''), '');
  assert.equal(srv.sanitizeChannel(null), '');
});

test('scaleBitrate maps scales to bitrates', () => {
  assert.equal(srv.scaleBitrate('640:360'), '700k');
  assert.equal(srv.scaleBitrate('854:480'), '1000k');
  assert.equal(srv.scaleBitrate('1280:720'), '1500k');
  assert.equal(srv.scaleBitrate('1920:1080'), '2800k');
});
