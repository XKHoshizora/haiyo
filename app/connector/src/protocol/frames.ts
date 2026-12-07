/**
 * The frames and shapes haiyo-connect reads and writes, as THE CONTRACTS define them (app/service/src/agents/external/contracts.ts,
 * view.ts `Envelope`, socket.ts). Written out here because the connector is its own program (no import of the service at run time);
 * tests/contracts.check.ts makes the compiler hold these to the service's own types.
 */

/** `run.offer`'s run tools (contracts.ts `RunMcp`): where, the bearer token (held in memory only), the tools' names. */
export interface RunMcp {
  url: string;
  token: string;
  tools: string[];
}

export type Place = "own" | "group" | "social" | "errand" | (string & {});
/** An offered attachment as the envelope names it (view.ts `RefEntry`). */
export type RefEntry = { ref: string; kind: "image"; mime: string } | { ref: string; kind: "pdf"; mime: "application/pdf"; name: string } | { ref: string; kind: "text"; name: string };
export type RenderedPart = { type: "text"; text: string } | ({ type: "attachment" } & RefEntry);
export interface RenderedTurn {
  role: "user" | "assistant";
  parts: RenderedPart[];
}
/** view.ts `Envelope`. */
export interface Envelope {
  header: { mark: string | null; place: Place };
  system: string;
  history: RenderedTurn[] | null;
  new: RenderedTurn[] | null;
  asked: Array<{ place: number; parts: RenderedPart[] }>;
  refs: RefEntry[];
}

/**
 * Who may pay for a run's launch (contracts.ts `LaunchBilling`; docs/design/2026-12-08-external-key-billing.md D2): `key` — only the owner's
 * API key; `subscription` — only the product's login; `owner` — the login when this computer has one, else the key. A site from before it
 * sends none: `subscription`.
 */
export type LaunchBilling = "key" | "subscription" | "owner";
const BILLINGS: ReadonlySet<string> = new Set(["key", "subscription", "owner"]);

/**
 * `run.offer` as read (contracts.ts `RunOfferFrame`). `envelope` and `mcp` may be null on a hub whose adapters are not in (hub.ts today):
 * such a run is accepted and failed `offer_incomplete` — never run. `billing` a value this connector does not know: the offer is not one
 * (never launched on a payer it may not be). `budgetUsd`: the key launch's `--max-budget-usd` (null: none).
 */
export interface RunOffer {
  type: "run.offer";
  offerId: string;
  runId: string;
  attempt: number;
  generation: number;
  deadline: string;
  envelope: Envelope | null;
  mcp: RunMcp | null;
  billing: LaunchBilling;
  budgetUsd: number | null;
}

/** contracts.ts `CancelReason`. */
export type CancelReason = "timeout" | "lost" | "interjection" | "revoked" | "stopped";

/** Close codes (socket.ts `CONNECTOR_CLOSE`, contracts.ts `CLOSE_REVOKED`). */
export const CLOSE = { unauthenticated: 4401, replaced: 4409, upgradeRequired: 4426, shutdown: 1001 } as const;

/** socket.ts `MAX_CONNECTOR_FRAME`: frames ≤ 1 MiB (design §4.2). */
export const MAX_FRAME = 1024 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isId = (v: unknown): v is string => typeof v === "string" && UUID.test(v);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;

/** A `run.offer` with its fences well formed (offer, run, attempt, generation, deadline), or null. */
export function readOffer(f: Record<string, unknown>): RunOffer | null {
  if (!isId(f.offerId) || !isId(f.runId) || !isCount(f.attempt) || !isCount(f.generation) || typeof f.deadline !== "string" || Number.isNaN(Date.parse(f.deadline))) return null;
  const billing = f.billing === undefined ? "subscription" : typeof f.billing === "string" && BILLINGS.has(f.billing) ? (f.billing as LaunchBilling) : null;
  if (billing === null) return null;
  const budgetUsd = typeof f.budgetUsd === "number" && Number.isFinite(f.budgetUsd) && f.budgetUsd > 0 ? f.budgetUsd : null;
  const envelope = typeof f.envelope === "object" && f.envelope !== null ? (f.envelope as Envelope) : null;
  const m = f.mcp as Partial<RunMcp> | null | undefined;
  const mcp = m && typeof m.url === "string" && typeof m.token === "string" && Array.isArray(m.tools) && m.tools.every((t) => typeof t === "string") ? { url: m.url, token: m.token, tools: m.tools } : null;
  return { type: "run.offer", offerId: f.offerId, runId: f.runId, attempt: f.attempt, generation: f.generation, deadline: f.deadline, envelope, mcp, billing, budgetUsd };
}
