// png-squeeze-01-run-20261127: lossless PNG screenshot squeezer.
//
// One program answers all 8 instances of a set in one run: each 1280x720 RGBA
// screenshot is re-written as a PNG in as few bytes as possible, every pixel
// exact including fully-transparent pixels' colour. Node 22 stdlib only
// (node:fs, node:path, node:zlib); plain JavaScript, no TypeScript syntax, so
// it runs byte-identically on Node 22 and 24.
//
// Approach (mirrors the kit's own scale screen, re-implemented from scratch):
//   1. decode the stored input PNG to RGBA;
//   2. analyse: opaque? grey? distinct colours (<=256)? one transparent key?
//   3. try each lossless form (palette by count / by luminance; grey / grey+
//      alpha / RGB / RGBA, with a tRNS key where one exists) and each filter
//      choice (fixed 0/1/2/4, per-row min-sum, per-row fewest-pairs), screening
//      every candidate with zlib level 6 and keeping the smallest;
//   4. write the winner's filtered data with zlib level 9 (default and
//      filtered strategies, smaller kept), one IDAT, only the chunks the
//      checker reads (IHDR, PLTE, tRNS, IDAT, IEND).
// Deterministic: fixed work, no clock reads, no randomness. Never deletes the
// output directory (the grader mounts /output); it only creates /output/<id>.

import { readdirSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

// ---------------------------------------------------------------- CRC-32
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = 8;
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

// ---------------------------------------------------------------- decode
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Unfilter `raw` (height rows of a filter byte + stride samples) in place.
function unfilter(raw, width, height, bpp) {
  const stride = width * bpp;
  for (let y = 0; y < height; y++) {
    const rowAt = y * (stride + 1);
    const type = raw[rowAt];
    const row = raw.subarray(rowAt + 1, rowAt + 1 + stride);
    // Previous row's samples: the row above occupies
    // [(y-1)*(stride+1), ...+stride+1); its samples start one byte in.
    const up = y === 0 ? null : raw.subarray((y - 1) * (stride + 1) + 1, (y - 1) * (stride + 1) + 1 + stride);
    if (type === 0) continue;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = up === null ? 0 : up[i];
      const c = up !== null && i >= bpp ? up[i - bpp] : 0;
      if (type === 1) row[i] = (row[i] + a) & 0xff;
      else if (type === 2) row[i] = (row[i] + b) & 0xff;
      else if (type === 3) row[i] = (row[i] + ((a + b) >> 1)) & 0xff;
      else row[i] = (row[i] + paeth(a, b, c)) & 0xff;
    }
  }
}

