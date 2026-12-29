import type { FastifyInstance } from "fastify";
import { VISIBLE_JOIN } from "../../../conversations/store.ts";
import type { Queryable, Tx } from "../../../db.ts";
import { MESSAGE_TEXT_MAX } from "../../../messages/send.ts";
import { attachmentsOf, notReport, type MessageBody } from "../../../messages/model.ts";
import { hasVisibleText } from "../../../schemas.ts";
import type { RunEnd, RunTicket } from "../../runtime/port.ts";
import { AccountDisabled } from "../../../metering/admit.ts";
import { lockAgent } from "../../store.ts";
import { admitExternal } from "../admit.ts";
import { asksOf, ownersOwnWords, partition } from "../authority.ts";
import { topicOf } from "../desk.ts";
import { lockStanding, standingSql } from "../kind.ts";
import { AGENT_ERROR, DEADLINES } from "../sweep.ts";
import { grantOf, type Grant } from "./grant.ts";
import type { CloudProduct } from "./products.ts";

/**
 * What an assistant connected by URL can do in Haiyo, and all of it (docs/design/2026-12-13-haiyo-mcp-connector.md, "First slice,
 * 2026-12-16"): LOOK at what its owner wrote to it in their private chat, and ANSWER there.
 *
 * ONLY THE OWNER'S TYPED WORDS LEAVE HAIYO. The assistant can usually read its owner's mail and files and act for them, so a sentence
 * somebody else wrote must not reach it, not even in quotes and with a warning. `linesOf` is the one reader: text the owner sent in this
 * one conversation, by its `text` field alone. A quote, a file, its name, a forward, a notice, a report, an earlier answer, a title and every
 * person's name have no way through it; where the owner's line came with a quote or a file, or is a forward, that fact is said and nothing of it. And only
 * what was written after this connection began (`Grant.sinceSeq`): never the chat before it, nor what an assistant it replaced was shown,
 * nor what was written while none was connected.
 *
 * Looking changes nothing: no claim, no read mark. What waits is the Agent's one queued reply there (`agent_runs`, made by the send as for
 * every external Agent: `owner_message` asks only), so stopping it, its 7 days and 重试 are the ones every reply has. Its reference names
 * the run and the last line it asks. Two looking at once both see it. The first ANSWER takes it under the run's lock, posts and ends it;
 * every other is told it is answered. An answer written before the owner's newest line is sent back to look again.
 *
 * Lock order: conversation, Agent, binding, run, account (`admitExternal`), as every external run's. Nothing here calls a model, holds
 * points or logs a word.
 */

/** The owner's lines before those that wait, so that 「那第二个呢」 can be understood: this many, this long together, whole lines only. */
const EARLIER_LINES = 10;
const EARLIER_CHARS = 4000;

export interface Line {
  text: string;
  /** When it was sent (ISO). */
  at: string;
  /** What came with it and is not shown here. */
  notShown?: Array<"quote" | "file" | "forward">;
}
export interface Waiting {
  item: string;
  lines: Line[];
}
export interface Looked {
  waiting: Waiting[];
  earlier: Line[];
}

const REFERENCE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([1-9]\d{0,15})$/;
const referenceOf = (runId: string, seqs: readonly number[]): string => `${runId}.${Math.max(...seqs)}`;

/**
 * THE reader (see the head): the owner's own lines of their conversation with this Agent since this connection began, by the condition
 * given (`$4`…), oldest first.
 */
async function linesOf(q: Queryable, g: Grant, where: string, params: readonly unknown[]): Promise<Array<Line & { seq: number }>> {
  const { rows } = await q.query<{ seq: string; kind: string; body: MessageBody; created_at: Date }>(
    `select m.seq::text as seq, m.kind, m.body, m.created_at from messages m ${VISIBLE_JOIN}
      where m.conversation_id = $2 and m.sender_id = $1 and m.seq > $3 and m.kind in ('text', 'file', 'forward') and ${notReport("m")} and ${where}`,
    [g.ownerId, g.conversationId, g.sinceSeq, ...params],
  );
  return rows
    .map((r) => {
      // (A forward is somebody else's words and files: that there is one, and nothing else.)
      const forward = r.kind === "forward";
      const notShown: Line["notShown"] = forward ? ["forward"] : [...(typeof r.body.replyToSeq === "number" ? (["quote"] as const) : []), ...(attachmentsOf(r.body).length > 0 ? (["file"] as const) : [])];
      return { seq: Number(r.seq), text: !forward && typeof r.body.text === "string" ? r.body.text : "", at: r.created_at.toISOString(), ...(notShown.length > 0 ? { notShown } : {}) };
    })
    .sort((a, b) => a.seq - b.seq);
}
const shown = ({ seq: _seq, ...line }: Line & { seq: number }): Line => line;

