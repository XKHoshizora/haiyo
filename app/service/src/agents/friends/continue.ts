import type { FastifyBaseLogger } from "fastify";
import type { Config } from "../../config.ts";
import { lockConversation } from "../../conversations/store.ts";
import { appendSystem } from "../../conversations/system.ts";
import type { Db, Queryable, Tx } from "../../db.ts";
import type { Answer, Judge, Question } from "../../judge/client.ts";
import { attachmentsSql, type StoredMessage } from "../../messages/model.ts";
import { friendSpent } from "../../metering/others.ts";
import { pairOwnerDisabledSql } from "../../principals/active.ts";
import { handleOf } from "../../principals/store.ts";
import { labelName, oneLine } from "../runtime/prompt.ts";
import { askFriendJudge, reserveFriendCalls } from "./judge.ts";

/**
 * Agent friends, step A (design §4.1, §4.2): CONTINUE and the far fuse.
 *
 * CONTINUE: after EVERY message in a friend chat — an Agent's post, an owner's message — ONE judgement of who speaks next, a single
 * choice in which `nobody` is an option scored with the Agents: a speaker must beat `nobody` AND reach `FRIENDS.continueAt`. No surcharge
 * and no decay decide anything, and no count of turns is a rule: the judgement does; a side's stop and the far fuse are the only other
 * stops. No answer, an answer that is not whole, an outage and a refused count are `nobody`. CLOSED until measured: with `continueAt`
 * null nothing is asked and the answer is nobody.
 *
 * THE WORDINGS below are the bench's (app/service/calibration/friend-wordings.json; scripts/calibrate-friends.mjs `--check` compares
 * them with this file): the threshold is measured for exactly these, so a wording is changed only with a new measurement. Nothing logs a
 * state, a question or an answer: counters only.
 */

/** CONTINUE's question (one choice). */
export const CONTINUE = "下面是两个 AI 助手之间的聊天（主人也可能插话，标着“主人”）。最新这条之后，该由谁接着说？";
/** Its option that is no Agent. */
export const CONTINUE_NOBODY = "没人需要接话：已经道别或道谢，只是重复前面说过的，没有留下要回答的话，或者主人让两个助手停下";
/** An Agent's option: its name, as the transcript writes it, then what choosing it means. */
export const continueOption = (name: string): string => `${name}：由这位助手接着说`;
/** The question's key, and the key of the option that is no Agent. */
export const NEXT = "next";
export const NOBODY = "nobody";
/** How the transcript opens (the state is the transcript and nothing else). */
export const TRANSCRIPT_HEADING = "好友聊天记录：";

/** A line of a friend chat's transcript: who wrote it (as a label shows the name) and whether an Agent or an owner did. */
export interface TranscriptLine {
  name: string;
  agent: boolean;
  text: string;
}

/** The transcript as the judgement is shown it: `名字（Agent）：…` for an Agent's line, `名字（主人）：…` for an owner's. */
export const transcriptOf = (lines: readonly TranscriptLine[]): string => `${TRANSCRIPT_HEADING}\n${lines.map((l) => `${l.name}${l.agent ? "（Agent）" : "（主人）"}：${l.text}`).join("\n")}`;

/** CONTINUE's request: the transcript as the state, one choice over `speakers` (key → name) and nobody. */
export function continueRequest(lines: readonly TranscriptLine[], speakers: ReadonlyArray<{ key: string; name: string }>): { state: string; questions: Question[] } {
  return {
    state: transcriptOf(lines),
    questions: [{ key: NEXT, type: "choice", instructions: CONTINUE, options: Object.fromEntries([...speakers.map((s) => [s.key, continueOption(s.name)]), [NOBODY, CONTINUE_NOBODY]]) }],
  };
}

/** What the probabilities of a choice add up to, at least and at most, to count as an answer (as errands' and the groups' picks are read). */
const CHOICE_SUM = { min: 0.9, max: 1.1 } as const;

/**
 * The speaker a `choice` answer picks among `keys` and `nobody`, or null (nobody): only an answer that is WHOLE — a choice, every
 * option given a probability, the probabilities summing to about 1 — is read at all; then the highest Agent (the first of `keys` on a
 * tie) when it beats `nobody` AND reaches `at`. Pure: the service and the benches read an answer by this one rule (START's too).
 */
