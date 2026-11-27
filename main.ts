// png-squeeze-01 R1 — lossless PNG squeezer, written from scratch (Node 22, built-ins only).
//
// Strategy
//   1. Decode the stored RGBA screenshot.
//   2. Pick the cheapest colour type that holds every pixel exactly:
//      palette (<=256 distinct RGBA quads, +tRNS when alpha varies), grey,
//      grey+alpha, RGB, or RGBA.
//   3. Search filter plans (fixed 0..4 + per-row minimum-signed-sum) and rank them
//      by zero-order entropy of the filtered bytes; deflate the best two plans
//      with zlib level 9 (default + filtered strategy, memLevel 9) and keep the
//      smallest real output.
//   4. Emit a minimal PNG: IHDR, PLTE/tRNS only when needed, one IDAT, IEND.
// Deterministic: no clock, no randomness, fixed iteration orders.

import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- PNG writing

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function pngOf(chunks: Array<[string, Uint8Array]>): Uint8Array {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------- PNG reading

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decode any 8-bit non-interlaced PNG of colour type 0/2/3/4/6 to RGBA. */
function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header: { width: number; height: number; colourType: number } | null = null;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let ended = false;
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
  }
  if (!header || !ended || idat.length === 0) throw new Error('bad PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else throw new Error('bad filter type');
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    if (!palette) throw new Error('palette PNG without PLTE');
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- filtering

function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** Filter `samples` (height rows of width*bpp) under one plan; returns filtered bytes. */
function applyPlan(samples: Uint8Array, width: number, height: number, bpp: number, plan: number | 'minsum'): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const dst = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    if (plan === 'minsum') {
      let best = Infinity;
      let bestType = 0;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t]);
        const s = signedSum(trial[t]);
        if (s < best) {
          best = s;
          bestType = t;
        }
      }
      dst.set(trial[bestType]);
      raw[y * (stride + 1)] = bestType;
    } else {
      filterRow(plan, cur, prev, bpp, dst);
      raw[y * (stride + 1)] = plan;
    }
  }
  return raw;
}

// ---------------------------------------------------------------- encoding

interface Encoded {
  png: Uint8Array;
  colourType: number;
  bytes: number;
}

function assemblePng(width: number, height: number, colourType: number, extra: Array<[string, Uint8Array]>, comp: Uint8Array): Uint8Array {
  const chunks: Array<[string, Uint8Array]> = [['IHDR', ihdrOf(width, height, colourType)], ...extra, ['IDAT', comp], ['IEND', new Uint8Array(0)]];
  return pngOf(chunks);
}

interface Rep {
  samples: Uint8Array;
  colourType: number;
  extra: Array<[string, Uint8Array]>;
}

/**
 * Best PNG for one representation: filter all 6 plans (small streams) or the
 * 3 lowest-entropy plans (large streams), deflate each at level 9 strategy 0,
 * keep the smallest real file. Returns the PNG and the winning filtered bytes
 * (so the caller can retry it with strategy 1).
 */
function bestForRep(rep: Rep, width: number, height: number): { png: Uint8Array; raw: Uint8Array } {
  const bpp = CHANNELS[rep.colourType];
  // Deflate EVERY plan for real. Zero-order entropy mis-ranks plans badly
  // here (an unfiltered stream can hold long LZ77 runs entropy cannot see),
  // so no plan is shortlisted by estimate.
  const plans: Array<number | 'minsum'> = [0, 1, 2, 3, 4, 'minsum'];
  let bestPng: Uint8Array | null = null;
  let bestRaw: Uint8Array | null = null;
  for (const plan of plans) {
    const raw = applyPlan(rep.samples, width, height, bpp, plan);
    const comp = deflateSync(raw, { level: 9, memLevel: 9, strategy: 0 });
    const png = assemblePng(width, height, rep.colourType, rep.extra, comp);
    if (bestPng === null || png.length < bestPng.length) {
      bestPng = png;
      bestRaw = raw;
    }
  }
  return { png: bestPng as Uint8Array, raw: bestRaw as Uint8Array };
}

