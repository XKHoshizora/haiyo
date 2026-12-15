import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AUDIT_ID, reconcile } from "../src/admin/audit.ts";
import { siteModelSet } from "../src/admin/commands/site-models.ts";
import type { CommandContext } from "../src/admin/registry.ts";
import { resolveModel } from "../src/models/resolve.ts";
import { PRICE_TOO_LARGE } from "../src/admin/copy.ts";
import { describeSiteModels, holdShapeOf, loadSiteModels, parseOverrides, pricesFit, publishSiteModels, siteModelRef } from "../src/site-models.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { latestRunId, mustCreateAgent } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { ADMIN_ENV, clearOperators, enrolledOwner, type Answer, type Owner } from "./helpers/operators.ts";

/**
 * 站点模型, service side (docs/design/2026-12-10-admin-site-models-and-prices.md, revision 2): the back office changes a model's name,
 * 免费/付费, its two prices and its shelf — per model id, over the deployment's `SITE_MODELS` — with `siteModel.set` and `siteModel.clear`
 * (the owner's, a fresh proof each), read on `GET /api/admin/site-models`. A reply keeps the price it started with; 下架 hides a model from
 * new choices while the Agents that use it go on answering; two tabs cannot overwrite each other; the audit names an id such as
 * `vendor/fast` by a reference of its grammar, and the receipt holds each field before → after.
 *
 * The ids here have a `/` on purpose (an audit token has none).
 */
const MODEL = {
  id: "vendor/fast",
  label: "Fast",
  tier: "free",
  protocol: "openai_chat",
  baseUrl: "https://api.example.test/v1",
  apiKeyEnv: "SITE_MODELS_TEST_KEY",
  model: "fast-1",
  inputMicroPerToken: 1,
  outputMicroPerToken: 2,
  maxOutputTokens: 4096,
  contextTokens: 100000,
  vision: false,
  pdf: false,
  reasoning: ["low"],
};
const FAST = "vendor/fast";
const DEEP = "vendor/deep";

const gateway = scriptedGateway();
const { app, db } = useApp({
  env: {
    ...ADMIN_ENV,
    RATE_LIMIT_SCALE: "1000",
    SITE_MODELS_TEST_KEY: "not-a-real-key",
    SITE_MODELS: JSON.stringify([MODEL, { ...MODEL, id: DEEP, label: "Deep", tier: "paid", model: "deep-1", inputMicroPerToken: 3, outputMicroPerToken: 6 }]),
  },
  models: gateway,
  agentWorker: false,
});

/** The app as the people's helpers reach it: on the user host (with the host split on, their default host is none of the site's). */
const people = new Proxy(app, {
  get(target, prop) {
    if (prop !== "inject") return Reflect.get(target, prop);
    return (opts: { headers?: Record<string, string> }) => target.inject({ ...opts, headers: { host: new URL(target.deps.config.appOrigin).host, ...opts.headers } } as never);
  },
});

beforeEach(async () => {
  await clearOperators(db);
  // The clean-up between tests emptied `site_settings` under the app: its list is rebuilt from what is there now.
  await publishSiteModels(db, app.deps.config);
});
afterEach(() => {
  expect(gateway.pending()).toBe(0);
});

const body = (input: Record<string, unknown>, over: Partial<{ operationId: string }> = {}) => ({ operationId: randomUUID(), input, reasonCategory: "other", ...over });
type Body = ReturnType<typeof body>;
const post = (o: Owner, command: string, b: Body): Promise<Answer> => o.b.call("POST", `/api/admin/commands/${command}`, b);
/** The dialog's way: a fresh password + code bound to this command, then the command. */
async function send(o: Owner, command: string, b: Body): Promise<Answer> {
  await o.prove({ command, ...b });
  return post(o, command, b);
}
const set = (o: Owner, id: string, expected: Record<string, unknown> | null, fields: Record<string, unknown>) => send(o, "siteModel.set", body({ id, expected, fields }));
const clear = (o: Owner, id: string, expected: Record<string, unknown> | null) => send(o, "siteModel.clear", body({ id, expected }));
interface Row {
  id: string;
  label: string;
  tier: string;
  inputMicroPerToken: number;
  outputMicroPerToken: number;
  shelf: string;
  deployed: Record<string, unknown>;
  entry: Record<string, unknown> | null;
}
const page = async (o: Owner): Promise<Record<string, Row>> => {
  const answer = await o.b.call("GET", "/api/admin/site-models");
  expect(answer.status).toBe(200);
  return Object.fromEntries((answer.json.models as Row[]).map((m) => [m.id, m]));
};
const stored = async () => (await db.query<{ value: Record<string, unknown>; audit_id: string }>("select value, audit_id::text from site_settings where name = 'site_model_overrides'")).rows;
const audit = async () =>
  (await db.query<{ command: string; outcome: string; target_ids: string[]; fields: Record<string, unknown> }>("select command, outcome, target_ids, fields from admin_audit where actor <> 'maintenance' order by id")).rows;
