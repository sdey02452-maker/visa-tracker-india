/** Minimal Vercel request/response types so api/index.ts does not
 *  need the @vercel/node package at build time. */
import type { IncomingMessage, ServerResponse } from "node:http";

export type VercelRequest = IncomingMessage & {
  query?: Record<string, string | string[]>;
  body?: unknown;
};
export type VercelResponse = ServerResponse;
