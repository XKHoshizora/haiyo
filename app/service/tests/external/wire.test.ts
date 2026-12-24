import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { admitExternal } from "../../src/agents/external/admit.ts";
import { parseStanding, writeAsks, type Ask, type WithExternal } from "../../src/agents/external/authority.ts";
import { standingSql } from "../../src/agents/external/kind.ts";
import { createWaitingSeam, expireDue, releaseWaiting, WAITING_COPY } from "../../src/agents/external/waiting.ts";
import { postAsAgent } from "../../src/agents/conversation.ts";
import { actOnTriggered, maybeTrigger } from "../../src/agents/runs.ts";
import { externalViewSql } from "../../src/agents/routes.ts";
import { lockAgent, readOwnedAgent } from "../../src/agents/store.ts";
import { lockConversation } from "../../src/conversations/store.ts";
import { appendSystem, companyLine, companyOf, discloseErrandReceived, discloseProcessor, processorOf, renderNotice } from "../../src/conversations/system.ts";
import { deliver, storeAskNames } from "../../src/errands/deliver.ts";
import { insertMessage } from "../../src/messages/model.ts";
import {
  EXTERNAL_RECEIPT_COLUMN,
  EXTERNAL_VIA_INNER,
  EXTERNAL_VIA_OUTER,
  hasReceiptUpdate,
  LATER_JOINER_DISCLOSE_COLUMN,
  toWireFor,
} from "../../src/messages/read.ts";
import { sendMessage } from "../../src/messages/send.ts";
import { AGENT_PROFILE_COLUMNS, AGENT_PROFILE_JOIN, externalCardColumn, externalMarkOf, setExternalWire, type ExternalWire } from "../../src/messages/principals.ts";
import { circleOf, exactMatch, findAgentCard } from "../../src/principals/search.ts";
import { findAgentByHandle } from "../../src/principals/store.ts";
import { api, befriend, group, signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { useApp } from "../helpers/harness.ts";
import { seedErrand } from "../helpers/errands.ts";
import { seedSocial, SOCIAL_ON } from "../helpers/social.ts";

/**
 * External Agents, task S8 (design 2026-12-01 revision 4, §3.5, §7, §8.3): what everyone is shown of an external Agent — the mark on its
 * public profile, the company line in the notices that introduce it (its join, a later joiner's, a social conversation's disclosure, an
 * errand's card), the processor notice — and what its owner's view and run routes carry. Everything here is behind S8's ONE switch
 * (`setExternalWire`, messages/principals.ts): off — as in production today — every statement and every wire is as before; on, an in-site
 * Agent's wire is the same and its statements differ only by the columns that read the mark.
 */

const { app, db } = useApp({ env: SITE_ENV, agentWorker: false });
const online = new Set<string>();
const wire: ExternalWire = { online: (id) => online.has(id) };
afterEach(() => {
  setExternalWire(null);
  online.clear();
});
/** `fn` with S8's switch on (the integration's wiring stand-in), off after. */
async function on<T>(fn: () => Promise<T>): Promise<T> {
  setExternalWire(wire);
  try {
    return await fn();
  } finally {
    setExternalWire(null);
  }
}

let n = 0;
const tag = () => `${++n}${Math.floor(Math.random() * 1e6)}`;
type Product = "claude_code" | "codex" | "opencode" | "antigravity" | "grok";
interface Ext {
  id: string;
  conversationId: string;
  connectionId: string;
}
/** An external Agent of `owner`'s as migration 103 records one (producer `external`, no model, its connection and its `external_agents` row). */
async function external(owner: Actor, name: string, o: { product?: Product; processor?: string | null; billing?: "key" | "subscription" } = {}): Promise<Ext> {
  const made = (await mustCreateAgent(app, owner, { handle: `wx${tag()}`, name })) as { id: string; conversationId: string };
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [made.id]);
  const product = o.product ?? "claude_code";
  const hosted = product === "grok";
  const c = hosted
    ? await db.query<{ id: string }>("insert into external_connections (owner_id, kind, oauth_client) values ($1, 'oauth', 'client') returning id", [owner.id])
    : await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [owner.id]);
  await db.query(
    "insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form, processor) values ($1, $2, $3, $4, $5, $6, $7, 'full', $8)",
    [made.id, c.rows[0]!.id, product, hosted ? "hosted" : "local", hosted ? "mcp" : "cli", hosted ? "vendor" : (o.billing ?? "key"), hosted ? "unknown" : (o.billing ?? "key"), o.processor ?? null],
  );
  return { id: made.id, conversationId: made.conversationId, connectionId: c.rows[0]!.id };
}
const named = async (who: Actor, name: string) => db.query("update principals set display_name = $2 where id = $1", [who.id, name]);
const addMember = async (by: Actor, g: string, id: string) => {
  const r = await api(app, by, "POST", `/api/conversations/${g}/members`, { principalId: id });
  expect(r.status).toBe(201);
};
/** The texts of the system notices of `conversationId` with event `event`, in order. */
const notices = async (conversationId: string, event: string) =>
  (await db.query<{ text: string }>("select body ->> 'text' as text from messages where conversation_id = $1 and kind = 'system' and body ->> 'event' = $2 order by seq", [conversationId, event])).rows.map((r) => r.text);

/** Every statement sent to the database while `fn` runs, and its result. */
async function recorded<T>(fn: () => Promise<T>): Promise<{ texts: string[]; out: T }> {
  const texts: string[] = [];
  const original = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
    const q = args[0] as string | { text?: string } | undefined;
    const text = typeof q === "string" ? q : q?.text;
    if (typeof text === "string") texts.push(text);
    return (original as (...a: unknown[]) => unknown).apply(this, args);
  } as typeof original;
  try {
    return { out: await fn(), texts };
  } finally {
    pg.Client.prototype.query = original;
  }
}
const locks = (texts: string[]) => texts.filter((s) => /for update|for share|for key share|for no key update/i.test(s));

async function world() {
  const t = tag();
  const [owner, mia, ned] = [await signUp(app, `wo${t}`), await signUp(app, `wm${t}`), await signUp(app, `wd${t}`)];
  await named(owner, "主人甲");
  await named(mia, "米娅");
  const g = await group(app, owner, "外接的群", [mia, ned]);
  return { owner, mia, ned, g };
}

describe("the mark: the public profile carries 「外接 · {产品}」 (§3.5)", () => {
  it("members, /api/sync and a message read show an external Agent's mark to every member; an in-site Agent and a person carry no key; off, nobody does", async () => {
    const w = await world();
    const x = await external(w.owner, "阿外");
    const z = (await mustCreateAgent(app, w.owner, { handle: `wz${tag()}` })) as { id: string };
    await addMember(w.owner, w.g, x.id);
    await addMember(w.owner, w.g, z.id);
    const mark = { product: "claude_code", mark: "外接 · Claude Code" };
    const read = async () => {
      const members = (await api<{ members: Array<Record<string, unknown>> }>(app, w.mia, "GET", `/api/conversations/${w.g}/members`)).json.members;
      const sync = (await api<{ principals: Array<Record<string, unknown>> }>(app, w.mia, "GET", "/api/sync")).json.principals;
      const page = (await api<{ principals: Record<string, Record<string, unknown>> }>(app, w.mia, "GET", `/api/conversations/${w.g}/messages`)).json.principals;
      const of = (list: Array<Record<string, unknown>>, id: string) => list.find((p) => p.id === id)!;
      return { members: [of(members, x.id).external, of(members, z.id).external, of(members, w.mia.id).external], sync: [of(sync, x.id).external, of(sync, z.id).external], page: page[x.id]!.external };
    };
    expect(await on(read)).toEqual({ members: [mark, undefined, undefined], sync: [mark, undefined], page: mark });
    expect(await read()).toEqual({ members: [undefined, undefined, undefined], sync: [undefined, undefined], page: undefined });
  });

  it("IN-SITE AGENTS ARE UNCHANGED: members, /api/sync and a message read of a world of in-site Agents answer the same with the switch off and on; the statements are the same in number and locks, and differ only by the profile's columns and join", async () => {
    const w = await world();
    const z = (await mustCreateAgent(app, w.owner, { handle: `wz${tag()}` })) as { id: string };
    await addMember(w.owner, w.g, z.id);
    const base = { columns: AGENT_PROFILE_COLUMNS, join: AGENT_PROFILE_JOIN };
    const turnedOn = await on(async () => ({ columns: AGENT_PROFILE_COLUMNS, join: AGENT_PROFILE_JOIN }));
    expect(turnedOn.columns).not.toBe(base.columns);
    for (const path of [`/api/conversations/${w.g}/members`, "/api/sync", `/api/conversations/${w.g}/messages`]) {
      const call = () => api(app, w.mia, "GET", path);
      await call();
      const off = await recorded(call);
      const onn = await on(() => recorded(call));
      expect([path, onn.out.status, onn.out.json]).toEqual([path, 200, off.out.json]);
      expect([path, onn.texts.length]).toEqual([path, off.texts.length]);
      expect(locks(onn.texts)).toEqual(locks(off.texts));
      const back = onn.texts.map((s) =>
        s
          .split(turnedOn.columns)
          .join(base.columns)
          .split(turnedOn.join)
          .join(base.join)
          .split(LATER_JOINER_DISCLOSE_COLUMN)
          .join("")
          .split(EXTERNAL_VIA_OUTER)
          .join("")
          .split(EXTERNAL_VIA_INNER)
          .join("")
          .split(EXTERNAL_RECEIPT_COLUMN)
          .join(""),
      );
      expect(back).toEqual(off.texts);
    }
  });
});

