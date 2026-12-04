import type { Queryable } from "../../src/db.ts";
import { basisHash } from "../../src/errands/basis.ts";
import { acceptExtension, type ExtensionDeps } from "../../src/errands/extension.ts";
import { guardState } from "../../src/errands/guard.ts";

/**
 * R7x, finding 2 (D6): an extension's post compares the basis its run WROTE its text against (`agent_runs.errand_basis`, written with a
 * lifted run's admission: port-impl.ts) with revision R's as it stands under its locks; a run with no record is moved. The seam's tests make
 * their runs by hand: this writes the record a real admission would, of the state as it stands just before the post (`basisHash` of
 * `guardState` at R, the run's revision less one). Nothing else of the run is touched.
 */
export async function admittedNow(q: Queryable, runId: string): Promise<void> {
  const run = (await q.query<{ errand_id: string | null; rev: number | null }>("select errand_id, errand_revision as rev from agent_runs where id = $1", [runId])).rows[0];
  if (!run || run.errand_id === null || run.rev === null) return;
  await q.query("update agent_runs set errand_basis = $2 where id = $1", [runId, basisHash(await guardState(q, run.errand_id, run.rev - 1))]);
}

/** `acceptExtension` for a run that read its input just now (`admittedNow`): the seam tests' way to reach the post's other rules. */
export async function acceptAdmitted(deps: ExtensionDeps, runId: string, cleanedText: string): Promise<"posted" | "refused" | "private"> {
  await admittedNow(deps.db, runId);
  return acceptExtension(deps, runId, cleanedText);
}
