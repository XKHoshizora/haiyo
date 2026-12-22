import type { FastifyBaseLogger } from "fastify";
import type { Config } from "../config.ts";
import type { ConversationEvents } from "../conversations/events.ts";
import { takenBackSql } from "../conversations/store.ts";
import type { Queryable, Tx } from "../db.ts";
import { insertMessage, type StoredMessage } from "../messages/model.ts";
import type { EndedRuns } from "../agents/group-leave.ts";
import { discoverableSql, reachSql } from "../social/reach.ts";
import { pastLifetime } from "./engine.ts";
import { endWayClosed, errandReach } from "./ground.ts";
import { closePerson, personOpen } from "./person-close.ts";
import { personReplyNewer, tagMessage } from "./person-thread.ts";
import { basisHash, lockContacts, lockForPost, lockMemoryOf, queueClamp } from "./basis.ts";
import { bumpCard, markCardPush, republishCards, versionRaised, type DeliverDeps } from "./deliver.ts";
import { guardHit, guardState, reveals, shownFields, type GuardDeps, type GuardItem } from "./guard.ts";
import type { AfterCommit, ExtensionCited } from "./seams.ts";
import {
  addDelivery,
  addExtension,
  endErrand,
  errandOfRun,
  isPerson,
  lockErrand,
  personSql,
  postExtension,
  queueTurn,
  readErrand,
  settleErrand,
  takeOwed,
} from "./store.ts";
import type { ErrandRow, Fuse, QueuedTurn } from "./types.ts";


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

/**
 * The thread an unnamed turn answers: the errand, the speaker's side of it and whether it is still open, the thread's OTHER Agent, the
 * report the turn answers, that report's message in this own conversation and its text as the speaker read it.
 */
export interface Bound {
  errandId: string;
  /** The speaker's side: `initiator` (A answering X's report), `target` (B answering Y's report). */
  side: "initiator" | "target";
  /** Whether the thread is still `open` (else it has ended: `done` or `ended`). */
  open: boolean;
  /** The thread's other Agent: Y for A's turn, X for B's. */
  otherId: string;
  reportId: string;
  /** The report's message, delivered into this own conversation. */
  messageId: string;
  /** The report's text AS DELIVERED to its owner (the message's body: links and calls stripped, deliver.ts) — what the judgement reads. */
  report: string;
  /** P4 (item 5): a thread of an errand to a PERSON — `otherId` is that person; ask.ts binds the turn through `askPerson`. */
  person?: true;
}

/**
 * The thread an UNNAMED turn of an owner's answers (D9; v2 §3.1 "continuation"; F1: both sides, open or ended): of the threads the
 * speaking owner's Agent took part in — as initiator (asked by this owner from this own conversation) or as target (of this owner's Agent)
 * — each with its LATEST report delivered to this owner in this own conversation before the turn's first message, those the turn —
 *  - REPLIES to (`replyToSeq` on one of the turn's own messages naming a report of that thread delivered before it: of an OPEN thread any
 *    of its reports, an older one too — the quote names the THREAD —; of an ENDED one only its latest), or else
 *  - DIRECTLY FOLLOWS: its latest delivered report, with no message of the owner's between it and the turn.
 * An ENDED thread (`done`, `ended`) counts only while no newer errand between the same two Agents (either direction) OPENED since it (F1
 * fix round 1, item 2: a withdrawn or never-posted draft supersedes nothing): the newest thread is the one a reply means. A thread whose
 * other Agent the speaker's Agent could not be sent to now — deleted, blocked or barred either way (`reachSql`), or another owner's Agent
 * not discoverable to the speaker and to its Agent — is no candidate (fix round 1, item 5: filtered before counted). A reply outranks
 * adjacency (a quote is the owner pointing at a thread); and a turn that QUOTES a report of this conversation whose thread is not bound
 * (superseded, not a candidate, an older report of an ended thread) is bound to nothing — never by adjacency to another thread (fix round
 * 1, item 2). EXACTLY ONE thread → that thread, bound to its latest report delivered before the owner spoke (D9: "the latest delivered
 * report", whichever report the quote pointed at; fix round 1, #4); MORE than one → `many` with their other Agents (ask.ts answers
 * `ambiguous`, never a guess and never the incoming peer); none → null (the turn is a new ask, read as before). One statement.
 * (An errand to a person, P4 — the brief's item 5, in place of P2's "no candidate": its thread binds the speaker's own turn (as initiator
 * only: P is no Agent) when the turn quotes its report alone, or its report is the nearest above an unquoted turn — never as one of `many`,
 * never by adjacency to an older thread behind it (P2 fix round 1, B). An ended person thread binds while no newer person errand of this
 * owner's Agent to the same person opened since. P's way is read by the ask (`askPerson`), not here. Told by store.ts `personSql`.)
 * (The integrated fix round, A — the binding never guesses: a turn quoting ANY message that is no report of a bound thread is bound to
 * nothing; and a person thread's report that is not bound — superseded — still stops adjacency when it is the nearest report above.)
 */
