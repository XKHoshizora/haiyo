import { PRODUCT_NAME } from "../brand.ts";
import type { Queryable } from "../db.ts";
import { MESSAGE_COLUMNS, toStored, type MessageRow } from "../messages/model.ts";
import { remarkColumn, remarkSql, remarksThere } from "../principals/remarks.ts";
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

/** What `from.name` is cut at (characters a person sees, and bytes): the iOS app's contract (NOTIF-AV). */
export const PUSH_FROM_CHARS = 64;
export const PUSH_FROM_BYTES = 512;

/**
 * A NAMED alert (NOTIF-AV): the alert, and who it names for the iOS app's communication notification — read at the same moment, under the
 * same checks. `prefix`: the start of the body that is never cut (「{from.name}：」 in a group, 「{owner} 想问：」 of a question card; the whole
 * body when it is a fixed sentence). The avatars are blob keys here, of a custom picture only; the notifier makes them signed links
 * (push/avatar-link.ts) — or leaves them out.
 */
export interface NamedAlert extends Alert {
  prefix: string;
  from: { id: string; name: string; avatarKey: string | null };
  group: { id: string; name: string; members: number; avatarKey: string | null } | null;
  mention: boolean;
}

type SenderRow = { display_name: string; handle: string; kind: string; owner_name: string | null; remark?: string | null };

/**
 * Letters of other scripts that look like Latin ones, by the Latin letter they are read as (and the digits 0 and 1, read as o and i): a
 * name made of them reads as the product's to a person.
 */
const LOOK_ALIKES: Readonly<Record<string, string>> = {
  a: "АаΑα", // Cyrillic А а, Greek Α α
  b: "ВΒ", // Cyrillic В, Greek Β
  c: "Сс", // Cyrillic С с
  d: "Ԁԁ", // Cyrillic Ԁ ԁ
  e: "ЕеΕ", // Cyrillic Е е, Greek Ε
  h: "НһΗ", // Cyrillic Н һ, Greek Η
  i: "ІіΙιı1", // Cyrillic І і, Greek Ι ι, dotless ı, 1
  j: "Јј", // Cyrillic Ј ј
  k: "КΚ", // Cyrillic К, Greek Κ
  l: "ӏ", // Cyrillic ӏ
  m: "МΜ", // Cyrillic М, Greek Μ
  n: "Ν", // Greek Ν
  o: "ОоΟο0", // Cyrillic О о, Greek Ο ο, 0
  p: "РрΡρ", // Cyrillic Р р, Greek Ρ ρ
  s: "Ѕѕ", // Cyrillic Ѕ ѕ
  t: "ТΤ", // Cyrillic Т, Greek Τ
  x: "ХхΧχ", // Cyrillic Х х, Greek Χ χ
  y: "УуҮүΥ", // Cyrillic У у Ү ү, Greek Υ
  z: "Ζ", // Greek Ζ
};
const LATIN_OF = new Map(Object.entries(LOOK_ALIKES).flatMap(([latin, others]) => [...others].map((c) => [c, latin] as const)));

/**
 * A text's words as compared with the product's name: what a person sees of it (`plainLine`), width folded and accents dropped (NFKD,
 * no combining marks), look-alike letters read as the Latin ones in their case (`LOOK_ALIKES`), cut into words where a person reads a
 * break — anything but a Latin letter or a digit (a space, a dot, a dash, a bracket, a Chinese character) and a lower-case letter
 * followed by a capital (「MyHaiyo」) — then lower case, with `l` read as `i` (「HAlYO」: a lower-case L is a capital I to the eye).
 */
const productWords = (text: string): string[] =>
  [...plainLine(text).normalize("NFKD").replace(/\p{M}/gu, "")]
    .map((c) => {
      const latin = LATIN_OF.get(c);
      return latin === undefined ? c : c !== c.toLowerCase() ? latin.toUpperCase() : latin;
    })
    .join("")
    .replace(/(\p{Ll})(?=\p{Lu})/gu, "$1 ")
    .toLowerCase()
    .replace(/l/g, "i")
    .split(/[^a-z0-9]+/)
    .filter((w) => w !== "");
const PRODUCT_KEY = productWords(PRODUCT_NAME).join("");