/** The site's catalogue as a person's model picker reads it: id → label. */
const catalogue = async (who: Actor): Promise<Record<string, string>> =>
  Object.fromEntries(((await api(people, who, "GET", "/api/models")).json.siteModels as Array<{ id: string; label: string }>).map((m) => [m.id, m.label]));
/** What the next call on a model would be priced at. */
const priceNow = async (id: string) => (await resolveModel(db, app.deps.config, { model: { source: "site", id }, ownerId: randomUUID() }))?.price ?? null;

let txn = 0;
const say = async (who: Actor, conv: string, text: string): Promise<void> => {
  const sent = await api(people, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `sm${++txn}` });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
};
const admittedAt = async (runId: string) =>
  (await db.query<{ i: string | null; o: string | null }>("select input_micro_per_token::text as i, output_micro_per_token::text as o from agent_runs where id = $1", [runId])).rows[0];
const costOf = async (runId: string) => (await db.query<{ cost: string }>("select cost_micro::text as cost from usage_records where run_id = $1", [runId])).rows[0]?.cost;

describe("站点模型: the page and the list the site uses", () => {
  it("one row per deployment model with the values in effect, the deployment's and the entry; a change is live for the next call — the price, the catalogue's name — and 恢复 puts the deployment's back", async () => {
    const o = await enrolledOwner(app, db);
    const person = await signUp(people, "sm_page");
    const before = await page(o);
    expect(Object.keys(before)).toEqual([FAST, DEEP]);
    expect(before[FAST]).toEqual({
      id: FAST,
      label: "Fast",
      tier: "free",
      inputMicroPerToken: 1,
      outputMicroPerToken: 2,
      shelf: "on",
      deployed: { label: "Fast", tier: "free", inputMicroPerToken: 1, outputMicroPerToken: 2, shelf: "on" },
      entry: null,
      // What its largest hold is made of (`holdShapeOf`): twice its context and the tool preamble in, its output limit out, two calls (tools).
      hold: { inputTokens: 2 * 100000 + 400, outputTokens: 4096, calls: 2 },
    });
    // Nothing of a route on the page.
    expect(JSON.stringify(before)).not.toMatch(/baseUrl|apiKeyEnv|SITE_MODELS_TEST_KEY|fast-1|openai_chat/);

    const r = await set(o, FAST, null, { label: "  快速  ", inputMicroPerToken: 5 });
    expect(r.status).toBe(200);
    expect(r.json.receipt.result).toEqual({
      id: FAST,
      ref: siteModelRef(FAST),
      changes: [
        { field: "label", before: "Fast", after: "快速" },
        { field: "inputMicroPerToken", before: 1, after: 5 },
      ],
      entry: { label: "快速", inputMicroPerToken: 5 },
    });
    // Live at once: the next call's price, the catalogue's name, the page.
    expect(await priceNow(FAST)).toEqual({ inputMicroPerToken: 5, outputMicroPerToken: 2 });
    expect(await catalogue(person)).toEqual({ [FAST]: "快速", [DEEP]: "Deep" });
    const after = await page(o);
    expect(after[FAST]).toMatchObject({ label: "快速", inputMicroPerToken: 5, outputMicroPerToken: 2, entry: { label: "快速", inputMicroPerToken: 5 } });
    expect(after[FAST]!.deployed).toEqual(before[FAST]!.deployed);
    expect(after[DEEP]!.entry).toBeNull();
    // What is stored: one row, naming its audit row.
    const [row] = await stored();
    expect(row!.value).toEqual({ [FAST]: { label: "快速", inputMicroPerToken: 5 } });
    expect(row!.audit_id).toBe(r.json.receipt.auditId);

    // A second change on the same model starts from the entry the page shows.
    expect((await set(o, FAST, after[FAST]!.entry, { tier: "paid" })).json.receipt.result.entry).toEqual({ label: "快速", inputMicroPerToken: 5, tier: "paid" });
    const c = await clear(o, FAST, { label: "快速", inputMicroPerToken: 5, tier: "paid" });
    expect(c.status).toBe(200);
    expect(c.json.receipt.result).toMatchObject({
      hadEntry: true,
      changes: [
        { field: "label", before: "快速", after: "Fast" },
        { field: "tier", before: "paid", after: "free" },
        { field: "inputMicroPerToken", before: 5, after: 1 },
      ],
    });
    expect(await priceNow(FAST)).toEqual({ inputMicroPerToken: 1, outputMicroPerToken: 2 });
    // The last entry gone: no row (an empty table changes nothing).
    expect(await stored()).toEqual([]);
    expect((await page(o))[FAST]).toEqual(before[FAST]);
  });

  it("saving and clearing one model leave a newer build's unreadable override on another model intact", async () => {
    const o = await enrolledOwner(app, db);
    expect((await set(o, DEEP, null, { inputMicroPerToken: 7 })).status).toBe(200);
    await db.query("update site_settings set value = jsonb_set(value, array[$1::text, 'future'], 'true') where name = 'site_model_overrides'", [DEEP]);
    const future = { inputMicroPerToken: 7, future: true };
    expect((await set(o, FAST, null, { outputMicroPerToken: 8 })).status).toBe(200);
    expect((await stored())[0]!.value).toEqual({ [DEEP]: future, [FAST]: { outputMicroPerToken: 8 } });
    expect((await clear(o, FAST, { outputMicroPerToken: 8 })).status).toBe(200);
    expect((await stored())[0]!.value).toEqual({ [DEEP]: future });
    // Preserving an entry does not make this build able to apply it.
    expect(await priceNow(DEEP)).toEqual({ inputMicroPerToken: 3, outputMicroPerToken: 6 });
  });

  it("a model whose saved entry this build cannot read can be neither edited nor cleared", async () => {
    const o = await enrolledOwner(app, db);
    expect((await set(o, DEEP, null, { inputMicroPerToken: 7 })).status).toBe(200);
    for (const value of [{ inputMicroPerToken: 7, future: true }, null]) {
      await db.query("update site_settings set value = jsonb_set(value, array[$1::text], $2::jsonb) where name = 'site_model_overrides'", [DEEP, JSON.stringify(value)]);
      const before = await stored();
      expect((await set(o, DEEP, null, { label: "A" })).status).toBe(409);
      expect((await clear(o, DEEP, null)).status).toBe(409);
      expect(await stored()).toEqual(before);
    }
    expect((await audit()).map((r) => r.outcome)).toEqual(["ok", ...Array(4).fill("site_model_changed")]);
  });

  it("the loader: a stored entry it cannot read is left out with one line, the others applied; models:list's lines say where each price comes from", async () => {
    const warned: string[] = [];
    const parsed = parseOverrides({ [FAST]: { inputMicroPerToken: 9 }, [DEEP]: { baseUrl: "https://elsewhere.example.test" }, gone: { label: "X" } }, { warn: (d) => void warned.push(String(d.model)) });
    expect(parsed).toEqual({ [FAST]: { inputMicroPerToken: 9 }, gone: { label: "X" } });
    expect(warned).toEqual([DEEP]);
    await db.query("insert into site_settings (name, value, audit_id) values ('site_model_overrides', $1::jsonb, 1)", [JSON.stringify({ [DEEP]: { outputMicroPerToken: 60, shelf: "off" } })]);
    const deployed = app.deps.config.siteModels.map((m) => m.deployed ?? m);
    const { models, overrides } = await loadSiteModels(db, deployed);
    expect(describeSiteModels(models, overrides)).toEqual([
      `${FAST}  "Fast"  tier free  protocol openai_chat  in 1 (deployment)  out 2 (deployment)  on the shelf  (micro-points per token)`,
      `${DEEP}  "Deep"  tier paid  protocol openai_chat  in 3 (deployment)  out 60 (back office)  off the shelf  (micro-points per token)`,
    ]);
  });
});

