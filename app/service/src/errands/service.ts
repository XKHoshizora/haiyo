import { createAskTool, type AskToolDeps } from "./ask.ts";
import { askerAdmissible } from "./limits.ts";
import { errandsNotBuilt, type ErrandsDeps } from "./seams.ts";

/**
 * Errands (托办), lane A: the cross-lane functions as lane A builds them (`ErrandsDeps`, src/errands/seams.ts). Each task fills its seam
 * here; what is not built yet keeps Step 0's value (`errandsNotBuilt`: it rejects "errands: not built"), and `runEnded` is lane B's.
 * NOT wired into `app.deps.errands` yet: Step 0's wiring test pins `errandsNotBuilt` there until the sweep (A12) takes the wiring over,
 * and with `ERRANDS.enabled` false nothing may reach any of it (D26 of block 1).
 */

export type ErrandsServiceDeps = AskToolDeps;

/** Lane A's `ErrandsDeps` so far: `ask` (A3, A4, A5) and `askerAdmissible` (A5). */
export function createErrands(deps: ErrandsServiceDeps): ErrandsDeps {
  return {
    ...errandsNotBuilt,
    ask: createAskTool(deps),
    askerAdmissible: (t, config, errand, now) => askerAdmissible(t, config, errand, now),
  };
}
