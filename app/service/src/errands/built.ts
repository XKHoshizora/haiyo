/**
 * Errands (托办): what is built (basis.ts re-exports all of it; see its comment for the clamp these constants lift). A module that imports
 * nothing, so that the prompt (agents/runtime/prompt.ts) and the ask tool's words (agents/tools/ask.ts) can read `BUILT.toPerson` without
 * basis.ts's imports, which lead back to them.
 */

/** X's step (R2) is built: a side's turns are `ERRANDS.turnsPerSide`. Until then 1. */
export const STEPS_BUILT = true;
/** The extension run (R7) is built: an extension is queued, admitted and posted. Until then refused. */
export const EXTENSIONS_BUILT = true;

/**
 * An errand to a person (docs/design/2026-12-04-errand-to-person.md, Revision 2) is built: the ask tool reads the owner's friends as
 * candidates and hands a person to `askPerson` (to-person.ts). Until then the interim of lane fix-askperson (person.ts) answers.
 */
export const TO_PERSON_BUILT = false;

/** What is built, as the errands' and the runs' dependencies carry it (`built`): the constants, unless a lane test lifts them. */
export interface Built {
  steps: boolean;
  extensions: boolean;
  /** An errand to a person (`TO_PERSON_BUILT`); left out of a `built`: `BUILT.toPerson` (`toPersonBuilt`). */
  toPerson?: boolean;
}

/** The constants, as `Built`: what app.ts passes, and every `built` left out defaults to. */
export const BUILT: Readonly<Built> = { steps: STEPS_BUILT, extensions: EXTENSIONS_BUILT, toPerson: TO_PERSON_BUILT };

/** Whether an errand to a person is built: `built`'s, else the constants'. */
export function toPersonBuilt(built?: Pick<Built, "toPerson">): boolean {
  return built?.toPerson ?? BUILT.toPerson ?? false;
}
