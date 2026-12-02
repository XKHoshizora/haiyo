import type { FastifyBaseLogger } from "fastify";
import type { Config } from "../config.ts";
import type { ConversationEvents } from "../conversations/events.ts";
import type { Queryable, Tx } from "../db.ts";
import { insertMessage, type StoredMessage } from "../messages/model.ts";
import { basisHash, BUILT, extensionsBuilt, lockContacts, lockForPost, lockMemoryOf, queueClamp, type Built } from "./basis.ts";
import { markCardPush, republishCards, type DeliverDeps } from "./deliver.ts";
import { guardHit, guardState, reveals, type GuardDeps } from "./guard.ts";
import type { AcceptExtension, AfterCommit } from "./seams.ts";
import { addDelivery, addExtension, errandOfRun, lockErrand, postExtension, queueTurn, readErrand } from "./store.ts";
import type { ErrandRow, QueuedTurn } from "./types.ts";

/**
 * Errands (托办), milestone 2, S3 (docs/design/2026-12-01-errands-m2-plan.md, the row S3; D7, D9): A's later instruction on X's own open
 * thread — an extension. What binds it to its thread (`continuationOf`, `latestReportOf`), its row written with the ask (`stageExtension`,
 * ask.ts), and its post (`acceptExtension`, the `AcceptExtension` seam R7 calls). Its notes pass is notes.ts `extensionPass`. Nothing of it
 * runs until extensions are built (basis.ts `EXTENSIONS_BUILT`; lane tests lift it through `built`). Nothing here logs a text: counters only.
 */

/**
 * The latest report of errand `errandId` delivered to its asking owner A (X's report, a message in A's own conversation with X): its
 * `errand_reports` id, or null while none has been delivered. What a NAMED continuation binds to (D9): the report the thread last brought
 * A. One statement.
 */
export async function latestReportOf(q: Queryable, errandId: string): Promise<string | null> {
  const { rows } = await q.query<{ report_id: string }>(
    `select d.report_id from errand_deliveries d
       join errands e on e.id = d.errand_id
       join messages m on m.id = d.message_id
      where d.errand_id = $1 and d.kind = 'report' and d.report_id is not null and d.owner_id = e.owner_id and d.agent_id = e.initiator_id
      order by m.seq desc limit 1`,
    [errandId],
  );
  return rows[0]?.report_id ?? null;
}

/** The thread an unnamed turn continues: the errand, its target and the report the turn answers. */
export interface Bound {
  errandId: string;
  targetId: string;
  reportId: string;
}

/**
 * The thread an UNNAMED turn of A's continues (D9; v2 §3.1 "continuation"), or null: of X's OPEN threads asked by A from this own
 * conversation, those with a report delivered here that the turn —
 *  - REPLIES to (`replyToSeq` on one of the turn's own messages: any report of that thread, an older one too), or
 *  - DIRECTLY FOLLOWS: the thread's latest delivered report, before the turn's first message, with no message of A's between;
 * EXACTLY ONE thread → that thread, bound to the report replied to (the latest such, when several), else the one followed. None, or more
 * than one thread → null: the turn is read as before (ask.ts `case "none"`). Never the newest thread, never a guess: a binding is to a report
 * A saw. One statement.
 */