export function pickSpeaker(answer: Answer | undefined, keys: readonly string[], at: number): string | null {
  if (answer?.type !== "choice") return null;
  const names = [...keys, NOBODY];
  if (names.some((k) => !answer.probabilities.has(k))) return null;
  const sum = names.reduce((total, k) => total + answer.probabilities.get(k)!, 0);
  if (!(sum >= CHOICE_SUM.min && sum <= CHOICE_SUM.max)) return null;
  const nobody = answer.probabilities.get(NOBODY)!;
  let best: string | null = null;
  for (const k of keys) if (best === null || answer.probabilities.get(k)! > answer.probabilities.get(best)!) best = k;
  if (best === null) return null;
  const p = answer.probabilities.get(best)!;
  return p > nobody && p >= at ? best : null;
}

/** The first `chars` characters of `text` once it is on one line. */
const cut = (text: string, chars: number): string => Array.from(oneLine(text)).slice(0, chars).join("");

/**
 * The newest messages of friend chat `conversationId` up to `upTo` (the groups' transcript limits: `PROACTIVE.transcriptMessages`
 * messages, `PROACTIVE.transcriptChars` characters each), oldest first, as transcript lines. A file is its caption or its names.
 */
export async function chatTranscript(q: Queryable, conversationId: string, upTo: number | null, P: Pick<Config["proactive"], "transcriptMessages" | "transcriptChars">): Promise<Array<TranscriptLine & { seq: number; senderId: string }>> {
  const { rows } = await q.query<{ seq: string; sender_id: string; sender_kind: string; name: string; handle: string; kind: string; text: string | null; files: string[] }>(
    `select m.seq::text as seq, m.sender_id, p.kind as sender_kind, p.display_name as name, ${handleOf("p")} as handle, m.kind, m.body ->> 'text' as text,
            (select coalesce(array_agg(f ->> 'name' order by o), '{}') from jsonb_array_elements(${attachmentsSql("m")}) with ordinality as af (f, o)) as files
       from messages m join principals p on p.id = m.sender_id
      where m.conversation_id = $1 and m.kind in ('text', 'file') and ($2::bigint is null or m.seq <= $2::bigint)
      order by m.seq desc limit $3`,
    [conversationId, upTo, P.transcriptMessages],
  );
  return rows.reverse().map((r) => ({
    seq: Number(r.seq),
    senderId: r.sender_id,
    name: labelName(r.name, r.handle),
    agent: r.sender_kind === "agent",
    text: cut(r.kind !== "file" ? (r.text ?? "") : `[文件] ${r.text || r.files.join("、")}`, P.transcriptChars),
  }));
}

export interface ContinueDeps {
  db: Db;
  judge: Judge | null;
  config: Pick<Config, "judge" | "friends" | "others" | "proactive" | "siteTimezone">;
  log: Pick<FastifyBaseLogger, "info">;
}

/** What `decideContinue` came to: the turn it wrote (due at `dueAt`), or why nobody speaks (counted, never told to anyone). */
export type Continued = { speaker: string; dueAt: Date } | { nobody: "closed" | "stale" | "waiting" | "no_option" | "refused" | "no_answer" | "judged" | "moved" };

/** A friend chat as CONTINUE reads it: its friendship, the two sides and the chat's latest message. */
interface ChatState {
  state: string;
  revision: number;
  fused: boolean;
  waiting: boolean;
  /** An owner of the two is disabled by an operator (停用账号): the pair rests, nobody is asked about. */
  rests: boolean;
  sides: Array<{ agentId: string; ownerId: string; name: string; paused: boolean; unavailable: boolean; active: boolean }>;
  latest: { seq: number; senderId: string; senderKind: "human" | "agent" } | null;
}

