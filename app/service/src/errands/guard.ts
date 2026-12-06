import type { FastifyBaseLogger } from "fastify";
import { compared, CJK_RUN, CJK_RUN_MIN, DIGIT_RUN, DIGIT_RUN_MIN, LATIN_RUN_MIN, latinRuns, queryForm, windows } from "../agents/tools/web/text.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db.ts";
import { exactTs } from "../memory/write.ts";
import { askReveals, isCountRefusal, REVEALS_PER_CALL, reserveCalls, type ErrandJudgeDeps } from "./judge.ts";
import { ranked } from "./notes.ts";
import type { GuardText } from "./seams.ts";
import type { ErrandRow } from "./types.ts";

/**
 * Errands (托办), lane A, A7a: the checks before anything of X's leaves (docs/design/2026-11-28-errands-plan.md, A7a; v2 §3.2; T5; R3-C1).
 *  - the verbatim guard (`guardHit`, local): the web query's runs, plus a date or a number of 4 digits or more found in a vault note;
 *  - `reveals` (the site judge): whether the text reveals any item, even in other words — FAIL CLOSED: an item asked without an answer, a
 *    failed or refused call, a null threshold are hits.
 * Their items: every UNRELEASED vault note of A's and of X's own and all of X's hearsay. Released means listed in the disclosed set at the
 * errand's revision (and still at its version there). Nothing here logs a text: counters only.
 */

export interface GuardDeps extends ErrandJudgeDeps {
  db: Db;
  config: Pick<Config, "judge" | "errands" | "siteTimezone">;
  log: Pick<FastifyBaseLogger, "info">;
}

/** One thing the opening must not reveal: an unreleased vault note of A's (`owner`) or X's (`self`), or a hearsay item of X's. */
export interface GuardItem {
  kind: "owner" | "self" | "hearsay";
  id: string;
  text: string;
  /** A note in the vault (hearsay is not). Every rule of the guard reads both alike (ruling g). */
  vault: boolean;
  /** A vault note the site judge has never read (X3): `reveals` leaves it out under `unjudgedVault = exclude`; the guard never does. */
  unjudged: boolean;
  updatedAt: Date;
}

/**
 * The items of errand `errandId`, in ONE statement (one snapshot; ruling b of fix round 2): A's and X's vault notes that are not released,
 * and every hearsay item of X's; unjudged notes included. A vault note is released only by a row of `errand_notes` at revision R or below
 * (R: `revision`, the run's own, else the errand's now, read in the same statement) that lists it `typed`, `named` or `said` AT ITS
 * VERSION NOW — `disclosedSet`'s rule for a vault note, read with the note itself. So a note edited after its release, a note listed `use`
 * and moved into the vault since, a note listed `related` or `unsaid`, and a 说 staged at `revision + 1` are unreleased, whenever the
 * change committed: the exemptions and the notes are never read in two states.
 * A missing errand THROWS (`no errand`, fix round 2 leftover a): the same statement returns one marker row for the errand it read, so
 * "no such errand" is never an empty set of items, which every check would read as clean.
 */
export async function guardItems(q: Db, errandId: string, revision?: number): Promise<GuardItem[]> {
  return (await guardState(q, errandId, revision)).items;
}

/**
 * The guard's items by their SOURCE rather than by an errand (Agent friends, step A §3.2: the guard generalised to an item source): every
 * vault note of `ownerId`, every vault note of their Agent `agentId`, and all of that Agent's hearsay — nothing released (a friend chat
 * releases nothing). One statement, one snapshot; `unjudged` as an errand's items have it (a vault note its owner placed by hand, or any
 * under a `new_notes` setting other than `auto`: `reveals` leaves it out under `unjudgedVault = exclude`; the verbatim guard never does).
 */
