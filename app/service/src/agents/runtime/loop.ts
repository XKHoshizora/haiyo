import { isRecord } from "../../record.ts";
import { cutToWeight, estimateTokens, weight } from "../../metering/tokens.ts";
import type { ToolCall } from "../../models/gateway.ts";
import type { RunDiagnostics } from "../diagnostics.ts";
import type { FileCredit } from "./port.ts";

/**
 * The rules of a reply's tool rounds that need nothing but the calls themselves (README "Agents and runs", Tools in a
 * reply): what is a repeat, what is over a cap, what input a tool takes, how a result is cut, and the fixed sentences the
 * model is answered with. Pure: the worker (worker.ts) runs the loop.
 */

/** The result of a call made before with the same input: not run again. */
export const REPEATED = "这个已经查过了，结果和上次一样。请用已经查到的内容回答。";
/** The result of a call of a tool the reply has used as often as it may. */
export const OVER_CAP = "这类查询这次回复里不能再用了。";
/** The result of a call that cannot be run: a tool not offered, an input its schema refuses (`refusedInput`), a call cut short, a tool that failed. */
export const UNUSABLE = "这个请求无法执行。";
/** What a hold counts, for one tool result, besides the result itself (port-impl.ts `roomGrowth`: its id, its name, its JSON). */
export const RESULT_FRAMING_BYTES = 200;
/**
 * The part of a result the model is given when the rounds have taken their room: most tools answer with a few facts — set, stopped, not
 * found, and why —, and an Agent that is not told what its own call came to tells the person the opposite. It is taken from what the plan
 * keeps free (tokens.ts `CONTEXT_HEADROOM`), at most half of that in one reply.
 */
export const LEAST_RESULT = 400;
export const LEAST_RESULTS_SHARE = 0.5;
/** What ends a result cut to its weight. */
export const CUT_MARK = "…（结果太长，后面的省略了）";

/** How the results above are to be read, whatever ended the tools: true of a call that ran, was refused, failed or was never made. */
const BY_RESULTS = "上面每个工具的结果就是实际情况：办成的就是办成了，被拒绝、失败或没有执行的就是没办成。现在照这些结果回答。";

/**
 * What ended tool use, for the model alone. A call that could not be read was never made, but reaching
 * a limit says nothing about which calls went through. In particular the hold can fall short of another
 * round while the owner still has points. No part of the request or its results belongs in these lines.
 * Each ends with how to read the results: told only that nothing more could be looked up, models answered that they could not do what
 * they had just done (a reminder set and called impossible, GPT-6 Luna, 2026-12-24). None says that a tool ran: one may end the tools
 * of a reply whose every call was refused.
 */
export const FINAL_LINES = {
  spend: `本次回复的点数不够再用工具了。${BY_RESULTS}`,
  rounds: `本次回复用工具的轮数已达上限。${BY_RESULTS}`,
  repeat: `你重复了同一请求，不用再试了。${BY_RESULTS}`,
  malformed: `有工具调用无法识别，没有执行。${BY_RESULTS}`,
  room: `这次回复不能再用工具了。${BY_RESULTS}`,
  // Nothing was reached here: its tools ran, and the round that should have told what came of it said nothing (worker.ts).
  silent: "工具已经运行完，请用自己的话把结果告诉对方。",
} as const satisfies Record<NonNullable<RunDiagnostics["forced_final"]> | "silent", string>;

/**
 * Neither the plan nor the next hold knows the reason yet (the hold itself can end tool use). The longest
 * in bytes covers both: a hold counts bytes and the plan weighs those same bytes in threes, then applies
 * its ratio. Keep the paragraph break in the reservation too.
 */
export const LONGEST_FINAL_LINE = Object.values(FINAL_LINES).reduce((a, b) => Buffer.byteLength(a) >= Buffer.byteLength(b) ? a : b);
export const finalLineTokens = (ratio: number): number => estimateTokens(`\n\n${LONGEST_FINAL_LINE}`, ratio);

/** The system text of a reply's last call: its reason after it. */
export const withFinalLine = (system: string, line: string): string => (system === "" ? line : `${system}\n\n${line}`);

