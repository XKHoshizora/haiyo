// @vitest-environment jsdom
// What I wrote where nothing can be sent any more stays readable where I wrote it, with one line that it did not go and one button (lane ask5): an
// answer to a person's question goes on to our own chat, under what already stands in its box and not sent; anything else is copied.
import "./markdown-ready.js";
import { DB, S, openPersonChat, opening, personFixtures } from "./person-errand.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { ANN, BO, D1, G1, apiError, direct, fakeFile, group, syncOf, wire } from "./fixtures.js";
import { NOW, click, elapse, flush, goChats, installBrowser, openApp, push, toastText } from "./harness.jsx";

beforeEach(() => {
  installBrowser();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const { personErrand, sOf } = personFixtures();
/** S where the question is the only ground to write: over, nothing can be sent there. */
const open = (fields = {}) => sOf({ canSend: { ok: false, reason: "no_access" }, ...fields });
const over = (fields = {}) => open({ errand: personErrand({ state: "ended", close: "closed" }), ...fields });
const friendChat = (fields = {}) => direct(DB, BO, fields);
const openAsP = (conv = open(), { others = [friendChat()], ...rest } = {}) => openPersonChat(conv, [opening()], { others, ...rest });

const box = () => screen.queryByRole("textbox", { name: "消息内容" });
const kept = () => screen.queryByRole("textbox", { name: "没有发出去的话" });
const composer = () => document.querySelector(".composer");
const line = () => within(composer()).getByRole("status").textContent;
const buttons = () => within(composer()).getAllByRole("button").map((b) => b.textContent);
const type = (text) => fireEvent.change(box(), { target: { value: text } });
const send = () => click(within(composer()).getByRole("button", { name: "发送" }));
const row = (name) => click(screen.getByText(name, { selector: ".list-col .row-name" }));
/** The service says S again, as `conv`. */
const becomes = async (app, conv) => {
  app.env.convs = [conv, ...app.env.convs.slice(1)];
  await push(app.transport, { type: "conversation", id: S });
  await flush();
};
const ENDED = "这个问题已经结束，这段话没有发出去。";

describe("an answer still being written when its question ends", () => {
  it("stays where it was written, says once that it did not go, and 「发给{A}」 opens our own chat with it under the draft there; nothing is sent", async () => {
    const app = await openAsP();
    await act(async () => app.layer.actions.setDraft(DB, "晚上吃什么", []));
    type("周六可以，\n几点？");
    await becomes(app, over());
    expect(kept().value).toBe("周六可以，\n几点？");
    expect(kept().readOnly).toBe(true);
    expect(line()).toBe(ENDED);
    expect(buttons()).toEqual(["删除", "发给阿波"]);
    await click(within(composer()).getByRole("button", { name: "发给阿波" }));
    expect(document.querySelector(".chat-title").textContent).toContain("阿波");
    expect(box().value).toBe("晚上吃什么\n周六可以，\n几点？");
    expect(app.api.sendMessage).not.toHaveBeenCalled();
    // (Return still held down from that press sends nothing; pressed again it does.)
    fireEvent.keyDown(box(), { key: "Enter", repeat: true });
    expect(app.api.sendMessage).not.toHaveBeenCalled();
    // (They are there now, and no longer here.)
    await row("小帮手");
    expect(kept()).toBeNull();
  });

  it.each([
    ["its time runs out", (app) => elapse(2 * 60_000)],
    ["its Agent is paused or deleted", (app) => becomes(app, over({ canSend: { ok: false, reason: "agent_unavailable" } }))],
  ])("%s: the same", async (_how, ends) => {
    const app = await openAsP(open({ errand: personErrand({ expiresAt: new Date(NOW + 2 * 60_000).toISOString() }) }));
    type("来得及吗");
    await ends(app);
    expect(kept().value).toBe("来得及吗");
    expect(line()).toBe(ENDED);
    expect(buttons()).toEqual(["删除", "发给阿波"]);
  });

  it("sent just too late: the words refused come back to read and to take along; the same after the page is loaded again", async () => {
    const sendMessage = vi.fn(async () => {
      throw apiError(409, "errand_closed");
    });
    const app = await openAsP(open(), { api: { sendMessage } });
    type("周六可以");
    app.env.convs = [over(), friendChat()];
    await send();
    await flush();
    expect(kept().value).toBe("周六可以");
    expect(line()).toBe(ENDED);
    window.dispatchEvent(new Event("pagehide"));
    const left = { ...sessionStorage };
    cleanup();
    sessionStorage.clear();
    for (const [k, v] of Object.entries(left)) sessionStorage.setItem(k, v);
    history.replaceState(null, "", "/");
    await openAsP(over());
    expect(kept().value).toBe("周六可以");
    expect(line()).toBe(ENDED);
    expect(buttons()).toEqual(["删除", "发给阿波"]);
  });

  it.each([
    ["is no friend of mine any more", [friendChat({ canSend: { ok: false, reason: "not_friends" } })]],
    ["has no chat with me", []],
  ])("where that person %s, 复制 in its place", async (_how, others) => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const app = await openAsP(open(), { others });
    type("周六可以");
    await becomes(app, over());
    expect(kept().value).toBe("周六可以");
    expect(line()).toBe(ENDED);
    expect(buttons()).toEqual(["删除", "复制"]);
    await click(within(composer()).getByRole("button", { name: "复制" }));
    expect(writeText).toHaveBeenCalledWith("周六可以");
    expect(toastText()).toBe("已复制");
    expect(kept().value).toBe("周六可以");
  });

  it("nothing written: that it is over is said once, on the question; where the box was stands what to do next", async () => {
    const app = await openAsP();
    await becomes(app, over());
    // (Beside the line a screen reader hears as it ends.)
    expect(screen.getAllByText(/已经结束/, { ignore: ".sr-only" })).toHaveLength(1);
    expect(document.querySelector(".errand-question .errand-foot-state").textContent).toBe("这个问题已经结束");
    expect(within(composer()).getByText("想接着聊，可以直接找阿波。")).toBeTruthy();
    expect(buttons()).toEqual(["发消息"]);
    await click(within(composer()).getByRole("button", { name: "发消息" }));
    expect(document.querySelector(".chat-title").textContent).toContain("阿波");
    cleanup();
    history.replaceState(null, "", "/");
    // (Where that person and I have no chat either: why there is no box.)
    await openAsP(over(), { others: [] });
    expect(composer().textContent).toBe("小帮手现在没有要问你的。");
    cleanup();
    // (Shut for another reason: that reason alone, as before.)
    await openAsP(over({ canSend: { ok: false, reason: "agent_unavailable" } }));
    expect(screen.getByText("这个 Agent 现在不可用。")).toBeTruthy();
    expect(composer()).toBeNull();
  });

  it("不回答 pressed over words: they stay while it can be taken back, and 撤销 gives the box again", async () => {
    await openAsP();
    type("周六可以");
    await click(screen.getByRole("button", { name: "不回答" }));
    expect(kept().value).toBe("周六可以");
    expect(line()).toBe("这段话没有发出去。");
    await click(screen.getByRole("button", { name: "撤销" }));
    expect(box().value).toBe("周六可以");
    expect(composer().querySelector(".errand-reply-chip")).not.toBeNull();
  });

  it("only to be read: a press beside an @ in them opens no list that would hold the Tab key", async () => {
    const app = await openAsP();
    type("问问@");
    await becomes(app, over());
    kept().setSelectionRange(3, 3);
    fireEvent.mouseUp(kept());
    await flush();
    expect(kept().getAttribute("aria-expanded")).toBe("false");
    expect(fireEvent.keyDown(kept(), { key: "Tab" })).toBe(true);
  });

  it("what they were a reply to does not stay behind for the next question", async () => {
    const app = await openAsP();
    await act(async () => app.layer.actions.setQuote(S, 1));
    type("周六可以");
    expect(composer().querySelector(".reply-chip:not(.errand-reply-chip)")).not.toBeNull();
    await becomes(app, over());
    await click(within(composer()).getByRole("button", { name: "发给阿波" }));
    await row("小帮手");
    await becomes(app, open());
    expect(box()).not.toBeNull();
    expect(composer().querySelector(".reply-chip:not(.errand-reply-chip)")).toBeNull();
  });

  it("files picked with the words: said that they have to be picked again there; they stay to be seen here", async () => {
    const app = await openAsP(sOf());
    type("这是照片");
    await act(async () => void app.layer.actions.stage(S, [fakeFile("a.pdf", 5)]));
    await flush();
    await becomes(app, over());
    expect(line()).toBe("这个问题已经结束，这段话和文件没有发出去。文件要到那边重新选。");
    expect(within(composer()).getByText("a.pdf")).toBeTruthy();
    await click(within(composer()).getByRole("button", { name: "发给阿波" }));
    expect(box().value).toBe("这是照片");
    await row("小帮手");
    expect(kept()).toBeNull();
    expect(line()).toBe("文件没有发出去。");
  });
});

describe("删除 and its 撤销", () => {
  it("an answer to a question: it is that answer again, and goes on to the same person; what it quoted is quoted again", async () => {
    const app = await openAsP();
    await act(async () => app.layer.actions.setQuote(S, 1));
    type("周六可以");
    await becomes(app, over());
    await click(within(composer()).getByRole("button", { name: "删除" }));
    expect(kept()).toBeNull();
    await click(screen.getByRole("button", { name: "撤销" }));
    expect(kept().value).toBe("周六可以");
    expect(line()).toBe(ENDED);
    expect(buttons()).toEqual(["删除", "发给阿波"]);
    await becomes(app, open());
    expect(box().value).toBe("周六可以");
    expect(composer().querySelector(".reply-chip:not(.errand-reply-chip)").textContent).toContain("回复");
  });

  it("whom a mention names comes back with the words; a message quoted since stays the one quoted", async () => {
    const env = { conv: group(G1, { lastSeq: 2, readSeq: 2 }) };
    const app = await openApp({ sync: () => syncOf([env.conv], [wire(G1, 1, ANN, "周六去爬山"), wire(G1, 2, BO, "带水吗")]) });
    await row("周末小组");
    const canWrite = async (canSend) => {
      env.conv = { ...env.conv, canSend };
      await push(app.transport, { type: "conversation", id: G1 });
      await flush();
    };
    type("@小");
    await click(screen.getByRole("option", { name: /小安/ }));
    fireEvent.change(box(), { target: { value: "@小安 几点见" } });
    expect(composer().querySelector(".mention-chip").textContent).toBe("@小安");
    await act(async () => app.layer.actions.setQuote(G1, 1));
    await canWrite({ ok: false, reason: "account_suspended" });
    await click(within(composer()).getByRole("button", { name: "删除" }));
    await act(async () => app.layer.actions.setQuote(G1, 2));
    await click(screen.getByRole("button", { name: "撤销" }));
    expect(composer().querySelector(".mention-chip").textContent).toBe("@小安");
    await canWrite({ ok: true });
    expect(box().value).toBe("@小安 几点见");
    expect(composer().querySelector(".reply-chip").textContent).toContain("带水吗");
    await send();
    expect(app.api.sendMessage.mock.lastCall).toEqual([G1, expect.objectContaining({ text: "@小安 几点见", replyToSeq: 2, mentions: [{ id: ANN, start: 0, length: 3 }] })]);
  });
});

describe("any other chat that shuts over words", () => {
  it("a friend's: the words stay with 复制; the reason stands above, once", async () => {
    const env = { conv: direct(D1, ANN, { lastSeq: 1, readSeq: 1 }) };
    const app = await openApp({ sync: () => syncOf([env.conv], [wire(D1, 1, ANN, "在吗")]) });
    await goChats();
    await row("小安");
    type("在的");
    env.conv = { ...env.conv, canSend: { ok: false, reason: "not_friends" } };
    await push(app.transport, { type: "conversation", id: D1 });
    await flush();
    expect(kept().value).toBe("在的");
    expect(line()).toBe("这段话没有发出去。");
    expect(buttons()).toEqual(["删除", "复制"]);
  });
});
