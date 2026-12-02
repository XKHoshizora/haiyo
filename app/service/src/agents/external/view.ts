import { createHash } from "node:crypto";
import type { LoadedContext } from "../context.ts";
import type { ExternalPlanned } from "../port-impl.ts";
import { attachmentLabel, CUT_FRONT, type ContextEntry } from "../runtime/context.ts";
import { NO_TOOLS } from "../runtime/prompt.ts";
import type { ModelCall, TurnPart } from "../../models/gateway.ts";
import type { Place } from "../../social/place.ts";

/**
 * External Agents (design 2026-12-01 revision 4, §3.1, §3.2, §4.3; task S5): THE RENDERER. It renders, never computes: what an external
 * Agent is given is the plan the in-site path makes (`DbAgentPort.prepareExternalRun` → `planIn`'s `LoadedContext` and `buildContext`'s
 * turns, from the product's profile), written as the envelope's text. Nothing here chooses, cuts, orders or filters what the plan chose;
 * it only writes it, and says which attachment each offered part is (`project`), so the run's token may serve exactly those (§3.2).
 *
 * - `renderTurns` is THE serializer of a plan's turns: the fresh envelope's `history` is `renderTurns` of the plan's own messages, and the
 *   parity test applies it to the in-site call of the same rows (§3.1 T) — equal, but for §3.2's one named difference: a text file past the
 *   envelope's 896 KiB travels as a ref.
 * - An offered attachment's ref is its content's digest (`refOf`): the same file shown alike in two runs has the same ref, so a session's
 *   prefix (§3.4, sessions.ts) is the same.
 * - `asked` (§2.3: "context is not narrowed; the ask is") repeats the entries of the seqs the run is asked to answer — its authorised seqs as
 *   the hub reads them — or, for an errand's run, its loader's instruction turn.
 *
 * No logging here: nothing anyone wrote, no persona, no note is ever logged.
 */

/** §3.2: the envelope's text, files inlined included, stays within this (a frame is 1 MiB). */
export const ENVELOPE_MAX_BYTES = 896 * 1024;

/** What the renderer reads of a prepared plan (`ExternalPrepared.plan`). */
export type PlanView = Pick<Extract<ExternalPlanned, { planned: true }>, "system" | "messages" | "mark" | "loaded" | "place" | "mayAsk">;

/** An attachment the plan offered (its content shown, not only its name), by its ref: what the run token may serve (§3.2). */
export interface Offered {
  ref: string;
  attachmentId: string;
  kind: "image" | "pdf" | "text";
  name: string;
  mime: string;
}

/** A part as the envelope writes it: text as the plan has it, or an offered attachment by its ref. */
export type RenderedPart =
  | { type: "text"; text: string }
  | { type: "attachment"; ref: string; kind: "image"; mime: string }
  | { type: "attachment"; ref: string; kind: "pdf"; mime: "application/pdf"; name: string }
  | { type: "attachment"; ref: string; kind: "text"; name: string };

export interface RenderedTurn {
  role: "user" | "assistant";
  parts: RenderedPart[];
}

/** One entry of the plan as it is shown: where it belongs (`LoadedContext.places`; null: an entry added after, a greeting's turn), its parts. */
export interface ProjectedEntry {
  /** Its index in `LoadedContext.entries`. */
  index: number;
  place: number | null;
  role: "user" | "assistant";
  parts: TurnPart[];
}

/** The plan as the envelope is written from it. */
export interface Projection {
  /** The plan's system text, the site's tool sentence replaced by the run token's tools when given (§4.3). */
  system: string;
  mark: string | null;
  place: Place;
  mayAsk: boolean;
  /** The plan's turns, as `buildContext` made them. */
  messages: ModelCall["messages"];
  /** The entries the turns show, oldest first, each with the parts it is shown as. */
  entries: ProjectedEntry[];
  /** Every attachment the plan offered, by ref. */
  offered: ReadonlyMap<string, Offered>;
  /** The entries the plan loaded (for `asked`: a call it did not show is named as loaded). */
  loaded: Pick<LoadedContext, "entries" | "places">;
}

/** What the envelope is (§4.3). `history` on a fresh session, `new` on a resumed one (§3.4); never both. */
export interface Envelope {
  header: { mark: string | null; place: Place };
  system: string;
  history: RenderedTurn[] | null;
  new: RenderedTurn[] | null;
  asked: Array<{ place: number; parts: RenderedPart[] }>;
  refs: Array<Omit<Offered, "attachmentId">>;
}

