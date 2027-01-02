import { createHash } from "node:crypto";
import { appendFileSync, existsSync } from "node:fs";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { missedConfirmationSql } from "../src/agents/persona.ts";
import { recentSql } from "../src/agents/activity.ts";
import { everybodyHereSql } from "../src/agents/names.ts";
import { refusedThere } from "../src/agents/context.ts";
import { unaskedSql } from "../src/agents/origin.ts";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { callsForRecall, interruptRuns } from "../src/agents/runs.ts";
import { lockAgent } from "../src/agents/store.ts";
import { attentionAfterSql, unreadAfterSql } from "../src/conversations/attention.ts";
import { STAY_JOIN, VISIBLE_IN_ORDER_JOIN, VISIBLE_JOIN, visibleAfterSql, visibleJoin } from "../src/conversations/store.ts";
import { forwardedTextSql } from "../src/messages/forwarded.ts";
import { attachmentsSql, notReport } from "../src/messages/model.ts";
import { postingRun } from "../src/messages/read.ts";
import { friendNamedSql } from "../src/agents/tell/tool.ts";
import { remarksSaidSql } from "../src/principals/remarks.ts";
import { lookSeenSql, ownerDisabledSql } from "../src/social/reach.ts";
import { accountStandingSql, blockedByReader } from "../src/social/relations.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { seedSocial } from "./helpers/social.ts";


/**
 * Measure ordinary replies and interruptions with errands switched off. A pause or interjection must still lock any errands
 * named by queued tickets before locking runs, even when the lookup finds no rows.
 *
 * The original budgets were measured on the pre-feature commit 070c83b. Changes to those budgets are recorded below.
 * Count every statement sent by the pool through pg.Client.prototype.query, including begin and commit. A locking
 * statement contains for update, for no key update, for share or for key share, regardless of how many rows it locks.
 */
const gateway = scriptedGateway();
// (Integration part 3, item 4: errands are on by default now; this file's world — errands off — is the operator's switch, set explicitly.)
const { app, db } = useApp({ ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: false }) }, { social: { enabled: true } }), models: gateway, agentWorker: false, tools: true });

const FAST = { source: "site", id: "fast" } as const;
const LOCK = /\bfor\s+(no\s+key\s+update|update|key\s+share|share)\b/i;

interface Counted {
  statements: number;
  locks: number;
}

/**
 * A statement's shape: its text with every literal made `?` (quoted strings, numbers not a parameter's) and its white space collapsed —
 * what is the same statement whatever values it was sent with (fix round 2, ruling 10).
 */
const shapeOf = (text: string): string =>
  text
    .replace(/'(?:[^']|'')*'/g, "?")
    .replace(/(?<![$\w])\d+(?:\.\d+)?\b/g, "?")
    .replace(/\s+/g, " ")
    .trim();

/** The set of statement shapes the last `counted` saw, sorted. */
let lastShapes: string[] = [];

/** Everything sent to the database while `fn` runs and until the app is quiet again: how many statements, how many take row locks. */
async function counted(fn: () => Promise<unknown>): Promise<Counted> {
  const texts: string[] = [];
  const original = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
    const q = args[0] as string | { text?: string } | undefined;
    const text = typeof q === "string" ? q : q?.text;
    if (typeof text === "string") texts.push(text);
    return (original as (...a: unknown[]) => unknown).apply(this, args);
  } as typeof original;
  try {
    await fn();
    await app.realtime.idle();
    await new Promise((r) => setTimeout(r, 50));
    await app.realtime.idle();
  } finally {
    pg.Client.prototype.query = original;
  }
  // (To see which statements differ: QUIET_DUMP=<file> appends every statement's first 160 characters to that file.)
  const DUMP = import.meta.url.includes("/.work/base/") ? ".work/base.txt" : ".work/head.txt";
  if (existsSync(".work/quiet-dump.on")) appendFileSync(DUMP,`${texts.map((t) => t.replace(/\s+/g, " ").slice(0, 160)).join("\n")}\n----\n`);
  lastShapes = [...new Set(texts.map(shapeOf))].sort();
  return { statements: texts.length, locks: texts.filter((t) => LOCK.test(t)).length };
}

let txn = 0;
const say = async (who: Actor, conv: string, text: string): Promise<void> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `q${++txn}` });
  if (sent.status !== 201) throw new Error(`say: ${sent.status}`);
};

async function owned(tag: string) {
  const owner = await signUp(app, `q_o_${tag}`);
  const agent = (await mustCreateAgent(app, owner, { handle: `q_bot_${tag}`, name: "小q", model: FAST, persona: "简短地回答。" })) as { id: string; conversationId: string };
  return { owner, agent, own: agent.conversationId };
}

/**
 * Each scenario runs with one worker, no background loop, no memory and no proactive scheduler.
 */
// Measured on 070c83b (2026-11-29). On the lane before fix round 1 (1ccad95) this file printed own 94/24, ownTool 114/28, group
// 125/28, social 120/29 and interjection 20/5 (and a pause through its route 16/5 against 15/4): one `select errand_id` per lock of
// the run (begin's two steps, each extension, the end) and per post, and one `errands … for update` per pause and per interjection.
const BEFORE: Record<string, Counted> = {
  // 2026-12-13: each reply makes one statement more, after its settlement — the run's content-free summary
  // (agents/diagnostics.ts: one update of its own row, no row lock asked for, nothing awaits it). Locks unchanged.
  // 2026-12-24: one statement less wherever a signed-in request is made: its session and login are read together (auth/auth.ts).
  // 2026-12-25: a reply being written is remembered for a page that comes meanwhile (sync/hub.ts `writing`), so with NOBODY connected, as here,
  // the hub now reads what it read as soon as anybody was: whose a running run is (each time it is told), and in the Agent's own
  // conversation the messages it fans out. No lock.
  own: { statements: 92, locks: 24 },
  ownTool: { statements: 113, locks: 28 },
  // (Fix round 3, measured on 070c83b's copy twice, 2026-11-29.)
  ownAsk: { statements: 92, locks: 24 },
  group: { statements: 122, locks: 28 },
  social: { statements: 117, locks: 29 },
  // Both counts include the errand lookup with FOR UPDATE SKIP LOCKED before the active runs are locked.
  pause: { statements: 9, locks: 5 },
  interjection: { statements: 19, locks: 5 },
  // (Fix round 4, item 7, measured on 070c83b's copy twice, 2026-11-29.)
  socialOff: { statements: 7, locks: 3 },
};

/**
 * Compare the set of statement shapes as well as the counts so a replacement cannot hide behind an equal count.
 * KNOWN normalises reviewed text changes against the original shapes. The fingerprints include new statements
 * when a budget changes, including the errand locks for pause and interjection.
 */
const BEFORE_SHAPES: Record<string, string> = {
  // 2026-12-13 (hardening): statement and lock counts are unchanged across every scenario; only two statements'
  // TEXT changed on the send/reply paths — `messages/model.ts` `insertMessage`'s `alert_seats` seats clause
  // (`ms.left_seq is null` via `currentAlertSeatsSql` so Postgres uses `memberships_one_current` under the
  // conversation lock) and `messages/read.ts` `markRead`'s CTE and `returning` clause (also selecting and
  // returning `prev.role, prev.attention_after_seq` so badge corrections key on the seat, not conversation
  // type). `pause` and `socialOff` run neither statement and keep their fingerprints unchanged.
  // 2026-12-20 (recall, others' use, group mentions): measured before and after on the same day — statement and lock counts are
  // unchanged in every scenario; only TEXT changed: agents/context.ts reads skip removed messages (`m.removed_at is null`, three
  // statements), metering/others.ts `othersUsage` returns the charged part beside the total (one statement, as two columns), and
  // agents/runs.ts' group mention read selects the refusal instead of filtering on it (one statement). `pause`, `interjection` and
  // `socialOff` keep their fingerprints.
  // 2026-12-24: a signed-in request reads its session and its login in one statement where it took two (auth/auth.ts): one statement less
  // and one TEXT changed in each of these but `pause` and `socialOff`, which make no request. Locks unchanged.
  // 2026-12-24 (a search of locked words, messages/search.ts): `ownTool`'s search reads one batch of messages where it asked for those that
  // match: one statement for one, so the counts are unchanged; no lock. (Found something, it would read that in one statement more.)
  // 2026-12-31 (a chat is searched by kind and sender too): only that batch's TEXT changed, for it asks whether a message may be found
  // once and passes over those taken back (`findable`). Counts and locks unchanged.
  // 2026-12-25 (a reply being written is remembered, the counts above): the two reads of the hub are new in each of these five; without
  // them each set is the one before (f51bb7579a7e328e, fe73883a44111cd8, 0ff4f16a398effbe, 0a6b4d8d5466652e).
  // 2027-01-02 (群公告, migration 193): a group's scene reads the group's notice beside its name, in the same statement; only that TEXT
  // changed. Counts and locks unchanged.
  // 2027-01-02 (@所有人 rings who only watches, too): `insertMessage`'s `alert_seats` clause asks it beside the seat's role, in every scenario that
  // posts; only that TEXT changed. Counts and locks unchanged.
  own: "cbefafa12352df63",
  ownTool: "d3dc716d8da6f0ff",
  ownAsk: "cbefafa12352df63",
  group: "ba1d04d419f293a5",
  // 2026-12-23 (who may be told what, migration 175): measured before and after — the counts are unchanged and only the TEXT of the two
  // reads of the notes changed (memory/passage.ts `socialNotes`): the owner's room also says which of its notes the person there may be
  // told (`coveredIdsSql`, a subselect of the same statement, no lock), and both return the one stamp the reply records, not three. With
  // the two old texts put back, the set is the one before (07915c72cd2964ff).
  social: "8eb735e7c45b7b0a",
  pause: "cc2fe76c00b69a49",
  interjection: "f469a2f7defe2391",
  socialOff: "64031ddbc4b8d7c7",
};
/**
 * Several attachments in one message, step 0 (design 2026-12-01; integrated by T4). Six statements' TEXT changed on these paths (one of them the
 * search's, which is another since 2026-12-24); each
 * scenario still makes 070c83b's (and 40fd7def's) statement count and lock count, measured equal before these entries were added: own
 * 90/24, ownTool 109/28, ownAsk 90/24, group 121/28, social 116/29, interjection 19/4. None of the new text takes a row lock (no
 * `for update` / `for share` in it). The fragments are written out here as in the source, with only the helpers that are older than
 * albums and used unchanged elsewhere (`VISIBLE_JOIN`, `visibleJoin`, `postingRun`, `notReport`) and T0's `attachmentsSql` spelled by
 * call: any other change to these statements changes the set again.
 */