/**
 * Whether a name or a title a push shows could be read as the product's own (security review S3-3, fix round H6): the product's name is
 * one of its words, or a run of its words spelled apart — 「Haiyo」, 「Haiyo 官方」, 「Haiyo通知」, 「【ＨＡＩＹＯ】通知」, 「H.a.i.y.o」, 「Наіуо」 in
 * Cyrillic, 「Ha1y0」, 「HAlYO」. Never the letters inside a word of one's own (「Shaiyo」, 「Zhai Yong」, 「Shanghai Young」). It is never refused
 * or hidden, only shown with whose it is (`shownName`, `shownTitle`).
 */
export function looksLikeProduct(text: string): boolean {
  const words = productWords(text);
  for (let i = 0; i < words.length; i++) {
    let run = "";
    for (let j = i; j < words.length && run.length < PRODUCT_KEY.length; j++) {
      run += words[j];
      if (run === PRODUCT_KEY) return true;
    }
  }
  return false;
}

/**
 * A sender's name as a push shows it (cut at 40 characters a person sees). One that could be read as the product's (`looksLikeProduct`)
 * or as nothing at all says whose it is: 「{name}（@{handle}）」 — no one can make a push that looks like the product's own
 * (「Haiyo / 你有新的申请」).
 */
export function shownName(name: string, handle: string): string {
  const shown = cutText(name, PUSH_NAME_CHARS, false, PUSH_NAME_BYTES);
  return plainLine(name) === "" || looksLikeProduct(name) ? `${shown}（@${handle}）` : shown;
}

/**
 * A group's title as a push shows it (cut at 60): one that could be read as the product's says it is a group's — 「{title}（群）」 — unless
 * what is shown ends in 群 already (「Haiyo 测试群」, not 「Haiyo 测试群（群）」).
 */
export function shownTitle(title: string): string {
  const shown = cutText(title, PUSH_TITLE_CHARS, false, PUSH_TITLE_BYTES);
  return looksLikeProduct(title) && !shown.trimEnd().endsWith("群") ? `${shown}（群）` : shown;
}

/**
 * What a message's push says to `readerId` at `detail` (`full` or `sender`; `none` never comes here: today's payload), read NOW — at the
 * push's send — under the same visibility the app applies to that reader: the message as `toWireForReaders` gives it to them (THE
 * visibility rule, and every owner-only rule of the wire — an errand's card or report, a memory notice, a persona card — as the app
 * has them). Null — and the push says what it always said — when that reader is given nothing of it now (not there any more, not
 * theirs to read), when a block stands between them and its sender, or when it is a system card (no one's own message: never named, at
 * any setting — an errand's card B is pushed for included).
 *
 *  - who: the sender's name as the reader's conversation list names them — the reader's own 备注名 for them when they gave one
 *    (principals/remarks.ts), else their display name; an Agent's its name (or the reader's 备注名 for it);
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
  const named = await namedMessage(q, read, readerId, conversationId, seq, detail);
  return named === null ? null : { title: named.title, body: named.body };
}

/**
 * `messageAlert`, with who it names (NOTIF-AV, `NamedAlert`) — given exactly when the alert names its sender, of the same reading:
 *  - `from`: the sender (a question card's: the asking Agent), its id, and its name as the alert says it, cut at 64 (`PUSH_FROM_CHARS`) —
 *    the very string of the title in a direct chat and of the body's 「{name}：」 in a group; its picture's key when it has a custom one (and
 *    is no deleted Agent);
 *  - `group` (a group with a name only — the alert's title, already cut at 60 and 「（群）」 after it when it reads as the product's
 *    (`shownTitle`): 63 at most, within the contract's 100): its id, the current member
 *    count (the real number, fewer than 3 included), its picture's key when it has one and the reader is a current member (as
 *    conversations/groups.ts `groupAvatarKey` reads it);
 *  - `mention`: the message's stored mentions (decided by the service at the send: what the web's `namesAgent` reads) name the reader — not
 *    where the reader's app draws mentions inert (an Agent's social conversation, a report).
 */
