/** Live portal fetch — the replacement for the Muse agent task.
 *
 *  Two official sources, every check, back-to-back:
 *   1. https://indianvisaonline.gov.in/visa/StatusEnquiry — visa status
 *      (+ visa type / entries / validity / journey / places, when the
 *      result page shows them). This page does NOT reliably show the
 *      applicant name.
 *   2. https://passtrack.net/regular_passport.php — applicant name
 *      (REQUIRED), IVAC delivery status and the 4 delivery steps.
 *
 *  Rules carried over from the original fetch:
 *  - Captchas are read with OCR (worker/src/ocr.ts) and typed in —
 *    no manual entry. Up to 3 attempts per portal with a fresh
 *    captcha each time.
 *  - Data comes ONLY from what the live pages show. A field a page
 *    does not show is left out — never filled from a file, an
 *    earlier check, or a guess.
 *  - If ONE portal succeeds and the other blocks, save the
 *    successful portal's data (ok: true, partial message).
 *  - If BOTH block, return ok: false with the reason — never invent
 *    a status, name or delivery value.
 *
 *  REAL MARKUP (verified against the live pages 2026-12-05 — do not
 *  "simplify" back to getByLabel: neither portal uses <label>
 *  elements or placeholders on its form fields, so label/placeholder
 *  lookups always fail):
 *  - Visa: a plain GET of StatusEnquiry 302-redirects to
 *    /visa/index.html (the homepage). The real form appears only
 *    after a session is established — visit index.html first
 *    (cookies), then StatusEnquiry with a Referer of index.html.
 *    The form is <form action="StatusEnquiry" method="POST"> with
 *    <input name="filerfno" id="application_id" maxlength="12">,
 *    <input name="passport_number" id="passport_no" maxlength="14">,
 *    <input name="captcha" id="captcha" maxlength="6">, captcha
 *    image <img src="captcha" id="capt">, submit
 *    <input type="submit" value="Check Status"> and a hidden
 *    "token" field (submitted automatically by the browser).
 *    The "Application Id" / "Passport No" texts are plain <div>s,
 *    not labels.
 *  - Passtrack: <form name="frm_dhaka" id="search_data" method="post">
 *    with <input name="appref1" type="text" required> (no id, no
 *    placeholder), <input name="captcha" id="captcha-form" required>,
 *    captcha image <img src="captcha.php" id="captcha"> and
 *    <input type="submit" value="Submit">. The "Web file Number *"
 *    text is plain text, not a label. (The page also has an unrelated
 *    top search box with placeholder "Search Here" — never fill the
 *    first text input on the page.)
 *
 *  Selectors therefore try id/name attributes first, then label /
 *  placeholder as a fallback: if no selector matches, the attempt
 *  fails as "blocked" rather than guessing. */
import { chromium, type Browser, type Page } from "playwright";
import { ocrCaptcha, type OcrOptions } from "./ocr.js";
/** Result posted back to /api/save-portal-result. Mirrors
 *  server/src/types.ts PortalResult (kept as a local copy so the
 *  worker compiles standalone, without the server tree). */
export interface PortalResult {
  id: number;
  ok: boolean;
  visaStatus?: string;
  applicantName?: string;
  visaType?: string;
  entries?: string;
  validity?: string;
  journeyDate?: string;
  placesToVisit?: string;
  ivacDelivery?: string;
  lastStepInfo?: string;
  completedSteps?: number;
  step1Date?: string;
  step2Date?: string;
  step3Date?: string;
  step4Date?: string;
  message?: string;
}

export interface FetchInput {
  appId: string;
  passportNo: string;
  recordId: number;
}

const VISA_INDEX_URL = "https://indianvisaonline.gov.in/visa/index.html";
const VISA_URL = "https://indianvisaonline.gov.in/visa/StatusEnquiry";
const PASSTRACK_URL = "https://passtrack.net/regular_passport.php";
const MAX_ATTEMPTS = 3;
// The Visa portal is slow (and the Render free tier cold-starts):
// 60s timed out on a live run, so allow 90s per navigation.
const NAV_TIMEOUT = 90_000;

const KNOWN_STATUSES = [
  "Granted but Not-Printed",
  "Processed and Printed",
  "Under Process",
  "Under Processing",
  "Rejected",
  "Granted",
  "Processed",
];

/** Find the visa status wording in result-page text. Returns null
 *  when the page shows no recognisable status. */
export function parseVisaStatus(text: string): string | null {
  const flat = text.replace(/\s+/g, " ");
  for (const status of KNOWN_STATUSES) {
    if (new RegExp(status, "i").test(flat)) return status;
  }
  return null;
}

