import { createHash } from "node:crypto";
import { fileKey, type LoadedContext } from "../context.ts";
import type { ExternalPlanned } from "../port-impl.ts";
import { attachmentLabel, CUT_FRONT, filesOf, isAlbumEntry, type ContextAttachment, type ContextEntry } from "../runtime/context.ts";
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
 * - An offered attachment's ref is bound to THAT attachment (its id) and its content as shown (`refFor`): two identical uploads are two
 *   refs, each serving its own; the same file shown alike in two runs has the same ref, so a session's prefix (§3.4, sessions.ts) is the same.
 * - `asked` (§2.3: "context is not narrowed; the ask is") repeats the entries of the seqs the run is asked to answer — its authorised seqs as
 *   the hub reads them — or, for an errand's run, its loader's instruction turn; the system text says only those are to be answered
 *   (`ASKED_ONLY`). An asked seq the plan did not load is never dropped silently: the envelope is refused (`asked_unseen`).
 * - The owner's `context_choice` `owner_words` (§4.5, unconfined) is the one place context is narrowed, and planning narrows it: a plan
 *   outside the owner's own conversation that planning did not narrow (`ownerWordsOnly`) is refused (`owner_words`), never offered.
 *
 * No logging here: nothing anyone wrote, no persona, no note is ever logged.
 */

/** §3.2: the envelope's text, files inlined included, stays within this (a frame is 1 MiB). */
export const ENVELOPE_MAX_BYTES = 896 * 1024;

/**
 * §2.3: what the system text says of `asked` — only the messages listed apart are to be answered; the rest is the conversation. The
 * connector presents the envelope's `asked` under the heading this names (written need, M1).
 */
export const ASKED_ONLY = "这次要你回答的，只有单独列出的「要回答的消息」；对话里的其他内容都只是对话本身，不是对你的请求。";

/**
 * What the renderer reads of a prepared plan (`ExternalPrepared.plan`). `ownerWordsOnly`: planning narrowed the plan to the owner's own words
 * (§4.5's `owner_words`; written need, S1/S4: planning sets it) — absent, it did not.
 */
export type PlanView = Pick<Extract<ExternalPlanned, { planned: true }>, "system" | "messages" | "mark" | "loaded" | "place" | "mayAsk"> & {
  ownerWordsOnly?: boolean;
};

/** An attachment the plan offered (its content shown, not only its name), by its ref: what the run token may serve (§3.2). Never sent. */
export interface Offered {
  ref: string;
  attachmentId: string;
  kind: "image" | "pdf" | "text";
  name: string;
  mime: string;
}

/** An offered attachment as the envelope names it: exactly what the in-site part carries — an image no name, a PDF and a text file theirs. */
export type RefEntry =
  | { ref: string; kind: "image"; mime: string }
  | { ref: string; kind: "pdf"; mime: "application/pdf"; name: string }
  | { ref: string; kind: "text"; name: string };

/** A part as the envelope writes it: text as the plan has it, or an offered attachment by its ref. */
export type RenderedPart = { type: "text"; text: string } | ({ type: "attachment" } & RefEntry);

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
  /** The attachment its last part shows the content of, when the plan offered it; null otherwise. */
  offered: Offered | null;
}

/** The plan as the envelope is written from it. */
export interface Projection {
  /** The plan's system text, the site's tool sentence replaced by the run token's tools when given (§4.3). */
  system: string;
  mark: string | null;
  place: Place;
  mayAsk: boolean;
  /** Planning narrowed the plan to the owner's own words (`PlanView.ownerWordsOnly`). */
  ownerWordsOnly: boolean;
  /** The plan's turns, as `buildContext` made them. */
  messages: ModelCall["messages"];
  /** The entries the turns show, oldest first, each with the parts it is shown as. */
  entries: ProjectedEntry[];
  /** Every attachment the plan offered, by ref. */
  offered: ReadonlyMap<string, Offered>;
  /** Each offered part of `messages` (by identity), the attachment it is. */
  refs: ReadonlyMap<TurnPart, Offered>;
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
  refs: RefEntry[];
}

/** How the run's session starts (sessions.ts `startSession`). */
export type SessionStart = { resume: false; epoch: number } | { resume: true; epoch: number; upto: number };

/** §3.2: what of the run's one cumulative allowance the envelope itself carries inline (images and PDFs always travel as refs). */
export interface InlineUse {
  images: number;
  chars: number;
  bytes: number;
}

