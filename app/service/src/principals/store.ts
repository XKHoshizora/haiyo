import { createHash } from "node:crypto";
import type { Product } from "../agents/external/kind.ts";
import type { Config } from "../config.ts";
import type { Queryable } from "../db.ts";
import { AppError } from "../errors.ts";
import { principalDisabledSql } from "./active.ts";
// (messages/principals.ts imports `handleOf` from here: each module reads the other's only inside functions, so the cycle is safe.)
import { externalCardColumn, externalMarkOf, type ExternalMark } from "../messages/principals.ts";
import { discoverableSql, lookRevisionSql } from "../social/reach.ts";
// (remarks.ts imports `agentSeenSql` from here, as above: each reads the other's only inside functions.)
import { remarkColumn, remarkOf, remarksThere } from "./remarks.ts";

/**
 * SQL: the handle of principal `p` (a `principals` alias) as everyone is shown it: a person's own; an Agent's its owner's
 * handle, a dot and its name part (`principals.handle` of an Agent, migration 048), e.g. `xiaolin.jarvis` — read now, so it
 * follows the owner's rename. The one place an Agent's full handle is put together in SQL; every read of a handle that
 * may be an Agent's goes through it, and so does every handle a model is told.
 */
export const handleOf = (p: string): string =>
  `(case when ${p}.kind = 'agent' then (select ho.handle::text from principals ho where ho.id = ${p}.owner_id) || '.' || ${p}.handle::text else ${p}.handle::text end)`;

/** The most characters a person's handle has, and an Agent's name part. */
export const HANDLE_MAX = 24;
/** The shape of a person's handle (registration, a change, a lookup): 3 to `HANDLE_MAX` of `a-z0-9_`. */
export const HANDLE_PATTERN = new RegExp(`^[a-z0-9_]{3,${HANDLE_MAX}}$`);
/** The shape of an Agent's full handle (a lookup): a person's handle, a dot, a name part. */
export const AGENT_HANDLE_PATTERN = new RegExp(`^[a-z0-9_]{3,${HANDLE_MAX}}\\.[a-z0-9_]{2,${HANDLE_MAX}}$`);
/** The shape of an Agent's name part: 2 to `HANDLE_MAX` of `a-z0-9_`. Its handle is `<owner's handle>.<name part>`. */
export const NAME_PART_PATTERN = new RegExp(`^[a-z0-9_]{2,${HANDLE_MAX}}$`);

/**
 * Whether `handle` is free for `principalId` (null: a registration) to take: no person holds it now and no person gave it
 * up (`reserved_handles`) — unless it is theirs. One statement, so it reads both in one snapshot: a handle given up while
 * this runs is seen held or seen reserved, never neither. A concurrent taker of the same free handle meets the unique index.
 */
export async function handleFree(q: Queryable, handle: string, principalId: string | null): Promise<boolean> {
  const { rows } = await q.query<{ principal_id: string }>(
    `select id as principal_id from principals where kind = 'human' and handle = $1
     union all select principal_id from reserved_handles where handle = $1`,
    [handle],
  );
  return rows.every((r) => r.principal_id === principalId) && !(await erasedHandle(q, handle));
}

/** What an erased account's handle is kept as (`erased_handles`, migration 149): the SHA-256 of its lower-cased text. */
export const handleHash = (handle: string): string => createHash("sha256").update(handle.toLowerCase()).digest("hex");

/**
 * Whether `handle` was an erased account's (accounts/erase.ts): nobody may ever take it, its former person included (the owner's ruling
 * of 2026-12-16). Asked of the list only where it exists (a schema before 149 has none: nothing is refused for it).
 */
async function erasedHandle(q: Queryable, handle: string): Promise<boolean> {
  const { rows } = await q.query<{ has: boolean }>("select to_regclass('public.erased_handles') is not null as has");
  if (!rows[0]?.has) return false;
  const found = await q.query("select 1 from erased_handles where hash = $1", [handleHash(handle)]);
  return (found.rowCount ?? 0) > 0;
}

/** How long a person waits between two changes of their handle. */
export const HANDLE_CHANGE_DAYS = 365;

