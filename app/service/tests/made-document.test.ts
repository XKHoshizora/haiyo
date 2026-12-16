import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkDocument,
  documentChanges,
  documentPreview,
  glyphsMissing,
  inline,
  parseMarkdown,
  pictureRefs,
  shownContent,
  storedContent,
  type Doc,
} from "../src/attachments/making/document.ts";
import { makeFile } from "../src/attachments/making/run.ts";
import type { MakeQuestion, MakeReply } from "../src/attachments/making/worker.ts";
import { Emitter } from "../src/attachments/reading/scan.ts";
import { readDocx } from "../src/attachments/reading/docx.ts";
import { readZip } from "../src/attachments/reading/zip.ts";
import { checkDocx, parseXml } from "./helpers/ooxml.ts";

/**
 * A document an Agent makes as Word or PDF (design 2026-12-16 §1, §2; attachments/making/document.ts, docx.ts, pdf.ts): the model's
 * Markdown read as the small subset we read, checked, and made in the worker — Word read back by our own reader, PDF drawn with only the
 * glyphs it uses, each with its language's font. No database.
 */

const doc = (markdown: string, stem = "文档"): Doc => {
  const out = checkDocument(markdown, stem);
  if (!out.ok) throw new Error(JSON.stringify(out.problems));
  return out.doc;
};
/** The service's side of the worker's one question, as in its own conversation: the words may be sent, no picture. */
const answer = async (q: MakeQuestion): Promise<MakeReply> => (q.kind === "document" ? { kind: "document", pictures: [] } : { kind: "table", names: {}, read: {} });
const make = (kind: "docx" | "pdf", markdown: string, stem = "文档", notes: Array<{ text: string; vault: boolean }> = []) =>
  makeFile({ kind, content: markdown, earlier: null, name: `${stem}.${kind}`, maxBytes: 50_000_000, mark: null, notes }, new AbortController().signal, answer);

const REPORT = [
  "# 出張報告書",
  "",
  "2026年12月の**大阪出張**の報告です。詳細は [社内サイト](https://example.com/r) を参照。",
  "二行目はそのまま改行。",
  "",
  "## 日程",
  "",
  "- 12月1日：移動、*打合せ*",
  "  - 字下げした項目も同じリスト",
  "",
  "1. 準備",
  "2. 実施",
  "",
  "| 項目 | 金額（円） |",
  "|---|---:|",
  "| 交通費 | 14,720 |",
  "| 宿泊費 \\| 朝食付き | 9,800 |",
  "",
  "---",
  "",
  "#### 四つ目の見出しは書いたまま",
  "> 引用は言葉だけ",
  "",
  "```",
  "=1+1 はコードの行",
  "```",
  "",
  "![工場の写真](〔f3〕)",
  "",
  "[危ないリンク](javascript:alert(1)) は文字のまま。",
].join("\n");