/** The one reply that may wait for this assistant: the Agent's queued run in its own conversation, asked by its owner alone. */
async function waitingRun(q: Queryable, g: Grant): Promise<{ id: string; seqs: number[] } | null> {
  const { rows } = await q.query<{ id: string }>(
    `select r.id from agent_runs r where r.agent_id = $1 and r.conversation_id = $2 and r.owner_id = $3 and r.producer = 'external' and r.purpose = 'reply'
        and r.status = 'queued' and r.lane = 'own' and r.errand_id is null and (r.deadline_at is null or r.deadline_at > clock_timestamp())
      order by r.created_at limit 1`,
    [g.agentId, g.conversationId, g.ownerId],
  );
  if (!rows[0]) return null;
  const asks = (await asksOf(q, [rows[0].id])).get(rows[0].id) ?? [];
  if (asks.length === 0 || !asks.every((a) => ownersOwnWords(a, g.ownerId) && a.errand === null && a.seq > 0)) return null;
  return { id: rows[0].id, seqs: asks.map((a) => a.seq) };
}

/** What waits. `t`: the transaction in which the grant was just asked again and held (mcp.ts): nothing is read after a 断开. */
export async function look(t: Tx, g: Grant): Promise<Looked> {
  const q: Queryable = t;
  const run = await waitingRun(q, g);
  const asked = run === null ? [] : await linesOf(q, g, "m.seq = any($4::bigint[])", [run.seqs]);
  const before = asked[0]?.seq ?? null;
  // (Of the topic they are in: what the owner closed with 「开始新话题」 stays closed.)
  const recent = await linesOf(q, g, `m.seq > $4 and ($5::bigint is null or m.seq < $5) order by m.seq desc limit ${EARLIER_LINES}`, [await topicOf(q, g.conversationId), before]);
  let room = EARLIER_CHARS;
  const earlier: Line[] = [];
  for (const l of recent.reverse()) {
    room -= l.text.length;
    if (room < 0) break;
    earlier.unshift(shown(l));
  }
  return { waiting: run === null || asked.length === 0 ? [] : [{ item: referenceOf(run.id, run.seqs), lines: asked.map(shown) }], earlier };
}

/**
 * How an answer came out. `gone`: nothing of that name waits for this assistant (another's, never there, stopped by the owner, run out,
 * from before this connection: one word for all). `answered`: it was, by this call's own first try or by another session. `changed`: the
 * owner has written more since. `paused`: the owner paused the Agent. `unavailable`: nothing was posted; try again. `revoked`: the
 * connection ended while the call was on its way (the token opens nothing any more).
 */
export type Answered = "posted" | "answered" | "changed" | "gone" | "paused" | "unavailable" | "revoked";

/** What an answer may not be, before anything is read: `empty`, `long`, `marked` (Haiyo's own tags, which would draw a card to confirm). */
export function textProblem(text: string): "empty" | "long" | "marked" | null {
  if (!hasVisibleText(text)) return "empty";
  if (Array.from(text).length > MESSAGE_TEXT_MAX) return "long";
  return /<\/?af-/i.test(text) ? "marked" : null;
}

