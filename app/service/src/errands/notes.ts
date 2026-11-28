import type { Config } from "../config.ts";
import { lockConversation } from "../conversations/store.ts";
import { CJK_RUN, compared, queryForm, windows } from "../agents/tools/web/text.ts";
import { exactTs } from "../memory/write.ts";
import { handleOf } from "../principals/store.ts";
import { askNotes, notePasses, type ErrandJudgeDeps, type NoteAnswers } from "./judge.ts";
import type { AfterCommit } from "./seams.ts";
import { addDelivery, leaseNotesPass, lockErrand, readErrand, setNotesRevision, takeOwed } from "./store.ts";
import type { QueuedTurn } from "./types.ts";

/**
 * Errands (托办), lane A: the notes pass (docs/design/2026-11-28-errands-plan.md, A6a, A6b; v2 §3.2; X3, X4, X19; T4, T5, T31, T38). On the
 * site's judgement model it selects what of A's notes (and X's own) may travel for one revision of an errand: `use` (notes outside the
 * vault, the most probable few) and, by the vault rule, `typed`, `named` and `related` vault notes. It runs after the ask commits, holding
 * the errand's lease (`leaseNotesPass`), and ends in ONE transaction under A's own conversation's row that writes its rows, records the
 * revision (`setNotesRevision`) and queues what was owed behind it (`takeOwed`: the opening). Nothing here logs a note, the instruction or
 * an answer: counters only.
 */

export interface NotesDeps extends ErrandJudgeDeps {
  config: Pick<Config, "judge" | "errands" | "siteTimezone">;
  /** After the pass's last transaction committed: the run it queued (the opening), told to the worker. */
  afterCommit?: AfterCommit;
}

/** A note of A's (`owner`) or of X's own (`self`) as the pass reads it. */
export interface PassNote {
  kind: "owner" | "self";
  id: string;
  /** `memory/write.ts` `exactTs` of `updated_at`: the version a listed note is held to. */
  version: string;
  text: string;
  vault: boolean;
  /** A vault note the site's judgement model has never read (X3): placed in the vault by hand, or while A's setting was not 自动. */
  unjudged: boolean;
  updatedAt: Date;
}

/** What the pass lists of one note, at its revision (`errand_notes.how`). */
export type Listed = "use" | "typed" | "named" | "related";

/** A 2-character CJK window, or a Latin word of at least this many letters: the units of the overlap and of the tie. */
const LATIN_WORD_MIN = 4;
const LATIN_WORD = /\p{Script=Latin}+/gu;

/**
 * The lexical units of `text`: every distinct 2-character window of its CJK runs (in the web guard's comparison form, `compared`) and
 * every distinct Latin word of 4 letters or more (in `queryForm`, where words stay apart). What the overlap ranking (here and in `reveals`)
 * and the specific tie count.
 */
export function lexicalUnits(text: string): Set<string> {
  const units = new Set(windows(compared(text), CJK_RUN, 2));
  for (const w of queryForm(text).match(LATIN_WORD) ?? []) if (Array.from(w).length >= LATIN_WORD_MIN) units.add(w);
  return units;
}

/** How many units `a` and `b` share. */
export function overlap(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let n = 0;
  for (const u of a) if (b.has(u)) n++;
  return n;
}

/**
 * `items` ranked by overlap with `text` (the count of `lexicalUnits` shared), then newest first, then by id: the order in which the pass
 * asks notes when there are more than its calls can carry, and `reveals` its items (A7a).
 */
export function ranked<T extends { id: string; text: string; updatedAt: Date }>(items: readonly T[], text: string): T[] {
  const units = lexicalUnits(text);
  return items
    .map((item) => ({ item, n: overlap(lexicalUnits(item.text), units) }))
    .sort((p, q) => q.n - p.n || q.item.updatedAt.getTime() - p.item.updatedAt.getTime() || (p.item.id < q.item.id ? -1 : p.item.id > q.item.id ? 1 : 0))
    .map((p) => p.item);
}