export async function continuationOf(
  q: Queryable,
  o: { ownerId: string; agentId: string; conversationId: string; seqs: readonly number[]; socialOn: boolean },
): Promise<Bound | { many: string[] } | null> {
  const socialOn = o.socialOn ? "true" : "false";
  const sendable = `((${reachSql({ subject: "$3::uuid", agent: "l.other_id", where: "social", socialOn })}) not in ('gone', 'blocked', 'barred')
          and ((select op.owner_id from principals op where op.id = l.other_id) = $2
               or (${discoverableSql({ agent: "l.other_id", viewer: "$2::uuid", socialOn })} and ${discoverableSql({ agent: "l.other_id", viewer: "$3::uuid", socialOn })})))`;
  const { rows } = await q.query<{
    errand_id: string;
    side: "initiator" | "target";
    open: boolean;
    other_id: string;
    report_id: string;
    message_id: string;
    report: string | null;
    replied: boolean;
    quoted: boolean;
    person: boolean;
    seq: string;
    stop_seq: string | null;
  }>(
    `with first as (select min(s) as seq from unnest($4::bigint[]) s),
     reports as (
       select d.errand_id, e.state = 'open' as open, e.created_at, ${personSql("e")} as person,
              case when e.initiator_id = $3 then 'initiator' else 'target' end as side,
              case when e.initiator_id = $3 then e.target_id else e.initiator_id end as other_id,
              d.report_id, m.id as message_id, m.seq, m.body ->> 'text' as report
         from errand_deliveries d
         join errands e on e.id = d.errand_id and e.state in ('open', 'done', 'ended')
              and ((e.owner_id = $2 and e.initiator_id = $3 and e.own_conversation_id = $1) or (e.target_owner_id = $2 and e.target_id = $3))
         join messages m on m.id = d.message_id and m.conversation_id = $1
        where d.kind = 'report' and d.report_id is not null and d.owner_id = $2 and d.agent_id = $3 and m.seq < (select seq from first)),
     latest as (
       select distinct on (errand_id) errand_id, open, created_at, person, side, other_id, report_id, message_id, seq, report from reports
        order by errand_id, seq desc),
     replied as (
       select (m.body ->> 'replyToSeq')::bigint as seq from messages m
        where m.conversation_id = $1 and m.seq = any($4::bigint[]) and m.sender_id = $2 and jsonb_typeof(m.body -> 'replyToSeq') = 'number'),
     bound as (
       select l.*,
              case when l.open then exists (select 1 from reports r where r.errand_id = l.errand_id and r.seq in (select seq from replied))
                   else l.seq in (select seq from replied) end as replied
         from latest l
        where (l.person
               and (l.open
                    or not exists (select 1 from errands n
                                    where n.owner_id = $2 and n.initiator_id = $3 and n.target_id = l.other_id and ${personSql("n")}
                                      and n.id <> l.errand_id and n.opened_at is not null and n.created_at > l.created_at)))
           or (not l.person and (l.open
                or not exists (select 1 from errands n
                                where least(n.initiator_id, n.target_id) = least($3::uuid, l.other_id)
                                  and greatest(n.initiator_id, n.target_id) = greatest($3::uuid, l.other_id)
                                  and n.id <> l.errand_id and n.opened_at is not null and n.created_at > l.created_at))
               and ${sendable})),
     quoted as (select exists (select 1 from replied) as quoted),
     stop as (select max(l.seq) as seq from latest l where l.person and l.errand_id not in (select errand_id from bound))
     select b.errand_id, b.side, b.open, b.other_id, b.report_id, b.message_id, b.report, b.replied, (select quoted from quoted) as quoted,
            b.person, b.seq::text as seq, (select seq from stop)::text as stop_seq from bound b
      where b.replied
         or not exists (select 1 from messages o where o.conversation_id = $1 and o.sender_id = $2
                          and o.seq > b.seq and o.seq < (select seq from first))
      order by b.errand_id`,
    [o.conversationId, o.ownerId, o.agentId, o.seqs],
  );
  const toBound = (r: (typeof rows)[number]): Bound => ({
    errandId: r.errand_id,
    side: r.side,
    open: r.open,
    otherId: r.other_id,
    reportId: r.report_id,
    messageId: r.message_id,
    report: r.report ?? "",
    ...(r.person ? { person: true as const } : {}),
  });
  const replied = rows.filter((r) => r.replied);
  // P4 (the brief's item 5; P2 fix round 1, B kept): a person thread binds — a quote of its report alone, or (unquoted) its report nearest
  // above the turn — and only so: a person thread is never one of `many` (an ambiguity is between Agents), and a quote that names a person
  // thread beside another binds nothing.
  if (replied.some((r) => r.person)) return replied.length === 1 ? toBound(replied[0]!) : null;
  // A quote of a report whose thread is not bound here — or of any message that is no report of a bound thread (the integrated fix round,
  // A i: A's own earlier words, X's ordinary message) — is bound to nothing: never to an adjacent thread (the binding never guesses).
  if (replied.length === 0 && rows.some((r) => r.quoted)) return null;
  if (replied.length === 0) {
    const nearest = rows.reduce<(typeof rows)[number] | null>((n, r) => (n === null || Number(r.seq) > Number(n.seq) ? r : n), null);
    // (A ii: a report of a person thread that is not bound — superseded by a newer card to the same person — stops adjacency as a bound
    // person report does: nearer than every candidate → bound to nothing, never to an older thread's report behind it.)
    if (nearest !== null && nearest.stop_seq !== null && Number(nearest.stop_seq) > Number(nearest.seq)) return null;
    if (nearest?.person) return toBound(nearest);
  }
  const threads = (replied.length > 0 ? replied : rows).filter((r) => !r.person);
  if (threads.length === 0) return null;
  if (threads.length > 1) return { many: threads.map((r) => r.other_id) };
  return toBound(threads[0]!);
}

/**
 * F1: under the ask's pair locks, whether errand `errandId` (an ENDED thread an unnamed turn answered) is still the newest errand between
 * its two Agents — no other errand of the pair (either direction) that OPENED was made after it (fix round 1, item 2: a withdrawn or
 * never-posted draft supersedes nothing). One statement.
 */
export async function newestOfPair(q: Queryable, errandId: string): Promise<boolean> {
  const { rows } = await q.query(
    `select 1 from errands o join errands n
         on least(n.initiator_id, n.target_id) = least(o.initiator_id, o.target_id)
        and greatest(n.initiator_id, n.target_id) = greatest(o.initiator_id, o.target_id)
        and n.id <> o.id and n.opened_at is not null and n.created_at > o.created_at
      where o.id = $1 limit 1`,
    [errandId],
  );
  return rows.length === 0;
}

/**
 * D9: A's extension of open errand `e` (its row held by the caller, the ask's transaction), written WITH the ask: an `errand_extensions`
 * row `staged` at R + 1 with the instruction's call seqs and the report it answers. Extensions are serial (one `extension` obligation at a
 * time, `errand_owed`'s key; `passExtension`): while one is not yet posted → `pending`, nothing written (the ask answers `unavailable`,
 * which 重试 tries again — said so, never dropped). An unposted row is always at R + 1 (its post is what raises R), so the row's key
 * (errand, revision) is the whole check: one statement. The ask stores its instruction at R + 1 beside it (staged: `disclosedSet` reads
 * it only once the post raises the revision, D7).
 */
export async function stageExtension(t: Tx, e: Pick<ErrandRow, "id" | "revision">, x: { callSeqs: readonly number[]; reportId: string | null }): Promise<"staged" | "pending"> {
  return (await addExtension(t, { errandId: e.id, revision: e.revision + 1, callSeqs: x.callSeqs, reportId: x.reportId })) ? "staged" : "pending";
}

