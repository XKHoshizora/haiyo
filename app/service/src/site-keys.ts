import { SERVICE_SECRET_VARIABLES, type Config } from "./config.ts";
import type { Queryable } from "./db.ts";
import { editOf } from "./images/settings.ts";
import { openSiteKey, sealSiteKey } from "./providers/crypto.ts";
import { deploymentPushValue, PUSH_KEY_VARIABLE, PUSH_SLOT } from "./push/credential.ts";
import { chatModelSlot, isConnectionSlot, judgeSlots } from "./site-key-slots.ts";

export { chatModelSlot, connectionSlot, isConnectionSlot, isSiteKeySlot, judgeSlots, siteModelSlot, SITE_KEY_SLOT_MAX } from "./site-key-slots.ts";

/**
 * The site's keys for outside services (docs/design/2026-12-09-admin-external-services.md, with its revisions 2 to 5): the chat models'
 * gateway, the judgement model, the picture engines, web search, the mail service, push.
 *
 * A key belongs to a USE — a SLOT (revision 3) —, not to a variable's name: each chat-model key the configuration names
 * (`chat_models:<its variable>`, one per distinct variable), each of the judgement model's channels (`judge:<its host>`), `image`,
 * `image_edit`, `web_search`, `mail`, `push`. A slot's id is stable — it does not depend on where the use stands in the configuration
 * (src/site-key-slots.ts). ONE lookup, `siteKey(config, slot)`, for every place that needs such a key: the value
 * the owner put in the back office for THAT use (table `site_secrets`, migration 122; its `name` holds the slot) when there is one, else
 * the deployment variable the configuration names for it (`apiKeyEnv`) — so a key set the old way keeps working, an empty table changes
 * nothing, and uses that read one variable share it only until one of them is given a key of its own.
 *
 * What it refuses, whichever source would answer (revision 2 §4): a slot the running configuration does not have reads as "no key",
 * and a variable that is one of the service's own secrets (`SERVICE_SECRET_VARIABLES`: its value would be sent to a vendor as a key)
 * is never read for a use whose variable the configuration names. The mail's is the one use whose variable the code fixes
 * (`MAIL_KEY_VARIABLE`, itself one of those secrets so that no other use may name it): it is read for the mail alone (`useVariableKey`).
 * Push's is a PAIR (revision 5): the value of slot `push` is the JSON `{"keyId","p8"}` (src/push/credential.ts), and what answers for it
 * from the deployment is the pair start-up checked (`APNS_KEY_ID` with `APNS_KEY_P8`, config.ts `AppleConfig.push`), never one alone.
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

/** What an outside key is for; the page words each (聊天模型, 判断模型, 画图, 照图改图, 联网搜索, 发邮件, 手机推送). */
export const SITE_KEY_PURPOSES = ["chat_models", "judge", "image", "image_edit", "web_search", "mail", "push"] as const;
export type SiteKeyPurpose = (typeof SITE_KEY_PURPOSES)[number];

/**
 * One use the configuration makes of an outside key: its slot (what a stored key is kept under: a stable id), what it is for, which of
 * that purpose's it is by its place in the configuration (from 1; 1 for the purposes that have one — for the page's labels only: the
 * slot does not follow it), and the deployment variable it falls back to.
 */
export interface SiteKeyUse {
  slot: string;
  purpose: SiteKeyPurpose;
  ordinal: number;
  variable: string;
}

/** A key shows its last four characters only when it has at least this many (revision 2 §5: four of a short key say too much of it). */
export const LAST4_MIN_LENGTH = 12;
/** How old the hold may grow before a lookup has it read again, in the background. */
export const HOLD_MS = 30_000;

/** Whether `name` is one of the service's own secrets (compared ignoring case, as Windows reads variable names): never an outside key. */
export const isServiceSecret = (name: string): boolean => (SERVICE_SECRET_VARIABLES as readonly string[]).includes(name.toUpperCase());

