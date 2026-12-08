import type { Config } from "../config.ts";
import type { Queryable } from "../db.ts";
import { lockConversation } from "../conversations/store.ts";
import { CJK_RUN, compared, queryForm, windows } from "../agents/tools/web/text.ts";
import { exactTs } from "../memory/write.ts";
import { handleOf } from "../principals/store.ts";
import { askNotes, askVaultNote, notePasses, reserveCalls, type ErrandJudgeDeps, type NoteAnswers } from "./judge.ts";
import type { AfterCommit } from "./seams.ts";
import { extensionsBuilt, queueClamp, type Built } from "./basis.ts";
import { addDelivery, leaseNotesPass, lockErrand, passExtension, readErrand, readExtension, setNotesRevision, takeOwed } from "./store.ts";
import { nameWord, tieWords } from "./tie.ts";
import type { QueuedTurn } from "./types.ts";

export { TIE_STOPLIST } from "./tie.ts";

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
  /**
   * Milestone 2 (basis.ts; absent: the constants): once extensions are built, `startNotesPass` runs a staged extension's pass
   * (`extensionPass`, S3) and that pass queues the extension run under the clamp. As shipped every pass is milestone 1's.
   */
  built?: Built;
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

/**
 * The notes X may use in its ordinary replies, as they are now (ruling e; memory/store.ts `notesFor`, the usage rules): nothing while X's
 * memory is off; A's notes only while X uses the shared ones; X's own. Under `exclude` the unjudged vault notes are left out. With `keys`,
 * only those notes (`noteKey`): the pass reads its candidates again before each call (ruling f), in one statement each time.
 */
export async function candidatesOf(
  q: Queryable,
  ownerId: string,
  agentId: string,
  o: { exclude: boolean; keys?: readonly string[] },
): Promise<PassNote[]> {
  const ids = (kind: "owner" | "self") => (o.keys === undefined ? null : o.keys.filter((k) => k.startsWith(`${kind}:`)).map((k) => k.slice(kind.length + 1)));
  const { rows } = await q.query<{ kind: "owner" | "self"; id: string; version: string; text: string; vault: boolean; unjudged: boolean; updated_at: Date }>(
    `with setting as (select coalesce((select new_notes from accounts where principal_id = $1), 'auto') as new_notes),
          x as (select a.memory, a.shared_notes from agents a where a.principal_id = $2 and a.deleted_at is null),
          n as (
            select 'owner' as kind, o.id, ${exactTs("o.updated_at")} as version, o.text, o.vault,
                   o.vault and (o.vault_by = 'owner' or (select new_notes from setting) <> 'auto') as unjudged, o.updated_at
              from owner_notes o, x
             where o.owner_id = $1 and x.memory and x.shared_notes and ($3::uuid[] is null or o.id = any($3::uuid[]))
            union all
            select 'self', g.id, ${exactTs("g.updated_at")}, g.text, g.vault,
                   g.vault and (g.vault_by = 'owner' or (select new_notes from setting) <> 'auto'), g.updated_at
              from agent_notes g, x
             where g.agent_id = $2 and x.memory and ($4::uuid[] is null or g.id = any($4::uuid[])))
     select * from n where not ($5 and unjudged)`,
    [ownerId, agentId, ids("owner"), ids("self"), o.exclude],
  );
  return rows.map((r) => ({ kind: r.kind, id: r.id, version: r.version, text: r.text, vault: r.vault, unjudged: r.unjudged, updatedAt: r.updated_at }));
}

/** What the vault rule is given: the answers of the vault notes the pass asked, and what it needs to decide on them. */
export interface VaultInput {
  config: Pick<Config, "errands">;
  /** Every vault note the pass took as a candidate, with what was answered of each (nothing when no call answered it). */
  asked: ReadonlyArray<{ note: PassNote; answers: NoteAnswers }>;
  /**
   * A name of the four parties was given or changed since A typed the instruction (`renamed`): the names the recipient was resolved by
   * are not all known now, so no note is released as named (ruling c).
   */
  renamed?: boolean;
  /**
   * Every note of A's and X's, each as the text of every version the pass saw of it (the tie's rarity is counted over all of them, against
   * the versions being selected: fix round 2 leftover e).
   */
  all: ReadonlyArray<Pick<PassNote, "text">>;
  /** The full instruction (A's typed words, quotes included): the only text the tie is found in. */
  full: string;
  strong: boolean;
  /** The recipient's side: Y's and B's display names and handles. */
  recipient: { names: readonly string[]; handles: readonly string[] };
  /** The names no tie rests on: Y's, B's, A's and X's display names and handles (ruling a). */
  parties: { names: readonly string[]; handles: readonly string[] };
  /**
   * Milestone 2, an extension's pass (J3, S4 K5): every vault note the ask NAMES (its named answer at `namedAt`) and does not release is
   * offered (`related`) — none dropped at `notesRelated`, which then bounds only the notes offered as merely related.
   */
  offerEveryNamed?: boolean;
}

