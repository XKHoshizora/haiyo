import type { Envelope, RenderedPart } from "../protocol/frames.ts";

/**
 * THE MESSAGE A RUN SENDS, every product's (Claude Code, Codex, and the DeepSeek Harness plugin, app/dsh-plugin): the envelope's history
 * and the turns to answer as one text. A module of its own, importing nothing that runs, so a product built elsewhere (bundled into the
 * plugin) takes it without the command-line products.
 */

/**
 * SECURITY S4-1: Claude Code expands `@<path>` in a user prompt by itself — the harness reads the file and attaches it, with no tool call,
 * so neither `--tools ""` nor the init assertion stands in the way. MEASURED 2026-12-09 on Claude Code 2.1.339 (haiku, no tools): an
 * absolute `@path` AND a bare relative `@name` in the run's folder are both read and quoted; the full-width ＠ (U+FF20) is not; an
 * `@path` inside the system prompt file is not expanded. So EVERY `@` that starts a word is written ＠ — a handle too (`@helper` reads
 * `＠helper`: a name of a file in the run's folder looks exactly like a handle, and the folder holds the run's own files). Only an `@`
 * followed by white space or the end stays.
 */
const PATH_MENTION = /@(?=\S)/g;
const unmentioned = (s: string): string => s.replace(PATH_MENTION, "＠");

const partText = (p: RenderedPart): string =>
  unmentioned(p.type === "text" ? p.text : p.kind === "image" ? `〔图片 ${p.ref}〕` : `〔文件 ${p.ref}：${p.name}〕`);

/**
 * The message a run sends: the plan's history oldest first (the product's own earlier turns marked as its own), then the turns to answer
 * under the heading the system text names (view.ts `ASKED_ONLY`: 「要回答的消息」). Headings only — every word of a turn is the plan's,
 * every `@` followed by a non-space character in them written ＠ (S4-1, `unmentioned`).
 */
export function composeMessage(e: Envelope): string {
  const lines: string[] = [];
  const turns = e.history ?? [];
  if (turns.length > 0) lines.push("对话（从早到晚）：", "");
  for (const t of turns) {
    if (t.role === "assistant") lines.push("〔你之前的回复〕");
    lines.push(...t.parts.map(partText), "");
  }
  if (e.asked.length > 0) lines.push("「要回答的消息」", "");
  for (const a of e.asked) lines.push(...a.parts.map(partText), "");
  return lines.join("\n");
}
