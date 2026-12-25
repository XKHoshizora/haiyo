// @vitest-environment jsdom
// A notice says the same in the chat and in the chat list's row, with the names I am shown now (state/notices.js `noticeWords`; the
// notices named by ids alone: data/viewmodel.js `noticeText`) — never the service's stored sentence, which has the names of its moment.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen } from "@testing-library/react";
import { A1, AG1, ANN, G1, ME_ID, agentConv, agentOf, agentPrincipal, group, notice, principal, syncOf, wire } from "./fixtures.js";
import { click, goChats, installBrowser, openApp } from "./harness.jsx";
import { E1, SA, baseApi } from "./person-errand.js";
import { noticeText } from "../src/data/viewmodel.js";

beforeEach(installBrowser);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const PEOPLE = [principal(ME_ID, "me_one", "Mei"), { ...principal(ANN, "ann", "阿哲"), remark: "哲" }, agentPrincipal(AG1)];
const li = (seq) => document.querySelector(`ol.messages li[data-msg="m${seq}"]`);
const rowText = () => document.querySelector(".list-col .row-preview").textContent;

/** My own chat with my Agent, open, where `messages` are held; `rowText` is its row's line. */
async function openOwn(messages) {
  const record = agentOf(AG1, { model: { source: "site", id: "free-1" } });
  const lastSeq = messages.at(-1).seq;
  await openApp({
    sync: () => ({ ...syncOf([agentConv(A1, AG1, { lastSeq, readSeq: lastSeq })], messages, PEOPLE), social: { enabled: true } }),
    api: baseApi(),
    handlers: { agents: () => ({ agents: [record] }), agent: () => record, run: () => ({ run: null }) },
  });
  await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
}

const target = { kind: "person", id: ANN, name: "阿哲", handle: "ann" };
const ask = wire(A1, 1, ME_ID, "帮我问问阿哲周末去不去爬山");
const card = (seq, fields = {}) =>
  notice(A1, seq, "托办：小助手去找阿哲", {
    event: "errand", actorId: AG1, errandId: E1,
    card: { state: "ended", reason: "declined", target, targetName: "阿哲", targetKind: "person", opening: "阿哲你好", holdUntil: null, notes: [], conversationId: SA, first: false, version: 3, close: "declined_by_person", ...fields },
  });
const line = (seq, code, stored, fields = {}) => notice(A1, seq, stored, { event: "errand_line", actorId: AG1, errandId: E1, code, n: 0, card: { code, conversationId: SA, ...fields } });

describe("an errand's notices, in the chat and in its row", () => {
  it("a friend with a 备注名 who did not answer: 「哲没有回答。」 in both, from the errand's card", async () => {
    await openOwn([ask, card(2), wire(A1, 3, ME_ID, "晚上吃什么"), line(4, "declined_by_person", "阿哲没有回答。")]);
    expect(li(4).textContent).toBe("哲没有回答。");
    expect(rowText()).toBe("哲没有回答。");
  });

  it("the same where the card is not held (a chat far down the list): the line itself says whom it is about", async () => {
    await openOwn([ask, line(2, "declined_by_person", "阿哲没有回答。", { target, targetName: "阿哲", targetKind: "person" })]);
    expect(li(2).textContent).toBe("哲没有回答。");
    expect(rowText()).toBe("哲没有回答。");
  });

  it("a card that waits for me is the row in the names of the card", async () => {
    await openOwn([ask, card(2, { state: "holding", holdUntil: new Date(Date.now() + 10_000).toISOString(), close: null })]);
    expect(li(2).querySelector(".errand-who").textContent).toContain("发给哲");
    expect(rowText()).toBe("托办：小助手去找哲");
  });

  it("another's Agent came to mine: the row names mine as it is called now, as the card does", async () => {
    await openOwn([ask, notice(A1, 2, "阿波的小米替阿波来找旧名字谈一件事", { event: "errand_received", actorId: AG1, errandId: E1, card: { askedBy: { owner: "阿波", agent: "小米" }, conversationId: SA, state: "open", cause: null, endedBy: null, version: 1 } })]);
    expect(li(2).querySelector(".errand-received-text").textContent).toContain("阿波的小米替阿波来找小助手谈一件事");
    expect(rowText()).toBe("阿波的小米替阿波来找小助手谈一件事");
  });

  it("mine wants to ask me first: named as it is called now, in both", async () => {
    await openOwn([ask, line(2, "asks_you", "旧名字说要先问问你。")]);
    expect(li(2).textContent).toContain("小助手说要先问问你。");
    expect(rowText()).toBe("小助手说要先问问你。");
  });
});

it("what my Agent remembered is the row in the chip's own sentence, where nothing was said yet", async () => {
  await openOwn([notice(A1, 1, "记忆已更新", { event: "memory_changed", actorId: AG1, changeId: "c1", lines: ["记住了：不吃辣"], vaultLines: [false], pending: false, status: "applied" })]);
  const chip = li(1).querySelector(".memory-chip").textContent;
  expect(chip).toContain("小助手");
  expect(rowText()).toBe(chip);
});

it("a group's line, and what is said of my Agent among its friends, names everybody as I am shown them now", async () => {
  const names = { [ME_ID]: "你", [AG1]: "旅伴" };
  const say = (system, where) => noticeText({ agentId: AG1, actorId: AG1, ...system }, "旧名字……", (id) => names[id] ?? null, where);
  const own = { agentId: AG1, groups: true };
  expect(say({ event: "agent_group_fused" }, { group: true })).toBe("旅伴和群里的伙伴已经聊了很久，先停在这里。哪位主人说一句，大家就能接着聊。");
  expect(say({ event: "friend_idle" }, { group: true })).toBe("旅伴暂时没法接着聊。");
  expect(say({ event: "friend_paused", actorId: ME_ID }, { group: true })).toBe("你让旅伴先停下了");
  expect(say({ event: "friend_resumed", actorId: ME_ID }, { group: true })).toBe("你让旅伴继续聊了");
  expect(say({ event: "friend_share_reached" }, own)).toBe("今天旅伴和好友聊天的额度已经用完，明天恢复。");
  expect(say({ event: "group_line_withheld" }, own)).toBe("旅伴想在群里说的话里碰到了你没公开的事，这句没有发出去。");
  expect(say({ event: "group_line_withheld", unchecked: true }, own)).toBe("旅伴想在群里说句话，但现在没法检查里面有没有你没公开的事，这句没有发出去。");

  // (In a group's chat and its row: one text, a member by my 备注名.)
  await openApp({ sync: () => syncOf([group(G1, { title: "周末小组", lastSeq: 1, readSeq: 1 })], [notice(G1, 1, "阿哲加入了群聊", { event: "member_joined", actorId: ANN, principalId: ANN })], PEOPLE), api: baseApi() });
  await goChats();
  await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
  expect(li(1).textContent).toBe("哲加入了群聊");
  expect(rowText()).toBe("哲加入了群聊");
});
