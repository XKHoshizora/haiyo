import { PRODUCT_NAME } from "../brand.ts";
import type { Queryable } from "../db.ts";
import { MESSAGE_COLUMNS, toStored, type MessageRow } from "../messages/model.ts";
import { toWireForReaders, type ReadConfig } from "../messages/read.ts";
import { blockedEitherWay } from "../social/relations.ts";
import type { NotificationDetail } from "./detail.ts";
import { bodyText, cutText, messageLine, plainLine, PUSH_NAME_BYTES, PUSH_NAME_CHARS, PUSH_TITLE_BYTES, PUSH_TITLE_CHARS } from "./preview.ts";

/** A push's alert: what the phone's system draws (`aps.alert`). */
export interface Alert {
  title: string;
  body: string;
}

/** The body of the `sender` form: who it is from is the title. */
export const SENDER_BODY = "发来一条消息";

type SenderRow = { display_name: string; handle: string; kind: string; owner_name: string | null };

/** A name as compared with the product's: what a person sees of it (`plainLine`: trimmed, no controls), width and case folded. */
const nameKey = (name: string): string => plainLine(name).normalize("NFKC").toLowerCase();
const PRODUCT_KEY = nameKey(PRODUCT_NAME);

/**
 * A sender's name as a push shows it (cut at 40 characters a person sees). One that reads as the product's own name (whatever its case
 * or width: 「Haiyo」, 「ＨＡＩＹＯ」, 「haiyo 」) or as nothing at all says whose it is: 「{name}（@{handle}）」 — no one can make a push that
 * looks like the product's own (「Haiyo / 你有新的申请」).
 */
export function shownName(name: string, handle: string): string {
  const shown = cutText(name, PUSH_NAME_CHARS, false, PUSH_NAME_BYTES);
  const key = nameKey(name);
  return key === "" || key === PRODUCT_KEY ? `${shown}（@${handle}）` : shown;
}

/**
 * What a message's push says to `readerId` at `detail` (`full` or `sender`; `none` never comes here: today's payload), read NOW — at the
 * push's send — under the same visibility the app applies to that reader: the message as `toWireForReaders` gives it to them (THE
 * visibility rule, and every owner-only rule of the wire — an errand's card or report, a memory notice, a persona card — as the app
 * has them). Null — and the push says what it always said — when that reader is given nothing of it now (not there any more, not
 * theirs to read), when a block stands between them and its sender, or when it is a system card (no one's own message: never named, at
 * any setting — an errand's card B is pushed for included).
 *
 *  - who: the sender's display name, as the conversation list names them (the app has no remark of its own); an Agent's its name;
 *  - title: the group's name in a group, else who;
 *  - `sender`: 「发来一条消息」 (in a group 「{who}：发来一条消息」);
 *  - `full`: the list's line for the message (push/preview.ts: the web's `lastPreview`), one line (in a group 「{who}：{text}」), the whole
 *    body cut at 120 characters a person sees with 「…」 (push/preview.ts `bodyText`); one with nothing to show is said in the `sender` form;
 *  - a question card (X's opening of an errand to a person, as the reader's wire draws it): title X's name, 「替 {owner} 来问你一件事」 /
 *    「{owner} 想问：{question}」, the names as the posted card says them (`questionNames`).
 *
 * Nothing is logged here.
 */
