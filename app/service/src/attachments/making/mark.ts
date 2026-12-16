/**
 * The run's mark taken out of what an Agent puts in a file (design 2026-12-16; the fourth review): only where it stands as itself — a
 * label of the server's (`〔mark name｜role〕`, agents/runtime/prompt.ts `speakerLabel`) or the mark as a token of its own, with no letter
 * or digit against it on either side. Never as digits inside other text: `11234562` is a number, whatever the mark. (The mark guards a
 * group's posts against labels the model might forge; a file is held to that, and to nothing that would change what it says.)
 *
 * Pure, erasable TypeScript: the making worker and the service both use it.
 */
const OPEN = "〔";
const CLOSE = "〕";

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `text` without the server's labels that carry `mark`, and without `mark` where it stands alone. */
export function withoutMarkToken(text: string, mark: string | null): string {
  if (mark === null || mark === "") return text;
  const token = `(?<![\\p{L}\\p{N}])${escape(mark)}(?![\\p{L}\\p{N}])`;
  return text.replace(new RegExp(`${OPEN}[^${OPEN}${CLOSE}\\n]*?${token}[^${OPEN}${CLOSE}\\n]*${CLOSE}`, "gu"), "").replace(new RegExp(token, "gu"), "");
}