function grab(text: string, pattern: RegExp): string | undefined {
  const m = text.match(pattern);
  const value = m?.[1]?.replace(/\s+/g, " ").trim();
  return value || undefined;
}

/** Read the detail fields the Visa Status Enquiry result page shows.
 *  Every field is optional — absent means "not shown", not "". */
export function parseVisaDetails(text: string): {
  visaType?: string;
  entries?: string;
  validity?: string;
  journeyDate?: string;
  placesToVisit?: string;
} {
  const flat = text.replace(/\s+/g, " ");
  return {
    visaType: grab(flat, /Visa (?:Type|Category)\s*:?\s*([A-Za-z ]+?)(?:\s{2,}|Entries|Validity|Date|$)/i),
    entries: grab(flat, /(?:No\.? of Entries|Entries)\s*:?\s*(Single|Double|Multiple|Triple)/i),
    validity: grab(flat, /Validity\s*:?\s*(\d+\s*(?:Day|Days|Month|Months|Year|Years))/i),
    journeyDate: grab(flat, /(?:Expected Date of Journey|Date of Journey)\s*:?\s*([0-9A-Za-z\-/ ]+?)(?:\s{2,}|Places|$)/i),
    placesToVisit: grab(flat, /Places (?:to be )?Visited\s*:?\s*([A-Za-z ,]+?)(?:\s{2,}|$)/i),
  };
}

/** Parse the Passtrack result page: applicant name (required),
 *  delivery status, completed-step count and any step dates. */
