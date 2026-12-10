// Generates tests/fixtures/images/diagram.png + diagram.json (Worker C fixtures, SPEC §L.3 scenario 3).
// A loss-curve diagram: axes, grid, the loss curve, and a violet "gradient" box around the tangent
// arrow at one point of the curve. No colour is within ΔE 20 of the three ink colours (D5 pixel check).
// Run: node scripts/make-fixtures.mjs
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'tests', 'fixtures', 'images');
const W = 1200, H = 800;

const C = {
  bg: '#FFFFFF', grid: '#ECEEF2', axis: '#333A45', curve: '#2B2F36', text: '#3A404C',
  boxFill: '#ECE8FB', boxLine: '#5A46C8', arrow: '#5A46C8', point: '#2B2F36', minimum: '#2F7D5B',
};
const INKS = { tutor: '#E8590C', user: '#1971C2', marker: '#FFD43B' };

// ── colour checks (CIE76, same maths as src/context/pixel-check.ts) ──
const hex = (h) => { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
const lin = (c) => { const v = c / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
function lab([r, g, b]) {
  const R = lin(r), G = lin(g), B = lin(b);
  const X = (R * 0.4124564 + G * 0.3575761 + B * 0.1804375) / 0.95047;
  const Y = R * 0.2126729 + G * 0.7151522 + B * 0.072175;
  const Z = (R * 0.0193339 + G * 0.119192 + B * 0.9503041) / 1.08883;
  const f = (t) => (t > 216 / 24389 ? Math.cbrt(t) : (841 / 108) * t + 4 / 29);
  return [116 * f(Y) - 16, 500 * (f(X) - f(Y)), 200 * (f(Y) - f(Z))];
}
const dE = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
for (const [name, c] of Object.entries(C)) {
  for (const [ink, ic] of Object.entries(INKS)) {
    const d = dE(lab(hex(c)), lab(hex(ic)));
    if (d < 20) throw new Error(`colour ${name} ${c} is within ΔE ${d.toFixed(1)} of ${ink} ink ${ic}`);
  }
}

// ── raster ──
const png = new PNG({ width: W, height: H });
function px(x, y, [r, g, b], a = 1) {
  x = Math.round(x); y = Math.round(y);
  if (x < 0 || y < 0 || x >= W || y >= H) return;
  const o = (y * W + x) * 4;
  png.data[o] = Math.round(png.data[o] * (1 - a) + r * a);
  png.data[o + 1] = Math.round(png.data[o + 1] * (1 - a) + g * a);
  png.data[o + 2] = Math.round(png.data[o + 2] * (1 - a) + b * a);
  png.data[o + 3] = 255;
}
function fillRect(x, y, w, h, col) { const c = hex(col); for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) px(i, j, c); }
function strokeRect(x, y, w, h, t, col) { fillRect(x, y, w, t, col); fillRect(x, y + h - t, w, t, col); fillRect(x, y, t, h, col); fillRect(x + w - t, y, t, h, col); }
function disk(cx, cy, r, col) {
  const c = hex(col);
  for (let j = Math.floor(cy - r - 1); j <= cy + r + 1; j++) for (let i = Math.floor(cx - r - 1); i <= cx + r + 1; i++) {
    const d = Math.hypot(i - cx, j - cy);
    if (d <= r - 0.5) px(i, j, c); else if (d < r + 0.5) px(i, j, c, r + 0.5 - d);
  }
}
function line(x1, y1, x2, y2, width, col) {
  const n = Math.ceil(Math.hypot(x2 - x1, y2 - y1));
  for (let k = 0; k <= n; k++) disk(x1 + ((x2 - x1) * k) / n, y1 + ((y2 - y1) * k) / n, width / 2, col);
}
function arrow(x1, y1, x2, y2, width, col) {
  line(x1, y1, x2, y2, width, col);
  const a = Math.atan2(y2 - y1, x2 - x1), L = 22, s = 0.45;
  line(x2, y2, x2 - L * Math.cos(a - s), y2 - L * Math.sin(a - s), width, col);
  line(x2, y2, x2 - L * Math.cos(a + s), y2 - L * Math.sin(a + s), width, col);
}

// 5×7 bitmap glyphs for the labels.
const FONT = {
  a: ['00000', '00000', '01110', '00001', '01111', '10001', '01111'],
  d: ['00001', '00001', '01101', '10011', '10001', '10011', '01101'],
  e: ['00000', '00000', '01110', '10001', '11111', '10000', '01110'],
  g: ['00000', '01111', '10001', '10001', '01111', '00001', '01110'],
  i: ['00100', '00000', '01100', '00100', '00100', '00100', '01110'],
  l: ['01100', '00100', '00100', '00100', '00100', '00100', '01110'],
  m: ['00000', '00000', '11010', '10101', '10101', '10101', '10101'],
  n: ['00000', '00000', '10110', '11001', '10001', '10001', '10001'],
  o: ['00000', '00000', '01110', '10001', '10001', '10001', '01110'],
  p: ['00000', '11110', '10001', '10001', '11110', '10000', '10000'],
  r: ['00000', '00000', '10110', '11001', '10000', '10000', '10000'],
  s: ['00000', '00000', '01111', '10000', '01110', '00001', '11110'],
  t: ['01000', '01000', '11100', '01000', '01000', '01001', '00110'],
  u: ['00000', '00000', '10001', '10001', '10001', '10011', '01101'],
  w: ['00000', '00000', '10001', '10001', '10101', '10101', '01010'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
};
function text(str, x, y, scale, col) {
  let cx = x;
  for (const ch of str) {
    const g = FONT[ch];
    if (!g) throw new Error(`no glyph for ${ch}`);
    g.forEach((row, j) => [...row].forEach((bit, i) => { if (bit === '1') fillRect(cx + i * scale, y + j * scale, scale, scale, col); }));
    cx += 6 * scale;
  }
  return cx - x;
}

// ── drawing ──
fillRect(0, 0, W, H, C.bg);
const plot = { x0: 140, y0: 70, x1: 1120, y1: 690 };
for (let gx = plot.x0; gx <= plot.x1; gx += 98) fillRect(gx, plot.y0, 1, plot.y1 - plot.y0, C.grid);
for (let gy = plot.y0; gy <= plot.y1; gy += 62) fillRect(plot.x0, gy, plot.x1 - plot.x0, 1, C.grid);
line(plot.x0, plot.y1, plot.x1 + 10, plot.y1, 3, C.axis);   // x axis
line(plot.x0, plot.y1, plot.x0, plot.y0 - 10, 3, C.axis);   // y axis
arrow(plot.x1 - 10, plot.y1, plot.x1 + 20, plot.y1, 3, C.axis);
arrow(plot.x0, plot.y0 + 10, plot.x0, plot.y0 - 20, 3, C.axis);
text('loss', 40, plot.y0 + 10, 4, C.text);
text('w', plot.x1 + 6, plot.y1 + 22, 4, C.text);

// Loss curve L(w) = 1.6 (w − 0.62)² + 0.12 on w ∈ [0, 1], drawn into the plot box.
const L = (w) => 1.6 * (w - 0.62) ** 2 + 0.12;
const toX = (w) => plot.x0 + 30 + w * (plot.x1 - plot.x0 - 60);
const toY = (l) => plot.y1 - 20 - (l / 0.8) * (plot.y1 - plot.y0 - 60);
let prev = null;
for (let k = 0; k <= 400; k++) {
  const w = k / 400, p = [toX(w), toY(L(w))];
  if (prev) line(prev[0], prev[1], p[0], p[1], 5, C.curve);
  prev = p;
}
// Minimum marker.
disk(toX(0.62), toY(L(0.62)), 8, C.minimum);
text('minimum', toX(0.62) - 120, toY(L(0.62)) + 26, 4, C.minimum);

// Gradient at w = 0.2: tangent arrow pointing uphill direction reversed (descent), inside a labelled box.
const w0 = 0.2, slope = 3.2 * (w0 - 0.62);
const px0 = toX(w0), py0 = toY(L(w0));
const dxPx = (plot.x1 - plot.x0 - 60), dyPx = (plot.y1 - plot.y0 - 60) / 0.8;
const dir = [dxPx * 0.1, -slope * 0.1 * dyPx];            // tangent direction for Δw = 0.1 (downhill to the right)
const len = Math.hypot(dir[0], dir[1]);
const ux = dir[0] / len, uy = dir[1] / len;
const ax1 = px0 - ux * 70, ay1 = py0 - uy * 70, ax2 = px0 + ux * 150, ay2 = py0 + uy * 150;
const pad = 30;
const box = {
  x: Math.round(Math.min(ax1, ax2) - pad), y: Math.round(Math.min(ay1, ay2) - pad - 50),
  w: 0, h: 0,
};
box.w = Math.round(Math.max(ax1, ax2) + pad) - box.x;
box.h = Math.round(Math.max(ay1, ay2) + pad) - box.y;
fillRect(box.x, box.y, box.w, box.h, C.boxFill);
strokeRect(box.x, box.y, box.w, box.h, 3, C.boxLine);
text('gradient', box.x + 16, box.y + 16, 4, C.boxLine);
// Redraw the curve segment over the box fill so the curve stays continuous.
prev = null;
for (let k = 0; k <= 400; k++) {
  const w = k / 400, p = [toX(w), toY(L(w))];
  if (prev && (p[0] >= box.x - 6 && p[0] <= box.x + box.w + 6)) line(prev[0], prev[1], p[0], p[1], 5, C.curve);
  prev = p;
}
arrow(ax1, ay1, ax2, ay2, 5, C.arrow);
disk(px0, py0, 8, C.point);

// ── write ──
mkdirSync(outDir, { recursive: true });
writeFileSync(path.join(outDir, 'diagram.png'), PNG.sync.write(png));
const n = (v, size) => Math.round((v / size) * 1000);
const sidecar = {
  width: W,
  height: H,
  description: 'Loss curve L(w); the violet box labelled "gradient" contains the tangent arrow at w = 0.2.',
  targets: {
    gradient: { x1: n(box.x, W), y1: n(box.y, H), x2: n(box.x + box.w, W), y2: n(box.y + box.h, H) },
    minimum: { x1: n(toX(0.62) - 20, W), y1: n(toY(L(0.62)) - 20, H), x2: n(toX(0.62) + 20, W), y2: n(toY(L(0.62)) + 20, H) },
  },
};
writeFileSync(path.join(outDir, 'diagram.json'), `${JSON.stringify(sidecar, null, 2)}\n`);
console.log(`wrote diagram.png ${W}x${H}; gradient box px ${JSON.stringify(box)} → norm ${JSON.stringify(sidecar.targets.gradient)}`);
