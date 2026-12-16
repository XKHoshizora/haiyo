import { z } from "zod";
import type { Product } from "../agents/external/kind.ts";
import type { Config } from "../config.ts";
import type { Queryable } from "../db.ts";
import { remarkColumn, remarkOf, remarksThere } from "../principals/remarks.ts";
import { handleOf } from "../principals/store.ts";
import { lookRevisionSql, socialOnSql } from "../social/reach.ts";
import type { WireMessage } from "./model.ts";

/**
 * What a principal of kind `agent` carries besides its name, handle and avatar, for whoever already sees it (its owner,
 * and the members of a conversation it is in): its owner and its public profile. Never anything else of the Agent —
 * not its persona, model, reasoning level, reply mode, group setting, provider, pause or proposals. `intro` and `field`
 * are strings, "" when not set. A person has none of the three keys. `lookRevision`: the revision of its look the READER may see
 * (social/reach.ts `lookRevisionSql`, decided per reader), present only when there is one (absent: 0, none for them) — so an Agent without a
 * look reads exactly as before.
 */
export interface AgentProfile {
  ownerId: string;
  intro: string;
  field: string;
  /**
   * External Agents (design 2026-12-01 §3.5 "The mark"; S8): an Agent whose replies its owner's own product produces carries its product
   * and the mark 「外接 · {产品}」, to everyone who sees it. Absent for an in-site Agent, and for every Agent while S8's switch is off.
   */
  external?: ExternalMark;
  lookRevision?: number;
}

/** The public part of an external Agent (§3.5): which product, and its mark as everyone reads it. */
export interface ExternalMark {
  product: Product;
  mark: string;
}

/** Each product's name as people read it (`{产品}` in §8.3's copy), by `external_agents.product` (migration 103's list). */
export const PRODUCT_NAMES: Readonly<Record<Product, string>> = {
  claude_code: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  deepseek_harness: "DeepSeek Harness",
  hermes: "Hermes Agent",
  dots: "dots",
  grok: "Grok Bot",
  muse: "Muse",
  claude_app: "Claude",
  chatgpt: "ChatGPT",
};

/** §3.5: the mark 「外接 · {产品}」 — the one place it is spelt. */
export const markOf = (product: Product): string => `外接 · ${PRODUCT_NAMES[product]}`;

/** Public external mark object for an Agent profile or card: `{ external: { product, mark } }` when external, else `{}`. */
export const externalMarkOf = (product: Product | null | undefined): { external?: ExternalMark } =>
  product == null ? {} : { external: { product, mark: markOf(product) } };

/**
 * SQL: correlated scalar subquery reading `external_agents.product` for an `agents` alias `agentAlias` (null for in-site Agents).
 * For `principals/store.ts` (`AGENT_CARD_COLUMNS`) and any public card query that cannot join `external_agents` directly.
 */
export const externalProductSql = (agentAlias: string): string =>
  `(select agx.product from external_agents agx where ${agentAlias}.producer = 'external' and agx.agent_id = ${agentAlias}.principal_id)`;

/** SQL fragment for public card queries: empty while S8's switch is off, `, <externalProductSql> as agent_product` while on. */
export const externalCardColumn = (agentAlias: string): string => (wire === null ? "" : `, ${externalProductSql(agentAlias)} as agent_product`);

/** The `AgentProfile` keys of a response schema: optional, as people lack them (and an in-site Agent `external`). */
export const agentProfileShape = {
  ownerId: z.string().optional(),
  intro: z.string().optional(),
  field: z.string().optional(),
  external: z.object({ product: z.string(), mark: z.string() }).optional(),
  lookRevision: z.number().optional(),
};

/**
 * External Agents, S8's ONE switch (design 2026-12-01 revision 4; nothing is switched on: no external Agent can exist in production
 * yet). Off — the default, and production today — every statement of the public profile (`AGENT_PROFILE_COLUMNS`, `AGENT_PROFILE_JOIN`),
 * of the notices (conversations/system.ts `renderNotice`) and of the owner's Agent and run routes (agents/routes.ts, agents/run-routes.ts)
 * is exactly as before S8, and so is every wire. On, those statements also read what S8 shows of an external Agent — one column more of
 * the same statement, never one more statement for an in-site Agent — and `online` answers whether the Agent's computer is connected now
 * (the External hub's memory, S2: §2.2 "Online"). The integration turns it on where it installs the external seam (`config.external`).
 */