export function parsePasstrack(text: string): {
  applicantName?: string;
  ivacDelivery?: string;
  completedSteps: number;
  stepDates: (string | undefined)[];
  lastStepInfo?: string;
} {
  const flat = text.replace(/\s+/g, " ");
  const applicantName = grab(
    flat,
    /Applicant Name\s*:?\s*([A-Z][A-Za-z .'-]+?)(?:\s{2,}|Delivery|Status|Step|$)/i,
  );
  const ivacDelivery = grab(
    flat,
    /Delivery (?:Status)?\s*:?\s*([A-Za-z ]+?)(?:\s{2,}|Applicant|Step|$)/i,
  );
  // Only explicit completion markers count (DONE / Completed / ✓).
  // The step labels themselves ("Ready for collection",
  // "Delivered From Center") are NOT completion markers.
  const stepMatches = [...flat.matchAll(/Step\s*([1-4])[^A-Za-z✓]*?(DONE|Completed|✓)/gi)];
  const doneSteps = new Set(stepMatches.map((m) => Number(m[1])));
  const completedSteps = doneSteps.size;
  const stepDates: (string | undefined)[] = [1, 2, 3, 4].map((n) => {
    const m = flat.match(
      new RegExp(`Step\\s*${n}[^0-9]{0,80}?(\\d{4}-\\d{2}-\\d{2}|\\d{2}-[A-Za-z]{3}-\\d{4})`),
    );
    return m?.[1];
  });
  const lastStepInfo = completedSteps
    ? `Step ${completedSteps} of 4 complete`
    : undefined;
  return { applicantName, ivacDelivery, completedSteps, stepDates, lastStepInfo };
}

/** OCR the captcha image. Tries the given image selectors first
 *  (the portals' captcha <img> ids), then any non-logo image.
 *  `ocrOpts` carries the portal's expected captcha length — the
 *  Visa captcha is always 6 chars, Passtrack's is 5-8. Returns ""
 *  when nothing readable is found. */
async function solveCaptcha(
  page: Page,
  selectors: string[] = [],
  ocrOpts: OcrOptions = {},
): Promise<string> {
  for (const selector of selectors) {
    const img = page.locator(selector).first();
    if ((await img.count()) === 0) continue;
    const shot = await img.screenshot().catch(() => null);
    if (!shot) continue;
    const text = await ocrCaptcha(shot, ocrOpts);
    if (text) return text;
  }
  // Generic fallback: first image that is not a logo/banner.
  const img = page
    .locator("img")
    .filter({ hasNot: page.locator("img[src*='logo'], img[src*='banner']") })
    .first();
  const box = await img.screenshot().catch(() => null);
  if (!box) return "";
  return ocrCaptcha(box, ocrOpts);
}

async function fillByLabel(
  page: Page,
  label: RegExp,
  value: string,
): Promise<boolean> {
  const field = page.getByLabel(label, { exact: false }).first();
  if ((await field.count()) === 0) return false;
  await field.fill(value);
  return true;
}

async function fillByPlaceholder(
  page: Page,
  pattern: RegExp,
  value: string,
): Promise<boolean> {
  const field = page.getByPlaceholder(pattern).first();
  if ((await field.count()) === 0) return false;
  await field.fill(value);
  return true;
}

/** Fill the first visible, enabled text input matching any of the
 *  given CSS selectors (tried in order). This is the primary way to
 *  fill the portals' fields: their inputs are identified by id/name
 *  attributes, not by <label> or placeholder. */
async function fillByCss(
  page: Page,
  selectors: string[],
  value: string,
): Promise<boolean> {
  for (const selector of selectors) {
    const field = page.locator(selector).first();
    if ((await field.count()) === 0) continue;
    if (!(await field.isVisible().catch(() => false))) continue;
    if (!(await field.isEnabled().catch(() => false))) continue;
    await field.fill(value);
    return true;
  }
  return false;
}

/** Click the portal's submit control: first an
 *  <input type="submit"> whose value matches, then a button with
 *  that accessible name, then Enter as a last resort. */
async function submitForm(page: Page, button: RegExp): Promise<void> {
  const submits = page.locator('input[type="submit"]');
  const count = await submits.count();
  for (let i = 0; i < count; i++) {
    const value = (await submits.nth(i).getAttribute("value")) ?? "";
    if (button.test(value)) {
      await submits.nth(i).click();
      return;
    }
  }
  const btn = page.getByRole("button", { name: button }).first();
  if ((await btn.count()) > 0) {
    await btn.click();
  } else {
    await page.keyboard.press("Enter");
  }
}

async function fetchVisa(
  page: Page,
  appId: string,
  passportNo: string,
): Promise<{ visaStatus?: string; details: ReturnType<typeof parseVisaDetails> }> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    // A plain GET of StatusEnquiry 302-redirects to the homepage:
    // the enquiry form is only served once a session exists, so
    // visit the index page first (sets the session cookies), then
    // open StatusEnquiry with the index as Referer.
    await page.goto(VISA_INDEX_URL, { timeout: NAV_TIMEOUT, waitUntil: "domcontentloaded" });
    await page.setExtraHTTPHeaders({ Referer: VISA_INDEX_URL });
    await page.goto(VISA_URL, { timeout: NAV_TIMEOUT, waitUntil: "domcontentloaded" });
    const filledId =
      (await fillByCss(page, ["#application_id", 'input[name="filerfno"]'], appId)) ||
      (await fillByLabel(page, /Application Id/i, appId)) ||
      (await fillByPlaceholder(page, /Application/i, appId));
    const filledPass =
      (await fillByCss(page, ["#passport_no", 'input[name="passport_number"]'], passportNo)) ||
      (await fillByLabel(page, /Passport No/i, passportNo)) ||
      (await fillByPlaceholder(page, /Passport/i, passportNo));
    if (!filledId || !filledPass) {
      throw new Error("Visa portal form not found — page may have changed or blocked the visit.");
    }
    const captcha = await solveCaptcha(
      page,
      ["#capt", 'img[src="captcha"]', 'img[src*="captcha"]'],
      { expectedLength: 6 },
    );
    if (!captcha) continue; // unreadable captcha — reload for a fresh one
    const captchaFilled =
      (await fillByCss(page, ["#captcha", 'input[name="captcha"]'], captcha)) ||
      (await fillByLabel(page, /above text|enter.*text|captcha/i, captcha)) ||
      (await fillByPlaceholder(page, /text|code|captcha/i, captcha));
    if (!captchaFilled) continue;
    await submitForm(page, /Check Status/i);
    await page.waitForTimeout(2500);
    const text = (await page.locator("body").innerText().catch(() => "")) ?? "";
    if (/captcha.*(incorrect|invalid|wrong|try again)/i.test(text)) continue;
    const visaStatus = parseVisaStatus(text);
    if (!visaStatus) {
      if (/error|not found|no record/i.test(text)) {
        throw new Error("Visa portal returned no record for these numbers.");
      }
      continue;
    }
    return { visaStatus, details: parseVisaDetails(text) };
  }
  throw new Error("Visa portal captcha could not be read after 3 attempts.");
}

