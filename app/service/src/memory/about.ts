import type { NotKept } from "../agents/persona.ts";
import type { AgentRow } from "../agents/store.ts";
import type { Config } from "../config.ts";
import type { Tx } from "../db.ts";
import type { StoredMessage } from "../messages/model.ts";
import { applyOps, vaultKey } from "./apply.ts";
import { modelNote } from "./clean.ts";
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
 * persona aid moves does; an item already in that room word for word is not added again (it is there: nothing is lost).
 * Every item is judged by the writer's OWN rules (fix round, review #8): what `modelNote` refuses (a link or a bare domain, a secret, an
 * instruction, over the longest entry) and what the room's limits leave out are not written — and are handed back (`notKept`: `rule`,
 * `full`), for the confirm's answer and the card to name, never dropped unsaid. In the caller's transaction, which holds the Agent
 * (`lockOwnedAgent`): the account and the rooms are locked after it, the order a review takes. Returns the notice to announce after commit
 * (null when nothing was written) and the items not written.
 */
export async function rememberAbout(
  t: Tx,
  agent: AgentRow,
  items: readonly string[],
  config: Pick<Config, "memory">,
): Promise<{ notice: StoredMessage | null; notKept: NotKept[] }> {
  if (!agent.memory || items.length === 0) return { notice: null, notKept: [] };
  const kind: NoteKind = agent.sharedNotes ? "owner" : "self";
  const held = new Set((kind === "owner" ? await listOwnerNotes(t, agent.ownerId) : await listAgentNotes(t, agent.id)).map((n) => n.text));
  const notKept: NotKept[] = [];
  // What the writer would store of each item (`modelNote`); one it refuses is not handed to it at all.
  const written: Array<{ item: string; text: string }> = [];
  for (const item of items) {
    const text = modelNote(item);
    if (text === null) notKept.push({ text: item, why: "rule" });
    else if (!held.has(text) && !held.has(item)) written.push({ item, text });
  }
  if (written.length === 0) return { notice: null, notKept };
  const ops: Op[] = written.map(({ item }) => ({ op: "add", kind, text: item }));
  const result = await applyOps(t, { ownerId: agent.ownerId, agentId: agent.id, sharedNotes: agent.sharedNotes, kinds: new Set<NoteKind>([kind]) }, ops, new Map(), {
    conversationId: agent.conversationId,
    originConversationId: agent.conversationId,
    status: "applied",
    vaults: new Map(written.map(({ item }) => [vaultKey(kind, item), { vault: true, unsure: false }])),
    duplicates: held,
    rooms: roomOf(config),
  });
  // What the room's limits left out: every item the change does not hold.
  const added = new Set((result?.applied ?? []).flatMap((op) => (op.op === "add" && op.after !== null ? [op.after] : [])));
  for (const { item, text } of written) if (!added.has(text)) notKept.push({ text: item, why: "full" });
  const notice = result?.changeId ? await memoryNotice(t, agent, result.changeId, { unlock: false, phase: "rest", linesOf }) : null;
  return { notice, notKept: items.flatMap((item) => notKept.filter((n) => n.text === item)) };
}
