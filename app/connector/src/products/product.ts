import type { Envelope, RunMcp } from "../protocol/frames.ts";

/** An accepted run as a product is handed it — only after the site's `run.accepted` (protocol/client.ts). */
export interface RunInput {
  offerId: string;
  runId: string;
  attempt: number;
  envelope: Envelope | null;
  mcp: RunMcp | null;
}

/**
 * How a run ended on this computer. `ok`: the answer (cut at `ANSWER_MAX_CHARS`, `truncated` saying so). Otherwise a fixed code, never the
 * product's words: `cancelled` (killed on the site's word or by the local cancel — nothing is reported), `timeout`, `self_check_failed`
 * (the init assertion), `offer_incomplete` (no envelope or tools to run with, or tools off the paired site), `run_root` (no safe directory
 * to run in), `product_missing`, `product_error`, `kill_failed` (the run's processes could not be seen gone — review #13: said, whatever
 * else the run's end was).
 */
export type RunEnd = { ok: true; text: string; truncated: boolean } | { ok: false; code: FailCode };
export type FailCode = "cancelled" | "timeout" | "self_check_failed" | "offer_incomplete" | "run_root" | "product_missing" | "product_error" | "kill_failed";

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
}

/** The design's output cap (§4.5: "output capped at 8 000 characters"), counted in characters (code points). */
export const ANSWER_MAX_CHARS = 8_000;
