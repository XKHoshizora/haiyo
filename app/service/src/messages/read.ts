import { subscribe } from "../listeners.ts";
import { displayPreview } from "../../../shared/display-fences.mjs";
import type { FastifyBaseLogger } from "fastify";
import { pollPreview } from "./polls.ts";
import { cardsFor, cardText } from "./choices.ts";
import { formatPoints } from "../accounts/store.ts";
import type { Config, ReasoningLevel } from "../config.ts";
import { attentionAfterSql } from "../conversations/attention.ts";
import { VISIBLE_IN_ORDER_JOIN, VISIBLE_JOIN, visibleJoin, type ConversationType } from "../conversations/store.ts";
import { companyOf, laterJoinerDisclosures, type ExternalOf } from "../conversations/system.ts";
import { UNASKED_COLUMNS, unaskedSql } from "../agents/origin.ts";
import type { Queryable } from "../db.ts";
import { withdrawnLabels } from "../site-config.ts";
import type { ErrandWire } from "../errands/deliver.ts";
import type { StoredOp } from "../memory/apply.ts";
import { previewsOf } from "../attachments/making/store.ts";
import { withoutText } from "../attachments/names.ts";
import { inputsSeenBy, picturesByAttachment } from "../images/records.ts";
import { dreamLines, linesOf } from "../memory/lines.ts";
import { digestCardsOf } from "../memory/digest-read.ts";
import { usedNotesOf } from "../memory/used.ts";
import { exactTs } from "../memory/write.ts";
import { givenLinksOf } from "./links.ts";
import { citesOf, foundOf, handedWebPages, lookupsOf, queriesOf, webCitesOf, webSourcesOf, type Cite, type MessageRef } from "./lookups.ts";
import {
  albumCoverageSchema,
  albumText,
  attachmentsOf,
  coverageWireSchema,
  FAILED_PICTURE,
  isAlbum,
  isAlbumFiles,
  MESSAGE_COLUMNS,
  pictureNoteSchema,
  postingRun,
  removedFilesOf,
  replyFilesOf,
  replyPictureOf,
  toStored,
  type AlbumFiles,
  type AttachmentRef,
  type CoverageReason,
  type MessageRow,
  type RecordLine,
  type StoredMessage,
  type WireCoverage,
  type WireMessage,
} from "./model.ts";
import { asForwarded, forwardedLines, forwardedMark, forwardedNames, forwardedOf, forwardedShort, nameIn, NO_NAMES, recordCard, type Names } from "./forwarded.ts";
export { acknowledgementTxn, postingRun } from "./model.ts";
import { externalWire, principalsOf, PRODUCT_NAMES, type SyncPrincipal } from "./principals.ts";
import { didOpen } from "../words/lock.ts";

/**
 * What rendering a message needs of the configuration: the site models, whose labels `via` names them by when a message
 * is read (README "Wire shapes").
 */
/**
 * `errands`, `social` (optional; every caller passes the app's whole config): whether an errand's card offers anything to do (with
 * `ERRANDS.enabled` false a card is history only) and whether the Agent an errand's card names may still be found (`SOCIAL.enabled`).
 */
export type ReadConfig = { fullVoters?: boolean } & Partial<Pick<Config, "chatChoices">> & Pick<Config, "siteModels"> & Partial<Pick<Config, "errands" | "social" | "memory" | "images">>;

export const QUOTE_MAX_CHARS = 200;

function truncate(text: string, max: number): string {
  let out = "";
  let n = 0;
  for (const ch of text) {
    if (n++ === max) break;
    out += ch;
  }
  return out;
}

const wireText = (m: StoredMessage): string => (typeof m.body.text === "string" ? m.body.text : "");

/**
 * A file message's files by T0's one rule (`attachmentsOf`: only well-formed files; `attachments`, when present, alone decides): an
 * album (`isAlbum`: 2 to 10) as `album`, else at most its one file as `one`. A one-file message's well-formed `attachment` is read
 * exactly as before albums, so its bytes on the wire are unchanged; a file that is not well formed is no file (never a failed read).
 * A TEXT message — an Agent's reply, the only writer (agents/conversation.ts `postAsAgent`; pictures in chat, design 2026-12-07 §10) —
 * may hold ONE picture: its well-formed `attachment` when that is an inline still (`replyPictureOf`), as `one`. THE projection every
 * reader shares: the wire, a quote of it (`attachmentName`), both searches (they render through here), the push's line.
 */
const filesOf = (m: StoredMessage): { album: AlbumFiles | null; one: AttachmentRef | null } => {
  if (m.kind === "text") return { album: null, one: replyPictureOf(m.body) };
  if (m.kind !== "file") return { album: null, one: null };
  const files = attachmentsOf(m.body);
  if (isAlbum(m.body) && isAlbumFiles(files)) return { album: files, one: null };
  return { album: null, one: files.length === 1 ? files[0]! : null };
};

/** A message whose stored body is not an object (no writer makes one) is read as one with an empty body: nothing of it fails a read. */
const withObjectBody = (m: StoredMessage): StoredMessage =>
  typeof m.body === "object" && m.body !== null && !Array.isArray(m.body) ? m : { ...m, body: {} };

/**
 * The projection of a run's coverage record (design 2026-12-01 §6.4) for one reader: `entries` are the record's entries the visibility
 * query kept (that reader's own file messages, which they can see now), each parsed alone with `albumCoverageSchema` — one that does
 * not parse is left out, never an error, and a message named twice counts once. ONE summary of all of them (the owner's rule at the
 * step-0 integration, T4 part 2: one quiet line per reply, never one per file): `n` every file of those messages, how many were
 * `shown`, `truncated`, and omitted for each reason (only reasons above 0). `null` — no key — when nothing is kept or every file was
 * shown. The result is checked against `coverageWireSchema` (what the response is serialised with) and dropped when it does not fit,
 * so a stored record can never fail a read. Seqs, ids, names, sizes and the sender are never in it.
 */
export function coverageOf(entries: unknown): WireCoverage | null {
  if (!Array.isArray(entries)) return null;
  const seen = new Set<number>();
  const reasons: Partial<Record<CoverageReason, number>> = {};
  let n = 0;
  let shownCount = 0;
  let truncated = 0;
  for (const raw of entries) {
    const parsed = albumCoverageSchema.safeParse(raw);
    if (!parsed.success || seen.has(parsed.data.seq)) continue;
    seen.add(parsed.data.seq);
    n += parsed.data.n;
    for (const item of parsed.data.items) {
      if (item.state === "shown") shownCount++;
      else if (item.state === "truncated") truncated++;
      // (An omitted item always has its reason: `coverageItemSchema`.)
      else if (item.reason !== undefined) reasons[item.reason] = (reasons[item.reason] ?? 0) + 1;
    }
  }
  if (n === 0 || shownCount === n) return null;
  const projected = { n, shown: shownCount, truncated, reasons };
  return coverageWireSchema.safeParse(projected).success ? projected : null;
}

/** A file as the wire carries it: its five fields only, `mime` when known. */
const wireFile = (f: AttachmentRef): AttachmentRef => ({ id: f.id, name: f.name, size: f.size, inline: f.inline, ...(f.mime ? { mime: f.mime } : {}) });

type WireProposal = NonNullable<WireMessage["proposal"]>;

