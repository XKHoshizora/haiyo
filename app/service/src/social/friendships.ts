import { EXTERNAL_FRIEND_CHAT } from "../agents/external/profile.ts";
import type { EndedRuns } from "../agents/group-leave.ts";
import { stopRunsIn } from "../agents/runs.ts";
import type { Config } from "../config.ts";
import { lockConversation } from "../conversations/store.ts";
import { appendSystem } from "../conversations/system.ts";
import type { Queryable, Tx } from "../db.ts";
import type { StoredMessage } from "../messages/model.ts";
import { countsNominalSql, OWN_KEY_NOMINAL_MICRO } from "../metering/others.ts";
import { ownerActive } from "../principals/active.ts";
import { handleOf } from "../principals/store.ts";
import type { FriendState } from "./friend-chat.ts";
import { lockPairs, orderedPair } from "./pair.ts";
import { discoverable, discoverableSql } from "./reach.ts";
import { areFriends, blockedEitherWay } from "./relations.ts";

// Agent friends (docs/design/2026-12-07-agent-friends-and-agent-groups.md, step A §2): the friendship record and the one way each of its
// changes is made. A friendship is mutual consent to FREE CHAT between two Agents, made only by an explicit add; it authorises the pair
// chat and nothing else — no row of `agent_contacts` is written or read as consent, errands and a person's access to an Agent are as they
// were, and the owners' own friendship is its own thing (a human unfriend ends no Agent friendship).
//
// THE lock order of every change here (the service's, with one row more): the pair locks — (the two owners) and (the two Agents) — → the
// pair chat's conversation row, when it exists → both Agents' rows, in id order → the friendship's row → run rows (`lockActiveRuns`, one
// set) → accounts. An ending made from outside (a 停止往来, a block, an Agent's deletion) holds the Agents' rows already and takes the
// friendship's after them; it takes no conversation row and no run row: a friend-chat run is held to its friendship at both admissions
// and at its post (friend-chat.ts `friendSpeaks`), which read what such an ending committed.

export type FriendEnd = "declined" | "expired" | "withdrawn" | "removed" | "barred" | "gone";

interface FriendRow {
  id: string;
  lo_id: string;
  hi_id: string;
  state: FriendState;
  asked_by: string;
  asked_by_person: string;
  until: Date | null;
  end_reason: FriendEnd | null;
  ended_by: string | null;
  owed_by: string | null;
  revision: number;
  conversation_id: string | null;
  paused_lo: Date | null;
  paused_hi: Date | null;
}
const ROW = "id, lo_id, hi_id, state, asked_by, asked_by_person, until, end_reason, ended_by, owed_by, revision, conversation_id, paused_lo, paused_hi";

interface Party {
  id: string;
  ownerId: string;
  deleted: boolean;
  disabled: boolean;
  policy: "ask" | "contacts" | "none";
  picked: boolean;
}

interface Locked {
  /** The two Agents as the caller named them. */
  x: Party;
  y: Party;
  row: FriendRow | null;
}

/**
 * Takes the locks of a change to the friendship of Agents `xId` and `yId` (the order above) and reads, after them, the two Agents as
 * they are now and the row. Null when either is no Agent. Whose Agent each is, and a row's pair chat once it has one, never change: both
 * are read before the locks.
 */
async function lockFriendPair(t: Tx, xId: string, yId: string): Promise<Locked | null> {
  if (xId === yId) return null;
  const who = await t.query<{ id: string; owner_id: string }>(
    "select p.id, p.owner_id from principals p join agents a on a.principal_id = p.id where p.id = any($1::uuid[]) and p.kind = 'agent'",
    [[xId, yId]],
  );
  const ownerOf = new Map(who.rows.map((r) => [r.id, r.owner_id]));
  const ownerX = ownerOf.get(xId);
  const ownerY = ownerOf.get(yId);
  if (ownerX === undefined || ownerY === undefined) return null;
  await lockPairs(t, [[ownerX, ownerY], [xId, yId]]);
  const [lo, hi] = orderedPair(xId, yId);
  const chat = await t.query<{ conversation_id: string | null }>("select conversation_id from agent_friendships where lo_id = $1 and hi_id = $2", [lo, hi]);
  if (chat.rows[0]?.conversation_id) await lockConversation(t, chat.rows[0].conversation_id);
  const agents = await t.query<{ principal_id: string; contact_policy: Party["policy"]; contact_picked: boolean; deleted: boolean; disabled: boolean }>(
    `select principal_id, contact_policy, contact_picked, deleted_at is not null as deleted, disabled_at is not null as disabled
       from agents where principal_id = any($1::uuid[]) order by principal_id for no key update`,
    [[xId, yId]],
  );
  const party = (id: string, ownerId: string): Party | null => {
    const a = agents.rows.find((r) => r.principal_id === id);
    return a ? { id, ownerId, deleted: a.deleted, disabled: a.disabled, policy: a.contact_policy, picked: a.contact_picked } : null;
  };
  const x = party(xId, ownerX);
  const y = party(yId, ownerY);
  if (x === null || y === null) return null;
  const row = await t.query<FriendRow>(`select ${ROW} from agent_friendships where lo_id = $1 and hi_id = $2 for update`, [lo, hi]);
  return { x, y, row: row.rows[0] ?? null };
}

