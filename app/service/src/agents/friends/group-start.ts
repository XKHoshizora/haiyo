import { siteDay } from "../../accounts/store.ts";
import { groupsOn, lockConversation } from "../../conversations/store.ts";
import type { Queryable } from "../../db.ts";
import { count } from "../../memory/stats.ts";
import { friendSpent } from "../../metering/others.ts";
import { namesakesHere } from "../names.ts";
import { callName, type Named } from "../runtime/prompt.ts";
import { continueLines } from "./continue.ts";
import { candidates, GROUP_OPTIONS } from "./group-decision.ts";
import { dayPassed, factsQuestions, factsState, openerOf, readFacts, type Facts, type Quiet } from "./group-start-facts.ts";
import { answerers, calledIn, groupPeople, groupRoster, isOwners, LINE_COLUMNS, placesAfter, quietHours, shutTo, standsFor, type GroupCause, type Line } from "./groups.ts";
import { askFriendJudge, reserveGroupStart } from "./judge.ts";
import type { StartDeps } from "./start.ts";

/**
 * A quiet group: one of its Agents brings something up (docs/design/2026-12-12-one-kind-of-group.md, Last slices §3). START of a friend
 * chat (start.ts), for a group: the same worker, the same waits between two looks, a lease on the group's own row. What differs:
 *  - Whether somebody opens, and who, is a table in code over a few plain judgements (group-start-facts.ts has the table and the
 *    wordings). Most looks need no judgement at all: in less than a day only an Agent the latest line asks something may speak.
 *  - A question the last line asks an Agent is no opening. It is taken up late, and as it would have been at once: by the one Agent the
 *    line calls (groups.ts `calledIn`), if that one may answer it (`answerers`), in the place an answer to it is given (`placesAfter`). So
 *    everything an answer is held to holds for it: who may call that Agent and who is blocked, what the asker can see, and at whose expense.
 *    When it may not, nobody answers in its place.
 *  - Who can open: in-site Agents with 主动参与群聊 on that can speak here and whose owner's share is not spent, the longest silent first, at
 *    most `GROUP_OPTIONS`. Never whoever spoke last: speaking again into a silence is chasing. An opener answers nobody, and yet its words
 *    stand under the last line and may well take it up: nobody shut to that line opens on top of it, and what is written there is written
 *    from what the people it stands for can see (`standsFor`).
 *  - A stop in words was judged when it was said (groups.ts `decideGroup`): such a group has no due time until a person writes again.
 *  - An opener nobody took up does not begin the waits afresh (`groupPosted`), and each one doubles the day itself: the next comes after
 *    two days, then four, then eight, always from somebody else. A quiet group is no monologue, and nobody has to come back to it first.
 *    They are counted where people see them, in the chat (`openersInARow`): the looks only space the looks (`start_backoff`).
 *  - Nobody's line asks the question: it is the optional one (judge.ts `reserveGroupStart`), on no owner, within the optional share.
 *  - An opener keeps the answer it was chosen with (`p`) and is held to the setting of the moment until it posts (groups.ts `groupSpeaks`).
 *    An answer is an answer from the moment it has its place.
 *
 * `FRIENDS.groupStart`: `on` (as shipped) opens at `groupStartAt`; `observe` asks and counts and never opens; `off` leases and asks
 * nothing. Nothing logs a state, a question or a name.
 */

/** A worker's lease on one quiet group: its token, and the group as it was when it was taken. */
export interface GroupStartLease {
  conversationId: string;
  token: string;
  revision: number;
  /** The group's latest line that still stands: what was taken back or removed asks nobody anything. Null: there is none. */
  line: Line | null;
  /** Since anybody last wrote, also what was taken back (`quietHours`), or since the group was made: never since a look, which moves. */
  quietHours: number;
  /** How many looks at this quiet have come to something, an opener, an answer or a day's end with nobody (`start_backoff`). */
  tried: number;
}

/** A line (`m`), words or files, that is still there to be read, neither taken back nor removed. */
const STANDS = "m.kind in ('text', 'file', 'forward') and m.removed_at is null";

/**
 * Leases ONE group that is due, the longest quiet first, or none: open, no fuse, no line being judged, nobody on the waiting list, no
 * reply under way, two Agents or more. One statement (`for update skip locked`): two workers never lease one group. The lease outlasts the
 * question's own deadline, so no second worker pays for the same look.
 */
