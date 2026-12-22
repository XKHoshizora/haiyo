import { siteDay } from "../../accounts/store.ts";
import { groupsOn, lockConversation } from "../../conversations/store.ts";
import { count } from "../../memory/stats.ts";
import { friendSpent } from "../../metering/others.ts";
import { continueLines } from "./continue.ts";
import { candidates, GROUP_OPTIONS } from "./group-decision.ts";
import { dayPassed, factsQuestions, factsState, openerOf, readFacts, type Facts, type Quiet } from "./group-start-facts.ts";
import { groupPeople, groupRoster, type GroupCause } from "./groups.ts";
import { askFriendJudge, reserveGroupStart } from "./judge.ts";
import type { StartDeps } from "./start.ts";

/**
 * A quiet group: one of its Agents brings something up (docs/design/2026-12-12-one-kind-of-group.md, Last slices §3). START of a friend
 * chat (start.ts), for a group: the same worker, the same waits between two looks, a lease on the group's own row. What differs:
 *  - Whether somebody opens, and who, is a table in code over a few plain judgements (group-start-facts.ts has the table and the
 *    wordings). Most looks need no judgement at all: in less than a day only an Agent the latest line asks something may speak.
 *  - Who can open: in-site Agents with 主动参与群聊 on that can speak here and whose owner's share is not spent, whoever the last line
 *    names and then the longest silent first, at most `GROUP_OPTIONS` (the keeper's own order, `candidates`). Never whoever spoke last:
 *    speaking again into a silence is chasing.
 *  - A stop in words was judged when it was said (groups.ts `decideGroup`): such a group has no due time until a person writes again.
 *  - An opener nobody took up does not begin the waits afresh (`groupPosted`), and each one doubles the day itself: the next comes after
 *    two days, then four, then eight, always from somebody else. A quiet group is no monologue, and nobody has to come back to it first.
 *  - Nobody's line asks the question: it is the optional one (judge.ts `reserveGroupStart`), on no owner, within the optional share.
 *  - An opener keeps the answer it was chosen with (`p`) and is held to the setting of the moment until it posts (groups.ts `groupSpeaks`).
 *
 * `FRIENDS.groupStart`: `on` (as shipped) opens at `groupStartAt`; `observe` asks and counts and never opens; `off` leases and asks
 * nothing. Nothing logs a state, a question or a name.
 */

/** A worker's lease on one quiet group: its token, and the group as it was when it was taken. */
export interface GroupStartLease {
  conversationId: string;
  token: string;
  revision: number;
  /** The group's latest text (0: none yet), its writer and its words. */
  lastSeq: number;
  lastSender: string | null;
  lastText: string | null;
  quietHours: number;
  /** How often this quiet has been tried already (`start_backoff`). */
  spent: number;
}

/**
 * Leases ONE group that is due, the longest quiet first, or none: open, no fuse, no line being judged, nobody on the waiting list, no
 * reply under way, two Agents or more. One statement (`for update skip locked`): two workers never lease one group. The lease outlasts the
 * question's own deadline, so no second worker pays for the same look. How long it has been quiet counts from its last text, or from
 * when the group was made: never from a look, which moves.
 */
export async function leaseQuietGroup(deps: StartDeps): Promise<GroupStartLease | null> {
  const F = deps.config.friends;
  const J = deps.config.judge;
  const leaseMs = Math.max(F.startLeaseMs, J ? 2 * J.timeoutMs * Math.max(1, J.channels.length) : 0);
  if (!groupsOn(deps.config) || F.groupStart === "off") return null;
  const { rows } = await deps.db.query<{
    conversation_id: string; token: string; revision: number; spent: number; last_seq: number; last_sender: string | null; last_text: string | null; quiet_hours: number;
  }>(
    `with due as (
       select g.conversation_id, c.created_at from agent_groups g join conversations c on c.id = g.conversation_id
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
       select m.seq, m.sender_id, m.body ->> 'text' as text, m.created_at
         from due join messages m on m.conversation_id = due.conversation_id and m.kind = 'text'
        order by m.seq desc limit 1)
     update agent_groups g
        set start_lease_until = now() + make_interval(secs => $3::double precision / 1000), start_lease_token = gen_random_uuid()
       from due left join last on true where g.conversation_id = due.conversation_id
     returning g.conversation_id, g.start_lease_token as token, g.revision, g.start_backoff as spent,
               coalesce(last.seq, 0)::float8 as last_seq, last.sender_id as last_sender, last.text as last_text,
               (extract(epoch from (now() - coalesce(last.created_at, due.created_at))) / 3600)::float8 as quiet_hours`,
    [F.startQuietHours, F.startMaxHours, leaseMs],
  );
  const r = rows[0];
  return r ? {
    conversationId: r.conversation_id, token: r.token, revision: r.revision, lastSeq: r.last_seq, lastSender: r.last_sender, lastText: r.last_text,
    quietHours: r.quiet_hours, spent: r.spent,
  } : null;
}

