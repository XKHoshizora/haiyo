import type { Protocol } from "../config.ts";
import type { Resolved } from "../models/resolve.ts";

/**
 * Cost maths of site models. Money is `bigint` micro-points; a price is micro-points per token. The most a call can cost
 * is held against the owner's quota while it runs (admit.ts): its input's bound (tokens.ts `holdTokens`: its text at its
 * utf-8 bytes, at most what the context leaves beside the output limit; images and PDFs at their constants) and its
 * whole output limit.
 */

/** Tokens counted for one image shown to a model. */
export const IMAGE_TOKENS = 1500;
/**
 * Per second. The room a recording takes and the input a vendor charges are different units.
 * Keep the format and per-clip limits beside the rates so changing the interface changes all
 * four together. Both OpenAI routes use the design's 600/1200 per minute pending calibration.
 */
const clips = ["audio/wav", "audio/mpeg", "audio/mp4", "audio/ogg"];
/**
 * `listMicro`: what one billed token of audio costs at the vendor's list price, in micro-points (1 point = $0.001), the dearest listening
 * model of the interface as the vendors listed them on 2026-12-16: gpt-audio $32 per 1M on Chat, gpt-6.3-astra $8 on Responses,
 * gemini-4-carbon $4. Only what an owner's own key spends on a clip somebody else sent is counted with it (metering/others.ts).
 */
export const AUDIO: Record<Protocol, { window: number; billable: number; formats: readonly string[]; seconds: number; listMicro: number } | null> = {
  anthropic: null,
  openai_chat: { window: 10, billable: 20, formats: ["audio/wav", "audio/mpeg"], seconds: Infinity, listMicro: 32_000 },
  openai_responses: { window: 10, billable: 20, formats: clips, seconds: 20 * 60, listMicro: 8_000 },
  gemini: { window: 32, billable: 32, formats: clips, seconds: Infinity, listMicro: 4_000 },
};

/**
 * Tokens counted per page of a PDF shown to a model. Vendors bill pages, not bytes (docs/research/2026-12-09-model-file-support.md):
 * Anthropic, the dearest, each page's text (1 500 to 3 000 as a rule) and the page as a picture (at most 1 568); OpenAI both as well,
 * without a number; Gemini about 560 in all. This is a page of ordinary text and its picture (`IMAGE_TOKENS`) at the dearest. Its very
 * densest page may be half as much again; counting every page so would keep a three-page file out of a group's 12 000 tokens.
 */
export const PDF_TOKENS_PER_PAGE = 3000;
/** Tokens counted per kilobyte (1 000 bytes) of a PDF whose pages cannot be told. */
export const PDF_TOKENS_PER_KB = 300;

/** Tokens counted for a PDF shown to a model: by its `pages` where they are known (attachments/pdf-pages.ts), else by its `bytes`, rounded up. */
export function pdfTokens(bytes: number, pages: number | null = null): number {
  return pages === null ? Math.ceil((bytes * PDF_TOKENS_PER_KB) / 1000) : pages * PDF_TOKENS_PER_PAGE;
}

/** A whole number of 0 or more that a JS number holds exactly: what every token or character count is. */
export const isCount = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;

/** Throws, naming `what`, unless `n` is a count (`isCount`): a count we computed ourselves that is not one is a bug. */
export function assertCount(what: string, n: number): void {
  if (!isCount(n)) throw new Error(`${what} must be a whole number of 0 or more, not ${n}`);
}

/** A site model's price; a provider model has none and costs the site nothing. */
export type Price = NonNullable<Resolved["price"]>;

/** A site call is independent of the wallet only when neither side has a price. Missing prices are never zero. */
export const costsNothing = (price: Partial<Price> | undefined): boolean =>
  price?.inputMicroPerToken === 0 && price.outputMicroPerToken === 0;

/** The same test on the admission snapshot. Never infer it from a zero hold, a forgiven charge or today's catalogue. */
export const costsNothingSql = (run: string): string => {
  const c = run === "" ? "" : `${run}.`;
  return `(${c}source = 'site' and ${c}input_micro_per_token = 0 and ${c}output_micro_per_token = 0)`;
};

/**
 * A reply keeps the price it started with (docs/design/2026-12-10-admin-site-models-and-prices.md, revision 2 §3): admission writes the
 * two unit prices it held at on the run (`agent_runs.input_micro_per_token`, `output_micro_per_token`, migration 124; metering/admit.ts
 * `admitRun`), and the model's price for cached input when it has one (`cached_input_micro_per_token`, migration 148), and settlement, a
 * tool round's raise and recovery price the run's tokens with them. `ADMITTED_PRICE_SQL` reads them (as text) from an `agent_runs` row;
 * `admittedPrice` makes them a price — null for a provider's run and a run admitted before them, which is priced as before.
 */