export async function guardItemsOf(q: Pick<Db, "query">, who: { ownerId: string; agentId: string }): Promise<GuardItem[]> {
  const { rows } = await q.query<{ kind: GuardItem["kind"]; id: string; text: string; vault: boolean; unjudged: boolean; updated_at: Date }>(
    `with setting as (select coalesce((select new_notes from accounts where principal_id = $1), 'auto') as new_notes)
     select 'owner' as kind, o.id::text, o.text, true as vault, (o.vault_by = 'owner' or (select new_notes from setting) <> 'auto') as unjudged, o.updated_at
       from owner_notes o where o.owner_id = $1 and o.vault
     union all
     select 'self', g.id::text, g.text, true, (g.vault_by = 'owner' or (select new_notes from setting) <> 'auto'), g.updated_at
       from agent_notes g where g.agent_id = $2 and g.vault
     union all
     select 'hearsay', h.id::text, h.text, false, false, h.created_at
       from agent_hearsay h where h.agent_id = $2`,
    [who.ownerId, who.agentId],
  );
  return rows.map((r) => ({ kind: r.kind, id: r.id, text: r.text, vault: r.vault, unjudged: r.unjudged === true, updatedAt: r.updated_at }));
}

/** A note the errand lists (its card's list: `use`, `typed`, `named`, `said` at revision R or below) as it is now: null version when gone. */
export interface ListedNow {
  kind: "owner" | "self";
  id: string;
  how: "use" | "typed" | "named" | "said";
  listedVersion: string;
  version: string | null;
  vault: boolean | null;
}

/** What `guardState` reads: one snapshot of everything the checks of an opening are taken against. */
export interface GuardState {
  items: Array<GuardItem & { version: string }>;
  listed: ListedNow[];
  state: string;
  revision: number;
  attempt: number;
  /**
   * The memory undos that could have put a note of the asking side back as it was (fix round 4, A1 c): the ids, in order, of the owner's
   * `memory_changes` UNDONE since the day before the errand was made that touched A's notes or X's (X's own notes or hearsay). An undo writes
   * a note's old `updated_at` back (memory/write.ts `updateNote` with `updatedAt`, `restoreNote`), so a version alone does not move forward;
   * this does: an undo adds an id (it is never taken back: the changes are kept `CHANGE_KEEP_DAYS`), and the window's start is fixed per
   * errand, so the same state reads the same ids at the acceptance and at the post.
   */
  undone: string;
  /**
   * X's memory permission now (integration part 3, item 3): `memory:shared_notes`, e.g. `true:false`. What the disclosed set supplies of the
   * listed notes depends on it (store.ts `disclosedSet`), so it is part of the recorded basis: a change between the acceptance and the post
   * → nothing posted, redrafted once.
   */
  access: string;
}

/**
 * The state every check of an opening is taken against (fix round 3, ruling 1; fix round 4, A1), read in ONE statement (one snapshot):
 *  - `items`: `guardItems`' items (each with `version`, its exact `updated_at`, or a hearsay item's `created_at`, and `unjudged`, which the
 *    account's `new_notes` setting moves);
 *  - `listed`: the notes the opening may rest on — the errand's `errand_notes` rows at R or below that travel — each with its version and
 *    vault state NOW (null when the note is gone);
 *  - the errand's `state`, `revision` (its revision now, whatever R is), and `attempt` (`opening_attempt`);
 *  - `undone`: the memory undos of the asking side since the errand's day before (above).
 * R is `revision` when given, else the errand's revision now (read in the same statement). A missing errand throws.
 */
