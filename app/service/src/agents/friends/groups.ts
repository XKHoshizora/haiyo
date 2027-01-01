// Agent groups (2026-12-10, revision 2). The list is who still owes an answer, in order. Queueing a turn leaves its Agent
// first until we know how the turn ended. Whenever the first place goes, the next is due, or the group rests if nobody is left.
//
// A post pays just the speaker's debt. The others wait for that line's judgement. Those it asks go first, once each, followed
// by the debts still outstanding in their old order. Only a clear no about adding to the ORIGINAL line, now that the
// reply is in the room, can take an uncalled place away. A missing answer leaves that place alone. A place owed to a person
// answers that person whatever Agents say meanwhile: asked by one of them it goes first, and something to add changes nothing.
//
// A person's message interrupts the draft of the moment, so that the answer can take it into account, and nobody speaks until it is
// judged. Only a person can ask for quiet: that empties the list. Otherwise whoever a person called or spoke to still answers (`owesPerson`),
// behind those the new line is said to, and the rest of the old list goes. Not knowing whether it asked for quiet takes nobody's place.
// 让 Agent 停下 is such a request, made without a word and judged by nobody (`hushGroup`). The far fuse empties the list until a person writes.
//
// The first time the guard withholds a line, the same Agent keeps first place for one redraft and everyone else waits.
// The second time, only that Agent loses its place and its owner alone is told. An unpaid turn loses just its own place.
// A model failure after the permitted attempts loses just that place. An empty answer does the same. A pause or disable after
// queueing costs only that Agent its place, even if the run was cancelled before it could start. A queued run survives a
// restart. A recovered running turn keeps a committed post or redraft, otherwise it loses just its place, as any other
// unfinished answer does (the run worker never schedules automatic retries for the proactive lane).
//
// A stop by an owner for one Agent takes only that Agent out of the list. Continuing never brings that place back.
// Making a group or pulling an Agent in creates no debt and takes none away. Leaving, removal and deletion (including all
// an owner's Agents leaving together) take out only those who left. An Agent with nobody else in a speaking seat, neither an
// Agent nor a person, has nobody to answer and the group rests. A change of audience invalidates a draft, never a surviving
// debt or the one redraft limit. A rename changes neither. No change releases a turn while a line is being judged, and no old run or judgement can pay or recreate
// a debt on a newer list.
//
// A timer that comes due (agents/timers) takes a place too (`timed`), so that two never speak at once. It answers nobody: it goes before
// everybody who waits, behind whoever is speaking, and uses up nobody's place, its Agent's own answer least of all. Its owner asked to be
// told at that time, and nothing said in the group meanwhile can have been about a line that has not come yet: another line only puts it
// off, a request for quiet too, and it comes in a group told to be quiet before or resting on the far fuse. What follows it is as after any
// line of an Agent's. The place holds only which timer and which moment. The timers' worker alone puts it here and moves the timer on, so a
// place that is lost, whatever took it, is decided about again there (agents/timers/fire.ts).

import type { Config } from "../../config.ts";
import { groupsOn, lockConversation } from "../../conversations/store.ts";
import { appendSystem } from "../../conversations/system.ts";
import type { Queryable, Tx } from "../../db.ts";
import type { Answer } from "../../judge/client.ts";
import type { Mention, StoredMessage } from "../../messages/model.ts";
import { FRIEND_TURN_SQL, friendSpent } from "../../metering/others.ts";
import { principalDisabledSql } from "../../principals/active.ts";
import { handleOf } from "../../principals/store.ts";
import { friendSpeaks, type FriendRefusal } from "../../social/friend-chat.ts";
import { causeLine } from "../context.ts";
import { refusedInGroup } from "../refusal.ts";
import { RUN_COLUMNS, toWireRun, type RunRow } from "../runs.ts";
import { namesakesHere } from "../names.ts";
import { callName, labelName, labelSafe, oneLine, type Named, type Namesakes } from "../runtime/prompt.ts";
import { lockAgent } from "../store.ts";
import { lockTimer, timedAt } from "../timers/store.ts";
import type { Timed } from "../timers/words.ts";
import { chatTranscript, continueLines, type TranscriptLine } from "./continue.ts";
import { bestSuited, candidates, closes, GROUP_ASKED, groupQuestions, groupState, decideLine, nothingToAdd, rulesFor, toldToStop, waitingQuestion, whomItCalls, type Candidate, type Picked } from "./group-decision.ts";
import { askFriendJudge, reserveGroupJudgement } from "./judge.ts";
import { tellFriendSpent } from "./spent.ts";
import { friendRoom, type Queued } from "./turns.ts";
import type { FriendsWorkerDeps } from "./worker.ts";

export interface GroupCause {
  seq: number;
  writer: "person" | "agent" | "notice";
  /** `opening`: the first words after a group was made or somebody invited. `start`: something new after a long quiet (group-start.ts).
   * `timed`: a timer's moment (`timer`, `at`). None answers anybody; their writer is `notice`, a fact and nobody's words. */
  why: "called" | "addressed" | "adds" | "opening" | "start" | "timed";
  /** `timed` alone: which timer's moment it is, and that moment (ISO, `agent_timers.next_at`). `seq` is 0, no line; `asked` holds the
   * owner's lines the timer was set from, so the turn reads only what the owner can see. */
  timer?: string;
  at?: string;
  /** `start` alone: how sure the choice was (group-start-facts.ts `openerOf`). Until it is posted it is held to the threshold of the
   * moment (`groupSpeaks`). */
  p?: number;
  /**
   * The people's lines this place still answers (their seqs), whatever line caused it last: an Agent's line that becomes the cause of a
   * place owed to a person's question keeps that question here, so the turn still reads only what those people can see (agents/context.ts
   * `causeLine`, the strictest of them). Absent (a cause written before 2026-12-16): the cause's own line when a person wrote it.
   * An opener (`start`) answers nobody and is still said on top of the last line: the people that line stands for are here too.
   */
  asked?: number[];
  /** The person's line asked each for an answer of their own (group-decision.ts `EACH`): nothing another Agent says takes this place away. */
  each?: true;
  /** The person's line asked them to talk something over among themselves (group-decision.ts `DISCUSSION`): only a clear no takes this place away. */
  discuss?: true;
  /** The person named this Agent, or spoke to nobody else (`Picked.named`): nothing another Agent says takes this place away either. */
  named?: true;
  /** The place this Agent already had from a person when a newer line of a person's was said to it too: it answers both at once. Either taken
   * back leaves the other standing (`skipGroupHead`). What whoever asked the newer one cannot see, for having come in since, is answered in a
   * turn of its own after it (`queueGroup`). */
  older?: GroupCause;
  /** It has answered this line and is back for what it announced (`finishSpeaking`). To the person that was its answer: their next line ends the
   * turn. Every line that turn answered has it, so what it announced is done for each of them (its own owner's among them: exchange.ts); an
   * `older` line without it is still owed an answer (`owedOf`). */
  spoke?: true;
}

/** The people's lines a place answers (`GroupCause.asked`; for an older cause, its own line when a person wrote it). */
export const askedOf = (cause: GroupCause | null | undefined): number[] =>
  cause == null ? [] : cause.asked ?? (cause.writer === "person" ? [cause.seq] : []);

/**
 * Where what a reply in a chat of Agents may read begins (`causeLine`), read afresh: in a group, after the line of the people its turn
 * answers, the very line the words it is shown go by (port-impl.ts `friendPlan`); 0 where nobody asked, and for every other reply.
 */
export async function turnLine(q: Queryable, runId: string): Promise<number> {
  const { rows: [run] } = await q.query<{ conversation_id: string; group_cause: GroupCause | null }>(
    "select conversation_id, group_cause from agent_runs where id = $1 and group_cause is not null", [runId],
  );
  return run ? causeLine(q, run.conversation_id, askedOf(run.group_cause)) : 0;
}

/** The lines a place answers itself, the newest first: the one that made it and those kept under it (`older`). */
const chainOf = (cause: GroupCause | null | undefined): GroupCause[] => (cause ? [cause, ...chainOf(cause.older)] : []);

/** The questions already answered, by what the lines said since were written for (their turns' causes). A line that only announces something is not
 * among them (`unkept`). */
export const answeredBy = (wrote: Iterable<GroupCause | null>): Set<number> => new Set([...wrote].flatMap(seqsOf));

export const seqsOf = (cause: GroupCause | null | undefined): number[] => chainOf(cause).map((c) => c.seq);

/** What a place still owes an answer to: of an Agent back for what it announced, the lines it has not answered yet (`spoke`). */
const owedOf = (cause: GroupCause | undefined): GroupCause | undefined => (cause?.spoke ? owedOf(cause.older) : cause);

