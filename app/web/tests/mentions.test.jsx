// @vitest-environment jsdom
// A mention carries who it means (Task M). The composer keeps each mention picked from the @ list as a tag — its range
// of the box's text and the id picked — through every edit, and sends it with the message (`mentions`); a stored
// message shows its mentions as tags over their ranges. The web never reads mention text to decide who is meant.
import { setupChatBrowser, flush } from "./chat-browser.js";
import React from "react";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { App } from "../src/App.jsx";
import { createDataLayer } from "../src/data/store.jsx";
import { ADDRESS_PATTERN, addressRanges, afterEdit, capped, cleanWithMentions, editOf, inAddress, mentionSegments, mentionsIn, retag, rewritten, settleEdits, sharedName, typedNames, withoutAddressed, withoutStale } from "../src/data/mentions.js";
import { markMentions } from "../src/ui/mentionMarks.js";
import { messageText } from "../src/auth/validation.js";
import { MentionText } from "../src/ui/MentionText.jsx";
import { ANN, BO, D1, G1, ME, ME_ID, PRINCIPALS, apiError, direct, emptySocial, fakeTimers, fakeTransport, group, principal, syncOf, wire } from "./fixtures.js";

const NOW = new Date(2026, 10, 16, 12, 0).getTime();

setupChatBrowser();

/** D1 with 小安; G1 with 小安 and 阿波 (or the `principals` given), each with `messages`; `api`: replaces calls. */
async function openApp({ principals = PRINCIPALS, messages = [], api: over = {} } = {}) {
  const lastSeq = (conv) => messages.filter((m) => m.conversationId === conv).reduce((max, m) => Math.max(max, m.seq), 0);
  const sync = () => syncOf([direct(D1, ANN, { lastSeq: lastSeq(D1), readSeq: lastSeq(D1) }), group(G1, { lastSeq: lastSeq(G1), readSeq: lastSeq(G1) })], messages, principals);
  const transport = fakeTransport({ sync, social: emptySocial });
  const api = {
    sendMessage: vi.fn(() => new Promise(() => {})),
    markRead: vi.fn(async (_id, seq) => ({ readSeq: seq })),
    listMessages: vi.fn(async () => ({ messages: [], nextBefore: null })),
    ...over,
  };
  let n = 0;
  const layer = createDataLayer({ transport, api, timers: fakeTimers(), now: () => NOW, random: () => 0.5, uuid: () => `tx-${++n}` });
  render(<App api={{ getMe: async () => ME }} createLayer={() => layer} />);
  await flush();
  return { layer, api, transport };
}
const openChat = async (name) => {
  fireEvent.click(screen.getByText(name, { selector: ".list-col .row-name" }));
  await flush();
};
const input = () => screen.getByLabelText("消息内容");
/** The box's text becomes `value`, the caret at `caret` (its end by default) — as the browser leaves it after an edit. */
const edit = (value, caret = value.length, init = {}) => fireEvent.change(input(), { target: { value, selectionStart: caret, selectionEnd: caret }, ...init });
/** Puts the caret (or a selection) in the box without changing its text, as a click there does. */
const caretAt = (start, end = start) => {
  input().setSelectionRange(start, end);
  fireEvent.click(input());
};
const press = (key, init = {}) => fireEvent.keyDown(input(), { key, ...init });
/** Types "@" at the caret's end of `before` and picks the member named `name` (the `nth` of that name). */
function pick(before, name, nth = 0) {
  edit(`${before}@`);
  fireEvent.click(screen.getAllByRole("option").filter((o) => o.querySelector("strong").textContent === name)[nth]);
}
/** The tags the composer shows (its mirror), as their text. */
const chips = () => [...document.querySelectorAll(".composer-mirror .mention-chip")].map((c) => c.textContent);
/** What the composer tells a screen reader it mentions. */
const spoken = () => {
  const id = input().getAttribute("aria-describedby");
  return id ? [...document.getElementById(id).querySelectorAll("li")].map((li) => li.textContent) : [];
};
const sentBody = (api) => api.sendMessage.mock.calls.at(-1)?.[1];

describe("typedNames: a member's name typed in full is that member", () => {
  const people = [{ id: "a", name: "画图" }, { id: "b", name: "画图测试" }, { id: "c", name: "Ann" }, { id: "d", name: "小周" }, { id: "e", name: "小周" }, { id: "f", name: undefined }];
  const of = (text, tags = []) => typedNames(text, tags, people).map((m) => [m.id, text.slice(m.start, m.start + m.length)]);
  it("the longest name that fits, with or without a space after it, anywhere in the text", () => {
    expect(of("@画图测试 使用 SVG")).toEqual([["b", "@画图测试"]]);
    expect(of("你好@画图测试帮我画，@Ann 也看看")).toEqual([["b", "@画图测试"], ["c", "@Ann"]]);
    expect(of("@画图，来")).toEqual([["a", "@画图"]]);
  });
  it("leaves full Agent handles for the service and still recognizes a name before a full stop", () => {
    expect(of("@Ann.bot 你好，@Ann.")).toEqual([["c", "@Ann"]]);
    expect(of("@Ann.bot 你好")).toEqual([]);
    expect(typedNames("@A.B", [], [{ id: "initials", name: "A.B" }])).toEqual([{ id: "initials", start: 0, length: 4 }]);
    expect(of("@Ann.bot", [{ id: "c", start: 0, length: 4 }])).toEqual([]);
  });
  it("not a longer word, a name two share, code, an address, a tag, or an e-mail", () => {
    expect(of("@Annabel 和 x@Ann")).toEqual([]);
    expect(of("@小周 在吗")).toEqual([]);
    expect(of("`@Ann` ```\n@Ann\n``` https://x.org/@Ann")).toEqual([]);
    expect(of("@Ann 好", [{ id: "z", start: 0, length: 4 }])).toEqual([]);
  });
  it("a name that holds another's is one name: what stands inside it names nobody; and one that reaches into a tag held already is not it", () => {
    const people = [{ id: "a", name: "安" }, { id: "a", name: "组长（@波）" }, { id: "b", name: "波" }];
    const typed = (text, tags = [], more = []) => typedNames(text, tags, [...people, ...more]).map((m) => [m.id, text.slice(m.start, m.start + m.length)]);
    expect(typed("@组长（@波） 你好，@波 也来")).toEqual([["a", "@组长（@波）"], ["b", "@波"]]);
    expect(typed("@组长（@波）", [{ id: "b", start: 4, length: 2 }])).toEqual([]);
    expect(typed("@组长（@波）", [{ id: "b", start: 4, length: 2 }], [{ id: "c", name: "组长" }])).toEqual([["c", "@组长"]]);
  });
  it("sharedName: the first name in the text that several are called, and who they are; none in code, in an address, inside a longer word or in a tag", () => {
    const shared = (text, tags = []) => sharedName(text, tags, people);
    expect(shared("@Ann 和 @小周 在吗 @小周")).toEqual({ ids: ["d", "e"], start: 7, length: 3 });
    expect(shared("@小周 在吗", [{ id: "d", start: 0, length: 3 }])).toBeNull();
    // Those asked about already are passed over.
    const two = [...people, { id: "g", name: "小李" }, { id: "h", name: "小李" }];
    expect(sharedName("@小周 @小李 @小周", [], two, new Set(["小周"]))).toEqual({ ids: ["g", "h"], start: 4, length: 3 });
    expect(sharedName("@小周 @小李 @小周", [], two, new Set(["小周", "小李"]))).toBeNull();
    expect(shared("`@小周` https://x.org/@小周 @Ann @画图")).toBeNull();
    // The account beside the name says who is meant: the service reads that.
    expect(shared("@小周（@zhou_2）在吗")).toBeNull();
    // One who has two names (theirs, and my 备注名 for them) that are the same is one.
    expect(sharedName("@小周", [], [{ id: "d", name: "小周" }, { id: "d", name: "小周" }])).toBeNull();
    expect(sharedName("@Zoe Zoey @Zoey", [], [{ id: "d", name: "Zoe" }, { id: "e", name: "Zoe" }])).toEqual({ ids: ["d", "e"], start: 0, length: 4 });
    expect(sharedName("@Zoey", [], [{ id: "d", name: "Zoe" }, { id: "e", name: "Zoe" }])).toBeNull();
  });
  it("rewritten: other words in place of some tags move the ranges after them", () => {
    const tags = [{ id: "b", start: 7, length: 3 }, { id: "a", start: 0, length: 5 }];
    expect(rewritten("@老川隔壁 看@阿波！", tags, (t) => (t.id === "a" ? "@阿川" : "@阿波"))).toEqual({ text: "@阿川 看@阿波！", tags: [{ id: "a", start: 0, length: 3 }, { id: "b", start: 5, length: 3 }] });
  });
});