export async function messageAlert(q: Queryable, read: ReadConfig, readerId: string, conversationId: string, seq: number, detail: Exclude<NotificationDetail, "none">): Promise<Alert | null> {
  const stored = await q.query<MessageRow>(`select ${MESSAGE_COLUMNS} from messages m where m.conversation_id = $1 and m.seq = $2`, [conversationId, seq]);
  if (!stored.rows[0]) return null;
  const message = toStored(stored.rows[0]);
  const reader = readerId.toLowerCase();
  const wire = (await toWireForReaders(q, [reader], [message], read)).get(reader)?.[0];
  if (!wire) return null;
  // A block either way between the reader and the sender — an Agent's own, or its owner's (as agents/runs.ts and the push's targets
  // read an Agent's) — read now: nothing of the sender then, as before this setting existed (today's payload).
  const facts = await q.query<SenderRow & { type: string; title: string | null; blocked: boolean }>(
    `select c.type, c.title, p.display_name, p.handle, p.kind, o.display_name as owner_name,
            ${blockedEitherWay("$3::uuid", "p.id, coalesce(p.owner_id, p.id)")} as blocked
       from conversations c
       join principals p on p.id = $2
       left join principals o on o.id = p.owner_id
      where c.id = $1`,
    [conversationId, message.senderId, readerId],
  );
  const f = facts.rows[0];
  if (!f || f.blocked) return null;
  // Names and texts cut by what a person sees (push/preview.ts `cutText`, `bodyText`): a name at 40, a title at 60, a body — its
  // 「{sender}：」 included — at 120, each in bytes too.
  const who = shownName(f.display_name, f.handle);
  const groupName = f.type === "group" && f.title ? cutText(f.title, PUSH_TITLE_CHARS, false, PUSH_TITLE_BYTES) : "";
  const title = groupName || who;
  const prefix = groupName ? `${who}：` : "";
  const said = (text: string, cut = false): Alert => ({ title, body: bodyText(prefix, text, cut) || bodyText(prefix, SENDER_BODY) });

  // A system card — an errand's card to an Agent's owner (B's 「收到」 card), a preview, a vault offer, any notice — is no one's own
  // message: never named, at any setting (today's payload).
  if (message.kind === "system") return null;

  const fromAgent = f.kind === "agent";
  // A question card: what the reader's wire draws as one (web state/question.js `isQuestionCard`, data/personErrand.js `openingOf`): an
  // Agent's text of a social conversation, no report, carrying `errand: { id }` — which the wire gives only to X's opening of a person
  // errand (messages/read.ts: tagged with the errand it names). Named as the posted card names them (`questionNames`).
  const question = f.type === "agent_social" && fromAgent && wire.kind === "text" && wire.report !== true && typeof wire.errand?.id === "string" ? wire.errand.id : null;
  const asked = question === null ? null : await questionNames(q, conversationId, readerId, question, { agent: f.display_name, owner: f.owner_name });
  const opening = asked ? cutText(asked.owner, PUSH_NAME_CHARS, false, PUSH_NAME_BYTES) : "";
  const askedBy = asked ? shownName(asked.agent, f.handle) : "";
  if (asked && (!opening || !askedBy)) return null;

  if (detail === "sender") return opening ? { title: askedBy, body: `替 ${opening} 来问你一件事` } : said(SENDER_BODY);

  // A mention as the reader's app draws it (data/viewmodel.js `messageView`): in an Agent's social conversation (an errand's thread S:
  // what is said there is drawn inert) and in a report (转述) as it was written; elsewhere `@` and the name of a member of this
  // conversation now, as written when it is no member (never looked up among everyone).
  const inert = f.type === "agent_social" || wire.report === true;
  const names = inert ? new Map<string, string>() : await mentionedNames(q, conversationId, wire.mentions?.map((m) => m.id) ?? []);
  const line = messageLine(inert ? { ...wire, mentions: [] } : wire, { fromAgent, known: (id) => names.get(id.toLowerCase()) ?? null });
  if (opening) return { title: askedBy, body: bodyText(`${opening} 想问：`, line.text, line.cut) || `替 ${opening} 来问你一件事` };
  return said(line.text, line.cut);
}

/**
 * The names a question card says (web state/question.js `questionNames`): of S's newest person errand to this reader (what sync's
 * `errand` gives them, sync/read.ts) — X and its owner A as they were asked (`initiator_name`, `owner_name`) when it is this card's errand;
 * else X's name now (`now.agent`) and A as S's errand names A, or A's name now.
 */
