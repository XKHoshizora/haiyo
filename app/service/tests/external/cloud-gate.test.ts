import { describe, expect, it } from "vitest";
import { hubControl } from "../../src/agents/external/contracts.ts";
import { loadConfig, type Config } from "../../src/config.ts";
import { signUp } from "../helpers/actors.ts";
import { SITE_ENV } from "../helpers/agents.ts";
import { connect, VENDORS } from "../helpers/cloud.ts";
import { WHEN_CLOUD } from "../helpers/external-routes.ts";
import { useApp } from "../helpers/harness.ts";

/**
 * Assistants in a vendor's cloud: the GATE (`EXTERNAL.cloud`, config.ts `ExternalSwitch`). Closed as shipped, beside the external Agents'
 * own switch, product by product; and closing it again shuts the door on what is connected already.
 */
const configOf = (external?: string): Config => loadConfig({ ...SITE_ENV, DATABASE_URL: "postgres://x/y", AUTH_SECRET: "x".repeat(40), PROVIDER_KEY_SECRET: "x".repeat(40), APP_ORIGIN: "http://localhost:5173", ...(external === undefined ? {} : { EXTERNAL: external }) });

describe("the gate as shipped", () => {
  it("names no product by default, with the external Agents' switch on or off, and takes only ones it knows", () => {
    expect(configOf().externalSwitch).toEqual({ enabled: false, download: false, cloud: [] });
    expect(configOf('{"enabled":true}').externalSwitch).toEqual({ enabled: true, download: false, cloud: [] });
    expect(configOf('{"enabled":true,"cloud":["claude_app"]}').externalSwitch.cloud).toEqual(["claude_app"]);
    expect(() => configOf('{"enabled":true,"cloud":["muse"]}')).toThrow();
  });
});

describe("wired, with no assistant open", () => {
  const { app } = useApp({ env: { ...SITE_ENV, EXTERNAL: JSON.stringify({ enabled: true }) }, agentWorker: false });

  it("has none of their routes, and tells the connect card of none", async () => {
    const served = app.routeList.map((r) => `${r.method} ${r.url}`);
    expect(served).toContain("POST /api/external/pairings");
    expect(WHEN_CLOUD.filter((r) => served.includes(r))).toEqual([]);
    for (const [method, url] of [["POST", "/api/mcp"], ["POST", "/oauth/register"], ["POST", "/oauth/token"]] as const) {
      expect([url, (await app.inject({ method, url, headers: { "content-type": "application/json" }, payload: "{}" })).statusCode]).toEqual([url, 404]);
    }
    const me = await signUp(app, "gateclosed");
    const models = JSON.parse((await app.inject({ method: "GET", url: "/api/models", headers: { cookie: me.cookie } })).body);
    expect([models.external, "externalCloud" in models]).toEqual([true, false]);
  });

  it("answers at each of their addresses, signed in or not, exactly as at an address that never was", async () => {
    const me = await signUp(app, "gatesame");
    const answer = async (method: string, url: string, cookie: string | null) => {
      const res = await app.inject({
        method: method as "GET" | "POST" | "DELETE",
        url,
        headers: { ...(cookie === null ? {} : { cookie }), ...(method === "POST" ? { "content-type": "application/json", authorization: "Bearer hya_x" } : {}) },
        ...(method === "POST" ? { payload: '{"request":"x"}' } : {}),
      });
      return [res.statusCode, res.body, res.headers["www-authenticate"] ?? null, res.headers.location ?? null, res.headers.allow ?? null];
    };
    for (const route of WHEN_CLOUD) {
      const [method, url] = route.split(" ") as [string, string];
      const never = url.startsWith("/api/") ? "/api/never-was" : "/never-was";
      for (const cookie of [null, me.cookie]) expect([route, await answer(method, url, cookie)]).toEqual([route, await answer(method, never, cookie)]);
    }
  });
});

describe("one open, then closed", () => {
  const { app } = useApp({ env: { ...SITE_ENV, EXTERNAL: JSON.stringify({ enabled: true, cloud: ["claude_app", "chatgpt"] }) }, agentWorker: false });

  it("a product taken out of the list is shut out at its next call, and so is everything with the switch off; the others go on", async () => {
    const owner = await signUp(app, "gateowner");
    const claude = await connect(app, owner, VENDORS.claude_app);
    const chatgpt = await connect(app, owner, VENDORS.chatgpt);
    const gate = app.deps.config.externalSwitch as { enabled: boolean; cloud: string[] };
    const before = [...gate.cloud];
    try {
      gate.cloud = ["chatgpt"];
      expect((await claude.client.rpc("tools/list")).status).toBe(401);
      expect((await claude.client.refreshNow()).json.error).toBe("invalid_grant");
      expect((await claude.client.register()).json.error).toBe("invalid_redirect_uri");
      expect((await chatgpt.client.rpc("tools/list")).status).toBe(200);
      gate.enabled = false;
      expect((await chatgpt.client.rpc("tools/list")).status).toBe(401);
    } finally {
      gate.cloud = before;
      gate.enabled = true;
    }
    // (Open again: nothing was ended by the closing.)
    expect((await claude.client.rpc("tools/list")).status).toBe(200);
    expect(hubControl()).not.toBeNull();
  });
});

describe("H. floods (the attacks' list, cloud-attacks.test.ts)", () => {
  // (A twentieth of every budget: 3 of 60 a minute.)
  const { app } = useApp({ env: { ...SITE_ENV, RATE_LIMIT_SCALE: "0.05", EXTERNAL: JSON.stringify({ enabled: true, cloud: ["claude_app"] }) }, agentWorker: false });

  it("H2. an assistant looping on a tool is stopped at its own connection's budget, and a client registering again and again at its address's", async () => {
    const c = await connect(app, await signUp(app, "flooded"), VENDORS.claude_app);
    for (let i = 0; i < 3; i += 1) expect((await c.client.rpc("ping")).status).toBe(200);
    const over = await c.client.rpc("ping");
    expect([over.status, over.json.error, over.headers["retry-after"]]).toEqual([429, "rate_limited", "60"]);
    // (One registration was the connection's own.)
    const own = c.client.clientId;
    const more = [await c.client.register(), await c.client.register(), await c.client.register()].map((r) => r.status);
    expect(more).toEqual([201, 201, 429]);
    // A client refreshing in a loop (each refresh leaves a spent token kept for its reuse to be seen): its connection's own budget, and
    // the refusal spends nothing. (As the client the connection was made with: registering again gave the script other ids.)
    c.client.clientId = own;
    expect((await c.client.refreshNow()).status).toBe(200);
    const looped = await c.client.refreshNow();
    expect([looped.status, looped.headers["retry-after"]]).toEqual([429, "60"]);
    const live = await app.deps.db.query("select 1 from external_tokens where agent_id = $1 and kind = 'refresh' and used_at is null and revoked_at is null", [c.agentId]);
    expect(live.rowCount).toBe(1);
    // (And an access token a refresh replaced is not kept.)
    expect((await app.deps.db.query("select 1 from external_tokens where agent_id = $1 and kind = 'access'", [c.agentId])).rowCount).toBe(1);
  });
});
