// @vitest-environment jsdom
// The list of chats (docs/design/2026-12-24-chat-list.md, B): what I typed and did not send shows on its row, and the chats I pinned stand first.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { initial, refillComposer, setDraft } from "../src/data/model.js";
import { draftLines } from "../src/state/selectors.js";
import { ANN, BO, D1, G1, ME_ID, apiError, at, direct, group, principal, syncOf, wire } from "./fixtures.js";
import { D2, button, click, elapse, flush, installBrowser, openApp, push, rowNames, toastText } from "./harness.jsx";

beforeEach(installBrowser);
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** 阿波 spoke last, then the group, then 小安. */
const world = (fields = {}) => {
  const conversations = [direct(D1, ANN, { lastSeq: 1, readSeq: 1, ...fields[D1] }), group(G1, { lastSeq: 2, readSeq: 2, ...fields[G1] }), direct(D2, BO, { lastSeq: 3, readSeq: 3, ...fields[D2] })];
  return { conversations, sync: () => syncOf(structuredClone(conversations), [wire(D1, 1, ANN, "早上说的"), wire(G1, 2, BO, "中午说的"), wire(D2, 3, BO, "晚上说的")]) };
};
const row = (name) => screen.getByText(name, { selector: ".list-col .row-name" }).closest("button");
const preview = (name) => row(name).querySelector(".row-preview").textContent;
const open = (name) => click(screen.getByText(name, { selector: ".list-col .row-name" }));
const type = async (text) => {
  fireEvent.change(screen.getByLabelText("消息内容"), { target: { value: text } });
  await flush();
};

describe("a search that finds several friends of one name", () => {
  const twins = (extra = []) => {
    const conversations = [direct(D1, ANN, { lastSeq: 1, readSeq: 1 }), group(G1, { lastSeq: 2, readSeq: 2 }), direct(D2, BO, { lastSeq: 3, readSeq: 3 }), ...extra];
    const people = [principal(ME_ID, "me_one", "Mei"), principal(ANN, "xiaomin_hz", "小敏"), principal(BO, "min_bj", "小敏")];
    return () => syncOf(structuredClone(conversations), [wire(D1, 1, ANN, "在吗"), wire(G1, 2, BO, "中午说的"), wire(D2, 3, BO, "在吗")], people);
  };
  const search = async (value) => {
    fireEvent.change(screen.getByLabelText("搜索联系人、群聊、聊天记录"), { target: { value } });
    await elapse(300);
  };
  /** Each row of the list: its name, and the account name under it. */
  const named = () => [...document.querySelectorAll(".list-col .row")].map((x) => [x.querySelector(".row-name").textContent, x.querySelector(".row-account")?.textContent ?? null]);

  it("says each one's account name under the name, among the chats and in 聊天记录; without a search the list is as it was", async () => {
    const searchAll = vi.fn(async ({ q }) => ({ messages: q === "在吗" ? [wire(D2, 3, BO, "在吗"), wire(D1, 1, ANN, "在吗"), wire(G1, 2, BO, "在吗")] : [], nextBefore: null, lookedTo: null, principals: {} }));
    await openApp({ sync: twins(), api: { searchAll } });
    expect(named()).toEqual([["小敏", null], ["周末小组", null], ["小敏", null]]);
    await search("小敏");
    expect(named()).toEqual([["小敏", "@min_bj"], ["小敏", "@xiaomin_hz"]]);
    await search("在吗");
    expect(named()).toEqual([["小敏", "@min_bj"], ["小敏", "@xiaomin_hz"], ["周末小组", null]]);
  });

  it("a name nobody else has stands alone", async () => {
    await openApp({ ...world(), api: { searchAll: vi.fn(async () => ({ messages: [], nextBefore: null, lookedTo: null, principals: {} })) } });
    await search("小安");
    expect(named()).toEqual([["小安", null]]);
  });
});