/** `cause` once its turn has spoken, every line of it answered, with what the Agent still owes (`left`) under it. */
const spoken = (cause: GroupCause, left: GroupCause | undefined): GroupCause => {
  const older = cause.older ? spoken(cause.older, left) : left;
  return { ...cause, spoke: true, ...(older ? { older } : {}) };
};

/** What is left of a place without the lines `gone`; nothing is left without any. */
function without(cause: GroupCause | null | undefined, gone: ReadonlySet<number>): GroupCause | undefined {
  if (!cause) return undefined;
  const older = without(cause.older, gone);
  if (gone.has(cause.seq)) return older;
  const { older: _, asked, ...own } = cause;
  return { ...own, ...(asked ? { asked: asked.filter((seq) => !gone.has(seq)) } : {}), ...(older ? { older } : {}) };
}

/** The people's lines that whatever is said to a line answers with it: a person's line itself; an Agent's, those the turn that wrote it answered (`wrote`, its cause). */
export const standsFor = (seq: number, person: boolean, wrote: GroupCause | null): number[] => (person ? [seq] : askedOf(wrote));

/** A line as whoever may answer it is found: its writer, whom it calls, its words, and the cause of the turn that wrote it when an Agent did. */
export interface Line {
  seq: number;
  sender: string;
  human: boolean;
  mentions: Mention[] | null;
  text: string;
  wrote: GroupCause | null;
  /** A person's line: the Agent whose line it quotes, if the person may call that one. */
  quoted: string | null;
}
/** Its columns but `seq` (`m`: the message, `p`: its writer; without @所有人, the mention of the group itself: that is said to the room), for the moment it is said (`decideGroup`) and for hours later (group-start.ts). */
export const LINE_COLUMNS = `p.id as sender, p.kind = 'human' as human,
  (select jsonb_agg(one) from jsonb_array_elements(m.mentions) one where one ->> 'id' <> m.conversation_id::text) as mentions, coalesce(m.body ->> 'text', '') as text,
  (select w.group_cause from agent_runs w where w.id::text = m.client_txn and w.agent_id = m.sender_id and w.conversation_id = m.conversation_id) as wrote,
  (select qp.id from messages qm join principals qp on qp.id = qm.sender_id join agents qa on qa.principal_id = qp.id
    where p.kind = 'human' and qm.conversation_id = m.conversation_id and qm.seq = (m.body ->> 'replyToSeq')::bigint
      and (qa.group_mentions = 'members' or qp.owner_id = p.id)) as quoted`;

interface Member extends Candidate {
  ownerId: string;
  owner: string;
  ownerHandle: string;
  joined: number;
  intro: string;
  field: string;
  persona: string;
}

/** One fact per Agent, in join order. A stop and the last time somebody spoke are for choosing candidates only: the system text gets
 * the public facts alone. A former stay is never counted towards how long a member has been quiet in this one. */
export async function groupRoster(q: Queryable, id: string): Promise<Member[]> {
  const { rows } = await q.query<Member>(
    `select p.id, p.display_name as name, ${handleOf("p")} as handle, p.owner_id as "ownerId", o.display_name as owner, ${handleOf("o")} as "ownerHandle", a.proactive, a.intro, a.field,
            (m.group_stopped or a.paused or a.deleted_at is not null or a.disabled_at is not null or a.model_source is null
              or a.producer = 'external' or ${principalDisabledSql("o")}) as unavailable,
            m.joined_seq::float8 as joined, coalesce(s.last_seq, m.joined_seq)::float8 as last
       from memberships m join principals p on p.id = m.principal_id join agents a on a.principal_id = p.id
       join principals o on o.id = p.owner_id
       left join (select sender_id, max(seq) as last_seq from messages where conversation_id = $1 and kind = 'text' group by sender_id) s
         on s.sender_id = p.id and s.last_seq > m.joined_seq
      where m.conversation_id = $1 and m.left_seq is null order by m.joined_seq, m.id`, [id],
  );
  return rows.map(({ intro, field, ...m }) => ({
    ...m, name: labelName(m.name, m.handle), owner: labelSafe(m.owner), intro, field, persona: publicCard(intro, field),
  }));
}

/** What the judge is told an Agent is. The opening judge already sees introduction and specialty (optionsFor, 200 characters). A private
 * persona belongs only to its own speaker. Never read one for the judge, even to shorten it. */
export const publicCard = (intro: string, field: string): string =>
  Array.from([oneLine(intro), oneLine(field)].filter(Boolean).join("；")).slice(0, 200).join("");

/** The owner watching a group can also take a speaking seat. A person's seat, never the ownership of an Agent,
 * tells us which it is. Keep the speakers too: they are part of the room the Agent needs to know about. */
export async function groupPeople(q: Queryable, id: string) {
  const { rows } = await q.query<{ id: string; name: string; handle: string; watching: boolean }>(
    `select p.id, p.display_name as name, ${handleOf("p")} as handle, m.role = 'observer' as watching from memberships m join principals p on p.id = m.principal_id
      where m.conversation_id = $1 and m.left_seq is null and p.kind = 'human' order by m.joined_seq, m.id`, [id],
  );
  return rows.map((m) => ({ ...m, name: labelSafe(m.name) }));
}

const pickedIn = (line: Pick<Line, "mentions">): string[] => (line.mentions ?? []).map((m) => m.id);
/**
 * Whom a line is put to, whatever its words are held to be: its picked mentions; or, when it calls nobody itself, the Agent it quotes. A
 * person who takes up one Agent's line says it to that one, as with an @: 「好啊！」 to 「今晚我陪你，好不好？」 is agreement, which closes a
 * talk with a room and goes on with whoever asked. A request for quiet still quiets that one too (`decideLine`).
 */
const putTo = (everybody: readonly Member[], line: Line): string[] => {
  const picked = pickedIn(line);
  if (picked.length || line.quoted === null || !everybody.some((m) => m.id === line.quoted)) return picked;
  return whomItCalls(everybody, line.sender, line.text, []).length ? [] : [line.quoted];
};
/** Whom a line calls (`whomItCalls`, `putTo`). `everybody` is the group's whole roster, not only who may answer. */
export const calledIn = (everybody: readonly Member[], line: Line): string[] => whomItCalls(everybody, line.sender, line.text, putTo(everybody, line));

/**
 * The Agents here that a line may not reach, by the rule of every group (runs.ts `triggerInGroup`, proactive/candidates.ts
 * `mayAnswerUnasked`): any across a block or a bar from a person the line stands for (`standsFor`, `refusedInGroup`), and any it calls (its
 * picked mentions) that only its owner may call (`groupMentions` `owner`) when its writer is not that owner. Taking part by itself
 * (`proactive`) opens nothing to calls.
 */
export async function shutTo(q: Queryable, id: string, line: Pick<Line, "seq" | "sender" | "human" | "mentions" | "wrote">): Promise<Set<string>> {
  const { rows } = await q.query<{ id: string }>(
    `select p.id from memberships m join principals p on p.id = m.principal_id join agents a on a.principal_id = p.id
      where m.conversation_id = $1 and m.left_seq is null
        and (exists (select 1 from messages am where am.conversation_id = $1 and am.seq = any($2::bigint[]) and ${refusedInGroup("am.sender_id", "p.id")})
          or (p.id = any($3::uuid[]) and a.group_mentions = 'owner' and p.owner_id <> $4))`,
    [id, standsFor(line.seq, line.human, line.wrote), pickedIn(line), line.sender],
  );
  return new Set(rows.map((r) => r.id));
}

/** Who may answer a line, in the order to ask about them: whoever has been here since before it and is not `shut` to it. Those are left
 * out altogether, as an ordinary group's Agent stays silent: nobody is told, and no judgement is spent on them. */
export const answerers = (roster: Member[], line: Line, shut: ReadonlySet<string>, namesakes: Namesakes) =>
  candidates(roster.filter((m) => m.joined < line.seq), line.sender, line.text, putTo(roster, line), line.human, namesakes).filter((m) => !shut.has(m.id));

/** An owner's own question to their own Agent: answered at their own expense, never from the friends' share. */
export const isOwners = (line: Line, agent: { ownerId: string }): boolean => line.human && agent.ownerId === line.sender;

/** Hours since anybody last wrote here, taken back since or not (since the group was made, when nobody has). A notice is no one's words. */
export async function quietHours(q: Queryable, id: string): Promise<number> {
  const { rows } = await q.query<{ hours: number }>(
    `select (extract(epoch from now() - coalesce((select m.created_at from messages m where m.conversation_id = c.id and m.kind in ('text', 'file', 'forward')
                                                   order by m.seq desc limit 1), c.created_at)) / 3600)::float8 as hours
       from conversations c where c.id = $1`, [id],
  );
  return rows[0]?.hours ?? 0;
}

