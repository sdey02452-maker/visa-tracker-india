/** Captcha OCR for the two portals.
 *
 *  Two solvers, in order:
 *
 *   1. Glyph template matching (worker/src/template-ocr.ts) — the
 *      Indian Visa Portal captcha is a fixed font, and template
 *      matching reads 8/8 real samples (plain Tesseract reads 0/16
 *      of the same samples). This is the primary solver.
 *
 *   2. Tesseract.js fallback — the screenshot is cleaned first
 *      (adaptive binarization that removes the gradient background
 *      and the strike-through line, then 3x upscale) and read with
 *      several page-segmentation modes; candidates are voted on.
 *      The English traineddata is bundled in worker/tessdata/
 *      (eng.traineddata.gz) so the worker never has to download it
 *      from a CDN at runtime — the download is what used to fail
 *      silently and make every OCR attempt return "".
 *
 *  Both portals' captchas are LOWERCASE alphanumeric (Visa: exactly
 *  6 chars; Passtrack: 5-8 chars). Case is preserved — the old code
 *  upper-cased everything, which breaks case-sensitive captchas
 *  even when the letters were read correctly.
 *
 *  Returns "" when nothing plausible is found — the caller retries
 *  with a fresh captcha instead of guessing. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { createWorker, PSM } from "tesseract.js";
import {
  inkMask,
  recognizeTemplate,
  toChroma,
  toGray,
} from "./template-ocr.js";

export interface OcrOptions {
  /** Exact length the captcha must have (Visa portal: 6). */
  expectedLength?: number;
  /** Plausible length range (Passtrack: 5-8). */
  minLength?: number;
  maxLength?: number;
}

const DEFAULT_MIN_LENGTH = 5;
const DEFAULT_MAX_LENGTH = 8;

/** The Visa portal font never uses these letters/digits (its
 *  template alphabet is 1-9 + a,b,d,e,f,g,h,i,m,n,p,q,r,t,u,v,y,z),
 *  so a Tesseract read of one of them is a known misread. */
function sanitizeVisa(text: string): string {
  return text.replace(/c/g, "e").replace(/s/g, "5").replace(/0/g, "8");
}

function plausible(
  text: string,
  opts: OcrOptions,
): string | null {
  const clean = text.replace(/[^A-Za-z0-9]/g, "");
  const min = opts.expectedLength ?? opts.minLength ?? DEFAULT_MIN_LENGTH;
  const max = opts.expectedLength ?? opts.maxLength ?? DEFAULT_MAX_LENGTH;
  if (clean.length < min || clean.length > max) return null;
  if (opts.expectedLength !== undefined && clean.length !== opts.expectedLength) {
    return null;
  }
  return clean;
}

/* ------------------------------------------------------------------ */
/* Tesseract (bundled traineddata)                                     */
/* ------------------------------------------------------------------ */

let workerPromise: ReturnType<typeof createWorker> | null = null;

/** Find the bundled tessdata dir (worker/tessdata/). Works both
 *  from the built worker (dist-worker/) and from tsx (worker/src/).
 *  Returns null when it is missing — then Tesseract falls back to
 *  its default CDN download. */
function findTessdataDir(): string | null {
  if (process.env.CAPTCHA_TESSDATA_PATH) {
    const dir = process.env.CAPTCHA_TESSDATA_PATH;
    if (fs.existsSync(path.join(dir, "eng.traineddata.gz"))) return dir;
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../tessdata"), // built: dist-worker/../worker/tessdata
    path.resolve(here, "../worker/tessdata"), // tsx: worker/src/../worker/tessdata
    path.resolve(here, "tessdata"), // worker/src/tessdata
    path.resolve(process.cwd(), "worker/tessdata"),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "eng.traineddata.gz"))) return dir;
  }
  return null;
}

async function getWorker() {
  if (!workerPromise) {
    workerPromise = (async () => {
      const tessdataDir = findTessdataDir();
      const worker = tessdataDir
        ? await createWorker("eng", 1, {
            langPath: tessdataDir,
            gzip: true,
            cacheMethod: "none",
            cachePath: os.tmpdir(),
          })
        : await createWorker("eng");
      await worker.setParameters({
        // Both portals' captchas are lowercase alphanumeric only.
        // A mixed-case whitelist lets Tesseract "correct" the first
        // letter to uppercase (sentence case) and invents capitals.
        tessedit_char_whitelist: "abcdefghijklmnopqrstuvwxyz0123456789",
      });
      return worker;
    })();
  }
  return workerPromise;
}

async function tesseractRead(
  image: Buffer,
  psm: PSM,
): Promise<{ text: string; conf: number }> {
  try {
    const worker = await getWorker();
    await worker.setParameters({ tessedit_pageseg_mode: psm });
    const { data } = await worker.recognize(image);
    return {
      text: data.text.replace(/[^A-Za-z0-9]/g, ""),
      conf: data.confidence,
    };
  } catch {
    return { text: "", conf: 0 };
  }
}

/** Render the cleaned ink mask as a PNG (black glyphs on white),
 *  upscaled for Tesseract. */
async function cleanedPng(
  rgba: Uint8Array,
  width: number,
  height: number,
  scale: number,
): Promise<Buffer> {
  const gray = toGray(rgba, width, height);
  const chroma = toChroma(rgba);
  const mask = inkMask(gray, width, height, 26, chroma);
  const px = Buffer.alloc(width * height);
  for (let i = 0; i < mask.length; i++) px[i] = mask[i] ? 0 : 255;
  return sharp(px, { raw: { width, height, channels: 1 } })
    .resize(width * scale, height * scale, { kernel: "nearest" })
    .png()
    .toBuffer();
}