/** What the extension's post needs (`acceptExtension`). */
export interface ExtensionDeps extends GuardDeps {
  config: GuardDeps["config"] & Pick<Config, "errands" | "social">;
  log: Pick<FastifyBaseLogger, "info" | "error">;
  /** After commit: the turn the post queued (Y's answer), and the outbox delivered (A's `said` line, the cards pushed again). */
  afterCommit?: AfterCommit;
  /** After commit: X's message to S's sockets. */
  conversations?: Pick<ConversationEvents, "publish">;
  realtime?: DeliverDeps["realtime"];
  /**
   * The integrated fix round, C: after a supplement to a PERSON was held (committed) — its post is due at `holdUntil` (the service's hold
   * timer, the opening's: opening.ts `postOpening`, which posts a held supplement of an open person card).
   */
  held?: (errandId: string, holdUntil: Date) => void;
  /** The service's clock (ms), the hold window's. Default `Date.now`. */
  now?: () => number;
}

type PostOutcome = "posted" | "held" | "refused" | "private" | "moved" | "regenerate" | "ended" | "recalled";

/** An Agent errand's supplement makes it the target's turn, X's owed step dropped (unchanged, statement for statement). */
const AGENT_TURN = `with step as (delete from errand_owed where errand_id = $1 and side = 'initiator' and kind = 'step')
     update errands set next_side = 'target', idle_since = null where id = $1`;

/**
 * The extension's post itself, in the caller's transaction under the post's locks, every check passed (`acceptExtension`; a held
 * supplement's `postHeldSupplement`): the row `posted` with the revision raised to R + 1 (store.ts `postExtension`; false → null, nothing
 * written), the push marked, X's text in S (its `client_txn` the run that wrote it), tagged on a person thread, A's line `said`, the turn the
 * target's (an Agent errand: X's owed step dropped; a person card: P's step kept, moved to R + 1 — one life, §4), and — when this post took a side to its fuse — the thread
 * settled by the fuse (`fused`). What `acceptExtension` did before the integrated fix round, moved here unchanged.
 */
async function publishExtension(
  t: Tx,
  e: ErrandRow,
  s: string,
  revision: number,
  text: string,
  cited: ExtensionCited,
  clientTxn: string,
  E: Config["errands"],
  items: readonly GuardItem[],
): Promise<{ message: StoredMessage; fused: boolean } | null> {
  if (!(await postExtension(t, e.id, revision + 1))) return null;
  // `postExtension` raised the card version: the mark below raises it no more (S4 fix round 1, #7: one raise a commit).
  await versionRaised(t, e.id);
  await markCardPush(t, e.id);
  // (R7x, finding 9: with what its text cites, as a step's post stores it — agents/conversation.ts `citedFields`, the port's. Its web pages
  // as every line shown to someone else keeps them: a page that meets the errand's guard items is left out — guard.ts `shownFields`.)
  const message = await insertMessage(t, s, e.initiatorId, "text", { text, ...shownFields(cited, items) }, clientTxn, null);
  const person = isPerson(e);
  // (P4, N3: a person thread's supplement carries the errand's tag, as every post of X's there.)
  if (person) await tagMessage(t, message.id, e.id);
  await addDelivery(t, { errandId: e.id, ownerId: e.ownerId, agentId: e.initiatorId, kind: "line", code: "said", n: message.seq });
  if (person) {
    // One life (§4): posting a supplement never drops P's step. A step owed and a QUEUED step run move to R + 1 (the revision their
    // admission reads); a RUNNING one is marked `notes_changed` — it posts nothing and its end regenerates it free, reading the supplement
    // (port-impl.ts `errandAfterEnd`, which wants X's turn). X's turn while any of them stands, else P's. One statement.
    await t.query(
      `with owed as (update errand_owed set revision = $2 where errand_id = $1 and side = 'initiator' and kind = 'step' returning 1),
            queued as (update agent_runs set errand_revision = $2 where errand_id = $1 and errand_step = 'step' and status = 'queued' returning 1),
            running as (update agent_runs set interrupted = coalesce(interrupted, 'notes_changed')
                         where errand_id = $1 and errand_step = 'step' and status = 'running' returning 1)
       update errands set idle_since = null,
              next_side = case when exists (select 1 from owed) or exists (select 1 from queued) or exists (select 1 from running) then 'initiator' else 'target' end
        where id = $1`,
      [e.id, revision + 1],
    );
  } else await t.query(AGENT_TURN, [e.id]);
  // S4 K4 (S3 #5): this post took a side to its fuse (X's fuse counts the extension, store.ts `postExtension`) → the thread settles by the
  // fuse in THIS commit — A and B read `fuse_turns`, both finals owed — and Y is not queued: nothing is admitted past the fuse (D3).
  const fused = await t.query<{ at: boolean }>("select initiator_fuse >= $2 or target_fuse >= $2 as at from errands where id = $1", [e.id, E.turnsPerSide]);
  if (fused.rows[0]?.at === true) {
    // (One life, §3: a posted supplement is one of X's posts to P — at the cap the card closes `fuse_turns`; the post stands.)
    if (person) {
      await closePerson(t, (await lockErrand(t, e.id))!, { reason: "expired", fuse: "turns", line: "fuse_turns" });
      return { message, fused: true };
    }
    // S6 K6 (S5 re-review #11, S4 #7): one version raise a commit, and only one MOVE — the post raised it (`postExtension`); the settling
    // is store.ts `settleErrand` told the version is raised (`raised`), never a second raise set back.
    await settleErrand(t, e.id, E.lifetimeHours, { fuse: "turns", raised: true });
    return { message, fused: true };
  }
  return { message, fused: false };
}

/** The post's locks, in basis.ts's order (pair locks → S → both Agents → contacts → the errand → A's and X's memory locks): S and the errand. */
async function lockPost(t: Tx, head: ErrandRow): Promise<{ s: string | null; e: ErrandRow | null }> {
  const s = await lockForPost(t, head);
  await lockContacts(t, head);
  const e = await lockErrand(t, head.id);
  if (e) await lockMemoryOf(t, e);
  return { s, e };
}

/**
 * Run `runId` under the post's locks: `over` unless it is still the extension at `revision` + 1 of `e`'s initiator in S, running and not
 * interrupted; `recalled` when it is, but a message its instruction came from was taken back while it was written (`takenBackSql`, in the
 * same statement): opening.ts `withdrawRecalled` found nothing written to withdraw yet.
 */