// (The Agent named where §8.3 wrote 「它」, review #32 — as the web's EXTERNAL_COPY.company says it.)
describe("the company line (§3.5, §8.3: 「{Agent} 是外接的 {产品}，{Agent} 读到的内容会交给 {公司} 处理和保存。」)", () => {
  it("the line's copy, with the actual processor: the vendor for vendor-fixed products (hosted, key-only, claude_code and codex), else the self-check's, else 「{产品} 背后的公司和模型服务商」", () => {
    expect(companyLine("阿外", { product: "claude_code", processor: "Anthropic" })).toBe("阿外 是外接的 Claude Code，阿外 读到的内容会交给 Anthropic 处理和保存。");
    expect(companyLine("阿外", { product: "claude_code", processor: null })).toBe("阿外 是外接的 Claude Code，阿外 读到的内容会交给 Anthropic 处理和保存。");
    expect(companyLine("阿外", { product: "claude_code", processor: "Somebody" })).toBe("阿外 是外接的 Claude Code，阿外 读到的内容会交给 Anthropic 处理和保存。");
    expect(processorOf({ product: "claude_code", processor: null })).toBe("Anthropic");
    expect(companyOf({ product: "claude_code", processor: null })).toBe("Anthropic");
    // Codex (2026-12-11): the connector's launch fixes the vendor (cli/codex.ts `codexEnv`, `--ignore-user-config`, a forced ChatGPT login).
    expect(companyLine("阿外", { product: "codex", processor: null })).toBe("阿外 是外接的 Codex，阿外 读到的内容会交给 OpenAI 处理和保存。");
    expect(companyLine("阿外", { product: "codex", processor: "Somebody" })).toBe("阿外 是外接的 Codex，阿外 读到的内容会交给 OpenAI 处理和保存。");
    expect(processorOf({ product: "codex", processor: null })).toBe("OpenAI");
    expect(companyLine("阿外", { product: "opencode", processor: null })).toBe("阿外 是外接的 OpenCode，阿外 读到的内容会交给 OpenCode 背后的公司和模型服务商 处理和保存。");
    expect(companyOf({ product: "opencode", processor: null })).not.toContain("它");
    expect(companyLine("阿外", { product: "antigravity", processor: "Somebody" })).toBe("阿外 是外接的 Antigravity，阿外 读到的内容会交给 Google 处理和保存。");
    expect(companyLine("阿外", { product: "grok", processor: null })).toBe("阿外 是外接的 Grok Bot，阿外 读到的内容会交给 xAI 处理和保存。");
  });

  it("member_joined: the external Agent's own join carries its line; a person joining later does NOT repeat the line to existing members; an in-site Agent's join is as before; off, nothing is added", async () => {
    const w = await world();
    const x = await external(w.owner, "阿外", { processor: "Anthropic" });
    const z = (await mustCreateAgent(app, w.owner, { handle: `wz${tag()}`, name: "小内" })) as { id: string };
    const ned = await signUp(app, `wn${tag()}`);
    await named(ned, "奈德");
    await befriend(app, w.owner, ned);
    const line = "阿外 是外接的 Claude Code，阿外 读到的内容会交给 Anthropic 处理和保存。";
    await on(async () => {
      await addMember(w.owner, w.g, x.id);
      await addMember(w.owner, w.g, z.id);
      await addMember(w.owner, w.g, ned.id);
    });
    expect((await notices(w.g, "member_joined")).slice(-3)).toEqual([`主人甲邀请阿外加入了群聊。${line}`, "主人甲邀请小内加入了群聊", "主人甲邀请奈德加入了群聊"]);
    const g2 = await group(app, w.owner, "关着的群", [w.mia, w.ned]);
    await addMember(w.owner, g2, x.id);
    await addMember(w.owner, g2, ned.id);
    expect((await notices(g2, "member_joined")).slice(-2)).toEqual(["主人甲邀请阿外加入了群聊", "主人甲邀请奈德加入了群聊"]);
  });

  it("Finding 6 — later human joiner receives external_processor disclosure ONCE on first open even after 50+ newer messages; existing members see no repeat; rejoining gets it once again", async () => {
    const w = await world();
    const x = await external(w.owner, "阿外", { processor: "Anthropic" });
    const line = "阿外 是外接的 Claude Code，阿外 读到的内容会交给 Anthropic 处理和保存。";
    await on(() => addMember(w.owner, w.g, x.id));

    const newcomer = await signUp(app, `wj${tag()}`);
    await named(newcomer, "新成员");
    await befriend(app, w.owner, newcomer);
    await on(() => addMember(w.owner, w.g, newcomer.id));

    // Human's member_joined carries NO repeated company line and NO system.external.
    const miaBefore = (await on(() => api<{ messages: Array<{ text: string; system?: Record<string, unknown> }> }>(app, w.mia, "GET", `/api/conversations/${w.g}/messages`))).json.messages;
    const humanJoin = miaBefore.filter((m) => m.system?.event === "member_joined").at(-1)!;
    expect(humanJoin.text).toBe("主人甲邀请新成员加入了群聊");
    expect("external" in (humanJoin.system ?? {})).toBe(false);
    expect(miaBefore.filter((m) => m.system?.event === "external_processor")).toEqual([]);

    // 55 newer messages push newcomer's member_joined off the default 50-message first page.
    await db.tx(async (t) => {
      await lockConversation(t, w.g);
      for (let i = 1; i <= 55; i++) await insertMessage(t, w.g, w.owner.id, "text", { text: `msg-${i}` }, null);
    });

    // Existing member mia still gets no first-open disclosure.
    const miaAfter = (await on(() => api<{ messages: Array<{ system?: Record<string, unknown> }> }>(app, w.mia, "GET", `/api/conversations/${w.g}/messages`))).json.messages;
    expect(miaAfter.filter((m) => m.system?.event === "external_processor")).toEqual([]);

    // Newcomer's FIRST open: receives external_processor for X, principals[x.id] carries its mark, and nextBefore points at the first real message.
    const open1 = (
      await on(() =>
        api<{ messages: Array<{ seq: number; text: string; system?: Record<string, unknown> }>; nextBefore: number | null; principals: Record<string, Record<string, unknown>> }>(
          app,
          newcomer,
          "GET",
          `/api/conversations/${w.g}/messages`,
        ),
      )
    ).json;
    const disclosed1 = open1.messages.filter((m) => m.system?.event === "external_processor");
    expect(disclosed1).toHaveLength(1);
    expect(disclosed1[0]).toMatchObject({
      text: line,
      system: { event: "external_processor", actorId: x.id, agentId: x.id, external: { agentId: x.id, product: "claude_code", processor: "Anthropic" } },
    });
    expect(open1.principals[x.id]?.external).toEqual({ product: "claude_code", mark: "外接 · Claude Code" });
    const firstReal = open1.messages.find((m) => m.system?.event !== "external_processor")!;
    expect(open1.nextBefore).toBe(firstReal.seq);

    // Second open of the SAME membership: NOT delivered again.
    const open2 = (await on(() => api<{ messages: Array<{ system?: Record<string, unknown> }> }>(app, newcomer, "GET", `/api/conversations/${w.g}/messages`))).json;
    expect(open2.messages.filter((m) => m.system?.event === "external_processor")).toEqual([]);

    // Leave and rejoin: a NEW membership receives the disclosure ONCE on its first open (even after 55 newer messages).
    expect((await api(app, newcomer, "DELETE", `/api/conversations/${w.g}/members/${newcomer.id}`)).status).toBe(200);
    await on(() => addMember(w.owner, w.g, newcomer.id));
    await db.tx(async (t) => {
      await lockConversation(t, w.g);
      for (let i = 1; i <= 55; i++) await insertMessage(t, w.g, w.owner.id, "text", { text: `rejoin-${i}` }, null);
    });
    const reopen1 = (await on(() => api<{ messages: Array<{ text: string; system?: Record<string, unknown> }> }>(app, newcomer, "GET", `/api/conversations/${w.g}/messages`))).json;
    expect(reopen1.messages.filter((m) => m.system?.event === "external_processor").map((m) => m.text)).toEqual([line]);
    const reopen2 = (await on(() => api<{ messages: Array<{ system?: Record<string, unknown> }> }>(app, newcomer, "GET", `/api/conversations/${w.g}/messages`))).json;
    expect(reopen2.messages.filter((m) => m.system?.event === "external_processor")).toEqual([]);
  });

  it("social_opened carries the line of each external Agent of the conversation; an in-site one's disclosure is as before", async () => {
    const owner = await signUp(app, `so${tag()}`);
    const visitor = await signUp(app, `sv${tag()}`);
    await named(owner, "主人乙");
    const x = await external(owner, "阿外", { product: "grok" });
    const z = (await mustCreateAgent(app, owner, { handle: `wz${tag()}` })) as { id: string };
    const s = await on(() => seedSocial(app, { owner, agentId: x.id, visitor }));
    expect(await notices(s.conversationId, "social_opened")).toEqual(["这是主人乙的 Agent。主人乙能看到你们的对话，也可能插话。阿外 是外接的 Grok Bot，阿外 读到的内容会交给 xAI 处理和保存。"]);
    const other = await signUp(app, `sw${tag()}`);
    const s2 = await on(() => seedSocial(app, { owner, agentId: z.id, visitor: other }));
    expect(await notices(s2.conversationId, "social_opened")).toEqual(["这是主人乙的 Agent。主人乙能看到你们的对话，也可能插话。"]);
  });

  it("Finding 1 — member_joined and social_opened carry system.external {agentId, product, processor} (and array when two external Agents share a social_opened); in-site notices carry no external key", async () => {
    const w = await world();
    const x = await external(w.owner, "阿外", { processor: "Anthropic" });
    const u = await external(w.owner, "阿未", { product: "opencode", processor: null });
    const z = (await mustCreateAgent(app, w.owner, { handle: `wz${tag()}`, name: "小内" })) as { id: string };
    await on(async () => {
      await addMember(w.owner, w.g, x.id);
      await addMember(w.owner, w.g, u.id);
      await addMember(w.owner, w.g, z.id);
    });
    const page = (await api<{ messages: Array<{ text: string; system?: Record<string, unknown> }> }>(app, w.mia, "GET", `/api/conversations/${w.g}/messages`)).json.messages;
    const joins = page.filter((m) => m.system?.event === "member_joined").slice(-3);
    expect(joins[0]!.system?.external).toEqual({ agentId: x.id, product: "claude_code", processor: "Anthropic" });
    expect(joins[1]!.system?.external).toEqual({ agentId: u.id, product: "opencode", processor: null });
    expect("external" in (joins[2]!.system ?? {})).toBe(false);

    const visitor = await signUp(app, `sv1${tag()}`);
    const gHosted = await external(w.owner, "阿托", { product: "grok" });
    const s1 = await on(() => seedSocial(app, { owner: w.owner, agentId: gHosted.id, visitor }));
    const s1Msgs = (await api<{ messages: Array<{ system?: Record<string, unknown> }> }>(app, visitor, "GET", `/api/conversations/${s1.conversationId}/messages`)).json.messages;
    expect(s1Msgs.find((m) => m.system?.event === "social_opened")?.system?.external).toEqual({ agentId: gHosted.id, product: "grok", processor: "xAI" });

    // Two external Agents in one social_opened (an errand thread): metadata for BOTH affected Agents.
    const both = await on(() =>
      db.tx(async (t) => {
        await lockConversation(t, w.g);
        return appendSystem(t, w.g, { event: "social_opened", actorId: x.id, agentIds: [x.id, u.id], ownerIds: [w.owner.id] });
      }),
    );
    expect(both.body.external).toEqual([
      { agentId: x.id, product: "claude_code", processor: "Anthropic" },
      { agentId: u.id, product: "opencode", processor: null },
    ]);
  });

  it("errand_received (B's card, rendered by system.ts): the line beside an external initiator; an in-site errand's card as before; off, nothing is added", async () => {
    const [a, b] = [await signUp(app, `ea${tag()}`), await signUp(app, `eb${tag()}`)];
    await named(a, "甲");
    await named(b, "乙");
    const x = await external(a, "阿外", { product: "opencode", processor: "OpenAI" });
    const y = (await mustCreateAgent(app, b, { handle: `wy${tag()}`, name: "乙助" })) as { id: string; conversationId: string };
    const e = await seedErrand(app, { a, b, state: "open", x: x.id, y: y.id });
    const card = { event: "errand_received" as const, actorId: y.id, errandId: e.errand.id };
    expect(await on(() => renderNotice(db, y.conversationId, card))).toBe("甲的阿外替甲来找乙助谈一件事。阿外 是外接的 OpenCode，阿外 读到的内容会交给 OpenAI 处理和保存。");
    expect(await renderNotice(db, y.conversationId, card)).toBe("甲的阿外替甲来找乙助谈一件事");
    const plain = await seedErrand(app, { a, b, state: "open", y: y.id });
    expect(await on(() => renderNotice(db, y.conversationId, { ...card, errandId: plain.errand.id }))).toMatch(/^甲的.+替甲来找乙助谈一件事$/);
  });

  it("Finding 2 (S8 formatter for S7) — discloseErrandReceived retains saved ask names after rename, omits deleted Agents, supports two external Agents, returns system.external metadata, and makes zero queries when S8 is off", async () => {
    const [a, b] = [await signUp(app, `ef1${tag()}`), await signUp(app, `ef2${tag()}`)];
    await named(a, "甲");
    await named(b, "乙");
    const x = await external(a, "旧阿外", { product: "opencode", processor: "OpenAI" });
    const y = await external(b, "旧乙外", { product: "grok" });
    const e = await seedErrand(app, { a, b, state: "open", x: x.id, y: y.id });
    await db.query("update principals set display_name = '新阿外' where id = $1", [x.id]);
    await db.query("update principals set display_name = '新乙外' where id = $1", [y.id]);
    const sentence = "甲的旧阿外替甲来找旧乙外谈一件事";

    // S8 off: zero statements, sentence unchanged, no external metadata.
    const off = await recorded(() => discloseErrandReceived(db, e.errand.id, sentence, { x: "旧阿外", y: "旧乙外" }));
    expect(off.texts).toEqual([]);
    expect(off.out).toEqual({ text: sentence });

    // S8 on with both external and saved names: retains 旧阿外 and 旧乙外 (NOT the renamed names).
    const both = await on(() => discloseErrandReceived(db, e.errand.id, sentence, { x: "旧阿外", y: "旧乙外" }));
    expect(both).toEqual({
      text: `${sentence}。旧阿外 是外接的 OpenCode，旧阿外 读到的内容会交给 OpenAI 处理和保存。旧乙外 是外接的 Grok Bot，旧乙外 读到的内容会交给 xAI 处理和保存。`,
      external: [
        { agentId: x.id, product: "opencode", processor: "OpenAI" },
        { agentId: y.id, product: "grok", processor: "xAI" },
      ],
    });

    // Deleted initiator (`x: null`): omits initiator line, keeps target line and single-object metadata.
    const onlyY = await on(() => discloseErrandReceived(db, e.errand.id, "甲的某人替甲来找旧乙外谈一件事", { x: null, y: "旧乙外" }));
    expect(onlyY).toEqual({
      text: "甲的某人替甲来找旧乙外谈一件事。旧乙外 是外接的 Grok Bot，旧乙外 读到的内容会交给 xAI 处理和保存。",
      external: { agentId: y.id, product: "grok", processor: "xAI" },
    });

    // appendSystem for errand_received also carries system.external.
    const appended = await on(() =>
      db.tx(async (t) => {
        await lockConversation(t, y.conversationId);
        return appendSystem(t, y.conversationId, { event: "errand_received", actorId: y.id, errandId: e.errand.id });
      }),
    );
    expect(appended.body.external).toEqual([
      { agentId: x.id, product: "opencode", processor: "OpenAI" },
      { agentId: y.id, product: "grok", processor: "xAI" },
    ]);
  });

  it("Finding 2 (EI-6, errands/deliver.ts through the one formatter) — actual errand delivery with saved ask names carries the company line", async () => {
    const [a, b] = [await signUp(app, `ed1${tag()}`), await signUp(app, `ed2${tag()}`)];
    await named(a, "甲");
    await named(b, "乙");
    const x = await external(a, "旧阿外", { product: "opencode", processor: "OpenAI" });
    const y = (await mustCreateAgent(app, b, { handle: `wy${tag()}`, name: "乙助" })) as { id: string; conversationId: string };
    const e = await seedErrand(app, { a, b, state: "open", x: x.id, y: y.id });
    await storeAskNames(db, e.errand.id);
    await db.query("update principals set display_name = '新阿外' where id = $1", [x.id]);
    await db.query(
      "insert into errand_deliveries (errand_id, owner_id, agent_id, kind, code, n) values ($1, $2, $3, 'received', '', 0)",
      [e.errand.id, b.id, y.id],
    );
    await on(() => deliver({ db, log: { info: () => {}, error: () => {} } }, e.errand.id));
    const got = await notices(y.conversationId, "errand_received");
    expect(got.at(-1)).toBe("甲的旧阿外替甲来找乙助谈一件事。旧阿外 是外接的 OpenCode，旧阿外 读到的内容会交给 OpenAI 处理和保存。");
  });

  it("EI-6 — the delivered card's body carries system.external as appendSystem's does; a deleted initiator gets no line; with the switch off the card is the sentence alone, by the same statements", async () => {
    const [a, b] = [await signUp(app, `ee1${tag()}`), await signUp(app, `ee2${tag()}`)];
    await named(a, "甲");
    await named(b, "乙");
    const x = await external(a, "旧阿外", { product: "opencode", processor: "OpenAI" });
    const y = (await mustCreateAgent(app, b, { handle: `wy${tag()}`, name: "乙助" })) as { id: string; conversationId: string };
    const deliverReceived = async (errandId: string, switched: boolean) => {
      await db.query("insert into errand_deliveries (errand_id, owner_id, agent_id, kind, code, n) values ($1, $2, $3, 'received', '', 0)", [errandId, b.id, y.id]);
      const run = () => deliver({ db, log: { info: () => {}, error: () => {} } }, errandId);
      const r = switched ? await on(() => recorded(run)) : await recorded(run);
      const body = (
        await db.query<{ body: Record<string, unknown> }>(
          "select body from messages where conversation_id = $1 and kind = 'system' and body ->> 'event' = 'errand_received' and body ->> 'errandId' = $2",
          [y.conversationId, errandId],
        )
      ).rows[0]!.body;
      // One open errand per pair: this one ends (as seedErrand writes an ended one) before the next is seeded.
      await db.query("update errands set state = 'ended', end_reason = 'withdrawn' where id = $1", [errandId]);
      return { body, texts: r.texts };
    };
    const seeded = async () => {
      const e = await seedErrand(app, { a, b, state: "open", x: x.id, y: y.id });
      await storeAskNames(db, e.errand.id);
      return e.errand.id;
    };
    const lit = await deliverReceived(await seeded(), true);
    expect(lit.body).toMatchObject({
      text: "甲的旧阿外替甲来找乙助谈一件事。旧阿外 是外接的 OpenCode，旧阿外 读到的内容会交给 OpenAI 处理和保存。",
      external: { agentId: x.id, product: "opencode", processor: "OpenAI" },
    });
    const dark = await deliverReceived(await seeded(), false);
    expect(dark.body.text).toBe("甲的旧阿外替甲来找乙助谈一件事");
    expect("external" in dark.body).toBe(false);
    // Off: the formatter adds no statement (it returns before reading); on, it adds exactly its one read.
    expect(lit.texts.length).toBe(dark.texts.length + 1);
    // The initiator deleted since the ask: its name in the sentence, no line and no metadata for it.
    const gone = await seeded();
    await db.query("update agents set deleted_at = now() where principal_id = $1", [x.id]);
    const after = await deliverReceived(gone, true);
    expect(after.body.text).toBe("甲的旧阿外替甲来找乙助谈一件事");
    expect("external" in after.body).toBe(false);
  });

  it("Social notices include the lines of the external Agents among the ids, in the order given; none for in-site Agents and people", async () => {
    const owner = await signUp(app, `eo${tag()}`);
    const x = await external(owner, "阿外", { product: "opencode", processor: "OpenAI" });
    const y = await external(owner, "阿二", { product: "antigravity" });
    const z = (await mustCreateAgent(app, owner, { handle: `wz${tag()}` })) as { id: string };
    const event = { event: "social_opened" as const, actorId: x.id, agentIds: [y.id, z.id, owner.id, x.id], ownerIds: [owner.id] };
    const plain = await renderNotice(db, x.conversationId, event);
    expect(await on(() => renderNotice(db, x.conversationId, event))).toBe([
      plain,
      "阿二 是外接的 Antigravity，阿二 读到的内容会交给 Google 处理和保存。",
      "阿外 是外接的 OpenCode，阿外 读到的内容会交给 OpenAI 处理和保存。",
    ].join(""));
  });

  it("IN-SITE AGENTS ARE UNCHANGED: an in-site Agent's join renders the same sentence with the switch off and on, and only the notice's one names statement differs", async () => {
    const w = await world();
    const [a, b] = [await mustCreateAgent(app, w.owner, { handle: `wz${tag()}` }), await mustCreateAgent(app, w.owner, { handle: `wy${tag()}` })];
    const off = await recorded(() => api(app, w.owner, "POST", `/api/conversations/${w.g}/members`, { principalId: a.id }));
    const onn = await on(() => recorded(() => api(app, w.owner, "POST", `/api/conversations/${w.g}/members`, { principalId: b.id })));
    expect([off.out.status, onn.out.status]).toEqual([201, 201]);
    expect(onn.texts.length).toBe(off.texts.length);
    expect(locks(onn.texts)).toEqual(locks(off.texts));
    const differing = onn.texts.map((s, i) => [off.texts[i], s]).filter(([o, s]) => o !== s);
    expect(differing.map(([o]) => o)).toEqual(["select id, display_name from principals where id = any($1::uuid[])"]);
    const [ta, tb] = await notices(w.g, "member_joined").then((l) => l.slice(-2));
    expect(tb).toBe(ta!.replace(a.name as string, b.name as string));
  });
});