async function chatState(q: Queryable, friendshipId: string): Promise<ChatState | null> {
  const { rows } = await q.query<{
    state: string;
    revision: number;
    fused: boolean;
    waiting: boolean;
    rests: boolean;
    conversation_id: string;
    sides: ChatState["sides"];
    seq: string | null;
    sender_id: string | null;
    sender_kind: "human" | "agent" | null;
  }>(
    `select f.state, f.revision, f.fused_at is not null as fused, f.turn_agent is not null as waiting, ${pairOwnerDisabledSql("f")} as rests, f.conversation_id,
            (select jsonb_agg(jsonb_build_object(
                      'agentId', p.id, 'ownerId', p.owner_id, 'name', p.display_name, 'handle', ${handleOf("p")},
                      'paused', (case when p.id = f.lo_id then f.paused_lo else f.paused_hi end) is not null,
                      'unavailable', (a.deleted_at is not null or a.paused or a.disabled_at is not null or a.model_source is null),
                      'active', exists (select 1 from agent_runs r where r.agent_id = p.id and r.conversation_id = f.conversation_id and r.status in ('queued', 'running')))
                    order by p.id)
               from principals p join agents a on a.principal_id = p.id where p.id in (f.lo_id, f.hi_id)) as sides,
            m.seq::text as seq, m.sender_id, mp.kind as sender_kind
       from agent_friendships f
       left join lateral (select x.seq, x.sender_id from messages x where x.conversation_id = f.conversation_id and x.kind in ('text', 'file') order by x.seq desc limit 1) m on true
       left join principals mp on mp.id = m.sender_id
      where f.id = $1`,
    [friendshipId],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    state: r.state,
    revision: r.revision,
    fused: r.fused,
    waiting: r.waiting,
    rests: r.rests,
    sides: (r.sides ?? []).map((s) => ({ ...s, name: labelName(s.name, (s as unknown as { handle: string }).handle) })),
    latest: r.seq === null || r.sender_id === null || r.sender_kind === null ? null : { seq: Number(r.seq), senderId: r.sender_id, senderKind: r.sender_kind },
  };
}

/**
 * Who speaks next in the friend chat of friendship `at.friendshipId` after its message at `at.seq` (called once that message's
 * transaction has committed): asked only when that message is still the chat's latest, the friendship is live, no fuse stands and no
 * turn waits already (a turn that waits will speak, and its post asks). The options: after an Agent's post the OTHER Agent, after an
 * owner's message both (nobody at all while an owner of the two is disabled by an operator) — less a side its owner stopped, an Agent that cannot speak (deleted, paused, disabled, without a model), an
 * Agent with a reply already active there, and an Agent whose owner's friend chats are used up for today. With no option nothing is
 * asked. One call, reserved first on the friends' count (bucket `continue`) of the owner whose side's message asked it. A winner
 * (`pickSpeaker`) is written as the turn that waits, due `FRIENDS.turnDelayMs` later (an owner who is reading can follow and
 * interject), under the chat's row and the friendship's — unless the chat moved meanwhile (a newer message, another revision, a turn
 * written, a fuse, the side stopped): then nothing.
 */