async function runNow(t: Tx, runId: string, e: ErrandRow, s: string, revision: number): Promise<"on" | "over" | "recalled"> {
  const { rows } = await t.query<{ recalled: boolean }>(
    `select exists (select 1 from errand_extensions x where x.errand_id = r.errand_id and x.revision = r.errand_revision and ${takenBackSql("$6", "x.call_seqs")}) as recalled
       from agent_runs r
      where r.id = $1 and r.status = 'running' and r.interrupted is null and r.errand_id = $2 and r.errand_step = 'extension'
        and r.errand_revision = $3 and r.agent_id = $4 and r.conversation_id = $5`,
    [runId, e.id, revision + 1, e.initiatorId, s, e.ownConversationId],
  );
  return rows[0] === undefined ? "over" : rows[0].recalled ? "recalled" : "on";
}

const markRun = (t: Tx, runId: string, reason: "access_ended" | "errand_ended" | "notes_changed") =>
  t.query("update agent_runs set interrupted = coalesce(interrupted, $2) where id = $1", [runId, reason]);

/**
 * R7x, finding 2 (D6, as a step's post: agents/conversation.ts `errandRefusal`): under the post's locks, whether what the run WROTE its text
 * against — the record of the snapshot its input was read in (`agent_runs.errand_basis`, written with its admission) — is no longer the
 * guard state of revision R as it stands now (a listed note deleted or edited, a permission withdrawn, an item released or added while the
 * text was written; a run with no record is moved too). Moved → the run marked `notes_changed`: nothing is posted, and its end regenerates
 * it as a step's (port-impl.ts `errandAfterEnd`: free once, then the one retry, then lost). Two statements.
 */
async function basisMoved(t: Tx, runId: string, errandId: string, revision: number): Promise<boolean> {
  const admitted = await t.query<{ basis: string | null }>("select errand_basis as basis from agent_runs where id = $1", [runId]);
  const wrote = admitted.rows[0]?.basis ?? null;
  if (wrote !== null && basisHash(await guardState(t, errandId, revision)) === wrote) return false;
  await markRun(t, runId, "notes_changed");
  return true;
}

/**
 * The extension's text could not pass its privacy checks (fix round 1, #3; D2's pre-emption: privacy is an ending at a post): in ONE
 * transaction under the post's locks, while the errand is still `open` at R in S and the run still the extension's — the thread ended
 * `private` (a hit) or `unavailable (judge)` (`reveals` could not run: no judge, a count used up — A reads `privacy_spent`; R7x, finding 8),
 * as the opening's post ends it; both finals owed and B told `peer_stopped` (never the privacy reason; the closing is store.ts
 * `endErrand`'s, given `built`); the run marked. So the refusal is recorded before the run ends
 * — a crash after it loses nothing — and the `passed` row never wedges the thread (the next ask finds no open thread to extend).
 * An addition whose message was recalled meanwhile ends nothing: it is taken away, as at its post, and the thread goes on.
 */
async function endForPrivacy(deps: ExtensionDeps, head: ErrandRow, runId: string, revision: number, cause: "hit" | "judge"): Promise<"private" | "refused"> {
  const ended = await deps.db.tx(async (t) => {
    const { s, e } = await lockPost(t, head);
    if (!e || e.state !== "open" || s === null || e.conversationId !== s || e.revision !== revision) return null;
    const run = await runNow(t, runId, e, s, revision);
    if (run === "over") return null;
    if (run === "recalled") {
      await takeAway(t, e, runId);
      return "recalled" as const;
    }
    // R7x, finding 2 (D6, as a step's post: a moved basis comes before its checks' verdict): what the run wrote against is gone → no ending
    // here; the run is marked `notes_changed` and regenerated from the state as it is now.
    if (await basisMoved(t, runId, e.id, revision)) return "moved" as const;
    await markRun(t, runId, "errand_ended");
    // (R7x, finding 8: `reveals` that could not run is no hit — `unavailable (judge)`, A reading §4's `privacy_spent`, as a step's
    // `no_count` (agents/conversation.ts `errandRefusal`). The closing is the base action's (`built`: both finals owed, B told
    // `peer_stopped` — store.ts `targetLineOf` for both endings), so no second `closeOpenedErrand` here.)
    // (One life: a person card's privacy stop is a real close — §1's table, through `closePerson`.)
    if (isPerson(e)) {
      const how = cause === "hit" ? { reason: "private" as const } : { reason: "unavailable" as const, cause: "judge" as const, line: "privacy_spent" as const };
      return { ended: (await closePerson(t, e, how))?.ended ?? null };
    }
    const out =
      cause === "hit"
        ? await endErrand(t, e.id, "private", {})
        : await endErrand(t, e.id, "unavailable", { cause: "judge", line: "privacy_spent" });
    return { ended: out };
  });
  if (ended === null) return "private";
  if (ended === "moved") {
    deps.log.info({ metric: "errand_extension", outcome: "regenerate" }, "an errand's extension was posted or refused");
    return "refused";
  }
  if (ended === "recalled") {
    deps.log.info({ metric: "errand_extension", outcome: "recalled" }, "an errand's extension was posted or refused");
    await republishCards(deps, head.id);
    return "refused";
  }
  deps.log.info({ metric: "errand_extension", outcome: cause === "hit" ? "private" : "privacy_spent" }, "an errand's extension could not pass its privacy checks");
  await republishCards(deps, head.id);
  deps.afterCommit?.(head.id, { ended: ended.ended });
  return "private";
}