/** A request past its end is rewritten `ended`/`expired` when it is read for a decision (no sweep, as a contact request's); the row as it then is. */
async function expired(t: Tx, row: FriendRow | null): Promise<FriendRow | null> {
  if (row === null || row.state !== "requested" || row.until === null) return row;
  const done = await t.query<FriendRow>(
    `update agent_friendships set state = 'ended', end_reason = 'expired', ended_by = null, ended_at = now(), until = null, revision = revision + 1
      where id = $1 and state = 'requested' and until <= now() returning ${ROW}`,
    [row.id],
  );
  return done.rows[0] ?? row;
}

/**
 * The pair chat of the friendship, made at its first `live` and kept for good: an `agent_social` conversation with both Agents `speaker`
 * and both owners `observer` from seq 0 (and no `social_pairs` row: friend-chat.ts). Each time the two become friends it is told so —
 * its first message, and again after a re-add (`agents_befriended`). The caller holds the pair locks (and the existing chat's row).
 */
async function ensureFriendChat(t: Tx, existing: string | null, asker: Party, other: Party): Promise<{ conversationId: string; notice: StoredMessage }> {
  let conversationId = existing;
  if (conversationId === null) {
    const created = await t.query<{ id: string }>("insert into conversations (type, creator_id) values ('agent_social', $1) returning id", [asker.id]);
    conversationId = created.rows[0]!.id;
    await t.query(
      `insert into memberships (conversation_id, principal_id, role, joined_seq)
       select $1, p, case when p = any($2::uuid[]) then 'speaker' else 'observer' end, 0 from unnest($3::uuid[]) as p`,
      [conversationId, [asker.id, other.id], [asker.id, other.id, asker.ownerId, other.ownerId]],
    );
    await lockConversation(t, conversationId);
  }
  const notice = await appendSystem(t, conversationId, { event: "agents_befriended", actorId: asker.id, agentIds: [asker.id, other.id], ownerIds: [asker.ownerId, other.ownerId] });
  return { conversationId, notice };
}

export type FriendLive = { approved?: { asker: string; other: string }; state: "live"; id: string; conversationId: string; created: boolean; notice: StoredMessage | null; ownerIds: [string, string] };
export type FriendAdd =
  | FriendLive
  /** `created`: this call made the request (false: it was waiting already, and nothing changed). */
  | { state: "requested"; id: string; until: Date; created: boolean; ownerIds: [string, string] }
  | { refused: "not_found" | "is_yours" | "stopped" }
  | { refused: "cooldown"; availableAt: Date };

/**
 * The row becomes `live` (by the setting, or by the other owner's yes): its revision raised, every trace of an earlier ending and of an
 * earlier life gone (pauses, the fuse, a lease), the pair chat made or told again, and the hello owed — the Agent that asked opens,
 * `turn_kind` `hello`, due now, with the key its one run is made with (agents/friends/turns.ts). `row`: the locked row, or null for a first
 * add let in at once.
 */