describe("the processor notice (§3.5: event `external_processor`, once in each conversation the Agent is a member of)", () => {
  it("a changed company is told once in each conversation the Agent was in before the change; again with the same processor, nothing; a conversation joined after the change is not told again; a lost notice is posted by the next call", async () => {
    const w = await world();
    const x = await external(w.owner, "阿外", { product: "opencode" });
    await addMember(w.owner, w.g, x.id);
    const posted = await discloseProcessor(db, x.id, "OpenAI");
    const line = "阿外 是外接的 OpenCode，阿外 读到的内容会交给 OpenAI 处理和保存。";
    expect(posted.map((m) => m.conversationId).sort()).toEqual([w.g, x.conversationId].sort());
    expect(posted.map((m) => [m.body.event, m.body.agentId, m.body.external, m.body.text])).toEqual(
      posted.map(() => ["external_processor", x.id, { agentId: x.id, product: "opencode", processor: "OpenAI" }, line]),
    );
    expect("company" in posted[0]!.body || "product" in posted[0]!.body).toBe(false);
    expect((await db.query("select processor from external_agents where agent_id = $1", [x.id])).rows).toEqual([{ processor: "OpenAI" }]);
    expect(await discloseProcessor(db, x.id, "OpenAI")).toEqual([]);
    expect(await notices(w.g, "external_processor")).toEqual([line]);
    // A later group: its join already says OpenAI; the next change is told there too.
    const g2 = await group(app, w.owner, "后来的群", [w.mia, w.ned]);
    await on(() => addMember(w.owner, g2, x.id));
    expect(await discloseProcessor(db, x.id, "OpenAI")).toEqual([]);
    expect(await notices(g2, "external_processor")).toEqual([]);
    // A notice lost (the process stopped after the change was stored): the next call posts it, only where it is missing.
    await db.query("delete from messages where conversation_id = $1 and body ->> 'event' = 'external_processor'", [w.g]);
    expect((await discloseProcessor(db, x.id, "OpenAI")).map((m) => m.conversationId)).toEqual([w.g]);
    expect(await notices(x.conversationId, "external_processor")).toEqual([line]);
    const changed = await discloseProcessor(db, x.id, "Azure");
    expect(changed.map((m) => m.conversationId).sort()).toEqual([w.g, g2, x.conversationId].sort());
  });

  it("a processor that does not change the company (a vendor-fixed product: hosted, key-only, claude_code or codex) is stored and tells nobody; an Agent that is not external: nothing", async () => {
    const w = await world();
    const x = await external(w.owner, "阿外", { product: "grok" });
    await addMember(w.owner, w.g, x.id);
    expect(await discloseProcessor(db, x.id, "Somebody")).toEqual([]);
    expect((await db.query("select processor from external_agents where agent_id = $1", [x.id])).rows).toEqual([{ processor: "Somebody" }]);
    const cc = await external(w.owner, "克劳", { product: "claude_code", processor: null });
    await addMember(w.owner, w.g, cc.id);
    expect(await discloseProcessor(db, cc.id, "Somebody")).toEqual([]);
    expect((await db.query("select processor from external_agents where agent_id = $1", [cc.id])).rows).toEqual([{ processor: "Somebody" }]);
    const cx = await external(w.owner, "扣克", { product: "codex", processor: null });
    await addMember(w.owner, w.g, cx.id);
    expect(await discloseProcessor(db, cx.id, "Somebody")).toEqual([]);
    expect((await db.query("select processor from external_agents where agent_id = $1", [cx.id])).rows).toEqual([{ processor: "Somebody" }]);
    const z = (await mustCreateAgent(app, w.owner, { handle: `wz${tag()}` })) as { id: string };
    expect(await discloseProcessor(db, z.id, "OpenAI")).toEqual([]);
  });

  it("the notice is rendered and read as any notice: its sentence names the Agent as it is now; its event goes to every reader", async () => {
    const w = await world();
    const x = await external(w.owner, "阿外", { product: "opencode" });
    await addMember(w.owner, w.g, x.id);
    await discloseProcessor(db, x.id, "OpenAI");
    const page = (await api<{ messages: Array<{ text: string; system?: Record<string, unknown> }> }>(app, w.mia, "GET", `/api/conversations/${w.g}/messages`)).json.messages;
    expect(page.at(-1)).toMatchObject({
      text: "阿外 是外接的 OpenCode，阿外 读到的内容会交给 OpenAI 处理和保存。",
      system: { event: "external_processor", actorId: x.id, agentId: x.id, external: { agentId: x.id, product: "opencode", processor: "OpenAI" } },
    });
    expect("company" in (page.at(-1)?.system ?? {}) || "product" in (page.at(-1)?.system ?? {})).toBe(false);
    // Changing back to unreadable (null) emits processor: null and the fallback company line.
    const unreadable = await discloseProcessor(db, x.id, null);
    expect(unreadable.find((m) => m.conversationId === w.g)?.body).toMatchObject({
      event: "external_processor",
      agentId: x.id,
      external: { agentId: x.id, product: "opencode", processor: null },
      text: "阿外 是外接的 OpenCode，阿外 读到的内容会交给 OpenCode 背后的公司和模型服务商 处理和保存。",
    });
    expect(await renderNotice(db, w.g, { event: "member_joined", actorId: w.owner.id, principalId: w.mia.id })).toBe("主人甲邀请米娅加入了群聊");
  });
});