/**
 * D7, the extension's post (the `AcceptExtension` seam: R7's run calls it with its cleaned text) — "publish before first use":
 *  0. The run is an extension at revision R + 1 on an open errand at R.
 *     `refused`;
 *  1. outside any transaction, against revision R (the run's input; nothing staged at R + 1 is released yet, so a staged vault note in the
 *     text is a hit): the verbatim guard (`guardHit`) and `reveals` (the site judge, fail closed) on one snapshot (`guardState`) → a hit
 *     (or `reveals` not counted) → the thread ended in its own commit (`endForPrivacy`, fix round 1, #3) → `private`, nothing posted;
 *  2. ONE transaction under the opening's lock order (basis.ts: pair locks → S → both Agents → contacts → the errand → A's and X's memory
 *     locks): the errand still `open` at R in S, the run still running, not interrupted; every message its instruction came from still there —
 *     one recalled while it was written → the addition taken away as 撤回 takes a held one (`takeAway`), the thread as it was, nobody told
 *     → `refused`; then, as every post of the thread (fix round 1, #2
 *     and #5; agents/conversation.ts `errandRefusal`): a switch off (`ERRANDS.enabled`, `SOCIAL.enabled`, `crossOwner` for a cross-owner
 *     thread) → ended `unavailable (switch)`, X's way to Y closed (`reach`) → ended `declined` (`endClosed`), the run marked
 *     `access_ended`; the basis the run wrote its text against (`errand_basis`) no longer revision R's as it stands (R7x, finding 2;
 *     `basisMoved`, also checked before a privacy ending) → nothing posted, the run marked `notes_changed` and regenerated as a step's
 *     (port-impl.ts `errandAfterEnd`) → `refused`; the far fuse (D3; the clock read after every lock) — 72 hours since `opened_at`, or either side's fuse at
 *     `turnsPerSide` → settled with its `fuse`, A and B reading `fuse_hours` / `fuse_turns`, the run marked — each with both finals owed
 *     (`closeOpenedErrand`) → `refused`, nothing posted. The snapshot's record (`basisHash`) still what was checked (a difference → the
 *     checks once more from the new state; a second → `refused`); then the row `posted` with the revision raised to R + 1, its count and X's
 *     fuse, the unsure run and X's consultations reset and the card version raised (store.ts `postExtension`; false → `refused`) and the
 *     push marked (`markCardPush`) — so A's card lists the extension's notes from this commit, the commit that also carries the message:
 *     X's text in S (its `client_txn` the run's id), A's line `said` (「{X} 补充了一句」, `n` = the message's seq in S, so the card links that
 *     message), and Y's turn (the extension is X's word: `next_side` the target, X's owed step dropped, Y's answer owed — one owed already at
 *     R moved to R + 1, the revision Y's admission reads (fix round 1, #6) — and queued under the clamp) → `posted`. When this post takes
 *     either side to its fuse (`turnsPerSide`; S4 K4), the same commit settles the thread by the fuse instead — A and B read `fuse_turns`,
 *     both finals owed — and Y is not queued → `posted`.
 * After commit: the message to S's sockets, the cards pushed again, `afterCommit` with the queued turn or the ending (it delivers the lines).
 */