/** How the run's session starts (sessions.ts `startSession`). */
export type SessionStart = { resume: false; epoch: number } | { resume: true; epoch: number; upto: number };

export type Rendered =
  | { ok: true; envelope: Envelope; bytes: number; served: ReadonlyMap<string, Offered> }
  /** Over `maxBytes` with every file a ref: never sent cut — the hub ends the run and says so. */
  | { ok: false; reason: "too_large"; bytes: number };

const digest = (b: Uint8Array | string): string => createHash("sha256").update(b).digest("hex").slice(0, 20);

/** An offered part's ref: its content's digest, by kind (`i`, `p`, `t`). */
export function refOf(p: TurnPart): string | null {
  switch (p.type) {
    case "image":
      return `i${digest(p.data)}`;
    case "file":
      return `p${digest(p.data)}`;
    case "text":
      return `t${digest(p.text)}`;
    default:
      return null;
  }
}

/**
 * THE serializer of a plan's turns: each turn, each part — a text as it is, an image or a PDF by its ref (the envelope carries no bytes);
 * a text part in `asRef` (a file's text past the envelope's limit) by its ref and its file's name. A replayed tool call has no form here: an
 * external plan is offered no tools, so it never carries one.
 */
export function renderTurns(messages: ModelCall["messages"], asRef: ReadonlyMap<TurnPart, string> = new Map()): RenderedTurn[] {
  return messages.map((m) => {
    if (m.role === "tool") throw new Error("an external plan carries no tool turn");
    return { role: m.role, parts: m.parts.map((p) => renderPart(p, asRef)) };
  });
}

function renderPart(p: TurnPart, asRef: ReadonlyMap<TurnPart, string>): RenderedPart {
  switch (p.type) {
    case "text": {
      const name = asRef.get(p);
      return name === undefined ? { type: "text", text: p.text } : { type: "attachment", ref: refOf(p)!, kind: "text", name };
    }
    case "image":
      return { type: "attachment", ref: refOf(p)!, kind: "image", mime: p.mime };
    case "file":
      return { type: "attachment", ref: refOf(p)!, kind: "pdf", mime: p.mime, name: p.name };
    default:
      throw new Error("an external plan carries no tool call");
  }
}

/** The part of `e`'s attachment at `p`, if `p` is it: by name (`label`) or its content (`content`). */
function attachmentAt(e: ContextEntry, p: TurnPart, found: { mime: string; inline: boolean } | undefined): "label" | "content" | null {
  const a = e.attachment;
  if (a === null) return null;
  const label = attachmentLabel(a);
  switch (p.type) {
    case "text":
      if (p.text === label) return "label";
      return !a.image && p.text.startsWith(`${label}\n`) ? "content" : null;
    case "image":
      return a.image && found?.inline === true && found.mime === p.mime ? "content" : null;
    case "file":
      return !a.image && p.name === a.name && found?.mime === "application/pdf" ? "content" : null;
    default:
      return null;
  }
}

class Misaligned extends Error {
  constructor() {
    super("the plan's turns are not its entries as ContextPlan keeps them");
    this.name = "Misaligned";
  }
}

/**
 * The entries `plan`'s turns show, and the attachments it offered. `buildContext`'s turns do not say which entry a part is, so they are
 * read back against the entries by `ContextPlan`'s own rule of what it keeps (runtime/context.ts): from the newest, the Agent's own
 * messages after the person's newest are not shown; the person's newest always is (whole, or cut from the front: `CUT_FRONT`, no
 * attachment); then each older entry whole while they fit — and once one did not, only a PINNED call is shown, whole or cut. Walking
 * backwards, an entry that is not the next part is one the plan left out: from there only pinned entries are read, so a part is never taken
 * for an older entry of the same look the plan left out. Anything else is a plan this code does not know: it throws, nothing is offered.
 */