export async function leaseQuietGroup(deps: StartDeps): Promise<GroupStartLease | null> {
  const F = deps.config.friends;
  const J = deps.config.judge;
  const leaseMs = Math.max(F.startLeaseMs, J ? 2 * J.timeoutMs * Math.max(1, J.channels.length) : 0);
  if (!groupsOn(deps.config) || F.groupStart === "off") return null;
  const { rows } = await deps.db.query<{
    conversation_id: string; token: string; revision: number; tried: number; line: Line | null;
  }>(
    `with due as (
       select g.conversation_id from agent_groups g join conversations c on c.id = g.conversation_id
        where g.start_due_at <= now() - make_interval(hours => $1)
          and g.start_due_at + make_interval(hours => least($1 * power(2, least(g.start_backoff, 20))::int, $2)) <= now()
          and (g.start_lease_until is null or g.start_lease_until < now())
          and c.closed_at is null and not g.fused and g.judge_at is null and cardinality(g.waiting) = 0
          and not exists (select 1 from agent_runs r where r.conversation_id = g.conversation_id and r.status in ('queued', 'running'))
          and (select count(*) from memberships m join principals p on p.id = m.principal_id and p.kind = 'agent'
                where m.conversation_id = g.conversation_id and m.left_seq is null) >= 2
        order by g.start_due_at, g.conversation_id
        limit 1
        for update of g skip locked),
     last as (
       select m.seq, ${LINE_COLUMNS}
         from due join messages m on m.conversation_id = due.conversation_id and ${STANDS} join principals p on p.id = m.sender_id
        order by m.seq desc limit 1)
     update agent_groups g
        set start_lease_until = now() + make_interval(secs => $3::double precision / 1000), start_lease_token = gen_random_uuid()
       from due left join last on true where g.conversation_id = due.conversation_id
     returning g.conversation_id, g.start_lease_token as token, g.revision, g.start_backoff as tried, to_jsonb(last) as line`,
    [F.startQuietHours, F.startMaxHours, leaseMs],
  );
  const r = rows[0];
  return r ? { conversationId: r.conversation_id, token: r.token, revision: r.revision, line: r.line, quietHours: await quietHours(deps.db, r.conversation_id), tried: r.tried } : null;
}

/** Ten openers in a row, each in two halves at most, already make a day of years: no need to read further back. */
const BACK = 20;
/**
 * How many openers stand in a row that nobody took up: the group's latest lines for as long as they are openers, two halves of one turn
 * counted once. Read from what was posted, never added up as the looks go by: a look that came to nobody, whatever a site only observed
 * and an opener with nothing to say all left nothing that anybody could have taken up.
 */
async function openersInARow(q: Queryable, id: string): Promise<number> {
  const { rows } = await q.query<{ opener: boolean; half: boolean }>(
    `select coalesce(r.group_cause ->> 'why' = 'start', false) as opener, r.follow_up_of is not null as half
       from messages m left join agent_runs r on r.conversation_id = m.conversation_id and r.agent_id = m.sender_id and r.id::text = m.client_txn
      where m.conversation_id = $1 and m.kind in ('text', 'file', 'forward') order by m.seq desc limit $2`, [id, BACK],
  );
  const end = rows.findIndex((r) => !r.opener);
  return rows.slice(0, end < 0 ? rows.length : end).filter((r) => !r.half).length;
}

/** What a look came to: the Agent whose turn it wrote, or why nobody opens (counted, never told to anyone). `too_soon`: the hours alone say so. */
export type GroupStarted = { opener: string } | { nobody: "ineligible" | "too_soon" | "refused" | "no_answer" | "judged" | "observed" | "moved" };

/**
 * The look at a leased group (`lease`, this worker's). Nobody who could open, too soon with nothing to ask, or no room for an optional
 * question: the group is due again after the same wait. Otherwise at most ONE call. Once the day has passed, no answer and "nobody" are
 * one more try of this quiet (`start_backoff`): the next look comes after twice the wait. So is an opener, and an answer to the last line.
 * Either is written as the one place on the group's waiting list, due now, only while the group is exactly the one that was judged: the
 * lease still this one, its revision, its latest line that stands, nobody waiting, no line being judged. The keeper's own pass makes the run
 * (`queueGroup`), with its checks for the Agent, the owner's pace and share. Every outcome releases the lease.
 */
