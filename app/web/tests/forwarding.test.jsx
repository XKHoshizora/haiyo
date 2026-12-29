// @vitest-environment jsdom
// 转发 (docs/design/2026-12-29-forwarding.md): one message or several to other chats, the sheet that asks where, 多选, and what a forward and a record look like.
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { A1, AG1, ANN, BO, D1, G1, ME_ID, MODELS, PRINCIPALS, agentConv, agentOf, agentPrincipal, apiError, at, deferred, direct, emptySocial, group, notice, principal, syncOf, wire } from "./fixtures.js";
import { CY, DORA, PEOPLE, click, elapse, flush, installBrowser, openApp, push, rowNames, toastText } from "./harness.jsx";
import { album, storedPdf, storedPng } from "./albums.js";
import { searchHitView } from "../src/data/viewmodel.js";

beforeEach(installBrowser);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const G2 = "00000000-0000-4000-8000-0000000000c4";
const G3 = "00000000-0000-4000-8000-0000000000c5";
const people = [...PRINCIPALS, agentPrincipal(), principal(DORA, "dora", "朵拉"), principal(CY, "chen", "小陈")];
const last = (messages) => messages.reduce((max, m) => Math.max(max, m.seq), 0);
/** Four chats of mine: 周末小组, 小安, 小助手 (my Agent) and 读书会, where I may only read. */
const conversations = (messages, more = []) => {
  const seqs = (id) => ({ lastSeq: last(messages.filter((m) => m.conversationId === id)), readSeq: last(messages.filter((m) => m.conversationId === id)) });
  return [
    group(G1, seqs(G1)),
    direct(D1, ANN, seqs(D1)),
    agentConv(A1, AG1, seqs(A1)),
    group(G2, { title: "读书会", myRole: "observer", canSend: { ok: false, reason: "observer" }, ...seqs(G2) }),
    ...more,
  ];
};
const stored = (id, body, n) => wire(id, 40 + n, ME_ID, body.note ?? "转来的", { forwarded: body.note ? undefined : {} });
async function open(messages, { chat = "周末小组", api = {}, more = [], social } = {}) {
  const record = agentOf(AG1, { model: { source: "site", id: "free-1" } });
  let n = 0;
  const forwardMessages = vi.fn(async (id, body) => ({ messages: [stored(id, body, (n += 1))], duplicate: false }));
  const app = await openApp({
    sync: () => syncOf(conversations(messages, more), messages, people),
    api: { listProviders: vi.fn(async () => ({ providers: [] })), forwardMessages, ...api },
    handlers: { agents: () => ({ agents: [record] }), agent: () => record, run: () => ({ run: null }), models: () => MODELS },
    ...(social ? { social } : {}),
  });
  if (chat) await click(screen.getByText(chat, { selector: ".list-col .row-name" }));
  return app;
}

const li = (seq) => document.querySelector(`ol.messages li[data-msg="m${seq}"]`);
const TARGET = ".bubble, .record-card, .file-card, .album-cell";
const menuOf = async (seq) => {
  await elapse(1100);
  fireEvent.contextMenu(li(seq).querySelector(TARGET), { clientX: 5, clientY: 5 });
  await flush();
  return screen.queryAllByRole("menuitem").map((i) => i.textContent);
};
const choose = async (seq, label) => {
  await menuOf(seq);
  await click(screen.getByRole("menuitem", { name: label }));
};
const sheet = () => screen.queryByRole("dialog", { name: "转发给" });
const chats = () => [...sheet().querySelectorAll(".checks label")];
const nameIn = (label) => label.querySelector(':scope > span:last-child').firstChild.textContent;
const chatRow = (name) => chats().find((label) => nameIn(label) === name);
const boxOf = (name) => chatRow(name).querySelector("input");
const tick = (...names) => names.forEach((name) => fireEvent.click(boxOf(name)));
const submit = () => sheet().querySelector('.modal-foot button[type="submit"]');
const send = async () => click(submit());
const note = (value) => fireEvent.change(within(sheet()).getByLabelText("留句话"), { target: { value } });
const HELLO = [wire(G1, 1, ANN, "周六去爬山吗"), wire(G1, 2, ME_ID, "去"), wire(D1, 1, ANN, "早"), wire(G2, 1, ANN, "这周读第三章")];