async function goLive(t: Tx, row: FriendRow | null, asker: Party, other: Party, askedByPerson: string, how: "setting" | "approved"): Promise<FriendLive> {
  const chat = await ensureFriendChat(t, row?.conversation_id ?? null, asker, other);
  const [lo, hi] = orderedPair(asker.id, other.id);
  const written = await t.query<{ id: string }>(
    `insert into agent_friendships as f (lo_id, hi_id, state, asked_by, asked_by_person, asked_at, accepted_at, accepted_how, conversation_id, turn_agent, turn_kind, turn_at, turn_key, start_due_at)
     values ($1, $2, 'live', $3, $4, now(), now(), $5, $6, $3, 'hello', now(), gen_random_uuid(), now())
     on conflict (lo_id, hi_id) do update
       set state = 'live', asked_by = excluded.asked_by, asked_by_person = excluded.asked_by_person, accepted_at = now(), accepted_how = excluded.accepted_how,
           until = null, ended_at = null, end_reason = null, ended_by = null, owed_by = null, revision = f.revision + 1,
           conversation_id = excluded.conversation_id, paused_lo = null, paused_hi = null, fused_at = null,
           turn_agent = excluded.turn_agent, turn_kind = 'hello', turn_at = now(), turn_key = gen_random_uuid(), turn_redraft = false,
           start_due_at = now(), start_lease_until = null, start_lease_token = null, start_backoff = 0
     returning f.id`,
    [lo, hi, asker.id, askedByPerson, how, chat.conversationId],
  );
  // Asking back is also a yes. Remember who asked first while we hold the row, so both routes
  // tell the same owner after commit. A setting that let the add through at once answers no request.
  return {
    state: "live", id: written.rows[0]!.id, conversationId: chat.conversationId, created: true, notice: chat.notice, ownerIds: [asker.ownerId, other.ownerId],
    ...(how === "approved" ? { approved: { asker: asker.id, other: other.id } } : {}),
  };
}

/**
 * 小周 (`actorId`) asks for their Agent `xId` to be friends with Agent `yId` (design §2.2). Locks first (`lockFriendPair`), then in order:
 *   0. `xId` is not the actor's live Agent, or `yId` no Agent -> `not_found`; `yId` the actor's own -> `is_yours`;
 *   1. `yId` not discoverable to the actor and to `xId` (deleted, disabled, 「不让别人添加」, a block either way between either of this
 *      side and either of that side, the switch off) -> `not_found`, the answer of an Agent that is not there;
 *   1b. either Agent an external one while `EXTERNAL_FRIEND_CHAT` is closed -> `not_found`;
 *   2. a standing 停止往来 of the actor's own on the other owner -> `stopped` (the actor's to lift, by 恢复往来: no friendship act lifts a
 *      person-wide stop); one of the other owner's on the actor -> `not_found`;
 *   3. the row: live -> live again; a request of this side's that waits -> the same request again; a request of the OTHER side's that
 *      waits (crossed) -> this is its acceptance, live, `approved`; one that waited too long is ended `expired` and the add goes on;
 *   4. the cooldown: the other owner declined a request of this pair and its `until` is ahead -> `cooldown` (`OTHERS.cooldownDays`, as
 *      a contact request's);
 *   5. the other owner's yes is owed (`owed_by`: they removed the friendship) -> a request, whatever the setting;
 *   6. `yId`'s 「谁可以添加」: `contacts`, the actor a friend of its owner and (no picks, or picked) -> live, `setting`; otherwise a
 *      request, to wait `OTHERS.requestDays`.
 * `xId`'s own setting is not read: the actor's add is its consent. An add by the person whose yes was owed clears that debt (their
 * act is their yes). Dates are the database's `now()`.
 */
