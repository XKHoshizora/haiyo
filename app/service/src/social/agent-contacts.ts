import { endWaitingWhere } from "../agents/external/waiting.ts";
import type { EndedRuns } from "../agents/group-leave.ts";
import { dropRefusedCalls, dropWaiting, interruptRuns, lockActiveRuns, RUN_COLUMNS, standingCalls, toWireRun, type Announced, type RunRow } from "../agents/runs.ts";
import { refusedInGroup } from "../agents/refusal.ts";
import type { Built } from "../errands/basis.ts";
import { reportsBuilt } from "../errands/engine.ts";
import { haltPerson } from "../errands/person-close.ts";
import { endUnreachable } from "../errands/person-reach.ts";
import { endOrHalt } from "../errands/store.ts";
import type { Config } from "../config.ts";
import { ensureSocial, lockConversation } from "../conversations/store.ts";
import type { Queryable, Tx } from "../db.ts";
import { lockOwnedAgent } from "../agents/store.ts";
import { AppError, notFound } from "../errors.ts";
import { ownerActive } from "../principals/active.ts";
import { handleOf } from "../principals/store.ts";
import { endFriendshipsBetween, friendChatsBetween } from "./friendships.ts";
import { lockPair, lockPairs, orderedPair } from "./pair.ts";
import { discoverable, discoverableSql, reach, standingBarsSql } from "./reach.ts";
import { areFriends } from "./relations.ts";

// Who may reach an Agent, per Agent: rows in `agent_contacts`, the policy that makes them, and the one function that ends them.
// Lane A: A4 (add, approve, decline, remove, the lists), A5a (`endGrants`), A5b (the bars) and A5c (`applyPolicy`) are here.

export type ContactPolicy = "ask" | "contacts" | "none";
export type ContactState = "requested" | "live" | "ended";
export type ContactBasis = "approved" | "contacts";
export type EndReason = "declined" | "expired" | "left" | "narrowed" | "removed" | "barred";

/** An Agent's access for the listed subjects. */
export type AgentGrants = { agentId: string; subjectIds: readonly string[] };
/**
 * What access to end: all of two people's (an Agent of either's included), an Agent's for the listed subjects, or several Agents' each
 * for its own subjects (`grants`: an unfriend's, ended in one go so that every Agent's row is locked before any of their runs).
 */
export type GrantScope = { between: readonly [string, string] } | AgentGrants | { grants: readonly AgentGrants[] };

/**
 * What an ending of access ended: the runs (for `announceEnded`), how many rows, and the errands it ended `declined` (A13a; absent or empty
 * when none) — for `AfterCommit` once committed (their lines are in the outbox; the sweep delivers whatever a caller does not).
 */
export type GrantsEnded = EndedRuns & { ended: number; errands?: string[]; /** Agent friendships a bar ended (friendships.ts); absent when none. */ friends?: number };

/**
 * The only way access stops (design §1.2; plan A5a). In the caller's transaction, after its pair locks and any direct chat's
 * notice (`endGrants` takes no conversation row):
 *   1. the Agents' rows `for update`, in id order, in one statement (`between`: every Agent of both people, deleted ones too;
 *      `grants`: every Agent listed);
 *   2. the rows in scope that are `live` or `requested` end with `reason` (`between [A, B]`: the rows on A's Agents whose person
 *      is B and on B's Agents whose person is A, an Agent of the other's included; `agentId`, `grants`: each Agent's rows for its
 *      listed subjects);
 *   3. the live errands in scope (errands A13a) locked and ended `declined`, their runs in the one set of step 4;
 *   4. the Agents' replies that the ending touches stop (below), every run row it may write — in the social conversations and, unless
 *      `groups` is false, in groups — locked first as ONE set in ascending run id (runs.ts `lockActiveRuns`; T2 fix 2, R3).
 * The queued runs are taken before the running ones, each in a statement of its own: a run being claimed at that moment is
 * either seen queued (its claim waits on our row, finds it cancelled) or already running when the second statement looks.
 * The caller runs `announceEnded` after commit. Nothing here writes a bar.
 *
 * What stops, ONE rule for every ending (A-3 review I1): a reply is never cancelled as a whole for a call that is not the only
 * one it answers. In the pair's social conversations (the other end a listed subject, or a person of the other side) every
 * queued reply is `cancelled` (`access_ended`), every running one `interrupted` (`access_ended`), and every call waiting there for
 * the Agent dropped. In a group the Agents' replies, and the calls waiting for them, are held to the access decision as it now
 * stands (`endGroupCalls`): the calls of whoever is refused now leave a reply, and one left with no call it answers ends quietly,
 * with no error. So an ending that refuses nobody in a group
 * (a visitor who leaves an Agent may still @ it in a group) takes no call out of any group reply. A person's block of a person is the
 * one ending that leaves a reply that has not begun to `begin`'s own recheck (runs.ts `dropRefusedCalls`, pinned by
 * agents-block-recheck.test.ts, which keeps its calls until then): the same rule at the moment the reply begins; a reply already in
 * flight is stopped by the block as by any ending.
 */
export function endGrants(
  t: Tx,
  scope: GrantScope,
  reason: "left" | "narrowed" | "removed" | "barred",
  opts: { groups?: boolean; errandsOf?: string; actor?: string; built?: Built; persons?: readonly [string, string] } = {},
): Promise<GrantsEnded> {
  return endGrantsIn(t, scope, reason, {
    eager: true,
    groups: opts.groups !== false,
    ...(opts.built ? { built: opts.built } : {}),
    ...(opts.persons ? { persons: opts.persons } : {}),
    ...(opts.errandsOf ? { errandsOf: opts.errandsOf } : {}),
    ...(opts.actor ? { actor: opts.actor } : {}),
  });
}

/**
 * `by`: whose bar ends the rows (`barred` only: a row records it, `agent_contacts.barred_by`, so that lifting a bar relabels only its own
 * rows). `errandsOf` (a person; errands A13a, a person's block of an Agent): that person's live errands toward the scope's Agents end too,
 * whichever of their Agents asked, and the scope's Agents' live errands toward that person's Agents (errands fix round 5: B's block of X
 * ends X's errand toward Y) — and nothing else of theirs (no row of their Agents is ended by it). `actor` (errands fix round 5, item 1): the
 * person whose act this ending is (`by` when absent). An errand it ends whose owner is someone else ended because the OTHER side ended
 * access: recorded `end_side` `target`, its owner then reads exactly what `unavailable` reads (errands/deliver.ts). Unknown (neither given:
 * an unfriend, social/friends.ts) counts as the other side's, the reading that tells nobody more.
 */
