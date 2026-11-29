/**
 * Errands, integration part 4, item 3: THE reading of `ERRANDS.onlyOwners` — whether `ownerId` may start an errand. Empty: every owner. Else
 * the owner must be listed, compared without letter case (the schema takes a uuid in either case, and the database writes lower case). Its
 * three readers go through it: agents/port-impl.ts `mayAsk` (whether a run is offered `ask_agent`), errands/ask.ts (whether the ask goes
 * on), errands/recipient.ts `flagsOf` (a recipient's `only` flag).
 */
export function ownerMayErrand(onlyOwners: readonly string[], ownerId: string): boolean {
  if (onlyOwners.length === 0) return true;
  const wanted = ownerId.toLowerCase();
  return onlyOwners.some((id) => id.toLowerCase() === wanted);
}
