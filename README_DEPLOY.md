# Visa Tracker India — ported (Vercel + Postgres + worker)

Port of the Muse Space `visa-tracker-india`, ready to deploy.
**This folder is the ported code — the live Muse artifact was not
changed.** Upload this folder to
https://github.com/sdey02452-maker/visa-tracker-india

## What changed vs the Muse version

| Muse Space | Ported version |
| --- | --- |
| `@hatch/space-sdk` RPC (`./actions`) | Plain REST: `client/src/api.ts` → `fetch()` to `/api/*` |
| `client/build.mjs` (SDK `buildClient()`) | Vite (`vite.config.ts`, `@vitejs/plugin-react`, `@tailwindcss/vite`) |
| SQLite via `ctx.db` (Drizzle sqlite-core) | Postgres via `DATABASE_URL` (Drizzle pg-core, `server/src/schema.ts`); tables auto-created on boot (`server/src/db.ts`) + `drizzle/0001_initial_pg.sql` |
| Muse agent portal fetch (`ctx.agent.spawnTask`) | Node + Playwright + Tesseract.js worker (`worker/src/`) — a separate service on Render/Fly |
| `SafeAreaTopScrim` / `actionFields` macro | Plain div + `name="appId"` / `name="passportNo"` |

UI is unchanged: round premium dark emerald + gold, Fraunces
headings, header "Indian Visa Tracker" only, 2-page flow, Recent
Searches overlay, eye toggles inside the inputs, live-only results,
light-only Save Status Image PNG.

> **LIGHT-ONLY (2026-12-05, user request: "dark mode delete kore
> dio, only light thakbo"):** dark mode is fully removed — no
> Light/Dark toggle in the header, the `:root` tokens in
> `client/src/theme.css` are the light tokens only, `App.tsx`
> forces `data-theme="light"` and clears any theme choice saved in
> the browser before this change, and the Save Status Image PNG is
> always the light image. The light look itself is unchanged
> (soft mint-white, muted grey-green ground, emerald + gold).

## Architecture

```
Vercel (free Hobby)
  ├─ dist/            Vite-built client (static)
  └─ api/index.ts     Express app as a serverless function (/api/*)
        │  DATABASE_URL
        ▼
  Neon / Supabase Postgres (free tier)
        │  FETCH_WORKER_URL  (fire-and-forget POST /fetch)
        ▼
  Render / Fly worker (free tier, persistent)
        │  browses indianvisaonline.gov.in + passtrack.net,
        │  OCRs captchas, POSTs result back to /api/save-portal-result
        └─ (see worker/README.md)
```

The API never waits for the worker: `POST /api/check-status`
marks the record "checking" and triggers the worker; the UI polls
`/api/applications` every 2s while checking and shows the result
the moment it lands. If no worker is configured, or the worker
cannot be reached, the check is marked **blocked** immediately —
a status is never invented.

## 1. Postgres (free)

Neon (https://neon.tech) — create a free project, copy the
connection string. Or Supabase (https://supabase.com) — create a
project, Settings → Database → Connection string (URI).
Set it as `DATABASE_URL` (with `?sslmode=require` for Neon).
Tables are created automatically on first boot; or run manually:

```bash
DATABASE_URL="postgresql://..." npm run migrate
```

## 2. Worker (Render free tier — see worker/README.md)

1. Render → New **Web Service** from the repo, Build Command
   `npm install && npx playwright install chromium && npm run build:worker`,
   Start Command `npx playwright install chromium && npm run worker`
   (Chromium must be installed at start time — a build-time install
   does not survive to runtime on Render). (Or use the Dockerfile in
   worker/README.md on Fly.io — it installs Playwright Chromium.)
2. Env: `WORKER_SECRET` — pick a long random value; set the SAME
   value on Vercel.
3. Copy the service URL → API env `FETCH_WORKER_URL`
   (e.g. `https://visa-tracker-worker.onrender.com`).

Portal selectors (verified against the live pages 2026-12-05):
the Visa form is only served after a session visit to
`/visa/index.html`, and neither portal uses `<label>`/placeholder
attributes — fields are found by id/name (`#application_id`,
`#passport_no`, `#captcha`, `input[name="appref1"]`,
`#captcha-form`, `img#capt`, `img#captcha`). See `worker/src/portals.ts`.

Captcha OCR (verified on real portal captchas, 2026-12-06):
both captchas are lowercase alphanumeric (Visa: exactly 6 chars;
Passtrack: 5-8) and case is preserved. The Visa captcha is solved
by glyph template matching (`worker/src/template-ocr.ts`,
`captcha-templates.ts`) — 15/16 exact on fresh samples. The
Passtrack captcha (green/blue/red cursive) is solved by Tesseract
with cleanup + per-position voting across variants — 2/16 exact
per attempt, so ~1 in 3 checks gets the Passtrack name/delivery
over 3 attempts, while the Visa status lands nearly every time.
Tesseract's traineddata is bundled in `worker/tessdata/` (no CDN
download at runtime); `sharp` decodes screenshots. Navigation
timeout is 90s (the Visa portal is slow). See `worker/README.md`.

Free-tier note: Render's free service sleeps after 15 min idle —
the first check after sleep takes ~1 min to wake. Fly.io keeps a
small machine running instead.

## 3. Vercel import settings (exact)

- Repository: `sdey02452-maker/visa-tracker-india`
- Framework Preset: **Vite** (do NOT use Other / Bun)
- Root Directory: `./` (repo root)
- Build Command: `npm run build`
- Install Command: `npm install`
- Output Directory: `dist`
- Environment Variables:
  - `DATABASE_URL` — required
  - `FETCH_WORKER_URL` — required for live checks
  - `API_BASE_URL` — `https://visa-tracker-india.vercel.app` (your Vercel URL)
  - `WORKER_SECRET` — required in production (same value as the worker)
- Domain: free `visa-tracker-india.vercel.app` with SSL is
  automatic. A custom domain is added later under
  Project → Settings → Domains (add the CNAME at the registrar).

## 4. Local dev

```bash
cp .env.example .env   # fill DATABASE_URL (worker optional)
npm install
npm run dev            # Vite :5173 + API :3001 (proxy /api)
npm run dev:worker     # worker :3002 (needs: npx playwright install chromium)
npm run typecheck
npm run build && npm start   # production build served on :3001
```

## Env vars

| Var | Required | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | yes | Postgres connection string |
| `FETCH_WORKER_URL` | yes for live checks | Worker base URL |
| `API_BASE_URL` | yes in prod | Public API URL (worker callback target) |
| `WORKER_SECRET` | yes in prod | Shared secret, API ↔ worker |
| `PORT` | no (3001 API / 3002 worker) | Listen port |

## Checklist before going live

- [ ] `npm run build` passes locally
- [ ] Worker deployed and `GET {FETCH_WORKER_URL}/health` returns ok
- [ ] Test Check Status with a real Application ID + Passport No —
      confirm a LIVE result (not a guessed/blocked one) and that
      Recent Searches survives reload
- [ ] Test Save Status Image in both dark and light mode
- [ ] Confirm no real Application IDs / passport numbers are
      committed in the repo

## Known limits (honest)

- The portals may block automation at any time (captcha changes,
  bot detection). When that happens the site reports "blocked" —
  it never invents a status. That is outside any host's control.
- Vercel Hobby is for non-commercial use; the free Postgres tiers
  have storage/row limits — fine for this app, which keeps at most
  8 Recent Searches rows and one live working record.
