/**
 * Only the run's own delimiters identify a mark in a file. Even a standalone sequence of digits can be a real amount or ID.
 * The worker and the service use the same rule for file contents and names.
 */
const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Remove a delimited mark or speakerLabel (agents/runtime/prompt.ts), never the surrounding data. */
export function withoutMarkToken(text: string, mark: string | null): string {
  if (!mark) return text;
  return text.replace(new RegExp(`〔${escape(mark)}(?: [^〔〕｜\\r\\n]+｜[^〔〕\\r\\n]+)?〕`, "gu"), "");
}