/** When `principalId` may next change their handle; null when they may now (never changed, or the year has passed). */
export async function handleChangeAvailableAt(q: Queryable, principalId: string): Promise<Date | null> {
  const { rows } = await q.query<{ at: Date | null }>(
    `select case when handle_changed_at > now() - make_interval(days => $2) then handle_changed_at + make_interval(days => $2) end as at
       from principals where id = $1`,
    [principalId, HANDLE_CHANGE_DAYS],
  );
  return rows[0]?.at ?? null;
}

const UNIQUE_VIOLATION = "23505";

/**
 * Changes person `principalId`'s handle to `handle`, in the caller's transaction: their row locked first, so two changes
 * of theirs take turns — `for no key update`, as the update itself locks it (the handle is no key: its unique index is
 * partial, and no foreign key points at it), so no foreign key's check on the row (a send of theirs, a settlement, a run
 * queued for them, all `for key share`) ever waits for a rename, whatever the same transaction locks next (round 2, N-2). Their current handle: nothing changes (no year starts). Otherwise 429 `handle_change_too_soon`
 * (with `availableAt`) within `HANDLE_CHANGE_DAYS` of their last change — said before whether the handle is free — then
 * 409 `handle_taken` when it is not free (`handleFree`; a person who takes it meanwhile meets the unique index: the same
 * 409). The handle they leave is theirs for good (`reserved_handles`). False when nothing changed.
 */
export async function changeHandle(q: Queryable, principalId: string, handle: string): Promise<boolean> {
  const { rows } = await q.query<{ handle: string }>("select handle::text as handle from principals where id = $1 and kind = 'human' for no key update", [principalId]);
  const current = rows[0]?.handle;
  if (current === undefined || current === handle) return false;
  const available = await handleChangeAvailableAt(q, principalId);
  if (available !== null) throw new AppError(429, "handle_change_too_soon", { availableAt: available.toISOString() });
  if (!(await handleFree(q, handle, principalId))) throw new AppError(409, "handle_taken");
  await q.query("insert into reserved_handles (handle, principal_id) values ($1, $2) on conflict (handle) do nothing", [current, principalId]);
  try {
    await q.query("update principals set handle = $2, handle_changed_at = now() where id = $1", [principalId, handle]);
  } catch (err) {
    if ((err as { code?: string }).code === UNIQUE_VIOLATION) throw new AppError(409, "handle_taken");
    throw err;
  }
  return true;
}

export interface PublicPrincipal {
  id: string;
  handle: string;
  displayName: string;
  /** Changes with every avatar change; clients put it in the avatar URL (`?v=`). */
  avatarVersion: number;
  /** The reader's own 备注名 for them (principals/remarks.ts): only where a read names them to that reader, and only when given. */
  remark?: string;
}

/**
 * A person by exact handle. An Agent's name part finds nothing, for everyone including its owner: an Agent is found by its full
 * handle through `findAgentByHandle` (when it is discoverable) and cannot be befriended. A person an operator disabled (停用账号) is not
 * there for new contact (B34 review B5): found by nobody, answered exactly as a handle nobody has. `viewerId`: whom the answer is shown
 * to (the lookup, a search's exact step) — then with their own 备注名 for that person (`remark`), when they gave one; without it the
 * statement is as it was.
 */
export const findByHandle = (db: Queryable, handle: string, viewerId?: string): Promise<PublicPrincipal | null> => findPerson(db, "handle", handle, viewerId);

/**
 * The same person by their account's id (their QR code's link), found and answered exactly as by their account name: whoever that does not
 * find — disabled, leaving, erased, an Agent — is not there by the id either. `id` null (what was asked for is no id): nobody.
 */
export const findPersonById = (db: Queryable, id: string | null, viewerId: string): Promise<PublicPrincipal | null> => findPerson(db, "id", id, viewerId);

/** The one statement that finds a person, for `findByHandle` and `findPersonById`. */
async function findPerson(db: Queryable, by: "handle" | "id", value: string | null, viewerId?: string): Promise<PublicPrincipal | null> {
  const remark = viewerId === undefined ? "" : remarkColumn(await remarksThere(db), "p", "$2::uuid");
  const { rows } = await db.query<{ id: string; handle: string; display_name: string; avatar_version: number; remark?: string | null }>(
    `select p.id, p.handle::text as handle, p.display_name, p.avatar_version${remark} from principals p where p.${by} = $1 and p.kind = 'human' and not ${principalDisabledSql("p")}`,
    remark === "" ? [value] : [value, viewerId],
  );
  const r = rows[0];
  return r ? { id: r.id, handle: r.handle, displayName: r.display_name, avatarVersion: r.avatar_version, ...remarkOf(r) } : null;
}

