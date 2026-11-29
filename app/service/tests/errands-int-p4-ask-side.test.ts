import { beforeEach, describe, expect, it } from "vitest";
import { ASK_AGENT } from "../src/agents/tools/ask.ts";
import { INTENT_QUESTION } from "../src/errands/judge.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * Errands, integration part 4, item 2: at ASK time the asking owner learns only `unavailable` when the OTHER side closed the way — as part 3
 * made the stored endings side-aware. Only the asking side's own stop answers `declined` (stored, as before); B's stop, an ended row B
 * removed or narrowed, B's decline (its cooldown) answer exactly what an Agent that cannot be reached answers (Y paused): `unavailable`,
 * nothing stored. Checked where the owner learns it: the tool result the asking reply's model reads (state and sentence), and the
 * `ask_agent` replay the next reply reads. (A block either way between the two sides makes Y not discoverable: `not_named`, before this.)
 */
const JUDGE = {
  model: "jev-1",
  channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }],
  timeoutMs: 2000,
  dailyLimit: 100_000,
};
const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ holdSeconds: 0, sweepMs: 3_600_000 }) }, { social: { enabled: true }, judge: JUDGE }),
  models: gateway,
  judge,
  agentWorker: false,
  tools: true,
});

const intent = Object.fromEntries(Object.keys(INTENT_QUESTION.options).map((o) => [o, o === "ask_contact" ? 0.9 : o === "mention" ? 0.1 : 0]));
const askResults = (call: ModelCall) =>
  call.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "tool-result" && p.name === ASK_AGENT ? [p.output as Record<string, unknown>] : [])));

let a: Actor;
let b: Actor;
let x: { id: string; own: string };
let y: { id: string; own: string; handle: string };
let txn = 0;
beforeEach(async () => {
  gateway.calls.splice(0);
  judge.calls.splice(0);
  judge.answer(() => ({ intent }));
  a = await signUp(app, "sidea");
  b = await signUp(app, "sideb");
  await befriend(app, a, b);
  const xs = await mustCreateAgent(app, a, { handle: "sidex", name: "小记", model: { source: "site", id: "fast" }, persona: "我是小记。" });
  const ys = await mustCreateAgent(app, b, { handle: "sidey", name: "阿默", model: { source: "site", id: "fast" }, persona: "我是阿默。" });
  x = { id: xs.id as string, own: xs.conversationId as string };
  y = { id: ys.id as string, own: ys.conversationId as string, handle: `${b.handle}.sidey` };
  await db.query("update principals set name_changed_at = now() - interval '30 days'");
  // B lets in the Agents of B's friends: with nothing closed, the ask would start (the reference, Y paused, gets as far as Y itself).
  await db.query("update agents set contact_policy = 'contacts' where principal_id = $1", [y.id]);
});

const say = async (text: string) => {
  const sent = await api(app, a, "POST", `/api/conversations/${x.own}/messages`, { text, clientTxn: `side${++txn}` });
  if (sent.status !== 201) throw new Error(`say: ${sent.status}`);
};
async function runAll(): Promise<void> {
  for (;;) {
    await app.deps.errands.idle();
    if (!(await app.agentWorker.runOnce())) return;
  }
}

/** A asks X to reach Y; then asks how it went. What the asking reply's model was shown, what the next reply's replay shows, what was stored. */
async function askThenReplay(): Promise<{ shown: Record<string, unknown>; replayed: unknown; stored: string[]; errands: number }> {
  await say(`让 @${y.handle} 帮我问问周六的事`);
  gateway.callTools([{ name: ASK_AGENT, input: {} }]).reply("好的。");
  await runAll();
  // The asking reply's second round: its first round's results, as its model read them.
  const shown = (gateway.calls.at(-1)!.steps ?? []).flatMap((s) => s.results).find((r) => r.name === ASK_AGENT)!.output as Record<string, unknown>;
  await say("后来怎么样了？");
  gateway.reply("我再看看。");
  await runAll();
  const replayed = askResults(gateway.calls.at(-1)!)[0];
  const stored = (await db.query<{ outcome: string }>("select outcome from errand_instructions where own_conversation_id = $1", [x.own])).rows.map((r) => r.outcome);
  const errands = (await db.query("select 1 from errands where initiator_id = $1", [x.id])).rowCount ?? 0;
  return { shown, replayed, stored, errands };
}

/** What A learns when Y cannot be reached at all (Y paused): the reference every other-side closure must equal. */
async function unreachable(): Promise<Awaited<ReturnType<typeof askThenReplay>>> {
  await db.query("update agents set paused = true where principal_id = $1", [y.id]);
  try {
    return await askThenReplay();
  } finally {
    await db.query("update agents set paused = false where principal_id = $1", [y.id]);
    await db.query("delete from errand_instructions where own_conversation_id = $1", [x.own]);
  }
}

describe("the ask's answer is side-aware", () => {
  it("B's stop on A: exactly what an unreachable Agent answers — unavailable, the same sentence, the same replay, nothing stored", async () => {
    const reference = await unreachable();
    expect(reference.shown.state).toBe("unavailable");
    expect(reference.stored).toEqual([]);
    await db.query("insert into access_bars (setter_id, other_id, kind) values ($1, $2, 'stop')", [b.id, a.id]);
    const got = await askThenReplay();
    expect(got).toEqual(reference);
    expect(got.errands).toBe(0);
  });

  it("an ended row B removed, one B's narrowing ended, B's decline in its cooldown: each unavailable, as an unreachable Agent", async () => {
    const reference = await unreachable();
    const ended = async (reason: string, extra = "") => {
      await db.query("delete from agent_contacts");
      await db.query(`insert into agent_contacts (agent_id, subject_id, person_id, state, end_reason${extra ? ", since, until" : ""}) values ($1, $2, $3, 'ended', $4${extra})`, [y.id, x.id, a.id, reason]);
    };
    // (Y's policy asks first, so a row is what decides: no friendship lets X in.)
    await db.query("update agents set contact_policy = 'ask' where principal_id = $1", [y.id]);
    for (const [reason, extra] of [
      ["removed", ""],
      ["narrowed", ""],
      ["declined", `, now() - interval '1 day', now() - interval '1 day' + make_interval(days => ${app.deps.config.others.cooldownDays})`],
    ] as const) {
      await ended(reason, extra);
      const got = await askThenReplay();
      expect([reason, got]).toEqual([reason, reference]);
      expect(await db.query("select 1 from agent_contacts where state = 'requested'").then((r) => r.rowCount)).toBe(0);
      await db.query("delete from errand_instructions where own_conversation_id = $1", [x.own]);
    }
  });

  it("A's own stop on B: declined, stored, and the replay reads declined", async () => {
    await db.query("insert into access_bars (setter_id, other_id, kind) values ($1, $2, 'stop')", [a.id, b.id]);
    const got = await askThenReplay();
    expect(got.shown.state).toBe("declined");
    expect(got.stored).toEqual(["declined"]);
    expect((got.replayed as { status: string }).status).toBe("declined");
    expect(got.errands).toBe(0);
  });

  it("a stop both ways counts as A's own (A's act among the causes): declined", async () => {
    await db.query("insert into access_bars (setter_id, other_id, kind) values ($1, $2, 'stop'), ($2, $1, 'stop')", [a.id, b.id]);
    expect((await askThenReplay()).shown.state).toBe("declined");
  });
});