export async function namedMessage(q: Queryable, read: ReadConfig, readerId: string, conversationId: string, seq: number, detail: Exclude<NotificationDetail, "none">): Promise<NamedAlert | null> {
  const stored = await q.query<MessageRow>(`select ${MESSAGE_COLUMNS} from messages m where m.conversation_id = $1 and m.seq = $2`, [conversationId, seq]);
  if (!stored.rows[0]) return null;
  const message = toStored(stored.rows[0]);
  const reader = readerId.toLowerCase();
  const wire = (await toWireForReaders(q, [reader], [message], read)).get(reader)?.[0];
  if (!wire || wire.removed) return null;
  // A block either way between the reader and the sender — an Agent's own, or its owner's (as agents/runs.ts and the push's targets
  // read an Agent's) — read now: nothing of the sender then, as before this setting existed (today's payload). The reader's own 备注名
  // for the sender (`remark`) beside it, when the table is there.
  // Check both optional tables in one cheap statement (a pre-123 rollback schema has neither
  // `contact_remarks` nor `agent_groups`, and querying a missing table would abort a caller's tx).
  // A group may be stored as `type = 'group'` or as `agent_social` with an `agent_groups` row; its
  // member count is speaking seats only (watching owners hold observer seats and are not members).
  const { rows: schema } = await q.query<{ remarks: boolean; groups: boolean }>(
    "select to_regclass('contact_remarks') is not null as remarks, to_regclass('agent_groups') is not null as groups",
  );
  const remarks = schema[0]?.remarks === true;
  const isGroupSql = schema[0]?.groups === true
    ? "(c.type = 'group' or exists (select 1 from agent_groups ag where ag.conversation_id = c.id))"
    : "(c.type = 'group')";
  const facts = await q.query<SenderRow & { type: string; is_group: boolean; title: string | null; blocked: boolean; sender_avatar: string | null; group_avatar: string | null; members: number | null }>(
    `select c.type, ${isGroupSql} as is_group, c.title, p.display_name, p.handle, p.kind, o.display_name as owner_name${remarkColumn(remarks, "p", "$3::uuid")},
            ${blockedEitherWay("$3::uuid", "p.id, coalesce(p.owner_id, p.id)")} as blocked,
            case when exists (select 1 from agents da where da.principal_id = p.id and da.deleted_at is not null) then null else p.avatar_key end as sender_avatar,
            case when ${isGroupSql} and c.closed_at is null
                  and exists (select 1 from memberships rm where rm.conversation_id = c.id and rm.principal_id = $3 and rm.left_seq is null)
                 then c.avatar_key end as group_avatar,
            case when ${isGroupSql} then (select count(*)::int from memberships cm where cm.conversation_id = c.id and cm.left_seq is null and cm.role = 'speaker') end as members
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
  // The sender's name is ONE string — the title in a direct chat, the body's 「{who}：」 in a group and `from.name` — cut at 64 too (the
  // contract's bound for `from.name`; a name is cut at 40 already, so only a name with its handle added can reach it).
  const fromName = (name: string): string => cutText(name, PUSH_FROM_CHARS, false, PUSH_FROM_BYTES);
  const who = fromName(shownName(f.remark ?? f.display_name, f.handle));
  const groupName = f.is_group && f.title ? shownTitle(f.title) : "";
  const title = groupName || who;
  const prefix = groupName ? `${who}：` : "";

  // A system card — an errand's card to an Agent's owner (B's 「收到」 card), a preview, a vault offer, any notice — is no one's own
  // message: never named, at any setting (today's payload).
  if (message.kind === "system") return null;

  const fromAgent = f.kind === "agent";
  // A question card: what the reader's wire draws as one (web state/question.js `isQuestionCard`, data/personErrand.js `openingOf`): an
  // Agent's text of a social pair conversation, no report, carrying `errand: { id }` — which the wire gives only to X's opening of a person
  // errand (messages/read.ts: tagged with the errand it names). Named as the posted card names them (`questionNames`).
  const question = f.type === "agent_social" && !f.is_group && fromAgent && wire.kind === "text" && wire.report !== true && typeof wire.errand?.id === "string" ? wire.errand.id : null;
  const asked = question === null ? null : await questionNames(q, conversationId, readerId, question, { agent: f.display_name, owner: f.owner_name });
  const opening = asked ? cutText(asked.owner, PUSH_NAME_CHARS, false, PUSH_NAME_BYTES) : "";
  const askedBy = asked ? fromName(shownName(asked.agent, f.handle)) : "";
  if (asked && (!opening || !askedBy)) return null;

  // A mention as the reader's app draws it (data/viewmodel.js `messageView`): in a social pair conversation (an errand's thread S or
  // friend pair: what is said there is drawn inert) and in a report (转述) as it was written; in any group — `type = 'group'` or
  // `agent_groups` — `@` and the name of a member of this conversation now, as written when it is no member (never looked up among everyone).
  const inert = (f.type === "agent_social" && !f.is_group) || wire.report === true;
  // Who it names (NOTIF-AV): the sender — a question card's Agent, by the name its card says —, the group, and whether the reader is mentioned.
  const named = (alert: Alert, keep: string): NamedAlert => ({
    ...alert,
    prefix: keep,
    from: { id: message.senderId, name: opening ? askedBy : who, avatarKey: f.sender_avatar },
    group: groupName ? { id: conversationId, name: groupName, members: f.members ?? 0, avatarKey: f.group_avatar } : null,
    mention: !inert && (wire.mentions ?? []).some((m) => m.id.toLowerCase() === reader),
  });
  const said = (text: string, cut = false): NamedAlert => named({ title, body: bodyText(prefix, text, cut) || bodyText(prefix, SENDER_BODY) }, prefix);
  const asking = (): NamedAlert => {
    const body = `替 ${opening} 来问你一件事`;
    return named({ title: askedBy, body }, body);
  };

  if (detail === "sender") return opening ? asking() : said(SENDER_BODY);

  const names = inert ? new Map<string, string>() : await mentionedNames(q, conversationId, readerId, remarks, wire.mentions?.map((m) => m.id) ?? []);
  const line = messageLine(inert ? { ...wire, mentions: [] } : wire, { fromAgent, known: (id) => names.get(id.toLowerCase()) ?? null });
  if (opening) {
    const keep = `${opening} 想问：`;
    const body = bodyText(keep, line.text, line.cut);
    return body ? named({ title: askedBy, body }, keep) : asking();
  }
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
 * The names a message's mentions show (as the web draws a mention: `@` and the name its reader is shown — their own 备注名 for that member
 * when they gave one, else the display name), by lower-case id: of the current members of the conversation alone — whom its reader sees
 * there. Anyone else is not looked up (the mention reads as written). `remarks`: the table of 备注名 is there (`remarksThere`).
 */
async function mentionedNames(q: Queryable, conversationId: string, readerId: string, remarks: boolean, ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const { rows } = await q.query<{ id: string; name: string }>(
    `select p.id, ${remarks ? `coalesce(${remarkSql("p", "$3::uuid")}, p.display_name)` : "p.display_name"} as name from principals p
       join memberships ms on ms.principal_id = p.id and ms.conversation_id = $1 and ms.left_seq is null
      where p.id = any($2::uuid[])`,
    remarks ? [conversationId, ids, readerId] : [conversationId, ids],
  );
  return new Map(rows.map((r) => [r.id.toLowerCase(), r.name]));
}

/** A request a push stands for (push/notify.ts `WaitingRequest`). */
export type AlertRequest = { friendRequestId: string } | { agentId: string; subjectId: string } | { friendshipId: string };

/**
 * What a request's push says to `readerId` at `full` or `sender` (the two are the same: a request has no words of its own), read NOW,
 * of the newest of `requests` that still waits for that reader — under the conditions the push's own re-check reads (notify.ts
 * `waitingSql`: not withdrawn, answered, expired, nor across a block) and the reader's own lists show:
 *  - a friend request (通讯录's 「申请添加你为好友」, the asker named): 「{name} 想加你为好友」;
 *  - an add of one of the reader's Agents that waits for them (通讯录's 「别人想添加我的 Agent」: the subject — a person, or an Agent — named,
 *    and 「想加你的{Agent}」): 「{name} 想加你的 {Agent}」.
 * Both name only what the reader's own list shows of that request. Null (today's sentence) when none still waits for them. Under the
 * product's own title, the asker's name that could be read as the product's says whose it is (`shownName`: 「Haiyo 官方（@lin） 想加你为好友」);
 * the reader's own Agent is named as they named it. Whoever else is named, by the reader's own 备注名 for them when they gave one
 * (principals/remarks.ts), as their lists show them.
 */
export async function requestAlert(q: Queryable, readerId: string, requests: readonly AlertRequest[]): Promise<Alert | null> {
  const remarks = await remarksThere(q);
  /** SQL: principal `p`'s name as the reader (`reader`: their id's parameter in the statement) is shown it. */
  const shown = (p: string, reader: string): string => (remarks ? `coalesce(${remarkSql(p, reader)}, ${p}.display_name)` : `${p}.display_name`);
  for (const r of [...requests].reverse()) {
    if ("friendRequestId" in r) {
      const { rows } = await q.query<{ name: string; handle: string }>(
        `select ${shown("f", "$2::uuid")} as name, f.handle::text as handle from friend_requests r join principals f on f.id = r.from_id
          where r.id = $1 and r.to_id = $2 and r.status = 'pending' and r.expires_at >= now() and not ${blockedEitherWay("r.to_id", "r.from_id")}`,
        [r.friendRequestId, readerId],
      );
      const name = rows[0] ? cutText(rows[0].name, PUSH_NAME_CHARS, false, PUSH_NAME_BYTES) : "";
      if (name) return { title: PRODUCT_NAME, body: `${shownName(rows[0]!.name, rows[0]!.handle)} 想加你为好友` };
    } else if ("friendshipId" in r) {
      // An Agent friendship asked of one of the reader's Agents (Agent friends, step A §6): whose Agent asks, and which of theirs.
      const { rows } = await q.query<{ owner: string; asker: string; asked: string }>(
        `select ${shown("ao", "$2::uuid")} as owner, ${shown("a", "$2::uuid")} as asker, o.display_name as asked
           from agent_friendships f
           join principals a on a.id = f.asked_by join principals ao on ao.id = a.owner_id
           join principals o on o.id = case when f.asked_by = f.lo_id then f.hi_id else f.lo_id end and o.owner_id = $2
          where f.id = $1 and f.state = 'requested' and f.until > now()
            and not exists (select 1 from agents fa where fa.principal_id in (f.lo_id, f.hi_id) and fa.deleted_at is not null)`,
        [r.friendshipId, readerId],
      );
      const cut = (s: string | undefined): string => (s ? cutText(s, PUSH_NAME_CHARS, false, PUSH_NAME_BYTES) : "");
      const [owner, asker, asked] = [cut(rows[0]?.owner), cut(rows[0]?.asker), cut(rows[0]?.asked)];
      if (owner && asker && asked) return { title: PRODUCT_NAME, body: `${owner}的${asker}想和你的${asked}做好友` };
    } else {
      const { rows } = await q.query<{ name: string; handle: string; agent: string }>(
        `select ${shown("s", "$3::uuid")} as name, s.handle::text as handle, a.display_name as agent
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
      if (name && agent) return { title: PRODUCT_NAME, body: `${shownName(rows[0]!.name, rows[0]!.handle)} 想加你的 ${agent}` };
    }
  }
  return null;
}