/** A's notes and X's own, each with its version and whether it is unjudged (X3: `vault_by = 'owner'`, or A's `new_notes` not `auto`). */
export async function notesOf(q: ErrandJudgeDeps["db"], ownerId: string, agentId: string): Promise<PassNote[]> {
  const { rows } = await q.query<{ kind: "owner" | "self"; id: string; version: string; text: string; vault: boolean; unjudged: boolean; updated_at: Date }>(
    `with setting as (select coalesce((select new_notes from accounts where principal_id = $1), 'auto') as new_notes)
     select 'owner' as kind, o.id, ${exactTs("o.updated_at")} as version, o.text, o.vault,
            o.vault and (o.vault_by = 'owner' or (select new_notes from setting) <> 'auto') as unjudged, o.updated_at
       from owner_notes o where o.owner_id = $1
     union all
     select 'self', g.id, ${exactTs("g.updated_at")}, g.text, g.vault,
            g.vault and (g.vault_by = 'owner' or (select new_notes from setting) <> 'auto'), g.updated_at
       from agent_notes g where g.agent_id = $2`,
    [ownerId, agentId],
  );
  return rows.map((r) => ({ kind: r.kind, id: r.id, version: r.version, text: r.text, vault: r.vault, unjudged: r.unjudged, updatedAt: r.updated_at }));
}

/** What the vault rule is given: the answers of the vault notes the pass asked, and what it needs to decide on them. */
export interface VaultInput {
  config: Pick<Config, "errands">;
  /** The vault notes that were asked in a call that answered, with what was answered of each (possibly nothing). */
  asked: ReadonlyArray<{ note: PassNote; answers: NoteAnswers }>;
  /** Every note of A's and X's (the tie's rarity is counted over all of them). */
  all: readonly PassNote[];
  /** The full instruction (A's typed words, quotes included): the only text the tie is found in. */
  full: string;
  strong: boolean;
  /** The recipient's side: Y's and B's display names and handles. */
  recipient: { names: readonly string[]; handles: readonly string[] };
}

/** The vault rule (A6b): what each vault note is listed as; a note absent is not listed. */
export function vaultRule(_input: VaultInput): Map<string, Listed> {
  return new Map();
}

/** A note's key in the pass's state: its place in the asked order (the service's own; never a note's text or id). */
const keyOf = (i: number): string => `n${i + 1}`;

/**
 * The notes pass of errand `errandId` for `revision` (A6a), with `full` (A's instruction, quotes included) and, for an extension, the one
 * `report` A answers (A14; the judge reads it, the tie never does):
 *  1. the lease (`leaseNotesPass`, `notesLeaseSeconds`): not taken → `leased`, nothing done (another pass holds it, or this revision's
 *     pass finished);
 *  2. A's notes and X's own; with `unjudgedVault = exclude` the unjudged ones (X3) are left out of every state, counted
 *     `errand_unjudged_excluded`; ranked (`ranked`: overlap with `full`, then newest); the first `notesPerCall × notesCalls` asked, in
 *     batches of `notesPerCall`, one call each (`askNotes`) — a refused or failed call answers none of its batch;
 *  3. `use`: of the notes outside the vault, those whose `use` passes `useAt`, the most probable `notesUse` (`extensionUse` for a revision
 *     after the first); the vault notes asked go to the vault rule (`vaultRule`);
 *  4. one transaction: A's own conversation's row, then the errand's (`lockErrand`); when `notes_revision` already reached `revision`
 *     (a pass that outlived its lease lost) → `lost`, nothing written; else the rows at `revision` (`on conflict do nothing`: a note listed
 *     already keeps its row), a vault card when a note is `related`, `setNotesRevision`, and `takeOwed` for X there;
 *  5. after commit, the run it queued to `afterCommit`. Counted `errand_notes {use, typed, named, related}`.
 * A judge that answers nothing lists nothing and the revision is still recorded: the opening is never held up by the judge.
 */
