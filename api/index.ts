/** Vercel serverless entry: the Express app (server/src/app.ts)
 *  handles every /api/* route. Static files come from the Vite
 *  build output (dist/) via vercel.json. The worker callback and
 *  check-status flow are the same as the local Express server. */
import type { VercelRequest, VercelResponse } from "./vercel-types.js";
import { createApp } from "../server/src/app.js";

const app = createApp();

export default function handler(req: VercelRequest, res: VercelResponse) {
  app(req as never, res as never);
}