/** A name of Latin letters, digits and handle marks only: found as a whole word, not inside one (`lin` is not in `linen`). */
const LATIN_NAME = /^[\p{Script=Latin}0-9_.\-']+$/u;
const escaped = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Whether `text` is about the recipient's side (ruling c): it holds a display name of Y's or B's, a full handle, or a part of one — of ANY
 * length, one character included. A name of Latin letters and digits is found as a whole word of `queryForm` — whole among LATIN letters
 * and digits only, so it is found where it adjoins CJK text (`Juno说`, fix round 2 leftover b) and not inside a longer Latin word (`Junot`);
 * any other (CJK) inside the web guard's comparison form (`compared`: separators and punctuation gone). Such a note is never released as
 * named, whatever the judge says of its meaning: the code's rule, not the judge's.
 */
export function aboutRecipient(text: string, recipient: VaultInput["recipient"]): boolean {
  const form = compared(text);
  const words = queryForm(text);
  const names = [...recipient.names, ...recipient.handles, ...recipient.handles.flatMap((h) => h.split("."))];
  return names.some((name) => {
    if (!usableName(name)) return false;
    const plain = queryForm(name);
    if (LATIN_NAME.test(plain)) return new RegExp(`(?<![\\p{Script=Latin}\\p{N}_])${escaped(plain)}(?![\\p{Script=Latin}\\p{N}_])`, "u").test(words);
    return form.includes(compared(name));
  });
}

/**
 * Whether `name` leaves anything `aboutRecipient` can look for (fix round 2 leftover b): a display name of emoji or symbols only folds to
 * nothing, and a note about that party could not be told apart. While a recipient-side name is not usable, NO note is released as named
 * for the errand (`vaultRule`: fail closed).
 */
export function usableName(name: string): boolean {
  const plain = queryForm(name);
  if (plain === "") return false;
  return LATIN_NAME.test(plain) || compared(name) !== "";
}

/**
 * The specific tie of vault note `note` to the full instruction (v2 §3.2; R3-I1; ruling a of fix round 2), or null: a WORD (`tieWords`:
 * Intl.Segmenter's word-like segments in zh, ja and en, of 2 Han or katakana characters or 4 Latin letters, outside the stoplist) that the
 * note and `full` share, not a name of `parties` (`nameWord`: the recipient, its owner, the asking owner, the asking Agent — display names
 * and handles), and a word of at most `tieMaxNotes` of `all`. `all` is every note of A's and of X's own, in the vault or not, judged or
 * not, whatever X's memory settings, each with every version the pass saw of it, the selected one included (the stricter count: a word
 * common in the owner's notes is no pointer to one of them). Of several, the rarest, then the first in `full`.
 *
 * The tie is a COARSE FILTER, not a guarantee: it stops a vague pointer (「那件事」) and a note unrelated to the instruction's words, and
 * nothing more — an ordinary word the two happen to share (朋友, 仕事, weekend) can tie. What bounds a wrong `named` release is the judge
 * (`named` at `namedAt`) together with: a strongly resolved recipient, a note not about the recipient's side, at most `notesNamed` (3),
 * each listed on the owner's card.
 */
export function specificTie(
  note: Pick<PassNote, "text">,
  all: ReadonlyArray<Pick<PassNote, "text">>,
  full: string,
  parties: VaultInput["parties"],
  tieMaxNotes: number,
): string | null {
  const names = [...parties.names, ...parties.handles];
  const mine = tieWords(note.text);
  const candidates = [...tieWords(full)].filter((w) => mine.has(w) && !nameWord(w, names));
  if (candidates.length === 0) return null;
  const wordsOfAll = all.map((n) => tieWords(n.text));
  let best: { word: string; n: number } | null = null;
  for (const word of candidates) {
    const n = wordsOfAll.filter((words) => words.has(word)).length;
    if (n <= tieMaxNotes && (best === null || n < best.n)) best = { word, n };
  }
  return best?.word ?? null;
}

/**
 * The vault rule (A6b; v2 §3.2, owner rulings of 2026-11-29): what each vault note asked is listed as, by `noteKey`; a note absent is not
 * listed.
 *  - `typed` at `typedAt` or more → `typed` (A wrote it out: it is A's own message);
 *  - `named` at `namedAt` or more → `named` only when, also, the specific tie holds (`specificTie`, in `full` only — never in a report),
 *    the recipient was resolved strongly, no party's name changed since the instruction (`renamed`), every name of the recipient's side
 *    is usable (`usableName`: an emoji-only name blocks every named release, fail closed), the note is not about the recipient's side
 *    (`aboutRecipient`) and `vaultNamed` is `release`; at most `notesNamed`, the most probable; every other such note →
 *    `related`;
 *  - a note about the recipient's side is always offered (`related`), whatever the judge said of it or whether it answered at all (ruling
 *    c: decided before any answer can matter). `typed` alone comes first: what A wrote out is A's own message, whoever it is about;
 *  - `related` at `relatedAt` or more → `related`;
 *  - `related` at most `notesRelated`, the most probable (a note whose named answer passed ranks by it, the others by their related one).
 */
export function vaultRule(input: VaultInput): Map<string, Listed> {
  const { config } = input;
  const E = config.errands;
  const out = new Map<string, Listed>();
  const named: Array<{ key: string; p: number }> = [];
  const related: Array<{ key: string; p: number }> = [];
  /** `offerEveryNamed`: the named notes not released — every one offered, outside `notesRelated`. */
  const offered: string[] = [];
  // A recipient-side name that folds to nothing usable: the exclusion cannot see that party, so nothing is named (fail closed).
  const sideReadable = input.recipient.names.every(usableName);
  for (const { note, answers } of input.asked) {
    const key = noteKey(note);
    if (notePasses(config, "typed", answers.typed)) {
      out.set(key, "typed");
      continue;
    }
    const about = aboutRecipient(note.text, input.recipient);
    if (notePasses(config, "named", answers.named)) {
      const releasable =
        E.vaultNamed === "release" && input.strong && !input.renamed && sideReadable && !about && specificTie(note, input.all, input.full, input.parties, E.tieMaxNotes) !== null;
      if (releasable) named.push({ key, p: answers.named! });
      else if (input.offerEveryNamed) offered.push(key);
      else related.push({ key, p: answers.named! });
    } else if (about || notePasses(config, "related", answers.related)) {
      related.push({ key, p: answers.related ?? 0 });
    }
  }
  named.sort((p, q) => q.p - p.p);
  named.slice(0, E.notesNamed).forEach((n) => out.set(n.key, "named"));
  if (input.offerEveryNamed) offered.push(...named.slice(E.notesNamed).map((n) => n.key));
  else related.push(...named.slice(E.notesNamed));
  related.sort((p, q) => q.p - p.p);
  related.slice(0, E.notesRelated).forEach((n) => out.set(n.key, "related"));
  for (const key of offered) out.set(key, "related");
  return out;
}

/** A note's key in the pass's state: its place in its batch (the service's own; never a note's text or id). */
const keyOf = (i: number): string => `n${i + 1}`;

/** The most notes an extension lists `use` (docs/design/2026-12-01-errands-m2-plan.md, the row S3: "use ≤ 3"; `extensionUse` lowers it). */
export const EXTENSION_USE = 3;

/** Vault note questions in flight at once (each its own call and its own count reservation). */
const VAULT_CALLS_AT_ONCE = 4;

/**
 * The notes pass of errand `errandId` for `revision` (A6a), with `full` (A's instruction, quotes included) and, for an extension, the one
 * `report` A answers (A14; the judge reads it, the tie never does):
 *  1. the lease (`leaseNotesPass`, `notesLeaseSeconds`): not taken → `leased`, nothing done (another pass holds it, or this revision's
 *     pass finished);
 *  2. the notes X may use in its ordinary replies (`candidatesOf`, ruling e: none with X's memory off, A's only with its shared notes on);
 *     with `unjudgedVault = exclude` the unjudged ones (X3) are left out of every state, counted `errand_unjudged_excluded`; EACH CALL
 *     reserves its count, THEN reads its notes again and sends only those still candidates, as they are then (ruling f; fix round 2
 *     leftover c: the read is after the wait for the count, immediately before the send); a note changed
 *     between two of its calls counts no answer; ranked (`ranked`: overlap with `full`, then newest); the first `notesPerCall × notesCalls` asked, in
 *     batches of `notesPerCall`, one call each (`askNotes`: `use` of a note outside the vault, `related` of one in it) — a refused or failed
 *     call answers none of its batch; then the vault note question (`askVaultNote`: `typed` and `named` from one answer), one call per
 *     vault note, for the first `notesPerCall` vault notes asked. A pass is at most `notesCalls + notesPerCall` calls (6 + 20 by default);
 *     the batches alone were `notesCalls` (the adopted vault question is not batched: errand-wordings.json);
 *  3. `use`: of the notes outside the vault, those whose `use` passes `useAt`, the most probable `notesUse` (`extensionUse` for a revision
 *     after the first); the vault notes asked go to the vault rule (`vaultRule`);
 *  4. one transaction: A's own conversation's row, then the errand's (`lockErrand`); when `notes_revision` already reached `revision`
 *     (a pass that outlived its lease lost), or the lease held now is not the one this pass took (its exact time, ruling d: another
 *     worker took over) → `lost`, nothing written and no lease cleared; else the rows at `revision` (`on conflict do nothing`: a note listed
 *     already keeps its row), a vault card when a note is `related`, `setNotesRevision`, and `takeOwed` for X there;
 *  5. after commit, the run it queued to `afterCommit`. Counted `errand_notes {use, typed, named, related}`.
 * A judge that answers nothing lists nothing and the revision is still recorded: the opening is never held up by the judge.
 */
export async function notesPass(
  deps: NotesDeps,
  errandId: string,
  revision: number,
  o: { full: string; report?: string; extension?: boolean },
): Promise<"done" | "leased" | "lost"> {
  const E = deps.config.errands;
  const extension = o.extension === true;
  // The lease and its identity (ruling d): the exact time it was taken, read in the transaction that took it. Only the holder of THIS
  // lease may finish; a worker whose lease ran out and was taken over writes nothing and clears nothing.
  const lease = await deps.db.tx(async (t) => {
    // An extension's (S3 fix round 1, #7): leased only while its thread is open at R (= revision − 1) — a thread ended, settled or moved
    // on is never judged, however often a recovery comes back after the lease ran out.
    if (extension) {
      const open = await t.query("select 1 from errands where id = $1 and state = 'open' and revision = $2::int - 1 for update", [errandId, revision]);
      if ((open.rowCount ?? 0) === 0) return "lost" as const;
    }
    if (!(await leaseNotesPass(t, errandId, revision, E.notesLeaseSeconds))) return null;
    return (await t.query<{ token: string }>(`select ${exactTs("notes_started_at")} as token from errands where id = $1`, [errandId])).rows[0]!.token;
  });
  if (lease === "lost") return "lost";
  if (lease === null) return "leased";
  const e = await readErrand(deps.db, errandId);
  if (!e) return "lost";

  // The tie's rarity is counted over every note of A's and X's (`notesOf`); the candidates are only what X may use (ruling e).
  const all = await notesOf(deps.db, e.ownerId, e.initiatorId);
  const exclude = E.unjudgedVault === "exclude";
  const usable = await candidatesOf(deps.db, e.ownerId, e.initiatorId, { exclude: false });
  const judged = exclude ? usable.filter((n) => !n.unjudged) : usable;
  if (judged.length < usable.length) deps.log.info({ metric: "errand_unjudged_excluded", n: usable.length - judged.length }, "unjudged vault notes were left out of an errand's notes pass");
  const ranks = ranked(judged, o.full).slice(0, E.notesPerCall * E.notesCalls);
  // The parties' names BEFORE any call (ruling c): with those after the calls, what the recipient exclusion and the tie read.
  const namesBefore = await namesOf(deps.db, errandId);

  /** Each note as last sent to the judge (by `noteKey`): read again just before its call, so only its state at that moment counts. */
  const sent = new Map<string, PassNote>();
  /** Notes whose text, version or vault state changed between two of their calls: their answers are of different notes, so none counts. */
  const spoiled = new Set<string>();
  /** What some call answered of each note sent (a note of a batch whose call answered is here, possibly with nothing). */
  const got = new Map<string, NoteAnswers>();
  /**
   * `notes` as they are now and still candidates (ruling f: under `exclude`, a note placed in the vault by hand since is not; ruling e:
   * nor any note once X's memory or shared notes are off), in their order; recorded as sent.
   */
  const fresh = async (notes: readonly PassNote[]): Promise<PassNote[]> => {
    if (notes.length === 0) return [];
    const now = new Map((await candidatesOf(deps.db, e.ownerId, e.initiatorId, { exclude, keys: notes.map(noteKey) })).map((n) => [noteKey(n), n]));
    const out: PassNote[] = [];
    for (const old of notes) {
      const key = noteKey(old);
      const n = now.get(key);
      if (n === undefined) continue;
      const before = sent.get(key);
      if (before !== undefined && (before.version !== n.version || before.vault !== n.vault)) spoiled.add(key);
      sent.set(key, n);
      out.push(n);
    }
    return out;
  };

  // Every call: its count reserved FIRST, then its notes read again (`fresh`), then sent — nothing but building the request between the
  // read and the send (fix round 2 leftover c: under `exclude`, a note placed in the vault by hand while a call waits for its count is
  // never sent). A refused reservation sends nothing and answers none of its notes.
  for (let at = 0; at < ranks.length; at += E.notesPerCall) {
    if ((await reserveCalls(deps, e.ownerId, 1, "notes")) !== null) continue;
    const batch = await fresh(ranks.slice(at, at + E.notesPerCall));
    if (batch.length === 0) continue;
    const answers = await askNotes(
      deps,
      e.ownerId,
      { instruction: o.full, ...(o.report !== undefined ? { report: o.report } : {}) },
      batch.map((note, i) => ({ key: keyOf(i), text: note.text, vault: note.vault })),
      { reserved: true },
    );
    if (answers === null) continue;
    batch.forEach((note, i) => got.set(noteKey(note), answers.get(keyOf(i)) ?? {}));
  }
  // The vault note question: one call per vault note, for the first `notesPerCall` vault notes sent (in rank order), `VAULT_CALLS_AT_ONCE`
  // at a time, EACH reserving its count and then reading its note again just before it is sent. Its one answer gives `typed` and `named`;
  // the instruction is A's words only (an extension's report is never in it).
  const vaultAsked = ranks.map((n) => sent.get(noteKey(n))).filter((n): n is PassNote => n !== undefined && n.vault).slice(0, E.notesPerCall);
  for (let at = 0; at < vaultAsked.length; at += VAULT_CALLS_AT_ONCE) {
    const answered = await Promise.all(
      vaultAsked.slice(at, at + VAULT_CALLS_AT_ONCE).map(async (old) => {
        if ((await reserveCalls(deps, e.ownerId, 1, "named")) !== null) return null;
        const note = (await fresh([old])).find((n) => n.vault);
        if (note === undefined) return null;
        const answers = await askVaultNote(deps, e.ownerId, o.full, note.text, { reserved: true });
        return answers === null ? null : { note, answers };
      }),
    );
    for (const a of answered) if (a !== null) got.set(noteKey(a.note), { ...(got.get(noteKey(a.note)) ?? {}), ...a.answers });
  }
  /** Every note sent, as last sent and unchanged between its calls, with what was answered of it (nothing when no call answered). */
  const asked = ranks
    .map((n) => sent.get(noteKey(n)))
    .filter((n): n is PassNote => n !== undefined && !spoiled.has(noteKey(n)))
    .map((note) => ({ note, answers: got.get(noteKey(note)) }));

  const listed = new Map<PassNote, Listed>();
  // An extension's `use` is at most `EXTENSION_USE` (the row S3: "use ≤ 3"; S4 K5) whatever `extensionUse` is configured to (its schema
  // allows up to 50): the rule clamps, the key can only lower it.
  const useCap = extension ? Math.min(E.extensionUse, EXTENSION_USE) : revision > 0 ? E.extensionUse : E.notesUse;
  asked
    .filter((a) => !a.note.vault && notePasses(deps.config, "use", a.answers?.use))
    .sort((p, q) => q.answers!.use! - p.answers!.use!)
    .slice(0, useCap)
    .forEach((a) => listed.set(a.note, "use"));
  const names = unionNames(namesBefore, await namesOf(deps.db, errandId));
  // The tie's rarity (fix round 2 leftover e) is counted against the versions being selected: each note counts with every version the
  // pass saw of it — at its start, now, and the one sent to the judge — so a note edited during the pass to carry a word is counted with
  // that word (a version seen only ever adds to a count: the stricter reading).
  const versions = new Map<string, string[]>();
  for (const n of [...all, ...(await notesOf(deps.db, e.ownerId, e.initiatorId)), ...asked.map((a) => a.note)]) {
    const texts = versions.get(noteKey(n)) ?? [];
    if (!texts.includes(n.text)) texts.push(n.text);
    versions.set(noteKey(n), texts);
  }
  const corpus = [...versions.values()].map((texts) => ({ text: texts.join("\n") }));
  // Every vault note sent goes to the rule, answered or not: a note about the recipient's side is offered whatever came back (ruling c).
  // J3 (S3): an extension's release of a NAMED vault note rests on `NOTES_REPORT`, which no bench has measured — a privacy check, so O2
  // does not apply: until it is measured every named vault note of an extension is offered on the vault card (`vaultNamed = ask`).
  const vault = vaultRule({
    config: extension ? { errands: { ...E, vaultNamed: "ask" } } : deps.config,
    asked: asked.filter((a) => a.note.vault).map((a) => ({ note: a.note, answers: a.answers ?? {} })),
    all: corpus,
    full: o.full,
    strong: e.strong,
    ...names,
    // J3 (S4 K5): every named vault note of an extension offered — none dropped at `notesRelated`.
    ...(extension ? { offerEveryNamed: true } : {}),
  });
  for (const { note, answers } of asked) {
    const how = vault.get(noteKey(note));
    if (note.vault && how !== undefined) listed.set(note, how);
    // S4 fix round 1, #6 (K5): an extension's vault note the vault question never answered — past its `notesPerCall` notes (§5's call
    // bound), or its call refused or failed — may be named by the ask; unchecked, it is offered for A's explicit consent, never dropped.
    else if (extension && note.vault && answers?.named === undefined) listed.set(note, "related");
  }

  let queued: QueuedTurn | null = null;
  /** Thrown to roll the last transaction back when the revision was recorded already: the rows written before it go too. */
  const LOST = new Error("errands: the notes pass lost");
  const done = await deps.db.tx(async (t) => {
    // An extension's run is queued in S (`takeOwed` wants the row of the conversation it queues in): S's row, then the errand.
    if (extension && e.conversationId === null) return false;
    await lockConversation(t, extension ? e.conversationId! : e.ownConversationId);
    const now = await lockErrand(t, errandId);
    if (!now || now.notesRevision >= revision) return false;
    // The errand as it stands under its lock (fix round 5, item 3): still live and still at this pass's revision — withdrawn, ended (lost,
    // declined, switched off…) or moved to another revision while the judge was asked → lost: no note listed, no vault card, nothing owed.
    // An extension's (S3): still open, in its S, at the revision before the extension's (R; the extension is R + 1).
    if (extension) {
      if (now.state !== "open" || now.conversationId !== e.conversationId || now.revision !== revision - 1) return false;
    } else if (!(now.state === "drafting" || now.state === "holding" || now.state === "open") || now.revision !== revision) return false;
    // Still this pass's lease (the row is held): another worker took over after this one's ran out → lost, nothing written or cleared.
    const holder = await t.query<{ token: string | null }>(`select ${exactTs("notes_started_at")} as token from errands where id = $1`, [errandId]);
    if (holder.rows[0]?.token !== lease) return false;
    // Only notes that are still candidates, at the version and vault state the judge read (ruling e: X's memory or shared notes turned
    // off during the pass lists nothing of them).
    const still = new Map((await candidatesOf(t, now.ownerId, now.initiatorId, { exclude, keys: [...listed.keys()].map(noteKey) })).map((n) => [noteKey(n), n]));
    for (const n of [...listed.keys()]) {
      const s = still.get(noteKey(n));
      if (s === undefined || s.version !== n.version || s.vault !== n.vault) listed.delete(n);
    }
    const rows = [...listed];
    /** Whether a `related` row of THIS revision was written (an extension's card is built from what was persisted: fix round 1, #8). */
    let offered = rows.some(([, h]) => h === "related");
    if (rows.length > 0) {
      const params = [errandId, revision, rows.map(([n]) => n.kind), rows.map(([n]) => n.id), rows.map(([n]) => n.version), rows.map(([n]) => n.vault), rows.map(([, h]) => h)];
      const insert = `insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how)
         select $1, $2, k, i, v, f, h from unnest($3::text[], $4::uuid[], $5::text[], $6::boolean[], $7::text[]) as r (k, i, v, f, h)
         on conflict (errand_id, note_kind, note_id) do nothing`;
      // An extension's: a note listed at an earlier revision keeps its row (the conflict), so only a `related` row it wrote makes a card of
      // R + 1 — never a vault card that lists nothing. (The opening's pass is the errand's first: as at milestone 1.)
      if (extension) offered = (await t.query<{ how: string }>(`${insert} returning how`, params)).rows.some((r) => r.how === "related");
      else await t.query(insert, params);
    }
    // The vault card (`vault`, keyed by the revision): A is offered the related notes; nothing waits for an answer.
    if (offered) await addDelivery(t, { errandId, ownerId: now.ownerId, agentId: now.initiatorId, kind: "vault", n: revision });
    // (The errand's row is held and was checked above, so this records; false — a later pass recorded — rolls everything back.)
    if (!(await setNotesRevision(t, errandId, revision))) throw LOST;
    if (extension) {
      // D9 (S3): the row `passed` and the initiator's `extension` owed at R + 1 in THIS commit (one statement, `passExtension`), so a crash
      // before the run is queued leaves an obligation the sweep's owed-run pass queues. The row no longer `staged`, or another revision's
      // extension owed → lost, and everything above rolled back with it. Then the run queued in S when X is free there, under the clamp.
      if (!(await passExtension(t, errandId, revision))) throw LOST;
      queued = await takeOwed(t, { agentId: now.initiatorId, conversationId: now.conversationId! }, queueClamp(E.turnsPerSide, deps.built, E.lifetimeHours));
      return true;
    }
    queued = await takeOwed(t, { agentId: now.initiatorId, conversationId: now.ownConversationId });
    return true;
  }).catch((err: unknown) => {
    if (err === LOST) return false;
    throw err;
  });
  if (!done) return "lost";
  const counts = { use: 0, typed: 0, named: 0, related: 0 };
  for (const how of listed.values()) counts[how]++;
  deps.log.info({ metric: "errand_notes", ...counts }, "an errand's notes pass finished");
  // (An extension's: always — its vault card is delivered now, whether or not X was free to take the run.)
  if (queued !== null || extension) deps.afterCommit?.(errandId, { queued });
  return "done";
}

/**
 * Milestone 2, S3 (D9; J3): the notes pass of errand `errandId`'s extension at `revision` (R + 1), from its `errand_extensions` row while it
 * is `staged`: `full` is A's typed words of the extension's instruction (its call seqs, text messages only, as `startNotesPass` reads an
 * instruction); the judge's batched state also holds the one report it answers (`report_id`: marked as the other side's words; the vault
 * note question and the tie never read it). `notesPass` with `use` ≤ `extensionUse`, every named vault note offered (J3 → `ask`), its rows
 * at R + 1 (staged: A's card lists them only once the post raises the revision, D7), and in its one commit `passed` and the owed run (D9).
 * Not staged (passed, posted, none) → `lost`, nothing done. The sweep re-runs a staged row through it (S6).
 */
export async function extensionPass(deps: NotesDeps, errandId: string, revision: number): Promise<"done" | "leased" | "lost"> {
  // Fix round 1, #7: nothing — not a statement, no judge call — until extensions are built, whoever calls it.
  if (!extensionsBuilt(deps.built)) return "lost";
  const x = await readExtension(deps.db, errandId, revision);
  if (x === null || x.state !== "staged") return "lost";
  // The report as it was DELIVERED to A (its message's text: links and calls stripped; fix round 1, #4), never the raw row.
  const { rows } = await deps.db.query<{ text: string | null; report: string | null }>(
    `select (select string_agg(coalesce(m.body ->> 'text', ''), E'\\n' order by m.seq)
               from messages m where m.conversation_id = e.own_conversation_id and m.seq = any($2::bigint[]) and m.sender_id = e.owner_id and m.kind = 'text') as text,
            (select m.body ->> 'text' from errand_deliveries d join messages m on m.id = d.message_id
              where d.errand_id = e.id and d.report_id = $3 and d.kind = 'report' order by m.seq limit 1) as report
       from errands e where e.id = $1`,
    [errandId, x.callSeqs, x.reportId],
  );
  if (!rows[0]) return "lost";
  const report = rows[0].report;
  return notesPass(deps, errandId, revision, { full: rows[0].text ?? "", ...(report !== null ? { report } : {}), extension: true });
}

/** A note's identity across its two tables. */
export const noteKey = (n: Pick<PassNote, "kind" | "id">): string => `${n.kind}:${n.id}`;

type Names = Pick<VaultInput, "recipient" | "parties" | "renamed">;

/**
 * The display names and handles of the errand's four parties, now: the recipient's side (Y, B) and all four (for the tie); and `renamed`
 * when any of their names or handles (an Agent's handle with its owner's) was given or changed after A typed the instruction (its first
 * message at the errand's revision; the errand's creation when there is none) — the names the recipient was resolved by are then not all
 * known (`errand_instructions` keeps no matched text: the lane report's need).
 */
async function namesOf(q: ErrandJudgeDeps["db"], errandId: string): Promise<Names> {
  const { rows } = await q.query<{ display_name: string; handle: string; recipient: boolean; renamed: boolean }>(
    `select p.display_name, ${handleOf("p")} as handle, p.id in (e.target_id, e.target_owner_id) as recipient,
            (p.name_changed_at > c.cut or coalesce(p.handle_changed_at > c.cut, false)
             or exists (select 1 from principals ho where ho.id = p.owner_id and p.kind = 'agent' and ho.handle_changed_at > c.cut)) as renamed
       from errands e
       cross join lateral (
         select coalesce((select min(m.created_at) from errand_instructions i
                            join messages m on m.conversation_id = i.own_conversation_id and m.seq = any(i.call_seqs)
                           where i.errand_id = e.id and i.revision = e.revision), e.created_at) as cut) c
       join principals p on p.id in (e.target_id, e.target_owner_id, e.owner_id, e.initiator_id)
      where e.id = $1`,
    [errandId],
  );
  const side = rows.filter((r) => r.recipient);
  return {
    recipient: { names: side.map((r) => r.display_name), handles: side.map((r) => r.handle) },
    parties: { names: rows.map((r) => r.display_name), handles: rows.map((r) => r.handle) },
    renamed: rows.some((r) => r.renamed),
  };
}

/** Two reads of the names together (before and after the calls): every name of either, renamed if either says so. */
function unionNames(p: Names, q: Names): Names {
  const both = (x: VaultInput["recipient"], y: VaultInput["recipient"]) => ({ names: [...new Set([...x.names, ...y.names])], handles: [...new Set([...x.handles, ...y.handles])] });
  return { recipient: both(p.recipient, q.recipient), parties: both(p.parties, q.parties), renamed: !!(p.renamed || q.renamed) };
}

/**
 * The pass for an errand's current revision, from its instruction (the `started` hook of the ask, and the sweep's, A12): the full text of
 * A's TEXT messages at that revision's instruction's call seqs (quotes included; a file's caption is not A's instruction, as the ask reads
 * it: ask.ts `typedBy`), joined by a line break. Nothing when the errand is gone.
 */
export async function startNotesPass(deps: NotesDeps, errandId: string): Promise<"done" | "leased" | "lost"> {
  const e = await readErrand(deps.db, errandId);
  if (!e) return "lost";
  // Milestone 2 (S3), once extensions are built: an extension staged at the next revision is what the ask's `started` (and the sweep, S6)
  // asks to pass. As shipped no statement is added.
  if (extensionsBuilt(deps.built) && (await readExtension(deps.db, errandId, e.revision + 1))?.state === "staged") {
    return extensionPass(deps, errandId, e.revision + 1);
  }
  const { rows } = await deps.db.query<{ text: string | null }>(
    `select string_agg(coalesce(m.body ->> 'text', ''), E'\\n' order by m.seq) as text
       from errand_instructions i
       join messages m on m.conversation_id = i.own_conversation_id and m.seq = any(i.call_seqs) and m.sender_id = $2 and m.kind = 'text'
      where i.errand_id = $1 and i.revision = $3`,
    [errandId, e.ownerId, e.revision],
  );
  return notesPass(deps, errandId, e.revision, { full: rows[0]?.text ?? "" });
}