async function questionNames(q: Queryable, conversationId: string, readerId: string, errandId: string, now: { agent: string; owner: string | null }): Promise<{ agent: string; owner: string } | null> {
  const { rows } = await q.query<{ id: string; agent_name: string; owner_name: string }>(
    `select e.id, coalesce(e.initiator_name, px.display_name) as agent_name, coalesce(e.owner_name, pa.display_name) as owner_name
       from errands e
       join principals pa on pa.id = e.owner_id
       join principals px on px.id = e.initiator_id
      where e.conversation_id = $1 and e.target_id = $2 and e.target_id = e.target_owner_id -- a person errand (errands/store.ts personSql)
      order by e.created_at desc, e.id desc
      limit 1`,
    [conversationId, readerId],
  );
  const latest = rows[0];
  const current = latest !== undefined && latest.id.toLowerCase() === errandId.toLowerCase() ? latest : null;
  const owner = current?.owner_name ?? latest?.owner_name ?? now.owner;
  return owner === null ? null : { agent: current?.agent_name ?? now.agent, owner };
}

/**
 * The names a message's mentions show (as the web draws a mention: `@` and the display name), by lower-case id: of the current members of
 * the conversation alone — whom its reader sees there. Anyone else is not looked up (the mention reads as written).
 */
async function mentionedNames(q: Queryable, conversationId: string, ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const { rows } = await q.query<{ id: string; display_name: string }>(
    `select p.id, p.display_name from principals p
       join memberships ms on ms.principal_id = p.id and ms.conversation_id = $1 and ms.left_seq is null
      where p.id = any($2::uuid[])`,
    [conversationId, ids],
  );
  return new Map(rows.map((r) => [r.id.toLowerCase(), r.display_name]));
}

/** A request a push stands for (push/notify.ts `WaitingRequest`). */
export type AlertRequest = { friendRequestId: string } | { agentId: string; subjectId: string };

/**
 * What a request's push says to `readerId` at `full` or `sender` (the two are the same: a request has no words of its own), read NOW,
 * of the newest of `requests` that still waits for that reader — under the conditions the push's own re-check reads (notify.ts
 * `waitingSql`: not withdrawn, answered, expired, nor across a block) and the reader's own lists show:
 *  - a friend request (通讯录's 「申请添加你为好友」, the asker named): 「{name} 想加你为好友」;
 *  - an add of one of the reader's Agents that waits for them (通讯录's 「别人想添加我的 Agent」: the subject — a person, or an Agent — named,
 *    and 「想加你的{Agent}」): 「{name} 想加你的 {Agent}」.
 * Both name only what the reader's own list shows of that request. Null (today's sentence) when none still waits for them.
 */
export async function requestAlert(q: Queryable, readerId: string, requests: readonly AlertRequest[]): Promise<Alert | null> {
  for (const r of [...requests].reverse()) {
    if ("friendRequestId" in r) {
      const { rows } = await q.query<{ name: string }>(
        `select f.display_name as name from friend_requests r join principals f on f.id = r.from_id
          where r.id = $1 and r.to_id = $2 and r.status = 'pending' and r.expires_at >= now() and not ${blockedEitherWay("r.to_id", "r.from_id")}`,
        [r.friendRequestId, readerId],
      );
      const name = rows[0] ? cutText(rows[0].name, PUSH_NAME_CHARS, false, PUSH_NAME_BYTES) : "";
      if (name) return { title: PRODUCT_NAME, body: `${name} 想加你为好友` };
    } else {
      const { rows } = await q.query<{ name: string; agent: string }>(
        `select s.display_name as name, a.display_name as agent
           from agent_contacts c
           join principals a on a.id = c.agent_id and a.owner_id = $3
           join agents ag on ag.principal_id = c.agent_id and ag.deleted_at is null
           join principals s on s.id = c.subject_id
          where c.agent_id = $1 and c.subject_id = $2 and c.state = 'requested' and c.until > now()
            and not exists (select 1 from agents sa where sa.principal_id = c.subject_id and sa.deleted_at is not null)
            and not ${blockedEitherWay("a.owner_id", "c.person_id, c.subject_id")} and not ${blockedEitherWay("c.agent_id", "c.person_id, c.subject_id")}`,
        [r.agentId, r.subjectId, readerId],
      );
      const name = rows[0] ? cutText(rows[0].name, PUSH_NAME_CHARS, false, PUSH_NAME_BYTES) : "";
      const agent = rows[0] ? cutText(rows[0].agent, PUSH_NAME_CHARS, false, PUSH_NAME_BYTES) : "";
      if (name && agent) return { title: PRODUCT_NAME, body: `${name} 想加你的 ${agent}` };
    }
  }
  return null;
}