export async function guardState(q: Pick<Db, "query">, errandId: string, revision?: number): Promise<GuardState> {
  const { rows } = await q.query<{
    kind: GuardItem["kind"] | "errand" | "listed";
    id: string;
    text: string;
    vault: boolean | null;
    unjudged: boolean;
    updated_at: Date;
    version: string | null;
    how: string | null;
    listed_version: string | null;
    state: string | null;
    revision: number | null;
    attempt: number | null;
  }>(
    `with e as (
       select e.id, e.owner_id, e.initiator_id, coalesce($2::int, e.revision) as revision, e.revision as now_revision, e.state, e.opening_attempt,
              coalesce((select new_notes from accounts where principal_id = e.owner_id), 'auto') as new_notes,
              (select coalesce(a.memory, false)::text || ':' || coalesce(a.shared_notes, false)::text from agents a where a.principal_id = e.initiator_id) as access,
              (select coalesce(string_agg(c.id::text, ',' order by c.id), '') from memory_changes c
                where c.owner_id = e.owner_id and c.status = 'undone' and c.resolved_at >= e.created_at - interval '1 day'
                  and (c.agent_id = e.initiator_id or c.ops @> '[{"kind": "owner"}]'::jsonb)) as undone
         from errands e where e.id = $1),
     notes as (
       select 'owner' as kind, o.id, o.text, o.vault_by, ${exactTs("o.updated_at")} as version, o.updated_at
         from owner_notes o join e on o.owner_id = e.owner_id where o.vault
       union all
       select 'self', g.id, g.text, g.vault_by, ${exactTs("g.updated_at")}, g.updated_at
         from agent_notes g join e on g.agent_id = e.initiator_id where g.vault)
     select n.kind, n.id::text, n.text, true as vault, (n.vault_by = 'owner' or e.new_notes <> 'auto') as unjudged, n.updated_at, n.version,
            null as how, null as listed_version, null as state, null::int as revision, null::int as attempt
       from notes n cross join e
      where not exists (
        select 1 from errand_notes en
         where en.errand_id = e.id and en.revision <= e.revision and en.note_kind = n.kind and en.note_id = n.id
           and en.note_version = n.version and en.how in ('typed', 'named', 'said'))
     union all
     select 'hearsay', h.id::text, h.text, false, false, h.created_at, ${exactTs("h.created_at")}, null, null, null, null, null
       from agent_hearsay h join e on h.agent_id = e.initiator_id
     union all
     select 'listed', en.note_kind || ':' || en.note_id, '', n.vault, false, now(), n.version, en.how, en.note_version, null, null, null
       from e join errand_notes en on en.errand_id = e.id and en.revision <= e.revision and en.how in ('use', 'typed', 'named', 'said')
       left join lateral (
         select o.vault, ${exactTs("o.updated_at")} as version from owner_notes o where en.note_kind = 'owner' and o.id = en.note_id and o.owner_id = e.owner_id
         union all
         select g.vault, ${exactTs("g.updated_at")} from agent_notes g where en.note_kind = 'self' and g.id = en.note_id and g.agent_id = e.initiator_id
       ) n on true
     union all
     -- The errand's own row; its \`text\` carries \`undone\`, its \`how\` X's memory permission (\`access\`).
     select 'errand', e.id::text, e.undone, false, false, now(), null, e.access, null, e.state, e.now_revision, e.opening_attempt from e`,
    [errandId, revision ?? null],
  );
  const head = rows.find((r) => r.kind === "errand");
  if (!head) throw new Error("errands: no errand to guard");
  const items: Array<GuardItem & { version: string }> = [];
  const listed: ListedNow[] = [];
  for (const r of rows) {
    if (r.kind === "errand") continue;
    if (r.kind === "listed") {
      const [kind, id] = r.id.split(":") as ["owner" | "self", string];
      listed.push({ kind, id, how: r.how as ListedNow["how"], listedVersion: r.listed_version!, version: r.version, vault: r.vault });
      continue;
    }
    items.push({ kind: r.kind, id: r.id, text: r.text, vault: r.vault === true, unjudged: r.unjudged, updatedAt: r.updated_at, version: r.version ?? "" });
  }
  listed.sort((x, y) => `${x.kind}:${x.id}`.localeCompare(`${y.kind}:${y.id}`));
  return { items, listed, state: head.state!, revision: head.revision!, attempt: head.attempt!, undone: head.text, access: head.how ?? "" };
}

/** The shortest number of a vault note or hearsay item the guard holds a text to (a date is held whatever its digits). */
const NUMBER_MIN = 4;