describe("a name that several here are called, typed by hand", () => {
  const TWO = [principal(ME_ID, "me_one", "Mei"), principal(ANN, "ann", "小暖"), principal(BO, "bo", "小暖")];
  const list = () => screen.queryByRole("listbox");
  const heading = () => list().querySelector(".mention-heading").textContent;
  const handles = () => screen.getAllByRole("option").map((o) => o.querySelector("small").textContent);
  const sendButton = () => screen.getByRole("button", { name: "发送" });

  it("发送 opens the @ list with those alone, says how many there are, and changes no word; the one chosen is called, and the next 发送 sends", async () => {
    const { api } = await openApp({ principals: TWO });
    await openChat("周末小组");
    edit("早，@小暖 你呢", 2);
    press("Enter");
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(heading()).toBe("这里有 2 个“小暖”，选一个");
    expect(document.querySelector(".composer [aria-live]").textContent).toBe("这里有 2 个“小暖”，选一个");
    expect(handles()).toEqual(["@ann", "@bo"]);
    // (Neither is the likelier: none is chosen for me.)
    expect(screen.getAllByRole("option").map((o) => o.getAttribute("aria-selected"))).toEqual(["false", "false"]);
    expect(input().value).toBe("早，@小暖 你呢");
    fireEvent.click(screen.getAllByRole("option")[1]);
    expect(list()).toBeNull();
    expect(input().value).toBe("早，@小暖 你呢");
    expect(chips()).toEqual(["@小暖"]);
    press("Enter");
    expect(sentBody(api)).toEqual({ clientTxn: "tx-1", text: "早，@小暖 你呢", mentions: [{ id: BO, start: 2, length: 3 }] });
  });

  it("the arrow keys choose there as they do elsewhere", async () => {
    const { api } = await openApp({ principals: TWO });
    await openChat("周末小组");
    const chosen = () => screen.getAllByRole("option").findIndex((o) => o.getAttribute("aria-selected") === "true");
    edit("@小暖 你呢");
    press("Enter");
    press("ArrowUp");
    expect(chosen()).toBe(1);
    press("ArrowDown");
    fireEvent.keyUp(input(), { key: "ArrowDown" });
    expect(chosen()).toBe(0);
    press("Enter");
    press("Enter");
    expect(sentBody(api).mentions).toEqual([{ id: ANN, start: 0, length: 3 }]);
  });

  it("发送 again without a choice sends the words as they stand: by Enter, by the button, after the list was closed; the next message is asked about again", async () => {
    const { api } = await openApp({ principals: TWO });
    await openChat("周末小组");
    const twice = [() => press("Enter"), () => fireEvent.click(sendButton()), () => (press("Escape"), press("Enter"))];
    for (const [n, again] of twice.entries()) {
      edit("@小暖 你呢");
      fireEvent.click(sendButton());
      expect(api.sendMessage).toHaveBeenCalledTimes(n);
      expect(list()).not.toBeNull();
      again();
      expect(sentBody(api)).toEqual({ clientTxn: `tx-${n + 1}`, text: "@小暖 你呢" });
      expect(list()).toBeNull();
      expect(input().value).toBe("");
    }
  });

  it("each such name is asked about in its turn; a member picked from the list before is left alone", async () => {
    const { api } = await openApp({ principals: TWO });
    await openChat("周末小组");
    pick("", "小暖", 1);
    edit("@小暖 和@小暖，还有@小暖！");
    press("Enter");
    fireEvent.click(screen.getAllByRole("option")[0]);
    expect(chips()).toEqual(["@小暖", "@小暖"]);
    press("Enter");
    expect(api.sendMessage).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole("option")[1]);
    press("Enter");
    expect(sentBody(api).mentions).toEqual([
      { id: BO, start: 0, length: 3 },
      { id: ANN, start: 5, length: 3 },
      { id: BO, start: 11, length: 3 },
    ]);
  });

  /** Two names, each of them that of both: by the name one has and by my 备注名 for the other. */
  const TWICE = [principal(ME_ID, "me_one", "Mei"), { ...principal(ANN, "ann", "小周"), remark: "小李" }, { ...principal(BO, "bo", "小李"), remark: "小周" }];

  it("another shared name written in place of the one asked about is asked about too", async () => {
    const { api } = await openApp({ principals: TWICE });
    await openChat("周末小组");
    edit("@小周 你呢");
    press("Enter");
    expect(heading()).toBe("这里有 2 个“小周”，选一个");
    edit("@小李 你呢");
    press("Enter");
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(heading()).toBe("这里有 2 个“小李”，选一个");
    press("Enter");
    expect(sentBody(api)).toEqual({ clientTxn: "tx-1", text: "@小李 你呢" });
  });

  it("two shared names left as they are: 发送 asks about one, then about the other, then sends; one written twice is asked about once", async () => {
    const { api } = await openApp({ principals: TWICE });
    await openChat("周末小组");
    edit("@小周 和@小李 在吗");
    press("Enter");
    expect(heading()).toBe("这里有 2 个“小周”，选一个");
    press("Enter");
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(heading()).toBe("这里有 2 个“小李”，选一个");
    press("Enter");
    expect(sentBody(api)).toEqual({ clientTxn: "tx-1", text: "@小周 和@小李 在吗" });
    edit("@小周 在吗 @小周！");
    press("Enter");
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    press("Enter");
    expect(sentBody(api)).toEqual({ clientTxn: "tx-2", text: "@小周 在吗 @小周！" });
  });

  it("one chosen for the second name does not bring the question about the first back", async () => {
    const { api } = await openApp({ principals: TWICE });
    await openChat("周末小组");
    edit("@小周 和@小李 在吗");
    press("Enter");
    press("Enter");
    fireEvent.click(screen.getAllByRole("option").find((o) => o.querySelector("small").textContent === "@bo"));
    press("Enter");
    expect(sentBody(api)).toEqual({ clientTxn: "tx-1", text: "@小周 和@小李 在吗", mentions: [{ id: BO, start: 5, length: 3 }] });
  });

  it("a 备注名 that holds another member's name goes out as that friend's own name, and the other one is called where they are named", async () => {
    const { api } = await openApp({ principals: [principal(ME_ID, "me_one", "Mei"), { ...principal(ANN, "ann", "安"), remark: "组长（@波）" }, principal(BO, "bo", "波")] });
    await openChat("周末小组");
    edit("@组长（@波） 你好，@波 也来");
    press("Enter");
    expect(sentBody(api)).toEqual({ clientTxn: "tx-1", text: "@安 你好，@波 也来", mentions: [{ id: ANN, start: 0, length: 2 }, { id: BO, start: 6, length: 2 }] });
  });

  it("my 备注名 for one that is the name of another asks too; the one meant by the 备注名 goes out by their own name, the caret still after the same words", async () => {
    const { api } = await openApp({ principals: [principal(ME_ID, "me_one", "Mei"), { ...principal(ANN, "ann", "安"), remark: "小暖" }, principal(BO, "bo", "小暖")] });
    await openChat("周末小组");
    edit("@小暖 你呢");
    press("Enter");
    expect(heading()).toBe("这里有 2 个“小暖”，选一个");
    fireEvent.click(screen.getAllByRole("option").find((o) => o.querySelector("small").textContent === "@ann"));
    expect(input().value).toBe("@安 你呢");
    expect([input().selectionStart, input().selectionEnd]).toEqual([5, 5]);
    press("Enter");
    expect(sentBody(api)).toEqual({ clientTxn: "tx-1", text: "@安 你呢", mentions: [{ id: ANN, start: 0, length: 2 }] });
  });

  describe("an undo of the choice", () => {
    // (What a browser keeps to undo: its own edits, and nothing that is set from outside.)
    let undone;
    const edited = (value, inputType) => {
      input().setRangeText(value.text, value.start, value.end, "end");
      input().dispatchEvent(new InputEvent("input", { bubbles: true, inputType }));
    };
    const undo = () => act(() => edited(undone.pop(), "historyUndo"));
    beforeEach(() => {
      undone = [];
      document.execCommand = vi.fn((command, _ui, text) => {
        const { selectionStart: start, selectionEnd: end, value } = input();
        undone.push({ text: value.slice(start, end), start, end: start + text.length });
        edited({ text, start, end }, command);
        return true;
      });
    });
    afterEach(() => delete document.execCommand);
    const choose = (account) => fireEvent.click(screen.getAllByRole("option").find((o) => o.querySelector("small").textContent === account));

    it.each([
      ["安", "小暖"],
      ["小安", "小安同学"],
      ["小安同学", "小安"],
    ])("gives back the 备注名 it was written by, of nobody yet (%s, called %s by me): who is meant is asked again, and only the one chosen then is named", async (name, remark) => {
      const { api } = await openApp({ principals: [principal(ME_ID, "me_one", "Mei"), { ...principal(ANN, "ann", name), remark }, principal(BO, "bo", remark)] });
      await openChat("周末小组");
      edit(`@${remark} 你呢`);
      press("Enter");
      choose("@ann");
      expect(input().value).toBe(`@${name} 你呢`);
      expect(chips()).toEqual([`@${name}`]);
      expect([input().selectionStart, input().selectionEnd]).toEqual([name.length + 4, name.length + 4]);
      expect(undone).toHaveLength(1);
      undo();
      expect(input().value).toBe(`@${remark} 你呢`);
      expect(chips()).toEqual([]);
      // (The caret stands behind the name again: the @ list is open, as when it was typed.)
      press("Escape");
      press("Enter");
      expect(api.sendMessage).not.toHaveBeenCalled();
      expect(heading()).toBe(`这里有 2 个“${remark}”，选一个`);
      choose("@bo");
      press("Enter");
      expect(sentBody(api)).toEqual({ clientTxn: "tx-1", text: `@${remark} 你呢`, mentions: [{ id: BO, start: 0, length: remark.length + 1 }] });
    });

    it("a name typed whole and then picked from the list is of nobody again too", async () => {
      await openApp({ principals: TWO });
      await openChat("周末小组");
      edit("@小暖");
      fireEvent.click(screen.getAllByRole("option")[0]);
      expect([input().value, chips()]).toEqual(["@小暖 ", ["@小暖"]]);
      undo();
      expect([input().value, chips()]).toEqual(["@小暖", []]);
    });
  });

  it.each(["`@小暖` 是代码", "看 https://x.org/@小暖", "x@小暖"])("not asked in code, in an address or inside a longer word: 「%s」", async (text) => {
    const { api } = await openApp({ principals: TWO });
    await openChat("周末小组");
    edit(text);
    press("Enter");
    expect(sentBody(api)).toEqual({ clientTxn: "tx-1", text });
  });
});