function encodeImage(rgba: Uint8Array, width: number, height: number): Encoded {
  const n = width * height;
  // Analyse: distinct colours, grey?, opaque?
  const counts = new Map<number, number>();
  const firstSeen: number[] = [];
  let grey = true;
  let opaque = true;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    const key = r * 16777216 + g * 65536 + b * 256 + a;
    const c = counts.get(key);
    if (c === undefined) {
      counts.set(key, 1);
      firstSeen.push(key);
    } else counts.set(key, c + 1);
  }

  // Candidate representations. A palette can be far worse than the natural
  // reduced type when colours form smooth gradients (indices destroy the
  // spatial smoothness filters exploit), so every eligible representation is
  // encoded for real and the smallest file wins.
  const reps: Rep[] = [];

  if (counts.size <= 256) {
    // Palette mode, frequency order and first-seen order.
    const byFreq = [...counts.entries()].sort((x, y) => y[1] - x[1] || firstSeen.indexOf(x[0]) - firstSeen.indexOf(y[0]));
    for (const order of [byFreq.map((e) => e[0]), firstSeen]) {
      const indexOf = new Map<number, number>();
      order.forEach((k, idx) => indexOf.set(k, idx));
      const samples = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        samples[i] = indexOf.get(rgba[i * 4] * 16777216 + rgba[i * 4 + 1] * 65536 + rgba[i * 4 + 2] * 256 + rgba[i * 4 + 3]) as number;
      }
      const palette = new Uint8Array(order.length * 3);
      const alphas = new Uint8Array(order.length);
      order.forEach((k, idx) => {
        palette[idx * 3] = Math.floor(k / 16777216);
        palette[idx * 3 + 1] = Math.floor(k / 65536) % 256;
        palette[idx * 3 + 2] = Math.floor(k / 256) % 256;
        alphas[idx] = k % 256;
      });
      let lastOpaque = -1;
      for (let i = 0; i < alphas.length; i++) if (alphas[i] !== 255) lastOpaque = i;
      const extra: Array<[string, Uint8Array]> = [['PLTE', palette]];
      if (lastOpaque >= 0) extra.push(['tRNS', alphas.subarray(0, lastOpaque + 1)]);
      reps.push({ samples, colourType: 3, extra });
    }
  }

  if (grey) {
    if (opaque) {
      const samples = new Uint8Array(n);
      for (let i = 0; i < n; i++) samples[i] = rgba[i * 4];
      reps.push({ samples, colourType: 0, extra: [] });
    } else {
      const samples = new Uint8Array(n * 2);
      for (let i = 0; i < n; i++) {
        samples[i * 2] = rgba[i * 4];
        samples[i * 2 + 1] = rgba[i * 4 + 3];
      }
      reps.push({ samples, colourType: 4, extra: [] });
    }
  } else if (opaque) {
    const samples = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) {
      samples[i * 3] = rgba[i * 4];
      samples[i * 3 + 1] = rgba[i * 4 + 1];
      samples[i * 3 + 2] = rgba[i * 4 + 2];
    }
    reps.push({ samples, colourType: 2, extra: [] });
  } else {
    reps.push({ samples: rgba, colourType: 6, extra: [] });
  }

  let best: { png: Uint8Array; raw: Uint8Array; rep: Rep } | null = null;
  for (const rep of reps) {
    const r = bestForRep(rep, width, height);
    if (best === null || r.png.length < best.png.length) best = { png: r.png, raw: r.raw, rep };
  }
  // Retry the winning filtered stream with the filtered deflate strategy.
  const b = best as NonNullable<typeof best>;
  const comp1 = deflateSync(b.raw, { level: 9, memLevel: 9, strategy: 1 });
  const png1 = assemblePng(width, height, b.rep.colourType, b.rep.extra, comp1);
  const png = png1.length < b.png.length ? png1 : b.png;
  return { png, colourType: b.rep.colourType, bytes: png.length };
}

// ---------------------------------------------------------------- main

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const { width, height, rgba } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const enc = encodeImage(rgba, width, height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), enc.png);
}
