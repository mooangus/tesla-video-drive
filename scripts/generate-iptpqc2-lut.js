'use strict';
// Generate the 3D LUT used to convert Dolby Vision Profile 5 (IPTPQc2) to
// BT.2020 PQ RGB for tone-mapping on the server.
//
// Profile 5 stores pixels in Dolby's IPT-PQ-C2 colour space. Decoders that do
// not understand it treat the planes as ordinary YCbCr, which produces the
// well-known green/purple cast. This LUT applies the inverse IPTPQc2 transform
// (YCbCr -> IPT -> LMS -> linear LMS -> XYZ -> linear RGB -> PQ RGB) so the
// regular zscale/tonemap HDR-to-SDR chain can finish the conversion.
//
// Usage: node scripts/generate-iptpqc2-lut.js [size] [output]
// Defaults: size=33, output=server/dv-p5-iptpqc2.cube

const fs = require('fs');
const path = require('path');

const SIZE = parseInt(process.argv[2] || '33', 10);
const OUT = process.argv[3] || path.join(__dirname, '..', 'server', 'dv-p5-iptpqc2.cube');
if (!Number.isInteger(SIZE) || SIZE < 2 || SIZE > 256) {
  console.error('LUT size must be an integer between 2 and 256');
  process.exit(1);
}

function mulMV(M, v) {
  return M.map(function (row) { return row[0] * v[0] + row[1] * v[1] + row[2] * v[2]; });
}

function inv(M) {
  const a = M[0][0], b = M[0][1], c = M[0][2];
  const d = M[1][0], e = M[1][1], f = M[1][2];
  const g = M[2][0], h = M[2][1], i = M[2][2];
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [
    [A / det, (c * h - b * i) / det, (b * f - c * e) / det],
    [B / det, (a * i - c * g) / det, (c * d - a * f) / det],
    [C / det, (b * g - a * h) / det, (a * e - b * d) / det],
  ];
}

// Matrices match the IPTPQc2 inverse transform (BT.2020 NCL YCbCr -> IPT).
const RGB_TO_YCBCR = [
  [0.2627002120112671, 0.6779980715188708, 0.05930171646986196],
  [-0.2627002120112671 / 1.8804, -0.6779980715188708 / 1.8804, 0.5],
  [0.5, -0.6779980715188708 / 1.4748, -0.05930171646986196 / 1.4748],
];
const LMS_TO_IPT = [
  [0.4000, 0.4000, 0.2000],
  [4.4550, -4.8510, 0.3960],
  [0.8056, 0.3572, -1.1628],
];
const IPT_TO_LMS = inv(LMS_TO_IPT);
const RGB_TO_XYZ = [
  [0.6369580483012914, 0.14461690358620832, 0.1688809751641721],
  [0.2627002120112671, 0.6779980715188708, 0.05930171646986196],
  [0.0, 0.028072693049087428, 1.060985057710791],
];
const XYZ_TO_RGB = inv(RGB_TO_XYZ);
const XYZ_TO_LMS = [
  [0.4002, 0.7076, -0.0808],
  [-0.2263, 1.1653, 0.0457],
  [0.0, 0.0, 0.9182],
];
const LMS_TO_XYZ = inv(XYZ_TO_LMS);

const M1 = 2610 / 4096 / 4;
const M2 = 2523 / 4096 * 128;
const C1 = 3424 / 4096;
const C2 = 2413 / 4096 * 32;
const C3 = 2392 / 4096 * 32;
const PW = 10000;

function pqEotf(x) {
  const t = Math.pow(x, 1 / M2);
  return Math.pow(Math.max(t - C1, 0) / (C2 - C3 * t), 1 / M1) * PW;
}

function pqEotfInv(x) {
  const t = Math.pow(Math.max(x, 0) / PW, M1);
  return Math.pow((C1 + C2 * t) / (1 + C3 * t), M2);
}

function crosstalkInv(x, a) {
  const b = 1 - a;
  const c = 1 / (1 - 3 * a);
  const T = [[b, -a, -a], [-a, b, -a], [-a, -a, b]];
  return mulMV(T, x).map(function (v) { return v * c; });
}

function transform(rgb) {
  const ycc = mulMV(RGB_TO_YCBCR, rgb);
  let lms = mulMV(IPT_TO_LMS, ycc);
  lms = lms.map(function (v) { return pqEotf(Math.max(v, 0)); });
  lms = crosstalkInv(lms, 0.02);
  const xyz = mulMV(LMS_TO_XYZ, lms);
  const lin = mulMV(XYZ_TO_RGB, xyz).map(function (v) { return Math.max(v, 0) / PW; });
  return lin.map(function (v) { return Math.min(1, Math.max(0, pqEotfInv(v * PW))); });
}

const lines = [
  'TITLE "Dolby Vision Profile 5 IPTPQc2 to BT.2020 PQ"',
  'LUT_3D_SIZE ' + SIZE,
];
for (let bi = 0; bi < SIZE; bi++) {
  const b = bi / (SIZE - 1);
  for (let gi = 0; gi < SIZE; gi++) {
    const g = gi / (SIZE - 1);
    for (let ri = 0; ri < SIZE; ri++) {
      const r = ri / (SIZE - 1);
      const o = transform([r, g, b]);
      lines.push(o.map(function (v) { return v.toFixed(6); }).join(' '));
    }
  }
}
fs.writeFileSync(OUT, lines.join('\n') + '\n');
console.log('Wrote ' + OUT + ' (' + SIZE + '^3)');
