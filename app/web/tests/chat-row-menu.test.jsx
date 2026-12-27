// @vitest-environment jsdom
// The menu of a chat's row in the list: 置顶, 消息免打扰, 标为未读 and 不显示该聊天, as WeChat has them. Mine alone, and on all of my devices.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { HOLD_MS } from "../src/ui/BubbleMenu.jsx";
import { unreadTotal } from "../src/state/selectors.js";
import { A1, AG1, ANN, BO, D1, G1, ME_ID, agentConv, agentPrincipal, apiError, at, direct, group, notice, PRINCIPALS, syncOf, wire } from "./fixtures.js";
import { D2, button, click, elapse, flush, installBrowser, openApp, push, rowNames, toastText } from "./harness.jsx";

beforeEach(installBrowser);
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const phone = () => vi.stubGlobal("matchMedia", (query) => ({ matches: query.startsWith("(max-width: "), media: query, addEventListener() {}, removeEventListener() {} }));

/** 阿波 spoke last, then the group, then 小安; the service of it keeps what is chosen, as the real one does. */
async function world(fields = {}, { api = {}, more = [], messages = [], people = [] } = {}) {
  const conversations = [direct(D1, ANN, { lastSeq: 1, readSeq: 1, ...fields[D1] }), group(G1, { lastSeq: 2, readSeq: 2, ...fields[G1] }), direct(D2, BO, { lastSeq: 3, readSeq: 3, ...fields[D2] }), ...more];
  const said = [wire(D1, 1, ANN, "早上说的"), wire(G1, 2, BO, "中午说的"), wire(D2, 3, BO, "晚上说的"), ...messages];
  const of = (id) => conversations.find((c) => c.id === id);
  const keep = (key, value) => async (id, x) => {
    if (value(x) === undefined) delete of(id)[key];
    else of(id)[key] = value(x);
    return { ok: true };
  };
  const flag = (on) => on || undefined;
  const app = await openApp({
    sync: () => syncOf(structuredClone(conversations), said, [...PRINCIPALS, ...people]),
    api: {
      setPin: vi.fn(keep("pinned", flag)),
      setMute: vi.fn(keep("muted", flag)),
      setUnread: vi.fn(keep("markedUnread", flag)),
      setHidden: vi.fn(keep("hiddenSeq", (seq) => seq ?? undefined)),
      markRead: vi.fn(async (id, seq) => (Object.assign(of(id), { readSeq: seq, unread: 0 }), { readSeq: seq })),
      searchAll: vi.fn(async () => ({ messages: [], nextBefore: null, lookedTo: null, principals: {} })),
      ...api,
    },
  });
  return { ...app, of };
}
const row = (name) => screen.getByText(name, { selector: ".list-col .row-name" }).closest("button");
const badge = (name) => row(name).querySelector(".badge")?.textContent ?? null;
const dot = (name) => row(name).querySelector(".watch-dot") !== null;
const menu = () => screen.queryByRole("menu", { name: "会话操作" });
const items = () => within(menu()).getAllByRole("menuitem").map((i) => i.textContent);
const rightClick = (el) => fireEvent.contextMenu(el, { clientX: 40, clientY: 40 });
const choose = async (name, label) => {
  rightClick(row(name));
  await click(within(menu()).getByRole("menuitem", { name: label }));
};
const touch = (el, type) => fireEvent[type](el, { pointerId: 1, pointerType: "touch", clientX: 10, clientY: 10, isPrimary: true });
/** The number on 消息, null when there is none. */
const tab = () => document.querySelector(".rail-item .badge")?.textContent ?? null;
const chatOpen = () => document.querySelector("section.chat") !== null;
const filter = (name) => click(screen.getByRole("tab", { name }));
const search = async (value) => {
  fireEvent.change(screen.getByLabelText("搜索联系人、群聊、聊天记录"), { target: { value } });
  await elapse(300);
};