describe("the owner's view (`agents/routes.ts` toView: `external {…, form, billingSeen, bound, online, processor}`)", () => {
  const view = (who: Actor, id: string) => api<Record<string, unknown>>(app, who, "GET", `/api/agents/${id}`);

  it("GET carries what the 连接 card shows: product, mark, family, route, form and why, billing declared and seen, bound, online (by connectionId, never agentId), processor, version, machine, schedule; revoked: not bound, not online; off: no key (Finding 4)", async () => {
    const owner = await signUp(app, `vo${tag()}`);
    const x = await external(owner, "阿外", { processor: "Anthropic" });
    await db.query("update external_connections set client_version = '0.4.2', machine = 'MacBook-Pro' where id = $1", [x.connectionId]);
    await db.query("update external_agents set schedule = '[\"09:00\",\"21:00\"]'::jsonb where agent_id = $1", [x.id]);
    const expected = {
      product: "claude_code",
      mark: "外接 · Claude Code",
      family: "local",
      route: "cli",
      form: "full",
      formWhy: null,
      billing: "key",
      billingSeen: "key",
      bound: true,
      online: false,
      processor: "Anthropic",
      version: "0.4.2",
      machine: "MacBook-Pro",
      schedule: ["09:00", "21:00"],
      checkFailed: false,
      keyRefused: false,
      // (The plugin page's own chat, migration 126: never granted to a command-line product.)
      ownerChat: false,
    };
    const first = (await on(() => view(owner, x.id))).json.external as Record<string, unknown>;
    expect(first).toEqual(expected);
    expect("connectionId" in first).toBe(false);
    // Its computer's self-check failed (review #31: hub.ts keeps it on the connection until a check passes): bound, yet the card knows.
    await db.query("update external_connections set check_failed = 'self_check_failed' where id = $1", [x.connectionId]);
    expect((await on(() => view(owner, x.id))).json.external).toEqual({ ...expected, checkFailed: true });
    // Its window's key refused (key billing D6): told apart from a failed check — the card says which.
    await db.query("update external_connections set check_failed = 'key_refused' where id = $1", [x.connectionId]);
    expect((await on(() => view(owner, x.id))).json.external).toEqual({ ...expected, keyRefused: true });
    await db.query("update external_connections set check_failed = null where id = $1", [x.connectionId]);
    // Passing agentId into online must NOT mark the Agent online: S2's hub.online takes connectionId.
    online.add(x.id);
    expect((await on(() => view(owner, x.id))).json.external).toEqual({ ...expected, online: false });
    online.clear();
    online.add(x.connectionId);
    expect((await on(() => view(owner, x.id))).json.external).toEqual({ ...expected, online: true });
    await db.query("update external_connections set revoked_at = now() where id = $1", [x.connectionId]);
    expect((await on(() => view(owner, x.id))).json.external).toEqual({ ...expected, bound: false, online: false });
    expect("external" in (await view(owner, x.id)).json).toBe(false);
    // Hosted Agent: version/machine null, schedule [].
    const h = await external(owner, "阿托管", { product: "grok" });
    expect((await on(() => view(owner, h.id))).json.external).toMatchObject({
      product: "grok",
      family: "hosted",
      processor: "xAI",
      version: null,
      machine: null,
      schedule: [],
    });
  });

  it("Finding 7a — GET /api/agents carries the owner external projection for external Agents and omits it for in-site Agents; off, none; in-site list statements unchanged", async () => {
    const owner = await signUp(app, `vl${tag()}`);
    const x = await external(owner, "阿外", { processor: "Anthropic" });
    await db.query("update external_connections set client_version = '0.5.0', machine = 'Workstation' where id = $1", [x.connectionId]);
    await db.query("update external_agents set schedule = '[\"10:00\"]'::jsonb where agent_id = $1", [x.id]);
    const z = (await mustCreateAgent(app, owner, { handle: `wz${tag()}`, model: { source: "site", id: "fast" } })) as { id: string };
    online.add(x.connectionId);
    const listOn = (await on(() => api<{ agents: Array<Record<string, unknown>> }>(app, owner, "GET", "/api/agents"))).json.agents;
    const xRow = listOn.find((a) => a.id === x.id)!;
    const zRow = listOn.find((a) => a.id === z.id)!;
    expect(xRow.external).toMatchObject({
      product: "claude_code",
      mark: "外接 · Claude Code",
      online: true,
      version: "0.5.0",
      machine: "Workstation",
      schedule: ["10:00"],
    });
    expect("external" in zRow).toBe(false);
    const listOff = (await api<{ agents: Array<Record<string, unknown>> }>(app, owner, "GET", "/api/agents")).json.agents;
    expect("external" in listOff.find((a) => a.id === x.id)!).toBe(false);

    // Pure in-site owner list with a model: exact same answer, statements and locks with S8 off and on.
    const siteOwner = await signUp(app, `vs${tag()}`);
    await mustCreateAgent(app, siteOwner, { handle: `wz${tag()}`, model: { source: "site", id: "fast" } });
    const call = () => api(app, siteOwner, "GET", "/api/agents");
    await call();
    const off = await recorded(call);
    const onn = await on(() => recorded(call));
    expect([onn.out.status, onn.out.json]).toEqual([200, off.out.json]);
    expect(onn.texts).toEqual(off.texts);
    expect(locks(onn.texts)).toEqual(locks(off.texts));
  });

  it("Finding 7b helpers (principals.ts): externalCardColumn + externalMarkOf project an external Agent's mark with S8 on and add no SQL with S8 off", async () => {
    const owner = await signUp(app, `vh${tag()}`);
    const x = await external(owner, "阿外", { product: "codex" });
    const z = (await mustCreateAgent(app, owner, { handle: `wz${tag()}` })) as { id: string };
    expect(externalCardColumn("a")).toBe("");
    expect(externalMarkOf(null)).toEqual({});
    expect(externalMarkOf("codex")).toEqual({ external: { product: "codex", mark: "外接 · Codex" } });
    const rows = await on(async () =>
      (await db.query<{ id: string; agent_product: "codex" | null }>(`select a.principal_id as id${externalCardColumn("a")} from agents a where a.principal_id = any($1::uuid[])`, [[x.id, z.id]])).rows,
    );
    expect(externalMarkOf(rows.find((r) => r.id === x.id)?.agent_product)).toEqual({ external: { product: "codex", mark: "外接 · Codex" } });
    expect(externalMarkOf(rows.find((r) => r.id === z.id)?.agent_product)).toEqual({});
  });

  it("Finding 7b (EI-7, principals/store.ts + principals/search.ts) — public Agent card carries external mark", async () => {
    const owner = await signUp(app, `vc${tag()}`);
    const viewer = await signUp(app, `vv${tag()}`);
    await befriend(app, owner, viewer);
    const x = await external(owner, "阿外");
    await db.query("update agents set contact_policy = 'contacts' where principal_id = $1", [x.id]);
    const card = await on(() => findAgentCard(db, x.id, viewer.id, SOCIAL_ON));
    expect((card as unknown as Record<string, unknown>)?.external).toEqual({ product: "claude_code", mark: "外接 · Claude Code" });
  });

  it("EI-7 — every query that answers the card (by id, by full handle, a person's Agents, the circle) carries the mark of an external Agent and none for an in-site one; off, no key and the very same statements", async () => {
    const owner = await signUp(app, `vk${tag()}`);
    const viewer = await signUp(app, `vw${tag()}`);
    await befriend(app, owner, viewer);
    const x = await external(owner, "阿外卡");
    const z = (await mustCreateAgent(app, owner, { handle: `wz${tag()}`, name: "阿内卡" })) as { id: string };
    await db.query("update agents set contact_policy = 'contacts' where principal_id = any($1::uuid[])", [[x.id, z.id]]);
    const ownerHandle = (await db.query<{ h: string }>("select handle::text as h from principals where id = $1", [owner.id])).rows[0]!.h;
    const config = { ...SOCIAL_ON, agentTiers: app.deps.config.agentTiers };
    const mark = { product: "claude_code", mark: "外接 · Claude Code" };
    const read = async () => {
      const byId = await findAgentCard(db, x.id, viewer.id, config);
      const handle = byId!.handle;
      const byHandle = await findAgentByHandle(db, handle, viewer.id, config);
      const person = await exactMatch(db, viewer.id, ownerHandle, config);
      const agents = person && "agents" in person ? person.agents : [];
      const circle = await circleOf(db, viewer.id, "阿", config);
      const ext = (c: unknown) => (c as Record<string, unknown> | undefined)?.external;
      const keyed = (list: readonly unknown[], id: string) => list.find((c) => (c as { id: string }).id === id) as object | undefined;
      return {
        byId: ext(byId),
        byHandle: ext(byHandle),
        person: [ext(keyed(agents, x.id)), "external" in (keyed(agents, z.id) as object)],
        circle: [ext(keyed(circle, x.id)), "external" in (keyed(circle, z.id) as object), "external" in (keyed(circle, owner.id) ?? {})],
      };
    };
    expect(await on(read)).toEqual({ byId: mark, byHandle: mark, person: [mark, false], circle: [mark, false, false] });
    expect(await read()).toEqual({ byId: undefined, byHandle: undefined, person: [undefined, false], circle: [undefined, false, false] });
    const off = await recorded(read);
    const onn = await on(() => recorded(read));
    expect(onn.texts.length).toBe(off.texts.length);
    const column = (() => {
      setExternalWire(wire);
      try {
        return externalCardColumn("a");
      } finally {
        setExternalWire(null);
      }
    })();
    expect(onn.texts.map((s) => s.split(column).join(""))).toEqual(off.texts);
  });

  it("PATCH, pause and appellations answer the view with `external`; what an external Agent is not offered (a model, proactive, 悄悄告诉我, 联网搜索) is refused 409 not_offered and nothing changes", async () => {
    const owner = await signUp(app, `vp${tag()}`);
    const x = await external(owner, "阿外");
    await db.query("update agents set whisper_elsewhere = false, web_search = false where principal_id = $1", [x.id]);
    const patched = await on(() => api<Record<string, unknown>>(app, owner, "PATCH", `/api/agents/${x.id}`, { name: "新名字" }));
    expect([patched.status, patched.json.name, (patched.json.external as { product: string }).product]).toEqual([200, "新名字", "claude_code"]);
    for (const body of [{ model: { source: "site", id: "fast" } }, { proactive: true }, { whisperElsewhere: true }, { webSearch: true }]) {
      const r = await on(() => api(app, owner, "PATCH", `/api/agents/${x.id}`, body));
      expect([JSON.stringify(body), r.status, (r.json as { error: string }).error]).toEqual([JSON.stringify(body), 409, "not_offered"]);
    }
    expect((await db.query("select model_source, proactive, whisper_elsewhere, web_search from agents where principal_id = $1", [x.id])).rows).toEqual([
      { model_source: null, proactive: false, whisper_elsewhere: false, web_search: false },
    ]);
    const paused = await on(() => api<Record<string, unknown>>(app, owner, "POST", `/api/agents/${x.id}/pause`));
    expect([paused.status, paused.json.paused, (paused.json.external as { bound: boolean }).bound]).toEqual([200, true, true]);
    const friend = await signUp(app, `vf${tag()}`);
    await befriend(app, owner, friend);
    const named = await on(() => api<Record<string, unknown>>(app, owner, "PUT", `/api/agents/${x.id}/appellations/${friend.id}`, { appellation: "老朋友" }));
    expect([named.status, (named.json.external as { product: string } | undefined)?.product]).toEqual([200, "claude_code"]);
  });

  it("IN-SITE AGENTS ARE UNCHANGED: GET, PATCH and pause of an in-site Agent answer the same with the switch off and on; the statements differ only by the owner query's and the locked query's view column", async () => {
    const owner = await signUp(app, `vi${tag()}`);
    const z = (await mustCreateAgent(app, owner, { handle: `wz${tag()}` })) as { id: string };
    const column = `, ${externalViewSql("p.id")} as external`;
    const calls: Array<[string, () => Promise<{ status: number; json: unknown }>, number]> = [
      ["get", () => view(owner, z.id), 1],
      ["patch", () => api(app, owner, "PATCH", `/api/agents/${z.id}`, { intro: "你好" }), 2],
      ["resume", () => api(app, owner, "POST", `/api/agents/${z.id}/resume`), 2],
    ];
    for (const [what, call, columns] of calls) {
      await call();
      const off = await recorded(call);
      const onn = await on(() => recorded(call));
      expect([what, onn.out.status, onn.out.json]).toEqual([what, 200, off.out.json]);
      expect([what, onn.texts.length, onn.texts.filter((s, i) => s !== off.texts[i]).length]).toEqual([what, off.texts.length, columns]);
      expect(onn.texts.map((s) => s.replace(column, ""))).toEqual(off.texts);
      expect(locks(onn.texts.map((s) => s.replace(column, "")))).toEqual(locks(off.texts));
    }
  });
});

