import type { Envelope, LaunchBilling, RunMcp } from "../protocol/frames.ts";

/** An accepted run as a product is handed it — only after the site's `run.accepted` (protocol/client.ts). */
export interface RunInput {
  offerId: string;
  runId: string;
  attempt: number;
  envelope: Envelope | null;
  mcp: RunMcp | null;
  /** Who may pay for its launch (absent: `subscription`, today's). */
  billing?: LaunchBilling;
  /** The key launch's budget in US dollars (`--max-budget-usd`); null or absent: none. */
  budgetUsd?: number | null;
}

/**
 * How a run ended on this computer. `ok`: the answer (cut at `ANSWER_MAX_CHARS`, `truncated` saying so). Otherwise a fixed code, never the
 * product's words: `cancelled` (killed on the site's word or by the local cancel — nothing is reported), `timeout`, `self_check_failed`
 * (the init assertion), `key_refused` (Anthropic did not accept the window's key: key billing D6), `key_missing` (a run only a key may pay
 * for, and this window holds none — never launched), `max_turns` / `budget_spent` (the key launch stopped at its `--max-turns` or its
 * `--max-budget-usd`: key billing D5 — the cost it reported still counts), `offer_incomplete` (no envelope or tools to run with, or tools off the paired site),
 * `run_root` (no safe directory to run in), `product_missing`, `product_error`, `kill_failed` (the run's processes could not be seen gone —
 * review #13: said, whatever else the run's end was).
 * With either: `costUsd`, the product's own `total_cost_usd` when it said one; with an answer, `seen` — which payer the launch used, read
 * from its `init` (key billing D4).
 */
export interface LaunchReport {
  seen?: "key" | "subscription";
  costUsd?: number;
}
export type RunEnd = ({ ok: true; text: string; truncated: boolean } & LaunchReport) | { ok: false; code: FailCode; costUsd?: number };
export type FailCode =
  | "cancelled"
  | "timeout"
  | "self_check_failed"
  | "key_refused"
  | "key_missing"
  | "max_turns"
  | "budget_spent"
  | "offer_incomplete"
  | "run_root"
  | "product_missing"
  | "product_error"
  | "kill_failed";

/** Why a run is killed: the site's `run.cancel`, `run.stale` (or a stale ack), the lost lease (no ack for 30 s), the program stopping. */
export type KillWhy = "cancel" | "stale" | "lost" | "stop";

export interface RunHandle {
  /** Settles once, when the run's processes are gone. */
  done: Promise<RunEnd>;
  /** Kills the run's whole process tree; harmless twice or after the end. */
  kill(why: KillWhy): void;
}

/** A product the connector runs an accepted run with. */
export interface Product {
  start(run: RunInput): RunHandle;
  /**
   * Whether a run of `billing` could be launched here at all (a `key` run needs a key in this window); absent: every one. `budgetUsd`: the
   * offer's budget for a key launch (null: none) — a product that cannot bound a key launch takes none with a budget (main.ts `bounded`).
   */
  canLaunch?(billing: LaunchBilling, budgetUsd?: number | null): boolean;
}

/** The design's output cap (§4.5: "output capped at 8 000 characters"), counted in characters (code points). */
export const ANSWER_MAX_CHARS = 8_000;

/** sweep.ts `DEADLINES.replySeconds`: the site's reply time after acceptance — every product's. */
export const REPLY_MS = 300_000;

/** How a product is started: a command and the arguments before its launch block (tests: node and a fake's script). */
export interface Binary {
  command: string;
  args: string[];
}

/**
 * A vendor whose API key a product's launches can be paid with (docs/design/2026-12-10-connector-several-products.md §5): its `id` names
 * its entry in this computer's protected store (apikey.ts — `anthropic` is the entry kept before keys were per vendor, unchanged), `name`
 * is how the owner reads it, `envVar` the variable a window may hold its key in (taken out of the environment first: secret.ts).
 */
export interface Vendor {
  id: string;
  name: string;
  envVar: string;
}

/** What a product is built with for one window (one instance a window, shared by its connections of that product: §4). */
export interface BuildOptions {
  binary: Binary;
  /** The short root runs are made under (runroot.ts `defaultRoot`). */
  root: string;
  /** The paired site's origin. */
  site: string;
  /** The model it launches with (`--model`, else the record's safe default); null: none named — the product's own default. */
  model: string | null;
  /** Its own vendor's key this window holds (null: none) — never another vendor's. */
  apiKey: string | null;
}

/**
 * A product as built: it runs runs, and may ask once at the window's start whether this computer has its login (key billing D3) — and,
 * a product whose launches read a login of their own, not the owner's everyday one (`needsLogin`), whether none is there yet: the window
 * then shows the owner, once, the line that makes it (main.ts `connectForReal`: this connector's `--login`, `ProductRecord.login`).
 */
export interface BuiltProduct extends Product {
  probeLogin?(): Promise<unknown>;
  needsLogin?(): Promise<boolean>;
}

/**
 * How the owner's login of a product's own home ended (`ProductRecord.login`): `logged_in` — its read-back finds the login there;
 * `not_logged_in` — it does not; `home_refused` — the home is not one anything may run in (products/codex.ts `homeUsable`: nothing
 * started); `missing` — the product's binary could not be started. `folder`: that home.
 */
export interface LoginEnd {
  end: "logged_in" | "not_logged_in" | "home_refused" | "missing";
  folder: string;
}

/**
 * ONE PRODUCT, DESCRIBED (connector-several-products §1): everything the program needs of it, so that main.ts reads the list
 * (products/index.ts `PRODUCTS`) and names none.
 */
export interface ProductRecord {
  /** As the site names it (`external_agents.product`, `external_connections.product`). */
  id: string;
  /** As the owner reads it ("Claude Code"). */
  name: string;
  /** Its process's name, as the owner finds it in the task manager (said when a run's processes could not be seen gone). */
  process: string;
  /** Its binary on this computer, or null: not installed. */
  find(): Binary | null;
  build(o: BuildOptions): BuiltProduct;
  /** Whose API key its launches can be paid with; null: none (never on a key). */
  vendor: Vendor | null;
  /**
   * How a `--model` for it must look (an explicit name that is not one is refused, never replaced), and its safe default — null: none is
   * named, the product's own default is its safe one (what its real-machine check read).
   */
  model: { check(name: string): boolean; safe: string | null; rule: string };
  /** Whether it bounds a key launch (turns, budget) and reports its cost: one that does not is never offered others' runs on a key (§6). */
  boundsKeyLaunch: boolean;
  /**
   * How many runs one connection of it declares it takes at once (`capabilities.slots`, design 2026-12-01 §4.4); absent: the connector's
   * default. The window's ONE instance of it (§4) is what holds it to that across its connections.
   */
  slots?: number;
  /**
   * A product whose launches read a login of their own (review BLOCK 7): the owner's login there, run by this connector (`--login <id>`),
   * the terminal handed to the product's own sign-in; `root` the run root, made ready by the caller. Absent: none of its own.
   */
  login?(o: { binary: Binary; root: string }): Promise<LoginEnd>;
}