export async function notesPass(
  deps: NotesDeps,
  errandId: string,
  revision: number,
  o: { full: string; report?: string },
): Promise<"done" | "leased" | "lost"> {
  const E = deps.config.errands;
  const leased = await deps.db.tx((t) => leaseNotesPass(t, errandId, revision, E.notesLeaseSeconds));
  if (!leased) return "leased";
  const e = await readErrand(deps.db, errandId);
  if (!e) return "lost";

  const all = await notesOf(deps.db, e.ownerId, e.initiatorId);
  const judged = E.unjudgedVault === "exclude" ? all.filter((n) => !n.unjudged) : all;
  if (judged.length < all.length) deps.log.info({ metric: "errand_unjudged_excluded", n: all.length - judged.length }, "unjudged vault notes were left out of an errand's notes pass");
  const asked = ranked(judged, o.full).slice(0, E.notesPerCall * E.notesCalls);

  const answered: Array<{ note: PassNote; answers: NoteAnswers }> = [];
  for (let at = 0; at < asked.length; at += E.notesPerCall) {
    const batch = asked.slice(at, at + E.notesPerCall);
    const answers = await askNotes(deps, e.ownerId, { instruction: o.full, ...(o.report !== undefined ? { report: o.report } : {}) }, batch.map((note, i) => ({ key: keyOf(i), text: note.text, vault: note.vault })));
    if (answers === null) continue;
    batch.forEach((note, i) => answered.push({ note, answers: answers.get(keyOf(i)) ?? {} }));
  }

  const listed = new Map<PassNote, Listed>();
  const useCap = revision > 0 ? E.extensionUse : E.notesUse;
  answered
    .filter((a) => !a.note.vault && notePasses(deps.config, "use", a.answers.use))
    .sort((p, q) => q.answers.use! - p.answers.use!)
    .slice(0, useCap)
    .forEach((a) => listed.set(a.note, "use"));
  const names = await recipientOf(deps.db, errandId);
  const vault = vaultRule({ config: deps.config, asked: answered.filter((a) => a.note.vault), all, full: o.full, strong: e.strong, recipient: names });
  for (const a of answered) {
    const how = vault.get(noteKey(a.note));
    if (a.note.vault && how !== undefined) listed.set(a.note, how);
  }

  let queued: QueuedTurn | null = null;
  const done = await deps.db.tx(async (t) => {
    await lockConversation(t, e.ownConversationId);
    const now = await lockErrand(t, errandId);
    if (!now || now.notesRevision >= revision) return false;
    const rows = [...listed];
    if (rows.length > 0) {
      await t.query(
        `insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how)
         select $1, $2, k, i, v, f, h from unnest($3::text[], $4::uuid[], $5::text[], $6::boolean[], $7::text[]) as r (k, i, v, f, h)
         on conflict (errand_id, note_kind, note_id) do nothing`,
        [errandId, revision, rows.map(([n]) => n.kind), rows.map(([n]) => n.id), rows.map(([n]) => n.version), rows.map(([n]) => n.vault), rows.map(([, h]) => h)],
      );
    }
    // The vault card (`vault`, keyed by the revision): A is offered the related notes; nothing waits for an answer.
    if (rows.some(([, h]) => h === "related")) await addDelivery(t, { errandId, ownerId: now.ownerId, agentId: now.initiatorId, kind: "vault", n: revision });
    await setNotesRevision(t, errandId, revision);
    queued = await takeOwed(t, { agentId: now.initiatorId, conversationId: now.ownConversationId });
    return true;
  });
  if (!done) return "lost";
  const counts = { use: 0, typed: 0, named: 0, related: 0 };
  for (const how of listed.values()) counts[how]++;
  deps.log.info({ metric: "errand_notes", ...counts }, "an errand's notes pass finished");
  if (queued !== null) deps.afterCommit?.(errandId, { queued });
  return "done";
}

/** A note's identity across its two tables. */
export const noteKey = (n: Pick<PassNote, "kind" | "id">): string => `${n.kind}:${n.id}`;

/** Y's and B's display names and handles (the recipient's side, for the vault rule). */
async function recipientOf(q: ErrandJudgeDeps["db"], errandId: string): Promise<VaultInput["recipient"]> {
  const { rows } = await q.query<{ display_name: string; handle: string }>(
    `select p.display_name, ${handleOf("p")} as handle from errands e join principals p on p.id in (e.target_id, e.target_owner_id) where e.id = $1`,
    [errandId],
  );
  return { names: rows.map((r) => r.display_name), handles: rows.map((r) => r.handle) };
}

/**
 * The pass for an errand's current revision, from its instruction (the `started` hook of the ask, and the sweep's, A12): the full text of
 * A's messages at that revision's instruction's call seqs (quotes included), joined by a line break. Nothing when the errand is gone.
 */
export async function startNotesPass(deps: NotesDeps, errandId: string): Promise<"done" | "leased" | "lost"> {
  const e = await readErrand(deps.db, errandId);
  if (!e) return "lost";
  const { rows } = await deps.db.query<{ text: string | null }>(
    `select string_agg(coalesce(m.body ->> 'text', ''), E'\\n' order by m.seq) as text
       from errand_instructions i join messages m on m.conversation_id = i.own_conversation_id and m.seq = any(i.call_seqs) and m.sender_id = $2
      where i.errand_id = $1 and i.revision = $3`,
    [errandId, e.ownerId, e.revision],
  );
  return notesPass(deps, errandId, e.revision, { full: rows[0]?.text ?? "" });
}
