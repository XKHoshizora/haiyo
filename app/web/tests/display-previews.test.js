import { describe, expect, it } from "vitest";
import { DIAGRAM_KINDS, displayFences } from "../../shared/display-fences.mjs";
import { searchHitView } from "../src/data/viewmodel.js";
import { copiedTextOf, drawnTextOf, lastPreview } from "../src/state/selectors.js";

const state = { agents: { agent: {} }, people: {} };
const preview = (from, text) => lastPreview(state, { rowMessage: { kind: "text", from, text } });

describe("display fences in a stream", () => {
  it.each(DIAGRAM_KINDS)("reports the open %s only on request and uses its usual preview label", (kind) => {
    const before = "````text\n```svg\n```\n````\n";
    const open = before + ` ~~~~${kind.toUpperCase()}\r\nabc\r\n~~~`;
    expect([...displayFences(open)]).toEqual([]);
    const [closed] = displayFences(open + "~");
    expect([...displayFences(open, { includeOpen: true })]).toEqual([
      expect.objectContaining({ kind, start: before.length, end: null, label: closed.label }),
    ]);
    expect([...displayFences(open + "~", { includeOpen: true })]).toEqual([closed]);
  });
});

describe("closed display fences in plain text", () => {
  it("labels search hits before a file name or choices are joined to their lines", () => {
    const text = "```layers\n上\n下\n```";
    const hit = (extra) => searchHitView({ conversationId: "c", seq: 1, senderId: "me", kind: "text", text, ...extra }, { meId: "me", now: 0 });
    expect(hit({ kind: "file", attachment: { name: "图.txt", inline: false } }).text).toBe("图.txt · [分层图]");
    expect(hit({ card: { question: "选哪个" } }).text).toBe("[分层图] · 选哪个");
  });

  it("copies a mention inside a fence as written while keeping name substitution outside", () => {
    const text = "```ratings\n@ab|很高\n```\n@ab";
    const mentions = [text.indexOf("@"), text.lastIndexOf("@")].map((start) => ({ id: "a", start, length: 3 }));
    const people = { a: { displayName: "小安" } };
    expect(copiedTextOf({ ...state, people }, { text, from: "me", mentions })).toBe("```ratings\n@ab|很高\n```\n@小安");
  });

  it.each(["agent", "me"])("labels the list, quote and search text but keeps the whole source for copy (%s)", (from) => {
    const text = ["前", "```ratings", "长".repeat(1000), "```", "~~~LAYERS", "上", "下", "~~~", "```mermaid", "图", "```", "```svg", "图", "```", "后"].join("\n");
    const expected = "前\n[评分]\n[分层图]\n[图]\n[图]\n后";
    expect(drawnTextOf(state, { text, from })).toBe(expected);
    expect(preview(from, text)).toBe(from === "agent" ? expected.replaceAll("\n", " ") : expected);
    expect(copiedTextOf(state, { text, from })).toBe(text);
  });

  it.each(["```ratings\n未完", "````layers\n上\n下\n```", "~~~svg\n图\n~~~ 尾", "```js\n```ratings\n内容\n```\n```", "行内 ```svg\n图\n```"])("keeps open, nested and ordinary code intact %#", (text) => {
    expect(preview("me", text)).toBe(text);
  });
});
