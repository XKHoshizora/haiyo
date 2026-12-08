import { afterEach, describe, expect, it, vi } from "vitest";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { paidReply } from "./helpers/metering.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";
import { setOwnerLimit } from "./helpers/others.ts";
import { SOCIAL_ON, seedSocial } from "./helpers/social.ts";
import { closeAllSockets } from "./helpers/ws.ts";

/**
 * Several attachments in one message, step 1 (design 2026-12-01 §6.1, the visitor's row): a visitor's album in a social conversation,
 * through the real album route (switch on) and the real trigger, is decided as any message of the visitor's — one call of the Agent for
 * the whole album; the owner's limits (the visitor's minute, the owner's one number) refuse it with the visitor's line on their own copy,
 * the album stored with every file; the owner's interjection cancels a queued reply to it and interrupts a running one, as today. Beside
 * albums-trigger.test.ts: its app runs with the social switch on.
 */
const gateway = scriptedGateway();
const { app, db } = useApp({ env: { ...SITE_ENV, ATTACHMENTS_PER_MESSAGE: "10" }, models: gateway, agentWorker: false, config: SOCIAL_ON });
afterEach(async () => {
  vi.restoreAllMocks();
  await closeAllSockets();
  expect(gateway.pending()).toBe(0);
});

const FAST = { source: "site", id: "fast" } as const;
let txn = 0;
let n = 0;