describe("the menu", () => {
  it("opens by a right click, by a finger held down and by the keys, and the chat stays closed", async () => {
    await world();
    const all = ["置顶", "消息免打扰", "标为未读", "不显示该聊天"];
    rightClick(row("小安"));
    expect(items()).toEqual(all);
    fireEvent.keyDown(document.activeElement, { key: "Escape" });
    expect(menu()).toBeNull();

    const chat = row("小安");
    touch(chat.querySelector(".row-name"), "pointerDown");
    act(() => vi.advanceTimersByTime(HOLD_MS));
    expect(items()).toEqual(all);
    touch(chat, "pointerUp");
    await click(chat); // (The click that follows a finger's release.)
    expect(menu()).not.toBeNull();
    expect(chatOpen()).toBe(false);
    fireEvent.keyDown(document.activeElement, { key: "Escape" });

    for (const key of [{ key: "ContextMenu" }, { key: "F10", shiftKey: true }]) {
      chat.focus();
      fireEvent.keyDown(chat, key);
      expect(items()).toEqual(all);
      expect(document.activeElement.textContent).toBe("置顶");
      fireEvent.keyDown(document.activeElement, { key: "Escape" });
      expect(document.activeElement).toBe(chat);
    }
    // A tap opens the chat as ever.
    touch(chat, "pointerDown");
    touch(chat, "pointerUp");
    await click(chat);
    expect(chatOpen()).toBe(true);
  });

  it("置顶 and 消息免打扰 are the switches of 会话资料, and say what taking them off is called", async () => {
    const { api } = await world();
    await choose("小安", "置顶");
    expect(api.setPin).toHaveBeenCalledWith(D1, true);
    expect(rowNames()).toEqual(["小安", "阿波", "周末小组"]);
    await choose("小安", "消息免打扰");
    expect(api.setMute).toHaveBeenCalledWith(D1, true);
    rightClick(row("小安"));
    expect(items().slice(0, 2)).toEqual(["取消置顶", "取消免打扰"]);
    await click(within(menu()).getByRole("menuitem", { name: "取消置顶" }));
    await choose("小安", "取消免打扰");
    expect(rowNames()).toEqual(["阿波", "周末小组", "小安"]);
    expect(row("小安").querySelector('[aria-label="消息免打扰"]')).toBeNull();
  });

  it("what could not be saved says so, and nothing changes", async () => {
    const refuse = vi.fn(async () => Promise.reject(apiError(0, "network_error")));
    await world({ [D2]: { unread: 1, readSeq: 2 } }, { api: { setPin: refuse, setMute: refuse, setUnread: refuse, setHidden: refuse, markRead: refuse } });
    for (const [label, said] of [["置顶", "没能置顶，请重试。"], ["消息免打扰", "没能打开免打扰，请重试。"], ["标为未读", "没能标为未读，请重试。"], ["不显示该聊天", "没能从列表移除，请重试。"]]) {
      await choose("小安", label);
      expect(toastText()).toBe(said);
    }
    await choose("阿波", "标为已读");
    expect(toastText()).toBe("没能标为已读，请重试。");
    expect(rowNames()).toEqual(["阿波", "周末小组", "小安"]);
    expect([badge("小安"), badge("阿波")]).toEqual([null, "1"]);
  });

  it("a row of 聊天记录 has none", async () => {
    await world({}, { api: { searchAll: vi.fn(async () => ({ messages: [wire(D1, 1, ANN, "早上说的")], nextBefore: null, lookedTo: null, principals: {} })) } });
    await search("早上");
    const hit = document.querySelector(".list-col .rows .row");
    expect(hit.textContent).toContain("早上说的");
    rightClick(hit);
    touch(hit, "pointerDown");
    act(() => vi.advanceTimersByTime(HOLD_MS));
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("标为未读", () => {
  it("the row, the filter 未读 and the number are as with one unread message, and opening the chat ends it", async () => {
    const { api } = await world();
    await choose("小安", "标为未读");
    expect(api.setUnread).toHaveBeenLastCalledWith(D1, true);
    expect([badge("小安"), tab()]).toEqual(["1", "1"]);
    await filter("未读");
    expect(rowNames()).toEqual(["小安"]);
    await filter("全部");

    await click(row("小安"));
    expect(screen.queryByText(/条新消息/)).toBeNull();
    await elapse(600);
    expect(api.setUnread).toHaveBeenLastCalledWith(D1, false);
    expect(api.setUnread).toHaveBeenCalledTimes(2);
    await flush();
    expect([badge("小安"), tab()]).toEqual([null, null]);
    // (No read marker moved for it: there was nothing to read.)
    expect(api.markRead).not.toHaveBeenCalled();
  });

  it("on another device: marked there it shows here, opened there it is over here", async () => {
    const { transport, of } = await world();
    of(G1).markedUnread = true;
    await push(transport, { type: "conversation", id: G1 });
    await flush();
    expect([badge("周末小组"), tab()]).toEqual(["1", "1"]);
    delete of(G1).markedUnread;
    await push(transport, { type: "conversation", id: G1 });
    await flush();
    expect([badge("周末小组"), tab()]).toEqual([null, null]);
  });

  it("the chat that is open beside the list is closed with it, and stays marked", async () => {
    const { api } = await world();
    await click(row("小安"));
    await choose("小安", "标为未读");
    expect(chatOpen()).toBe(false);
    await elapse(2000);
    expect(api.setUnread.mock.calls).toEqual([[D1, true]]);
    expect(badge("小安")).toBe("1");
  });

  it("标为已读 takes the mark off and reads what is unread, also of a chat never opened", async () => {
    const { api, transport } = await world({ [D1]: { unread: 1, readSeq: 0 }, [G1]: { markedUnread: true } });
    expect([badge("小安"), badge("周末小组"), tab()]).toEqual(["1", "1", "2"]);
    await choose("小安", "标为已读");
    expect(api.markRead).toHaveBeenCalledWith(D1, 1);
    expect(api.setUnread).not.toHaveBeenCalled();
    await choose("周末小组", "标为已读");
    expect(api.setUnread).toHaveBeenLastCalledWith(G1, false);
    expect(api.markRead).toHaveBeenCalledTimes(1);
    expect([badge("小安"), badge("周末小组"), tab()]).toEqual([null, null, null]);

    // Marked, and two came after it: two, and both go.
    await choose("阿波", "标为未读");
    for (const seq of [4, 5]) await push(transport, { type: "message", message: wire(D2, seq, BO, `第 ${seq} 句`) });
    expect([badge("阿波"), tab()]).toEqual(["2", "2"]);
    await choose("阿波", "标为已读");
    expect(api.setUnread).toHaveBeenLastCalledWith(D2, false);
    expect(api.markRead).toHaveBeenLastCalledWith(D2, 5);
    expect([badge("阿波"), tab()]).toEqual([null, null]);
  });

  it("a muted chat has the dot and no number; a group I watch and a deleted Agent's chat have the 1", async () => {
    await world(
      { [D1]: { muted: true, unreadMentions: 0 }, [G1]: { myRole: "observer", watchSeq: 2, readSeq: 1 } },
      { more: [agentConv(A1, AG1, { agent: { paused: false, deleted: true }, canSend: { ok: false, reason: "agent_deleted" }, lastSeq: 1, readSeq: 0, unread: 1 })], messages: [wire(A1, 1, AG1, "再见")], people: [agentPrincipal()] },
    );
    await choose("小安", "标为未读");
    expect([dot("小安"), badge("小安"), tab()]).toEqual([true, null, null]);
    // (Something is new there: read first, then marked by hand.)
    expect(dot("周末小组")).toBe(true);
    await choose("周末小组", "标为已读");
    expect(dot("周末小组")).toBe(false);
    await choose("周末小组", "标为未读");
    expect([dot("周末小组"), badge("周末小组"), tab()]).toEqual([false, "1", "1"]);
    expect(badge("小助手")).toBeNull();
    await choose("小助手", "标为未读");
    expect([badge("小助手"), tab()]).toEqual(["1", "2"]);
  });
});

describe("不显示该聊天", () => {
  it("the row goes, with its number, until something is said there: then it is back with all that is unread", async () => {
    const { api, transport } = await world({ [D2]: { unread: 2, readSeq: 1 } });
    expect([badge("阿波"), tab()]).toEqual(["2", "2"]);
    await choose("阿波", "不显示该聊天");
    expect(api.setHidden).toHaveBeenCalledWith(D2, 3);
    expect(rowNames()).toEqual(["周末小组", "小安"]);
    expect(tab()).toBeNull();
    expect(toastText()).toBe("已从列表移除，有新消息时会再出现撤销");
    // (The focus is not lost with the row.)
    expect(document.activeElement).toBe(row("周末小组"));

    // A notice says nothing new; a message does.
    await push(transport, { type: "message", message: notice(D2, 4, "对方已解除好友关系", { event: "friendship_ended", actorId: BO, principalId: ME_ID }) });
    expect(rowNames()).toEqual(["周末小组", "小安"]);
    await push(transport, { type: "message", message: wire(D2, 5, BO, "在吗", { createdAt: at(50) }) });
    expect(rowNames()).toEqual(["阿波", "周末小组", "小安"]);
    expect([badge("阿波"), tab()]).toEqual(["3", "3"]);
  });

  it("my own words bring it back too; one that did not go out does not keep it on the list", async () => {
    const { layer, transport, api } = await world();
    await choose("小安", "不显示该聊天");
    expect(rowNames()).toEqual(["阿波", "周末小组"]);
    await push(transport, { type: "message", message: wire(D1, 2, ME_ID, "我来说一句", { createdAt: at(50) }) });
    expect(rowNames()).toEqual(["小安", "阿波", "周末小组"]);

    api.sendMessage.mockImplementation(async () => Promise.reject(apiError(422, "validation_failed")));
    await act(async () => void layer.actions.sendText(D1, "发不出去"));
    await flush();
    expect(row("小安").textContent).toContain("发不出去");
    await choose("小安", "不显示该聊天");
    expect(api.setHidden).toHaveBeenLastCalledWith(D1, 2);
    expect(rowNames()).toEqual(["阿波", "周末小组"]);
  });

  it("撤销 puts it back; where that could not be saved it says so", async () => {
    const { api } = await world();
    await choose("小安", "不显示该聊天");
    await click(button("撤销"));
    expect(api.setHidden).toHaveBeenLastCalledWith(D1, null);
    expect(rowNames()).toEqual(["阿波", "周末小组", "小安"]);

    await choose("小安", "不显示该聊天");
    api.setHidden.mockImplementationOnce(async () => Promise.reject(apiError(0, "network_error")));
    await click(button("撤销"));
    expect(toastText()).toBe("没能放回列表，请重试。");
    expect(rowNames()).toEqual(["阿波", "周末小组"]);
  });

  it("the list's search still finds it, and opened from there it is the chat it was; the filters do not show it", async () => {
    const { api } = await world({ [D1]: { unread: 1, readSeq: 0, hiddenSeq: 1, pinned: true, muted: true, unreadMentions: 1 } });
    expect(rowNames()).toEqual(["阿波", "周末小组"]);
    expect(tab()).toBeNull();
    await filter("未读");
    expect(screen.getByText("没有符合条件的会话")).toBeTruthy();
    await filter("全部");
    await search("小安");
    expect(rowNames()).toEqual(["小安"]);
    expect(dot("小安")).toBe(true);
    await click(row("小安"));
    await elapse(600);
    expect(api.markRead).toHaveBeenCalledWith(D1, 1);
    expect(api.setHidden).not.toHaveBeenCalled();
    await search("");
    expect(rowNames()).toEqual(["阿波", "周末小组"]);
  });

  it("the chat that is open beside the list is closed with it; on a phone the list stays where it is", async () => {
    await world();
    await click(row("小安"));
    await choose("小安", "不显示该聊天");
    expect(chatOpen()).toBe(false);
    cleanup();

    phone();
    await world();
    await choose("小安", "不显示该聊天");
    expect(rowNames()).toEqual(["阿波", "周末小组"]);
    expect(toastText()).toBe("已从列表移除，有新消息时会再出现撤销");
  });

  it("with every chat off it the list says where they are", async () => {
    await world({ [D1]: { hiddenSeq: 1 }, [G1]: { hiddenSeq: 2 }, [D2]: { hiddenSeq: 3 } });
    expect(rowNames()).toEqual([]);
    expect(document.querySelector(".rows-empty").textContent).toBe("会话都已从列表移除，有新消息时会再出现");
  });
});

describe("the number, by the service's rule (service/src/sync/unread.ts)", () => {
  const total = (...convs) => unreadTotal({ order: convs.map((_, i) => i), convs, agents: {} });
  it("a mark is one unread message where there is none, and a chat off the list adds nothing", () => {
    expect(total({ type: "human", unread: 0, marked: true }, { type: "human", unread: 3, marked: true })).toBe(4);
    expect(total({ type: "human", unread: 0, marked: true, muted: true, unreadMentions: 0 }, { type: "human", unread: 3, marked: true, muted: true, unreadMentions: 2 })).toBe(2);
    expect(total({ type: "group", myRole: "observer", unread: 0, marked: true }, { type: "social", myRole: "observer", unread: 5, muted: true, unreadMentions: 2, marked: true })).toBe(1);
    expect(total({ type: "human", unread: 4, marked: true, offList: true }, { type: "human", unread: 2 })).toBe(2);
  });
});
