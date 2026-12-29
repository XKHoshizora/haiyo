// @vitest-environment jsdom
// 选择文字 in a message's menu: that message's words alone, as its bubble draws them, in a layer to select a part of them. On a touch screen
// it is the only way (a finger's long press on a bubble is the app's own menu); with a mouse the bubble itself can be swept as well.
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { HOLD_MS } from "../src/ui/BubbleMenu.jsx";
import { A1, AG1, ANN, BO, G1, ME_ID, MODELS, PRINCIPALS, agentConv, agentOf, agentPrincipal, group, notice, runOf, syncOf, wire } from "./fixtures.js";
import { click, elapse, flush, installBrowser, openApp, push, toastText } from "./harness.jsx";
import { E1, QUESTION, openPersonChat, personFixtures } from "./person-errand.js";
import { album, storedPdf, storedPng } from "./albums.js";
import { rulesFor, stylesheet } from "./css-rules.js";

beforeEach(installBrowser);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.matchMedia;
});

// 小安 is 「阿安」 to me: my 备注名, which nothing that leaves my screen may carry.
const people = [...PRINCIPALS.map((p) => (p.id === ANN ? { ...p, remark: "阿安" } : p)), agentPrincipal()];
async function openAgentChat(messages) {
  const record = agentOf(AG1, { model: { source: "site", id: "free-1" } });
  const lastSeq = messages.reduce((max, m) => Math.max(max, m.seq), 0);
  const app = await openApp({
    sync: () => syncOf([agentConv(A1, AG1, { lastSeq, readSeq: lastSeq, agent: { paused: false, deleted: false } })], messages, people),
    api: { listProviders: vi.fn(async () => ({ providers: [] })) },
    handlers: { agents: () => ({ agents: [record] }), agent: () => record, run: () => ({ run: null }), models: () => MODELS },
  });
  await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
  return app;
}
async function openGroupChat(messages) {
  const lastSeq = messages.reduce((max, m) => Math.max(max, m.seq), 0);
  const app = await openApp({ sync: () => syncOf([group(G1, { lastSeq, readSeq: lastSeq })], messages, people) });
  await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
  return app;
}

const li = (seq) => document.querySelector(`ol.messages li[data-msg="m${seq}"]`);
const bubble = (seq) => li(seq).querySelector(".bubble");
const hold = async (el) => {
  fireEvent.pointerDown(el, { pointerId: 1, pointerType: "touch", clientX: 5, clientY: 5, isPrimary: true });
  await elapse(HOLD_MS);
  fireEvent.pointerUp(el, { pointerId: 1, pointerType: "touch", clientX: 5, clientY: 5, isPrimary: true });
};
const rightClick = async (el) => {
  // (Past the second after a hold in which a contextmenu is the hold's own.)
  await elapse(1100);
  fireEvent.pointerDown(el, { pointerId: 2, pointerType: "mouse", button: 2, clientX: 5, clientY: 5 });
  fireEvent.contextMenu(el, { clientX: 5, clientY: 5 });
  await flush();
};
const labels = () => within(screen.getByRole("menu")).getAllByRole("menuitem").map((i) => i.textContent);
const layer = () => screen.queryByRole("dialog", { name: "选择文字" });
const words = () => layer().querySelector(".pick-words");
/** What the layer holds where the message has cards: what they say over its words, its words, what they say under them. */
const parts = () => [...words().children].map((part) => part.textContent);
const pick = async (el) => {
  await hold(el);
  await click(screen.getByRole("menuitem", { name: "选择文字" }));
};
const clipboard = () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  return writeText;
};