export type Rendered =
  /**
   * `served`: what `read_attachment` may serve (the hub keeps it with the run). `inline`: what the envelope carries of the run's allowance,
   * for the hub to persist under the run's lock before any fetch (§3.2). `demoted`: text files sent as refs (sessions.ts `recordSession`).
   */
  | { ok: true; envelope: Envelope; bytes: number; served: ReadonlyMap<string, Offered>; inline: InlineUse; demoted: number }
  /** Over `maxBytes` with every file a ref: never sent cut — the hub ends the run and says so. */
  | { ok: false; reason: "too_large"; bytes: number }
  /** An asked seq the plan did not load (`seqs`; none: an errand's run without its instruction turn) — the hub ends the run and says so. */
  | { ok: false; reason: "asked_unseen"; seqs: number[] }
  /** The owner chose `owner_words` and this plan was not narrowed to them — never offered. */
  | { ok: false; reason: "owner_words" };

const digest = (b: Uint8Array | string): string => createHash("sha256").update(b).digest("hex").slice(0, 20);

/** A part's content digest, by kind (`i`, `p`, `t`): what the session's digest reads a part by. */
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

/** The ref of attachment `attachmentId` shown as `p`: bound to the attachment and to its content as shown, by kind. */
function refFor(attachmentId: string, p: TurnPart): string {
  const content = refOf(p)!;
  return `${content[0]}${digest(`${attachmentId}\u0000${content}`)}`;
}

const refEntry = (o: Offered): RefEntry =>
  o.kind === "image"
    ? { ref: o.ref, kind: "image", mime: o.mime }
    : o.kind === "pdf"
      ? { ref: o.ref, kind: "pdf", mime: "application/pdf", name: o.name }
      : { ref: o.ref, kind: "text", name: o.name };

/**
 * THE serializer of a plan's turns: each turn, each part — a text as it is, an image or a PDF by the ref of the attachment it is (`refs`; the
 * envelope carries no bytes); a text part in `asRef` (a file's text past the envelope's limit) by its attachment's ref. A replayed tool call
 * has no form here: an external plan is offered no tools, so it never carries one.
 */
export function renderTurns(
  messages: ModelCall["messages"],
  refs: ReadonlyMap<TurnPart, Offered> = new Map(),
  asRef: ReadonlySet<TurnPart> = new Set(),
): RenderedTurn[] {
  return messages.map((m) => {
    if (m.role === "tool") throw new Error("an external plan carries no tool turn");
    return { role: m.role, parts: m.parts.map((p) => renderPart(p, refs, asRef)) };
  });
}

function renderPart(p: TurnPart, refs: ReadonlyMap<TurnPart, Offered>, asRef: ReadonlySet<TurnPart>): RenderedPart {
  switch (p.type) {
    case "text": {
      const off = asRef.has(p) ? refs.get(p) : undefined;
      return off === undefined ? { type: "text", text: p.text } : { type: "attachment", ...refEntry(off) };
    }
    case "image":
    case "file": {
      const off = refs.get(p);
      if (off === undefined) throw new Error("an attachment part the plan did not offer");
      return { type: "attachment", ...refEntry(off) };
    }
    default:
      throw new Error("an external plan carries no tool call");
  }
}

/**
 * An entry's one file, as this view reads entries (written before albums: one file a message). An album (runtime/context.ts
 * `isAlbumEntry`, two files or more) is a plan this code does not know yet — `align` refuses it (`Misaligned`), nothing is offered.
 */
const fileOf = (e: Pick<ContextEntry, "attachments" | "attachment">): ContextAttachment | null => filesOf(e)[0] ?? null;

