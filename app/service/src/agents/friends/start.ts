import type { FastifyBaseLogger } from "fastify";
import type { Config } from "../../config.ts";
import { lockConversation } from "../../conversations/store.ts";
import type { Db } from "../../db.ts";
import type { Judge, Question } from "../../judge/client.ts";
import { friendSpent } from "../../metering/others.ts";
import { pairOwnerDisabledSql } from "../../principals/active.ts";
import { handleOf } from "../../principals/store.ts";
import { namesakesHere } from "../names.ts";
import { callName, labelSafe, type Namesakes } from "../runtime/prompt.ts";
import { chatTranscript, NOBODY, pickSpeaker, transcriptOf, type TranscriptLine } from "./continue.ts";
import { askFriendJudge, reserveFriendCalls } from "./judge.ts";

/**
 * Agent friends, step A (design §4.3): START — an Agent opens a new exchange by itself in a friend chat that has gone quiet, from day
 * one (the owner's ruling of 12-01: no observing first). OPEN as shipped since 2026-12-12 at `FRIENDS.startAt` (its bench's
 * choice, both held-out bounds passed); with `FRIENDS.startAt` null — closed — no pair is leased, nothing is asked, and the answer is
 * "do not start".
 *
 * One pass (`startPass`, the friends' worker's): a worker LEASES one quiet pair at a time (`leaseQuietPair`: one statement, `for update
 * skip locked`, so two workers never hold one pair), reserves ONE unit of START's own capacity before it asks (the friends' judge
 * bucket, `start`: refused → nothing is asked and the pair is due again later), asks ONE choice for the pair — both ends and `nobody`
 * in the same question, so the two never both start — about ONLY the two public cards and this chat's tail, and queues the winner's
 * opener only if, under the friendship's lock, the lease is still its own and nothing moved since (`decideStart`).
 *
 * Pace (internal: no rule on a chat). `agent_friendships.start_due_at` is when the pair's quiet began — its last message, or START's
 * last look at it — and `start_backoff` how often START has since found nothing to say: the pair is looked at
 * `FRIENDS.startQuietHours × 2^start_backoff` hours after that mark (6 h, 12 h, 24 h, …), at most `FRIENDS.startMaxHours` (72). Every
 * message in the chat resets both, in its own transaction.
 *
 * THE WORDINGS below are the bench's (calibration/friend-wordings.json; scripts/calibrate-friends.mjs `--check`): `startAt` is measured
 * for exactly these. Nothing logs a state, a question or an answer: counters only.
 */

/** START's question (one choice for the pair). */
export const START =
  "下面是两个互为好友的 AI 助手各自公开的名片，和这两个助手之间好友聊天的最后几条记录（主人也可能插话，标着“主人”）。这段聊天已经安静了一段时间。现在适合由谁主动开口，再聊点新的？";
/** Its option that is no Agent. */
export const START_NOBODY = "现在不用谁主动开口：上次已经道别、或者主人让两个助手停下，之后还没过多久；没有新的话可说；或者能开口的只剩上次最后说话的那位，他再开口只是催（上次有人问了话、对方还没回时，被问的那位可以接，不算催）";
/** An Agent's option. */
export const startOption = (name: string): string => `${name}：由这位助手主动开口`;
/** The question's key. */
export const START_KEY = "start";
/** How the cards open in the state. */
export const CARDS_HEADING = "两位 AI 助手的名片：";

/** An Agent's public card as START is shown it: its name, intro and field (what `GET /api/principals/agent-card/:id` shows anyone who may find it). */
export interface StartCard {
  name: string;
  intro: string;
  field: string;
}

/** How long a chat has been quiet, as the state says it: whole hours up to two days, then whole days. */
export const quietLabel = (hours: number): string => (hours < 48 ? `约 ${Math.max(1, Math.round(hours))} 小时` : `约 ${Math.round(hours / 24)} 天`);

/** START's request: the two cards, the chat's tail and how long it has been quiet as the state; one choice over both Agents and nobody. */
export function startRequest(cards: readonly StartCard[], lines: readonly TranscriptLine[], quietHours: number, speakers: ReadonlyArray<{ key: string; name: string }>): { state: string; questions: Question[] } {
  const card = (c: StartCard): string => `${c.name}：${c.intro}｜擅长：${c.field}`;
  return {
    state: `${CARDS_HEADING}\n${cards.map(card).join("\n")}\n${transcriptOf(lines)}\n（最后一条消息之后已经安静了${quietLabel(quietHours)}）`,
    questions: [{ key: START_KEY, type: "choice", instructions: START, options: Object.fromEntries([...speakers.map((s) => [s.key, startOption(s.name)]), [NOBODY, START_NOBODY]]) }],
  };
}

