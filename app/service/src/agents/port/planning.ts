// Shared decisions for planning a reply, including tool space, the plan basis and what the hearer can see.
import type { Tx } from "../../db.ts";
import type { Place } from "../../social/place.ts";
import { othersWanted } from "../../metering/others.ts";
import { estimateTokens, TOOL_PREAMBLE_TOKENS, TOOL_TEXT_FACTOR } from "../../metering/tokens.ts";
import type { Resolved } from "../../models/resolve.ts";
import { afterClaim } from "../runtime/deliveries.ts";
import { FOLLOW_UP } from "../promise.ts";
import type { ExternalProfile } from "../external/profile.ts";
import { canReply } from "../external/kind.ts";
import type { ContextEntry } from "../runtime/context.ts";
import { finalLineTokens } from "../runtime/loop.ts";
import type { RunEnd, RunTicket } from "../runtime/port.ts";
import { labelledEntry } from "../context.ts";
import { lookPassage, type PromptNotes, type RemovedTools } from "../runtime/prompt.ts";
import type { Lane } from "../runs.ts";
import type { AgentRow } from "../store.ts";
import { isPerson } from "../../errands/store.ts";
import type { ErrandRow, ErrandStep } from "../../errands/types.ts";
import type { Offer, PlanBasis, Plannable, PlanSource } from "./types.ts";
import { TOO_SMALL, type RunState } from "./state.ts";

/** Remember the offer before discarding it. The prompt and the record must agree even after replanning. */
export const removedForRoom = (offer: Offer | null): RemovedTools | undefined => offer === null ? undefined : offer.draw ? "drawing_removed_for_room" : "removed_for_room";

/**
 * Tokens a reply offered tools keeps in its context plan for what they bring back (`begin`): two results of
 * `resultMaxWeight` at the plan's `ratio`, as tools' text is planned (`TOOL_TEXT_FACTOR`), but at most a third of
 * `conversation`, what the plan gives the conversation beside the system text and the tools' definitions. Planned only:
 * nothing is held or charged for it.
 */
export const resultReserve = (resultMaxWeight: number, ratio: number, conversation: number): number =>
  Math.min(Math.ceil(2 * resultMaxWeight * ratio * TOOL_TEXT_FACTOR), Math.floor(conversation / 3));

export const definitionTokens = (offer: Offer | null, ratio: number) =>
  offer === null ? 0 : estimateTokens(JSON.stringify(offer.tools), ratio * TOOL_TEXT_FACTOR) + TOOL_PREAMBLE_TOKENS;
export const toolReserve = (definitions: number, ratio: number, resultMaxWeight: number, budget: number) =>
  definitions + finalLineTokens(ratio) + resultReserve(resultMaxWeight, ratio, budget);
/**
 * R1S (S3), R2 carried C4: the weight a report page that did not fit is read at next — half, down to weight 1, whatever the page held: a
 * page of several messages is split to one, and a single message (whole, or a part of one too heavy alone: loaders.ts `reportPage`'s parts
 * rule, whose smallest part is one character) is split into smaller parts while a smaller part could still fit.
 * R2 fix round 1, finding 8: weight 1 can hold three ASCII characters that weigh more once escaped in the request's JSON (`"""` is six
 * bytes there, `"` two), so after weight 1 comes weight 0 — `reportPage`'s part of ONE code point. Null only after that: the smallest
 * possible part did not fit, and only then is the page given up (`context_too_small`, the obligation refused with its line).
 */
export function nextPageWeight(weight: number): number | null {
  return weight <= 0 ? null : Math.floor(weight / 2);
}
/**
 * The plan at the first of `sizes` it fits in (models/resolve.ts `heldToAnswer`: an errand's model, with less and less room to think):
 * only what does not fit without any ends `context_too_small`.
 */
export async function fitting<M, P extends object>(sizes: readonly M[], plan: (resolved: M) => Promise<{ end: RunEnd } | P>): Promise<{ end: RunEnd } | P> {
  for (const resolved of sizes) {
    const made = await plan(resolved);
    if (!("end" in made) || made.end !== TOO_SMALL) return made;
  }
  return { end: TOO_SMALL };
}

export const basisOf = (state: Pick<RunState, "call_seqs">, agent: AgentRow, level: AgentRow["reasoning"]): PlanBasis => ({
  asked: level,
  calls: (state.call_seqs ?? []).map(Number).sort((a, b) => a - b).join(","),
  settings: JSON.stringify([agent.model, level, agent.webSearch]),
});
export const sameBasis = (a: PlanBasis, b: PlanBasis): boolean => a.calls === b.calls && a.settings === b.settings;
/** The level a run of `agent` in `lane` is made at (`forOthers`: its level for others or for replies nobody asked for). */
export const levelOf = (agent: AgentRow, lane: Lane, forOthers: boolean): AgentRow["reasoning"] => (forOthers ? othersWanted(agent, lane) : agent.reasoning);

/** The lane alone includes the owner's calls in groups. The conversation alone includes errand
 * reports. The private activity tools, and a recording in the owner's own chat, require the actual owner asking here. */
export function ownerTurn(
  inSite: boolean, place: Place, ownerId: string,
  state: Pick<RunState, "lane" | "caller_id" | "triggered_by" | "call_seqs" | "greets" | "confirms" | "told" | "group_turn" | "errand_id">,
): boolean {
  return inSite && place === "own" && state.lane === "own" && state.caller_id === ownerId &&
    state.triggered_by === "human" && (state.call_seqs?.length ?? 0) > 0 && !state.greets && !state.confirms &&
    !state.told && !state.group_turn && state.errand_id === null;
}

/** The provisional mark covers a turn that never gets as far as its model. For the
 * attempt itself, give that fact just once, in the form that asks for the missing action. */