/**
 * `value` as JSON text with every object's keys in order, at every depth, and every string and key in one Unicode form
 * (NFC): the same input written in another order, or with its accents composed otherwise, is the same.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value)
      .map((k) => [k.normalize("NFC"), k] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys.map(([shown, k]) => `${JSON.stringify(shown)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  if (typeof value === "string") return JSON.stringify(value.normalize("NFC"));
  return JSON.stringify(value) ?? "null";
}

/**
 * The counts of one reply's tool calls. A call is known by its tool's name and its input (`canonicalJson`) — as `same`
 * makes it, when given (worker.ts: a file call by its file's number, however the token was copied) — never by the
 * provider's id (ids repeat, and may be empty). `admit`: the first time a call is seen it runs ("run"), unless its
 * tool has been run as often as `perTool` allows it (looked up as the tool's own entry; a tool with none has only the
 * round cap) — then "over"; a call run before is a "repeat", and one seen a third time ends the tool phase (`mustEnd`).
 * `roundDone` counts a round that called tools; `exhausted` once `maxRounds` have. `acted`: a call changed something, so what was looked
 * up before it may read otherwise now, and is no repeat (a list, one of its entries stopped, the list again); a call that itself changed
 * something stays known, and is never run twice.
 */
export class LoopGuard {
  private readonly seen = new Map<string, number>();
  private readonly ran = new Set<string>();
  private readonly used = new Map<string, number>();
  private readonly changing = new Set<string>();
  private rounds = 0;
  private repeatedThrice = false;

  constructor(private readonly limits: { maxRounds: number; perTool: Readonly<Record<string, number>>; same?: (call: ToolCall) => unknown }) {}

  private keyOf(call: ToolCall): string {
    return `${call.name}\u0000${canonicalJson(this.limits.same ? this.limits.same(call) : call.input)}`;
  }

  admit(call: ToolCall): "run" | "repeat" | "over" {
    const key = this.keyOf(call);
    const times = (this.seen.get(key) ?? 0) + 1;
    this.seen.set(key, times);
    if (times >= 3) this.repeatedThrice = true;
    if (this.ran.has(key)) return "repeat";
    const cap = Object.hasOwn(this.limits.perTool, call.name) ? this.limits.perTool[call.name] : undefined;
    const used = this.used.get(call.name) ?? 0;
    if (cap !== undefined && used >= cap) return "over";
    this.used.set(call.name, used + 1);
    this.ran.add(key);
    return "run";
  }

  acted(call: ToolCall): void {
    this.changing.add(this.keyOf(call));
    for (const key of [...this.ran]) {
      if (this.changing.has(key)) continue;
      this.ran.delete(key);
      this.seen.delete(key);
    }
  }

  roundDone(): void {
    this.rounds++;
  }

  /** The rounds that called tools have reached `maxRounds`. */
  exhausted(): boolean {
    return this.rounds >= this.limits.maxRounds;
  }

  /** A call was made a third time: the tool phase ends. */
  mustEnd(): boolean {
    return this.repeatedThrice;
  }
}

/** A JSON Schema as a tool's `parameters` gives it, as far as `fitsSchema` reads it. */
interface Schema {
  type?: unknown;
  properties?: unknown;
  required?: unknown;
  additionalProperties?: unknown;
}

/**
 * Whether a tool's output is its refusal — an object with an own `error` (the search timed out, its words were too
 * short, a file cannot be read): the model is sent it as it is, but the call looked nothing up (messages/lookups.ts
 * `LookedUp`: not counted, nothing it found or searched for kept).
 */
export const isRefusal = (output: unknown): boolean => isRecord(output) && Object.hasOwn(output, "error");

/** Whether `value` is of the JSON Schema primitive `type` (an unknown or missing type takes anything). */
function ofType(value: unknown, type: unknown): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return isRecord(value);
    case "null":
      return value === null;
    default:
      return true;
  }
}

/** The keys `schema` requires that `input` leaves out, but for those the tool answers for itself (`asWritten`). */
function missingKeys(input: Record<string, unknown>, schema: Schema, asWritten: readonly string[]): string[] {
  const required = Array.isArray(schema.required) ? schema.required.filter((k): k is string => typeof k === "string") : [];
  return required.filter((k) => !Object.hasOwn(input, k) && !asWritten.includes(k));
}

