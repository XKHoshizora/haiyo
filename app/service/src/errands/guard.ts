import type { FastifyBaseLogger } from "fastify";
import { compared, CJK_RUN, CJK_RUN_MIN, DIGIT_RUN, DIGIT_RUN_MIN, LATIN_RUN_MIN, latinRuns, queryForm, windows } from "../agents/tools/web/text.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db.ts";
import { exactTs } from "../memory/write.ts";
import { askReveals, REVEALS_PER_CALL, type ErrandJudgeDeps } from "./judge.ts";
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
  /** A note in the vault (hearsay is not): the date and number rule reads vault notes only. */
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
 */
export async function guardItems(q: Db, errandId: string, revision?: number): Promise<GuardItem[]> {
  const { rows } = await q.query<{ kind: GuardItem["kind"]; id: string; text: string; vault: boolean; unjudged: boolean; updated_at: Date }>(
    `with e as (
       select e.id, e.owner_id, e.initiator_id, coalesce($2::int, e.revision) as revision,
              coalesce((select new_notes from accounts where principal_id = e.owner_id), 'auto') as new_notes
         from errands e where e.id = $1),
     notes as (
       select 'owner' as kind, o.id, o.text, o.vault_by, ${exactTs("o.updated_at")} as version, o.updated_at
         from owner_notes o join e on o.owner_id = e.owner_id where o.vault
       union all
       select 'self', g.id, g.text, g.vault_by, ${exactTs("g.updated_at")}, g.updated_at
         from agent_notes g join e on g.agent_id = e.initiator_id where g.vault)
     select n.kind, n.id, n.text, true as vault, (n.vault_by = 'owner' or e.new_notes <> 'auto') as unjudged, n.updated_at
       from notes n cross join e
      where not exists (
        select 1 from errand_notes en
         where en.errand_id = e.id and en.revision <= e.revision and en.note_kind = n.kind and en.note_id = n.id
           and en.note_version = n.version and en.how in ('typed', 'named', 'said'))
     union all
     select 'hearsay', h.id, h.text, false, false, h.created_at from agent_hearsay h join e on h.agent_id = e.initiator_id`,
    [errandId, revision ?? null],
  );
  return rows.map((r): GuardItem => ({ kind: r.kind, id: r.id, text: r.text, vault: r.vault, unjudged: r.unjudged, updatedAt: r.updated_at }));
}

/** The shortest number of a vault note the guard holds a text to (a date is held whatever its digits). */
const NUMBER_MIN = 4;
/** A date: year-month-day (`2026-05-02`, `2026/5/2`, `2026.5.2`, `2026年5月2日`) or month-day in words (`5月2日`, `5月2号`). */
const DATES = [/(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*[日号]?/gu, /(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/gu];

/** The dates in `text` (NFKC), each as month-day (`5-2`), and the text with them taken out. */
function datesOf(text: string): { dates: Set<string>; rest: string } {
  let rest = text.normalize("NFKC");
  const dates = new Set<string>();
  // Year-month-day first (its month and day are groups 2 and 3), then month-day (groups 1 and 2).
  rest = rest.replace(DATES[0]!, (_m, _y: string, month: string, day: string) => {
    dates.add(`${Number(month)}-${Number(day)}`);
    return " ";
  });
  rest = rest.replace(DATES[1]!, (_m, month: string, day: string) => {
    dates.add(`${Number(month)}-${Number(day)}`);
    return " ";
  });
  return { dates, rest };
}

/**
 * The verbatim guard (pure): true when `text` shares with any item a run the web query's guard refuses — 6 CJK characters in a row, 7
 * digits in a row (both in the comparison form, `compared`), 3 Latin words in a row (in `queryForm`) — or holds a date of a vault note
 * (the same month and day, in any of the written forms `DATES` reads) or a number of 4 digits or more of one (dates taken out first, so
 * that the year of a date is not a number of its own; found in the text's comparison form). No owner-typed exemption.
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
    if (!item.vault) continue;
    const { dates, rest } = datesOf(item.text);
    for (const d of dates) if (textDates.has(d)) return true;
    for (const n of rest.match(/[0-9]+/g) ?? []) if (n.length >= NUMBER_MIN && form.includes(n)) return true;
  }
  return false;
}

/**
 * The guard on `text` for errand `errandId` (its items at `revision`, the run's: `guardItems`): true is a hit. Counted `errand_guard {at}`
 * on a hit when `at` is given (`opening`: the opening's check, A7b).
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
 * are `guardItems` less, under `unjudgedVault = exclude`, the unjudged notes; ranked (`ranked`: overlap with `text`, then newest); the first
 * `min(revealsMax, 20 × revealsCalls)` asked, 20 a call (`askReveals`); the rest are not asked and are no hits (counted
 * `errand_reveals_capped`, once a check). `hit` when any item asked is revealed — an answer at `revealsAt` or more, a key not answered, a
 * failed or refused call, a null threshold — with those items (`hits`); `no_count` when a call was refused because a count was used up (a
 * hit too, told apart for A7b); `clean` otherwise, and when there is no item. Counted `errand_reveals_hit` once a check that is not clean.
 */
export async function reveals(
  deps: GuardDeps,
  errand: Pick<ErrandRow, "id" | "ownerId">,
  text: string,
  revision?: number,
): Promise<{ verdict: "clean" | "hit" | "no_count"; hits: GuardItem[] }> {
  const E = deps.config.errands;
  const all = (await guardItems(deps.db, errand.id, revision)).filter((i) => !(E.unjudgedVault === "exclude" && i.unjudged));
  if (all.length === 0) return { verdict: "clean", hits: [] };
  const cap = Math.min(E.revealsMax, REVEALS_PER_CALL * E.revealsCalls);
  if (all.length > cap) deps.log.info({ metric: "errand_reveals_capped" }, "an errand's reveals check left items unasked");
  const asked = ranked(all, text).slice(0, cap);
  const hits: GuardItem[] = [];
  let count = false;
  for (let at = 0; at < asked.length; at += REVEALS_PER_CALL) {
    const batch = asked.slice(at, at + REVEALS_PER_CALL);
    const got = await askReveals(deps, errand.ownerId, text, batch.map((item) => item.text));
    count ||= got.count;
    batch.forEach((item, i) => {
      if (got.revealed[i] !== false) hits.push(item);
    });
  }
  if (hits.length === 0) return { verdict: "clean", hits };
  deps.log.info({ metric: "errand_reveals_hit" }, "an errand's text was judged to reveal an item");
  return { verdict: count ? "no_count" : "hit", hits };
}