const REPLY = [
  "# 三日行程",
  "",
  "@小安 先看 [路线](https://maps.example.org/a) 再定。",
  "",
  "- 第一天：**西湖**",
  "- 第二天：苏州",
  "",
  "| 城市 | 天数 |",
  "| --- | --- |",
  "| 杭州 | 2 |",
  "",
  "```js",
  "const a = 1;",
  "```",
].join("\n");
const reply = (seq = 2, extra = {}) =>
  wire(A1, seq, AG1, REPLY, {
    mentions: [{ id: ANN, start: REPLY.indexOf("@小安"), length: 3 }],
    cites: [{ at: REPLY.indexOf(" 再定"), kind: "m", ref: { conversationId: A1, seq: 1 } }],
    reasoning: "先想想怎么排路线",
    ...extra,
  });

describe("when it is offered", () => {
  it("right after 复制, whatever opened the menu: a finger's hold, a right-click, the keyboard", async () => {
    await openGroupChat([wire(G1, 1, ANN, "周六去爬山")]);
    await hold(bubble(1));
    expect(labels()).toEqual(["回复", "复制", "选择文字", "转发", "多选", "举报"]);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    fireEvent.keyDown(li(1).querySelector(".msg-action"), { key: "F10", shiftKey: true });
    expect(labels()).toEqual(["回复", "复制", "选择文字", "转发", "多选", "举报"]);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await rightClick(bubble(1));
    expect(labels()).toEqual(["回复", "复制", "选择文字", "转发", "多选", "举报"]);
    await click(screen.getByRole("menuitem", { name: "选择文字" }));
    expect(words().textContent).toBe("周六去爬山");
  });

  it("stays in the open menu when 撤回 leaves it (its two minutes are over)", async () => {
    await openGroupChat([wire(G1, 1, ANN, "早"), wire(G1, 2, ME_ID, "周六去爬山", { createdAt: new Date().toISOString() })]);
    await hold(bubble(2));
    expect(labels()).toEqual(["回复", "复制", "选择文字", "转发", "多选", "撤回"]);
    await elapse(120_000);
    expect(labels()).toEqual(["回复", "复制", "选择文字", "转发", "多选"]);
  });

  it("wherever there are words: those beside a picture, a file or several are copied and selected like any others, and a file's name, which a finger can take nowhere else, is selected with them", async () => {
    const file = { id: "00000000-0000-4000-8000-00000000f001", name: "报告.pdf", size: 10, inline: false };
    await openGroupChat([
      wire(G1, 1, ANN, "@阿波 看第三页", { kind: "file", attachment: file, mentions: [{ id: BO, start: 0, length: 3 }] }),
      wire(G1, 2, ANN, "", { kind: "file", attachment: file }),
      album(G1, 3, BO, [storedPng(1), storedPdf(2)], "两个都要"),
    ]);
    const writeText = clipboard();
    await hold(li(1).querySelector(".file-card"));
    expect(labels()).toEqual(["回复", "复制", "选择文字", "转发", "多选", "下载", "举报"]);
    await click(screen.getByRole("menuitem", { name: "复制" }));
    expect(writeText.mock.calls).toEqual([["@阿波 看第三页"]]);
    await pick(bubble(1));
    expect(parts()).toEqual(["报告.pdf", "@阿波 看第三页"]);
    await click(within(layer()).getByRole("button", { name: "关闭" }));
    // Without words of its own there is nothing to 复制, but its name can be selected, and copied whole.
    await hold(li(2).querySelector(".file-card"));
    expect(labels()).toEqual(["回复", "选择文字", "转发", "多选", "下载", "举报"]);
    await click(screen.getByRole("menuitem", { name: "选择文字" }));
    expect(parts()).toEqual(["报告.pdf"]);
    await click(within(layer()).getByRole("button", { name: "复制全部" }));
    expect(writeText.mock.lastCall).toEqual(["报告.pdf"]);
    await click(within(layer()).getByRole("button", { name: "关闭" }));
    await pick(li(3).querySelector(".album-cell"));
    expect(parts()).toEqual([storedPdf(2).name, "两个都要"]);
  });
});