export const ADMITTED_PRICE_SQL =
  "input_micro_per_token::text as admitted_in, output_micro_per_token::text as admitted_out, cached_input_micro_per_token::text as admitted_cached";
export const admittedPrice = (row: { admitted_in: string | null; admitted_out: string | null; admitted_cached?: string | null }): Price | null =>
  row.admitted_in === null || row.admitted_out === null
    ? null
    : {
        inputMicroPerToken: Number(row.admitted_in), outputMicroPerToken: Number(row.admitted_out),
        ...(row.admitted_cached == null ? {} : { cachedInputMicroPerToken: Number(row.admitted_cached) }),
      };

/**
 * `input` and `output` tokens at `price`, `cached` of the input (what the vendor read from its prompt cache: models/gateway.ts
 * `ModelUsage`) at the model's price for it, never above its input price, and at the input price when it has none. What was written to
 * a cache is input like any other. Holds stay at the input price (`maxCostMicro`): an upper bound.
 */
export function costMicro(price: Price, input: number, output: number, cached = 0): bigint {
  const read = BigInt(Math.min(Math.max(cached, 0), input));
  const readPrice = BigInt(Math.min(price.cachedInputMicroPerToken ?? price.inputMicroPerToken, price.inputMicroPerToken));
  return (BigInt(input) - read) * BigInt(price.inputMicroPerToken) + read * readPrice + BigInt(output) * BigInt(price.outputMicroPerToken);
}

/** Token counts, what was read from a prompt cache a part of the input. */
export interface Counts {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
}

/** What is left of `cost` at `price` once the calls counted in `forgiven` (a part of what it is the cost of) are taken out. */
export function lessForgiven(price: Price, cost: bigint, forgiven: Counts | undefined): bigint {
  if (forgiven === undefined) return cost;
  const theirs = costMicro(price, forgiven.inputTokens, forgiven.outputTokens, cachedCount(forgiven));
  return cost > theirs ? cost - theirs : 0n;
}

/**
 * What a reply's calls have cost so far at `price`, before any cap: `spent` when it is two counts (the rounds' reported usage), else
 * `estimated` — what settlement would charge now.
 */
export function costSoFarMicro(
  price: Price,
  spent: (Counts & { forgiven?: Counts }) | null,
  estimated: { inputChars: number; outputChars: number; cachedInputTokens?: number; forgiven?: Counts },
): bigint {
  const reported = spent !== null && isCount(spent.inputTokens) && isCount(spent.outputTokens);
  return reported
    ? lessForgiven(price, costMicro(price, spent.inputTokens, spent.outputTokens, cachedCount(spent)), spent.forgiven)
    : lessForgiven(price, costMicro(price, estimated.inputChars, estimated.outputChars, cachedCount(estimated)), estimated.forgiven);
}

/** What `usage` says was read from a prompt cache, when that is a count; else none. */
export const cachedCount = (usage: { cachedInputTokens?: number }): number =>
  usage.cachedInputTokens !== undefined && isCount(usage.cachedInputTokens) ? usage.cachedInputTokens : 0;

/**
 * THE model spend of a running reply every limit counts (review of L398): what settlement can charge for it now — its cost so far
 * (`costSoFarMicro`), up to the model's part of its hold (`hold` less its searches' part, `searched`), the room kept for a last call
 * included (settle.ts `settlePooled` charges up to all of it). Read alike between two rounds (agents/port-impl.ts `extend`: the reply's
 * own bound, its chain budget and the owner's number) and at a web search's pre-hold (tools/web/hold.ts `holdSearch`: the same three).
 */
export function chargeableModelMicro(cost: bigint, hold: bigint, searched: bigint): bigint {
  const modelHeld = hold > searched ? hold - searched : 0n;
  return cost < modelHeld ? cost : modelHeld;
}

/**
 * The most one call can cost: `inputTokensEstimate`, the input's bound — its text at its utf-8 bytes (no tokenizer counts
 * more than one token a byte), at most what the model's context leaves beside the output limit, images and PDFs at their
 * constants (tokens.ts `holdTokens`) — and the call's whole output limit — `resolved.call.maxOutputTokens`, the number
 * the gateway sends, thinking allowance included (src/models/resolve.ts `outputLimit`) — at its prices (0 for a provider
 * model). What admission holds against the owner's quota while the call runs: an upper bound, not an estimate, so no
 * text costs more than it held (an image or a PDF counted above its constant can). The input must be a count
 * (`assertCount`), whatever the model.
 */
export function maxCostMicro(resolved: Pick<Resolved, "price" | "call">, inputTokensEstimate: number): bigint {
  assertCount("the input token estimate", inputTokensEstimate);
  return resolved.price ? costMicro(resolved.price, inputTokensEstimate, resolved.call.maxOutputTokens) : 0n;
}
