import { findClaude } from "../cli/claude.ts";
import { ClaudeProduct } from "./claude.ts";
import type { BuildOptions, ProductRecord, Vendor } from "./product.ts";

/**
 * THE PRODUCTS this connector knows (docs/design/2026-12-10-connector-several-products.md §1, Order step 1): one record each — how its
 * binary is found, how it is built, whose key pays it, how a model name for it looks and its safe default, whether it bounds and reports a
 * key launch's cost. main.ts reads this list and names none. Claude Code alone: the next product is a record here (and its row in the
 * site's `FORMS`, which opens it), nothing else.
 */

/** Anthropic: its key's entry, payload and forget marker are the ones kept before keys were per vendor (apikey.ts). */
export const ANTHROPIC: Vendor = Object.freeze({ id: "anthropic", name: "Anthropic", envVar: "ANTHROPIC_API_KEY" });

/** A Claude Code `--model`: an alias or a model's full name (`claude-…`, `…[1m]`), as the connector has always accepted it. */
const CLAUDE_MODEL = /^[A-Za-z0-9._\-[\]]{1,64}$/;

export const CLAUDE_CODE: ProductRecord = Object.freeze<ProductRecord>({
  id: "claude_code",
  name: "Claude Code",
  process: "claude",
  find: () => findClaude(),
  build: (o: BuildOptions) => new ClaudeProduct(o),
  vendor: ANTHROPIC,
  // An explicit alias, never the product's default (E1 residual risk 4: omitted, the largest model spends the owner's plan).
  model: Object.freeze({ check: (name: string) => CLAUDE_MODEL.test(name), safe: "sonnet", rule: "只能是字母、数字和 . _ - [ ]，最多 64 个字，例如 sonnet" }),
  // The key launch's `--max-turns` and `--max-budget-usd`, and the `total_cost_usd` its last event reports (key billing D5).
  boundsKeyLaunch: true,
});

export const PRODUCTS: readonly ProductRecord[] = Object.freeze([CLAUDE_CODE]);

/** The vendors of `products`, each once, in their order: whose keys a window of them may hold. */
export function vendorsOf(products: readonly ProductRecord[]): Vendor[] {
  const out = new Map<string, Vendor>();
  for (const p of products) if (p.vendor !== null && !out.has(p.vendor.id)) out.set(p.vendor.id, p.vendor);
  return [...out.values()];
}

/** Every vendor this connector supports: each one's key variable is taken out of the environment before any helper starts (main.ts `run`). */
export const VENDORS: readonly Vendor[] = Object.freeze(vendorsOf(PRODUCTS));

/** The vendor a key call naming none means (`keyKeeper` without one): the one whose key the window held before keys were per vendor. */
export const VENDOR_BEFORE_VENDORS: Vendor = ANTHROPIC;