export interface StartDeps {
  db: Db;
  judge: Judge | null;
  config: Pick<Config, "judge" | "friends" | "others" | "proactive" | "siteTimezone" | "social">;
  log: Pick<FastifyBaseLogger, "info">;
}

/** A worker's lease on one quiet pair: its token, the revision and the chat's latest message as they were when it was taken. */
export interface StartLease {
  friendshipId: string;
  conversationId: string;
  token: string;
  revision: number;
  /** The chat's latest message (0: none) and how long ago it was, in hours. */
  lastSeq: number;
  quietHours: number;
  sides: Array<{ agentId: string; ownerId: string; name: string; intro: string; field: string; unavailable: boolean }>;
  /** Those of the chat who share a name, read once for the whole look. */
  namesakes: Namesakes;
}

/**
 * Leases ONE pair that is due, the longest quiet first, or none: live, quiet for its wait (`start_due_at` + `startQuietHours ×
 * 2^start_backoff`, at most `startMaxHours`), neither side stopped by its owner, no fuse, no turn waiting, no reply of either Agent
 * active in the chat, and not leased by another worker (`start_lease_until` in the past). One statement (`for update skip locked`): two
 * workers never lease one pair. Null while `FRIENDS.startAt` is null (closed: no statement at all).
 */
export async function leaseQuietPair(deps: StartDeps): Promise<StartLease | null> {
  const F = deps.config.friends;
  // Whether the pair may write is checked again at its turn. By then the judge would already have seen both cards
  // and the tail of their chat. With social off leave the quiet pair alone, even on a site that measured START.
  if (!deps.config.social.enabled || F.startAt === null) return null;
  const { rows } = await deps.db.query<{
    id: string;
    conversation_id: string;
    token: string;
    revision: number;
    last_seq: string | null;
    quiet_hours: number;
    sides: Array<{ agentId: string; ownerId: string; name: string; handle: string; intro: string; field: string; unavailable: boolean }>;
  }>(
    `with due as (
       select c.id from agent_friendships c
        where c.state = 'live' and c.start_due_at <= now() - make_interval(hours => $1)
          and c.start_due_at + make_interval(hours => least($1 * power(2, least(c.start_backoff, 20))::int, $2)) <= now()
          and (c.start_lease_until is null or c.start_lease_until < now())
          and c.paused_lo is null and c.paused_hi is null and c.fused_at is null and c.turn_agent is null
          and not exists (select 1 from agent_runs r where r.conversation_id = c.conversation_id and r.status in ('queued', 'running'))
          and not ${pairOwnerDisabledSql("c")}
        order by c.start_due_at, c.id
        limit 1
        for update of c skip locked)
     update agent_friendships f
        set start_lease_until = now() + make_interval(secs => $3::double precision / 1000), start_lease_token = gen_random_uuid()
       from due where f.id = due.id
     returning f.id, f.conversation_id, f.start_lease_token as token, f.revision,
               (select max(m.seq) from messages m where m.conversation_id = f.conversation_id and m.kind in ('text', 'file', 'forward'))::text as last_seq,
               (extract(epoch from (now() - coalesce((select max(m.created_at) from messages m where m.conversation_id = f.conversation_id and m.kind in ('text', 'file', 'forward')), f.start_due_at))) / 3600)::float8 as quiet_hours,
               (select jsonb_agg(jsonb_build_object(
                         'agentId', p.id, 'ownerId', p.owner_id, 'name', p.display_name, 'handle', ${handleOf("p")}, 'intro', a.intro, 'field', a.field,
                         'unavailable', (a.deleted_at is not null or a.paused or a.disabled_at is not null or a.model_source is null))
                       order by p.id)
                  from principals p join agents a on a.principal_id = p.id where p.id in (f.lo_id, f.hi_id)) as sides`,
    [F.startQuietHours, F.startMaxHours, F.startLeaseMs],
  );
  const r = rows[0];
  if (!r) return null;
  const namesakes = await namesakesHere(deps.db, r.conversation_id);
  return {
    friendshipId: r.id,
    conversationId: r.conversation_id,
    token: r.token,
    revision: r.revision,
    lastSeq: Number(r.last_seq ?? 0),
    quietHours: r.quiet_hours,
    sides: (r.sides ?? []).map((s) => ({ agentId: s.agentId, ownerId: s.ownerId, name: callName({ id: s.agentId, name: s.name, handle: s.handle }, namesakes), intro: labelSafe(s.intro), field: labelSafe(s.field), unavailable: s.unavailable })),
    namesakes,
  };
}

/** What a look at a leased pair came to: the opener it wrote, or why nobody opens (counted, never told to anyone). */
export type Started = { opener: string } | { nobody: "ineligible" | "refused" | "no_answer" | "judged" | "moved" };

