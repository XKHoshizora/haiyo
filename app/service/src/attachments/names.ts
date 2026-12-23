/**
 * A file's display name, made fit (moved here unchanged from routes.ts, which re-exports it, so that a writer with no route — an
 * Agent's `send_file`, agents/tools/send-file.ts — cleans a name exactly as an upload's is cleaned).
 */

export const FILE_NAME_MAX_CHARS = 120;
/** The longest ending, its dot included, taken for an extension (as `EXTENSION_MAX` of the web's ui/fileKind.js). */
const EXTENSION_MAX_CHARS = 16;

/** Control, format (bidi overrides, zero-width...), lone surrogate and line/paragraph separator characters, and noncharacters. */
const UNSAFE_CHARS = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Noncharacter_Code_Point}]/gu;

/**
 * A client-supplied file name made fit for display (it is never used as a path): unsafe characters
 * removed, NFC, only the last path segment, trimmed, at most 120 characters; "file" when nothing is left.
 * A longer name is cut before its extension: what a file opens with, here and on a computer, is told by that.
 */
export function sanitizeFileName(raw: string | undefined): string {
  const clean = (raw ?? "").replace(UNSAFE_CHARS, "").normalize("NFC");
  const last = clean.slice(Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\")) + 1).trim();
  const chars = Array.from(last);
  const dot = chars.lastIndexOf(".");
  const extension = chars.length > FILE_NAME_MAX_CHARS && dot > 0 && chars.length - dot <= EXTENSION_MAX_CHARS ? chars.slice(dot).join("") : "";
  const capped = chars.slice(0, FILE_NAME_MAX_CHARS - Array.from(extension).length).join("").trimEnd() + extension;
  return capped === "" || capped === "." || capped === ".." ? "file" : capped;
}

/**
 * A picture, a sound, a video or a PDF somebody sent has no text here: neither a preview nor a view of it as text. The web shows an SVG by
 * name as a drawing even when the sniffer kept its markup opaque. (`mime`: absent on a message from before it was kept.)
 */
export const withoutText = (file: { inline: boolean; name: string; mime?: string | undefined }): boolean =>
  file.inline || /\.svg$/i.test(file.name) || /^(image|audio|video)\//.test(file.mime ?? "") || file.mime === "application/pdf";
