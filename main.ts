// png-squeeze-01: squeeze a 1280x720 RGBA screenshot into the smallest lossless PNG.
//
// Strategy (all in-repo, Node 22 built-ins only, deterministic, no clock):
//   1. Decode the stored PNG to RGBA.
//   2. Analyse: opaque? grey? at most 256 colours? one transparent key value?
//   3. Try the lossless forms that hold the image exactly, as make.fun's own
//      scale compressor screens them (scale.mjs): palette by count / by
//      luminance, grey / grey+alpha / RGB / RGBA, with a tRNS key when the
//      image is opaque-or-one-transparent-value.
//   4. For each form try filter choices per row: fixed 0..4, minimum-sum,
//      fewest-distinct-pairs, and brute force (each filter weighed by a real
//      zlib run at level 4 over the 32 KiB written before the row).
//   5. Screen every candidate with zlib level 6, then write the winner
//      with an optimal-parse DEFLATE (shortest-path parse, dynamic Huffman,
//      one refinement pass) or zlib level 9, whichever is smaller, counting
//      PLTE/tRNS chunk overhead; the answer is decoded again and checked
//      against the input pixels before it is written.
//
// One run answers all 8 instances of a set; work is bounded by the data,
// never by the wall clock, so two runs write the same bytes.
//
// MIT licence. Built by an AI agent for make.fun's "Squeeze screenshots
// into the smallest PNG, 27 November 2026" bounty.

import { deflateSync, inflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- PNG codec

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0);
    out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2);
    out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    if (prev === null) { out.set(cur); return; }
    for (let i = 0; i < n; i++) out[i] = cur[i] - prev[i];
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      out[i] = cur[i] - ((a + b) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** Decode a bit-depth-8, non-interlaced PNG (colour types 0, 2, 3, 4, 6) to RGBA. */
function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    if (at + 12 > bytes.length) throw new Error('chunk cut short');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (!header || header.depth !== 8 || header.interlace !== 0) throw new Error('unsupported PNG header');
  const ch = CHANNELS[header.colourType];
  if (ch === undefined) throw new Error('unsupported colour type ' + header.colourType);
  const total = idat.reduce((a, d) => a + d.length, 0);
  const z = new Uint8Array(total);
  let o = 0;
  for (const d of idat) { z.set(d, o); o += d.length; }
  const raw = inflateSync(z);
  const { width, height } = header;
  const stride = width * ch;
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[rp++];
    const row = raw.subarray(rp, rp + stride);
    rp += stride;
    const cur = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? cur[i - ch] : 0;
      const b = prev[i];
      const c = i >= ch ? prev[i - ch] : 0;
      let v;
      if (f === 0) v = row[i];
      else if (f === 1) v = row[i] + a;
      else if (f === 2) v = row[i] + b;
      else if (f === 3) v = row[i] + ((a + b) >> 1);
      else v = row[i] + paeth(a, b, c);
      cur[i] = v & 0xff;
    }
    prev.set(cur);
    // Expand the row's samples to RGBA.
    const ct = header.colourType;
    for (let x = 0; x < width; x++) {
      const d = (y * width + x) * 4;
      if (ct === 6) {
        rgba[d] = cur[x * 4]; rgba[d + 1] = cur[x * 4 + 1]; rgba[d + 2] = cur[x * 4 + 2]; rgba[d + 3] = cur[x * 4 + 3];
      } else if (ct === 2) {
        rgba[d] = cur[x * 3]; rgba[d + 1] = cur[x * 3 + 1]; rgba[d + 2] = cur[x * 3 + 2]; rgba[d + 3] = 255;
      } else if (ct === 0) {
        rgba[d] = rgba[d + 1] = rgba[d + 2] = cur[x]; rgba[d + 3] = 255;
      } else if (ct === 4) {
        rgba[d] = rgba[d + 1] = rgba[d + 2] = cur[x * 2]; rgba[d + 3] = cur[x * 2 + 1];
      } else {
        const idx = cur[x];
        const p = idx * 3;
        rgba[d] = palette[p]; rgba[d + 1] = palette[p + 1]; rgba[d + 2] = palette[p + 2];
        rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
    // tRNS key for grey / RGB: pixels of the key value are transparent.
    if ((ct === 0 || ct === 2) && trns) {
      const key = ct === 0 ? trns[0] * 256 + trns[1] : (trns[0] * 256 + trns[1]) * 65536 + (trns[2] * 256 + trns[3]) * 256 + (trns[4] * 256 + trns[5]);
      for (let x = 0; x < width; x++) {
        const d = (y * width + x) * 4;
        const v = ct === 0 ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
        if (v === key) rgba[d + 3] = 0;
      }
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- analysis

function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

/** The one fully transparent value the image may key by tRNS, or null. */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// ---------------------------------------------------------------- filtering

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

/**
 * Filtered data for `samples` (height rows of width x bpp), each row behind
 * its filter byte. `choice`: a fixed filter 0..4, 'minsum', 'pairs' or
 * 'brute' (each filter weighed by a real zlib run at level 4 over the 32 KiB
 * written before the row; the smallest kept, the lower type on a tie).
 */
function filtered(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- screening

const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

/** Hash-chain depth for the optimal-parse deflate, by filtered size and by
 * how hard the image screened (level-6 bytes / filtered bytes): deep search
 * pays on easy, repetitive data and wastes time on hard, photo-like data. */
function chainFor(size, ratio) {
  if (size <= 1200000) return ratio < 0.10 ? 1024 : 256;
  return ratio < 0.12 ? 256 : 128;
}

const FILTERS = {
  palette: [0],
  paletteByLuminance: [0, 'minsum', 'brute'],
  channels: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
};

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [['count', FILTERS.palette], ['luminance', FILTERS.paletteByLuminance]]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/** The smallest lossless PNG of one RGBA image. */
function squeeze(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, data, bytes };
      } else spare = data;
    }
  }
  // Final encodings of the winner's filtered data, smallest first:
  // the optimal-parse deflate, then zlib level 9 as a fallback.
  const idatOptimal = deflateOptimal(best.data, { blockSize: 262144, maxChain: chainFor(best.data.length, best.bytes / best.data.length), refine: true });
  const idatZlib = deflateSync(best.data, { level: 9, memLevel: 8 });
  const candidates = [idatOptimal, idatZlib].sort((a, b) => a.length - b.length);
  for (const idat of candidates) {
    const png = pngOfForm(width, height, best.form, new Uint8Array(idat.buffer, idat.byteOffset, idat.length));
    // Verify the answer decodes to exactly the input pixels before trusting it.
    const read = decodePng(png);
    if (read.width === width && read.height === height && read.rgba.length === rgba.length) {
      let same = true;
      for (let i = 0; i < rgba.length; i++) {
        if (read.rgba[i] !== rgba[i]) { same = false; break; }
      }
      if (same) return png;
    }
  }
  throw new Error('no final encoding verified');
}