export interface ExternalWire {
  /** §2.2: a socket of connection `connectionId`'s live generation is authenticated now (S2's `ExternalHub.online(connectionId)`). */
  online(connectionId: string): boolean;
}

/**
 * The columns behind `agentProfile`, for a query over `principals p` that has `AGENT_PROFILE_JOIN`. A left join: an
 * Agent principal without an `agents` row (only test fixtures) still lists, with an empty intro and field.
 */
const PROFILE_COLUMNS = "p.owner_id, ag.intro as agent_intro, ag.field as agent_field";
const PROFILE_JOIN = "left join agents ag on ag.principal_id = p.id";
/**
 * With S8's switch on: the product of an external Agent (its `external_agents` row, by its key, only for an Agent whose `producer` is
 * `external`), null for anyone else. One left join more of the same statement.
 */
const EXTERNAL_COLUMN = "agx.product as agent_product";
const EXTERNAL_JOIN = "left join external_agents agx on ag.producer = 'external' and agx.agent_id = ag.principal_id";

// `let`, exported: what S8's switch sets (`setExternalWire`); every reader splices them when it runs, so it reads them as they are then.
export let AGENT_PROFILE_COLUMNS = PROFILE_COLUMNS;
export let AGENT_PROFILE_JOIN = PROFILE_JOIN;

let wire: ExternalWire | null = null;

/** S8's switch: on with the hub's `online` (S2), off with null (agents/external/wire.ts). See `ExternalWire`. */
export function setExternalWire(w: ExternalWire | null, only?: ExternalWire): void {
  // (`only`: unset it only while it is still that one — an app closing does not take away the wire of an app built after it.)
  if (only !== undefined && wire !== only) return;
  wire = w;
  AGENT_PROFILE_COLUMNS = w === null ? PROFILE_COLUMNS : `${PROFILE_COLUMNS}, ${EXTERNAL_COLUMN}`;
  AGENT_PROFILE_JOIN = w === null ? PROFILE_JOIN : `${PROFILE_JOIN} ${EXTERNAL_JOIN}`;
}

/** S8's switch as it is now: null while off. */
export const externalWire = (): ExternalWire | null => wire;

/** Who reads an `AgentProfile`: its `lookRevision` is decided for them. */
export interface ProfileReader {
  /** A SQL expression: the reader's id (a parameter with its cast). */
  id: string;
  config: Partial<Pick<Config, "social">>;
}

/** `AGENT_PROFILE_COLUMNS` and `look_revision`, the revision of the Agent's look `reader` may see (0 for a person). */
export const agentProfileColumnsFor = (reader: ProfileReader): string =>
  `${AGENT_PROFILE_COLUMNS}, (case when p.kind = 'agent' then ${lookRevisionSql({ agent: "p.id", viewer: reader.id, socialOn: socialOnSql(reader.config) })} else 0 end) as look_revision`;

export interface AgentProfileRow {
  kind: "human" | "agent";
  owner_id: string | null;
  agent_intro: string | null;
  agent_field: string | null;
  /** Only with S8's switch on: an external Agent's product. */
  agent_product?: Product | null;
  /** Read with `agentProfileColumnsFor` only. */
  look_revision?: number;
}

/** The `AgentProfile` keys of one row read with `AGENT_PROFILE_COLUMNS`: none for a person; `external` only for an external Agent. */
export function agentProfile(r: AgentProfileRow): Partial<AgentProfile> {
  if (r.kind !== "agent" || r.owner_id === null) return {};
  return { ownerId: r.owner_id, intro: r.agent_intro ?? "", field: r.agent_field ?? "", ...externalMarkOf(r.agent_product), ...(r.look_revision ? { lookRevision: r.look_revision } : {}) };
}

