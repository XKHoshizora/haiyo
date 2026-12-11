import { describe, expect, it } from "vitest";
import { claim, makeKey, status, type StubPost } from "../../../connector-stub/pair.mjs";
import { BOUNDS_KEY_LAUNCH, externalOffersOf, formOf, routeOf } from "../../src/agents/external/profile.ts";
import { companyLine, processorOf } from "../../src/conversations/system.ts";
import { signUp, type Actor } from "../helpers/actors.ts";
import { SITE_ENV } from "../helpers/agents.ts";
import { useApp } from "../helpers/harness.ts";
import { SOCIAL_ON } from "../helpers/social.ts";

/**
 * DeepSeek Harness's desktop plugin (docs/design/2026-12-11-dsh-desktop-plugin.md revision 2): OPENED ON A SUBSCRIPTION (2026-12-11) —
 * `FORMS.deepseek_harness = {subscription: "full"}`, no key form (it spends the owner's own DSH set-up; no key passes through the site).
 * To the site the plugin is a connector whose one product is `deepseek_harness`: through the real routes of the app as app.ts builds it with
 * `EXTERNAL {"enabled": true}`, a claim that found it (the stub connector), 确认 binding it, the Agent made `full` on its subscription with
 * `route` `plugin`; a key refused as not offered. Its company is not fixed (any route the owner picked in his app): what was read, else
 * 「DeepSeek Harness 背后的公司和模型服务商」. Nothing is launched.
 */
const { app, db } = useApp({ env: { ...SITE_ENV, EXTERNAL: JSON.stringify({ enabled: true }) }, config: SOCIAL_ON, agentWorker: false });

const call = async (actor: Actor, method: "GET" | "POST", url: string, body?: unknown) => {
  const res = await app.inject({ method, url, headers: { cookie: actor.cookie }, ...(body === undefined ? {} : { payload: body as object }) });
  return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null };
};
const post: StubPost = async (path, body) => {
  const res = await app.inject({ method: "POST", url: path, payload: body as object });
  return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null };
};

const NAME = "深深";
let n = 0;
const tag = () => `${++n}x${Math.floor(Math.random() * 1e6)}`;

/** An owner's DeepSeek Harness plugin paired through the real routes (it finds its one product), 确认 binding it: its connection. */
async function pluginConnection(): Promise<{ a: Actor; connectionId: string }> {
  const a = await signUp(app, `dsh${tag()}`);
  const made = await call(a, "POST", "/api/external/pairings", {});
  expect(made.status).toBe(201);
  const key = makeKey();
  const c = await claim(post, { code: made.json.code, key, machine: "书房的电脑", os: "windows", products: ["deepseek_harness"] });
  if (!c.ok) throw new Error(`claim refused ${c.status}`);
  const ok = await call(a, "POST", `/api/external/pairings/${made.json.code}/confirm`, { check: c.check, product: "deepseek_harness" });
  expect(ok.status).toBe(200);
  expect(await status(post, made.json.code, key)).toMatchObject({ ok: true, state: "confirmed", connectionId: ok.json.connectionId, product: "deepseek_harness" });
  return { a, connectionId: ok.json.connectionId as string };
}
const create = (a: Actor, connectionId: string, billing: "subscription" | "key") =>
  call(a, "POST", "/api/external/agents", { connectionId, product: "deepseek_harness", billing, namePart: `ds${Math.floor(Math.random() * 1e6)}`, name: NAME });

describe("DeepSeek Harness's desktop plugin on a subscription (FORMS, 2026-12-11)", () => {
  it("opened on a subscription alone, `full`; never on a key; offered to the connect card after Claude Code and Codex", async () => {
    expect(formOf("deepseek_harness", "subscription")).toBe("full");
    expect(formOf("deepseek_harness", "key")).toBeNull();
    expect(BOUNDS_KEY_LAUNCH.deepseek_harness).toBe(false);
    expect(externalOffersOf(["deepseek_harness"])).toEqual([{ product: "deepseek_harness", forms: { subscription: "full" } }]);
    const owner = await signUp(app, `dshm${tag()}`);
    expect((await call(owner, "GET", "/api/models")).json.externalOffers).toEqual([
      { product: "claude_code", forms: { subscription: "full", key: "full" } },
      { product: "codex", forms: { subscription: "full" } },
      { product: "deepseek_harness", forms: { subscription: "full" } },
    ]);
  });

  it("its company is not fixed (the owner's route in his app): what was read, else the product's fallback — never DeepSeek by itself", () => {
    expect(processorOf({ product: "deepseek_harness", processor: null })).toBeNull();
    expect(companyLine("阿深", { product: "deepseek_harness", processor: null })).toBe("阿深 是外接的 DeepSeek Harness，阿深 读到的内容会交给 DeepSeek Harness 背后的公司和模型服务商 处理和保存。");
    expect(companyLine("阿深", { product: "deepseek_harness", processor: "MiniMax" })).toBe("阿深 是外接的 DeepSeek Harness，阿深 读到的内容会交给 MiniMax 处理和保存。");
    // (Claude Code's and Codex's stay fixed.)
    expect(processorOf({ product: "claude_code", processor: "Somebody" })).toBe("Anthropic");
    expect(processorOf({ product: "codex", processor: "Somebody" })).toBe("OpenAI");
  });

  it("an Agent made on the plugin's connection: `full` on its subscription, connected as a plugin; every other product as before, by the command line", async () => {
    expect(routeOf("deepseek_harness")).toBe("plugin");
    expect(routeOf("claude_code")).toBe("cli");
    expect(routeOf("codex")).toBe("cli");
    const { a, connectionId } = await pluginConnection();
    const made = await create(a, connectionId, "subscription");
    expect(made.status).toBe(201);
    expect(made.json.external).toEqual({ product: "deepseek_harness", billing: "subscription", form: "full", connectionId });
    expect((await db.query("select product, family, route, billing, billing_seen, form from external_agents where agent_id = $1", [made.json.id])).rows).toEqual([
      { product: "deepseek_harness", family: "local", route: "plugin", billing: "subscription", billing_seen: "unknown", form: "full" },
    ]);
    // The owner's view of it says so (its 连接 card's 连接方式).
    expect((await call(a, "GET", `/api/agents/${made.json.id}`)).json.external).toMatchObject({ product: "deepseek_harness", route: "plugin", form: "full", billing: "subscription" });
  });

  it("a key is not offered: creation on a key is 409 `not_offered` with a plain sentence, nothing made", async () => {
    const { a, connectionId } = await pluginConnection();
    const keyed = await create(a, connectionId, "key");
    expect([keyed.status, keyed.json.error]).toEqual([409, "not_offered"]);
    expect(keyed.json.message).toBe("DeepSeek Harness 用这种付费方式暂时还不能连接，请选另一种付费方式。");
    expect((await db.query("select 1 from external_agents where connection_id = $1", [connectionId])).rowCount).toBe(0);
  });
});