// Optimal-parse DEFLATE encoder (zopfli-style: shortest-path parse with a
// fixed-cost model, one refinement pass with dynamic costs, dynamic Huffman
// blocks). Synchronous, deterministic, no clock, no randomness.
// Input: filtered bytes (Uint8Array). Output: a zlib stream (Uint8Array).

// ---- DEFLATE tables ----
const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_INFO = new Array(259);
for (let i = 0; i < 29; i++) {
  for (let l = LENGTH_BASE[i]; l < (i + 1 < 29 ? LENGTH_BASE[i + 1] : 259); l++) {
    LEN_INFO[l] = { code: 257 + i, extra: LENGTH_EXTRA[i] };
  }
}
const DIST_INFO = new Array(32769);
for (let i = 0; i < 30; i++) {
  for (let d = DIST_BASE[i]; d < (i + 1 < 30 ? DIST_BASE[i + 1] : 32769); d++) {
    DIST_INFO[d] = { code: i, extra: DIST_EXTRA[i] };
  }
}
// Candidate match lengths for a max match length m: every length-code
// boundary <= m, plus m itself.
const CAND_LENGTHS = new Array(259);
for (let m = 3; m <= 258; m++) {
  const set = [];
  for (let i = 0; i < 29; i++) {
    if (LENGTH_BASE[i] > m) break;
    set.push(LENGTH_BASE[i]);
  }
  if (set[set.length - 1] !== m) set.push(m);
  CAND_LENGTHS[m] = set;
}

const FIXED_LITLEN = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LITLEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;

