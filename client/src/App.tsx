import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
ArrowLeft,
ArrowRight,
BookUser,
Check,
CircleAlert,
Eye,
EyeOff,
FileText,
Globe,
History,
ImageDown,
LoaderCircle,
Lock,
Moon,
Printer,
ScanLine,
ScanSearch,
Search,
Sun,
Truck,
X,
} from "lucide-react";
import { api } from "./api";
import type { Application } from "./types";


/* Checking progress — the live sequence shown while both official
   sources are checked: the Indian Visa Status Enquiry for the visa
   status, then IVAC Passtrack for the applicant name and delivery
   tracker (the Visa Enquiry page alone does not show the applicant
   name — visabd gets it from Passtrack, and so does this tracker).
   Wording (user instruction, 2026-12-05): smarter, plain-English
   step titles with a one-line detail under the step that is
   currently running.
   Pacing (user instruction, 2026-12-05): the steps must NOT race
   to the end and sit loading on the last step — whichever step is
   actually running is the one that shows the loading. So each step
   now loads for several seconds (roughly the time that stage of
   the real fetch takes), the sequence only reaches the final step
   near the end of a typical check, and if the real result lands
   earlier the remaining steps complete in a quick cascade (see the
   completion effect) instead of jumping straight to done. `ms` is
   how long that step's own loading run takes. */
const CHECK_STEPS = [
  { label: "Secure session started", detail: "Encrypted channel to the official portals.", ms: 2600 },
  { label: "Connecting to Visa Portal", detail: "indianvisaonline.gov.in — Visa Status Enquiry.", ms: 3400 },
  { label: "AI OCR reading Visa captcha", detail: "Solved automatically — nothing to type.", ms: 4800 },
  { label: "Connecting to Passtrack", detail: "passtrack.net — your name & delivery status.", ms: 3400 },
  { label: "AI OCR reading Passtrack captcha", detail: "Second captcha, solved automatically.", ms: 4800 },
  { label: "Building your result", detail: "Status, name & delivery steps — in one place.", ms: 3600 },
] as const;

/* The 4 IVAC delivery steps, worded as Passtrack / the visabd result
   shows them. Whether each step is DONE comes live from Passtrack on
   every check (completedSteps + step dates saved by the fetch) —
   never fixed in advance. */
const IVAC_STEP_LABELS = [
  "Application accepted at IVAC Jamuna Future Park",
  "Forwarded to High Commission of India",
  "Ready for collection during working hours",
  "Delivered From Center",
] as const;

type DeliveryStep = { label: string; done: boolean; date: string | null };

/** Delivery progress for a record, from the LIVE Passtrack values
    this check's fetch saved: the completed-step count and the date
    each completed step was reached. */
function deliverySteps(app: Application): { steps: DeliveryStep[]; completed: number; percent: number } {
  const dates = [app.step1At, app.step2At, app.step3At, app.step4At];
  const completed = Math.max(0, Math.min(4, app.completedSteps ?? dates.filter((d) => d != null).length));
  const steps = IVAC_STEP_LABELS.map((label, i) => ({
    label,
    done: i < completed,
    date: dates[i] ?? null,
  }));
  return { steps, completed, percent: Math.round((completed / 4) * 100) };
}

/** The delivery status to display: the live Passtrack wording this
    check saved. "-" / blank (no Passtrack result yet) shows as
    "Not available yet". */
function shownDelivery(app: Application): string {
  const raw = (app.ivacDelivery ?? "").replace(/\s+/g, " ").trim();
  if (!raw || raw === "-") return "Not available yet";
  return raw;
}

/* Data behaviour (user instruction, 2026-12-05, updated same day
   + site-save approval 2026-12-05: "site e save korte dao"):
   the fetched visa STATUS RESULT is live-only — it is shown only in
   the page session that fetched it and disappears on refresh/close,
   and nothing about the result is stored on the site server beyond
   the one working record a live check needs.
   The two NUMBERS are different: Recent Searches are now saved on
   the SITE itself (its own database, only App ID + Passport No +
   applicant name when known) so they survive reloads, browser
   clears and devices, AND mirrored in the visitor's browser
   (localStorage + cookie) as a fast local copy. One click on a
   recent entry fills both boxes. The visa status result itself is
   NEVER saved as history — only the pair is.
   VISIBILITY / LAYOUT (2026-12-05): the entries render as a
   floating OVERLAY dropdown anchored under the Application ID
   field. It used to be a focus-only overlay that the form card's
   overflow clipping cut off (reported as never showing), then an
   in-flow panel that pushed the Passport field and the Check
   Status button down whenever it appeared (user report: "eiye
   button gulo niche chole ase kan?"). The overlay now floats over
   the content below — the Passport field and Check Status button
   never move, whether the panel is shown or not — the form card
   opts out of overflow clipping (.allow-overlay in theme.css) so
   the panel is never cut off, and the panel opens on page load
   when saved entries exist (and re-opens on field focus/click or
   the Recent toggle), closing on selection, outside click,
   Escape, or its own close button. The theme choice is also kept
   in the browser as a display preference. */
const THEME_KEY = "visa-tracker-india:theme";
const RECENT_KEY = "visa-tracker-india:recent-searches";
const RECENT_COOKIE = "vtindia_recent";
type ThemeMode = "dark" | "light";
function readTheme(): ThemeMode {
  try {
    return window.localStorage.getItem(THEME_KEY) === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}
type CredentialPair = { appId: string; passportNo: string };
type RecentSearch = { appId: string; passportNo: string; applicantName: string };

function parseRecents(raw: string | null): RecentSearch[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (r): r is RecentSearch =>
          !!r &&
          typeof r === "object" &&
          typeof (r as RecentSearch).appId === "string" &&
          typeof (r as RecentSearch).passportNo === "string",
      )
      .map((r) => ({
        appId: r.appId.toUpperCase(),
        passportNo: r.passportNo.toUpperCase(),
        applicantName: typeof r.applicantName === "string" ? r.applicantName : "",
      }))
      .slice(0, 8);
  } catch {
    return [];
  }
}

/* Recent Searches persistence (fix, 2026-12-05: "recent search gula
   thake na kan amar tai" — the entries did not stay for the user,
   + site-save approval same day: "Ha, site e save korte dao").
   The pair is now saved in THREE places, synchronously at click
   time and never inside a React state updater (updaters may run
   late/twice/be dropped when the view switches to page 2, which
   lost saves before):
   1. The SITE's own database via saveRecentSearch / checkStatus —
      the durable source of truth that survives reloads, embedded-
      browser storage clears, and devices.
   2+3. Browser mirrors — localStorage + a long-lived cookie — kept
      so the panel can paint instantly on load before the server
      list arrives, and as a fallback if the server is briefly
      unreachable.
   On load the server list is fetched, merged with the browser
   mirror (server wins, name from server wins), written back to
   the mirror, and any browser-only entries are uploaded to the
   site so nothing is lost in the transition. Only the two numbers
   (+ applicant name) are ever stored — never the visa status. */
function readRecents(): RecentSearch[] {
  let fromLocal: RecentSearch[] = [];
  try {
    fromLocal = parseRecents(window.localStorage.getItem(RECENT_KEY));
  } catch {
    /* localStorage unavailable in this browser/webview */
  }
  let fromCookie: RecentSearch[] = [];
  try {
    const match = document.cookie
      .split("; ")
      .find((row) => row.startsWith(`${RECENT_COOKIE}=`));
    if (match) {
      fromCookie = parseRecents(decodeURIComponent(match.slice(RECENT_COOKIE.length + 1)));
    }
  } catch {
    /* cookies unavailable */
  }
  const merged: RecentSearch[] = [];
  for (const entry of [...fromLocal, ...fromCookie]) {
    if (!merged.some((r) => r.appId === entry.appId && r.passportNo === entry.passportNo)) {
      merged.push(entry);
    }
  }
  return merged.slice(0, 8);
}
function writeRecents(list: RecentSearch[]) {
  const trimmed = list.slice(0, 8);
  const raw = JSON.stringify(trimmed);
  try {
    window.localStorage.setItem(RECENT_KEY, raw);
  } catch {
    /* localStorage unavailable — the cookie mirror below still saves */
  }
  try {
    const secure = window.location.protocol === "https:" ? "; Secure" : "";
    document.cookie = `${RECENT_COOKIE}=${encodeURIComponent(raw)}; path=/; max-age=31536000; SameSite=Lax${secure}`;
  } catch {
    /* cookies unavailable — localStorage above still saves */
  }
}
/** Merge one pair into a list: newest first, applicant name kept
    from the live fetch when known, capped at 8 entries. */
function mergeRecent(list: RecentSearch[], a: string, p: string, name = ""): RecentSearch[] {
  const existing = list.find((r) => r.appId === a && r.passportNo === p);
  const merged: RecentSearch = {
    appId: a,
    passportNo: p,
    applicantName: name.trim() || existing?.applicantName || "",
  };
  return [merged, ...list.filter((r) => !(r.appId === a && r.passportNo === p))].slice(0, 8);
}


/** The applicant name to display: ONLY the name the live portal fetch
    itself saved for this check (user instruction, 2026-12-05 — live
    data wins; no name is filled in from a file, an earlier check, or
    any stored note). Empty when the live fetch returned no name. */
function shownApplicantName(app: { applicantName?: string | null }): string {
  const raw = (app.applicantName ?? "").replace(/\s+/g, " ").trim();
  if (raw && !/^-+$/.test(raw) && raw !== "—") return raw;
  return "";
}

type LiveDetail = { label: string; value: string };

/** Application details to display for a record: ONLY the detail
    values the live portal fetch saved from the result page itself.
    A detail the page did not show is simply absent — never filled
    in from fixed or older data. */
function liveDetails(app: Application): LiveDetail[] {
  const rows: Array<[string, string]> = [
    ["VISA TYPE", app.visaType],
    ["ENTRIES", app.entries],
    ["VALIDITY", app.validity],
    ["EXPECTED JOURNEY", app.journeyDate],
    ["PLACES TO VISIT", app.placesToVisit],
  ];
  return rows
    .map(([label, value]) => ({ label, value: (value ?? "").replace(/\s+/g, " ").trim() }))
    .filter((row) => row.value.length > 0);
}

function formatDate(iso: string) {
  return new Date(iso).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}
function formatTime(iso: string) {
  return new Date(iso).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: true });
}

/* Save status image (user instruction, 2026-12-05, revised the same
   day + theme-follow update, 2026-12-05: "download ta ami jodi dark
   mode e thaki tobe dark ar light mode e thakle jeno light mode
   hoye hoy"): the downloaded PNG is drawn in THIS site's own style
   and FOLLOWS THE CURRENT THEME at download time — dark mode gives
   the pure-black dark emerald image (near-black cards, soft
   off-white text, mint + gold), light mode gives the matching
   light image (muted grey-green ground, off-white cards, deep
   emerald text, same emerald + gold accents, readable on light) —
   never the blue visabd report design and never any visabd
   branding. Layout: a header with the tracker's own name, a
   REAL-TIME STATUS pill and the Checked date/time; an info bar
   with the applicant name, the Application ID and Passport Number
   masked (only the last 4 digits shown), and the live visa status;
   then two side-by-side rounded cards — the Visa Portal Status
   card and the IVAC DHAKA (JFP) Delivery Tracker card. EVERY value
   drawn into the image comes from the live record the dual-portal
   fetch just saved (live data wins): the applicant name and
   delivery status / steps are the ones Passtrack returned for
   THIS check — no fixed delivery state, no fixed step progress,
   and no name or detail from a file, a hard-coded fallback, or an
   earlier check. No Facebook link or button appears anywhere in
   the image.
   The status is shown cleanly ONCE in one correct sentence — the
   raw portal wording is de-garbled first (a full-sentence status
   like "Your visa is Processed and Printed." is used as the
   sentence itself instead of being wrapped in another "Your visa
   is processed is …"); the applicant name shows the live name
   whenever the fetch saved one, and only when the portal genuinely
   returned no name does the image say "Not shown by portal". */
function formatChecked(iso: string) {
  const d = new Date(iso);
  const date = d.toLocaleDateString("en-US", { month: "short", day: "2-digit", year: "numeric" });
  const time = d.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: true });
  return `${date}, ${time}`;
}