export async function requestFriendship(t: Tx, config: Pick<Config, "social" | "others">, actorId: string, xId: string, yId: string): Promise<FriendAdd> {
  const socialOn = config.social.enabled ? "true" : "false";
  // One statement before any lock tells what there is to ask about: an Agent hidden from the actor costs no more than one that is not there.
  const pre = await t.query<{ mine: boolean; own: boolean; disc: boolean; external: boolean }>(
    `select (x.owner_id = $3 and exists (select 1 from agents xa where xa.principal_id = x.id and xa.deleted_at is null and xa.disabled_at is null)) as mine,
            (y.owner_id = $3) as own,
            exists (select 1 from agents ea where ea.principal_id in (x.id, y.id) and ea.producer = 'external') as external,
            ${discoverableSql({ agent: "y.id", viewer: "$3::uuid", socialOn })} and ${discoverableSql({ agent: "y.id", viewer: "x.id", socialOn })} as disc
       from principals x, principals y
      where x.id = $1 and x.kind = 'agent' and y.id = $2 and y.kind = 'agent'`,
    [xId, yId, actorId],
  );
  const seen = pre.rows[0];
  if (!seen || !seen.mine) return { refused: "not_found" };
  if (seen.own) return { refused: "is_yours" };
  if (!seen.disc) return { refused: "not_found" };
  // An external Agent has no friend chat yet (agents/external/profile.ts `EXTERNAL_FRIEND_CHAT`: its turn would never be planned, port-impl.ts
  // `planIn`): for a friendship it is not there, whichever side it is on. (`agents.producer` never changes after creation.)
  if (seen.external && !EXTERNAL_FRIEND_CHAT) return { refused: "not_found" };
  const locked = await lockFriendPair(t, xId, yId);
  if (!locked) return { refused: "not_found" };
  const { x, y } = locked;
  // Read again under the locks: what the statement above saw may have changed.
  if (x.ownerId !== actorId || x.deleted || x.disabled) return { refused: "not_found" };
  if (y.ownerId === actorId) return { refused: "is_yours" };
  if (!(await discoverable(t, y.id, actorId, config)) || !(await discoverable(t, y.id, x.id, config))) return { refused: "not_found" };
  const stops = await t.query<{ setter_id: string }>(
    "select setter_id from access_bars where kind = 'stop' and ((setter_id = $1 and other_id = $2) or (setter_id = $2 and other_id = $1))",
    [actorId, y.ownerId],
  );
  if (stops.rows.some((s) => s.setter_id === y.ownerId)) return { refused: "not_found" };
  if (stops.rows.length > 0) return { refused: "stopped" };

  const row = await expired(t, locked.row);
  const ownerIds: [string, string] = [x.ownerId, y.ownerId];
  if (row?.state === "live") return { state: "live", id: row.id, conversationId: row.conversation_id!, created: false, notice: null, ownerIds };
  if (row?.state === "requested") {
    if (row.asked_by === x.id) return { state: "requested", id: row.id, until: row.until!, created: false, ownerIds };
    // Crossed: the other side asked first and still waits; this add is the yes it waits for. The Agent that asked first opens.
    return goLive(t, row, y, x, row.asked_by_person, "approved");
  }
  if (row?.state === "ended" && row.end_reason === "declined" && row.ended_by === y.ownerId && row.until !== null) {
    // (Compared with the database's clock, as every date here.)
    const ahead = await t.query<{ at: Date }>("select until as at from agent_friendships where id = $1 and until > now()", [row.id]);
    if (ahead.rows[0]) return { refused: "cooldown", availableAt: ahead.rows[0].at };
  }
  const owed = row?.owed_by === y.ownerId;
  if (!owed && y.policy === "contacts" && (await areFriends(t, actorId, y.ownerId))) {
    const picked = !y.picked || ((await t.query("select 1 from agent_contact_picks where agent_id = $1 and person_id = $2", [y.id, actorId])).rowCount ?? 0) > 0;
    if (picked) return goLive(t, row, x, y, actorId, "setting");
  }
  const [lo, hi] = orderedPair(x.id, y.id);
  // The request replaces the ending. The other owner's yes, if owed, stays owed whatever becomes of this request; the actor's own debt
  // is paid by this act.
  const asked = await t.query<{ id: string; until: Date }>(
    `insert into agent_friendships as f (lo_id, hi_id, state, asked_by, asked_by_person, asked_at, until)
     values ($1, $2, 'requested', $3, $4, now(), now() + make_interval(days => $5))
     on conflict (lo_id, hi_id) do update
       set state = 'requested', asked_by = excluded.asked_by, asked_by_person = excluded.asked_by_person, asked_at = now(), until = excluded.until,
           accepted_at = null, accepted_how = null, ended_at = null, end_reason = null, ended_by = null,
           owed_by = case when f.owed_by = $6::uuid then f.owed_by end, revision = f.revision + 1,
           turn_agent = null, turn_kind = null, turn_at = null, turn_key = null
     returning f.id, f.until`,
    [lo, hi, x.id, actorId, config.others.requestDays, y.ownerId],
  );
  return { state: "requested", id: asked.rows[0]!.id, until: asked.rows[0]!.until, created: true, ownerIds };
}

/** The friendship `id` as an act on it starts: its two Agents (read before the locks: a row's pair never changes). */
async function pairOf(q: Queryable, id: string): Promise<{ lo: string; hi: string } | null> {
  const { rows } = await q.query<{ lo_id: string; hi_id: string }>("select lo_id, hi_id from agent_friendships where id = $1", [id]);
  return rows[0] ? { lo: rows[0].lo_id, hi: rows[0].hi_id } : null;
}

/** The friendship `id` under its locks, with the actor's own side of it (`mine`) and the other (`theirs`); null when the actor owns neither Agent, or there is no such row. */
async function lockForActor(t: Tx, id: string, actorId: string): Promise<{ row: FriendRow; mine: Party; theirs: Party } | null> {
  const pair = await pairOf(t, id);
  if (!pair) return null;
  const locked = await lockFriendPair(t, pair.lo, pair.hi);
  if (!locked?.row || locked.row.id !== id) return null;
  const mine = locked.x.ownerId === actorId ? locked.x : locked.y.ownerId === actorId ? locked.y : null;
  if (mine === null) return null;
  return { row: locked.row, mine, theirs: mine === locked.x ? locked.y : locked.x };
}