// Costs are scaled by 16 (1 bit = 16 units) so the DP stays in integers.
const SCALE = 16;

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---- Bit writer (LSB-first) ----
class BitWriter {
  constructor(capacity) {
    this.out = new Uint8Array(capacity + 65536);
    this.pos = 0;
    this.bitbuf = 0;
    this.bitcnt = 0;
  }
  grow() {
    const bigger = new Uint8Array(this.out.length * 2);
    bigger.set(this.out.subarray(0, this.pos));
    this.out = bigger;
  }
  writeBits(value, count) {
    this.bitbuf |= (value << this.bitcnt) >>> 0;
    this.bitcnt += count;
    while (this.bitcnt >= 8) {
      if (this.pos >= this.out.length) this.grow();
      this.out[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  // Write a Huffman code (stored MSB-first): reverse its bits, then LSB-first.
  writeCode(code, count) {
    let v = 0;
    for (let i = 0; i < count; i++) v = (v << 1) | ((code >>> i) & 1);
    this.writeBits(v, count);
  }
  finish() {
    if (this.bitcnt > 0) {
      if (this.pos >= this.out.length) this.grow();
      this.out[this.pos++] = this.bitbuf & 0xff;
      this.bitbuf = 0; this.bitcnt = 0;
    }
    return this.out.subarray(0, this.pos);
  }
}

// ---- Huffman code lengths, max `maxLen` ----
// Build a Huffman tree; if its depth exceeds maxLen, halve all frequencies
// (min 1) and rebuild. Halving shrinks the depth ratio, and with every
// frequency 1 the tree is balanced (depth <= ceil(log2(n)) < maxLen for the
// alphabets used here), so this always terminates with a real tree: Kraft
// sum exactly 1, every used symbol coded, no length over maxLen.
function huffmanLengths(freq) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const heap = [];
  const weight = new Float64Array(2 * n);
  const left = new Int32Array(2 * n).fill(-1);
  const right = new Int32Array(2 * n).fill(-1);
  for (let i = 0; i < n; i++) weight[i] = freq[i];
  const cmp = (a, b) => (weight[a] - weight[b]) || (a - b);
  const push = (v) => {
    heap.push(v);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (cmp(heap[p], heap[i]) <= 0) break;
      const t = heap[p]; heap[p] = heap[i]; heap[i] = t;
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < heap.length && cmp(heap[l], heap[m]) < 0) m = l;
        if (r < heap.length && cmp(heap[r], heap[m]) < 0) m = r;
        if (m === i) break;
        const t = heap[m]; heap[m] = heap[i]; heap[i] = t;
        i = m;
      }
    }
    return top;
  };
  for (let i = 0; i < n; i++) if (freq[i] > 0) push(i);
  let next = n;
  while (heap.length > 1) {
    const a = pop(), b = pop();
    weight[next] = weight[a] + weight[b];
    left[next] = a; right[next] = b;
    push(next);
    next++;
  }
  const root = heap[0];
  const stack = [[root, 0]];
  while (stack.length > 0) {
    const [v, d] = stack.pop();
    if (v < n) lengths[v] = d === 0 ? 1 : d;
    else {
      stack.push([left[v], d + 1]);
      stack.push([right[v], d + 1]);
    }
  }
  return lengths;
}

function buildLengths(freq, maxLen) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  let leaves = 0;
  for (let i = 0; i < n; i++) if (freq[i] > 0) leaves++;
  if (leaves === 0) return lengths;
  if (leaves === 1) {
    for (let i = 0; i < n; i++) if (freq[i] > 0) { lengths[i] = 1; break; }
    return lengths;
  }
  let f = freq;
  for (let attempt = 0; attempt < 32; attempt++) {
    const L = huffmanLengths(f);
    let mx = 0;
    for (let i = 0; i < n; i++) if (L[i] > mx) mx = L[i];
    if (mx <= maxLen) return L;
    const g = new Int32Array(n);
    for (let i = 0; i < n; i++) g[i] = f[i] > 0 ? Math.max(1, f[i] >> 1) : 0;
    f = g;
  }
  // Unreachable in practice (all frequencies 1 gives a balanced tree):
  // assign a complete balanced code, longest to the least frequent symbols.
  const order = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) order.push(i);
  order.sort((a, b) => (freq[b] - freq[a]) || (a - b));
  const L = Math.ceil(Math.log2(leaves));
  const short = (1 << L) - leaves; // codes of length L-1
  for (let k = 0; k < order.length; k++) lengths[order[k]] = k < short ? L - 1 : L;
  return lengths;
}

function canonicalCodes(lengths) {
  const n = lengths.length;
  const codes = new Int32Array(n);
  const blCount = new Int32Array(16);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let bits = 1; bits < 16; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len > 0) codes[i] = nextCode[len]++;
  }
  return codes;
}