/**
 * What anyone an Agent is discoverable to is told of it: its public profile, its owner's name, its intro and its field, nothing
 * else. The one card of an Agent: the lookup, the search and the card by id all answer it (find-agent fix round 1, F4). `lookRevision`:
 * the revision of its look the viewer may see (`lookRevisionSql`), present only when there is one (absent: 0). `external`: an external
 * Agent's mark 「外接 · {产品}」 (design §3.5, ruling I; wiring EI-7), only while S8's switch is on and only for an external Agent.
 */
export type AgentCard = PublicPrincipal & { kind: "agent"; ownerId: string; ownerName: string; intro: string; field: string; lookRevision?: number; external?: ExternalMark };

/**
 * SQL: the select list of an Agent's card — Agent `ag` (a `principals` alias), its owner `o` (a `principals` alias) and its `agents`
 * row `a` — and `agentCardOf`, its row's mapping: every query that answers a card reads it through these two.
 */
export const AGENT_CARD_COLUMNS = `ag.id, ${handleOf("ag")} as handle, ag.display_name, ag.avatar_version, ag.owner_id, o.display_name as owner_name, a.intro, a.field`;
/**
 * `AGENT_CARD_COLUMNS`, `look_revision` (the revision of the look of Agent `ag` that `viewer`, a SQL expression, may see) and — S8's switch
 * on — the external product of `a` (`externalCardColumn`, spliced when the query is made: off, the very statement it was). `remarks`: the
 * table of 备注名 is there (principals/remarks.ts `remarksThere`, asked by the caller) — then `viewer`'s own for the Agent too (`remark`).
 */
export const agentCardColumnsFor = (viewer: string, socialOn: string, remarks = false): string =>
  `${AGENT_CARD_COLUMNS}, ${lookRevisionSql({ agent: "ag.id", viewer, socialOn })} as look_revision${externalCardColumn("a")}${remarkColumn(remarks, "ag", viewer)}`;
export interface AgentCardRow {
  id: string;
  handle: string;
  display_name: string;
  avatar_version: number;
  owner_id: string;
  owner_name: string;
  intro: string;
  field: string;
  /** Read with `agentCardColumnsFor` only. */
  look_revision?: number;
  /** Read with `agentCardColumnsFor` while S8's switch is on: an external Agent's product, else null. */
  agent_product?: Product | null;
  /** Read with `agentCardColumnsFor` when the table is there: the viewer's own 备注名 for the Agent, else null. */
  remark?: string | null;
}
export const agentCardOf = (r: AgentCardRow): AgentCard => ({
  id: r.id,
  handle: r.handle,
  displayName: r.display_name,
  avatarVersion: r.avatar_version,
  kind: "agent",
  ownerId: r.owner_id,
  ownerName: r.owner_name,
  intro: r.intro,
  field: r.field,
  ...(r.look_revision ? { lookRevision: r.look_revision } : {}),
  ...externalMarkOf(r.agent_product),
  ...remarkOf(r),
});

/**
 * A discoverable Agent by its full handle `<owner's handle>.<name part>`, as `handleOf` builds it, case ignored. Null for every
 * other case alike — no such Agent, a deleted or disabled one, one that takes no contacts (`contact_policy` none), a block either
 * way, the viewer's own, the switch off (`discoverableSql`) — so no caller can tell them apart. A deleted Agent's handle, taken
 * again by a new Agent, names the new one.
 */
export async function findAgentByHandle(q: Queryable, handle: string, viewerId: string, config: Pick<Config, "social">): Promise<AgentCard | null> {
  const h = handle.toLowerCase();
  if (!AGENT_HANDLE_PATTERN.test(h)) return null;
  const dot = h.indexOf(".");
  const remarks = await remarksThere(q);
  const { rows } = await q.query<AgentCardRow>(
    `select ${agentCardColumnsFor("$3::uuid", config.social.enabled ? "true" : "false", remarks)}
       from principals o
       join principals ag on ag.owner_id = o.id and ag.kind = 'agent' and ag.handle = $2
       join agents a on a.principal_id = ag.id and a.deleted_at is null
      where o.kind = 'human' and o.handle = $1
        and ${discoverableSql({ agent: "ag.id", viewer: "$3::uuid", socialOn: config.social.enabled ? "true" : "false" })}`,
    [h.slice(0, dot), h.slice(dot + 1), viewerId],
  );
  return rows[0] ? agentCardOf(rows[0]) : null;
}

