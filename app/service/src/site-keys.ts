import { SERVICE_SECRET_VARIABLES, type Config } from "./config.ts";
import type { Queryable } from "./db.ts";
import { editOf } from "./images/settings.ts";
import { openSiteKey, sealSiteKey } from "./providers/crypto.ts";

/**
 * The site's keys for outside services (docs/design/2026-12-09-admin-external-services.md, with its revision 2): the chat models'
 * gateway, the judgement model, the picture engines, web search. ONE lookup, `siteKey(name)`, for every place that needs such a key:
 * the value the owner put in the back office (table `site_secrets`, migration 122) when there is one, else the deployment variable of
 * that name — so a key set the old way keeps working, and an empty table changes nothing. `name` is what the configuration already
 * calls the key (`apiKeyEnv`).
 *
 * What it refuses, whichever source would answer (revision 2 §4): one of the service's own secrets (`SERVICE_SECRET_VARIABLES`: its
 * value would be sent to a vendor as a key) and a name the running configuration does not use — both read as "no key".
 *
 * What is held in the process: the table's rows as they are stored — SEALED, never a key in plaintext; a key is opened when it is asked
 * for and handed to its one call. The hold is replaced when a command writes (`stored`, `cleared`: the service is one replica, so a
 * change is live for the next call) and read again in the background once it is `HOLD_MS` old (a row changed from outside — a restore, a
 * Down — is noticed within that time). So a lookup never waits on the database: it runs inside replies' transactions, where taking a
 * second connection could stall the pool. A row that cannot be opened (the sealing secret changed, or the value was moved from another
 * row) reads as "no key" until it is replaced or cleared: nothing throws, and the deployment variable is NOT used in its place.
 *
 * Nothing here logs a key, a sealed value or a name beside a value.
 */

/** What an outside key is for; the page words each (聊天模型, 判断模型, 画图, 照图改图, 联网搜索). */
export const SITE_KEY_PURPOSES = ["chat_models", "judge", "image", "image_edit", "web_search"] as const;
export type SiteKeyPurpose = (typeof SITE_KEY_PURPOSES)[number];

/** One use the configuration makes of an outside key: what for, and under which name. */
export interface SiteKeyUse {
  purpose: SiteKeyPurpose;
  name: string;
}

/** The longest name a key may have: an audit row's token, and the table's check (migration 122). */
export const SITE_KEY_NAME_MAX = 64;
/** A key shows its last four characters only when it has at least this many (revision 2 §5: four of a short key say too much of it). */
export const LAST4_MIN_LENGTH = 12;
/** How old the hold may grow before a lookup has it read again, in the background. */
export const HOLD_MS = 30_000;

/** Whether `name` is one of the service's own secrets (compared ignoring case, as Windows reads variable names): never an outside key. */
export const isServiceSecret = (name: string): boolean => (SERVICE_SECRET_VARIABLES as readonly string[]).includes(name.toUpperCase());

type KeyConfig = Pick<Config, "siteModels" | "judge" | "images" | "tools">;

/**
 * Every outside key the configuration names, in the page's order, each (purpose, name) once: the site models' (one row per variable,
 * however many models share it), the judgement model's channels', the picture engine's and the engine's that takes pictures (once
 * each is named), and the web search's while it is switched on (its name is fixed by its engine, so it always has one).
 */
export function siteKeyUses(config: KeyConfig): SiteKeyUse[] {
  const uses: SiteKeyUse[] = [];
  const add = (purpose: SiteKeyPurpose, name: string | null | undefined): void => {
    if (name == null || uses.some((u) => u.purpose === purpose && u.name === name)) return;
    uses.push({ purpose, name });
  };
  for (const m of config.siteModels) add("chat_models", m.apiKeyEnv);
  for (const channel of config.judge?.channels ?? []) add("judge", channel.apiKeyEnv);
  add("image", config.images.model.apiKeyEnv);
  add("image_edit", editOf(config.images)?.apiKeyEnv);
  if (config.tools.web.enabled) add("web_search", config.tools.web.apiKeyEnv);
  return uses;
}

/** Where a name's key comes from now: the back office's table, the deployment variable, nowhere, or a stored value that cannot be opened. */
export type SiteKeySource = "table" | "variable" | "none" | "unreadable";

/** What the page is told of a key: never the key. `last4` and `updatedAt` are the table's (a deployment variable shows neither). */
export interface SiteKeyState {
  source: SiteKeySource;
  last4: string | null;
  updatedAt: string | null;
}