function align(plan: PlanView): { entries: ProjectedEntry[]; offered: Map<string, Offered> } {
  const { entries, places, attachments } = plan.loaded;
  const flat = plan.messages.flatMap((m) => m.parts.map((part) => ({ role: m.role, part })));
  const out: ProjectedEntry[] = [];
  const offered = new Map<string, Offered>();
  let end = flat.length;
  /** The parts `e` is at `end`, whole: its text, then its attachment; null when they are not. */
  const whole = (e: ContextEntry): number | null => {
    const n = (e.text !== "" ? 1 : 0) + (e.attachment !== null ? 1 : 0);
    if (n > end) return null;
    const at = flat.slice(end - n, end);
    if (at.some((x) => x.role !== e.role)) return null;
    if (e.text !== "" && (at[0]!.part.type !== "text" || (at[0]!.part as { text: string }).text !== e.text)) return null;
    if (e.attachment !== null && attachmentAt(e, at[n - 1]!.part, attachments.get(e.attachment.id)) === null) return null;
    return n;
  };
  const cut = (e: ContextEntry): number | null => {
    const last = flat[end - 1];
    return last !== undefined && last.role === e.role && last.part.type === "text" && last.part.text.startsWith(CUT_FRONT) ? 1 : null;
  };
  const take = (i: number, n: number): void => {
    const e = entries[i]!;
    const parts = flat.slice(end - n, end).map((x) => x.part);
    end -= n;
    out.push({ index: i, place: places[i] ?? null, role: e.role, parts });
    const last = parts[parts.length - 1]!;
    if (e.attachment === null || n === 0) return;
    const found = attachments.get(e.attachment.id);
    if (found === undefined || attachmentAt(e, last, found) !== "content") return;
    const ref = refOf(last)!;
    const kind = last.type === "image" ? "image" : last.type === "file" ? "pdf" : "text";
    offered.set(ref, { ref, attachmentId: e.attachment.id, kind, name: e.attachment.name, mime: found.mime });
  };
  let phase: "after" | "kept" | "pinned" = "after";
  for (let i = entries.length - 1; i >= 0 && end > 0; i--) {
    const e = entries[i]!;
    if (e.text === "" && e.attachment === null) continue;
    if (e.replay !== undefined) throw new Misaligned();
    if (phase === "after") {
      if (e.role !== "user") continue;
      phase = "kept";
      const n = whole(e) ?? cut(e);
      if (n === null) throw new Misaligned();
      take(i, n);
      continue;
    }
    if (phase === "pinned" && e.pinned !== true) continue;
    const n = whole(e) ?? (e.pinned === true ? cut(e) : null);
    if (n !== null) take(i, n);
    else if (e.pinned === true) throw new Misaligned();
    else phase = "pinned";
  }
  if (end > 0) throw new Misaligned();
  return { entries: out.reverse(), offered };
}

/**
 * `plan` as the envelope is written from it. `tools`: the run token's tools passage (M1's), which takes the place of the site's sentence that
 * it has none (`NO_TOOLS`: the first, the preamble's — a persona quoting it keeps it); absent, the system text is the plan's.
 */
export function project(plan: PlanView, o: { tools?: string | null } = {}): Projection {
  const { entries, offered } = align(plan);
  const at = o.tools == null ? -1 : plan.system.indexOf(NO_TOOLS);
  const system = at < 0 ? plan.system : plan.system.slice(0, at) + o.tools! + plan.system.slice(at + NO_TOOLS.length);
  return {
    system,
    mark: plan.mark,
    place: plan.place,
    mayAsk: plan.mayAsk,
    messages: plan.messages,
    entries,
    offered,
    loaded: { entries: plan.loaded.entries, places: plan.loaded.places },
  };
}

/**
 * The projection cut at `upto` (§3.4): `prefix`, its leading entries placed at or before `upto` but the Agent's own at its end (its answers,
 * which the product's session holds as it wrote them); `next`, everything after that run of entries — what a resumed session is sent.
 */
export function cutAt(p: Pick<Projection, "entries">, upto: number): { prefix: ProjectedEntry[]; next: ProjectedEntry[] } {
  let k = 0;
  while (k < p.entries.length && p.entries[k]!.place !== null && p.entries[k]!.place! <= upto) k++;
  let prefixEnd = k;
  while (prefixEnd > 0 && p.entries[prefixEnd - 1]!.role === "assistant") prefixEnd--;
  return { prefix: p.entries.slice(0, prefixEnd), next: p.entries.slice(k) };
}