export async function acceptExtension(deps: ExtensionDeps, runId: string, cleanedText: string, cited: ExtensionCited = {}): Promise<"posted" | "refused" | "private"> {
  const of = await errandOfRun(deps.db, runId);
  if (!of || of.step !== "extension" || of.side !== "initiator" || of.revision === null) return "refused";
  const head = await readErrand(deps.db, of.errandId);
  if (!head || head.state !== "open" || head.conversationId === null || head.revision !== of.revision - 1) return "refused";
  const revision = head.revision;
  const E = deps.config.errands;
  let queued: QueuedTurn | null = null;
  let posted: StoredMessage | null = null;
  let ended: EndedRuns | null = null;
  let holdUntil: Date | null = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const snapshot = await guardState(deps.db, head.id, revision);
    if (guardHit(cleanedText, snapshot.items)) {
      deps.log.info({ metric: "errand_guard", at: "extension" }, "an errand's text met the verbatim guard");
      return endForPrivacy(deps, head, runId, revision, "hit");
    }
    const checked = (await reveals(deps, head, cleanedText, revision, { items: snapshot.items })).verdict;
    // (R7x, finding 8: `reveals` that could not run — a count used up (`no_count`), or no judge configured, where every hit it returns is a
    // call refused `no_judge` unless the threshold is null (then each item is a hit by rule: a real one) — is `judge`, never a hit.)
    const unjudged = checked === "no_count" || (checked === "hit" && (deps.judge === null || deps.config.judge === null) && deps.config.errands.revealsAt !== null);
    if (checked !== "clean") return endForPrivacy(deps, head, runId, revision, unjudged ? "judge" : "hit");
    const basis = basisHash(snapshot);
    const out = await deps.db.tx(async (t): Promise<PostOutcome> => {
      queued = null;
      posted = null;
      ended = null;
      const { s, e } = await lockPost(t, head);
      if (!e || e.state !== "open" || s === null || e.conversationId !== s || e.revision !== revision) return "refused";
      const run = await runNow(t, runId, e, s, revision);
      if (run === "over") return "refused";
      if (run === "recalled") {
        await takeAway(t, e, runId);
        return "recalled";
      }
      // One life (§1, ⚠ task 3): a supplement to a PERSON is held only while R-open says so — halted: nothing; due to close: closed here.
      if (isPerson(e)) {
        const open = await personOpen(t, e, Date.now(), deps);
        if (open !== "ok") {
          await markRun(t, runId, "errand_ended");
          if (!("close" in open)) return "refused";
          ended = (await closePerson(t, e, open.close))?.ended ?? null;
          return "ended";
        }
      }
      // Fix round 1, #2: the switches and X's way to Y, under the locks (as every post of the thread: conversation.ts `errandRefusal`).
      if (!E.enabled || !deps.config.social.enabled || (e.targetOwnerId !== e.ownerId && !E.crossOwner)) {
        await markRun(t, runId, "access_ended");
        ended = await endErrand(t, e.id, "unavailable", { cause: "switch" });
        return "ended";
      }
      // (P4, N9: a person's way is `personReach` — lost → `unavailable`, `unreachable`; ground.ts `endWayClosed`.)
      if ((await errandReach(t, e, deps.config)) !== "ok") {
        await markRun(t, runId, "access_ended");
        ended = await endWayClosed(t, e);
        return "ended";
      }
      // R7x, finding 2 (D6): the basis the run wrote its text against, compared with revision R's as it stands under these locks — moved →
      // nothing posted, the run marked `notes_changed` and regenerated as a step is (before the fuse, as a step's post decides it).
      if (await basisMoved(t, runId, e.id, revision)) return "regenerate";
      // The integrated fix round, D (review 11): a supplement to a PERSON written before P's latest tagged reply (person-thread.ts
      // `personReplyNewer`: newer than what its input held when loaded) → nothing held or posted; regenerated once as a moved basis is.
      if (isPerson(e) && (await personReplyNewer(t, runId, e))) {
        await markRun(t, runId, "notes_changed");
        return "regenerate";
      }
      // Fix round 1, #5: the far fuse (D3), the clock read after every lock — no extension is posted past it; the thread settles by it.
      const fuse: Fuse | null =
        pastLifetime(e, E.lifetimeHours, Date.now())
          ? "hours"
          : e.initiatorFuse >= E.turnsPerSide || e.targetFuse >= E.turnsPerSide
            ? "turns"
            : null;
      if (fuse !== null) {
        await markRun(t, runId, "errand_ended");
        // (One life: a person card at its fuse closes — its deadline was R-open's, above.)
        if (isPerson(e)) {
          ended = (await closePerson(t, e, { reason: "expired", fuse: "turns", line: "fuse_turns" }))?.ended ?? null;
          return "ended";
        }
        // (I3 step 7: the closing is the base action's — A's line by the fuse, both finals owed, B's line.)
        await settleErrand(t, e.id, E.lifetimeHours, { fuse });
        return "ended";
      }
      if (basisHash(await guardState(t, e.id, revision)) !== basis) return "moved";
      // The integrated fix round, C (R2-6: "A's further ask to the same P while a card is open = a SUPPLEMENT: its own preview (withdraw /
      // send now)"): a supplement to a PERSON is HELD like an opening — its checked text kept on its row with the run that wrote it and what
      // it cites, due at now + the preview window; A's card shows it (deliver.ts `supplement`), its version raised and pushed. Nothing is
      // posted now and nothing else changes (still consulting, if it was). Its post is `postHeldSupplement`: the hold timer's, the sweep's
      // or A's 立即发送; A's 撤回 is `withdrawSupplement`.
      if (isPerson(e)) {
        const until = new Date((deps.now ?? Date.now)() + E.holdSeconds * 1000);
        const kept = await t.query(
          `update errand_extensions set held_text = $3, held_cited = $4::jsonb, held_run = $5, hold_until = $6
            where errand_id = $1 and revision = $2 and state = 'passed' and held_text is null`,
          [e.id, revision + 1, cleanedText, Object.keys(cited).length === 0 ? null : JSON.stringify(cited), runId, until],
        );
        if ((kept.rowCount ?? 0) === 0) return "refused";
        await bumpCard(t, e.id);
        holdUntil = until;
        return "held";
      }
      const out = await publishExtension(t, e, s, revision, cleanedText, cited, runId, E, snapshot.items);
      if (out === null) return "refused";
      if (out.fused) {
        posted = out.message;
        return "posted";
      }
      const message = out.message;
      // Fix round 1, #6: Y's answer owed already (Y busy in S) was owed at R — moved to R + 1 with the revision, so its admission reads it.
      await t.query("update errand_owed set revision = $2 where errand_id = $1 and side = 'target' and kind = 'answer'", [e.id, revision + 1]);
      const turn = await queueTurn(t, e.id, "target", "answer", queueClamp(deps.config.errands.turnsPerSide, deps.config.errands.lifetimeHours));
      queued = turn === "deferred" ? null : turn;
      posted = message;
      return "posted";
    });
    if (out === "moved") continue;
    deps.log.info({ metric: "errand_extension", outcome: out }, "an errand's extension was posted or refused");
    if (out === "regenerate") return "refused";
    if (out === "recalled") {
      await republishCards(deps, head.id);
      return "refused";
    }
    // (C: held — A's card drawn again with the supplement, the hold timer set; the run is done: its text is kept, posted at the hold's end.)
    if (out === "held") {
      await republishCards(deps, head.id);
      deps.held?.(head.id, holdUntil as unknown as Date);
      return "posted";
    }
    if (out === "ended") {
      await republishCards(deps, head.id);
      deps.afterCommit?.(head.id, { ended: ended as EndedRuns | null });
      return "refused";
    }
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

// ---------- The integrated fix round, C: a supplement to a person, held like an opening.

/** What a held supplement's post and its 撤回 need (opening.ts `PostDeps` is one). */
export interface HeldDeps {
  db: ExtensionDeps["db"];
  config: Pick<Config, "errands" | "social">;
  log: Pick<FastifyBaseLogger, "info" | "error">;
  conversations?: Pick<ConversationEvents, "publish">;
  realtime?: DeliverDeps["realtime"];
  afterCommit?: AfterCommit;
  now?: () => number;
}

/**
 * The held supplement of open person errand `e` (its row locked by the caller): its row at R + 1 locked, or null. `recalled`: a message its
 * instruction came from was taken back (`takenBackSql`).
 */
async function heldOf(t: Tx, e: ErrandRow): Promise<{ text: string; cited: ExtensionCited; run: string; until: Date; recalled: boolean } | null> {
  const { rows } = await t.query<{ text: string; cited: ExtensionCited | null; run: string; until: Date; recalled: boolean }>(
    `select x.held_text as text, x.held_cited as cited, x.held_run as run, x.hold_until as until, ${takenBackSql("$3", "x.call_seqs")} as recalled
       from errand_extensions x
      where x.errand_id = $1 and x.revision = $2 and x.state = 'passed' and x.held_text is not null for update of x`,
    [e.id, e.revision + 1, e.ownConversationId],
  );
  const r = rows[0];
  return r ? { text: r.text, cited: r.cited ?? {}, run: r.run, until: r.until, recalled: r.recalled } : null;
}

/**
 * Whether `shown` (A's card's `supplement.holdUntil`, ISO, milliseconds — deliver.ts) names the held supplement whose window is `until`
 * (its locked `hold_until`, written from a millisecond clock): the preview a 撤回 or 立即发送 was pressed on (one life, §4, review #1).
 */
const sameHold = (until: Date, shown: string): boolean => {
  const at = Date.parse(shown);
  return Number.isFinite(at) && at === until.getTime();
};

const clearHold = (t: Tx, errandId: string, revision: number) =>
  t.query("update errand_extensions set held_text = null, held_cited = null, held_run = null, hold_until = null where errand_id = $1 and revision = $2", [
    errandId,
    revision,
  ]);

/**
 * The integrated fix round, C: the post of a supplement to a person held by `acceptExtension` — the hold timer's, the sweep's, or A's
 * 立即发送 (`press`: A's own errand, and the supplement A's card showed — its `holdUntil`, review #1) — through opening.ts `postOpening`, which hands an open person
 * errand here. One transaction under the post's locks (`lockPost`), the clock read after them: the errand still `open` with its supplement
 * held at R + 1 (else `not_holding`); its message recalled (the service stopped before `withdrawRecalled`, or it was held as the recall came)
 * → taken away as 撤回 takes it (`takeAway`), `not_holding`; not due and no press → `early`; then as every post of the thread: a switch off → ended `unavailable
 * (switch)`, P's way lost → `endWayClosed`; the far fuse → settled; what the text was checked against (`errand_basis` of the run that wrote
 * it) no longer revision R's as it stands → nothing posted, the hold cleared and the supplement owed again (free, as a moved basis is:
 * `recoverExtension`) and queued → `redrafted`. Otherwise the hold cleared and `publishExtension` — the same post the Agent's supplement
 * makes at once, tagged, consultation cleared, the run's id its `client_txn` → `posted`. After commit: S's sockets, the cards, `afterCommit`.
 */
export async function postHeldSupplement(
  deps: HeldDeps,
  head: ErrandRow,
  press?: { by: string; version: number; holdUntil?: string },
): Promise<"posted" | "early" | "not_holding" | "unavailable" | "redrafted"> {
  if (!isPerson(head) || head.conversationId === null) return "not_holding";
  if (press !== undefined && head.ownerId !== press.by) return "not_holding";
  const E = deps.config.errands;
  let posted: StoredMessage | null = null;
  let ended: EndedRuns | null = null;
  let queued: QueuedTurn | null = null;
  const out = await deps.db.tx(async (t): Promise<"posted" | "early" | "not_holding" | "unavailable" | "redrafted" | "recalled"> => {
    posted = null;
    ended = null;
    queued = null;
    const { s, e } = await lockPost(t, head);
    const now = (deps.now ?? Date.now)();
    if (!e || e.state !== "open" || s === null || e.conversationId !== s || !isPerson(e)) return "not_holding";
    const held = await heldOf(t, e);
    if (held === null) return "not_holding";
    if (held.recalled) {
      await takeAway(t, e);
      return "recalled";
    }
    if (press !== undefined) {
      // (Review #1: bound to the supplement A's card showed — its window — not to the card's version, which anything else may raise.)
      if (press.holdUntil === undefined || !sameHold(held.until, press.holdUntil)) return "not_holding";
    } else if (held.until.getTime() > now) return "early";
    const revision = e.revision;
    // One life (§1, ⚠ task 3): the held supplement posts only while R-open says so — halted: nothing (its close removes it); due to close
    // (its deadline, P's way, X's side, a switch): closed here through `closePerson`, the supplement removed and told.
    const open = await personOpen(t, e, now, deps);
    if (open !== "ok") {
      if (!("close" in open)) return "not_holding";
      ended = (await closePerson(t, e, open.close))?.ended ?? null;
      return "unavailable";
    }
    if (!E.enabled || !deps.config.social.enabled) {
      ended = await endErrand(t, e.id, "unavailable", { cause: "switch" });
      return "unavailable";
    }
    if ((await errandReach(t, e, deps.config)) !== "ok") {
      ended = await endWayClosed(t, e);
      return "unavailable";
    }
    // (One life: the deadline was R-open's, above; the turns' fuse closes the card through the one close.)
    if (e.initiatorFuse >= E.turnsPerSide || e.targetFuse >= E.turnsPerSide) {
      ended = (await closePerson(t, e, { reason: "expired", fuse: "turns", line: "fuse_turns" }))?.ended ?? null;
      return "unavailable";
    }
    const wrote = (await t.query<{ basis: string | null }>("select errand_basis as basis from agent_runs where id = $1", [held.run])).rows[0]?.basis ?? null;
    const state = await guardState(t, e.id, revision);
    // (D: P replied after what the supplement was written on — during its hold too — → written again, as a moved basis.)
    if (wrote === null || basisHash(state) !== wrote || guardHit(held.text, state.items) || (await personReplyNewer(t, held.run, e))) {
      await clearHold(t, e.id, revision + 1);
      await bumpCard(t, e.id);
      await recoverExtension(t, e, { free: true });
      queued = await takeOwed(t, { agentId: e.initiatorId, conversationId: s }, queueClamp(E.turnsPerSide, E.lifetimeHours));
      return "redrafted";
    }
    await clearHold(t, e.id, revision + 1);
    const p = await publishExtension(t, e, s, revision, held.text, held.cited, held.run, E, state.items);
    if (p === null) return "not_holding";
    posted = p.message;
    return "posted";
  });
  deps.log.info({ metric: "errand_supplement_held", outcome: out }, "a held supplement to a person was posted or not");
  if (out === "early" || out === "not_holding") return out;
  if (out === "recalled") {
    await republishCards(deps, head.id);
    return "not_holding";
  }
  const message = posted as StoredMessage | null;
  if (message !== null) deps.conversations?.publish({ messages: [message], conversations: [] }, deps.log);
  await republishCards(deps, head.id);
  deps.afterCommit?.(head.id, { ended: ended as EndedRuns | null, queued: queued as QueuedTurn | null });
  return out;
}

/**
 * The integrated fix round, C: A's 撤回 of a supplement held on open person errand `head` (A only; opening.ts `withdraw` hands an open person
 * errand here) — under the post's locks: the supplement's row at R + 1 deleted with what it staged (its instruction unrevisioned, as an
 * instruction not applied; the notes its pass listed at R + 1; its retry mark), the notes revision back to R, the card's version raised.
 * Nothing is posted and nothing else changes; a later ask stages its own supplement at R + 1. No held supplement → `not_found`. One life
 * (§4, review #1): 撤回 is bound to the preview shown — `holdUntil`, the supplement's window A's card showed, must be the locked row's
 * `hold_until`; another, or none, → `not_found`, nothing changed. (Not the card's version: a reply of P's or A's word raises that while
 * the same preview stands.) The close, the timer, 立即发送 and 撤回 lock the same extension row (`heldOf`): one wins. After
 * commit: A's card drawn again.
 */
export async function withdrawSupplement(deps: HeldDeps, head: ErrandRow, byId: string, holdUntil?: string): Promise<"withdrawn" | "not_found"> {
  if (!isPerson(head) || head.ownerId !== byId || holdUntil === undefined) return "not_found";
  const out = await deps.db.tx(async (t): Promise<"withdrawn" | "not_found"> => {
    const { s, e } = await lockPost(t, head);
    if (!e || e.state !== "open" || s === null || !isPerson(e)) return "not_found";
    const held = await heldOf(t, e);
    if (held === null || !sameHold(held.until, holdUntil)) return "not_found";
    await takeAway(t, e);
    return "withdrawn";
  });
  deps.log.info({ metric: "errand_supplement_held", outcome: out }, "a held supplement to a person was withdrawn or not");
  if (out === "withdrawn") await republishCards(deps, head.id);
  return out;
}

/**
 * What 撤回 does to a supplement not posted yet, in the caller's transaction under the post's locks: `removeSupplement` and A's card one
 * version on (the caller draws it again after commit). Also what each post above does with one whose message was recalled, an Agent errand's
 * too: 「再跟她说一句…」 taken back before it was said is not said, and the other side never hears of it. `runId`: the run that was writing it,
 * marked, so that its end posts nothing and tries nothing again (engine.ts `runEnded` finds no extension; X's own turn is taken there).
 */
async function takeAway(t: Tx, e: ErrandRow, runId?: string): Promise<void> {
  if (runId !== undefined) await markRun(t, runId, "errand_ended");
  await removeSupplement(t, e);
  await bumpCard(t, e.id);
}

/**
 * One life (docs/design/2026-12-08-person-card-one-life.md §4): THE removal of an unposted supplement of errand `e` (its row held by
 * the caller, under the post's locks) — used by 撤回 and a recall (`takeAway`) and by every real close (person-close.ts `closePerson`): the
 * supplement's row at R + 1 (staged, passed, or held — never a posted one) deleted with what it staged: its owed `extension`, its
 * instruction unrevisioned (an instruction not applied), the notes its pass listed at R + 1, its retry mark, the notes revision back to R.
 * True iff a supplement was removed (the close then tells A once, `supplement_unsent`). The card's version is the caller's.
 */
export async function removeSupplement(t: Tx, e: Pick<ErrandRow, "id" | "revision">): Promise<boolean> {
  const next = e.revision + 1;
  const gone = await t.query("delete from errand_extensions where errand_id = $1 and revision = $2 and state <> 'posted' returning errand_id", [e.id, next]);
  if ((gone.rowCount ?? 0) === 0) return false;
  await t.query("delete from errand_owed where errand_id = $1 and side = 'initiator' and kind = 'extension'", [e.id]);
  await t.query("update errand_instructions set revision = null where errand_id = $1 and revision = $2", [e.id, next]);
  await t.query("delete from errand_notes where errand_id = $1 and revision = $2", [e.id, next]);
  await t.query("delete from errand_marks where key = $1", [extensionRetryKey(e.id, next)]);
  await t.query("update errands set notes_revision = least(notes_revision, $2) where id = $1", [e.id, e.revision]);
  return true;
}

// ---------- S6 K1 / K2 (S3 re-review #3, S4 re-review #2): an extension `passed` whose run died.

/**
 * `errand_marks` key: errand `errandId`'s extension at `revision` (R + 1) was owed again once after its run died (`recoverExtension`) —
 * its one retry spent. Gone with the housekeeping once the errand moved past it (sweep.ts).
 */
export const extensionRetryKey = (errandId: string, revision: number): string => `${EXTENSION_RETRY}${errandId}:${revision}`;
/** The prefix of every `extensionRetryKey`. */
export const EXTENSION_RETRY = "errand-extension-retry:";

/**
 * D9 (S6 K1, K2): open errand `e` (its row held by the caller, who holds S's row before it, so `takeOwed` may follow) with its extension at
 * R + 1 `passed` — the obligation taken by the run's queueing (store.ts `takeOwed`) — and NOTHING keeping it: no `extension` owed and no
 * extension run of X's at R + 1 queued or running (the run died: failed, cancelled, or ended without its post). The obligation is owed again
 * EXACTLY ONCE (`restored`: the row inserted beside what X owes, one statement, and the retry recorded, `extensionRetryKey`); a second death
 * is `spent`: the caller ends the thread so that both owners see it (`endLostExtension`) — never an obligation and an ending both, never
 * neither. `live` while something keeps it (owed, or a run queued or running); `none` for anything else (no such row, not `passed`, the
 * thread not open).
 * `o.free` (R7x, finding 2: a moved basis's regeneration, port-impl.ts `errandAfterEnd`, as a step's `requeueOnce` free): owed again
 * without the retry — its mark neither read nor written; never `spent`.
 */
export async function recoverExtension(
  t: Tx,
  e: Pick<ErrandRow, "id" | "state" | "revision" | "initiatorId">,
  o: { free?: boolean } = {},
): Promise<"none" | "live" | "restored" | "spent"> {
  if (e.state !== "open") return "none";
  const revision = e.revision + 1;
  const { rows } = await t.query<{ state: string; kept: boolean }>(
    `select x.state,
            exists (select 1 from errand_owed o where o.errand_id = x.errand_id and o.side = 'initiator' and o.kind = 'extension')
            or exists (select 1 from agent_runs r where r.errand_id = x.errand_id and r.agent_id = $3 and r.errand_step = 'extension'
                         and r.errand_revision = x.revision and r.status in ('queued', 'running')) or x.held_text is not null as kept
       from errand_extensions x where x.errand_id = $1 and x.revision = $2`,
    [e.id, revision, e.initiatorId],
  );
  const x = rows[0];
  if (!x || x.state !== "passed") return "none";
  if (x.kept) return "live";
  if (o.free !== true) {
    const retry = await t.query("insert into errand_marks (key) values ($1) on conflict (key) do nothing", [extensionRetryKey(e.id, revision)]);
    if ((retry.rowCount ?? 0) === 0) return "spent";
  }
  await t.query("insert into errand_owed (errand_id, side, kind, revision) values ($1, 'initiator', 'extension', $2) on conflict do nothing", [e.id, revision]);
  return "restored";
}

/**
 * S6 K1: the extension's retry spent (`recoverExtension` → `spent`) — in the caller's transaction, under the ending's locks (S → both Agents →
 * the errand): ended `unavailable (lost)` on X's side (A reads `unavailable_self`), and the closing (deliver.ts `closeOpenedErrand`): both
 * finals owed, B told `peer_stopped`. What the ending ended, for `AfterCommit`.
 */
export async function endLostExtension(t: Tx, errandId: string): Promise<EndedRuns | null> {
  return endErrand(t, errandId, "unavailable", { cause: "lost", side: "initiator" });
}
