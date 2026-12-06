import type { ImagesConfig } from "../config.ts";

/**
 * The site circuit breaker for pictures (design 2026-12-07 §9): every picture goes through ONE shared key, so when the vendor starts
 * refusing or failing, drawing goes off for everyone for a while instead of spending the key's standing. In memory, one instance (the
 * service is one process); the money fuse is the table (`image_days`). It opens when
 *  - of the last `window` dispatches, more than `share` were refused or failed (counted over the dispatches there are: with fewer than
 *    `window` so far it takes as many bad ones as a full window would), or
 *  - `refusals` safety refusals came within `refusalsWithinMs`;
 * and stays open for `openMs`. Then it closes with nothing remembered. There is no count per owner.
 */
export interface Breaker {
  /** Whether a picture may be dispatched now. */
  allows(): boolean;
  /** One dispatch's outcome: made (`ok`), a safety refusal (`refused`), a vendor error or no answer (`error`). True when this one opened it. */
  record(outcome: "ok" | "refused" | "error"): boolean;
}

export function createBreaker(cfg: ImagesConfig["breaker"], now: () => number = Date.now): Breaker {
  /** The last `window` outcomes, oldest first: whether each was bad. */
  let recent: boolean[] = [];
  /** When each recent safety refusal came. */
  let refusedAt: number[] = [];
  let openUntil = Number.NEGATIVE_INFINITY;
  const closeIfDue = (): void => {
    if (openUntil !== Number.NEGATIVE_INFINITY && now() >= openUntil) {
      openUntil = Number.NEGATIVE_INFINITY;
      recent = [];
      refusedAt = [];
    }
  };
  return {
    allows() {
      closeIfDue();
      return openUntil === Number.NEGATIVE_INFINITY;
    },
    record(outcome) {
      closeIfDue();
      if (openUntil !== Number.NEGATIVE_INFINITY) return false;
      const at = now();
      recent.push(outcome !== "ok");
      if (recent.length > cfg.window) recent.shift();
      if (outcome === "refused") refusedAt.push(at);
      refusedAt = refusedAt.filter((t) => at - t < cfg.refusalsWithinMs);
      const bad = recent.filter(Boolean).length;
      if (bad > cfg.share * cfg.window || refusedAt.length >= cfg.refusals) {
        openUntil = at + cfg.openMs;
        return true;
      }
      return false;
    },
  };
}
