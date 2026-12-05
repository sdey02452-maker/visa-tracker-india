import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema.js";

export type Db = NodePgDatabase<typeof schema>;

let pool: pg.Pool | null = null;
let db: Db | null = null;
let ensured: Promise<void> | null = null;

export function getDb(): Db {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      "DATABASE_URL is not set — create a free Postgres database (Neon / Supabase) and set DATABASE_URL.",
    );
  }
  if (!db) {
    pool = new pg.Pool({ connectionString: url, max: 5 });
    db = drizzle(pool, { schema });
  }
  return db;
}

/** Idempotent table setup — safe to run on every boot and on the
 *  Vercel serverless cold start. Also see drizzle/0001_initial_pg.sql
 *  for the same tables as a plain-SQL migration. */
export function ensureTables(): Promise<void> {
  if (!ensured) {
    ensured = (async () => {
      const d = getDb();
      // One statement per execute: drizzle sends prepared queries,
      // which do not accept multi-statement SQL.
      await d.execute(`CREATE TABLE IF NOT EXISTS applications (
        id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        app_id TEXT NOT NULL, passport_no TEXT NOT NULL,
        applicant_name TEXT NOT NULL DEFAULT '',
        visa_status TEXT NOT NULL DEFAULT 'Pending',
        visa_type TEXT NOT NULL DEFAULT '', entries TEXT NOT NULL DEFAULT '',
        validity TEXT NOT NULL DEFAULT '', journey_date TEXT NOT NULL DEFAULT '',
        places_to_visit TEXT NOT NULL DEFAULT '',
        ivac_delivery TEXT NOT NULL DEFAULT '-', last_step_info TEXT NOT NULL DEFAULT '',
        step1_at TIMESTAMPTZ, step2_at TIMESTAMPTZ, step3_at TIMESTAMPTZ, step4_at TIMESTAMPTZ,
        fetch_state TEXT NOT NULL DEFAULT 'idle', fetch_message TEXT NOT NULL DEFAULT '',
        fetch_started_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      await d.execute(`CREATE UNIQUE INDEX IF NOT EXISTS applications_app_passport_idx ON applications (app_id, passport_no)`);
      await d.execute(`CREATE TABLE IF NOT EXISTS recent_searches (
        id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        app_id TEXT NOT NULL, passport_no TEXT NOT NULL,
        applicant_name TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      await d.execute(`CREATE UNIQUE INDEX IF NOT EXISTS recent_searches_app_passport_idx ON recent_searches (app_id, passport_no)`);
    })();
  }
  return ensured;
}