/** What a turn is held to at both admissions, before each guard call and at the post. Only a pair has a friendship. */
export type FriendTurn =
  | { kind: "pair"; friendshipId: string; revision: number; friendId: string }
  /** `start`: the turn answers nobody, and may come to nothing (`NOTHING_TO_SAY`). */
  | { kind: "group"; revision: number; start?: true };

/** Admission and posting hold the conversation, Agent and run, in order. A group then takes its group row; at the post
 * a pair locks the friendship too, since the other Agent's deletion can end it without locking the speaker. The guard's
 * separate check takes only the group row, nothing after it. Always use the revision that was queued. */
export function turnSpeaks(
  t: Tx, config: SpeakConfig, run: { conversationId: string; agentId: string }, turn: FriendTurn, posting = false,
): Promise<FriendRefusal | null> {
  return turn.kind === "group"
    ? groupSpeaks(t, config, run, turn.revision)
    : friendSpeaks(t, config, { ...run, ...turn }, posting);
}

type SpeakConfig = Pick<Config, "social"> & Partial<Pick<Config, "friends">>;

/** SQL: group row `g` rests on its far fuse, until a person writes. A timer's moment at the head of its list speaks all the same. */
const rests = (g: string): string => `(${g}.fused and ${g}.causes -> ${g}.waiting[1]::text ->> 'why' is distinct from 'timed')`;

/** The group row last (the only lock on a guard check). The conversation is the group's identity, never a friendship.
 * The head stays on the list while the run is
 * active, so admission, the guard (before each call), a redraft and the post all have exactly the same condition to check. A turn is
 * held to access as it stands, as in any group, for every person its place still answers (`GroupCause.asked`, `askedOf`: whether called,
 * addressed or something to add, also through an Agent's line): never across a block or a bar between that person and the Agent or its
 * owner (`refusedInGroup`); and a call only from its owner or when 「群里谁能叫」 is everyone (`triggerInGroup`). An opener is held to the setting of the moment, not the one it was chosen under: openers on, and the
 * answer it was chosen with (`p`) still at the threshold. A timer's moment needs neither taking part by itself nor company: its owner asked
 * for it, and reads it from the watching seat too. */
async function groupSpeaks(t: Tx, config: SpeakConfig, run: { conversationId: string; agentId: string }, revision: number): Promise<FriendRefusal | null> {
  if (!groupsOn(config)) return "closed";
  const startAt = config.friends?.groupStart === "on" ? config.friends.groupStartAt : null;
  const ok = await t.query(
    `select 1 from agent_groups g join conversations c on c.id = g.conversation_id
       join memberships m on m.conversation_id = c.id and m.principal_id = $2 and m.left_seq is null and not m.group_stopped
       join agents a on a.principal_id = m.principal_id join principals p on p.id = a.principal_id join principals o on o.id = p.owner_id
      where c.id = $1 and c.closed_at is null and not ${rests("g")} and g.revision = $3 and g.waiting[1] = $2
        and (a.proactive or g.causes -> ($2::uuid)::text ->> 'why' in ('called', 'addressed', 'timed'))
        and not exists (select 1 from messages am where am.conversation_id = c.id and ${refusedInGroup("am.sender_id", "a.principal_id")}
              and am.seq in (select jsonb_array_elements_text(coalesce(g.causes -> ($2::uuid)::text -> 'asked',
                case when g.causes -> ($2::uuid)::text ->> 'writer' = 'person' then jsonb_build_array(g.causes -> ($2::uuid)::text -> 'seq') end))::bigint))
        and (coalesce(g.causes -> ($2::uuid)::text ->> 'why', '') <> 'called' or a.group_mentions = 'members' or exists (
              select 1 from messages cm where cm.conversation_id = c.id and cm.seq = (g.causes -> ($2::uuid)::text ->> 'seq')::bigint and cm.sender_id = o.id))
        and (g.causes -> ($2::uuid)::text ->> 'why' is distinct from 'start' or (g.causes -> ($2::uuid)::text ->> 'p')::float8 >= $4::float8)
        and not a.paused and a.deleted_at is null and a.disabled_at is null and a.producer <> 'external' and not ${principalDisabledSql("o")}
        and (g.causes -> ($2::uuid)::text ->> 'why' = 'timed'
          or exists (select 1 from memberships b where b.conversation_id = c.id and b.role = 'speaker' and b.left_seq is null and b.principal_id <> $2))
      for update of g`, [run.conversationId, run.agentId, revision, startAt],
  );
  return ok.rowCount ? null : "ended";
}

/** Every line, words or files, writes judge_at in its own transaction. The callback is a shortcut: on a restart the next pass picks up both
 * a lost callback and a judgement whose lease ran out. The database clock alone decides this, even on a simulated turn tick. The newest
 * line stands for all that nobody has decided yet (`decideGroup`). */
export async function judgementsDue(q: Queryable, limit: number): Promise<Array<{ conversationId: string; seq: number }>> {
  const { rows } = await q.query<{ conversationId: string; seq: number }>(
    `select g.conversation_id as "conversationId", latest.seq::float8 as seq
       from agent_groups g join lateral (
         select seq from messages where conversation_id = g.conversation_id and kind in ('text', 'file', 'forward') and seq > g.judged_seq
          order by seq desc limit 1
       ) latest on true
      where g.judge_at <= now() and not g.fused order by g.judge_at, g.conversation_id limit $1`, [limit],
  );
  return rows;
}

/** The reply just posted belongs in earlier. Keep the original question apart as latest, even when it
 * has fallen out of the window or is longer than an earlier line may be. Read one extra line in case
 * the question itself is still in the window. Several waiting Agents can owe the very same question. */
async function waitingLines(q: Queryable, id: string, seq: number, origins: Set<number>, limits: Config["proactive"], namesakes: Namesakes) {
  const recent = await chatTranscript(q, id, seq, { ...limits, transcriptMessages: limits.transcriptMessages + 1 }, namesakes, true);
  const lines = new Map<number, { earlier: TranscriptLine[]; latest: TranscriptLine }>();
  for (const origin of origins) {
    const question = await continueLines(q, id, origin, { ...limits, transcriptMessages: 0 }, namesakes);
    if (question) lines.set(origin, {
      latest: question.latest, earlier: recent.filter((l) => l.seq !== origin).slice(-limits.transcriptMessages),
    });
  }
  return lines;
}

/** Who still owes an answer, in order, and what each place answers. */
export interface Places {
  waiting: readonly string[];
  causes: Readonly<Record<string, GroupCause>> | null;
}

/**
 * Whether `pick` only comes on top of a place that Agent already has. Something to add to another Agent's line takes
 * over nothing but an older addition: who owes a person an answer, or was asked by another Agent, goes on owing it, keeps its turn and is
 * asked again about the line it owes. (The line is before it when it speaks, so it can still take it up.) What it only has to add to a
 * person's next line leaves the place it owes a person alone as well.
 */
function holds(pick: Picked, before: Places): boolean {
  const cause = before.waiting.includes(pick.id) ? before.causes?.[pick.id] : undefined;
  return pick.why === "adds" && cause !== undefined && !(cause.writer === "agent" && cause.why === "adds");
}

/** Whether `pick` speaks before the places that stand. While some of them take turns for a person (`each`, `discuss`), whoever has spoken and
 * has more to say waits until everybody has had theirs. */
const goesFirst = (pick: Picked, places: Places): boolean => !holds(pick, places)
  && !(pick.why === "adds" && places.waiting.some((agent) => places.causes?.[agent]?.each || places.causes?.[agent]?.discuss));

/** The earlier places a line lets us ask about again, in order: whether anything is left to add to what each of them answers (`origin`).
 * `unasked`: who takes no part by itself and is not called by an Agent's line, so that nothing was asked about it: the line cannot be put to it.
 * Pure, as `placesAfter` is: the bench of whole conversations (scripts/simulate-agent-groups.ts) goes by the same two. */
export function placesToCheck(
  line: {
    seq: number; person: boolean; picks: readonly Picked[]; answers: ReadonlyMap<string, Answer> | null;
    options: ReadonlyArray<{ id: string; label: string }>; unasked?: ReadonlyArray<{ id: string; label: string }>;
  },
  before: Places,
): Array<{ agent: string; x: string; origin: number; discuss: boolean }> {
  const checks: ReturnType<typeof placesToCheck> = [];
  // A fresh invitation goes first. Until that Agent has spoken we cannot know what the next
  // one could add. The same holds for a call or any other place we have to keep. In particular
  // a failed call about this Agent can leave a perfectly good answer about another one. Look
  // for the address on THIS line before a no about the older question can cost anyone a turn.
  // A question a person put to this Agent stays its own to answer (`named`, `each`): only one put to all of them can have been settled by
  // another's answer. A place that answers two lines of people's (`older`) stays as well: a no would be about one of them.
  if (line.person || line.picks.some((m) => goesFirst(m, before))) return checks;
  for (const agent of before.waiting) {
    const cause = before.causes?.[agent];
    if (!cause || cause.seq >= line.seq || cause.why === "called" || cause.named || cause.each || cause.older || cause.writer === "notice") break;
    const i = line.options.findIndex((m) => m.id === agent);
    const about = i < 0 ? line.unasked?.find((m) => m.id === agent) : line.answers?.get(`addressed_${i}`)?.type === "noul" ? line.options[i] : undefined;
    if (!about) break;
    checks.push({ agent, x: about.label, origin: cause.seq, discuss: cause.discuss === true });
    // With something to add to this line it speaks next whatever becomes of its older place: a fresh invitation after all.
    if (line.picks.some((m) => m.id === agent)) break;
  }
  return checks;
}