async function endGrantsIn(
  t: Tx,
  scope: GrantScope,
  reason: "left" | "narrowed" | "removed" | "barred",
  o: { eager: boolean; by?: string; groups?: boolean; errandsOf?: string; actor?: string; built?: Built; persons?: readonly [string, string] },
): Promise<GrantsEnded> {
  const barredBy = reason === "barred" ? (o.by ?? null) : null;
  // An Agent's grants, or several Agents' (`grants`): as pairs (Agent, subject), one per subject.
  const grants = "between" in scope ? [] : "grants" in scope ? scope.grants : [scope];
  const pairAgents = grants.flatMap((g) => g.subjectIds.map(() => g.agentId));
  const pairSubjects = grants.flatMap((g) => g.subjectIds);
  const agents =
    "between" in scope
      ? await t.query<{ id: string }>(
          `select a.principal_id as id from agents a join principals p on p.id = a.principal_id
            where p.owner_id = any($1::uuid[]) order by a.principal_id for update of a`,
          [[...scope.between]],
        )
      : await t.query<{ id: string }>("select principal_id as id from agents where principal_id = any($1::uuid[]) order by principal_id for update", [
          [...new Set(pairAgents)],
        ]);
  if (agents.rows.length === 0) return { cancelled: [], running: [], ended: 0 };

  // The runs' scope in the pair's social conversations, as SQL over `r` (agent_runs) and `ag` (the run's Agent as a principal).
  const inSocial = "exists (select 1 from social_pairs rsp where rsp.conversation_id = r.conversation_id and r.agent_id in (rsp.a_id, rsp.b_id)";
  let endRows: { sql: string; params: unknown[] };
  let runsIn: { sql: string; params: unknown[] };
  let groupAgents: { sql: string; params: unknown[] };
  /** The errands (`e`) this ending is about, as SQL over `runsIn`'s parameters (A13a): between two people, or each grant's (Y, X). */
  let errandsIn: string;
  if ("between" in scope) {
    const [a, b] = scope.between;
    const concerned = "(case when ag.owner_id = $1::uuid then $2::uuid else $1::uuid end)";
    endRows = {
      sql: `update agent_contacts c set state = 'ended', end_reason = $3::text, barred_by = $4::uuid, basis = null, until = null
              from principals ag
             where ag.id = c.agent_id and c.state in ('live', 'requested')
               and ((ag.owner_id = $1::uuid and c.person_id = $2::uuid) or (ag.owner_id = $2::uuid and c.person_id = $1::uuid))`,
      params: [a, b, reason, barredBy],
    };
    runsIn = {
      sql: `ag.owner_id in ($1::uuid, $2::uuid) and (${inSocial} and exists (select 1 from principals ro where ro.id = case when rsp.a_id = r.agent_id then rsp.b_id else rsp.a_id end
                                         and coalesce(ro.owner_id, ro.id) = ${concerned})))`,
      params: [a, b],
    };
    groupAgents = { sql: "ag.owner_id in ($1::uuid, $2::uuid)", params: [a, b] };
    errandsIn = "(e.owner_id, e.target_owner_id) in (($1::uuid, $2::uuid), ($2::uuid, $1::uuid))";
  } else {
    endRows = {
      sql: `update agent_contacts c set state = 'ended', end_reason = $3::text, barred_by = $4::uuid, basis = null, until = null
             where (c.agent_id, c.subject_id) in (select * from unnest($1::uuid[], $2::uuid[])) and c.state in ('live', 'requested')`,
      params: [pairAgents, pairSubjects, reason, barredBy],
    };
    runsIn = {
      sql: `r.agent_id = any($1::uuid[]) and (${inSocial}
              and exists (select 1 from unnest($1::uuid[], $2::uuid[]) as g (agent, subject) where g.agent = r.agent_id and g.subject in (rsp.a_id, rsp.b_id))))`,
      params: [pairAgents, pairSubjects],
    };
    groupAgents = { sql: "r.agent_id = any($1::uuid[])", params: [pairAgents] };
    errandsIn = "(e.target_id, e.initiator_id) in (select * from unnest($1::uuid[], $2::uuid[]))";
  }
  const ended = await t.query(endRows.sql, endRows.params);

  // 3. (errands, A13a; fix round 3 ruling 10) The live errands (`drafting`, `holding`, `open`) this ending is about — between the two
  // people (`between [a, b]`: A's errands toward B's Agents and B's toward A's), or of each grant's pair (Agent Y, subject X: X's errands
  // toward Y) — and any live errand whose QUEUED run in scope it cancels, locked after the contacts and before any run row (v2 §3.7:
  // Agents → contacts → errands → runs). Each is ended `declined` in this transaction (`endErrand`: markers and listening cleared, A's line
  // into the outbox; B is told nothing before `open`, and after it by the card drawn again once the line is delivered), its runs — those in
  // S and the opening run in A's own conversation alike — locked in the ONE set below. A queued errand run of an errand not locked here
  // (queued meanwhile) is left to its begin's own check. The ids go back to the caller for `AfterCommit`.
  const owner = `$${runsIn.params.length + 1}::uuid`;
  const ofPerson =
    o.errandsOf === undefined || "between" in scope
      ? ""
      : ` or (e.owner_id = ${owner} and e.target_id = any($1::uuid[])) or (e.target_owner_id = ${owner} and e.initiator_id = any($1::uuid[]))`;
  // P3 fix round 1, I (review 4): `o.persons` — the two people of an ending that may cut a person errand off (an unfriend, a block of an
  // Agent, a bar; errands/person-reach.ts `endUnreachable` ends those after this) — the live person errands between them are locked HERE
  // too, in the same ordered statement, after the Agents' rows and BEFORE any run row: every outside ending takes a person errand's row
  // before its runs, so an unfriend (A–P) and a block (P–X) never hold one each of the other's rows. Not given: the statement as it was.
  const errandParams = ofPerson === "" ? runsIn.params : [...runsIn.params, o.errandsOf];
  const p1 = `$${errandParams.length + 1}::uuid`;
  const p2 = `$${errandParams.length + 2}::uuid`;
  const personHit =
    o.persons === undefined
      ? ""
      : `
           or (e.target_id = e.target_owner_id
               and ((e.target_id = ${p1} and ${p2} in (e.owner_id, e.initiator_id)) or (e.target_id = ${p2} and ${p1} in (e.owner_id, e.initiator_id))))`;
  const errandsHit = (
    await t.query<{ id: string; person?: boolean }>(
      // (An errand to a person is not this ending's: its way is the person's own, ended by `endUnreachable` after this — errands/person-reach.ts.
      // Read as store.ts `personSql`: target_id = target_owner_id only for a person, and on a schema before 086 too.)
      `select e.id${o.persons === undefined ? "" : ", e.target_id = e.target_owner_id as person"} from errands e
        where e.state in ('drafting', 'holding', 'open') and ${o.persons === undefined ? "" : "("}e.target_id <> e.target_owner_id
          and (${errandsIn}${ofPerson}
               or exists (select 1 from agent_runs r join principals ag on ag.id = r.agent_id
                           where r.errand_id = e.id and r.purpose = 'reply' and r.status = 'queued' and ${runsIn.sql}))${personHit}${o.persons === undefined ? "" : ")"}
        order by e.id for update of e`,
      o.persons === undefined ? errandParams : [...errandParams, o.persons[0], o.persons[1]],
    )
  ).rows
    .filter((r) => r.person !== true)
    .map((r) => r.id);

  // Every run row it may write, social and (unless `groups` is false) in groups, and every active run of the errands above, locked first
  // as ONE set in ascending run id (runs.ts `lockActiveRuns`: the one order of every write of several active runs). `groupAgents` names its
  // parameters as `runsIn` does. It writes those rows only: a run made active after this statement is held to the access decision at its
  // own begin (T2 fix 3, S2).
  const inGroup = o.groups === false ? "false" : `${groupAgents.sql} and exists (select 1 from conversations rc where rc.id = r.conversation_id and rc.type = 'group')`;
  // (With no errand in scope the statement is the one it always was: an ending that is no errand's takes exactly the locks it took.)
  const inScope = `exists (select 1 from principals ag where ag.id = r.agent_id and ((${runsIn.sql}) or (${inGroup})))`;
  const locked =
    errandsHit.length === 0
      ? await lockActiveRuns(t, `r.purpose = 'reply' and ${inScope}`, runsIn.params)
      : await lockActiveRuns(t, `r.purpose = 'reply' and (${inScope} or r.errand_id = any($${runsIn.params.length + 1}::uuid[]))`, [...runsIn.params, errandsHit]);
  // The errands ended (their runs among those just locked: `endErrand` cancels the queued ones, `errand_ended`, and marks the running).
  const actor = o.actor ?? o.by ?? null;
  const errandEnded = await endErrandsOf(t, errandsHit, (e) => (actor === null || actor !== e.owner_id ? "target" : null), reportsBuilt(o.built));
  const mine = `r.id = any($${runsIn.params.length + 1}::uuid[])`;
  const queued = await t.query<RunRow & { conversation_id: string; owner_id: string; errand_id: string | null }>(
    `update agent_runs r set status = 'cancelled', error = 'access_ended', finished_at = now()
       from principals ag
      where ag.id = r.agent_id and ${mine} and r.status = 'queued' and ${runsIn.sql}
        and (r.errand_id is null or r.errand_id = any($${runsIn.params.length + 2}::uuid[]))
      returning ${RUN_COLUMNS}, r.conversation_id, r.owner_id, r.errand_id`,
    [...runsIn.params, locked, errandsHit],
  );
  const running = await t.query<{ id: string }>(
    `update agent_runs r set interrupted = coalesce(r.interrupted, 'access_ended')
       from principals ag
      where ag.id = r.agent_id and ${mine} and r.status = 'running' and ${runsIn.sql}
      returning r.id`,
    [...runsIn.params, locked],
  );
  // The calls waiting there for those Agents: the visitor's, whose access ended (a social conversation has no other caller). After the
  // run rows, in their key's order (`dropWaiting`).
  await dropWaiting(t, `exists (select 1 from principals ag where ag.id = r.agent_id and ${runsIn.sql})`, runsIn.params);
  // And an external Agent's 留言 there, by the same predicate (external/waiting.ts `endWaitingWhere`): no longer on its owner's list.
  await endWaitingWhere(t, `exists (select 1 from principals ag where ag.id = r.agent_id and ${runsIn.sql})`, runsIn.params);
  const cancelled: Announced[] = queued.rows.map((r) => ({ ownerId: r.owner_id, conversationId: r.conversation_id, run: toWireRun(r) }));
  const stopped = running.rows.map((r) => r.id);
  // (`groups: false`, an unfriend: in a group anyone may @ the Agent, friend or not, so no call of anyone is taken out of a group reply.)
  const inGroups: EndedRuns = o.groups === false ? { cancelled: [], running: [] } : await endGroupCalls(t, groupAgents, o.eager, locked);
  const idle = [...(inGroups.idle ?? []), ...(errandEnded.idle ?? [])];
  return {
    cancelled: [...cancelled, ...inGroups.cancelled, ...errandEnded.cancelled],
    running: [...stopped, ...inGroups.running, ...errandEnded.running],
    ...(idle.length > 0 ? { idle } : {}),
    ended: ended.rowCount ?? 0,
    // (Only when it ended any: an ending that is no errand's answers exactly what it answered.)
    ...(errandEnded.ids.length > 0 ? { errands: errandEnded.ids } : {}),
  };
}

/**
 * Errands `ids` (the caller locked each before the run rows, and their active runs with its own), each ended `declined` in the same
 * transaction (`endErrand`: its line into the outbox, its active runs ended): the plan's A13a reason for an ending of access. `otherSide`
 * (errands fix round 5, item 1): whether the ending is the other side's act for that errand's owner — then recorded `end_side` `target`
 * (the stored reason stays `declined`), and its owner reads exactly what an `unavailable` of the other side reads (errands/deliver.ts
 * `shownLine`, `errandWireOf`). What those endings cancelled and stopped, for the caller's `announceEnded`, and the ids of those that ended
 * (for `AfterCommit`). I3-4 (design v3): these transactions hold Agents, contacts and runs, never S's row — `lifted`, an OPEN errand is
 * not ended here: its runs are halted, it is marked, and the caller's `AfterCommit` (or the sweep) ends it under the ending's locks with
 * the reason read again (store.ts `endOrHalt`, errands/deferred.ts `endDeferred`); its id goes back all the same.
 */
