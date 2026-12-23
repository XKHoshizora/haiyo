import { describe, expect, it } from "vitest";
import { lineText } from "../src/agents/summary/job.ts";
import type { PlacedMessage } from "../src/agents/summary/store.ts";
import { attachmentLabel } from "../src/agents/runtime/context.ts";
import { redactQuery, redactUrl } from "../src/app.ts";
import { shown } from "../src/memory/review.ts";
import type { AttachmentRef } from "../src/messages/model.ts";

/**
 * Several attachments in one message, step-0 acceptance (T4 part 2, item 3): the readers this feature touched that need no database,
 * compared with the code BEFORE the feature — de3c6525 (`git merge-base HEAD de3c6525`; the feature's first commit, 36b63005, is its
 * child). For every EXISTING shape, the expected values below are literals; each was produced by the function as de3c6525 had it,
 * copied here VERBATIM (marked so) and run in this file, and the current code must return the same. The helpers those copies call
 * (`redactQuery` in app.ts, `shown` in memory/review.ts, `attachmentLabel` in agents/runtime/context.ts) are unchanged since
 * de3c6525. No database: this file runs where Postgres does not.
 */

// ───────── verbatim from de3c6525:app/service/src/app.ts (redactUrl)
function redactUrlAtBase(url: string, route?: string): string {
  const redacted = redactQuery(url);
  if (route === "/api/attachments/:id/:name") {
    // The route is known: its last segment is the name, however the rest of the path was written.
    const q = redacted.indexOf("?");
    const path = q < 0 ? redacted : redacted.slice(0, q);
    const cut = path.lastIndexOf("/");
    return `${path.slice(0, cut)}/[name]${q < 0 ? "" : redacted.slice(q)}`;
  }
  // (Any other path under the attachments prefix, a 404: by its pattern.)
  return redacted.replace(/^(\/api\/attachments\/[^/?]+)\/[^?]*/, "$1/[name]");
}
// ───────── end of the verbatim copy

// ───────── verbatim from de3c6525:app/service/src/agents/summary/job.ts (lineText; its PlacedMessage had `attachment`)
type PlacedMessageAtBase = Omit<PlacedMessage, "attachments"> & { attachment: AttachmentRef | null };
/** A message's text as the call is shown it: its attachment's label and its text, cleaned and cut at `maxWeight`. */
function lineTextAtBase(m: PlacedMessageAtBase, maxWeight: number): string {
  const label = m.attachment ? attachmentLabel({ name: m.attachment.name, image: m.attachment.inline === true }) : "";
  // The text as stored: an Agent's reply never holds a citation (its cites are stored beside it, tools/refs.ts; one of nothing
  // but token-shaped strings keeps them as text, citing nothing: conversation.ts `postAsAgent`), and what a person typed is
  // shown as typed everywhere.
  return shown([label, m.text].filter((s) => s !== "").join(" "), maxWeight);
}
// ───────── end of the verbatim copy

describe("redactUrl: what a request is logged as, for every route that existed before albums", () => {
  const ATTACHMENT = "/api/attachments/:id/:name";
  const cases: Array<[string, string | undefined, string]> = [
    ["/api/attachments/0a000000-0000-4000-8000-000000000001/报告.pdf", ATTACHMENT, "/api/attachments/0a000000-0000-4000-8000-000000000001/[name]"],
    ["/api/attachments/abc/%E6%8A%A5%E5%91%8A.pdf?download=1", ATTACHMENT, "/api/attachments/abc/[name]?[redacted]"],
    ["/api/attachments/abc/a/b/c.txt", ATTACHMENT, "/api/attachments/abc/a/b/[name]"],
    ["/api/attachments/abc/secret.pdf", undefined, "/api/attachments/abc/[name]"],
    ["/api/attachments/abc", undefined, "/api/attachments/abc"],
    ["/api/conversations/c1/messages?before=4&limit=100", "/api/conversations/:id/messages", "/api/conversations/c1/messages?[redacted]"],
    ["/api/search?q=%E7%A7%98%E5%AF%86", "/api/search", "/api/search?[redacted]"],
    ["/api/sync", "/api/sync", "/api/sync"],
    ["/api/conversations/c1/messages/7", "/api/conversations/:id/messages/:seq", "/api/conversations/c1/messages/7"],
  ];
  it("the base's copy returns the pinned literal, and so does the current code", () => {
    const want = cases.map(([url, , logged]) => [url, logged]);
    expect(cases.map(([url, route]) => [url, redactUrlAtBase(url, route)])).toEqual(want);
    expect(cases.map(([url, route]) => [url, redactUrl(url, route)])).toEqual(want);
  });
});

describe("the rolling summary's line of a message (summary/job.ts lineText), for every shape before albums", () => {
  const PDF: AttachmentRef = { id: "0a000000-0000-4000-8000-000000000001", name: "报告 \"终稿\".pdf", size: 123456, inline: false, mime: "application/pdf" };
  const PNG: AttachmentRef = { id: "0a000000-0000-4000-8000-000000000002", name: "照片.png", size: 99, inline: true, mime: "image/png" };
  const OLD: AttachmentRef = { id: "0a000000-0000-4000-8000-000000000003", name: "老文件.bin", size: 7, inline: false };
  const base = { at: 3, seq: 3, senderId: "u", name: "小安", handle: "ann", kind: "human" as const, mentions: null };
  const shapes: Array<[string, string, AttachmentRef | null, number, string]> = [
    ["a text", "早上好", null, 400, "早上好"],
    ["an empty text", "", null, 400, ""],
    ["a text over the weight, cut", "长".repeat(30), null, 10, "长长长长长长长长长长"],
    ["a captioned file (its line breaks folded)", "说明\n第二行", PDF, 400, "[文件：报告 \"终稿\".pdf] 说明 第二行"],
    ["a captionless file", "", OLD, 400, "[文件：老文件.bin]"],
    ["a captionless picture", "", PNG, 400, "[图片：照片.png]"],
    ["a captioned picture", "看这个", PNG, 400, "[图片：照片.png] 看这个"],
    ["a captioned file over the weight, cut", "很长的说明".repeat(10), PDF, 12, "[文件：报告 \"终稿\".pdf] 很"],
  ];
  it("the base's copy returns the pinned literal, and so does the current code (the one file as `attachments: [it]`)", () => {
    const want = shapes.map(([what, , , , line]) => [what, line]);
    expect(shapes.map(([what, text, file, maxWeight]) => [what, lineTextAtBase({ ...base, text, attachment: file }, maxWeight)])).toEqual(want);
    expect(shapes.map(([what, text, file, maxWeight]) => [what, lineText({ ...base, text, attachments: file ? [file] : [] }, maxWeight)])).toEqual(want);
  });
});
