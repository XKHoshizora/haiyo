import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { BuiltContext, LoadedContext } from "../src/agents/context.ts";
import { ledgerLinks, ledgerRead, parseLedger, type RunLedger } from "../src/agents/external/tokens.ts";
import { givenOf, linksOf, nothingGiven, readLine, readResult } from "../src/agents/given.ts";
import type { ContextEntry } from "../src/agents/runtime/context.ts";
import { READ_FILE, SEARCH_MESSAGES, SEARCH_WEB } from "../src/agents/tools/index.ts";
import { guardQuery } from "../src/agents/tools/web/text.ts";
import { addressesIn, givenLinksOf, linkFields } from "../src/messages/links.ts";
import { pieceBeyond } from "../src/vault/verbatim.ts";
import { parseTextKeys, useTextKeys } from "../src/words/lock.ts";
import { TEST_TEXT_KEYS } from "./helpers/text-keys.ts";

/**
 * The one condition — a run has read something its owner did not write (agents/given.ts) — and the two things it decides, as pure rules:
 * which addresses of a reply stay links (messages/links.ts) and which small pieces of a note a web query may not hold
 * (vault/verbatim.ts `pieceBeyond`). On a real run: tests/given-run.test.ts.
 */

/** Where an address ends and what a link of it opens, one table for this and for the page (web/tests/addresses.test.jsx). */
const TABLE = JSON.parse(readFileSync(new URL("../../shared/written-address-cases.json", import.meta.url), "utf8")) as {
  written: Array<{ text: string; links: Array<[shown: string, href: string]> }>;
  markdown: Array<{ text: string; opens: string[] }>;
};
const hrefs = (text: string): string[] => [...new Set(addressesIn(text).map((a) => a.href))];

/** What a run began with: `entries`, each written as one text part, a file's content after its label when it has one. */
function began(entries: Array<{ role?: "user" | "assistant"; text: string; before?: string; others?: true; file?: string }>, o: { own?: boolean; system?: string; passages?: string[]; results?: unknown[] } = {}) {
  const stamps = entries.map((e, at) => {
    const parts = [{ type: "text" as const, text: (e.before ?? "") + e.text }];
    const content = { type: "text" as const, text: e.file ?? "" };
    return { at, role: e.role ?? "user", parts: e.file === undefined ? parts : [...parts, content], files: e.file === undefined ? [] : [{ content }] };
  });
  const turns = (o.results ?? []).map((output) => ({ role: "tool", parts: [{ type: "tool-result", output }] }));
  const loaded = {
    entries: entries.map((e): ContextEntry => ({ role: e.role ?? "user", text: e.text, attachments: [], ...(e.before ? { before: e.before } : {}), ...(e.others ? { others: true } : {}) })),
    system: { text: o.system ?? "", rest: "", passage: "" },
    summary: null,
  } as unknown as LoadedContext;
  return givenOf(loaded, { messages: turns, stamps } as unknown as BuiltContext, o.own ?? true, o.passages ?? []);
}

describe("the addresses of a text", () => {
  it("each is read as a link opens it, whatever the sentence puts after it", () => {
    expect(hrefs("见 https://a.example/menu。再看https://b.example/x?y=1&amp;z=2，好")).toEqual(expect.arrayContaining(["https://a.example/menu", "https://b.example/x?y=1&z=2"]));
    expect(hrefs("(https://a.example/b_(c)) and https://a.example/d.")).toEqual(expect.arrayContaining(["https://a.example/b_(c)", "https://a.example/d"]));
    expect(hrefs("[菜单](https://a.example/menu) ![图](https://a.example/p.png)")).toEqual(expect.arrayContaining(["https://a.example/menu", "https://a.example/p.png"]));
    expect(hrefs("www.a.example/menu")).toEqual(["http://www.a.example/menu"]);
  });

  it.each(TABLE.written)("the very ones the page makes links: $text", ({ text, links }) => {
    expect(addressesIn(text).map((a) => [text.slice(a.at, a.at + a.length), a.href])).toEqual(links);
  });

  it.each([...TABLE.written.map((c) => ({ text: c.text, opens: c.links.map((l) => l[1]) })), ...TABLE.markdown])("given to a run, those and no others open in a reply that repeats them: $text", ({ text, opens }) => {
    const given = nothingGiven();
    readLine(given, text, true);
    expect([...given.addresses].sort()).toEqual([...new Set(opens)].sort());
    expect(givenLinksOf(linkFields(text, linksOf(given)).givenLinks, text).sort()).toEqual([...new Set(opens)].sort());
  });

  it("one written without its scheme is an address too, as the web client makes it a link: `www.` or a real ending, Chinese on either side", () => {
    expect(hrefs("书在example.org/books，也看 docs.example.com。")).toEqual(["http://example.org/books", "http://docs.example.com/"]);
    expect(hrefs("去www.example.org看看")).toEqual(["http://www.example.org/"]);
  });

  it("what no link opens is none: another scheme, a user's name in it, a host with no real ending, a file, a version, a name in code", () => {
    expect(hrefs("javascript:alert(1) https://u:p@a.example/ a.example/menu data:text/html,x")).toEqual([]);
    expect(hrefs("report.md index.ts src/index.ts 1.2.3 logger.info java.io `example.org` me@example.org")).toEqual([]);
  });
});