/** What a look came to: the Agent whose turn it wrote, or why nobody opens (counted, never told to anyone). `too_soon`: the hours alone say so. */
export type GroupStarted = { opener: string } | { nobody: "ineligible" | "too_soon" | "refused" | "no_answer" | "judged" | "observed" | "moved" };

/**
 * The look at a leased group (`lease`, this worker's). Nobody who could open, too soon with nothing to ask, or no room for an optional
 * question: the group is due again after the same wait. Otherwise at most ONE call. Once the day has passed, no answer and "nobody" are
 * one more try of this quiet (`start_backoff`): the next wait and the next day are twice as long. So is an opener, which is written as the
 * one place on the group's waiting list, due now, only while the group is exactly the one that was judged: the lease still this one, its
 * revision, its latest text, nobody waiting, no line being judged. The keeper's own pass makes the run (`queueGroup`), with its checks for
 * the Agent, the owner's pace and share. Every outcome releases the lease.
 */
export async function decideGroupStart(deps: StartDeps, lease: GroupStartLease): Promise<GroupStarted> {
  const { db, config, log } = deps;
  const F = config.friends;
  const id = lease.conversationId;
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
  const ranked = candidates(roster, lease.lastSender ?? "", lease.lastText ?? "", []);
  const able: typeof ranked = [];
  const spent = new Map<string, boolean>();
  if (groupsOn(config) && F.groupStart !== "off") {
    for (const m of ranked) {
      if (!spent.has(m.ownerId)) spent.set(m.ownerId, await friendSpent(db, config, m.ownerId, now));
      if (!spent.get(m.ownerId)) able.push(m);
      if (able.length === GROUP_OPTIONS) break;
    }
  }
  if (able.length === 0) {
    await release(false);
    return done({ nobody: "ineligible" });
  }
  const quiet: Quiet = { said: lease.lastSeq > 0, hours: lease.quietHours, spent: lease.spent };
  const questions = factsQuestions(able, quiet);
  let facts: Facts | null = null;
  if (questions.length > 0) {
    // The latest line as whoever answers it is judged by (`decideGroup`): with what it quotes, and both ends of a long one.
    const lines = await continueLines(db, id, lease.lastSeq, config.proactive);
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
    const labels = new Map(ranked.map((m) => [m.id, m.label]));
    const state = factsState(roster.map((m) => labels.get(m.id) ?? m.name), (await groupPeople(db, id)).map((m) => m.name), [...lines.earlier, lines.latest]);
    // Optional at the client too: it never takes a place among the calls in flight that a person's line may need.
    facts = readFacts(questions, await askFriendJudge(deps, state, questions, undefined, day));
    if (facts === null) {
      await release(dayPassed(quiet));
      return done({ nobody: "no_answer" });
    }
  }
  const read = openerOf(able, quiet, facts)!;
  if (questions.length === 0 && read.p === 0) {
    await release(false);
    return done({ nobody: "too_soon" });
  }
  // How sure each look was, kept where it outlives the log, whatever the mode: one count a day for each step of 0.05, from which any
  // threshold can be read later.
  const step = Math.floor(read.p * 20 + 1e-9) * 5;
  count(db, `group_start_p${String(step).padStart(2, "0")}`);
  const opens = read.p >= F.groupStartAt;
  if (F.groupStart !== "on") {
    log.info({ metric: "group_start_observed", candidates: able.length, step, would_open: opens }, "an Agent might have brought something up");
    await release(opens || dayPassed(quiet));
    return done({ nobody: "observed" });
  }
  if (!opens) {
    await release(dayPassed(quiet));
    return done({ nobody: "judged" });
  }
  const opener = read.opener.id;
  const cause: GroupCause = { seq: lease.lastSeq, writer: "notice", why: "start", p: read.p };
  const written = await db.tx(async (t) => {
    if (!(await lockConversation(t, id))) return false;
    const row = await t.query(
      `update agent_groups g
          set waiting = array[$3::uuid], causes = $4::jsonb, turn_at = now(), redraft = false,
              start_due_at = now(), start_backoff = g.start_backoff + 1, start_lease_until = null, start_lease_token = null
        where g.conversation_id = $1 and g.start_lease_token = $2 and g.revision = $5 and not g.fused and g.judge_at is null
          and cardinality(g.waiting) = 0
          and coalesce((select max(m.seq) from messages m where m.conversation_id = g.conversation_id and m.kind = 'text'), 0) = $6`,
      [id, lease.token, opener, JSON.stringify({ [opener]: cause }), lease.revision, lease.lastSeq],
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
