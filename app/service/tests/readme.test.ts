import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AUTH_BASE_PATH, AUTH_ENDPOINTS } from "../src/auth/auth.ts";
import { BUILT } from "../src/errands/basis.ts";
import { api, signUp } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { WHEN_GROUPS } from "./helpers/agent-group-routes.ts";
import { WHEN_ADMIN_WIRED, WHEN_CLOUD, WHEN_WIRED, WITH_OR_WITHOUT_EXTERNAL } from "./helpers/external-routes.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * README.md is the client contract: its route reference has one heading per route (`#### \`METHOD /path\``),
 * and that list must be exactly what the app serves (`app.routeList`, with the Better Auth mount's wildcard
 * replaced by the endpoints it lets through). A route added, removed or renamed without the README fails here. So does
 * a field an Agent answers with that its shape does not name.
 */

const { app } = useApp();
const README = readFileSync(new URL("../README.md", import.meta.url), "utf8");

/** Documented routes the app registers only once errands milestone 2 is built (`BUILT.steps`). */
const UNTIL_BUILT = ["POST /api/errands/:id/summary"];

/** The route headings of the README, in order. */
function documentedRoutes(): string[] {
  return [...README.matchAll(/^#{2,4} `([A-Z]+) (\/[^`\s]*)`[ \t]*$/gm)].map((m) => `${m[1]} ${m[2]}`);
}

/** What the app serves: every declared route (not the HEADs Fastify derives from GETs), the auth mount expanded. */
function servedRoutes(): string[] {
  const served = app.routeList.filter((r) => !r.derived && r.url !== `${AUTH_BASE_PATH}/*`).map((r) => `${r.method} ${r.url}`);
  const auth = AUTH_ENDPOINTS.map((e) => {
    const [method, path] = e.split(" ");
    return `${method} ${AUTH_BASE_PATH}${path}`;
  });
  return [...served, ...auth];
}

describe("README route reference", () => {
  it("documents the public recipients and their training policy", () => {
    expect(documentedRoutes()).toContain("GET /api/site/recipients");
    expect(README).toContain("trainsOnApiContent");
  });

  it("documents how a choice is sent without typing a message", () => {
    expect(documentedRoutes()).toContain("POST /api/conversations/:id/messages/:seq/card");
    expect(README).toContain("CHAT_CHOICES=on");
    for (const key of ["CHAT_CHOICES_HOLLOW", "CHAT_CHOICES_PICK"]) {
      expect(README.includes(`\`${key}\``) && README.includes(`\`${key}_AT\``)).toBe(true);
    }
    expect(README).toContain("tap.label");
  });
  it("has one heading for every route the app serves, and none for anything else", () => {
    const documented = documentedRoutes();
    const duplicates = documented.filter((r, i) => documented.indexOf(r) !== i);
    expect(duplicates).toEqual([]);
    const served = servedRoutes();
    expect(README).toContain("GET /api/agents/:id/activity");
    for (const r of WITH_OR_WITHOUT_EXTERNAL) expect([documented.includes(r), served.includes(r)]).toEqual([true, true]);
    expect(served.length).toBeGreaterThan(30);
    // Errands milestone 2 (R2, carried C3): routes documented for the milestone but registered only once it is built (errands/basis.ts
    // `BUILT`, I3's flip) — until then NOT served (milestone 1 unchanged: the app's own 404), from then served like any other.
    for (const r of UNTIL_BUILT) expect([r, served.includes(r)]).toEqual([r, BUILT.steps]);
    const built = BUILT.steps ? [] : UNTIL_BUILT;
    // External Agents: documented, and served only by a wired app (helpers/external-routes.ts; tests/external/wired.test.ts serves
    // every one) — this app has no external row and no switch, so none of them.
    // The admin host has a table of its own (admin-host.test.ts compares the entire table with that app).
    expect(WHEN_ADMIN_WIRED).toContain("GET /api/admin/operators");
    for (const r of WHEN_ADMIN_WIRED) expect([r, README.includes(`| \`${r}\` |`), served.includes(r)]).toEqual([r, true, false]);
    expect(WHEN_WIRED.filter((r) => r.includes("/desk"))).toHaveLength(4);
    // And those of an assistant in a vendor's cloud only with a gate of their own open besides (tests/external/cloud-gate.test.ts).
    for (const r of [...WHEN_WIRED, ...WHEN_CLOUD, ...WHEN_GROUPS]) expect([r, documented.includes(r), served.includes(r)]).toEqual([r, true, false]);
    expect({ undocumented: served.filter((r) => !documented.includes(r)), notServed: documented.filter((r) => !served.includes(r) && !built.includes(r) && !WHEN_GROUPS.includes(r) && !(WHEN_WIRED as readonly string[]).includes(r) && !(WHEN_CLOUD as readonly string[]).includes(r)) }).toEqual({
      undocumented: [],
      notServed: [],
    });
  });

  it("with Agent groups off a person can still leave an ordinary group and the social routes stay off", async () => {
    const me = await signUp(app, "groupsoff");
    expect((await api(app, me, "POST", `/api/conversations/${me.id}/leave`, {})).status).toBe(400);
    expect((await api(app, me, "POST", `/api/conversations/${me.id}/leave`, { keepAgents: false })).status).toBe(404);
    expect((await api(app, me, "POST", `/api/conversations/${me.id}/join`)).status).toBe(404);
    expect((await app.inject({ method: "POST", url: `/api/agent-groups/${me.id}/join` })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: `/api/agent-groups/${me.id}/members` })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/api/agent-contacts/open" })).statusCode).toBe(404);
    expect(app.deps.config.friends.groups).toBe(false);
    expect((await api(app, me, "GET", "/api/sync")).json.social).toEqual({ enabled: app.deps.config.social.enabled });
  });

  it("every HEAD the README does not list is one Fastify derived from a GET (the README's rule for HEAD)", () => {
    const gets = new Set(app.routeList.filter((r) => r.method === "GET").map((r) => r.url));
    for (const r of app.routeList.filter((x) => x.method === "HEAD" && x.derived)) expect([r.url, gets.has(r.url)]).toEqual([r.url, true]);
    expect(README).toContain("Every `GET` route also answers `HEAD`");
  });
});

describe("README memory settings", () => {
  it("lists the write gate, with the default the service starts with, and every counter it adds", () => {
    const row = README.split("\n").find((line) => line.startsWith("| `writeGate` |"));
    expect(row?.split("|")[2]?.trim()).toBe(`\`"${app.deps.config.memory.writeGate}"\` (\`"off"\`, \`"observe"\`, \`"on"\`)`);
    for (const counter of ["gate_candidates", "gate_would_drop", "gate_kept_asked", "gate_unjudged", "gate_replace_would_drop", "judge_memory_call_gate", "judge_memory_call_gate_observe"]) {
      expect(README.includes(`\`${counter}\``)).toBe(true);
    }
  });
});

describe("README, 怎么跟你说话", () => {
  it("lists the setting with the defaults the service starts with, and every counter it adds", () => {
    const row = README.split("\n").find((line) => line.startsWith("| `learn` |"));
    expect(JSON.parse(row!.split("|")[2]!.trim().slice(1, -1))).toEqual(app.deps.config.memory.learn);
    for (const counter of ["line", "stood", "unjudged", "noticed", "not_form", "against_persona", "learned", "again", "taken_back", "yes", "no", "undone"]) expect([counter, README.includes(`\`manner_${counter}\``)]).toEqual([counter, true]);
  });
});

describe("README wire shapes", () => {
  it("the Agent shape names every field an Agent answers with", async () => {
    const owner = await signUp(app, "reader");
    const agent = await mustCreateAgent(app, owner);
    const shape = README.match(/^\*\*Agent\*\* \(owner only\): `(\{[^`]*\})`/m)?.[1];
    expect(shape).toBeDefined();
    expect(Object.keys(agent).filter((key) => !shape!.includes(`"${key}"`))).toEqual([]);
    expect(Object.keys(agent)).toContain("groupMentions");
    expect(shape).toContain(`"groupMentions": "members" | "owner"`);
  });
});