/** A principal as `GET /api/sync` lists it (and as message reads list the ones their messages name). */
export interface SyncPrincipal extends Partial<AgentProfile> {
  id: string;
  handle: string;
  displayName: string;
  avatarVersion: number;
  kind: "human" | "agent";
  /** The reader's own 备注名 for it (principals/remarks.ts), only when they gave one; `displayName` stays its own name. */
  remark?: string;
  /**
   * An erased account's tombstone, or one of its Agents' (accounts/erase.ts): shown as its name, 已注销用户, with no avatar and nothing to
   * open. Present only then.
   */
  erased?: true;
}

/** `remark` in a response schema: present only when the reader gave one (principals/remarks.ts). */
export const remarkShape = { remark: z.string().optional() };

export const syncPrincipalSchema = z.object({
  id: z.string(),
  handle: z.string(),
  displayName: z.string(),
  avatarVersion: z.number(),
  kind: z.enum(["human", "agent"]),
  ...agentProfileShape,
  ...remarkShape,
  erased: z.literal(true).optional(),
});

/** `principals` of a message read: every principal its messages name, by id. */
export const principalMapSchema = z.record(z.string(), syncPrincipalSchema);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Principal ids a rendered message names: its sender, a visible quote's sender, a notice's participants. */
export function mentionedIn(m: WireMessage): string[] {
  const ids: unknown[] = [m.senderId];
  if (m.replyTo?.visible) ids.push(m.replyTo.senderId);
  if (m.system) {
    const { actorId, principalId, newCreatorId, memberIds, agentId, external } = m.system as Record<string, unknown>;
    ids.push(actorId, principalId, newCreatorId, agentId, ...(Array.isArray(memberIds) ? memberIds : []));
    const exts = Array.isArray(external) ? external : external && typeof external === "object" ? [external] : [];
    for (const x of exts) if (x && typeof x === "object") ids.push((x as { agentId?: unknown }).agentId);
  }
  return ids.filter((id): id is string => typeof id === "string" && UUID.test(id)).map((id) => id.toLowerCase());
}

/**
 * The principals with these ids (unknown ids are skipped), by handle: the one reader behind `/api/sync` and message reads.
 * It decides nothing about who may be seen: callers pass only ids their reader already sees (members of the reader's
 * conversations, and whoever the messages rendered for that reader name). An Agent comes with its `AgentProfile`, its `lookRevision`
 * decided for `reader` (the id of the person the answer is for), and anyone with the reader's own 备注名 for them (`remark`,
 * principals/remarks.ts) — the reader's, never anyone else's.
 */
export async function readPrincipals(q: Queryable, ids: Iterable<string>, reader: { id: string; config: Partial<Pick<Config, "social">> }): Promise<SyncPrincipal[]> {
  const remarks = await remarksThere(q);
  const { rows } = await q.query<{ id: string; handle: string; display_name: string; avatar_version: number; remark?: string | null; erased: boolean } & AgentProfileRow>(
    `select p.id, ${handleOf("p")} as handle, p.display_name, p.avatar_version, p.kind,
            (to_jsonb(coalesce(o, p)) ->> 'erased_at') is not null as erased, ${agentProfileColumnsFor({ id: "$2::uuid", config: reader.config })}${remarkColumn(remarks, "p", "$2::uuid")}
       from principals p left join principals o on o.id = p.owner_id ${AGENT_PROFILE_JOIN}
      where p.id = any($1::uuid[]) order by handle`,
    [[...ids], reader.id],
  );
  return rows.map((p) => ({
    id: p.id,
    handle: p.handle,
    displayName: p.display_name,
    avatarVersion: p.avatar_version,
    kind: p.kind,
    ...agentProfile(p),
    ...remarkOf(p),
    ...(p.erased ? { erased: true as const } : {}),
  }));
}

/**
 * Who `messages` name, by id. Pass only messages already rendered for one reader (`toWireFor`): what is
 * named is exactly what that reader's copies show, so nothing about hidden messages or quotes leaks.
 */
export async function principalsOf(q: Queryable, messages: WireMessage[], reader: { id: string; config: Partial<Pick<Config, "social">> }): Promise<Record<string, SyncPrincipal>> {
  const mentioned = new Set(messages.flatMap(mentionedIn));
  if (mentioned.size === 0) return {};
  return Object.fromEntries((await readPrincipals(q, mentioned, reader)).map((p) => [p.id, p]));
}
