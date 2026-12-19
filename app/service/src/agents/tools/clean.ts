import { withoutMark } from "../runtime/prompt.ts";
import type { RunScope } from "./index.ts";

/** Only replies outside the owner's conversation carry a private mark. */
export function cleanToolText(scope: RunScope): (s: string) => string {
  return (s) => withoutMark(s, scope.place !== "own" ? scope.mark : null);
}
