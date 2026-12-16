import type { FastifyBaseLogger } from "fastify";
import type { Config } from "../config.ts";
import type { Db } from "../db.ts";
import { exactTs } from "../memory/write.ts";
import { webSourcesOf } from "../messages/lookups.ts";
import { askReveals, isCountRefusal, REVEALS_PER_CALL, reserveCalls, type ErrandJudgeDeps } from "./judge.ts";
import { ranked } from "./notes.ts";
import type { GuardText } from "./seams.ts";
import type { ErrandRow } from "./types.ts";
import { guardHit } from "../vault/verbatim.ts";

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

// The verbatim guard itself (`guardHit`, pure) lives in vault/verbatim.ts, a module with no errand in it; re-exported for its callers here.
export { guardHit } from "../vault/verbatim.ts";

/**
 * `field` with each percent-encoded character decoded on its own (`%34` → `4`, `%E7%8E%8B` → 「王」) and every `%` that encodes none
 * left as it is (`50%`, half of a character). Decoding the whole field at once fails on the first such `%`, and a check that then reads
 * only the stored form misses what a reader decodes after it (`折扣 50% · %34%30%39%36`, `…/%34%30%39%36?q=50%`).
 */
function percentDecoded(field: string): string {
  return field.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    const bytes = run.match(/%[0-9a-f]{2}/gi)!;
    let out = "";
    for (let i = 0; i < bytes.length; ) {
      // (How many bytes the character takes, read from its first one in UTF-8; a byte that starts none decodes to nothing and stays.)
      const lead = parseInt(bytes[i]!.slice(1), 16);
      const length = lead < 0xc0 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
      try {
        out += decodeURIComponent(bytes.slice(i, i + length).join(""));
        i += length;
      } catch {
        out += bytes[i];
        i += 1;
      }
    }
    return out;
  });
}

/** A page's title or address in each form a reader may meet it: as stored, and percent-decoded when that differs (an address's path). */
function pageForms(field: string): string[] {
  const decoded = percentDecoded(field);
  return decoded === field ? [field] : [field, decoded];
}

/**
 * What a line someone else reads keeps of the web pages its run was handed (`webSources`, where its text cites them `webCites`): every page
 * whose title and address — as stored and percent-decoded, each field apart so that no match straddles two — meet none of `items` under
 * the verbatim guard (`guardHit`: what the speaking side may not tell). A page that does is left out of what is stored and shown, and its
 * citation in the text draws nothing, as for a page not shown at all. It never ends anything: only an Agent's own words can (a page is
 * someone else's text, full of years and dates). With every page left out the line still says it was handed pages (`plainLinks`), so its
 * own links stay plain text. THE rule for every line shown to someone else, applied where the line is stored, under its locks
 * (agents/conversation.ts `postAsAgent`: a step, Y's answer, a friend chat's line, a visitor's reply; extension.ts `publishExtension`: an
 * extension, a supplement). Pure.
 */
export function shownFields<T extends { webSources?: unknown; webCites?: unknown }>(fields: T, items: readonly GuardItem[]): T & { plainLinks?: true } {
  const handed = webSourcesOf(fields.webSources);
  if (handed.length === 0 || items.length === 0) return fields;
  const kept = handed.filter((s) => ![...pageForms(s.title), ...pageForms(s.url)].some((f) => guardHit(f, items)));
  if (kept.length === handed.length) return fields;
  const numbers = new Set(kept.map((s) => s.n));
  const cites = Array.isArray(fields.webCites) ? (fields.webCites as Array<{ n: number }>).filter((c) => numbers.has(c.n)) : [];
  const { webSources: _sources, webCites: _cites, ...rest } = fields;
  return { ...rest, ...(kept.length > 0 ? { webSources: kept } : { plainLinks: true as const }), ...(cites.length > 0 ? { webCites: cites } : {}) } as T & { plainLinks?: true };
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
