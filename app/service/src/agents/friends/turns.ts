import { lockAccount } from "../../accounts/store.ts";
import type { Config } from "../../config.ts";
import { VISIBLE_JOIN } from "../../conversations/store.ts";
import type { Queryable, Tx } from "../../db.ts";
import { forwardedNames, forwardForModel, forwardRead, stampIn, type ForwardRead } from "../../messages/forwarded.ts";
import { attachmentsOf, notAcknowledgement, postingRun, type AttachmentRef, type Mention, type MessageBody } from "../../messages/model.ts";
import { FRIEND_TURN_SQL, friendSpent } from "../../metering/others.ts";
import { pairOwnerDisabledSql } from "../../principals/active.ts";
import { handleOf } from "../../principals/store.ts";
import { friendSpeaks, type FriendRefusal } from "../../social/friend-chat.ts";
import { loadQuotes, ownFilesSql, refusedThere } from "../context.ts";
import { overLaneLimit, RUN_COLUMNS, toWireRun, type Announced, type RunLimits, type RunRow } from "../runs.ts";
import { lockAgent } from "../store.ts";
import { timedOf, type Timed } from "../timers/words.ts";
import type { RunRefs } from "../tools/refs.ts";

// Agent friends, step A (design §3.1, §4): the turns of a friend chat. Nothing makes an Agent speak there but a turn written on the
// friendship's row — the hello of a new friendship (`hello`), the speaker CONTINUE chose after a message (`turn`), the opener START chose
// in a quiet chat (`start`) — which the friends' worker turns into a run here, when its owner is free.

export type TurnKind = "hello" | "start" | "turn";

/** What `queueTurn` did with the turn that waited on a friendship. */
export type Queued =
  /** Its run is queued (to announce after commit). */
  | { queued: Announced }
  /** It waits on: its owner is busy for now (another friend-chat run of theirs, a visitor's reply to claim, their replies a minute). */
  | { waits: "friend_run" | "visitor" | "pace" | "active" }
  /** It is dropped — the exchange rests there: nothing is said, nobody is told. */
  | { dropped: FriendRefusal | "agent" | "taken" }
  /** It is dropped because its owner's friend chats are used up for today (metering/others.ts `friendSpent`): after commit the two lines of agents/friends/spent.ts are told. */
  | { spent: { ownerId: string; agentId: string; conversationId: string } }
  /** Nothing was due (another worker took it, or it is not due yet). */
  | null;

/**
 * The turn that waits on friendship `friendshipId`, when it is due at `now` (null: the database's clock, which wrote `turn_at` — never
 * this process's, which may run behind it), becomes a queued run — or waits on, or is dropped. In one
 * transaction, in the lock order of every change of a friendship (social/friendships.ts): the pair chat's row → the speaker's `agents`
 * row (`lockAgent`) → the friendship's row → the run rows it reads → the owner's account, last.
 *
 * Spent (the turn is cleared; the owner and the chat are told once a day): the owner's friend chats are used up for today.
 *
 * Dropped (the turn is cleared and the exchange rests; a later message, or START, begins another): the friendship is no longer live at
 * the row's revision, the speaker's side is stopped by its owner, the far fuse stands, the chat cannot be written in
 * (friend-chat.ts `friendSpeaks`); the speaker is deleted, paused or has no model; an owner of the two is disabled by an operator; or — an opener — its key was used already
 * (`agent_runs.opener_key` is unique: a retry or a second worker makes no second one).
 *
 * Waits (nothing is written; the next pass asks again): the speaker still has a reply active in the chat (the redraft of a line the
 * guard refused is written while the refused run is ending: it is queued once that run has ended); ONE friend-chat run of an owner is
 * active at a time, across all their Agents
 * and friends, and none is queued while a reply somebody else asked of that owner's Agents (lane `others`) waits to be claimed — so a
 * friend chat holds at most one of the owner's `AGENT_MAX_CONCURRENT_OTHERS_RUNS` places and a visitor is never queued behind one — nor
 * while the owner's replies for others in the last minute have reached the friend share of `AGENT_OTHERS_RUNS_PER_MINUTE` (the same
 * share of the minute that the friend share is of the day: the rest is the visitors').
 *
 * The run: lane `proactive`, no caller, always — never `own`, whoever wrote last (design §3.1) — answering no call (`call_seqs` empty,
 * no origin), carrying its friendship and the revision it was made for, and for an opener its kind and key.
 */