/**
 * The deployment variable of the mail's key (Resend's; config.ts reads `MAIL_MODE`, `MAIL_FROM`, `MAIL_REPLY_TO` beside it). Fixed by
 * the code, not named by the configuration — and one of the service's own secrets, so that no site model, channel or engine may name
 * it and have its value sent to their vendor.
 */
export const MAIL_KEY_VARIABLE = "RESEND_API_KEY";

type KeyConfig = Pick<Config, "siteModels" | "judge" | "images" | "tools" | "mailMode" | "apple">;

/**
 * Every use the configuration makes of an outside key, in the page's order: the site models' (one per distinct variable, however many
 * models share it), the judgement model's channels (each its own, even when two name one variable), the picture engine's and the
 * engine's that takes pictures (once each names a variable), the web search's while it is switched on (its variable is fixed by
 * its engine, so it always has one), the mail's while mail is delivered (`MAIL_MODE=resend`; its variable is `MAIL_KEY_VARIABLE`), and
 * push's while the iOS app's Team ID and bundle id are set (`AppleConfig.app`; its variable is `PUSH_KEY_VARIABLE` — also when the
 * deployment carries no key at all, so that a site's first pair can be entered on the page). Of a configuration given in part (a function driven alone, with the fields it reads), the uses of
 * the parts it has.
 */
export function siteKeyUses(config: Partial<KeyConfig>): SiteKeyUse[] {
  const uses: SiteKeyUse[] = [];
  const one = (purpose: "image" | "image_edit" | "web_search" | "mail" | "push", variable: string | null | undefined): void => {
    if (variable != null) uses.push({ slot: purpose, purpose, ordinal: 1, variable });
  };
  // (A model of a vendor connected on 供应商 has no variable: its key is its connection's, `connection:<id>`, no use of this list.)
  const variables = (config.siteModels ?? []).flatMap((m) => (m.apiKeyEnv === undefined ? [] : [m.apiKeyEnv]));
  for (const [i, variable] of [...new Set(variables)].entries()) {
    uses.push({ slot: chatModelSlot(variable), purpose: "chat_models", ordinal: i + 1, variable });
  }
  const channels = config.judge?.channels ?? [];
  const slots = judgeSlots(channels);
  for (const [i, channel] of channels.entries()) uses.push({ slot: slots[i]!, purpose: "judge", ordinal: i + 1, variable: channel.apiKeyEnv });
  // A configured endpoint can stay in place while drawing is switched off. As for web search, offer only a
  // use the site has switched on. This leaves its stored row alone for a restart with the use enabled again.
  if (config.images?.enabled) {
    one("image", config.images.model.apiKeyEnv);
    one("image_edit", editOf(config.images)?.apiKeyEnv);
  }
  const web = config.tools?.web as Config["tools"]["web"] | undefined; // (A test's configuration may carry `tools` without its web part.)
  if (web?.enabled) one("web_search", web.apiKeyEnv);
  if (config.mailMode === "resend") one("mail", MAIL_KEY_VARIABLE);
  if (config.apple?.app) one(PUSH_SLOT, PUSH_KEY_VARIABLE);
  return uses;
}

/** Where a slot's key comes from now: the back office's table, the deployment variable, nowhere, or a stored value that cannot be opened. */
export type SiteKeySource = "table" | "variable" | "none" | "unreadable";

/** What the page is told of a key: never the key. `last4` and `updatedAt` are the table's (a deployment variable shows neither). */
export interface SiteKeyState {
  source: SiteKeySource;
  last4: string | null;
  updatedAt: string | null;
}

/** A row of `site_secrets` as it is held: `name` is the slot. */
export interface SiteSecretRow {
  name: string;
  sealed: Buffer;
  last4: string | null;
  updatedAt: Date;
}

