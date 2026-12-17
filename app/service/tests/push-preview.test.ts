import { describe, expect, test } from "vitest";
import { albumLabel, cutText, drawnText, messageLine, plainLine, previewOfMarkdown } from "../src/push/preview.ts";

/**
 * A push's words are the conversation list's line (push/preview.ts is a port of the web's `lastPreview`, `drawnText` and
 * `previewOfMarkdown`): each case below is run through the web's own functions and through the port, which must agree. Then what a push
 * adds of its own: one line, no control character, the cut at 120 with 「…」.
 */

type WebPreview = { previewOfMarkdown(text: unknown): string };
type WebDrawn = { drawnText(o: { text: unknown; mentions?: unknown; fromAgent?: boolean; known: (id: string) => { displayName?: string; name?: string } | null }): string };
type WebSelectors = { albumLabel(files: Array<{ inline: boolean }>): string };
// The web's modules, by path (not typed for this package).
const web = async <T>(path: string): Promise<T> => (await import(/* @vite-ignore */ new URL(path, import.meta.url).href)) as T;

const ch = (code: number) => String.fromCharCode(code);
const MARKDOWN_CASES = [
  "## 今天的安排\n\n- **九点** 开会\n- 看 [文档](https://example.test/doc) 和 `代码`",
  "> 引用\n> > 套娃\n\n1. 第一\n2) 第二\n- [x] 完成",
  "```js\nconst a = 1;\nconst b = 2;\n```\n后面的话",
  "get_user_name 和 2*3 和 a * b，~~删掉~~ ***很重要***",
  "| 表 | 格 |\n|---|---|\n| 1 | 2 |",
  "[脚注]: https://example.test\n真正的话 <https://example.test/x>",
  "***",
  `控制${ch(0x202e)}字符${ch(0x2066)}在这`,
  "长".repeat(700),
  "",
];

describe("the port agrees with the web's own list line", () => {
  test.each([false, true])("closed diagrams become labels before the push is cut (Agent %s)", (fromAgent) => {
    const text = ["前", "```ratings", "长".repeat(1000), "```", "~~~LAYERS", "上", "下", "~~~", "```mermaid", "图", "```", "```svg", "图", "```", "后"].join("\n");
    const line = messageLine({ kind: "text", text }, { fromAgent, known: () => null });
    expect(plainLine(line.text)).toBe("前 [评分] [分层图] [图] [图] 后");
    expect(line.cut).toBe(false);
    expect(messageLine({ kind: "text", text: "```ratings\n未完" }, { fromAgent, known: () => null }).text).not.toContain("[评分]");
  });

  test("previewOfMarkdown: the same line, case for case (the web's cut at 120)", async () => {
    const w = await web<WebPreview>("../../web/src/ui/markdownPreview.js");
    for (const text of MARKDOWN_CASES) expect([text.slice(0, 30), previewOfMarkdown(text)]).toEqual([text.slice(0, 30), w.previewOfMarkdown(text)]);
  });

  test("drawnText: mentions as @name, a gone one as sent, an Agent's marks and controls out", async () => {
    const w = await web<WebDrawn>("../../web/src/ui/drawnText.js");
    const names: Record<string, string> = { a1: "Wang Fang", a2: "小橘" };
    const known = (id: string) => names[id] ?? null;
    const webKnown = (id: string) => (names[id] ? { displayName: names[id] } : null);
    const cases = [
      { text: "@wf 你来吗 @xj", mentions: [{ id: "a1", start: 0, length: 3 }, { id: "a2", start: 8, length: 3 }], fromAgent: false },
      { text: "@gone 在吗", mentions: [{ id: "zz", start: 0, length: 5 }], fromAgent: false },
      { text: `@wf ${ch(0xfdd0)}标记${ch(0xfdd1)} 好`, mentions: [{ id: "a1", start: 0, length: 3 }], fromAgent: true },
      { text: `@wf 有${ch(0x202e)}控制`, mentions: [{ id: "a1", start: 0, length: 3 }], fromAgent: true },
      { text: "没有提到谁", mentions: [], fromAgent: false },
      { text: "@wf 重叠", mentions: [{ id: "a1", start: 0, length: 3 }, { id: "a2", start: 1, length: 2 }], fromAgent: false },
    ];
    for (const c of cases) expect(drawnText({ ...c, known })).toBe(w.drawnText({ ...c, known: webKnown }));
  });

  test("albumLabel: pictures, files, both", async () => {
    const w = await web<WebSelectors>("../../web/src/state/selectors.js");
    const sets = [[{ inline: true }, { inline: true }], [{ inline: false }, { inline: false }, { inline: false }], [{ inline: true }, { inline: false }]];
    expect(sets.map(albumLabel)).toEqual(["[2 张图片]", "[3 个文件]", "[2 个附件]"]);
    expect(sets.map(albumLabel)).toEqual(sets.map(w.albumLabel));
  });

  test("messageLine: a picture, a file, an album and its caption, a text, an Agent's Markdown, a proposal alone", () => {
    const o = { fromAgent: false, known: () => null };
    expect(messageLine({ kind: "file", text: "", attachment: { inline: true } }, o)).toEqual({ text: "[图片]", cut: false });
    expect(messageLine({ kind: "file", text: "说明", attachment: { inline: false } }, o)).toEqual({ text: "[文件]", cut: false });
    expect(messageLine({ kind: "file", text: "x（共 2 个附件，刷新页面查看全部）", attachment: { inline: true }, attachments: [{ inline: true }, { inline: false }], caption: "看" }, o)).toEqual({ text: "[2 个附件]看", cut: false });
    expect(messageLine({ kind: "text", text: "**你好**" }, o)).toEqual({ text: "**你好**", cut: false });
    expect(messageLine({ kind: "text", text: "**你好**" }, { ...o, fromAgent: true })).toEqual({ text: "你好", cut: false });
    expect(messageLine({ kind: "text", text: "", proposal: { id: "p" } }, { ...o, fromAgent: true })).toEqual({ text: "[设定提议]", cut: false });
    // An Agent's reply that is only the files it wrote (send_file): 「[文件]」; with words, its words; with its picture too, the picture's line.
    const files = [{ id: "f", name: "周报.md", size: 9, inline: false }];
    expect(messageLine({ kind: "text", text: "", files }, { ...o, fromAgent: true })).toEqual({ text: "[文件]", cut: false });
    expect(messageLine({ kind: "text", text: "周报在这里", files }, { ...o, fromAgent: true })).toEqual({ text: "周报在这里", cut: false });
    expect(messageLine({ kind: "text", text: "", attachment: { inline: true }, files }, { ...o, fromAgent: true })).toEqual({ text: "[图片]", cut: false });
    expect(messageLine({ kind: "text", text: "长".repeat(700) }, { ...o, fromAgent: true }).cut).toBe(true);
  });
});

describe("what a push adds", () => {
  test("one line, no control character, the cut at 120 code points with 「…」 (an emoji is one)", () => {
    expect(plainLine(`a\r\nb\tc${ch(0x2028)}d${ch(0x200b)}e${ch(0x202e)}f${ch(0x0007)}`)).toBe("a b c def");
    expect(cutText("字".repeat(120), 120)).toBe("字".repeat(120));
    expect(cutText("字".repeat(121), 120)).toBe(`${"字".repeat(120)}…`);
    expect(cutText("😀".repeat(200), 120)).toBe(`${"😀".repeat(120)}…`);
    expect(cutText("短", 120, true)).toBe("短…");
    expect(cutText("", 120, true)).toBe("");
    expect(cutText(`${ch(0xd800)}孤`, 120)).toBe("孤");
  });
});
