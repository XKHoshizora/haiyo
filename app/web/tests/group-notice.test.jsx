// @vitest-environment jsdom
// @所有人 and 群公告 (design 2027-01-02): what the group's creator says to everybody at once, over the real data layer (fake transport and fake
// route API).
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { ANN, BO, G1, ME_ID, apiError, emptySocial, group, syncOf, wire } from "./fixtures.js";
import { button, click, dialog, flush, inSide, installBrowser, openApp, push, toastText } from "./harness.jsx";

beforeEach(installBrowser);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const MEMBER = (id, isCreator = false) => ({ id, role: "speaker", isCreator });
const MINE = { creatorId: ME_ID, members: [MEMBER(ME_ID, true), MEMBER(ANN), MEMBER(BO)] };
const ANNS = { creatorId: ANN, members: [MEMBER(ANN, true), MEMBER(ME_ID), MEMBER(BO)] };
const AT = "2026-11-15T04:00:00.000Z";
const NOTICE = { seq: 2, text: "周五晚上七点，老地方见\n带上各自的杯子", at: AT };
const SAID = wire(G1, 2, ANN, `@所有人 ${NOTICE.text}`, { mentions: [{ id: G1, start: 0, length: 4 }] });

/** The group open, as `now()` has it; `say` changes it and tells the page. */
async function openGroup(fields, { lines = [wire(G1, 1, ANN, "大家好")], api = {} } = {}) {
  let now = group(G1, { lastSeq: lines.at(-1).seq, readSeq: lines.at(-1).seq, ...fields });
  const { transport } = await openApp({ sync: () => syncOf([now], lines), social: emptySocial(), api: { getConversation: async () => now, ...api } });
  await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
  return {
    say: async (more) => {
      now = { ...now, ...more };
      await push(transport, { type: "conversation", id: G1 });
      await flush();
    },
  };
}
const bar = () => screen.queryByRole("note", { name: "群公告" });
const input = () => screen.getByLabelText("消息内容");
const type = (value) => fireEvent.change(input(), { target: { value, selectionStart: value.length, selectionEnd: value.length } });
const options = () => screen.queryAllByRole("option").map((o) => o.querySelector("strong").textContent);
const chips = () => [...document.querySelectorAll(".composer-mirror .mention-chip")].map((c) => c.textContent);

describe("群公告: what everybody sees", () => {
  it("stands over the messages until it is opened; the whole of it is in the dialog, and the service is told which one I saw", async () => {
    const seeNotice = vi.fn(async () => ({ ok: true }));
    await openGroup({ ...ANNS, notice: NOTICE }, { lines: [wire(G1, 1, ANN, "大家好"), SAID], api: { seeNotice } });
    expect(bar().textContent).toContain("周五晚上七点");
    await click(within(bar()).getByRole("button", { name: /周五晚上七点/ }));
    expect(dialog().querySelector(".notice-words").textContent).toBe(NOTICE.text);
    await click(within(dialog()).getByRole("button", { name: "知道了" }));
    expect([bar(), dialog()]).toEqual([null, null]);
    expect(seeNotice.mock.calls).toEqual([[G1, 2]]);
    expect(document.activeElement).not.toBe(document.body); // (The keyboard has a place still.)
  });

  it("closed unread it is gone too; one published since stands there again, and one seen on another device does not", async () => {
    const seeNotice = vi.fn(async () => ({ ok: true }));
    const { say } = await openGroup({ ...ANNS, notice: NOTICE }, { api: { seeNotice } });
    await click(button("收起群公告"));
    expect([bar(), dialog()]).toEqual([null, null]);
    expect(seeNotice).toHaveBeenCalledWith(G1, 2);
    await say({ notice: { ...NOTICE, seq: 5, text: "改到周六" } });
    expect(bar().textContent).toContain("改到周六");
    await say({ notice: { ...NOTICE, seq: 5, text: "改到周六", seen: true } });
    expect(bar()).toBeNull();
    await say({ notice: undefined });
    expect(bar()).toBeNull();
  });

  it("one not kept as seen comes back", async () => {
    await openGroup({ ...ANNS, notice: NOTICE }, { api: { seeNotice: async () => Promise.reject(apiError(503, "unavailable")) } });
    await click(button("收起群公告"));
    await flush();
    expect(bar()).toBeTruthy();
  });

  it("群资料 has it for everybody, and the way to write one only for the creator; a group without one says nothing to the others", async () => {
    await openGroup({ ...ANNS, notice: { ...NOTICE, seen: true } });
    await click(button("群资料"));
    expect(inSide().getByText("群公告")).toBeTruthy();
    expect(document.querySelector(".side .notice-words").textContent).toBe(NOTICE.text);
    expect(inSide().queryByRole("button", { name: /群公告/ })).toBeNull();
    cleanup();
    await openGroup(ANNS);
    await click(button("群资料"));
    expect(inSide().queryByText("群公告")).toBeNull();
  });
});