/** Entries as turns: consecutive entries of one side are one turn, their parts in order (as `ContextPlan.build` joins them). */
function turnsOf(entries: readonly ProjectedEntry[]): ModelCall["messages"] {
  const out: ModelCall["messages"] = [];
  for (const e of entries) {
    const last = out[out.length - 1];
    if (last?.role === e.role) last.parts.push(...e.parts);
    else out.push({ role: e.role, parts: [...e.parts] });
  }
  return out;
}

/**
 * The envelope of the run (§4.3) for `session` (sessions.ts `startSession`): fresh, the plan's whole `history`; resumed, only the entries
 * after `upto` (`new`). `asked`: the seqs the run is asked to answer (its authorised seqs, §2.3) — each user entry the plan loaded at one of
 * them, its text and its attachment (by ref when offered, a file's content never twice) — or `"instruction"`: an errand's run, asked its
 * loader's one instruction turn (the last of the person's). Text files are inline while the envelope is within `maxBytes`; past it they are
 * refs, the oldest first (the plan shows the newest first, too). Over it even then: `too_large`.
 */
export function renderEnvelope(
  p: Projection,
  o: { asked: readonly number[] | "instruction"; session: SessionStart; maxBytes?: number },
): Rendered {
  const maxBytes = o.maxBytes ?? ENVELOPE_MAX_BYTES;
  const sent = o.session.resume ? turnsOf(cutAt(p, o.session.upto).next) : p.messages;
  const files = new Map<TurnPart, string>();
  for (const e of p.entries) {
    const last = e.parts[e.parts.length - 1];
    const ref = last === undefined ? null : refOf(last);
    const off = ref === null ? undefined : p.offered.get(ref);
    if (last !== undefined && last.type === "text" && off?.kind === "text" && off.ref === ref) files.set(last, off.name);
  }
  const asked = askedOf(p, o.asked);
  const refs = [...p.offered.values()].map(({ attachmentId: _id, ...r }) => r);
  const header = { mark: p.mark, place: p.place };
  const write = (asRef: ReadonlyMap<TurnPart, string>): { envelope: Envelope; bytes: number } => {
    const turns = renderTurns(sent, asRef);
    const envelope: Envelope = { header, system: p.system, history: o.session.resume ? null : turns, new: o.session.resume ? turns : null, asked, refs };
    return { envelope, bytes: Buffer.byteLength(JSON.stringify(envelope), "utf8") };
  };
  // The files' texts the turns carry, oldest first: the first made refs when the envelope is too large.
  const inSent = sent.flatMap((m) => m.parts).filter((part) => files.has(part));
  const asRef = new Map<TurnPart, string>();
  let made = write(asRef);
  for (const part of inSent) {
    if (made.bytes <= maxBytes) break;
    asRef.set(part, files.get(part)!);
    made = write(asRef);
  }
  if (made.bytes > maxBytes) return { ok: false, reason: "too_large", bytes: made.bytes };
  return { ok: true, envelope: made.envelope, bytes: made.bytes, served: p.offered };
}

/** `asked`'s entries: as shown when the plan shows them (an offered attachment by its ref), else as loaded (its attachment by name). */
function askedOf(p: Projection, asked: readonly number[] | "instruction"): Envelope["asked"] {
  const { entries, places } = p.loaded;
  const picked: number[] = [];
  if (asked === "instruction") {
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i]!.role === "user" && places[i] !== undefined) {
        picked.push(i);
        break;
      }
    }
  } else {
    const seqs = new Set(asked);
    entries.forEach((e, i) => {
      if (e.role === "user" && places[i] !== undefined && seqs.has(places[i]!)) picked.push(i);
    });
  }
  return picked.map((i) => {
    const e = entries[i]!;
    const shown = p.entries.find((x) => x.index === i);
    const parts: RenderedPart[] =
      shown === undefined
        ? [...(e.text !== "" ? [{ type: "text" as const, text: e.text }] : []), ...(e.attachment ? [{ type: "text" as const, text: attachmentLabel(e.attachment) }] : [])]
        : shown.parts.map((part) => {
            const ref = refOf(part);
            const off = ref === null ? undefined : p.offered.get(ref);
            return off !== undefined && part === shown.parts[shown.parts.length - 1] && e.attachment !== null
              ? renderPart(part, off.kind === "text" ? new Map([[part, off.name]]) : new Map())
              : renderPart(part, new Map());
          });
    return { place: places[i]!, parts };
  });
}