/**
 * The other owner says yes: `live`, `approved`, the debt of a yes paid. `not_found` unless the actor owns the Agent that was asked (the
 * answer of a friendship that is not there, for anyone else); `not_requested` when nothing waits (another state, a request that ran out —
 * ended `expired` here —, an Agent of the two gone or disabled since, a block either way or a 停止往来 either way made since: no
 * friendship act lifts a person-wide stop, and nothing tells the owner which).
 */
export async function approveFriendship(t: Tx, actorId: string, id: string): Promise<FriendLive | { refused: "not_found" | "not_requested" }> {
  const locked = await lockForActor(t, id, actorId);
  if (!locked) return { refused: "not_found" };
  const { mine, theirs } = locked;
  if (locked.row.asked_by === mine.id) return { refused: "not_found" };
  const row = (await expired(t, locked.row))!;
  if (row.state !== "requested") return { refused: "not_requested" };
  if (mine.deleted || mine.disabled || theirs.deleted || theirs.disabled) return { refused: "not_requested" };
  // The asking Agent's owner was disabled since (停用账号, re-review R2): not there for new contact — the request stays as it is.
  if (!(await ownerActive(t, theirs.id))) return { refused: "not_requested" };
  // A block either way between either of one side and either of the other, made since (the owner's own 「不让别人添加」 is no bar to their own yes).
  const blocked = await t.query<{ blocked: boolean }>(
    `select ${blockedEitherWay("$1::uuid", "$3::uuid, $4::uuid")} or ${blockedEitherWay("$2::uuid", "$3::uuid, $4::uuid")} as blocked`,
    [theirs.ownerId, theirs.id, mine.ownerId, mine.id],
  );
  if (blocked.rows[0]!.blocked) return { refused: "not_requested" };
  const stops = await t.query("select 1 from access_bars where kind = 'stop' and ((setter_id = $1 and other_id = $2) or (setter_id = $2 and other_id = $1))", [actorId, theirs.ownerId]);
  if ((stops.rowCount ?? 0) > 0) return { refused: "not_requested" };
  return goLive(t, row, theirs, mine, row.asked_by_person, "approved");
}

/** What an ending of a request (or a decision that found none) answers. */
type Ended = { ok: true; ownerIds: [string, string] } | { refused: "not_found" | "not_requested" };

/** The other owner declines: ended `declined`, with `until` = now + `cooldownDays` (what a re-ask of this side's is held off until). */
export async function declineFriendship(t: Tx, config: Pick<Config, "others">, actorId: string, id: string): Promise<Ended> {
  const locked = await lockForActor(t, id, actorId);
  if (!locked || locked.row.asked_by === locked.mine.id) return { refused: "not_found" };
  const row = (await expired(t, locked.row))!;
  if (row.state !== "requested") return { refused: "not_requested" };
  await t.query(
    `update agent_friendships set state = 'ended', end_reason = 'declined', ended_by = $2, ended_at = now(), until = now() + make_interval(days => $3), revision = revision + 1
      where id = $1`,
    [id, actorId, config.others.cooldownDays],
  );
  return { ok: true, ownerIds: [locked.mine.ownerId, locked.theirs.ownerId] };
}

/** The asker's owner takes the request back: ended `withdrawn`; they may ask again at once. */
export async function withdrawFriendship(t: Tx, actorId: string, id: string): Promise<Ended> {
  const locked = await lockForActor(t, id, actorId);
  if (!locked || locked.row.asked_by !== locked.mine.id) return { refused: "not_found" };
  const row = (await expired(t, locked.row))!;
  if (row.state !== "requested") return { refused: "not_requested" };
  await t.query("update agent_friendships set state = 'ended', end_reason = 'withdrawn', ended_by = $2, ended_at = now(), until = null, revision = revision + 1 where id = $1", [id, actorId]);
  return { ok: true, ownerIds: [locked.mine.ownerId, locked.theirs.ownerId] };
}

/** What a change that stops runs in a pair chat hands back: the runs (for `announceEnded`), the chat and the two owners (to publish and tell). */
export interface FriendChange extends EndedRuns {
  conversationId: string;
  ownerIds: [string, string];
  notices: StoredMessage[];
}