/**
 * Whether `viewerId` may see the Agent `agentId`: it is theirs, it shares a conversation with them now (both are current members
 * of it: `left_seq is null` for both), they block it (what they blocked stays theirs to see and to lift), or it is discoverable to
 * them (`discoverableSql`, the switch on). SQL boolean over `p`, a `principals` alias; `viewer` a SQL expression.
 */
export const agentSeenSql = (p: string, viewer: string, config: Pick<Config, "social">): string =>
  `(${agentKnownSql(p, viewer)}
    or ${discoverableSql({ agent: `${p}.id`, viewer, socialOn: config.social.enabled ? "true" : "false" })})`;

/**
 * `agentSeenSql` without discovery: `viewer` already knows the Agent — it is theirs, it shares a conversation with them now, or they
 * block it. Whom a change of the Agent may be told to unasked (`Hub.pushLookChanged`): being discoverable to someone is no reason to
 * tell them it exists.
 */
export const agentKnownSql = (p: string, viewer: string): string =>
  `(${p}.owner_id = ${viewer}
    or exists (select 1 from memberships them
                 join memberships me on me.conversation_id = them.conversation_id
                                    and me.principal_id = ${viewer} and me.left_seq is null
                where them.principal_id = ${p}.id and them.left_seq is null)
    or exists (select 1 from blocks mine where mine.blocker_id = ${viewer} and mine.blocked_id = ${p}.id))`;

/**
 * Whose avatar `viewerId` may load by id: any person's, and an Agent's only when the viewer can see it (`agentSeenSql`: owns it,
 * shares a conversation with it now, blocks it, or it is discoverable to them). For anybody else — a stranger, or someone whose shared
 * membership (theirs or the Agent's) has ended — an Agent's id finds nothing, exactly as an id that is no principal.
 */
export async function findAvatarSubject(
  db: Queryable,
  id: string,
  viewerId: string,
  config: Pick<Config, "social">,
): Promise<{ id: string; displayName: string; avatarKey: string | null } | null> {
  const { rows } = await db.query<{ id: string; display_name: string; avatar_key: string | null }>(
    `select p.id, p.display_name, p.avatar_key from principals p
      where p.id = $1 and (p.kind = 'human' or ${agentSeenSql("p", "$2::uuid", config)})`,
    [id, viewerId],
  );
  const r = rows[0];
  return r ? { id: r.id, displayName: r.display_name, avatarKey: r.avatar_key } : null;
}

/**
 * Names a person or an Agent; resolves with the `avatar_version` they have now. A new name is a name given now (`name_changed_at`, migration
 * 080: an errand's notes pass reads a rename since the instruction, errands/notes.ts), and a new picture of one who has none of their own:
 * the letter drawn for them is of the name (avatar.ts). Saving the same name leaves both.
 */
export async function updateDisplayName(db: Queryable, id: string, displayName: string): Promise<number> {
  const { rows } = await db.query<{ avatar_version: number }>(
    `update principals set display_name = $2, name_changed_at = case when display_name is distinct from $2 then now() else name_changed_at end,
       avatar_version = avatar_version + (avatar_key is null and display_name is distinct from $2)::int where id = $1 returning avatar_version`,
    [id, displayName],
  );
  return rows[0]!.avatar_version;
}

/**
 * Locks the row, swaps the key (every change counts in `avatar_version`), and returns the previous key
 * (to hold in the same transaction and delete after commit).
 */
export async function swapAvatarKey(db: Queryable, id: string, newKey: string): Promise<string | null> {
  const { rows } = await db.query<{ avatar_key: string | null }>(
    "select avatar_key from principals where id = $1 for update",
    [id],
  );
  await db.query("update principals set avatar_key = $2, avatar_version = avatar_version + 1 where id = $1", [id, newKey]);
  return rows[0]?.avatar_key ?? null;
}