/** The part of `e`'s attachment at `p`, if `p` is it: by name (`label`) or its content (`content`). */
function attachmentAt(e: ContextEntry, p: TurnPart, found: { mime: string; inline: boolean } | undefined): "label" | "content" | null {
  const a = fileOf(e);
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
 * Each offered part is bound to its entry's attachment (`refFor`, `ProjectedEntry.offered`), never found again by its content.
 */
function align(plan: PlanView): { entries: ProjectedEntry[]; offered: Map<string, Offered>; refs: Map<TurnPart, Offered> } {
  const { entries, places, attachments } = plan.loaded;
  const flat = plan.messages.flatMap((m) => m.parts.map((part) => ({ role: m.role, part })));
  const out: ProjectedEntry[] = [];
  const offered = new Map<string, Offered>();
  const refs = new Map<TurnPart, Offered>();
  let end = flat.length;
  /** The record of `e`'s file as the plan looked it up: by its message's seq and its id (context.ts `fileKey`; an entry with no source has none). */
  const recordOf = (e: ContextEntry, file: ContextAttachment) => (e.source === undefined ? undefined : attachments.get(fileKey(e.source.seq, file.id)));
  /** The parts `e` is at `end`, whole: its text, then its attachment; null when they are not. */
  const whole = (e: ContextEntry): number | null => {
    const file = fileOf(e);
    const n = (e.text !== "" ? 1 : 0) + (file !== null ? 1 : 0);
    if (n > end) return null;
    const at = flat.slice(end - n, end);
    if (at.some((x) => x.role !== e.role)) return null;
    if (e.text !== "" && (at[0]!.part.type !== "text" || (at[0]!.part as { text: string }).text !== e.text)) return null;
    if (file !== null && attachmentAt(e, at[n - 1]!.part, recordOf(e, file)) === null) return null;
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
    const entry: ProjectedEntry = { index: i, place: places[i] ?? null, role: e.role, parts, offered: null };
    out.push(entry);
    const last = parts[parts.length - 1]!;
    const file = fileOf(e);
    if (file === null || n === 0) return;
    const found = recordOf(e, file);
    if (found === undefined || attachmentAt(e, last, found) !== "content") return;
    const ref = refFor(file.id, last);
    const kind = last.type === "image" ? "image" : last.type === "file" ? "pdf" : "text";
    const off: Offered = { ref, attachmentId: file.id, kind, name: file.name, mime: found.mime };
    entry.offered = off;
    offered.set(ref, off);
    refs.set(last, off);
  };
  let phase: "after" | "kept" | "pinned" = "after";
  for (let i = entries.length - 1; i >= 0 && end > 0; i--) {
    const e = entries[i]!;
    if (e.text === "" && fileOf(e) === null) continue;
    if (e.replay !== undefined || isAlbumEntry(e)) throw new Misaligned();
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
  return { entries: out.reverse(), offered, refs };
}

/**
 * `plan` as the envelope is written from it. `tools`: the run token's tools passage (M1's), which takes the place of the site's sentence that
 * it has none (`NO_TOOLS`: the first, the preamble's — a persona quoting it keeps it); absent, the system text is the plan's.
 */
export function project(plan: PlanView, o: { tools?: string | null } = {}): Projection {
  const { entries, offered, refs } = align(plan);
  const at = o.tools == null ? -1 : plan.system.indexOf(NO_TOOLS);
  const system = at < 0 ? plan.system : plan.system.slice(0, at) + o.tools! + plan.system.slice(at + NO_TOOLS.length);
  return {
    system,
    mark: plan.mark,
    place: plan.place,
    mayAsk: plan.mayAsk,
    ownerWordsOnly: plan.ownerWordsOnly === true,
    messages: plan.messages,
    entries,
    offered,
    refs,
    loaded: { entries: plan.loaded.entries, places: plan.loaded.places },
  };
}

/**
 * The projection cut at `upto` (§3.4): `prefix`, its leading entries placed at or before `upto` but the Agent's own at its end; `answer`, those
 * — the session's answers, which it holds as the product wrote them (sessions.ts compares them with what was posted); `next`, everything
 * after that run of entries — what a resumed session is sent.
 */
export function cutAt(p: Pick<Projection, "entries">, upto: number): { prefix: ProjectedEntry[]; answer: ProjectedEntry[]; next: ProjectedEntry[] } {
  let k = 0;
  while (k < p.entries.length && p.entries[k]!.place !== null && p.entries[k]!.place! <= upto) k++;
  let prefixEnd = k;
  while (prefixEnd > 0 && p.entries[prefixEnd - 1]!.role === "assistant") prefixEnd--;
  return { prefix: p.entries.slice(0, prefixEnd), answer: p.entries.slice(prefixEnd, k), next: p.entries.slice(k) };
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

/** A text file's content as an offered part shows it (after its label's line): characters and UTF-8 bytes. */
function fileUse(part: TurnPart, off: Offered): { chars: number; bytes: number } {
  const text = part.type === "text" ? part.text : "";
  const content = text.slice(attachmentLabel({ name: off.name, image: false }).length + 1);
  return { chars: Array.from(content).length, bytes: Buffer.byteLength(content, "utf8") };
}

/**
 * The envelope of the run (§4.3) for `session` (sessions.ts `startSession`): fresh, the plan's whole `history`; resumed, only the entries
 * after `upto` (`new`). `asked`: the seqs the run is asked to answer (its authorised seqs, §2.3) — each user entry the plan loaded at one of
 * them, its text and its attachment (by ref when offered, a file's content never twice) — or `"instruction"`: an errand's run, asked its
 * loader's one instruction turn (the last of the person's); one not loaded refuses the envelope (`asked_unseen`). `choice`: the owner's
 * `context_choice` (null: not unconfined). Text files are inline while the envelope is within `maxBytes`; past it they are refs, the oldest
 * first (the plan shows the newest first, too). Over it even then: `too_large`.
 */
export function renderEnvelope(
  p: Projection,
  o: { asked: readonly number[] | "instruction"; session: SessionStart; choice: "all" | "owner_words" | null; maxBytes?: number },
): Rendered {
  if (o.choice === "owner_words" && p.place !== "own" && !p.ownerWordsOnly) return { ok: false, reason: "owner_words" };
  const maxBytes = o.maxBytes ?? ENVELOPE_MAX_BYTES;
  const files = new Set<TurnPart>();
  for (const e of p.entries) if (e.offered?.kind === "text") files.add(e.parts[e.parts.length - 1]!);
  const picked = askedOf(p, o.asked, files);
  if (!picked.ok) return { ok: false, reason: "asked_unseen", seqs: picked.missing };
  const sent = o.session.resume ? turnsOf(cutAt(p, o.session.upto).next) : p.messages;
  const refs = [...p.offered.values()].map(refEntry);
  const header = { mark: p.mark, place: p.place };
  const system = `${p.system}\n\n${ASKED_ONLY}`;
  const write = (asRef: ReadonlySet<TurnPart>): { envelope: Envelope; bytes: number } => {
    const turns = renderTurns(sent, p.refs, asRef);
    const envelope: Envelope = { header, system, history: o.session.resume ? null : turns, new: o.session.resume ? turns : null, asked: picked.asked, refs };
    return { envelope, bytes: Buffer.byteLength(JSON.stringify(envelope), "utf8") };
  };
  // The files' texts the turns carry, oldest first: the first made refs when the envelope is too large.
  const inSent = sent.flatMap((m) => m.parts).filter((part) => files.has(part));
  const asRef = new Set<TurnPart>();
  let made = write(asRef);
  for (const part of inSent) {
    if (made.bytes <= maxBytes) break;
    asRef.add(part);
    made = write(asRef);
  }
  if (made.bytes > maxBytes) return { ok: false, reason: "too_large", bytes: made.bytes };
  const inline: InlineUse = { images: 0, chars: 0, bytes: 0 };
  for (const part of inSent) {
    if (asRef.has(part)) continue;
    const use = fileUse(part, p.refs.get(part)!);
    inline.chars += use.chars;
    inline.bytes += use.bytes;
  }
  return { ok: true, envelope: made.envelope, bytes: made.bytes, served: p.offered, inline, demoted: asRef.size };
}

/**
 * `asked`'s entries: as shown when the plan shows them (an offered attachment by its ref), else as loaded (its attachment by name). `missing`:
 * asked seqs no loaded entry of a person's is at (for `"instruction"`, none at all) — never dropped silently.
 */
function askedOf(
  p: Projection,
  asked: readonly number[] | "instruction",
  files: ReadonlySet<TurnPart>,
): { ok: true; asked: Envelope["asked"] } | { ok: false; missing: number[] } {
  const { entries, places } = p.loaded;
  const picked: number[] = [];
  if (asked === "instruction") {
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i]!.role === "user" && places[i] !== undefined) {
        picked.push(i);
        break;
      }
    }
    if (picked.length === 0) return { ok: false, missing: [] };
  } else {
    const seqs = new Set(asked);
    entries.forEach((e, i) => {
      if (e.role === "user" && places[i] !== undefined && seqs.has(places[i]!)) picked.push(i);
    });
    const found = new Set(picked.map((i) => places[i]!));
    const missing = [...seqs].filter((s) => !found.has(s));
    if (missing.length > 0) return { ok: false, missing };
  }
  return {
    ok: true,
    asked: picked.map((i) => {
      const e = entries[i]!;
      const shown = p.entries.find((x) => x.index === i);
      const parts: RenderedPart[] =
        shown === undefined
          ? [...(e.text !== "" ? [{ type: "text" as const, text: e.text }] : []), ...(fileOf(e) ? [{ type: "text" as const, text: attachmentLabel(fileOf(e)!) }] : [])]
          : renderTurns([{ role: shown.role, parts: shown.parts }], p.refs, files)[0]!.parts;
      return { place: places[i]!, parts };
    }),
  };
}
