import { integer, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

/** Postgres port of the original SQLite schema. Same tables, same
 *  columns, same rules:
 *  - `applications` holds the ONE live working record for the check
 *    in progress; it is wiped on page load and on every new check,
 *    so a visa result is never kept as history.
 *  - `recent_searches` holds ONLY Application ID + Passport No +
 *    applicant name (max 8, newest first) — never the visa status. */
export const applications = pgTable(
  "applications",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    appId: text("app_id").notNull(),
    passportNo: text("passport_no").notNull(),
    applicantName: text("applicant_name").notNull().default(""),
    visaStatus: text("visa_status").notNull().default("Pending"),
    visaType: text("visa_type").notNull().default(""),
    entries: text("entries").notNull().default(""),
    validity: text("validity").notNull().default(""),
    journeyDate: text("journey_date").notNull().default(""),
    placesToVisit: text("places_to_visit").notNull().default(""),
    ivacDelivery: text("ivac_delivery").notNull().default("-"),
    lastStepInfo: text("last_step_info").notNull().default(""),
    step1At: timestamp("step1_at", { withTimezone: true }),
    step2At: timestamp("step2_at", { withTimezone: true }),
    step3At: timestamp("step3_at", { withTimezone: true }),
    step4At: timestamp("step4_at", { withTimezone: true }),
    fetchState: text("fetch_state").notNull().default("idle"),
    fetchMessage: text("fetch_message").notNull().default(""),
    fetchStartedAt: timestamp("fetch_started_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [uniqueIndex("applications_app_passport_idx").on(t.appId, t.passportNo)],
);

export const recentSearches = pgTable(
  "recent_searches",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    appId: text("app_id").notNull(),
    passportNo: text("passport_no").notNull(),
    applicantName: text("applicant_name").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex("recent_searches_app_passport_idx").on(t.appId, t.passportNo),
  ],
);
