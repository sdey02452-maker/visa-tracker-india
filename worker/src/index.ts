/** Headless-browser worker — runs OUTSIDE Vercel (Render / Fly free
 *  tier) because a live check needs a persistent Chromium, captcha
 *  OCR and up to ~20 minutes of retries, none of which fits a
 *  serverless function.
 *
 *  Flow: POST /fetch { appId, passportNo, recordId, callbackUrl }
 *  -> job is queued (one browser at a time, to avoid tripping the
 *  portals' rate limits) -> runPortalFetch() browses both official
 *  portals -> result is POSTed to callbackUrl
 *  (/api/save-portal-result) with x-worker-secret.
 *  The API never waits for the worker; the UI polls /api/applications
 *  and shows the result the moment it lands. */
import express from "express";
import { runPortalFetch, type FetchInput } from "./portals.js";
import { stopOcr } from "./ocr.js";

const PORT = Number(process.env.PORT ?? 3002);

interface Job extends FetchInput {
  callbackUrl: string;
}

const queue: Job[] = [];
let running = false;

async function processQueue(): Promise<void> {
  if (running) return;
  running = true;
  try {
    while (queue.length > 0) {
      const job = queue.shift();
      if (!job) break;
      try {
        const result = await runPortalFetch(job);
        await fetch(job.callbackUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(process.env.WORKER_SECRET
              ? { "x-worker-secret": process.env.WORKER_SECRET }
              : {}),
          },
          body: JSON.stringify(result),
          signal: AbortSignal.timeout(15_000),
        }).catch((err) => {
          // eslint-disable-next-line no-console
          console.error("Callback failed:", err);
        });
      } catch (err) {
        // Never lose the record in "checking": report the block.
        await fetch(job.callbackUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(process.env.WORKER_SECRET
              ? { "x-worker-secret": process.env.WORKER_SECRET }
              : {}),
          },
          body: JSON.stringify({
            id: job.recordId,
            ok: false,
            message:
              err instanceof Error
                ? `Worker failed: ${err.message}`
                : "Worker failed.",
          }),
          signal: AbortSignal.timeout(15_000),
        }).catch(() => undefined);
      }
    }
  } finally {
    running = false;
  }
}

const app = express();
app.use(express.json({ limit: "64kb" }));

app.get("/health", (_req, res) =>
  res.json({ ok: true, queued: queue.length, running }),
);

app.post("/fetch", (req, res) => {
  const secret = process.env.WORKER_SECRET;
  if (secret && req.headers["x-worker-secret"] !== secret) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const { appId, passportNo, recordId, callbackUrl } = req.body as Partial<Job>;
  if (
    typeof appId !== "string" ||
    typeof passportNo !== "string" ||
    typeof recordId !== "number" ||
    typeof callbackUrl !== "string"
  ) {
    res.status(400).json({ error: "appId, passportNo, recordId and callbackUrl are required" });
    return;
  }
  queue.push({
    appId: appId.toUpperCase().trim(),
    passportNo: passportNo.toUpperCase().trim(),
    recordId,
    callbackUrl,
  });
  void processQueue();
  res.json({ ok: true, queued: queue.length });
});

const server = app.listen(PORT, () => {
  // eslint-disable-next-line no-console
  console.log(`Visa Tracker worker listening on :${PORT}`);
});

async function shutdown() {
  server.close();
  await stopOcr();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