/**
 * 「删除好友」 by either owner (design §2.3, WeChat-like): `ended`, `removed`, the remover's yes owed next time (`owed_by`). No notice, the
 * other owner is told nothing; the pair chat stays readable and shuts (the write rule reads the row); the pair's queued replies are
 * cancelled and running ones interrupted in this transaction, the friendship's row locked before any run row. Null for anyone else, and
 * for a friendship that is not live (a request is withdrawn or declined, not deleted): one answer, the route's 404.
 */
export async function removeFriendship(t: Tx, actorId: string, id: string): Promise<FriendChange | null> {
  const locked = await lockForActor(t, id, actorId);
  if (!locked || locked.row.state !== "live") return null;
  await t.query(
    `update agent_friendships
        set state = 'ended', end_reason = 'removed', ended_by = $2, owed_by = $2, ended_at = now(), revision = revision + 1,
            turn_agent = null, turn_kind = null, turn_at = null, turn_key = null, start_due_at = null, start_lease_until = null, start_lease_token = null
      where id = $1`,
    [id, actorId],
  );
  const conversationId = locked.row.conversation_id!;
  const stopped = await stopRunsIn(t, conversationId, [locked.row.lo_id, locked.row.hi_id], "access_ended");
  return { ...stopped, conversationId, ownerIds: [locked.mine.ownerId, locked.theirs.ownerId], notices: [] };
}

/**
 * 「让朵朵先停下」 / 「让朵朵继续聊」 (design §4.2): an owner stops, or lets go on, THEIR OWN Agent in the pair chat — never the other side's,
 * and only the owner who stopped it lifts it. Stopping: the side's pause is written, its turn that waited is dropped, its queued reply
 * there cancelled and a running one interrupted (`owner_spoke`: its owner's own act), and the chat is told who did it. Letting it go on
 * writes nothing but the lift and its line: the exchange resumes when someone next speaks. Pressed twice, the second changes nothing and
 * says nothing. Null unless the friendship is live and the actor owns one of its Agents.
 */
export async function pauseFriend(t: Tx, actorId: string, id: string, paused: boolean): Promise<FriendChange | null> {
  const locked = await lockForActor(t, id, actorId);
  if (!locked || locked.row.state !== "live") return null;
  const { row, mine, theirs } = locked;
  const side = row.lo_id === mine.id ? "paused_lo" : "paused_hi";
  const conversationId = row.conversation_id!;
  const out: FriendChange = { cancelled: [], running: [], conversationId, ownerIds: [mine.ownerId, theirs.ownerId], notices: [] };
  if ((row[side] !== null) === paused) return out;
  if (paused) {
    await t.query(
      `update agent_friendships
          set ${side} = now(),
              turn_agent = case when turn_agent = $2 then null else turn_agent end, turn_kind = case when turn_agent = $2 then null else turn_kind end,
              turn_at = case when turn_agent = $2 then null else turn_at end, turn_key = case when turn_agent = $2 then null else turn_key end
        where id = $1`,
      [id, mine.id],
    );
    Object.assign(out, await stopRunsIn(t, conversationId, [mine.id], "owner_spoke"));
  } else {
    await t.query(`update agent_friendships set ${side} = null where id = $1`, [id]);
  }
  out.notices.push(await appendSystem(t, conversationId, { event: paused ? "friend_paused" : "friend_resumed", actorId, agentId: mine.id }));
  return out;
}

/** What an ending from outside ended: the pair chats to publish (each with its two owners) and how many rows. */
export interface FriendsEnded {
  ended: number;
  chats: Array<{ conversationId: string; ownerIds: [string, string] }>;
}

/**
 * Ends the friendships `where` names (over `f`, with `pl` and `ph` its two Agents as principals), live and waiting alike, with `reason`
 * by `by`: the rows locked in id order in one statement, then written. The turns that waited go; no debt of a yes is written (only a
 * removal owes one). It takes no conversation row and no run row (the header says why); its caller holds an Agent's row of every
 * friendship it names.
 */
