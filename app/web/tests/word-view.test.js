// What the page draws of a Word file: the Markdown the service makes of the shared samples (service tests/reading-docx-view.test.ts holds that
// it makes this), through the page's one Markdown reader with its checks (src/ui/markdownPipeline.js, markdownTree.js).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderToTree } from "../src/ui/markdownPipeline.js";
import { validateTree } from "../src/ui/markdownTree.js";

const { samples } = JSON.parse(readFileSync(new URL("../../shared/fixtures/word-view.json", import.meta.url), "utf8"));

const show = (node) => {
  if (typeof node === "string") return node;
  if (node.tag === "br") return "<br>";
  const { start, href } = node.props ?? {};
  const inner = (node.children ?? []).filter((child) => child !== "\n").map(show).join("");
  return `<${node.tag}${start ? ` start=${start}` : ""}${href ? ` href=${href}` : ""}>${inner}</${node.tag}>`;
};

describe("a Word file as the page draws it", () => {
  it.each(samples)("$name", ({ markdown, shown }) => {
    const { tree } = renderToTree(markdown, { now: () => 0 });
    expect(tree.filter((node) => node !== "\n").map(show)).toEqual(shown);
    expect(validateTree(tree).ok).toBe(true);
  });

  // (The page cuts the words of a long link: the service writes such a one as words.)
  it.each(samples)("leaves out nothing an Agent reads of it: $name", ({ markdown, lines }) => {
    const words = (node) => (typeof node === "string" ? node : (node.children ?? []).map(words).join(""));
    const drawn = Array.from(renderToTree(markdown, { now: () => 0 }).tree.map(words).join(""));
    // (Character by character, wherever it stands: a text box stands elsewhere in an Agent's lines.)
    const missing = Array.from(lines.replace(/\s/gu, "")).filter((c) => {
      const at = drawn.indexOf(c);
      if (at !== -1) drawn.splice(at, 1);
      return at === -1;
    });
    expect(missing).toEqual([]);
  });
});
