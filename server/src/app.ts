import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { ensureTables, getDb } from "./db.js";
import {
  checkStatus,
  clearAllApplications,
  listApplications,
  listRecentSearches,
  removeRecentSearch,
  savePortalResult,
  saveRecentSearch,
} from "./handlers.js";
import type { PortalResult } from "./types.js";

function callbackBaseUrl(req: Request): string {
  const configured = (process.env.API_BASE_URL ?? "").replace(/\/$/, "");
  if (configured) return configured;
  const proto = req.headers["x-forwarded-proto"] ?? req.protocol;
  return `${proto}://${req.get("host")}`;
}

function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw Object.assign(new Error(parsed.error.issues[0]?.message ?? "Invalid input"), {
      status: 400,
    });
  }
  return parsed.data;
}

export function createApp() {
  const app = express();
  app.use(express.json({ limit: "64kb" }));

  app.get("/api/health", (_req, res) => res.json({ ok: true }));

  app.get("/api/applications", async (req, res, next) => {
    try {
      await ensureTables();
      const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 50) || 50));
      res.json({ applications: await listApplications(getDb(), limit) });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/check-status", async (req, res, next) => {
    try {
      const args = parseBody(
        z.object({
          appId: z.string().trim().min(3).max(30),
          passportNo: z.string().trim().min(5).max(20),
        }),
        req.body,
      );
      await ensureTables();
      const result = await checkStatus(
        getDb(),
        args.appId,
        args.passportNo,
        callbackBaseUrl(req),
      );
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/save-portal-result", async (req, res, next) => {
    try {
      // The worker proves itself with the shared secret. In local
      // dev with no secret configured the endpoint is open — set
      // WORKER_SECRET in production.
      const secret = process.env.WORKER_SECRET;
      if (secret && req.headers["x-worker-secret"] !== secret) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
      const args = parseBody(
        z.object({
          id: z.number().int().positive(),
          ok: z.boolean(),
          visaStatus: z.string().trim().max(60).optional(),
          applicantName: z.string().trim().max(80).optional(),
          visaType: z.string().trim().max(60).optional(),
          entries: z.string().trim().max(60).optional(),
          validity: z.string().trim().max(60).optional(),
          journeyDate: z.string().trim().max(40).optional(),
          placesToVisit: z.string().trim().max(160).optional(),
          ivacDelivery: z.string().trim().max(80).optional(),
          lastStepInfo: z.string().trim().max(200).optional(),
          completedSteps: z.number().int().min(0).max(4).optional(),
          step1Date: z.string().trim().max(40).optional(),
          step2Date: z.string().trim().max(40).optional(),
          step3Date: z.string().trim().max(40).optional(),
          step4Date: z.string().trim().max(40).optional(),
          message: z.string().trim().max(300).optional(),
        }),
        req.body,
      ) as PortalResult;
      await ensureTables();
      res.json({ application: await savePortalResult(getDb(), args) });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/recents", async (req, res, next) => {
    try {
      await ensureTables();
      const limit = Math.min(8, Math.max(1, Number(req.query.limit ?? 8) || 8));
      res.json({ recents: await listRecentSearches(getDb(), limit) });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/recents", async (req, res, next) => {
    try {
      const args = parseBody(
        z.object({
          appId: z.string().trim().min(3).max(30),
          passportNo: z.string().trim().min(5).max(20),
          applicantName: z.string().trim().max(80).optional(),
        }),
        req.body,
      );
      await ensureTables();
      res.json(
        await saveRecentSearch(
          getDb(),
          args.appId,
          args.passportNo,
          args.applicantName ?? "",
        ),
      );
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/recents/remove", async (req, res, next) => {
    try {
      const args = parseBody(
        z.object({
          appId: z.string().trim().min(3).max(30),
          passportNo: z.string().trim().min(5).max(20),
        }),
        req.body,
      );
      await ensureTables();
      await removeRecentSearch(getDb(), args.appId, args.passportNo);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/clear-applications", async (_req, res, next) => {
    try {
      await ensureTables();
      await clearAllApplications(getDb());
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // NOTE: 4 parameters — with 3 Express treats this as regular
  // middleware and falls back to its HTML error pages.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status =
      err instanceof Error && "status" in err
        ? Number((err as { status: unknown }).status) || 500
        : 500;
    // eslint-disable-next-line no-console
    console.error(err);
    res.status(status).json({
      error: err instanceof Error ? err.message : "Server error",
    });
  });

  return app;
}