/** Turn the portal's raw status wording into one clean sentence,
    split into a plain prefix and the bold status phrase. Handles both
    short statuses ("Granted but Not-Printed") and full-sentence
    statuses ("Your visa is Processed and Printed."), including the
    garbled doubled form ("Your visa is processed is Your visa is
    Processed and Printed."). */
function cleanStatusSentence(raw: string): { prefix: string; status: string } {
  let s = raw.replace(/\s+/g, " ").trim();
  // Undo the known garbles, repeatedly, until stable.
  for (let i = 0; i < 4; i++) {
    const next = s
      .replace(/^your visa is processed is your visa is\s*/i, "Your visa is ")
      .replace(/^your visa is processed is\s*/i, "Your visa is ")
      .replace(/^processed is\s*/i, "");
    if (next === s) break;
    s = next;
  }
  s = s.replace(/\.+$/, "").trim();
  const full = s.match(/^(your visa (?:is|has)\s+)(.+)$/i);
  if (full) {
    // Already a complete sentence in the portal's own words — keep it
    // verbatim rather than re-casing or re-wrapping it.
    return { prefix: full[1] ?? "Your visa is ", status: (full[2] ?? "").trim() };
  }
  const core = s.charAt(0).toUpperCase() + s.slice(1);
  return { prefix: "Your visa is ", status: core };
}

