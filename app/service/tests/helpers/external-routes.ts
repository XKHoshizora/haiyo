/**
 * (The owner's three 留言 routes, `/api/agents/:id/waiting…`, are served always: an in-site Agent has none.)
 * The routes that exist only while external Agents are wired (src/agents/external/wire.ts: `EXTERNAL.enabled`, or an external row):
 * documented in the README like any route, served by the default app NOT at all (tests/readme.test.ts), and every one of them by a
 * wired app (tests/external/wired.test.ts).
 */
export const WHEN_WIRED = [
  "POST /api/external/pairings",
  "GET /api/external/pairings/:code",
  "POST /api/external/pairings/:code/confirm",
  "POST /api/connector/pair",
  "POST /api/connector/pair/status",
  "POST /api/connector/chat/read",
  "POST /api/connector/chat/send",
  "POST /api/connector/chat/self",
  "POST /api/connector/chat/turn",
  "POST /api/external/agents",
  "POST /api/external/agents/:id/test",
  "GET /api/external/agents/:id/test/:runId",
  "POST /api/agents/:id/external/disconnect",
  "GET /api/connector/ws",
  "POST /api/mcp/run",
  "GET /api/mcp/run",
] as const;

/** Wired by ADMIN_ORIGIN alone, even with external Agents off. Kept apart from WHEN_WIRED: that app has no admin host. */
export const WHEN_ADMIN_REPORTS = [
  "GET /api/admin/reports",
  "GET /api/admin/reports/:id/material",
  "GET /api/admin/reports/:id/picture",
] as const;