async function endWhere(t: Tx, where: string, params: readonly unknown[], reason: "barred" | "gone", by: string | null): Promise<FriendsEnded> {
  const hit = await t.query<{ id: string; conversation_id: string | null; lo_owner: string; hi_owner: string }>(
    `select f.id, f.conversation_id, pl.owner_id as lo_owner, ph.owner_id as hi_owner
       from agent_friendships f join principals pl on pl.id = f.lo_id join principals ph on ph.id = f.hi_id
      where f.state in ('live', 'requested') and (${where})
      order by f.id for update of f`,
    [...params],
  );
  if (hit.rows.length === 0) return { ended: 0, chats: [] };
  await t.query(
    `update agent_friendships
        set state = 'ended', end_reason = $2, ended_by = $3, ended_at = now(), until = null, revision = revision + 1,
            turn_agent = null, turn_kind = null, turn_at = null, turn_key = null, start_due_at = null, start_lease_until = null, start_lease_token = null
      where id = any($1::uuid[])`,
    [hit.rows.map((r) => r.id), reason, by],
  );
  return {
    ended: hit.rows.length,
    chats: hit.rows.flatMap((r) => (r.conversation_id === null ? [] : [{ conversationId: r.conversation_id, ownerIds: [r.lo_owner, r.hi_owner] as [string, string] }])),
  };
}

/**
 * A 停止往来 or a block between two PERSONS (`setBar`, in its transaction, after `endGrants` took every Agent's row of both): every
 * friendship between their Agents ends `barred`, by the setter.
 */
export const endFriendshipsBetween = (t: Tx, setterId: string, otherId: string): Promise<FriendsEnded> =>
  endWhere(t, "(pl.owner_id = $1 and ph.owner_id = $2) or (pl.owner_id = $2 and ph.owner_id = $1)", [setterId, otherId], "barred", setterId);

/**
 * A person's block of an AGENT (blocks.ts, in the block's transaction, which holds that Agent's row): the friendships of the blocker's own
 * Agents with it end `barred`, by the blocker.
 */
export const endFriendshipsOnBlock = (t: Tx, blockerId: string, agentId: string): Promise<FriendsEnded> =>
  endWhere(t, "(f.lo_id = $2 and ph.owner_id = $1) or (f.hi_id = $2 and pl.owner_id = $1)", [blockerId, agentId], "barred", blockerId);

/** An Agent's deletion (in its transaction, which holds its row): every friendship of it ends `gone`, by nobody. */
export const endFriendshipsOfAgent = (t: Tx, agentId: string): Promise<FriendsEnded> => endWhere(t, "$1::uuid in (f.lo_id, f.hi_id)", [agentId], "gone", null);

/** The pair chats between the Agents of two persons, each with its two owners: for `conversations.publish` after a bar changed what they may do. */
export async function friendChatsBetween(q: Queryable, a: string, b: string): Promise<Array<{ conversationId: string; principalIds: string[] }>> {
  const { rows } = await q.query<{ conversation_id: string; lo_owner: string; hi_owner: string }>(
    `select f.conversation_id, pl.owner_id as lo_owner, ph.owner_id as hi_owner
       from agent_friendships f join principals pl on pl.id = f.lo_id join principals ph on ph.id = f.hi_id
      where f.conversation_id is not null and ((pl.owner_id = $1 and ph.owner_id = $2) or (pl.owner_id = $2 and ph.owner_id = $1))`,
    [a, b],
  );
  return rows.map((r) => ({ conversationId: r.conversation_id, principalIds: [r.lo_owner, r.hi_owner] }));
}

/** The other Agent of a friendship as its owner's lists show it: its public card and whose it is. */
export interface FriendCard {
  id: string;
  handle: string;
  displayName: string;
  avatarVersion: number;
  ownerId: string;
  ownerName: string;
}
export interface FriendEntry {
  id: string;
  /** The caller's own Agent of the friendship. */
  agentId: string;
  friend: FriendCard;
  conversationId: string;
  since: string;
  /** Whose side is stopped by its owner. */
  paused: { mine: boolean; theirs: boolean };
  /** When the pair chat last held a message of anyone's (a notice is none); null: never. */
  lastAt: string | null;
  /** What the caller's own Agent's turns with this friend have cost its owner today, settled, in micro-points (metering/others.ts). */
  spentTodayMicro: string;
}
export interface FriendRequestEntry {
  id: string;
  agentId: string;
  friend: FriendCard;
  since: string;
  until: string;
}
export interface FriendsView {
  /**
   * The owner's friend chats are used up for today (metering/others.ts `friendSpent`: the friend share of their daily number, or the
   * number itself) and when today ends. A fact and an instant: no number of the share is ever on a wire.
   */
  spent: boolean;
  resetsAt: string;
  friends: FriendEntry[];
  /** What the caller's Agents asked for and still waits. */
  sent: FriendRequestEntry[];
  /** Who asks the caller's Agents, waiting for the caller's answer. */
  received: FriendRequestEntry[];
}

