import { randomUUID } from "node:crypto";
import type { LaunchBilling } from "../../connector/src/protocol/frames.ts";
import { composeMessage } from "../../connector/src/products/message.ts";
import { ANSWER_MAX_CHARS, onceMoreIfEmpty, REPLY_MS, withReminder, type FailCode, type Product, type RunEnd, type RunHandle, type RunInput } from "../../connector/src/products/product.ts";
import { isRecord, routeOf, type Block, type ModelReply, type ModelRequest, type Route, type ToolSchema } from "./protocol.ts";
import { RunSite, UNUSABLE_TEXT, type FetchLike } from "./site.ts";

/**
 * DEEPSEEK HARNESS AS A PRODUCT (docs/design/2026-12-11-dsh-desktop-plugin.md §1–§2): a run is a model call the plugin makes itself,
 * through DSH's model service on the owner's route — no session, no Agent, no mode, no workspace. THE LOOP: system = the envelope's
 * system text; one user message = the connector's `composeMessage`; tools = exactly the offer's tool names, their schemas read from the
 * site's run endpoint; on tool calls each is sent to the site's run endpoint with the run's token (only ever to the paired site's
 * origin), its text answer fed back; at most `MAX_ROUNDS` model calls; ONE reply deadline for the whole run (the site's 300 s); the
 * site's cancel aborts the call. The final text is the answer, cut at 8 000 characters and said; an empty answer is asked once more with
 * the connector's reminder (`onceMoreIfEmpty`). `start` never throws and its `done` never rejects: every end is a fixed code.
 */

/** How many model calls one answer may take (each a round: tools called, their answers read back). */
export const MAX_ROUNDS = 6;
/** The product id this plugin pairs as (the site's `external_agents.product`). */
export const PRODUCT_ID = "deepseek_harness";

/** One provider attempt through the main thread's model bridge (the tests stand in for it with the same shape). */
export type ModelCall = (request: ModelRequest, signal: AbortSignal) => Promise<ModelReply>;

export interface DshOptions {
  /** The paired site's origin: a run's tools are only ever called there (the token goes nowhere else). */
  site: string;
  model: ModelCall;
  /** The route the owner picked here, else the app's current default; null: none. */
  route(): Promise<Route | null>;
  fetch?: FetchLike;
  /** The reply time (default the site's 300 s). */
  replyMs?: number;
  /** Types and codes only. */
  onEvent?(e: { type: string; [field: string]: unknown }): void;
}

type Why = "cancelled" | "timeout";
/** A run's hold on itself: why it was stopped (null: running), and the one signal every call of it obeys. */
interface Ctl {
  why(): Why | null;
  signal: AbortSignal;
}
/** What one pass of the loop came to: an answer's text (not cut yet), or a failure. */
type Pass = { ok: true; text: string } | { ok: false; code: FailCode };

const fail = (code: FailCode): RunEnd => ({ ok: false, code });

export class DshProduct implements Product {
  private readonly o: DshOptions;
  constructor(o: DshOptions) {
    this.o = o;
  }

  /** (§4) Only the owner's own acts make it run: `subscription`, and `owner` (the owner's own acts on any Agent) — never a key. */
  canLaunch(billing: LaunchBilling): boolean {
    return billing === "subscription" || billing === "owner";
  }

  start(run: RunInput): RunHandle {
    const abort = new AbortController();
    let why: Why | null = null;
    const stop = (w: Why): void => {
      if (why !== null) return;
      why = w;
      abort.abort();
    };
    let done: Promise<RunEnd>;
    try {
      const timer = setTimeout(() => stop("timeout"), this.o.replyMs ?? REPLY_MS);
      const ctl: Ctl = { why: () => why, signal: abort.signal };
      done = this.execute(run, ctl)
        .catch((): RunEnd => fail(why ?? "product_error"))
        .then((end) => {
          clearTimeout(timer);
          // Stopped meanwhile: the stop's code, whatever the pass came to after the abort.
          return why !== null && !end.ok ? fail(why) : end;
        });
    } catch {
      done = Promise.resolve(fail("product_error"));
    }
    return { done, kill: () => stop("cancelled") };
  }