async function endErrandsOf(
  t: Tx,
  ids: readonly string[],
  sideOf: (e: { owner_id: string; initiator_id: string; target_id: string }) => "target" | "initiator" | null,
  lifted: boolean,
): Promise<EndedRuns & { ids: string[] }> {
  const out: EndedRuns & { ids: string[] } = { cancelled: [], running: [], idle: [], ids: [] };
  if (ids.length === 0) return out;
  // (Locked by the caller already: who each errand is, to tell whose act this ending is for its owner.)
  const of = new Map(
    (
      await t.query<{ id: string; owner_id: string; initiator_id: string; target_id: string }>(
        "select id, owner_id, initiator_id, target_id from errands where id = any($1::uuid[])",
        [[...new Set(ids)]],
      )
    ).rows.map((r) => [r.id, r]),
  );
  for (const id of [...new Set(ids)].sort()) {
    const row = of.get(id);
    const side = row === undefined ? null : sideOf(row);
    const e = await endOrHalt(t, id, "declined", side === null ? {} : { side }, lifted);
    if (!e) continue;
    out.ids.push(id);
    out.cancelled.push(...e.cancelled);
    out.running.push(...e.running);
    out.idle!.push(...(e.idle ?? []));
  }
  return out;
}

/**
 * The errands whose queued run an operator's disable of Agent `agentId` just cancelled (each locked by the caller before the run rows), ended
 * as `endErrandsOf` ends them — for an errand whose target that Agent is, the other side's (errands fix round 5, item 1).
 */
async function endErrandsOfCancelled(t: Tx, agentId: string, cancelled: ReadonlyArray<{ errand_id: string | null }>, lifted: boolean): Promise<EndedRuns & { ids: string[] }> {
  return endErrandsOf(
    t,
    cancelled.map((r) => r.errand_id).filter((x): x is string => x !== null),
    // (Only runs of the `others` and `proactive` lanes are cancelled here: the asking Agent X's errand runs are its owner's own lane, so the
    // disabled Agent is always the errand's target — the other side's. Integration part 3, item 2: checked, nothing side-less here.)
    (e) => (e.target_id === agentId ? "target" : null),
    lifted,
  );
}

/**
 * Step 4 in groups (A-3 review I1; B-3 dispatch; integration): the replies of the Agents in scope in a group, each held to THE access
 * decision as it stands now, after the ending was written in this transaction (`refusedInGroup`, through the two functions every group
 * site uses: nothing here reads a call by a rule of its own). A reply is never cancelled as a whole for a call that is not the only one
 * it answers:
 * - queued, or claimed and not admitted yet (no model call made): `dropRefusedCalls` takes the refused callers' calls out (its lane
 *   and caller stay); with no call left a queued one is cancelled quietly (no error: `access_ended` is a social run's) and a claimed
 *   one is marked, so that its `begin` ends it before any call wherever it stands (also in its attachment read);
 * - running and admitted: decided over the calls it answers (`standingCalls`), as its post will be. Every one refused: it is marked
 *   and its call abandoned now. Otherwise it goes on for the others, and its post stores no mention and no quote of anyone refused.
 * - waiting (`deferred_calls`): a call whose sender, or the person behind it, is refused now is dropped.
 * The mark is `interrupted = 'access_ended'` for both; a group run it ends is recorded `cancelled` with no error (port-impl.ts
 * `interruptionEnd`), and its end takes what waits behind it. A queued one cancelled here is no such end — this holds no conversation
 * row, which comes before the Agents' in the lock order — so its pair is returned (`idle`) for what waits behind it to be taken after
 * commit (group-leave.ts `announceEnded`). A reply `告诉他们` queued answers nobody's call and is left alone. Each run row is locked first
 * (`for update`, after the Agents' rows: the lock order), so a fold into it waits and nothing is read stale. `eager` false (a person's
 * block of a person): a reply that has not begun, and a call that waits, are left to `begin`'s own recheck and to the one where it is
 * taken (runs.ts `takeDeferred`), the same decision at those moments (agents-block-recheck.test.ts).
 */
async function endGroupCalls(t: Tx, agents: { sql: string; params: unknown[] }, eager: boolean, locked: readonly string[]): Promise<EndedRuns> {
  const out: EndedRuns = { cancelled: [], running: [], idle: [] };
  if (eager) {
    await dropWaiting(
      t,
      `exists (select 1 from principals ag, conversations c, messages m, principals p
                where ag.id = r.agent_id and c.id = r.conversation_id and c.type = 'group' and m.conversation_id = r.conversation_id
                  and m.seq = r.message_seq and p.id = m.sender_id and ${agents.sql}
                  and (${refusedInGroup("p.id", "r.agent_id")} or (r.caller_id is not null and ${refusedInGroup("r.caller_id", "r.agent_id")})))`,
      agents.params,
    );
  }
  // The group runs among those `endGrantsIn` locked (`locked`, held already): none made active since is looked at here (T2 fix 3, S2).
  const found = await t.query<{ id: string; status: "queued" | "running"; admitted: boolean; owner_id: string; agent_id: string; conversation_id: string }>(
    `select r.id, r.status, r.model is not null as admitted, r.owner_id, r.agent_id, r.conversation_id
       from agent_runs r join principals ag on ag.id = r.agent_id join conversations c on c.id = r.conversation_id and c.type = 'group'
      where r.purpose = 'reply' and r.status in ('queued', 'running') and r.whisper_id is null and ${agents.sql}
        and r.id = any($${agents.params.length + 1}::uuid[])
      order by r.id`,
    [...agents.params, [...locked]],
  );
  for (const run of found.rows) {
    const inFlight = run.status === "running" && run.admitted;
    if (!eager && !inFlight) continue;
    if (inFlight) {
      const calls = await standingCalls(t, run.id);
      if (!calls.none) continue;
      await t.query("update agent_runs set interrupted = coalesce(interrupted, 'access_ended') where id = $1", [run.id]);
      out.running.push(run.id);
      continue;
    }
    if ((await dropRefusedCalls(t, run.id)) !== null) continue;
    if (run.status === "queued") {
      const done = await t.query<RunRow>(`update agent_runs r set status = 'cancelled', error = null, finished_at = now() where r.id = $1 returning ${RUN_COLUMNS}`, [run.id]);
      out.cancelled.push({ ownerId: run.owner_id, conversationId: run.conversation_id, run: toWireRun(done.rows[0]!) });
      out.idle!.push({ agentId: run.agent_id, conversationId: run.conversation_id });
    } else {
      await t.query("update agent_runs set interrupted = coalesce(interrupted, 'access_ended') where id = $1", [run.id]);
      out.running.push(run.id);
    }
  }
  return out;
}

/**
 * The operator disabled the Agent (`agent:disable`, social/reports.ts), in the same transaction: the replies others asked of it stop.
 * Every queued reply in the lanes `others` and `proactive` is `cancelled` (`access_ended` in a social conversation, no error in a group),
 * every running one `interrupted` (`access_ended`, recorded the same way when it ends; its post is then refused, as for any ending),
 * and every call of someone else's waiting for it dropped (the owner's own calls wait on: their replies go on); the owner's own lane
 * is untouched. Rows are not ended (a disable is no ending of access: enabling gives it all back). The Agent's row first (the lock
 * order), the queued runs before the running ones (a run being claimed at that moment is seen queued or already running: see
 * `endGrants`). The caller runs `announceEnded` after commit where it has a hub, which takes what waits behind the queued ones
 * cancelled (`idle`); the command line has none: a worker sees the interruption in the row, and the stale-run sweep takes those.
 */