// ---- LZ77 matching (hash chains) ----
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const WINDOW = 32768;
const MAX_MATCH = 258;
const MIN_MATCH = 3;

function findMatches(data, maxChain) {
  const n = data.length;
  const matchLen = new Int32Array(n);
  const matchDist = new Int32Array(n);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  for (let i = 0; i + MIN_MATCH <= n; i++) {
    const h = (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & HASH_MASK);
    let best = 0;
    let bestDist = 0;
    let cand = head[h];
    let steps = 0;
    const limit = i - WINDOW < 0 ? 0 : i - WINDOW;
    const maxLen = Math.min(MAX_MATCH, n - i);
    while (cand >= limit && steps < maxChain) {
      steps++;
      if (best === 0 || data[cand + best] === data[i + best]) {
        let len = 0;
        while (len < maxLen && data[cand + len] === data[i + len]) len++;
        if (len > best) {
          best = len;
          bestDist = i - cand;
          if (len >= MAX_MATCH) break;
          if (len >= 32 && steps >= 4) break;
        }
      }
      cand = prev[cand];
    }
    if (best >= MIN_MATCH) {
      matchLen[i] = best;
      matchDist[i] = bestDist;
    }
    prev[i] = head[h];
    head[h] = i;
  }
  return { matchLen, matchDist };
}

// ---- Optimal parsing (DP) over one block ----
function optimalParse(data, start, end, matchLen, matchDist, litCost, lenCost, distCost) {
  const n = end - start;
  const INF = 1 << 30;
  const cost = new Int32Array(n + 1).fill(INF);
  const prevPos = new Int32Array(n + 1);
  const symLen = new Int32Array(n + 1);
  const symDist = new Int32Array(n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    if (c === INF) continue;
    const pos = start + i;
    const lc = c + litCost[data[pos]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      prevPos[i + 1] = i;
      symLen[i + 1] = 0;
    }
    const ml = matchLen[pos];
    if (ml >= MIN_MATCH) {
      const maxL = Math.min(ml, n - i);
      if (maxL < MIN_MATCH) continue;
      const d = matchDist[pos];
      const di = DIST_INFO[d];
      const dc = distCost[di.code] + di.extra * SCALE;
      const cands = CAND_LENGTHS[maxL];
      for (let k = 0; k < cands.length; k++) {
        const L = cands[k];
        const li = LEN_INFO[L];
        const mc = c + lenCost[li.code] + li.extra * SCALE + dc;
        if (mc < cost[i + L]) {
          cost[i + L] = mc;
          prevPos[i + L] = i;
          symLen[i + L] = L;
          symDist[i + L] = d;
        }
      }
    }
  }
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  const symbols = [];
  let i = n;
  while (i > 0) {
    const p = prevPos[i];
    const L = symLen[i];
    if (L === 0) {
      litFreq[data[start + p]]++;
      symbols.push(-(data[start + p] + 1)); // negative: literal byte+1
    } else {
      const d = symDist[i];
      litFreq[LEN_INFO[L].code]++;
      distFreq[DIST_INFO[d].code]++;
      symbols.push((L << 16) | d); // >= 0: (length << 16) | distance
    }
    i = p;
  }
  symbols.reverse();
  litFreq[256] = 1; // end of block
  return { symbols, litFreq, distFreq };
}

