/**
 * The routes that exist only while external Agents are wired (src/agents/external/wire.ts: `EXTERNAL.enabled`, or an external row):
 * documented in the README like any route, served by the default app NOT at all (tests/readme.test.ts), and every one of them by a
 * wired app (tests/external/wired.test.ts).
 */
export const WHEN_WIRED = [
  "GET /api/agents/:id/waiting",
  "POST /api/agents/:id/waiting/release",
  "POST /api/agents/:id/waiting/dismiss",
  "POST /api/external/pairings",
  "GET /api/external/pairings/:code",
  "POST /api/external/pairings/:code/confirm",
  "POST /api/connector/pair",
  "POST /api/connector/pair/:code/status",
  "POST /api/external/agents",
  "POST /api/external/agents/:id/test",
  "GET /api/external/agents/:id/test/:runId",
  "POST /api/agents/:id/external/disconnect",
  "GET /api/connector/ws",
  "POST /api/mcp/run",
  "GET /api/mcp/run",
] as const;