export async function interruptOthersRuns(t: Tx, agentId: string, built?: Built): Promise<EndedRuns> {
  await t.query("select 1 from agents where principal_id = $1 for update", [agentId]);
  // The live errands whose queued run of others' this cancels, locked before the run rows (fix round 3, ruling 10), ended below.
  const errandsHit = (
    await t.query<{ id: string }>(
      `select e.id from errands e
        where e.state in ('drafting', 'holding', 'open')
          and exists (select 1 from agent_runs r where r.errand_id = e.id and r.agent_id = $1 and r.purpose = 'reply' and r.status = 'queued'
                                                   and r.lane in ('others', 'proactive'))
        order by e.id for update of e`,
      [agentId],
    )
  ).rows.map((r) => r.id);
  // One life (H1): every live card of this Agent to a PERSON, locked with them (before any run row) — halted below (`haltPerson`: X's
  // own side, `declined`, as opening.ts ends a disabled X's card; A reads `unavailable_self`) and closed after commit, or by the sweep.
  const persons = (
    await t.query<{ id: string }>(
      `select e.id from errands e
        where e.initiator_id = $1 and e.target_id = e.target_owner_id and e.state in ('drafting', 'holding', 'open') and not (e.id = any($2::uuid[]))
        order by e.id for update of e`,
      [agentId, errandsHit],
    )
  ).rows.map((r) => r.id);
  // Those rows only: a run made active after the lock meets the disable at its begin (`refusedInGroup`, `runAccess`; T2 fix 3, S2).
  const ids = await lockActiveRuns(t, "r.agent_id = $1 and r.purpose = 'reply' and r.lane in ('others', 'proactive')", [agentId]);
  const queued = await t.query<RunRow & { conversation_id: string; owner_id: string; errand_id: string | null }>(
    `update agent_runs r set status = 'cancelled', finished_at = now(),
            -- (a group reply ends quietly, with no error; access_ended is a social run's reason)
            error = case when exists (select 1 from conversations rc where rc.id = r.conversation_id and rc.type = 'agent_social') then 'access_ended' end
      where r.id = any($1::uuid[]) and r.status = 'queued' and (r.errand_id is null or r.errand_id = any($2::uuid[]))
      returning ${RUN_COLUMNS}, r.conversation_id, r.owner_id, r.errand_id`,
    [ids, errandsHit],
  );
  const errandEnded = await endErrandsOfCancelled(t, agentId, queued.rows, reportsBuilt(built));
  const running = await t.query<{ id: string }>(
    "update agent_runs r set interrupted = coalesce(r.interrupted, 'access_ended') where r.id = any($1::uuid[]) and r.status = 'running' returning r.id",
    [ids],
  );
  // Someone else's calls waiting for it go (A-4 review m2); the owner's own wait on. After the run rows, in their key's order. The same of
  // its 留言, were it an external Agent (external/waiting.ts `endWaitingWhere`).
  await dropWaiting(t, "r.agent_id = $1 and r.lane <> 'own'", [agentId]);
  await endWaitingWhere(t, "r.agent_id = $1 and r.lane <> 'own'", [agentId]);
  const halted: EndedRuns = { cancelled: [], running: [], idle: [] };
  for (const id of persons) {
    const h = await haltPerson(t, id, { reason: "declined", side: "initiator" });
    if (h === null) continue;
    halted.cancelled.push(...h.cancelled);
    halted.running.push(...h.running);
    halted.idle!.push(...(h.idle ?? []));
  }
  const idle = [...queued.rows.map((r) => ({ agentId, conversationId: r.conversation_id })), ...(errandEnded.idle ?? []), ...halted.idle!];
  return {
    cancelled: [...queued.rows.map((r) => ({ ownerId: r.owner_id, conversationId: r.conversation_id, run: toWireRun(r) })), ...errandEnded.cancelled, ...halted.cancelled],
    running: [...running.rows.map((r) => r.id), ...errandEnded.running, ...halted.running],
    ...(idle.length > 0 ? { idle } : {}),
  };
}

/**
 * What an account's disable stops, as its confirmation reads it BEFORE it is confirmed (design §3 "What 停用账号 stops": 「会立刻结束：
 * {n} 个正在进行的回复、{m} 个排队的回复、{k} 个进行中的托办」): the person's replies running and queued — every lane, their Agents' and any
 * other run of theirs — and their live errands, as asker or as the one asked. One statement, nothing locked: what the disable then ends
 * (`stopPersonWork`) is counted again in its own transaction.
 */
export async function personWorkCounts(q: Queryable, personId: string): Promise<{ running: number; queued: number; errands: number }> {
  const { rows } = await q.query<{ running: number; queued: number; errands: number }>(
    `select (select count(*) from agent_runs where owner_id = $1 and purpose = 'reply' and status = 'running')::int as running,
            (select count(*) from agent_runs where owner_id = $1 and purpose = 'reply' and status = 'queued')::int as queued,
            (select count(*) from errands where state in ('drafting', 'holding', 'open') and (owner_id = $1 or target_owner_id = $1))::int as errands`,
    [personId],
  );
  return rows[0]!;
}

/**
 * The back office's 停用账号 (design §3 "What 停用账号 stops", boundary Worker), in the operator's transaction, which has set
 * `principals.disabled_at` already: everything of the person's at work stops, in every lane.
 *   1. The person's Agents' rows `for update`, in id order (deleted ones have nothing at work).
 *   2. Every live errand of the person's (`drafting`, `holding`, `open`) — asked by an Agent of theirs (`owner_id`), or asked of them or of
 *      an Agent of theirs (`target_owner_id`) — locked before any run row (L2) and ended `unavailable` with cause `operator` (`ended_by`
 *      null; both owners read `ended_operator`): an Agent's errand by `endOrHalt`, a card to a person by `haltPerson` — an OPEN one, once
 *      reports go by obligation, is halted and marked here and ended after commit (`AfterCommit`, errands/deferred.ts `endDeferred`), as a
 *      pause's is. With errands off nothing is read (the sweep ends every open thread then), as a pause reads none.
 *   3. Each Agent's runs, as its pause ends them (runs.ts `interruptRuns`, reason `account_disabled`): every lane — its own, others', the
 *      unasked — queued cancelled, running marked `access_ended`, the calls waiting for it dropped (an external Agent's 留言 set aside:
 *      external/waiting.ts `endWaitingWhere`), its reports a `done` errand still owes refused with their lines.
 *   4. The person's own calls with no Agent (a persona draft, a memory call) still running: marked the same (they finish within their
 *      deadline; admission refuses the next, metering/admit.ts `AccountDisabled`).
 * Nothing here touches `agents.paused` or `agents.disabled_at`: restoring the person gives nothing back (no run resumes), and lifts no
 * Agent's own ban. What was ended, for `announceEnded` after commit, and the errands to hand to `AfterCommit`.
 */
export async function stopPersonWork(
  t: Tx,
  personId: string,
  config?: Pick<Config, "errands">,
  built?: Built,
  /**
   * Why the person stops, for their errands' end: an operator's disable (`operator`: both owners read 「这次托办已被管理员结束。」), or the
   * person's own request to delete their account (`deleted`: the other owner reads that the other side cannot go on, as when an Agent
   * is deleted — accounts/deletion.ts).
   */
  cause: "operator" | "deleted" = "operator",
): Promise<EndedRuns & { errands: string[]; counts: { running: number; queued: number; errands: number } }> {
  const agents = (
    await t.query<{ id: string }>(
      `select a.principal_id as id from agents a join principals p on p.id = a.principal_id
        where p.owner_id = $1 and a.deleted_at is null
        order by a.principal_id for update of a`,
      [personId],
    )
  ).rows.map((r) => r.id);
  // What is at work now, under the Agents' locks (a reply of theirs is claimed, admitted or ended only under its Agent's lock).
  const counts = await personWorkCounts(t, personId);
  const out: EndedRuns & { errands: string[] } = { cancelled: [], running: [], idle: [], errands: [] };
  const take = (e: EndedRuns | null): void => {
    if (e === null) return;
    out.cancelled.push(...e.cancelled);
    out.running.push(...e.running);
    out.idle!.push(...(e.idle ?? []));
  };
  if (config === undefined || config.errands.enabled) {
    // ONE pass, one id order (B34 review B8): the live errands AND every older one an Agent of theirs still owes a report on or runs for —
    // a superset of what each Agent's `interruptRuns` locks below, so nothing there takes an errand lock after a higher one taken here (a
    // peer worker locks a thread's errands in id order too).
    const live = await t.query<{ id: string; owner_id: string; person: boolean; live: boolean }>(
      `select e.id, e.owner_id, e.target_kind = 'person' as person, e.state in ('drafting', 'holding', 'open') as live from errands e
        where (e.state in ('drafting', 'holding', 'open') and (e.owner_id = $1 or e.target_owner_id = $1))
           or (e.state in ('done', 'ended') and (e.initiator_id = any($2::uuid[]) or e.target_id = any($2::uuid[]))
               and (exists (select 1 from errand_owed o where o.errand_id = e.id and o.refused_at is null)
                    or exists (select 1 from agent_runs x where x.errand_id = e.id and x.status in ('queued', 'running'))))
        order by e.id for update of e`,
      [personId, agents],
    );
    for (const e of live.rows) {
      if (!e.live) continue;
      const how = { reason: "unavailable" as const, cause, side: e.owner_id === personId ? ("initiator" as const) : ("target" as const) };
      const ended = e.person ? await haltPerson(t, e.id, how) : await endOrHalt(t, e.id, how.reason, { cause: how.cause, side: how.side }, reportsBuilt(built));
      take(ended);
      out.errands.push(e.id);
    }
  }
  for (const agentId of agents) {
    // (A deletion ends them as an Agent's deletion would: their errands' cause `deleted`, not the operator's.)
    const ended = await interruptRuns(t, { id: agentId, ownerId: personId }, cause === "deleted" ? "agent_deleted" : "account_disabled", config, built);
    take(ended);
    out.errands.push(...(ended.errands ?? []));
  }
  // Their external Agents' 留言 go as their in-site Agents' waiting calls went above: nothing replays when the account is restored.
  await endWaitingWhere(t, "r.agent_id = any($1::uuid[])", [agents]);
  const own = await lockActiveRuns(t, "r.owner_id = $1 and r.agent_id is null", [personId]);
  if (own.length > 0) await t.query("update agent_runs set interrupted = coalesce(interrupted, 'access_ended') where id = any($1::uuid[]) and status = 'running'", [own]);
  const running = [...new Set(out.running)];
  return { cancelled: out.cancelled, running, ...(out.idle!.length > 0 ? { idle: out.idle } : {}), errands: [...new Set(out.errands)], counts };
}

/** The one writer of bars: see `setBar`. */
type BarKind = "stop" | "block";

/**
 * The ONE writer of bars (Controller ruling 2026-11-24, Q4; A-3 review C1). A bar is a row "setter has barred other" of a kind:
 * `stop` (停止往来 only: an unfriend writes no bar) or `block` (a person's block of a person, written in
 * the block's own transaction). One row per (setter, other, kind): two people's decisions are two rows, and nobody's act ever
 * touches another person's row. `lockPair`, the row's `since` is the clock's time of the write (`clock_timestamp()`, not the
 * transaction's start: a row's `since` is compared with a bar's, and under the pair lock the two stamps then follow the lock order, never
 * the order the transactions began in, A-3 review n6), then `endGrants` ends every live or waiting
 * row between the two sides, `barred` (a block: see `endGrants` for what it leaves to `begin`). Lifting a bar brings no row
 * back. Run it after the pair's direct chat's notice (the lock order); the caller announces the ended runs after commit.
 */
