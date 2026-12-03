// Generates the app icons as PNGs with no dependencies (zlib is built in).
// Run: node scripts/make-icons.mjs   → public/icons/*.png
// Design: teal tile, white compass face, coral/teal needle pointing north-east.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'icons');
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const TEAL = hex('#0f6b62');
const WHITE = hex('#fcfcfb');
const CORAL = hex('#eb6834');
const DARK = hex('#0b4f48');

const CRC = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, pixel) {
  const raw = Buffer.alloc((size * 3 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 3 + 1)] = 0;
    for (let x = 0; x < size; x++) raw.set(pixel(x, y), y * (size * 3 + 1) + 1 + x * 3);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// Shape test in unit coordinates (0..1), centre (0.5, 0.5)
const inTri = (px, py, [a, b, c]) => {
  const s = (p1, p2) => (px - p2[0]) * (p1[1] - p2[1]) - (p1[0] - p2[0]) * (py - p2[1]);
  const d1 = s(a, b), d2 = s(b, c), d3 = s(c, a);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
};
const ang = Math.PI / 4; // needle points north-east
const dir = [Math.sin(ang), -Math.cos(ang)];
const perp = [-dir[1], dir[0]];
const C = [0.5, 0.5];
const pt = (along, side) => [C[0] + dir[0] * along + perp[0] * side, C[1] + dir[1] * along + perp[1] * side];
const north = [pt(0.24, 0), pt(0, 0.07), pt(0, -0.07)];
const south = [pt(-0.24, 0), pt(0, 0.07), pt(0, -0.07)];
function colour(u, v) {
  const r = Math.hypot(u - 0.5, v - 0.5);
  if (inTri(u, v, north)) return CORAL;
  if (inTri(u, v, south)) return DARK;
  if (r < 0.035) return WHITE;
  if (r < 0.31) return WHITE;
  if (r < 0.335) return DARK;
  return TEAL; // full-bleed background → works as a "maskable" icon
}
function render(size) {
  const SS = 4; // 4×4 supersampling for smooth edges
  return png(size, (x, y) => {
    const acc = [0, 0, 0];
    for (let i = 0; i < SS; i++) for (let j = 0; j < SS; j++) {
      const c = colour((x + (i + 0.5) / SS) / size, (y + (j + 0.5) / SS) / size);
      acc[0] += c[0]; acc[1] += c[1]; acc[2] += c[2];
    }
    return acc.map((v) => Math.round(v / (SS * SS)));
  });
}

fs.mkdirSync(OUT, { recursive: true });
for (const [name, size] of [['icon-192.png', 192], ['icon-512.png', 512], ['apple-touch-icon.png', 180], ['favicon-32.png', 32]]) {
  fs.writeFileSync(path.join(OUT, name), render(size));
  console.log('wrote', name);
}