describe("群公告: its creator writes it", () => {
  const words = () => within(dialog()).getByLabelText("公告内容");
  const write = (value) => fireEvent.change(words(), { target: { value } });
  const inDialog = (name) => within(dialog()).getByRole("button", { name });

  it("发布: nothing to send until something is written; a refusal keeps the words, and the same words again are the same send", async () => {
    let refuse = true;
    const publishNotice = vi.fn(async () => (refuse ? Promise.reject(apiError(503, "unavailable")) : { ok: true }));
    await openGroup(MINE, { api: { publishNotice } });
    await click(button("群资料"));
    await click(inSide().getByRole("button", { name: "发布群公告" }));
    expect(dialog().textContent).toContain("大家都会收到提醒");
    expect(inDialog("发布").disabled).toBe(true);
    write(" 明天\n十点集合 ");
    await click(inDialog("发布"));
    expect(words().value).toBe(" 明天\n十点集合 ");
    refuse = false;
    await click(inDialog("发布"));
    expect(publishNotice.mock.calls.map(([id, text]) => [id, text])).toEqual([[G1, "明天\n十点集合"], [G1, "明天\n十点集合"]]);
    expect(publishNotice.mock.calls[0][2]).toBe(publishNotice.mock.calls[1][2]);
    expect([toastText(), dialog()]).toEqual(["群公告已发布", null]);
  });

  it("修改 begins with what it says, and does not send the same again; over the limit it says by how much; 撤下 takes it away", async () => {
    const takeDownNotice = vi.fn(async () => ({ ok: true }));
    await openGroup({ ...MINE, notice: { ...NOTICE, seen: true } }, { api: { takeDownNotice } });
    await click(button("群资料"));
    await click(inSide().getByRole("button", { name: "修改群公告" }));
    expect(words().value).toBe(NOTICE.text);
    expect(inDialog("发布").disabled).toBe(true);
    write("好".repeat(501));
    expect(dialog().textContent).toContain("最多 500 个字，现在有 501 个。");
    expect(inDialog("发布").disabled).toBe(true);
    await click(inDialog("撤下公告"));
    expect(takeDownNotice).toHaveBeenCalledWith(G1);
    expect([toastText(), dialog()]).toEqual(["群公告已撤下", null]);
  });

  it("published again after it was taken down, the same words are another notice, whatever became of the first", async () => {
    let lost = true;
    const publishNotice = vi.fn(async () => (lost ? Promise.reject(apiError(503, "unavailable")) : { ok: true }));
    const { say } = await openGroup(MINE, { api: { publishNotice, takeDownNotice: async () => ({ ok: true }) } });
    await click(button("群资料"));
    await click(inSide().getByRole("button", { name: "发布群公告" }));
    write(NOTICE.text);
    await click(inDialog("发布"));
    await click(inDialog("取消"));
    await say({ notice: { ...NOTICE, seen: true } });
    await click(inSide().getByRole("button", { name: "修改群公告" }));
    await click(inDialog("撤下公告"));
    await say({ notice: undefined });
    lost = false;
    await click(inSide().getByRole("button", { name: "发布群公告" }));
    write(NOTICE.text);
    await click(inDialog("发布"));
    expect(publishNotice.mock.calls[0][2]).not.toBe(publishNotice.mock.calls[1][2]);
  });

  it("a file chosen in the group's chat leaves the notice alone", async () => {
    const takeDownNotice = vi.fn(async () => ({ ok: true }));
    await openGroup({ ...MINE, notice: { ...NOTICE, seen: true } }, { api: { takeDownNotice } });
    const file = document.querySelector(".composer input[type=file]") ?? document.querySelector("input[type=file]");
    await act(async () => { fireEvent.change(file, { target: { files: [new File(["x"], "a.txt", { type: "text/plain" })] } }); });
    await flush();
    expect(takeDownNotice).not.toHaveBeenCalled();
  });

  it("what is written is there again when the dialog is opened again", async () => {
    await openGroup(MINE);
    await click(button("群资料"));
    await click(inSide().getByRole("button", { name: "发布群公告" }));
    write("写到一半");
    await click(inDialog("取消"));
    await click(inSide().getByRole("button", { name: "发布群公告" }));
    expect(words().value).toBe("写到一半");
  });
});