describe("a reply keeps the price it started with", () => {
  it("queued work takes the price in effect when it is admitted; a price changed while it runs reaches only the next reply; settlement prices at what was written on the run", async () => {
    const o = await enrolledOwner(app, db);
    const person = await signUp(people, "sm_price");
    const agent = await mustCreateAgent(people, person, { model: { source: "site", id: FAST }, persona: "简短地回答。" });
    const conv = agent.conversationId as string;

    // Queued at 1 / 2; changed to 10 / 20 before it is admitted: admitted at 10 / 20.
    await say(person, conv, "在吗？");
    expect((await set(o, FAST, null, { inputMicroPerToken: 10, outputMicroPerToken: 20 })).status).toBe(200);
    const hold = gateway.hangAfter("在");
    const first = app.agentWorker.runOnce();
    await hold.reached;
    const run1 = await latestRunId(db, conv, agent.id);
    expect(await admittedAt(run1)).toEqual({ i: "10", o: "20" });

    // Changed again while it runs: it settles at 10 / 20 all the same.
    expect((await set(o, FAST, { inputMicroPerToken: 10, outputMicroPerToken: 20 }, { inputMicroPerToken: 100, outputMicroPerToken: 200 })).status).toBe(200);
    await hold.release("。", { usage: { inputTokens: 1000, outputTokens: 100 } });
    expect(await first).toBe(true);
    expect(await costOf(run1)).toBe(String(1000 * 10 + 100 * 20));

    // The next reply: at the new price.
    await say(person, conv, "还在吗？");
    gateway.reply("在。", { usage: { inputTokens: 1000, outputTokens: 100 } });
    expect(await app.agentWorker.runOnce()).toBe(true);
    const run2 = await latestRunId(db, conv, agent.id);
    expect(run2).not.toBe(run1);
    expect(await admittedAt(run2)).toEqual({ i: "100", o: "200" });
    expect(await costOf(run2)).toBe(String(1000 * 100 + 100 * 200));
  });
});

