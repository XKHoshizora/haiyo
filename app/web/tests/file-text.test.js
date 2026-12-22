// What the viewer draws of the reader's text (src/data/fileText.js), against the texts the service's preview is tested with too.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fileTextView } from "../src/data/fileText.js";

const SAMPLES = JSON.parse(readFileSync(new URL("../../shared/fixtures/reader-texts.json", import.meta.url), "utf8"));

describe("the shared samples of the reader's text", () => {
  it.each(SAMPLES)("$name", ({ kind, text, end, view }) => {
    expect(fileTextView({ kind, text, end })).toStrictEqual(view);
  });
});

describe("a text with nothing to draw", () => {
  it("an empty file has no blocks; a file that is one long unfinished paragraph shows what was read of it", () => {
    expect(fileTextView({ kind: "text", text: "", end: true })).toStrictEqual({ blocks: [] });
    expect(fileTextView({ kind: "text", text: "一行没完", end: false })).toStrictEqual({ blocks: ["一行没完"] });
    expect(fileTextView({ kind: "xlsx", text: "## 表\n1\t12", end: false })).toStrictEqual({ sheets: [{ name: "表", rows: [] }] });
  });
});