const MULTIATTACH_KNOWN: ReadonlyArray<readonly [now: string, before: string, why: string]> = [
  // T1, messages/read.ts `toWireForReaders` (S4): the one visibility statement also returns each reader's coverage of a final reply.
  ["posting.shown_notes, covered.coverage from unnest", "posting.shown_notes from unnest", "multiattach T1 (S4): the readers' statement returns the coverage column"],
  [
    ` ${shapeOf(`left join lateral (
         -- What the run behind a FINAL reply (never its \`ack:\`) recorded of the albums it was shown, the entries of this reader's own
         -- albums only, and of those only the ones this reader can see now (an album of theirs, a file message, VISIBLE_JOIN: the reply is
         -- visible already, by the join above). Shaped into counts in TypeScript (\`coverageOf\`); nothing else of the record leaves here.
         select jsonb_agg(x.e order by x.o) as coverage
           from agent_runs cov
          cross join jsonb_array_elements(case when jsonb_typeof(cov.attachment_coverage) = 'array' then cov.attachment_coverage else '[]'::jsonb end)
                with ordinality as x (e, o)
          where m.kind = 'text' and ${postingRun("m", "cov")} and m.client_txn = cov.id::text
            and jsonb_typeof(x.e) = 'object' and lower(x.e ->> 'senderId') = r.reader_id::text
            and exists (select 1 from messages m ${visibleJoin("r.reader_id")}
                         where m.conversation_id = cov.conversation_id and m.kind in ('file', 'forward') and m.sender_id = r.reader_id
                           and m.seq = case when jsonb_typeof(x.e -> 'seq') = 'number' then (x.e ->> 'seq')::numeric end)
       ) covered on true`)}`,
    "",
    "multiattach T1 (S4): the coverage projection's lateral join, read-only, inside the same statement (2026-12-29: of the files of a forward too)",
  ],
  // T2, agents/context.ts `loadPage`: the context's page read.
  [
    ` as text, ${shapeOf(attachmentsSql("m"))} as attachments,`,
    " as text, case when m.seq > $3 then m.body -> ? end as attachment,",
    "multiattach T2 (S11), T4 part 3 item 5: the page reads every file of a message (attachmentsSql) — of a call at or before the line too, recorded, never shown",
  ],
  [
    " case when $14::boolean and m.seq > $3 and m.kind = ? then (select coalesce(array_agg(fa.id::text), ?) from attachments fa where fa.message_id = m.id) end as own_files,",
    "",
    "multiattach T2 fix 2: for a reply offered tools, the page returns a file message's own attachments' ids (a number only for those)",
  ],
  [
    `${shapeOf(`select p.*,
            case when $13::boolean and count(*) over () = $7 and p.seq::bigint = min(p.seq::bigint) over () then (select coalesce(jsonb_agg(jsonb_build_object('seq', m.seq, 'attachments', ${attachmentsSql("m")}) order by m.seq), '[]'::jsonb)
     from messages m ${VISIBLE_JOIN}
    where m.conversation_id = $2 and m.sender_id = $6 and m.kind = 'file' and m.seq > $3 and m.seq < p.seq::bigint and ${notReport("m")}
      and m.seq = any($15::bigint[])) end as unread
       from (`)}`,
    "",
    "multiattach T2 fix 2-3, T4 part 3 item 4: the page is wrapped; a full page's oldest row carries the owner's unread file messages the run was addressed ($13, its calls $15)",
  ],
  [" limit $7) p order by p.seq::bigint desc", " limit $7", "multiattach T2 fix 2: the wrapped page keeps its order"],
  // T2, agents/port-impl.ts `begin`: the admission's update.
  ["ratio_key = $3, attachment_coverage = $4::jsonb where id = $1", "ratio_key = $3 where id = $1", "multiattach T2 fix 1: the admission's update also writes the coverage record (no statement more)"],
  // T5 (step 1, design §4.3), messages/send.ts and messages/model.ts `insertMessage`: a person's send is held to the request its clientTxn
  // was first used for. The lookup of an earlier use returns the stored fingerprint, and the insert writes it — in the SAME two statements
  // (no statement more, no lock more: measured equal after the separate update of the first version was folded into the insert).
  [", m.client_fingerprint from messages m where m.conversation_id = $1 and m.sender_id = $2 and m.client_txn = $3", " from messages m where m.conversation_id = $1 and m.sender_id = $2 and m.client_txn = $3", "multiattach T5: the earlier-use lookup also returns the fingerprint"],
  ["client_txn, mentions, asks_agent, client_fingerprint) select $1, next.seq, $2, $3, $4::jsonb, $5, $6::jsonb, $7, $8 from next", "client_txn, mentions, asks_agent) select $1, next.seq, $2, $3, $4::jsonb, $5, $6::jsonb, $7 from next", "multiattach T5: a person's insert stores the fingerprint in the same statement"],
];
// (The multiattach entries come first: they are written with today's helpers, and an older entry — B3's `notReport` — would otherwise
// rewrite part of them before they are matched.)
/**
 * The first meeting's hello and the persona card (lane fix-onboard, owner 2026-12-04, and its fix round): text changed on these paths, no
 * statement and no lock more (the counts above equal, measured before these entries were added). A column more returned, a predicate
 * more held; none takes a row lock it did not. First: `RUN_COLUMNS` (runs.ts) is spelled inside older entries' text.
 */
const ONBOARD_KNOWN: ReadonlyArray<readonly [now: string, before: string, why: string]> = [
  ["r.dismissed_at, r.greets", "r.dismissed_at", "fix-onboard: RUN_COLUMNS also returns `greets` (WireRun.greets)"],
  ["x.dismissed_at, x.greets, x.lane", "x.dismissed_at, x.lane", "fix-onboard: a member's latest run also returns `greets`"],
  [" and not r.confirms and r.lane <> ?", " and r.lane <> ?", "fix-onboard: a confirmation's reply is never folded into"],
  [" and (r.greets or r.confirms) returning", " and r.greets returning", "fix-onboard: an owner's message also cancels a queued confirmation's reply"],
  ["r.greets, r.confirms, r.owner_retry", "r.greets, r.owner_retry", "fix-onboard: the auto-retry read also returns `confirms`"],
  ["greets, confirms, retry_of", "greets, retry_of", "fix-onboard: the run's state read also returns `confirms`"],
  ["origin_seq is not null as origin, greets, confirms,", "origin_seq is not null as origin,", "fix-onboard: the post's run read also returns `greets` and `confirms`"],
  [" as placed, r.greets is true as greeting,", " as placed,", "fix-onboard fix round (review #6): the page says which row is the greeting"],
  [
    " pp.field as proposal_field, pp.appellation as proposal_appellation, pp.about as proposal_about,",
    " pp.field as proposal_field,",
    "fix-onboard: the page returns a proposal's 称呼 and 关于你",
  ],
  [
    "(m.seq > $3 and (coalesce(r.covers_seq, m.seq) > $3 or r.greets is true))",
    "(m.seq > $3 and coalesce(r.covers_seq, m.seq) > $3)",
    "fix-onboard fix round (review #6): the greeting (covers 0) is read in the first topic",
  ],
];
/**
 * The back office's 停用账号 (task B3, migration 118): each boundary reads `principals.disabled_at` inside a statement that was already made
 * — a column more or a predicate more; no statement more, no lock more (a subquery in a select list or a predicate takes no row lock).
 */
const DISABLE_KNOWN: ReadonlyArray<readonly [now: string, before: string, why: string]> = [
  // (fixcloud: the column is read through principals/active.ts `principalDisabledSql`, `(to_jsonb(p) ->> 'disabled_at') is not null`, so
  // that today's code still answers on a schema 118's Down took it from — the same statements, the same counts and locks, only their text.)
  [" p.avatar_version, ((to_jsonb(p) ->> ?) is not null) as disabled, exists", " p.avatar_version, exists", "B3 (Session): requirePrincipal's one statement also reads the account's disable"],
  [
    // (Written out, not imported: principals/active.ts `runPartyDisabledSql`, pinned here on its own — review H5.)
    shapeOf(
      ", exists (select 1 from principals o where ((to_jsonb(o) ->> 'disabled_at') is not null) and (o.id = agent_runs.owner_id or (o.id = agent_runs.caller_id and agent_runs.errand_step is distinct from 'report'))) as owner_disabled",
    ),
    "",
    "B3 (Admission, Worker), B34 review B2, re-review R1: admitRun's run read and extend's money read also read the disable of the run's owner, or of its caller unless it is a report run (metering/admit.ts `AccountDisabled`, port-impl.ts `extend`)",
  ],
  [
    shapeOf(", exists (select 1 from principals o where o.id = x.caller_id and ((to_jsonb(o) ->> 'disabled_at') is not null)) as caller_disabled"),
    "",
    "B34 review B2: the deferred take's one statement also returns whether the calls' caller is disabled (runs.ts `takeHead`)",
  ],
  [
    "a.deleted_at is not null) and not ((to_jsonb(p) ->> ?) is not null)",
    "a.deleted_at is not null)",
    "B34 review B5: the mention reading's one statement names no disabled person (agents/mentions.ts `namedIn`)",
  ],
  [` or ${shapeOf(ownerDisabledSql("rcha"))}`, "", "B3 (Visibility): reachSql's step 1 also reads the Agent's owner's disable"],
  [` and not ${shapeOf(ownerDisabledSql("rchd"))}`, "", "B3 (Visibility): discoverableSql also reads the Agent's owner's disable"],
  [` and not ${shapeOf(ownerDisabledSql("lka"))}`, "", "B3 (Visibility): lookSeenSql also reads the Agent's owner's disable"],
  ["then null when e.end_cause = ? then ? when e.end_reason = ? then case", "then null when e.end_reason = ? then case", "B3: a person card's close reads the operator's end (errands/store.ts `personCloseSql`)"],
];
const KNOWN: ReadonlyArray<readonly [now: string, before: string, why: string]> = [
  // What a model reads of a forward (messages/forwarded.ts), and that one counts wherever somebody having written does: a kind more in the
  // predicates and one column more of the same row. No statement more, no lock more.
  // (First: the entries below spell these statements as they were.)
  [
    shapeOf("m.seq < p.seq::bigint and m.removed_at is null and m.kind in ('text', 'file', 'forward') and (m.body -> 'fixed')"),
    shapeOf("m.seq < p.seq::bigint and m.removed_at is null and m.kind in ('text', 'file') and (m.body -> 'fixed')"),
    "forwarding: the page read (agents/context.ts), whether it has a predecessor",
  ],
  [
    shapeOf("m.seq < $4::bigint) and m.kind in ('text', 'file', 'forward') and (m.body -> 'fixed')"),
    shapeOf("m.seq < $4::bigint) and m.kind in ('text', 'file') and (m.body -> 'fixed')"),
    "forwarding: the page read",
  ],
  [`${shapeOf("case when m.kind = 'forward' then m.body end as forwarded,")} `, "", "forwarding: the page read, what a forward holds"],
  [
    shapeOf("m.sender_id = $6 and m.kind in ('file', 'forward') and m.seq > $3"),
    shapeOf("m.sender_id = $6 and m.kind = 'file' and m.seq > $3"),
    "forwarding: the page read, the calls' files it did not reach (agents/context.ts `unreadSql`)",
  ],
  [
    shapeOf(`where r.id = $2 and m.kind in ('text', 'file', 'forward') and`),
    shapeOf(`where r.id = $2 and m.kind in ('text', 'file') and`),
    "forwarding: the calls a run answers (agents/context.ts `callsSeen`)",
  ],
  [shapeOf(`coalesce(m.body ->> 'text', ${forwardedTextSql("m")}, '')`), shapeOf("coalesce(m.body ->> 'text', '')"), "the same"],
  // 2026-12-23: the rows of conversations, Agents and errands are locked `for no key update` (conversations/store.ts `lockConversation`): the
  // same locks, as many. (First: an entry below may spell the end of a statement that takes one.)
  ["for no key update", "for update", "a lock no longer holds back whoever only checks a foreign key to the row"],
  // 2026-12-25: whether a social conversation takes a message also hangs on the visitor's own account: two columns of the statement there was.
  [` ${shapeOf(accountStandingSql("case when x.with_person then x.who end"))},`, "", "conversations/store.ts `socialCanSendMany` reads whether the visitor's account is stopped or deleted"],
  // 2026-12-27: a timer's message is posted only while the timer stands: the post's read of its run also says whether a timer made it.
  ["group_look_shown, timed is not null as timed,", "group_look_shown,", "the post's read of its run says whether a timer made it (agents/conversation.ts `postAsAgent`); nothing more is asked where none did"],
  // 2026-12-24: a read marker is written by the statement that writes several people's at once (messages/read.ts `markReads`), of one here.
  [
    shapeOf(`with prev as (
       select a.n, a.seq, ms.id, ms.read_seq, ms.role, ${attentionAfterSql("ms")} as attention_after_seq
         from unnest($1::uuid[], $2::uuid[], $3::bigint[]) with ordinality as a (conversation_id, reader_id, seq, n)
         join memberships ms on ms.conversation_id = a.conversation_id and ms.principal_id = a.reader_id and ms.left_seq is null
        for update of ms
     )
     update memberships ms set read_seq = greatest(prev.read_seq, least(prev.seq, c.seq))
       from prev, conversations c
      where ms.id = prev.id and c.id = ms.conversation_id
      returning prev.n, ms.read_seq, prev.read_seq as previous, c.type, prev.role, prev.attention_after_seq`),
    shapeOf(`with prev as (
       select ms.id, ms.read_seq, ms.role, ${attentionAfterSql("ms")} as attention_after_seq from memberships ms
        where ms.conversation_id = $1 and ms.principal_id = $2 and ms.left_seq is null
        for update
     )
     update memberships ms set read_seq = greatest(prev.read_seq, least($3::bigint, c.seq))
       from prev, conversations c
      where ms.id = prev.id and c.id = ms.conversation_id
      returning ms.read_seq, prev.read_seq as previous, c.type, prev.role, prev.attention_after_seq`),
    "the same row by the same predicate under the same lock — no statement more, no lock more",
  ],
  // (Before the rest: the entries below spell what follows this column of the page's read.)
  [
    " as text, m.mentions, ",
    " as text, ",
    "two of one name: the context's page read also returns whom a line's text means (agents/context.ts `loadPage`), so that a mention of one of two says which (agents/names.ts `sayWhich`) — a column more, no statement more, no lock more",
  ],
  // 用上了 on as shipped (2026-12-23): the fan-out's read says whether a reply of the owner's own conversation carries a mark (messages/read.ts
  // `marks`) — a column more on a statement already made; what the mark says is asked only when there is one, and none is here.
  [shapeOf(", c.type = 'agent' and exists (select 1 from note_uses nu where nu.message_id = m.id) as marked"), "", "the posting run's read also says whether the reply carries a 用上了 mark"],
  [", posting.marked", "", "the same, handed out"],
  // 2026-12-23: what this route's vendor refused is left out of the page, and of its quotes (context.ts `refusedThere`); one predicate more on
  // each of two reads already made, whose one subquery is answered once for the whole statement.
  [
    ` ${shapeOf(`and (m.seq = any($9::bigint[]) or m.seq = any($15::bigint[]) or not m.seq <@ ${refusedThere("$16")})`)}`,
    "",
    "the page's read leaves out what the model's vendor refused here",
  ],
  [` ${shapeOf(`and not m.seq <@ ${refusedThere("$6")}`)}`, "", "the read of what is quoted leaves it out too"],
  // 2026-12-23: a call whose message was recalled or removed no longer stands (runs.ts `callRefusedSql`); one predicate more, nothing else.
  ["(m.removed_at is not null or ", "(", "a group's call falls with its message"],
  [
    shapeOf(`, exists ( select 1 from messages s where s.conversation_id = $3 and s.seq = any(coalesce($4::bigint[], ${callsForRecall})) and s.removed_at is not null) as input_removed`),
    "",
    "Recall checks the private tool inputs' sources in the post's run read, under the existing conversation lock.",
  ],
  ["as errand_thread_seq from agent_runs r where id = $1", "as errand_thread_seq from agent_runs where id = $1", "The post's run is aliased for callsForRecall."],
  [
    " and (q.held_back_on is null or not exists ( select ? from agents a where a.principal_id = q.agent_id and a.model_source = ? and a.site_model_id = any($9::text[])))",
    "",
    "A queued reply now priced at zero can pass its old wallet mark in the same claim.",
  ],
  [
    " or (r.source = ? and r.input_micro_per_token = ? and r.output_micro_per_token = ?)",
    "",
    "The existing nominal count includes site calls admitted at zero.",
  ],
  ["select status, interrupted, stop_asked, lane, caller_id, covers_seq::text as covers,",
    "select status, interrupted, lane, caller_id, covers_seq::text as covers,",
    "posting reads the accepted stop in the same statement under the Agent lock"],
  // 161. These existing reads distinguish a typed owner message from a textless tap.
  [shapeOf(`, (select bool_and(m.kind = 'tap') from messages m join principals p on p.id = m.sender_id
    where m.conversation_id = agent_runs.conversation_id and m.seq = any(coalesce(agent_runs.call_seqs, array[agent_runs.covers_seq]))
      and p.kind = 'human') as tap_only`), "", "the locked run read identifies tap-only assignments even after rollback"],
  [shapeOf(`array(select m.seq::text from messages m where m.conversation_id = r.conversation_id and m.seq = any(r.call_seqs)
    and m.sender_id = r.owner_id and m.kind in ('text', 'file') order by m.seq) as typed,`) + " ", "", "errands read the owner's actual typed calls"],
  [" and exists(select ? from messages m where m.conversation_id=$2 and m.seq=external_deferred_asks.message_seq and m.kind in (?,?))", "", "deferred external calls require a typed message"],
  ["c.root_call_id, exists(select ? from messages m where m.conversation_id=c.conversation_id and m.seq=c.seq and m.sender_id=c.caller_id and m.kind in (?,?)) as typed, (select rl.act", "c.root_call_id, (select rl.act", "external waiting checks the original author and kind"],
  ["and m.sender_id = r.owner_id and m.kind in (?, ?)) as wrote", "and m.sender_id = r.owner_id) as wrote", "web exemption requires a typed call"],
  ["and m.sender_id = p.owner_id and m.kind in (?,?)) as owners_seqs", "and m.sender_id = p.owner_id) as owners_seqs", "external release checks the message kind"],
  ["select exists(select ? from messages m where m.conversation_id=k.conversation_id and m.seq=k.seq and m.sender_id=k.caller_id and m.kind in (?,?)) as typed, k.run_id", "select k.run_id", "external retries check the original author and kind"],
  // Timers (agents/timers, design 2026-12-16 step 2): a person's message never folds into a timer's queued reply (runs.ts `pairsOf`), and
  // the page read returns the fact a timer's answer was made from, for the history (agents/context.ts `loadPage`) — a predicate and a
  // column more on statements already made, no statement more, no lock more. (First: the errands entry below expects the foldable's end.)
  [" and r.timed is null) as foldable", ") as foldable", "timers: a call never folds into a timer's reply"],
  ["r.greets is true as greeting, r.timed, ", "r.greets is true as greeting, ", "timers: the page read returns a timer's answer's fact (`agent_runs.timed`)"],
  [" or r.greets is true or r.timed is not null)) or ", " or r.greets is true)) or ", "timers: an answer to no message is read from where it was posted, also as the first of a chat or a topic"],
  // Migration 163 and stand-ins: the called model's price on the run, its own cost on the record. Columns of the same statements.
  [", cached_input_micro_per_token = $15, site_price = $16::jsonb where id = $1", ", cached_input_micro_per_token = $15 where id = $1", "admission keeps the called model's price when another answers"],
  [" as promised_under, site_price, input_micro_per_token", " as promised_under, input_micro_per_token", "settlement reads it"],
  [", cache_write_tokens, site_cost_micro_points) values", ", cache_write_tokens) values", "settlement records what the call cost the site when that differs"],
  ["$18, $19, $20, $21, $22) returning id::text", "$18, $19, $20, $21) returning id::text", "the same"],
  // Going on without a second @ (agents/proactive/follow.ts): whether a call was recognised rather than written, a column more.
  [" as answers, p.kind = ? and m.kind in (?,?) and not coalesce(m.mentions @> jsonb_build_array(jsonb_build_object(?, r.agent_id)), false) as follow", " as answers", "a group reply's calls also say which were recognised (runs.ts `dropRefusedCalls`)"],
  // Migrations 147 and 148 together: the admission's update writes 每日额度's three columns and then the price for cached input; this
  // turns it into 每日额度's text alone, which its own entry below turns back again.
  [
    ", free_daily_micro = $14, cached_input_micro_per_token = $15 where id = $1",
    ", free_daily_micro = $14 where id = $1",
    "admission writes the price for cached input after 每日额度's columns (metering/admit.ts `admitRun`)",
  ],
  // Migration 148: settlement keeps what the upstream said of a prompt cache, and a run keeps its price for cached input. The same
  // statements as before, each with one or two columns more: no statement, no lock.
  [", debt_micro, cache_read_tokens, cache_write_tokens) values", ", debt_micro) values", "settlement records the cache counts in its one insert"],
  ["$18, $19, $20, $21) returning id::text", "$18, $19) returning id::text", "settlement records the cache counts in its one insert"],
  [", output_micro_per_token = $11, cached_input_micro_per_token = $12 where id = $1", ", output_micro_per_token = $11 where id = $1", "admission writes the price for cached input with the two others"],
  [", cached_input_micro_per_token::text as admitted_cached", "", "the admitted prices are read with the price for cached input (metering/prices.ts `ADMITTED_PRICE_SQL`)"],
  // A run's owner is told that it is an automatic retry (runs.ts `toWireRun` `again`): the run columns return it, the claim no longer beside them.
  // 2026-12-25: whether an Agent may mention what it learned lately is part of its row (以后不用说, agents/store.ts `COLUMNS`).
  [", a.learned_digest, a.owner_appellation,", ", a.owner_appellation,", "an Agent's row also returns whether it may mention what it learned lately: a column more, no statement more"],
  // The model a failed run asked is told its owner (runs.ts `askedOf`): the run columns return what says it — more columns of the same row.
  [", r.source, r.model, r.route, r.site_price is not null as stood_in", "", "the run columns also return the model the run's call was made to"],
  ["x.auto_attempt, x.source, x.model, x.route, x.site_price, x.lane", "x.auto_attempt, x.lane", "the same, of an Agent's latest run in a group (runs.ts `latestInStay`)"],
  ["r.redraw_seq::text as redraw_seq, r.auto_attempt", "r.redraw_seq::text as redraw_seq", "the run columns also return which automatic retry it is — a column more, no statement more"],
  ["x.redraw_seq, x.auto_attempt, x.lane", "x.redraw_seq, x.lane", "the same, of an Agent's latest run in a group (runs.ts `latestInStay`)"],
  ["r.held_back_by is not null as again, r.errand_id,", "r.held_back_by is not null as again, r.auto_attempt, r.errand_id,", "the claim reads that among the run columns now"],
  // These changes precede the post or share an existing read. In particular even the
  // tool reply still posts and settles with the same statements and locks as before.
  ["r.greets, r.follow_up_of, r.redraw_seq::text as redraw_seq", "r.greets, r.redraw_seq::text as redraw_seq", "the same run read also rules out offering a follow-up for retry"],
  ["retry_of, follow_up_of, auto_attempt", "retry_of, auto_attempt", "the run also says whether this turn follows an announcement"],
  ["case when m.client_txn = r.id::text and r.follow_up_of is null then r.attachment_coverage end as attachment_coverage, ", "", "the owner's history reads each posted answer's file record on the same page"],
  [shapeOf(missedConfirmationSql), "", "A reply plan reads the current confirmation on the locked run."],
  [
    "select m.seq::text, p.base_persona_version + ? as confirmed from messages m left join persona_proposals p on p.message_id = m.id and p.agent_id = m.sender_id and p.status = ? where m.conversation_id = $1 and m.sender_id = $2 and m.client_txn = $3",
    "select seq::text from messages where conversation_id = $1 and sender_id = $2 and client_txn = $3",
    "Settlement also reads a confirmation that arrived before the proposal run ended.",
  ],
  [" and r.follow_up_of is null", "", "a person's next message cannot fold into a follow-up"],
  ["case when m.sender_id = $1 then m.body ->> ? end as unkept, ", "", "read the correction with the Agent's words"],
  // Agent deliveries are text messages even when they carry files. The same own_files column now
  // checks those messages too, so a deleted delivery cannot get a fresh number. Undo only that
  // predicate before MULTIATTACH_KNOWN compares the original column. No new statement or lock.
  [
    // (Forwarding: and for the files of a forward.)
    shapeOf("case when $14::boolean and m.seq > $3 and (m.kind in ('file', 'forward') or (m.sender_id = $1 and (m.body ? 'attachment' or m.body ? 'attachments'))) then"),
    shapeOf("case when $14::boolean and m.seq > $3 and m.kind = 'file' then"),
    "agents/context.ts checks ownership for an Agent's attached files on the same page read",
  ],
  // The owner read projects the last few doings too. Like the remarks in that same read below, no extra
  // statement or lock. Keep the measured fingerprints and counts for all eight scenarios unchanged.
  [shapeOf(recentSql("$4", "$2")), "", "what the Agent did: one column on the owner's existing read"],
  // 「主动」 has one reading: the owner's 「主动回复」 is read by the run's cause, as 最近做了什么 counts it, in the same column.
  [shapeOf(`${unaskedSql("late")} as proactive`), "run.lane = ? as proactive", "the readers' statement reads 「主动回复」 by the run's cause (agents/origin.ts unaskedSql)"],
  // A reply made without the level its run asked for says so (migration 159): the readers' statement returns the run's flag, one column
  // more inside and out; no statement more, no lock more.
  [" late.reasoning_left_out as left_out,", "", "the readers' statement reads whether the run's level was left out (messages/read.ts)"],
  // Those later columns of the run (159's flag, and what unaskedSql reads: 142's cause, 146's follow-up) are read by name from the row,
  // so the statement still answers on a schema rolled back before them: one lateral join more in the same statement, no lock.
  [
    ` ${shapeOf("cross join lateral jsonb_to_record(to_jsonb(run)) as late (reasoning_left_out boolean, errand_id uuid, follow_up_of uuid, friendship_id uuid, opener text, agent_group_revision integer, group_cause jsonb, lane text, origin_seq bigint)")}`,
    "",
    "the readers' statement reads the run's later columns by name (messages/read.ts, agents/origin.ts UNASKED_COLUMNS)",
  ],
  [" posting.left_out as via_left_out,", "", "the same flag, returned beside the level (messages/read.ts toWireVia)"],
  // A group's first words release the maker's delayed opening in the insert itself. Neither
  // change matches a row in these scenarios. Pin the exact clauses independently of the
  // helpers: a further write here, or another exemption from the minute, must fail again.
  [
    shapeOf(`returning seq, type), cancelled as (
       update agent_runs r set status = 'cancelled', finished_at = now() from next
        where next.type = 'group' and r.conversation_id = $1 and r.status = 'queued'
          and r.lane = 'proactive' and r.not_before is not null and r.origin_seq < next.seq
        returning r.id, r.owner_id, r.agent_id, r.origin_seq
     ), unstamped as (
       update agent_group_state s set surcharge = 0, surcharge_at = null, surcharge_seq = null from cancelled c
        where s.conversation_id = $1 and s.agent_id = c.agent_id and s.surcharge_seq = c.origin_seq
     ) insert into messages as m`),
    "returning seq) insert into messages as m",
    "messages/model.ts: only a group with an opening still waiting gives up the run and its surcharge",
  ],
  [
    shapeOf(", (select jsonb_build_object('id', id, 'ownerId', owner_id) from cancelled) as cancelled_opening"),
    "",
    "messages/model.ts: the same insert returns the cancelled opening for announcement",
  ],
  [
    shapeOf("error is distinct from 'model_gone' and not (lane = 'proactive' and not_before is not null and status = 'cancelled' and admitted_at is null)"),
    "error is distinct from ?",
    "agents/runs.ts: a delayed opening cancelled before admission started no reply in its owner's minute",
  ],
  [shapeOf(`case when $8::boolean and count(*) over () = $7 and p.seq::bigint = min(p.seq::bigint) over () then exists (
              select 1 from messages m ${VISIBLE_JOIN}
               where m.conversation_id = $2 and m.seq > $3 and m.seq < p.seq::bigint and m.kind in ('text', 'file')
                 and (m.body -> 'fixed') is distinct from 'true'::jsonb and ${notReport("m")}
            ) end as earlier,`) + " ", "", "room for the conversation: whether the full group page has a predecessor"],
  ["coalesce(r.call_seqs, array[r.covers_seq])::text[] as calls, ", "", "room for the conversation: which calls each answer covers"],
  ["posting.remembered, ", "", "room for the conversation: the owner's caption"],
  [shapeOf("c.type in ('agent', 'group') and m.body -> 'remembered' = 'true'::jsonb as remembered,") + " ", "", "room for the conversation: the caption on the posting run"],
  [shapeOf(`case when c.type = 'agent' then (
              select s.upto_seq from conversation_summaries s join principals p on p.id = s.agent_id and p.owner_id = me.principal_id
               where s.agent_id = ac.agent_id and s.conversation_id = c.id and s.from_seq > me.joined_seq and s.from_seq > agm.joined_seq
                 and jsonb_path_exists(s.items, '$.*[*].text')
                 and not exists (select 1 from messages reset where reset.conversation_id = c.id and reset.seq >= s.from_seq
                                  and reset.kind = 'system' and reset.body ->> 'event' = 'topic_reset')
            ) end as gist_at, `) + " ", "", "room for the conversation: the owner's divider"],
  // One kind of group, slice 1 (owner's ruling 8): the people to alert are decided under the conversation lock, before a change of
  // seat can overtake the post. Pin both inserts separately, before multiattach T5 turns the person's into the Agent's. Spell out
  // the subquery here so a later change to the work it does cannot pass by changing the helper too. The seat columns of the sync
  // and badge reads are off these paths: no sync here, and no phone lookup with push off.
  ...["$7", "$7, $8"].map((last) => {
    const before = `${last} from next returning m.id, m.conversation_id, m.seq, m.sender_id, m.kind, m.body, m.client_txn, m.created_at, m.mentions, m.asks_agent`;
    return [
      shapeOf(`${before}, array(
        select ms.id from memberships ms join principals p on p.id = ms.principal_id and p.kind = 'human'
         where ms.conversation_id = m.conversation_id and ms.principal_id <> m.sender_id
           and ms.role = 'speaker' and m.seq > greatest(ms.read_seq, greatest(ms.joined_seq, (to_jsonb(ms) ->> 'attention_after_seq')::bigint))
           and (ms.left_seq is null or m.seq <= ms.left_seq)
      ) as alert_seats`),
      before,
      `one kind of group S1: ${last === "$7" ? "an Agent's" : "a person's"} insert also returns the eligible stays (messages/model.ts insertMessage) — no statement more, no lock more`,
    ] as const;
  }),
  // Hardening LOOK2 (migration 131): whether a group reply's prompt carried its Agent's look is written in the admission's one update of
  // its run, and read back by the post's one run read — a column more written, a column more read; no statement more, no lock more (the
  // counts above unchanged). The readers are asked in a statement of their own only for a prompt that carried it: none of these paths.
  // (First: written with today's text, before the entries below rewrite the rest of those two statements.)
  [
    "shown_notes end, group_look_shown = $7 where id = $1",
    "shown_notes end where id = $1",
    "hardening LOOK2: the admission's update also records whether a group prompt carried the look (port-impl.ts step 3, agent_runs.group_look_shown)",
  ],
  [
    "greets, confirms, group_look_shown, errand_id,",
    "greets, confirms, errand_id,",
    "hardening LOOK2: the post's run read also returns whether its group prompt carried the look (agents/conversation.ts `postAsAgent`)",
  ],
  // 备注名, slice 2 (design 2026-12-09): in the Agent's own conversation the statement that reads its owner's name also returns whom the
  // names its owner gave people mean (principals/remarks.ts `remarksSaidSql`) — one column, no statement more, no lock.
  // Who may be told what (2026-12-23; migration 175): the same read also says whether the owner named a friend in their latest lines
  // (agents/tell/tool.ts `friendNamedSql`) — one column, no statement more, no lock.
  [shapeOf(`, ${friendNamedSql()} as named from principals where id = $1`), " from principals where id = $1", "may_tell is offered where the owner named a friend"],
  [shapeOf(`select display_name, ${remarksSaidSql()} as remarked from principals where id = $1`), "select display_name from principals where id = $1", "备注名 slice 2: the owner's statement returns the remarks said"],
  // (First: written with today's text of the one counting rule's amount; the entries below turn the rest of that statement back.)
  [
    shapeOf("+ (select coalesce(sum(greatest($5::bigint, k.cost)), 0) from (select j.chain, coalesce(sum(j.cost), 0) as cost from (select coalesce(r.retry_of, r.id) as chain, r.external_cost_micro as cost from agent_runs r where"),
    "+ $5::bigint * (select count(distinct coalesce(r.retry_of, r.id)) from agent_runs r where",
    "key billing K2 (D5): others' use today counts each chain at the nominal or at what its product reported, when more (metering/others.ts chainsCountSql) — the same one statement, a subquery reshaped; no statement more, no lock more",
  ],
  [" and r.admitted_at < $3) j group by j.chain) k))::text as n", " and r.admitted_at < $3))::text as n", "key billing K2 (D5): the end of the same subquery"],
  // (First: it follows TZ's column, which the next entry turns back.)
  [
    // (Written as in the source, port-impl.ts `lookStateSql`, with L1's `lookSeenSql` spelled by call; this file's switch is on.)
    shapeOf(` as hearer_zone, (select jsonb_build_object('state', lk.state, 'description', lk.description, 'readers', not exists (
       select 1 from memberships lkh join principals lkp on lkp.id = lkh.principal_id and lkp.kind = 'human'
        where lkh.conversation_id = agent_runs.conversation_id and lkh.left_seq is null
          and not ${lookSeenSql({ look: "lk", viewer: "lkh.principal_id", socialOn: "true" })}))
      from agent_looks lk where lk.agent_id = agent_runs.agent_id and lk.state <> 'none') as look`),
    "as hearer_zone",
    "the Agent's look, task L3: the run's state read also returns its Agent's look (port-impl.ts `RUN_STATE`, `lookHere`), and (review LOOK-3) whether every person reading the conversation may see it — a column more, no statement more, no lock more (subqueries in the select list take no row lock)",
  ],
  [
    " as social, (select to_jsonb(za) ->> ? from accounts za where za.principal_id = coalesce(agent_runs.caller_id, agent_runs.owner_id)) as hearer_zone",
    " as social",
    "task TZ: the run's state read also returns the zone of whom it answers (port-impl.ts `RUN_STATE`, `hearerOf`) — a column more, no statement more, no lock more (a subquery in the select list takes no row lock)",
  ],
  [
    " as refused, bh.caller_id as answers",
    " as refused",
    "task TZ fix round: a group reply's calls read at its start also return the person behind each (runs.ts `dropRefusedCalls` `answers`: whose clock it is told) — a column more, no statement more, no lock more",
  ],
  [
    "r.greets, r.redraw_seq::text as redraw_seq",
    "r.greets",
    "picture retry (docs/design/2026-12-08-picture-retry.md): the run columns (runs.ts `RUN_COLUMNS`) also return `redraw_seq`, a run that redraws its owner's picture — a column more, no statement more, no lock more",
  ],
  [
    "attachment_coverage = $4::jsonb, shown_notes = case when $5::boolean then $6::jsonb else shown_notes end where id = $1",
    "attachment_coverage = $4::jsonb where id = $1",
    "越用越懂你 T0.2: a reply in the owner's own conversation records the new notes it carried in the admission's one update of its run (port-impl.ts step 3) — a column more in a statement that was already made, no statement more, no lock more (the scenarios' counts are unchanged: 90/24 for `own`)",
  ],
  [
    ", (vault and vault_by = ? and sort_waiting_at is not null and sort_waiting_at = updated_at) as waiting",
    "",
    "2026-12-23 (migration 172): the reads of the notes also say which of them wait for a judgement (memory/store.ts `WAITING`) — a column more of the same rows; no statement and no lock more",
  ],
  ...["owner_notes where owner_id", "agent_notes where agent_id"].map(
    (room) =>
      [
        `, to_char(updated_at at time zone ?, ?) as version from ${room} = $1 order by created_at, id`,
        ` from ${room} = $1 order by created_at, id`,
        "越用越懂你 T0.2: an own-conversation reply reads its two rooms with each note's exact version (memory/passage.ts `ownRoomNotes`, write.ts `listRoomVersioned`) — the same two reads of the same rows, one column more each; no statement more, no lock more (a social reply's `listRoomExact` is another statement, untouched)",
      ] as const,
  ),
  ...ONBOARD_KNOWN,
  ...MULTIATTACH_KNOWN,
  ["case when $11::boolean and m.sender_id = $1 then r.id::text end as run_id, ", "", "B11: the context's page read also returns the posting run's id"],
  [" and ((m.body -> ?) is distinct from ?::jsonb)", "", "B3: the page, the calls seen and the Agent's search leave out reports (`notReport`)"],
  [" and r.errand_id is null) as foldable", ") as foldable", "B4a: an errand run is never folded into"],
  ["errand_id, errand_step, errand_report, errand_turn, errand_revision, errand_thread_seq::text as errand_thread_seq, ", "", "B2a: the run's state read also returns its errand columns"],
  [", errand_id, errand_step, errand_turn, errand_revision, errand_thread_seq::text as errand_thread_seq from agent_runs where id = $1", " from agent_runs where id = $1", "B2b: the post's run read also returns its errand columns"],
  ["r.auto_attempt, r.errand_id, ", "r.auto_attempt, ", "fix round 1, ruling a: the claim returns the run's errand id (no read of it later)"],
  [
    " and r.agent_id = $3 returning r.id, r.status, r.error, r.resets_at, r.dismissed_at, r.conversation_id, r.agent_id, r.errand_id, r.errand_step, r.errand_report",
    " returning r.id, r.status, r.error, r.resets_at, r.dismissed_at, r.conversation_id",
    "fix round 1 ruling e and fix round 2 ruling 5: a pause cancels only its Agent's runs, and says which served an errand",
  ],
  ["and status = ? and agent_id = $3 returning id", "and status = ? returning id", "fix round 1, ruling e: a pause marks only its Agent's runs"],
  [", r.owner_id, r.agent_id, r.errand_id, r.errand_step, r.errand_report", ", r.owner_id", "B2b: an interjection says which cancelled runs served an errand"],
  [
    " as found, exists (select ? from agent_runs r where r.purpose = ? and r.status = ? and exists (select ? from conversations c where c.id = r.conversation_id and c.type = ?) and r.errand_id is not null) as errand",
    " as found",
    "fix round 4, item 7: the social switch's cleanup says in its first look whether a queued run there serves an errand",
  ],
  [" and r.status = ? and (r.errand_id is null or r.errand_id = any($2::uuid[])) returning", " and r.status = ? returning", "With errands off, cleanup and interjection cancel an errand ticket only if its errand was locked first."],
  [" and r.status = ? and ($2::boolean or r.errand_id is null) returning", " and r.status = ? returning", "fix round 4, item 7: an errand run the cleanup did not look for is left queued"],
  [
    "(r.source = ? or (r.source = ? and r.billing in (?, ?)))",
    "r.source = ?",
    "external Agents S1 (carried K3): others' use today reads THE one counting predicate (metering/others.ts countsNominalSql) — a provider's chain, or an external one on a key or a vendor",
  ],
  [
    " q.purpose = ? and q.producer = ? and",
    " q.purpose = ? and",
    "external Agents S1: the claim never takes an external Agent's run (agent_runs.producer, migration 103) — its product produces the reply",
  ],
  [
    "x.status = ? and x.producer = ?) < $1",
    "x.status = ?) < $1",
    "external Agents S1 fix round 1 (I8): the claim's count of the owner's running runs is of site runs — an external run running takes its product's slot, none of the site's",
  ],
  [
    "x.lane <> ? and x.producer = ?) < $2",
    "x.lane <> ?) < $2",
    "external Agents S1 fix round 1 (I8): the same for the count of the owner's running runs for others",
  ],
  // 每日额度 (docs/design/2026-12-16-free-allowance.md §4; migration 147): the admission's update also writes the prices of a search and
  // of a picture the reply keeps and the free allowance of its day; the extension's money read also returns its searches; settlement's
  // run read also returns that allowance — columns more in statements that were already made, no statement more, no lock more. (Before
  // the site models' entries below, which turn the texts these leave back to the route's.)
  [
    "output_micro_per_token = $11, search_price_micro = $12, picture_price_micro = $13, free_daily_micro = $14 where id = $1",
    "output_micro_per_token = $11 where id = $1",
    "每日额度: the admission's update also writes the search and picture prices the reply keeps and its day's allowance (metering/admit.ts `admitRun`)",
  ],
  [
    " as owner_disabled, web_searches as searches, input_micro_per_token",
    " as owner_disabled, input_micro_per_token",
    "每日额度: the extension's money read also returns how many searches the reply made (port-impl.ts `extend`: they take of its bound at no more than the deployment's price each)",
  ],
  [
    " as over, free_daily_micro::text as promised_under, input_micro_per_token",
    " as over, input_micro_per_token",
    "每日额度: settlement's run read also returns the allowance the run was admitted under (metering/settle.ts `settle`: what it was promised stays covered)",
  ],
  // 站点模型 (docs/design/2026-12-10-admin-site-models-and-prices.md, revision 2 §3: a reply keeps the price it started with): the admission's
  // update also writes the two unit prices held at, and the extension's money read and settlement's run read return them
  // (metering/prices.ts `ADMITTED_PRICE_SQL`) — two columns more in statements that were already made, no statement more, no lock more.
  // (First: the admission's turns its text back to the route's, which the next entry turns back again.)
  [
    "route = $9, input_micro_per_token = $10, output_micro_per_token = $11 where id = $1",
    "route = $9 where id = $1",
    "site models (revision 2 §3): the admission's update also writes the two unit prices the hold was taken at (metering/admit.ts `admitRun`)",
  ],
  [
    " as owner_disabled, input_micro_per_token::text as admitted_in, output_micro_per_token::text as admitted_out from agent_runs where id = $1",
    " as owner_disabled from agent_runs where id = $1",
    "site models (revision 2 §3): the extension's money read also returns the prices the reply was admitted at (port-impl.ts `extend`)",
  ],
  [
    " as over, input_micro_per_token::text as admitted_in, output_micro_per_token::text as admitted_out from agent_runs where id = $1 for update",
    " as over from agent_runs where id = $1 for update",
    "site models (revision 2 §3): settlement's run read also returns the prices the run was admitted at (metering/settle.ts `settle`)",
  ],
  [
    "admitted_at = $8, route = $9 where id = $1",
    "admitted_at = $8 where id = $1",
    "provider protocols T4 fix round 2: the admission's update also records the route the run is called on (metering/admit.ts `admitRun`, agent_runs.route) — no statement more, no lock more",
  ],
  [
    ", (not x.with_person and (select pw.owner_id from principals pw where pw.id = x.who) is distinct from (select pk.owner_id from principals pk where pk.id = x.asked) and not exists (select ? from agent_contacts g where g.state = ? and ((g.agent_id = x.asked and g.subject_id = x.who) or (g.agent_id = x.who and g.subject_id = x.asked)))) as ungranted",
    "",
    "friends-default review #3: the social write rule also returns whether two owners' Agents have no live grant between them",
  ],
  [
    ` ${shapeOf(blockedByReader("$2::uuid", ["x.who", "x.asked"]))} as mine,`,
    "",
    "the audit of 2026-12-16: the social write rule also returns whether a block of the reader's is among its causes (`blocked` is told to that side alone) — a column more, no statement more, no lock more",
  ],
  [
    shapeOf(" as joined, (select max(ms.joined_seq) from memberships ms where ms.conversation_id = r.conversation_id and ms.principal_id = a.id) as last"),
    "as joined",
    "the review of 2026-12-16: the asker's line also reads each asker's latest joining, present or not (agents/context.ts `askerLine`: a departure never moves it back) — a column more in the same lateral, no statement more, no lock more",
  ],
  [shapeOf("coalesce(max(j.last), 0)"), shapeOf("coalesce(max(j.joined), 0)"), "the same: the line is the latest of the askers' latest joinings"],
  [
    ` ${shapeOf(`and ($3::bigint = 0 or (select bool_and(m.seq > $3) from messages m
                                 where m.sender_id = agent_hearsay.speaker_id and m.conversation_id = agent_hearsay.conversation_id
                                   and m.created_at >= agent_hearsay.said_at and m.created_at < agent_hearsay.said_at + interval '2 milliseconds') is true)`)}`,
    "",
    "security review S3-1: the notes' hearsay read keeps to a group reply's asker's line (memory/store.ts `listHearsay` `after`; 0 for the own conversation) — a predicate more on the same statement, no statement more, no lock more (the asker's line is read once, before the notes, as it was read after them)",
  ],
  [
    "select joined_seq::text as joined_seq, joined_at from memberships where conversation_id = $1 and principal_id = $2 and left_seq is null",
    "select id, conversation_id, principal_id, role, joined_seq, left_seq, read_seq from memberships where conversation_id = $1 and principal_id = $2 and left_seq is null",
    "content-sec fix round B1: the group scene's check that the Agent is a member (agents/context.ts `loadGroupScene`, was `currentMembership`) returns its joining's seq and time, which the notes keep to (`notesFor` `stay`) — the same row by the same predicate, no statement more, no lock more",
  ],
  [
    shapeOf(
      "select (select a.others_points_micro::text from accounts a where a.principal_id = $1) as points, array_agg(r.id order by r.id) as ids, coalesce(sum(r.hold_micro), 0)::text as held from agent_runs r where r.owner_id = $1 and r.status = 'running' and r.purpose = 'reply' and r.lane = any($2::text[]) and r.hold_micro > 0 and r.id is distinct from $3::uuid",
    ),
    "select others_points_micro::text as points from accounts where principal_id = $1",
    "hardening (admission reserves nothing against N): the admission of a reply for others reads N together with what the owner's other replies for others hold in flight (metering/others.ts `othersAdmission`) — the same one statement, widened; no statement more, no lock more",
  ],
  [
    `, ${shapeOf(everybodyHereSql("$1"))} as here`,
    "",
    "two of one name: the group scene's title read and the social scene's pair read also return everybody whose name the reply may read (agents/names.ts `everybodyHereSql`), so that two of one name are told apart — a column more, no statement more, no lock more",
  ],
  [
    "select ratio, samples, line_samples, est_mean, rep_mean, est_var, est_cov from token_ratios where key = $1",
    "select ratio, samples from token_ratios where key = $1",
    "a model's ratio is read with how its count grows (metering/tokens.ts `readRatio`, migration 176): the same one row, no statement more",
  ],
  [
    "select id, conversation_id, principal_id, role, joined_seq, read_seq from memberships",
    "select id, conversation_id, principal_id, role, joined_seq, left_seq, read_seq from memberships",
    "a current membership is read without `left_seq`, which is null in every row read (conversations/store.ts `currentMembership`): a column less",
  ],
  [
    shapeOf("m.removed_at is null and m.kind in ('text', 'file', 'tap', 'forward') and (m.body -> 'fixed')"),
    shapeOf("m.removed_at is null and m.kind in ('text', 'file') and (m.body -> 'fixed')"),
    "what somebody picked of an Agent's options is among the messages a summary is made of, so also in the count of what a reply left out (agents/summary/store.ts `PLACED_WHERE`, 2026-12-24): a kind more in the same predicate, no statement more, no lock more",
  ],
  // What a context left out is counted to a bound (agents/summary/store.ts `countPlaced`): the same rows by the same predicates, inside a
  // subselect that stops at `$8` — the same one statement, no lock.
  ["select count(*)::int as n from (select ? from messages m", "select count(*)::int as n from messages m", "the count of what was left out reads no further than its bound"],
  [" and ($7::bigint is null or m.seq <= $7::bigint) limit $8::bigint) x", " and ($7::bigint is null or m.seq <= $7::bigint)", "the same"],
  [
    shapeOf(", a.errand_report is not null as report, a.status = 'stopped' as stopped"),
    ", a.errand_report is not null as report",
    "who is told of a run also reads whether it was stopped (agents/runs.ts `runAudience`): a column more, no lock more; only a stopped run of a group asks one statement more, where its line stands (`stoppedAfter`), and none of these eight is stopped",
  ],
  [
    `, ${shapeOf(`(select x.caller_id from social_pairs sp where sp.conversation_id = x.conversation_id and x.caller_id in (sp.a_id, sp.b_id)
      and x.lane = 'others' and x.triggered_by = 'human' and x.errand_id is null)`)} as asker_id`,
    "",
    "who is told of a run also reads who asked for it in their chat with somebody else's Agent, who may stop it (agents/runs.ts `askerSql` in `latestInStay`): a column more of the same statement, no statement more, no lock more",
  ],
  ["r.id as latest_id, r.asker_id, r.status", "r.status", "the same, returned with the id of the run it is of"],
  [
    shapeOf(`case when m.kind = 'forward' then ${forwardedTextSql("m")} else m.body ->> 'text' end`),
    shapeOf("m.body ->> 'text'"),
    "forwarding: the Agent's search also reads what a forward passes on (messages/search.ts `SAID`): the same rows of the same statement, no lock",
  ],
  ["select m.*, (m.kind in (?, ?, ?) and", "select m.*, (m.kind in (?, ?) and", "the same: a kind more in its predicate"],
  [
    " end as message_id, m.created_at, ",
    " end as message_id, case when $11::boolean and m.sender_id = $1 then m.created_at end as created_at, ",
    "a page of the conversation says when each message was sent, where it said so of the Agent's own alone (the day it was said on, agents/runtime/days.ts): the same column of the same statement, no lock",
  ],
  // (Last: the entries above spell some statements by calling today's helpers — L3's `lookSeenSql` — whose text holds the disable's
  // predicate; these then take it out of the statements no entry above rewrote.)
  // Account deletion (migration 149): principals/active.ts `principalDisabledSql` also reads a person who asked to leave or was erased,
  // and requirePrincipal also returns `leaving` (`leavingSql`) — the same statements, their text only. These turn it back into the
  // disable's own text, which DISABLE_KNOWN below then takes out.
  [" as disabled, (jsonb_strip_nulls(to_jsonb(p)) ?| array[?, ?]) as leaving, exists", " as disabled, exists", "account deletion: requirePrincipal also returns whether the person is leaving (principals/active.ts leavingSql)"],
  ["(jsonb_strip_nulls(to_jsonb(o)) ?| array[?, ?, ?])", "((to_jsonb(o) ->> ?) is not null)", "account deletion: a principal counts as disabled also while leaving or once erased (principalDisabledSql)"],
  ["(jsonb_strip_nulls(to_jsonb(p)) ?| array[?, ?, ?])", "((to_jsonb(p) ->> ?) is not null)", "the same, as p"],
  ...DISABLE_KNOWN,
  // (Last, because the entries above spell the visibility rule by calling `VISIBLE_JOIN` and `visibleJoin`.)
  [
    shapeOf(`${visibleAfterSql("vis")} < m.seq`),
    "vis.joined_seq < m.seq",
    "clearing a chat on one's own side: the visibility rule's bound is the later of the stay's beginning and what its person cleared (conversations/store.ts `visibleAfterSql`, migration 196) — the same membership row, no statement more, no lock more",
  ],
  [
    shapeOf(unreadAfterSql("ms")),
    shapeOf(`greatest(ms.read_seq, ${attentionAfterSql("ms")})`),
    "the same: what was cleared is not unread, where a message is written down with the seats it alerts (conversations/attention.ts `unreadAfterSql`)",
  ],
  [shapeOf(VISIBLE_IN_ORDER_JOIN), shapeOf(STAY_JOIN), "the same, for the search's batch, which goes through the messages of each chat in order"],
  [
    shapeOf("join memberships me on me.conversation_id = chat.id and me.principal_id = $1 and me.left_seq is null cross join lateral"),
    "cross join lateral",
    "the same: and so reads the seat first, to begin behind its bound",
  ],
  [
    "x.group_cause, x.covers_seq::text as covers_seq, x.finished_at",
    "x.group_cause",
    "the same: who is told of a run also reads what it was to answer and when it ended, for a reader who cleared it since is shown none of its line (agents/runs.ts `latestInStay`)",
  ],
];
// Integration part 2, seam 7 (measured on the integrated tree, both lanes merged, 2026-11-29): the eight scenarios make exactly 070c83b's
// statements, locks and shapes with no entry more — lane A's rewordings (A10's `notReport`, A13a's endings select, A13b's `mine`, fix round
// 4/5's statements) are not on these paths with errands off, or are covered above. Statement TEXT changed off these paths, each a predicate
// more on a statement that was already made, no statement or lock added (decided by reading, no entry needed here as none runs below):
// whispers/store.ts `HIT_READABLE` and memory/catchup.ts `LINES` and proactive/candidates.ts `requestFor` (`notReport`, seam 2); agents/
// context.ts `askFacts` (`e.end_side`, seam 1: only when a replayed page holds an `ask_agent` call, errands on); errands/deliver.ts
// `errandWireOf` (the version and Y's name, seams 4 and 5: only for a page holding an errand's card); messages/read.ts (quoted reports
// join the errand read, which already ran only for pages holding an errand message or a quote of a report).
const asBefore = (shape: string): string => KNOWN.reduce((s, [now, before]) => s.split(now).join(before), shape);
const setHash = (shapes: readonly string[]): string => createHash("sha256").update([...new Set(shapes)].sort().join("\n")).digest("hex").slice(0, 16);

const check = (name: string, now: Counted) => {
  console.log(`QUIET ${name} ${JSON.stringify(now)}`);
  // (Measuring: while `.work/quiet-shapes.on` exists, each scenario's shapes are appended as one JSON line to `.work/shapes-base.jsonl`
  // when this file runs from the baseline's copy, else to `.work/shapes-head.jsonl`.)
  if (existsSync(".work/quiet-shapes.on")) {
    appendFileSync(import.meta.url.includes("/.work/base/") ? ".work/shapes-base.jsonl" : ".work/shapes-head.jsonl", `${JSON.stringify({ name, shapes: lastShapes })}\n`);
  }
  expect([name, now]).toEqual([name, BEFORE[name]]);
  // (On the baseline's own copy the shapes are what was measured; `asBefore` changes none of them.)
  const shapes = lastShapes.map(asBefore);
  const hash = setHash(shapes);
  if (hash !== BEFORE_SHAPES[name]) console.log(`QUIET ${name} shapes (as before):\n${shapes.join("\n")}`);
  expect([name, hash]).toEqual([name, BEFORE_SHAPES[name]]);
};

describe("ordinary work stays within its statement and lock budgets with errands off", () => {
  it("one own-conversation reply, from the owner's message to its end", async () => {
    const { owner, own } = await owned("own");
    gateway.reply("你好。");
    check("own", await counted(async () => {
      await say(owner, own, "你好");
      expect(await app.agentWorker.runOnce()).toBe(true);
    }));
  });

  it("one own-conversation reply with one tool round (its extension between the rounds)", async () => {
    const { owner, own } = await owned("tool");
    gateway.callTools([{ name: "search_messages", input: { query: "川菜馆" } }]).reply("没找到。");
    check("ownTool", await counted(async () => {
      await say(owner, own, "上次说的川菜馆叫什么？");
      expect(await app.agentWorker.runOnce()).toBe(true);
    }));
  });

  // Fix round 3, ruling 6: also with history. A page holding an earlier `ask_agent` call (stored in the reply's body as B11 stores it;
  // written straight into the body here, so that this file runs unchanged on 070c83b, which never stores one): with errands off the call
  // is not offered and the asking reply returns as its text alone — no statement more.
  it("one own-conversation reply whose page holds an earlier ask_agent call", async () => {
    const { owner, agent, own } = await owned("ask");
    gateway.reply("好的，我去问问。");
    await say(owner, own, "去跟小林说周六的事");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await db.query(
      `update messages set body = body || '{"toolCalls":[{"name":"ask_agent","round":1,"outcome":"ok","input":{}}]}'::jsonb
        where conversation_id = $1 and sender_id = $2`,
      [own, agent.id],
    );
    gateway.reply("还在等。");
    check("ownAsk", await counted(async () => {
      await say(owner, own, "后来呢？");
      expect(await app.agentWorker.runOnce()).toBe(true);
    }));
  });

  it("one group reply, from a member's call to its end", async () => {
    const { owner, agent } = await owned("grp");
    const mia = await signUp(app, "q_mia");
    const g = await group(app, owner, "饭搭子", [mia, await signUp(app, "q_ned")]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    gateway.reply("在的。");
    check("group", await counted(async () => {
      await say(mia, g, "@q_bot_grp 在吗？");
      expect(await app.agentWorker.runOnce()).toBe(true);
    }));
  });

  it("one social reply, from the visitor's message to its end", async () => {
    const { owner, agent } = await owned("soc");
    const v = await signUp(app, "q_v_soc");
    const seeded = await seedSocial(app, { owner, agentId: agent.id, visitor: v });
    gateway.reply("你好。");
    check("social", await counted(async () => {
      await say(v, seeded.conversationId, "你好");
      expect(await app.agentWorker.runOnce()).toBe(true);
    }));
  });

  it("a pause's ending of an Agent's runs (runs.ts interruptRuns, as the pause route calls it, given the configuration), a reply queued", async () => {
    const { owner, agent, own } = await owned("pau");
    await say(owner, own, "你好");
    check("pause", await counted(() => db.tx(async (t) => interruptRuns(t, await lockAgent(t, agent.id, own), "agent_paused", app.deps.config))));
  });

  it("a pause through its route with a reply queued includes the same errand lock", async () => {
    const { owner, agent, own } = await owned("rte");
    await say(owner, own, "你好");
    const now = await counted(async () => {
      expect((await api(app, owner, "POST", `/api/agents/${agent.id}/pause`)).status).toBe(200);
    });
    console.log(`QUIET pauseRoute ${JSON.stringify(now)}`);
    // The route also reads the Agent's look for the owner's view. Only the prelock adds a locking statement.
    expect(now).toEqual({ statements: 16, locks: 5 });
  });

  it("an owner's interjection in a social conversation with the visitor's reply queued", async () => {
    const { owner, agent } = await owned("int");
    const v = await signUp(app, "q_v_int");
    const seeded = await seedSocial(app, { owner, agentId: agent.id, visitor: v });
    await say(v, seeded.conversationId, "你好");
    check("interjection", await counted(async () => {
      await say(owner, seeded.conversationId, "我来说两句");
    }));
  });

  // Fix round 4, item 7: with BOTH switches off (errands off in this file's app; the social switch off on this port), the claim's
  // cleanup cancelling an ordinary queued social reply makes no errand statement and takes no extra lock.
  it("both switches off: the claim's cleanup cancels an ordinary queued social reply", async () => {
    const { owner, agent } = await owned("off");
    const v = await signUp(app, "q_v_off");
    const seeded = await seedSocial(app, { owner, agentId: agent.id, visitor: v });
    await say(v, seeded.conversationId, "你好");
    // (Nothing else queued for the claim to take: only the cleanup is measured.)
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where status = 'queued' and conversation_id <> $1", [seeded.conversationId]);
    const { db: pool, blobs, conversations, reads } = app.deps;
    const port = createAgentPort({ db: pool, config: { ...app.deps.config, social: { ...app.deps.config.social, enabled: false } }, blobs, realtime: app.realtime, conversations, reads, log: app.log });
    check("socialOff", await counted(async () => {
      expect(await port.claimNext()).toBe(null);
    }));
    expect((await db.query<{ status: string }>("select status from agent_runs where conversation_id = $1", [seeded.conversationId])).rows).toEqual([{ status: "cancelled" }]);
  });
});
