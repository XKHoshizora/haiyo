import { describe, expect, it } from "vitest";
import { writeAsks, type Ask } from "../../src/agents/external/authority.ts";
import { postAsAgent } from "../../src/agents/conversation.ts";
import type { ExternalProfile } from "../../src/agents/external/profile.ts";
import { project, renderEnvelope, type RenderedTurn } from "../../src/agents/external/view.ts";
import { createAgentPort, type DbAgentPort } from "../../src/agents/port-impl.ts";
import type { RunTicket } from "../../src/agents/runtime/port.ts";
import { siteDate } from "../../src/agents/runtime/prompt.ts";
import type { Config } from "../../src/config.ts";
import type { FencedRun } from "../../src/agents/external/tokens.ts";
import { api, group, signUp, type Actor } from "../helpers/actors.ts";
import { latestRunId, mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { useApp } from "../helpers/harness.ts";
import { MULTIPART, multipart } from "../helpers/multipart.ts";
import { SOCIAL_ON } from "../helpers/social.ts";

/**
 * External Agents, wiring 2026-12-08, task X1b — `read_more`'s renderer (`DbAgentPort.readMore`, agents/external/earlier.ts): the earlier
 * part of the run's conversation, placed inside the window the MCP endpoint hands it, written as the envelope's history is written. Real
 * rows; the window is given as mcp/server.ts gives it (`after` exclusive, `before` exclusive).
 */
// The smallest room a group's history may be given (config.ts): pages of a long history split.
const { app, db } = useApp({ env: { ...SITE_ENV, AGENT_GROUP_CONTEXT_TOKENS: "2000" }, config: SOCIAL_ON, agentWorker: false });
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const MARK = "q9z7w2";
const PROFILE: ExternalProfile = { contextTokens: 64_000, vision: false, pdf: false, call: { maxOutputTokens: 4_000 } };

let n = 0;
const person = (): Promise<Actor> => signUp(app, `exrm${++n}x${Math.floor(Math.random() * 1e6)}`);

function port(): DbAgentPort {
  const { db: pool, blobs, conversations, reads } = app.deps;
  return createAgentPort({ db: pool, config: app.deps.config as Config, blobs, realtime: app.realtime, conversations, reads, log: quiet, drawMark: () => MARK });
}

async function say(conversation: string, who: Actor, body: { text?: string; attachmentId?: string }): Promise<number> {
  const r = await api(app, who, "POST", `/api/conversations/${conversation}/messages`, { ...body, clientTxn: `exrm-${++n}` });
  expect(r.status).toBe(201);
  return r.json.message.seq as number;
}

async function upload(who: Actor, conversation: string, filename: string, type: string, data: Buffer): Promise<string> {
  const r = await app.inject({
    method: "POST",
    url: `/api/conversations/${conversation}/attachments`,
    headers: { cookie: who.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename, type, data }]),
  });
  expect(r.statusCode).toBe(201);
  return r.json().id as string;
}

async function makeExternal(agentId: string, ownerId: string): Promise<void> {
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [agentId]);
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [ownerId]);
  await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'key', 'key', 'full')", [agentId, c.rows[0]!.id]);
}

/** The Agent's in-site reply to the owner's latest message of its own conversation (the run that message queued, posted as the worker posts). */
async function reply(agentId: string, own: string, text: string): Promise<void> {
  const runId = await latestRunId(db, own, agentId);
  await db.query("update agent_runs set status = 'running', started_at = now() where id = $1", [runId]);
  const posted = await db.tx((t) => postAsAgent(t, agentId, own, runId, { text, reasoning: "", stopped: false, truncated: false }, null, app.deps.config));
  expect(posted && "message" in posted).toBe(true);
  await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [runId]);
}