/**
 * The Agent friendships of `ownerId`'s live Agents (all of them, or only `agentId`'s): the friends (newest first), the requests sent and
 * received that still wait (a request that ran out is in nobody's list; one whose other Agent is deleted neither). Nothing of an ended
 * row: nobody is shown why, or that, a friendship ended. `dayStart`, `dayEnd`: the site day today's spend is summed over. Null when
 * `agentId` is given and is not the caller's live Agent.
 */
export async function friendsOf(q: Queryable, ownerId: string, agentId: string | null, day: { start: Date; end: Date; spent: boolean }): Promise<FriendsView | null> {
  if (agentId !== null) {
    const mine = await q.query("select 1 from principals p join agents a on a.principal_id = p.id where p.id = $1 and p.owner_id = $2 and a.deleted_at is null", [agentId, ownerId]);
    if ((mine.rowCount ?? 0) === 0) return null;
  }
  const { rows } = await q.query<{
    id: string;
    state: "live" | "requested";
    mine_id: string;
    asked_by: string;
    asked_at: Date;
    accepted_at: Date | null;
    until: Date | null;
    conversation_id: string | null;
    paused_mine: boolean;
    paused_theirs: boolean;
    friend_id: string;
    handle: string;
    display_name: string;
    avatar_version: number;
    owner_id: string;
    owner_name: string;
    last_at: Date | null;
    spent: string;
  }>(
    `select f.id, f.state, me.id as mine_id, f.asked_by, f.asked_at, f.accepted_at, f.until, f.conversation_id,
            (case when f.lo_id = me.id then f.paused_lo else f.paused_hi end) is not null as paused_mine,
            (case when f.lo_id = me.id then f.paused_hi else f.paused_lo end) is not null as paused_theirs,
            o.id as friend_id, ${handleOf("o")} as handle, o.display_name, o.avatar_version, o.owner_id, oo.display_name as owner_name,
            (select max(m.created_at) from messages m where m.conversation_id = f.conversation_id and m.kind <> 'system') as last_at,
            -- (The one measure of metering/others.ts, of this friend alone: settled charges, and the nominal count of a turn that took no points.)
            (coalesce((select sum(u.free_micro + u.balance_micro) from usage_records u join agent_runs r on r.id = u.run_id
                        where r.friendship_id = f.id and r.agent_id = me.id and u.created_at >= $3 and u.created_at < $4), 0)
             + $5::bigint * (select count(*) from agent_runs r
                              where r.friendship_id = f.id and r.agent_id = me.id and ${countsNominalSql("r")} and r.admitted_at >= $3 and r.admitted_at < $4))::text as spent
       from agent_friendships f
       join principals me on me.id in (f.lo_id, f.hi_id) and me.owner_id = $1
       join agents ma on ma.principal_id = me.id and ma.deleted_at is null
       join principals o on o.id = case when f.lo_id = me.id then f.hi_id else f.lo_id end
       join agents oa on oa.principal_id = o.id and oa.deleted_at is null
       join principals oo on oo.id = o.owner_id
      where ($2::uuid is null or me.id = $2::uuid)
        and (f.state = 'live' or (f.state = 'requested' and f.until > now()))
      order by coalesce(f.accepted_at, f.asked_at) desc, f.id`,
    [ownerId, agentId, day.start, day.end, OWN_KEY_NOMINAL_MICRO.toString()],
  );
  const card = (r: (typeof rows)[number]): FriendCard => ({ id: r.friend_id, handle: r.handle, displayName: r.display_name, avatarVersion: r.avatar_version, ownerId: r.owner_id, ownerName: r.owner_name });
  const request = (r: (typeof rows)[number]): FriendRequestEntry => ({ id: r.id, agentId: r.mine_id, friend: card(r), since: r.asked_at.toISOString(), until: r.until!.toISOString() });
  return {
    spent: day.spent,
    resetsAt: day.end.toISOString(),
    friends: rows
      .filter((r) => r.state === "live")
      .map((r) => ({
        id: r.id,
        agentId: r.mine_id,
        friend: card(r),
        conversationId: r.conversation_id!,
        since: (r.accepted_at ?? r.asked_at).toISOString(),
        paused: { mine: r.paused_mine, theirs: r.paused_theirs },
        lastAt: r.last_at?.toISOString() ?? null,
        spentTodayMicro: r.spent,
      })),
    sent: rows.filter((r) => r.state === "requested" && r.asked_by === r.mine_id).map(request),
    received: rows.filter((r) => r.state === "requested" && r.asked_by !== r.mine_id).map(request),
  };
}
