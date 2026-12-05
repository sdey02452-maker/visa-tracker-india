/** Captcha OCR with Tesseract.js (pure JS — no native binary, no
 *  external captcha service needed). Captchas on both portals are
 *  short alphanumeric strings, so the recogniser is restricted to
 *  A–Z/0–9 and single-line mode. Returns "" when nothing readable
 *  is found — the caller retries with a fresh captcha instead of
 *  guessing. */
import { createWorker, PSM } from "tesseract.js";

let workerPromise: ReturnType<typeof createWorker> | null = null;

async function getWorker() {
  if (!workerPromise) {
    workerPromise = (async () => {
      const worker = await createWorker("eng");
      await worker.setParameters({
        tessedit_char_whitelist: "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
        tessedit_pageseg_mode: PSM.SINGLE_LINE, // single text line
      });
      return worker;
    })();
  }
  return workerPromise;
}

export async function ocrCaptcha(image: Buffer): Promise<string> {
  try {
    const worker = await getWorker();
    const { data } = await worker.recognize(image);
    return data.text.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  } catch {
    return "";
  }
}

export async function stopOcr(): Promise<void> {
  if (workerPromise) {
    const worker = await workerPromise.catch(() => null);
    await worker?.terminate().catch(() => undefined);
    workerPromise = null;
  }
}