/**
 * A yes has no words of its own. As for an incoming request, full and sender say the same thing,
 * using the reader's name for the other party. An Agent may have asked for this contact too. In
 * that case its owner needs both names to know which of their Agents has just made a friend.
 */
export async function acceptedAlert(q: Queryable, reader: string, asker: string, other: string): Promise<Alert | null> {
  const remarks = await remarksThere(q);
  const { rows } = await q.query<{ name: string; handle: string; mine: string | null }>(
    `select ${remarks ? `coalesce(${remarkSql("o", "$3::uuid")}, o.display_name)` : "o.display_name"} as name, o.handle,
            case when a.kind = 'agent' then a.display_name end as mine
       from principals a join principals o on o.id = $2
      where a.id = $1 and coalesce(a.owner_id, a.id) = $3`,
    [asker, other, reader],
  );
  const pair = rows[0];
  if (!pair) return null;
  const who = shownName(pair.name, pair.handle);
  const whose = pair.mine === null ? "你" : cutText(pair.mine, PUSH_NAME_CHARS, false, PUSH_NAME_BYTES);
  return { title: PRODUCT_NAME, body: `${who} 通过了${whose}的好友申请` };
}

/**
 * An errand's card is visible only to its addressee. Require the same wire the owner would get in
 * the chat. Never serialise a card, a vault note, the opening or a report. The received card names
 * the asking Agent as it was when asked; the other notices come from the reader's own Agent.
 */