export async function answer(app: FastifyInstance, token: string, g: Grant, open: readonly CloudProduct[], item: string, text: string): Promise<Answered> {
  const { db, config } = app.deps;
  const ref = REFERENCE.exec(item);
  if (ref === null) return "gone";
  const run: RunTicket = { id: ref[1]!, agentId: g.agentId, ownerId: g.ownerId, conversationId: g.conversationId };

  // TAKEN: everything asked again under the locks, then the run is this answer's.
  const taken = await db.tx(async (t): Promise<{ offer: string } | Answered> => {
    const agent = await lockAgent(t, g.agentId, g.conversationId, standingSql);
    const standing = await lockStanding(t, agent.id);
    const now = await grantOf(t, token, open, true);
    if (now === null || now.connectionId !== g.connectionId || standing === null || !standing.bound) return "revoked";
    const { rows } = await t.query<{ status: string; late: boolean }>(
      `select status, deadline_at is not null and deadline_at <= clock_timestamp() as late from agent_runs
        where id = $1 and agent_id = $2 and conversation_id = $3 and owner_id = $4 and producer = 'external' and purpose = 'reply' and lane = 'own' and errand_id is null for update`,
      [run.id, run.agentId, run.conversationId, run.ownerId],
    );
    const r = rows[0];
    if (!r) return "gone";
    if (r.status === "done" || r.status === "running") return "answered";
    if (r.status !== "queued" || r.late) return "gone";
    if (agent.paused) return "paused";
    const asks = (await asksOf(t, [run.id])).get(run.id) ?? [];
    if (asks.length === 0 || partition({ ownerId: agent.ownerId, asks }, standing).wait.length > 0) return "gone";
    // (Only one this connection was shown: something asked after it began.)
    if (asks.every((a) => a.seq <= now.sinceSeq)) return "gone";
    if (referenceOf(run.id, asks.map((a) => a.seq)) !== item) return "changed";
    await admitExternal(t, config, run.id, { ...agent, external: standing }, null, () => new Date());
    const claimed = await t.query<{ offer_id: string }>(
      `update agent_runs r
          set status = 'running', started_at = clock_timestamp(), offered_at = clock_timestamp(), accepted_at = clock_timestamp(), offer_id = gen_random_uuid(),
              attempt = r.attempt + 1, offers = r.offers + 1, generation = $2, claimed_by = $3, claimed_at = clock_timestamp(), external_launch = 'subscription',
              may_ask = false, processor = coalesce((select xa.processor from external_agents xa where xa.agent_id = r.agent_id), ''),
              lease_until = clock_timestamp() + make_interval(secs => $4), deadline_at = clock_timestamp() + make_interval(secs => $5), outcome_at_deadline = 'agent_no_answer'
        where r.id = $1 returning r.offer_id`,
      [run.id, g.generation, g.connectionId, DEADLINES.leaseSeconds, DEADLINES.replySeconds],
    );
    return { offer: claimed.rows[0]!.offer_id };
  }).catch((err: unknown) => {
    // (Disabled since the call's own check: as a token that opens nothing.)
    if (err instanceof AccountDisabled) return "gone" as const;
    throw err;
  });
  if (typeof taken === "string") return taken;

  // POSTED and ended in one transaction, by the port's one external post: refused under its locks if the owner stopped it, or took the
  // connection away, in between.
  const holds = async (t: Tx): Promise<boolean> =>
    (
      await t.query(
        `select 1 from agent_runs r join external_connections xc on xc.id = $3
          where r.id = $1 and r.offer_id = $2 and r.status = 'running' and r.generation = xc.generation and xc.revoked_at is null and r.lease_until > clock_timestamp()`,
        [run.id, taken.offer, g.connectionId],
      )
    ).rowCount === 1;
  const end = (outcome: "posted" | "refused" | "empty"): RunEnd => (outcome === "posted" ? { status: "done" } : outcome === "refused" ? { status: "cancelled" } : AGENT_ERROR);
  try {
    const outcome = await app.agentPort.postExternal(run, { text, reasoning: "", stopped: false, truncated: false }, holds, end);
    return outcome === "posted" ? "posted" : "gone";
  } catch {
    // Posted and committed, and only the telling failed? Then it is posted. Otherwise the run is ended now, and the owner reads that it
    // failed and can press 重试 (failing that too, its lease ends it).
    app.log.error({ runId: run.id, code: "cloud_post" }, "external assistant: an answer could not be posted");
    await app.agentPort.endExternalRun(run, AGENT_ERROR, "running").catch(() => false);
    const after = await db.query<{ status: string }>("select status from agent_runs where id = $1", [run.id]).catch(() => null);
    return after?.rows[0]?.status === "done" ? "posted" : "unavailable";
  }
}
