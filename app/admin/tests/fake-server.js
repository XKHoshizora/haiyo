/**
 * A fake of the service's admin host for the tests: `fetchImpl` answers by `"METHOD /path"` (the query string aside) from `routes`,
 * whose handlers get `{body, url, query}` and return `{status?, json}`, or `LOST` (the answer is lost on the way: fetch rejects).
 * Every request is kept in `calls` with its parsed body, so a test can say what was — and was not — sent.
 */

export const LOST = Symbol("lost");

/** Synthetic data only. */
export const OWNER = { operatorId: "11111111-1111-4111-8111-111111111111", name: "所有者", role: "owner" };
export const ALL_PERMISSIONS = [
  "people.read",
  "people.disable",
  "points.grant",
  "points.takeBack",
  "points.reverse",
  "invites.manage",
  "reports.read",
  "reports.material",
  "agents.moderate",
  "errands.end",
  "tiers.set",
  "audit.read",
  "site.incident",
  "operators.manage",
  "site.secrets",
  "site.models",
  "site.numbers",
];

export function signedInRoutes(permissions = ALL_PERMISSIONS) {
  let proofUntil = null;
  return {
    "GET /api/admin/session": () => ({ json: { ...OWNER, enrolmentOnly: false, proofUntil, loginEndsAt: "2026-12-09T20:00:00.000Z", idleEndsAt: "2026-12-09T08:30:00.000Z" } }),
    "GET /api/admin/me": () => ({ json: { ...OWNER, permissions } }),
    "POST /api/admin/auth/sign-in/email": () => ({ json: { twoFactorRedirect: true } }),
    "POST /api/admin/auth/two-factor/verify-totp": () => {
      proofUntil = new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString();
      return { json: { user: {} } };
    },
  };
}

export function fakeServer(routes = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    const [path, search = ""] = String(url).split("?");
    calls.push({ method, url: String(url), path, body, init });
    const handler = routes[`${method} ${path}`];
    const out = handler ? await handler({ body, url: String(url), query: new URLSearchParams(search) }) : { status: 404, json: { error: "not_found" } };
    if (out === LOST) throw new TypeError("Failed to fetch");
    const text = out.json === undefined ? "" : JSON.stringify(out.json);
    return { status: out.status ?? 200, text: async () => text };
  };
  return {
    fetchImpl,
    calls,
    routes,
    /** The requests to `path` (and `method`). */
    to: (method, path) => calls.filter((c) => c.method === method && c.path === path),
  };
}

/** A command's receipt as the dispatcher answers it (app/service/src/admin/commands.ts). */
export function receipt(body, command, result, extra = {}) {
  return { json: { receipt: { operationId: body.operationId, command, at: "2026-12-09T01:02:03.000Z", auditId: "42", result }, replayed: false, ...extra } };
}