describe("下架 hides, it does not remove", () => {
  it("off the shelf: not in GET /api/models, refused for a new Agent and for an Agent switching to it — while the Agent that uses it answers and is still edited; 恢复 offers it again", async () => {
    const o = await enrolledOwner(app, db);
    const person = await signUp(people, "sm_shelf");
    const using = await mustCreateAgent(people, person, { model: { source: "site", id: FAST }, persona: "简短地回答。" });
    const other = await mustCreateAgent(people, person, { model: { source: "site", id: DEEP } });
    const stranger = await signUp(people, "sm_shelf_x");
    const theirs = await mustCreateAgent(people, stranger, { model: { source: "site", id: FAST } });
    expect((await set(o, FAST, null, { shelf: "off" })).json.receipt.result.changes).toEqual([{ field: "shelf", before: "on", after: "off" }]);

    expect(await catalogue(person)).toEqual({ [DEEP]: "Deep" });
    // Listed apart, for the editor of an Agent that uses it: its name and levels, never as a new choice.
    expect((await api(people, person, "GET", "/api/models")).json.offShelfModels).toMatchObject([{ id: FAST, label: "Fast", tier: "free", reasoning: ["none", "low"], tools: true }]);
    expect((await api(people, person, "POST", "/api/agents", { namePart: "sm_new", name: "新", model: { source: "site", id: FAST } })).status).toBe(400);
    expect((await api(people, person, "PATCH", `/api/agents/${other.id}`, { model: { source: "site", id: FAST } })).status).toBe(400);
    // The Agent that uses it: still usable, still edited (its model sent back as it is, a level changed), still answering.
    const edited = await api(people, person, "PATCH", `/api/agents/${using.id}`, { model: { source: "site", id: FAST }, reasoning: "low", intro: "还在" });
    expect(edited.status).toBe(200);
    expect(edited.json.modelUsable).toBe(true);
    // 帮我起草 on it: only for the form of the caller's own Agent that uses it now — not with no Agent, not for an own Agent on another
    // model, not for someone else's Agent that uses it. Each refusal before any call.
    const draft = (agentId?: string) => api(people, person, "POST", "/api/agents/draft-persona", { name: "小新", model: { source: "site", id: FAST }, ...(agentId ? { agentId } : {}) });
    for (const [why, agentId] of [["no Agent", undefined], ["an own Agent on another model", other.id], ["someone else's Agent", theirs.id], ["an unknown Agent", randomUUID()]] as const) {
      expect([why, (await draft(agentId)).status]).toEqual([why, 400]);
    }
    gateway.reply("你是小新，说话简短。", { usage: { inputTokens: 10, outputTokens: 8 } });
    const drafted = await draft(using.id);
    expect([drafted.status, drafted.json.persona]).toEqual([200, "你是小新，说话简短。"]);
    await say(person, using.conversationId, "在吗？");
    gateway.reply("在。", { usage: { inputTokens: 10, outputTokens: 2 } });
    expect(await app.agentWorker.runOnce()).toBe(true);
    const run = (await api(people, person, "GET", `/api/conversations/${using.conversationId}/run`)).json.run;
    expect(run).toMatchObject({ status: "done" });

    expect((await clear(o, FAST, { shelf: "off" })).status).toBe(200);
    expect(await catalogue(person)).toEqual({ [FAST]: "Fast", [DEEP]: "Deep" });
    expect((await api(people, person, "PATCH", `/api/agents/${other.id}`, { model: { source: "site", id: FAST } })).status).toBe(200);
  });
});