/** Whether a place outlasts a person's next line: a person called this Agent or spoke to it, and has had no answer. What another Agent asked
 * it, and what it only had to add, belonged to the exchange that line has broken into. */
export const owesPerson = (cause: GroupCause | undefined): boolean =>
  cause?.writer === "person" && (cause.why === "called" || cause.why === "addressed") && !cause.spoke;

/** The Agents whose timers' moments wait, in order. */
const momentsOf = (places: Places): string[] => places.waiting.filter((agent) => places.causes?.[agent]?.why === "timed");

/** The moment `cause` of a timer of `agent`'s put into the list: before everybody who waits, behind whoever is `speaking` (the head) and the
 * moments that came before it. The place the Agent already had goes under it (`older`): it is answered in a turn of its own after it. Null
 * while that Agent speaks itself or has a moment waiting already: later. */
export function withMoment(before: Places, agent: string, cause: GroupCause, speaking: boolean): { waiting: string[]; causes: Record<string, GroupCause> } | null {
  const older = before.causes?.[agent], moments = momentsOf(before);
  if (moments.includes(agent) || (speaking && before.waiting[0] === agent)) return null;
  const first = [...new Set([...(speaking ? before.waiting.slice(0, 1) : []), ...moments, agent])];
  return { waiting: [...new Set([...first, ...before.waiting])], causes: { ...before.causes, [agent]: { ...cause, ...(older ? { older } : {}) } } };
}

/** `placesAfter` for the answers alone, the timers' moments kept as they are: first, each with what is left of its Agent's other place. */
export function placesAfter(line: Parameters<typeof answersAfter>[0], before: Places, redundant: ReadonlySet<string>): ReturnType<typeof answersAfter> {
  const moments = momentsOf(before);
  if (!moments.length) return answersAfter(line, before, redundant);
  const beneath = Object.fromEntries(Object.entries(before.causes ?? {}).flatMap(([agent, cause]) => {
    const own = moments.includes(agent) ? cause.older : cause;
    return own ? [[agent, own]] : [];
  }));
  const after = answersAfter(line, { waiting: before.waiting.filter((agent) => !moments.includes(agent) || beneath[agent]), causes: beneath }, redundant);
  const kept = Object.fromEntries(moments.map((agent) => {
    const { older: _, ...moment } = before.causes![agent]!, older = after.waiting.includes(agent) ? after.causes[agent] ?? beneath[agent] : undefined;
    return [agent, { ...moment, ...(older ? { older } : {}) }];
  }));
  return { ...after, waiting: [...new Set([...moments, ...after.waiting])], causes: { ...after.causes, ...kept } };
}

/** The list once a line is decided: its fresh places first, then those still owed (after a person's line, what a person is owed:
 * `owesPerson`; nothing once it asked for quiet, `quiet`), without the `redundant` ones. `causes`: those this line makes or changes.
 * `wrote`: the cause of the turn that wrote the line, when an Agent did. `settled`: given with a person's words that only end the exchange
 * (`closes`), the questions somebody has answered by then (`answeredBy`). 「好，就这样」 after one answer to a question put to all of them is an
 * end to that question, and to a discussion under way; whoever was asked by name, or for one of their own, still owes it. `dropped`: how many
 * Agents have lost a place still owed. */
function answersAfter(
  line: { seq: number; person: boolean; quiet?: boolean; settled?: ReadonlySet<number>; picks: readonly Picked[]; wrote: GroupCause | null },
  before: Places, redundant: ReadonlySet<string>,
): { waiting: string[]; causes: Record<string, GroupCause>; dropped: number } {
  const over = (cause: GroupCause | undefined) =>
    new Set(chainOf(cause).filter((c) => line.settled?.has(c.seq) && c.why !== "called" && !c.named && !c.each).map((c) => c.seq));
  const changed: Record<string, GroupCause> = {};
  const owed = line.quiet ? [] : line.person ? before.waiting.filter((agent) => {
    const cause = before.causes?.[agent];
    // Back for what it announced, it has answered what it was asked, but not what it could not see then.
    const asked = owedOf(cause), gone = over(asked);
    const left = gone.size ? without(asked, gone) : asked;
    if (!owesPerson(left)) return false;
    if (left && left !== cause) changed[agent] = left;
    return true;
  }) : before.waiting;
  const kept = owed.filter((agent) => !redundant.has(agent));
  const standing = { waiting: kept, causes: { ...before.causes, ...changed } };
  const fresh = line.picks.filter((m) => goesFirst(m, standing));
  // The speaker answering second can still be answering the person, even though the last line is now another Agent's. No line of an
  // Agent's takes that from the person: asked by another Agent, whoever owes a person goes next and still answers the person. Any other
  // place answers the line that made it. Either way keep the people it answers (`GroupCause.asked`), the ONE place a cause is made from
  // a line: a person's line answers that person alone; an Agent's line carries the people the turn that wrote it answered (its own
  // cause, `wrote`), so an Agent brought in by an answer to a newcomer reads only what the newcomer can see, however long the chain;
  // and a place still owed keeps the people it owed. A newer line of a person's is what the Agent answers from now on (`older`).
  const chain = standsFor(line.seq, line.person, line.wrote);
  const causes = Object.fromEntries(fresh.map(({ id, why, each, discuss, named }) => {
    const older = owed.includes(id) ? standing.causes[id] : undefined;
    const stands = older?.writer === "person" && kept.includes(id);
    const asked = [...new Set([...chain, ...askedOf(older)])].sort((p, q) => p - q);
    return [id, stands && !line.person ? { ...older, asked } : {
      seq: line.seq, writer: line.person ? "person" : "agent", why, asked, ...(each ? { each } : {}), ...(discuss ? { discuss } : {}), ...(named ? { named } : {}), ...(stands ? { older } : {}),
    } satisfies GroupCause];
  }));
  const waiting = [...new Set([...fresh.map((m) => m.id), ...kept])];
  return { waiting, causes: { ...changed, ...causes }, dropped: owed.filter((agent) => !waiting.includes(agent)).length };
}

/** The Agents' lines here after line `seq`, oldest first: who wrote it, the cause of the turn that did (`wrote`; null: no record of what it was
 * for), and whether it only announces something. */
async function writtenSince(q: Queryable, id: string, seq: number) {
  const { rows } = await q.query<Named & { wrote: GroupCause | null; unkept: boolean }>(
    `select p.id, p.display_name as name, ${handleOf("p")} as handle, w.group_cause as wrote, m.body ? 'unkept' as unkept
       from messages m join principals p on p.id = m.sender_id and p.kind = 'agent'
       left join agent_runs w on w.id::text = m.client_txn and w.agent_id = m.sender_id and w.conversation_id = m.conversation_id
      where m.conversation_id = $1 and m.kind = 'text' and m.removed_at is null and m.seq > $2 order by m.seq`, [id, seq],
  );
  return rows;
}

/** What has been answered here since the oldest question that still has somebody waiting to answer it (`answeredBy`). */
async function answeredHere(t: Tx, id: string, causes: Record<string, GroupCause>): Promise<Set<number>> {
  // (A timer's moment is no question: it stands at no line.)
  const owed = Object.values(causes).flatMap(seqsOf).filter((seq) => seq > 0);
  if (!owed.length) return new Set();
  return answeredBy((await writtenSince(t, id, Math.min(...owed))).filter((l) => !l.unkept).map((l) => l.wrote));
}

/** The other Agents who have said something to line `seq`, each once, in the order they did: by what each of the lines `since` was written
 * for, never by who has spoken. Null when one of those lines has no record of that, or only announced what never came (`unkept`): neither an
 * answer nor nothing. */
export function answeredLine(since: ReadonlyArray<Named & { wrote: GroupCause | null; unkept?: boolean }>, seq: number, self: string): Named[] | null {
  const others = since.filter((l) => l.id !== self);
  if (others.some((l) => l.wrote === null)) return null;
  const said = others.filter((l) => seqsOf(l.wrote).includes(seq)), kept = said.filter((l) => !l.unkept);
  if (said.length && !kept.length) return null;
  return [...new Map(kept.map(({ id, name, handle }) => [id, { id, name, handle }])).values()];
}