/**
 * Whether a call's `input` is one its tool takes, by a small reading of the tool's schema (the gateway checks none): an
 * object for an object schema; every `required` key there; each key it has of the primitive type its property names;
 * no other key when `additionalProperties` is false. Keys are read as the input's own. `asWritten`: keys the tool reads for itself, of
 * whatever type, or left out (models/gateway.ts `ToolSpec`).
 */
export function fitsSchema(input: unknown, schema: Readonly<Record<string, unknown>>, asWritten: readonly string[] = []): boolean {
  const s = schema as Schema;
  if (!ofType(input, s.type)) return false;
  if (!isRecord(input)) return true;
  const properties = isRecord(s.properties) ? s.properties : {};
  if (missingKeys(input, s, asWritten).length > 0) return false;
  for (const key of Object.keys(input)) {
    const property = Object.hasOwn(properties, key) ? properties[key] : undefined;
    if (property === undefined) {
      if (s.additionalProperties === false) return false;
      continue;
    }
    if (isRecord(property) && !asWritten.includes(key) && !ofType(input[key], property.type)) return false;
  }
  return true;
}

/**
 * What a call whose `input` its tool does not take is answered with, for every tool (an external Agent's too: mcp/server.ts): the fields it
 * left out, by the names the tool's own definition gives them, so that the model can make the call whole; `UNUSABLE` where none is missing.
 * Nothing the model wrote is in it, and nothing of when to call again: the tools may be over with this round.
 */
export function refusedInput(input: unknown, schema: Readonly<Record<string, unknown>>, asWritten: readonly string[] = []): string {
  const missing = isRecord(input) ? missingKeys(input, schema as Schema, asWritten) : [];
  return missing.length === 0 ? UNUSABLE : `这个请求无法执行：缺少 ${missing.join("、")}。`;
}

/**
 * A tool's output as it goes back to the model, at most `maxWeight` (metering/tokens.ts `weight`): a string longer than
 * that is cut (`cutToWeight`) and ends with `CUT_MARK`; any other value is kept as it is when its JSON text fits, else that
 * text is cut so and sent as a string. With room for nothing but the mark, the mark alone.
 */
export function cutResult(output: unknown, maxWeight: number): unknown {
  const text = typeof output === "string" ? output : (JSON.stringify(output) ?? "null");
  if (weight(text) <= maxWeight) return output === undefined ? null : output;
  return cutToWeight(text, Math.max(0, maxWeight - weight(CUT_MARK))) + CUT_MARK;
}

/** A JSON string literal's body up to its last whole character: unescaped characters and complete escapes only. */
const WHOLE_JSON_CHARS = /^(?:[^"\\]|\\["\\/bfnrt]|\\u[0-9a-fA-F]{4})*/;

/**
 * What a model call is given of a file page (T4 part 4, item A): `credit` (tools/file.ts: the characters `[from, to)` of the file the
 * page's `text` holds) as `cutResult` sent `output`. Sent whole: the credit as it is. Cut: only the characters of `text` that came
 * through whole before the mark — `text` is the page's last key, so a cut keeps a prefix of it — and `to` brought back to them, `total`
 * kept (where the file ends is known, not what was given). Null when nothing of the text came through: a page that delivered no
 * character credits nothing. A text the run's mark was taken out of (a group) has fewer characters than the file's range: what came
 * through is counted as that many of the file's, never more.
 */
export function creditAfterCut(credit: FileCredit, output: unknown, sent: unknown): FileCredit | null {
  if (credit.to <= credit.from) return null;
  if (sent === output) return credit;
  if (typeof sent !== "string" || !sent.endsWith(CUT_MARK) || output === null || typeof output !== "object" || typeof (output as { text?: unknown }).text !== "string") return null;
  const kept = sent.slice(0, -CUT_MARK.length);
  const whole = JSON.stringify(output);
  // The JSON before the text's characters: everything up to and including its opening quote.
  const head = JSON.stringify({ ...output, text: "" }).slice(0, -2);
  if (!whole.startsWith(head) || !whole.startsWith(kept) || kept.length <= head.length) return null;
  const body = WHOLE_JSON_CHARS.exec(kept.slice(head.length))![0];
  const chars = Math.min(Array.from(JSON.parse(`"${body}"`) as string).length, credit.to - credit.from);
  return chars > 0 ? { ...credit, to: credit.from + chars } : null;
}