const upload = async (who: Actor, conv: string, name: string): Promise<string> => {
  const res = await app.inject({
    method: "POST",
    url: `/api/conversations/${conv}/attachments`,
    headers: { cookie: who.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename: name, type: "text/plain", data: `内容 ${name}` }]),
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
};
/** An album of `names` by `who` in `conv` through the album route: its message as the sender reads it, and the files' ids. */
const album = async (who: Actor, conv: string, names: string[], text?: string) => {
  const ids: string[] = [];
  for (const name of names) ids.push(await upload(who, conv, name));
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/albums`, { clientTxn: `ats${++txn}`, attachmentIds: ids, ...(text === undefined ? {} : { text }) });
  expect(sent.status, JSON.stringify(sent.json)).toBe(201);
  return { message: sent.json.message as { seq: number; refused?: unknown }, ids };
};
const say = async (who: Actor, conv: string, text: string): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `ats${++txn}` });
  expect(sent.status, JSON.stringify(sent.json)).toBe(201);
  return sent.json.message.seq as number;
};

/** An owner, their Agent, and a visitor let in to talk with it: the social conversation. */
async function world() {
  const tag = `${++n}${Math.floor(Math.random() * 1e6)}`;
  const [owner, v] = [await signUp(app, `atso${tag}`), await signUp(app, `atsv${tag}`)];
  const agent = (await mustCreateAgent(app, owner, { handle: `atsb${tag}`, name: "小助手", model: FAST, persona: "简短地回答。" })) as { id: string; conversationId: string };
  const seeded = await seedSocial(app, { owner, agentId: agent.id, visitor: v });
  return { owner, v, agent, conv: seeded.conversationId };
}
type World = Awaited<ReturnType<typeof world>>;

const runsOf = async (w: World) =>
  (
    await db.query<{ status: string; error: string | null; lane: string; caller: string | null; calls: number[] | null; interrupted: string | null }>(
      `select status, error, lane, caller_id as caller, call_seqs::int[] as calls, interrupted
         from agent_runs where agent_id = $1 and conversation_id = $2 and purpose = 'reply' order by created_at, id`,
      [w.agent.id, w.conv],
    )
  ).rows;
/** How many files are linked to message `seq` of `conv`. */
const linked = async (conv: string, seq: number) =>
  Number((await db.query<{ n: string }>("select count(*) n from attachments a join messages m on m.id = a.message_id where m.conversation_id = $1 and m.seq = $2", [conv, seq])).rows[0]!.n);
/** The message `seq` of `w.conv` as `who` reads it now. */
const readAs = async (who: Actor, w: World, seq: number) => (await api(app, who, "GET", `/api/conversations/${w.conv}/messages/${seq}`)).json.message as Record<string, unknown>;

describe("§6.1: a visitor's album in a social conversation", () => {
  it("one run for the whole album (others, caller the visitor); the visitor's next album folds into it", async () => {
    const w = await world();
    const first = await album(w.v, w.conv, ["a.txt", "b.txt", "c.txt"], "这些都是什么文件？");
    expect(first.message).not.toHaveProperty("refused");
    expect(await runsOf(w)).toEqual([{ status: "queued", error: null, lane: "others", caller: w.v.id, calls: [first.message.seq], interrupted: null }]);
    const second = await album(w.v, w.conv, ["d.txt", "e.txt"]);
    expect(await runsOf(w)).toEqual([{ status: "queued", error: null, lane: "others", caller: w.v.id, calls: [first.message.seq, second.message.seq], interrupted: null }]);
  });

  it("over the visitor's own minute: 201, the album stored with every file, the visitor's line on their copy only, no run", async () => {
    const w = await world();
    for (let i = 0; i < 5; i++) {
      await db.query(
        `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, lane, caller_id, triggered_by, finished_at)
         values ('reply', $1, $2, $3, 'done', 1, 'others', $4, 'human', now())`,
        [w.conv, w.agent.id, w.owner.id, w.v.id],
      );
    }
    const { message, ids } = await album(w.v, w.conv, ["a.txt", "b.txt"], "再看看这两个");
    expect(message.refused).toEqual([{ agentId: w.agent.id, reason: "too_often" }]);
    expect(await linked(w.conv, message.seq)).toBe(ids.length);
    expect((await runsOf(w)).filter((r) => r.status !== "done")).toEqual([]);
    expect((await readAs(w.v, w, message.seq)).refused).toEqual([{ agentId: w.agent.id, reason: "too_often" }]);
    expect(await readAs(w.owner, w, message.seq)).not.toHaveProperty("refused");
  });

  it("the owner's one number reached: 201, the album stored, others_limit on the visitor's copy, no run", async () => {
    const w = await world();
    await setOwnerLimit(db, w.owner.id, 1_000_000n);
    await paidReply(db, { agentId: w.agent.id, ownerId: w.owner.id, conversationId: w.conv, lane: "others", micro: 1_000_000n });
    const { message, ids } = await album(w.v, w.conv, ["a.txt", "b.txt"], "还能看吗");
    expect(message.refused).toEqual([{ agentId: w.agent.id, reason: "others_limit" }]);
    expect(await linked(w.conv, message.seq)).toBe(ids.length);
    expect((await runsOf(w)).filter((r) => r.status !== "done")).toEqual([]);
  });

  it("the owner's interjection cancels a queued reply to an album (owner_spoke) and calls nobody", async () => {
    const w = await world();
    await album(w.v, w.conv, ["a.txt", "b.txt"], "这些是什么？");
    await say(w.owner, w.conv, "我来说两句");
    expect((await runsOf(w)).map((r) => [r.status, r.error])).toEqual([["cancelled", "owner_spoke"]]);
  });

  it("the owner's interjection interrupts a running reply to an album, drops the album waiting behind it, and hands its id to interruptRuns", async () => {
    const w = await world();
    await album(w.v, w.conv, ["a.txt", "b.txt"], "这些是什么？");
    const ticket = (await app.agentPort.claimNext())!;
    const waiting = await album(w.v, w.conv, ["c.txt", "d.txt"], "还有这两个");
    expect((await db.query<{ seq: number }>("select message_seq::int as seq from deferred_calls where agent_id = $1", [w.agent.id])).rows).toEqual([{ seq: waiting.message.seq }]);
    const interrupt = vi.spyOn(app.agentPort, "interruptRuns");
    await say(w.owner, w.conv, "我来说两句");
    expect((await runsOf(w)).map((r) => [r.status, r.interrupted])).toEqual([["running", "owner_spoke"]]);
    expect(interrupt).toHaveBeenCalledWith([ticket.id]);
    expect((await db.query("select 1 from deferred_calls where agent_id = $1", [w.agent.id])).rowCount).toBe(0);
    expect(await app.agentPort.post(ticket, { text: "在的", reasoning: "", stopped: false, truncated: false })).toBe("refused");
    await app.agentPort.releaseRun(ticket.id);
  });
});