export async function continuationOf(q: Queryable, o: { ownerId: string; agentId: string; conversationId: string; seqs: readonly number[] }): Promise<Bound | null> {
  const { rows } = await q.query<{ errand_id: string; target_id: string; report_id: string; seq: string; replied: boolean }>(
    `with reports as (
       select d.errand_id, e.target_id, d.report_id, m.seq, m.seq = max(m.seq) over (partition by d.errand_id) as latest
         from errand_deliveries d
         join errands e on e.id = d.errand_id and e.state = 'open' and e.owner_id = $2 and e.initiator_id = $3 and e.own_conversation_id = $1
         join messages m on m.id = d.message_id and m.conversation_id = $1
        where d.kind = 'report' and d.report_id is not null and d.owner_id = $2 and d.agent_id = $3),
     replied as (
       select (m.body ->> 'replyToSeq')::bigint as seq from messages m
        where m.conversation_id = $1 and m.seq = any($4::bigint[]) and m.sender_id = $2 and jsonb_typeof(m.body -> 'replyToSeq') = 'number')
     select r.errand_id, r.target_id, r.report_id, r.seq::text as seq, r.seq in (select seq from replied) as replied
       from reports r
      where r.seq in (select seq from replied)
         or (r.latest and r.seq < (select min(s) from unnest($4::bigint[]) s)
             and not exists (select 1 from messages o where o.conversation_id = $1 and o.sender_id = $2
                               and o.seq > r.seq and o.seq < (select min(s) from unnest($4::bigint[]) s)))
      order by replied desc, r.seq desc`,
    [o.conversationId, o.ownerId, o.agentId, o.seqs],
  );
  if (new Set(rows.map((r) => r.errand_id)).size !== 1) return null;
  const r = rows[0]!;
  return { errandId: r.errand_id, targetId: r.target_id, reportId: r.report_id };
}

/**
 * D9: A's extension of open errand `e` (its row held by the caller, the ask's transaction), written WITH the ask: an `errand_extensions`
 * row `staged` at R + 1 with the instruction's call seqs and the report it answers. Extensions are serial (one `extension` obligation at a
 * time, `errand_owed`'s key; `passExtension`): while one is not yet posted → `pending`, nothing written (the ask answers `unavailable`,
 * which 重试 tries again — said so, never dropped). The ask stores its instruction at R + 1 beside it (staged: `disclosedSet` reads it
 * only once the post raises the revision, D7).
 */
export async function stageExtension(t: Tx, e: Pick<ErrandRow, "id" | "revision">, x: { callSeqs: readonly number[]; reportId: string | null }): Promise<"staged" | "pending"> {
  const pending = await t.query("select 1 from errand_extensions where errand_id = $1 and state <> 'posted'", [e.id]);
  if ((pending.rowCount ?? 0) > 0) return "pending";
  return (await addExtension(t, { errandId: e.id, revision: e.revision + 1, callSeqs: x.callSeqs, reportId: x.reportId })) ? "staged" : "pending";
}

/** What the extension's post needs (`acceptExtension`). */
export interface ExtensionDeps extends GuardDeps {
  config: GuardDeps["config"] & Pick<Config, "errands">;
  log: Pick<FastifyBaseLogger, "info" | "error">;
  /** After commit: the turn the post queued (Y's answer), and the outbox delivered (A's `said` line, the cards pushed again). */
  afterCommit?: AfterCommit;
  /** After commit: X's message to S's sockets. */
  conversations?: Pick<ConversationEvents, "publish">;
  realtime?: DeliverDeps["realtime"];
  /** What is built (basis.ts; absent: the constants): until extensions are, every post is `refused`. */
  built?: Built;
}

type PostOutcome = "posted" | "refused" | "private" | "moved";

/**
 * D7, the extension's post (the `AcceptExtension` seam: R7's run calls it with its cleaned text) — "publish before first use":
 *  0. extensions built, run `runId` an `extension` of its errand's initiator at revision R + 1, its errand `open` at R with an S; else
 *     `refused`;
 *  1. outside any transaction, against revision R (the run's input; nothing staged at R + 1 is released yet, so a staged vault note in the
 *     text is a hit): the verbatim guard (`guardHit`) and `reveals` (the site judge, fail closed) on one snapshot (`guardState`) → a hit
 *     → `private`, nothing written;
 *  2. ONE transaction under the opening's lock order (basis.ts: pair locks → S → both Agents → contacts → the errand → A's and X's memory
 *     locks): the errand still `open` at R in S, the run still running, not interrupted; the snapshot's record (`basisHash`) still what was
 *     checked (a difference → the checks once more from the new state; a second → `refused`); then the row `posted` with the revision raised
 *     to R + 1, its count and X's fuse, the unsure run and X's consultations reset and the card version raised (store.ts `postExtension`;
 *     false → `refused`) and the push marked (`markCardPush`) — so A's card lists the extension's notes from this commit, the commit that
 *     also carries the message: X's text in S (its `client_txn` the run's id), A's line `said` (「{X} 补充了一句」, `n` = the message's seq
 *     in S, so the card links that message), and Y's turn (the extension is X's word: `next_side` the target, X's owed step dropped, Y's
 *     answer owed and queued under the clamp) → `posted`.
 * After commit: the message to S's sockets, the cards pushed again, `afterCommit` with the queued turn (it delivers the line).
 */