describe("the Markdown we read, and nothing more", () => {
  it("a numbered list goes on counting across blank lines and paragraphs; one that starts at 1 again is a new list (seen live 2026-12-16: 1. 1. 1.)", () => {
    const lists = (md: string) => parseMarkdown(md).flatMap((b) => (b.k === "list" ? [[b.start, b.items.length]] : []));
    expect(lists("1. 甲\n\n2. 乙\n\n3. 丙")).toEqual([[1, 3]]);
    expect(lists("1. 甲\n\n说明一下\n\n2. 乙")).toEqual([[1, 1], [2, 1]]);
    expect(lists("1. 甲\n2. 乙\n\n1. 丙")).toEqual([[1, 2], [1, 1]]);
    expect(lists("- 甲\n\n- 乙")).toEqual([[1, 2]]);
  });

  it("headings, paragraphs with their line breaks, lists one level deep, a pipe table, a picture on its own line; anything else as written", () => {
    const blocks = parseMarkdown(REPORT);
    expect(blocks.map((b) => b.k)).toEqual(["heading", "paragraph", "heading", "list", "list", "table", "paragraph", "paragraph", "picture", "paragraph"]);
    expect(blocks[1]).toEqual({
      k: "paragraph",
      runs: [{ text: "2026年12月の" }, { text: "大阪出張", bold: true }, { text: "の報告です。詳細は " }, { text: "社内サイト", link: "https://example.com/r" }, { text: " を参照。\n二行目はそのまま改行。" }],
    });
    expect(blocks[3]).toEqual({ k: "list", ordered: false, start: 1, items: [[{ text: "12月1日：移動、" }, { text: "打合せ", italic: true }], [{ text: "字下げした項目も同じリスト" }]] });
    expect(blocks[5]).toMatchObject({ k: "table", header: [[{ text: "項目" }], [{ text: "金額（円）" }]], rows: [[[{ text: "交通費" }], [{ text: "14,720" }]], [[{ text: "宿泊費 | 朝食付き" }], [{ text: "9,800" }]]] });
    expect(blocks[6]).toEqual({ k: "paragraph", runs: [{ text: "#### 四つ目の見出しは書いたまま\n引用は言葉だけ" }] });
    expect(blocks[7]).toEqual({ k: "paragraph", runs: [{ text: "=1+1 はコードの行" }] });
    expect(blocks[8]).toEqual({ k: "picture", ref: "〔f3〕", alt: "工場の写真" });
    // A link to anything but http(s) is its words as written; an escape is the character.
    expect(blocks[9]).toEqual({ k: "paragraph", runs: [{ text: "[危ないリンク](javascript:alert(1)) は文字のまま。" }] });
    expect(inline("a\\*b\\* **粗和*斜*体** 中 `代码`")).toEqual([{ text: "a*b* " }, { text: "粗和", bold: true }, { text: "斜", bold: true, italic: true }, { text: "体", bold: true }, { text: " 中 代码" }]);
  });

  it("a document's title is its first heading, else the file's name; its language by its words; its pictures by their numbers", () => {
    const d = doc(REPORT);
    expect([d.title, d.language]).toEqual(["出張報告書", "ja"]);
    expect(pictureRefs(d)).toEqual(["f3"]);
    expect(doc("没有标题，只有一段话。", "会议纪要").title).toBe("会议纪要");
    expect(doc("Plain English only.", "notes").language).toBe("en");
  });

  it("a document with no text and no picture is not made: one plain fact", () => {
    expect(checkDocument("   \n\n---\n", "x")).toEqual({ ok: false, problems: [{ check: "empty", text: "文档是空的，没有发：content 里没有内容。" }] });
    expect(checkDocument(undefined, "x")).toMatchObject({ ok: false, problems: [{ check: "shape" }] });
  });
});

describe("what is kept and shown again", () => {
  it("stored with each picture's number as its place among the pictures; shown to a later run with that run's numbers, or as gone", () => {
    const stored = storedContent(REPORT, (s) => s, ["f3"]);
    expect(stored).toContain("![工場の写真](picture:1)");
    expect(stored).not.toContain("f3");
    const made = { kind: "pdf" as const, content: stored, pictures: ["00000000-0000-4000-8000-000000000003"] };
    expect(shownContent(made, () => "f7")).toContain("![工場の写真](f7)");
    expect(shownContent(made, () => null)).toContain("![工場の写真](图片已不可用)");
  });

  it("the preview: the title, the first three lines after it, and a PDF's pages", () => {
    expect(documentPreview(doc(REPORT), 2)).toEqual({
      title: "出張報告書",
      lines: ["2026年12月の大阪出張の報告です。詳細は 社内サイト (https://example.com/r) を参照。", "二行目はそのまま改行。", "日程"],
      pages: 2,
    });
    expect(documentPreview(doc("| a | b |\n|--|--|\n| 1 | 2 |"))).toEqual({ title: "文档", lines: ["a | b", "1 | 2"] });
  });

  it("what a new version changes, counted by us: sections added or gone, paragraphs kept, changed, new", () => {
    const before = "# 计划\n\n## 交通\n\n坐高铁。\n\n## 住宿\n\n住酒店。";
    expect(documentChanges(before, "# 计划\n\n## 交通\n\n坐高铁。\n\n## 住宿\n\n住酒店。\n\n## 预算\n\n三千元。")).toEqual(["多了「预算」一节", "原来的 5 段都在", "新写了 2 段"]);
    expect(documentChanges(before, "# 计划\n\n## 交通\n\n坐飞机。")).toEqual(["少了「住宿」一节", "原来的 5 段里有 2 段改了或删了，比如「坐高铁。」", "新写了 1 段"]);
  });
});

