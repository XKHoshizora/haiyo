import type { AgentRow } from "../agents/store.ts";
import type { Config } from "../config.ts";
import type { Tx } from "../db.ts";
import type { StoredMessage } from "../messages/model.ts";
import { applyOps, vaultKey } from "./apply.ts";
import type { Op } from "./ops.ts";
import { memoryNotice } from "./pipeline.ts";
import { linesOf } from "./review.ts";
import { listAgentNotes, listOwnerNotes, roomOf, type NoteKind } from "./store.ts";

/**
 * A persona proposal's 关于你, confirmed by its owner (agents/persona.ts `confirmProposal`; user test of 2026-12-04): what the set-up
 * conversation learned about the owner, kept OUT of the persona (which says who the Agent is) and written to the owner's notes through
 * the ordinary memory write — `applyOps`, its adds, the rooms' limits, a change the owner can undo, and its `memory_changed` notice in
 * the Agent's own conversation — with the Agent's switches as any review honours them:
 * - 记忆 off (`memory`): nothing is written (the card never offered the list either: `parseProposalBlock`'s `about: false`);
 * - 使用共用的“关于我” (`sharedNotes`): on, the owner's shared 关于我 (`owner`); off, the Agent's own notes (`self`), where a review
 *   keeps what it learns about the owner then (pipeline.ts `kindsFor`);
 * - 先问我再记 (`memoryAsk`): satisfied by this very confirmation — the owner has just read each item and said yes — so the change is
 *   `applied`, never a second card.
 * Each item goes into the vault (it is not shown in groups or to others until the owner takes it out), as a persona sentence the
 * persona aid moves does; an item already in that room word for word is not added again. In the caller's transaction, which holds the
 * Agent (`lockOwnedAgent`): the account and the rooms are locked after it, the order a review takes. Returns the notice to announce
 * after commit, or null when nothing was written.
 */
export async function rememberAbout(t: Tx, agent: AgentRow, items: readonly string[], config: Pick<Config, "memory">): Promise<StoredMessage | null> {
  if (!agent.memory || items.length === 0) return null;
  const kind: NoteKind = agent.sharedNotes ? "owner" : "self";
  const held = kind === "owner" ? await listOwnerNotes(t, agent.ownerId) : await listAgentNotes(t, agent.id);
  const ops: Op[] = items.map((text) => ({ op: "add", kind, text }));
  const result = await applyOps(t, { ownerId: agent.ownerId, agentId: agent.id, sharedNotes: agent.sharedNotes, kinds: new Set<NoteKind>([kind]) }, ops, new Map(), {
    conversationId: agent.conversationId,
    originConversationId: agent.conversationId,
    status: "applied",
    vaults: new Map(items.map((text) => [vaultKey(kind, text), { vault: true, unsure: false }])),
    duplicates: new Set(held.map((n) => n.text)),
    rooms: roomOf(config),
  });
  if (!result?.changeId) return null;
  return memoryNotice(t, agent, result.changeId, { unlock: false, phase: "rest", linesOf });
}