async function fetchPasstrack(
  page: Page,
  appId: string,
): Promise<ReturnType<typeof parsePasstrack>> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    await page.setExtraHTTPHeaders({ Referer: PASSTRACK_URL });
    await page.goto(PASSTRACK_URL, { timeout: NAV_TIMEOUT, waitUntil: "domcontentloaded" });
    // The web-file input has no id, label or placeholder — it is
    // identified by name="appref1" inside form#search_data. Never
    // fill "the first text input": the page has an unrelated top
    // search box (placeholder "Search Here").
    const filled =
      (await fillByCss(
        page,
        ['#search_data input[name="appref1"]', 'input[name="appref1"]'],
        appId,
      )) ||
      (await fillByLabel(page, /Web file Number/i, appId)) ||
      (await fillByPlaceholder(page, /Web file|file number/i, appId));
    if (!filled) {
      throw new Error("Passtrack form not found — page may have changed or blocked the visit.");
    }
    const captcha = await solveCaptcha(
      page,
      ["#captcha", 'img[src="captcha.php"]', 'img[src*="captcha"]'],
      { minLength: 5, maxLength: 8 },
    );
    if (!captcha) continue;
    const captchaFilled =
      (await fillByCss(page, ["#captcha-form", 'input[name="captcha"]'], captcha)) ||
      (await fillByLabel(page, /code|captcha/i, captcha)) ||
      (await fillByPlaceholder(page, /code|captcha/i, captcha));
    if (!captchaFilled) continue;
    await submitForm(page, /Submit/i);
    await page.waitForTimeout(2500);
    const text = (await page.locator("body").innerText().catch(() => "")) ?? "";
    if (/captcha.*(incorrect|invalid|wrong|try again)/i.test(text)) continue;
    const parsed = parsePasstrack(text);
    if (!parsed.applicantName && !parsed.ivacDelivery && parsed.completedSteps === 0) {
      if (/error|not found|no record/i.test(text)) {
        throw new Error("Passtrack returned no record for this number.");
      }
      continue;
    }
    return parsed;
  }
  throw new Error("Passtrack captcha could not be read after 3 attempts.");
}

export async function runPortalFetch(input: FetchInput): Promise<PortalResult> {
  try {
    return await runPortalFetchInner(input);
  } catch (err) {
    return {
      id: input.recordId,
      ok: false,
      message: `Worker could not open a browser: ${(err instanceof Error ? err.message : "unknown error").split("\n")[0].slice(0, 200)}`,
    };
  }
}

async function runPortalFetchInner(input: FetchInput): Promise<PortalResult> {
  let browser: Browser | null = null;
  try {
    browser = await chromium.launch({ args: ["--no-sandbox"] });
    const context = await browser.newContext({
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    });
    const page = await context.newPage();

    let visa: Awaited<ReturnType<typeof fetchVisa>> | null = null;
    let visaError = "";
    try {
      visa = await fetchVisa(page, input.appId, input.passportNo);
    } catch (err) {
      visaError = err instanceof Error ? err.message : "Visa portal check failed.";
    }

    let pass: Awaited<ReturnType<typeof fetchPasstrack>> | null = null;
    let passError = "";
    try {
      pass = await fetchPasstrack(page, input.appId);
    } catch (err) {
      passError = err instanceof Error ? err.message : "Passtrack check failed.";
    }

    if (!visa && !pass) {
      return {
        id: input.recordId,
        ok: false,
        message: `Both portals blocked the check. Visa: ${visaError} Passtrack: ${passError}`.slice(0, 280),
      };
    }

    const partial =
      !visa || !pass
        ? ` Partial — ${!visa ? `Visa portal: ${visaError}` : `Passtrack: ${passError}`}`
        : "";
    return {
      id: input.recordId,
      ok: true,
      ...(visa?.visaStatus ? { visaStatus: visa.visaStatus } : {}),
      ...(visa?.details.visaType ? { visaType: visa.details.visaType } : {}),
      ...(visa?.details.entries ? { entries: visa.details.entries } : {}),
      ...(visa?.details.validity ? { validity: visa.details.validity } : {}),
      ...(visa?.details.journeyDate ? { journeyDate: visa.details.journeyDate } : {}),
      ...(visa?.details.placesToVisit ? { placesToVisit: visa.details.placesToVisit } : {}),
      ...(pass?.applicantName ? { applicantName: pass.applicantName } : {}),
      ...(pass?.ivacDelivery ? { ivacDelivery: pass.ivacDelivery } : {}),
      ...(pass ? { completedSteps: pass.completedSteps } : {}),
      ...(pass?.stepDates[0] ? { step1Date: pass.stepDates[0] } : {}),
      ...(pass?.stepDates[1] ? { step2Date: pass.stepDates[1] } : {}),
      ...(pass?.stepDates[2] ? { step3Date: pass.stepDates[2] } : {}),
      ...(pass?.stepDates[3] ? { step4Date: pass.stepDates[3] } : {}),
      ...(pass?.lastStepInfo ? { lastStepInfo: pass.lastStepInfo } : {}),
      message: `Live from the Visa Portal & IVAC Passtrack.${partial}`,
    };
  } finally {
    await browser?.close().catch(() => undefined);
  }
}