export async function setBar(t: Tx, setterId: string, otherId: string, kind: BarKind, built?: Built, people = true): Promise<GrantsEnded> {
  await lockPair(t, setterId, otherId);
  await t.query(
    // A stop that stands keeps its `since` (pressing 停止往来 again must not restart the other person's wait); a block's is renewed as before.
    "insert into access_bars (setter_id, other_id, kind, since) values ($1, $2, $3, clock_timestamp()) on conflict (setter_id, other_id, kind) do update set since = case when access_bars.kind = 'stop' then access_bars.since else clock_timestamp() end",
    [setterId, otherId, kind],
  );
  // (P3 fix round 1, I: the person errands between the two locked with the Agents' errands, before any run row — `persons`.)
  const ended = await endGrantsIn(t, { between: [setterId, otherId] }, "barred", { eager: kind !== "block", by: setterId, ...(built ? { built } : {}), ...(people ? { persons: [setterId, otherId] as const } : {}) });
  // Agent friends (step A §2.3): a 停止往来 or a block between the two persons ends every friendship between their Agents, `barred`, here —
  // after `endGrants` took every Agent's row of both (the friendship's row comes after them). No run row is taken: a friend-chat run
  // meets the ending at its next admission or its post (friend-chat.ts `friendSpeaks`).
  const friends = await endFriendshipsBetween(t, setterId, otherId);
  // An errand to a person (P2, N9): a bar between the person and the asking Agent's owner ends it at once, after the grants (the lock order).
  // (`people`: whether person errands are looked for at all — errands/person-reach.ts `personEndingsOn`, the route's; P2 fix round 1, D.)
  const done = withPersonEndings(ended, await endUnreachable(t, setterId, otherId, people));
  return friends.ended > 0 ? { ...done, friends: friends.ended } : done;
}

/** `ended` with what `endUnreachable` ended beside it (its runs and its errands' ids); `ended` itself when that ended nothing. */
export function withPersonEndings<T extends EndedRuns & { errands?: string[] }>(ended: T, person: EndedRuns & { ids: string[] }): T {
  if (person.ids.length === 0) return ended;
  const idle = [...(ended.idle ?? []), ...(person.idle ?? [])];
  return {
    ...ended,
    cancelled: [...ended.cancelled, ...person.cancelled],
    running: [...ended.running, ...person.running],
    ...(idle.length > 0 ? { idle } : {}),
    errands: [...(ended.errands ?? []), ...person.ids],
  };
}

/**
 * 恢复往来: deletes the caller's own `stop` row against `otherId`, and nothing else. False: they had none (whoever else's bar,
 * a block's row, or no bar at all: one answer, one statement). The pair stays barred while any other row stands.
 */
export async function liftBar(t: Tx, setterId: string, otherId: string): Promise<boolean> {
  await lockPair(t, setterId, otherId);
  const lifted = await t.query("delete from access_bars where setter_id = $1 and other_id = $2 and kind = 'stop'", [setterId, otherId]);
  if ((lifted.rowCount ?? 0) === 0) return false;
  await settleLifted(t, setterId, otherId);
  return true;
}

/**
 * After the setter lifted a bar and has none of their own left against the other person: the rows on the setter's Agents that THEIR
 * bar ended (`barred_by`) are read back as what the setter did, `removed`, so the setter's own view of their own act does not read
 * `left` (A-3 review n4). Reach is the same (an ended `removed` row is barred at step 5). Only the setter's own rows change, whoever
 * lifts last: a row the other person's bar ended stays a leaving (A-4 review m4), and the other person's bar, standing or lifted,
 * decides nothing here. Needs the pair lock.
 */
async function settleLifted(t: Tx, setterId: string, otherId: string): Promise<void> {
  await t.query(
    `update agent_contacts c set end_reason = 'removed', barred_by = null
      where c.state = 'ended' and c.end_reason = 'barred' and c.barred_by = $1 and c.person_id = $2
        and c.agent_id in (select id from principals where owner_id = $1)
        and not exists (select 1 from access_bars sb where sb.setter_id = $1 and sb.other_id = $2)`,
    [setterId, otherId],
  );
}

/**
 * In the unblock's transaction, with the block row's deletion: deletes the unblocker's own `block` row against `otherId`, and
 * nothing else (the other person's block, and either person's stop, stay). False: no such row.
 */
export async function liftBlockBar(t: Tx, unblockerId: string, otherId: string): Promise<boolean> {
  await lockPair(t, unblockerId, otherId);
  const lifted = await t.query("delete from access_bars where setter_id = $1 and other_id = $2 and kind = 'block'", [unblockerId, otherId]);
  if ((lifted.rowCount ?? 0) === 0) return false;
  await settleLifted(t, unblockerId, otherId);
  return true;
}

/**
 * The social conversations between two sides (a person's, or one of their Agents'): each with its current human members, for
 * `conversations.publish` after something changed what they can do (a bar, a block, an unfriend). One statement.
 */
export async function socialConversationsBetween(q: Queryable, a: string, b: string): Promise<Array<{ conversationId: string; principalIds: string[] }>> {
  // An Agent's id means its owner's side.
  const persons = await q.query<{ person: string }>("select distinct coalesce(owner_id, id) as person from principals where id = any($1::uuid[])", [[a, b]]);
  const { rows } = await q.query<{ conversation_id: string; humans: string[] | null }>(
    `select sp.conversation_id,
            (select array_agg(m.principal_id) from memberships m join principals mp on mp.id = m.principal_id
              where m.conversation_id = sp.conversation_id and m.left_seq is null and mp.kind = 'human') as humans
       from social_pairs sp join principals pa on pa.id = sp.a_id join principals pb on pb.id = sp.b_id
      where coalesce(pa.owner_id, pa.id) = any($1::uuid[]) and coalesce(pb.owner_id, pb.id) = any($1::uuid[])
        and coalesce(pa.owner_id, pa.id) <> coalesce(pb.owner_id, pb.id)`,
    [persons.rows.map((r) => r.person)],
  );
  const [p1, p2] = persons.rows.map((r) => r.person);
  // And the pair chats of their Agents' friendships (friendships.ts: those are in no `social_pairs` row).
  const friendChats = p1 !== undefined && p2 !== undefined ? await friendChatsBetween(q, p1, p2) : [];
  return [...rows.filter((r) => r.humans).map((r) => ({ conversationId: r.conversation_id, principalIds: r.humans! })), ...friendChats];
}

export interface PolicyChange {
  policy: ContactPolicy;
  picked: boolean;
  picks: readonly string[];
}

/**
 * An owner's change of who may add an Agent (design §1.2; plan A5c), under `lockOwnedAgent` (404 for anyone else's): the rows
 * the new setting would not create end `narrowed`, and what their persons called on this Agent stops (`endGrants`):
 *   - to `none`: every live and waiting row;
 *   - to `ask`: the live rows of basis `contacts`;
 *   - to `contacts` with picks: the live rows of basis `contacts` whose person is not picked or no longer a friend.
 * Approved rows stay under `ask` and `contacts`; widening ends and creates nothing. `dryRun` counts and writes nothing;
 * otherwise the setting and its picks (replaced) are saved in the same transaction, so an add or an approval waiting on the
 * Agent's row meets the new setting. `subjects` are the subjects whose rows ended (for the caller's announcements). 400
 * `invalid_request` when a pick is no person, or is the owner.
 */
export async function applyPolicy(
  t: Tx,
  ownerId: string,
  agentId: string,
  next: PolicyChange,
  opts: { dryRun: boolean; built?: Built },
): Promise<{ ends: number; ended: EndedRuns; subjects: string[]; errands?: string[] }> {
  // Their own deleted Agent is refused as any Agent that is not there (A-3 review m7).
  if ((await lockOwnedAgent(t, ownerId, agentId)).deleted) throw notFound();
  const picks = [...new Set(next.picks)];
  if (picks.length > 0) {
    const real = await t.query("select 1 from principals where id = any($1::uuid[]) and kind = 'human' and id <> $2", [picks, ownerId]);
    if ((real.rowCount ?? 0) !== picks.length) throw new AppError(400, "invalid_request");
  }
  const affected =
    next.policy === "none"
      ? await t.query<{ subject_id: string }>("select subject_id from agent_contacts where agent_id = $1 and state in ('live', 'requested') order by subject_id", [agentId])
      : next.policy === "ask"
        ? await t.query<{ subject_id: string }>("select subject_id from agent_contacts where agent_id = $1 and state = 'live' and basis = 'contacts' order by subject_id", [agentId])
        : next.picked
          ? await t.query<{ subject_id: string }>(
              `select c.subject_id from agent_contacts c
                where c.agent_id = $1 and c.state = 'live' and c.basis = 'contacts'
                  and (not (c.person_id = any($2::uuid[]))
                       or not exists (select 1 from friendships f where f.a_id = least(c.person_id, $3::uuid) and f.b_id = greatest(c.person_id, $3::uuid)))
                order by c.subject_id`,
              [agentId, picks, ownerId],
            )
          : { rows: [] as Array<{ subject_id: string }> };
  const subjects = affected.rows.map((r) => r.subject_id);
  if (opts.dryRun) return { ends: subjects.length, ended: { cancelled: [], running: [] }, subjects: [] };
  await t.query("update agents set contact_policy = $2, contact_picked = $3 where principal_id = $1", [agentId, next.policy, next.picked]);
  await t.query("delete from agent_contact_picks where agent_id = $1", [agentId]);
  if (picks.length > 0) await t.query("insert into agent_contact_picks (agent_id, person_id) select $1, unnest($2::uuid[])", [agentId, picks]);
  if (subjects.length === 0) return { ends: 0, ended: { cancelled: [], running: [] }, subjects: [] };
  const done = await endGrants(t, { agentId, subjectIds: subjects }, "narrowed", { actor: ownerId, ...(opts.built ? { built: opts.built } : {}) });
  return { ends: done.ended, ended: { cancelled: done.cancelled, running: done.running }, subjects, ...(done.errands?.length ? { errands: done.errands } : {}) };
}