/** The history of a fresh envelope of an external run that answers `seqs` (its plan up to its last call). */
async function envelopeHistory(p: DbAgentPort, run: { conversation: string; agentId: string; ownerId: string; callerId: string; lane: "own" | "others"; seqs: number[] }): Promise<RenderedTurn[]> {
  await db.query("update agent_runs set status = 'cancelled', finished_at = now() where conversation_id = $1 and status = 'queued'", [run.conversation]);
  const made = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by)
     values ('reply', $1, $2, $3, 'queued', $4, $5, $6::bigint[], $7, 'human') returning id`,
    [run.conversation, run.agentId, run.ownerId, run.lane, run.callerId, run.seqs, Math.max(...run.seqs)],
  );
  const ticket: RunTicket = { id: made.rows[0]!.id, agentId: run.agentId, ownerId: run.ownerId, conversationId: run.conversation };
  const kind: Ask["kind"] = run.lane === "own" ? "owner_message" : "key";
  const asks: Ask[] = run.seqs.map((seq) => ({ seq, rev: null, kind, authorisedBy: run.lane === "own" ? run.ownerId : null, caller: { id: run.callerId, lane: run.lane }, via: "human", errand: null }));
  await db.tx((t) => writeAsks(t, ticket.id, asks, "new"));
  const out = await p.prepareExternalRun(ticket, PROFILE);
  if (!out.prepared) throw new Error(`not prepared: ${JSON.stringify(out)}`);
  const env = renderEnvelope(project(out.plan), { asked: run.seqs, session: { resume: false, epoch: 1 }, choice: null });
  if (!env.ok) throw new Error(env.reason);
  await db.query("update agent_runs set status = 'cancelled', finished_at = now() where id = $1", [ticket.id]);
  return env.envelope.history!;
}

type Reader = Pick<FencedRun, "agentId" | "ownerId" | "conversationId" | "place" | "mark" | "product">;
const turnsOf = (text: string): RenderedTurn[] => (text === "" ? [] : (JSON.parse(text) as RenderedTurn[]));
const said = (turns: RenderedTurn[]): string => JSON.stringify(turns);

describe("read_more's renderer (X1b): the earlier part, as the envelope's history writes it", () => {
  it("the Agent's own conversation: a page of a window is the history an envelope up to there carries — the Agent's own replies at its end included; `next` is where it began", async () => {
    const p = port();
    const owner = await person();
    const agent = (await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, persona: "A careful helper." })) as { id: string; conversationId: string };
    const own = agent.conversationId;
    const s1 = await say(own, owner, { text: "OWN-ONE 周六去哪" });
    await reply(agent.id, own, "REPLY-ONE 去爬山");
    const s2 = await say(own, owner, { text: "OWN-TWO 带什么" });
    await reply(agent.id, own, "REPLY-TWO 带水");
    const s3 = await say(own, owner, { text: "OWN-THREE 几点走" });
    await makeExternal(agent.id, owner.id);
    // The envelope of a run answering the second message: everything up to its last call (its own answer to it is not history yet).
    const history = await envelopeHistory(p, { conversation: own, agentId: agent.id, ownerId: owner.id, callerId: owner.id, lane: "own", seqs: [s2] });
    expect(said(history)).toContain("OWN-ONE");

    const reader: Reader = { agentId: agent.id, ownerId: owner.id, conversationId: own, place: "own", mark: null, product: "claude_code" };
    // A run answering the third message whose envelope began at it: the earlier part is everything before it — with REPLY-TWO, the
    // Agent's own answer to the second, which stands at the page's end.
    const page = await p.readMore()(db, reader as FencedRun, { after: 0, before: s3 });
    expect(page).not.toBeNull();
    const turns = turnsOf(page!.text);
    expect(turns).toEqual([
      { role: "user", parts: [{ type: "text", text: "OWN-ONE 周六去哪" }] },
      { role: "assistant", parts: [{ type: "text", text: "REPLY-ONE 去爬山" }] },
      { role: "user", parts: [{ type: "text", text: "OWN-TWO 带什么" }] },
      { role: "assistant", parts: [{ type: "text", text: "REPLY-TWO 带水" }] },
    ]);
    // …and it begins exactly as the envelope of a run up to the second message does.
    expect(history.length).toBeGreaterThanOrEqual(3);
    expect(turns.slice(0, history.length)).toEqual(history);
    expect(page!.text).not.toContain("OWN-THREE");
    expect(page!.next).toBe(s1);
    // Its owner's words and its own: nobody else's.
    expect(page!.given!.foreign).toBe(false);
    // Before where it began: nothing.
    expect(await p.readMore()(db, reader as FencedRun, { after: 0, before: s1 })).toEqual({ text: "", next: null });
    // A window that starts after the first exchange holds none of it.
    const later = await p.readMore()(db, reader as FencedRun, { after: s1, before: s3 });
    expect(later!.text).not.toContain("OWN-ONE");
    expect(later!.text).not.toContain("REPLY-ONE");
    expect(later!.text).toContain("OWN-TWO");
  });

  it("says the days of what was said before today where the envelope does, on the clock of whoever the run answers", async () => {
    const p = port();
    const owner = await person();
    const agent = (await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, persona: "A careful helper." })) as { id: string; conversationId: string };
    const own = agent.conversationId;
    await db.query("insert into accounts (principal_id, time_zone) values ($1, 'Pacific/Kiritimati') on conflict (principal_id) do update set time_zone = excluded.time_zone", [owner.id]);
    const line = (days: number) => ({ type: "text", text: `（系统记录，以下是${days ? "" : "今天"}${siteDate(new Date(Date.now() - days * 86_400_000), "Pacific/Kiritimati")}的消息${days ? "" : "。前面几天里说的「明天」「后天」，从说的那天算起，不从今天算"}）\n` });
    const ago = (days: number) => db.query("update messages set created_at = now() - make_interval(days => $2) where conversation_id = $1 and created_at > now() - interval '1 hour'", [own, days]);
    await say(own, owner, { text: "OWN-ONE 明天出发" });
    await reply(agent.id, own, "REPLY-ONE 一路顺风");
    await ago(3);
    const s2 = await say(own, owner, { text: "OWN-TWO 到了" });
    await reply(agent.id, own, "REPLY-TWO 玩得开心");
    await ago(1);
    const s3 = await say(own, owner, { text: "OWN-THREE 今天第几天" });
    await makeExternal(agent.id, owner.id);
    const history = await envelopeHistory(p, { conversation: own, agentId: agent.id, ownerId: owner.id, callerId: owner.id, lane: "own", seqs: [s3] });
    const page = await p.readMore()(db, { agentId: agent.id, ownerId: owner.id, conversationId: own, place: "own", mark: null, product: "claude_code" } as FencedRun, { after: 0, before: s3 });
    expect(turnsOf(page!.text)).toEqual([
      { role: "user", parts: [line(3), { type: "text", text: "OWN-ONE 明天出发" }] },
      { role: "assistant", parts: [{ type: "text", text: "REPLY-ONE 一路顺风" }] },
      { role: "user", parts: [line(1), { type: "text", text: "OWN-TWO 到了" }] },
      { role: "assistant", parts: [{ type: "text", text: "REPLY-TWO 玩得开心" }] },
    ]);
    expect(history).toEqual([...turnsOf(page!.text), { role: "user", parts: [line(0), { type: "text", text: "OWN-THREE 今天第几天" }] }]);
    expect(page!.given!.foreign).toBe(false);
    // What begins a page says its day whatever stood before it.
    const part = await p.readMore()(db, { agentId: agent.id, ownerId: owner.id, conversationId: own, place: "own", mark: null, product: "claude_code" } as FencedRun, { after: s2 - 1, before: s3 });
    expect(turnsOf(part!.text)[0]).toEqual({ role: "user", parts: [line(1), { type: "text", text: "OWN-TWO 到了" }] });
  });

  it("a group: labelled with the run's mark as its envelope labels them; nothing at or before the line, nothing from `before` on; a file by its name, never its content", async () => {
    const p = port();
    const owner = await person();
    const mia = await person();
    const ned = await person();
    const g = await group(app, owner, "楼里的群", [mia, ned]);
    const agent = (await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, persona: "A careful helper." })) as { id: string };
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    const line = await say(g, owner, { text: "BEFORE-LINE 线以前" });
    const a = await say(g, mia, { text: "MIA-EARLY 早上好" });
    const doc = await upload(mia, g, "notes.txt", "text/plain", Buffer.from("FILE-CONTENT 文件里的字", "utf8"));
    await say(g, mia, { text: "MIA-FILE 看附件", attachmentId: doc });
    const b = await say(g, owner, { text: "OWNER-MID 收到" });
    const call = await say(g, mia, { text: "MIA-CALL 帮我看看" });
    await makeExternal(agent.id, owner.id);
    // What the run's own envelope says of the earlier messages (text only: the profile reads no file here), for the labels.
    const history = await envelopeHistory(p, { conversation: g, agentId: agent.id, ownerId: owner.id, callerId: mia.id, lane: "others", seqs: [b] });

    const reader: Reader = { agentId: agent.id, ownerId: owner.id, conversationId: g, place: "group", mark: MARK, product: "claude_code" };
    const page = await p.readMore()(db, reader as FencedRun, { after: line, before: call });
    const turns = turnsOf(page!.text);
    const text = page!.text;
    expect(text).toContain(MARK);
    expect(text).toContain("MIA-EARLY");
    expect(text).toContain("OWNER-MID");
    expect(text).toContain("notes.txt");
    expect(text).not.toContain("FILE-CONTENT");
    expect(text).not.toContain("BEFORE-LINE");
    expect(text).not.toContain("MIA-CALL");
    expect(JSON.stringify(turns)).not.toContain('"attachment"');
    expect(page!.next).toBe(a);
    expect(page!.given!.foreign).toBe(true);
    // The labels are the envelope's own: Mia's first line is written exactly as the envelope of that window writes it.
    const labelled = (ts: RenderedTurn[]): string | undefined => ts.flatMap((t) => t.parts).map((x) => (x.type === "text" ? x.text : "")).find((s) => s.includes("MIA-EARLY"));
    expect(labelled(turns)).toBe(labelled(history));
  });

  it("a long history pages: each page the newest that fit, whole messages only, `next` where it began; the pages together are everything once", async () => {
    const p = port();
    const owner = await person();
    const mia = await person();
    const ned = await person();
    const g = await group(app, owner, "长群", [mia, ned]);
    const agent = (await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, persona: "A careful helper." })) as { id: string };
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    const seqs: number[] = [];
    // 12 messages of about 500 tokens each: more than one page of the group's room (2 000 here).
    for (let i = 0; i < 12; i++) seqs.push(await say(g, i % 2 ? owner : mia, { text: `LONG-${String(i).padStart(2, "0")} ${"山".repeat(700)}` }));
    const end = await say(g, mia, { text: "END" });
    await makeExternal(agent.id, owner.id);
    const reader: Reader = { agentId: agent.id, ownerId: owner.id, conversationId: g, place: "group", mark: MARK, product: "claude_code" };
    const seen: string[] = [];
    let before: number | null = end;
    let pages = 0;
    while (before !== null) {
      const page = await p.readMore()(db, reader as FencedRun, { after: 0, before });
      expect(page).not.toBeNull();
      if (page!.text === "") {
        expect(page!.next).toBeNull();
        break;
      }
      pages++;
      const found = [...page!.text.matchAll(/LONG-\d\d/g)].map((m) => m[0]);
      expect(found.length).toBeGreaterThan(0);
      // Newest kept: a page's messages are the ones right before `before`, oldest first.
      seen.unshift(...found);
      expect(page!.next).not.toBeNull();
      expect(page!.next!).toBeLessThan(before);
      before = page!.next;
      expect(pages).toBeLessThan(20);
    }
    expect(pages).toBeGreaterThan(1);
    expect(seen).toEqual(seqs.map((_, i) => `LONG-${String(i).padStart(2, "0")}`));
  });
});