function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('chunk cut short');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(type + ' CRC fails');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (header !== null) throw new Error('IHDR twice');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
      if (header.depth !== 8 || header.interlace !== 0) throw new Error('unsupported IHDR');
      if (!(header.colourType in CHANNELS)) throw new Error('unsupported colour type ' + header.colourType);
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error('unexpected chunk ' + type);
    }
  }
  if (!ended || idat.length === 0 || header === null) throw new Error('truncated PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? Buffer.from(idat[0]) : Buffer.concat(idat.map((d) => Buffer.from(d))), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to ' + raw.length + ', expected ' + expected);
  const rawU8 = new Uint8Array(raw.buffer, raw.byteOffset, raw.length);
  unfilter(rawU8, width, height, bpp);
  // Convert samples to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  for (let y = 0; y < height; y++) {
    const rowAt = y * (stride + 1) + 1;
    for (let x = 0; x < width; x++) {
      const s = rowAt + x * bpp;
      const d = (y * width + x) * 4;
      if (colourType === 6) {
        rgba[d] = rawU8[s]; rgba[d + 1] = rawU8[s + 1]; rgba[d + 2] = rawU8[s + 2]; rgba[d + 3] = rawU8[s + 3];
      } else if (colourType === 2) {
        rgba[d] = rawU8[s]; rgba[d + 1] = rawU8[s + 1]; rgba[d + 2] = rawU8[s + 2]; rgba[d + 3] = 255;
      } else if (colourType === 0) {
        rgba[d] = rgba[d + 1] = rgba[d + 2] = rawU8[s]; rgba[d + 3] = 255;
      } else if (colourType === 4) {
        rgba[d] = rgba[d + 1] = rgba[d + 2] = rawU8[s]; rgba[d + 3] = rawU8[s + 1];
      } else {
        const idx = rawU8[s] * 3;
        rgba[d] = palette[idx]; rgba[d + 1] = palette[idx + 1]; rgba[d + 2] = palette[idx + 2];
        rgba[d + 3] = trns && idx / 3 < trns.length ? trns[idx / 3] : 255;
      }
    }
  }
  // tRNS key for colour types 0/2 (a single value that means transparent).
  if (trns && (colourType === 0 || colourType === 2)) {
    const keyR = colourType === 0 ? trns[1] : trns[1];
    const keyG = colourType === 0 ? trns[1] : trns[3];
    const keyB = colourType === 0 ? trns[1] : trns[5];
    for (let i = 0; i < n; i++) {
      const d = i * 4;
      if (rgba[d] === keyR && rgba[d + 1] === keyG && rgba[d + 2] === keyB) rgba[d + 3] = 0;
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- analysis
// What the image holds: opaque? grey? its colours when at most 256?
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0; i < n; i++) {
    const d = i * 4;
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
  // A colour as [r,g,b,a] read back from the bytes, never from the word
  // (the word's byte order is platform-dependent).
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(new Uint32Array([c]).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

// The one fully transparent value (grey or RGB) the image may key by tRNS
// instead of an alpha channel: every pixel opaque or that exact value at
// alpha 0, and no opaque pixel of the same value. Null when there is none.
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

// The image's samples in colour type ct (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// A palette's entries in the order a trial writes them: transparent ones
// first (by alpha), then by `order` (count desc, or luminance asc).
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

// The palette form: {plte, trns, indices}.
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
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// ---------------------------------------------------------------- filtering
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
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

// Sum of a filtered row's bytes read as signed (-128..127), absolute.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// How many distinct pairs of neighbouring bytes a filtered row holds.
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

// Filter `samples` (height rows of width*bpp) by `choice`: a fixed filter
// type for every row, or 'minsum' / 'pairs' (per-row choice, lower type on a
// tie). Returns the raw data (filter byte + row, per row).
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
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
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const cost = choice === 'minsum' ? signedSum(trial[t]) : pairsOf(trial[t], seen, ++stamp);
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// ---------------------------------------------------------------- screening
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

// The forms the screen tries for an image, each {colourType, bpp, samples,
// plte, trns, filters}: palette by count and by luminance when the image has
// at most 256 colours; otherwise (or also, when grey) the channel form.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters: [0, 'minsum'] });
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 3, 4, 'minsum', 'pairs'] });
  return forms;
}

const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// Screen every form/filter choice at zlib level 6; re-rank the best three at
// level 9 (level 6 can misrank against level 9); write the winner with zlib
// level 9, trying several strategies and keeping the smallest.
function encode(rgba, width, height) {
  const cands = [];
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      cands.push({ form, choice, data, bytes: zlib.length + chunks });
    }
  }
  cands.sort((a, b) => a.bytes - b.bytes);
  // Re-rank the top three at level 9 (default and filtered strategies) —
  // the screen's level can misrank the winner against the level the file is
  // written at, and the strategy can flip the winner too.
  let best = null;
  for (const c of cands.slice(0, 3)) {
    for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
      const zlib = deflateSync(c.data, { level: 9, memLevel: 8, strategy });
      const bytes = zlib.length + chunkBytes(c.form);
      if (best === null || bytes < best.bytes) best = { form: c.form, choice: c.choice, data: c.data, bytes };
    }
  }
  const { form, data } = best;
  if (process.env.PNG_DEBUG) {
    console.error(`form ct=${form.colourType} choice=${best.choice} screen=${best.bytes} plte=${form.plte ? form.plte.length / 3 : 0} trns=${form.trns ? form.trns.length : 0}`);
  }
  let zlib = null;
  for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED, constants.Z_RLE, constants.Z_FIXED]) {
    const d = deflateSync(data, { level: 9, memLevel: 8, strategy });
    if (zlib === null || d.length < zlib.length) zlib = d;
  }
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', new Uint8Array(zlib)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const dir = join(I, id);
  if (!statSync(dir).isDirectory()) continue;
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(dir, 'image.png'))));
  const png = encode(rgba, width, height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}