export type AddOutcome =
  | { state: "live"; conversationId: string }
  /** `created`: this call made the request (false: it was waiting already, and nothing changed). */
  | { state: "requested"; until: Date; created: boolean }
  | { refused: "not_found" | "is_yours" }
  | { refused: "cooldown"; availableAt: Date };

/** `approval_owed`: the owner's yes is owed since a narrowing, removal or bar (migration 083), whatever became of the request since. */
type Row = { state: ContactState; until: Date | null; end_reason: EndReason | null; approval_owed: boolean };

/** What a change of one (Agent, subject) pair reads once it holds the locks: who is who, the Agent's facts as they are now, and the row. */
interface Locked {
  /** The person behind the subject (the subject itself, or its owner) and the Agent's owner. */
  personId: string;
  ownerId: string;
  /** The subject is an Agent that is deleted. */
  subjectDeleted: boolean;
  agent: { policy: ContactPolicy; picked: boolean };
  row: Row | null;
}

/**
 * Takes the locks of a change to one row, in the service's order (plan "Lock order", attack I5): the pair locks of (the person,
 * the Agent's owner) and (the subject, the Agent), the pair's social conversation if there is one, the Agent's row, the row.
 * Everything the change decides on is read after them, so a narrowing or a delete that committed meanwhile is seen. Null when
 * the Agent is no live Agent or the subject no principal. The owner and the kinds are read before the locks: neither changes.
 */
async function lockRow(t: Tx, agentId: string, subjectId: string): Promise<Locked | null> {
  const found = await t.query<{ owner_id: string; subject_kind: "human" | "agent"; subject_owner: string | null; subject_deleted: boolean }>(
    `select a.owner_id, s.kind as subject_kind, s.owner_id as subject_owner,
            exists (select 1 from agents sa where sa.principal_id = s.id and sa.deleted_at is not null) as subject_deleted
       from principals a join agents ag on ag.principal_id = a.id, principals s
      where a.id = $1 and a.kind = 'agent' and s.id = $2`,
    [agentId, subjectId],
  );
  const f = found.rows[0];
  if (!f) return null;
  const personId = f.subject_kind === "human" ? subjectId : f.subject_owner!;
  await lockPairs(t, [[personId, f.owner_id], [subjectId, agentId]]);
  const [lo, hi] = orderedPair(subjectId, agentId);
  const social = await t.query<{ conversation_id: string }>("select conversation_id from social_pairs where a_id = $1 and b_id = $2", [lo, hi]);
  if (social.rows[0]) await lockConversation(t, social.rows[0].conversation_id);
  const agent = await t.query<{ contact_policy: ContactPolicy; contact_picked: boolean; deleted: boolean }>(
    "select contact_policy, contact_picked, deleted_at is not null as deleted from agents where principal_id = $1 for update",
    [agentId],
  );
  if (!agent.rows[0] || agent.rows[0].deleted) return null;
  const row = await t.query<Row>("select state, until, end_reason, approval_owed from agent_contacts where agent_id = $1 and subject_id = $2 for update", [agentId, subjectId]);
  return { personId, ownerId: f.owner_id, subjectDeleted: f.subject_deleted, agent: { policy: agent.rows[0].contact_policy, picked: agent.rows[0].contact_picked }, row: row.rows[0] ?? null };
}

/** A request past its end is rewritten `ended`/`expired` when it is read for a decision (no sweep); true when this did it. */
async function expireIfLate(t: Tx, agentId: string, subjectId: string, row: Row | null): Promise<boolean> {
  if (!row || row.state !== "requested" || row.until === null) return false;
  const { rowCount } = await t.query(
    "update agent_contacts set state = 'ended', end_reason = 'expired', basis = null where agent_id = $1 and subject_id = $2 and state = 'requested' and until <= now()",
    [agentId, subjectId],
  );
  return (rowCount ?? 0) > 0;
}

const upsertLive = (t: Tx, agentId: string, subjectId: string, personId: string, basis: ContactBasis) =>
  t.query(
    `insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $3, 'live', $4)
     on conflict (agent_id, subject_id) do update
       set person_id = excluded.person_id, state = 'live', basis = excluded.basis, since = clock_timestamp(), until = null, end_reason = null, barred_by = null,
           approval_owed = false`,
    [agentId, subjectId, personId, basis],
  );

/**
 * A subject (a person, or an Agent of one) asks to add an Agent: let in, or waiting for the owner, or refused (design §1.2; plan
 * A4). Locks first (`lockRow`), then in order:
 *   1. one of the owner's own -> `is_yours`;
 *   2. an Agent that is not discoverable to the person and to the subject (deleted, disabled, policy none, a block, the switch
 *      off) -> `not_found`, the answer of an Agent that does not exist;
 *   3. a row of the subject's that is live answers `live` again, one that waits answers `requested` again, one that waited too
 *      long is ended `expired` and the add goes on;
 *   4. the cooldown: the subject itself is the person the owner stopped (a bar the owner set by 停止往来, not a block's) in the
 *      last `cooldownDays`, or a row of any of this person's subjects on this Agent was declined and its `until` is ahead ->
 *      `cooldown` with when it ends (a stop never holds back the person's Agents: theirs becomes a request, by the bar);
 *   5. a bar between the person and the owner, or the subject's own row ended `narrowed`, `removed` or `barred` -> a request,
 *      which carries `approval_owed`: when it expires, is withdrawn or declined, the next add is a request again, until an approval;
 *   6. `contacts`, the person a friend of the owner and (no picks, or the person is picked) -> `live`, basis `contacts`;
 *   7. otherwise a request, to wait `requestDays`.
 * Dates are the database's `now()`.
 */
export function addContact(t: Tx, config: Pick<Config, "social" | "others">, subjectId: string, agentId: string): Promise<AddOutcome>;
export function addContact(t: Tx, config: Pick<Config, "social" | "others">, subjectId: string, agentId: string, intent: "open"): Promise<AddOutcome | { state: "needs_approval" }>;
export async function addContact(t: Tx, config: Pick<Config, "social" | "others">, subjectId: string, agentId: string, intent: "open" | "add" = "add"): Promise<AddOutcome | { state: "needs_approval" }> {
  // One statement, before any lock, tells an Agent nobody may find from one that is not there: both are answered after it, so
  // that neither costs the caller more than the other (an Agent that is hidden from the caller must not take longer to refuse).
  const socialOn = config.social.enabled ? "true" : "false";
  const pre = await t.query<{ own: boolean; disc: boolean; subject_deleted: boolean }>(
    `select (coalesce(s.owner_id, s.id) = a.owner_id) as own,
            ${discoverableSql({ agent: "a.id", viewer: "coalesce(s.owner_id, s.id)", socialOn })}
              and (s.kind = 'human' or ${discoverableSql({ agent: "a.id", viewer: "s.id", socialOn })}) as disc,
            exists (select 1 from agents sa where sa.principal_id = s.id and sa.deleted_at is not null) as subject_deleted
       from principals a, principals s where a.id = $1 and a.kind = 'agent' and s.id = $2`,
    [agentId, subjectId],
  );
  const seen = pre.rows[0];
  if (!seen || seen.subject_deleted || (!seen.own && !seen.disc)) return { refused: "not_found" };
  const locked = await lockRow(t, agentId, subjectId);
  if (!locked) return { refused: "not_found" };
  const { personId, ownerId, agent } = locked;
  if (personId === ownerId) return { refused: "is_yours" };
  // Read again under the locks: what the statement above saw may have changed.
  if (locked.subjectDeleted || !(await discoverable(t, agentId, personId, config)) || (subjectId !== personId && !(await discoverable(t, agentId, subjectId, config)))) {
    return { refused: "not_found" };
  }
  let row = locked.row;
  if (await expireIfLate(t, agentId, subjectId, row)) row = { state: "ended", until: null, end_reason: "expired", approval_owed: row!.approval_owed };
  if (row?.state === "live") return { state: "live", conversationId: (await ensureSocial(t, subjectId, agentId)).conversationId };
  if (row?.state === "requested") return { state: "requested", until: row.until!, created: false };

  const days = config.others.cooldownDays;
  const stopped =
    subjectId === personId
      ? (
          await t.query<{ at: Date }>(
            `select since + make_interval(days => $3) as at from access_bars
              where setter_id = $1 and other_id = $2 and kind = 'stop' and since + make_interval(days => $3) > now()`,
            [ownerId, personId, days],
          )
        ).rows[0]?.at
      : undefined;
  const declined = (
    await t.query<{ at: Date | null }>(
      "select max(until) as at from agent_contacts where agent_id = $1 and person_id = $2 and state = 'ended' and end_reason = 'declined' and until > now()",
      [agentId, personId],
    )
  ).rows[0]?.at;
  const waitUntil = [stopped, declined].filter((d): d is Date => d instanceof Date).sort((x, y) => y.getTime() - x.getTime())[0];
  if (waitUntil) return { refused: "cooldown", availableAt: waitUntil };

  const barred = ((await t.query(`select 1 from ${standingBarsSql("$1::uuid", "$2::uuid", "rb")}`, [personId, ownerId])).rowCount ?? 0) > 0;
  // Ended by a narrowing, a removal or a bar — or ended since with the owner's yes still owed (a request of the subject's after one of
  // those that expired, was withdrawn or declined: review #4 of lane friends-default).
  const closed = (r: Row | undefined | null): boolean =>
    r?.state === "ended" && (r.approval_owed || r.end_reason === "narrowed" || r.end_reason === "removed" || r.end_reason === "barred");
  // The person's own row on this Agent counts for their Agent as well (design §1.2: "an ended row of P on this Agent").
  const personRow = subjectId === personId ? row : (await t.query<Row>("select state, until, end_reason, approval_owed from agent_contacts where agent_id = $1 and subject_id = $2", [agentId, personId])).rows[0];
  const closedBefore = closed(row) || closed(personRow);
  if (!barred && !closedBefore && agent.policy === "contacts" && (await areFriends(t, personId, ownerId))) {
    const picked = !agent.picked || ((await t.query("select 1 from agent_contact_picks where agent_id = $1 and person_id = $2", [agentId, personId])).rowCount ?? 0) > 0;
    if (picked) {
      await upsertLive(t, agentId, subjectId, personId, "contacts");
      return { state: "live", conversationId: (await ensureSocial(t, subjectId, agentId)).conversationId };
    }
  }
  // Picking one Agent opens the conversation. It is not a request to the owner. Stop at the very last fork, under
  // the same locks as an add: a change to the owner's setting must never turn an open into an unsolicited request.
  if (intent === "open") return { state: "needs_approval" };
  // The request replaces the subject's own ending; a yes owed by it (`closed(row)`) is carried on, for whatever becomes of the request.
  const asked = await t.query<{ until: Date }>(
    `insert into agent_contacts (agent_id, subject_id, person_id, state, until, approval_owed) values ($1, $2, $3, 'requested', now() + make_interval(days => $4), $5)
     on conflict (agent_id, subject_id) do update
       set person_id = excluded.person_id, state = 'requested', basis = null, since = now(), until = excluded.until, end_reason = null, barred_by = null,
           approval_owed = excluded.approval_owed
     returning until`,
    [agentId, subjectId, personId, config.others.requestDays, closed(row)],
  );
  return { state: "requested", until: asked.rows[0]!.until, created: true };
}

