/** Plain-HTTP API client — replaces the Muse SDK RPC client
 *  (`createActionClient` posting `{action, args}` to `./actions`).
 *  Same method names and response shapes as the original 7 actions,
 *  now as REST calls to /api/*. Same origin on Vercel; in local dev
 *  Vite proxies /api to the Express server on :3001. */
import type { Application, RecentSearch } from "./types";

async function request<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json().catch(() => null)) as
    | { error?: string }
    | T
    | null;
  if (!res.ok) {
    const message =
      json && typeof json === "object" && "error" in json && json.error
        ? json.error
        : `Request failed (${res.status})`;
    throw new Error(message);
  }
  return json as T;
}

export const api = {
  listApplications: (args: { limit?: number } = {}) =>
    request<{ applications: Application[] }>(
      `/applications?limit=${args.limit ?? 50}`,
    ),
  checkStatus: (args: { appId: string; passportNo: string }) =>
    request<{ application: Application; isNew: boolean }>("/check-status", args),
  savePortalResult: (args: Record<string, unknown>) =>
    request<{ application: Application }>("/save-portal-result", args),
  listRecentSearches: (args: { limit?: number } = {}) =>
    request<{ recents: RecentSearch[] }>(`/recents?limit=${args.limit ?? 8}`),
  saveRecentSearch: (args: {
    appId: string;
    passportNo: string;
    applicantName?: string;
  }) =>
    request<{ recent: RecentSearch; recents: RecentSearch[] }>(
      "/recents",
      args,
    ),
  removeRecentSearch: (args: { appId: string; passportNo: string }) =>
    request<{ ok: true }>("/recents/remove", args),
  clearAllApplications: (_args: Record<string, unknown> = {}) =>
    request<{ ok: true }>("/clear-applications", _args),
};