describe("made in the worker", () => {
  it("Word: a package with nothing reaching outside it — no external relationship, field or template — read back by our own reader as its text", async () => {
    const made = await make("docx", REPORT.replace("![工場の写真](〔f3〕)", ""));
    if (!made.ok) throw new Error(JSON.stringify(made));
    const { parts, document } = checkDocx(made.bytes);
    expect(parts.has("word/document.xml") && parts.has("word/numbering.xml")).toBe(true);
    // Every run in the language's East Asian font and language.
    const xml = parts.get("word/document.xml")!.toString("utf8");
    expect(xml).toContain('w:eastAsia="游明朝"');
    expect(xml).toContain('w:eastAsia="ja-JP"');
    expect(document.name).toBe("w:document");
    // The link is its words and its address, never a hyperlink.
    expect(xml).not.toContain("w:hyperlink");
    const out = new Emitter(0, 1_000_000);
    await readDocx(readZip(made.bytes), out);
    expect(out.page).toContain("社内サイト (https://example.com/r)");
    expect(out.page).toContain("交通費\t14,720");
  });

  it("Chinese Word files say so in every run", async () => {
    const made = await make("docx", ("# 会议纪要\n\n今天定了三件事。"));
    if (!made.ok) throw new Error("not made");
    const xml = checkDocx(made.bytes).parts.get("word/document.xml")!.toString("utf8");
    expect([xml.includes('w:eastAsia="等线"'), xml.includes('w:eastAsia="zh-CN"')]).toEqual([true, true]);
  });

  it("PDF: its pages counted, its fonts embedded as subsets of only the glyphs used, Japanese in the JP font and a character it lacks in the SC one", async () => {
    const made = await make("pdf", (`${REPORT.replace("![工場の写真](〔f3〕)", "")}\n\n这是简体中文的「这」。`));
    if (!made.ok) throw new Error(JSON.stringify(made));
    expect(made.pages).toBe(1);
    const text = made.bytes.toString("latin1");
    expect(text.startsWith("%PDF-")).toBe(true);
    // Subsets: a font's name begins with six capitals and a plus.
    const fonts = [...text.matchAll(/\/BaseFont \/([A-Z]{6}\+[^\s/]+)/g)].map((m) => m[1]!.slice(7));
    expect(fonts).toEqual(expect.arrayContaining(["NotoSansJP-Regular", "NotoSansJP-Bold"]));
    // Far smaller than the fonts themselves (4.5 MB each): only the glyphs used.
    expect(made.bytes.length).toBeLessThan(300_000);
    // No script, launch action or attached file; the one link a URI.
    expect(text).not.toMatch(/\/JavaScript|\/JS |\/Launch|\/EmbeddedFile/);
    expect(text).toContain("/URI (https://example.com/r)");
  });

  it("PDF: a character neither font can draw is never an empty box — the file is not made, and the characters are said", async () => {
    expect(await make("pdf", "# 旅行\n\n玩得很开心😀，下次再去🎉。")).toEqual({ ok: false, why: "problems", problems: [{ check: "glyphs", text: glyphsMissing(["😀", "🎉"]) }] });
  });

  it("the place's guard over a document, in the worker, after it is written: any hit and nothing is made, said by where only", async () => {
    const note = [{ text: "门禁密码是 884212", vault: true }];
    for (const kind of ["docx", "pdf"] as const) {
      expect(await make(kind, "# 周报\n\n门禁 884212 别忘了。", "周报", note)).toEqual({ ok: false, why: "vault", where: "words" });
      expect(await make(kind, "# 周报\n\n| 号 | 码 |\n|---|---|\n| 884 | 212 |", "周报", note)).toEqual({ ok: false, why: "vault", where: "together" });
      expect(await make(kind, "# 周报\n\n没什么。", "884212", note)).toEqual({ ok: false, why: "vault", where: "name" });
      expect((await make(kind, "# 周报\n\n没什么。", "周报", note)).ok).toBe(true);
    }
  });

  it("a long Japanese PDF runs onto its pages within the worker's heap and time", async () => {
    const paragraph = "本日の会議では、来期の計画について議論しました。売上目標、人員配置、新製品の発売時期について、各部署から意見が出され、全体として合意に至りました。";
    const markdown = Array.from({ length: 10 }, (_, i) => `## 第${i + 1}章\n\n${Array.from({ length: 14 }, () => paragraph).join("\n\n")}`).join("\n\n");
    const started = Date.now();
    const made = await make("pdf", (`# 議事録\n\n${markdown}`));
    if (!made.ok) throw new Error(JSON.stringify(made));
    expect(made.pages).toBeGreaterThanOrEqual(10);
    expect(Date.now() - started).toBeLessThan(15_000);
  });
});