describe("a price is held to what one reply on its model can hold", () => {
  it("a price whose largest hold would pass a bigint is refused in the page's words and nothing changes; 16 digits that fit are taken; a name changed beside a price is not held to it", async () => {
    const o = await enrolledOwner(app, db);
    // vendor/fast: 100 000 tokens of context, 4 096 out, tools — two calls of at most 200 400 in and 4 096 out.
    const shape = holdShapeOf(app.deps.config.siteModels.find((m) => m.id === FAST)!);
    expect(shape).toEqual({ inputTokens: 200_400, outputTokens: 4096, calls: 2 });
    expect([pricesFit(shape, { inputMicroPerToken: 1, outputMicroPerToken: 1e15 }), pricesFit(shape, { inputMicroPerToken: 1, outputMicroPerToken: 2e15 })]).toEqual([true, false]);
    // Too large for its hold, the output or the input: refused in the page's words, nothing stored, the price as it was.
    for (const fields of [{ outputMicroPerToken: 2e15 }, { inputMicroPerToken: 3e13 }]) {
      const r = await set(o, FAST, null, fields);
      expect([fields, r.status, r.json]).toEqual([fields, 400, { error: "site_model_price_too_large", message: PRICE_TOO_LARGE }]);
    }
    // Not a whole number a JS number holds exactly: not a price at all.
    expect((await set(o, FAST, null, { outputMicroPerToken: Number.MAX_SAFE_INTEGER + 1 })).json.error).toBe("invalid_input");
    expect(await stored()).toEqual([]);
    expect(await priceNow(FAST)).toEqual({ inputMicroPerToken: 1, outputMicroPerToken: 2 });

    // 16 digits that fit: taken (no digit count).
    expect((await set(o, FAST, null, { outputMicroPerToken: 1e15 })).status).toBe(200);
    expect(await priceNow(FAST)).toEqual({ inputMicroPerToken: 1, outputMicroPerToken: 1e15 });
    // A change that sets no price is not held to it.
    expect((await set(o, FAST, { outputMicroPerToken: 1e15 }, { label: "快" })).status).toBe(200);
    expect((await audit()).map((r) => r.outcome)).toEqual(["site_model_price_too_large", "site_model_price_too_large", "invalid_input", "ok", "ok"]);
  });
});

