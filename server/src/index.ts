import path from "node:path";
import express, { type Request, type Response } from "express";
import { createApp } from "./app.js";
import { ensureTables } from "./db.js";

const PORT = Number(process.env.PORT ?? 3001);

async function main() {
  // Tables are also ensured per-request (server/src/app.ts), so a
  // missing DATABASE_URL must not stop the server booting — /api/health
  // and the error responses must still work.
  await ensureTables().catch((err) => {
    // eslint-disable-next-line no-console
    console.warn("Database not ready at boot:", (err as Error).message);
  });
  const app = createApp();

  // In production (`npm start` after `npm run build`) serve the
  // Vite-built client from dist/ alongside the API.
  // `npm start` runs from the repo root, so dist/ is ./dist.
  const distDir = path.resolve("dist");
  app.use(express.static(distDir));
  app.get(/^(?!\/api\/).*/, (_req: Request, res: Response) => {
    res.sendFile(path.join(distDir, "index.html"));
  });

  app.listen(PORT, () => {
    // eslint-disable-next-line no-console
    console.log(`Visa Tracker India API listening on :${PORT}`);
  });
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