export interface SiteKeys {
  /** The key of the use `slot` (see the head); null when there is none, or the configuration has no such slot. */
  siteKey(slot: string): string | null;
  /** What the page shows of `slot` (one the configuration does not have: `none`). */
  siteKeyState(slot: string): SiteKeyState;
  /** The uses the running configuration makes of outside keys (`siteKeyUses`). */
  uses(): readonly SiteKeyUse[];
  /** Whether `slot` may be looked up and stored: one the running configuration has. */
  allowed(slot: string): boolean;
  /** Whether the deployment variable of `slot` holds a key: what answers once a stored one is cleared. */
  variableSet(slot: string): boolean;
  /**
   * The OTHER slots whose key comes, now, from the same deployment variable as `slot`'s — while `slot`'s own comes from it (source
   * `variable`); empty otherwise. An explanation for the page, not a coupling: a key stored on one of them ends the sharing for it.
   */
  sharedWith(slot: string): string[];
  /** Reads the table again now (start-up, the page's read, a test after its clean-up). A table that is not there yet reads as empty. */
  reload(): Promise<void>;
  /** A committed `secret.set`: the row as written. Live for the next lookup. */
  stored(row: SiteSecretRow): void;
  /** A committed `secret.clear`: the deployment variable answers again. */
  cleared(slot: string): void;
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
 * A deployment variable as an outside key: null when it is unset or blank, and ALWAYS for one of the service's own secrets. The caller
 * took `name` from its configuration.
 */
export function variableSiteKey(name: string, env: Record<string, string | undefined> = process.env): string | null {
  return isServiceSecret(name) ? null : variableOf(env, name);
}

/**
 * The deployment variable of `use` as its key: the mail's own (`MAIL_KEY_VARIABLE`) for the mail — its value goes to the one service it
 * is for —; for push, the deployment's pair as start-up checked it (`apple`: `AppleConfig.push`, as slot `push`'s value), never its
 * variables read apart; else the variable the configuration names, never one of the service's own secrets (`variableSiteKey`).
 */
export function useVariableKey(use: Pick<SiteKeyUse, "purpose" | "variable">, env: Record<string, string | undefined> = process.env, apple?: Pick<Config["apple"], "push">): string | null {
  if (use.purpose === "push") return use.variable === PUSH_KEY_VARIABLE ? deploymentPushValue(apple?.push) : null;
  return use.purpose === "mail" && use.variable === MAIL_KEY_VARIABLE ? variableOf(env, use.variable) : variableSiteKey(use.variable, env);
}

/**
 * The lookup carried on the running configuration (`config.siteKeys`, set by app.ts as the external seam is): every reader of an outside
 * key takes it from the configuration it already has, so no call site needs another parameter.
 */
export interface WithSiteKeys {
  siteKeys?: Pick<SiteKeys, "siteKey">;
}

/**
 * THE lookup for a reader that has a configuration: the app's (`config.siteKeys`: the slot's stored key, else its variable). Where
 * there is no table to read (a function driven alone with a bare configuration, as tests drive `resolveModel`), the deployment variable
 * that configuration names for the slot — null for a slot it does not have.
 */
export function siteKey(config: WithSiteKeys & Partial<KeyConfig>, slot: string): string | null {
  if (config.siteKeys) return config.siteKeys.siteKey(slot);
  // (Only the part of the configuration the slot is of is looked at: such a configuration may be a few fields, or hold some in part.)
  const part: Partial<KeyConfig> = slot.startsWith("chat_models:") ? { siteModels: config.siteModels } : slot.startsWith("judge:") ? { judge: config.judge } : config;
  const use = siteKeyUses(part).find((u) => u.slot === slot);
  return use ? useVariableKey(use, process.env, config.apple) : null;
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
  const bySlot = new Map(uses.map((u) => [u.slot, u]));
  /** The key in the deployment variable of a use (never one of the service's own secrets, but the mail's own for the mail; push's pair). */
  const fromVariable = (use: SiteKeyUse): string | null => useVariableKey(use, env, deps.config.apple);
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

  /**
   * Whether `slot` is read from the table alone when the deployment's configuration makes no use of it: a connection's
   * (src/site-config.ts), and that of a route moved into the back office — a model of the list running now (`config.siteModels`, as
   * src/site-config.ts published it) still names it — whose key the table holds: its deployment entry may be gone (搬进后台 copied the
   * key here). A row of any other slot is never read.
   */
  const tableOnly = (slot: string): boolean =>
    isConnectionSlot(slot) || (slot.startsWith("chat_models:") && held.has(slot) && deps.config.siteModels.some((m) => m.apiKeyEnv !== undefined && chatModelSlot(m.apiKeyEnv) === slot));
  const stateOf = (slot: string): SiteKeyState => {
    const use = bySlot.get(slot);
    if (!use && !tableOnly(slot)) return { source: "none", last4: null, updatedAt: null };
    const row = held.get(slot);
    if (!row) return { source: use && fromVariable(use) !== null ? "variable" : "none", last4: null, updatedAt: null };
    const updatedAt = row.updatedAt.toISOString();
    return opened(row) === null ? { source: "unreadable", last4: null, updatedAt } : { source: "table", last4: row.last4, updatedAt };
  };

  return {
    siteKey(slot) {
      const use = bySlot.get(slot);
      // A connection's key, or a moved-in route's whose deployment entry is gone: the table's row alone, no variable to fall back to.
      if (!use && !tableOnly(slot)) return null;
      refreshIfOld();
      const row = held.get(slot);
      return row ? opened(row) : use ? fromVariable(use) : null;
    },
    siteKeyState: stateOf,
    uses: () => uses,
    allowed: (slot) => bySlot.has(slot),
    variableSet: (slot) => {
      const use = bySlot.get(slot);
      return use !== undefined && fromVariable(use) !== null;
    },
    sharedWith(slot) {
      const use = bySlot.get(slot);
      if (!use || stateOf(slot).source !== "variable") return [];
      return uses.filter((u) => u.slot !== slot && u.variable === use.variable && stateOf(u.slot).source === "variable").map((u) => u.slot);
    },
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
    cleared(slot) {
      writes += 1;
      held.delete(slot);
      heldAt = 0;
    },
  };
}

/**
 * Writes the key `value` for the use `slot` on `t` (the command's transaction) and returns the row as stored (`name`: the slot): sealed
 * for that slot, with its last four characters when it is long enough to show any — or the `last4` given (push's: its key id's, what
 * Apple's console shows) —, and the audit row that wrote it. The caller checked the slot.
 */
export async function storeSiteKey(t: Queryable, secret: string, o: { slot: string; value: string; auditId: string; last4?: string | null }): Promise<SiteSecretRow> {
  const sealed = sealSiteKey(o.value, secret, o.slot);
  const last4 = o.last4 !== undefined ? o.last4 : last4Of(o.value);
  let updatedAt: Date;
  try {
    const { rows } = await t.query<{ updated_at: Date }>(
      `insert into site_secrets (name, sealed, last4, updated_at, audit_id) values ($1, $2, $3, now(), $4)
       on conflict (name) do update set sealed = excluded.sealed, last4 = excluded.last4, updated_at = excluded.updated_at, audit_id = excluded.audit_id
       returning updated_at`,
      [o.slot, sealed, last4, o.auditId],
    );
    updatedAt = rows[0]!.updated_at;
  } catch (err) {
    // The database's own error may quote the row it refused (its sealed value, its last four characters) and is logged whole by
    // whoever catches it: only its code goes on.
    throw new Error(`the site key could not be stored (database error ${(err as { code?: string }).code ?? "unknown"})`);
  }
  return { name: o.slot, sealed, last4, updatedAt };
}

/** Removes the stored key of the use `slot` on `t`; whether there was one. */
export async function clearSiteKey(t: Queryable, slot: string): Promise<boolean> {
  return ((await t.query("delete from site_secrets where name = $1", [slot])).rowCount ?? 0) > 0;
}