/* ------------------------------------------------------------------ */
/* Main entry point                                                    */
/* ------------------------------------------------------------------ */

export async function ocrCaptcha(
  image: Buffer,
  opts: OcrOptions = {},
): Promise<string> {
  let rgba: Uint8Array | null = null;
  let width = 0;
  let height = 0;
  try {
    const decoded = await sharp(image)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    rgba = new Uint8Array(decoded.data);
    width = decoded.info.width;
    height = decoded.info.height;
  } catch {
    rgba = null;
  }

  // 1. Template matching (Visa font). Fast and, on the Visa portal,
  //    far more accurate than Tesseract.
  if (rgba) {
    try {
      const counts =
        opts.expectedLength !== undefined
          ? [opts.expectedLength]
          : [6, 5, 7, 8];
      const match = recognizeTemplate(rgba, width, height, counts);
      if (match) {
        const text = plausible(match.text, opts);
        // Visa samples score conf 0.86-0.95 at cost 40-108; the
        // cursive Passtrack font scores ~0.5 at cost 250+ and must
        // not be accepted as a "match".
        if (text && match.conf >= 0.55 && match.cost <= 180) {
          return text;
        }
      }
    } catch {
      // Fall through to Tesseract.
    }
  }

  // 2. Tesseract fallback: several cleaned/raw variants, combined
  //    by per-position majority vote. On the Passtrack font a single
  //    Tesseract read is exact 0/8, but the true string appears in
  //    the variant set 3/8 of the time and per-position voting
  //    recovers it (3/8 exact on held-out samples).
  const reads: string[] = [];
  try {
    const variants: { image: Buffer; psm: PSM }[] = [];
    if (rgba) {
      variants.push({
        image: await cleanedPng(rgba, width, height, 2),
        psm: PSM.SINGLE_LINE,
      });
      variants.push({
        image: await cleanedPng(rgba, width, height, 3),
        psm: PSM.SINGLE_LINE,
      });
      variants.push({
        image: await cleanedPng(rgba, width, height, 3),
        psm: PSM.RAW_LINE,
      });
    }
    const raw2x = await sharp(image)
      .resize(Math.round(width * 2) || 400, Math.round(height * 2) || 100, {
        kernel: "lanczos3",
      })
      .png()
      .toBuffer()
      .catch(() => image);
    const raw3x = await sharp(image)
      .resize(Math.round(width * 3) || 600, Math.round(height * 3) || 150, {
        kernel: "lanczos3",
      })
      .png()
      .toBuffer()
      .catch(() => image);
    variants.push({ image: raw2x, psm: PSM.SINGLE_LINE });
    variants.push({ image, psm: PSM.SINGLE_LINE });
    variants.push({ image: raw3x, psm: PSM.SINGLE_LINE });
    for (const v of variants) {
      const read = await tesseractRead(v.image, v.psm);
      if (read.text) reads.push(read.text);
    }
  } catch {
    // No Tesseract result — return "" below.
  }

  const valid = reads
    .map((r) => {
      // Captchas are lowercase by construction; normalise case
      // before validating so a stray capital cannot poison the vote.
      let clean = plausible(r.toLowerCase(), opts);
      if (clean && opts.expectedLength !== undefined) {
        clean = sanitizeVisa(clean);
      }
      return clean;
    })
    .filter((r): r is string => r !== null);
  if (valid.length === 0) return "";

  // Per-position majority vote among the reads of the most common
  // length — this recovers the true string when individual reads
  // each get a different letter wrong.
  const lenCount = new Map<number, number>();
  for (const r of valid) lenCount.set(r.length, (lenCount.get(r.length) ?? 0) + 1);
  let bestLen = 0;
  let bestLenCount = 0;
  for (const [len, count] of lenCount) {
    if (count > bestLenCount) {
      bestLenCount = count;
      bestLen = len;
    }
  }
  const sameLen = valid.filter((r) => r.length === bestLen);
  let voted = "";
  let minAgreement = Infinity;
  for (let i = 0; i < bestLen; i++) {
    const tally = new Map<string, number>();
    for (const r of sameLen) tally.set(r[i], (tally.get(r[i]) ?? 0) + 1);
    let bestChar = "";
    let bestCharCount = 0;
    for (const [ch, count] of tally) {
      if (count > bestCharCount) {
        bestCharCount = count;
        bestChar = ch;
      }
    }
    voted += bestChar;
    minAgreement = Math.min(minAgreement, bestCharCount);
  }
  // Accept the voted string when it was actually read whole by
  // some variant, or when at least two variants agreed on every
  // position. Otherwise fall back to the most-voted whole read.
  if (valid.includes(voted) || minAgreement >= 2) return voted;
  const wholeVotes = new Map<string, number>();
  for (const r of valid) wholeVotes.set(r, (wholeVotes.get(r) ?? 0) + 1);
  let best = "";
  let bestVotes = 0;
  for (const [text, count] of wholeVotes) {
    if (count > bestVotes) {
      bestVotes = count;
      best = text;
    }
  }
  return best;
}

export async function stopOcr(): Promise<void> {
  if (workerPromise) {
    const worker = await workerPromise.catch(() => null);
    await worker?.terminate().catch(() => undefined);
    workerPromise = null;
  }
}
