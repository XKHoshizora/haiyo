// @vitest-environment jsdom
// 好友申请附一句话 (docs/design/2027-01-02-friend-request-note-and-qr-card.md, 一): wherever a friend request can be sent, the field for one sentence
// over its button (pages/AskFriend.jsx), and where both of us read it: the second line of the request in the list, and the card.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { ANN, BO, D1, G1, PRINCIPALS, direct, emptySocial, group, syncOf, wire } from "./fixtures.js";
import { CY, DORA, EVE, NOW, PEOPLE, button, click, dialog, faceOf, flush, goContacts, inMain, installBrowser, openApp, push, request, toastText } from "./harness.jsx";

beforeEach(installBrowser);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const WORDS = "我是上次活动认识的小陈";
const PAST = { expiresAt: new Date(NOW - 3_600_000).toISOString() };
const baseSync = () => syncOf([direct(D1, ANN, { lastSeq: 1, readSeq: 1 })], [wire(D1, 1, ANN, "早")]);
const exFriend = () => syncOf([direct(D1, ANN, { lastSeq: 1, readSeq: 1, canSend: { ok: false, reason: "not_friends" } })], [wire(D1, 1, ANN, "早")]);
const socialWith = (over = {}) => ({ ...emptySocial(), friends: [PEOPLE[ANN]], ...over });
const sent = () => vi.fn(async () => ({ id: "r1" }));

const LABEL = "附一句话（选填）";
const inDialog = () => within([...document.querySelectorAll('[role="dialog"]')].at(-1));
const write = (within_, value) => fireEvent.change(within_.getByLabelText(LABEL), { target: { value } });
const openRow = async (name) => click(screen.getByText(name, { selector: ".list-col .row-name" }));
const row = (name) => screen.getByText(name, { selector: ".list-col .row-name" }).closest("button");

/** The four places: each opens one with a person who can be asked, and gives where it is and the name of its button. */
const PLACES = {
  "查找结果（按账号名）": async (sendFriendRequest) => {
    await openApp({ sync: baseSync, social: socialWith(), api: { sendFriendRequest } });
    await goContacts();
    await click(button("添加好友"));
    fireEvent.change(screen.getByLabelText("对方的账号名"), { target: { value: "dora" } });
    await click(button("查找"));
    return { at: inDialog, press: "发送好友申请", handle: "dora", home: () => within(dialog()).getByRole("list", { name: "查找结果" }) };
  },
  "查找结果（按昵称或账号名）": async (sendFriendRequest) => {
    const searchPrincipals = vi.fn(async (q, { exact } = {}) => (exact ? { circle: [], exact: { person: { ...PEOPLE[DORA], avatarVersion: 0 }, agents: [] } } : { circle: [] }));
    await openApp({ sync: () => ({ ...baseSync(), social: { enabled: true } }), social: socialWith(), api: { sendFriendRequest, searchPrincipals }, handlers: { agentContacts: () => ({ mine: [], waiting: [] }) } });
    await goContacts();
    await click(button("添加好友"));
    fireEvent.change(screen.getByLabelText("昵称或账号名"), { target: { value: "dora" } });
    await click(button("查找"));
    return { at: inDialog, press: "发送好友申请", handle: "dora", home: () => within(dialog()).getByRole("list", { name: "查找结果" }) };
  },
  个人资料: async (sendFriendRequest) => {
    await openApp({ sync: () => syncOf([group(G1)], [], PRINCIPALS), social: socialWith(), api: { sendFriendRequest } });
    await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    await click(button("群资料"));
    await click(within(faceOf("阿波")).getByRole("button"));
    return { at: inDialog, press: "发送好友申请", handle: "bo", home: () => dialog().querySelector(".person-sheet .member-rows > li") };
  },
  通讯录名片: async (sendFriendRequest) => {
    await openApp({ sync: exFriend, social: emptySocial(), api: { sendFriendRequest } });
    await openRow("小安");
    fireEvent.click(button("会话资料"));
    await flush();
    await click(within(document.querySelector(".side-col")).getByRole("button", { name: "查看联系人卡片" }));
    return { at: inMain, press: "添加好友", handle: "ann", home: () => document.querySelector(".main-col .contact-main") };
  },
};