/**
 * The Agent's owner lets a requester in: the row becomes `live`, basis `approved`, since now. `not_found` when the Agent is not
 * the caller's (or is deleted): the answer of an Agent that does not exist; `not_requested` when nothing waits (no row, another
 * state, or a request that ran out, which is ended `expired` here). The approval is also the owner's own way of lifting a stop THEY
 * set on that person (fix round 3, point 8: 恢复往来 by another door; the stop is theirs, so is the act): it is deleted here, under the
 * pair's lock, and the row is then live with no bar of the owner's standing. A stop the OTHER person set is not the owner's to lift:
 * while it stands the approval lets nobody in and changes nothing, and is answered as a request that is no longer there (as for a
 * block made since: nothing tells the owner which).
 */
export async function approveContact(t: Tx, ownerId: string, agentId: string, subjectId: string): Promise<{ conversationId: string } | { refused: "not_found" | "not_requested" }> {
  if (!(await isOwner(t, ownerId, agentId))) return { refused: "not_found" };
  const locked = await lockRow(t, agentId, subjectId);
  if (!locked) return { refused: "not_requested" };
  if (await expireIfLate(t, agentId, subjectId, locked.row)) return { refused: "not_requested" };
  if (locked.row?.state !== "requested" || locked.subjectDeleted) return { refused: "not_requested" };
  // A block made after the request, either way, or an Agent gone since, ends the wait.
  const standing = await reach(t, subjectId, agentId, "social", { social: { enabled: true } });
  if (standing === "blocked" || standing === "gone") return { refused: "not_requested" };
  // The one who asked (a person, or an Agent's owner) was disabled since (停用账号, re-review R2): not there for new contact — their request
  // is answered as one that is no longer there, and stays as it is (a decline still ends it; after a restore it can be approved).
  if (!(await ownerActive(t, subjectId))) return { refused: "not_requested" };
  // The other person's own stop stands: not the owner's to lift, and nobody is let through it.
  await lockPair(t, ownerId, locked.personId);
  const theirs = ((await t.query("select 1 from access_bars where setter_id = $1 and other_id = $2 and kind = 'stop'", [locked.personId, ownerId])).rowCount ?? 0) > 0;
  if (theirs) return { refused: "not_requested" };
  // The owner's own stop on this person, if any: lifted by this approval.
  await t.query("delete from access_bars where setter_id = $1 and other_id = $2 and kind = 'stop'", [ownerId, locked.personId]);
  await settleLifted(t, ownerId, locked.personId);
  await upsertLive(t, agentId, subjectId, locked.personId, "approved");
  return { conversationId: (await ensureSocial(t, subjectId, agentId)).conversationId };
}

/** The owner declines a request: ended `declined`, with `until` = now + `cooldownDays` (what a re-ask is held off until). */
export async function declineContact(t: Tx, ownerId: string, agentId: string, subjectId: string, config: Pick<Config, "others">): Promise<{ ok: true } | { refused: "not_found" | "not_requested" }> {
  if (!(await isOwner(t, ownerId, agentId))) return { refused: "not_found" };
  const locked = await lockRow(t, agentId, subjectId);
  if (!locked) return { refused: "not_requested" };
  if (await expireIfLate(t, agentId, subjectId, locked.row)) return { refused: "not_requested" };
  if (locked.row?.state !== "requested") return { refused: "not_requested" };
  await t.query(
    "update agent_contacts set state = 'ended', end_reason = 'declined', basis = null, until = now() + make_interval(days => $3) where agent_id = $1 and subject_id = $2",
    [agentId, subjectId, config.others.cooldownDays],
  );
  return { ok: true };
}

/**
 * Ends an access: by the Agent's owner the person's live row is `removed`, and so are the rows of the person's Agents on this
 * Agent, live or waiting (design §1.2); by the subject a live or waiting row is `left`, its own only — for a subject that is an Agent,
 * by that Agent's owner (errands A13b, D24; only with `agentSubjects`, i.e. `ERRANDS.enabled`). Null for anyone else and
 * for a row that is not there or is ended already, and for the owner a row that only waits (they decline it): one answer for
 * all, the route's 404. `endGrants` ends the rows and stops what the person called on this Agent.
 */
export async function removeContact(t: Tx, actorId: string, agentId: string, subjectId: string, o: { agentSubjects?: boolean; built?: Built } = {}): Promise<GrantsEnded | null> {
  // One statement before any lock tells whether there is anything to end for this caller: an id that is no Agent, an Agent hidden
  // from the caller and a row that is not there are all answered after it, none costing more than another (A-3 review m5).
  // (Errands A13b, D24: a subject that is an Agent is acted for by its owner — they withdraw what their Agent asked for, `left`. Only with
  // errands on (fix round 5, item 4): off, the statement and the authority are exactly those before errands.)
  const pre = o.agentSubjects
    ? await t.query<{ by_owner: boolean; has_row: boolean; for_subject: boolean }>(
        `select (a.owner_id = $3) as by_owner,
                exists (select 1 from agent_contacts c where c.agent_id = a.id and c.subject_id = $2 and c.state in ('live', 'requested')) as has_row,
                ($2 = $3 or exists (select 1 from principals s where s.id = $2 and s.kind = 'agent' and s.owner_id = $3)) as for_subject
           from principals a where a.id = $1 and a.kind = 'agent'`,
        [agentId, subjectId, actorId],
      )
    : await t.query<{ by_owner: boolean; has_row: boolean; for_subject?: undefined }>(
        `select (a.owner_id = $3) as by_owner,
            exists (select 1 from agent_contacts c where c.agent_id = a.id and c.subject_id = $2 and c.state in ('live', 'requested')) as has_row
       from principals a where a.id = $1 and a.kind = 'agent'`,
        [agentId, subjectId, actorId],
      );
  const seen = pre.rows[0];
  if (!seen || !seen.has_row) return null;
  const byOwner = seen.by_owner;
  if (!byOwner && !(o.agentSubjects ? seen.for_subject === true : actorId === subjectId)) return null;
  const locked = await lockRow(t, agentId, subjectId);
  const state = locked?.row?.state;
  if (!locked || !(state === "live" || (state === "requested" && !byOwner))) return null;
  const subjectIds = byOwner
    ? (
        await t.query<{ subject_id: string }>(
          "select subject_id from agent_contacts where agent_id = $1 and person_id = $2 and state in ('live', 'requested') order by subject_id",
          [agentId, locked.personId],
        )
      ).rows.map((r) => r.subject_id)
    : [subjectId];
  return endGrants(t, { agentId, subjectIds }, byOwner ? "removed" : "left", { actor: actorId, ...(o.built ? { built: o.built } : {}) });
}

/** Whether `ownerId` owns the live Agent `agentId`: read before any lock (an Agent's owner is its owner for good). */
async function isOwner(q: Queryable, ownerId: string, agentId: string): Promise<boolean> {
  const { rowCount } = await q.query(
    "select 1 from principals p join agents a on a.principal_id = p.id where p.id = $1 and p.kind = 'agent' and p.owner_id = $2 and a.deleted_at is null",
    [agentId, ownerId],
  );
  return (rowCount ?? 0) > 0;
}