describe("what can be forwarded", () => {
  it("offers 转发 and 多选 on what people and Agents said, words, files, an album, a record and a forward, also where I can only read", async () => {
    await open([
      wire(G1, 1, ANN, "周六去爬山吗"),
      wire(G1, 2, ANN, "", { kind: "file", attachment: storedPdf(1) }),
      album(G1, 3, ANN, [storedPng(2), storedPdf(3)], "行程"),
      wire(G1, 4, ANN, "[聊天记录] 小安的聊天记录", { kind: "forward", forwarded: { names: ["小安"], count: 2, preview: ["小安：好"] } }),
      wire(G1, 5, ANN, "转来的话", { forwarded: {} }),
      wire(A1, 1, AG1, "## 结论\n\n带伞"),
      wire(G2, 1, ANN, "这周读第三章"),
    ]);
    for (const seq of [1, 2, 3, 4, 5]) {
      const labels = await menuOf(seq);
      expect([seq, labels.includes("转发"), labels.includes("多选")]).toEqual([seq, true, true]);
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    }
    await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
    expect(await menuOf(1)).toEqual(expect.arrayContaining(["转发", "多选"]));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await click(screen.getByText("读书会", { selector: ".list-col .row-name" }));
    const labels = await menuOf(1);
    expect(labels).not.toContain("回复");
    expect(labels).toEqual(expect.arrayContaining(["转发", "多选"]));
  });

  it("does not offer it on a reply that proposes how the Agent should be, with words or without: the service takes neither", async () => {
    const proposal = { id: "00000000-0000-4000-8000-0000000000f1", status: "open", persona: "你是一位耐心的旅行规划师。" };
    await open([wire(A1, 1, AG1, "我想改成这样。", { proposal }), wire(A1, 2, AG1, "好的。")], { chat: "小助手" });
    expect(await menuOf(1)).toEqual(["回复", "复制", "选择文字", "举报"]);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(await menuOf(2)).toContain("转发");
  });

  it("does not offer it on a removed message, one I have not sent yet, or one of a kind nobody forwards", async () => {
    const app = await open([wire(G1, 1, ANN, "", { removed: true }), notice(G1, 2, "小安把群名改成了「周末小组」", { type: "group_renamed", title: "周末小组" }), wire(G1, 3, ANN, "在")]);
    expect(await menuOf(1)).not.toContain("转发");
    app.api.sendMessage.mockImplementation(async () => Promise.reject(apiError(400, "bad_request")));
    fireEvent.change(screen.getByRole("textbox", { name: "消息内容" }), { target: { value: "没发出去的" } });
    await click(within(document.querySelector(".composer")).getByRole("button", { name: "发送" }));
    fireEvent.contextMenu(screen.getByText("没发出去的", { selector: ".bubble *, .bubble" }), { clientX: 5, clientY: 5 });
    await flush();
    expect(screen.queryAllByRole("menuitem").map((i) => i.textContent)).not.toContain("转发");
  });
});