describe("the @ list opens where the service would read an @ as a mention", () => {
  const list = () => screen.queryByRole("listbox");

  it.each(["", "你好 ", "你好", "你好，", "（", "コーヒー", "안녕", "👋", "第一行\n"])("after 「%s」", async (before) => {
    const { api } = await openApp();
    await openChat("周末小组");
    edit(`${before}@阿`);
    expect(list()).not.toBeNull();
    fireEvent.click(screen.getByRole("option"));
    expect(input().value).toBe(`${before}@阿波 `);
    press("Enter");
    const { text, mentions } = sentBody(api);
    expect(mentions.map((m) => [m.id, text.slice(m.start, m.start + m.length)])).toEqual([[BO, "@阿波"]]);
  });

  it.each(["ann", "请发到 ann", "发邮件给我ann_1", "https://x.org/", "看 https://x.org/?to=", "[他](x.org/?"])("never in an address: after 「%s」", async (before) => {
    await openApp();
    await openChat("周末小组");
    edit(`${before}@`);
    expect(list()).toBeNull();
    edit(`${before}@e`);
    expect(list()).toBeNull();
  });
});

describe("the @ list tells its people apart", () => {
  it("the arrow keys choose a row, and letting the key go does not go back to the first", async () => {
    await openApp();
    await openChat("周末小组");
    edit("@");
    const box = screen.getByLabelText("消息内容");
    const chosen = () => screen.getAllByRole("option").findIndex((o) => o.getAttribute("aria-selected") === "true");
    fireEvent.keyDown(box, { key: "ArrowDown" });
    fireEvent.keyUp(box, { key: "ArrowDown" });
    expect(chosen()).toBe(1);
    // Other words: the first of what they find.
    edit("@阿");
    expect(chosen()).toBe(0);
  });

  it("a person is listed with their account name: two of one name are not the same row", async () => {
    await openApp();
    await openChat("周末小组");
    edit("@");
    expect(screen.getAllByRole("option").map((o) => [o.querySelector("strong").textContent, o.querySelector("small").textContent])).toEqual([["所有人", "提醒群里每个人"], ["阿波", "@bo"], ["小安", "@ann"]]);
  });

  it("whose name begins with what is typed comes before whoever only has it somewhere, else 通讯录's order", async () => {
    const remarks = { [ANN]: "小阿姨", [BO]: "王阿波" };
    await openApp({ principals: PRINCIPALS.map((p) => (remarks[p.id] ? { ...p, remark: remarks[p.id] } : p)) });
    await openChat("周末小组");
    const names = () => screen.getAllByRole("option").map((o) => o.querySelector("strong").textContent);
    // (小安 came in first; 王 is filed before 小.)
    edit("@");
    expect(names()).toEqual(["所有人", "王阿波", "小阿姨"]);
    edit("@阿");
    expect(names()).toEqual(["王阿波", "小阿姨"]);
    edit("@小");
    expect(names()).toEqual(["小阿姨"]);
  });

  it.each([
    ["their account name", "bob", "@Bo"],
    ["their name", "阿波罗", "@阿波"],
  ])("who is called exactly what is typed stands first, before a longer name that begins with it: by %s", async (_, longer, typed) => {
    await openApp({ principals: PRINCIPALS.map((p) => (p.id === ANN ? { ...p, displayName: longer } : p)) });
    await openChat("周末小组");
    edit(typed);
    expect(screen.getAllByRole("option").map((o) => o.querySelector("strong").textContent)).toEqual(["阿波", longer]);
  });
});