describe("@所有人", () => {
  it("is first in the creator's @ list, and goes out as the mention of the group itself", async () => {
    const sendMessage = vi.fn(() => new Promise(() => {}));
    await openGroup(MINE, { api: { sendMessage } });
    type("@");
    expect(options()).toEqual(["所有人", "阿波", "小安"]);
    fireEvent.click(screen.getAllByRole("option")[0]);
    expect(input().value).toBe("@所有人 ");
    expect(chips()).toEqual(["@所有人"]);
    type("@所有人 明天十点");
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(sendMessage.mock.calls[0][1]).toMatchObject({ text: "@所有人 明天十点", mentions: [{ id: G1, start: 0, length: 4 }] });
  });

  it("typed in full it is the same; what begins with other letters does not offer it", async () => {
    const sendMessage = vi.fn(() => new Promise(() => {}));
    await openGroup(MINE, { api: { sendMessage } });
    type("@a");
    expect(options()).not.toContain("所有人");
    type("大家看 @所有人");
    fireEvent.keyDown(input(), { key: "Escape" });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(sendMessage.mock.calls[0][1]).toMatchObject({ text: "大家看 @所有人", mentions: [{ id: G1, start: 4, length: 4 }] });
  });

  it("nobody else is offered it, and what they type of it is their words; the creator who hands the group on is told it is words now", async () => {
    const sendMessage = vi.fn(() => new Promise(() => {}));
    await openGroup(ANNS, { api: { sendMessage } });
    type("@");
    expect(options()).toEqual(["阿波", "小安"]);
    type("@所有人 在吗");
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(sendMessage.mock.calls[0][1].mentions ?? []).toEqual([]);
    cleanup();
    const { say } = await openGroup(MINE);
    type("@");
    fireEvent.click(screen.getAllByRole("option")[0]);
    await say(ANNS);
    expect([input().value, chips()]).toEqual(["所有人 ", []]);
    expect(document.querySelector(".composer").parentElement.textContent).toContain("你现在不是群主，@所有人 已改成普通文字。");
  });

  it("is drawn as a mention, not as one of somebody who is gone", async () => {
    await openGroup(ANNS, { lines: [wire(G1, 1, ANN, "大家好"), SAID] });
    const said = [...document.querySelectorAll(".bubble .mention")].map((m) => [m.textContent, m.className]);
    expect(said).toEqual([["@所有人", "mention"]]);
  });
});