export async function errandAlert(q: Queryable, read: ReadConfig, reader: string, chat: string, seq: number, detail: Exclude<NotificationDetail, "none">): Promise<Alert | null> {
  const stored = await q.query<MessageRow>(`select ${MESSAGE_COLUMNS} from messages m where m.conversation_id = $1 and m.seq = $2`, [chat, seq]);
  if (!stored.rows[0]) return null;
  const message = toStored(stored.rows[0]);
  const wire = (await toWireForReaders(q, [reader], [message], read)).get(reader)?.[0];
  const notice = wire?.system;
  if (!wire || !notice?.card) return null;
  const said = (title: string, line: string): Alert | null => title ? { title, body: detail === "sender" ? SENDER_BODY : bodyText("", line) } : null;
  if (notice.event === "errand_received") {
    const { owner, agent } = (notice.card as { askedBy: { owner: string; agent: string } }).askedBy;
    return said(cutText(agent, PUSH_NAME_CHARS, false, PUSH_NAME_BYTES), `替 ${cutText(owner, PUSH_NAME_CHARS, false, PUSH_NAME_BYTES)} 发来一件托办`);
  }
  const { rows } = await q.query<{ display_name: string; handle: string }>("select display_name, handle from principals where id = $1 and owner_id = $2", [message.senderId, reader]);
  if (!rows[0]) return null;
  const title = shownName(rows[0].display_name, rows[0].handle);
  if (notice.event === "errand_vault") return said(title, "这次托办需要你确认保险箱里的内容");
  if (notice.event !== "errand_line") return null;
  return said(title, notice.code === "asks_you" ? "这次托办有件事要问你" : wire.text || "这次托办没能完成");
}