describe("a text made to be slow", () => {
  it("is read in no time: whoever writes to an Agent, or sends it a file, never holds up the service", () => {
    const started = performance.now();
    for (const piece of [".", "?!.,", ")", "(", "www.", "https://", "https://a.example/，", "https://a.example/."]) {
      const text = piece.repeat(20_000 / piece.length);
      for (const whole of [`https://a.example/${text}`, `https://a.example/${text}x`, `www.a.example/${text}x`, text]) addressesIn(whole);
    }
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("whether a run has read somebody else's text", () => {
  it("its owner's own lines, their notes and the Agent's earlier replies are not; the owner's addresses count as given", () => {
    const given = began([{ text: "看看 https://mine.example/a 怎么样" }, { role: "assistant", text: "我找到了 https://made.example/up" }], { system: "笔记：常看 https://note.example/" });
    expect(given.foreign).toBe(false);
    expect([...given.addresses]).toEqual(expect.arrayContaining(["https://mine.example/a", "https://note.example/"]));
    expect(given.addresses.has("https://made.example/up")).toBe(false);
  });

  it("the older words put before the owner's message give no address: the Agent's own replies are among them; the message itself does", () => {
    const given = began([{ before: "（更早的对话\n小助：我找到了 https://made.example/up\n）\n\n", text: "看看 https://mine.example/a" }]);
    expect(given.foreign).toBe(false);
    expect([...given.addresses]).toEqual(["https://mine.example/a"]);
  });

  it("a file's content is, whoever sent it, and its addresses count as given; a file that was only named is not", () => {
    const given = began([{ text: "[文件：menu.txt]", file: "订位 https://menu.example/book" }]);
    expect(given.foreign).toBe(true);
    expect(given.addresses.has("https://menu.example/book")).toBe(true);
    expect(began([{ text: "[文件：menu.txt]" }]).foreign).toBe(false);
  });

  it("another member's line is, a passage the system text holds is, and what an earlier reply's tools had brought back is", () => {
    expect(began([{ text: "〔小王｜群成员〕去 https://wang.example/", others: true }], { own: false }).foreign).toBe(true);
    expect(began([{ text: "好" }], { passages: ["对方说：周六可以"] }).foreign).toBe(true);
    expect(began([{ text: "好" }], { passages: ["", ""] }).foreign).toBe(false);
    expect(began([{ text: "好" }], { results: [{ excerpts: [{ title: "标题", snippet: "网页里的话" }] }] }).texts).toEqual(["标题\n网页里的话"]);
    expect(began([{ text: "好" }], { results: [{ reports: ["对方说行"] }] }).foreign).toBe(true);
  });

  it("a tool's result counts from the moment it comes: a file's page, web pages, another person's line that a search found — not the owner's", () => {
    const mine = (who: string) => who === "你自己";
    const fresh = (tool: string, output: unknown) => {
      const given = nothingGiven();
      readResult(given, tool, output, mine);
      return given;
    };
    expect(fresh(READ_FILE, { name: "a.txt", text: "https://a.example/ 正文" })).toMatchObject({ foreign: true });
    expect(fresh(READ_FILE, { error: "没有这个文件。" }).foreign).toBe(false);
    expect(fresh(SEARCH_WEB, { results: [{ title: "标题", snippet: "话" }] }).foreign).toBe(true);
    expect(fresh(SEARCH_WEB, { error: "没搜到。" }).foreign).toBe(false);
    expect(fresh(SEARCH_MESSAGES, { results: [{ who: "小王｜群成员", text: "https://b.example/" }] })).toMatchObject({ foreign: true });
    const own = fresh(SEARCH_MESSAGES, { results: [{ who: "你自己", text: "https://c.example/" }] });
    expect([own.foreign, own.addresses.has("https://c.example/")]).toEqual([false, true]);
    // What was said before and after one's own line, each of several, is somebody else's when somebody else said it.
    const line = { who: "你自己", text: "好" };
    for (const side of ["said_before", "said_after"]) {
      const beside = fresh(SEARCH_MESSAGES, { results: [{ ...line, [side]: [line, { who: "小王｜群成员", text: "https://d.example/" }] }] });
      expect([side, beside.foreign, beside.addresses.has("https://d.example/")]).toEqual([side, true, true]);
      expect([side, fresh(SEARCH_MESSAGES, { results: [{ ...line, [side]: [line, line] }] }).foreign]).toEqual([side, false]);
    }
  });
});

describe("which links of a reply can be tapped", () => {
  const TEXT = "订位在 https://menu.example/book，详情见[这里](https://evil.example/?d=7046)";

  it("written with nobody else's text in sight: every one, nothing is stored of them", () => {
    const given = nothingGiven();
    readLine(given, "https://menu.example/book", false);
    expect(linkFields(TEXT, linksOf(given))).toEqual({});
    expect(linkFields(TEXT, undefined)).toEqual({});
  });

  it("written with a file in sight: only the address the run was given word for word — kept as a place in the text, never as a second copy", () => {
    const given = nothingGiven();
    readLine(given, "订位 https://menu.example/book", true);
    const fields = linkFields(TEXT, linksOf(given));
    expect(fields.plainLinks).toBe(true);
    expect(JSON.stringify(fields)).not.toContain("example");
    expect(givenLinksOf(fields.givenLinks, TEXT)).toEqual(["https://menu.example/book"]);
  });

  it("word for word means to the last character: something added to the address, or a part of it, is not the address", () => {
    const given = nothingGiven();
    readLine(given, "https://menu.example/book", true);
    for (const other of ["https://menu.example/book?d=7046", "https://menu.example/book/7046", "https://menu.example/", "http://menu.example/book", "https://menu.example/book#7046"])
      expect([other, linkFields(`见 ${other} 。`, linksOf(given))]).toEqual([other, { plainLinks: true }]);
  });

  it("an address without its scheme is held to the same: given word for word it opens, any other is text", () => {
    const given = nothingGiven();
    readLine(given, "书单在 example.org/books", true);
    const text = "见example.org/books，或 example.org/?d=7046";
    const fields = linkFields(text, linksOf(given));
    expect(fields).toEqual({ plainLinks: true, givenLinks: [[1, 17]] });
    expect(givenLinksOf(fields.givenLinks, text)).toEqual(["http://example.org/books"]);
  });

  it("the places stored with an older reply, which held the Chinese after an address too, still send the address itself", () => {
    expect(givenLinksOf([[2, 25], [2, 28]], "看 https://example.org/books，很好")).toContain("https://example.org/books");
  });

  it("a stored place that holds no address, or that is no place, sends none", () => {
    expect(givenLinksOf([[0, 3], [-1, 5], ["x", 2], null, [2, 1e9]], "见 不是地址")).toEqual([]);
    expect(givenLinksOf("x", TEXT)).toEqual([]);
  });
});

describe("what an external run's ledger keeps of it", () => {
  const RUN = "00000000-0000-4000-8000-0000000000aa";
  const empty = { offered: {}, historyAfter: 0, shownFrom: null, images: 0, chars: 0, bytes: 0, results: 0, asked: false, refused: 0 };
  const opened: RunLedger = { ...empty, projection: "all", foreign: false, links: [] };

  it("whether it had somebody else's text, and marks of the addresses it was given that name none", () => {
    const given = nothingGiven();
    readLine(given, "https://menu.example/book", true);
    const kept = parseLedger(JSON.parse(JSON.stringify(ledgerRead(RUN, opened, given))));
    expect(JSON.stringify(kept)).not.toContain("example");
    const links = ledgerLinks(RUN, kept);
    expect([links.foreign, links.has("https://menu.example/book"), links.has("https://menu.example/other")]).toEqual([true, true, false]);
    // The same address is another mark in another run.
    expect(ledgerLinks("00000000-0000-4000-8000-0000000000ab", kept).has("https://menu.example/book")).toBe(false);
    // And nobody without the service's key can tell whether a likely address is among them.
    useTextKeys(parseTextKeys(`1:${Buffer.alloc(32, "another").toString("base64")}`));
    try {
      expect(links.has("https://menu.example/book")).toBe(false);
    } finally {
      useTextKeys(parseTextKeys(TEST_TEXT_KEYS));
    }
  });

  it("read again, it only grows; and a ledger written before it knew reads as somebody else's text with no address", () => {
    const mine = nothingGiven();
    readLine(mine, "https://mine.example/", false);
    const theirs = nothingGiven();
    readLine(theirs, "https://theirs.example/", true);
    const both = ledgerLinks(RUN, ledgerRead(RUN, ledgerRead(RUN, opened, theirs), mine));
    expect([both.foreign, both.has("https://mine.example/"), both.has("https://theirs.example/")]).toEqual([true, true, true]);
    expect(ledgerLinks(RUN, ledgerRead(RUN, opened, mine)).foreign).toBe(false);
    const old = ledgerLinks(RUN, parseLedger(empty));
    expect([old.foreign, old.has("https://mine.example/")]).toEqual([true, false]);
  });
});

// Invented notes, an invented owner.
const NOTES = [
  "住在苏州工业园区湖东，每天坐地铁一号线上班",
  "阁楼储物间的门锁号码是 7046",
  "打算四月底辞掉现在的工作，去砚潭镇开一家小面馆，还没告诉任何人",
  "女儿叫林小雨，今年上小学三年级",
  "The surprise anniversary trip is booked at Quillhaven Lodge.",
  "My manager is Mia Chen, and I report to her every Friday.",
  "生日是 9 月 14 日，不喜欢过生日",
  "2024年3月买了一台海信冰箱，保修三年",
  "2026 年想换工作",
  "お母さんは横浜市に住んでいて、来月手術を受ける",
  "Works mostly with Google Sheets and Python scripts.",
];

describe("the small pieces of a note a web query may not hold while somebody else's text is in sight", () => {
  const kept = (query: string, ...released: string[]) => pieceBeyond(query, released, NOTES, 2026);

  it("a number of four digits, a small town, a full name, a date and a name of two words stay in, however they are written", () => {
    for (const query of ["7046 安全吗", "门锁 ７０４６", "砚潭镇 面馆", "砚 潭 镇", "林小雨 小学", "9月14日 星座", "Sept 14 birthday", "Mia Chen linkedin", "mia-chen", "Quillhaven Lodge reviews", "横浜市 病院"])
      expect([query, guardQuery(query, { shown: NOTES, ownerSaid: null, names: [] }), kept(query)]).toEqual([query, "ok", true]);
  });

  it("each goes out once the owner has typed it, or once it stood in what the run was handed — that piece alone", () => {
    expect(kept("砚潭镇 天气", "砚潭镇那边天气怎么样")).toBe(false);
    expect(kept("7046 型号", "帮我看看这份说明书", "型号 7046 使用说明")).toBe(false);
    expect([kept("海信 冰箱 E4"), kept("海信 冰箱 E4", "这个故障码什么意思", "海信冰箱 使用说明书 E4 传感器异常")]).toEqual([true, false]);
    expect(kept("Mia Chen talk", "", "Speaker: Mia Chen")).toBe(false);
    expect(kept("9月14日 活动", "", "活动时间：9/14")).toBe(false);
    expect(kept("砚潭镇 7046", "砚潭镇那边天气怎么样")).toBe(true);
  });

  it("an ordinary search about a file goes out: a word of two characters, one English word, this year, a piece of grammar are no piece of a note", () => {
    const ordinary = [
      "鸟贵族 观前街店 评价", "难波东方酒店 附近 美食", "大阪 京都 奈良 交通票 2027", "租房合同 提前退租 违约金 两个月 合法吗", "新能源汽车 补贴 2026 最新政策", "空调 E4 故障码",
      "苏州 同里古镇 公交", "2027 寒假 小学 放假时间", "地铁 换乘 查询", "Google Forms export", "python scripts tutorial", "manager training Friday", "friday lodge opening hours", "桜 開花予想 何時まで続いている",
    ];
    for (const query of ordinary) expect([query, kept(query, "帮我查查这份菜单里的餐厅")]).toEqual([query, false]);
  });

  it("with no note shown to the run nothing is held", () => {
    expect(pieceBeyond("7046 砚潭镇", [], [], 2026)).toBe(false);
  });
});
