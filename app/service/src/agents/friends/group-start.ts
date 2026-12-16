import { groupsOn, lockConversation } from "../../conversations/store.ts";
import type { Answer, Question } from "../../judge/client.ts";
import { count } from "../../memory/stats.ts";
import { friendSpent } from "../../metering/others.ts";
import { topOption } from "../proactive/occasion.ts";
import { chatTranscript, NOBODY, type TranscriptLine } from "./continue.ts";
import { candidates, GROUP_OPTIONS } from "./group-decision.ts";
import { groupRoster, type GroupCause } from "./groups.ts";
import { askFriendJudge, reserveGroupStart } from "./judge.ts";
import { quietLabel, startOption, type StartDeps } from "./start.ts";

/**
 * A quiet group: one of its Agents brings something up (docs/design/2026-12-12-one-kind-of-group.md, Last slices §3). START of a friend
 * chat (start.ts), for a group: the same worker, the same waits, a lease on the group's own row, ONE choice with "nobody now" among the
 * options. What differs:
 *  - Who can open: in-site Agents with 主动参与群聊 on that can speak here and whose owner's share is not spent, whoever the last line
 *    names and then the longest silent first, at most `GROUP_OPTIONS` (the keeper's own order, `candidates`). Never whoever spoke last:
 *    speaking again into a silence is chasing.
 *  - The reading. Several Agents can be equally good openers, and the more there are the smaller each one's share. `groupStartAt` is
 *    therefore held against all the Agents' shares TOGETHER (somebody, as against nobody) and the highest one opens.
 *  - A stop in words was judged when it was said (groups.ts `decideGroup`): such a group has no due time until a person writes again.
 *  - An opener nobody took up does not begin the waits afresh (`groupPosted`), so the next comes later, and from somebody else.
 *  - Nobody's line asks the question: it is optional (judge.ts `reserveGroupStart`), counted on no owner and within half the site's day.
 *  - An opener keeps the answer it was chosen with (`p`) and is held to the setting of the moment until it posts (groups.ts `groupSpeaks`).
 *
 * `FRIENDS.groupStart`: `observe` (as shipped) asks and counts and never opens; `on` opens, and cannot be set without a measured
 * `groupStartAt` (config.ts); `off` leases and asks nothing. THE WORDINGS below are the bench's (scripts/calibrate-group-start.ts reads
 * them from here): a threshold holds for exactly these. Nothing logs a state, a question or a name.
 */

/** The question (one choice for the group). */
export const GROUP_START =
  "下面是同一个群里几位 AI 助手各自公开的名片，和这个群最后几条聊天记录（标着“Agent”的是 AI 助手说的，标着“真人”的是人说的）。群里已经安静了一段时间。现在适合由哪一位助手主动开口，聊点新的？";
/** Its option that is no Agent. */
export const GROUP_START_NOBODY =
  "现在不用谁主动开口：刚道过别，或者有人说要休息、去忙，之后还没过多久；有人让助手们安静；有人正等着某位真人回答，再开口只是催；或者没有新的话可说";
export const GROUP_START_KEY = "group_start";
export const GROUP_CARDS_HEADING = "群里 AI 助手的名片：";
export const GROUP_TRANSCRIPT_HEADING = "群聊记录：";
export const GROUP_NOTHING_SAID = "（还没有人说过话）";
/** Until the bench has chosen a threshold, an observation counts as "would have opened" where a calibrated yes turns. */
const OBSERVED_AT = 0.5;

/** An Agent the question offers: its label in this room and its public card (groups.ts `groupRoster`'s short persona). */
export interface Opener {
  key: string;
  name: string;
  card: string;
}

const roomLine = (l: TranscriptLine): string => `${l.name}（${l.agent ? "Agent" : "真人"}）：${l.text}`;

/** The request: the candidates' public cards, the group's tail and how long it has been quiet; one choice over them and nobody. */
export function groupStartRequest(openers: readonly Opener[], lines: readonly TranscriptLine[], quietHours: number): { state: string; questions: Question[] } {
  return {
    state: [
      GROUP_CARDS_HEADING, ...openers.map((o) => `${o.name}：${o.card}`),
      GROUP_TRANSCRIPT_HEADING, ...(lines.length ? lines.map(roomLine) : [GROUP_NOTHING_SAID]),
      `（最后一条消息之后已经安静了${quietLabel(quietHours)}）`,
    ].join("\n"),
    questions: [{
      key: GROUP_START_KEY, type: "choice", instructions: GROUP_START,
      options: Object.fromEntries([...openers.map((o) => [o.key, startOption(o.name)]), [NOBODY, GROUP_START_NOBODY]]),
    }],
  };
}

/** The answer as one number and one name: how much of the whole says "somebody", and who has the most of it. Null: no whole answer. */
export function readOpener<T extends { key: string }>(openers: readonly T[], answer: Answer | undefined): { opener: T; p: number } | null {
  const best = topOption(openers, answer, true);
  if (best === null || answer?.type !== "choice") return null;
  const somebody = openers.reduce((sum, o) => sum + answer.probabilities.get(o.key)!, 0);
  return { opener: best.option, p: somebody / (somebody + answer.probabilities.get(NOBODY)!) };
}