export async function queueTurn(t: Tx, config: RunLimits & Pick<Config, "friends" | "social" | "others">, friendshipId: string, now: Date | null = null): Promise<Queued> {
  const found = await t.query<{ conversation_id: string | null; turn_agent: string | null }>("select conversation_id, turn_agent from agent_friendships where id = $1", [friendshipId]);
  const seen = found.rows[0];
  if (!seen?.conversation_id || !seen.turn_agent) return null;
  const conversationId = seen.conversation_id;
  const agent = await lockAgent(t, seen.turn_agent, conversationId);
  // CONTINUE may have chosen a speaker before the owner recalled the line, while no run existed to stop.
  const row = await t.query<{ revision: number; turn_agent: string | null; turn_kind: TurnKind | null; turn_key: string | null; turn_redraft: boolean; seq: string; rests: boolean; recalled: boolean | null }>(
    `select f.revision, f.turn_agent, f.turn_kind, f.turn_key, f.turn_redraft, (select c.seq from conversations c where c.id = f.conversation_id)::text as seq,
            f.turn_kind = 'turn' and (select m.body -> 'recalled' = 'true'::jsonb from messages m
              where m.conversation_id = f.conversation_id and m.kind in ('text', 'file', 'forward') order by m.seq desc limit 1) as recalled,
            ${pairOwnerDisabledSql("f")} as rests
       from agent_friendships f where f.id = $1 and f.turn_agent = $2 and f.turn_at <= coalesce($3::timestamptz, now()) for update of f`,
    [friendshipId, agent.id, now],
  );
  const turn = row.rows[0];
  if (!turn || turn.turn_kind === null) return null;
  const drop = async (why: Extract<Queued, { dropped: unknown }>["dropped"]): Promise<Queued> => {
    await t.query("update agent_friendships set turn_agent = null, turn_kind = null, turn_at = null, turn_key = null where id = $1", [friendshipId]);
    return { dropped: why };
  };
  if (turn.recalled) return drop("ended");
  // (An owner of the two disabled by an operator, 停用账号: the pair rests — neither side's turn is made.)
  if (agent.deleted || agent.paused || agent.model === null || turn.rests) return drop("agent");
  const refused = await friendSpeaks(t, config, { conversationId, agentId: agent.id, friendshipId, revision: turn.revision });
  if (refused !== null) return drop(refused);
  const active = await t.query("select 1 from agent_runs where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running') limit 1", [agent.id, conversationId]);
  if ((active.rowCount ?? 0) > 0) return { waits: "active" };
  // The owner's account, last (the lock order): what is read under it is what every other friend-chat turn of this owner sees.
  const room = await friendRoom(t, config, agent.ownerId);
  if (room === "spent") {
    await t.query("update agent_friendships set turn_agent = null, turn_kind = null, turn_at = null, turn_key = null where id = $1", [friendshipId]);
    return { spent: { ownerId: agent.ownerId, agentId: agent.id, conversationId } };
  }
  if (room) return { waits: room };
  const opener = turn.turn_kind === "turn" ? null : turn.turn_kind;
  const made = await t.query<RunRow>(
    `insert into agent_runs as r (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane, asker_ids, call_seqs,
                                  friendship_id, friendship_revision, opener, opener_key, friend_redraft)
     values ('reply', $1, $2, $3, 'queued', $4, 'agent', null, 'proactive', null, '{}'::bigint[], $5, $6, $7, $8, $9)
     on conflict (opener_key) where opener_key is not null do nothing
     returning ${RUN_COLUMNS}`,
    [conversationId, agent.id, agent.ownerId, turn.seq, friendshipId, turn.revision, opener, opener === null ? null : turn.turn_key, turn.turn_redraft ? true : null],
  );
  if (!made.rows[0]) return drop("taken");
  await t.query("update agent_friendships set turn_agent = null, turn_kind = null, turn_at = null, turn_key = null where id = $1", [friendshipId]);
  return { queued: { ownerId: agent.ownerId, conversationId, run: toWireRun(made.rows[0]) } };
}