export async function decideGroupStart(deps: StartDeps, lease: GroupStartLease): Promise<GroupStarted> {
  const { db, config, log } = deps;
  const { conversationId: id, line } = lease;
  const F = config.friends;
  const done = (s: GroupStarted): GroupStarted => {
    log.info({ metric: "group_start", outcome: "opener" in s ? "opener" : s.nobody }, "a quiet group was looked at for a new subject");
    return s;
  };
  const release = async (tried: boolean): Promise<void> => {
    await db.query(
      `update agent_groups set start_due_at = now(), start_backoff = start_backoff + $3, start_lease_until = null, start_lease_token = null
        where conversation_id = $1 and start_lease_token = $2`, [id, lease.token, tried ? 1 : 0],
    );
  };
  const now = new Date();
  const roster = await groupRoster(db, id);
  const shut = line ? await shutTo(db, id, line) : new Set<string>();
  const namesakes = await namesakesHere(db, id);
  const ranked = candidates(roster, line?.sender ?? "", line?.text ?? "", [], false, namesakes);
  const openers: typeof ranked = [];
  let asked: (typeof ranked)[number] | null = null;
  if (groupsOn(config) && F.groupStart !== "off") {
    const spent = new Map<string, boolean>();
    const covered = async (ownerId: string): Promise<boolean> => {
      if (!spent.has(ownerId)) spent.set(ownerId, await friendSpent(db, config, ownerId, now));
      return !spent.get(ownerId);
    };
    if (line && lease.tried === 0) {
      const called = calledIn(roster, line);
      const one = called.length === 1 ? answerers(roster, line, shut, namesakes).find((m) => m.id === called[0]) : undefined;
      if (one && (isOwners(line, one) || await covered(one.ownerId))) asked = one;
    }
    for (const m of ranked) {
      if (!shut.has(m.id) && await covered(m.ownerId)) openers.push(m);
      if (openers.length === GROUP_OPTIONS) break;
    }
  }
  if (asked === null && openers.length === 0) {
    await release(false);
    return done({ nobody: "ineligible" });
  }
  const offers = { asked, openers };
  const quiet: Quiet = { said: line !== null, hours: lease.quietHours, spent: await openersInARow(db, id) };
  const questions = factsQuestions(offers, quiet);
  let facts: Facts | null = null;
  if (line !== null && questions.length > 0) {
    // The latest line as whoever answers it is judged by (`decideGroup`): with what it quotes, and both ends of a long one.
    const lines = await continueLines(db, id, line.seq, config.proactive, namesakes);
    if (lines === null) {
      await release(false);
      return done({ nobody: "moved" });
    }
    // Nobody's line asks this: an optional question, on no owner's allowance, observing or not.
    const day = siteDay(new Date(), config.siteTimezone);
    if ((await reserveGroupStart(deps, day)) !== null) {
      await release(false);
      return done({ nobody: "refused" });
    }
    const names = (all: readonly Named[]): string[] => all.map((m) => callName(m, namesakes));
    const state = factsState(names(roster), names(await groupPeople(db, id)), [...lines.earlier, lines.latest]);
    // Optional at the client too: it never takes a place among the calls in flight that a person's line may need.
    facts = readFacts(questions, await askFriendJudge(deps, state, questions, undefined, day));
    if (facts === null) {
      await release(dayPassed(quiet));
      return done({ nobody: "no_answer" });
    }
  }
  const read = openerOf(offers, quiet, facts);
  if (questions.length === 0 && !read?.p) {
    await release(false);
    return done({ nobody: "too_soon" });
  }
  // How sure each look was, kept where it outlives the log, whatever the mode: one count a day for each step of 0.05, from which any
  // threshold can be read later.
  const step = Math.floor((read?.p ?? 0) * 20 + 1e-9) * 5;
  count(db, `group_start_p${String(step).padStart(2, "0")}`);
  const opens = read !== null && read.p >= F.groupStartAt;
  if (F.groupStart !== "on") {
    log.info({ metric: "group_start_observed", candidates: openers.length, step, would_open: opens }, "an Agent might have brought something up");
    await release(opens || dayPassed(quiet));
    return done({ nobody: "observed" });
  }
  if (!opens) {
    await release(dayPassed(quiet));
    return done({ nobody: "judged" });
  }
  const opener = read.opener.id;
  const causes: Record<string, GroupCause> = line && read.answers
    ? placesAfter(
      { seq: line.seq, person: line.human, picks: [{ id: opener, why: read.opener.mentioned ? "called" : "addressed" }], wrote: line.wrote },
      { waiting: [], causes: null }, new Set(),
    ).causes
    : { [opener]: { seq: line?.seq ?? 0, writer: "notice", why: "start", p: read.p, asked: line ? standsFor(line.seq, line.human, line.wrote) : [] } };
  const written = await db.tx(async (t) => {
    if (!(await lockConversation(t, id))) return false;
    const row = await t.query(
      `update agent_groups g
          set waiting = array[$3::uuid], causes = $4::jsonb, turn_at = now(), redraft = false,
              start_due_at = now(), start_backoff = g.start_backoff + 1, start_lease_until = null, start_lease_token = null
        where g.conversation_id = $1 and g.start_lease_token = $2 and g.revision = $5 and not g.fused and g.judge_at is null
          and cardinality(g.waiting) = 0
          and coalesce((select max(m.seq) from messages m where m.conversation_id = g.conversation_id and ${STANDS}), 0) = $6`,
      [id, lease.token, opener, JSON.stringify(causes), lease.revision, line?.seq ?? 0],
    );
    return (row.rowCount ?? 0) > 0;
  });
  if (!written) {
    await release(false);
    return done({ nobody: "moved" });
  }
  return done({ opener });
}

/** One look: lease a quiet group and decide it. */
export async function groupStartPass(deps: StartDeps): Promise<void> {
  const lease = await leaseQuietGroup(deps);
  if (lease !== null) await decideGroupStart(deps, lease);
}