export function finishAction(entries: ContextEntry[], places: number[], mark: string | null) {
  const last = entries.at(-1);
  if (last?.role === "assistant" && last.after === afterClaim("action").after) delete last.after;
  entries.push(labelledEntry({ role: "user", text: FOLLOW_UP, attachments: [], created: true }, null, mark));
  places.push(0);
}

/**
 * Whether a reply is told of its Agent's look (task L3; design docs/design/2026-12-07-agent-look.md §4, with the controller's ruling of
 * 2026-12-07), decided once at its preparation: ONLY a human-facing reply — its owner's own conversation, a person's one-to-one chat with
 * it, a group reply that answers at least one person's call (`triggered_by` is `human` while any is left: runs.ts; a reply nobody asked
 * for is queued on a person's message alone). Never a greeting, a hello or a confirmation's reply (nobody asked anything), a told reply
 * (its owner's tell, answering no one), any errand run (its row names an errand: opening, step, answer, extension, report, end report —
 * whose own plans never read it either), an Agent↔Agent chat, nor a group reply only Agents called. A `private` look (a held Agent's
 * upload) is its owner's alone: their own conversation only. Nor when a person reading the conversation may not see the look
 * (`readers`: a group member blocked either way; review LOOK-3). Nothing of another Agent's look is ever read.
 */
function lookHere(
  state: Pick<RunState, "look" | "errand_id" | "greets" | "confirms" | "told" | "triggered_by">,
  place: "own" | "group" | "social",
  told: boolean,
  other: "human" | "agent" | null,
): boolean {
  if (state.look == null || !state.look.readers || state.errand_id !== null || state.greets || state.confirms || state.told || told) return false;
  if (place === "own") return true;
  if (state.look.state !== "shown") return false;
  return place === "group" ? state.triggered_by === "human" : other === "human";
}

export function replyLook(state: RunState, place: Place, told: boolean, other: "human" | "agent" | null) {
  const look = lookHere(state, place, told, other) ? lookPassage(state.look ?? null) : "";
  return { look, groupLook: place === "group" && look !== "" ? { groupLook: true as const } : {} };
}

/** A new Agent's first reply in its own conversation whose owner gave it a persona at creation: a hello (`helloLine`), not the set-up. */
export const isHello = (state: Pick<RunState, "greets">, agent: { persona: string }, place: string): boolean => state.greets && place === "own" && agent.persona !== "";
/**
 * An external run's plan source: its product's profile, at ratio 1 (nothing is learned of a model the site cannot see), offered no tools.
 * An Agent that cannot reply (`canReply`, §2.2: not bound — its connection revoked, or no `external_agents` row) has none: as an in-site
 * Agent without a model, its run ends `model_gone` (S1 fix round 1, C3).
 */
export const profileSource = (profile: ExternalProfile): PlanSource<ExternalProfile> => ({
  resolve: async (_t, agent) => (canReply(agent) ? profile : null),
  ratio: async () => ({ key: "", learned: { ratio: 1, added: 0 } }),
  tools: () => false,
});
/**
 * The plan's model as context.ts `loadContext` types it (`Pick<Resolved, …"call">`): it reads only `call.maxOutputTokens` of the call
 * (written need, S1: narrow that parameter to `Plannable` and drop this).
 */
export const asPlanned = (m: Plannable): Pick<Resolved, "contextTokens" | "vision" | "call"> => m as unknown as Pick<Resolved, "contextTokens" | "vision" | "call">;

/**
 * Whose local time a run is told (task TZ; the owner's decision of 2026-12-07): the person it is ANSWERING, by its row alone. A reply: its
 * caller (`caller_id`, decided once as its call was accepted — its owner in the owner's own conversation, the person in a social
 * conversation, in a group the person behind the call it answers); a reply with nobody's call (proactive, or relayed from one): its owner.
 * An errand's turn X writes to the other side (`opening`, `step`, `extension`): to a PERSON, that person's; to an Agent, the asking owner's
 * (the whole Agent↔Agent conversation is in the asker's day, as Y's `answer` — its caller — is). A `report`: its own owner's (each side
 * reports to its own). One zone a run: everything it is told of "now" and every date its tools give are in it.
 */
export function hearerOf(
  ownerId: string,
  state: { caller_id: string | null; errand_step: ErrandStep | null },
  errand: Pick<ErrandRow, "ownerId" | "targetOwnerId" | "targetKind"> | null,
): string {
  const step = state.errand_step;
  if (errand !== null && (step === "opening" || step === "step" || step === "extension")) return isPerson(errand) ? errand.targetOwnerId : errand.ownerId;
  if (step === "report") return ownerId;
  return state.caller_id ?? ownerId;
}

/**
 * Whether the assignment of automatic retry `run` was answered already (limits redesign [C2]): another attempt of its own chain —
 * the original run `original`, or another of its retries — posted its reply (`client_txn` its id; an acknowledgement is no reply).
 * Matched on the assignment, never on "the Agent posted something later": assignments are disjoint, so no other run answers its calls.
 */
export async function answeredSince(t: Tx, run: RunTicket, original: string): Promise<boolean> {
  const { rowCount } = await t.query(
    `select 1 from messages m
      where m.conversation_id = $1 and m.sender_id = $2 and m.kind = 'text'
        and m.client_txn in (select x.id::text from agent_runs x where (x.id = $3 or x.retry_of = $3) and x.id <> $4)
      limit 1`,
    [run.conversationId, run.agentId, original, run.id],
  );
  return rowCount !== 0;
}


/** The texts of the notes and hearsay a run was shown (what its web search's query guard compares a query with). */
export const shownTexts = (notes: PromptNotes): string[] => [...[...notes.owner, ...notes.self, ...notes.hearsay].map((n) => n.text), ...(notes.manners ?? [])];