/** English month names, full or cut short (`Sept` too), each to its number. */
const MONTH_NAMES: ReadonlyArray<[RegExp, number]> = [
  [/^jan(uary)?$/, 1], [/^feb(ruary)?$/, 2], [/^mar(ch)?$/, 3], [/^apr(il)?$/, 4], [/^may$/, 5], [/^june?$/, 6], [/^july?$/, 7],
  [/^aug(ust)?$/, 8], [/^sep(t(ember)?)?$/, 9], [/^oct(ober)?$/, 10], [/^nov(ember)?$/, 11], [/^dec(ember)?$/, 12],
];
const MONTH = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const monthOf = (name: string): number => MONTH_NAMES.find(([re]) => re.test(name))![1];
const ORDINAL = "(?:st|nd|rd|th)?";

/**
 * The written forms of a date the guard reads (ruling g of fix round 2 added the English ones), in this order, each taken out once read:
 *  1. year-month-day: `2026-05-02`, `2026/5/2`, `2026.5.2`, `2026年5月2日`;
 *  2. month-day in Chinese and Japanese: `5月2日`, `5月2号`;
 *  3. English month name, then day: `May 2`, `May 2nd`, `Sept. 30`, `May 2, 2026`;
 *  4. day, then English month name: `2 May`, `2nd May`, `the 2nd of May`;
 *  5. slash dates without a year first, or with a year last: `5/2`, `5/2/2026`, `5/2/26` — read BOTH ways (5-2 and 2-5), as the order of
 *     month and day is the writer's habit.
 * Each date is kept as month-day (`5-2`): another year, or another form, of the same day is the same date (the stricter reading).
 * Every number of a date is a COMPLETE digit token (fix round 2 leftover d): no digit right before or after it, so a year never takes the
 * first four digits of a longer number (`May 2 884212` is the date May 2 and the number 884212) and no date is read inside a number.
 * A slash pair with no year is a FRACTION, not a date, when it is the fraction of a mixed number (`1 1/2`) or an amount followed by its
 * unit (`1/2 cup`, `1/2 of`, `1/2 杯`: `FRACTION_UNIT`); a bare `1/2` is still read both ways (the stricter reading).
 */
type DateRead = (m: RegExpExecArray, before: string, after: string) => Array<[number, number]>;
const DATE_FORMS: ReadonlyArray<{ re: RegExp; read: DateRead }> = [
  { re: /(?<!\d)(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})(?!\d)\s*[日号]?/gu, read: (m) => [[Number(m[2]), Number(m[3])]] },
  { re: /(?<!\d)(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/gu, read: (m) => [[Number(m[1]), Number(m[2])]] },
  {
    re: new RegExp(`(?<![\\p{L}])${MONTH}\\.?\\s+(\\d{1,2})${ORDINAL}(?![\\p{L}\\d])(?:,?\\s*\\d{4}(?!\\d))?`, "gu"),
    read: (m) => [[monthOf(m[1]!), Number(m[2])]],
  },
  {
    re: new RegExp(`(?<![\\p{L}\\d])(\\d{1,2})${ORDINAL}\\s+(?:of\\s+)?${MONTH}(?![\\p{L}])`, "gu"),
    read: (m) => [[monthOf(m[2]!), Number(m[1])]],
  },
  {
    re: /(?<![\d/])(\d{1,2})\/(\d{1,2})(\/(?:\d{4}|\d{2}))?(?![\d/])/gu,
    read: (m, before, after) =>
      m[3] === undefined && (MIXED_NUMBER.test(before) || FRACTION_UNIT.test(after))
        ? []
        : [
            [Number(m[1]), Number(m[2])],
            [Number(m[2]), Number(m[1])],
          ],
  },
];
/** A whole number and a space right before a slash pair: a mixed number's fraction (`1 1/2`). */
const MIXED_NUMBER = /\d\s+$/u;
/** A unit (or `of`) right after a slash pair: an amount (`1/2 cup`, `3/4 inch`, `1/2 of it`, `1/2杯`). */
const FRACTION_UNIT =
  /^\s*(?:(?:cups?|tsp|tbsp|teaspoons?|tablespoons?|oz|ounces?|lbs?|pounds?|kg|g|grams?|ml|lit(?:er|re)s?|inch(?:es)?|feet|ft|miles?|km|cm|mm|hours?|hrs?|minutes?|mins?|of)(?![\p{L}\d])|[杯勺匙碗片块份个斤克升]|小时|公斤|毫升|分钟|公里|カップ|個|時間)/u;

