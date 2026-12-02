import { describe, expect, it } from "vitest";
import { recordSession, startSession, type SessionKey } from "../../src/agents/external/sessions.ts";
import { project, renderEnvelope, type PlanView } from "../../src/agents/external/view.ts";
import type { LoadedContext } from "../../src/agents/context.ts";
import type { ContextEntry } from "../../src/agents/runtime/context.ts";
import { NO_TOOLS } from "../../src/agents/runtime/prompt.ts";
import type { ModelCall } from "../../src/models/gateway.ts";
import { signUp } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { useApp } from "../helpers/harness.ts";

/**
 * External Agents, task S5 (design §3.4): a product session resumes only when the fresh projection, cut where the session's prefix ends,
 * is the prefix it holds — then it is sent only what follows; otherwise the epoch rises and the run starts fresh. Asserted on the
 * `external_sessions` row and the envelope.
 */
const { app, db } = useApp({ env: SITE_ENV, agentWorker: false });
let n = 0;
const SYSTEM = `你是「阿默」。\n${NO_TOOLS}`;

async function key(): Promise<SessionKey> {
  const owner = await signUp(app, `exss${++n}x${Math.floor(Math.random() * 1e6)}`);
  const agent = await mustCreateAgent(app, owner);
  return { agentId: agent.id as string, conversationId: agent.conversationId as string };
}

/** A plan of text entries only (no attachment: its turns are its entries, joined by side, as ContextPlan builds them). */
function plan(entries: Array<[ContextEntry["role"], string, number]>, system = SYSTEM): PlanView {
  const messages: ModelCall["messages"] = [];
  for (const [role, text] of entries) {
    const last = messages[messages.length - 1];
    if (last?.role === role) last.parts.push({ type: "text", text });
    else messages.push({ role, parts: [{ type: "text", text }] });
  }
  const loaded = {
    system: { text: system, rest: system, passage: "" },
    entries: entries.map(([role, text]) => ({ role, text, attachment: null })),
    places: entries.map(([, , place]) => place),
    attachments: new Map(),
  } as unknown as LoadedContext;
  return { system, messages, mark: null, loaded, place: "own", mayAsk: false };
}

const row = async (k: SessionKey) =>
  (await db.query("select epoch, prefix_digest is not null as held, prefix_upto::int as upto from external_sessions where agent_id = $1 and conversation_id = $2", [k.agentId, k.conversationId])).rows[0];

describe("a product session (§3.4)", () => {
  it("first run: epoch 1, sent its whole history; recorded, the next run with the same prefix RESUMES and is sent only what follows", async () => {
    const k = await key();
    const first = project(plan([["user", "一", 1], ["assistant", "1", 1], ["user", "二", 3]]));
    const s1 = await startSession(db, k, first);
    expect(s1).toEqual({ resume: false, epoch: 1 });
    const e1 = renderEnvelope(first, { asked: [3], session: s1 });
    if (!e1.ok) throw new Error("too large");
    expect(e1.envelope.history).toHaveLength(3);
    expect(e1.envelope.new).toBeNull();
    expect(await recordSession(db, k, s1.epoch, first)).toBe(true);
    expect(await row(k)).toEqual({ epoch: 1, held: true, upto: 3 });

    const second = project(plan([["user", "一", 1], ["assistant", "1", 1], ["user", "二", 3], ["assistant", "2", 3], ["user", "三", 5]]));
    const s2 = await startSession(db, k, second);
    expect(s2).toEqual({ resume: true, epoch: 1, upto: 3 });
    const e2 = renderEnvelope(second, { asked: [5], session: s2 });
    if (!e2.ok) throw new Error("too large");
    expect(e2.envelope.history).toBeNull();
    expect(e2.envelope.new).toEqual([{ role: "user", parts: [{ type: "text", text: "三" }] }]);
    expect(await recordSession(db, k, s2.epoch, second)).toBe(true);
    expect(await row(k)).toEqual({ epoch: 1, held: true, upto: 5 });
  });

  it("a changed prefix (an edited message, a changed system text) raises the epoch and starts fresh, the stored prefix cleared", async () => {
    const k = await key();
    const first = project(plan([["user", "一", 1], ["assistant", "1", 1], ["user", "二", 3]]));
    const s1 = await startSession(db, k, first);
    await recordSession(db, k, s1.epoch, first);
    const edited = project(plan([["user", "一（改过）", 1], ["assistant", "1", 1], ["user", "二", 3], ["user", "三", 5]]));
    const s2 = await startSession(db, k, edited);
    expect(s2).toEqual({ resume: false, epoch: 2 });
    expect(await row(k)).toEqual({ epoch: 2, held: false, upto: null });
    const e2 = renderEnvelope(edited, { asked: [5], session: s2 });
    if (!e2.ok) throw new Error("too large");
    expect(e2.envelope.new).toBeNull();
    expect(e2.envelope.history).toEqual([
      { role: "user", parts: [{ type: "text", text: "一（改过）" }] },
      { role: "assistant", parts: [{ type: "text", text: "1" }] },
      { role: "user", parts: [{ type: "text", text: "二" }, { type: "text", text: "三" }] },
    ]);
    await recordSession(db, k, s2.epoch, edited);
    const renamed = project(plan([["user", "一（改过）", 1], ["assistant", "1", 1], ["user", "二", 3], ["user", "三", 5], ["user", "四", 7]], `${SYSTEM}\n新的笔记`));
    expect(await startSession(db, k, renamed)).toEqual({ resume: false, epoch: 3 });
  });

  it("nothing new after the prefix (the same projection again) starts fresh rather than send nothing", async () => {
    const k = await key();
    const p = project(plan([["user", "一", 1]]));
    const s1 = await startSession(db, k, p);
    await recordSession(db, k, s1.epoch, p);
    expect(await startSession(db, k, p)).toEqual({ resume: false, epoch: 2 });
  });

  it("a run of an older epoch records nothing: the session is the newer run's", async () => {
    const k = await key();
    const p = project(plan([["user", "一", 1]]));
    const old = await startSession(db, k, p);
    const newer = await startSession(db, k, p);
    expect(newer.epoch).toBe(old.epoch + 1);
    expect(await recordSession(db, k, old.epoch, p)).toBe(false);
    expect(await row(k)).toEqual({ epoch: newer.epoch, held: false, upto: null });
  });

  it("a projection with an entry that has no place (a greeting's turn) leaves no prefix: the next run starts fresh", async () => {
    const k = await key();
    const base = plan([["user", "（主人刚刚创建了你，还没有说话。）", 0]]);
    const greeting = project({ ...base, loaded: { ...base.loaded, places: [] } });
    const s1 = await startSession(db, k, greeting);
    expect(await recordSession(db, k, s1.epoch, greeting)).toBe(true);
    expect(await row(k)).toEqual({ epoch: 1, held: false, upto: null });
    // Placed entries before it change nothing: what the session holds ends with a turn no later projection repeats.
    const mixed = plan([["user", "一", 1], ["assistant", "1", 1], ["user", "（补上的一轮）", 0]]);
    const after = project({ ...mixed, loaded: { ...mixed.loaded, places: [1, 1] } });
    const s2 = await startSession(db, k, after);
    expect(await recordSession(db, k, s2.epoch, after)).toBe(true);
    expect(await row(k)).toEqual({ epoch: 2, held: false, upto: null });
  });
});