/** The same place for a pair and a group. After the conversation, Agent and friendship or group, take the owner's account
 * last. It stays locked through the insert, so two workers cannot each see the other's place as free. The settled share is
 * read here as admission reads it again (metering/others.ts `friendSpent`). */
export async function friendRoom(t: Tx, config: RunLimits & Pick<Config, "friends">, ownerId: string, own = false): Promise<"spent" | "friend_run" | "visitor" | "pace" | null> {
  await lockAccount(t, ownerId);
  const busy = await t.query<{ friend: boolean; visitor: boolean }>(
    `select exists (select 1 from agent_runs r where r.owner_id = $1 and ${FRIEND_TURN_SQL} and r.status in ('queued', 'running')) as friend,
            exists (select 1 from agent_runs r where r.owner_id = $1 and r.purpose = 'reply' and r.lane = 'others' and r.status = 'queued') as visitor`,
    [ownerId],
  );
  if (!own && await friendSpent(t, config, ownerId, new Date())) return "spent";
  if (busy.rows[0]!.friend) return "friend_run";
  if (busy.rows[0]!.visitor) return "visitor";
  if (own) return await overLaneLimit(t, ownerId, "own", config, { waiting: false }) ? "pace" : null;
  const minute = { ...config, agentOthersRunsPerMinute: Math.max(1, Math.floor(config.agentOthersRunsPerMinute * config.friends.share)) };
  return await overLaneLimit(t, ownerId, "proactive", minute, { waiting: false }) ? "pace" : null;
}

/** The friendships whose turn is due at `now` (null: the database's clock), the longest waiting first (no lock: each is decided again under its own, `queueTurn`). */
export async function dueTurns(q: Queryable, now: Date | null, limit: number): Promise<string[]> {
  const { rows } = await q.query<{ id: string }>(
    "select id from agent_friendships where turn_agent is not null and turn_at <= coalesce($1::timestamptz, now()) and state = 'live' order by turn_at, id limit $2",
    [now, limit],
  );
  return rows.map((r) => r.id);
}

/** A message of a friend chat as a turn is shown it. */
export interface ChatLine {
  seq: number;
  at: Date;
  senderId: string;
  unkept?: unknown;
  /** In a group, of a line of this Agent's own that a timer made: the fact it was made from. */
  timed: Timed | null;
  /** The writer's kind never changes with a later departure, or with who fits on the turn's short roster. */
  agent: boolean;
  name: string;
  handle: string;
  /** Its words. In a friend chat a message with files adds what was sent, by name alone (a turn there is given no file: it has no tool to read one). */
  text: string;
  /** It passes on somebody else's words, and `text` is those, marked as that: nothing its writer said. Null for every other line. */
  forward: ForwardRead | null;
  quote: string | null;
  /** `words` with what it quotes before them, the quoted files numbered with `refs` (agents/context.ts `loadQuotes`). */
  withQuote(words: string, refs: RunRefs | null): string;
  /** In a group, its files, and the ids of those that are its own (only they get a number); none in a friend chat. */
  files: readonly AttachmentRef[];
  own: ReadonlySet<string>;
  /** The names of all the files it may show, a quoted message's too. */
  fileNames: readonly string[];
  /** Whom its text means (`messages.mentions`), at their places in `text`: what it says of itself comes first there. */
  mentions: Mention[] | null;
}

