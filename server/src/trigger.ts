/** Hands a live check to the headless-browser worker. The worker is a
 *  separate, persistent service (Render / Fly free tier) because the
 *  fetch needs a real browser, captcha OCR and retries — none of that
 *  fits a Vercel serverless function. This call only STARTS the job
 *  (fire-and-forget): the worker posts the result back to
 *  /api/save-portal-result when it is done. */
export interface TriggerInput {
  appId: string;
  passportNo: string;
  recordId: number;
  callbackUrl: string;
}

export async function triggerWorker(
  input: TriggerInput,
): Promise<{ ok: boolean; reason: string }> {
  const workerUrl = (process.env.FETCH_WORKER_URL ?? "").replace(/\/$/, "");
  if (!workerUrl) {
    return {
      ok: false,
      reason:
        "Live fetcher is not configured (FETCH_WORKER_URL). Try the official portal.",
    };
  }
  try {
    const res = await fetch(`${workerUrl}/fetch`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(process.env.WORKER_SECRET
          ? { "x-worker-secret": process.env.WORKER_SECRET }
          : {}),
      },
      body: JSON.stringify(input),
      // Only the hand-off needs to succeed; the worker does the
      // (slow) browsing after acknowledging.
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      return {
        ok: false,
        reason: "Couldn't start the check — the fetcher is unreachable. Try the official portal.",
      };
    }
    return { ok: true, reason: "" };
  } catch {
    return {
      ok: false,
      reason: "Couldn't start the check — the fetcher is unreachable. Try the official portal.",
    };
  }
}