describe("[草稿]", () => {
  it("stands with the words in place of the last message, once another chat is open; the row keeps its place", async () => {
    await openApp(world());
    await open("小安");
    await type("  我想问问\n周末的事 ");
    // (In its box, open beside the list: the row is as it was.)
    expect(preview("小安")).toBe("早上说的");
    await open("阿波");
    expect(preview("小安")).toMatch(/^\[草稿\] 我想问问\s周末的事$/);
    expect(row("小安").querySelector(".row-draft").textContent).toBe("[草稿]");
    expect(rowNames()).toEqual(["阿波", "周末小组", "小安"]);
    // (The list's own search finds it by them.)
    fireEvent.change(screen.getByLabelText("搜索联系人、群聊、聊天记录"), { target: { value: "周末的事" } });
    expect(rowNames()).toEqual(["小安"]);
    // (Opened from there it stays among the results, though its row shows its last message again.)
    await open("小安");
    expect(rowNames()).toEqual(["小安"]);
    expect(preview("小安")).toBe("早上说的");
    fireEvent.change(screen.getByLabelText("搜索联系人、群聊、聊天记录"), { target: { value: "" } });

    await open("小安");
    await type("");
    await open("阿波");
    expect(preview("小安")).toBe("早上说的");
  });

  it("also where nothing can be written any more, and found by; 删除 there takes it off the row, 撤销 puts it back, and it is in the box again once one may write", async () => {
    const { conversations, sync } = world();
    const { transport } = await openApp({ sync });
    const canWrite = async (canSend) => {
      conversations[0] = { ...conversations[0], canSend };
      await push(transport, { type: "conversation", id: D1 });
      await flush();
    };
    await open("小安");
    await type("明天早上八点");
    await open("阿波");
    await canWrite({ ok: false, reason: "not_friends" });
    expect(preview("小安")).toBe("[草稿] 明天早上八点");
    fireEvent.change(screen.getByLabelText("搜索联系人、群聊、聊天记录"), { target: { value: "早上八点" } });
    expect(rowNames()).toEqual(["小安"]);
    fireEvent.change(screen.getByLabelText("搜索联系人、群聊、聊天记录"), { target: { value: "" } });

    await open("小安");
    const words = () => screen.queryByRole("textbox", { name: "没有发出去的话" });
    expect(words().value).toBe("明天早上八点");
    await click(button("删除"));
    expect(words()).toBeNull();
    await open("阿波");
    expect(preview("小安")).toBe("早上说的");
    expect(toastText()).toBe("已删除撤销");
    await click(button("撤销"));
    expect(preview("小安")).toBe("[草稿] 明天早上八点");
    await open("小安");
    expect(words().value).toBe("明天早上八点");
    // (Pressed while its chat is still the one shown, the same.)
    await click(button("删除"));
    await click(button("撤销"));
    expect(words().value).toBe("明天早上八点");
    await canWrite({ ok: true });
    expect(screen.getByLabelText("消息内容").value).toBe("明天早上八点");
  });

  it("only spaces are no draft, and nothing is sent to the service", async () => {
    const { api } = await openApp(world());
    await open("小安");
    await type("   ");
    await open("阿波");
    expect(preview("小安")).toBe("早上说的");
    expect(api.sendMessage).not.toHaveBeenCalled();
  });

  it("on a phone the row of the chat just left shows it", async () => {
    vi.stubGlobal("matchMedia", (query) => ({ matches: query.startsWith("(max-width: "), media: query, addEventListener() {}, removeEventListener() {} }));
    await openApp(world());
    await open("小安");
    await type("写到一半");
    await elapse(1000);
    await click(button("返回列表"));
    expect(preview("小安")).toBe("[草稿] 写到一半");
  });

  it("words put back for a chat not opened since are its draft too, a mention as it is drawn", () => {
    const { sync } = world();
    let model = { ...initial(), me: sync().me, people: {}, conversations: { [D1]: { id: D1 } }, pending: { t: { clientTxn: "t", conversationId: D1, text: "没发出去的", mentions: [], status: "failed" } } };
    model = refillComposer(setDraft(model, D1, "先写的"), "t");
    expect(draftLines({ ...model, people: {}, agents: {} })).toEqual({ [D1]: "先写的\n没发出去的" });
    expect(draftLines({ drafts: { [D1]: { text: "@ann 在吗", mentions: [{ id: ANN, start: 0, length: 4 }] } }, refills: {}, people: { [ANN]: { id: ANN, name: "安姐", handle: "ann", displayName: "小安", remark: "安姐" } }, agents: {} })).toEqual({ [D1]: "@安姐 在吗" });
  });
});

describe("置顶聊天", () => {
  it("pinned chats stand first, by time among themselves, whatever is said in the others, and say so", async () => {
    const { transport } = await openApp(world({ [D1]: { pinned: true }, [G1]: { pinned: true } }));
    expect(rowNames()).toEqual(["周末小组", "小安", "阿波"]);
    await push(transport, { type: "message", message: wire(D2, 4, BO, "刚说的", { createdAt: at(50) }) });
    expect(rowNames()).toEqual(["周末小组", "小安", "阿波"]);
    await push(transport, { type: "message", message: wire(D1, 2, ANN, "也刚说的", { createdAt: at(51) }) });
    expect(rowNames()).toEqual(["小安", "周末小组", "阿波"]);
    expect(row("小安").className).toContain("pinned");
    expect(within(row("小安")).getByText("已置顶")).toBeTruthy();
    expect(row("阿波").className).not.toContain("pinned");
    expect(within(row("阿波")).queryByText("已置顶")).toBeNull();
  });

  it("the switch is in 会话资料 beside 消息免打扰; on, the chat goes up; off again on another device, it goes back", async () => {
    const w = world();
    const mine = w.conversations[0];
    const setPin = vi.fn(async (_id, pinned) => {
      if (pinned) mine.pinned = true;
      else delete mine.pinned;
      return { ok: true };
    });
    const { transport } = await openApp({ sync: w.sync, api: { setPin } });
    await open("小安");
    await click(button("会话资料"));
    const toggle = screen.getByRole("switch", { name: "置顶聊天" });
    expect(toggle.checked).toBe(false);
    await act(async () => fireEvent.click(toggle));
    await flush();
    expect(setPin).toHaveBeenCalledWith(D1, true);
    expect(toggle.checked).toBe(true);
    expect(rowNames()[0]).toBe("小安");

    delete mine.pinned;
    await push(transport, { type: "conversation", id: D1 });
    await flush();
    expect(toggle.checked).toBe(false);
    expect(rowNames()).toEqual(["阿波", "周末小组", "小安"]);
  });

  it("not saved: it says so and stays as it was", async () => {
    await openApp({ ...world(), api: { setPin: vi.fn(async () => Promise.reject(apiError(0, "network_error"))) } });
    await open("小安");
    await click(button("会话资料"));
    await act(async () => fireEvent.click(screen.getByRole("switch", { name: "置顶聊天" })));
    await flush();
    expect(toastText()).toBe("没能修改置顶聊天，请重试。");
    expect(screen.getByRole("switch", { name: "置顶聊天" }).checked).toBe(false);
  });
});