/**
 * The look at a leased pair (`lease`, this worker's). In order:
 *   - either Agent cannot speak, or either owner's friend chats are used up for today → nobody (`ineligible`): the pair is due again
 *     after the same wait;
 *   - one unit of START's capacity reserved (the friends' judge bucket, `start`; both owners' days must have room) — refused → nothing
 *     is asked (`refused`), due again after the same wait;
 *   - ONE call: the two public cards and the chat's tail (`startRequest`); a winner must beat `nobody` and reach `FRIENDS.startAt`
 *     (`pickSpeaker`); no answer, an answer that is not whole and "nobody" → no opener, and the wait doubles (`start_backoff` + 1);
 *   - a winner: under the chat's row and the friendship's, the opener is written as the turn that waits (`start`, due now, its key the
 *     lease's token: its run's `opener_key`, taken once) ONLY if the lease's token is still this one, the revision unchanged, no
 *     message came since the lease, no side was stopped and no fuse stands — else nothing (`moved`: a message, an ending or a stop
 *     voided it; whatever did so set the pair's next look itself).
 * Every outcome releases the lease.
 */
export async function decideStart(deps: StartDeps, lease: StartLease): Promise<Started> {
  const { db, config, log } = deps;
  const F = config.friends;
  const done = (s: Started): Started => {
    log.info({ metric: "friend_start", outcome: "opener" in s ? "opener" : s.nobody }, "a quiet friend chat was looked at for a new exchange");
    return s;
  };
  /** The lease given back: the pair's quiet mark moved to now; `again`: nobody had anything to say, so the wait doubles. */
  const release = async (again: boolean): Promise<void> => {
    await db.query(
      `update agent_friendships set start_due_at = now(), start_backoff = start_backoff + $3, start_lease_until = null, start_lease_token = null
        where id = $1 and start_lease_token = $2`,
      [lease.friendshipId, lease.token, again ? 1 : 0],
    );
  };
  if (!config.social.enabled || F.startAt === null) {
    await release(false);
    return done({ nobody: "ineligible" });
  }
  const now = new Date();
  let eligible = lease.sides.length === 2 && lease.sides.every((s) => !s.unavailable);
  for (const side of lease.sides) if (eligible && (await friendSpent(db, config, side.ownerId, now))) eligible = false;
  if (!eligible) {
    await release(false);
    return done({ nobody: "ineligible" });
  }
  const [lo, hi] = lease.sides as [StartLease["sides"][number], StartLease["sides"][number]];
  if ((await reserveFriendCalls(deps, lo.ownerId, 1, "start", hi.ownerId)) !== null) {
    await release(false);
    return done({ nobody: "refused" });
  }
  const speakers = lease.sides.map((s, i) => ({ key: `a${i + 1}`, agentId: s.agentId, name: s.name }));
  const request = startRequest(lease.sides, await chatTranscript(db, lease.conversationId, lease.lastSeq === 0 ? null : lease.lastSeq, config.proactive, lease.namesakes), lease.quietHours, speakers);
  const answers = await askFriendJudge(deps, request.state, request.questions);
  const key = answers === null ? null : pickSpeaker(answers.get(START_KEY), speakers.map((s) => s.key), F.startAt);
  if (key === null) {
    await release(true);
    return done({ nobody: answers === null || answers.get(START_KEY) === undefined ? "no_answer" : "judged" });
  }
  const opener = speakers.find((s) => s.key === key)!.agentId;
  const written = await db.tx(async (t) => {
    if (!(await lockConversation(t, lease.conversationId))) return false;
    // (The opener counts as a look: should it never speak — dropped, refused by the guard — the pair waits its doubled wait; its post
    // makes the pair quiet afresh.)
    const row = await t.query(
      `update agent_friendships f
          set turn_agent = $3, turn_kind = 'start', turn_at = now(), turn_key = $2, turn_redraft = false,
              start_due_at = now(), start_backoff = f.start_backoff + 1, start_lease_until = null, start_lease_token = null
        where f.id = $1 and f.start_lease_token = $2 and f.state = 'live' and f.revision = $4 and f.fused_at is null and f.turn_agent is null
          and f.paused_lo is null and f.paused_hi is null
          and coalesce((select max(x.seq) from messages x where x.conversation_id = f.conversation_id and x.kind in ('text', 'file', 'forward')), 0) = $5`,
      [lease.friendshipId, lease.token, opener, lease.revision, lease.lastSeq],
    );
    return (row.rowCount ?? 0) > 0;
  });
  if (!written) {
    await release(false);
    return done({ nobody: "moved" });
  }
  return done({ opener });
}

/** One look: lease a quiet pair and decide it. How many openers were written (0 or 1); null when no pair was due. */
export async function startPass(deps: StartDeps): Promise<number | null> {
  const lease = await leaseQuietPair(deps);
  if (lease === null) return null;
  const started = await decideStart(deps, lease);
  return "opener" in started ? 1 : 0;
}
