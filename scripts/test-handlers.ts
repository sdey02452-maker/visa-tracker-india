/** Handler smoke test against a REAL Postgres engine.
 *  Run: npm run test:handlers
 *  - With DATABASE_URL set: tests against that database.
 *  - Without it: tests against PGlite (real Postgres 16, WASM,
 *    in-memory) — no server needed.
 *  Dev-only, no portals contacted — FETCH_WORKER_URL must be unset
 *  so checkStatus blocks cleanly. Uses SYNTHETIC data only — no
 *  real Application IDs or passports. Verifies the ported behaviour:
 *  recents upsert + cap, checkStatus blocks with no worker,
 *  savePortalResult fills live fields, clearAllApplications deletes
 *  ONLY applications. */
import { drizzle as drizzlePg, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { drizzle as drizzlePglite, type PgliteDatabase } from "drizzle-orm/pglite";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import * as schema from "../server/src/schema.js";
import {
  checkStatus,
  clearAllApplications,
  listApplications,
  listRecentSearches,
  removeRecentSearch,
  savePortalResult,
  saveRecentSearch,
} from "../server/src/handlers.js";

if (process.env.FETCH_WORKER_URL) {
  // eslint-disable-next-line no-console
  console.log("SKIP: unset FETCH_WORKER_URL for this test (it must block with no worker configured).");
  process.exit(0);
}
type Db = NodePgDatabase<typeof schema> | PgliteDatabase<typeof schema>;
let db: Db;
let close: () => Promise<void>;
const url = process.env.DATABASE_URL;
if (url) {
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  db = drizzlePg(pool, { schema });
  close = async () => {
    await pool.end();
  };
} else {
  // Real Postgres engine (PGlite, WASM) — no server needed.
  const pglite = new PGlite();
  db = drizzlePglite(pglite, { schema });
  close = async () => {
    await pglite.close();
  };
}
await db.execute(`CREATE TABLE IF NOT EXISTS applications (
  id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  app_id TEXT NOT NULL, passport_no TEXT NOT NULL,
  applicant_name TEXT NOT NULL DEFAULT '', visa_status TEXT NOT NULL DEFAULT 'Pending',
  visa_type TEXT NOT NULL DEFAULT '', entries TEXT NOT NULL DEFAULT '',
  validity TEXT NOT NULL DEFAULT '', journey_date TEXT NOT NULL DEFAULT '',
  places_to_visit TEXT NOT NULL DEFAULT '',
  ivac_delivery TEXT NOT NULL DEFAULT '-', last_step_info TEXT NOT NULL DEFAULT '',
  step1_at TIMESTAMPTZ, step2_at TIMESTAMPTZ, step3_at TIMESTAMPTZ, step4_at TIMESTAMPTZ,
  fetch_state TEXT NOT NULL DEFAULT 'idle', fetch_message TEXT NOT NULL DEFAULT '',
  fetch_started_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`);
await db.execute(`CREATE UNIQUE INDEX IF NOT EXISTS applications_app_passport_idx ON applications (app_id, passport_no)`);
await db.execute(`CREATE TABLE IF NOT EXISTS recent_searches (
  id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  app_id TEXT NOT NULL, passport_no TEXT NOT NULL,
  applicant_name TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`);
await db.execute(`CREATE UNIQUE INDEX IF NOT EXISTS recent_searches_app_passport_idx ON recent_searches (app_id, passport_no)`);

let failures = 0;
function check(name: string, cond: boolean, extra?: unknown) {
  // eslint-disable-next-line no-console
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${cond ? "" : ` — ${JSON.stringify(extra)}`}`);
  if (!cond) failures++;
}

// 1. Recents: save + list + cap at 8.
for (let i = 0; i < 10; i++) {
  await saveRecentSearch(db, `TEST${String(i).padStart(8, "0")}`, `P${1000000 + i}`);
}
let recents = await listRecentSearches(db, 8);
check("recents capped at 8", recents.length === 8, recents.length);

// 2. checkStatus with NO worker configured -> blocked, never invented.
delete process.env.FETCH_WORKER_URL;
const started = await checkStatus(db, "TEST00000001", "P1000001", "http://localhost:3001");
check("checkStatus returns a record", started.application.appId === "TEST00000001");
check("checkStatus without worker is blocked, not checking", started.application.fetchState === "blocked", started.application.fetchState);
check("checkStatus does not invent a status", started.application.visaStatus === "Pending");

// 3. savePortalResult with synthetic live data -> done, steps counted.
const saved = await savePortalResult(db, {
  id: started.application.id,
  ok: true,
  visaStatus: "Granted but Not-Printed",
  applicantName: "JOHN DOE SMITH",
  ivacDelivery: "Process Initiated",
  completedSteps: 2,
  step1Date: "2026-12-01",
  step2Date: "2026-12-02",
  lastStepInfo: "Forwarded to High Commission of India",
  message: "Live from the Visa Portal & IVAC Passtrack.",
});
check("savePortalResult is done", saved.fetchState === "done", saved.fetchState);
check("savePortalResult keeps live name", saved.applicantName === "JOHN DOE SMITH");
check("savePortalResult counts 2 of 4 steps", saved.completedSteps === 2, saved.completedSteps);
check("savePortalResult stores step dates", saved.step1At !== null && saved.step2At !== null && saved.step3At === null);

// 4. Blocked save -> blocked, no invented status.
const blocked = await savePortalResult(db, {
  id: saved.id,
  ok: false,
  message: "Both portals blocked the check.",
});
check("blocked save reports blocked", blocked.fetchState === "blocked");

// 5. clearAllApplications deletes results only — recents survive.
await clearAllApplications(db);
const apps = await listApplications(db, 50);
recents = await listRecentSearches(db, 8);
check("clearAllApplications wipes applications", apps.length === 0, apps.length);
check("clearAllApplications keeps recents", recents.length === 8, recents.length);

// 6. removeRecentSearch deletes one pair.
await removeRecentSearch(db, "TEST00000001", "P1000001");
recents = await listRecentSearches(db, 8);
check("removeRecentSearch removes the pair", !recents.some((r) => r.appId === "TEST00000001"), recents.length);

// Clean up the synthetic test rows.
await db.execute(`DELETE FROM applications WHERE app_id LIKE 'TEST%'`);
await db.execute(`DELETE FROM recent_searches WHERE app_id LIKE 'TEST%'`);
await close();
if (failures > 0) {
  // eslint-disable-next-line no-console
  console.error(`${failures} test(s) failed`);
  process.exit(1);
}
// eslint-disable-next-line no-console
console.log("All handler tests passed.");