/**
 * A 留言 belongs to the owner's inbox. The stored notice is the sentence shown to that owner, even
 * when they cannot read the conversation that prompted it. Never fetch the caller's message here.
 */
export async function waitingAlert(q: Queryable, reader: string, agent: string, notice: string, detail: Exclude<NotificationDetail, "none">): Promise<Alert | null> {
  const { rows } = await q.query<{ text: string; display_name: string | null; handle: string }>(
    `select n.text, p.display_name, p.handle from external_waiting_notices n
       left join principals p on p.id = n.sender_id
      where n.id = $1 and n.owner_id = $2 and n.agent_id = $3 and n.pushed`,
    [notice, reader, agent],
  );
  const n = rows[0];
  if (!n) return null;
  const title = n.display_name ? shownName(n.display_name, n.handle) : PRODUCT_NAME;
  return { title, body: detail === "sender" ? "给你留了言" : bodyText("", n.text) };
}

/**
 * The actor's name is shown as the reader knows it. Someone removed cannot see a later rename:
 * if the title changed after the notice, leave it out. The sender-only setting leaves out the
 * group name too. No member list, message or private group picture is ever needed here.
 */
export async function groupAlert(q: Queryable, t: { principalId: string; actorId: string; conversationId: string; pushSeq: number; removed: boolean }, detail: Exclude<NotificationDetail, "none">): Promise<Alert | null> {
  const remarks = await remarksThere(q);
  const { rows } = await q.query<{ display_name: string; handle: string; title: string | null; remark?: string | null }>(
    `select p.display_name, p.handle${remarkColumn(remarks, "p", "$4::uuid")},
            case when not exists (select 1 from messages m where m.conversation_id = c.id and m.seq > $3
                  and m.kind = 'system' and m.body ->> 'event' = 'group_renamed') then c.title end as title
       from conversations c join principals p on p.id = $2 where c.id = $1`,
    remarks ? [t.conversationId, t.actorId, t.pushSeq, t.principalId] : [t.conversationId, t.actorId, t.pushSeq],
  );
  const r = rows[0];
  if (!r) return null;
  const who = shownName(r.remark ?? r.display_name, r.handle);
  const group = detail === "full" && r.title ? ` ${shownTitle(r.title)}` : "";
  const action = t.removed ? "你已被移出群聊" : `${who} 邀请你加入了群聊`;
  return { title: PRODUCT_NAME, body: bodyText("", action + group) };
}
