import { createAskTool, type AskToolDeps } from "./ask.ts";
import { createGuardText } from "./guard.ts";
import { askerAdmissible } from "./limits.ts";
import { startNotesPass } from "./notes.ts";
import { errandsNotBuilt, type ErrandsDeps } from "./seams.ts";

/**
 * Errands (托办), lane A: the cross-lane functions as lane A builds them (`ErrandsDeps`, src/errands/seams.ts). Each task fills its seam
 * here; what is not built yet keeps Step 0's value (`errandsNotBuilt`: it rejects "errands: not built"), and `runEnded` is lane B's.
 * NOT wired into `app.deps.errands` yet: Step 0's wiring test pins `errandsNotBuilt` there until the sweep (A12) takes the wiring over,
 * and with `ERRANDS.enabled` false nothing may reach any of it (D26 of block 1).
 */

export type ErrandsServiceDeps = Omit<AskToolDeps, "started">;

/**
 * Lane A's `ErrandsDeps` so far: `ask` (A3, A4, A5; an ask that started an errand starts its notes pass after commit, A6a),
 * `askerAdmissible` (A5), `guardText` (A7a); `idle` waits for the notes passes under way.
 */
export function createErrands(deps: ErrandsServiceDeps): ErrandsDeps {
  const pending = new Set<Promise<unknown>>();
  const errands: ErrandsDeps = {
    ...errandsNotBuilt,
    // (Assigned whole: the seam's `o` — an answer, or B9y's report — reaches it.)
    askerAdmissible,
    guardText: createGuardText(deps),
    idle: async () => {
      while (pending.size > 0) await Promise.allSettled([...pending]);
    },
  };
  /** The notes pass of an errand the ask just started (never waited for: the ask's reply goes on; a pass that fails is the sweep's, A12). */
  const started = (errandId: string): void => {
    const pass = startNotesPass({ ...deps, afterCommit: (id, o) => errands.afterCommit(id, o) }, errandId)
      .catch(() => deps.log.error({ metric: "errand_notes_failed" }, "an errand's notes pass failed; the sweep runs it again"))
      .finally(() => pending.delete(pass));
    pending.add(pass);
  };
  errands.ask = createAskTool({ ...deps, started });
  return errands;
}