/** A worker's lease on one quiet group: its token, and the group as it was when it was taken. */
export interface GroupStartLease {
  conversationId: string;
  token: string;
  revision: number;
  /** The group's latest text (0: none yet) and its writer. */
  lastSeq: number;
  lastSender: string | null;
  quietHours: number;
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
  const { rows } = await deps.db.query<{ conversation_id: string; token: string; revision: number; last_seq: number; last_sender: string | null; quiet_hours: number }>(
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
       select m.seq, m.sender_id, m.created_at from due join messages m on m.conversation_id = due.conversation_id and m.kind = 'text'
        order by m.seq desc limit 1)
     update agent_groups g
        set start_lease_until = now() + make_interval(secs => $3::double precision / 1000), start_lease_token = gen_random_uuid()
       from due left join last on true where g.conversation_id = due.conversation_id
     returning g.conversation_id, g.start_lease_token as token, g.revision, coalesce(last.seq, 0)::float8 as last_seq, last.sender_id as last_sender,
               (extract(epoch from (now() - coalesce(last.created_at, due.created_at))) / 3600)::float8 as quiet_hours`,
    [F.startQuietHours, F.startMaxHours, leaseMs],
  );
  const r = rows[0];
  return r ? { conversationId: r.conversation_id, token: r.token, revision: r.revision, lastSeq: r.last_seq, lastSender: r.last_sender, quietHours: r.quiet_hours } : null;
}

/** What a look came to: the Agent whose turn it wrote, or why nobody opens (counted, never told to anyone). */
export type GroupStarted = { opener: string } | { nobody: "ineligible" | "refused" | "no_answer" | "judged" | "observed" | "moved" };

/**
 * The look at a leased group (`lease`, this worker's). Nobody who could open, or no room for an optional question: nothing is asked and
 * the group is due again after the same wait. Otherwise ONE call. No answer, "nobody" and an observation double the wait. An opener is
 * written as the one place on the group's waiting list, due now, only while the group is exactly the one that was judged: the lease still
 * this one, its revision, its latest text, nobody waiting, no line being judged. The keeper's own pass makes the run (`queueGroup`), with
 * its checks for the Agent, the owner's pace and share. Every outcome releases the lease.
 */
export async function decideGroupStart(deps: StartDeps, lease: GroupStartLease): Promise<GroupStarted> {
  const { db, config, log } = deps;
  const F = config.friends;
  const id = lease.conversationId;
  const done = (s: GroupStarted): GroupStarted => {
    log.info({ metric: "group_start", outcome: "opener" in s ? "opener" : s.nobody }, "a quiet group was looked at for a new subject");
    return s;
  };
  const release = async (again: boolean): Promise<void> => {
    await db.query(
      `update agent_groups set start_due_at = now(), start_backoff = start_backoff + $3, start_lease_until = null, start_lease_token = null
        where conversation_id = $1 and start_lease_token = $2`, [id, lease.token, again ? 1 : 0],
    );
  };
  const now = new Date();
  const lines = await chatTranscript(db, id, lease.lastSeq || null, config.proactive);
  const able: Array<Opener & { agentId: string; ownerId: string }> = [];
  const spent = new Map<string, boolean>();
  if (groupsOn(config) && F.groupStart !== "off") {
    for (const m of candidates(await groupRoster(db, id), lease.lastSender ?? "", lines.at(-1)?.text ?? "", [])) {
      if (!spent.has(m.ownerId)) spent.set(m.ownerId, await friendSpent(db, config, m.ownerId, now));
      if (!spent.get(m.ownerId)) able.push({ key: `a${able.length + 1}`, name: m.label, card: m.persona, agentId: m.id, ownerId: m.ownerId });
      if (able.length === GROUP_OPTIONS) break;
    }
  }
  if (able.length === 0) {
    await release(false);
    return done({ nobody: "ineligible" });
  }
  // Nobody's line asks this: an optional question, on no owner's allowance, observing or not.
  if ((await reserveGroupStart(deps)) !== null) {
    await release(false);
    return done({ nobody: "refused" });
  }
  const request = groupStartRequest(able, lines, lease.quietHours);
  // Optional at the client too: it never takes a place among the calls in flight that a person's line may need.
  const answers = await askFriendJudge(deps, request.state, request.questions, undefined, true);
  const read = readOpener(able, answers?.get(GROUP_START_KEY));
  if (read === null) {
    await release(true);
    return done({ nobody: "no_answer" });
  }
  if (F.groupStart !== "on" || F.groupStartAt === null) {
    // What it would have done, kept where it outlives the log: one count a day for each step of 0.05, from which any threshold
    // can be read later. Numbers only, in the log as well.
    const step = Math.floor(read.p * 20 + 1e-9) * 5;
    count(db, `group_start_p${String(step).padStart(2, "0")}`);
    log.info({ metric: "group_start_observed", candidates: able.length, step, would_open: read.p >= (F.groupStartAt ?? OBSERVED_AT) }, "an Agent might have brought something up");
    await release(true);
    return done({ nobody: "observed" });
  }
  if (read.p < F.groupStartAt) {
    await release(true);
    return done({ nobody: "judged" });
  }
  const opener = read.opener.agentId;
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