export interface AgentContactRow {
  subject: WaitingRow["subject"];
  state: ContactState;
  basis: ContactBasis | null;
  since: string;
  until: string | null;
  /** The real reason, for the owner: a request that ran out reads `expired`. */
  endReason: EndReason | null;
  conversationId: string | null;
}

/**
 * What an Agent's owner sees of who can reach it (plan A5c, `GET /api/agents/:id/contacts`): the setting, the picks, every
 * row (newest first; a late request reads ended `expired`), and the Agent's social conversations (「它和别人的对话」, newest
 * first, each with the other end). Null for anyone but the owner and for a deleted Agent.
 */
export async function contactsOfAgent(q: Queryable, ownerId: string, agentId: string): Promise<{
  policy: ContactPolicy;
  picked: boolean;
  picks: string[];
  rows: AgentContactRow[];
  conversations: Array<{ conversationId: string; subject: WaitingRow["subject"] }>;
} | null> {
  const a = await q.query<{ contact_policy: ContactPolicy; contact_picked: boolean }>(
    "select a.contact_policy, a.contact_picked from agents a join principals p on p.id = a.principal_id where a.principal_id = $1 and p.owner_id = $2 and a.deleted_at is null",
    [agentId, ownerId],
  );
  if (!a.rows[0]) return null;
  const picks = await q.query<{ person_id: string }>("select person_id from agent_contact_picks where agent_id = $1 order by person_id", [agentId]);
  type S = { id: string; handle: string; display_name: string; avatar_version: number; kind: "human" | "agent"; owner_id: string | null; owner_name: string | null };
  const subjectOf = (r: S): WaitingRow["subject"] => ({
    id: r.id,
    handle: r.handle,
    displayName: r.display_name,
    avatarVersion: r.avatar_version,
    kind: r.kind,
    ...(r.kind === "agent" ? { ownerId: r.owner_id!, ownerName: r.owner_name ?? "" } : {}),
  });
  const cols = `s.id, ${handleOf("s")} as handle, s.display_name, s.avatar_version, s.kind, s.owner_id, so.display_name as owner_name`;
  const rows = await q.query<S & { state: ContactState; basis: ContactBasis | null; end_reason: EndReason | null; since: Date; until: Date | null; conversation_id: string | null }>(
    `select ${cols},
            case when c.state = 'requested' and c.until <= now() then 'ended' else c.state end as state, c.basis,
            case when c.state = 'requested' and c.until <= now() then 'expired'
                 -- barred is the owner's to read only when it was their own bar that ended the row: what another person's bar did reads as a leaving.
                 when c.end_reason = 'barred' and c.barred_by is distinct from $2 then 'left'
                 else c.end_reason end as end_reason,
            c.since, c.until,
            (select sp.conversation_id from social_pairs sp where sp.a_id = least(c.subject_id, c.agent_id) and sp.b_id = greatest(c.subject_id, c.agent_id)) as conversation_id
       from agent_contacts c join principals s on s.id = c.subject_id left join principals so on so.id = s.owner_id
      where c.agent_id = $1
      order by c.since desc, c.subject_id`,
    [agentId, ownerId],
  );
  const conversations = await q.query<S & { conversation_id: string }>(
    `select ${cols}, sp.conversation_id
       from social_pairs sp join conversations cv on cv.id = sp.conversation_id
       join principals s on s.id = case when sp.a_id = $1 then sp.b_id else sp.a_id end left join principals so on so.id = s.owner_id
      where $1 in (sp.a_id, sp.b_id)
      order by cv.created_at desc, sp.conversation_id`,
    [agentId],
  );
  return {
    policy: a.rows[0].contact_policy,
    picked: a.rows[0].contact_picked,
    picks: picks.rows.map((r) => r.person_id),
    rows: rows.rows.map((r) => ({
      subject: subjectOf(r),
      state: r.state,
      basis: r.state === "live" ? r.basis : null,
      since: r.since.toISOString(),
      until: r.until && r.state !== "live" ? r.until.toISOString() : null,
      endReason: r.state === "ended" ? r.end_reason : null,
      conversationId: r.conversation_id,
    })),
    conversations: conversations.rows.map((r) => ({ conversationId: r.conversation_id, subject: subjectOf(r) })),
  };
}

export interface MineRow {
  agentId: string;
  /** Only for a row whose subject is one of the caller's Agents (errands A13b, D24: the request that Agent sent); a person's own rows have none. */
  subjectId?: string;
  state: ContactState;
  conversationId: string | null;
  since: string;
  until: string | null;
  /** Of an ended row only, and never why: `declined`, or `ended` for every other way. */
  ended: "declined" | "ended" | null;
}
export interface WaitingRow {
  agentId: string;
  subject: { id: string; handle: string; displayName: string; avatarVersion: number; kind: "human" | "agent"; ownerId?: string; ownerName?: string };
  since: string;
  until: string;
}

/**
 * The caller's rows as a subject (`mine`, newest first: a request that ran out reads as ended, as a decision would leave it, and
 * nothing says why a row ended) — their own, and those of their live Agents as subjects (errands A13b, D24: what an Agent of theirs
 * asked for, each with its `subjectId`; such rows are made only by errands) — and the requests waiting on the Agents they own
 * (`waiting`, newest first; the subject as a person, or as an Agent with its owner). Every row, no page. The Agents' rows only with
 * `agentSubjects` (`ERRANDS.enabled`; fix round 5, item 4): off, `mine` is read by exactly the statement before errands.
 */
export async function contactsOf(q: Queryable, me: string, o: { agentSubjects?: boolean } = {}): Promise<{ mine: MineRow[]; waiting: WaitingRow[] }> {
  type Mine = { agent_id: string; subject_id?: string; state: ContactState; end_reason: EndReason | null; conversation_id: string | null; since: Date; until: Date | null };
  const mine = o.agentSubjects
    ? await q.query<Mine>(
        `select c.agent_id, c.subject_id, case when c.state = 'requested' and c.until <= now() then 'ended' else c.state end as state,
                case when c.state = 'requested' and c.until <= now() then 'expired' else c.end_reason end as end_reason,
                (select sp.conversation_id from social_pairs sp where sp.a_id = least(c.subject_id, c.agent_id) and sp.b_id = greatest(c.subject_id, c.agent_id)) as conversation_id,
                c.since, c.until
           from agent_contacts c join agents a on a.principal_id = c.agent_id and a.deleted_at is null
          where c.person_id = $1
            and (c.subject_id = $1
                 or exists (select 1 from principals sp join agents sa on sa.principal_id = sp.id and sa.deleted_at is null
                             where sp.id = c.subject_id and sp.kind = 'agent' and sp.owner_id = $1))
          order by c.since desc, c.agent_id, c.subject_id`,
        [me],
      )
    : await q.query<Mine>(
        `select c.agent_id, case when c.state = 'requested' and c.until <= now() then 'ended' else c.state end as state,
            case when c.state = 'requested' and c.until <= now() then 'expired' else c.end_reason end as end_reason,
            (select sp.conversation_id from social_pairs sp where sp.a_id = least(c.subject_id, c.agent_id) and sp.b_id = greatest(c.subject_id, c.agent_id)) as conversation_id,
            c.since, c.until
       from agent_contacts c join agents a on a.principal_id = c.agent_id and a.deleted_at is null
      where c.subject_id = $1 and c.person_id = $1
      order by c.since desc, c.agent_id`,
        [me],
      );
  const waiting = await q.query<{
    agent_id: string;
    since: Date;
    until: Date;
    id: string;
    handle: string;
    display_name: string;
    avatar_version: number;
    kind: "human" | "agent";
    owner_id: string | null;
    owner_name: string | null;
  }>(
    `select c.agent_id, c.since, c.until, s.id, ${handleOf("s")} as handle, s.display_name, s.avatar_version, s.kind, s.owner_id, so.display_name as owner_name
       from agent_contacts c
       join principals p on p.id = c.agent_id and p.owner_id = $1
       join agents a on a.principal_id = c.agent_id and a.deleted_at is null
       join principals s on s.id = c.subject_id
       left join principals so on so.id = s.owner_id
      where c.state = 'requested' and c.until > now()
        and not exists (select 1 from agents sa where sa.principal_id = s.id and sa.deleted_at is not null)
      order by c.since desc, c.agent_id, c.subject_id`,
    [me],
  );
  return {
    mine: mine.rows.map((r) => ({
      agentId: r.agent_id,
      ...(r.subject_id === undefined || r.subject_id === me ? {} : { subjectId: r.subject_id }),
      state: r.state,
      conversationId: r.conversation_id,
      since: r.since.toISOString(),
      until: r.state === "ended" && r.end_reason !== "declined" ? null : (r.until?.toISOString() ?? null),
      ended: r.state === "ended" ? (r.end_reason === "declined" ? "declined" : "ended") : null,
    })),
    waiting: waiting.rows.map((r) => ({
      agentId: r.agent_id,
      subject: {
        id: r.id,
        handle: r.handle,
        displayName: r.display_name,
        avatarVersion: r.avatar_version,
        kind: r.kind,
        ...(r.kind === "agent" ? { ownerId: r.owner_id!, ownerName: r.owner_name ?? "" } : {}),
      },
      since: r.since.toISOString(),
      until: r.until.toISOString(),
    })),
  };
}