/**
 * The newest `limit` messages of friend chat or group `conversationId` that Agent `agentId` can see (THE visibility rule) and that still have
 * their words (none recalled or removed: as in every other conversation, it is not shown a blank line for them), oldest first: what a
 * turn is given of the chat's history, and nothing else of anything (design §3.1: this pair's history alone — no note, no summary, no
 * other conversation). Notices are not messages; an owner's file is shown as its caption and its names. Nothing at or before seq `after`
 * either (0: nothing bounds it): a group turn a person's line caused reads what that person can see (port-impl.ts `friendPlan`). The lines it
 * answers (`answered`) are among them however old they are.
 *
 * `group`: a group's lines carry their files themselves, and leave out, as an ordinary group's do, what the vendor of `route` will not take
 * from this Agent here (agents/context.ts `refusedThere`; never a line it answers: it is asked to). `timeZone`: the turn's clock, on which
 * the lines of a forwarded record are timed.
 */
export async function chatLines(
  q: Queryable, conversationId: string, agentId: string, limit: number, answered: readonly number[] = [], after = 0, group?: { route: string }, timeZone = "UTC",
): Promise<ChatLine[]> {
  type Row = { seq: string; at: Date; sender_id: string; agent: boolean; name: string; handle: string; body: MessageBody; mentions: Mention[] | null; own_files?: string[] | null; timed?: unknown };
  const visible = `select m.seq::text as seq, m.created_at as at, m.sender_id, p.kind = 'agent' as agent,
                          p.display_name as name, ${handleOf("p")} as handle, m.body, m.mentions${group ? `,
                          case when m.kind in ('file', 'forward') then ${ownFilesSql("m")} end as own_files,
                          case when ${notAcknowledgement("m")} then r.timed end as timed` : ""}
                     from messages m ${VISIBLE_JOIN} join principals p on p.id = m.sender_id${group ? `
                     left join agent_runs r on m.sender_id = $1 and ${postingRun("m", "r")}` : ""}
                    where m.conversation_id = $2 and m.kind in ('text', 'file', 'forward') and m.removed_at is null and m.seq > $4::bigint${group ? `
                      and (m.seq = any($5::bigint[]) or not m.seq <@ ${refusedThere("$6")})` : ""}`;
  const more = group ? [[...answered], group.route] : [];
  const { rows } = await q.query<Row>(`${visible} order by m.seq desc limit $3`, [agentId, conversationId, limit, after, ...more]);
  // Another speaker may have started a long exchange before this Agent's place came up. Give each line it
  // answers one of the limit's places, still under this stay's visibility rule. Look them up
  // only when needed so the ordinary read can still walk the newest messages and stop at the cap.
  const missing = rows.length === limit ? answered.filter((seq) => seq < Number(rows.at(-1)?.seq)) : [];
  if (missing.length) {
    const { rows: found } = await q.query<Row>(`${visible} and m.seq = any($3::bigint[]) order by m.seq desc`, [agentId, conversationId, missing, after, ...more]);
    for (const _ of found) rows.splice(rows.findLastIndex((r) => !answered.includes(Number(r.seq))), 1);
    rows.push(...found);
  }
  const { quoteFor, quotedFiles, withQuote } = await loadQuotes(q, { conversationId, agentId, ...(group ? { route: group.route, ownFiles: true as const } : {}) }, rows.map(r => r.body.replyToSeq), after);
  const voices = await forwardedNames(q, rows.map((r) => r.body));
  return rows.reverse().map((r) => {
    const files = attachmentsOf(r.body);
    const names = files.map((a) => a.name);
    const replyTo = r.body.replyToSeq ?? null;
    const forward = forwardForModel(r.body, { by: r.sender_id, reader: agentId, named: false, names: voices, stamp: stampIn(timeZone) });
    const said = forward !== null ? forwardRead(forward) : typeof r.body.text === "string" ? r.body.text : "";
    const sent = group || files.length === 0 ? "" : `（发了文件：${names.join("、")}）`;
    return { seq: Number(r.seq), at: r.at, senderId: r.sender_id, timed: timedOf(r.timed ?? null), ...(r.sender_id === agentId && r.body.unkept ? { unkept: r.body.unkept } : {}), agent: r.agent, name: r.name, handle: r.handle,
      withQuote: (words, refs) => withQuote(words, replyTo, refs), files: group ? files : [], own: new Set(r.own_files ?? []),
      fileNames: [...names, ...(replyTo === null ? [] : quotedFiles.get(replyTo) ?? []).map((a) => a.name)],
      mentions: r.mentions, quote: quoteFor(replyTo), forward, text: said === "" ? sent : sent === "" ? said : `${said}\n${sent}` };
  });
}