/** A persona proposal as `toWireForReaders` reads it: whose Agent's it is decides who is shown it. */
interface ProposalRow {
  id: string;
  message_id: string;
  owner_id: string;
  status: WireProposal["status"];
  persona: string;
  intro: string | null;
  field: string | null;
  appellation: string | null;
  /** Its 关于你: null when it names none, or the Agent's memory is off now (then it is not offered: memory/about.ts). */
  about: string[] | null;
  /** Confirmed: the 称呼 set in the profile after the card was made, kept in place of its suggestion (null: none). */
  kept_appellation: string | null;
  /** Confirmed: its 关于你 items not written, and why (null: none; or the Agent's memory is off now, as `about`). */
  not_kept: Array<{ text: string; why: "rule" | "full" }> | null;
  /** Open, but the Agent's persona has moved past the version it was made against. */
  stale: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The notice of a block or of its lifting, in the pair's direct chat (social/blocks.ts). */
const isBlockNotice = (m: StoredMessage): boolean => m.kind === "system" && (m.body.event === "blocked" || m.body.event === "unblocked");

/** The proposal a message's body names (`postAsAgent` writes `proposalId`; nobody can send one), or null. */
const proposalIdOf = (m: StoredMessage): string | null =>
  m.kind === "text" && typeof m.body.proposalId === "string" && UUID.test(m.body.proposalId) ? m.body.proposalId : null;

/**
 * The proposals `msgs` name, by id, in one query: each with its Agent's owner and whether it is stale now (open, but
 * the persona version moved: computed at read time, the stored status changes only when a confirmation hits it).
 */
async function proposalsOf(q: Queryable, msgs: StoredMessage[]): Promise<Map<string, ProposalRow>> {
  const ids = [...new Set(msgs.map(proposalIdOf).filter((id): id is string => id !== null))];
  if (ids.length === 0) return new Map();
  const { rows } = await q.query<ProposalRow>(
    `select pp.id, pp.message_id::text, p.owner_id, pp.status, pp.persona, pp.intro, pp.field, pp.appellation, case when a.memory then pp.about end as about,
            pp.kept_appellation, case when a.memory then pp.not_kept end as not_kept,
            (pp.status = 'open' and pp.base_persona_version <> a.persona_version) as stale
       from persona_proposals pp
       join agents a on a.principal_id = pp.agent_id
       join principals p on p.id = pp.agent_id
      where pp.id = any($1::uuid[])`,
    [ids],
  );
  return new Map(rows.map((r) => [r.id, r]));
}

function toWireProposal(r: ProposalRow): WireProposal {
  return {
    id: r.id,
    status: r.stale ? "stale" : r.status,
    persona: r.persona,
    ...(r.intro === null ? {} : { intro: r.intro }),
    ...(r.field === null ? {} : { field: r.field }),
    ...(r.appellation === null ? {} : { appellation: r.appellation }),
    ...(r.about === null || r.about.length === 0 ? {} : { about: r.about }),
    ...(r.kept_appellation === null ? {} : { keptAppellation: r.kept_appellation }),
    ...(r.not_kept === null || r.not_kept.length === 0 ? {} : { notKept: r.not_kept }),
  };
}

/** The proposal `m` made, of those `proposalsOf` read, when `reader` owns the Agent that made it: nobody else is shown it. */
const proposalShown = (proposals: ReadonlyMap<string, ProposalRow>, m: StoredMessage, reader: string): ProposalRow | null => {
  const id = proposalIdOf(m);
  const p = id === null ? undefined : proposals.get(id);
  return p && p.message_id === m.id && p.owner_id === reader ? p : null;
};

/** The same, of one message, as the wire says it. */
export async function proposalFor(q: Queryable, m: StoredMessage, reader: string): Promise<WireProposal | null> {
  const p = proposalShown(await proposalsOf(q, [m]), m, reader);
  return p && toWireProposal(p);
}

type WireVia = NonNullable<WireMessage["via"]>;
type SiteOrProviderVia = Extract<WireVia, { model: unknown }>;
type WireReceipt = NonNullable<WireMessage["receipts"]>[number];

/** One `(conversationId, readerId, seq)` whose rendered `receipts` changed and should be re-pushed to `readerId`. */
export interface ReceiptTarget {
  conversationId: string;
  readerId: string;
  seq: number;
}

/**
 * Distinct `(conversationId, readerId, seq)` messages whose 留言 calls belonged to `runId`: for callers (`agents/conversation.ts`
 * `postAsAgent`, S2 `hub.ts`, S4 `waiting.ts`) to push a refreshed copy to each sender once the run answers or settles.
 */
export async function receiptTargetsOfRun(q: Queryable, runId: string): Promise<ReceiptTarget[]> {
  const { rows } = await q.query<{ conversation_id: string; receipt_to: string; seq: string }>(
    "select distinct conversation_id, receipt_to, seq::text from external_waiting where run_id = $1 order by conversation_id, receipt_to, seq::text",
    [runId],
  );
  return rows.map((r) => ({ conversationId: r.conversation_id, readerId: r.receipt_to, seq: Number(r.seq) }));
}

/** Whether rendered message `m` carries a `receipts` state (waiting, expired, or cleared `[]`) that a re-push (`Hub.pushCharged`) must deliver. */
export const hasReceiptUpdate = (m: WireMessage | undefined): boolean => m?.receipts !== undefined;

/**
 * SQL fragments spliced into `toWireForReaders`'s visibility query ONLY when S8's switch (`externalWire`) is on — zero extra statements
 * for in-site messages, and byte-for-byte unchanged SQL when S8 is off.
 */
export const EXTERNAL_VIA_OUTER = ", posting.billing as via_billing, posting.ext as via_ext";
/**
 * (EI-10) The external run's own processor (`agent_runs.processor`, written at its acceptance, migration 106): a run says who processed
 * IT, never a processor read later; '' (unread at acceptance) is the company line's fallback. A run with none recorded (accepted before
 * 106) reads its Agent's, as before.
 */
export const EXTERNAL_VIA_INNER = `, run.billing as billing, case when run.source = 'external' then (select jsonb_build_object('product', xr.product, 'processor', coalesce(run.processor, xr.processor))
      from agents xg join external_agents xr on xr.agent_id = xg.principal_id
     where xg.principal_id = sender.id and xg.producer = 'external') end as ext`;
export const EXTERNAL_RECEIPT_COLUMN =
  ", exists (select 1 from external_waiting ew where ew.conversation_id = m.conversation_id and ew.receipt_to = r.reader_id and ew.seq = m.seq) as has_receipts";

/**
 * What the visibility query of `toWireForReaders` reads of the run that posted a message, for the reader who owns the
 * Agent that sent it (every column null for anyone else, and when any of the run's records is missing).
 */
interface ViaRow {
  via_source: "site" | "provider" | "external" | null;
  via_model: string | null;
  via_reasoning: ReasoningLevel | null;
  /** The upstream refused that level and the reply was made without it (migration 159). */
  via_left_out?: boolean | null;
  /** Micro-points charged for the run (free allowance plus balance), as text. */
  via_points: string | null;
  /** Whether the run spoke unasked (agents/origin.ts `unaskedSql`: by its cause, as 最近做了什么 counts it; never by its lane alone). */
  via_proactive: boolean | null;
  /** The web searches its points include (usage record `web_searches`, migration 064). */
  via_web: number | null;
  /** Only with S8's switch on: persisted billing and external Agent metadata for `via_source = 'external'`. */
  via_billing?: "subscription" | "key" | "vendor" | null;
  via_ext?: ExternalOf | null;
}

/**
 * `via` from what the query read: for an external reply (S8, switch on), `{source: "external", product, label, billing, processor}`
 * without requiring a site model or usage record; for a site model its id and current or last published label, else the catalogue's name for it (id if unknown; never
 * upstream name, address, key variable or prices); for a provider model the name its owner saved; `webSearches` only when its run searched the web.
 */
function toWireVia(r: ViaRow, config: ReadConfig, withdrawn: ReadonlyMap<string, string>): WireVia | null {
  if (r.via_source === "external") {
    if (r.via_billing == null || r.via_ext == null) return null;
    return {
      source: "external",
      product: r.via_ext.product,
      label: PRODUCT_NAMES[r.via_ext.product],
      billing: r.via_billing,
      processor: companyOf(r.via_ext),
    };
  }
  if (r.via_source === null || r.via_model === null || r.via_reasoning === null || r.via_points === null) return null;
  const id = r.via_model;
  const model: SiteOrProviderVia["model"] =
    r.via_source === "site" ? { source: "site", id, label: config.siteModels.find((m) => m.id === id)?.label ?? withdrawn.get(id) ?? id } : { source: "provider", model: id };
  return {
    model,
    reasoning: r.via_reasoning,
    // A key of its own, beside the level asked for: a page that does not know it still shows the line and its cost.
    ...(r.via_left_out === true ? { levelLeftOut: true as const } : {}),
    points: formatPoints(BigInt(r.via_points)),
    ...(r.via_proactive === true ? { proactive: true as const } : {}),
    ...(r.via_web !== null && r.via_web > 0 ? { webSearches: r.via_web } : {}),
  };
}

/** An errand's notice (errands/deliver.ts `ERRAND_EVENTS`: its card, B's card, the vault card, a line): for the owner it went to alone. */
const isErrandNotice = (m: StoredMessage): boolean =>
  m.kind === "system" && (m.body.event === "errand" || m.body.event === "errand_received" || m.body.event === "errand_vault" || m.body.event === "errand_line");

/** An errand's report (`body.report`, 转述: errands/deliver.ts writes it): marked for its Agent's owner alone. */
const isReport = (m: StoredMessage): boolean => m.kind === "text" && m.body.report === true;

/** A memory-change notice (`memory_changed`, written by the reviewer): for its owner alone. */
const isMemoryNotice = (m: StoredMessage): boolean => m.kind === "system" && m.body.event === "memory_changed";

/** An Agent's few words about what it learned (`learned_week`, memory/digest.ts): for its owner alone, its words and notes read now. */
const isDigestNotice = (m: StoredMessage): boolean => m.kind === "system" && m.body.event === "learned_week";

/** A persona-aid card (`persona_fact`, memory/persona-aid.ts): a sentence of the persona that looks like a fact; for its Agent's owner alone. */
const isPersonaCard = (m: StoredMessage): boolean => m.kind === "system" && m.body.event === "persona_fact";

/** How each persona card stands, and whose each is: the owners of the Agents the cards speak for, by Agent id, and the answers, by message id. */
async function personaCardsOf(q: Queryable, msgs: StoredMessage[]): Promise<{ owners: Map<string, string>; answers: Map<string, string> }> {
  const cards = msgs.filter(isPersonaCard);
  if (cards.length === 0) return { owners: new Map(), answers: new Map() };
  const agents = [...new Set(cards.map((m) => m.body.agentId).filter((id): id is string => typeof id === "string" && UUID.test(id)))];
  const owned = agents.length === 0 ? [] : (await q.query<{ id: string; owner_id: string }>("select id, owner_id from principals where id = any($1::uuid[]) and owner_id is not null", [agents])).rows;
  const answered = await q.query<{ message_id: string; answer: string }>("select message_id::text, answer from social_card_answers where message_id = any($1::bigint[])", [cards.map((m) => m.id)]);
  return { owners: new Map(owned.map((r) => [r.id, r.owner_id])), answers: new Map(answered.rows.map((r) => [r.message_id, r.answer])) };
}

interface ChangeRow {
  id: string;
  owner_id: string;
  status: "applied" | "undone" | "pending" | "discarded";
  full: boolean;
  /** What the change recorded: only for a notice that asked first and was decided since, whose lines are written again (never sent as they are). */
  ops: Array<StoredOp | { op: "hearsay_add" | "hearsay_drop" }>;
}

/**
 * The changes the memory notices in `msgs` name, by id: whose they are and how they stand now; and the owners of the Agents the notices
 * speak for (`owners`, by Agent id), which says whose a notice is once its change has been swept away.
 */
async function memoryChangesOf(q: Queryable, msgs: StoredMessage[]): Promise<{ changes: Map<string, ChangeRow>; owners: Map<string, string> }> {
  const notices = msgs.filter(isMemoryNotice);
  const ids = [...new Set(notices.map((m) => m.body.changeId).filter((id): id is string => typeof id === "string" && UUID.test(id)))];
  const actors = [...new Set(notices.map((m) => m.body.actorId).filter((id): id is string => typeof id === "string" && UUID.test(id)))];
  if (ids.length === 0) return { changes: new Map(), owners: new Map() };
  const { rows } = await q.query<ChangeRow>(`select id, owner_id, status, "full", ops from memory_changes where id = any($1::uuid[])`, [ids]);
  const owned = actors.length === 0 ? [] : (await q.query<{ id: string; owner_id: string }>("select id, owner_id from principals where id = any($1::uuid[]) and owner_id is not null", [actors])).rows;
  return { changes: new Map(rows.map((r) => [r.id, r])), owners: new Map(owned.map((r) => [r.id, r.owner_id])) };
}

/** Whether `op` is a note's own operation (a change holds only one kind: a hearsay change has none of these). */
const isNoteOp = (op: ChangeRow["ops"][number]): op is StoredOp => op.op !== "hearsay_add" && op.op !== "hearsay_drop";

type WireShownNote = NonNullable<WireMessage["shownNotes"]>[number];

/** A run's recorded `shown_notes` entry as it may be read back (written by agents/port-impl.ts alone; anything else is skipped). */
const isShownRef = (x: unknown): x is { kind: "owner" | "self"; id: string; version: string } =>
  typeof x === "object" && x !== null && ((x as { kind?: unknown }).kind === "owner" || (x as { kind?: unknown }).kind === "self") &&
  typeof (x as { id?: unknown }).id === "string" && UUID.test((x as { id: string }).id) && typeof (x as { version?: unknown }).version === "string";

/**
 * What the visibility query found of the notes social replies could refer to (`noted`: only for the reader who owns the sending Agent,
 * in a social conversation), as `shownNotes` by reader|message: each note with its text now when it is still exactly the version the run
 * read — text and version read and compared in ONE statement (`exactTs`, microseconds) — and null when it changed, was vaulted or is gone,
 * so an old reply never shows a later text. A note about the owner is looked for in the reader's own room (the reader is the Agent's
 * owner), an Agent's own in the sending Agent's. One query for every reader and reply.
 */
async function shownNotesOf(q: Queryable, rows: ReadonlyArray<{ reader_id: string; id: string; shown_notes: unknown }>, senders: ReadonlyMap<string, string>): Promise<Map<string, WireShownNote[]>> {
  const out = new Map<string, WireShownNote[]>();
  const wanted = new Map<string, { kind: string; id: string; version: string; room: string }>();
  const listed: Array<[string, Array<{ kind: "owner" | "self"; id: string; key: string }>]> = [];
  for (const r of rows) {
    if (!Array.isArray(r.shown_notes)) continue;
    const sender = senders.get(r.id);
    if (sender === undefined) continue;
    const refs = r.shown_notes.filter(isShownRef).map((ref) => {
      const room = ref.kind === "owner" ? r.reader_id : sender;
      const key = `${ref.kind}|${ref.id}|${ref.version}|${room}`;
      wanted.set(key, { kind: ref.kind, id: ref.id, version: ref.version, room });
      return { kind: ref.kind, id: ref.id, key };
    });
    if (refs.length > 0) listed.push([`${r.reader_id}|${r.id}`, refs]);
  }
  if (wanted.size === 0) return out;
  const asked = [...wanted.values()];
  const { rows: found } = await q.query<{ i: string; text: string | null }>(
    `select x.i::text, n.text
       from unnest($1::text[], $2::uuid[], $3::text[], $4::uuid[]) with ordinality as x (kind, id, version, room, i)
       left join lateral (
         select o.text from owner_notes o where x.kind = 'owner' and o.id = x.id and o.owner_id = x.room and ${exactTs("o.updated_at")} = x.version
         union all
         select a.text from agent_notes a where x.kind = 'self' and a.id = x.id and a.agent_id = x.room and ${exactTs("a.updated_at")} = x.version
       ) n on true`,
    [asked.map((a) => a.kind), asked.map((a) => a.id), asked.map((a) => a.version), asked.map((a) => a.room)],
  );
  const textOf = new Map<string, string | null>();
  for (const f of found) {
    const a = asked[Number(f.i) - 1];
    if (a) textOf.set(`${a.kind}|${a.id}|${a.version}|${a.room}`, f.text);
  }
  for (const [key, refs] of listed) out.set(key, refs.map((ref) => ({ kind: ref.kind, id: ref.id, text: textOf.get(ref.key) ?? null })));
  return out;
}

/**
 * What this reader is sent of what a reply's tools looked up besides its counts: the messages found they can see, the
 * words when they are for them, and of its text's citations those whose message they can see.
 */
interface Looked {
  found: MessageRef[];
  queries: string[];
  cites: Cite[];
}
const NOTHING_LOOKED: Looked = { found: [], queries: [], cites: [] };

/**
 * Module-private on purpose: it renders whatever quote, proposal, `via` and `looked` it is handed, and the reasoning when
 * told to. Every exported path decides per reader, through VISIBLE_JOIN, both whether `msg` is shown at all and whether
 * `visibleQuote` is — and each message its tools found (`looked.found`); shows a proposal and `via` to the Agent's owner
 * only, the search words (`looked.queries`) to that owner in the Agent's own conversation only; and `withReasoning`
 * only when this reader may read the reasoning (`toWireForReaders`): otherwise each field is absent, so the message is
 * exactly as one stored without any. A reply's `lookups` — counts only — go to whoever is shown it. `names`: of whose words the records
 * among them hold (`forwardedNames`).
 */
function toWire(
  msg: StoredMessage,
  visibleQuote: StoredMessage | null,
  proposal: ProposalRow | null,
  withReasoning: boolean,
  via: WireVia | null,
  looked: Looked = NOTHING_LOOKED,
  names: Names = NO_NAMES,
): WireMessage {
  if (msg.kind === "tap") {
    return { conversationId: msg.conversationId, seq: msg.seq, senderId: msg.senderId, kind: "tap", createdAt: msg.createdAt.toISOString(),
      ...(msg.body.removed === true ? { removed: true as const } : {}) };
  }
  // A forward (转发, messages/forwarded.ts): a single one is the message it copies, marked; a record its card.
  const copied = asForwarded(msg);
  if (copied !== null) return { ...toWire(copied, null, null, false, null), forwarded: forwardedMark(msg) };
  const record = msg.kind === "forward" && forwardedOf(msg.body) !== null;
  const wire: WireMessage = {
    conversationId: msg.conversationId,
    seq: msg.seq,
    senderId: msg.kind === "system" ? null : msg.senderId,
    kind: msg.kind === "forward" && !record ? "text" : msg.kind,
    text: record ? forwardedShort(msg.body, names) : wireText(msg),
    createdAt: msg.createdAt.toISOString(),
  };
  if (record) return { ...wire, forwarded: recordCard(msg.body, names) };
  if (msg.body.removed === true) return { ...wire, text: "", removed: true, ...(msg.body.recalled === true ? { recalled: true as const } : {}) };
  const { album, one } = filesOf(msg);
  if (album) {
    // An album (design 2026-12-01 §4.4): its files, its caption alone, `text` for a reader that knows only `attachment` (the caption,
    // then how many files there are and what to do), and that reader's `attachment`: the first file.
    const caption = wireText(msg);
    const files = album.map(wireFile);
    if (isAlbumFiles(files)) Object.assign(wire, { text: albumText(caption, files.length), attachment: files[0], attachments: files, caption });
  } else if (one) {
    wire.attachment = wireFile(one);
  }
  // The files an operator took out of it: which places they had, to every reader.
  const gone = removedFilesOf(msg.body);
  if (gone.length > 0) wire.removedFiles = gone;
  const replyToSeq = msg.body.replyToSeq;
  if (typeof replyToSeq === "number") {
    // (A quoted message an operator removed is quoted as one this reader cannot see: none of its words are left.)
    const q = visibleQuote && (visibleQuote.body as { removed?: unknown }).removed !== true ? visibleQuote : null;
    if (q && q.kind === "forward" && q.conversationId === msg.conversationId && q.seq === replyToSeq) {
      // (Other people's words: said to be passed on, never quoted as its sender's.)
      wire.replyTo = { seq: replyToSeq, visible: true, senderId: q.senderId, text: truncate(forwardedShort(q.body, names), QUOTE_MAX_CHARS), kind: "text" };
    } else if (q && q.conversationId === msg.conversationId && q.seq === replyToSeq) {
      const preview = displayPreview(wireText(q), q.kind === "system" ? [] : q.mentions ?? []);
      const quote: Extract<NonNullable<WireMessage["replyTo"]>, { visible: true }> = {
        seq: replyToSeq,
        visible: true,
        senderId: q.kind === "system" ? null : q.senderId,
        text: truncate(preview.text, QUOTE_MAX_CHARS),
        kind: q.kind === "file" ? "file" : "text",
      };
      // A quoted album: its caption (`text` above), its first file's name and how many files it holds.
      const quoted = filesOf(q);
      if (quoted.album) Object.assign(quote, { attachmentName: quoted.album[0].name, attachmentCount: quoted.album.length });
      else if (quoted.one) quote.attachmentName = quoted.one.name;
      if (q.kind === "text") {
        const files = replyFilesOf(q.body);
        if (files.length) quote.fileNames = files.map((file) => file.name);
      }
      // Its mentions as the quoted message stored them, kept where they still lie inside the (cut) preview: to the same reader the preview is for.
      const inQuote = preview.mentions.filter((m) => m.start + m.length <= quote.text.length);
      if (inQuote.length > 0) quote.mentions = inQuote.map(({ id, start, length }) => ({ id, start, length }));
      wire.replyTo = quote;
    } else {
      const recalled = visibleQuote?.conversationId === msg.conversationId && visibleQuote.seq === replyToSeq && visibleQuote.body.recalled === true;
      wire.replyTo = { seq: replyToSeq, visible: false, ...(recalled ? { recalled: true as const } : {}) };
    }
  }
  // Who its mentions mean, as stored when it was sent (ids of members then): to every reader of the message alike.
  if (msg.kind !== "system" && msg.mentions !== null && msg.mentions.length > 0) {
    wire.mentions = msg.mentions.map(({ id, start, length }) => ({ id, start, length }));
  }
  if (msg.kind === "system" && typeof msg.body.event === "string") {
    // Which pull closed an invitation and whether the judgement took it are private to the service.
    const { text: _text, agentsFrom: _from, agentsJudged: _judged, ...event } = msg.body;
    wire.system = { ...event, event: msg.body.event };
  }
  if (msg.kind === "text") {
    // Said at the desk (`desk`, agents/external/chat.ts — the owner's words or the Agent's answer, stored so by nobody else): the mark, to
    // every reader of it.
    if (msg.body.desk === true) {
      wire.desk = true;
      // Only the owner's sent line has a transaction. A native transcript has the same mark but no job to follow.
      if (msg.clientTxn !== null) wire.deskJob = true;
    }
    // Only an Agent's reply carries these (postAsAgent); nobody can send them. Its reasoning only to whom it is for.
    if (withReasoning && typeof msg.body.reasoning === "string" && msg.body.reasoning !== "") wire.reasoning = msg.body.reasoning;
    // What a picture that was not made came to (pictures in chat): why, to whom the reasoning is for — the owner of the Agent that sent
    // it; and that its picture did not come (`pictureFailed`, the reply's failed card), to every reader, as each of them watched it fail.
    if (withReasoning && typeof msg.body.lookOffer === "string") wire.lookOffer = msg.body.lookOffer;
    if (msg.body.pictureNote !== undefined) {
      const note = pictureNoteSchema.safeParse(msg.body.pictureNote);
      if (note.success && withReasoning) wire.pictureNote = note.data;
      if (note.success && FAILED_PICTURE.has(note.data.status)) wire.pictureFailed = true;
    }
    // Which owner message a reply that drew was for, to every reader: replies that are attempts at the same picture (重新生成).
    if (typeof msg.body.pictureFor === "number" && Number.isSafeInteger(msg.body.pictureFor)) wire.pictureFor = msg.body.pictureFor;
    // The files it wrote and sent with it (`send_file`, design 2026-12-10), to every reader of the reply: beside its picture, never in
    // `attachment` (a reader from before them shows the reply's words, and its picture, exactly as it did).
    const wrote = replyFilesOf(msg.body);
    if (wrote.length > 0) wire.files = wrote.map(wireFile);
    if (msg.body.stopped === true) wire.stopped = true;
    // A reply a timer made, and the timers a reply set or changed (agents/timers): to every reader of the reply.
    const timed = msg.body.timed as { id?: unknown; at?: unknown; stop?: unknown } | undefined;
    if (timed && typeof timed.id === "string" && typeof timed.at === "string") wire.timed = { id: timed.id, at: timed.at, ...(timed.stop === true ? { stop: true as const } : {}) };
    if (Array.isArray(msg.body.timers)) {
      const ids = (msg.body.timers as unknown[]).filter((id): id is string => typeof id === "string");
      if (ids.length > 0) wire.timers = ids;
    }
    if (msg.body.ack === true) wire.ack = true;
    if (msg.body.truncated === true) wire.truncated = true;
    if (proposal) wire.proposal = toWireProposal(proposal);
    if (via) wire.via = via;
    const lookups = lookupsOf(msg.body.lookups);
    if (lookups) wire.lookups = lookups;
    if (looked.found.length > 0) wire.found = looked.found;
    if (looked.queries.length > 0) wire.queries = looked.queries;
    if (looked.cites.length > 0) wire.cites = looked.cites;
    // The web pages its run was handed (agents/tools/web) and where its text cites them: public pages, to every reader.
    // That it was handed any is said apart (`plainLinks`: its links show as plain text), from the stored list as it is,
    // whatever of it the checks below keep — or, when every page it was handed was left out for someone else's eyes, from
    // the mark stored in their place (errands/guard.ts `shownFields`).
    // Or its run had read somebody else's text (agents/given.ts): its links show as plain text but for the addresses it was given.
    if (handedWebPages(msg.body.webSources) || msg.body.plainLinks === true) {
      wire.plainLinks = true;
      const given = givenLinksOf(msg.body.givenLinks, wireText(msg));
      if (given.length > 0) wire.givenLinks = given;
    }
    const sources = webSourcesOf(msg.body.webSources);
    if (sources.length > 0) {
      wire.webSources = sources;
      const webCites = webCitesOf(msg.body.webCites, sources, wireText(msg).length);
      if (webCites.length > 0) wire.webCites = webCites;
    }
  }
  return wire;
}

/**
 * For fan-out: what each reader may see of `msgs`. Per reader (keyed by lower-case id; every reader is a
 * key) the messages that reader can see now, in the given order, each with its quote resolved for that
 * reader — `{visible: true, senderId, text}` only if the quoted message is visible to them, else
 * `{seq, visible: false}` — and, on an Agent's reply that proposed a persona, its `proposal` when the reader is that
 * Agent's owner. An Agent's reasoning, per reader in the same query that decides visibility: in an Agent's own
 * conversation to whoever may see the message (its owner); in a group only when the reader owns the Agent that sent it
 * (the sender principal's `owner_id` as it is when the message is read); nowhere else (a direct chat has no Agent). For
 * every other reader the field is absent (`toWire`). The same reader, and only they, gets `via` on an Agent's reply in
 * either place: what the run that posted it (`client_txn` = the run's id, a run of that Agent in that conversation) was
 * admitted on — source, model, reasoning level — and charged (its usage record), read in that same query by one more
 * join, which looks only when the reader owns the sender; absent when the reply has no run, or a record of it is gone.
 * What an Agent's reply looked up with its tools (messages/lookups.ts): its counts (`lookups`) to every reader of it; of
 * the messages its tools found (`found`), each reader only those they can see now, by VISIBLE_JOIN as the reply itself —
 * the others dropped without a trace, the key absent when none is left; its search words (`queries`) only to the owner
 * of the Agent that sent it, in the Agent's own conversation (in the same query that decides visibility), never in a
 * group, whatever the stored body holds. A message carries, for the one person a refusal is for alone, the Agents a LIMIT kept a
 * call of it from and why (`refused`: `call_refusals`, migration 077, its `sender_id`): a person's message for its sender, an
 * Agent's relay for the person behind it (limits redesign C-d) — in the order they were recorded, read in the same query by one
 * more join; nobody else is sent the key. An Agent's reply in a social conversation carries, for the owner of the Agent that sent it
 * alone, what its run could refer to of their notes (`shownNotes`, `shownNotesOf`; ring 1b): read in the same query by the same join of
 * the posting run as `via` (it looks only when the reader owns the sender; `shownNotes` only in a social conversation), the texts in one
 * more query; nobody else is sent the key or a note's text.
 * Every visibility decision goes through VISIBLE_JOIN, so an owner who left the group reads nothing of it; a fixed number
 * of queries however many readers and messages there are. `config`: the site models' labels, read now.
 */
export async function toWireForReaders(
  q: Queryable,
  readerIds: string[],
  stored: StoredMessage[],
  config: ReadConfig,
): Promise<Map<string, WireMessage[]>> {
  const msgs = stored.map(withObjectBody);
  const readers = [...new Set(readerIds.map((id) => id.toLowerCase()))];
  const out = new Map<string, WireMessage[]>(readers.map((r) => [r, []]));
  if (readers.length === 0 || msgs.length === 0) return out;

  const extOn = externalWire() !== null;
  const threads = config.errands?.enabled === true;
  // 用上了 (memory/used.ts): whether a reply carries a mark at all is a column here, so that only a page with one asks what it says.
  const marks = config.memory?.learn.used === "on";
  // The posting run's later columns (`late`: 159's `reasoning_left_out`, and what `unaskedSql` reads, UNASKED_COLUMNS) are read by name
  // from the row, so this code still serves on a schema rolled back before them (none: null, read as not). (Said here, not in the SQL:
  // the statement's text is pinned, tests/errands-b-quiet.test.ts.)
  const shown = await q.query<{ reader_id: string; id: string; with_reasoning: boolean; with_queries: boolean; remembered: boolean | null; refused: WireMessage["refused"] | null; shown_notes: unknown; coverage: unknown; marked?: boolean | null; thread_of?: string | null; has_receipts?: boolean } & ViaRow>(
    `select r.reader_id, m.id,${threads ? "\n            case when c.type = 'agent_social' and m.kind <> 'system' then m.errand_reply_of::text end as thread_of," : ""}
            coalesce(c.type = 'agent' or (c.type in ('group', 'agent_social') and sender.owner_id = r.reader_id), false) as with_reasoning,
            coalesce(c.type = 'agent' and sender.owner_id = r.reader_id, false) as with_queries,
            posting.source as via_source, posting.model as via_model, posting.reasoning as via_reasoning, posting.left_out as via_left_out, posting.points as via_points,
            posting.remembered, posting.proactive as via_proactive, posting.web as via_web, refusal.refused, posting.shown_notes${marks ? ", posting.marked" : ""}, covered.coverage${extOn ? `${EXTERNAL_VIA_OUTER}${EXTERNAL_RECEIPT_COLUMN}` : ""}
       from unnest($1::uuid[]) as r (reader_id)
       cross join messages m ${visibleJoin("r.reader_id")}
       join conversations c on c.id = m.conversation_id
       left join principals sender on sender.id = m.sender_id
       left join lateral (
         -- The run that posted this reply, looked up once and only for the owner of the Agent that sent it: what \`via\` says (no
         -- usage record, or no model on the run: no \`via\`, toWireVia), and what a social reply could refer to (\`shownNotes\`).
         select run.source, run.model, run.reasoning, late.reasoning_left_out as left_out, ${unaskedSql("late")} as proactive,
                 c.type in ('agent', 'group') and m.body -> 'remembered' = 'true'::jsonb as remembered,
                (u.free_micro + u.balance_micro)::text as points, u.web_searches as web,
                case when c.type = 'agent_social' then run.shown_notes end as shown_notes${marks ? ", c.type = 'agent' and exists (select 1 from note_uses nu where nu.message_id = m.id) as marked" : ""}${extOn ? EXTERNAL_VIA_INNER : ""}
           from agent_runs run
           left join usage_records u on u.run_id = run.id
          cross join lateral jsonb_to_record(to_jsonb(run)) as late (reasoning_left_out boolean, ${UNASKED_COLUMNS})
          where sender.owner_id = r.reader_id and m.kind = 'text' and ${postingRun("m", "run")} and m.client_txn = run.id::text
       ) posting on true
       left join lateral (
         select json_agg(json_build_object('agentId', cr.agent_id, 'reason', cr.reason) order by cr.created_at, cr.agent_id) as refused
           from call_refusals cr
          where cr.sender_id = r.reader_id and m.kind <> 'system' and cr.conversation_id = m.conversation_id and cr.seq = m.seq
       ) refusal on true
       left join lateral (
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
       ) covered on true
      where m.id = any($2::bigint[])`,
    [readers, msgs.map((m) => m.id)],
  );
  const visible = new Set(shown.rows.map((r) => `${r.reader_id}|${r.id}`));
  const shownToAnyone = new Set(shown.rows.map((r) => r.id));
  /** reader|message pairs whose reasoning this reader is sent. */
  const reasoningFor = new Set(shown.rows.filter((r) => r.with_reasoning === true).map((r) => `${r.reader_id}|${r.id}`));
  /** Only a final reply, through the same owner-filtered posting run as via. */
  const remembered = new Set(shown.rows.filter((r) => r.remembered === true).map((r) => `${r.reader_id}|${r.id}`));
  /** reader|message pairs whose search words this reader is sent: the Agent's owner, in its own conversation. */
  const queriesFor = new Set(shown.rows.filter((r) => r.with_queries === true).map((r) => `${r.reader_id}|${r.id}`));
  /** reader|message → what the run that posted it used, for the owner of the Agent that sent it. */
  const viaFor = new Map<string, WireVia>();
  /** reader|message → what a limit refused of its calls, for its sender. */
  const refusedFor = new Map<string, NonNullable<WireMessage["refused"]>>();
  /** reader|message pairs that have at least one `external_waiting` row for this reader (only when S8's switch is on). */
  const hasReceiptRow = new Set<string>();
  const receiptPairs = new Map<string, [string, string]>();
  const convByMsg = extOn ? new Map(msgs.map((m) => [m.id, m.conversationId])) : null;
  /** reader|message → one summary of what the run behind a final reply was shown of that reader's file messages, when not every file. */
  const coverageFor = new Map<string, WireCoverage>();
  const withdrawn = await withdrawnLabels(q, config, shown.rows.flatMap(r => r.via_source === "site" && r.via_model ? [r.via_model] : []));
  for (const r of shown.rows) {
    const via = toWireVia(r, config, withdrawn);
    if (via) viaFor.set(`${r.reader_id}|${r.id}`, via);
    if (r.refused && r.refused.length > 0) refusedFor.set(`${r.reader_id}|${r.id}`, r.refused);
    if (extOn && r.has_receipts === true) {
      hasReceiptRow.add(`${r.reader_id}|${r.id}`);
      const convId = convByMsg!.get(r.id);
      if (convId !== undefined) receiptPairs.set(`${r.reader_id}|${convId.toLowerCase()}`, [r.reader_id, convId]);
    }
    const coverage = coverageOf(r.coverage);
    if (coverage) coverageFor.set(`${r.reader_id}|${r.id}`, coverage);
  }
  /** reader|conversation|seq → S4 `receiptsFor` results (only queried when `has_receipts` matched, zero extra queries in-site). */
  const receiptsBySeq = new Map<string, WireReceipt[]>();
  if (receiptPairs.size > 0) {
    const { receiptsFor } = await import("../agents/external/waiting.ts");
    for (const [readerId, convId] of receiptPairs.values()) {
      const list = await receiptsFor(q, readerId, convId);
      const convLower = convId.toLowerCase();
      for (const item of list) {
        const k = `${readerId}|${convLower}|${item.seq}`;
        const arr = receiptsBySeq.get(k);
        const entry: WireReceipt = { agentId: item.agentId, state: item.state, text: item.text };
        if (arr) arr.push(entry);
        else receiptsBySeq.set(k, [entry]);
      }
    }
  }
  // A preview travels only with the message that owns the file. All readers share one lookup for uploads and made files.
  const files = msgs.flatMap((m) => {
    if (!shownToAnyone.has(m.id) || m.body.removed === true) return [];
    // (An Agent's reply: a PDF it made has one, its title and pages.)
    // (Of a record, the page asks for its lines: `recordLinesOf`.)
    const of = asForwarded(m) ?? m;
    const attached = of.kind === "file" ? attachmentsOf(of.body).filter((f) => !withoutText(f)) : of.kind === "text" ? replyFilesOf(of.body) : [];
    return attached.map((f) => ({ id: f.id, messageId: m.id }));
  });
  const previews = await previewsOf(q, files);
  // An Agent's reply that carries a picture (pictures in chat, design 2026-12-07 §6): what the picture cost, said in `via` to the owner
  // of the Agent that drew it alone — read from the picture's record by its attachment, in one more query, only when a message here
  // carries a picture at all (no message does until the switch has been on: the queries are otherwise the ones they were).
  const pictured = msgs.flatMap((m) => {
    const picture = m.kind === "text" && shownToAnyone.has(m.id) ? replyPictureOf(m.body) : null;
    return picture === null ? [] : [{ id: m.id, attachmentId: picture.id }];
  });
  /** message → its picture's original (`{size, type}`; migration 094), for every reader the message is shown to: who may fetch the picture
   * may fetch it (`GET /api/pictures/:id/original` asks the picture's own rule). Read by the same one query, from the picture's row. */
  const originalOf = new Map<string, { size: number; type: string }>();
  if (pictured.length > 0) {
    const costs = await picturesByAttachment(q, pictured.map((p) => p.attachmentId), { originals: true });
    for (const p of pictured) {
      const cost = costs.get(p.attachmentId);
      if (!cost) continue;
      if (cost.original) originalOf.set(p.id, cost.original);
      const key = `${cost.ownerId.toLowerCase()}|${p.id}`;
      const via = viaFor.get(key);
      if (via) viaFor.set(key, { ...via, picture: { points: formatPoints(cost.pointsMicro) } });
    }
  }
  // The pictures a reply's picture was made from (design 2026-12-09; migration 121), to whoever can see those pictures: one more
  // query only when a message here carries a picture. Today's engine decides what can be drawn next. What was sent
  // to an earlier engine is part of that drawing's record, still subject to each reader's access to each source.
  const madeFrom = pictured.length > 0 ? await inputsSeenBy(q, readers, pictured.map((p) => p.attachmentId), visibleJoin("r.reader_id")) : null;
  const pictureOfMessage = new Map(pictured.map((p) => [p.id, p.attachmentId]));
  /** reader|message → what the run that posted a social reply could refer to, for the owner of the Agent that sent it. */
  const notesFor = await shownNotesOf(q, shown.rows, new Map(msgs.map((m) => [m.id, m.senderId])));
  /**
   * reader|message → the newly learned notes a reply of the reader's own Agent, in its own conversation with them, was the first to use
   * (用上了, memory/used.ts `usedNotesOf`: the one reader of `note_uses` for a person). Read only with `MEMORY.learn.used` "on" — under "observe" the
   * marks are written and counted and nobody is sent anything — and only for replies that carry a mark: one statement more, none otherwise.
   */
  const usedFor = await usedNotesOf(q, readers, [...new Set(shown.rows.flatMap((r) => (r.marked === true ? [r.id] : [])))]);

  const quoting = msgs.filter((m) => typeof m.body.replyToSeq === "number" && shownToAnyone.has(m.id));
  const quotes = new Map<string, StoredMessage>();
  if (quoting.length > 0) {
    const { rows } = await q.query<MessageRow & { reader_id: string }>(
      `select r.reader_id, ${MESSAGE_COLUMNS}
         from unnest($1::uuid[]) as r (reader_id)
         cross join unnest($2::uuid[], $3::bigint[]) as wanted (conversation_id, seq)
         join messages m on m.conversation_id = wanted.conversation_id and m.seq = wanted.seq
         ${visibleJoin("r.reader_id")}`,
      [readers, quoting.map((m) => m.conversationId), quoting.map((m) => m.body.replyToSeq)],
    );
    for (const r of rows) quotes.set(`${r.reader_id}|${r.conversation_id}|${r.seq}`, withObjectBody(toStored(r)));
  }
  const names = await forwardedNames(q, [...msgs.filter((m) => shownToAnyone.has(m.id)), ...quotes.values()].flatMap((m) => (m.kind === "forward" && forwardedOf(m.body)?.record ? [m.body] : [])));

  // What a reply's tools found, and what its text's citations point at: each message by the same rule as the reply itself (VISIBLE_JOIN,
  // the reader's own), so a reader is pointed only at what they can open — not at a message from before they joined, of
  // a conversation they are not in, or that is not there. One query for every reader and reply, both together.
  const replies = msgs.filter((m) => m.kind === "text" && shownToAnyone.has(m.id));
  const foundIn = new Map(replies.map((m) => [m.id, foundOf(m.body.found)]));
  const citesOfReply = new Map(replies.map((m) => [m.id, citesOf(m.body.cites, wireText(m).length)]));
  const refs = new Map<string, MessageRef>();
  for (const list of foundIn.values()) for (const r of list) refs.set(`${r.conversationId}|${r.seq}`, r);
  for (const cited of citesOfReply.values()) for (const { ref: r } of cited) refs.set(`${r.conversationId}|${r.seq}`, r);
  /** reader|conversation|seq of the messages found that this reader can see. */
  const foundSeen = new Set<string>();
  if (refs.size > 0) {
    const wanted = [...refs.values()];
    const { rows } = await q.query<{ reader_id: string; conversation_id: string; seq: string }>(
      `select r.reader_id, m.conversation_id, m.seq::text
         from unnest($1::uuid[]) as r (reader_id)
         cross join unnest($2::uuid[], $3::bigint[]) as wanted (conversation_id, seq)
         join messages m on m.conversation_id = wanted.conversation_id and m.seq = wanted.seq
         ${visibleJoin("r.reader_id")}
        where m.kind in ('text', 'file', 'forward')`,
      [readers, wanted.map((r) => r.conversationId), wanted.map((r) => r.seq)],
    );
    for (const r of rows) foundSeen.add(`${r.reader_id}|${r.conversation_id}|${r.seq}`);
  }
  /** What `reader` is sent of what `m`'s tools looked up besides the counts (`key`: reader|message). */
  const seen = (reader: string) => (r: MessageRef): boolean => foundSeen.has(`${reader}|${r.conversationId}|${r.seq}`);
  const lookedFor = (reader: string, m: StoredMessage, key: string): Looked => ({
    found: (foundIn.get(m.id) ?? []).filter(seen(reader)),
    queries: queriesFor.has(key) ? queriesOf(m.body.queries) : [],
    cites: (citesOfReply.get(m.id) ?? []).filter((c) => seen(reader)(c.ref)),
  });

  const proposals = await proposalsOf(q, msgs.filter((m) => shownToAnyone.has(m.id)));

  const { changes, owners } = await memoryChangesOf(q, msgs.filter((m) => shownToAnyone.has(m.id)));
  const personaCards = await personaCardsOf(q, msgs.filter((m) => shownToAnyone.has(m.id)));
  // The mentions of what was learned among them (none: nothing is read), each as it stands now.
  const digestCards = await digestCardsOf(q, [...new Set(msgs.filter((m) => shownToAnyone.has(m.id) && isDigestNotice(m)).map((m) => m.body.digestId).filter((id): id is string => typeof id === "string" && UUID.test(id)))]);
  // Errands (托办, A8a): each card and report, whose it is and what it says now — read only when the messages hold one (the module is
  // loaded then: it reaches back into modules that import this one).
  // (And the reports quoted by them: a quote of a report is marked to the report's owner, seam 5 of the integration.)
  const cards = await cardsFor(q, readers, [...msgs, ...quotes.values()].filter(m => m.kind === "tap" || (config.chatChoices === "on" && m.kind === "text" && m.body.card !== undefined)).map(m => m.id));
  const quotedReports = [...new Map([...quotes.values()].filter(isReport).map((m) => [m.id, m])).values()];
  // Whom an errand is for: the ones its buttons stand for, as the owner asked may see them now (errands/ask.ts `pointedAt`), and the words
  // of each — on the button as it is read out, in the tap's bubble and where that is quoted — of the same, with the handle; one who cannot
  // be shown any more keeps the words of then.
  const pointed = new Map<string, { who: NonNullable<NonNullable<WireMessage["card"]>["who"]>; options: string[] }>();
  for (const [key, { card, askedId }] of cards) {
    if (!card.who || !didOpen(card.who) || !key.startsWith(`${askedId}|`)) continue;
    const { buttonWords, pointedAt } = await import("../errands/ask.ts");
    const deps = { db: q, config: { social: { enabled: config.social?.enabled === true }, errands: { crossOwner: config.errands?.crossOwner === true } } };
    const seen = new Map((await pointedAt(deps, askedId, card.who)).map((w) => [w.id, w]));
    const who = card.who.map((id) => seen.get(id) ?? null);
    pointed.set(key, { who, options: who.map((w, i) => (w ? `${buttonWords(w)} ${w.handle}` : card.options[i]!)) });
  }
  const errandMsgs = [...msgs.filter((m) => shownToAnyone.has(m.id) && (isErrandNotice(m) || isReport(m))), ...quotedReports.filter((q) => !msgs.some((m) => m.id === q.id))];
  const errands: Map<string, ErrandWire> =
    errandMsgs.length === 0
      ? new Map()
      : await (await import("../errands/deliver.ts")).errandWireOf(q, errandMsgs, {
          errandsOn: config.errands?.enabled === true,
          socialOn: config.social?.enabled === true,
          // (Task R2 B: a person card's `expiresAt`.)
          ...(typeof config.errands?.lifetimeHours === "number" ? { lifetimeHours: config.errands.lifetimeHours } : {}),
        });

  // An errand to a person (P3; errands/person-thread.ts): the thread's tag of each message shown (`messages.errand_reply_of`), read by the
  // visibility statement itself (`thread_of`, an Agent-social conversation's non-system message only) — no statement of its own, and the
  // statement's text as it was unless errands are on (P3 fix round 1, G).
  const threadOf = new Map<string, string>();
  for (const r of shown.rows) if (typeof r.thread_of === "string") threadOf.set(r.id, r.thread_of);

  for (const reader of readers) {
    const list = out.get(reader)!;
    for (const m of msgs) {
      if (!visible.has(`${reader}|${m.id}`)) continue;
      const key = `${reader}|${m.id}`;
      if (isErrandNotice(m)) {
        // Only the owner it was delivered to is sent an errand's card or line, with what it says now; no one else, whatever their access.
        const e = errands.get(m.id);
        if (!e || e.ownerId !== reader || e.card === undefined) continue;
        const wire = toWire(m, null, null, false, null);
        wire.system = { ...wire.system!, card: e.card };
        list.push(wire);
        continue;
      }
      if (isBlockNotice(m) && String(m.body.actorId).toLowerCase() !== reader) {
        // A block and its lifting are told to the one who did it. For the other the notice keeps its place and says nothing: nobody is told
        // that they were blocked, and their history has no hole (a client takes a missing seq for a lost message, or for a new stay).
        list.push({ conversationId: m.conversationId, seq: m.seq, senderId: null, kind: "system", text: "", createdAt: m.createdAt.toISOString(), system: { event: "withheld" } });
        continue;
      }
      if (isMemoryNotice(m)) {
        // Only the owner whose change it is is sent it (with the change's state now); no one else, whatever their access.
        const change = changes.get(String(m.body.changeId));
        // The change's record is swept 30 days after it is over: the notice stays then, as its own owner's (the Agent's), with the lines it was
        // stored with and nothing to decide (`expired`).
        if (change ? change.owner_id !== reader : owners.get(String(m.body.actorId)) !== reader) continue;
        const wire = toWire(m, null, null, false, null);
        // A notice stored before 入梦 existed has neither phase nor count: it is a `rest` one.
        const lines = Array.isArray(m.body.lines) ? m.body.lines.length : 0;
        const phase = m.body.phase === "dream" ? "dream" : "rest";
        wire.system = {
          ...wire.system!,
          phase,
          count: typeof m.body.count === "number" ? m.body.count : lines,
          status: change ? change.status : "expired",
          pending: change?.status === "pending",
          full: change ? change.full : m.body.full === true,
        };
        // A card that asked first (stored in the future tense) reads in the past once its change was done: written again from what the change recorded
        // (only what was applied: a confirmation may have left out in-place ops that went stale), its count with it. One that still waits is
        // written again too: a part of it may have been closed since (memory/apply.ts `closeWaiting`).
        const waits = change?.status === "pending";
        if (change && m.body.pending === true && (waits || (m.body.unlock !== true && (change.status === "applied" || change.status === "undone")))) {
          const done = change.ops.filter(isNoteOp);
          if (done.length > 0) {
            const told = (phase === "dream" ? dreamLines : linesOf)(done, waits);
            Object.assign(wire.system, told, { count: told.lines.length });
          }
        }
        list.push(wire);
        continue;
      }
      if (isDigestNotice(m)) {
        // Only the digest's owner is sent it, with what is left of it now; nothing left (or memory switched off since): sent to nobody.
        const card = digestCards.get(String(m.body.digestId));
        if (!card || card.ownerId !== reader) continue;
        const wire = toWire(m, null, null, false, null);
        const { ownerId: _o, ...shown } = card;
        wire.system = { ...wire.system!, card: shown };
        list.push(wire);
        continue;
      }
      if (isPersonaCard(m)) {
        // Only the owner of the Agent the card is about is sent it, with how it stands; no one else, whatever their access.
        if (personaCards.owners.get(String(m.body.agentId)) !== reader) continue;
        const wire = toWire(m, null, null, false, null);
        const expires = typeof m.body.expiresAt === "string" ? Date.parse(m.body.expiresAt) : Number.NaN;
        wire.system = { ...wire.system!, card: { answer: personaCards.answers.get(m.id) ?? null, expired: !(expires > Date.now()), sentence: String(m.body.sentence ?? "") } };
        list.push(wire);
        continue;
      }
      // An errand's report (转述) is its Agent's owner's alone (fix round 3, ruling 8): anyone else — the Agent itself as a reader too — is
      // sent nothing of it.
      const report = isReport(m) ? errands.get(m.id) : undefined;
      if (isReport(m) && (!report || report.ownerId !== reader)) continue;
      // A quote of a report (integration part 2, seam 5): to the report's owner it is shown, marked `report` with its errand, so that it
      // reads as 转述, never as the Agent's own words; to anyone else it is a quote not shown (`visible: false`).
      const quoted = quotes.get(`${reader}|${m.conversationId}|${m.body.replyToSeq}`) ?? null;
      const quotedReport = quoted !== null && isReport(quoted) ? errands.get(quoted.id) : undefined;
      const quote = quoted !== null && isReport(quoted) && quotedReport?.ownerId !== reader ? null : quoted;
      const wire = toWire(m, quote, proposalShown(proposals, m, reader), reasoningFor.has(key), viaFor.get(key) ?? null, lookedFor(reader, m, key), names);
      if (wire.removed) {
        list.push(wire);
        continue;
      }
      if (previews.size > 0) {
        const withPreview = (f: AttachmentRef): AttachmentRef => {
          const preview = previews.get(`${m.id}/${f.id.toLowerCase()}`);
          return preview ? { ...f, preview } : f;
        };
        if (wire.files) wire.files = wire.files.map(withPreview);
        if (wire.attachments) {
          const album = wire.attachments.map(withPreview);
          if (isAlbumFiles(album)) {
            wire.attachments = album;
            wire.attachment = album[0];
          }
        } else if (wire.kind === "file" && wire.attachment) wire.attachment = withPreview(wire.attachment);
      }
      // A reply's picture that has its original kept: its size and type, to whoever is shown the reply.
      const kept = originalOf.get(m.id);
      if (kept && wire.attachment) wire.attachment = { ...wire.attachment, original: kept };
      // A reply's picture made from pictures: those of them this reader can see.
      const from = madeFrom?.get(`${reader.toLowerCase()}|${pictureOfMessage.get(m.id)?.toLowerCase()}`);
      if (from && wire.attachment) wire.attachment = { ...wire.attachment, from };
      const choice = cards.get(key);
      if (wire.kind === "tap") {
        if (choice && choice.selected !== null) {
          const label = (pointed.get(key) ?? choice.card).options[choice.selected]!;
          wire.tap = { card: Number(choice.seq), option: choice.selected, label, preview: cardText(label) };
          wire.replyTo = { seq: Number(choice.seq), visible: true, senderId: choice.agent, text: choice.card.question, kind: "text" };
        }
      } else if (choice && config.chatChoices === "on") {
        const { question, options, askedId } = choice.card;
        wire.card = { question, options, askedId, asked: choice.asked, maker: choice.maker, selected: choice.selected,
          closesAt: choice.closes.toISOString(), closed: choice.closed, ...pointed.get(key),
          ...(choice.poll && choice.card.mode ? { mode: choice.card.mode, version: choice.poll.version, preview: pollPreview(choice.card),
            eligible: choice.poll.pending.length + choice.poll.voters.length, participants: choice.poll.voters.length,
            counts: choice.poll.counts, picks: choice.poll.picks.get(reader) ?? [], voters: config.fullVoters ? choice.poll.voters : choice.poll.faces } : {}) };
      }
      if (quote && wire.replyTo?.visible && config.chatChoices === "on") {
        const source = cards.get(reader + "|" + quote.id);
        if (source?.poll) wire.replyTo = { seq: quote.seq, senderId: source.agent, kind: "text", visible: true, text: pollPreview(source.card) };
      }
      if (quote?.kind === "tap" && wire.replyTo?.visible) {
        const source = cards.get(reader + "|" + quote.id);
        if (source && source.selected !== null) wire.replyTo.text = cardText((pointed.get(reader + "|" + quote.id) ?? source.card).options[source.selected]!);
        else wire.replyTo = { visible: false, seq: quote.seq };
      }
      if (quote !== null && quotedReport !== undefined && wire.replyTo?.visible === true) {
        // Its words plain: no mention of the quoted report travels with it (a report is stored with none).
        const { mentions: _m, ...marked } = wire.replyTo;
        wire.replyTo = { ...marked, report: true, ...(quotedReport.report?.errand ? { errand: quotedReport.report.errand } : {}) };
      }
      // Its sender's alone: what a limit refused of its calls.
      const refused = refusedFor.get(key);
      if (refused) wire.refused = refused;
      // Its receipt recipient's alone (S8, switch on): waiting/expired 留言 receipts (S4 `receiptsFor`), or `[]` once answered.
      if (hasReceiptRow.has(key)) wire.receipts = receiptsBySeq.get(`${reader}|${m.conversationId.toLowerCase()}|${m.seq}`) ?? [];
      // The asker's alone (an album's sender): how much of their albums the reply's model looked at, when not all of it.
      const coverage = coverageFor.get(key);
      if (coverage) wire.coverage = coverage;
      if (remembered.has(key)) wire.remembered = true;
      // The sending Agent's owner's alone: what a social reply could refer to of their notes.
      const noted = notesFor.get(key);
      if (noted) wire.shownNotes = noted;
      // The sending Agent's owner's alone, in their own conversation with it: the newly learned notes this reply was the first to use.
      const usedHere = usedFor.get(`${reader}|${m.id}`);
      if (usedHere) wire.usedNotes = usedHere;
      // An errand's report (转述), to its Agent's owner alone: marked, with the errand and its thread S (README "Errand fields elsewhere").
      if (report && report.ownerId === reader) {
        wire.report = true;
        if (report.report?.errand) wire.errand = report.report.errand;
      }
      // A message of a person errand's thread, to every reader of it: its errand (`errandReplyOf`); X's opening also `errand: { id }` (the
      // card), told by its stored body naming the same errand.
      const thread = threadOf.get(m.id);
      if (thread !== undefined) {
        wire.errandReplyOf = thread;
        const opening = m.body.errand;
        if (typeof opening === "object" && opening !== null && (opening as { id?: unknown }).id === thread) wire.errand = { id: thread };
      }
      list.push(wire);
    }
  }
  return out;
}

/** `toWireForReaders` for one reader: the subset of `msgs` they can see, quotes resolved for them. */
export async function toWireFor(q: Queryable, readerId: string, msgs: StoredMessage[], config: ReadConfig): Promise<WireMessage[]> {
  return (await toWireForReaders(q, [readerId], msgs, config)).get(readerId.toLowerCase())!;
}

export interface MessagePage {
  /** Ascending by seq. */
  messages: WireMessage[];
  /** Pass as `before` for the next older page; null when no older visible message exists. */
  nextBefore: number | null;
  /** Everyone these messages name (senders, visible quotes, notices), by id. */
  principals: Record<string, SyncPrincipal>;
}

/**
 * SQL (S8, `listMessages` when `externalWire() !== null` and `before === undefined`): detects whether this membership is a later human
 * joiner in a group (started with people or with Agents) that still has an undisclosed external Agent who joined earlier (`xm.joined_seq < me.joined_seq`). Null for every
 * in-site group, founding member, non-group, or already-disclosed membership — so zero extra queries run for them.
 */
export const LATER_JOINER_DISCLOSE_COLUMN = `, case when exists (select 1 from conversations c where c.id = me.conversation_id and (c.type = 'group' or exists (select 1 from agent_groups g where g.conversation_id = c.id))) and exists (select 1 from principals p where p.id = me.principal_id and p.kind = 'human') and not exists (select 1 from external_member_disclosures d where d.membership_id = me.id) and exists (select 1 from memberships xm join agents xa on xa.principal_id = xm.principal_id and xa.producer = 'external' where xm.conversation_id = me.conversation_id and xm.left_seq is null and xm.joined_seq < me.joined_seq) then jsonb_build_object('id', me.id, 'joinedSeq', me.joined_seq) end as disclose`;

/**
 * Claims and builds the one-time first-open `external_processor` disclosure wire messages for a later-joining membership in
 * `conversationId` (§3.5, S8). Atomic via `external_member_disclosures`: concurrent first opens deliver it exactly once. Skips any
 * Agent whose real `external_processor` notice is already on `existing`.
 */
async function claimLaterJoinerDisclosures(
  q: Queryable,
  conversationId: string,
  membershipId: string,
  joinedSeq: number,
  existing: readonly WireMessage[],
): Promise<WireMessage[]> {
  const claimed = await q.query("insert into external_member_disclosures (membership_id) values ($1) on conflict (membership_id) do nothing returning membership_id", [membershipId]);
  if (claimed.rowCount === 0) return [];
  const already = new Set(existing.filter((m) => m.system?.event === "external_processor" && typeof m.system.agentId === "string").map((m) => String(m.system!.agentId)));
  const due = (await laterJoinerDisclosures(q, conversationId, joinedSeq)).filter((d) => !already.has(d.agentId));
  if (due.length === 0) return [];
  const now = new Date().toISOString();
  const used = new Set<number>();
  return due.map((d) => {
    // Each Agent's own join notice lay at `d.joinedSeq + 1 <= joinedSeq`, strictly below every real message visible to this membership.
    let seq = d.joinedSeq + 1;
    while (used.has(seq)) seq -= 1;
    used.add(seq);
    return {
      conversationId,
      seq,
      senderId: null,
      kind: "system" as const,
      text: d.text,
      system: { event: "external_processor", actorId: d.agentId, agentId: d.agentId, external: d.external },
      createdAt: now,
    };
  });
}

/**
 * Up to `limit` visible messages with seq < `before`, newest page first. Null when not a current member.
 * Membership and messages come from one statement; rendering re-checks visibility, so a concurrent
 * removal can only hide messages, never reveal them.
 * External Agents (S8, switch on): on the first page (`before === undefined`) of a later human joiner's group membership, delivers the
 * one-time `external_processor` disclosure for every current external Agent who joined before them (`claimLaterJoinerDisclosures`), even
 * when 50+ newer messages have pushed their `member_joined` off the page.
 */
export async function listMessages(
  q: Queryable,
  readerId: string,
  conversationId: string,
  { before, limit }: { before?: number; limit: number },
  config: ReadConfig,
): Promise<MessagePage | null> {
  const checkDisclose = externalWire() !== null && before === undefined;
  const { rows } = await q.query<(MessageRow | { [K in keyof MessageRow]: null }) & { disclose?: { id: string; joinedSeq: number } | null }>(
    `select ${MESSAGE_COLUMNS}${checkDisclose ? LATER_JOINER_DISCLOSE_COLUMN : ""}
       from memberships me
       left join lateral (
         select m.* from messages m ${VISIBLE_IN_ORDER_JOIN}
          where m.conversation_id = me.conversation_id and ($3::bigint is null or m.seq < $3::bigint)
          order by m.seq desc limit $4
       ) m on true
      where me.conversation_id = $2 and me.principal_id = $1 and me.left_seq is null
      order by m.seq desc`,
    [readerId, conversationId, before ?? null, limit + 1],
  );
  if (rows.length === 0) return null; // not a current member
  const found = rows.filter((r): r is MessageRow => r.id !== null);
  const page = found.slice(0, limit).reverse().map(toStored);
  const rendered = await toWireFor(q, readerId, page, config);
  const disclose = checkDisclose ? rows[0]?.disclose ?? null : null;
  const firstOpen = disclose ? await claimLaterJoinerDisclosures(q, conversationId, disclose.id, disclose.joinedSeq, rendered) : [];
  const messages = firstOpen.length === 0 ? rendered : [...firstOpen, ...rendered];
  return {
    messages,
    nextBefore: found.length > limit ? page[0]!.seq : null,
    principals: await principalsOf(q, messages, { id: readerId, config }),
  };
}

/** All lines of the record at `seq` (合并转发), or null: it cannot be seen, or is no record (any more). */
export async function recordLinesOf(q: Queryable, readerId: string, conversationId: string, seq: number): Promise<RecordLine[] | null> {
  const { rows } = await q.query<MessageRow>(
    `select ${MESSAGE_COLUMNS} from messages m ${VISIBLE_JOIN} where m.conversation_id = $2 and m.seq = $3 and m.kind = 'forward'`,
    [readerId, conversationId, seq],
  );
  const m = rows[0] && toStored(rows[0]);
  if (!m || !forwardedOf(m.body)?.record) return null;
  const lines = forwardedLines(m.body);
  const names = await forwardedNames(q, [m.body]);
  const previews = await previewsOf(q, lines.flatMap((l) => l.attachments.filter((f) => !withoutText(f)).map((f) => ({ id: f.id, messageId: m.id }))));
  return lines.map(({ senderId, at, text, attachments, removed, agent, plainLinks, forwarded }) => ({
    name: nameIn(names, senderId), at,
    ...(text ? { text } : {}),
    ...(attachments.length > 0 ? { files: attachments.map((f) => { const preview = previews.get(`${m.id}/${f.id.toLowerCase()}`); return { ...wireFile(f), ...(preview ? { preview } : {}) }; }) } : {}),
    ...(removed.length > 0 ? { removedFiles: removed } : {}),
    ...(agent ? { agent } : {}), ...(plainLinks ? { plainLinks } : {}), ...(forwarded ? { forwarded } : {}),
  }));
}

/** One visible message, or null (not a member, not visible, or not there — indistinguishable). */
export async function getMessage(q: Queryable, readerId: string, conversationId: string, seq: number, config: ReadConfig): Promise<WireMessage | null> {
  const { rows } = await q.query<MessageRow>(
    `select ${MESSAGE_COLUMNS} from messages m ${VISIBLE_JOIN} where m.conversation_id = $2 and m.seq = $3`,
    [readerId, conversationId, seq],
  );
  if (!rows[0]) return null;
  const [wire] = await toWireFor(q, readerId, [toStored(rows[0])], config);
  return wire ?? null;
}

/**
 * The sender's lookup (design 2026-12-01 §4.3): `readerId`'s own message in `conversationId` sent with `clientTxn`, as they read it now —
 * the send's repeat check (send.ts), as a read — or null alike when there is none, it is someone else's, or they cannot read it now
 * (left, or added again after it: VISIBLE_JOIN).
 */
export async function getSentByTxn(q: Queryable, readerId: string, conversationId: string, clientTxn: string, config: ReadConfig): Promise<WireMessage | null> {
  const { rows } = await q.query<MessageRow>(
    `select ${MESSAGE_COLUMNS} from messages m ${VISIBLE_JOIN} where m.conversation_id = $2 and m.sender_id = $1 and m.client_txn = $3`,
    [readerId, conversationId, clientTxn],
  );
  if (!rows[0]) return null;
  const [wire] = await toWireFor(q, readerId, [toStored(rows[0])], config);
  return wire ?? null;
}

export interface ReadResult {
  readSeq: number;
  /** The marker before this call; equal to `readSeq` when nothing moved. */
  previous: number;
  type: ConversationType;
  /** The reader's seat on this stay: only a speaker contributes to the app icon's number. */
  role: "speaker" | "observer";
  /** Lower bound from which messages ask for attention (`greatest(joined_seq, attention_after_seq)`). */
  attentionAfterSeq: number;
}

/** One reader's marker to move in one conversation. */
export interface ReadMark {
  readerId: string;
  conversationId: string;
  seq: number;
}

/**
 * Moves each reader's read marker to its `seq`, clamped to [current read_seq, conversations.seq]: never
 * backwards, never beyond the last message. It is only a number and proves nothing about visibility.
 * In the order of `marks` (no two of one reader in one conversation): null when not a current member. The rows are locked first, so
 * `previous` is exact under concurrency. `skipLocked`: a seat somebody else holds locked is not waited for and is null too — a statement
 * that waited for one while holding the others could make two such transactions wait for each other.
 */
export async function markReads(q: Queryable, marks: readonly ReadMark[], { skipLocked = false }: { skipLocked?: boolean } = {}): Promise<Array<ReadResult | null>> {
  const { rows } = await q.query<{ n: string; read_seq: string; previous: string; type: ConversationType; role: "speaker" | "observer"; attention_after_seq: string }>(
    `with prev as (
       select a.n, a.seq, ms.id, ms.read_seq, ms.role, ${attentionAfterSql("ms")} as attention_after_seq
         from unnest($1::uuid[], $2::uuid[], $3::bigint[]) with ordinality as a (conversation_id, reader_id, seq, n)
         join memberships ms on ms.conversation_id = a.conversation_id and ms.principal_id = a.reader_id and ms.left_seq is null
        for update of ms${skipLocked ? " skip locked" : ""}
     )
     update memberships ms set read_seq = greatest(prev.read_seq, least(prev.seq, c.seq))
       from prev, conversations c
      where ms.id = prev.id and c.id = ms.conversation_id
      returning prev.n, ms.read_seq, prev.read_seq as previous, c.type, prev.role, prev.attention_after_seq`,
    [marks.map((m) => m.conversationId), marks.map((m) => m.readerId), marks.map((m) => m.seq)],
  );
  const out: Array<ReadResult | null> = marks.map(() => null);
  for (const r of rows) {
    out[Number(r.n) - 1] = {
      readSeq: Number(r.read_seq),
      previous: Number(r.previous),
      type: r.type,
      role: r.role,
      attentionAfterSeq: Number(r.attention_after_seq),
    };
  }
  return out;
}

/** `markReads` of one marker, its seat waited for. */
export async function markRead(q: Queryable, readerId: string, conversationId: string, seq: number): Promise<ReadResult | null> {
  return (await markReads(q, [{ readerId, conversationId, seq }]))[0]!;
}

// --- read-marker events ---------------------------------------------------------------------

/** A principal's read marker moved forward to `seq`: a person's in any conversation, or an Agent's in its conversation. */
export interface ReadMarker {
  conversationId: string;
  principalId: string;
  seq: number;
  /** A person's read outside a direct chat is private, even in the chat where the Agent's own reads are receipts. */
  selfOnly?: true;
}

export type ReadListener = (marker: ReadMarker) => void | Promise<void>;

/** Per-app registry (on `Deps`) of read-marker listeners, in the style of `ConversationEvents`. */
export interface ReadEvents {
  onRead(fn: ReadListener): () => void;
  /** Call only after the marker was stored (a direct chat's, or an Agent's in its conversation). Never throws; failures are logged. */
  publish(marker: ReadMarker, log: Pick<FastifyBaseLogger, "error">): void;
}

export function createReadEvents(): ReadEvents {
  const listeners = new Set<ReadListener>();
  return {
    onRead(fn) {
      return subscribe(listeners, fn);
    },
    publish(marker, log) {
      for (const fn of [...listeners]) {
        try {
          Promise.resolve(fn({ ...marker })).catch((err) => log.error({ err }, "read listener failed"));
        } catch (err) {
          log.error({ err }, "read listener failed");
        }
      }
    },
  };
}
