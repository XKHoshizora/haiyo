import { z } from "zod";
import type { Config } from "../config.ts";
import type { Queryable } from "../db.ts";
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
  lookRevision?: number;
}

/** The `AgentProfile` keys of a response schema: optional, as people lack them. */
export const agentProfileShape = {
  ownerId: z.string().optional(),
  intro: z.string().optional(),
  field: z.string().optional(),
  lookRevision: z.number().optional(),
};

/**
 * The columns behind `agentProfile`, for a query over `principals p` that has `AGENT_PROFILE_JOIN`. A left join: an
 * Agent principal without an `agents` row (only test fixtures) still lists, with an empty intro and field.
 */
export const AGENT_PROFILE_COLUMNS = "p.owner_id, ag.intro as agent_intro, ag.field as agent_field";
export const AGENT_PROFILE_JOIN = "left join agents ag on ag.principal_id = p.id";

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
  /** Read with `agentProfileColumnsFor` only. */
  look_revision?: number;
}

/** The `AgentProfile` keys of one row read with `AGENT_PROFILE_COLUMNS`: none for a person. */
export function agentProfile(r: AgentProfileRow): Partial<AgentProfile> {
  if (r.kind !== "agent" || r.owner_id === null) return {};
  return { ownerId: r.owner_id, intro: r.agent_intro ?? "", field: r.agent_field ?? "", ...(r.look_revision ? { lookRevision: r.look_revision } : {}) };
}

/** A principal as `GET /api/sync` lists it (and as message reads list the ones their messages name). */
export interface SyncPrincipal extends Partial<AgentProfile> {
  id: string;
  handle: string;
  displayName: string;
  avatarVersion: number;
  kind: "human" | "agent";
}

export const syncPrincipalSchema = z.object({
  id: z.string(),
  handle: z.string(),
  displayName: z.string(),
  avatarVersion: z.number(),
  kind: z.enum(["human", "agent"]),
  ...agentProfileShape,
});

/** `principals` of a message read: every principal its messages name, by id. */
export const principalMapSchema = z.record(z.string(), syncPrincipalSchema);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Principal ids a rendered message names: its sender, a visible quote's sender, a notice's participants. */
export function mentionedIn(m: WireMessage): string[] {
  const ids: unknown[] = [m.senderId];
  if (m.replyTo?.visible) ids.push(m.replyTo.senderId);
  if (m.system) {
    const { actorId, principalId, newCreatorId, memberIds } = m.system as Record<string, unknown>;
    ids.push(actorId, principalId, newCreatorId, ...(Array.isArray(memberIds) ? memberIds : []));
  }
  return ids.filter((id): id is string => typeof id === "string" && UUID.test(id)).map((id) => id.toLowerCase());
}

/**
 * The principals with these ids (unknown ids are skipped), by handle: the one reader behind `/api/sync` and message reads.
 * It decides nothing about who may be seen: callers pass only ids their reader already sees (members of the reader's
 * conversations, and whoever the messages rendered for that reader name). An Agent comes with its `AgentProfile`, its `lookRevision`
 * decided for `reader` (the id of the person the answer is for).
 */
export async function readPrincipals(q: Queryable, ids: Iterable<string>, reader: { id: string; config: Partial<Pick<Config, "social">> }): Promise<SyncPrincipal[]> {
  const { rows } = await q.query<{ id: string; handle: string; display_name: string; avatar_version: number } & AgentProfileRow>(
    `select p.id, ${handleOf("p")} as handle, p.display_name, p.avatar_version, p.kind, ${agentProfileColumnsFor({ id: "$2::uuid", config: reader.config })}
       from principals p ${AGENT_PROFILE_JOIN}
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