/** The dates in `text` (NFKC, lower case), each as month-day (`5-2`), and the text with them taken out. */
function datesOf(text: string): { dates: Set<string>; rest: string } {
  let rest = text.normalize("NFKC").toLowerCase();
  const dates = new Set<string>();
  for (const form of DATE_FORMS) {
    rest = rest.replace(form.re, (...args: unknown[]) => {
      // (match, …groups, offset, whole string): the context a slash pair is read in.
      const whole = args.at(-1) as string;
      const offset = args.at(-2) as number;
      const m = args.slice(0, -2) as unknown as RegExpExecArray;
      const before = whole.slice(0, offset);
      const after = whole.slice(offset + (m[0] as string).length);
      for (const [month, day] of form.read(m, before, after)) if (month >= 1 && month <= 12 && day >= 1 && day <= 31) dates.add(`${month}-${day}`);
      return " ";
    });
  }
  return { dates, rest };
}

/**
 * The verbatim guard (pure): true when `text` shares with any item a run the web query's guard refuses — 6 CJK characters in a row, 7
 * digits in a row (both in the comparison form, `compared`), 3 Latin words in a row (in `queryForm`) — or holds a date of an item (the
 * same month and day, in any of the written forms `DATE_FORMS` reads) or a number of 4 digits or more of one (dates taken out first, so
 * that the year of a date is not a number of its own; found in the text's comparison form). Vault notes and hearsay alike (ruling g).
 * No owner-typed exemption.
 */
export function guardHit(text: string, items: ReadonlyArray<Pick<GuardItem, "text" | "vault">>): boolean {
  const form = compared(text);
  const runs = [...windows(form, CJK_RUN, CJK_RUN_MIN), ...windows(form, DIGIT_RUN, DIGIT_RUN_MIN)];
  const latin = latinRuns(queryForm(text), LATIN_RUN_MIN);
  const textDates = datesOf(text).dates;
  for (const item of items) {
    const itemForm = compared(item.text);
    if (runs.some((w) => itemForm.includes(w))) return true;
    if (latin.length > 0) {
      const itemLatin = new Set(latinRuns(queryForm(item.text), LATIN_RUN_MIN));
      if (latin.some((r) => itemLatin.has(r))) return true;
    }
    const { dates, rest } = datesOf(item.text);
    for (const d of dates) if (textDates.has(d)) return true;
    for (const n of rest.match(/[0-9]+/g) ?? []) if (n.length >= NUMBER_MIN && form.includes(n)) return true;
  }
  return false;
}

/**
 * The guard on `text` for errand `errandId` (its items at `revision`, the run's: `guardItems`): true is a hit. Counted `errand_guard {at}`
 * on a hit when `at` is given (`opening`: the opening's check, A7b). A missing errand throws (`guardItems`): nothing is ever posted on a
 * check that read no errand — so do the seam (`createGuardText`) and `reveals`.
 */
export async function guardErrand(
  deps: Pick<GuardDeps, "db" | "log">,
  errandId: string,
  text: string,
  at: "opening" | null,
  revision?: number,
): Promise<boolean> {
  const hit = guardHit(text, await guardItems(deps.db, errandId, revision));
  if (hit && at !== null) deps.log.info({ metric: "errand_guard", at }, "an errand's text met the verbatim guard");
  return hit;
}

/**
 * The `GuardText` seam: X's later posts (a step, an extension) held to the guard alone; true is a hit (refused → no post). The seam carries
 * no run, so the items are those at the errand's revision now (`disclosedSet`'s default: nothing staged above it is released).
 */
