import { findClaude } from "../cli/claude.ts";
import { findCodex, KEY_ENV } from "../cli/codex.ts";
import { ClaudeProduct } from "./claude.ts";
import { CODEX_SLOTS, CodexProduct } from "./codex.ts";
import type { BuildOptions, ProductRecord, Vendor } from "./product.ts";

/**
 * THE PRODUCTS this connector knows (docs/design/2026-12-10-connector-several-products.md §1, Order steps 1 and 2): one record each — how
 * its binary is found, how it is built, whose key pays it, how a model name for it looks and its safe default, whether it bounds and
 * reports a key launch's cost. main.ts reads this list and names none. Claude Code, then Codex (2026-12-11): a product is a record here
 * (and its row in the site's `FORMS`, which opens it), nothing else.
 */

/** Anthropic: its key's entry, payload and forget marker are the ones kept before keys were per vendor (apikey.ts). */
export const ANTHROPIC: Vendor = Object.freeze({ id: "anthropic", name: "Anthropic", envVar: "ANTHROPIC_API_KEY" });

/** A Claude Code `--model`: an alias or a model's full name (`claude-…`, `…[1m]`), as the connector has always accepted it. */
const CLAUDE_MODEL = /^[A-Za-z0-9._\-[\]]{1,64}$/;
/** An explicit alias, never the product's default (E1 residual risk 4: omitted, the largest model spends the owner's plan). */
const CLAUDE_SAFE = "sonnet";

export const CLAUDE_CODE: ProductRecord = Object.freeze<ProductRecord>({
  id: "claude_code",
  name: "Claude Code",
  process: "claude",
  find: () => findClaude(),
  // Its `--model` is always explicit: a window names one (its own safe default when the owner named none).
  build: (o: BuildOptions) => new ClaudeProduct({ ...o, model: o.model ?? CLAUDE_SAFE }),
  vendor: ANTHROPIC,
  model: Object.freeze({ check: (name: string) => CLAUDE_MODEL.test(name), safe: CLAUDE_SAFE, rule: "只能是字母、数字和 . _ - [ ]，最多 64 个字，例如 sonnet" }),
  // The key launch's `--max-turns` and `--max-budget-usd`, and the `total_cost_usd` its last event reports (key billing D5).
  boundsKeyLaunch: true,
});

/** A Codex `-c model=`: a model's name as OpenAI writes it (`gpt-6-luna`, `gpt-6.2-sol`) — written into TOML escaped, never raw. */
const CODEX_MODEL = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * CODEX (lane/extcodex, 420d432e; the controller's real-machine check of 2026-12-11 on codex-cli 0.174.0: C2–C4, L1–L7, A1 passed on a
 * ChatGPT login in the product's own Codex home). Built as the lane built it (products/codex.ts): its tool self-check before every launch,
 * its launches one at a time — the window's ONE instance of it (§4) is that one slot, shared by every Codex connection of the window, and
 * each connection declares it (`slots`). No model named unless the owner names one (`--model`): the product's own default, as the lane
 * built it and C3 checked it. It cannot bound a key launch nor report its cost (no cap was measured, Codex reports tokens, never a price):
 * `boundsKeyLaunch` false — the site offers it no key at all (profile.ts `FORMS`: the key launch K1–K2 was not run).
 *
 * NO KEY VENDOR (the controller's ruling of 2026-12-11) until a Codex key form is offered: a window started with `--key` never asks for an
 * OpenAI key it could not use, holds none, and `--forget-key` touches no entry of OpenAI's. Its key launch (products/codex.ts) is kept,
 * unreachable: built with no key, a `key` run is never accepted and an `owner` run never falls to one. Opened with K1/K2, the vendor is
 * `{ id: "openai", name: "OpenAI", envVar: KEY_ENV }`.
 */
export const CODEX: ProductRecord = Object.freeze<ProductRecord>({
  id: "codex",
  name: "Codex",
  process: "codex",
  find: () => findCodex(),
  build: (o: BuildOptions) => new CodexProduct(o),
  vendor: null,
  model: Object.freeze({ check: (name: string) => CODEX_MODEL.test(name), safe: null, rule: "只能是字母、数字和 . _ -，最多 64 个字，例如 gpt-6-luna" }),
  boundsKeyLaunch: false,
  slots: CODEX_SLOTS,
  // (Review BLOCK 7) Its own home's login, by `--login codex` (products/codex.ts `login`; no site: a login runs nothing of one).
  login: ({ binary, root }) => new CodexProduct({ binary, root, site: "" }).login(),
});

export const PRODUCTS: readonly ProductRecord[] = Object.freeze([CLAUDE_CODE, CODEX]);

/** The vendors of `products`, each once, in their order: whose keys a window of them may hold. */
export function vendorsOf(products: readonly ProductRecord[]): Vendor[] {
  const out = new Map<string, Vendor>();
  for (const p of products) if (p.vendor !== null && !out.has(p.vendor.id)) out.set(p.vendor.id, p.vendor);
  return [...out.values()];
}

/** Every vendor this connector supports: each one's key variable is taken out of the environment before any helper starts (main.ts `run`). */
export const VENDORS: readonly Vendor[] = Object.freeze(vendorsOf(PRODUCTS));

/**
 * Key variables taken out of the connector's environment at its start BESIDE its vendors' (main.ts `takeKeysAtStart`), whatever the records
 * say — a fixed list, independent of `VENDORS`: `CODEX_API_KEY` (cli/codex.ts `KEY_ENV`) is the variable a Codex process reads a key from.
 * Codex has no key vendor yet (above), but an owner's shell may hold one; no Codex process gets the window's environment (`codexEnv` is an
 * allowlist), and this makes sure nothing the connector ever starts — now, or a child added later — can inherit it either. Never read.
 */
export const KEY_VARS_SCRUBBED: readonly string[] = Object.freeze([KEY_ENV]);

/** The vendor a key call naming none means (`keyKeeper` without one): the one whose key the window held before keys were per vendor. */
export const VENDOR_BEFORE_VENDORS: Vendor = ANTHROPIC;
