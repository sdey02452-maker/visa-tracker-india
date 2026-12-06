/** Template-matching OCR for the Indian Visa Portal captcha.
 *
 *  The portal's captcha is a fixed font (6 lowercase/digit glyphs,
 *  black on a grey gradient, crossed by a strike-through line).
 *  Plain Tesseract reads 0/16 of real samples, so the primary solver
 *  here is glyph template matching:
 *
 *   1. Adaptive binarization — each pixel is ink when it is much
 *      darker than its local background (a box-blurred copy of the
 *      grey image). This removes the gradient background and most
 *      of the strike line, which is thin and light.
 *   2. Noise cleanup — tiny components, short vertical runs and
 *      short horizontal runs near the bottom are dropped.
 *   3. The text is cropped to its ink bounds, then split into
 *      characters by a dynamic-programming segmentation: candidate
 *      cut positions are scored by a "cut penalty" (columns with
 *      many ink runs are bad cuts; cuts through an arch are bad),
 *      and each candidate segment is matched against the glyph
 *      templates by Hamming distance on 14x20 bitmaps, with a
 *      width prior and structural-feature penalties for confusable
 *      pairs (9/g/q, 2/z, f/t, i/1, ...).
 *   4. The best segmentation for each plausible character count
 *      (5-8) is tried and the lowest-cost one wins.
 *
 *  Glyph data: worker/src/captcha-templates.ts (3914 samples of the
 *  portal font, from the user's Indian Visa Autofill v5.1.0
 *  extension). The matching code below is our own implementation
 *  of the standard approach above.
 *
 *  Everything is pure typed-array code — no canvas, no native
 *  modules — so it runs unchanged on the Render free tier. */
import { CAPTCHA_TEMPLATES } from "./captcha-templates.js";

export interface TemplateMatch {
  text: string;
  /** Mean per-character confidence, 0..1. */
  conf: number;
  /** Total DP cost (lower is better). */
  cost: number;
  chars: number;
}

/* ------------------------------------------------------------------ */
/* Templates                                                           */
/* ------------------------------------------------------------------ */

const CHAR_WIDTHS: Record<string, number> = {
  "1": 19.3, "2": 18.9, "3": 20.8, "4": 23, "5": 21, "6": 20.9,
  "7": 19.1, "8": 20.3, "9": 21.3, a: 20.1, b: 20.5, d: 22.4,
  e: 21.4, f: 15.8, g: 20.5, h: 19.8, i: 12.2, l: 13.2, m: 28.7,
  n: 18.7, p: 20.8, q: 20.5, r: 15.9, t: 17.8, u: 19.4, v: 22.2,
  y: 21.6, z: 18.5,
};

