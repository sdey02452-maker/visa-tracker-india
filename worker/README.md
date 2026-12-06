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
   Application Id + Passport No, OCRs the captcha (`ocr.ts`, see
   "Captcha OCR" below), submits, reads the visa status and any
   application details the result page shows. Up to 3 captcha attempts.
2. Opens https://passtrack.net/regular_passport.php, fills Web file
   Number (same Application ID), OCRs its captcha, submits, reads
   the applicant name (required), delivery status and the 4 delivery
   steps.
3. POSTs the result to `callbackUrl` (`/api/save-portal-result`)
   with `x-worker-secret`.

If one portal blocks, the other portal's real data is still saved.
If both block, it reports `ok: false` with the reason — it never
invents a status, name or delivery value.

## Captcha OCR

Both captchas are lowercase alphanumeric (Visa: exactly 6 chars;
Passtrack: 5-8). Case is preserved — upper-casing breaks
case-sensitive captchas.

1. **Glyph template matching** (`template-ocr.ts`,
   `captcha-templates.ts`, 3914 samples of the Visa portal font):
   adaptive binarization (per-pixel local background, which removes
   the grey gradient and most of the strike-through line), noise
   cleanup, DP segmentation with a cut penalty, then Hamming-distance
   matching on 14x20 bitmaps with width + structural-feature
   penalties. Measured on real portal captchas: Visa **15/16**
   exact (7/8 + 8/8 on two fresh batches). This is the primary
   solver; it runs in ~150ms with no network.
2. **Tesseract.js fallback** (`ocr.ts`): the screenshot is cleaned
   the same way, upscaled, and read with several
   page-segmentation modes; the reads are combined by per-position
   majority vote. The English traineddata is bundled in
   `worker/tessdata/eng.traineddata.gz` (loaded via a local
   `langPath`) so the worker never downloads it from a CDN at
   runtime. Measured: Passtrack **2/16** exact per attempt
   (the cursive font defeats both template matching and
   Tesseract); with 3 attempts per check that is roughly a
   one-in-three chance of getting the Passtrack name/delivery on
   any given check, while the Visa status lands nearly every time.
   `sharp` is used to decode screenshots to raw pixels.

## Deploy on Render (free tier)

1. Create a **Web Service** from the repo, Root Directory `./`,
   Build Command `npm install && npx playwright install chromium && npm run build:worker`,
   Start Command `npx playwright install chromium && npm run worker`
   (Chromium must be installed at start time — a build-time install
   does not survive to runtime on Render).
2. Environment variables: `WORKER_SECRET` (same value as the API),
   `PORT` (Render sets it automatically). Optional:
   `CAPTCHA_TESSDATA_PATH` to override the bundled traineddata dir.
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