/** Whether fewer than two Agents have had their say in the discussion line `seq` asked for, by the lines `since`. One voice is none: whether the
 * next has anything new to say is not asked yet. (Of four asked over a holiday's plans, one answered and the other three gave their places up;
 * 2026-12-27.) */
export const oneVoice = (since: ReadonlyArray<{ id: string; wrote: GroupCause | null; unkept?: boolean }>, seq: number): boolean =>
  new Set(since.filter((l) => !l.unkept && seqsOf(l.wrote).includes(seq)).map((l) => l.id)).size < 2;

/** `answeredLine`, from what is stored. */
export const whoAnswered = async (q: Queryable, id: string, seq: number, self: string): Promise<Named[] | null> =>
  answeredLine(await writtenSince(q, id, seq), seq, self);

/** What a line comes to once it is judged, or once nobody could: whom it gives a place, and what else it does to the list. */
interface Verdict {
  picks: Picked[];
  /** A person asks for quiet. */
  quiet: boolean;
  /** A person's words only end the exchange. */
  closing: boolean;
  observed?: { candidates: number; would_speak: number; closing: boolean };
  /** Whom it was asked about, with their labels, and the answers: for the places waiting behind an Agent's line (`placesToCheck`). */
  options: ReadonlyArray<{ id: string; label: string }>;
  answers: ReadonlyMap<string, Answer> | null;
  room: Array<{ name: string; owner: string; persona: string }>;
}
const NOTHING_SAID: Verdict = { picks: [], quiet: false, closing: false, options: [], answers: null, room: [] };

/** The lines this process is asking the judge about, by conversation and line. The next line's decision needs what the ones before it came
 * to and takes the same answer: asked again, three quick lines in a room of six would fill the judge's places in flight for everybody. A
 * restart, or another process, finds nothing here and asks. */
const asking = new Map<string, Promise<Verdict | null>>();

/**
 * Two short transactions, each taking the conversation then the group. Never hold either over a model call. The post has
 * already taken its speaker off the list; a person's line has taken nobody off it. Leave them there, with no turn due, until this
 * line is decided. A crash leaves both the debts and a time at which another worker can take over. Keep the exact database
 * time as text: a JavaScript Date would drop the microseconds that distinguish two leases. Allow one timeout for the
 * concurrent calls about these lines, then, after an Agent's line, one per possible head. Only candidates judged on this line can lose a
 * place, so even a long list cannot keep another worker waiting past the candidate limit after a crash.
 *
 * What people's lines do to the list (ask, take back, end) is applied in the order they were said, never in the order the judgements come
 * back: the newest line is decided together with every line of a person's before it that nobody has decided yet. Each has the judge's own time
 * limit and no more, so the wait is bounded. A line whose judgement comes before the next one's is applied at once, and the newest decides
 * when somebody speaks. An Agent's line that a person's has overtaken is not decided at all: that line ends what other Agents asked for.
 * `PROACTIVE.transcriptMessages`: how far back a decision looks, also here.
 *
 * A line that has lost its words meanwhile (recalled, or removed by an operator) says nothing to answer: no judgement is spent on it, one that
 * was on its way when it went counts for nothing, and it neither makes a place nor ends one, a person's too; but it is settled like any other
 * line, so whoever still owes an earlier one goes on. An Agent's line where a person has asked
 * for quiet (`start_due_at` null until one writes again) is settled in the same way: a timer's moment comes there, and nobody takes it up.
 *
 * Only a newer LINE supersedes the question, never a notice. A changed audience invalidates a draft but does not unask the question.
 * Re-read the surviving debts, stays and stops at the end, including a stop already followed by a resume. A new stay cannot
 * owe an answer to a line before the Agent joined, even if the old stay had the same principal id.
 */