/** Hamming weight of a 32-bit word (SWAR popcount). */
function popcount(n: number): number {
  n -= (n >>> 1) & 0x55555555;
  n = (n & 0x33333333) + ((n >>> 2) & 0x33333333);
  return (((n + (n >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

interface PreparedTemplates {
  labels: string;
  widths: Float32Array;
  /** 9 int32 words per template (35 packed bytes). */
  packed: Int32Array;
  count: number;
}

let prepared: PreparedTemplates | null = null;

function getTemplates(): PreparedTemplates {
  if (prepared) return prepared;
  const { labels, widths, data } = CAPTCHA_TEMPLATES;
  const count = labels.length;
  const bytesPerTemplate = (14 * 20 + 7) >> 3; // 35
  const raw = new Uint8Array(data.length / 2);
  for (let i = 0; i < raw.length; i++) {
    raw[i] = parseInt(data.slice(i * 2, i * 2 + 2), 16);
  }
  const packed = new Int32Array(count * 9);
  for (let t = 0; t < count; t++) {
    const base = t * bytesPerTemplate;
    for (let c = 0; c < 9; c++) {
      const o = base + c * 4;
      packed[t * 9 + c] =
        ((o < base + bytesPerTemplate ? raw[o] : 0) << 24) |
        ((o + 1 < base + bytesPerTemplate ? raw[o + 1] : 0) << 16) |
        ((o + 2 < base + bytesPerTemplate ? raw[o + 2] : 0) << 8) |
        (o + 3 < base + bytesPerTemplate ? raw[o + 3] : 0);
    }
  }
  prepared = {
    labels,
    widths: Float32Array.from(widths),
    packed,
    count,
  };
  return prepared;
}

export function templateCount(): number {
  return getTemplates().count;
}

/* ------------------------------------------------------------------ */
/* Grayscale + resampling                                              */
/* ------------------------------------------------------------------ */

/** RGBA bytes -> luminance. Dark images (mean < 80) are inverted,
 *  so ink is always dark-on-light for the steps below. */
export function toGray(
  rgba: Uint8Array,
  width: number,
  height: number,
): Float32Array {
  const gray = new Float32Array(width * height);
  let sum = 0;
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    const v = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
    gray[i] = v;
    sum += v;
  }
  if (sum / gray.length < 80) {
    for (let i = 0; i < gray.length; i++) gray[i] = 255 - gray[i];
  }
  return gray;
}

/** Separable box blur, radius r. */
function boxBlur(
  src: Float32Array,
  w: number,
  h: number,
  r: number,
): Float32Array {
  const tmp = new Float32Array(src.length);
  const out = new Float32Array(src.length);
  const inv = 1 / (2 * r + 1);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let acc = src[row] * (r + 1);
    for (let x = 0; x < r; x++) acc += src[row + Math.min(w - 1, x)];
    let left = 0;
    let right = r;
    for (let x = 0; x < w; x++) {
      tmp[row + x] = acc * inv;
      right = Math.min(w - 1, x + r + 1);
      left = Math.max(0, x - r);
      acc += src[row + right] - src[row + left];
    }
  }
  for (let x = 0; x < w; x++) {
    let acc = tmp[x] * (r + 1);
    for (let y = 0; y < r; y++) acc += tmp[Math.min(h - 1, y) * w + x];
    let top = 0;
    let bottom = r;
    for (let y = 0; y < h; y++) {
      out[y * w + x] = acc * inv;
      bottom = Math.min(h - 1, y + r + 1);
      top = Math.max(0, y - r);
      acc += tmp[bottom * w + x] - tmp[top * w + x];
    }
  }
  return out;
}

/** Bilinear resample of a grey image to a new size. */
export function resampleGray(
  src: Float32Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Float32Array {
  const out = new Float32Array(dstW * dstH);
  for (let y = 0; y < dstH; y++) {
    const sy = Math.min(srcH - 1, (y + 0.5) * (srcH / dstH) - 0.5);
    const y0 = Math.max(0, Math.floor(sy));
    const y1 = Math.min(srcH - 1, y0 + 1);
    const fy = sy - y0;
    for (let x = 0; x < dstW; x++) {
      const sx = Math.min(srcW - 1, (x + 0.5) * (srcW / dstW) - 0.5);
      const x0 = Math.max(0, Math.floor(sx));
      const x1 = Math.min(srcW - 1, x0 + 1);
      const fx = sx - x0;
      const a = src[y0 * srcW + x0];
      const b = src[y0 * srcW + x1];
      const c = src[y1 * srcW + x0];
      const d = src[y1 * srcW + x1];
      out[y * dstW + x] =
        a * (1 - fx) * (1 - fy) + b * fx * (1 - fy) + c * (1 - fx) * fy + d * fx * fy;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Adaptive binarization + cleanup                                     */
/* ------------------------------------------------------------------ */

/** Per-pixel colourfulness (max channel minus min channel).
 *  The Passtrack captcha is green/blue text on near-white: its
 *  luminance is not dark enough for the grey rules, but its chroma
 *  is ~150-180 while the background is ~0. */
export function toChroma(rgba: Uint8Array): Float32Array {
  const chroma = new Float32Array(rgba.length / 4);
  for (let i = 0, p = 0; i < chroma.length; i++, p += 4) {
    const r = rgba[p];
    const g = rgba[p + 1];
    const b = rgba[p + 2];
    chroma[i] = Math.max(r, g, b) - Math.min(r, g, b);
  }
  return chroma;
}

/** Grey image -> ink mask (1 = ink). A pixel is ink when it is
 *  much darker than its local background, which removes the
 *  portal's grey gradient and most of the strike-through line.
 *  `delta` tunes the sensitivity (26 = the portal font default).
 *  Coloured ink (Passtrack's green/blue text) is also caught via
 *  the optional chroma array. */
export function inkMask(
  gray: Float32Array,
  w: number,
  h: number,
  delta = 26,
  chroma?: Float32Array,
): Uint8Array {
  const mask = new Uint8Array(w * h);
  let dark = 0;
  let mid = 0;
  for (let i = 0; i < gray.length; i++) {
    if (gray[i] < 10) dark++;
    else if (gray[i] >= 15 && gray[i] <= 60) mid++;
  }
  // "Noisy" = almost no pure-black pixels, or a lot of mid-grey
  // ink relative to black (the strike line / gradient case).
  const noisy = dark === 0 || mid / Math.max(1, dark) >= 0.22;
  // Coloured ink: high chroma and not near-white.
  const coloured = (i: number): boolean =>
    !!chroma && chroma[i] > 50 && gray[i] < 215;

  if (w === 200 && h === 50 && !noisy) {
    // Clean portal image: a single fixed threshold is enough.
    const t = Math.min(48, Math.max(32, delta + 14));
    for (let i = 0; i < gray.length; i++) {
      mask[i] = gray[i] < t || coloured(i) ? 1 : 0;
    }
  } else {
    const r = Math.max(4, Math.round(Math.min(w, h) / 7));
    const bg = boxBlur(gray, w, h, r);
    for (let i = 0; i < gray.length; i++) {
      mask[i] =
        gray[i] < 45 || (gray[i] < 72 && bg[i] - gray[i] > 18) || coloured(i) ? 1 : 0;
    }
  }

  // Clear the margins: top 12% / bottom 8% rows, left 5.5% /
  // right 23% columns (the strike line enters from the right).
  const left = Math.min(w, Math.round(w * 0.055));
  const right = Math.max(0, Math.round(w * 0.77));
  const top = Math.min(h, Math.round(h * 0.12));
  const bottom = Math.max(0, Math.round(h * 0.92));
  for (let y = 0; y < h; y++) {
    const row = y * w;
    if (y < top || y >= bottom) {
      mask.fill(0, row, row + w);
      continue;
    }
    for (let x = 0; x < left; x++) mask[row + x] = 0;
    for (let x = right; x < w; x++) mask[row + x] = 0;
  }

  // Drop short vertical runs (noise specks / strike-line stubs).
  // A 3px run is kept when it sits on a wider ink blob — that is
  // usually the dot of an 'i' or a glyph edge the line crosses.
  const kept = new Uint8Array(mask);
  const row74 = Math.round(h * 0.74);
  const row26 = Math.round(h * 0.26);
  for (let x = 0; x < w; x++) {
    let y = 0;
    while (y < h) {
      if (!mask[y * w + x]) {
        y++;
        continue;
      }
      const start = y;
      while (y < h && mask[y * w + x]) y++;
      const len = y - start;
      let drop = false;
      if (len <= 3) {
        let keep = false;
        if (noisy && len === 3 && x >= 12 && x < right - 3) {
          const midRow = start + 1;
          let neighbours = 1;
          for (let dx = -5; dx <= 5; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= w || dx === 0) continue;
            if (mask[midRow * w + xx]) neighbours++;
          }
          keep = neighbours >= 6;
        }
        drop = !keep;
      } else if (!noisy && len === 4 && (start >= row74 || y <= row26)) {
        drop = true;
      }
      if (drop) for (let yy = start; yy < y; yy++) kept[yy * w + x] = 0;
    }
  }

  // Bottom band: in a column that has ink in the bottom quarter
  // but nothing in the band just above it, the bottom ink is a
  // strike-line remnant — clear it.
  const bandTop = Math.max(0, row74 - 4);
  for (let x = left; x < right; x++) {
    let hasBottom = false;
    for (let y = row74; y < h; y++) {
      if (kept[y * w + x]) {
        hasBottom = true;
        break;
      }
    }
    if (!hasBottom) continue;
    let above = 0;
    for (let y = bandTop; y < row74; y++) {
      for (let dx = -2; dx <= 2; dx++) {
        const xx = x + dx;
        if (xx >= 0 && xx < w && kept[y * w + xx]) above++;
      }
    }
    if (above === 0) {
      for (let y = row74; y < h; y++) kept[y * w + x] = 0;
    }
  }
  return kept;
}

/* ------------------------------------------------------------------ */
/* Cropping + cut penalties                                            */
/* ------------------------------------------------------------------ */

interface Crop {
  mask: Uint8Array;
  w: number;
  h: number;
  x0: number;
  y0: number;
  colSums: Int32Array;
  /** Per-column cost of cutting the text here. */
  penalty: Float32Array;
  /** Per-column: top-heavy ink with an empty middle (an arch). */
  isArch: Uint8Array;
}

/** Cost of cutting between characters at each column: columns
 *  where ink forms several separate runs (two glyphs touching)
 *  or a tall single run are cheap cuts; columns through the
 *  middle of a glyph are expensive. */
function cutPenalty(mask: Uint8Array, w: number, h: number): Float32Array {
  const pen = new Float32Array(w + 1);
  for (let x = 1; x < w; x++) {
    let runs = 0;
    let ink = 0;
    let longest = 0;
    let top = 0;
    let i = 0;
    while (i < h) {
      if (mask[i * w + x]) {
        const start = i;
        while (i < h && mask[i * w + x]) {
          ink++;
          i++;
        }
        runs++;
        if (i - start > longest) longest = i - start;
        if (start < top || top === 0) top = start;
      } else {
        i++;
      }
    }
    if (ink === 0) pen[x] = 0;
    else if (runs >= 2) pen[x] = ink * 4 + 30;
    else if (longest <= 7) pen[x] = top >= Math.round(h * 0.6) ? ink * 0.8 : ink * 3 + 18;
    else pen[x] = ink * 1.5;
  }
  // Cutting through an arch (e.g. the middle of 'm') is bad:
  // if the columns just left hold a tall arch, penalise.
  for (let x = 2; x < w - 3; x++) {
    let topInk = 0;
    let midInk = 0;
    for (let y = 7; y <= Math.min(h - 1, 13); y++) topInk += mask[y * w + x];
    for (let y = 16; y <= Math.min(h - 1, 28); y++) midInk += mask[y * w + x];
    if (topInk < 2 || midInk !== 0) continue;
    let leftTall = false;
    for (let dx = Math.max(0, x - 4); dx < x; dx++) {
      let s = 0;
      for (let y = 10; y <= Math.min(h - 1, 27); y++) s += mask[y * w + dx];
      if (s >= 10) {
        leftTall = true;
        break;
      }
    }
    if (leftTall) pen[x] += 45;
  }
  return pen;
}

function archFlags(mask: Uint8Array, w: number, h: number): Uint8Array {
  const flags = new Uint8Array(w + 1);
  for (let x = 1; x < w; x++) {
    let top = 0;
    for (let y = 6; y < Math.min(h, 14); y++) top += mask[y * w + x];
    let mid = 0;
    for (let y = 15; y < Math.min(h, 29); y++) mid += mask[y * w + x];
    if (top > 0 && mid === 0) flags[x] = 1;
  }
  return flags;
}

/** Crop the mask to the text's ink bounds (rows 14%-90% of the
 *  image, columns with at least 4 ink pixels in the middle band). */
export function cropText(mask: Uint8Array, w: number, h: number): Crop {
  const rowTop = Math.max(0, Math.round(h * 0.14));
  const rowBottom = Math.min(h, Math.round(h * 0.74));
  const colSumsFull = new Int32Array(w);
  for (let x = 0; x < w; x++) {
    let s = 0;
    for (let y = rowTop; y < rowBottom; y++) s += mask[y * w + x];
    colSumsFull[x] = s;
  }
  let x0 = -1;
  let x1 = -1;
  for (let x = 0; x < w; x++) {
    if (colSumsFull[x] >= 4) {
      if (x0 === -1) x0 = x;
      x1 = x + 1;
    }
  }
  if (x0 === -1 || x1 - x0 <= 20) {
    x0 = Math.max(0, Math.round(w * 0.065));
    x1 = Math.min(w, Math.round(w * 0.68));
  }
  const y0 = Math.max(0, Math.round(h * 0.14));
  const y1 = Math.min(h, Math.round(h * 0.9));
  const cw = x1 - x0;
  const ch = y1 - y0;
  const cropped = new Uint8Array(cw * ch);
  const colSums = new Int32Array(cw);
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const v = mask[(y0 + y) * w + (x0 + x)];
      cropped[y * cw + x] = v;
      colSums[x] += v;
    }
  }
  return {
    mask: cropped,
    w: cw,
    h: ch,
    x0,
    y0,
    colSums,
    penalty: cutPenalty(cropped, cw, ch),
    isArch: archFlags(cropped, cw, ch),
  };
}

/* ------------------------------------------------------------------ */
/* Character normalisation + template matching                         */
/* ------------------------------------------------------------------ */

/** Resample one character segment (columns x0..x1 of the cropped
 *  mask) to a 14x20 bitmap, the template size. Returns the packed
 *  bits plus the segment width. */
export function normalizeChar(
  crop: Crop,
  x0: number,
  x1: number,
): { bits: Uint8Array; width: number } {
  const { mask, w, h } = crop;
  const segW = Math.max(1, x1 - x0);
  // Ink columns inside this segment (first/last column with at
  // least 2 ink pixels; fall back to >= 1, then the whole segment).
  let lo = 0;
  let hi = segW - 1;
  for (let x = 0; x < segW; x++) {
    let s = 0;
    for (let y = 0; y < h; y++) s += mask[y * w + x0 + x];
    if (s >= 2) {
      lo = x;
      break;
    }
  }
  for (let x = segW - 1; x >= 0; x--) {
    let s = 0;
    for (let y = 0; y < h; y++) s += mask[y * w + x0 + x];
    if (s >= 2) {
      hi = x;
      break;
    }
  }
  if (hi < lo) {
    // No column with >= 2 ink pixels — retry with >= 1.
    for (let x = 0; x < segW; x++) {
      let s = 0;
      for (let y = 0; y < h; y++) s += mask[y * w + x0 + x];
      if (s >= 1) {
        lo = x;
        break;
      }
    }
    for (let x = segW - 1; x >= 0; x--) {
      let s = 0;
      for (let y = 0; y < h; y++) s += mask[y * w + x0 + x];
      if (s >= 1) {
        hi = x;
        break;
      }
    }
  }
  const bits = new Uint8Array(280);
  const effW = hi >= lo ? hi - lo + 1 : segW;
  // Rows are sampled over the FULL crop height (not the segment's
  // own ink rows): the templates were built with a fixed vertical
  // frame, so per-segment vertical squashing misaligns every glyph
  // and the Hamming distances explode.
  for (let r = 0; r < 20; r++) {
    const sy = Math.min(h - 1, Math.floor((r + 0.5) * h / 20));
    for (let c = 0; c < 14; c++) {
      const sx = Math.min(effW - 1, Math.floor((c + 0.5) * effW / 14));
      if (mask[sy * w + x0 + lo + sx]) bits[r * 14 + c] = 1;
    }
  }
  return { bits, width: effW };
}

interface CharFeatures {
  topLeftAsc: number;
  topAsc: number;
  topHook: number;
  row3Ink: number;
  botRightHook: number;
  botLeftDesc: number;
  botRightDesc: number;
  botDesc: number;
  topMidArch: number;
  botMidArch: number;
  botRightLeg: number;
}

/** Structural features of a 14x20 glyph, used to break ties
 *  between look-alike templates (9/g/q, 2/z, f/t, ...). */
function glyphFeatures(bits: Uint8Array): CharFeatures {
  const at = (r: number, c: number): number =>
    r >= 0 && r < 20 && c >= 0 && c < 14 ? bits[r * 14 + c] : 0;
  let topLeftAsc = 0;
  let topAsc = 0;
  let topHook = 0;
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 14; c++) {
      const v = at(r, c);
      topAsc += v;
      if (r < 3 && c < 7) topLeftAsc += v;
      if (r < 2 && c >= 5) topHook += v;
    }
  }
  // Ink in the upper-middle rows, left half — separates 'i'
  // (dot only) from '1' and from full-height glyphs.
  let row3Ink = 0;
  for (let r = 3; r < 11; r++) for (let c = 0; c < 7; c++) row3Ink += at(r, c);
  let botRightHook = 0;
  for (let r = 13; r < 16; r++) for (let c = 8; c < 14; c++) botRightHook += at(r, c);
  let botLeftDesc = 0;
  let botRightDesc = 0;
  for (let r = 16; r < 20; r++) {
    for (let c = 0; c < 7; c++) botLeftDesc += at(r, c);
    for (let c = 7; c < 14; c++) botRightDesc += at(r, c);
  }
  let topMidArch = 0;
  for (let r = 4; r < 6; r++) for (let c = 5; c < 9; c++) topMidArch += at(r, c);
  let botMidArch = 0;
  for (let r = 13; r < 15; r++) for (let c = 5; c < 9; c++) botMidArch += at(r, c);
  let botRightLeg = 0;
  for (let r = 10; r <= 15; r++) for (let c = 8; c <= 13; c++) botRightLeg += at(r, c);
  return {
    topLeftAsc,
    topAsc,
    topHook,
    row3Ink,
    botRightHook,
    botLeftDesc,
    botRightDesc,
    botDesc: botLeftDesc + botRightDesc,
    topMidArch,
    botMidArch,
    botRightLeg,
  };
}

interface CharCandidate {
  ch: string;
  conf: number;
  dist: number;
}

function packBits(bits: Uint8Array): Int32Array {
  const packed = new Uint8Array(35);
  for (let i = 0; i < 280; i++) {
    if (bits[i]) packed[i >> 3] |= 1 << (7 - (i & 7));
  }
  const words = new Int32Array(9);
  for (let i = 0; i < 9; i++) {
    const o = i * 4;
    words[i] =
      ((o < 35 ? packed[o] : 0) << 24) |
      ((o + 1 < 35 ? packed[o + 1] : 0) << 16) |
      ((o + 2 < 35 ? packed[o + 2] : 0) << 8) |
      (o + 3 < 35 ? packed[o + 3] : 0);
  }
  return words;
}

/** Match one 14x20 glyph against all templates. Returns the best
 *  candidates by (Hamming distance + width penalty + structural
 *  penalties). */
export function knnChar(
  bits: Uint8Array,
  width: number,
  topK = 5,
): CharCandidate[] {
  const tpl = getTemplates();
  // An (almost) empty segment is not a glyph — without this guard
  // it "matches" the narrowest templates ('i', '1') almost exactly
  // and poisons the segmentation with phantom characters.
  let ink = 0;
  for (let i = 0; i < bits.length; i++) ink += bits[i];
  if (ink < 10) return [{ ch: "1", conf: 0.25, dist: 50 }];
  const words = packBits(bits);
  const f = glyphFeatures(bits);
  const useWidth = width > 0;
  const best: { score: number; dist: number; idx: number }[] = [];
  for (let t = 0; t < tpl.count; t++) {
    let dist = 0;
    const base = t * 9;
    for (let c = 0; c < 9; c++) dist += popcount(words[c] ^ tpl.packed[base + c]);
    let score = dist;
    if (useWidth) {
      const wdiff = tpl.widths[t] - width;
      score += 0.75 * (wdiff < 0 ? -wdiff : wdiff);
    }
    const ch = tpl.labels[t];
    // Structural penalties for confusable pairs.
    if (dist >= 2) {
      if (
        ((ch === "h" || ch === "b") && f.topLeftAsc <= 2) ||
        ((ch === "n" || ch === "u" || ch === "m" || ch === "r" || ch === "p") && f.topLeftAsc >= 9)
      ) score += 3.5;
      if (
        (ch === "9" && (f.topAsc <= 8 || f.botDesc >= 4)) ||
        ((ch === "g" || ch === "q" || ch === "p" || ch === "y") && f.botDesc <= 3 && f.topAsc >= 9)
      ) score += 6;
      if ((ch === "2" && f.topAsc <= 6) || (ch === "z" && (f.topAsc >= 9 || f.topMidArch <= 2))) score += 6;
      if (
        (ch === "f" && f.botRightHook >= 10 && f.topHook <= 6) ||
        (ch === "t" && f.topHook >= 9 && f.botRightHook <= 6)
      ) score += 4.5;
      if ((ch === "i" || ch === "1" || ch === "f" || ch === "t") && f.topAsc <= 2) score += 4.5;
      if (
        (f.topAsc >= 11 &&
          "aegmnpqruvyz".includes(ch)) ||
        (f.topAsc <= 4 && "123456789bdfhit".includes(ch))
      ) score += 6.5;
      if ((ch === "i" && f.row3Ink >= 4 && width >= 14) || (ch === "1" && f.row3Ink === 0 && width <= 14)) score += 4;
      if ((ch === "q" && f.botLeftDesc >= 4) || (ch === "g" && f.botLeftDesc <= 1 && f.botRightDesc >= 6)) score += 4.5;
      if (
        (ch === "u" && f.topMidArch >= 4 && f.botMidArch <= 3) ||
        ((ch === "n" || ch === "r") && f.botMidArch >= 4 && f.topMidArch <= 3)
      ) score += 4.5;
      if ((ch === "r" && f.botRightLeg >= 10) || ((ch === "n" || ch === "h" || ch === "m" || ch === "u") && f.botRightLeg <= 3)) score += 5.5;
    }
    // Keep a sorted top-K.
    if (best.length < topK || score < best[best.length - 1].score) {
      let pos = best.length;
      while (pos > 0 && score < best[pos - 1].score) pos--;
      best.splice(pos, 0, { score, dist, idx: t });
      if (best.length > topK) best.pop();
    }
  }
  if (best.length === 0) return [];
  // Exact template hit with a sane width prior = certain.
  if (best[0].dist === 0 && best[0].score <= 0.8) {
    return [{ ch: tpl.labels[best[0].idx], conf: 1, dist: 0 }];
  }
  // Vote among the top-K by 1/(score+1.5).
  const votes = new Map<string, number>();
  for (const b of best) {
    const ch = tpl.labels[b.idx];
    votes.set(ch, (votes.get(ch) ?? 0) + 1 / (b.score + 1.5));
  }
  let winner = tpl.labels[best[0].idx];
  let winnerVote = -1;
  for (const [ch, v] of votes) {
    if (v > winnerVote) {
      winnerVote = v;
      winner = ch;
    }
  }
  // Confidence from the winning template's Hamming distance:
  // a near-exact glyph is certain, a distant one is a guess.
  const conf = Math.min(1, Math.max(0.25, 1 / (1 + Math.max(0, best[0].dist - 2) / 48)));
  return [{ ch: winner, conf, dist: best[0].dist }];
}

/* ------------------------------------------------------------------ */
/* Segmentation (dynamic programming over cut positions)               */
/* ------------------------------------------------------------------ */

/** Candidate cut positions for each of the n-1 boundaries, from
 *  the nominal equal split refined by the cut penalty: for each
 *  boundary, the cheapest columns near the nominal cut (and a few
 *  alternates) are kept. */
function candidateCuts(
  crop: Crop,
  n: number,
  initCuts: Int32Array,
  spread: number,
  maxPerBoundary: number,
): number[][] {
  const { w, penalty } = crop;
  const perBoundary: number[][] = [[0]];
  for (let b = 1; b < n; b++) {
    const nominal = initCuts[b];
    const lo = Math.max(8 * b, nominal - spread);
    const hi = Math.min(w - 8 * (n - b), nominal + spread);
    const cands: { x: number; score: number }[] = [];
    // Cheapest column near the nominal cut.
    let bestX = lo;
    let bestScore = Infinity;
    for (let x = lo; x <= hi; x++) {
      const s = penalty[x] + 0.5 * Math.abs(x - nominal);
      if (s < bestScore) {
        bestScore = s;
        bestX = x;
      }
    }
    cands.push({ x: bestX, score: bestScore });
    // A few more alternates within ±8 of nominal.
    const aLo = Math.max(lo, nominal - 8);
    const aHi = Math.min(hi, nominal + 8);
    const sorted: { x: number; score: number }[] = [];
    for (let x = aLo; x <= aHi; x++) {
      sorted.push({ x, score: penalty[x] + 0.35 * Math.abs(x - nominal) });
    }
    sorted.sort((p, q) => p.score - q.score);
    for (const c of sorted) {
      if (cands.length >= maxPerBoundary) break;
      if (cands.every((d) => Math.abs(d.x - c.x) >= 2)) cands.push(c);
    }
    // Farther alternates (left/right of nominal).
    const farLo = Math.max(lo, nominal - 5);
    if (farLo >= lo) {
      let bx = lo;
      let bs = Infinity;
      for (let x = lo; x <= farLo; x++) {
        const s = penalty[x] + 0.2 * Math.abs(x - nominal);
        if (s < bs) {
          bs = s;
          bx = x;
        }
      }
      if (cands.every((d) => Math.abs(d.x - bx) >= 2)) cands.push({ x: bx, score: bs });
    }
    const farHi = Math.min(hi, nominal + 5);
    if (farHi <= hi) {
      let bx = hi;
      let bs = Infinity;
      for (let x = farHi; x <= hi; x++) {
        const s = penalty[x] + 0.2 * Math.abs(x - nominal);
        if (s < bs) {
          bs = s;
          bx = x;
        }
      }
      if (cands.every((d) => Math.abs(d.x - bx) >= 2)) cands.push({ x: bx, score: bs });
    }
    cands.sort((p, q) => p.x - q.x);
    perBoundary.push(cands.map((c) => c.x));
  }
  perBoundary.push([w]);
  return perBoundary;
}

interface SegmentResult {
  text: string;
  conf: number;
  cost: number;
  cuts: Int32Array;
}

/** Best segmentation of the cropped mask into n characters. */
function segmentChars(crop: Crop, n: number): SegmentResult | null {
  const { w, penalty, isArch } = crop;
  // Initial equal-ish cuts.
  const init = new Int32Array(n + 1);
  for (let i = 0; i <= n; i++) init[i] = Math.round((w * i) / n);
  const cuts = candidateCuts(crop, n, init, 16, 7);
  const scale = w / 120; // canonical 6-char text is ~120px wide
  const cache = new Map<number, CharCandidate>();
  const match = (x0: number, x1: number): CharCandidate => {
    const key = (x0 << 8) | x1;
    let m = cache.get(key);
    if (!m) {
      const { bits, width } = normalizeChar(crop, x0, x1);
      m = knnChar(bits, width, 5)[0] ?? { ch: "1", conf: 0.3, dist: 50 };
      cache.set(key, m);
    }
    return m;
  };

  // dp[b][k] = best cost reaching boundary b at candidate k.
  const dp: Float32Array[] = [];
  const prev: Int32Array[] = [];
  const chosen: (CharCandidate | null)[][] = [];
  dp.push(new Float32Array([0]));
  prev.push(new Int32Array([-1]));
  chosen.push([null]);
  for (let b = 0; b < n; b++) {
    const from = cuts[b];
    const to = cuts[b + 1];
    const dpNext = new Float32Array(to.length).fill(Infinity);
    const prevNext = new Int32Array(to.length).fill(-1);
    const chosenNext: (CharCandidate | null)[] = new Array(to.length).fill(null);
    for (let k = 0; k < to.length; k++) {
      const x1 = to[k];
      for (let j = 0; j < from.length; j++) {
        if (dp[b][j] === Infinity) continue;
        const x0 = from[j];
        const segW = x1 - x0;
        if (segW < 8 || segW > 35) continue;
        const m = match(x0, x1);
        const expectedW = (CHAR_WIDTHS[m.ch] ?? 19.5) * scale;
        let extra = 0;
        if (m.dist > 0 && m.ch === "r" && x1 < w && isArch[x1]) extra = 14;
        const step =
          m.dist === 0
            ? 0.05 * Math.abs(segW - expectedW)
            : m.dist + 0.65 * Math.abs(segW - expectedW) + 0.25 * penalty[x1] + extra;
        const total = dp[b][j] + step;
        if (total < dpNext[k]) {
          dpNext[k] = total;
          prevNext[k] = j;
          chosenNext[k] = m;
        }
      }
    }
    dp.push(dpNext);
    prev.push(prevNext);
    chosen.push(chosenNext);
  }
  // Best end position is the full width.
  const endIdx = cuts[n].indexOf(w);
  if (endIdx === -1 || dp[n][endIdx] === Infinity) return null;
  let text = "";
  let confSum = 0;
  const cutsOut = new Int32Array(n + 1);
  cutsOut[n] = w;
  let idx = endIdx;
  for (let b = n - 1; b >= 0; b--) {
    const m = chosen[b + 1][idx];
    if (!m) return null;
    text = m.ch + text;
    confSum += m.conf;
    idx = prev[b + 1][idx];
    cutsOut[b] = cuts[b][idx];
  }
  cutsOut[0] = 0;
  return { text, conf: text.length ? confSum / text.length : 0, cost: dp[n][endIdx], cuts: cutsOut };
}

/** Second-pass segmentation from width-proportional cuts (used
 *  when the equal-split result looks poor). */
function segmentCharsWidthPrior(crop: Crop, n: number, first: SegmentResult): SegmentResult {
  const { w } = crop;
  const widths = new Float32Array(n);
  let total = 0;
  for (let i = 0; i < n; i++) {
    widths[i] = CHAR_WIDTHS[first.text[i]] ?? 19.5;
    total += widths[i];
  }
  const init = new Int32Array(n + 1);
  init[0] = 0;
  let acc = 0;
  for (let i = 0; i < n - 1; i++) {
    acc += widths[i];
    init[i + 1] = Math.round((acc / total) * w);
  }
  init[n] = w;
  const cuts = candidateCuts(crop, n, init, 12, 6);
  // Reuse the DP by temporarily swapping the candidate table:
  // simplest is to re-run the same DP with these cuts.
  const scale = w / 120;
  const cache = new Map<number, CharCandidate>();
  const match = (x0: number, x1: number): CharCandidate => {
    const key = (x0 << 8) | x1;
    let m = cache.get(key);
    if (!m) {
      const { bits, width } = normalizeChar(crop, x0, x1);
      m = knnChar(bits, width, 5)[0] ?? { ch: "1", conf: 0.3, dist: 50 };
      cache.set(key, m);
    }
    return m;
  };
  const { penalty, isArch } = crop;
  const dp: Float32Array[] = [new Float32Array([0])];
  const prev: Int32Array[] = [new Int32Array([-1])];
  const chosen: (CharCandidate | null)[][] = [[null]];
  for (let b = 0; b < n; b++) {
    const from = cuts[b];
    const to = cuts[b + 1];
    const dpNext = new Float32Array(to.length).fill(Infinity);
    const prevNext = new Int32Array(to.length).fill(-1);
    const chosenNext: (CharCandidate | null)[] = new Array(to.length).fill(null);
    for (let k = 0; k < to.length; k++) {
      const x1 = to[k];
      for (let j = 0; j < from.length; j++) {
        if (dp[b][j] === Infinity) continue;
        const x0 = from[j];
        const segW = x1 - x0;
        if (segW < 8 || segW > 35) continue;
        const m = match(x0, x1);
        const expectedW = (CHAR_WIDTHS[m.ch] ?? 19.5) * scale;
        let extra = 0;
        if (m.dist > 0 && m.ch === "r" && x1 < w && isArch[x1]) extra = 14;
        const step =
          m.dist === 0
            ? 0.05 * Math.abs(segW - expectedW)
            : m.dist + 0.65 * Math.abs(segW - expectedW) + 0.25 * penalty[x1] + extra;
        const totalCost = dp[b][j] + step;
        if (totalCost < dpNext[k]) {
          dpNext[k] = totalCost;
          prevNext[k] = j;
          chosenNext[k] = m;
        }
      }
    }
    dp.push(dpNext);
    prev.push(prevNext);
    chosen.push(chosenNext);
  }
  const endIdx = cuts[n].indexOf(w);
  if (endIdx === -1 || dp[n][endIdx] === Infinity) return first;
  let text = "";
  let confSum = 0;
  const cutsOut = new Int32Array(n + 1);
  cutsOut[n] = w;
  let idx = endIdx;
  for (let b = n - 1; b >= 0; b--) {
    const m = chosen[b + 1][idx];
    if (!m) return first;
    text = m.ch + text;
    confSum += m.conf;
    idx = prev[b + 1][idx];
    cutsOut[b] = cuts[b][idx];
  }
  cutsOut[0] = 0;
  const second: SegmentResult = {
    text,
    conf: text.length ? confSum / text.length : 0,
    cost: dp[n][endIdx],
    cuts: cutsOut,
  };
  return second.cost < first.cost ? second : first;
}

/* ------------------------------------------------------------------ */
/* Public entry point                                                  */
/* ------------------------------------------------------------------ */

/** Recognise a captcha from decoded RGBA pixels. Tries the
 *  plausible character counts (default 5-8) and returns the
 *  lowest-cost result. Returns null when nothing recognisable
 *  is found. */
export function recognizeTemplate(
  rgba: Uint8Array,
  width: number,
  height: number,
  charCounts: number[] = [6, 5, 7, 8],
): TemplateMatch | null {
  if (!rgba || !width || !height) return null;
  let gray = toGray(rgba, width, height);
  let chroma = toChroma(rgba);
  let w = width;
  let h = height;
  // Canonical size: the portal serves 200x50. Other aspect ratios
  // in the 2..6 range are resampled to it (bilinear).
  const aspect = width / Math.max(1, height);
  if ((width !== 200 || height !== 50) && aspect >= 2 && aspect <= 6) {
    gray = resampleGray(gray, width, height, 200, 50);
    chroma = resampleGray(chroma, width, height, 200, 50);
    w = 200;
    h = 50;
  }
  const mask = inkMask(gray, w, h, 26, chroma);
  const crop = cropText(mask, w, h);
  let best: SegmentResult | null = null;
  for (const n of charCounts) {
    const first = segmentChars(crop, n);
    if (!first) continue;
    let result = first;
    if (result.cost >= 0.8) {
      result = segmentCharsWidthPrior(crop, n, first);
    }
    if (!best || result.cost < best.cost) best = result;
  }
  if (!best) return null;
  // The template set only contains the portal font's alphabet;
  // normalise the same way the matcher was trained.
  const text = best.text.toLowerCase().replace(/[^0-9a-z]/g, "");
  if (text.length < 5 || text.length > 8) return null;
  return { text, conf: best.conf, cost: best.cost, chars: text.length };
}