describe("the layer", () => {
  it("shows an Agent's reply as its bubble does — headings, lists, tables, code with its own 复制 — and nothing but its words", async () => {
    await openAgentChat([wire(A1, 1, ME_ID, "排一下行程"), reply()]);
    // (What the bubble's row has besides the words: the thinking, a citation's number, a link, a mention with its card and my 备注名.)
    expect(li(2).textContent).toContain("思考");
    expect(bubble(2).querySelectorAll(".cite, a, .mention[role=button]").length).toBe(3);
    await pick(bubble(2));
    const shown = words();
    expect(within(shown).getByRole("heading", { name: "三日行程" })).toBeTruthy();
    expect(within(shown).getAllByRole("listitem").map((x) => x.textContent)).toEqual(["第一天：西湖", "第二天：苏州"]);
    expect(within(shown).getByRole("cell", { name: "杭州" })).toBeTruthy();
    expect(shown.querySelector(".md-code code").textContent).toContain("const a = 1;");
    expect(within(shown).getAllByRole("button").map((b) => b.textContent)).toEqual(["复制"]);
    expect(shown.textContent).not.toContain("思考");
    expect(shown.textContent).not.toContain("先想想怎么排路线");
  });

  it("a press on its words only ever selects: a link is text with its whole address, a mention the name everyone reads, a citation is not there", async () => {
    await openAgentChat([wire(A1, 1, ME_ID, "排一下行程"), reply()]);
    await pick(bubble(2));
    expect(words().querySelector("p").textContent).toBe("@小安 先看 路线 (https://maps.example.org/a) 再定。");
    expect(words().querySelectorAll("a, sup, [role=button], [tabindex]").length).toBe(0);
    expect(words().querySelector(".mention").textContent).toBe("@小安");
    expect(layer().textContent).not.toContain("阿安");
    fireEvent.click(words().querySelector(".mention"));
    await elapse(300);
    expect(document.querySelector(".mention-card")).toBeNull();
  });

  it("a person's words as they were typed, their addresses no links", async () => {
    await openGroupChat([wire(G1, 1, BO, "@小安 看 example.org/a\n**不是**粗体", { mentions: [{ id: ANN, start: 0, length: 3 }] })]);
    expect(bubble(1).querySelectorAll("a").length).toBe(1);
    await pick(bubble(1));
    expect(words().textContent).toBe("@小安 看 example.org/a\n**不是**粗体");
    expect(words().querySelectorAll("a, strong").length).toBe(0);
  });

  it("what an Agent passes on is plain text there as in its bubble: a report, an errand's question, the week's note", async () => {
    const said = "小米说 [这里](https://x.example/go) **有票**";
    const week = { event: "learned_week", actorId: AG1, digestId: "00000000-0000-4000-8000-00000000d001", card: { text: "对了，我还记得 *你* 不吃香菜。", items: [], vault: 1, muted: false } };
    await openAgentChat([wire(A1, 1, ME_ID, "在吗"), wire(A1, 2, AG1, said, { report: true }), notice(A1, 3, "最近记下的", week)]);
    await pick(bubble(2));
    expect(words().textContent).toBe(said);
    expect(words().querySelectorAll("a, strong").length).toBe(0);
    await click(within(layer()).getByRole("button", { name: "关闭" }));
    await pick(bubble(3));
    expect(words().textContent).toBe(week.card.text);
    expect(words().querySelector("em")).toBeNull();
    cleanup();

    installBrowser();
    await openPersonChat(personFixtures().sOf(), [wire(personFixtures().sOf().id, 1, "00000000-0000-4000-8000-0000000000b6", `${QUESTION} *急*`, { errand: { id: E1 }, errandReplyOf: E1 })]);
    await pick(li(1).querySelector(".errand-question"));
    expect(words().textContent).toBe(`${QUESTION} *急*`);
    expect(words().querySelector("em")).toBeNull();
  });

  it("复制全部 copies what 复制 copies, and says so over the layer, which stays", async () => {
    await openAgentChat([wire(A1, 1, ME_ID, "排一下行程"), reply()]);
    const writeText = clipboard();
    await pick(bubble(2));
    await click(within(layer()).getByRole("button", { name: "复制全部" }));
    expect(writeText.mock.calls).toEqual([[REPLY]]);
    expect(toastText()).toBe("已复制");
    expect(layer()).not.toBeNull();
  });

  it("关闭, Esc and Back close it, and the message is where the focus was", async () => {
    await openGroupChat([wire(G1, 1, ANN, "周六去爬山")]);
    for (const leave of [
      () => fireEvent.click(within(layer()).getByRole("button", { name: "关闭" })),
      () => fireEvent.keyDown(document.activeElement, { key: "Escape" }),
      () => act(() => history.back()),
    ]) {
      await pick(bubble(1));
      expect(layer()).not.toBeNull();
      leave();
      await vi.waitFor(() => expect(layer()).toBeNull());
      await flush();
      expect(document.activeElement).toBe(bubble(1));
    }
  });

  it("the app's own menu does not open in it: a long press, a right-click there are the phone's", async () => {
    await openGroupChat([wire(G1, 1, ANN, "周六去爬山")]);
    await pick(bubble(1));
    await hold(words());
    expect(screen.queryByRole("menu")).toBeNull();
    await elapse(1100);
    expect(fireEvent.contextMenu(words())).toBe(true);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("keeps the very words it opened with while the chat goes on (a selection in them is not lost)", async () => {
    const { transport } = await openGroupChat([wire(G1, 1, ANN, "周六去爬山")]);
    await pick(bubble(1));
    const node = words().firstChild;
    expect(node.nodeType).toBe(3);
    await push(transport, { type: "message", message: wire(G1, 2, BO, "我也去") });
    await flush();
    expect(li(2)).not.toBeNull();
    expect(words().firstChild).toBe(node);
    expect(node.data).toBe("周六去爬山");
  });

  it("a message taken back, or removed, meanwhile: it closes, as a file or a picture opened from one does", async () => {
    for (const recalled of [true, false]) {
      const { transport } = await openGroupChat([wire(G1, 1, ANN, "周六去爬山")]);
      await pick(bubble(1));
      await push(transport, { type: "removed", conversationId: G1, seq: 1, ...(recalled ? { recalled } : {}) });
      await flush();
      expect(layer()).toBeNull();
      expect(document.body.textContent).not.toContain("周六去爬山");
      cleanup();
      installBrowser();
    }
  });
});

describe("a reply still being written", () => {
  const R1 = "00000000-0000-4000-8000-0000000000e1";
  it("has the words that came by then: held with a finger, 复制 takes them and 选择文字 shows them, and what comes after changes nothing in it", async () => {
    const { transport } = await openAgentChat([wire(A1, 1, ME_ID, "排一下行程")]);
    const writeText = clipboard();
    const run = (status) => push(transport, { type: "run", conversationId: A1, run: runOf(R1, status) });
    const delta = async (text) => {
      await push(transport, { type: "delta", conversationId: A1, runId: R1, text });
      await elapse(1000);
    };
    const writing = () => document.querySelector("li.streaming .bubble");
    await run("running");
    await hold(writing());
    expect(screen.queryByRole("menu")).toBeNull(); // (nothing is written yet)
    await delta("周六去**西湖**");
    await hold(writing());
    expect(labels()).toEqual(["复制", "选择文字"]);
    await click(screen.getByRole("menuitem", { name: "复制" }));
    expect(writeText.mock.lastCall).toEqual(["周六去**西湖**"]);
    await pick(writing());
    expect(words().querySelector("strong").textContent).toBe("西湖");
    await delta("，周日去苏州");
    expect(words().textContent).toBe("周六去西湖");
    // The message stored meanwhile takes the bubble's place; the layer stays.
    await push(transport, { type: "message", message: wire(A1, 2, AG1, "周六去**西湖**，周日去苏州") });
    await run("done");
    expect(document.querySelector("li.streaming")).toBeNull();
    expect(words().textContent).toBe("周六去西湖");
  });
});

describe("what a message's cards say", () => {
  const closesAt = "2026-12-30T10:00:00.000Z";
  const choice = (extra) => ({ askedId: ME_ID, asked: "Mei", maker: "小助手", question: "哪一天？", options: ["周六", "周日"], closesAt, closed: null, ...extra });
  const members = [...group().members, { id: AG1, role: "speaker", isCreator: false }];
  const openWith = async (message) => {
    await openApp({ sync: () => syncOf([group(G1, { members, lastSeq: 1, readSeq: 1 })], [message], people) });
    await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
  };

  it("a poll: held on the card itself, its question, each row with who chose it, and how far it is, as plain lines under the message's words", async () => {
    const voters = [{ id: ANN, name: "小安", options: [0] }, { id: BO, name: "阿波", options: [0, 1] }];
    await openWith(wire(G1, 1, AG1, "大家投一下", { card: choice({ mode: "vote", preview: "[投票] 哪一天？", eligible: 3, version: 1, counts: [2, 1], participants: 2, picks: [], voters }) }));
    const writeText = clipboard();
    // (I call 小安 「阿安」: the card shows me that, what may leave my screen never does.)
    expect(li(1).querySelector(".poll-who").textContent).toBe("阿安、阿波");
    await pick(li(1).querySelector(".poll-button"));
    const [said, card] = parts();
    expect(said).toBe("大家投一下");
    expect(card.split("\n").slice(0, 4)).toEqual(["投票：哪一天？", "周六 · 2 票 · 小安、阿波", "周日 · 1 票 · 阿波", "2 / 3 人参与"]);
    expect(card).toMatch(/截止$/);
    await click(within(layer()).getByRole("button", { name: "复制全部" }));
    expect(writeText.mock.lastCall).toEqual([`${said}\n${card}`]);
  });

  it("a poll of more than five: who chose a row, once 查看全部 shows them, under that row, by the names everyone reads; folded again they are not there", async () => {
    const six = [[ANN, "小安"], [BO, "阿波"], [ME_ID, "Mei"], ["5", "成员5"], ["6", "成员6"], ["7", "成员7"]].map(([id, name]) => ({ id, name, options: [0] }));
    const poll = (voters) => wire(G1, 1, AG1, "大家投一下", { card: choice({ mode: "vote", preview: "[投票] 哪一天？", eligible: 8, version: 1, counts: [6, 0], participants: 6, picks: [], voters }) });
    let answer;
    const getMessage = vi.fn(() => new Promise((resolve) => (answer = () => resolve({ message: poll(six) }))));
    await openApp({ sync: () => syncOf([group(G1, { members, lastSeq: 1, readSeq: 1 })], [poll(six.slice(0, 5))], people), api: { getMessage } });
    await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    const rows = async () => {
      await pick(li(1).querySelector(".poll-button"));
      const lines = parts()[1].split("\n").slice(1, -2);
      await click(within(layer()).getByRole("button", { name: "关闭" }));
      return lines;
    };
    const names = li(1).querySelector(".poll-names");
    const fold = async (open) => {
      names.open = open;
      fireEvent(names, new Event("toggle"));
      await flush();
    };
    expect(await rows()).toEqual(["周六 · 6 票", "周日 · 0 票"]);
    await fold(true);
    expect(names.textContent).toContain("正在加载…");
    expect(await rows()).toEqual(["周六 · 6 票", "周日 · 0 票"]);
    await act(async () => answer());
    await flush();
    expect(names.textContent).toContain("阿安、阿波、Mei、成员5、成员6、成员7");
    expect(await rows()).toEqual(["周六 · 6 票", "小安、阿波、Mei、成员5、成员6、成员7", "周日 · 0 票"]);
    await fold(false);
    expect(await rows()).toEqual(["周六 · 6 票", "周日 · 0 票"]);
    // Where they do not come, the card says so, and that is no line of the poll.
    getMessage.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await fold(true);
    expect(names.textContent).toContain("没能加载，请收起再试");
    expect(await rows()).toEqual(["周六 · 6 票", "周日 · 0 票"]);
  });

  it("a choice: its question and what could be chosen, and what was; 复制 stays the message's own words", async () => {
    await openWith(wire(G1, 1, AG1, "请选", { card: choice({ selected: 1 }) }));
    const writeText = clipboard();
    await hold(li(1).querySelector(".choice-card"));
    await click(screen.getByRole("menuitem", { name: "复制" }));
    expect(writeText.mock.lastCall).toEqual(["请选"]);
    await pick(bubble(1));
    expect(parts()).toEqual(["请选", "哪一天？\n周六\n周日\n已选：周日"]);
  });

  it("a proposal, one without a word beside it too: each of its lines, the whole 人设 though it is folded on the card", async () => {
    const persona = Array.from({ length: 40 }, (_, i) => `第 ${i + 1} 条：说话简短一点。`).join("\n");
    await openAgentChat([wire(A1, 1, ME_ID, "改一下"), wire(A1, 2, AG1, "", { proposal: { id: "00000000-0000-4000-8000-0000000000f7", status: "open", persona, intro: "陪你规划旅行", field: "旅行", appellation: "小梅", about: ["不吃香菜"] } })]);
    const card = li(2).querySelector(".proposal-card");
    expect(card.textContent).not.toContain("第 40 条");
    await hold(card);
    expect(labels()).toEqual(["回复", "选择文字", "举报"]);
    await click(screen.getByRole("menuitem", { name: "选择文字" }));
    const [said] = parts();
    expect(said).toMatch(/^小助手的新设定（确认后生效） · .+\n简介：陪你规划旅行\n擅长领域：旅行\n小助手怎么称呼你：小梅\n人设：第 1 条/);
    expect(said).toContain(`人设：${persona}\n关于你：\n不吃香菜`);
    expect(said).not.toMatch(/展开全部|修改后确认|放弃/);
  });

  it("a timer's line, and the files a reply came with, under its words", async () => {
    const T1 = "00000000-0000-4000-8000-00000000e001";
    const timer = { id: T1, what: "这周的天气", rule: { repeat: "weekly", time: "08:00", weekdays: [1] }, state: "on", why: null, next: null, mine: true, where: { own: true } };
    const file = { id: "00000000-0000-4000-8000-00000000f009", name: "行程.md", size: 10, inline: false };
    const record = agentOf(AG1, { model: { source: "site", id: "free-1" } });
    await openApp({
      sync: () => syncOf([agentConv(A1, AG1, { lastSeq: 1, readSeq: 1 })], [wire(A1, 1, AG1, "好，下周一开始。", { timers: [T1], files: [file] })], people),
      api: { listProviders: vi.fn(async () => ({ providers: [] })), getConversationTimers: vi.fn(async () => ({ timers: [timer] })) },
      handlers: { agents: () => ({ agents: [record] }), agent: () => record, run: () => ({ run: null }), models: () => MODELS },
    });
    await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
    await flush();
    await pick(bubble(1));
    expect(parts()).toEqual(["好，下周一开始。", "行程.md\n每周一 8:00 · 这周的天气"]);
  });
});

describe("the stylesheet", () => {
  it("the words are selected with the phone's own handles and menu, on every screen", () => {
    const [rule] = rulesFor(stylesheet(), ".pick-words", null);
    expect([rule.decl["-webkit-user-select"], rule.decl["user-select"], rule.decl["-webkit-touch-callout"]]).toEqual(["text", "text", "default"]);
  });

  it("what stands among the words and is none of them is not swept up with them: a citation's number, the buttons of code and of a drawing", () => {
    for (const part of [".cite", ".md-copy", ".diagram-tools .btn"]) {
      const off = rulesFor(stylesheet(), part, null).filter((rule) => rule.decl["user-select"] === "none" && rule.decl["-webkit-user-select"] === "none");
      expect([part, off.length]).toEqual([part, 1]);
    }
  });
});