export async function acceptExtension(deps: ExtensionDeps, runId: string, cleanedText: string): Promise<"posted" | "refused" | "private"> {
  const built = deps.built ?? BUILT;
  if (!extensionsBuilt(built)) return "refused";
  const of = await errandOfRun(deps.db, runId);
  if (!of || of.step !== "extension" || of.side !== "initiator" || of.revision === null) return "refused";
  const head = await readErrand(deps.db, of.errandId);
  if (!head || head.state !== "open" || head.conversationId === null || head.revision !== of.revision - 1) return "refused";
  const revision = head.revision;
  let queued: QueuedTurn | null = null;
  let posted: StoredMessage | null = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const snapshot = await guardState(deps.db, head.id, revision);
    if (guardHit(cleanedText, snapshot.items)) {
      deps.log.info({ metric: "errand_guard", at: "extension" }, "an errand's text met the verbatim guard");
      return "private";
    }
    if ((await reveals(deps, head, cleanedText, revision, { items: snapshot.items })).verdict !== "clean") return "private";
    const basis = basisHash(snapshot);
    const out = await deps.db.tx(async (t): Promise<PostOutcome> => {
      queued = null;
      posted = null;
      const s = await lockForPost(t, head);
      await lockContacts(t, head);
      const e = await lockErrand(t, head.id);
      if (e) await lockMemoryOf(t, e);
      if (!e || e.state !== "open" || s === null || e.conversationId !== s || e.revision !== revision) return "refused";
      const live = await t.query(
        `select 1 from agent_runs where id = $1 and status = 'running' and interrupted is null and errand_id = $2 and errand_step = 'extension'
            and errand_revision = $3 and agent_id = $4 and conversation_id = $5`,
        [runId, e.id, revision + 1, e.initiatorId, s],
      );
      if ((live.rowCount ?? 0) === 0) return "refused";
      if (basisHash(await guardState(t, e.id, revision)) !== basis) return "moved";
      if (!(await postExtension(t, e.id, revision + 1))) return "refused";
      await markCardPush(t, e.id, built);
      const message = await insertMessage(t, s, e.initiatorId, "text", { text: cleanedText }, runId, null);
      await addDelivery(t, { errandId: e.id, ownerId: e.ownerId, agentId: e.initiatorId, kind: "line", code: "said", n: message.seq });
      await t.query(
        `with step as (delete from errand_owed where errand_id = $1 and side = 'initiator' and kind = 'step')
         update errands set next_side = 'target', idle_since = null where id = $1`,
        [e.id],
      );
      const turn = await queueTurn(t, e.id, "target", "answer", queueClamp(deps.config.errands.turnsPerSide, built));
      queued = turn === "deferred" ? null : turn;
      posted = message;
      return "posted";
    });
    if (out === "moved") continue;
    deps.log.info({ metric: "errand_extension", outcome: out }, "an errand's extension was posted or refused");
    // (Assigned in the transaction's closure: read back with their declared types.)
    const message = posted as StoredMessage | null;
    if (out === "posted" && message !== null) {
      deps.conversations?.publish({ messages: [message], conversations: [] }, deps.log);
      await republishCards(deps, head.id);
      deps.afterCommit?.(head.id, { queued: queued as QueuedTurn | null });
    }
    return out;
  }
  deps.log.info({ metric: "errand_extension", outcome: "moved" }, "what an errand's extension rests on changed twice before its post");
  return "refused";
}

/** The `AcceptExtension` seam over `deps` (service.ts wires it: a written need of S3). */
export function createAcceptExtension(deps: ExtensionDeps): AcceptExtension {
  return (runId, cleanedText) => acceptExtension(deps, runId, cleanedText);
}