describe("the sheet", () => {
  it("lists my chats, each once, those I cannot write in left out, and says what is being sent", async () => {
    await open(HELLO);
    await choose(1, "转发");
    expect(chats().map(nameIn)).toEqual(expect.arrayContaining(["周末小组", "小安", "小助手"]));
    expect(chats()).toHaveLength(3);
    expect(sheet().textContent).not.toContain("读书会");
    expect(within(sheet()).getByLabelText("要转发的内容").textContent).toBe("周六去爬山吗");
    expect([submit().textContent, submit().disabled]).toEqual(["发送", true]);
  });

  it("sends to each ticked chat with my words after it, says nothing is sent before the answer, then closes where I was", async () => {
    const first = deferred();
    const answers = [first.promise, Promise.resolve({ messages: [stored(A1, {}, 2)], duplicate: false })];
    const app = await open(HELLO, { api: { forwardMessages: vi.fn(() => answers.shift()) } });
    await choose(1, "转发");
    tick("小安", "小助手");
    note("  你们看看 ");
    expect(submit().textContent).toBe("发送（2）");
    await send();
    expect([submit().textContent, submit().disabled, toastText()]).toEqual(["发送中…", true, null]);
    expect(app.api.forwardMessages).toHaveBeenCalledTimes(1);
    await act(async () => first.resolve({ messages: [stored(D1, {}, 1), stored(D1, { note: "你们看看" }, 2)], duplicate: false }));
    await flush();
    const [a, b] = app.api.forwardMessages.mock.calls;
    expect(a).toEqual([D1, { from: G1, seqs: [1], note: "你们看看", clientTxn: a[1].clientTxn }]);
    expect(b).toEqual([A1, { from: G1, seqs: [1], note: "你们看看", clientTxn: b[1].clientTxn }]);
    expect(a[1].clientTxn).not.toBe(b[1].clientTxn);
    expect(sheet()).toBeNull();
    expect(toastText()).toBe("已转发");
    expect(document.querySelector(".main-col").textContent).toContain("周六去爬山吗");
    // What was answered stands in the other chat at once.
    await click(screen.getByText("小安", { selector: ".list-col .row-name" }));
    expect(li(41).textContent).toContain("转来的");
    expect(li(42).textContent).toContain("你们看看");
  });

  it("keeps the chat it did not reach ticked, with the reason, and 重试 goes to that one alone, under the same key", async () => {
    let refuse = true;
    const forwardMessages = vi.fn(async (id, body) => {
      if (id === A1 && refuse) throw apiError(503, "unavailable");
      return { messages: [stored(id, body, 1)], duplicate: false };
    });
    await open(HELLO, { api: { forwardMessages } });
    await choose(1, "转发");
    tick("小安", "小助手");
    await send();
    expect([boxOf("小助手").checked, boxOf("小安").checked, boxOf("小安").disabled]).toEqual([true, false, true]);
    expect(chatRow("小安").textContent).toContain("已转发");
    expect(within(sheet()).getByRole("alert").textContent).toBe("有 1 个会话可能没转发到，原因写在名字下面");
    expect(chatRow("小助手").querySelector(".forward-missed").textContent).toBe("没收到回音，不确定有没有发到。点重试，不会重复发");
    expect([submit().textContent, toastText()]).toEqual(["重试", null]);
    expect(within(sheet()).getByLabelText("留句话").readOnly).toBe(true);
    refuse = false;
    await send();
    expect(forwardMessages.mock.calls.map(([id]) => id)).toEqual([D1, A1, A1]);
    expect(forwardMessages.mock.calls[2][1].clientTxn).toBe(forwardMessages.mock.calls[1][1].clientTxn);
    expect([sheet(), toastText()]).toEqual([null, "已转发"]);
  });

  it("a chat that refused has nothing of it: my words can still be changed, and what is no longer ticked is no longer counted", async () => {
    const forwardMessages = vi.fn(async () => Promise.reject(apiError(429, "rate_limited")));
    await open(HELLO, { api: { forwardMessages } });
    await choose(1, "转发");
    tick("小安", "小助手");
    note("看看");
    await send();
    expect(within(sheet()).getByRole("alert").textContent).toBe("有 2 个会话没转发到，原因写在名字下面");
    expect(within(sheet()).getByLabelText("留句话").readOnly).toBe(false);
    tick("小安");
    expect(within(sheet()).getByRole("alert").textContent).toBe("有 1 个会话没转发到，原因写在名字下面");
    expect(submit().textContent).toBe("重试");
  });

  it("an album with words of its own says both what it is and what is said", async () => {
    await open([album(G1, 1, ANN, [storedPng(2), storedPng(3)], "山上的")]);
    await choose(1, "转发");
    expect(within(sheet()).getByLabelText("要转发的内容").textContent).toBe("[2 张图片] 山上的");
  });

  it("an answer that was lost, and one of the messages taken back before 重试: the chat has them, so it is said to be sent", async () => {
    let asked = 0;
    const forwardMessages = vi.fn(async () => Promise.reject(++asked === 1 ? apiError(503, "unavailable") : apiError(409, "client_txn_reused")));
    const app = await open(HELLO, { api: { forwardMessages } });
    await choose(1, "多选");
    await click(li(2));
    await click(screen.getByRole("button", { name: "合并转发" }));
    tick("小安");
    await send();
    push(app.transport, { type: "removed", conversationId: G1, seq: 2, recalled: true });
    await flush();
    await send();
    expect(forwardMessages.mock.calls.map(([, body]) => body.seqs)).toEqual([[1, 2], [1]]);
    expect([sheet(), toastText()]).toEqual([null, "已转发"]);
  });

  it("says in plain words why the service refused, for each thing it refuses", async () => {
    const codes = [[413, "too_much_to_forward", "内容太多了，分几次转发吧"], [400, "not_forwardable", "选的消息里有不能转发的，重新选一下"], [404, "not_found", "这个会话或要转发的消息已经看不到了"]];
    let next = 0;
    await open(HELLO, { api: { forwardMessages: vi.fn(async () => Promise.reject(apiError(codes[next][0], codes[next][1]))) } });
    await choose(1, "转发");
    tick("小安");
    for (; next < codes.length; next += 1) {
      await send();
      expect(chatRow("小安").querySelector(".forward-missed").textContent).toBe(codes[next][2]);
    }
  });

  it("takes nine chats: the others cannot be ticked until one is let go", async () => {
    const more = Array.from({ length: 10 }, (_, i) => group(`00000000-0000-4000-8000-0000000001${String(i).padStart(2, "0")}`, { title: `群${i}号` }));
    await open(HELLO, { more });
    await choose(1, "转发");
    tick(...Array.from({ length: 9 }, (_, i) => `群${i}号`));
    expect(submit().textContent).toBe("发送（9）");
    expect([boxOf("群9号").disabled, boxOf("小安").disabled, boxOf("群0号").disabled]).toEqual([true, true, false]);
    expect(sheet().querySelector("legend").textContent).toBe("已选 9 个，最多 9 个");
    tick("群0号");
    expect(boxOf("群9号").disabled).toBe(false);
  });

  it("finds a chat by its name, keeps what is ticked while searching, and says when nothing is found", async () => {
    await open(HELLO);
    await choose(1, "转发");
    tick("小安");
    const search = within(sheet()).getByRole("searchbox");
    fireEvent.change(search, { target: { value: "助手" } });
    expect(chats()).toHaveLength(1);
    expect(submit().textContent).toBe("发送");
    expect(submit().disabled).toBe(false);
    fireEvent.change(search, { target: { value: "没有这个" } });
    expect(sheet().textContent).toContain("没有找到，换个名字试试");
    fireEvent.change(search, { target: { value: "" } });
    expect(boxOf("小安").checked).toBe(true);
  });

  it("tells two chats of one name apart by their account names", async () => {
    const twin = principal(CY, "chen", "小安");
    const record = agentOf(AG1);
    await openApp({
      sync: () => syncOf([group(G1, { lastSeq: 1, readSeq: 1 }), direct(D1, ANN), direct(G3, CY)], [wire(G1, 1, ANN, "在吗")], [...PRINCIPALS, twin]),
      api: { forwardMessages: vi.fn() },
      handlers: { agents: () => ({ agents: [] }), agent: () => record, models: () => MODELS },
    });
    await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    await choose(1, "转发");
    const named = chats().map((label) => label.textContent).filter((text) => text.includes("小安"));
    expect(named).toHaveLength(2);
    expect(named.join(" ")).toMatch(/@?ann/);
    expect(named.join(" ")).toMatch(/@?chen/);
  });

  it("lists a chat I took off my list too, last, and nobody I have no chat with", async () => {
    const social = { ...emptySocial(), friends: [PEOPLE[ANN], PEOPLE[BO], PEOPLE[DORA]] };
    await open(HELLO, { social, more: [direct(G3, BO, { hiddenSeq: 0 })] });
    expect(rowNames()).not.toContain("阿波");
    await choose(1, "转发");
    expect(chats().map(nameIn).at(-1)).toBe("阿波");
    expect(sheet().textContent).not.toContain("朵拉");
  });

  it("closed while it goes, sends to no further chat and says how many it reached", async () => {
    const first = deferred();
    const forwardMessages = vi.fn(() => first.promise);
    await open(HELLO, { api: { forwardMessages } });
    await choose(1, "转发");
    tick("小安", "小助手");
    await send();
    fireEvent.click(within(sheet()).getByRole("button", { name: "取消" }));
    await flush();
    expect(sheet()).toBeNull();
    await act(async () => first.resolve({ messages: [stored(D1, {}, 1)], duplicate: false }));
    await flush();
    expect(forwardMessages).toHaveBeenCalledTimes(1);
    expect(toastText()).toBe("已转发给 1 个会话，其余的没有发");
  });

  it("closes and says so when the message is taken back meanwhile", async () => {
    const app = await open(HELLO);
    await choose(1, "转发");
    push(app.transport, { type: "removed", conversationId: G1, seq: 1, recalled: true });
    await flush();
    expect(sheet()).toBeNull();
    expect(toastText()).toBe("要转发的消息已经撤回或删除了");
  });

  it("Escape closes it and gives the focus back to the message", async () => {
    await open(HELLO);
    li(1).querySelector(".bubble").focus();
    await choose(1, "转发");
    fireEvent.keyDown(document.activeElement, { key: "Escape" });
    await flush();
    expect(sheet()).toBeNull();
    expect(li(1).contains(document.activeElement)).toBe(true);
  });
});