  private async execute(run: RunInput, ctl: Ctl): Promise<RunEnd> {
    if (!isRecord(run)) return fail("offer_incomplete");
    const billing = run.billing ?? "subscription";
    // (§4) Never a key's run: the client does not even accept one (`canLaunch`).
    if (!this.canLaunch(billing)) return fail("key_missing");
    const envelope = run.envelope;
    const mcp = run.mcp;
    if (!isRecord(envelope) || !isRecord(mcp) || typeof envelope.system !== "string" || !Array.isArray(envelope.history) || !Array.isArray(envelope.asked)) return fail("offer_incomplete");
    if (typeof mcp.url !== "string" || typeof mcp.token !== "string" || !Array.isArray(mcp.tools) || !mcp.tools.every((t) => typeof t === "string")) return fail("offer_incomplete");
    if (!this.onSite(mcp.url)) return fail("offer_incomplete");
    let message: string;
    try {
      message = composeMessage(envelope);
    } catch {
      return fail("offer_incomplete");
    }
    const route = await Promise.resolve()
      .then(() => this.o.route())
      .then(routeOf, () => null);
    if (ctl.why() !== null) return fail(ctl.why()!);
    // No route picked here and no default in the app: nothing to answer with.
    if (route === null) return fail("product_missing");
    const site = new RunSite(mcp.url, mcp.token, this.o.fetch ?? (globalThis.fetch as unknown as FetchLike), ctl.signal);
    const listed = await site.list(mcp.tools);
    if (ctl.why() !== null) return fail(ctl.why()!);
    // A token the site no longer takes: the run is not this computer's any more — nothing is said for it.
    if (listed === "stale") return fail("cancelled");
    // The tool list unreadable (the site busy or away): the answer is made from the conversation alone.
    if (listed === null) this.o.onEvent?.({ type: "tools_unavailable" });
    const tools = listed ?? [];
    const system = envelope.system;
    const pass = (text: string): Promise<RunEnd> => this.loop(route, system, text, tools, site, ctl).then(answered);
    const first = await pass(message);
    return await onceMoreIfEmpty(first, () => (ctl.why() !== null ? Promise.resolve(fail(ctl.why()!)) : pass(withReminder(message))));
  }

  /** Whether `url` is on the paired site's origin. */
  private onSite(url: string): boolean {
    try {
      return new URL(url).origin === new URL(this.o.site).origin;
    } catch {
      return false;
    }
  }

  /** One pass: the message, the model's tool calls answered by the site, until the model answers or `MAX_ROUNDS` calls are spent. */
  private async loop(route: Route, system: string, message: string, tools: ToolSchema[], site: RunSite, ctl: Ctl): Promise<Pass> {
    const offered = new Set(tools.map((t) => t.name));
    const messages: unknown[] = [{ role: "user", content: [{ type: "text", text: message }] }];
    for (let round = 0; round < MAX_ROUNDS; round++) {
      let reply: ModelReply;
      try {
        reply = await this.o.model({ provider: route.provider, model: route.model, system, messages: [...messages], tools }, ctl.signal);
      } catch {
        return { ok: false, code: ctl.why() ?? "product_error" };
      }
      if (ctl.why() !== null) return { ok: false, code: ctl.why()! };
      const blocks = Array.isArray(reply?.blocks) ? reply.blocks.filter(isRecord) as Block[] : [];
      const finish = reply?.finish ?? null;
      if (finish === "error" || finish === "aborted") {
        this.o.onEvent?.({ type: "model_failed", finish, code: typeof reply.failure?.code === "string" ? reply.failure.code : null });
        return { ok: false, code: "product_error" };
      }
      // A cut-off answer's tool calls are never run (dsh-llm `BlockAssembler`: a truncated call is unsafe); its text is the answer.
      const calls = finish === "max-tokens" ? [] : blocks.filter((b) => b.type === "tool-call");
      if (calls.length === 0) return { ok: true, text: textOf(blocks) };
      messages.push({
        role: "assistant",
        id: randomUUID(),
        content: blocks,
        source: { kind: "model", provider: route.provider, model: route.model, ...(reply.replayState === undefined ? {} : { replayState: reply.replayState }) },
      });
      for (const call of calls) {
        const id = typeof call.id === "string" ? call.id : randomUUID();
        const answer = await this.answerCall(call, offered, site);
        if (ctl.why() !== null) return { ok: false, code: ctl.why()! };
        if (answer === "stale") return { ok: false, code: "cancelled" };
        messages.push({ role: "tool", id: randomUUID(), toolCallId: id, isError: answer.isError, source: { kind: "tool", callId: id }, content: [{ type: "text", text: answer.text }] });
      }
    }
    return { ok: false, code: "max_turns" };
  }

  /** A tool call answered: by the site when it names an offered tool with arguments that are one JSON object, else refused here. */
  private async answerCall(call: Block, offered: ReadonlySet<string>, site: RunSite): Promise<{ text: string; isError: boolean } | "stale"> {
    const name = typeof call.name === "string" ? call.name : "";
    const args = argsOf(call.arguments);
    if (!offered.has(name) || args === null) return { text: UNUSABLE_TEXT, isError: true };
    return site.call(name, args);
  }
}

/** A tool call's arguments (raw JSON in DSH's blocks) as one object; none at all is `{}`; anything else null. */
function argsOf(raw: unknown): Record<string, unknown> | null {
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) return {};
  if (isRecord(raw)) return raw;
  if (typeof raw !== "string") return null;
  try {
    const v: unknown = JSON.parse(raw);
    return isRecord(v) ? v : null;
  } catch {
    return null;
  }
}

/** The visible text of an answer: its text blocks, in order (reasoning is not the answer). */
const textOf = (blocks: readonly Block[]): string => blocks.map((b) => (b.type === "text" && typeof b.text === "string" ? b.text : "")).join("");

/** A pass as the run's end: an answer cut at `ANSWER_MAX_CHARS` characters (code points) and said so; the owner's own set-up paid it. */
function answered(p: Pass): RunEnd {
  if (!p.ok) return p;
  const chars = Array.from(p.text);
  const truncated = chars.length > ANSWER_MAX_CHARS;
  return { ok: true, text: truncated ? chars.slice(0, ANSWER_MAX_CHARS).join("") : p.text, truncated, seen: "subscription" };
}
