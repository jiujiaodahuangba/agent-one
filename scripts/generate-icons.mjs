/**
 * Pure Node.js 4x4 supersampled anti-aliased icon generator for Agenti:
 * Outputs assets/icon.png (1024x1024 for macOS .icns / HiDPI) and multi-resolution assets/icon.ico (16/24/32/48/64/256).
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const OUT_DIR = path.resolve(__dirname, '..', 'assets');
fs.mkdirSync(OUT_DIR, { recursive: true });

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * 4 + 1);
    raw[rowStart] = 0;
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy || 1;
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function samplePixel(nx, ny) {
  // Fluent 2 squircle container
  const halfExtent = 0.89;
  const rad = 0.37;
  const qx = Math.abs(nx) - (halfExtent - rad);
  const qy = Math.abs(ny) - (halfExtent - rad);
  const sdf = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - rad;
  if (sdf > 0.012) return [0, 0, 0, 0];
  const bgAlpha = clamp01(0.5 - sdf * 44);

  // Deep obsidian -> rich royal indigo-violet diagonal gradient
  const gradT = clamp01((nx * 0.8 + ny + 1.8) / 3.6);
  let r = lerp(22, 46, gradT);
  let g = lerp(24, 38, gradT);
  let b = lerp(42, 92, gradT);

  // Top-left indigo/violet ambient sheen
  const glowDist = Math.hypot((nx + 0.25) * 0.85, (ny + 0.38) * 0.85);
  const glow = Math.max(0, 1 - glowDist / 1.2);
  r += glow * glow * 42;
  g += glow * glow * 48;
  b += glow * glow * 108;

  // Inner glass rim highlight
  const rim = clamp01(1 - Math.abs(sdf + 0.022) / 0.018);
  r = lerp(r, 129, rim * 0.48);
  g = lerp(g, 140, rim * 0.48);
  b = lerp(b, 248, rim * 0.62);

  // Closed-loop delivery orbit ring
  const distC = Math.hypot(nx, ny - 0.02);
  const ring = clamp01(1 - Math.abs(distC - 0.63) / 0.028);
  const ringT = clamp01((nx + 0.65) / 1.3);
  r = lerp(r, lerp(56, 167, ringT), ring * 0.65);
  g = lerp(g, lerp(189, 139, ringT), ring * 0.65);
  b = lerp(b, lerp(248, 250, ringT), ring * 0.65);

  // Bold geometric 'A' + rocket apex emblem for Agenti
  const strokes = [
    [0.0, -0.43, -0.34, 0.36, 0.072], // Left leg of A
    [0.0, -0.43, 0.34, 0.36, 0.072],  // Right leg of A
    [-0.18, 0.12, 0.18, 0.12, 0.056], // Crossbar
  ];
  let fg = 0;
  for (const [x1, y1, x2, y2, w] of strokes) {
    const d = distToSegment(nx, ny, x1, y1, x2, y2);
    if (d < w + 0.018) {
      fg = Math.max(fg, clamp01((w - d) * 36 + 0.5));
    }
  }

  r = lerp(r, 248, fg);
  g = lerp(g, 250, fg);
  b = lerp(b, 255, fg);

  // Top-right emerald-cyan live MCP node with clean dark halo cutout
  const dotX = 0.46;
  const dotY = -0.44;
  const dotDist = Math.hypot(nx - dotX, ny - dotY);
  if (dotDist < 0.175) {
    const cutout = clamp01((0.175 - dotDist) * 40);
    r = lerp(r, 24, cutout);
    g = lerp(g, 26, cutout);
    b = lerp(b, 48, cutout);
  }
  if (dotDist < 0.128) {
    const dotA = clamp01((0.128 - dotDist) * 42);
    const dt = clamp01((nx - dotX + 0.13) / 0.26);
    r = lerp(r, lerp(52, 56, dt), dotA);
    g = lerp(g, lerp(211, 189, dt), dotA);
    b = lerp(b, lerp(153, 248, dt), dotA);
  }

  return [
    Math.round(clamp01(r / 255) * 255),
    Math.round(clamp01(g / 255) * 255),
    Math.round(clamp01(b / 255) * 255),
    Math.round(bgAlpha * 255),
  ];
}

function renderIcon(size) {
  const ss = size >= 512 ? 2 : size <= 32 ? 4 : 3;
  const buf = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let sa = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const px = x + (sx + 0.5) / ss;
          const py = y + (sy + 0.5) / ss;
          const nx = (px / size) * 2 - 1;
          const ny = (py / size) * 2 - 1;
          const [r, g, b, a] = samplePixel(nx, ny);
          const af = a / 255;
          sr += r * af;
          sg += g * af;
          sb += b * af;
          sa += a;
        }
      }
      const n = ss * ss;
      const avgA = Math.round(sa / n);
      const idx = (y * size + x) * 4;
      if (avgA > 0) {
        const totalAlphaF = sa / (n * 255);
        buf[idx] = Math.min(255, Math.round(sr / n / totalAlphaF));
        buf[idx + 1] = Math.min(255, Math.round(sg / n / totalAlphaF));
        buf[idx + 2] = Math.min(255, Math.round(sb / n / totalAlphaF));
        buf[idx + 3] = avgA;
      }
    }
  }
  return encodePng(size, size, buf);
}

function buildIco(pngBuffersWithSizes) {
  const count = pngBuffersWithSizes.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);

  const dirEntries = [];
  let offset = 6 + count * 16;
  for (const { size, data } of pngBuffersWithSizes) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(data.length, 8);
    entry.writeUInt32LE(offset, 12);
    dirEntries.push(entry);
    offset += data.length;
  }

  return Buffer.concat([header, ...dirEntries, ...pngBuffersWithSizes.map((x) => x.data)]);
}

const icoSizes = [256, 64, 48, 32, 24, 16];
const renderedIco = icoSizes.map((size) => ({ size, data: renderIcon(size) }));
const png1024 = renderIcon(1024);

fs.writeFileSync(path.join(OUT_DIR, 'icon.png'), png1024);
fs.writeFileSync(path.join(OUT_DIR, 'icon.ico'), buildIco(renderedIco));
console.log(`[gen:icons] Generated ${path.join(OUT_DIR, 'icon.png')} (1024x1024) and ${path.join(OUT_DIR, 'icon.ico')}`);