describe("one model at a time, never over another's change", () => {
  it("恢复 of A leaves B's change; 恢复 of a model with no entry changes nothing", async () => {
    const o = await enrolledOwner(app, db);
    expect((await set(o, FAST, null, { outputMicroPerToken: 7 })).status).toBe(200);
    expect((await set(o, DEEP, null, { label: "深度", tier: "free" })).status).toBe(200);
    expect((await clear(o, FAST, { outputMicroPerToken: 7 })).status).toBe(200);
    expect((await stored())[0]!.value).toEqual({ [DEEP]: { label: "深度", tier: "free" } });
    const rows = await page(o);
    expect(rows[FAST]).toMatchObject({ outputMicroPerToken: 2, entry: null });
    expect(rows[DEEP]).toMatchObject({ label: "深度", tier: "free", entry: { label: "深度", tier: "free" } });
    const none = await clear(o, FAST, null);
    expect(none.json.receipt.result).toMatchObject({ hadEntry: false, changes: [] });
    expect((await stored())[0]!.value).toEqual({ [DEEP]: { label: "深度", tier: "free" } });
  });

  it("two tabs: the second, opened before the first saved, is told 别人刚改过，请重新打开 and changes nothing — 恢复 too", async () => {
    const o = await enrolledOwner(app, db);
    expect((await set(o, FAST, null, { inputMicroPerToken: 4 })).status).toBe(200);
    const second = await set(o, FAST, null, { inputMicroPerToken: 8 });
    expect(second).toMatchObject({ status: 409, json: { error: "site_model_changed", message: "别人刚改过，请重新打开" } });
    expect((await clear(o, FAST, null)).json).toMatchObject({ error: "site_model_changed" });
    expect((await stored())[0]!.value).toEqual({ [FAST]: { inputMicroPerToken: 4 } });
    expect(await priceNow(FAST)).toEqual({ inputMicroPerToken: 4, outputMicroPerToken: 2 });
    expect((await audit()).map((r) => r.outcome)).toEqual(["ok", "site_model_changed", "site_model_changed"]);
  });

  it("two first saves at once, with no row yet: the second waits on the setting's lock and reads the first's — both kept; the same model twice: the second is told", async () => {
    // (On the command's own transaction, as the dispatcher runs it: the second is let in only once the first holds the lock and is
    // about to commit, so the order is the test's, not the scheduler's.)
    const ctx = (): CommandContext =>
      ({ config: app.deps.config, auditId: async () => "1", afterCommit: () => {}, services: undefined }) as unknown as CommandContext;
    const waiting = async () => Number((await db.query<{ n: string }>("select count(*)::text as n from pg_locks where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())")).rows[0]!.n);
    const race = async (a: { id: string; fields: Record<string, unknown> }, b: { id: string; fields: Record<string, unknown> }) => {
      let letGo!: () => void;
      const gate = new Promise<void>((r) => (letGo = r));
      let firstRan!: () => void;
      const ran = new Promise<void>((r) => (firstRan = r));
      const first = db.tx(async (t) => {
        await siteModelSet.run(t, ctx(), { id: a.id, expected: null, fields: a.fields });
        firstRan();
        await gate;
      });
      await ran;
      const second = db.tx((t) => siteModelSet.run(t, ctx(), { id: b.id, expected: null, fields: b.fields }));
      for (let i = 0; i < 200 && (await waiting()) === 0; i++) await new Promise((r) => setTimeout(r, 10));
      // (This database's waiters only: other test files share the cluster. The gate is opened whatever the count was, so a failed
      // expectation cannot leave the first transaction holding the lock into the next test.)
      const seen = await waiting();
      letGo();
      await first;
      expect(seen).toBe(1);
      return second.then(
        () => "ok",
        (err: { code?: string }) => err.code ?? "error",
      );
    };
    expect(await race({ id: FAST, fields: { inputMicroPerToken: 11 } }, { id: DEEP, fields: { inputMicroPerToken: 33 } })).toBe("ok");
    expect((await stored())[0]!.value).toEqual({ [FAST]: { inputMicroPerToken: 11 }, [DEEP]: { inputMicroPerToken: 33 } });

    await db.query("delete from site_settings");
    expect(await race({ id: FAST, fields: { inputMicroPerToken: 12 } }, { id: FAST, fields: { inputMicroPerToken: 13 } })).toBe("site_model_changed");
    expect((await stored())[0]!.value).toEqual({ [FAST]: { inputMicroPerToken: 12 } });
  });
});