describe("the fonts and the two packages, only where a file is made", () => {
  it("docx and pdfkit are imported by the two writers alone, and the writers by the making worker alone, when a file asks for them", () => {
    const src = join(__dirname, "..", "src");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory()) walk(join(dir, e.name));
        else if (e.name.endsWith(".ts")) files.push(join(dir, e.name));
      }
    };
    walk(src);
    const importers = (pattern: RegExp) => files.filter((f) => pattern.test(readFileSync(f, "utf8"))).map((f) => f.slice(src.length + 1).replace(/\\/g, "/"));
    expect(importers(/from "docx"/)).toEqual(["attachments/making/docx.ts"]);
    expect(importers(/from "pdfkit"/)).toEqual(["attachments/making/pdf.ts"]);
    // Statically, nobody imports either writer (a type alone is erased); the worker loads each when it is asked for such a file.
    const making = (list: string[]) => list.filter((f) => f.startsWith("attachments/making/"));
    expect(making(importers(/^import (?!type)[^;]*from "\.\/(docx|pdf)\.ts"/m))).toEqual([]);
    const lines = files.flatMap((f) => readFileSync(f, "utf8").split("\n").filter((l) => /from "[^"]*making\/(docx|pdf)\.ts"/.test(l)));
    expect(lines.filter((l) => !l.startsWith("import type "))).toEqual([]);
    // (The worker loads either writer; the Word writer loads the PDF writer's glyph picker, inside the same worker.)
    expect(making(importers(/import\("\.\/(docx|pdf)\.ts"\)/))).toEqual(["attachments/making/docx.ts", "attachments/making/worker.ts"]);
    expect(importers(/assets.*fonts|NotoSans/)).toEqual(["attachments/making/pdf.ts"]);
    // (9) Everything the model wrote is read, checked, calculated and laid out in the making worker: the service's own code calls none of
    // it (it hands the input over as it came, attachments/making/run.ts `makeFile`).
    const outside = files.filter((f) => !f.includes(`${join("attachments", "making")}`));
    const used = /\b(checkTable|workbookOf|writeXlsx|checkDocument|parseMarkdown|changesSince|documentChanges|previewOf|documentPreview|withhold|sourceMisses)\(/;
    expect(outside.filter((f) => used.test(readFileSync(f, "utf8"))).map((f) => f.slice(src.length + 1))).toEqual([]);
    // (The helper that reads the XML of what is made is the tests', not the service's.)
    expect(parseXml('<?xml version="1.0" encoding="UTF-8"?><a/>', "t", "any").name).toBe("a");
  });
});