export async function decideGroup(deps: FriendsWorkerDeps, at: { conversationId: string; seq: number }): Promise<Date | null> {
  const { db, config } = deps;
  const { conversationId: id, seq } = at;
  if (!groupsOn(config)) return null;
  const timeout = config.judge ? config.judge.timeoutMs * Math.max(1, config.judge.channels.length) : 0;
  const snapshot = await db.tx(async (t) => {
    if (!(await lockConversation(t, id))) return null;
    const group = (await t.query<{ lease: string; judged: number; waiting: string[]; causes: Record<string, GroupCause>; hushed: boolean }>(
      `update agent_groups g set judge_at = clock_timestamp() + make_interval(secs =>
           ($3::double precision * (1 + case when p.kind = 'human' then 0 else least(cardinality(g.waiting), $5) end) + $4::double precision) / 1000)
         from messages m join principals p on p.id = m.sender_id
        where g.conversation_id = $1 and m.conversation_id = $1 and m.seq = $2 and m.kind in ('text', 'file', 'forward')
          and not g.fused and g.judge_at <= now() and g.judged_seq < $2 and not exists (
            select 1 from messages n where n.conversation_id = $1 and n.seq > $2 and n.kind in ('text', 'file', 'forward'))
        returning g.judge_at::text as lease, g.judged_seq::float8 as judged, g.waiting, g.causes, g.start_due_at is null as hushed`,
      [id, seq, timeout, config.friends.pollMs, GROUP_ASKED],
    )).rows[0];
    if (!group) return null;
    const { rows } = await t.query<Line & { owner: string; removed: boolean }>(
      `select m.seq::float8 as seq, coalesce(p.owner_id, p.id) as owner, m.removed_at is not null as removed, ${LINE_COLUMNS}
         from (select seq from messages where conversation_id = $1 and kind in ('text', 'file', 'forward') and seq > $2 and seq <= $3 order by seq desc limit $4) recent
         join messages m on m.conversation_id = $1 and m.seq = recent.seq join principals p on p.id = m.sender_id
        where m.seq = $3 or p.kind = 'human' order by m.seq`,
      [id, group.judged, seq, config.proactive.transcriptMessages],
    );
    const everybody = await groupRoster(t, id);
    const namesakes = await namesakesHere(t, id);
    const lines: Array<(typeof rows)[number] & { roster: Member[]; picked: string[]; called: string[]; ranked: ReturnType<typeof answerers> }> = [];
    for (const line of rows) {
      lines.push({ ...line, roster: everybody.filter((m) => m.joined < line.seq), picked: putTo(everybody, line), called: calledIn(everybody, line), ranked: answerers(everybody, line, await shutTo(t, id, line), namesakes) });
    }
    return { ...group, lines, people: await groupPeople(t, id), namesakes };
  });
  if (!snapshot) return null;
  const { lines, lease, namesakes } = snapshot;
  const watchers = snapshot.people.filter((m) => m.watching).map((m) => callName(m, namesakes));

  // One reservation under this lease, extended for each line in turn: a restart pays only the increase. A refusal leaves out the calls it
  // was for and undoes none before them. The post has its ordinary reservation first, and the keys are disjoint.
  let reserved = 0;
  let last: Promise<unknown> = Promise.resolve();
  const reserve = (owner: string, calls: number) => {
    const mine = last.then(async () => {
      const refusal = await reserveGroupJudgement(deps, owner, id, lease, reserved + calls);
      if (refusal === null) reserved += calls;
      return refusal;
    });
    last = mine;
    return mine;
  };

  /** Null: it was never asked, because by then the list was no longer this call's to decide. Whoever has it now asks. */
  const hear = async (line: (typeof lines)[number]): Promise<Verdict | null> => {
    const spent = new Map<string, boolean>();
    const options: typeof line.ranked = [];
    const now = new Date();
    // An Agent needs company to speak: another Agent, or a person with a seat here. Somebody only watching is neither.
    if (line.roster.length >= 2 || snapshot.people.some((m) => !m.watching)) {
      for (const member of line.ranked) {
        // The same question can be an owner's own for one candidate and use the friend share for
        // another. An Agent asking on its owner's behalf still spends the share, even among siblings.
        if (!spent.has(member.ownerId)) {
          spent.set(member.ownerId, !isOwners(line, member) && await friendSpent(db, config, member.ownerId, now));
        }
        if (!spent.get(member.ownerId)) options.push(member);
        else if (member.named) await tellFriendSpent(deps, { conversationId: id, agentId: member.id, ownerId: member.ownerId });
        if (options.length === GROUP_ASKED) break;
      }
    }
    // No candidates, no transcript, no room in the bucket and a failed or partial call all reach the SAME final write.
    // Without an answer nobody who owes a person one loses their place, after a person's line or an Agent's.
    const shown = options.length ? await continueLines(db, id, line.seq, config.proactive, namesakes) : null;
    const forwarded = shown?.latest.forwarded === true;
    const rules = rulesFor(config.friends, { picked: line.picked, called: line.called, forwarded }, options);
    const requests = groupQuestions(options, line.human, rules);
    const room = line.roster.map((m) => ({ ...m, name: callName(m, namesakes), owner: callName({ id: m.ownerId, name: m.owner, handle: m.ownerHandle }, namesakes) }));
    const refusal = shown && await reserve(line.owner, requests.length);
    if (refusal === "unread") return null;
    // Keep the answers we got even if another candidate's call failed altogether.
    const replies = shown && refusal === null
      ? await Promise.all(requests.map(({ x, questions }) => askFriendJudge(deps, groupState(room, watchers, shown, x), questions)))
      : null;
    const answers = replies ? new Map(replies.flatMap((reply) => reply ? [...reply] : [])) : null;
    // An Agent that does not take part by itself answers what is put to it, and volunteers nothing.
    return {
      ...decideLine(options, answers, line.human, rules, line.called), options, answers, room,
      // (A 「谢谢，再见」 that somebody else said ends nothing here.)
      quiet: line.human && toldToStop(answers, config.friends) === true, closing: line.human && !forwarded && closes(answers, config.friends),
    };
  };
  const heard = await Promise.all(lines.map(async (line) => {
    if (line.removed || (snapshot.hushed && !line.human)) return NOTHING_SAID;
    const key = `${id}:${line.seq}`;
    const shared = line.seq < seq ? await asking.get(key) : undefined;
    if (shared) return shared;
    const mine = hear(line).finally(() => { if (asking.get(key) === mine) asking.delete(key); });
    asking.set(key, mine);
    return mine;
  }));
  const verdicts = heard.filter((v) => v !== null);
  if (verdicts.length < lines.length) return null;

  const newest = lines.at(-1)!, { picks, options, answers, room, observed } = verdicts.at(-1)!;
  const unasked = newest.roster.filter((m) => !m.proactive && !newest.picked.includes(m.id)).map((m) => ({ id: m.id, label: callName(m, namesakes) }));
  const checks = placesToCheck({ seq, person: newest.human, picks, options, answers, unasked }, snapshot);
  const redundant = new Set<string>();
  if (checks.length) {
    const byLine = await waitingLines(db, id, seq, new Set(checks.map((m) => m.origin)), config.proactive, namesakes);
    // Only a definite no brings the next Agent to the front without an intervening reply.
    // Extend the same reservation one call at a time so a refusal keeps this place and everyone behind it
    // without undoing an earlier no.
    for (const { agent, x, origin, discuss } of checks) {
      const question = byLine.get(origin);
      if (!question || (discuss && oneVoice(await writtenSince(db, id, origin), origin)) || await reserve(newest.owner, 1) !== null) break;
      const answer = await askFriendJudge(deps, groupState(room, watchers, question, x), [waitingQuestion(x)]);
      if (!nothingToAdd(answer, config.friends, discuss)) break;
      redundant.add(agent);
    }
  }
  const decision = await db.tx(async (t) => {
    if (!(await lockConversation(t, id))) return null;
    const current = (await t.query<{ waiting: string[]; causes: Record<string, GroupCause>; judged: number; overtaken: boolean }>(
      `select g.waiting, g.causes, g.judged_seq::float8 as judged, newer.line as overtaken
         from agent_groups g, (select exists (select 1 from messages where conversation_id = $1 and kind in ('text', 'file', 'forward') and seq > $3) as line) newer
        where g.conversation_id = $1 and not g.fused and case when newer.line then $4 and g.judged_seq < $3 else g.judge_at = $2 end for update of g`,
      [id, lease, seq, newest.human],
    )).rows[0];
    if (!current) return null;
    // Who can owe an answer, to a line after they came in and after their last stop here.
    const present = (await t.query<{ id: string; since: number }>(
      `select m.principal_id as id, greatest(m.joined_seq, (
                select max(s.seq) from messages s where s.conversation_id = $1 and s.seq > $2 and s.kind = 'system'
                   and s.body ->> 'event' = 'friend_paused' and s.body ->> 'agentId' = m.principal_id::text))::float8 as since
         from memberships m
        where m.conversation_id = $1 and m.left_seq is null and not m.group_stopped
          and exists (select 1 from memberships b where b.conversation_id = $1 and b.left_seq is null
                      and b.role = 'speaker' and b.principal_id <> m.principal_id)`, [id, lines[0]!.seq],
    )).rows;
    const since = new Map(present.map((m) => [m.id, m.since]));
    const gone = await removedOf(t, id, lines.map((line) => line.seq));
    const said = verdicts.map((verdict, i) => (gone.has(lines[i]!.seq) ? NOTHING_SAID : verdict));
    let { waiting, causes } = current, dropped = 0;
    // What an Agent has answered here so far: nobody can post while this decision has the list.
    const settled = said.some((v) => v.closing) ? await answeredHere(t, id, causes) : undefined;
    for (const [i, line] of lines.entries()) {
      // Another call can have applied the earlier ones by now.
      if (line.seq <= current.judged) continue;
      const verdict = said[i]!;
      // Files without a word ask for nothing that could be judged, and whoever sends them here means somebody to look all the same: one does,
      // when nothing was said since (that says what they are for) and nobody owes a person an answer already, who then sees them too.
      const picks = line.human && !line.text.trim() && line === newest && !current.overtaken && !verdict.picks.length
        && !waiting.some((agent) => owesPerson(causes[agent])) ? bestSuited(verdict.options, verdict.answers) : verdict.picks;
      // (One taken back leaves the list as it was. A person's line ends what Agents asked of each other: not one nobody can read any more.)
      const after = gone.has(line.seq) ? { waiting, causes: {}, dropped: 0 }
        : placesAfter({ seq: line.seq, person: line.human, quiet: verdict.quiet, settled: verdict.closing ? settled : undefined, picks, wrote: line.wrote }, { waiting, causes }, line === newest ? redundant : new Set());
      waiting = after.waiting.filter((agent) => (since.get(agent) ?? Infinity) < line.seq);
      causes = Object.fromEntries(Object.entries({ ...causes, ...after.causes }).filter(([agent]) => waiting.includes(agent)));
      dropped += after.dropped;
    }
    return { due: await writeList(t, config, id, { waiting, causes }, seq, { quiet: said.at(-1)!.quiet, overtaken: current.overtaken }), dropped };
  });
  // An interjection can win the conversation lock during any call. Count only places the
  // committed decision actually removed, once, even when the database retried that transaction.
  if (!decision) return null;
  if (observed || decision.dropped) deps.log.info({ metric: "group_talk_observed", ...observed, dropped: decision.dropped }, "possible replies to an Agent");
  return decision.due;
}

/** The list as the lines up to `seq` leave it, and when its first turn is due. `overtaken`: a newer line has its own lease, and decides when
 * somebody speaks. `quiet`: told to be quiet last, nobody brings anything up here until a person writes again, however long that takes. */
async function writeList(t: Tx, config: Pick<Config, "friends">, id: string, list: Places, seq: number, { quiet, overtaken }: { quiet: boolean; overtaken: boolean }): Promise<Date | null> {
  const { rows } = await t.query<{ turn_at: Date | null }>(
    `update agent_groups set waiting = $2::uuid[], causes = $3::jsonb, redraft = false, judged_seq = $4,
            judge_at = case when $5 then judge_at end, judge_reserved = case when $5 then judge_reserved else 0 end,
            turn_at = case when not $5 and cardinality($2::uuid[]) > 0 then now() + make_interval(secs => $6::double precision / 1000) end,
            start_due_at = case when $7 and not $5 then null else start_due_at end
      where conversation_id = $1 returning turn_at`,
    [id, list.waiting, JSON.stringify(list.causes ?? {}), seq, overtaken, config.friends.turnDelayMs, quiet],
  );
  return rows[0]?.turn_at ?? null;
}

/**
 * 让 Agent 停下 (runs.ts `haltAgents`): what a person's 「别说了」 comes to, at once and with no judge. As at any words of a person's the
 * draft of the moment is void (`revision`) and so is an opener being chosen (its lease); and the list is the one a request for quiet
 * leaves (`placesAfter`: the timers' moments alone). `seq`, the group's newest line: whatever is still being judged is settled by this, so
 * neither that judgement nor the turn that posted the line a moment ago starts the next one. A group on its far fuse goes on resting. The
 * caller holds the conversation and ends the runs.
 */
export async function hushGroup(t: Tx, config: Pick<Config, "friends">, id: string, seq: number): Promise<void> {
  const { rows: [before] } = await t.query<{ waiting: string[]; causes: Record<string, GroupCause> }>(
    "update agent_groups set revision = revision + 1, start_lease_until = null, start_lease_token = null where conversation_id = $1 returning waiting, causes", [id],
  );
  if (!before) return;
  await writeList(t, config, id, placesAfter({ seq, person: true, quiet: true, picks: [], wrote: null }, before, new Set()), seq, { quiet: true, overtaken: false });
}

