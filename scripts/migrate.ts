/** Creates the Postgres tables (same SQL as drizzle/0001_initial_pg.sql).
 *  Run: DATABASE_URL=... npm run migrate */
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";

const url = process.env.DATABASE_URL;
if (!url) {
  // eslint-disable-next-line no-console
  console.error("DATABASE_URL is not set.");
  process.exit(1);
}
const sql = readFileSync(
  path.resolve("drizzle/0001_initial_pg.sql"),
  "utf8",
);
const client = new pg.Client({ connectionString: url });
await client.connect();
await client.query(sql);
await client.end();
// eslint-disable-next-line no-console
console.log("Migration applied: applications + recent_searches.");
