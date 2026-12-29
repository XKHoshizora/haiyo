import { GROUP_CONTEXT_MESSAGES, loadContext, type ContextRun } from "../context.ts";
import { namesakesHere } from "../names.ts";
import { partTokens, type ContextEntry } from "../runtime/context.ts";
import { type Day, DayCost, dayLines } from "../runtime/days.ts";
import type { Resolved } from "../../models/resolve.ts";
import type { Queryable } from "../../db.ts";
import type { EarlierPage } from "../../mcp/server.ts";
import { nothingGiven, readLine } from "../given.ts";
import type { ExternalProfile } from "./profile.ts";
import type { FencedRun } from "./tokens.ts";
import { byName, type RenderedPart, type RenderedTurn } from "./view.ts";

/**
 * External Agents (wiring 2026-12-08, task X1b): `read_more`'s renderer — the EARLIER PART of a run's conversation, the window the MCP
 * endpoint hands it (mcp/server.ts: after the run's line, before where its envelope's history began and its last call), written as the
 * envelope's history is written.
 *
 * It computes nothing of its own about who may be shown what: the window is READ by the planner's own loader (`loadContext`, the run's
 * place, the Agent as reader, nothing after `before - 1` as `ContextRun.upTo` bounds a plan, a group's or a social conversation's
 * latest `GROUP_CONTEXT_MESSAGES` after `after`, an errand's person thread left out where the plan leaves it out) and labelled by it
 * with the RUN's mark — the one its envelope carries, never a new one. What differs from a plan, on purpose:
 * - no system text and no summary: a page is the messages themselves (the summary stood in for them in the envelope);
 * - EVERY FILE BY ITS NAME, never its content and never a ref: the run's token serves only what its envelope offered
 *   (`RunLedger.offered`, §3.2), and a page offers nothing new;
 * - the Agent's own replies at either end of a page are kept (a plan drops them there: a model call cannot begin or end with them; a page
 *   is read, not answered), so a page is cut only BETWEEN places: a message and the Agent's reply to it stay on one page, and `next` —
 *   the place the page begins at — loses neither;
 * - its room is the group's (`groupTokens`, AGENT_GROUP_CONTEXT_TOKENS: what of others' history one plan shows at most) in every place,
 *   and never more than the profile's own: one tool answer, not a context. The newest place is kept whole even past it (one message and
 *   its replies: bounded by what a message may be), so every call moves on.
 * Nothing is logged here.
 */

export interface EarlierOptions {
  profile: ExternalProfile;
  /** `Config.agentGroupContextTokens`. */
  groupTokens: number;
  /** A social conversation that can hold a person thread's tagged messages (port-impl.ts `planIn`'s `notThreads`). */
  notThreads: boolean;
  /** The clock the run's plan is dated on (port/planning.ts `hearerOf`): the days of a page are the envelope's. */
  timeZone: string;
}

/** The run's mark occurs in what the window shows: nothing is rendered (it could pass for a label). */
class MarkTaken extends Error {}

const NO_SYSTEM = { text: "", rest: "", passage: "" };

const tokensOf = (parts: readonly RenderedPart[]): number => parts.reduce((n, p) => n + (p.type === "text" ? partTokens({ type: "text", text: p.text }) : 0), 0);

/** The page of `window` (both ends exclusive) for `run`; `{text: "", next: null}` when it holds nothing; null when it cannot be rendered. */
export async function earlierPage(
  q: Queryable,
  run: Pick<FencedRun, "agentId" | "ownerId" | "conversationId" | "place" | "mark">,
  window: { after: number; before: number },
  o: EarlierOptions,
): Promise<EarlierPage | null> {
  const upTo = window.before - 1;
  if (upTo <= window.after) return { text: "", next: null };
  const away = run.place !== "own";
  if (away && run.mark === null) return null;
  const plan: ContextRun = {
    agentId: run.agentId,
    ownerId: run.ownerId,
    conversationId: run.conversationId,
    coversSeq: upTo,
    group: away ? {
      maxTokens: o.groupTokens, maxMessages: GROUP_CONTEXT_MESSAGES, after: window.after, calls: [],
      ...(run.place === "social" ? { place: "social" as const } : {}), namesakes: await namesakesHere(q, run.conversationId),
    } : null,
    planRatio: 1,
    summary: { stored: null, shown: null },
    upTo,
    timeZone: o.timeZone,
    answersNoCall: true,
    ...(o.notThreads ? { notThreads: true } : {}),
  };
  // The profile as the loader reads a model: its room and its output limit; no image is looked up (nothing of a file is shown).
  const resolved = { contextTokens: o.profile.contextTokens, vision: false, call: o.profile.call } as unknown as Pick<Resolved, "contextTokens" | "vision" | "call">;
  let drawn = false;
  const draw = (): string => {
    // The loader draws again only when the mark occurs in what it read: there is no other mark to give.
    if (drawn || run.mark === null) throw new MarkTaken();
    drawn = true;
    return run.mark;
  };
  let loaded;
  try {
    loaded = await loadContext(q, plan, resolved, () => NO_SYSTEM, draw);
  } catch (err) {
    if (err instanceof MarkTaken) return null;
    throw err;
  }
  // What the loader read, each entry at its place, inside the window only (whatever the loader's own bounds were: checked, not trusted).
  const placed = loaded.entries
    .map((entry: ContextEntry, i) => ({ place: loaded.places[i], role: entry.role, day: entry.day, parts: byName(entry), others: entry.others === true }))
    .filter((e): e is { place: number; role: "user" | "assistant"; day: Day | undefined; parts: RenderedPart[]; others: boolean } => e.place !== undefined && e.place > window.after && e.place < window.before && e.parts.length > 0);
  if (placed.length === 0) return { text: "", next: null };
  const room = Math.min(loaded.budget, o.groupTokens);
  const days = new DayCost(placed, 1);
  let from = placed.length;
  let used = 0;
  while (from > 0) {
    // One place at a time, newest first: a message and the Agent's replies to it.
    let start = from - 1;
    while (start > 0 && placed[start - 1]!.place === placed[from - 1]!.place) start--;
    const own = placed.slice(start, from).reduce((n, e) => n + tokensOf(e.parts), 0);
    const lines = days.take(Array.from({ length: from - start }, (_, i) => start + i), from < placed.length ? room - used - own : Infinity);
    if (lines === null) break;
    used += own + lines;
    from = start;
  }
  const turns: RenderedTurn[] = [];
  const given = nothingGiven();
  const page = placed.slice(from);
  const said = dayLines(page);
  for (const [i, e] of page.entries()) {
    if (e.role === "user") for (const p of e.parts) if (p.type === "text") readLine(given, p.text, e.others);
    const parts: RenderedPart[] = [...(said[i] ? [{ type: "text" as const, text: said[i] }] : []), ...e.parts];
    const last = turns[turns.length - 1];
    if (last?.role === e.role) last.parts.push(...parts);
    else turns.push({ role: e.role, parts });
  }
  return { text: JSON.stringify(turns), next: placed[from]!.place, given };
}