/**
 * A look without locks. Take out busy owners BEFORE the limit: otherwise fifty of one owner's groups can starve every other
 * owner while a single pair runs or a visitor waits to be claimed. The owner's place is checked again under the account lock.
 * A queued run can also be cancelled globally, outside the conversation (pause, disable). With neither a run nor a judgement
 * left, its head with no due time is for queueGroup to take off, even if that owner has since become busy or resumed the Agent.
 */
export async function dueGroups(q: Queryable, now: Date | null, limit: number): Promise<string[]> {
  const { rows } = await q.query<{ conversation_id: string }>(
    `select g.conversation_id
       from agent_groups g join principals p on p.id = g.waiting[1]
      where not ${rests("g")} and g.judge_at is null
        and not exists (select 1 from agent_runs r where r.conversation_id = g.conversation_id
                        and r.agent_group_revision is not null and r.status in ('queued', 'running'))
        and (g.turn_at is null or (g.turn_at <= coalesce($1::timestamptz, now())
          and not exists (select 1 from agent_runs r where r.owner_id = p.owner_id
                            and ((${FRIEND_TURN_SQL} and r.status in ('queued', 'running'))
                              or (r.purpose = 'reply' and r.lane = 'others' and r.status = 'queued')))))
      order by g.turn_at nulls first, g.conversation_id limit $2`, [now, limit],
  );
  return rows.map((r) => r.conversation_id);
}

/**
 * One due turn (the group's counterpart to turns.ts queueTurn). Lock order: the conversation, the speaker's Agent, the
 * group's row, then the owner's account. The conversation alone serialises every change of the list, including a post or
 * a redraft written before its run ends. Never hold two owners' accounts. A busy owner keeps the turn, a spent or missing
 * speaker gives way. Only the one Agent that will actually speak gets a run.
 */
export async function queueGroup(t: Tx, config: Config, id: string, now: Date | null): Promise<Queued> {
  if (!groupsOn(config)) return null;
  const c = await lockConversation(t, id);
  if (!c || c.closedAt) return null;
  const active = await t.query(
    "select 1 from agent_runs where conversation_id = $1 and status in ('queued', 'running') limit 1", [id],
  );
  if (active.rowCount) return { waits: "active" };
  const turn = (await t.query<{ revision: number; first: string; successor: string | null; causes: Record<string, GroupCause>; redraft: boolean; cancelled: boolean }>(
    `select revision, waiting[1] as first, waiting[2] as successor, causes, redraft, turn_at is null as cancelled
       from agent_groups g where conversation_id = $1 and not ${rests("g")} and judge_at is null and cardinality(waiting) > 0
        and (turn_at is null or turn_at <= coalesce($2::timestamptz, now()))`, [id, now],
  )).rows[0];
  if (!turn) return null;

  // A global cancellation holds the Agent and run, never this conversation. Taking it there would reverse the lock order.
  // Finish that cancellation here. If somebody else is next, lock that Agent BEFORE touching the group row so we can
  // queue the successor in this same pass, in exactly the usual order. No redraft passes from one speaker to another.
  const speakerId = turn.cancelled ? turn.successor : turn.first;
  const agent = speakerId === null ? null : await lockAgent(t, speakerId, id);
  // (A moment ended so takes nothing with it that its Agent owed before.)
  if (turn.cancelled) {
    const ended = turn.causes[turn.first];
    await skipGroupHead(t, { conversationId: id, agentId: turn.first }, turn.revision, ended?.why === "timed" ? onlyMoment(ended) : null);
  }
  if (!agent) return { dropped: "agent" };
  const speaker = { conversationId: id, agentId: agent.id, ownerId: agent.ownerId };
  const { revision } = turn;
  const skip = () => skipGroupHead(t, speaker, revision);
  const cause = turn.causes[agent.id];
  const moment = cause?.why === "timed";
  if (!agent.model || (!agent.proactive && !moment && cause?.why !== "called" && cause?.why !== "addressed") || await groupSpeaks(t, config, speaker, turn.revision)) {
    await skip();
    return { dropped: "agent" };
  }
  // A timer's moment: the fact its turn is made from, read from the timer now. Stopped meanwhile, or set to another time, it has nothing to
  // say, and only the place of that moment goes.
  let timed: Timed | null = null;
  if (moment) {
    const timer = await lockTimer(t, cause.timer!), at = timer?.state === "on" ? timer.next_at : null;
    if (!timer || !at || at.toISOString() !== cause.at) {
      await skipGroupHead(t, speaker, revision, onlyMoment(cause));
      return { dropped: "ended" };
    }
    timed = await timedAt(t, timer, at, now ?? new Date());
  }
  // Only the first speaker had a run to stop when the person recalled a question to several Agents (or an operator removed it). What is left
  // of this place is due at once.
  if ((await takenBack(t, id, cause)).size) {
    await skip();
    return { dropped: "ended" };
  }
  // Each waiting place keeps its own cause. A later speaker and a change of seats can both leave
  // this debt standing. Charge by the person who actually wrote that line, as admission does below.
  const author = cause?.writer === "person" ? (await t.query<{ own: boolean }>(
    "select sender_id = $3 as own from messages where conversation_id = $1 and seq = $2", [id, cause.seq, agent.ownerId],
  )).rows[0] : undefined;
  // The turn reads what everybody it answers can see (port-impl.ts `friendPlan`). A question from before the one who asked the newer line came
  // in is out of its sight: it stays on the list, and this turn is about the rest.
  let about = moment ? onlyMoment(cause) : cause;
  if (cause?.writer === "person" && (cause.older || askedOf(cause).length > 1)) {
    let from = await causeLine(t, id, askedOf(cause));
    // Asked again by an Agent that was answering somebody who came in later: they cannot see the question it owes, which is another
    // person's. It is answered by what that person sees, as if it had not been asked again.
    if (cause.seq <= from) {
      about = { ...cause, asked: seqsOf(cause) };
      from = await causeLine(t, id, seqsOf(cause));
    }
    about = without(about, new Set(seqsOf(cause.older).filter((seq) => seq <= from)));
  }
  const room = await friendRoom(t, config, agent.ownerId, moment || author?.own);
  if (room === "spent") {
    await skip();
    return { spent: speaker };
  }
  if (room) return { waits: room };
  const made = await t.query<RunRow>(
    `insert into agent_runs as r (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by,
                                 caller_id, lane, asker_ids, call_seqs, agent_group_revision, friend_redraft, group_cause, origin_seq, timed)
     values ('reply', $1, $2, $3, 'queued', $4, $7, null, $10, null, '{}'::bigint[], $5, $6, $8::jsonb, $9, $11::jsonb) returning ${RUN_COLUMNS}`,
    [id, agent.id, agent.ownerId, c.seq, turn.revision, (!turn.cancelled && turn.redraft) || null,
      timed ? "timed" : cause?.writer === "person" ? "human" : cause?.writer ?? "agent", about ? JSON.stringify(about) : null,
      cause?.why === "opening" ? cause.seq : null, timed ? "own" : "proactive", timed && JSON.stringify(timed)],
  );
  await t.query("update agent_groups set turn_at = null where conversation_id = $1", [id]);
  return { queued: { ownerId: agent.ownerId, conversationId: id, run: toWireRun(made.rows[0]!) } };
}

/** The cause of a timer's moment without its Agent's other place under it: what its turn is about, and all that goes with it. */
const onlyMoment = ({ older: _, ...moment }: GroupCause): GroupCause => moment;

/** A timer's moment put into the list of its group (`withMoment`), under the conversation's lock; false: later. It is due at once, unless
 * somebody is speaking or a line is being judged: then it is when they are done. */
export async function placeMoment(t: Tx, run: { conversationId: string; agentId: string }, cause: GroupCause): Promise<boolean> {
  const group = (await t.query<{ waiting: string[]; causes: Record<string, GroupCause>; speaking: boolean }>(
    `select waiting, causes, judge_at is null and cardinality(waiting) > 0 and (turn_at is null or redraft) as speaking
       from agent_groups where conversation_id = $1 for update`, [run.conversationId],
  )).rows[0];
  const after = group && withMoment(group, run.agentId, cause, group.speaking);
  if (!after) return false;
  await t.query(
    `update agent_groups set waiting = $2::uuid[], causes = $3::jsonb, turn_at = case when $4 then turn_at when judge_at is null then now() end
      where conversation_id = $1`, [run.conversationId, after.waiting, JSON.stringify(after.causes), group.speaking],
  );
  return true;
}