function saveStatusImage(app: Application, theme: ThemeMode) {
  // Theme is read at download time: the live <html data-theme>
  // value wins (it is what the user actually sees on screen),
  // falling back to the caller's current `theme` state — dark
  // mode downloads the dark image, light mode the light one.
  const domTheme = document.documentElement.dataset.theme;
  const effectiveTheme: ThemeMode = domTheme === "light" || domTheme === "dark" ? domTheme : theme;
  const isLight = effectiveTheme === "light";
  const W = 1800;
  const H = 1180;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const c = canvas.getContext("2d");
  if (!c) return;

  // Palette — the tracker page's own tokens from theme.css, picked
  // for the CURRENT theme so the PNG matches what is on screen:
  // dark = pure-black ground, near-black cards, soft off-white text;
  // light = muted grey-green ground (#d8e4d9 → #c9d8ca), off-white
  // cards (#edf2ed / #e0e8e0 / #d4e0d4), deep text (#1d2b21), with
  // the same emerald + gold accents darkened for light readability.
  const BG = isLight ? "#d8e4d9" : "#000000";
  const BG_DEEP = isLight ? "#c9d8ca" : "#000000";
  const SURFACE = isLight ? "#edf2ed" : "#0a0a0a";
  const SURFACE_ALT = isLight ? "#e0e8e0" : "#0f0f0f";
  const SURFACE_RAISED = isLight ? "#d4e0d4" : "#171717";
  const TEXT = isLight ? "#1d2b21" : "#dde3dd";
  const DIM = isLight ? "#5c6d60" : "#9aa39a";
  const DIM2 = isLight ? "#7c8c80" : "#747b74";
  const BORDER = isLight ? "#bccbbd" : "#242424";
  const BORDER_STRONG = isLight ? "#9db3a0" : "#333333";
  const ACCENT = isLight ? "#2f8a55" : "#38b06a";
  const ACCENT_BRIGHT = isLight ? "#2a7a4a" : "#7cc894";
  const ACCENT_DEEP = isLight ? "#2a7a4a" : "#2a8a55";
  const ACCENT_SOFT = isLight ? "#d8e7d8" : "#0c2818";
  const ACCENT_BORDER = isLight ? "#92bfa0" : "#255c3d";
  const MINT_1 = "#5cb98c";
  const MINT_2 = "#3f9c6c";
  const GOLD = isLight ? "#9c7414" : "#d0a94e";
  const GOLD_BRIGHT = isLight ? "#75590d" : "#e8c97a";
  const GOLD_PILL_BG = isLight ? "rgba(156,116,20,0.12)" : "rgba(208,169,78,0.12)";
  const GOLD_PILL_BORDER = isLight ? "rgba(156,116,20,0.38)" : "rgba(208,169,78,0.45)";
  const DONE_PILL_BG = isLight ? "rgba(47,138,85,0.16)" : "rgba(56,176,106,0.14)";
  const ON_ACCENT = isLight ? "#ffffff" : "#02120b";
  const GLOW_STRONG = isLight ? "rgba(47,138,85,0.10)" : "rgba(56,176,106,0.06)";
  const GLOW_CLEAR = isLight ? "rgba(47,138,85,0)" : "rgba(56,176,106,0)";
  const HAIRLINE_CLEAR = isLight ? "rgba(47,138,85,0)" : "rgba(10,158,87,0)";

  const font = (weight: number, size: number) => `${weight} ${size}px "DM Sans", system-ui, sans-serif`;
  // Soft rounded corners everywhere in the image, like the page:
  // generous radii on cards and panels, fully rounded pills and bars.
  const fillSq = (x: number, y: number, w: number, h: number, fill: string, r = 18) => {
    c.fillStyle = fill;
    c.beginPath(); c.roundRect(x, y, w, h, r); c.fill();
  };
  const strokeSq = (x: number, y: number, w: number, h: number, stroke: string, lw = 2, r = 18) => {
    c.strokeStyle = stroke;
    c.lineWidth = lw;
    c.beginPath(); c.roundRect(x, y, w, h, r); c.stroke();
  };
  /** Emerald hairline like .premium-card::before. */
  const hairline = (x: number, y: number, w: number) => {
    const g = c.createLinearGradient(x, 0, x + w, 0);
    g.addColorStop(0, HAIRLINE_CLEAR);
    g.addColorStop(0.18, ACCENT_DEEP);
    g.addColorStop(0.5, GOLD);
    g.addColorStop(0.82, ACCENT_DEEP);
    g.addColorStop(1, HAIRLINE_CLEAR);
    c.fillStyle = g;
    c.fillRect(x, y, w, 3);
  };
  /** Word-wrap a plain string into lines that fit maxW at the current font. */
  const wrapPlain = (text: string, maxW: number): string[] => {
    const words = text.split(/\s+/).filter(Boolean);
    const lines: string[] = [];
    let line = "";
    for (const w of words) {
      const trial = line ? `${line} ${w}` : w;
      if (c.measureText(trial).width > maxW && line) {
        lines.push(line);
        line = w;
      } else {
        line = trial;
      }
    }
    if (line) lines.push(line);
    return lines;
  };
  /** Draw a value masked to its last 4 characters: dim bullets, then
      the visible tail in full text colour. */
  const drawMasked = (value: string, x: number, y: number) => {
    const tail = value.slice(-4);
    const hidden = Math.max(0, value.length - tail.length);
    c.font = font(700, 26);
    if (hidden > 0) {
      const bullets = "•".repeat(hidden);
      c.fillStyle = DIM2;
      c.fillText(bullets, x, y);
      const bw = c.measureText(bullets).width;
      c.fillStyle = TEXT;
      c.fillText(tail, x + bw + 2, y);
    } else {
      c.fillStyle = TEXT;
      c.fillText(value, x, y);
    }
  };

  const M = 64;
  const innerW = W - M * 2;

  // ---- Page ground: theme ground (pure black in dark, muted
  // grey-green in light) with a soft top glow ----
  c.beginPath(); c.roundRect(0, 0, W, H, 30); c.clip();
  const bgGrad = c.createLinearGradient(0, 0, 0, H);
  bgGrad.addColorStop(0, BG);
  bgGrad.addColorStop(1, BG_DEEP);
  c.fillStyle = bgGrad;
  c.fillRect(0, 0, W, H);
  const glow = c.createRadialGradient(W / 2, -140, 60, W / 2, -140, 900);
  glow.addColorStop(0, GLOW_STRONG);
  glow.addColorStop(1, GLOW_CLEAR);
  c.fillStyle = glow;
  c.fillRect(0, 0, W, 560);
  hairline(0, 0, W);

  // ---- Header band ----
  fillSq(0, 3, W, 214, SURFACE);
  fillSq(0, 217, W, 2, BORDER_STRONG);

  // Logo tile — mint gradient rounded tile with a scan/magnifier mark, like
  // the page's logo.
  const logoGrad = c.createLinearGradient(M, 58, M + 100, 158);
  logoGrad.addColorStop(0, MINT_1);
  logoGrad.addColorStop(1, MINT_2);
  c.fillStyle = logoGrad;
  c.beginPath(); c.roundRect(M, 58, 100, 100, 26); c.fill();
  c.strokeStyle = "#04120c";
  c.lineWidth = 7;
  c.beginPath();
  c.arc(M + 44, 100, 17, 0, Math.PI * 2);
  c.stroke();
  c.beginPath();
  c.moveTo(M + 57, 113);
  c.lineTo(M + 76, 132);
  c.stroke();
  c.lineWidth = 5;
  c.beginPath();
  c.moveTo(M + 30, 76);
  c.lineTo(M + 58, 76);
  c.moveTo(M + 30, 124);
  c.lineTo(M + 44, 124);
  c.stroke();

  // Site name — the header shows ONLY "Indian Visa Tracker"
  // (user instruction, 2026-12-05), "Visa" in bright emerald.
  // No tagline line under it.
  c.textAlign = "left";
  c.textBaseline = "alphabetic";
  c.font = font(900, 54);
  let tx = 188;
  c.fillStyle = TEXT;
  c.fillText("Indian ", tx, 122);
  tx += c.measureText("Indian ").width;
  c.fillStyle = ACCENT_BRIGHT;
  c.fillText("Visa", tx, 122);
  tx += c.measureText("Visa").width;
  c.fillStyle = TEXT;
  c.fillText(" Tracker", tx, 122);

  // REAL-TIME STATUS pill (fully rounded, top right)
  c.font = font(800, 25);
  const pillText = "LIVE STATUS";
  const pillW = c.measureText(pillText).width + 92;
  const pillX = W - M - pillW;
  const pillY = 52;
  fillSq(pillX, pillY, pillW, 56, ACCENT_SOFT, 28);
  strokeSq(pillX, pillY, pillW, 56, ACCENT_BORDER, 2, 28);
  c.fillStyle = ACCENT;
  c.beginPath();
  c.arc(pillX + 30, pillY + 28, 13, 0, Math.PI * 2);
  c.fill();
  c.fillStyle = ON_ACCENT;
  c.font = font(900, 17);
  c.textAlign = "center";
  c.fillText("✓", pillX + 30, pillY + 34);
  c.textAlign = "left";
  c.fillStyle = ACCENT_BRIGHT;
  c.font = font(800, 25);
  c.fillText(pillText, pillX + 54, pillY + 36);

  // Checked line (right aligned)
  c.textAlign = "right";
  c.font = font(500, 25);
  const checkedValue = formatChecked(app.updatedAt);
  const valueW = (() => {
    c.font = font(800, 25);
    const w = c.measureText(checkedValue).width;
    c.font = font(500, 25);
    return w;
  })();
  c.fillStyle = DIM;
  c.fillText("Checked: ", W - M - valueW, 152);
  c.fillStyle = TEXT;
  c.font = font(800, 25);
  c.fillText(checkedValue, W - M, 152);
  c.textAlign = "left";

  // ---- Info bar ----
  const infoY = 248;
  const infoH = 136;
  fillSq(M, infoY, innerW, infoH, SURFACE_ALT);
  strokeSq(M, infoY, innerW, infoH, BORDER, 2);
  const colName = { x: 100, w: 470 };
  const colApp = { x: 596, w: 360 };
  const colPass = { x: 982, w: 300 };
  const colStatus = { x: 1308, w: 392 };
  c.fillStyle = DIM;
  c.font = font(800, 20);
  c.fillText("APPLICANT NAME", colName.x, infoY + 46);
  c.fillText("APPLICATION ID", colApp.x, infoY + 46);
  c.fillText("PASSPORT NO", colPass.x, infoY + 46);
  c.fillText("DELIVERY", colStatus.x, infoY + 46);

  // Applicant name — only the name this live fetch saved; a fetch
  // that returned no name says so — never a bare dash, and never a
  // name carried over from a file or an earlier check.
  const rawName = shownApplicantName(app);
  const hasName = rawName.length > 0 && !/^-+$/.test(rawName) && rawName !== "—";
  if (hasName) {
    const applicant = rawName.toUpperCase();
    let nameSize = 29;
    c.font = font(900, nameSize);
    while (nameSize > 16 && c.measureText(applicant).width > colName.w - 8) {
      nameSize -= 1;
      c.font = font(900, nameSize);
    }
    c.fillStyle = TEXT;
    c.fillText(applicant, colName.x, infoY + 98);
  } else {
    c.fillStyle = DIM;
    c.font = font(600, 23);
    c.fillText("Not shown by Passtrack", colName.x, infoY + 96);
  }
  // Masked numbers — bullets with only the last 4 digits visible.
  drawMasked(app.appId, colApp.x, infoY + 96);
  drawMasked(app.passportNo, colPass.x, infoY + 96);
  // Live IVAC delivery status (from Passtrack) in bright emerald,
  // shrunk to fit its column — exactly like the visabd report's
  // DELIVERY column.
  {
    const deliveryText = shownDelivery(app);
    let statusSize = 27;
    c.font = font(800, statusSize);
    while (statusSize > 15 && c.measureText(deliveryText).width > colStatus.w - 8) {
      statusSize -= 1;
      c.font = font(800, statusSize);
    }
    c.fillStyle = ACCENT_BRIGHT;
    c.fillText(deliveryText, colStatus.x, infoY + 98);
  }

  // ---- Two cards ----
  const cardsY = 416;
  const cardsH = 620;
  const leftX = M;
  const leftW = 700;
  const rightX = 796;
  const rightW = W - M - rightX;

  // Left card — Visa Portal Status
  fillSq(leftX, cardsY, leftW, cardsH, SURFACE);
  strokeSq(leftX, cardsY, leftW, cardsH, BORDER, 2);
  hairline(leftX, cardsY, leftW);

  const lx = leftX + 48;
  // Document glyph in a small emerald tile
  fillSq(lx, cardsY + 34, 54, 54, ACCENT_SOFT);
  strokeSq(lx, cardsY + 34, 54, 54, ACCENT_BORDER, 2);
  c.strokeStyle = ACCENT_BRIGHT;
  c.lineWidth = 3;
  c.strokeRect(lx + 15, cardsY + 46, 24, 30);
  c.beginPath();
  c.moveTo(lx + 20, cardsY + 56);
  c.lineTo(lx + 34, cardsY + 56);
  c.moveTo(lx + 20, cardsY + 64);
  c.lineTo(lx + 34, cardsY + 64);
  c.moveTo(lx + 20, cardsY + 72);
  c.lineTo(lx + 29, cardsY + 72);
  c.stroke();
  c.fillStyle = ACCENT_BRIGHT;
  c.font = font(800, 38);
  c.fillText("Visa Portal Status", lx + 70, cardsY + 76);

  // Body: ONE clean sentence — prefix in regular text, the status
  // itself bold bright emerald, shown exactly once.
  const sentence = cleanStatusSentence(app.visaStatus || "Pending");
  {
    const size = 33;
    const lineH = 54;
    const maxW = leftW - 96;
    type Word = { t: string; bold: boolean; w: number };
    const segs: Array<{ t: string; bold: boolean }> = [
      { t: sentence.prefix, bold: false },
      { t: sentence.status, bold: true },
      { t: ".", bold: false },
    ];
    c.font = font(500, size);
    const spaceW = c.measureText(" ").width;
    const words: Word[] = [];
    for (const seg of segs) {
      for (const piece of seg.t.split(/(\s+)/)) {
        if (!piece || /^\s+$/.test(piece)) continue;
        c.font = font(seg.bold ? 800 : 500, size);
        words.push({ t: piece, bold: seg.bold, w: c.measureText(piece).width });
      }
    }
    const lines: Word[][] = [];
    let cur: Word[] = [];
    let curW = 0;
    for (const word of words) {
      const add = (cur.length ? spaceW : 0) + word.w;
      if (curW + add > maxW && cur.length) {
        lines.push(cur);
        cur = [word];
        curW = word.w;
      } else {
        cur.push(word);
        curW += add;
      }
    }
    if (cur.length) lines.push(cur);
    let ty = cardsY + 172;
    for (const lineWords of lines) {
      let wx = lx;
      for (const word of lineWords) {
        c.font = font(word.bold ? 800 : 500, size);
        c.fillStyle = word.bold ? ACCENT_BRIGHT : TEXT;
        c.fillText(word.t, wx, ty);
        wx += word.w + spaceW;
      }
      ty += lineH;
    }

  }

  // Left card footer — dashed rule + source line
  const dashY = cardsY + cardsH - 118;
  c.save();
  c.setLineDash([6, 6]);
  c.strokeStyle = BORDER_STRONG;
  c.lineWidth = 2;
  c.beginPath();
  c.moveTo(lx, dashY);
  c.lineTo(leftX + leftW - 48, dashY);
  c.stroke();
  c.restore();
  fillSq(lx, dashY + 26, 24, 24, ACCENT, 12);
  c.fillStyle = ON_ACCENT;
  c.font = font(900, 16);
  c.textAlign = "center";
  c.fillText("i", lx + 12, dashY + 44);
  c.textAlign = "left";
  c.fillStyle = DIM;
  c.font = font(500, 22);
  wrapPlain(app.fetchMessage || "Live from the official Indian Visa portal.", leftW - 140)
    .slice(0, 2)
    .forEach((ln, i) => {
      c.fillText(ln, lx + 38, dashY + 36 + i * 31);
    });

  // Right card — IVAC DHAKA (JFP) Delivery Tracker, filled ONLY
  // with the live Passtrack values this check's fetch saved: the
  // delivery status, the completed-step count and each step's date.
  fillSq(rightX, cardsY, rightW, cardsH, SURFACE);
  strokeSq(rightX, cardsY, rightW, cardsH, BORDER, 2);
  hairline(rightX, cardsY, rightW);

  const rx = rightX + 48;
  const rInnerW = rightW - 96;
  const delivery = deliverySteps(app);
  // Truck glyph in a small emerald tile
  fillSq(rx, cardsY + 34, 54, 54, ACCENT_SOFT);
  strokeSq(rx, cardsY + 34, 54, 54, ACCENT_BORDER, 2);
  c.strokeStyle = ACCENT_BRIGHT;
  c.lineWidth = 3;
  c.strokeRect(rx + 12, cardsY + 52, 22, 16);
  c.beginPath();
  c.moveTo(rx + 34, cardsY + 56);
  c.lineTo(rx + 42, cardsY + 56);
  c.lineTo(rx + 42, cardsY + 68);
  c.stroke();
  c.beginPath();
  c.arc(rx + 19, cardsY + 72, 4, 0, Math.PI * 2);
  c.arc(rx + 37, cardsY + 72, 4, 0, Math.PI * 2);
  c.stroke();
  c.font = font(800, 34);
  c.fillStyle = ACCENT_BRIGHT;
  c.fillText("IVAC DHAKA (JFP) ", rx + 70, cardsY + 76);
  {
    const w1 = c.measureText("IVAC DHAKA (JFP) ").width;
    c.fillStyle = TEXT;
    c.fillText("Delivery Tracker", rx + 70 + w1, cardsY + 76);
  }

  // Applicant name + delivery lines, exactly as the result shows them.
  c.font = font(700, 23);
  c.fillStyle = DIM;
  c.fillText("Applicant Name: ", rx, cardsY + 128);
  {
    const lw = c.measureText("Applicant Name: ").width;
    c.fillStyle = TEXT;
    c.font = font(900, 23);
    const nameForCard = hasName ? rawName.toUpperCase() : "Not shown by Passtrack";
    let ns = 23;
    c.font = font(900, ns);
    while (ns > 13 && c.measureText(nameForCard).width > rInnerW - lw) {
      ns -= 1;
      c.font = font(900, ns);
    }
    c.fillText(nameForCard, rx + lw, cardsY + 128);
  }
  c.font = font(700, 23);
  c.fillStyle = DIM;
  c.fillText("Delivery: ", rx, cardsY + 166);
  {
    const lw = c.measureText("Delivery: ").width;
    c.fillStyle = ACCENT_BRIGHT;
    c.font = font(900, 23);
    c.fillText(shownDelivery(app), rx + lw, cardsY + 166);
  }

  // Delivery progress box — live count from Passtrack.
  const progY = cardsY + 196;
  const progH = 118;
  fillSq(rx, progY, rInnerW, progH, SURFACE_ALT);
  strokeSq(rx, progY, rInnerW, progH, BORDER, 2);
  c.fillStyle = DIM;
  c.font = font(800, 20);
  c.fillText("DELIVERY PROGRESS", rx + 28, progY + 44);
  c.textAlign = "center";
  c.fillStyle = TEXT;
  c.font = font(600, 22);
  c.fillText(`${delivery.completed} of 4 done`, rx + rInnerW / 2 + 40, progY + 44);
  c.textAlign = "right";
  c.fillStyle = ACCENT_BRIGHT;
  c.font = font(900, 34);
  c.fillText(`${delivery.percent}%`, rx + rInnerW - 28, progY + 48);
  c.textAlign = "left";
  // Stepper nodes — mirrors the result page's progress visual:
  // done steps ticked in emerald, the next step ringed in gold,
  // the rest dim. Drawn in this site's own colours, like the page.
  {
    const spanW = rInnerW - 56;
    const nodeY = progY + 66;
    const nodeX = (i: number) => rx + 28 + (spanW * i) / 3;
    c.lineWidth = 4;
    for (let i = 0; i < 3; i++) {
      const segDone = delivery.steps[i + 1]?.done;
      const segNext = !segDone && i < delivery.completed;
      c.strokeStyle = segDone ? ACCENT : segNext ? GOLD : BORDER_STRONG;
      c.beginPath();
      c.moveTo(nodeX(i), nodeY);
      c.lineTo(nodeX(i + 1), nodeY);
      c.stroke();
    }
    delivery.steps.forEach((step, i) => {
      const cx = nodeX(i);
      const isNext = i === delivery.completed && delivery.completed < 4;
      if (step.done) {
        c.fillStyle = ACCENT;
        c.beginPath(); c.arc(cx, nodeY, 14, 0, Math.PI * 2); c.fill();
        c.fillStyle = ON_ACCENT;
        c.font = font(900, 16);
        c.textAlign = "center";
        c.fillText("✓", cx, nodeY + 6);
        c.textAlign = "left";
      } else {
        c.fillStyle = isNext ? SURFACE : SURFACE_RAISED;
        c.beginPath(); c.arc(cx, nodeY, 14, 0, Math.PI * 2); c.fill();
        c.strokeStyle = isNext ? GOLD : BORDER_STRONG;
        c.lineWidth = 3;
        c.beginPath(); c.arc(cx, nodeY, 14, 0, Math.PI * 2); c.stroke();
        c.fillStyle = isNext ? GOLD_BRIGHT : DIM;
        c.font = font(900, 16);
        c.textAlign = "center";
        c.fillText(`${i + 1}`, cx, nodeY + 6);
        c.textAlign = "left";
      }
    });
  }
  fillSq(rx + 28, progY + 94, rInnerW - 56, 12, SURFACE_RAISED, 6);
  if (delivery.percent > 0) {
    const barGrad = c.createLinearGradient(rx + 28, 0, rx + 28 + rInnerW - 56, 0);
    barGrad.addColorStop(0, MINT_1);
    barGrad.addColorStop(0.7, MINT_2);
    barGrad.addColorStop(1, GOLD);
    c.fillStyle = barGrad;
    c.beginPath(); c.roundRect(rx + 28, progY + 94, ((rInnerW - 56) * delivery.percent) / 100, 12, 6); c.fill();
  }

  // Steps table — header + 4 rows; DONE pills are fully rounded, like the page.
  const tableY = progY + progH + 24;
  const rowH = 62;
  fillSq(rx, tableY, rInnerW, 44, SURFACE_RAISED);
  c.fillStyle = DIM;
  c.font = font(800, 18);
  c.fillText("STEPS", rx + 20, tableY + 29);
  c.fillText("PROCESS", rx + 150, tableY + 29);
  c.textAlign = "right";
  c.fillText("STATUS", rx + rInnerW - 20, tableY + 29);
  c.textAlign = "left";
  delivery.steps.forEach((step, i) => {
    const ry = tableY + 44 + i * rowH;
    if (step.done) fillSq(rx, ry, rInnerW, rowH, ACCENT_SOFT);
    c.strokeStyle = BORDER;
    c.lineWidth = 1;
    c.beginPath();
    c.moveTo(rx, ry + rowH);
    c.lineTo(rx + rInnerW, ry + rowH);
    c.stroke();
    c.fillStyle = TEXT;
    c.font = font(700, 21);
    c.fillText(`Step ${i + 1}`, rx + 20, ry + 39);
    c.font = font(500, 20);
    wrapPlain(step.label, rInnerW - 400).slice(0, 2).forEach((ln, li) => {
      c.fillText(ln, rx + 150, ry + 30 + li * 24);
    });
    if (step.done) {
      const pillW = 96;
      const pillX = rx + rInnerW - 20 - pillW;
      fillSq(pillX, ry + 14, pillW, 34, DONE_PILL_BG, 17);
      strokeSq(pillX, ry + 14, pillW, 34, ACCENT_BORDER, 2, 17);
      c.fillStyle = ACCENT_BRIGHT;
      c.font = font(800, 19);
      c.textAlign = "center";
      c.fillText("DONE", pillX + pillW / 2, ry + 37);
      c.textAlign = "left";
    } else if (i === delivery.completed && delivery.completed < 4) {
      const pillW = 158;
      const pillX = rx + rInnerW - 20 - pillW;
      fillSq(pillX, ry + 14, pillW, 34, GOLD_PILL_BG, 17);
      strokeSq(pillX, ry + 14, pillW, 34, GOLD_PILL_BORDER, 2, 17);
      c.fillStyle = GOLD_BRIGHT;
      c.font = font(800, 16);
      c.textAlign = "center";
      c.fillText("IN PROGRESS", pillX + pillW / 2, ry + 37);
      c.textAlign = "left";
    } else {
      const pillW = 52;
      const pillX = rx + rInnerW - 20 - pillW;
      fillSq(pillX, ry + 14, pillW, 34, SURFACE_RAISED, 17);
      strokeSq(pillX, ry + 14, pillW, 34, BORDER_STRONG, 2, 17);
      c.fillStyle = DIM;
      c.font = font(800, 19);
      c.textAlign = "center";
      c.fillText("–", pillX + pillW / 2, ry + 37);
      c.textAlign = "left";
    }
  });

  // ---- Bottom line ----
  const footY = cardsY + cardsH + 42;
  c.strokeStyle = BORDER;
  c.lineWidth = 2;
  c.beginPath();
  c.moveTo(M, footY);
  c.lineTo(W - M, footY);
  c.stroke();
  c.fillStyle = DIM;
  c.font = font(600, 21);
  c.textAlign = "center";
  c.fillText("Indian Visa Tracker  •  Reference only — confirm on the official portal before travelling.", W / 2, footY + 48);
  c.textAlign = "left";

  // Outer frame on top (rounded, matching the clipped corners)
  strokeSq(2, 2, W - 4, H - 4, BORDER_STRONG, 3, 28);

  canvas.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `visa-status-${app.appId}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 4000);
  }, "image/png");
}

type StatusTone = "granted" | "rejected" | "processing" | "neutral";

function statusTone(status: string): StatusTone {
  const s = status.toLowerCase();
  if (s.includes("reject")) return "rejected";
  if (s.includes("delivered") || s.includes("ready") || s.includes("grant")) return "granted";
  if (s.includes("process")) return "processing";
  return "neutral";
}

/* ---------- icons — modern Lucide set (user instruction, 2026-12-05):
   every icon on the page comes from lucide-react, one consistent
   stroke style throughout. ---------- */
function SearchIcon() {
  return <Search size={19} strokeWidth={2.4} aria-hidden="true" />;
}
function ArrowIcon() {
  return <ArrowRight size={17} strokeWidth={2.4} aria-hidden="true" />;
}
function EyeIcon({ off }: { off?: boolean }) {
  return off ? (
    <EyeOff size={20} strokeWidth={1.8} aria-hidden="true" />
  ) : (
    <Eye size={20} strokeWidth={1.8} aria-hidden="true" />
  );
}
function DocIcon() {
  return <FileText size={18} strokeWidth={1.9} aria-hidden="true" />;
}
function PassportIcon() {
  return <BookUser size={18} strokeWidth={1.9} aria-hidden="true" />;
}
function TickIcon() {
  return <Check size={13} strokeWidth={3.2} aria-hidden="true" />;
}
function ScanIcon() {
  return <ScanLine size={16} strokeWidth={2} aria-hidden="true" />;
}
function GlobeIcon() {
  return <Globe size={16} strokeWidth={2} aria-hidden="true" />;
}
function LockIcon() {
  return <Lock size={16} strokeWidth={2} aria-hidden="true" />;
}
function SunIcon() {
  return <Sun size={16} strokeWidth={2.1} aria-hidden="true" />;
}
function MoonIcon() {
  return <Moon size={16} strokeWidth={2.1} aria-hidden="true" />;
}
function Spinner({ size = 15 }: { size?: number }) {
  return <LoaderCircle className="animate-spin-slow" size={size} strokeWidth={2.6} aria-hidden="true" />;
}

/* Slot Hunter style logo mark — bright emerald rounded tile with a
   modern scan-search glyph. */
function ChakraEmblem() {
  return (
    <span className="relative flex h-11 w-11 shrink-0 items-center justify-center rounded-[16px] bg-[linear-gradient(120deg,#5cb98c,#3f9c6c)] shadow-[0_10px_26px_-6px_rgba(38,122,79,0.5),inset_0_1px_0_rgba(255,255,255,0.3),inset_0_-2px_0_rgba(0,0,0,0.25)] ring-1 ring-[rgba(84,160,116,0.3)] transition duration-300 hover:scale-105 hover:rotate-[-4deg] hover:shadow-[0_14px_32px_-6px_rgba(38,122,79,0.65)]" aria-hidden="true">
      <ScanSearch size={24} strokeWidth={2.4} color="#04120c" aria-hidden="true" />
    </span>
  );
}

type Notice = { title: string; message: string; tone: "success" | "blocked" | "error" };

export function App() {
  const queryClient = useQueryClient();

  // The form starts empty; the visitor fills it by typing or with ONE
  // click on a Recent Searches entry (saved on the site + mirrored
  // in the browser, see note above). The fetched result itself is
  // never restored — it stays live-only.
  const [appId, setAppId] = useState("");
  const [passportNo, setPassportNo] = useState("");
  const [recents, setRecents] = useState<RecentSearch[]>(() => readRecents());
  const [recentsOpen, setRecentsOpen] = useState<boolean>(() => readRecents().length > 0);
  // Site-saved recents — the durable source of truth.
  const serverRecentsQuery = useQuery({
    queryKey: ["recentSearches"],
    queryFn: () => api.listRecentSearches({ limit: 8 }),
  });
  /* Recent Searches overlay: open on load when saved entries exist
     (so they are seen without any click), re-opened by focusing /
     clicking the Application ID field or the Recent toggle, and
     closed on selection, outside click, Escape or its close
     button. It is positioned absolute, so opening/closing it never
     shifts the Passport field or the Check Status button. */
  const recentsWrapRef = useRef<HTMLDivElement | null>(null);
  const [showAppId, setShowAppId] = useState(false);
  const [showPassport, setShowPassport] = useState(false);
  const [formError, setFormError] = useState("");
  const [notice, setNotice] = useState<Notice | null>(null);
  const [theme, setTheme] = useState<ThemeMode>(() => readTheme());
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
    try {
      window.localStorage.setItem(THEME_KEY, theme);
    } catch {
      /* storage unavailable — theme still applies for this visit */
    }
  }, [theme]);
  const [resultId, setResultId] = useState<number | null>(null);
  const [checking, setChecking] = useState<null | { appId: string; passportNo: string; step: number; phase: "sequence" | "waiting" | "done" }>(null);
  const [activeCheckId, setActiveCheckId] = useState<number | null>(null);

  const timersRef = useRef<number[]>([]);
  useEffect(() => () => timersRef.current.forEach((t) => window.clearTimeout(t)), []);

  /* Recent Searches — saved on the SITE (durable) + browser mirror
     (localStorage + cookie). Saving happens synchronously when a
     check runs (so the pair is there next visit even if the portal
     blocks) and again when the live result lands, to attach the
     applicant name the portal returned. checkStatus on the server
     also saves the pair itself, so the site save happens even if
     this client call is interrupted. The entries render as a
     floating overlay dropdown anchored below the Application ID
     field (see the form below): it floats over the Passport field
     and Check Status button instead of pushing them down, and the
     form card no longer clips it (.allow-overlay). */
  const saveRecent = (a: string, p: string, name = "") => {
    // Write FIRST, synchronously, from a fresh read of storage —
    // never inside a state updater (see the persistence note above
    // readRecents). The pair is durable in the browser the moment
    // this runs, even if the check then blocks, fails, or the page
    // is closed mid-check.
    const next = mergeRecent(readRecents(), a, p, name);
    writeRecents(next);
    setRecents(next);
    // Site save — fire-and-forget with query refresh; checkStatus
    // saves the pair server-side too, this covers the name-attach
    // call and any browser-only entry being uploaded.
    void api
      .saveRecentSearch({ appId: a, passportNo: p, ...(name.trim() ? { applicantName: name.trim() } : {}) })
      .then(() => queryClient.invalidateQueries({ queryKey: ["recentSearches"] }))
      .catch(() => {
        /* Browser mirror already saved; server list will reconcile on next load. */
      });
  };
  const removeRecent = (a: string, p: string) => {
    const next = readRecents().filter((r) => !(r.appId === a && r.passportNo === p));
    writeRecents(next);
    setRecents(next);
    if (next.length === 0) setRecentsOpen(false);
    void api
      .removeRecentSearch({ appId: a, passportNo: p })
      .then(() => queryClient.invalidateQueries({ queryKey: ["recentSearches"] }))
      .catch(() => {
        /* Already removed from the browser mirror. */
      });
  };
  // On load, re-read the browser mirror once mounted, then merge
  // in the SITE list when it arrives (effect below): server entries
  // come first (newest first, server name wins), browser-only
  // entries are kept after them and uploaded to the site.
  const recentsHydratedRef = useRef(false);
  useEffect(() => {
    if (recentsHydratedRef.current) return;
    recentsHydratedRef.current = true;
    const stored = readRecents();
    if (stored.length > 0) {
      setRecents(stored);
      setRecentsOpen(true);
    }
  }, []);
  const serverRecentsSyncedRef = useRef<string>("");
  useEffect(() => {
    const data = serverRecentsQuery.data;
    if (!data) return;
    const serverList: RecentSearch[] = data.recents.map((r) => ({
      appId: r.appId.toUpperCase(),
      passportNo: r.passportNo.toUpperCase(),
      applicantName: r.applicantName || "",
    }));
    const signature = serverList.map((r) => `${r.appId}:${r.passportNo}:${r.applicantName}`).join("|");
    if (serverRecentsSyncedRef.current === signature) return;
    serverRecentsSyncedRef.current = signature;
    const browserList = readRecents();
    const merged: RecentSearch[] = [...serverList];
    const browserOnly: RecentSearch[] = [];
    for (const entry of browserList) {
      if (!merged.some((r) => r.appId === entry.appId && r.passportNo === entry.passportNo)) {
        merged.push(entry);
        browserOnly.push(entry);
      }
    }
    const capped = merged.slice(0, 8);
    writeRecents(capped);
    setRecents(capped);
    if (capped.length > 0) setRecentsOpen(true);
    // Upload any entries the site doesn't have yet (e.g. saved in
    // the browser before site-saving was enabled).
    for (const entry of browserOnly) {
      void api
        .saveRecentSearch({
          appId: entry.appId,
          passportNo: entry.passportNo,
          ...(entry.applicantName ? { applicantName: entry.applicantName } : {}),
        })
        .catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverRecentsQuery.data]);
  // Close the overlay on any pointer press outside the Application
  // ID field + panel wrapper, or on Escape — the fields underneath
  // stay exactly where they were either way.
  useEffect(() => {
    if (!recentsOpen) return;
    const onDown = (e: PointerEvent) => {
      if (recentsWrapRef.current && !recentsWrapRef.current.contains(e.target as Node)) {
        setRecentsOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setRecentsOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [recentsOpen]);
  /** One click fills BOTH boxes — the whole point of Recent Searches. */
  const fillFromRecent = (entry: RecentSearch) => {
    setAppId(entry.appId);
    setPassportNo(entry.passportNo);
    setFormError("");
    setRecentsOpen(false);
  };

  /* Premium cursor glow — a soft emerald light follows the mouse, and
     every button/link gets a ripple burst on click. Touch devices and
     reduced-motion users skip both. */
  const glowRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (window.matchMedia("(hover: none)").matches) return;
    let raf = 0;
    let x = -600, y = -600, tx = x, ty = y;
    const onMove = (e: MouseEvent) => { tx = e.clientX; ty = e.clientY; if (glowRef.current) glowRef.current.style.opacity = "1"; };
    const loop = () => {
      x += (tx - x) * 0.16; y += (ty - y) * 0.16;
      if (glowRef.current) glowRef.current.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      raf = window.requestAnimationFrame(loop);
    };
    window.addEventListener("mousemove", onMove, { passive: true });
    raf = window.requestAnimationFrame(loop);
    return () => { window.removeEventListener("mousemove", onMove); window.cancelAnimationFrame(raf); };
  }, []);

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const host = (e.target as HTMLElement).closest<HTMLElement>("button, a");
      if (!host || host.hasAttribute("disabled")) return;
      const rect = host.getBoundingClientRect();
      if (rect.width === 0) return;
      host.classList.add("ripple-host");
      const size = Math.max(rect.width, rect.height) * 2.2;
      const ink = document.createElement("span");
      ink.className = "ripple-ink";
      ink.style.width = `${size}px`; ink.style.height = `${size}px`;
      ink.style.left = `${e.clientX - rect.left - size / 2}px`;
      ink.style.top = `${e.clientY - rect.top - size / 2}px`;
      host.appendChild(ink);
      window.setTimeout(() => ink.remove(), 680);
    };
    document.addEventListener("pointerdown", onDown, { passive: true });
    return () => document.removeEventListener("pointerdown", onDown);
  }, []);

  /* When the current check started (client clock). A record only counts
     as this check's result once its updatedAt reaches this moment —
     otherwise a stale row from the previous check (still in the query
     cache while the new fetch starts) could be mistaken for the result. */
  const checkStartRef = useRef(0);

  const clearTimers = () => {
    timersRef.current.forEach((t) => window.clearTimeout(t));
    timersRef.current = [];
  };

  /* Live-only session: on every page load, wipe any working record a
     previous visit left on the site BEFORE any data is read, so a
     result from an earlier session can never reappear after a
     refresh or a page close. The list query stays disabled until
     the wipe has finished. This session's own check creates its
     record after the wipe, so it is unaffected. */
  const [sessionReady, setSessionReady] = useState(false);
  const sessionWipeRef = useRef(false);
  useEffect(() => {
    if (sessionWipeRef.current) return;
    sessionWipeRef.current = true;
    api
      .clearAllApplications({})
      .catch(() => {
        /* Even if the wipe fails, nothing from a previous session is
           rendered: the panels only ever show this session's check. */
      })
      .finally(() => setSessionReady(true));
  }, []);

  const list = useQuery({
    queryKey: ["applications"],
    queryFn: () => api.listApplications({ limit: 50 }),
    enabled: sessionReady,
    // While the automatic portal fetch is running, poll fast (every 2s)
    // so the fetched status appears the moment it lands.
    refetchInterval: (query) =>
      query.state.data?.applications.some((a) => a.fetchState === "checking") ? 2000 : false,
  });

  const applications = list.data?.applications ?? [];
  const resultApp = applications.find((a) => a.id === resultId) ?? null;
  const checkingApp = applications.find((a) => a.id === activeCheckId) ?? null;
  const checkingName = (checkingApp ? shownApplicantName(checkingApp) : "") || "—";

  /* Two pages (user instruction, 2026-12-05: "check status dile 2nd
     page khule jabe niche na"): page 1 is the check form; pressing
     Check Status OPENS PAGE 2 — the checking progress and then the
     result live there, never below the form. A Back button on page 2
     returns to the form. */
  const showResultPage = checking !== null || resultApp !== null;

  const goBackToForm = () => {
    clearTimers();
    setChecking(null);
    setActiveCheckId(null);
    setResultId(null);
    setNotice(null);
    window.scrollTo(0, 0);
  };

  // Land at the top whenever the second page opens.
  useEffect(() => {
    if (showResultPage) window.scrollTo(0, 0);
  }, [showResultPage]);

  /** Load the checking steps one at a time, at a realistic pace: each
      step runs its own loading first, and only then does the next
      step start — so the loading always sits on the step that is
      actually running, never parked on the last one. When every step
      has loaded, the panel holds on the final step until the real
      portal result lands. */
  const runStepSequence = (fromStep: number) => {
    const stepDef = CHECK_STEPS[fromStep];
    if (!stepDef) return;
    const t = window.setTimeout(() => {
      if (fromStep + 1 < CHECK_STEPS.length) {
        setChecking((prev) => (prev ? { ...prev, step: fromStep + 1 } : prev));
        runStepSequence(fromStep + 1);
      } else {
        setChecking((prev) => (prev ? { ...prev, phase: "waiting" } : prev));
      }
    }, stepDef.ms);
    timersRef.current.push(t);
  };

  const startCheckingPanel = (target: CredentialPair) => {
    clearTimers();
    setChecking({ ...target, step: 0, phase: "sequence" });
    runStepSequence(0);
  };

  // A fetch from an earlier page session is never resumed or shown:
  // the load wipe above has already removed its record, and the
  // checking/result panels only ever follow this session's own check.

  // The moment the real fetch for this check lands (done or blocked),
  // complete the steps that are still left in a quick cascade — each
  // remaining step ticks complete one after another (~320ms apart)
  // instead of the panel jumping straight to the last step — then
  // hand over to the result and give feedback in the notification
  // modal.
  useEffect(() => {
    if (!checking || checking.phase === "done") return;
    if (!checkingApp || checkingApp.id !== activeCheckId) return;
    if (checkingApp.fetchState === "checking") return;
    // Ignore a stale row left over from the previous check: only a
    // record updated at or after this check started is its result.
    if (new Date(checkingApp.updatedAt).getTime() < checkStartRef.current - 5000) return;
    clearTimers();
    const finished = checkingApp;
    // Attach the live applicant name to this pair's Recent Searches
    // entry (site + browser mirror) so the dropdown shows who it belongs to.
    if (finished.fetchState === "done") {
      saveRecent(finished.appId, finished.passportNo, shownApplicantName(finished));
    }
    const fromStep = Math.min(checking.step, CHECK_STEPS.length);
    const remaining = CHECK_STEPS.length - fromStep;
    for (let k = 1; k <= remaining; k++) {
      const t = window.setTimeout(() => {
        setChecking((prev) => (prev ? { ...prev, step: fromStep + k, phase: fromStep + k >= CHECK_STEPS.length ? "done" : prev.phase } : prev));
      }, k * 320);
      timersRef.current.push(t);
    }
    const t = window.setTimeout(() => {
      setChecking(null);
      setResultId(finished.id);
      if (finished.fetchState === "done") {
        setNotice({
          title: "Status updated",
          message: `Live from the Visa Portal & IVAC Passtrack: ${finished.visaStatus}${shownApplicantName(finished) ? ` — ${shownApplicantName(finished)}` : ""}.`,
          tone: "success",
        });
      } else {
        setNotice({
          title: "Check blocked",
          message: finished.fetchMessage || "The portal blocked this check — nothing was guessed. Try the official portal.",
          tone: "blocked",
        });
      }
    }, remaining * 320 + 750);
    timersRef.current.push(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checking, checkingApp, activeCheckId]);

  const checkMutation = useMutation({
    mutationFn: async (vars: CredentialPair) => await api.checkStatus(vars),
    onError: (err) => {
      clearTimers();
      setChecking(null);
      setActiveCheckId(null);
      setNotice({
        title: "Check failed",
        message: err instanceof Error ? err.message : "Couldn't start the check. Try again.",
        tone: "error",
      });
    },
  });


  const handleCheck = () => {
    const a = appId.trim().toUpperCase();
    const p = passportNo.trim().toUpperCase();
    if (a.length < 3) {
      setFormError("Enter your Application ID — starts with BGD.");
      return;
    }
    if (p.length < 5) {
      setFormError("Enter your Passport Number.");
      return;
    }
    setFormError("");
    setResultId(null);
    setRecentsOpen(false);
    // Save ONLY the two numbers (+ name once known) on the SITE as
    // a Recent Search (synchronously — saveRecent writes the browser
    // mirror instantly and fires the site save, and checkStatus
    // itself upserts the pair server-side), so one click fills the
    // form next visit on any device. The RESULT stays live-only:
    // it lives only in this open page, and the working record
    // behind this check is wiped on the next page load.
    saveRecent(a, p);
    // Start the real portal fetch immediately — no waiting for the
    // animation — while the steps load one by one on screen.
    checkStartRef.current = Date.now();
    setActiveCheckId(null);
    startCheckingPanel({ appId: a, passportNo: p });
    checkMutation.mutate(
      { appId: a, passportNo: p },
      {
        onSuccess: (res) => {
          setActiveCheckId(res.application.id);
          void queryClient.invalidateQueries({ queryKey: ["applications"] });
          void queryClient.invalidateQueries({ queryKey: ["recentSearches"] });
        },
      },
    );
  };


  const appIdCount = appId.trim().length;
  const appIdReady = appIdCount >= 12;
  const passportReady = passportNo.trim().length >= 5;

  const inputClass =
    "min-h-[54px] w-full rounded-full border border-[var(--border)] bg-[var(--input-bg)] py-3 pl-12 pr-12 text-[15px] font-bold uppercase tracking-[0.08em] text-[var(--text)] shadow-[var(--input-shadow),inset_0_0_0_1px_rgba(124,200,148,0.04)] transition placeholder:font-medium placeholder:normal-case placeholder:tracking-normal placeholder:text-[var(--input-placeholder)] hover:border-[var(--border-strong)] hover:bg-[var(--input-bg-hover)] focus:border-[var(--accent)] focus:bg-[var(--input-bg-focus)] focus:outline-none focus:ring-4 focus:ring-[var(--focus-ring)] focus:shadow-[var(--input-focus-shadow),inset_0_0_18px_rgba(56,176,106,0.08)]";

  const cardShadow =
    "shadow-[0_30px_70px_-24px_rgba(0,0,0,0.95)]";

  return (
    <div className="relative min-h-screen overflow-x-clip bg-[var(--bg)] font-[family-name:var(--font-sans)] text-[var(--text)]">
      <div ref={glowRef} aria-hidden="true" className="cursor-glow" />
      <div aria-hidden="true" className="page-bg pointer-events-none absolute inset-0" />
      <div aria-hidden="true" className="dot-texture pointer-events-none absolute inset-0" />
      <div aria-hidden="true" className="aurora pointer-events-none absolute inset-0" />
      <div aria-hidden="true" className="grain pointer-events-none absolute inset-0" />
      <div aria-hidden="true" style={{ backgroundColor: theme === "light" ? "#d8e4d9" : "#000000", height: "env(safe-area-inset-top)" }} />

      <main className="relative mx-auto flex w-full max-w-[880px] flex-col items-center px-3 pb-12 pt-6 sm:px-5 sm:pt-10">
        {/* ===== Page 1 — the tracker form card (Slot Hunter admin style).
            Hidden while page 2 (checking / result) is open. ===== */}
        {!showResultPage ? (
        <section aria-label="Check your visa status" className={`premium-card allow-overlay animate-rise-in w-full rounded-[24px] border border-[var(--border)] bg-[var(--surface)] ${cardShadow}`}>
          <div className="stagger px-4 pb-6 pt-5 sm:px-6 sm:pb-7">
            {/* Header (user instruction, 2026-12-05): the header shows
                ONLY the words "Indian Visa Tracker" — no subtitle, no
                portal bar, no other header text. The logo mark and the
                theme toggle / Online controls stay, as controls. */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <ChakraEmblem />
                <h1 className="font-display text-[26px] font-black leading-[1.05] tracking-[-0.02em] text-[var(--text)] sm:text-[32px]">
                  Indian <span className="text-grad-visa">Visa</span> Tracker
                </h1>
              </div>
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => setTheme((v) => (v === "dark" ? "light" : "dark"))} aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"} aria-pressed={theme === "light"} className="btn-dark ripple-host inline-flex min-h-9 items-center gap-1.5 rounded-full px-3 py-1.5 text-[13px] font-bold transition hover:-translate-y-0.5 active:scale-95">
                  {theme === "dark" ? <SunIcon /> : <MoonIcon />} {theme === "dark" ? "Light" : "Dark"}
                </button>
                <span className="inline-flex min-h-9 cursor-default items-center gap-2 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-1.5 text-[13px] font-bold text-[var(--accent-bright)] shadow-[0_0_12px_-6px_rgba(56,176,106,0.35)] transition hover:shadow-[0_0_16px_-4px_rgba(56,176,106,0.45)]">
                  <span className="animate-pulse-ring h-2 w-2 rounded-full bg-[var(--accent)]" aria-hidden="true" />
                  Online
                </span>
              </div>
            </div>

            <div className="mt-6 border-t border-[var(--border)] pt-5">
              <p className="text-[11px] font-extrabold uppercase tracking-[0.14em] text-[var(--dim)]">New check</p>
              <p className="mt-1 text-sm text-[var(--dim)]">Enter both numbers — or tap a recent search to fill them in one tap. Live status, straight from the official portal, shown only here. Numbers saved on this site.</p>
            </div>

            {/* Form — relative + z-30 so the Recent Searches overlay
                inside it paints above the later siblings (Check
                Status button, trust tiles) it floats over. */}
            <div className="relative z-30 mt-7 space-y-5">
              {/* Application ID + Recent Searches overlay dropdown */}
              <div>
                <div className="flex items-baseline justify-between gap-3">
                  <label htmlFor="app-id" className="text-[11px] font-bold uppercase tracking-[0.14em] text-[var(--dim)]">Application ID</label>
                  <span className="flex items-center gap-2.5">
                    {recents.length > 0 ? (
                      <button
                        type="button"
                        onClick={() => setRecentsOpen((v) => !v)}
                        aria-expanded={recentsOpen}
                        aria-label={recentsOpen ? "Hide recent searches" : "Show recent searches"}
                        className="btn-dark inline-flex min-h-7 items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-extrabold uppercase tracking-[0.08em] transition hover:-translate-y-0.5 active:scale-95"
                      >
                        <History size={13} strokeWidth={2.4} aria-hidden="true" />
                        Recent ({recents.length})
                      </button>
                    ) : null}
                    <span className={`text-xs font-bold tabular-nums ${appIdReady ? "text-[var(--accent)]" : "text-[var(--dim)]"}`} aria-hidden="true">
                      {appIdCount}/12
                    </span>
                  </span>
                </div>
                <div className="relative mt-2" ref={recentsWrapRef}>
                  <span className="pointer-events-none absolute left-4 top-1/2 z-10 -translate-y-1/2 text-[var(--blue)]"><DocIcon /></span>
                  <input
                    id="app-id"
                    name="appId"
                    type={showAppId ? "text" : "password"}
                    value={appId}
                    onChange={(e) => setAppId(e.target.value.toUpperCase())}
                    onFocus={() => { if (recents.length > 0) setRecentsOpen(true); }}
                    onClick={() => { if (recents.length > 0) setRecentsOpen(true); }}
                    placeholder="E.G., BGD***********"
                    autoComplete="off"
                    autoCapitalize="characters"
                    aria-describedby="app-id-hint"
                    aria-expanded={recents.length > 0 ? recentsOpen : undefined}
                    className={inputClass}
                  />
                  {/* Eye toggle INSIDE the box (user instruction,
                      2026-12-05: "eigular kotha bolchi box er vitor
                      ei jeno thake"): pinned to the right side of
                      the pill field, vertically centred via
                      .field-eye-toggle in theme.css — never below
                      the box, never in flow, so it pushes nothing
                      down, and the ripple class added on click can
                      no longer knock it out of the field. */}
                  <button type="button" aria-label={showAppId ? "Hide Application ID" : "Show Application ID"} onClick={() => setShowAppId((v) => !v)} className="btn-dark field-eye-toggle absolute right-2 top-1/2 z-10 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full transition hover:scale-110 active:scale-90">
                    <EyeIcon off={!showAppId} />
                  </button>

                  {/* Recent Searches — saved on THIS SITE (database)
                      + mirrored in the browser. FLOATING OVERLAY (fix, 2026-12-05:
                      "eiye button gulo niche chole ase kan?" — the
                      in-flow panel pushed the Passport field and the
                      Check Status button down whenever it appeared).
                      The panel is now absolutely positioned under the
                      Application ID input and floats OVER the fields
                      below it: the Passport field and Check Status
                      button keep their exact places whether the panel
                      is open or closed. The form card carries
                      .allow-overlay so its overflow no longer clips
                      the panel (the old focus-only overlay was cut
                      off that way and reported as never showing). It
                      opens on page load when entries exist, and
                      re-opens on field focus/click or the Recent
                      toggle; it closes on selection, outside click,
                      Escape or its close button. One click on an
                      entry fills BOTH boxes. */}
                  {recentsOpen && recents.length > 0 ? (
                    <div role="listbox" aria-label="Recent searches" className="animate-drop-in absolute inset-x-0 top-full z-40 mt-2 overflow-hidden rounded-[20px] border border-[var(--border-strong)] bg-[var(--surface)] shadow-[0_24px_50px_-16px_rgba(0,0,0,0.85)]">
                      <div className="flex items-center justify-between border-b border-[var(--border)] bg-[var(--surface-alt)] py-1.5 pl-4 pr-1.5">
                        <p className="text-[11px] font-extrabold uppercase tracking-[0.14em] text-[var(--dim)]">Recent searches</p>
                        <button
                          type="button"
                          aria-label="Close recent searches"
                          onClick={() => setRecentsOpen(false)}
                          className="btn-dark flex h-8 w-8 items-center justify-center rounded-full transition hover:scale-110 active:scale-90"
                        >
                          <X size={14} strokeWidth={2.6} aria-hidden="true" />
                        </button>
                      </div>
                      <ul className="max-h-[264px] overflow-y-auto">
                        {recents.map((entry) => (
                          <li key={`${entry.appId}:${entry.passportNo}`} className="group relative border-b border-[var(--border)] last:border-b-0">
                            <button
                              type="button"
                              role="option"
                              aria-selected="false"
                              aria-label={`Fill form with ${entry.appId}, passport ${entry.passportNo}${entry.applicantName ? `, ${entry.applicantName}` : ""}`}
                              onClick={() => fillFromRecent(entry)}
                              className="flex w-full items-start gap-3 px-4 py-3 pr-12 text-left transition hover:bg-[var(--hover-lift-bg)]"
                            >
                              <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--accent-soft)] text-[var(--accent-bright)] ring-1 ring-[rgba(124,200,148,0.14)]">
                                <History size={16} strokeWidth={2.2} aria-hidden="true" />
                              </span>
                              <span className="min-w-0 flex-1">
                                <span className="flex flex-wrap items-center gap-2">
                                  <span className="text-[15px] font-black tracking-[0.04em] text-[var(--text)]">{entry.appId}</span>
                                  <span className="rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-extrabold tracking-[0.06em] text-[var(--accent-bright)]">{entry.passportNo}</span>
                                </span>
                                {entry.applicantName ? (
                                  <span className="mt-1 block truncate text-[13px] font-semibold text-[var(--accent-bright)]">{entry.applicantName}</span>
                                ) : (
                                  <span className="mt-1 block text-[12px] font-medium text-[var(--dim)]">Tap to fill both boxes</span>
                                )}
                              </span>
                            </button>
                            <button
                              type="button"
                              aria-label={`Remove ${entry.appId} from recent searches`}
                              onClick={(e) => { e.stopPropagation(); removeRecent(entry.appId, entry.passportNo); }}
                              className="btn-dark absolute right-2.5 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-full transition hover:scale-110 hover:!border-[#7a2e2e] hover:!text-[var(--danger-text)] active:scale-90"
                            >
                              <X size={15} strokeWidth={2.6} aria-hidden="true" />
                            </button>
                          </li>
                        ))}
                      </ul>
                      <p className="border-t border-[var(--border)] bg-[var(--surface-alt)] px-4 py-2 text-[11px] font-medium text-[var(--dim)]">Saved on this site · one tap fills both boxes.</p>
                    </div>
                  ) : null}
                </div>
                <p id="app-id-hint" className="mt-1.5 text-xs text-[var(--dim)]">12 characters · starts with BGD · on your IVAC receipt.</p>
                <div className="mt-2 h-[4px] overflow-hidden rounded-full bg-[var(--border)]" aria-hidden="true"><div className="h-full rounded-full bg-[linear-gradient(90deg,var(--accent),var(--gold))] transition-all duration-300" style={{ width: `${Math.min(100, (appIdCount / 12) * 100)}%` }} /></div>
              </div>

              {/* Passport Number */}
              <div>
                <div className="flex items-baseline justify-between gap-3">
                  <label htmlFor="passport-no" className="text-[11px] font-bold uppercase tracking-[0.14em] text-[var(--dim)]">Passport Number</label>
                  {passportReady ? (
                    <span className="inline-flex items-center gap-1 text-xs font-bold text-[var(--accent)]"><TickIcon /> Ready</span>
                  ) : null}
                </div>
                <div className="relative mt-2">
                  <span className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-[var(--blue)]"><PassportIcon /></span>
                  <input
                    id="passport-no"
                    name="passportNo"
                    type={showPassport ? "text" : "password"}
                    value={passportNo}
                    onChange={(e) => setPassportNo(e.target.value.toUpperCase())}
                    placeholder="E.G., A*********"
                    autoComplete="off"
                    autoCapitalize="characters"
                    className={inputClass}
                  />
                  {/* Eye toggle INSIDE the box, same as the
                      Application ID field above: right side,
                      vertically centred, out of flow (.field-eye-toggle). */}
                  <button type="button" aria-label={showPassport ? "Hide Passport Number" : "Show Passport Number"} onClick={() => setShowPassport((v) => !v)} className="btn-dark field-eye-toggle absolute right-2 top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full transition hover:scale-110 active:scale-90">
                    <EyeIcon off={!showPassport} />
                  </button>
                </div>
              </div>
            </div>

            {formError ? (
              <p role="alert" className="animate-drop-in mt-4 rounded-[16px] border border-[#7a2e2e] bg-[rgba(255,80,80,0.1)] px-4 py-3 text-sm font-semibold text-[var(--danger-text)]">{formError}</p>
            ) : null}

            <button
              type="button"
              onClick={handleCheck}
              disabled={checking !== null}
              className="btn-premium ripple-host group relative mt-6 flex min-h-[58px] w-full items-center justify-center gap-2.5 overflow-hidden rounded-full bg-[linear-gradient(100deg,#6bc79b_0%,#47a574_42%,#2f8a55_78%,#d0a94e_130%)] px-5 py-3.5 text-[17px] font-black tracking-wide text-[#02120b] transition duration-300 hover:-translate-y-[2px] hover:brightness-105 active:translate-y-0 active:scale-[0.965] disabled:opacity-60 disabled:hover:translate-y-0"
            >
              <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 -left-1/3 z-[1] w-1/4 -skew-x-[20deg] bg-white/35 blur-md transition-transform duration-700 ease-out group-hover:translate-x-[560%]" />
              <span className="relative z-[1] inline-flex items-center gap-2.5 transition-transform duration-300 group-hover:scale-[1.03]">{checking ? (<><Spinner size={18} /> Checking…</>) : (<><SearchIcon /> Check Status <span className="transition-transform duration-300 group-hover:translate-x-1.5"><ArrowIcon /></span></>)}</span>
            </button>

            {/* Trust row — dark tiles like the reference */}
            <ul className="mt-4 grid grid-cols-3 gap-2.5 text-left">
              {[
                { icon: <ScanIcon />, label: "AI OCR captcha — auto-solved" },
                { icon: <GlobeIcon />, label: "Official portal, live" },
                { icon: <LockIcon />, label: "Live-only result · numbers saved on site" },
              ].map((item) => (
                <li key={item.label} className="hover-lift flex cursor-default flex-col gap-2 rounded-[16px] border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-3">
                  <span className="flex h-8 w-8 items-center justify-center rounded-full bg-[var(--accent-soft)] text-[var(--accent-bright)] shadow-[inset_0_1px_0_rgba(255,255,255,0.08)] ring-1 ring-[rgba(124,200,148,0.14)]">{item.icon}</span>
                  <span className="text-[11px] font-semibold leading-snug text-[var(--dim)]">{item.label}</span>
                </li>
              ))}
            </ul>

          </div>
        </section>
        ) : null}

        {/* ===== Page 2 — opened by Check Status: a Back bar, then the
            checking progress and the result. Nothing of page 2 ever
            appears below the form. ===== */}
        {showResultPage ? (
          <div className="animate-rise-in flex w-full items-center justify-between gap-3">
            <button
              type="button"
              onClick={goBackToForm}
              aria-label="Back to the check form"
              className="btn-dark ripple-host inline-flex min-h-10 items-center gap-2 rounded-full px-4 py-2 text-sm font-black transition hover:-translate-y-0.5 active:scale-95"
            >
              <ArrowLeft size={17} strokeWidth={2.4} aria-hidden="true" />
              Back
            </button>
            <span className="text-[11px] font-extrabold uppercase tracking-[0.14em] text-[var(--dim)]">
              {checking ? "Checking…" : "Your result"}
            </span>
          </div>
        ) : null}

        {/* ===== Checking status panel — page 2, shown only while checking ===== */}
        {checking ? (
          <section aria-label="Checking status" aria-live="polite" className={`premium-card animate-rise-in mt-4 w-full rounded-[24px] border border-[var(--border)] bg-[var(--surface)] px-5 py-6 sm:px-6 ${cardShadow}`}>
            <div className="flex items-center justify-between gap-3">
              <div>
                <h2 className="text-xl font-extrabold tracking-tight text-[var(--text)]">Checking live</h2>
                <p className="mt-0.5 text-[13px] text-[var(--dim)]">Straight from both official portals — nothing cached.</p>
              </div>
              <span className="shrink-0 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-1 text-xs font-extrabold tabular-nums text-[var(--accent-bright)]">
                Step {Math.min(checking.step + 1, CHECK_STEPS.length)} of {CHECK_STEPS.length}
              </span>
            </div>

            <dl className="mt-4 grid grid-cols-1 gap-3 rounded-[16px] border border-[var(--border)] bg-[var(--surface-alt)] px-4 py-4 text-sm min-[480px]:grid-cols-3">
              <div>
                <dt className="text-[11px] font-extrabold uppercase tracking-[0.1em] text-[var(--dim)]">Application ID</dt>
                <dd className="mt-1 font-bold tracking-wide">{checking.appId}</dd>
              </div>
              <div>
                <dt className="text-[11px] font-extrabold uppercase tracking-[0.1em] text-[var(--dim)]">Passport No</dt>
                <dd className="mt-1 font-bold tracking-wide">{checking.passportNo}</dd>
              </div>
              <div>
                <dt className="text-[11px] font-extrabold uppercase tracking-[0.1em] text-[var(--dim)]">Applicant Name</dt>
                <dd className="mt-1 font-bold">{checkingName}</dd>
              </div>
            </dl>

            <div className="mt-5 h-2 overflow-hidden rounded-full bg-[var(--border)]" aria-hidden="true">
              <div
                className="h-full rounded-full bg-[linear-gradient(90deg,var(--blue),var(--accent))] transition-all duration-500"
                style={{ width: `${(Math.min(checking.step, CHECK_STEPS.length) / CHECK_STEPS.length) * 100}%` }}
              />
            </div>

            <ol className="relative mt-5">
              {CHECK_STEPS.map((stepDef, i) => {
                const state = checking.step > i ? "done" : checking.step === i ? "active" : "todo";
                const waiting = state === "active" && checking.phase === "waiting";
                const last = i === CHECK_STEPS.length - 1;
                return (
                  <li key={stepDef.label} className="relative flex gap-3.5 pb-5 last:pb-0">
                    {!last ? (
                      <span aria-hidden="true" className={`absolute left-[15px] top-9 h-[calc(100%-30px)] w-[2.5px] rounded-full ${state === "done" ? "bg-[var(--accent)]" : "bg-[var(--border)]"}`} />
                    ) : null}
                    <span className={`relative z-10 flex h-8 w-8 shrink-0 items-center justify-center rounded-full ${state === "done" ? "bg-[var(--accent)] text-white shadow-[0_6px_14px_-4px_rgba(23,138,80,0.6)]" : state === "active" ? "animate-node-pulse border-[2.5px] border-[var(--blue)] bg-[var(--surface)] text-[var(--blue)]" : "border-2 border-[var(--border)] bg-[var(--surface)] text-[var(--dim)]"}`}>
                      {state === "done" ? <TickIcon /> : state === "active" ? <Spinner size={14} /> : <span className="text-xs font-extrabold">{i + 1}</span>}
                    </span>
                    <div className={`min-w-0 flex-1 rounded-[16px] px-3.5 py-2.5 ${state === "active" ? "step-shimmer bg-[var(--blue-soft)]" : ""}`}>
                      <div className={`flex items-center gap-2 text-[15px] ${state === "todo" ? "text-[var(--dim)]" : state === "active" ? "font-bold text-[var(--blue)]" : "font-medium text-[var(--text)]"}`}>
                        <span className="min-w-0 flex-1">{stepDef.label}</span>
                        <span className="shrink-0 text-xs font-extrabold">
                          {state === "done" ? (
                            <span className="text-[var(--accent)]">Done</span>
                          ) : waiting ? (
                            <span className="text-[var(--blue)]">Waiting…</span>
                          ) : state === "active" ? (
                            <span className="text-[var(--blue)]">Working…</span>
                          ) : null}
                        </span>
                      </div>
                      {state === "active" ? (
                        <p className="mt-1 text-[13px] leading-snug text-[var(--dim)]">{stepDef.detail}</p>
                      ) : null}
                      {state === "active" ? (
                        <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-[var(--surface)]" aria-hidden="true">
                          {waiting ? (
                            <div className="animate-indeterminate h-full w-1/3 rounded-full bg-[var(--blue)]" />
                          ) : (
                            <div
                              key={checking.step}
                              className="animate-step-fill h-full rounded-full bg-[var(--blue)]"
                              style={{ animationDuration: `${stepDef.ms}ms` }}
                            />
                          )}
                        </div>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ol>
            {checking.phase === "waiting" ? (
              <p className="mt-4 rounded-[16px] bg-[var(--surface-alt)] px-4 py-3 text-center text-sm text-[var(--dim)]">Almost there — the portal is slow to answer. Keep this page open; your result lands the moment it replies.</p>
            ) : null}
            {checking.step >= CHECK_STEPS.length ? (
              <p className="mt-5 rounded-[16px] bg-[var(--accent-soft)] px-4 py-3 text-center text-sm font-bold text-[var(--accent)]">All steps done — result ready.</p>
            ) : null}
          </section>
        ) : resultApp ? (
          /* ===== Result — appears only after a check completes ===== */
          <section aria-label="Visa status result" aria-live="polite" className={`premium-card animate-rise-in mt-4 w-full overflow-hidden rounded-[24px] border border-[var(--border)] bg-[var(--surface)] ${cardShadow}`}>
            {/* Identity strip — our own compact header for the result
                page (structure follows the reference result: two
                stacked cards + save button below). The big status
                itself lives in the Visa Portal Status card, exactly
                like the reference — this strip only carries the two
                numbers, the checked time and the status pill. */}
            <div className="border-b border-[var(--border)] bg-[var(--surface-alt)] px-5 pb-4 pt-5 sm:px-6">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-[11px] font-extrabold uppercase tracking-[0.14em] text-[var(--dim)]">Checked {formatDate(resultApp.updatedAt)} · {formatTime(resultApp.updatedAt)}</p>
                <span className={`inline-flex rounded-full px-2.5 py-1 text-[12px] font-extrabold ${statusTone(resultApp.visaStatus) === "granted" ? "bg-[var(--gold-soft)] text-[var(--gold-text)] ring-1 ring-[var(--gold-border)] shadow-[0_0_16px_-6px_rgba(208,169,78,0.5)]" : statusTone(resultApp.visaStatus) === "rejected" ? "bg-[rgba(255,80,80,0.15)] text-[var(--danger-text)] ring-1 ring-[#7a2e2e]" : statusTone(resultApp.visaStatus) === "processing" ? "bg-[rgba(232,179,61,0.15)] text-[var(--gold-text)] ring-1 ring-[#6b5518]" : "bg-[var(--surface-raised)] text-[var(--text)] ring-1 ring-[var(--border)]"}`}>{resultApp.visaStatus}</span>
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-2 rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-[12px] font-bold text-[var(--dim)]">
                  Application ID <span className="font-black tracking-[0.06em] text-[var(--text)]">{resultApp.appId}</span>
                </span>
                <span className="inline-flex items-center gap-2 rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-[12px] font-bold text-[var(--dim)]">
                  Passport <span className="font-black tracking-[0.06em] text-[var(--text)]">{resultApp.passportNo}</span>
                </span>
              </div>
            </div>

            <div className="px-5 py-5 sm:px-6">
              {/* Visa Portal Status + IVAC Delivery Tracker — the
                  result page's two cards, in the same information
                  order the user asked for from the reference result
                  (portal status card first, then the delivery
                  tracker card with Delivery / Applicant Name lines,
                  delivery progress and the 4-step table), rendered
                  entirely in this site's own dark emerald + gold,
                  rounded, Fraunces design so it does not read as a
                  copy. All values are the LIVE ones this check
                  fetched: visa status from the Visa Status Enquiry,
                  name + delivery + steps from IVAC Passtrack. */}
              {resultApp.fetchState === "done" ? (
                <>
                  {/* Card 1 — Visa Portal Status. Same job as the
                      reference card (the portal's status message,
                      presented on its own), but in THIS site's own
                      design: dark emerald glass, a gold-ringed icon
                      medallion, a Fraunces heading and the status
                      itself set large in display type — not the
                      reference's pale-green box or its wording
                      layout. */}
                  <div className="relative overflow-hidden rounded-[24px] border border-[var(--accent-border)] bg-[linear-gradient(180deg,var(--accent-soft),var(--surface-alt))] px-5 py-6 text-center shadow-[inset_0_1px_0_rgba(255,255,255,0.05)] sm:px-8">
                    <span aria-hidden="true" className="absolute inset-x-0 top-0 h-[3px] bg-[linear-gradient(90deg,transparent,var(--accent)_25%,var(--gold)_55%,var(--accent)_80%,transparent)]" />
                    <span className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-[var(--surface)] text-[var(--accent-bright)] ring-2 ring-[var(--gold-border)] shadow-[0_10px_24px_-8px_rgba(0,0,0,0.6)]">
                      <Printer size={24} strokeWidth={2.1} aria-hidden="true" />
                    </span>
                    <h3 className="font-display mt-3 text-[22px] font-black tracking-[-0.01em] text-[var(--text)]">
                      Visa Portal <span className="text-grad-visa">Status</span>
                    </h3>
                    <p className={`font-display mt-3 text-[30px] font-black leading-[1.08] tracking-[-0.02em] sm:text-[34px] ${statusTone(resultApp.visaStatus) === "granted" ? "text-grad-visa" : "text-[var(--text)]"}`}>
                      {resultApp.visaStatus}
                    </p>
                    <p className="mx-auto mt-3 max-w-[52ch] text-[15px] leading-relaxed text-[var(--dim)]">
                      {(() => {
                        const s = cleanStatusSentence(resultApp.visaStatus || "Pending");
                        return (
                          <>
                            {s.prefix}
                            <strong className="font-black text-[var(--accent-bright)]">{s.status}</strong>.
                            {/print|grant/i.test(resultApp.visaStatus)
                              ? " Once printed, collect it from the office where you applied — next working day."
                              : ""}
                          </>
                        );
                      })()}
                    </p>
                  </div>

                  {/* Card 2 — IVAC DHAKA (JFP) Delivery Tracker.
                      Same information order as the reference result
                      (Delivery line, Applicant Name line, progress,
                      steps table) because that is the order Passtrack
                      itself presents it — but rendered in this
                      site's own dark emerald + gold, rounded,
                      Fraunces style, with the name carried on a gold
                      tile that is ours, not the reference's blue
                      labels and pale table. */}
                  <div className="mt-4 rounded-[24px] border border-[var(--border)] bg-[var(--surface-alt)] px-4 py-5 sm:px-5">
                    <h3 className="flex items-center gap-3 text-[var(--text)]">
                      <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[var(--accent-soft)] text-[var(--accent-bright)] ring-1 ring-[var(--accent-border)]">
                        <Truck size={21} strokeWidth={2.2} aria-hidden="true" />
                      </span>
                      <span className="font-display text-[20px] font-black leading-tight tracking-[-0.01em]">
                        IVAC DHAKA (JFP) <span className="text-grad-visa">Delivery Tracker</span>
                      </span>
                    </h3>
                    <div className="mt-4 space-y-2.5">
                      <p className="flex flex-wrap items-baseline gap-x-2 text-[15px]">
                        <span className="text-[11px] font-extrabold uppercase tracking-[0.12em] text-[var(--accent-bright)]">Delivery</span>
                        <span className="font-black text-[var(--text)]">{shownDelivery(resultApp)}</span>
                      </p>
                      <p className="flex flex-wrap items-baseline gap-x-2 rounded-[16px] border border-[var(--gold-border)] bg-[var(--gold-soft)] px-3.5 py-2.5 text-[15px]">
                        <span className="text-[11px] font-extrabold uppercase tracking-[0.12em] text-[var(--gold-text)]">Applicant Name</span>
                        <span className="font-black tracking-[0.02em] text-[var(--text)]">{shownApplicantName(resultApp) || "Not shown by Passtrack"}</span>
                      </p>
                    </div>
                    {resultApp.lastStepInfo ? (
                      <p className="mt-1 text-[13px] font-medium text-[var(--dim)]">{resultApp.lastStepInfo}</p>
                    ) : null}

                    {(() => {
                      const delivery = deliverySteps(resultApp);
                      return (
                        <>
                          <div className="mt-4 rounded-[16px] border border-[var(--border)] bg-[var(--surface)] px-4 py-3.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <p className="text-[11px] font-extrabold uppercase tracking-[0.12em] text-[var(--dim)]">Delivery progress</p>
                              <p className="text-[13px] font-semibold text-[var(--dim)]">{delivery.completed} of 4 done</p>
                              <span className="relative inline-flex h-11 w-11 items-center justify-center" aria-hidden="true"><svg viewBox="0 0 36 36" className="h-11 w-11 -rotate-90"><circle cx="18" cy="18" r="15.5" fill="none" stroke="var(--border)" strokeWidth="3.5"/><circle cx="18" cy="18" r="15.5" fill="none" stroke="var(--gold)" strokeWidth="3.5" strokeLinecap="round" strokeDasharray={`${delivery.percent} 100`} pathLength="100"/></svg><span className="absolute text-[10px] font-black text-[var(--gold-text)]">{delivery.percent}%</span></span>
                            </div>
                            {/* Stepper nodes — done ticks, next step in progress */}
                            <div className="mt-4 flex items-start" aria-hidden="true">
                              {delivery.steps.map((step, i) => {
                                const isNext = i === delivery.completed && delivery.completed < 4;
                                return (
                                  <div key={step.label} className={`flex items-start ${i < 3 ? "flex-1" : ""}`}>
                                    <div className="flex flex-col items-center">
                                      <span className={`flex h-8 w-8 items-center justify-center rounded-full text-[13px] font-black ${step.done ? "bg-[var(--accent)] text-[#02120b]" : isNext ? "animate-node-pulse border-2 border-[var(--gold)] bg-[var(--surface)] text-[var(--gold-text)]" : "border-2 border-[var(--border-strong)] bg-[var(--surface)] text-[var(--dim)]"}`}>
                                        {step.done ? <TickIcon /> : i + 1}
                                      </span>
                                      <span className="mt-1.5 whitespace-nowrap text-[11px] font-bold text-[var(--dim)]">Step {i + 1}</span>
                                      {isNext ? (
                                        <span className="mt-1 rounded-full bg-[rgba(196,155,69,0.14)] px-1.5 py-0.5 text-[9px] font-black uppercase tracking-wide text-[var(--gold-text)] ring-1 ring-[#5c4a1c]">In progress</span>
                                      ) : null}
                                    </div>
                                    {i < 3 ? (
                                      <span className={`mx-1.5 mt-4 h-[3px] flex-1 ${i < delivery.completed - 0 && delivery.steps[i + 1]?.done ? "bg-[var(--accent)]" : i < delivery.completed ? "bg-[linear-gradient(90deg,var(--accent),var(--gold))]" : "bg-[var(--border)]"}`} />
                                    ) : null}
                                  </div>
                                );
                              })}
                            </div>
                            <div className="mt-3 h-2 overflow-hidden rounded-full bg-[var(--border)]">
                              <div className="h-full rounded-full bg-[linear-gradient(90deg,#5cb98c,#3f9c6c_60%,#d0a94e)] transition-all duration-700" style={{ width: `${delivery.percent}%` }} />
                            </div>
                          </div>

                          {/* Steps table */}
                          <div className="mt-3 overflow-hidden rounded-[16px] border border-[var(--border)]">
                            <table className="w-full text-left text-[13px] sm:text-sm">
                              <thead>
                                <tr className="bg-[var(--surface-raised)] text-[11px] font-extrabold uppercase tracking-[0.1em] text-[var(--dim)]">
                                  <th scope="col" className="px-3.5 py-2.5">Steps</th>
                                  <th scope="col" className="px-3.5 py-2.5">Process</th>
                                  <th scope="col" className="px-3.5 py-2.5 text-right">Status</th>
                                </tr>
                              </thead>
                              <tbody>
                                {delivery.steps.map((step, i) => (
                                  <tr key={step.label} className={`border-t border-[var(--border)] ${step.done ? "bg-[rgba(56,176,106,0.06)]" : i === delivery.completed && delivery.completed < 4 ? "bg-[rgba(208,169,78,0.05)]" : "bg-[var(--surface)]"}`}>
                                    <td className="whitespace-nowrap px-3.5 py-3 font-bold text-[var(--text)]">Step {i + 1}</td>
                                    <td className="px-3.5 py-3 text-[var(--text)]">
                                      {step.label}
                                      {step.done && step.date ? (
                                        <span className="block text-xs font-medium text-[var(--dim)]">{formatDate(step.date)}</span>
                                      ) : null}
                                    </td>
                                    <td className="px-3.5 py-3 text-right">
                                      {step.done ? (
                                        <span className="inline-flex rounded-full bg-[rgba(56,176,106,0.14)] px-2.5 py-1 text-[11px] font-black tracking-wide text-[var(--accent-bright)] ring-1 ring-[var(--accent-border)]">DONE</span>
                                      ) : i === delivery.completed && delivery.completed < 4 ? (
                                        <span className="inline-flex whitespace-nowrap rounded-full bg-[rgba(208,169,78,0.14)] px-2.5 py-1 text-[11px] font-black tracking-wide text-[var(--gold-text)] ring-1 ring-[var(--gold-border)]">IN PROGRESS</span>
                                      ) : (
                                        <span className="inline-flex rounded-full bg-[var(--surface-raised)] px-2.5 py-1 text-[11px] font-black text-[var(--dim)] ring-1 ring-[var(--border)]">–</span>
                                      )}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </>
                      );
                    })()}
                  </div>
                </>
              ) : null}

              {liveDetails(resultApp).length > 0 ? (
                <div className="mt-5">
                  <h3 className="text-[11px] font-extrabold uppercase tracking-[0.14em] text-[var(--dim)]">Application details</h3>
                  <dl className="mt-3 grid grid-cols-2 gap-2.5 text-sm sm:grid-cols-3">
                    {liveDetails(resultApp).map((cell) => (
                      <div key={cell.label} className="hover-lift cursor-default rounded-[16px] border border-[var(--border)] bg-[var(--input-bg)] px-3.5 py-3.5">
                        <dd className="text-[15px] font-black leading-tight text-[var(--text)]">{cell.value}</dd>
                        <dt className="mt-2 text-[10px] font-bold uppercase tracking-[0.14em] text-[var(--dim)]">{cell.label}</dt>
                      </div>
                    ))}
                  </dl>
                </div>
              ) : null}

              {resultApp.fetchState === "blocked" ? (
                <div role="alert" className="mt-5 rounded-[16px] border border-[#6b5518] bg-[rgba(232,179,61,0.1)] px-4 py-3.5 text-sm text-[var(--gold-text)]">
                  <p className="font-bold text-[var(--text)]">Check blocked — nothing guessed.</p>
                  <p className="mt-1">{resultApp.fetchMessage}</p>
                </div>
              ) : resultApp.fetchState === "done" && resultApp.fetchMessage ? (
                <p className="mt-5 flex items-center gap-2 rounded-[16px] border border-[var(--accent-border)] bg-[var(--accent-soft)] px-4 py-3 text-sm font-semibold text-[var(--accent-bright)]">
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] text-[#02120a]"><TickIcon /></span>
                  {resultApp.fetchMessage}
                </p>
              ) : null}

              {/* Save status image — the result page's closing
                  action, full-width under the two cards like the
                  reference, but in this site's own premium mint →
                  emerald → gold gradient (never the reference's
                  flat green). Downloads a PNG card of this result
                  drawn in the same own style. */}
              <button
                type="button"
                onClick={() => saveStatusImage(resultApp, theme)}
                className="btn-premium ripple-host group relative mt-5 flex min-h-[56px] w-full items-center justify-center gap-2.5 overflow-hidden rounded-full bg-[linear-gradient(100deg,#6bc79b_0%,#47a574_42%,#2f8a55_78%,#d0a94e_130%)] px-5 py-3.5 text-[16px] font-black tracking-wide text-[#02120b] transition duration-300 hover:-translate-y-[2px] hover:brightness-105 active:translate-y-0 active:scale-[0.97]"
              >
                <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 -left-1/3 z-[1] w-1/4 -skew-x-[20deg] bg-white/35 blur-md transition-transform duration-700 ease-out group-hover:translate-x-[560%]" />
                <span className="relative z-[1] inline-flex items-center gap-2.5">
                  <ImageDown size={20} strokeWidth={2.3} aria-hidden="true" />
                  Save Status Image
                </span>
              </button>
              <p className="mt-2 text-center text-xs text-[var(--dim)]">PNG report of this result — numbers masked.</p>
            </div>
          </section>
        ) : null}

      </main>

      {/* ===== Notification modal ===== */}
      {notice ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label={notice.title}>
          <button type="button" aria-label="Dismiss notification" onClick={() => setNotice(null)} className="modal-backdrop animate-fade-in absolute inset-0 h-full w-full cursor-default backdrop-blur-[4px]" />
          <div className="animate-pop-in premium-card relative w-full max-w-sm overflow-hidden rounded-[24px] border border-[var(--border)] bg-[var(--surface)] px-6 pb-6 pt-8 text-center shadow-[var(--modal-shadow)]">
            <div aria-hidden="true" className="absolute inset-x-0 top-0 h-[3px] bg-[linear-gradient(90deg,#2a8a55,#7cc894,#2a8a55)]" />
            <span className={`mx-auto flex h-16 w-16 items-center justify-center rounded-full ${notice.tone === "success" ? "bg-[var(--accent-soft)] text-[var(--accent-bright)] ring-1 ring-[var(--accent-border)]" : notice.tone === "blocked" ? "bg-[rgba(232,179,61,0.12)] text-[var(--gold-text)] ring-1 ring-[#6b5518]" : "bg-[rgba(255,80,80,0.12)] text-[var(--danger-text)] ring-1 ring-[#7a2e2e]"}`}>
              {notice.tone === "success" ? (
                <Check size={28} strokeWidth={2.6} aria-hidden="true" />
              ) : (
                <CircleAlert size={28} strokeWidth={2.4} aria-hidden="true" />
              )}
            </span>
            <h2 className="mt-4 text-xl font-extrabold tracking-tight">{notice.title}</h2>
            <p className="mt-1.5 text-sm leading-relaxed text-[var(--dim)]">{notice.message}</p>
            <button
              type="button"
              onClick={() => setNotice(null)}
              className="btn-dark ripple-host mt-6 min-h-12 w-full rounded-full px-5 py-3 text-[15px] font-black transition hover:-translate-y-0.5 active:scale-[0.96]"
            >
              OK
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