export function createGuardText(deps: Pick<GuardDeps, "db" | "log">): GuardText {
  return (errandId, cleanedText) => guardErrand(deps, errandId, cleanedText, null);
}

/**
 * `reveals` (v2 §3.2; R3-C1): whether `text` reveals any item of errand `errand` to the site judge, on `errand.ownerId`'s count. The items
 * are `o.items` (the guard's snapshot) or else `guardItems`, less, under `unjudgedVault = exclude`, the unjudged notes; ranked (`ranked`: overlap with `text`, then newest); the first
 * `min(revealsMax, 20 × revealsCalls)` asked, 20 a call (`askReveals`), each call's count reserved before its items are read again and
 * sent (fix round 2 leftover c); the rest are not asked and are no hits (counted
 * `errand_reveals_capped`, once a check). `hit` when any item asked is revealed — an answer at `revealsAt` or more, a key not answered, a
 * failed or refused call, a null threshold — with those items (`hits`); `no_count` when a call was refused because a count was used up (a
 * hit too, told apart for A7b); `clean` otherwise, and when there is no item. Counted `errand_reveals_hit` once a check that is not clean.
 */
export async function reveals(
  deps: GuardDeps,
  errand: Pick<ErrandRow, "id" | "ownerId">,
  text: string,
  revision?: number,
  o: { items?: readonly GuardItem[] } = {},
): Promise<{ verdict: "clean" | "hit" | "no_count"; hits: GuardItem[] }> {
  const E = deps.config.errands;
  const eligible = (i: GuardItem): boolean => !(E.unjudgedVault === "exclude" && i.unjudged);
  // `items`: the snapshot the guard was run on (acceptOpening, fix round 3 ruling 1), so both checks start from ONE state.
  const all = (o.items ?? (await guardItems(deps.db, errand.id, revision))).filter(eligible);
  if (all.length === 0) return { verdict: "clean", hits: [] };
  const cap = Math.min(E.revealsMax, REVEALS_PER_CALL * E.revealsCalls);
  if (all.length > cap) deps.log.info({ metric: "errand_reveals_capped" }, "an errand's reveals check left items unasked");
  const asked = ranked(all, text).slice(0, cap);
  const hits: GuardItem[] = [];
  let count = false;
  const itemKey = (i: GuardItem): string => `${i.kind}:${i.id}`;
  for (let at = 0; at < asked.length; at += REVEALS_PER_CALL) {
    const batch = asked.slice(at, at + REVEALS_PER_CALL);
    // A null threshold: every item a hit, nothing sent, nothing counted.
    if (E.revealsAt === null) {
      hits.push(...batch);
      continue;
    }
    // The count reserved FIRST; a refusal makes the whole batch hits (fail closed; `no_count` when a count was used up).
    const refusal = await reserveCalls(deps, errand.ownerId, 1, "reveals");
    if (refusal !== null) {
      hits.push(...batch);
      count ||= isCountRefusal(refusal);
      continue;
    }
    // Then the items read again, just before the send (fix round 2 leftover c): under `exclude` an item placed in the vault by hand while
    // the batch waited for its count is not sent (the guard still holds it); an item released or gone since is not asked; an edited one
    // is asked as it is now.
    const now = new Map((await guardItems(deps.db, errand.id, revision)).filter(eligible).map((i) => [itemKey(i), i]));
    const send = batch.flatMap((i) => now.get(itemKey(i)) ?? []);
    if (send.length === 0) continue;
    const got = await askReveals(deps, errand.ownerId, text, send.map((item) => item.text), { reserved: true });
    count ||= got.count;
    send.forEach((item, i) => {
      if (got.revealed[i] !== false) hits.push(item);
    });
  }
  if (hits.length === 0) return { verdict: "clean", hits };
  deps.log.info({ metric: "errand_reveals_hit" }, "an errand's text was judged to reveal an item");
  return { verdict: count ? "no_count" : "hit", hits };
}