/** Which of the lines `seqs` have lost their words (recalled, or removed by an operator). */
async function removedOf(q: Queryable, id: string, seqs: readonly number[]): Promise<Set<number>> {
  const { rows } = await q.query<{ seq: number }>(
    "select seq::float8 as seq from messages where conversation_id = $1 and seq = any($2::bigint[]) and removed_at is not null", [id, seqs],
  );
  return new Set(rows.map((r) => r.seq));
}

/** Which of the lines a place answers have lost their words since. */
const takenBack = async (q: Queryable, id: string, cause: GroupCause | null | undefined): Promise<Set<number>> =>
  cause?.writer === "person" ? await removedOf(q, id, seqsOf(cause)) : new Set();

/**
 * Conversation already locked, then the group. Only a turn in this revision can pay the first debt, and never while the last
 * text is still being judged. A redraft belongs to the old head alone and never passes to the next speaker. A line taken back takes only its
 * own question with it: a head that owed another one too (`GroupCause.older`) keeps its place and answers what is left. `turn`: the cause of
 * the turn that has ended; what the place holds beside it goes back behind the others, as after an answer (`groupPosted`).
 */
async function skipGroupHead(t: Tx, run: { conversationId: string; agentId: string }, revision: number, turn: GroupCause | null = null): Promise<void> {
  const head = (await t.query<{ cause: GroupCause | null }>(
    `select causes -> waiting[1]::text as cause from agent_groups g
      where conversation_id = $1 and waiting[1] = $2 and revision = $3 and not ${rests("g")} and judge_at is null for update`,
    [run.conversationId, run.agentId, revision],
  )).rows[0];
  if (!head) return;
  const gone = await takenBack(t, run.conversationId, head.cause);
  const over = seqsOf(turn ?? head.cause), again = over.some((seq) => gone.has(seq));
  const left = without(head.cause, again ? gone : new Set([...gone, ...over]));
  await t.query(
    `update agent_groups set redraft = false, waiting = case when $2 then waiting else waiting[2:] || $3::uuid[] end,
            causes = (causes - waiting[1]::text) || $4::jsonb,
            turn_at = case when $2 or cardinality(waiting[2:] || $3::uuid[]) > 0 then now() end
      where conversation_id = $1`,
    [run.conversationId, again && left !== undefined, left ? [run.agentId] : [], JSON.stringify(left ? { [run.agentId]: left } : {})],
  );
}

/** Under the conversation, Agent and run locks, in that order. A pair has no group revision. Do not infer a post from a run's
 * status: an empty answer, an admission refusal and a guard hit have different statuses and none paid the debt by posting.
 * A due time here means the guard already arranged the one redraft, even if the process died immediately afterwards. */
export async function finishGroupTurn(t: Tx, run: { id: string; conversationId: string; agentId: string }): Promise<void> {
  const taken = await t.query<{ revision: number; cause: GroupCause | null }>(
    `select g.revision, r.group_cause as cause from agent_runs r join agent_groups g on g.conversation_id = r.conversation_id
      where r.id = $1 and r.agent_group_revision = g.revision and g.waiting[1] = r.agent_id and g.turn_at is null`,
    [run.id],
  );
  if (taken.rows[0]) await skipGroupHead(t, run, taken.rows[0].revision, taken.rows[0].cause);
}

/** Why a line was not posted: a note's own words in it, a note given away, the notes moved meanwhile, or nobody there to check it. */
export type WithheldFor = "verbatim" | "reveals" | "changed" | "unchecked";

/** The conversation, the Agent, then the group, as for a post. Leave the first hit due for the same Agent; a second hit
 * ends only that Agent's turn, and so does a line nobody could check: a new draft would meet the same end and be paid for again. Nobody is told if a stop, interjection or change of audience got here first. */
export async function groupWithheld(t: Tx, config: Config, run: { id: string; agentId: string; conversationId: string }, revision: number, kind: WithheldFor): Promise<"redraft" | "tell" | "gone"> {
  await lockAgent(t, run.agentId, run.conversationId);
  if (await groupSpeaks(t, config, run, revision)) return "gone";
  const draft = (await t.query<{ friend_redraft: boolean | null; group_cause: GroupCause | null }>(
    "select friend_redraft, group_cause from agent_runs where id = $1 and status = 'running' and interrupted is null", [run.id],
  )).rows[0];
  if (!draft) return "gone";
  if (draft.friend_redraft || kind === "unchecked") {
    await skipGroupHead(t, run, revision, draft.group_cause);
    return "tell";
  }
  await t.query("update agent_groups set turn_at = now(), redraft = true, redraft_kind = $2 where conversation_id = $1", [run.conversationId, kind]);
  return "redraft";
}

/** The answer removes just its own debt. No further turn becomes due until this answer, too, has been judged. Count real messages,
 * never a pull, stop or rename. The caller holds the conversation and Agent, then the run and group. An owner's interjection
 * lifts the fuse in its own transaction. The group is quiet from this line on. Only words that answer somebody begin the waits
 * afresh: after an opener (`start`) that nobody takes up the next look still comes later than the last one did. A question this turn could
 * not see (`queueGroup`) is not paid by it: that one goes back behind the others. Where a person last asked for quiet (`start_due_at` null)
 * that stays so, and a group that rested already goes on resting without being told so again. */
export async function groupPosted(t: Tx, config: Config, run: { id: string; conversationId: string; agentId: string }): Promise<StoredMessage | null> {
  const turn = (await t.query<{ cause: GroupCause | null; place: GroupCause | null; rested: boolean }>(
    `select r.group_cause as cause, g.causes -> r.agent_id::text as place, g.fused as rested
       from agent_runs r join agent_groups g on g.conversation_id = r.conversation_id where r.id = $1`, [run.id],
  )).rows[0];
  const left = turn?.cause ? without(turn.place, new Set(seqsOf(turn.cause))) : undefined;
  // Count two halves of one turn once towards the fuse, including on later lines.
  const { rows } = await t.query<{ fused: boolean }>(
    `update agent_groups set waiting = waiting[2:] || $3::uuid[], causes = (causes - waiting[1]::text) || $4::jsonb, turn_at = null, redraft = false,
       judge_at = now(), judge_reserved = 0, start_due_at = case when start_due_at is not null then now() end, start_lease_until = null, start_lease_token = null,
       start_backoff = case when causes -> waiting[1]::text ->> 'why' = 'start' then start_backoff else 0 end, fused = (
       select count(*) filter (where p.kind = 'agent') >= $2
        from (select m.sender_id from messages m where m.conversation_id = $1 and m.kind in ('text', 'file', 'forward')
                and not exists (select 1 from agent_runs f where f.id::text = m.client_txn and f.agent_id = m.sender_id
                                and f.conversation_id = m.conversation_id and f.follow_up_of is not null)
               order by m.seq desc limit $2) recent
       join principals p on p.id = recent.sender_id)
     where conversation_id = $1 returning fused`,
    [run.conversationId, config.friends.fuse, left ? [run.agentId] : [], JSON.stringify(left ? { [run.agentId]: left } : {})],
  );
  if (!rows[0]?.fused) return null;
  await t.query("update agent_groups set waiting = '{}', causes = '{}', judge_at = null where conversation_id = $1", [run.conversationId]);
  return turn?.rested ? null : appendSystem(t, run.conversationId, { event: "agent_group_fused", actorId: run.agentId, agentId: run.agentId });
}

/** A yes spends no waiting place. Put back only the speaker and the reason for that
 * turn, all it answered (`spoken`), on top of what it has not answered yet (`groupPosted`), without revisiting a single other member's debt. The regular keeper then makes
 * the run, including its checks for membership, pace and the appropriate owner's share.
 * On refusal roll back the attempted handoff so the keeper's decision stands. */
export async function finishSpeaking(t: Tx, config: Config, run: { id: string; conversationId: string; agentId: string }, revision: number, seq: number) {
  const place = (await t.query<{ cause: GroupCause | null; left: GroupCause | null }>(
    `select r.group_cause as cause, g.causes -> r.agent_id::text as left from agent_runs r join agent_groups g on g.conversation_id = r.conversation_id
      where r.id = $1 and g.revision = $2 and not g.fused and g.judge_at is null and g.judged_seq = $3 for update of g`,
    [run.id, revision, seq],
  )).rows[0];
  if (!place) return null;
  await t.query("savepoint speaker");
  await t.query(
    `update agent_groups set waiting = array_prepend($2::uuid, array_remove(waiting, $2::uuid)), turn_at = now(), causes = causes || $3::jsonb
      where conversation_id = $1`,
    [run.conversationId, run.agentId, JSON.stringify(place.cause ? { [run.agentId]: spoken(place.cause, place.left ?? undefined) } : {})],
  );
  const result = await queueGroup(t, config, run.conversationId, null);
  if (result && "queued" in result) return result.queued;
  await t.query("rollback to savepoint speaker");
  return null;
}