describe("what is written down", () => {
  it("an id with / is named in the audit by a reference of its grammar; the receipt bound to the row holds the id and each field before → after; the reconciliation finds nothing", async () => {
    const o = await enrolledOwner(app, db);
    const r = await set(o, DEEP, null, { inputMicroPerToken: 30, outputMicroPerToken: 60, shelf: "off" });
    expect(r.status).toBe(200);
    const ref = siteModelRef(DEEP);
    expect(ref).toMatch(AUDIT_ID);
    expect(ref).toMatch(/^model:vendor-deep:[0-9a-f]{8}$/);
    expect(siteModelRef("vendor-deep")).not.toBe(ref);
    expect(await audit()).toEqual([{ command: "siteModel.set", outcome: "ok", target_ids: [ref], fields: { changed: 3 } }]);
    const receipt = (await db.query<{ receipt: { auditId: string; result: unknown } }>("select receipt from admin_operations where id = $1", [r.json.receipt.operationId])).rows[0]!.receipt;
    expect(receipt.result).toEqual({
      id: DEEP,
      ref,
      changes: [
        { field: "inputMicroPerToken", before: 3, after: 30 },
        { field: "outputMicroPerToken", before: 6, after: 60 },
        { field: "shelf", before: "on", after: "off" },
      ],
      entry: { inputMicroPerToken: 30, outputMicroPerToken: 60, shelf: "off" },
    });
    const c = await clear(o, DEEP, { inputMicroPerToken: 30, outputMicroPerToken: 60, shelf: "off" });
    expect(c.json.receipt.result.changes).toEqual([
      { field: "inputMicroPerToken", before: 30, after: 3 },
      { field: "outputMicroPerToken", before: 60, after: 6 },
      { field: "shelf", before: "off", after: "on" },
    ]);
    expect((await audit()).at(-1)).toEqual({ command: "siteModel.clear", outcome: "ok", target_ids: [ref], fields: { changed: 3 } });
    // The same operation again: its stored receipt, nothing done twice.
    expect((await post(o, "siteModel.clear", { ...body({ id: DEEP, expected: { inputMicroPerToken: 30, outputMicroPerToken: 60, shelf: "off" } }), operationId: c.json.receipt.operationId })).json).toMatchObject({ replayed: true });
    expect(await reconcile(db)).toMatchObject({ hashMismatch: [], operationWithoutAudit: [] });
  });

  it("refused, changing nothing: without a fresh proof, another role, a model the deployment has not, a route's field, an empty change, a price that is no whole number", async () => {
    const o = await enrolledOwner(app, db);
    expect((await post(o, "siteModel.set", body({ id: FAST, expected: null, fields: { inputMicroPerToken: 2 } }))).json).toMatchObject({ error: "proof_required" });
    expect((await set(o, "vendor/none", null, { inputMicroPerToken: 2 })).json).toMatchObject({ error: "site_model_unknown" });
    for (const fields of [{ baseUrl: "https://elsewhere.example.test/v1" }, { apiKeyEnv: "AUTH_SECRET" }, { maxOutputTokens: 9 }, {}, { inputMicroPerToken: 1.5 }, { outputMicroPerToken: -1 }, { label: "   " }, { tier: "gold" }]) {
      expect((await set(o, FAST, null, fields)).json).toMatchObject({ error: "invalid_input" });
    }
    await db.query("update operators set role = 'support' where id = $1", [o.operatorId]);
    expect((await post(o, "siteModel.set", body({ id: FAST, expected: null, fields: { inputMicroPerToken: 2 } }))).json).toMatchObject({ error: "forbidden" });
    expect((await o.b.call("GET", "/api/admin/site-models")).status).toBe(403);
    await db.query("update operators set role = 'owner' where id = $1", [o.operatorId]);
    expect(await stored()).toEqual([]);
    expect(await priceNow(FAST)).toEqual({ inputMicroPerToken: 1, outputMicroPerToken: 2 });
  });
});