/** A row of `site_secrets` as it is held. */
export interface SiteSecretRow {
  name: string;
  sealed: Buffer;
  last4: string | null;
  updatedAt: Date;
}

export interface SiteKeys {
  /** The key stored or set under `name` (see the head); null when there is none, or `name` is refused. */
  siteKey(name: string): string | null;
  /** What the page shows of `name` (a refused name: `none`). */
  siteKeyState(name: string): SiteKeyState;
  /** The outside keys the running configuration names (`siteKeyUses`). */
  uses(): readonly SiteKeyUse[];
  /** Whether `name` may be looked up and stored: one the configuration names, and none of the service's own secrets. */
  allowed(name: string): boolean;
  /** Whether the deployment variable of an allowed `name` holds a key: what answers once a stored one is cleared. */
  variableSet(name: string): boolean;
  /** Reads the table again now (start-up, the page's read, a test after its clean-up). A table that is not there yet reads as empty. */
  reload(): Promise<void>;
  /** A committed `secret.set`: the row as written. Live for the next lookup. */
  stored(row: SiteSecretRow): void;
  /** A committed `secret.clear`: the deployment variable answers again. */
  cleared(name: string): void;
  /** After `stored` or `cleared`: the hold made to agree with the table as it is now (see `createSiteKeys`). */
  settle(): Promise<void>;
}

/** A variable's value as a key: null when it is unset or empty. */
const variableOf = (env: Record<string, string | undefined>, name: string): string | null => {
  // (White space alone is no key: the engines trim what they are given and would refuse the call, so nothing is offered for it either.)
  const v = env[name];
  return v === undefined || v.trim() === "" ? null : v;
};

/**
 * The lookup where there is no table to read (a function driven alone with a bare configuration, as tests drive `resolveModel`): the
 * deployment variable of that name, with the same refusal of the service's own secrets. The caller took `name` from its configuration.
 */
export function variableSiteKey(name: string, env: Record<string, string | undefined> = process.env): string | null {
  return isServiceSecret(name) ? null : variableOf(env, name);
}

/**
 * The lookup carried on the running configuration (`config.siteKeys`, set by app.ts as the external seam is): every reader of an outside
 * key takes it from the configuration it already has, so no call site needs another parameter.
 */
export interface WithSiteKeys {
  siteKeys?: Pick<SiteKeys, "siteKey">;
}

/** THE lookup for a reader that has a configuration: the app's (`config.siteKeys`), else the deployment variable (`variableSiteKey`). */
export function siteKey(config: WithSiteKeys, name: string): string | null {
  return config.siteKeys ? config.siteKeys.siteKey(name) : variableSiteKey(name);
}

/**
 * What an engine built once at start is given for its key (web search, the picture engines): where to read it at EACH call (revision 2
 * §3: none keeps the key it was built with), or — a test's engine, a script's — the key itself.
 */
export type KeySource = string | (() => string | null);

/** The key of `source` now, without the white space around it; null when there is none. */
export function keyNow(source: KeySource): string | null {
  const key = (typeof source === "function" ? source() : source)?.trim() ?? "";
  return key === "" ? null : key;
}

/** The last four characters to keep for the page, or null for a key too short to show any of. */
export const last4Of = (key: string): string | null => (key.length >= LAST4_MIN_LENGTH ? key.slice(-4) : null);

export interface SiteKeysDeps {
  db: Queryable;
  config: KeyConfig & Pick<Config, "providerKeySecret">;
  /** The deployment variables (default the process's). */
  env?: Record<string, string | undefined>;
  log?: { warn(details: Record<string, unknown>, msg: string): void };
  now?: () => number;
}