describe("the composer: a mention picked from the @ list is a tag meaning the one picked", () => {
  it("Enter sends a typed mention followed by Chinese punctuation when the picker has no match", async () => {
    const { api } = await openApp();
    await openChat("周末小组");
    edit("@阿波，天气？");
    expect(screen.getByText("没有匹配的成员")).toBeTruthy();
    press("Enter");
    expect(sentBody(api)?.mentions).toEqual([{ id: BO, start: 0, length: 3 }]);
  });

  it("picking a member inserts a tag of their name; it is sent with their id and its range", async () => {
    const { api } = await openApp();
    await openChat("周末小组");
    pick("你好 ", "阿波");
    expect(input().value).toBe("你好 @阿波 ");
    expect(chips()).toEqual(["@阿波"]);
    expect(spoken()).toEqual(["提到 阿波"]);
    press("Enter");
    expect(sentBody(api)).toEqual({ clientTxn: "tx-1", text: "你好 @阿波", mentions: [{ id: BO, start: 3, length: 3 }] });
  });

  it("deletes as a unit: Backspace at its end or Delete at its start selects all of it for the deletion; a deletion that takes part of it takes it all", async () => {
    const { api } = await openApp();
    await openChat("周末小组");
    pick("", "阿波");
    edit("@阿波", 3);
    caretAt(3);
    press("Backspace");
    expect([input().selectionStart, input().selectionEnd]).toEqual([0, 3]);
    edit("", 0);
    expect(chips()).toEqual([]);
    pick("", "阿波");
    caretAt(0);
    press("Delete");
    expect([input().selectionStart, input().selectionEnd]).toEqual([0, 3]);
    // A keyboard that sends no key (a phone's): its one-character deletion at the tag's end takes the whole tag.
    edit("@阿 ", 2);
    expect(input().value).toBe(" ");
    expect(chips()).toEqual([]);
    edit("好 ", 1);
    press("Enter");
    expect(sentBody(api)).toEqual({ clientTxn: "tx-1", text: "好" });
  });

  it("tags are atomic (fix round 1, M-3): the caret cannot rest inside one; an edit that lands inside one takes the whole tag", async () => {
    const { api } = await openApp();
    await openChat("周末小组");
    pick("你好 ", "阿波");
    // A click inside the tag puts the caret at its nearer edge.
    caretAt(4);
    expect([input().selectionStart, input().selectionEnd]).toEqual([3, 3]);
    caretAt(5);
    expect([input().selectionStart, input().selectionEnd]).toEqual([6, 6]);
    // Moving with the keys: from its end into it goes to its start, from its start into it to its end.
    press("ArrowLeft");
    input().setSelectionRange(5, 5);
    fireEvent.keyUp(input(), { key: "ArrowLeft" });
    expect(input().selectionStart).toBe(3);
    press("ArrowRight");
    input().setSelectionRange(4, 4);
    fireEvent.keyUp(input(), { key: "ArrowRight" });
    expect(input().selectionStart).toBe(6);
    // A paste (or any change) that lands inside it takes all of it and keeps what was pasted.
    edit("你好 @阿x波 ", 6);
    expect(input().value).toBe("你好 x ");
    expect(chips()).toEqual([]);
    expect([input().selectionStart, input().selectionEnd]).toEqual([4, 4]);
    press("Enter");
    expect(sentBody(api)).toEqual({ clientTxn: "tx-1", text: "你好 x" });
  });

  it("the browser's own undo of a pick is kept as the browser made it (the @ typed before stays), and its redo brings the tag back", async () => {
    await openApp();
    await openChat("周末小组");
    pick("你好 ", "阿波");
    fireEvent.input(input(), { target: { value: "你好 @", selectionStart: 4, selectionEnd: 4 }, inputType: "historyUndo" });
    expect(input().value).toBe("你好 @");
    expect(chips()).toEqual([]);
    fireEvent.input(input(), { target: { value: "你好 @阿波 ", selectionStart: 7, selectionEnd: 7 }, inputType: "historyRedo" });
    expect(input().value).toBe("你好 @阿波 ");
    expect(chips()).toEqual(["@阿波"]);
  });

  it("a deletion during IME composition that cuts into a tag takes all of it once the composition ends", async () => {
    await openApp();
    await openChat("周末小组");
    pick("", "阿波");
    fireEvent.compositionStart(input());
    edit("@阿 ", 2);
    expect(chips()).toEqual([]);
    expect(input().value).toBe("@阿 ");
    fireEvent.compositionEnd(input());
    expect(input().value).toBe(" ");
  });

  it("its range stays right through typing before and after it, a paste, a cut, line breaks and an emoji before it", async () => {
    const { api } = await openApp();
    await openChat("周末小组");
    pick("", "阿波");
    edit("@阿波 你好", 6);
    caretAt(0);
    edit("嗨@阿波 你好", 1);
    edit("😀嗨@阿波 你好", 2);
    edit("😀嗨\n@阿波 你好", 4);
    caretAt(0);
    edit("粘贴进来的😀嗨\n@阿波 你好", 5);
    caretAt(0, 2);
    edit("进来的😀嗨\n@阿波 你好", 0);
    edit("进来的😀嗨\n@阿波 你好\n第二行", 15);
    expect(chips()).toEqual(["@阿波"]);
    press("Enter");
    expect(sentBody(api)).toEqual({ clientTxn: "tx-1", text: "进来的😀嗨\n@阿波 你好\n第二行", mentions: [{ id: BO, start: 7, length: 3 }] });
  });

  it("undo brings a deleted tag back as the tag it was; redo takes it again", async () => {
    const { api } = await openApp();
    await openChat("周末小组");
    pick("", "阿波");
    caretAt(3);
    press("Backspace");
    edit(" ", 0, { inputType: "deleteContentBackward" });
    expect(chips()).toEqual([]);
    edit("@阿波 ", 3, { inputType: "historyUndo" });
    expect(chips()).toEqual(["@阿波"]);
    edit(" ", 0, { inputType: "historyRedo" });
    expect(chips()).toEqual([]);
    edit("@阿波 ", 3, { inputType: "historyUndo" });
    edit("@阿波 好", 5);
    press("Enter");
    expect(sentBody(api)).toEqual({ clientTxn: "tx-1", text: "@阿波 好", mentions: [{ id: BO, start: 0, length: 3 }] });
  });

  it("IME composition before, right after and right next to a tag keeps its range and duplicates nothing", async () => {
    const { api } = await openApp();
    await openChat("周末小组");
    pick("", "阿波");
    edit("@阿波", 3);
    // Composing right after it (its end, no space between).
    fireEvent.compositionStart(input());
    edit("@阿波h", 4);
    edit("@阿波hao", 6);
    // The IME's own Backspace while composing touches no tag.
    caretAt(6);
    fireEvent.keyDown(input(), { key: "Backspace", isComposing: true, keyCode: 229 });
    expect([input().selectionStart, input().selectionEnd]).toEqual([6, 6]);
    edit("@阿波好", 4);
    fireEvent.compositionEnd(input());
    // Composing before it, at the very start.
    caretAt(0);
    fireEvent.compositionStart(input());
    edit("n@阿波好", 1);
    edit("ni@阿波好", 2);
    edit("你@阿波好", 1);
    fireEvent.compositionEnd(input());
    // And right before it, between 你 and the tag.
    fireEvent.compositionStart(input());
    edit("你m@阿波好", 2);
    edit("你们@阿波好", 2);
    fireEvent.compositionEnd(input());
    expect(input().value).toBe("你们@阿波好");
    expect(chips()).toEqual(["@阿波"]);
    press("Enter");
    expect(sentBody(api)).toEqual({ clientTxn: "tx-1", text: "你们@阿波好", mentions: [{ id: BO, start: 2, length: 3 }] });
  });

  it("two people of the same name: each tag means its own person", async () => {
    const { api } = await openApp({ principals: [principal(ME_ID, "me_one", "Mei"), principal(ANN, "ann", "阿波"), principal(BO, "bo", "阿波")] });
    await openChat("周末小组");
    pick("", "阿波", 0);
    pick("@阿波 ", "阿波", 1);
    expect(chips()).toEqual(["@阿波", "@阿波"]);
    press("Enter");
    expect(sentBody(api).mentions).toEqual([
      { id: ANN, start: 0, length: 3 },
      { id: BO, start: 4, length: 3 },
    ]);
  });

  it("a name of more than one word (「Jarvis Lee」) is one tag meaning that person", async () => {
    const { api } = await openApp({ principals: [principal(ME_ID, "me_one", "Mei"), principal(ANN, "ann", "小安"), principal(BO, "bo", "Jarvis Lee")] });
    await openChat("周末小组");
    pick("", "Jarvis Lee");
    expect(chips()).toEqual(["@Jarvis Lee"]);
    expect(spoken()).toEqual(["提到 Jarvis Lee"]);
    press("Enter");
    expect(sentBody(api)).toEqual({ clientTxn: "tx-1", text: "@Jarvis Lee", mentions: [{ id: BO, start: 0, length: 11 }] });
  });

  it("a draft keeps its tags; another conversation's composer shows none of them", async () => {
    const { layer, api } = await openApp();
    await openChat("周末小组");
    pick("你好 ", "阿波");
    await openChat("小安");
    expect(input().value).toBe("");
    expect(chips()).toEqual([]);
    expect(spoken()).toEqual([]);
    edit("私聊的草稿");
    await openChat("周末小组");
    expect(input().value).toBe("你好 @阿波 ");
    expect(chips()).toEqual(["@阿波"]);
    expect(layer.getSnapshot().model.drafts[G1]).toEqual({ text: "你好 @阿波 ", mentions: [{ id: BO, start: 3, length: 3 }] });
    expect(layer.getSnapshot().model.drafts[D1]).toBe("私聊的草稿");
    press("Enter");
    expect(sentBody(api).mentions).toEqual([{ id: BO, start: 3, length: 3 }]);
  });

  it("an @ typed and not picked is sent as plain text (the service reads it once)", async () => {
    const { api } = await openApp();
    await openChat("周末小组");
    edit("@bo 你好");
    press("Enter");
    expect(sentBody(api)).toEqual({ clientTxn: "tx-1", text: "@bo 你好" });
  });

  it("a picked member who left: the tag turns into plain text without its @, and a line says so (fix round 1, I-2)", async () => {
    const { api, transport } = await openApp();
    await openChat("周末小组");
    pick("你好 ", "阿波");
    transport.handlers.conversation = () =>
      group(G1, { members: [{ id: ME_ID, role: "speaker", isCreator: true }, { id: ANN, role: "speaker", isCreator: false }] });
    await act(async () => transport.socket.emit({ type: "conversation", id: G1 }));
    await flush();
    expect(input().value).toBe("你好 阿波 ");
    expect(chips()).toEqual([]);
    expect(document.querySelector(".composer").textContent).toContain("@阿波 已不在这个群，已改成普通文字。");
    press("Enter");
    expect(sentBody(api)).toEqual({ clientTxn: "tx-1", text: "你好 阿波" });
  });

  it("a refusal for a mention that went stale (bad_mentions): no 重试; 改一下 puts the text and its tags back in the box (fix round 1, I-2)", async () => {
    const sendMessage = vi.fn(async () => Promise.reject(apiError(400, "bad_mentions")));
    const { api } = await openApp({ api: { sendMessage } });
    await openChat("周末小组");
    pick("你好 ", "阿波");
    press("Enter");
    await flush();
    const failed = document.querySelector("li.msg.mine");
    expect(failed.textContent).toContain("有一个 @ 的对象已经不在这里了，改一下再发。");
    expect([...failed.querySelectorAll("button")].map((b) => b.textContent.trim())).not.toContain("重试");
    expect(input().value).toBe("");
    fireEvent.click([...failed.querySelectorAll("button")].find((b) => b.textContent.trim() === "改一下"));
    await flush();
    expect(document.querySelector("li.msg.mine")).toBeNull();
    expect(input().value).toBe("你好 @阿波");
    expect(chips()).toEqual(["@阿波"]);
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("改一下 into a box that already holds text and tags: the refused message follows on a new line, its tags moved with it (fix round 2, M-5)", async () => {
    const sendMessage = vi.fn(async () => Promise.reject(apiError(400, "bad_mentions")));
    await openApp({ api: { sendMessage } });
    await openChat("周末小组");
    pick("你好 ", "阿波");
    press("Enter");
    await flush();
    pick("新的 ", "小安");
    fireEvent.click([...document.querySelectorAll("li.msg.mine button")].find((b) => b.textContent.trim() === "改一下"));
    await flush();
    expect(input().value).toBe("新的 @小安 \n你好 @阿波");
    expect(chips()).toEqual(["@小安", "@阿波"]);
    expect(spoken()).toEqual(["提到 小安", "提到 阿波"]);
  });

  it("the 20 cap holds when a cut tag comes back where it was (as an undo brings it back): the one over loses its @ (fix round 2, M-7)", async () => {
    const { api } = await openApp();
    await openChat("周末小组");
    for (let i = 0; i < 20; i += 1) pick(input().value, i % 2 ? "小安" : "阿波");
    expect(chips()).toHaveLength(20);
    // The first tag cut (19), one more picked at the end (20), the cut text put back at its place: its tag comes back.
    edit(input().value.slice(3), 0);
    expect(chips()).toHaveLength(19);
    pick(input().value, "小安");
    expect(chips()).toHaveLength(20);
    edit(`@阿波${input().value}`, 3);
    expect(chips()).toHaveLength(20);
    expect(chips()[0]).toBe("@阿波");
    expect(input().value.endsWith(" 小安 ")).toBe(true);
    expect(document.querySelector(".composer").textContent).toContain("一条消息最多 @ 20 个，多出的已改成普通文字。");
    press("Enter");
    expect(sentBody(api).mentions).toHaveLength(20);
  });

  it("the 20 cap holds through 改一下: what is over it turns into plain text without its @, and a line says so (fix round 2, M-7)", async () => {
    const sendMessage = vi.fn(async () => Promise.reject(apiError(400, "bad_mentions")));
    await openApp({ api: { sendMessage } });
    await openChat("周末小组");
    pick("", "阿波");
    press("Enter");
    await flush();
    for (let i = 0; i < 20; i += 1) pick(input().value, i % 2 ? "小安" : "阿波");
    fireEvent.click([...document.querySelectorAll("li.msg.mine button")].find((b) => b.textContent.trim() === "改一下"));
    await flush();
    expect(chips()).toHaveLength(20);
    expect(input().value.endsWith("\n阿波")).toBe(true);
    expect(document.querySelector(".composer").textContent).toContain("一条消息最多 @ 20 个，多出的已改成普通文字。");
  });

  it("a tag that comes to sit in an address (right after a / or inside a URL) turns into plain text, and a line says so (fix round 2, M-1)", async () => {
    const { api } = await openApp();
    await openChat("周末小组");
    pick("", "阿波");
    caretAt(0);
    edit("https://x.example/@阿波 ", 18);
    expect(chips()).toEqual([]);
    expect(input().value).toBe("https://x.example/@阿波 ");
    expect(document.querySelector(".composer").textContent).toContain("@阿波 在网址里，已改成普通文字。");
    press("Enter");
    expect(sentBody(api)).toEqual({ clientTxn: "tx-1", text: "https://x.example/@阿波" });
  });

  it("a member whose name looks like an address (www.anna) is picked like anyone: the tag stays, no line, sent with its id (tidy round, m-6)", async () => {
    const { api } = await openApp({ principals: [principal(ME_ID, "me_one", "Mei"), principal(ANN, "ann", "小安"), principal(BO, "bo", "www.anna")] });
    await openChat("周末小组");
    pick("你好 ", "www.anna");
    expect(chips()).toEqual(["@www.anna"]);
    expect(document.querySelector(".composer").textContent).not.toContain("在网址里");
    press("Enter");
    expect(sentBody(api)).toEqual({ clientTxn: "tx-1", text: "你好 @www.anna", mentions: [{ id: BO, start: 3, length: 9 }] });
  });

  it("the box losing focus ends an IME composition the browser never ended: what is left of a tag it cut into goes (tidy round, m-9)", async () => {
    await openApp();
    await openChat("周末小组");
    pick("你好 ", "阿波");
    fireEvent.compositionStart(input());
    edit("你好 @阿哈波 ", 6);
    expect(input().value).toBe("你好 @阿哈波 ");
    fireEvent.blur(input());
    expect(input().value).toBe("你好 哈 ");
    // No composition any more: an edit inside a tag takes it whole at once.
    pick(input().value, "小安");
    edit("你好 哈 @小x安 ", 9);
    expect(input().value).toBe("你好 哈 x ");
  });

  it("a send clears an IME composition the browser never ended: the next edit inside a tag takes it whole (tidy round, m-9)", async () => {
    const { api } = await openApp();
    await openChat("周末小组");
    pick("你好 ", "阿波");
    fireEvent.compositionStart(input());
    edit("你好 @阿哈波 ", 6);
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(sentBody(api)).toEqual({ clientTxn: "tx-1", text: "你好 哈" });
    pick("", "小安");
    edit("@小x安 ", 3);
    expect(input().value).toBe("x ");
  });

  it("send with an IME composition open (a tap on 发送): what is left of a tag it cut into is cut first, the composed text kept (fix round 2, M-3)", async () => {
    const { api } = await openApp();
    await openChat("周末小组");
    pick("你好 ", "阿波");
    fireEvent.compositionStart(input());
    edit("你好 @阿哈波 ", 6);
    expect(chips()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(sentBody(api)).toEqual({ clientTxn: "tx-1", text: "你好 哈" });
  });

  it("a 21st mention cannot be picked: the list says so and nothing is inserted (fix round 1, M-4)", async () => {
    await openApp();
    await openChat("周末小组");
    for (let i = 0; i < 20; i += 1) pick(input().value, i % 2 ? "小安" : "阿波");
    expect(chips()).toHaveLength(20);
    const before = input().value;
    edit(`${before}@`);
    const list = document.querySelector(".mention-picker");
    expect(list.textContent).toContain("一条消息最多 @ 20 个。");
    expect(list.querySelectorAll('[role="option"]')).toHaveLength(0);
    expect(input().value).toBe(`${before}@`);
    expect(chips()).toHaveLength(20);
  });

  it("the browser's own insertion (execCommand insertText, as real browsers take it) makes the same tag (fix round 1, M-7)", async () => {
    const { api } = await openApp();
    await openChat("周末小组");
    document.execCommand = vi.fn((command, _ui, value) => {
      const el = document.activeElement;
      if (command !== "insertText" || !el) return false;
      el.setRangeText(value, el.selectionStart, el.selectionEnd, "end");
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    });
    try {
      edit("你好 @", 4);
      fireEvent.click(screen.getAllByRole("option").find((o) => o.querySelector("strong").textContent === "阿波"));
      expect(document.execCommand).toHaveBeenCalledWith("insertText", false, "@阿波 ");
      expect(input().value).toBe("你好 @阿波 ");
      expect(chips()).toEqual(["@阿波"]);
      expect([input().selectionStart, input().selectionEnd]).toEqual([7, 7]);
      press("Enter");
      expect(sentBody(api)).toEqual({ clientTxn: "tx-1", text: "你好 @阿波", mentions: [{ id: BO, start: 3, length: 3 }] });
    } finally {
      delete document.execCommand;
    }
  });

  it("the layer behind the box holds the box's words with or without a tag, and it alone says how high the box is, from the height the edge was dragged to", async () => {
    await openApp();
    await openChat("周末小组");
    const layer = () => document.querySelector(".composer-mirror").textContent;
    edit("一行字\n第二行");
    expect(layer()).toBe("一行字\n第二行");
    // (The line the caret stands on after a final line break.)
    edit("一行字\n");
    expect(layer()).toBe("一行字\n\u200b");
    const field = document.querySelector(".composer-field");
    expect(field.style.getPropertyValue("--least")).toBe("64px");
    fireEvent.keyDown(screen.getByRole("separator", { name: "拖拽输入框上边框调整高度" }), { key: "ArrowUp" });
    expect(field.style.getPropertyValue("--least")).toBe("84px");
    expect(input().getAttribute("style")).toBeNull();
    // One cell, one greatest height, and the least one on the layer.
    const css = readFileSync("src/styles.css", "utf8");
    expect(css).toMatch(/\.composer-field \{ display: grid;/);
    expect(css).toMatch(/\.composer textarea, \.composer-mirror \{\s*grid-area: 1 \/ 1; min-width: 0; max-height: min\(360px, 42dvh\);/);
    expect(css).toMatch(/\.composer-mirror \{ min-height: min\(var\(--least\), 42dvh\);/);
    expect(css).not.toMatch(/\.composer textarea \{[^}]*(?:min-|max-|[\s;])height:/);
  });

  it("phone width: the tags' layer follows the box's own type and padding there", () => {
    const css = readFileSync("src/styles.css", "utf8");
    const mobile = css.slice(css.indexOf("@media (max-width: 860px)"));
    expect(mobile).toMatch(/\.composer textarea,\s*\.composer-mirror\s*\{[^}]*font-size: 0\.875rem;[^}]*padding: 12px;/);
    expect(css).toMatch(/\.composer textarea,\s*\.composer-mirror\s*\{/);
  });
});

describe("a stored message shows its mentions as tags", () => {
  it("over their ranges, each read as 提到 and the name; without mentions it is plain text; mentions that do not fit are left out", async () => {
    const messages = [
      wire(G1, 1, ANN, "@阿波 你好 @Mei", { mentions: [{ id: BO, start: 0, length: 3 }, { id: ME_ID, start: 7, length: 4 }] }),
      wire(G1, 2, ANN, "@阿波 没有存提到"),
      wire(G1, 3, ANN, "坏的 @阿波", { mentions: [{ id: BO, start: 0, length: 3 }, { id: BO, start: 3, length: 9 }] }),
    ];
    await openApp({ messages });
    await openChat("周末小组");
    const bubble = (seq) => document.querySelector(`li[data-msg="m${seq}"] .bubble`);
    const tags = (seq) => [...bubble(seq).querySelectorAll(".mention")].map((t) => [t.querySelector(".sr-only").textContent, t.querySelector('[aria-hidden="true"]').textContent]);
    expect(tags(1)).toEqual([
      ["提到 阿波", "@阿波"],
      // (Me, by the name the app gives me.)
      ["提到 你", "@Mei"],
    ]);
    expect(bubble(1).querySelector(".mention").dataset.mention).toBe(BO);
    expect(tags(2)).toEqual([]);
    expect(bubble(2).textContent).toBe("@阿波 没有存提到");
    expect(tags(3)).toEqual([]);
  });

  it("a tag shows its principal's current name, not the one it was sent with, and is read as 提到 and that name (fix round 1, M-2)", async () => {
    const messages = [wire(G1, 1, ANN, "@旧名字 你好", { mentions: [{ id: BO, start: 0, length: 4 }] })];
    await openApp({ messages });
    await openChat("周末小组");
    const tag = document.querySelector('li[data-msg="m1"] .mention');
    expect(tag.querySelector(".sr-only").textContent).toBe("提到 阿波");
    expect(tag.querySelector('[aria-hidden="true"]').textContent).toBe("@阿波");
    expect(tag.getAttribute("title")).toBeNull();
  });

  it("MentionText: the text as sent, cut at its mentions", () => {
    const { container } = render(<p><MentionText text="嗨 @Jarvis Lee！" mentions={[{ id: BO, start: 2, length: 11 }]} /></p>);
    expect(container.querySelector(".mention .sr-only").textContent).toBe("提到 Jarvis Lee");
    expect(container.querySelector('.mention [aria-hidden="true"]').textContent).toBe("@Jarvis Lee");
    expect(mentionSegments("嗨 @Jarvis Lee！", [{ id: BO, start: 2, length: 11 }]).map((p) => p.text)).toEqual(["嗨 ", "@Jarvis Lee", "！"]);
  });
});

describe("the web's mention functions are linear in the text (fix round 2, I-4; tidy round, m-7)", () => {
  // A text of 8 000 code points holds up to 16 000 UTF-16 code units, what these functions work on: 4 000 against
  // 16 000, twenty tags first, then one shape of text.
  const shapes = [
    ["@ and a run of letters", (n) => `@${"a".repeat(n)}`],
    ["letters, dots and dashes", (n) => "a.b-c+".repeat(n / 6)],
    ["www. again and again", (n) => "www.".repeat(n / 4)],
    ["schemes without //", (n) => "http:".repeat(n / 5)],
    ["link targets", (n) => "](".repeat(n / 2)],
    ["URLs between spaces", (n) => "http://x/@y ".repeat(n / 12)],
    ["mentions after slashes", (n) => "/@ab ".repeat(n / 5)],
    ["Chinese, @ and URLs", (n) => "你好@x https://a.b/@c ".repeat(n / 20)],
  ];
  const head = Array.from({ length: 20 }, () => "@阿波 ").join("");
  const tags = Array.from({ length: 20 }, (_, i) => ({ id: BO, start: i * 4, length: 3 }));
  const make = (fill, n) => (head + fill(n)).slice(0, n);
  // One call's time over a burst (the call repeated for at least 20 ms); per call the shortest of three bursts (a busy
  // machine only adds time); the ratio, after a warm-up, the median of five, the two sizes measured one after the other.
  const burst = (work) => {
    let calls = 0;
    const started = performance.now();
    let spent = 0;
    do {
      work();
      calls += 1;
      spent = performance.now() - started;
    } while (spent < 20);
    return spent / calls;
  };
  const perCall = (work) => Math.min(burst(work), burst(work), burst(work));
  const expectLinear = (name, run) => {
    for (const [shape, fill] of shapes) {
      const [small, large] = [make(fill, 4000), make(fill, 16000)];
      expect(large.length, shape).toBeGreaterThan(15900);
      const [inLarge, inSmall] = [() => run(large), () => run(small)];
      burst(inLarge);
      burst(inSmall);
      const ratio = Array.from({ length: 5 }, () => perCall(inLarge) / perCall(inSmall)).sort((a, b) => a - b)[2];
      expect(ratio, `${name}, ${shape}: 4× the text took ${ratio.toFixed(1)}× the time`).toBeLessThan(8);
    }
  };

  it("markMentions (20 mentions)", () => expectLinear("markMentions", (text) => markMentions(text, tags)), 60_000);
  it("withoutAddressed (20 tags)", () => expectLinear("withoutAddressed", (text) => withoutAddressed({ text, tags, removals: [] })), 60_000);
  it("cleanWithMentions (20 tags)", () => expectLinear("cleanWithMentions", (text) => cleanWithMentions(text, tags)), 60_000);
  it("afterEdit (20 tags, a character typed at the end)", () =>
    expectLinear("afterEdit", (text) => afterEdit({ text, tags, removals: [] }, `${text}x`, { hint: { start: text.length, end: text.length } })), 60_000);
});

describe("data/mentions.js", () => {
  it("mentionsIn keeps what fits its text: in bounds, at an @, in order, not overlapping, at most 20", () => {
    const text = "@a @b @c";
    expect(mentionsIn(text, [{ id: "x", start: 0, length: 2 }, { id: "y", start: 3, length: 2 }])).toEqual([{ id: "x", start: 0, length: 2 }, { id: "y", start: 3, length: 2 }]);
    expect(mentionsIn(text, [{ id: "x", start: 1, length: 2 }])).toEqual([]);
    expect(mentionsIn(text, [{ id: "x", start: 6, length: 3 }])).toEqual([]);
    expect(mentionsIn(text, [{ id: "x", start: 3, length: 2 }, { id: "y", start: 0, length: 2 }])).toEqual([{ id: "x", start: 3, length: 2 }]);
    expect(mentionsIn(text, null)).toEqual([]);
    expect(mentionsIn("@x ".repeat(30), Array.from({ length: 30 }, (_, i) => ({ id: "x", start: i * 3, length: 2 })))).toHaveLength(20);
  });

  it("editOf takes the change at the caret when several are as small; retag keeps, moves, removes or breaks each tag", () => {
    expect(editOf("@Ann", "@Annn")).toEqual({ start: 4, end: 4, inserted: "n" });
    expect(editOf("@Ann", "@Annn", { start: 3, end: 3 })).toEqual({ start: 3, end: 3, inserted: "n" });
    expect(editOf("@Annn", "@Ann", { start: 5, end: 5 })).toEqual({ start: 4, end: 5, inserted: "" });
    const tags = [{ id: "a", start: 1, length: 4 }];
    expect(retag(tags, { start: 0, end: 0, inserted: "xy" }).kept).toEqual([{ id: "a", start: 3, length: 4 }]);
    expect(retag(tags, { start: 5, end: 5, inserted: "z" }).kept).toEqual(tags);
    expect(retag(tags, { start: 0, end: 6, inserted: "" }).removed).toEqual(tags);
    expect(retag(tags, { start: 3, end: 3, inserted: "q" }).broken).toEqual(tags);
    // A deletion that takes part of a tag takes all of it (afterEdit; a phone keyboard's Backspace sends no key).
    expect(afterEdit({ text: "x@abcd", tags: [{ id: "a", start: 1, length: 5 }], removals: [] }, "x@abc", { hint: { start: 6, end: 6 } })).toMatchObject({
      text: "x",
      tags: [],
      caret: 1,
    });
  });

  it("afterEdit: an edit inside a tag takes the whole tag; while composing it is cut once the composition ends (settleEdits)", () => {
    const state = { text: "嗨 @阿波 好", tags: [{ id: BO, start: 2, length: 3 }], removals: [] };
    const typed = afterEdit(state, "嗨 @阿x波 好", { hint: { start: 4, end: 4 } });
    expect([typed.text, typed.tags, typed.caret]).toEqual(["嗨 x 好", [], 3]);
    const composing = afterEdit(state, "嗨 @阿 好", { hint: { start: 5, end: 5 }, composing: true });
    expect([composing.text, composing.tags.map((t) => [t.start, t.length, Boolean(t.broken)])]).toEqual(["嗨 @阿 好", [[2, 2, true]]]);
    expect(settleEdits(composing)).toMatchObject({ text: "嗨  好", tags: [], caret: 2 });
    const picked = afterEdit({ text: "@", tags: [], removals: [] }, "@阿波 ", { hint: { start: 0, end: 1 }, picking: { id: BO, start: 0, length: 3, text: "@阿波" } });
    expect(picked.tags).toEqual([{ id: BO, start: 0, length: 3 }]);
  });

  it("afterEdit: the browser's own undo and redo are never rewritten — an undo that cuts into a tag drops it, the redo brings it back (real-browser check)", () => {
    const picked = { text: "你好 @阿波 ", tags: [{ id: BO, start: 3, length: 3 }], removals: [] };
    const undone = afterEdit(picked, "你好 @", { hint: { start: 7, end: 7 }, history: true });
    expect([undone.text, undone.tags, undone.caret]).toEqual(["你好 @", [], null]);
    const redone = afterEdit(undone, "你好 @阿波 ", { hint: { start: 4, end: 4 }, history: true });
    expect([redone.text, redone.tags]).toEqual(["你好 @阿波 ", [{ id: BO, start: 3, length: 3 }]]);
    // Typing the same text by hand is no redo: it stays plain.
    expect(afterEdit(undone, "你好 @阿波 ", { hint: { start: 4, end: 4 } }).tags).toEqual([]);
  });

  it("afterEdit while composing keeps the composed text: only what is left of the tag is cut (fix round 2, M-3)", () => {
    const state = { text: "嗨 @阿波 好", tags: [{ id: BO, start: 2, length: 3 }], removals: [] };
    const composing = afterEdit(state, "嗨 @阿x波 好", { hint: { start: 4, end: 4 }, composing: true });
    expect(composing.tags.map((t) => [t.start, t.length, Boolean(t.broken)])).toEqual([
      [2, 2, true],
      [5, 1, true],
    ]);
    expect(settleEdits(composing, 5)).toMatchObject({ text: "嗨 x 好", tags: [], caret: 3 });
  });

  it("withoutStale: a @ right before the tag is kept from making a new mention (fix round 2, M-9)", () => {
    const state = { text: "@@阿波 好", tags: [{ id: BO, start: 1, length: 3 }], removals: [] };
    expect(withoutStale(state, () => false)).toMatchObject({ text: "@ 阿波 好", tags: [], stale: ["@阿波"] });
  });

  it("withoutAddressed and capped: a tag in an address stays as text without its tag; over 20, the last ones lose their @", () => {
    const addressed = withoutAddressed({ text: "x.example/@阿波 和 @小安", tags: [{ id: BO, start: 10, length: 3 }, { id: ANN, start: 16, length: 3 }], removals: [] });
    expect([addressed.text, addressed.tags, addressed.addressed]).toEqual(["x.example/@阿波 和 @小安", [{ id: ANN, start: 16, length: 3 }], ["@阿波"]]);
    const many = { text: "@x ".repeat(21).trim(), tags: Array.from({ length: 21 }, (_, i) => ({ id: BO, start: i * 3, length: 2 })), removals: [] };
    const cut = capped(many);
    expect(cut.tags).toHaveLength(20);
    expect(cut.text.endsWith("@x x")).toBe(true);
    expect(cut.over).toEqual(["@x"]);
  });

  it("cleanWithMentions sends no tag that sits in an address (the service would refuse it)", () => {
    expect(cleanWithMentions("x.example/@阿波", [{ id: BO, start: 10, length: 3 }])).toEqual({ text: "x.example/@阿波", mentions: [] });
  });

  it("the address rule is the shared table's (app/shared/address-cases.json, which the service's tests assert too): the pattern, the addresses, a picked tag's own text never an address, in an address or not (tidy round, m-6, m-7)", () => {
    // (A path from the web package's folder, where its tests run.)
    const table = JSON.parse(readFileSync("../shared/address-cases.json", "utf8"));
    expect(ADDRESS_PATTERN.source).toBe(table.pattern);
    expect(table.cases.length).toBeGreaterThan(10);
    for (const c of table.cases) {
      const found = addressRanges(c.text, c.taken);
      expect([c.note, found]).toEqual([c.note, c.addresses]);
      for (const [start, length, expected] of c.checks) expect([c.note, start, inAddress(c.text, start, length, found)]).toEqual([c.note, start, expected]);
    }
  });

  it("withoutStale: a tag whose principal is gone loses its @ and its mention; the others move with it", () => {
    const state = { text: "@阿波 和 @小安", tags: [{ id: BO, start: 0, length: 3 }, { id: ANN, start: 6, length: 3 }], removals: [] };
    const after = withoutStale(state, (id) => id === ANN);
    expect([after.text, after.tags, after.stale]).toEqual(["阿波 和 @小安", [{ id: ANN, start: 5, length: 3 }], ["@阿波"]]);
    expect(withoutStale(state, () => true)).toBe(state);
  });

  it("the composer and the send keep to one set of cleaning rules (validation.js messageText)", () => {
    for (const text of ["  \u202E嗨 @阿波\u0007 ", "a\u0000b\u0085c", "\u2066x\u2069 @y\t\n", "\uD800 lone", "ok"]) {
      expect(cleanWithMentions(text).text).toBe(messageText(text.toWellFormed()));
    }
  });

  it("cleanWithMentions maps the tags onto the text as sent: trimmed, controls and bidi overrides removed, lone surrogates replaced", () => {
    expect(cleanWithMentions("  \u202E嗨 @阿波\u0007 ", [{ id: BO, start: 5, length: 3 }])).toEqual({ text: "嗨 @阿波", mentions: [{ id: BO, start: 2, length: 3 }] });
    expect(cleanWithMentions("\uD800 @阿波", [{ id: BO, start: 2, length: 3 }])).toEqual({ text: "\uFFFD @阿波", mentions: [{ id: BO, start: 2, length: 3 }] });
    expect(cleanWithMentions("@阿波", [{ id: BO, start: 1, length: 2 }])).toEqual({ text: "@阿波", mentions: [] });
  });
});