const bar = () => screen.queryByRole("toolbar", { name: "多选" });
const barButton = (name) => within(bar()).getByRole("button", { name });
const pickBox = (seq) => li(seq).querySelector(".msg-pick input");

describe("多选", () => {
  const MIXED = [wire(G1, 1, ANN, "周六去爬山吗"), notice(G1, 2, "小安把群名改成了「周末小组」", { type: "group_renamed", title: "周末小组" }), wire(G1, 3, BO, "去 https://example.org"), wire(G1, 4, ME_ID, "我也去"), wire(D1, 1, ANN, "早")];

  it("begins with the message it was opened on ticked, a box beside each that can be forwarded, and a press anywhere on a row ticks it", async () => {
    await open(MIXED);
    await choose(3, "多选");
    expect([pickBox(1).checked, pickBox(3).checked, pickBox(4).checked]).toEqual([false, true, false]);
    expect(document.activeElement).toBe(pickBox(3));
    expect(document.querySelectorAll(".msg-pick input")).toHaveLength(3);
    expect(pickBox(3).getAttribute("aria-label")).toBe("阿波：去 https://example.org");
    await click(li(1));
    expect([pickBox(1).checked, bar().querySelector(".select-said").textContent]).toEqual([true, "已选 2 条"]);
    await click(pickBox(1));
    expect(pickBox(1).checked).toBe(false);
    // The message itself is out of reach: no menu, link or picture of it opens.
    expect(li(3).querySelector(".msg-main").hasAttribute("inert")).toBe(true);
    fireEvent.contextMenu(li(3).querySelector(".bubble"), { clientX: 5, clientY: 5 });
    await flush();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("逐条转发 sends them in the order they stand in, 合并转发 as one record; when it is sent 多选 is over", async () => {
    const app = await open(MIXED);
    await choose(4, "多选");
    await click(li(1));
    await click(barButton("逐条转发"));
    expect(within(sheet()).getByLabelText("要转发的内容").textContent).toBe("逐条转发 2 条消息");
    tick("小安");
    await send();
    expect(app.api.forwardMessages.mock.calls[0][1]).toEqual({ from: G1, seqs: [1, 4], clientTxn: expect.any(String) });
    expect([bar(), document.querySelector(".msg-pick")]).toEqual([null, null]);
    await choose(4, "多选");
    await click(li(1));
    await click(barButton("合并转发"));
    expect(within(sheet()).getByLabelText("要转发的内容").textContent).toBe("合并转发 2 条消息");
    tick("小助手");
    await send();
    expect(app.api.forwardMessages.mock.calls[1]).toEqual([A1, { from: G1, seqs: [1, 4], merged: true, clientTxn: expect.any(String) }]);
  });

  it("the sheet closed without sending leaves what was ticked", async () => {
    await open(MIXED);
    await choose(1, "多选");
    await click(barButton("合并转发"));
    fireEvent.click(within(sheet()).getByRole("button", { name: "取消" }));
    await flush();
    expect(pickBox(1).checked).toBe(true);
  });

  it("stands in the composer's place, whose words, quote and files are there afterwards", async () => {
    await open(MIXED);
    const field = () => screen.getByRole("textbox", { name: "消息内容", hidden: true });
    fireEvent.change(field(), { target: { value: "写了一半" } });
    await choose(1, "回复");
    const files = document.querySelector('.composer input[type="file"]');
    fireEvent.change(files, { target: { files: [new File(["x"], "行程.txt", { type: "text/plain" })] } });
    await flush();
    const composer = document.querySelector(".composer");
    const before = composer.textContent;
    expect(before).toContain("行程.txt");
    expect(before).toContain("周六去爬山吗");
    await choose(3, "多选");
    expect(document.querySelector(".composer-place").hidden).toBe(true);
    await click(barButton("取消"));
    expect(bar()).toBeNull();
    expect(document.querySelector(".composer-place").hidden).toBe(false);
    expect(document.querySelector(".composer")).toBe(composer);
    expect([composer.textContent, field().value]).toEqual([before, "写了一半"]);
  });

  it("Back and Escape end it, and the chat stays; so does another chat opened", async () => {
    await open(MIXED);
    await choose(1, "多选");
    window.history.back();
    await elapse(60);

    expect(bar()).toBeNull();
    expect(li(1)).not.toBeNull();
    await choose(1, "多选");
    fireEvent.keyDown(document.activeElement, { key: "Escape" });
    await flush();
    expect(bar()).toBeNull();
    expect(li(1).contains(document.activeElement)).toBe(true);
    await choose(1, "多选");
    await click(screen.getByText("小安", { selector: ".list-col .row-name" }));
    expect(bar()).toBeNull();
    await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    expect(bar()).toBeNull();
  });

  it("Escape in the chat's own search closes the search alone; what was ticked stays", async () => {
    await open(MIXED);
    await choose(1, "多选");
    await click(screen.getByRole("button", { name: "搜索本会话" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "在本会话中搜索" }), { key: "Escape" });
    await flush();
    expect(screen.queryByRole("textbox", { name: "在本会话中搜索" })).toBeNull();
    expect(bar()).not.toBeNull();
  });

  it("on a phone the group's panel opened over the chat ends it: Back closes the panel at once", async () => {
    window.matchMedia = (query) => ({ matches: query.includes("max-width"), addEventListener() {}, removeEventListener() {} });
    try {
      await open(MIXED);
      await choose(1, "多选");
      await click(screen.getByRole("button", { name: "群资料" }));
      expect(bar()).toBeNull();
      window.history.back();
      await elapse(60);
      expect(document.querySelector("main").hasAttribute("inert")).toBe(false);
      expect(li(1)).not.toBeNull();
    } finally {
      delete window.matchMedia;
    }
  });

  it("the header's own way back (a phone's) ends it first, then leaves the chat", async () => {
    await open(MIXED);
    await choose(1, "多选");
    expect(screen.queryByRole("button", { name: "返回列表" })).toBeNull();
    await click(screen.getByRole("button", { name: "退出多选" }));
    expect(bar()).toBeNull();
    expect(li(1)).not.toBeNull();
    expect(screen.getByRole("button", { name: "返回列表" })).toBeTruthy();
  });

  it("a ticked message that is taken back is no longer ticked", async () => {
    const app = await open(MIXED);
    await choose(1, "多选");
    await click(li(3));
    push(app.transport, { type: "removed", conversationId: G1, seq: 3, recalled: true });
    await flush();
    expect(bar().querySelector(".select-said").textContent).toBe("已选 1 条");
    await click(barButton("合并转发"));
    tick("小安");
    await send();
    expect(app.api.forwardMessages.mock.calls[0][1].seqs).toEqual([1]);
  });

  it("above twenty 逐条转发 is off and says why; at a hundred no more are taken", async () => {
    const many = Array.from({ length: 102 }, (_, i) => wire(G1, i + 1, ANN, `第${i + 1}条`));
    await open(many);
    await choose(102, "多选");
    for (let seq = 101; seq >= 83; seq -= 1) fireEvent.click(li(seq));
    expect([bar().querySelector(".select-said").textContent, barButton("逐条转发").disabled]).toEqual(["已选 20 条", false]);
    fireEvent.click(li(82));
    expect(bar().querySelector(".select-said").textContent).toBe("已选 21 条。超过 20 条，请用合并转发");
    expect([barButton("逐条转发").disabled, barButton("合并转发").disabled]).toEqual([true, false]);
    for (let seq = 81; seq >= 3; seq -= 1) fireEvent.click(li(seq));
    expect(bar().querySelector(".select-said").textContent).toBe("已选 100 条，已到上限。超过 20 条，请用合并转发");
    expect(pickBox(1).disabled).toBe(true);
    fireEvent.click(li(1));
    expect(pickBox(1).checked).toBe(false);
  });
});

const RECORD = { kind: "forward", forwarded: { names: ["小安", "阿波"], count: 4, preview: ["小安：周六去爬山吗", "阿波：[图片] 路线图", "小助手：## 天气"] } };
const RECORD_TEXT = "[聊天记录] 小安和阿波的聊天记录";
const LINES = [
  { name: "小安", at: at(1), text: "周六去爬山吗" },
  { name: "阿波", at: at(2), text: "路线图", files: [storedPng(1)] },
  { name: "小助手", at: at(3), text: "## 天气\n\n**带伞**", agent: true, files: [storedPdf(3)] },
  { name: "小安", at: at(4), text: "看这个 https://example.org", forwarded: true, plainLinks: true },
];

describe("what a forward looks like", () => {
  it("a message sent on is drawn as what it copies, with 转发 by its time; an Agent's words as an Agent's", async () => {
    await open([
      wire(G1, 1, ANN, "**不是粗体** https://example.org", { forwarded: {} }),
      wire(G1, 2, ANN, "## 结论\n\n**带伞** https://example.org", { forwarded: { agent: true, plainLinks: true } }),
      wire(G1, 3, ANN, "普通的话"),
    ]);
    const tag = (seq) => li(seq).querySelector(".msg-meta .tag")?.textContent ?? null;
    expect([tag(1), tag(2), tag(3)]).toEqual(["转发", "转发自 Agent", null]);
    expect(li(1).querySelector(".bubble").textContent).toContain("**不是粗体**");
    expect(li(1).querySelector(".bubble a")).not.toBeNull();
    expect(li(2).querySelector(".bubble strong").textContent).toBe("带伞");
    expect(li(2).querySelector(".bubble a")).toBeNull();
    // Whose it was is said nowhere, and who sent it on stays who sent it.
    expect(li(2).querySelector(".sr-only").textContent).toContain("小安");
  });

  it("a person's words whose links are to be plain have no link", async () => {
    await open([wire(G1, 1, ANN, "看 https://example.org", { forwarded: { plainLinks: true } })]);
    expect(li(1).querySelector(".bubble a")).toBeNull();
    expect(li(1).querySelector(".bubble").textContent).toBe("看 https://example.org");
  });

  it("a record is one card: whose words, the first three lines, how many; opened, each line with its name and time", async () => {
    const app = await open([wire(G1, 1, BO, RECORD_TEXT, RECORD)], { api: { getRecord: vi.fn(async () => ({ lines: LINES })) } });
    const card = li(1).querySelector(".record-card");
    expect([...card.children].map((x) => x.textContent)).toEqual(["小安和阿波的聊天记录", ...RECORD.forwarded.preview, "共 4 条"]);
    await click(card);
    expect(app.api.getRecord).toHaveBeenCalledWith(G1, 1);
    const box = screen.getByRole("dialog", { name: "小安和阿波的聊天记录" });
    const lines = [...box.querySelectorAll(".record-line")];
    expect(lines.map((line) => line.querySelector("strong").textContent)).toEqual(["小安", "阿波", "小助手", "小安"]);
    expect(lines.map((line) => line.querySelector(".tag")?.textContent ?? null)).toEqual([null, null, "Agent", "转发"]);
    expect(lines.every((line) => line.querySelector("time").getAttribute("dateTime"))).toBe(true);
    expect(lines[1].querySelector("img")).not.toBeNull();
    expect(lines[2].querySelector("h2, h3, h4, h5, h6, [role=heading]")?.textContent).toBe("天气");
    expect(lines[2].textContent).toContain("文3.pdf");
    expect(lines[3].querySelector("a")).toBeNull();
  });

  it("three names are 群聊的聊天记录", async () => {
    await open([wire(G1, 1, BO, "[聊天记录] 群聊的聊天记录", { kind: "forward", forwarded: { names: ["小安", "阿波", "朵拉"], count: 9, preview: ["小安：在"] } })]);
    expect(li(1).querySelector(".record-title").textContent).toBe("群聊的聊天记录");
  });

  it("while a record is read it says so, and when it cannot be read it says that and can be asked for again", async () => {
    const first = deferred();
    const answers = [first.promise, Promise.resolve({ lines: LINES })];
    await open([wire(G1, 1, BO, RECORD_TEXT, RECORD)], { api: { getRecord: vi.fn(() => answers.shift()) } });
    await click(li(1).querySelector(".record-card"));
    const box = screen.getByRole("dialog", { name: "小安和阿波的聊天记录" });
    expect(box.textContent).toContain("正在读取…");
    await act(async () => first.reject(apiError(503, "unavailable")));
    await flush();
    expect(box.querySelector(".record-lines")).toBeNull();
    await click(within(box).getByRole("button", { name: /重试|再试/ }));
    expect(box.querySelectorAll(".record-line")).toHaveLength(4);
  });

  it("the chat list, the reply chip and a quote name it as a forward, a record by whose it is", async () => {
    const lineOf = (name) => screen.getByText(name, { selector: ".list-col .row-name" }).closest(".row").querySelector(".row-preview").textContent;
    await open([wire(G1, 1, BO, RECORD_TEXT, RECORD), wire(D1, 1, ANN, "**带伞**", { forwarded: { agent: true } })], { chat: null });
    expect(lineOf("小安")).toBe("[转发] 带伞");
    expect(lineOf("周末小组")).toContain(RECORD_TEXT);
    await click(screen.getByText("小安", { selector: ".list-col .row-name" }));
    await choose(1, "回复");
    expect(document.querySelector(".composer").textContent).toContain("回复 小安：[转发] **带伞**");
    await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    await choose(1, "回复");
    expect(document.querySelector(".composer").textContent).toContain(RECORD_TEXT);
  });

  it("the list's search names what it found the same way: a forward's words, a record by whose it is and its first lines", async () => {
    const hits = [wire(D1, 9, ANN, "**周六**去爬山", { forwarded: { agent: true } }), wire(G1, 9, BO, RECORD_TEXT, RECORD)];
    await open(HELLO, { chat: null, api: { searchAll: vi.fn(async () => ({ messages: hits, nextBefore: null, lookedTo: null, principals: {} })) } });
    fireEvent.change(screen.getByLabelText("搜索联系人、群聊、聊天记录"), { target: { value: "周六" } });
    await elapse(300);
    await flush();
    const lines = [...document.querySelectorAll(".list-col mark")].map((mark) => mark.closest(".row").querySelector(".row-preview").textContent);
    expect(lines.some((line) => line.includes("[转发] 周六去爬山"))).toBe(true);
    // (A line begins a little before what was found: a record's name may be cut off there.)
    expect(lines.some((line) => line.includes("小安：周六去爬山吗"))).toBe(true);
    expect(searchHitView(hits[1], { meId: ME_ID, now: Date.now() }).text).toBe(`${RECORD_TEXT} · ${RECORD.forwarded.preview.join(" · ")}`);
  });

  it("my reply to a forward quotes it by the same words while it is being sent", async () => {
    await open([wire(G1, 1, BO, RECORD_TEXT, RECORD), wire(G1, 2, ANN, "转来的话", { forwarded: {} })]);
    const reply = async (seq, text) => {
      await choose(seq, "回复");
      fireEvent.change(screen.getByRole("textbox", { name: "消息内容" }), { target: { value: text } });
      await click(within(document.querySelector(".composer")).getByRole("button", { name: "发送" }));
      return screen.getByText(text, { selector: ".bubble, .bubble *" }).closest("li").textContent;
    };
    expect(await reply(1, "看到了")).toContain(RECORD_TEXT);
    expect(await reply(2, "收到")).toContain("[转发] 转来的话");
  });

  it("a forward of mine that I take back offers no 重新编辑", async () => {
    const mine = (seq, extra) => wire(G1, seq, ME_ID, `我的${seq}`, { createdAt: new Date(Date.now() - 1000).toISOString(), ...extra });
    await open([mine(1, { forwarded: {} }), mine(2, {})], { api: { recallMessage: vi.fn(async (conversationId, seq) => ({ conversationId, seq, recalled: true })) } });
    await choose(2, "撤回");
    expect(document.querySelector("ol.messages").textContent).toContain("重新编辑");
    cleanup();
    installBrowser();
    await open([mine(1, { forwarded: {} })], { api: { recallMessage: vi.fn(async (conversationId, seq) => ({ conversationId, seq, recalled: true })) } });
    await choose(1, "撤回");
    expect(document.querySelector("ol.messages").textContent).toContain("撤回了一条消息");
    expect(document.querySelector("ol.messages").textContent).not.toContain("重新编辑");
  });

  it("a kind this page does not know is its text, as an old page shows a record", async () => {
    await open([wire(G1, 1, ANN, "[接龙] 周六聚餐，3 人", { kind: "chain", chain: { count: 3 } }), wire(G1, 2, ANN, RECORD_TEXT, { kind: "forward", forwarded: { names: "?" } })]);
    expect(li(1).querySelector(".bubble").textContent).toBe("[接龙] 周六聚餐，3 人");
    expect(li(2).querySelector(".bubble").textContent).toBe(RECORD_TEXT);
  });
});
