-- Postgres migration for Visa Tracker India (replaces the SQLite
-- drizzle/0001-0008 files from the Muse Space — do NOT reuse them,
-- they are SQLite dialect). Run once against the free Postgres
-- database (Neon / Supabase / Vercel Postgres), or let the API
-- create the same tables itself on boot (server/src/db.ts
-- ensureTables). `applications` is the live-only working record
-- (wiped on page load); `recent_searches` holds only the two
-- numbers + applicant name, max 8, newest first.

CREATE TABLE IF NOT EXISTS applications (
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
);
CREATE UNIQUE INDEX IF NOT EXISTS applications_app_passport_idx ON applications (app_id, passport_no);

CREATE TABLE IF NOT EXISTS recent_searches (
  id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  app_id TEXT NOT NULL, passport_no TEXT NOT NULL,
  applicant_name TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS recent_searches_app_passport_idx ON recent_searches (app_id, passport_no);