/** The site's key lookup for one running app. Holds nothing until `reload()` has read the table once (app.ts awaits it at start). */
export function createSiteKeys(deps: SiteKeysDeps): SiteKeys {
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const uses = siteKeyUses(deps.config);
  const names = new Set(uses.map((u) => u.name).filter((n) => !isServiceSecret(n) && n.length <= SITE_KEY_NAME_MAX));
  let held = new Map<string, SiteSecretRow>();
  let heldAt = 0;
  // Counts the writes applied to the hold: a background read that began before one must not put the older rows back over it.
  let writes = 0;
  let reading: Promise<void> | null = null;

  const read = async (): Promise<void> => {
    const began = writes;
    let rows: SiteSecretRow[];
    try {
      rows = (await deps.db.query<{ name: string; sealed: Buffer; last4: string | null; updated_at: Date }>("select name, sealed, last4, updated_at from site_secrets")).rows.map((r) => ({
        name: r.name,
        sealed: r.sealed,
        last4: r.last4,
        updatedAt: r.updated_at,
      }));
    } catch (err) {
      // undefined_table: a schema from before migration 122 (a test of an older migration starts current code on it; a Down while the
      // service runs): no stored key, every name is its deployment variable — as before the table.
      if ((err as { code?: string }).code !== "42P01") throw err;
      rows = [];
    }
    if (began !== writes) return; // (A write came meanwhile: the hold is newer than what was read. The next lookup reads again.)
    held = new Map(rows.map((r) => [r.name, r]));
    heldAt = now();
  };
  const reload = (): Promise<void> => (reading ??= read().finally(() => (reading = null)));
  /** An old hold is read again without making its lookup wait; a failed read keeps the rows held and is tried again by a later lookup. */
  const refreshIfOld = (): void => {
    if (now() - heldAt < HOLD_MS || reading !== null) return;
    heldAt = now();
    void reload().catch((err: unknown) => deps.log?.warn({ metric: "site_keys_read_failed", code: (err as { code?: string }).code ?? null }, "site keys: the stored keys could not be read again; the ones held stay in use"));
  };
  /** The stored key of a held row, or null when it cannot be opened. */
  const opened = (row: SiteSecretRow): string | null => {
    try {
      return openSiteKey(row.sealed, deps.config.providerKeySecret, row.name);
    } catch {
      return null;
    }
  };

  return {
    siteKey(name) {
      if (!names.has(name)) return null;
      refreshIfOld();
      const row = held.get(name);
      return row ? opened(row) : variableOf(env, name);
    },
    siteKeyState(name) {
      if (!names.has(name)) return { source: "none", last4: null, updatedAt: null };
      const row = held.get(name);
      if (!row) return { source: variableOf(env, name) === null ? "none" : "variable", last4: null, updatedAt: null };
      const updatedAt = row.updatedAt.toISOString();
      return opened(row) === null ? { source: "unreadable", last4: null, updatedAt } : { source: "table", last4: row.last4, updatedAt };
    },
    uses: () => uses,
    allowed: (name) => names.has(name),
    variableSet: (name) => names.has(name) && variableOf(env, name) !== null,
    reload,
    // What a committed write awaits before its command answers: any read already on its way is let finish (it may have begun before the
    // write and is then thrown away), and the table is read once more — so two writes of one name whose after-commit work ran in the
    // other order than their commits both end at what the table holds, and the next call has the key that was committed last.
    async settle() {
      await reading?.catch(() => {});
      await reload();
    },
    // (After either, the hold counts as old: the next lookup has the table read again, so two writes of one name whose after-commit
    // work ran in the other order than their commits still end at what the table holds.)
    stored(row) {
      writes += 1;
      held.set(row.name, row);
      heldAt = 0;
    },
    cleared(name) {
      writes += 1;
      held.delete(name);
      heldAt = 0;
    },
  };
}

/**
 * Writes the key `value` under `name` on `t` (the command's transaction) and returns the row as stored: sealed for that name, with its
 * last four characters when it is long enough to show any, and the audit row that wrote it. The caller checked the name.
 */
export async function storeSiteKey(t: Queryable, secret: string, o: { name: string; value: string; auditId: string }): Promise<SiteSecretRow> {
  const sealed = sealSiteKey(o.value, secret, o.name);
  const last4 = last4Of(o.value);
  let updatedAt: Date;
  try {
    const { rows } = await t.query<{ updated_at: Date }>(
      `insert into site_secrets (name, sealed, last4, updated_at, audit_id) values ($1, $2, $3, now(), $4)
       on conflict (name) do update set sealed = excluded.sealed, last4 = excluded.last4, updated_at = excluded.updated_at, audit_id = excluded.audit_id
       returning updated_at`,
      [o.name, sealed, last4, o.auditId],
    );
    updatedAt = rows[0]!.updated_at;
  } catch (err) {
    // The database's own error may quote the row it refused (its sealed value, its last four characters) and is logged whole by
    // whoever catches it: only its code goes on.
    throw new Error(`the site key could not be stored (database error ${(err as { code?: string }).code ?? "unknown"})`);
  }
  return { name: o.name, sealed, last4, updatedAt };
}

/** Removes the stored key of `name` on `t`; whether there was one. */
export async function clearSiteKey(t: Queryable, name: string): Promise<boolean> {
  return ((await t.query("delete from site_secrets where name = $1", [name])).rowCount ?? 0) > 0;
}