describe.each(Object.entries(PLACES))("%s", (_name, open) => {
  it("one sentence may go with the request: written over the button, sent by it or by Enter, without the white space around it", async () => {
    const send = sent();
    const { at, press, handle, home } = await open(send);
    const field = at().getByLabelText(LABEL);
    expect(field.value).toBe("");
    const go = at().getByRole("button", { name: press });
    expect(field.compareDocumentPosition(go) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect([home().contains(field), home().contains(go)]).toEqual([true, true]);
    write(at(), `  ${WORDS} `);
    fireEvent.submit(field.closest("form"));
    await flush();
    expect(send.mock.calls).toEqual([[handle, WORDS]]);
    expect(toastText()).toBe("好友申请已发送");
    // (Until the list of requests has it: neither asked twice, nor written for.)
    expect(at().queryByLabelText(LABEL)).toBeNull();
    expect(at().getByRole("button", { name: press }).disabled).toBe(true);
  });

  it("left empty, the request goes alone, as ever", async () => {
    const send = sent();
    const { at, press, handle } = await open(send);
    write(at(), "   ");
    await click(at().getByRole("button", { name: press }));
    expect(send.mock.calls).toEqual([[handle]]);
  });

  it("more than 50 characters are said at the field and nothing is sent, until it is shorter", async () => {
    const send = sent();
    const { at, press, handle } = await open(send);
    write(at(), "😀".repeat(51));
    await click(at().getByRole("button", { name: press }));
    expect(at().getByRole("alert").textContent).toBe("这句话最多 50 个字");
    expect(at().getByLabelText(LABEL).getAttribute("aria-invalid")).toBe("true");
    expect(send).not.toHaveBeenCalled();
    write(at(), "😀".repeat(50));
    expect(at().queryByRole("alert")).toBeNull();
    await click(at().getByRole("button", { name: press }));
    expect(send.mock.calls).toEqual([[handle, "😀".repeat(50)]]);
  });
});

describe("where nothing can be sent there is no field", () => {
  it("a request on its way, one from them, somebody I blocked, and myself: the button alone, off, with the reason", async () => {
    const social = socialWith({ outgoing: [request("r1", PEOPLE[DORA], { note: WORDS })], incoming: [request("r2", PEOPLE[CY])], blocked: [PEOPLE[EVE]] });
    const me = { id: PRINCIPALS[0].id, handle: "me_one", displayName: "Mei" };
    await openApp({ sync: baseSync, social, api: { lookupPrincipal: vi.fn(async (handle) => Object.values(PEOPLE).find((p) => p.handle === handle) ?? me) } });
    await goContacts();
    await click(button("添加好友"));
    for (const [handle, why] of [["dora", "申请已发送，等待对方确认。"], ["chen", "对方已向你发来申请，请在通讯录里处理。"], ["eve", "你已拉黑对方，需先解除拉黑。"], ["me_one", "这是你自己的账号。"]]) {
      fireEvent.change(screen.getByLabelText("对方的账号名"), { target: { value: handle } });
      await click(button("查找"));
      expect(dialog().textContent).toContain(why);
      expect([handle, inDialog().getByRole("button", { name: "发送好友申请" }).disabled]).toEqual([handle, true]);
      expect([handle, inDialog().queryByLabelText(LABEL)]).toEqual([handle, null]);
    }
  });

  it("the card of somebody I blocked has none, and has it once the block is lifted", async () => {
    const { env, transport } = await openApp({ sync: exFriend, social: { ...emptySocial(), blocked: [PEOPLE[ANN]] } });
    await openRow("小安");
    fireEvent.click(button("会话资料"));
    await flush();
    await click(within(document.querySelector(".side-col")).getByRole("button", { name: "查看联系人卡片" }));
    expect(inMain().getByRole("button", { name: "添加好友" }).disabled).toBe(true);
    expect(inMain().queryByLabelText(LABEL)).toBeNull();
    env.social = emptySocial();
    await push(transport, { type: "social" });
    await flush();
    expect(inMain().getByRole("button", { name: "添加好友" }).disabled).toBe(false);
    expect(inMain().getByLabelText(LABEL)).toBeTruthy();
  });

  it("nor over the chat with a former friend: 重新添加 there sends the request alone, whatever I wrote with the last one", async () => {
    const send = sent();
    await openApp({ sync: exFriend, social: { ...emptySocial(), outgoing: [request("r1", PEOPLE[ANN], { ...PAST, note: WORDS })] }, api: { sendFriendRequest: send } });
    await openRow("小安");
    const notice = within(document.querySelector(".chat > .notice"));
    expect(notice.queryByRole("textbox")).toBeNull();
    await click(notice.getByRole("button", { name: "重新添加" }));
    expect(send.mock.calls).toEqual([["ann"]]);
  });
});

describe("重新添加, once a request of mine lapsed", () => {
  const lapsed = (extra) => socialWith({ outgoing: [request("r1", PEOPLE[DORA], { ...PAST, ...extra })] });

  it("the field holds what I wrote with it, to be sent again as it is or changed", async () => {
    const send = sent();
    const { env, transport } = await openApp({ sync: baseSync, social: lapsed({ note: WORDS }), api: { sendFriendRequest: send } });
    await goContacts();
    await openRow("朵拉");
    expect(inMain().getByLabelText(LABEL).value).toBe(WORDS);
    await click(inMain().getByRole("button", { name: "重新添加" }));
    expect(send.mock.calls).toEqual([["dora", WORDS]]);
    // It is refused meanwhile, or runs out again: what I wrote last is there.
    env.social = lapsed({ id: "r2", note: "还是我" });
    await push(transport, { type: "social" });
    await flush();
    await openRow("小安");
    await openRow("朵拉");
    expect(inMain().getByLabelText(LABEL).value).toBe("还是我");
    write(inMain(), "");
    expect(inMain().getByLabelText(LABEL).value).toBe("");
    await click(inMain().getByRole("button", { name: "重新添加" }));
    expect(send.mock.calls[1]).toEqual(["dora"]);
  });

  it("empty when I had written nothing; and what THEY wrote with a request of theirs that lapsed is never offered as mine", async () => {
    await openApp({ sync: baseSync, social: { ...lapsed({}), incoming: [request("r3", PEOPLE[CY], { ...PAST, note: WORDS })] } });
    await goContacts();
    await openRow("朵拉");
    expect(inMain().getByLabelText(LABEL).value).toBe("");
    await openRow("小陈");
    expect(inMain().getByRole("button", { name: "添加好友" })).toBeTruthy();
    expect(inMain().getByLabelText(LABEL).value).toBe("");
  });
});

describe("where it is read", () => {
  const LINK = "看看 https://example.com/a 和 <b>这个</b>";
  const card = () => document.querySelector(".main-col .rel-rows > li");

  it("a request sent to me: its second line in the list, and whole on the card; without one both are as before", async () => {
    await openApp({ sync: baseSync, social: socialWith({ incoming: [request("r1", PEOPLE[CY], { note: WORDS }), request("r2", PEOPLE[BO])] }) });
    await goContacts();
    expect(row("小陈").querySelector(".row-preview").textContent).toBe(WORDS);
    expect(row("小陈").querySelector(".tag").textContent).toBe("待你确认");
    expect(row("阿波").querySelector(".row-preview").textContent).toBe("申请添加你为好友 · 24 小时内有效");
    await openRow("小陈");
    expect(card().querySelector(".member-body").textContent).toMatch(/^申请添加你为好友.+ · 24 小时内有效$/);
    expect(card().querySelector(".request-note").textContent).toBe(WORDS);
    await openRow("阿波");
    expect(card().querySelector(".request-note")).toBeNull();
  });

  it("one I sent: the card says 「你写的：……」, the list what it said before", async () => {
    await openApp({ sync: baseSync, social: socialWith({ outgoing: [request("r1", PEOPLE[DORA], { note: WORDS })] }) });
    await goContacts();
    expect(row("朵拉").querySelector(".row-preview").textContent).toBe("你发起的申请 · 24 小时内有效");
    await openRow("朵拉");
    expect(card().querySelector(".request-note").textContent).toBe(`你写的：${WORDS}`);
    expect(inMain().queryByLabelText(LABEL)).toBeNull();
  });

  it("one that lapsed keeps it, both ways", async () => {
    await openApp({ sync: baseSync, social: socialWith({ incoming: [request("r1", PEOPLE[CY], { ...PAST, note: WORDS })], outgoing: [request("r2", PEOPLE[DORA], { ...PAST, note: WORDS })] }) });
    await goContacts();
    expect(row("小陈").querySelector(".row-preview").textContent).toBe(WORDS);
    await openRow("小陈");
    expect(card().querySelector(".request-note").textContent).toBe(WORDS);
    await openRow("朵拉");
    expect(card().querySelector(".request-note").textContent).toBe(`你写的：${WORDS}`);
  });

  it("is plain text: an address in it is no link, and markup is what it says", async () => {
    await openApp({ sync: baseSync, social: socialWith({ incoming: [request("r1", PEOPLE[CY], { note: LINK })] }) });
    await goContacts();
    expect(row("小陈").querySelector(".row-preview").textContent).toBe(LINK);
    await openRow("小陈");
    const note = card().querySelector(".request-note");
    expect([note.textContent, note.children.length]).toEqual([LINK, 0]);
  });

  it("a hundred requests, each with a sentence: a row each, no longer than before", async () => {
    const many = Array.from({ length: 100 }, (_, i) => request(`r${i}`, { id: `00000000-0000-4000-9000-${String(i).padStart(12, "0")}`, handle: `someone${i}`, displayName: `某人${i}` }, { note: "字".repeat(50) }));
    await openApp({ sync: baseSync, social: socialWith({ incoming: many }) });
    await goContacts();
    await click(button("查看全部 100 条申请"));
    const lines = [...document.querySelectorAll(".list-col .row-sub > .row-preview")].filter((el) => el.textContent === "字".repeat(50));
    expect(lines).toHaveLength(100);
  });
});