// ---- Block emission ----
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function emitBlock(bw, isLast, litLengths, distLengths, symbols) {
  const litCodes = canonicalCodes(litLengths);
  const distCodes = canonicalCodes(distLengths);
  bw.writeBits(isLast ? 1 : 0, 1);
  bw.writeBits(2, 2); // dynamic Huffman
  let hlit = 286;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  bw.writeBits(hlit - 257, 5);
  bw.writeBits(hdist - 1, 5);
  const all = new Uint8Array(hlit + hdist);
  all.set(litLengths.subarray(0, hlit), 0);
  all.set(distLengths.subarray(0, hdist), hlit);
  // RLE tokens: [symbol, extraValue, extraBits]
  const tokens = [];
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    const total = run;
    if (v === 0) {
      while (run >= 11) {
        const take = Math.min(run, 138);
        tokens.push([18, take - 11, 7]);
        run -= take;
      }
      if (run >= 3) {
        tokens.push([17, run - 3, 3]);
        run = 0;
      }
      while (run > 0) { tokens.push([0, 0, 0]); run--; }
    } else {
      tokens.push([v, 0, 0]);
      run--;
      while (run >= 3) {
        const take = Math.min(run, 6);
        tokens.push([16, take - 3, 2]);
        run -= take;
      }
      while (run > 0) { tokens.push([v, 0, 0]); run--; }
    }
    i += total;
  }
  // Code-length code lengths (max 7 bits). A Huffman code needs at least
  // two symbols: add a dummy one when the tokens use a single symbol.
  const clFreq = new Int32Array(19);
  for (const [s] of tokens) clFreq[s]++;
  let clUsed = 0;
  for (let s = 0; s < 19; s++) if (clFreq[s] > 0) clUsed++;
  if (clUsed < 2) {
    for (let s = 0; s < 19; s++) {
      if (clFreq[s] === 0) { clFreq[s] = 1; break; }
    }
  }
  const clLengths = buildLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
  bw.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.writeBits(clLengths[CL_ORDER[k]], 3);
  const clCodes = canonicalCodes(clLengths);
  for (const [s, extra, ebits] of tokens) {
    bw.writeCode(clCodes[s], clLengths[s]);
    if (ebits > 0) bw.writeBits(extra, ebits);
  }
  // Symbols.
  for (const s of symbols) {
    if (s < 0) {
      const lit = -s - 1;
      bw.writeCode(litCodes[lit], litLengths[lit]);
    } else {
      const L = s >>> 16;
      const d = s & 0xffff;
      const li = LEN_INFO[L];
      bw.writeCode(litCodes[li.code], litLengths[li.code]);
      if (li.extra > 0) bw.writeBits(L - LENGTH_BASE[li.code - 257], li.extra);
      const di = DIST_INFO[d];
      bw.writeCode(distCodes[di.code], distLengths[di.code]);
      if (di.extra > 0) bw.writeBits(d - DIST_BASE[di.code], di.extra);
    }
  }
  bw.writeCode(litCodes[256], litLengths[256]); // end of block
}

// ---- Top level: deflate `data` with optimal parsing ----
function deflateOptimal(data, { blockSize = 262144, maxChain = 128, refine = true } = {}) {
  const { matchLen, matchDist } = findMatches(data, maxChain);
  const bw = new BitWriter(data.length);
  const litCostFixed = new Int32Array(288);
  for (let i = 0; i < 288; i++) litCostFixed[i] = FIXED_LITLEN[i] * SCALE;
  const lenCostFixed = new Int32Array(288);
  for (let i = 257; i < 286; i++) lenCostFixed[i] = FIXED_LITLEN[i] * SCALE;
  const distCostFixed = new Int32Array(30).fill(5 * SCALE);
  for (let start = 0; start < data.length; start += blockSize) {
    const end = Math.min(data.length, start + blockSize);
    const isLast = end === data.length;
    // Pass 1: fixed costs.
    let r = optimalParse(data, start, end, matchLen, matchDist, litCostFixed, lenCostFixed, distCostFixed);
    let litLengths = buildLengths(r.litFreq, 15);
    let distLengths = buildLengths(r.distFreq, 15);
    if (refine) {
      // Pass 2: dynamic costs from pass 1 (unused symbols cost 15 bits).
      const litCost = new Int32Array(288);
      const lenCost = new Int32Array(288);
      const distCost = new Int32Array(30);
      for (let i = 0; i < 288; i++) litCost[i] = (litLengths[i] || 15) * SCALE;
      for (let i = 257; i < 286; i++) lenCost[i] = (litLengths[i] || 15) * SCALE;
      for (let i = 0; i < 30; i++) distCost[i] = (distLengths[i] || 15) * SCALE;
      r = optimalParse(data, start, end, matchLen, matchDist, litCost, lenCost, distCost);
      litLengths = buildLengths(r.litFreq, 15);
      distLengths = buildLengths(r.distFreq, 15);
    }
    // A block with no matches has an empty distance alphabet: give it two
    // dummy 1-bit codes so the dynamic header stays a valid Huffman code.
    let distUsed = false;
    for (let i = 0; i < 30; i++) if (distLengths[i] > 0) { distUsed = true; break; }
    if (!distUsed) { distLengths[0] = 1; distLengths[1] = 1; }
    emitBlock(bw, isLast, litLengths, distLengths, r.symbols);
  }
  const raw = bw.finish();
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(raw, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}


// ---------------------------------------------------------------- main

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeeze(image.rgba, image.width, image.height));
}
