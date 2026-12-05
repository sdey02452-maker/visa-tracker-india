# Visa Tracker India — worker

Headless-browser worker for the live portal fetch. Runs as a
separate persistent service (Render / Fly free tier) — **not** on
Vercel, because a check needs a real Chromium, captcha OCR and
retries that do not fit serverless functions.

## What it does

`POST /fetch { appId, passportNo, recordId, callbackUrl }` queues
one job (jobs run one at a time, so the portals are not hammered).
The worker then, in `portals.ts`:

1. Opens https://indianvisaonline.gov.in/visa/StatusEnquiry, fills
   Application Id + Passport No, OCRs the captcha with Tesseract.js
   (`ocr.ts`), submits, reads the visa status and any application
   details the result page shows. Up to 3 captcha attempts.
2. Opens https://passtrack.net/regular_passport.php, fills Web file
   Number (same Application ID), OCRs its captcha, submits, reads
   the applicant name (required), delivery status and the 4 delivery
   steps.
3. POSTs the result to `callbackUrl` (`/api/save-portal-result`)
   with `x-worker-secret`.

If one portal blocks, the other portal's real data is still saved.
If both block, it reports `ok: false` with the reason — it never
invents a status, name or delivery value.

## Deploy on Render (free tier)

1. Create a **Web Service** from the repo, Root Directory `./`,
   Build Command `npm install && npm run build:worker`,
   Start Command `npm run worker`.
   (Or deploy the worker folder as its own repo/service.)
2. Environment variables: `WORKER_SECRET` (same value as the API),
   `PORT` (Render sets it automatically).
3. Install Playwright browsers once: the service needs
   `npx playwright install chromium --with-deps` — on Render use
   the Dockerfile path (see below) or a one-off shell command;
   on Fly.io the Dockerfile below handles it.
4. Copy the service URL into the API's `FETCH_WORKER_URL`
   (e.g. `https://visa-tracker-worker.onrender.com`).

Free-tier note: Render's free service sleeps after 15 minutes idle —
the first check after sleep takes ~1 minute to wake. Fly.io's free
allowance keeps a small machine running instead.

## Dockerfile (Fly.io / Render Docker path)

```dockerfile
FROM mcr.microsoft.com/playwright:v1.49.1-noble
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build:worker
CMD ["npm", "run", "worker"]
```

## Local run

```bash
npm install
npx playwright install chromium
npm run dev:worker   # :3002, POST /fetch, GET /health
```

## Env vars

| Var | Required | Purpose |
| --- | --- | --- |
| `WORKER_SECRET` | yes in prod | Shared secret with the API (same value both sides) |
| `PORT` | no (default 3002) | Listen port |
