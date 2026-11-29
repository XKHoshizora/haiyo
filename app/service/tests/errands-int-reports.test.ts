import { beforeEach, describe, expect, it } from "vitest";
import { callsSeen } from "../src/agents/context.ts";
import { requestFor } from "../src/agents/proactive/candidates.ts";
import { toldHits } from "../src/agents/tools/elsewhere.ts";
import type { RunScope, ToolDeps } from "../src/agents/tools/index.ts";
import { searchOwnWords } from "../src/agents/tools/own-words.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import { readableHits } from "../src/whispers/store.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * Errands, integration part 2, seam 2 (T9; v2 §3.5): a delivered report — a message of the Agent's in its owner's own conversation with
 * `report: true` — never comes back as the Agent's own speech nor as memory, on the readers the lanes' own tests did not reach: the calls a
 * reply answers (`callsSeen`), the opening's search of the owner's own words (`searchOwnWords`), a whisper's hits read again for its owner
 * (`readableHits`, `HIT_READABLE`) and for its told reply (`toldHits`), and the transcript a catch-up (and a proactive judgement) shows the
 * judgement (`requestFor`). One test per reader. (Covered elsewhere, one each: the reply history and a quote of a report,
 * `search_messages` and the lookup elsewhere — errands-b-material; the rolling summary, the memory review and the reviewer —
 * errands-a-reports.) A report is stored where no reader expects it (a group, a call) so that each reader's own filter is what is tested.
 */
const { app, db } = useApp({ ...hermetic(SITE_ENV), agentWorker: false });

const CANARY = "REPORT-CANARY 小林对花生过敏";
let owner: Actor;
let agent: { id: string; own: string };
let txn = 0;
beforeEach(async () => {
  owner = await signUp(app, "rpo");
  const made = await mustCreateAgent(app, owner, { handle: "rp_bot", name: "小助手", model: { source: "site", id: "fast" } });
  agent = { id: made.id as string, own: made.conversationId as string };
});

/** A message in `conv` as `sender`, under the conversation's row; `report` marks it a delivered report. Its seq. */
async function put(conv: string, sender: string, text: string, report = false): Promise<number> {
  return db.tx(async (t) => {
    await lockConversation(t, conv);
    return (await insertMessage(t, conv, sender, "text", report ? { text, report: true } : { text }, report ? `errand:report:${++txn}` : null)).seq;
  });
}

/** A reply run of the Agent in `conv` answering `seqs`, `status`; its id. */
async function replyRun(conv: string, seqs: number[], o: { status?: string; whisperId?: string } = {}): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, whisper_id, started_at)
     values ('reply', $6, $1, $2, $3, $3, 'own', 'human', $4, $5::bigint[], $7, now()) returning id`,
    [conv, agent.id, owner.id, Math.max(0, ...seqs), seqs, o.status ?? "running", o.whisperId ?? null],
  );
  return rows[0]!.id;
}

/** An open `found_elsewhere` whisper of the owner's in group `g` whose one hit points at `conv`'s message `seq`. */
async function whisperAt(g: string, conv: string, seq: number): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into whispers (conversation_id, owner_id, agent_id, after_seq, kind, body, status)
     values ($1, $2, $3, 0, 'found_elsewhere', $4::jsonb, 'open') returning id`,
    [g, owner.id, agent.id, JSON.stringify({ text: "在别处找到了", actions: ["tell", "dismiss"], detail: { hits: [{ conversationId: conv, seq, at: 0 }], askedSeq: 1 } })],
  );
  return rows[0]!.id;
}

async function groupWithAgent(): Promise<string> {
  const g = await group(app, owner, "饭搭子", [await signUp(app, `rpm${++txn}`), await signUp(app, `rpn${++txn}`)]);
  const added = await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id });
  if (added.status !== 201) throw new Error(`groupWithAgent: ${added.status}`);
  return g;
}

describe("a stored report is returned by no reader", () => {
  it("the calls a reply answers (callsSeen): a report among the run's calls is not one", async () => {
    const asked = await put(agent.own, owner.id, "周六有空吗？");
    const report = await put(agent.own, agent.id, CANARY, true);
    const run = await replyRun(agent.own, [asked, report]);
    expect(await callsSeen(db, agent.id, run, 0)).toEqual([asked]);
  });

  it("the opening's search of the owner's own words (searchOwnWords): never a report, even one stored as the owner's", async () => {
    await put(agent.own, owner.id, "我对花生过敏，买菜注意");
    // (The owner's messages only, by construction; a report marked as if sent by the owner is still left out by the report filter.)
    await put(agent.own, owner.id, `花生 ${CANARY}`, true);
    const deps = { db, config: app.deps.config, searches: app.deps.searches } as unknown as ToolDeps;
    const scope = { id: "00000000-0000-4000-8000-000000000000", agentId: agent.id, ownerId: owner.id, conversationId: agent.own, heardTo: 1_000 } as unknown as RunScope;
    const out = JSON.stringify((await searchOwnWords(deps, scope, { query: "花生" }, new AbortController().signal)).output);
    expect(out).toContain("我对花生过敏");
    expect(out).not.toContain("REPORT-CANARY");
  });

  it("a whisper's hits read again for its owner (readableHits, HIT_READABLE): a hit on a report reads as nothing", async () => {
    const g = await groupWithAgent();
    const report = await put(agent.own, agent.id, CANARY, true);
    const plain = await put(agent.own, owner.id, "普通的一句");
    const onReport = await whisperAt(g, agent.own, report);
    const onPlain = await whisperAt(g, agent.own, plain);
    const hits = await readableHits(db, [onReport, onPlain]);
    expect(hits.map((h) => h.whisperId)).toEqual([onPlain]);
    expect(JSON.stringify(hits)).not.toContain("REPORT-CANARY");
  });

  it("the told reply's reread of its whisper's hits (toldHits): a hit on a report is not told", async () => {
    const g = await groupWithAgent();
    const report = await put(agent.own, agent.id, CANARY, true);
    const w = await whisperAt(g, agent.own, report);
    const told = await replyRun(g, [], { whisperId: w });
    const hits = await toldHits(db, told, { timeZone: app.deps.config.siteTimezone, elsewhereTtlHours: app.deps.config.whispers.elsewhereTtlHours });
    expect(JSON.stringify(hits ?? [])).not.toContain("REPORT-CANARY");
    expect(hits).toEqual([]);
  });

  it("the transcript a catch-up shows the judgement (requestFor with a window): a report is no line of it", async () => {
    const g = await groupWithAgent();
    await put(g, owner.id, "大家周六去哪吃？");
    const last = await put(g, agent.id, CANARY, true);
    // (The owner's own line is new and the Agent reviews it: one question is asked, so a request is made.)
    const listener = { key: "h1", ownerName: "主人", agentIds: [agent.id], heardFrom: { [agent.id]: 0 }, joinedSeq: 0, reviewerId: agent.id, ownerId: owner.id } as never;
    const request = await requestFor(db, g, last, [], app.deps.config.proactive, [listener], { after: 0, newAfter: 0 });
    expect(JSON.stringify(request)).toContain("大家周六去哪吃");
    expect(JSON.stringify(request)).not.toContain("REPORT-CANARY");
  });
});