/** What a turn's system text says of the friend: its public card (name, intro, field) and whose Agent it is. */
export interface FriendFacts {
  id: string;
  name: string;
  handle: string;
  intro: string;
  field: string;
  ownerId: string;
  ownerName: string;
  ownerHandle: string;
}

/** The public card of Agent `friendId` and its owner's name, as they are now. */
export async function friendFacts(q: Queryable, friendId: string): Promise<FriendFacts | null> {
  const { rows } = await q.query<{ id: string; name: string; handle: string; intro: string; field: string; owner_id: string; owner_name: string; owner_handle: string }>(
    `select p.id, p.display_name as name, ${handleOf("p")} as handle, a.intro, a.field, p.owner_id, o.display_name as owner_name, ${handleOf("o")} as owner_handle
       from principals p join agents a on a.principal_id = p.id join principals o on o.id = p.owner_id
      where p.id = $1`,
    [friendId],
  );
  const r = rows[0];
  return r ? { id: r.id, name: r.name, handle: r.handle, intro: r.intro, field: r.field, ownerId: r.owner_id, ownerName: r.owner_name, ownerHandle: r.owner_handle } : null;
}

/**
 * The guard refused a line of a friend chat's turn (guard.ts; design §3.2): nothing of it is posted. A first draft's refusal writes the
 * ONE redraft — the same turn again for the same Agent (an opener stays an opener, with a key of its own), marked `turn_redraft`, due
 * now; it is queued once the refused run has ended (`queueTurn`: waits while that run is active). Returns `redraft`. A redraft's refusal
 * writes nothing here: the turn ends and the exchange rests (`tell`: the caller tells the speaker's owner, alone). So does the first
 * refusal of a line nobody could check (`unchecked`): a new draft would meet the same end and be paid for again. `gone`: the friendship
 * is no longer the run's (ended, another revision, the side stopped), or the run was interrupted (its owner spoke): nothing is written
 * and nobody is told.
 * In the lock order: the chat's row → the Agent's → the friendship's.
 */
export async function lineWithheld(
  t: Tx,
  config: Pick<Config, "social">,
  run: { id: string; agentId: string; conversationId: string },
  friend: { friendshipId: string; revision: number },
  unchecked = false,
): Promise<"redraft" | "tell" | "gone"> {
  await lockAgent(t, run.agentId, run.conversationId);
  const row = await t.query<{ revision: number }>("select revision from agent_friendships where id = $1 for update", [friend.friendshipId]);
  if (!row.rows[0]) return "gone";
  if ((await friendSpeaks(t, config, { conversationId: run.conversationId, agentId: run.agentId, friendshipId: friend.friendshipId, revision: friend.revision })) !== null) return "gone";
  const mine = await t.query<{ opener: "hello" | "start" | null; friend_redraft: boolean | null; status: string; interrupted: string | null }>(
    "select opener, friend_redraft, status, interrupted from agent_runs where id = $1 and agent_id = $2",
    [run.id, run.agentId],
  );
  if (!mine.rows[0]) return "gone";
  // The run was stopped meanwhile — its owner wrote in the chat or stopped it, the friendship was removed (each marks it under the
  // friendship's row, held here): the interruption stands, no redraft brings the turn back (review #9).
  if (mine.rows[0].status !== "running" || mine.rows[0].interrupted !== null) return "gone";
  if (mine.rows[0].friend_redraft === true || unchecked) return "tell";
  await t.query(
    `update agent_friendships
        set turn_agent = $2, turn_kind = $3, turn_at = now(), turn_key = gen_random_uuid(), turn_redraft = true
      where id = $1`,
    [friend.friendshipId, run.agentId, mine.rows[0].opener ?? "turn"],
  );
  return "redraft";
}
