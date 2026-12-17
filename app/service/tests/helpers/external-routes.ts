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
  "POST /api/connector/chat/desk",
  "GET /api/conversations/:id/desk",
  "POST /api/conversations/:id/desk/withdraw",
  "POST /api/conversations/:id/desk/stop",
  "POST /api/external/agents",
  "POST /api/external/agents/:id/test",
  "GET /api/external/agents/:id/test/:runId",
  "POST /api/agents/:id/external/disconnect",
  "GET /api/connector/ws",
  "POST /api/mcp/run",
  "GET /api/mcp/run",
] as const;

/**
 * The routes that exist only while, besides, an assistant in a vendor's cloud is open (`EXTERNAL.cloud`, src/agents/external/cloud/):
 * documented in the README, served neither by the default app nor by one that is merely wired (tests/external/cloud-gate.test.ts), and every
 * one of them once a product is open (tests/external/cloud-walk.test.ts).
 */
export const WHEN_CLOUD = [
  "GET /.well-known/oauth-protected-resource",
  "GET /.well-known/oauth-protected-resource/api/mcp",
  "GET /.well-known/oauth-authorization-server",
  "POST /oauth/register",
  "GET /oauth/authorize",
  "POST /oauth/token",
  "POST /api/external/grants",
  "POST /api/external/grants/approve",
  "POST /api/external/grants/deny",
  "POST /api/mcp",
  "GET /api/mcp",
  "DELETE /api/mcp",
] as const;

/**
 * A separate switch: the reply reads belong to the back office's table in the README. They are absent from the
 * default app too, but wiring the external worker alone must never make a person's usage visible.
 */
export const WHEN_ADMIN_WIRED = [
  "GET /api/admin/people/:id/usage/runs",
  "GET /api/admin/runs/:id/diagnostics",
] as const;

/** A person's seat and the site's notice are available in both builds. */
export const WITH_OR_WITHOUT_EXTERNAL = ["GET /api/agents/:id/activity", "PUT /api/conversations/:id/mute", "POST /api/conversations/:id/join", "POST /api/conversations/:id/leave", "GET /api/site/recipients"] as const;
