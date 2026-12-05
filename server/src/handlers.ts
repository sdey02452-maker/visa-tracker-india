/** Port of the original 7 Muse actions (server/src/actions.ts) to
 *  plain functions over Postgres. Behaviour is kept exactly:
 *  - checkStatus upserts the pair into recent_searches (max 8),
 *    wipes every OTHER applications row, then starts the live fetch.
 *  - clearAllApplications deletes ONLY applications — recents stay.
 *  - savePortalResult replaces every display field from THIS fetch
 *    alone; a field the live pages did not show is stored blank.
 *    Never invents a status, name or delivery value.
 *  - A fetch left in "checking" past the 20-minute timeout is
 *    reported as blocked when read. */
import { and, desc, eq } from "drizzle-orm";
import type { Db } from "./db.js";
import * as schema from "./schema.js";
import type { Application, PortalResult, RecentSearch } from "./types.js";
import { triggerWorker } from "./trigger.js";

const FETCH_TIMEOUT_MS = 20 * 60 * 1000;
const BLOCKED_TIMEOUT_MESSAGE =
  "Check timed out — the portal may have blocked it. Try the official portal.";

type AppRow = typeof schema.applications.$inferSelect;
type RecentRow = typeof schema.recentSearches.$inferSelect;

function toShape(row: AppRow): Application {
  let fetchState = row.fetchState;
  let fetchMessage = row.fetchMessage;
  if (
    fetchState === "checking" &&
    row.fetchStartedAt &&
    Date.now() - row.fetchStartedAt.getTime() > FETCH_TIMEOUT_MS
  ) {
    fetchState = "blocked";
    fetchMessage = BLOCKED_TIMEOUT_MESSAGE;
  }
  const steps = [row.step1At, row.step2At, row.step3At, row.step4At];
  const completedSteps = steps.filter((s) => s != null).length;
  return {
    id: row.id,
    appId: row.appId,
    passportNo: row.passportNo,
    applicantName: row.applicantName,
    visaStatus: row.visaStatus,
    visaType: row.visaType,
    entries: row.entries,
    validity: row.validity,
    journeyDate: row.journeyDate,
    placesToVisit: row.placesToVisit,
    ivacDelivery: row.ivacDelivery,
    lastStepInfo: row.lastStepInfo,
    step1At: row.step1At ? row.step1At.toISOString() : null,
    step2At: row.step2At ? row.step2At.toISOString() : null,
    step3At: row.step3At ? row.step3At.toISOString() : null,
    step4At: row.step4At ? row.step4At.toISOString() : null,
    completedSteps,
    fetchState,
    fetchMessage,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toRecentShape(row: RecentRow): RecentSearch {
  return {
    id: row.id,
    appId: row.appId,
    passportNo: row.passportNo,
    applicantName: row.applicantName,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function parseStepDate(value?: string): Date | null {
  if (!value || !value.trim()) return null;
  const d = new Date(value.trim());
  return Number.isNaN(d.getTime()) ? null : d;
}

export async function upsertRecentSearch(
  db: Db,
  appIdRaw: string,
  passportNoRaw: string,
  applicantNameRaw = "",
): Promise<RecentRow> {
  const appId = appIdRaw.toUpperCase().trim();
  const passportNo = passportNoRaw.toUpperCase().trim();
  const applicantName = applicantNameRaw.trim();
  const now = new Date();
  const existing = await db
    .select()
    .from(schema.recentSearches)
    .where(
      and(
        eq(schema.recentSearches.appId, appId),
        eq(schema.recentSearches.passportNo, passportNo),
      ),
    )
    .limit(1);
  const found = existing[0];
  let row: RecentRow;
  if (found) {
    const updated = await db
      .update(schema.recentSearches)
      .set({ applicantName: applicantName || found.applicantName, updatedAt: now })
      .where(eq(schema.recentSearches.id, found.id))
      .returning();
    row = updated[0] ?? found;
  } else {
    const inserted = await db
      .insert(schema.recentSearches)
      .values({ appId, passportNo, applicantName, createdAt: now, updatedAt: now })
      .returning();
    const r = inserted[0];
    if (!r) throw new Error("Failed to save recent search");
    row = r;
  }
  const all = await db
    .select()
    .from(schema.recentSearches)
    .orderBy(desc(schema.recentSearches.updatedAt));
  if (all.length > 8) {
    for (const extra of all.slice(8)) {
      await db
        .delete(schema.recentSearches)
        .where(eq(schema.recentSearches.id, extra.id));
    }
  }
  return row;
}

export async function listApplications(
  db: Db,
  limit = 50,
): Promise<Application[]> {
  const rows = await db
    .select()
    .from(schema.applications)
    .orderBy(desc(schema.applications.updatedAt))
    .limit(limit);
  return rows.map(toShape);
}

/** Starts the live fetch for a record: clears every live field back
 *  to blank, marks it "checking", and hands the real browsing work
 *  to the headless-browser worker (worker/src). The worker fetches
 *  BOTH official sources on every check — Visa Status Enquiry for
 *  the visa status, Passtrack for the applicant name + IVAC delivery
 *  — and posts the result back to savePortalResult. If no worker is
 *  configured, or the worker cannot be reached, the record is marked
 *  blocked immediately instead of hanging in "checking" — a status
 *  is never invented. */
async function startPortalFetch(
  db: Db,
  row: AppRow,
  callbackBaseUrl: string,
): Promise<AppRow> {
  const now = new Date();
  const marked = await db
    .update(schema.applications)
    .set({
      applicantName: "",
      visaStatus: "Pending",
      visaType: "",
      entries: "",
      validity: "",
      journeyDate: "",
      placesToVisit: "",
      ivacDelivery: "-",
      lastStepInfo: "",
      step1At: null,
      step2At: null,
      step3At: null,
      step4At: null,
      fetchState: "checking",
      fetchMessage: "",
      fetchStartedAt: now,
      updatedAt: now,
    })
    .where(eq(schema.applications.id, row.id))
    .returning();
  const markedRow = marked[0] ?? row;

  const triggered = await triggerWorker({
    appId: row.appId,
    passportNo: row.passportNo,
    recordId: row.id,
    callbackUrl: `${callbackBaseUrl}/api/save-portal-result`,
  });
  if (!triggered.ok) {
    const failed = await db
      .update(schema.applications)
      .set({
        fetchState: "blocked",
        fetchMessage: triggered.reason,
        fetchStartedAt: null,
      })
      .where(eq(schema.applications.id, row.id))
      .returning();
    return failed[0] ?? markedRow;
  }
  return markedRow;
}

export async function checkStatus(
  db: Db,
  appIdRaw: string,
  passportNoRaw: string,
  callbackBaseUrl: string,
): Promise<{ application: Application; isNew: boolean }> {
  const appId = appIdRaw.toUpperCase().trim();
  const passportNo = passportNoRaw.toUpperCase().trim();
  const now = new Date();

  await upsertRecentSearch(db, appId, passportNo);

  const existing = await db
    .select()
    .from(schema.applications)
    .where(
      and(
        eq(schema.applications.appId, appId),
        eq(schema.applications.passportNo, passportNo),
      ),
    )
    .limit(1);

  const allRows = await db.select().from(schema.applications);
  const keepId = existing[0]?.id;
  for (const r of allRows) {
    if (r.id !== keepId) {
      await db.delete(schema.applications).where(eq(schema.applications.id, r.id));
    }
  }

  const found = existing[0];
  if (found) {
    if (found.fetchState === "checking") {
      return { application: toShape(found), isNew: false };
    }
    const fetching = await startPortalFetch(db, found, callbackBaseUrl);
    return { application: toShape(fetching), isNew: false };
  }

  const inserted = await db
    .insert(schema.applications)
    .values({
      appId,
      passportNo,
      applicantName: "",
      visaStatus: "Pending",
      visaType: "",
      entries: "",
      validity: "",
      journeyDate: "",
      placesToVisit: "",
      ivacDelivery: "-",
      lastStepInfo: "",
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  const row = inserted[0];
  if (!row) throw new Error("Failed to save application");
  const fetching = await startPortalFetch(db, row, callbackBaseUrl);
  return { application: toShape(fetching), isNew: true };
}

export async function savePortalResult(
  db: Db,
  args: PortalResult,
): Promise<Application> {
  const now = new Date();
  const existingRows = await db
    .select()
    .from(schema.applications)
    .where(eq(schema.applications.id, args.id))
    .limit(1);
  const existing = existingRows[0];
  if (!existing) throw new Error("Application not found");

  if (!args.ok || !args.visaStatus) {
    const blocked = await db
      .update(schema.applications)
      .set({
        fetchState: "blocked",
        fetchMessage:
          args.message ||
          "The portal blocked this check. Try the official portal.",
        fetchStartedAt: null,
      })
      .where(eq(schema.applications.id, args.id))
      .returning();
    const row = blocked[0];
    if (!row) throw new Error("Application not found");
    return toShape(row);
  }

  const explicitDates = [
    parseStepDate(args.step1Date),
    parseStepDate(args.step2Date),
    parseStepDate(args.step3Date),
    parseStepDate(args.step4Date),
  ];
  let completed = args.completedSteps;
  if (completed == null) {
    completed = explicitDates.filter((d) => d != null).length;
  }
  const stepDates = explicitDates.map((d, i) => {
    if (i < completed) return d ?? now;
    return null;
  });

  const updated = await db
    .update(schema.applications)
    .set({
      visaStatus: args.visaStatus,
      applicantName: args.applicantName ?? "",
      visaType: args.visaType ?? "",
      entries: args.entries ?? "",
      validity: args.validity ?? "",
      journeyDate: args.journeyDate ?? "",
      placesToVisit: args.placesToVisit ?? "",
      ivacDelivery: args.ivacDelivery?.trim() ? args.ivacDelivery : "-",
      lastStepInfo: args.lastStepInfo ?? "",
      step1At: stepDates[0] ?? null,
      step2At: stepDates[1] ?? null,
      step3At: stepDates[2] ?? null,
      step4At: stepDates[3] ?? null,
      fetchState: "done",
      fetchMessage: args.message || "Live from the Visa Portal & IVAC Passtrack.",
      fetchStartedAt: null,
      updatedAt: now,
    })
    .where(eq(schema.applications.id, args.id))
    .returning();
  const row = updated[0];
  if (!row) throw new Error("Application not found");
  if (args.applicantName?.trim()) {
    await upsertRecentSearch(db, row.appId, row.passportNo, args.applicantName);
  }
  return toShape(row);
}

export async function listRecentSearches(
  db: Db,
  limit = 8,
): Promise<RecentSearch[]> {
  const rows = await db
    .select()
    .from(schema.recentSearches)
    .orderBy(desc(schema.recentSearches.updatedAt))
    .limit(limit);
  return rows.map(toRecentShape);
}

export async function saveRecentSearch(
  db: Db,
  appId: string,
  passportNo: string,
  applicantName = "",
): Promise<{ recent: RecentSearch; recents: RecentSearch[] }> {
  const row = await upsertRecentSearch(db, appId, passportNo, applicantName);
  const recents = await listRecentSearches(db, 8);
  return { recent: toRecentShape(row), recents };
}

export async function removeRecentSearch(
  db: Db,
  appIdRaw: string,
  passportNoRaw: string,
): Promise<void> {
  const appId = appIdRaw.toUpperCase().trim();
  const passportNo = passportNoRaw.toUpperCase().trim();
  await db
    .delete(schema.recentSearches)
    .where(
      and(
        eq(schema.recentSearches.appId, appId),
        eq(schema.recentSearches.passportNo, passportNo),
      ),
    );
}

/** Deletes every visa application RESULT record. Recent Searches are
 *  NOT deleted by this action. */
export async function clearAllApplications(db: Db): Promise<void> {
  await db.delete(schema.applications);
}