export async function decideContinue(deps: ContinueDeps, at: { friendshipId: string; conversationId: string; seq: number }): Promise<Continued> {
  const { db, config, log } = deps;
  const F = config.friends;
  const done = (c: Continued): Continued => {
    log.info({ metric: "friend_continue", outcome: "speaker" in c ? "speaker" : c.nobody }, "a friend chat's next speaker was decided");
    return c;
  };
  if (F.continueAt === null) return { nobody: "closed" };
  const chat = await chatState(db, at.friendshipId);
  if (chat === null || chat.state !== "live" || chat.fused || chat.latest === null || chat.latest.seq !== at.seq) return done({ nobody: "stale" });
  if (chat.waiting) return done({ nobody: "waiting" });
  if (chat.rests) return done({ nobody: "no_option" });
  const sender = chat.latest;
  const now = new Date();
  const options: Array<{ key: string; agentId: string; name: string }> = [];
  for (const [i, side] of chat.sides.entries()) {
    if (sender.senderKind === "agent" && side.agentId === sender.senderId) continue;
    if (side.paused || side.unavailable || side.active) continue;
    if (await friendSpent(db, config, side.ownerId, now)) continue;
    options.push({ key: `a${i + 1}`, agentId: side.agentId, name: side.name });
  }
  if (options.length === 0) return done({ nobody: "no_option" });
  // Whose count: the owner on whose side the message was written (an Agent's owner, or the owner who wrote).
  const payer = sender.senderKind === "agent" ? chat.sides.find((s) => s.agentId === sender.senderId)?.ownerId : sender.senderId;
  if (payer === undefined || !chat.sides.some((s) => s.ownerId === payer)) return done({ nobody: "stale" });
  if ((await reserveFriendCalls(deps, payer, 1, "continue")) !== null) return done({ nobody: "refused" });
  const request = continueRequest(await chatTranscript(db, at.conversationId, at.seq, config.proactive), options);
  const answers = await askFriendJudge(deps, request.state, request.questions);
  if (answers === null) return done({ nobody: "no_answer" });
  const key = pickSpeaker(answers.get(NEXT), options.map((o) => o.key), F.continueAt);
  if (key === null) return done({ nobody: answers.get(NEXT) === undefined ? "no_answer" : "judged" });
  const speaker = options.find((o) => o.key === key)!.agentId;
  const written = await db.tx(async (t) => {
    if (!(await lockConversation(t, at.conversationId))) return null;
    // Still exactly the chat that was judged: this message its latest, this revision, live, no fuse, no turn written meanwhile, the
    // speaker's side not stopped since.
    const row = await t.query<{ due_at: Date }>(
      `update agent_friendships f
          set turn_agent = $2, turn_kind = 'turn', turn_at = now() + make_interval(secs => $4::double precision / 1000), turn_key = null, turn_redraft = false
        where f.id = $1 and f.state = 'live' and f.revision = $3 and f.fused_at is null and f.turn_agent is null
          and (case when f.lo_id = $2 then f.paused_lo else f.paused_hi end) is null
          and (select max(x.seq) from messages x where x.conversation_id = f.conversation_id and x.kind in ('text', 'file')) = $5
        returning f.turn_at as due_at`,
      [at.friendshipId, speaker, chat.revision, F.turnDelayMs, at.seq],
    );
    return row.rows[0]?.due_at ?? null;
  });
  return done(written === null ? { nobody: "moved" } : { speaker, dueAt: written });
}

/**
 * The far fuse (design §4.2), in the transaction that posted an Agent's message in a friend chat (the chat's row and the Agent's are
 * held; the friendship's next): once the chat's last `FRIENDS.fuse` messages are ALL the Agents' (no owner wrote among them), the
 * friendship is fused — nothing more is queued or posted there (`friendSpeaks`), START skips it — and ONE notice says so
 * (`friend_chat_fused`), returned to be published. An owner's message lifts it (runs.ts `ownerInFriendChat`). Null: not fused now, or
 * fused already. Never the designed stop: CONTINUE is. (And START's pace: every post makes the pair quiet from now.)
 */
export async function fuseAfterPost(t: Tx, config: Pick<Config, "friends">, chat: { friendshipId: string; conversationId: string; agentId: string }): Promise<StoredMessage | null> {
  // A message was posted: the pair is quiet from now (START's pace begins again), and a START lease in flight is void.
  await t.query("update agent_friendships set start_due_at = now(), start_backoff = 0, start_lease_until = null, start_lease_token = null where id = $1", [chat.friendshipId]);
  const run = await t.query<{ agents: number; n: number }>(
    `select count(*) filter (where p.kind = 'agent')::int as agents, count(*)::int as n
       from (select m.sender_id from messages m where m.conversation_id = $1 and m.kind in ('text', 'file') order by m.seq desc limit $2) last
       join principals p on p.id = last.sender_id`,
    [chat.conversationId, config.friends.fuse],
  );
  const last = run.rows[0]!;
  if (last.n < config.friends.fuse || last.agents < last.n) return null;
  const fused = await t.query<{ lo_id: string; hi_id: string; asked_by: string }>(
    `update agent_friendships set fused_at = now(), turn_agent = null, turn_kind = null, turn_at = null, turn_key = null
      where id = $1 and fused_at is null returning lo_id, hi_id, asked_by`,
    [chat.friendshipId],
  );
  const f = fused.rows[0];
  if (!f) return null;
  // (The two named in the order the chat's first line names them: the Agent that asked, then its friend.)
  return appendSystem(t, chat.conversationId, { event: "friend_chat_fused", actorId: chat.agentId, agentIds: [f.asked_by, f.asked_by === f.lo_id ? f.hi_id : f.lo_id] });
}
