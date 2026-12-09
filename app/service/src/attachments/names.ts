/**
 * A file's display name, made fit (moved here unchanged from routes.ts, which re-exports it, so that a writer with no route — an
 * Agent's `send_file`, agents/tools/send-file.ts — cleans a name exactly as an upload's is cleaned).
 */

export const FILE_NAME_MAX_CHARS = 120;

/** Control, format (bidi overrides, zero-width...), lone surrogate and line/paragraph separator characters. */
const UNSAFE_CHARS = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;

/**
 * A client-supplied file name made fit for display (it is never used as a path): unsafe characters
 * removed, NFC, only the last path segment, trimmed, at most 120 characters; "file" when nothing is left.
 */
export function sanitizeFileName(raw: string | undefined): string {
  const clean = (raw ?? "").replace(UNSAFE_CHARS, "").normalize("NFC");
  const last = clean.slice(Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\")) + 1).trim();
  const capped = Array.from(last).slice(0, FILE_NAME_MAX_CHARS).join("").trimEnd();
  return capped === "" || capped === "." || capped === ".." ? "file" : capped;
}