describe("the run routes (`agents/run-routes.ts`)", () => {
  /** A failed reply run of `agentId` in `c` answering message `seq` (an owner's own message unless `caller` says otherwise). */
  async function failed(agentId: string, owner: Actor, c: string, seq: number, caller: { id: string; lane: "own" | "others" } = { id: owner.id, lane: "own" }): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by)
       values ('reply', $1, $2, $3, 'queued', $4, $5, $6::bigint[], $6[1], 'human') returning id`,
      [c, agentId, owner.id, caller.lane, caller.id, [seq]],
    );
    const id = rows[0]!.id;
    const ask: Ask =
      caller.lane === "own"
        ? { seq, rev: null, kind: "owner_message", authorisedBy: owner.id, caller, via: "human", errand: null }
        : { seq, rev: null, kind: "key", authorisedBy: null, caller, via: "human", errand: null };
    const isExternal = (await db.query("select 1 from agents where principal_id = $1 and producer = 'external'", [agentId])).rowCount === 1;
    if (isExternal) await db.tx((t) => writeAsks(t, id, [ask], "new"));
    await db.query("update agent_runs set status = 'failed', error = 'agent_no_answer', started_at = now(), finished_at = now() where id = $1", [id]);
    return id;
  }
  const say = (c: string, who: string, text: string) => db.tx(async (t) => (await lockConversation(t, c), (await insertMessage(t, c, who, "text", { text }, null)).seq));

  it("GET …/run in an external Agent's own conversation: 重试 offered while it can reply (bound, `canReply`), not once its connection is revoked; off, as before (no model: none)", async () => {
    const owner = await signUp(app, `ro${tag()}`);
    const x = await external(owner, "阿外");
    const runId = await failed(x.id, owner, x.conversationId, await say(x.conversationId, owner.id, "你好"));
    const run = () => api<{ run: { id: string; retryable: boolean } }>(app, owner, "GET", `/api/conversations/${x.conversationId}/run`);
    expect((await on(run)).json.run).toMatchObject({ id: runId, status: "failed", error: "agent_no_answer", retryable: true });
    expect((await run()).json.run).toMatchObject({ id: runId, retryable: false });
    await db.query("update external_connections set revoked_at = now() where id = $1", [x.connectionId]);
    expect((await on(run)).json.run).toMatchObject({ id: runId, retryable: false });
  });

  it("POST …/runs/retry in an external Agent's own conversation: refused as nothing left to answer once a new topic began after what it was to answer", async () => {
    const owner = await signUp(app, `rt${tag()}`);
    const x = await external(owner, "阿外");
    const runId = await failed(x.id, owner, x.conversationId, await say(x.conversationId, owner.id, "你好"));
    const retry = () => api<{ error: string }>(app, owner, "POST", `/api/conversations/${x.conversationId}/runs/retry`, { runId });
    (app.deps.config as WithExternal).external = createWaitingSeam(standingSql, { push: { waitingLeft: () => {} }, log: { warn: () => {} } as never, db });
    try {
      await on(async () => {
        expect((await api(app, owner, "POST", `/api/conversations/${x.conversationId}/topic`)).status).toBe(201);
        const res = await retry();
        expect([res.status, res.json.error]).toEqual([409, "nothing_to_retry"]);
      });
    } finally {
      delete (app.deps.config as WithExternal).external;
    }
  });

  it("IN-SITE AGENTS ARE UNCHANGED: GET …/run of an in-site Agent's failure answers the same with the switch off and on; only the owner query's view column differs", async () => {
    const owner = await signUp(app, `ri${tag()}`);
    const z = (await mustCreateAgent(app, owner, { handle: `wz${tag()}`, model: { source: "site", id: "fast" } })) as { id: string; conversationId: string };
    await failed(z.id, owner, z.conversationId, await say(z.conversationId, owner.id, "你好"));
    const call = () => api(app, owner, "GET", `/api/conversations/${z.conversationId}/run`);
    await call();
    const off = await recorded(call);
    const onn = await on(() => recorded(call));
    expect([onn.out.status, onn.out.json]).toEqual([200, off.out.json]);
    expect((off.out.json as { run: { retryable: boolean } }).run.retryable).toBe(true);
    const column = `, ${externalViewSql("p.id")} as external`;
    expect(onn.texts.filter((s, i) => s !== off.texts[i]).length).toBe(1);
    expect(onn.texts.map((s) => s.replace(column, ""))).toEqual(off.texts);
  });

  it("Finding 5 — with S8 off, an in-site Agent's POST …/runs/retry carrying agentId: null (or non-uuid) answers 201 exactly as before this branch; with S8 on, in-site retry with agentId: null also succeeds", async () => {
    const owner = await signUp(app, `r5${tag()}`);
    const z = (await mustCreateAgent(app, owner, { handle: `wz${tag()}`, model: { source: "site", id: "fast" } })) as { id: string; conversationId: string };
    const seq = await say(z.conversationId, owner.id, "你好");
    const run1 = await failed(z.id, owner, z.conversationId, seq);
    const rNullOff = await api<{ run: { id: string; status: string } }>(app, owner, "POST", `/api/conversations/${z.conversationId}/runs/retry`, { runId: run1, agentId: null });
    expect([rNullOff.status, rNullOff.json.run?.status]).toEqual([201, "queued"]);
    await db.query("update agent_runs set status = 'failed', error = 'busy', finished_at = now() where id = $1", [rNullOff.json.run.id]);

    const rBadOff = await api<{ run: { id: string; status: string } }>(app, owner, "POST", `/api/conversations/${z.conversationId}/runs/retry`, { runId: rNullOff.json.run.id, agentId: "not-a-uuid" });
    expect([rBadOff.status, rBadOff.json.run?.status]).toEqual([201, "queued"]);
    await db.query("update agent_runs set status = 'failed', error = 'busy', finished_at = now() where id = $1", [rBadOff.json.run.id]);

    const rNullOn = await on(() => api<{ run: { id: string; status: string } }>(app, owner, "POST", `/api/conversations/${z.conversationId}/runs/retry`, { runId: rBadOff.json.run.id, agentId: null }));
    expect([rNullOn.status, rNullOn.json.run?.status]).toEqual([201, "queued"]);
  });

  it("POST …/runs/retry in a social conversation names the owner's external Agent (`agentId`): its failure is retried, the visitor's call kept; without the name, with null/malformed agentId, naming an in-site Agent, or with S8 off, the 404 it always was", async () => {
    const owner = await signUp(app, `rs${tag()}`);
    const visitor = await signUp(app, `rv${tag()}`);
    const x = await external(owner, "阿外");
    const s = await seedSocial(app, { owner, agentId: x.id, visitor });
    const runId = await failed(x.id, owner, s.conversationId, await say(s.conversationId, visitor.id, "你好"), { id: visitor.id, lane: "others" });
    const seam = createWaitingSeam(standingSql, { push: { waitingLeft: () => {} }, log: { warn: () => {} } as never, db });
    const retry = (body: Record<string, unknown>) => api<{ run: { id: string; status: string } }>(app, owner, "POST", `/api/conversations/${s.conversationId}/runs/retry`, body);
    (app.deps.config as WithExternal).external = seam;
    try {
      // With S8's switch off, even with the seam installed, social retry stays 404.
      expect((await retry({ runId, agentId: x.id })).status).toBe(404);
      await on(async () => {
        expect((await retry({ runId })).status).toBe(404);
        expect((await retry({ runId, agentId: null })).status).toBe(404);
        expect((await retry({ runId, agentId: "not-a-uuid" })).status).toBe(404);
        const z = (await mustCreateAgent(app, owner, { handle: `wz${tag()}` })) as { id: string };
        expect((await retry({ runId, agentId: z.id })).status).toBe(404);
        const r = await retry({ runId, agentId: x.id });
        expect([r.status, r.json.run.status]).toEqual([201, "queued"]);
        expect((await db.query("select caller_id, lane from agent_runs where id = $1", [r.json.run.id])).rows).toEqual([{ caller_id: visitor.id, lane: "others" }]);
        expect((await db.query("select 1 from external_desk_jobs where agent_id = $1", [x.id])).rowCount).toBe(0);
      });
    } finally {
      delete (app.deps.config as WithExternal).external;
    }
    expect((await on(() => retry({ runId, agentId: x.id }))).status).toBe(404);
  });
});

describe("appendSystem is unchanged for every event it had", () => {
  it("an in-site social disclosure, with the switch on, is the sentence it always was", async () => {
    const owner = await signUp(app, `ao${tag()}`);
    await named(owner, "主人丙");
    const z = (await mustCreateAgent(app, owner, { handle: `wz${tag()}` })) as { id: string; conversationId: string };
    const text = await on(() => db.tx(async (t) => (await lockConversation(t, z.conversationId), (await appendSystem(t, z.conversationId, { event: "social_opened", actorId: z.id, agentIds: [z.id], ownerIds: [owner.id] })).body.text)));
    expect(text).toBe("这是主人丙的 Agent。主人丙能看到你们的对话，也可能插话。");
  });
});

describe("Finding 3 — 留言 receipts on the sender's messages (`messages/read.ts`, S4 `receiptsFor`)", () => {
  it("subscription-backed mention becomes a 留言: sender sees waiting receipt on send & reads, non-senders see none, expiry updates it to expired, and answering clears it to [] (with postAsAgent reporting receiptsChanged); off, none", async () => {
    const w = await world();
    const x = await external(w.owner, "阿外", { billing: "subscription", processor: "Anthropic" });
    await addMember(w.owner, w.g, x.id);
    const seam = createWaitingSeam(standingSql, { push: { waitingLeft: () => {} }, log: { warn: () => {} } as never, db });
    (app.deps.config as WithExternal).external = seam;
    try {
      // Helper mirroring messages/routes.ts:86-95 with pushAfterCommit wired (messages/routes.ts is not S8's file).
      const sendWaiting = async (text: string) => {
        const res = await on(() =>
          db.tx(async (t) => {
            const sent = await sendMessage(t, w.g, w.mia.id, { text, clientTxn: `r3${tag()}`, mentions: [{ id: x.id, start: 0, length: 3 }] }, app.deps.config);
            const triggered = await maybeTrigger(t, sent.lock, sent.message, app.deps.config);
            const [rendered] = await toWireFor(t, w.mia.id, [sent.message], app.deps.config);
            return { message: rendered!, triggered };
          }),
        );
        actOnTriggered(res.triggered, { announce: () => {}, log: app.log, interrupt: () => {}, tell: () => {}, pushAfterCommit: seam.pushAfterCommit });
        return res.message as { seq: number; receipts?: Array<{ agentId: string; state: string; text: string }> };
      };
      // 1. Send mentioning subscription-backed external Agent -> becomes a 留言; sender's copy carries waiting receipt right away.
      const sent1 = await sendWaiting("@阿外 帮我看看");
      const seq1 = sent1.seq;
      const waitingLine = WAITING_COPY.receipt("阿外", "主人甲");
      expect(sent1.receipts).toEqual([{ agentId: x.id, state: "waiting", text: waitingLine }]);

      // Sender sees waiting receipt on GET /messages; owner and ned do NOT receive receipts.
      const miaPage = (await on(() => api<{ messages: Array<{ seq: number; receipts?: unknown }> }>(app, w.mia, "GET", `/api/conversations/${w.g}/messages`))).json.messages;
      expect(miaPage.find((m) => m.seq === seq1)?.receipts).toEqual([{ agentId: x.id, state: "waiting", text: waitingLine }]);
      const nedPage = (await on(() => api<{ messages: Array<{ seq: number; receipts?: unknown }> }>(app, w.ned, "GET", `/api/conversations/${w.g}/messages`))).json.messages;
      expect("receipts" in (nedPage.find((m) => m.seq === seq1) ?? {})).toBe(false);
      const ownerPage = (await on(() => api<{ messages: Array<{ seq: number; receipts?: unknown }> }>(app, w.owner, "GET", `/api/conversations/${w.g}/messages`))).json.messages;
      expect("receipts" in (ownerPage.find((m) => m.seq === seq1) ?? {})).toBe(false);

      // With S8 off: sender gets NO receipts key.
      const offPage = (await api<{ messages: Array<{ seq: number; receipts?: unknown }> }>(app, w.mia, "GET", `/api/conversations/${w.g}/messages`)).json.messages;
      expect("receipts" in (offPage.find((m) => m.seq === seq1) ?? {})).toBe(false);

      // 2. Owner releases and external Agent posts reply -> postAsAgent reports receiptsChanged, and sender's copy clears to [].
      const waitingRow = (await db.query<{ id: string }>("select id from external_waiting where agent_id = $1 and seq = $2", [x.id, seq1])).rows[0]!;
      const released = await db.tx(async (t) => {
        const held = (await readOwnedAgent(t, w.owner.id, x.id, standingSql))!;
        return releaseWaiting(t, w.owner.id, { id: held.id, external: parseStanding(held.external) }, seam, [waitingRow.id], "release");
      });
      const runId = released.calls[0]!.runId!;
      await db.query("update agent_runs set status = 'running', started_at = now() where id = $1", [runId]);
      const posted = await on(() =>
        db.tx((t) =>
          postAsAgent(t, x.id, w.g, runId, { text: "好的，看完了。", reasoning: "", stopped: false, truncated: false }, "MARK1234", app.deps.config),
        ),
      );
      expect(posted && "message" in posted ? (posted as { receiptsChanged?: unknown }).receiptsChanged : null).toEqual([
        { conversationId: w.g, readerId: w.mia.id, seq: seq1 },
      ]);
      const afterAnswer = (await on(() => api<{ messages: Array<{ seq: number; receipts?: unknown }> }>(app, w.mia, "GET", `/api/conversations/${w.g}/messages`))).json.messages;
      expect(afterAnswer.find((m) => m.seq === seq1)?.receipts).toEqual([]);

      // 3. A second 留言 that expires after 7 days -> sender sees the expired receipt.
      const sent2 = await sendWaiting("@阿外 再问一句");
      const seq2 = sent2.seq;
      const old = (await db.query<Record<string, unknown>>("select * from external_waiting where agent_id = $1 and seq = $2", [x.id, seq2])).rows[0]!;
      await db.query("delete from external_waiting where id = $1", [old.id]);
      await db.query(
        `insert into external_waiting (id, agent_id, owner_id, conversation_id, seq, caller_id, lane, via, askers, receipt_to, converted, arrived_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now() - interval '8 days')`,
        [old.id, old.agent_id, old.owner_id, old.conversation_id, old.seq, old.caller_id, old.lane, old.via, old.askers, old.receipt_to, old.converted],
      );
      await db.tx((t) => expireDue(t));
      const expiredPage = (await on(() => api<{ messages: Array<{ seq: number; receipts?: unknown }> }>(app, w.mia, "GET", `/api/conversations/${w.g}/messages`))).json.messages;
      expect(expiredPage.find((m) => m.seq === seq2)?.receipts).toEqual([
        { agentId: x.id, state: "expired", text: WAITING_COPY.expired("主人甲", "阿外") },
      ]);
      // hasReceiptUpdate helper recognizes waiting, expired, and cleared `[]` copies alike (for sync/hub.ts pushCharged).
      const clearedMsg = (await on(() => api<{ messages: Array<{ seq: number; receipts?: unknown }> }>(app, w.mia, "GET", `/api/conversations/${w.g}/messages`))).json.messages.find((m) => m.seq === seq1);
      expect(hasReceiptUpdate(clearedMsg as never)).toBe(true);
      expect(hasReceiptUpdate(nedPage.find((m) => m.seq === seq1) as never)).toBe(false);
    } finally {
      delete (app.deps.config as WithExternal).external;
    }
  });
});

describe("Finding 8 — owner-only `via` on a completed external reply (`messages/read.ts:112`, `messages/model.ts`)", () => {
  it("completed external reply (no model, no usage_records) carries external via to its owner in own chat and groups; non-owners get none; hosted uses vendor; unadmitted and S8-off get none", async () => {
    const w = await world();
    const x = await external(w.owner, "阿外", { product: "claude_code", processor: "Anthropic", billing: "key" });
    const h = await external(w.owner, "阿托", { product: "grok" });
    await addMember(w.owner, w.g, x.id);
    await addMember(w.owner, w.g, h.id);

    async function postExternalReply(agent: Ext, convId: string, text: string, admit: boolean): Promise<number> {
      const promptSeq = await db.tx(async (t) => {
        await lockConversation(t, convId);
        return (await insertMessage(t, convId, w.owner.id, "text", { text: "问一句" }, null)).seq;
      });
      const runId = (
        await db.query<{ id: string }>(
          `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by)
           values ('reply', $1, $2, $3, 'running', 'own', $3, $4::bigint[], $4[1], 'human') returning id`,
          [convId, agent.id, w.owner.id, [promptSeq]],
        )
      ).rows[0]!.id;
      if (admit) {
        await db.tx(async (t) => {
          const locked = await lockAgent(t, agent.id, convId, standingSql);
          await admitExternal(t, app.deps.config, runId, locked, null, () => new Date());
        });
      }
      const replySeq = await db.tx(async (t) => {
        await lockConversation(t, convId);
        return (await insertMessage(t, convId, agent.id, "text", { text }, runId)).seq;
      });
      await db.query("update agent_runs set status = 'done', started_at = now(), finished_at = now() where id = $1", [runId]);
      return replySeq;
    }

    const ownSeq = await postExternalReply(x, x.conversationId, "私聊回复", true);
    const groupSeq = await postExternalReply(x, w.g, "群里回复", true);
    const hostedSeq = await postExternalReply(h, w.g, "托管回复", true);
    const unadmittedSeq = await postExternalReply(x, x.conversationId, "未准入回复", false);

    // Confirm zero usage_records exist for these external runs.
    expect((await db.query("select 1 from usage_records where owner_id = $1", [w.owner.id])).rowCount).toBe(0);

    const expectedLocal = { source: "external", product: "claude_code", label: "Claude Code", billing: "key", processor: "Anthropic" };
    const expectedHosted = { source: "external", product: "grok", label: "Grok Bot", billing: "vendor", processor: "xAI" };

    // Owner sees external via in own chat and group; unadmitted gets none.
    const ownMsgs = (await on(() => api<{ messages: Array<{ seq: number; via?: unknown }> }>(app, w.owner, "GET", `/api/conversations/${x.conversationId}/messages`))).json.messages;
    expect(ownMsgs.find((m) => m.seq === ownSeq)?.via).toEqual(expectedLocal);
    expect("via" in (ownMsgs.find((m) => m.seq === unadmittedSeq) ?? {})).toBe(false);

    const groupOwnerMsgs = (await on(() => api<{ messages: Array<{ seq: number; via?: unknown }> }>(app, w.owner, "GET", `/api/conversations/${w.g}/messages`))).json.messages;
    expect(groupOwnerMsgs.find((m) => m.seq === groupSeq)?.via).toEqual(expectedLocal);
    expect(groupOwnerMsgs.find((m) => m.seq === hostedSeq)?.via).toEqual(expectedHosted);

    // Non-owner in the same group receives NO via.
    const groupMiaMsgs = (await on(() => api<{ messages: Array<{ seq: number; via?: unknown }> }>(app, w.mia, "GET", `/api/conversations/${w.g}/messages`))).json.messages;
    expect("via" in (groupMiaMsgs.find((m) => m.seq === groupSeq) ?? {})).toBe(false);
    expect("via" in (groupMiaMsgs.find((m) => m.seq === hostedSeq) ?? {})).toBe(false);

    // With S8 off: even owner gets no external via.
    const offMsgs = (await api<{ messages: Array<{ seq: number; via?: unknown }> }>(app, w.owner, "GET", `/api/conversations/${w.g}/messages`)).json.messages;
    expect("via" in (offMsgs.find((m) => m.seq === groupSeq) ?? {})).toBe(false);
  });
});
