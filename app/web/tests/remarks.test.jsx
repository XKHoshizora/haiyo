// @vitest-environment jsdom
// 备注名 (docs/design/2026-12-09-remark-names.md): my own private name for someone else, named to me alone by the service (`remark` beside
// their own `displayName`). The web shows it through ONE helper (data/remarks.js `shownName`, and an entry's `name` made with it) wherever a
// name is drawn — the chat list, a chat's title, a group message's sender, the contacts, a group's members, the @ list, the local searches
// (which find either name) — and keeps their own name where it must: the card's 「昵称：…」 and the text of a mention I pick (what everyone
// else reads). The card has the row 「备注名」 and its one-field editor.
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { remarkName } from "../src/auth/validation.js";
import { applyRemark, applySocial, applySync, initial } from "../src/data/model.js";
import { realNameLine, shownName } from "../src/data/remarks.js";
import { toView } from "../src/data/viewmodel.js";
import { matchesPerson } from "../src/state/social.js";
import { copiedText, plainText } from "../src/pages/messageActions.js";
import { HOLD_MS } from "../src/ui/BubbleMenu.jsx";
import { parseCss, read, rulesFor } from "./css-rules.js";
import { ANN, BO, D1, G1, ME_ID, PRINCIPALS, direct, emptySocial, group, principal, syncOf, wire } from "./fixtures.js";
import { PEOPLE, button, click, dialog, flush, goChats, goContacts, inMain, installBrowser, openApp, push, rowNames, toastText } from "./harness.jsx";

beforeEach(installBrowser);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** What the service keeps of a 备注名 sent to it (trimmed; nothing left removes it), as `PUT /api/principals/:id/remark` answers. */
const remarkRoute = () => vi.fn(async (id, remark) => ({ id, remark: remark.trim() === "" ? null : remark.trim() }));
/** 小安 as the service names her to me once I gave her 备注名 `remark`. */
const annAs = (remark) => [principal(ME_ID, "me_one", "Mei"), { ...principal(ANN, "ann", "小安"), remark }, principal(BO, "bo", "阿波")];
const OTHERS_AGENT = "00000000-0000-4000-8000-0000000000b4";

describe("the one helper", () => {
  it("shownName: my 备注名 when I gave one, else their own name (an entry's name when it has none); remarkName: what the service takes", () => {
    expect(shownName({ displayName: "小安", remark: "阿安" })).toBe("阿安");
    expect(shownName({ displayName: "小安" })).toBe("小安");
    expect(shownName({ displayName: "小安", remark: "" })).toBe("小安");
    // Me (the page names me 你; my own name is my displayName).
    expect(shownName({ name: "你", displayName: "Mei" })).toBe("Mei");
    expect(shownName({ name: "小助手" })).toBe("小助手");
    expect(shownName(null)).toBe("");
    expect(realNameLine("小安")).toBe("昵称：小安");
    // Empty (or white space alone) is fine: it removes it.
    expect(["", "   ", "阿安", "x".repeat(30)].map(remarkName)).toEqual(["", "", "", ""]);
    expect(remarkName("x".repeat(31))).toBe("备注名最多 30 个字");
    expect(remarkName("a\nb")).toBe("备注名只能是一行");
    expect(remarkName("\u2800")).toBe("备注名需要包含看得见的文字");
  });

  it("an entry's name is my 备注名 and its displayName their own, for a person and for someone else's Agent; applyRemark sets it wherever they are held, and takes it away", () => {
    const agent = { id: OTHERS_AGENT, handle: "bo.cook", displayName: "厨师", kind: "agent", avatarVersion: 0, ownerId: BO, remark: "做饭的" };
    let model = applySync(initial(), syncOf([direct(D1, ANN)], [], [...PRINCIPALS, agent]));
    model = applySocial(model, { ...emptySocial(), friends: [PEOPLE[ANN]], incoming: [{ id: "r1", principal: PEOPLE[BO], createdAt: "", expiresAt: "" }] });
    let view = toView(model);
    expect(view.people[ANN]).toMatchObject({ name: "小安", displayName: "小安" });
    expect(view.people[ANN].remark).toBeUndefined();
    expect(view.agents[OTHERS_AGENT]).toMatchObject({ name: "做饭的", displayName: "厨师", remark: "做饭的", mine: false });

    model = applyRemark(model, ANN, "阿安");
    expect(model.principals[ANN].remark).toBe("阿安");
    expect(model.social.friends[0].remark).toBe("阿安");
    view = toView(model);
    expect(view.people[ANN]).toMatchObject({ name: "阿安", displayName: "小安", remark: "阿安" });
    expect(matchesPerson(view.people[ANN], "阿安") && matchesPerson(view.people[ANN], "小安") && matchesPerson(view.people[ANN], "@ann")).toBe(true);
    // Signs that are no letters or digits (emoji) do not count, in the name or in what is typed.
    const flower = { ...view.people[ANN], name: "小🌸林✨" };
    expect(["小林", "小林✨", "小🌸林", "林"].map((q) => matchesPerson(flower, q))).toEqual([true, true, true, true]);
    expect(["小李", "🎉", "小 林"].map((q) => matchesPerson(flower, q))).toEqual([false, false, false]);
    // Someone held only by a request of the contacts.
    model = applyRemark(model, BO, "老波");
    expect(model.social.incoming[0].principal.remark).toBe("老波");
    // The same again: nothing changes. Someone held nowhere: remembered, for a page that shows an answer from before.
    expect(applyRemark(model, ANN, "阿安")).toBe(model);
    const nowhere = "00000000-0000-4000-8000-0000000000ff";
    expect(applyRemark(model, nowhere, "谁")).toEqual({ ...model, remarks: { ...model.remarks, [nowhere]: "谁" } });
    model = applyRemark(model, ANN, null);
    // An Agent I only asked for is held by its row of the contacts list alone: my name for it changes there too.
    const asked = { ...model, agentContacts: { mine: [{ agentId: "00000000-0000-4000-8000-0000000000fe", agent: { handle: "x.y", displayName: "旅伴", ownerName: "阿波" } }], waiting: [] } };
    const named = applyRemark(asked, "00000000-0000-4000-8000-0000000000fe", "小旅");
    expect(named.agentContacts.mine[0].agent.remark).toBe("小旅");
    expect("remark" in applyRemark(named, "00000000-0000-4000-8000-0000000000fe", null).agentContacts.mine[0].agent).toBe(false);
    expect("remark" in model.principals[ANN]).toBe(false);
    expect("remark" in model.social.friends[0]).toBe(false);
    expect(toView(model).people[ANN]).toMatchObject({ name: "小安", displayName: "小安" });
  });
});

describe("the card", () => {
  it("the row 「备注名」 says 未设置, opens a one-field editor (at most 30 characters); saved, the card shows it large with 「昵称：…」 under it and the list follows; cleared, their own name again", async () => {
    const setRemark = remarkRoute();
    await openApp({ sync: () => syncOf([direct(D1, ANN, { lastSeq: 1, readSeq: 1 })], [wire(D1, 1, ANN, "早")]), social: { ...emptySocial(), friends: [PEOPLE[ANN]] }, api: { setRemark } });
    await goContacts();
    await click(screen.getByText("小安", { selector: ".list-col .row-name" }));
    const row = () => inMain().getByRole("button", { name: /^备注名/ });
    const title = () => inMain().getByRole("heading", { level: 2 }).textContent.trim();
    expect(row().textContent).toBe("备注名未设置");
    expect(inMain().queryByText(/^昵称：/)).toBeNull();

    // 取消 changes nothing.
    await click(row());
    expect(within(dialog()).getByLabelText("备注名").value).toBe("");
    await click(within(dialog()).getByRole("button", { name: "取消" }));
    expect(dialog()).toBeNull();
    expect(setRemark).not.toHaveBeenCalled();

    // Too long: said under the field, nothing sent.
    await click(row());
    fireEvent.change(within(dialog()).getByLabelText("备注名"), { target: { value: "长".repeat(31) } });
    await click(within(dialog()).getByRole("button", { name: "保存" }));
    expect(within(dialog()).getByText("备注名最多 30 个字")).toBeTruthy();
    expect(setRemark).not.toHaveBeenCalled();

    fireEvent.change(within(dialog()).getByLabelText("备注名"), { target: { value: "  阿安  " } });
    await click(within(dialog()).getByRole("button", { name: "保存" }));
    expect(setRemark).toHaveBeenCalledWith(ANN, "阿安");
    expect(dialog()).toBeNull();
    expect(toastText()).toBe("备注名已保存");
    expect(title()).toBe("阿安");
    expect(inMain().getByText("昵称：小安")).toBeTruthy();
    expect(row().textContent).toBe("备注名阿安");
    expect(rowNames()).toEqual(["阿安"]);

    // Cleared: an empty box removes it.
    await click(row());
    expect(within(dialog()).getByLabelText("备注名").value).toBe("阿安");
    fireEvent.change(within(dialog()).getByLabelText("备注名"), { target: { value: "" } });
    await click(within(dialog()).getByRole("button", { name: "保存" }));
    expect(setRemark).toHaveBeenLastCalledWith(ANN, "");
    expect(toastText()).toBe("备注名已清除");
    expect(title()).toBe("小安");
    expect(inMain().queryByText(/^昵称：/)).toBeNull();
    expect(row().textContent).toBe("备注名未设置");
  });

  it("the details panel of a direct chat: the title is my 备注名, their own name under it, and the same row; a refusal is said and nothing changes", async () => {
    const setRemark = vi.fn(async () => Promise.reject(Object.assign(new Error("not_found"), { status: 404, code: "not_found" })));
    await openApp({ sync: () => syncOf([direct(D1, ANN, { lastSeq: 1, readSeq: 1 })], [wire(D1, 1, ANN, "早")], annAs("阿安")), api: { setRemark } });
    await click(screen.getByText("阿安", { selector: ".list-col .row-name" }));
    await click(button("会话资料"));
    const side = within(document.querySelector(".side-col"));
    expect(side.getByText("阿安", { selector: ".side-hero strong" })).toBeTruthy();
    expect(side.getByText("昵称：小安")).toBeTruthy();
    expect(side.getByRole("button", { name: /^备注名/ }).textContent).toBe("备注名阿安");
    await click(side.getByRole("button", { name: /^备注名/ }));
    fireEvent.change(within(dialog()).getByLabelText("备注名"), { target: { value: "安" } });
    await click(within(dialog()).getByRole("button", { name: "保存" }));
    expect(toastText()).toBe("现在找不到对方，备注名没有保存。");
    expect(dialog()).not.toBeNull();
    expect(side.getByText("阿安", { selector: ".side-hero strong" })).toBeTruthy();
  });

  it("someone else's Agent found by the search (a card this page holds nothing else of): the answer's 备注名 large with its own name under it, and what I save there shows at once", async () => {
    const AGB = "00000000-0000-4000-8000-0000000000b2";
    const found = { id: AGB, handle: "bobby.helper", displayName: "小帮手", avatarVersion: 0, kind: "agent", ownerId: BO, ownerName: "阿波", intro: "", field: "", remark: "老帮手" };
    const setRemark = remarkRoute();
    const searchPrincipals = vi.fn(async (q, options = {}) => (options.exact ? { circle: [], exact: { agent: found } } : { circle: [] }));
    await openApp({ sync: () => ({ ...syncOf([], [], PRINCIPALS), social: { enabled: true } }), api: { searchPrincipals, setRemark }, handlers: { agentContacts: () => ({ mine: [], waiting: [] }) } });
    await goContacts();
    await click(button("添加好友"));
    fireEvent.change(screen.getByLabelText("昵称或账号名"), { target: { value: "bobby.helper" } });
    await click(button("查找"));
    const card = () => within(screen.getByLabelText("查找结果"));
    const top = () => within([...document.querySelectorAll('[role="dialog"]')].at(-1));
    expect(card().getByText("老帮手", { selector: "strong" })).toBeTruthy();
    expect(card().getByText("昵称：小帮手")).toBeTruthy();
    expect(card().getByRole("button", { name: "添加老帮手" })).toBeTruthy();
    expect(card().getByRole("button", { name: /^备注名/ }).textContent).toBe("备注名老帮手");
    await click(card().getByRole("button", { name: /^备注名/ }));
    fireEvent.change(top().getByLabelText("备注名"), { target: { value: "" } });
    await click(top().getByRole("button", { name: "保存" }));
    expect(setRemark).toHaveBeenCalledWith(AGB, "");
    expect(card().getByText("小帮手", { selector: "strong" })).toBeTruthy();
    expect(card().queryByText(/^昵称：/)).toBeNull();
    expect(card().getByRole("button", { name: /^备注名/ }).textContent).toBe("备注名未设置");
  });

  it("a stranger found by the exact search, and an Agent of theirs: what I save on the profile and the card stays in the results and is there when they are opened again; so is a change on another device", async () => {
    const [ZED, AGZ] = ["00000000-0000-4000-8000-0000000000e1", "00000000-0000-4000-8000-0000000000e2"];
    const person = { id: ZED, handle: "zed", displayName: "阿泽", avatarVersion: 0 };
    const helper = { id: AGZ, handle: "zed.helper", displayName: "泽助手", avatarVersion: 0, kind: "agent", ownerId: ZED, ownerName: "阿泽", intro: "", field: "" };
    const searchPrincipals = vi.fn(async (q, options = {}) => (options.exact ? { circle: [], exact: { person, agents: [helper] } } : { circle: [] }));
    const { transport } = await openApp({ sync: () => ({ ...syncOf([], [], PRINCIPALS), social: { enabled: true } }), api: { searchPrincipals, setRemark: remarkRoute() }, handlers: { agentContacts: () => ({ mine: [], waiting: [] }) } });
    await goContacts();
    await click(button("添加好友"));
    fireEvent.change(screen.getByLabelText("昵称或账号名"), { target: { value: "zed" } });
    await click(button("查找"));
    const top = () => within([...document.querySelectorAll('[role="dialog"]')].at(-1));
    const found = () => within(screen.getByRole("list", { name: "查找结果" })).getByRole("button", { name: /zed/ });
    const name = async (value) => {
      await click(top().getByRole("button", { name: /^备注名/ }));
      fireEvent.change(top().getByLabelText("备注名"), { target: { value } });
      await click(top().getByRole("button", { name: "保存" }));
    };
    await click(found());
    await name("泽哥");
    expect(top().getByRole("heading", { level: 2 }).textContent).toBe("泽哥");
    await click(top().getAllByRole("button", { name: "关闭" }).at(-1));
    expect(found().textContent).toContain("泽哥");
    expect(found().textContent).not.toContain("阿泽");
    await click(found());
    expect(top().getByRole("button", { name: /^备注名/ }).textContent).toBe("备注名泽哥");
    expect(top().getByText("昵称：阿泽")).toBeTruthy();

    // (The Agent of a person's list: the same row, and its owner by my 备注名 too.)
    const theirs = () => within(top().getByRole("list", { name: "泽哥的 Agent" })).getByRole("button");
    expect(theirs().textContent).toContain("主人：泽哥");
    await click(theirs());
    await name("小泽");
    await click(top().getAllByRole("button", { name: "关闭" }).at(-1));
    expect(theirs().textContent).toContain("小泽");

    await push(transport, { type: "remark", id: ZED, remark: null });
    expect(top().getByRole("button", { name: /^备注名/ }).textContent).toBe("备注名未设置");
  });

  it("never for me nor one of my own Agents", async () => {
    const mine = { id: "00000000-0000-4000-8000-0000000000b1", handle: "me_one.helper", displayName: "小助手", kind: "agent", avatarVersion: 0, ownerId: ME_ID };
    const conv = group(G1, { lastSeq: 0, readSeq: 0, members: [...group(G1).members, { id: mine.id, role: "speaker", isCreator: false }] });
    await openApp({ sync: () => syncOf([conv], [], [...PRINCIPALS, mine]) });
    await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    await click(button("群资料"));
    expect(document.querySelector(".side-col").textContent).not.toMatch(/备注名/);
  });
});

describe("an Agent's card in a sheet of its own", () => {
  it("someone else's Agent the page holds nothing of, opened from a friend's card: what I save there is the sheet's title at once, as on the card", async () => {
    const AGF = "00000000-0000-4000-8000-0000000000b3";
    const helper = { id: AGF, handle: "ann.helper", displayName: "安安", avatarVersion: 0, kind: "agent", ownerId: ANN, ownerName: "小安", intro: "", field: "" };
    const searchPrincipals = vi.fn(async () => ({ circle: [], exact: { person: { id: ANN, handle: "ann", displayName: "小安", avatarVersion: 0 }, agents: [helper] } }));
    const setRemark = remarkRoute();
    await openApp({
      sync: () => ({ ...syncOf([], [], PRINCIPALS), social: { enabled: true } }),
      social: { ...emptySocial(), friends: [PEOPLE[ANN]] },
      api: { searchPrincipals, setRemark },
      handlers: { agentContacts: () => ({ mine: [], waiting: [] }) },
    });
    await goContacts();
    await click(screen.getByText("小安", { selector: ".list-col .row-name" }));
    await click(within(inMain().getByRole("list", { name: "小安的 Agent" })).getByRole("button", { name: /安安/ }));
    const sheet = () => within([...document.querySelectorAll('[role="dialog"]')].at(-1));
    expect(sheet().getByRole("heading").textContent).toBe("安安");
    await click(sheet().getByRole("button", { name: /^备注名/ }));
    fireEvent.change(sheet().getByLabelText("备注名"), { target: { value: "小安的助手" } });
    await click(sheet().getByRole("button", { name: "保存" }));
    expect(setRemark).toHaveBeenCalledWith(AGF, "小安的助手");
    expect(sheet().getByRole("heading").textContent).toBe("小安的助手");
    expect(sheet().getByText("小安的助手", { selector: "strong" })).toBeTruthy();
    expect(sheet().getByText("昵称：安安")).toBeTruthy();
  });
});

describe("wherever a name is drawn", () => {
  const groupSync = (remark) => () =>
    syncOf(
      [direct(D1, ANN, { lastSeq: 1, readSeq: 1 }), group(G1, { lastSeq: 2, readSeq: 2 })],
      [wire(D1, 1, ANN, "早"), wire(G1, 1, BO, "@小安 你看", { mentions: [{ id: ANN, start: 0, length: 3 }] }), wire(G1, 2, ANN, "大家好")],
      annAs(remark),
    );

  it("the chat list (its title and a group's last line) and its search by either name; a group message's sender, a mention of her and the members", async () => {
    await openApp({ sync: groupSync("阿安") });
    expect(rowNames().sort()).toEqual(["周末小组", "阿安"].sort());
    const preview = (name) => screen.getByText(name, { selector: ".list-col .row-name" }).closest("button").querySelector(".row-preview").textContent;
    expect(preview("周末小组")).toBe("阿安：大家好");
    const box = screen.getByLabelText("搜索联系人、群聊、聊天记录");
    fireEvent.change(box, { target: { value: "小安" } });
    expect(rowNames()).toContain("阿安");
    fireEvent.change(box, { target: { value: "阿安" } });
    expect(rowNames()).toContain("阿安");
    fireEvent.change(box, { target: { value: "" } });

    await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    const sender = (seq) => document.querySelector(`li[data-msg="m${seq}"] .msg-meta strong`).textContent;
    expect(sender(2)).toBe("阿安");
    expect(sender(1)).toBe("阿波");
    // The stored text says her own name (what everyone else reads); my copy draws it as mine for her.
    const tag = document.querySelector('li[data-msg="m1"] .mention');
    expect(tag.querySelector('[aria-hidden="true"]').textContent).toBe("@阿安");
    expect(tag.querySelector(".sr-only").textContent).toBe("提到 阿安");
    await click(button("群资料"));
    expect(within(document.querySelector(".side-col")).getAllByText("阿安").length).toBeGreaterThan(0);
  });

  it("the contacts and their search by either name", async () => {
    await openApp({ sync: groupSync("阿安"), social: { ...emptySocial(), friends: [{ ...PEOPLE[ANN], remark: "阿安" }, PEOPLE[BO]] } });
    await goContacts();
    expect(rowNames()).toEqual(expect.arrayContaining(["阿安", "阿波"]));
    const box = screen.getByLabelText("搜索联系人的名字或账号");
    for (const q of ["阿安", "小安", "@ann"]) {
      fireEvent.change(box, { target: { value: q } });
      expect([q, rowNames()]).toEqual([q, ["阿安"]]);
    }
  });

  it("the @ list: listed by my 备注名, found by either name; the picked mention's text is her own name, sent with her id", async () => {
    const { api } = await openApp({ sync: groupSync("阿安") });
    await goChats();
    await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    const input = () => screen.getByLabelText("消息内容");
    const type = (value) => fireEvent.change(input(), { target: { value, selectionStart: value.length, selectionEnd: value.length } });
    const options = () => screen.queryAllByRole("option").map((o) => o.querySelector("strong").textContent);
    type("@");
    expect(options()).toEqual(["所有人", "阿安", "阿波"]);
    type("@小");
    expect(options()).toEqual(["阿安"]);
    type("@阿安");
    expect(options()).toEqual(["阿安"]);
    type("@ann");
    expect(options()).toEqual(["阿安"]);
    fireEvent.click(screen.getAllByRole("option")[0]);
    await flush();
    expect(input().value).toBe("@小安 ");
    expect([...document.querySelectorAll(".composer-mirror .mention-chip")].map((c) => c.textContent)).toEqual(["@小安"]);
    fireEvent.keyDown(input(), { key: "Enter" });
    await flush();
    expect(api.sendMessage.mock.calls.at(-1)?.[1]).toEqual({ clientTxn: "tx-1", text: "@小安", mentions: [{ id: ANN, start: 0, length: 3 }] });
  });

  it("a page that names her without saying a 备注名 (who used my Agents, my Agent's friends) takes none away, whether I set it here or on another device", async () => {
    const mine = "00000000-0000-4000-8000-0000000000b1";
    const [ann, theirs] = [{ id: ANN, handle: "ann", displayName: "小安", avatarVersion: 0 }, { id: OTHERS_AGENT, handle: "bo.cook", displayName: "厨师", avatarVersion: 0 }];
    const getOthersUse = vi.fn(async () => ({ limit: "300", used: "1", proactive: "0", ownKeyPoints: "6", reached: false, byPerson: [{ person: ann, points: "1" }], stopped: [], notice: false }));
    const friend = { ...theirs, ownerId: BO, ownerName: "阿波" };
    const getAgentFriends = vi.fn(async () => ({ spent: false, resetsAt: "2099-01-01T00:00:00.000Z", friends: [{ id: "f1", agentId: mine, friend, conversationId: G1, since: "", paused: { mine: false, theirs: false }, lastAt: null, spentTodayMicro: "0" }], sent: [], received: [] }));
    const setRemark = remarkRoute();
    const people = [...PRINCIPALS, { ...friend, kind: "agent" }, { ...theirs, id: mine, handle: "me_one.helper", displayName: "小助手", kind: "agent", ownerId: ME_ID }];
    const visit = group(G1, { title: null, members: [{ id: ME_ID, role: "speaker", isCreator: false }, { id: OTHERS_AGENT, role: "speaker", isCreator: false }], lastSeq: 1, readSeq: 1 });
    const { transport, layer } = await openApp({
      sync: () => syncOf([direct(D1, ANN, { lastSeq: 1, readSeq: 1 }), visit], [wire(D1, 1, ANN, "早"), wire(G1, 1, OTHERS_AGENT, "开饭")], people),
      social: { ...emptySocial(), friends: [PEOPLE[ANN]] },
      api: { setRemark, getOthersUse, getAgentFriends },
    });
    await act(() => layer.actions.setRemark(ANN, "阿安"));
    await push(transport, { type: "remark", id: OTHERS_AGENT, remark: "做饭的" });
    const line = () => screen.getByText(/开饭/, { selector: ".row-preview" }).textContent;
    expect(rowNames()).toContain("阿安");
    expect(line()).toBe("做饭的：开饭");
    await act(() => layer.actions.getOthersUse());
    await act(() => layer.actions.getAgentFriends(mine));
    expect([getOthersUse.mock.calls.length, getAgentFriends.mock.calls.length]).toEqual([1, 1]);
    expect(rowNames()).toContain("阿安");
    expect(line()).toBe("做饭的：开饭");
    // A removal is a change of mine: it is taken as before.
    await act(() => layer.actions.setRemark(ANN, ""));
    expect(rowNames()).toContain("小安");
  });

  it("my 备注名 typed by hand after @ calls her as a picked one does: her own name goes out, with her id, the mentions after it in their place; my page shows the 备注名", async () => {
    const { api } = await openApp({ sync: groupSync("老安（隔壁）") });
    await goChats();
    await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    const input = screen.getByLabelText("消息内容");
    const value = "@老安（隔壁） 你呢？@阿波 也来，@老安（隔壁）";
    fireEvent.change(input, { target: { value, selectionStart: value.length, selectionEnd: value.length } });
    fireEvent.click(button("发送"));
    await flush();
    expect(api.sendMessage.mock.calls.at(-1)?.[1]).toEqual({
      clientTxn: "tx-1",
      text: "@小安 你呢？@阿波 也来，@小安",
      mentions: [{ id: ANN, start: 0, length: 3 }, { id: BO, start: 7, length: 3 }, { id: ANN, start: 14, length: 3 }],
    });
    expect([...document.querySelectorAll(".messages li .bubble")].at(-1).textContent).toContain("@老安（隔壁）");
  });

  it("a change on another device of mine (the `remark` push) is shown at once, and taken back", async () => {
    const { transport } = await openApp({ sync: groupSync("阿安") });
    await push(transport, { type: "remark", id: ANN, remark: "安安" });
    await flush();
    expect(rowNames().sort()).toEqual(["周末小组", "安安"].sort());
    await push(transport, { type: "remark", id: ANN, remark: null });
    await flush();
    expect(rowNames().sort()).toEqual(["周末小组", "小安"].sort());
  });
});

describe("what leaves my screen never carries my 备注名", () => {
  const sync = () =>
    syncOf(
      [group(G1, { lastSeq: 1, readSeq: 1 })],
      [wire(G1, 1, BO, "@小安 你看", { mentions: [{ id: ANN, start: 0, length: 3 }] })],
      annAs("阿安"),
    );

  it("复制 puts the message as everyone reads it on the clipboard — a mention by her own name — while the bubble, its quote chip and the chat list draw my 备注名", async () => {
    await openApp({ sync });
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const preview = screen.getByText("周末小组", { selector: ".list-col .row-name" }).closest("button").querySelector(".row-preview").textContent;
    expect(preview).toBe("阿波：@阿安 你看");
    await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    const bubble = document.querySelector('li[data-msg="m1"] .bubble');
    expect(bubble.querySelector(".mention-shown").textContent).toBe("@阿安");
    fireEvent.pointerDown(bubble, { pointerId: 1, pointerType: "touch", clientX: 5, clientY: 5, isPrimary: true });
    await act(async () => vi.advanceTimersByTimeAsync(HOLD_MS));
    fireEvent.click(screen.getByRole("menuitem", { name: "复制" }));
    await flush();
    expect(writeText).toHaveBeenCalledWith("@小安 你看");
    // 回复's chip is drawn on my screen (what is sent is only the message's seq): my 备注名.
    fireEvent.pointerDown(bubble, { pointerId: 1, pointerType: "touch", clientX: 5, clientY: 5, isPrimary: true });
    await act(async () => vi.advanceTimersByTimeAsync(HOLD_MS));
    fireEvent.click(screen.getByRole("menuitem", { name: "回复" }));
    await flush();
    expect(document.querySelector(".reply-chip").textContent).toContain("@阿安 你看");
  });

  it("the two texts of one message: drawn (mine) and copied (everyone's); without a 备注名 they are the same", () => {
    const msg = { text: "@小安 你看", mentions: [{ id: ANN, start: 0, length: 3 }], from: BO };
    const entry = (fields) => ({ id: ANN, kind: "person", handle: "@ann", ...fields });
    const state = (ann) => ({ account: { id: ME_ID }, people: { [ANN]: ann }, agents: {} });
    const remarked = state(entry({ name: "阿安", displayName: "小安", remark: "阿安" }));
    expect([plainText(remarked, msg), copiedText(remarked, msg)]).toEqual(["@阿安 你看", "@小安 你看"]);
    const plain = state(entry({ name: "小安", displayName: "小安" }));
    expect([plainText(plain, msg), copiedText(plain, msg)]).toEqual(["@小安 你看", "@小安 你看"]);
    // Held without her own name, she goes by her account name.
    expect(copiedText(state(entry({ name: "阿安", displayName: "", remark: "阿安" })), msg)).toBe("@ann 你看");
  });

  it("a selection of the bubble (copied or dragged out) takes her own name: the 备注名 drawn is left out of it, her name drawn nowhere is taken instead", async () => {
    await openApp({ sync });
    await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    const tag = document.querySelector('li[data-msg="m1"] .mention');
    expect(tag.querySelector(".mention-shown").textContent).toBe("@阿安");
    expect(tag.querySelector(".mention-copied").textContent).toBe("@小安");
    expect(tag.querySelector(".sr-only").textContent).toBe("提到 阿安");
    const rules = parseCss(read("src/styles.css"));
    expect(rulesFor(rules, ".mention .mention-shown", null)[0].decl["user-select"]).toBe("none");
    expect(rulesFor(rules, ".mention .mention-shown", null)[0].decl["-webkit-user-select"]).toBe("none");
    const copied = rulesFor(rules, ".mention .mention-copied", null)[0].decl;
    expect([copied.position, copied.clip, copied["user-select"]]).toEqual(["absolute", "rect(0 0 0 0)", undefined]);
    // Without a 备注名 the tag is as it always was: one name, drawn and selected alike.
    cleanup();
    await openApp({ sync: () => syncOf([group(G1, { lastSeq: 1, readSeq: 1 })], [wire(G1, 1, BO, "@小安 你看", { mentions: [{ id: ANN, start: 0, length: 3 }] })]) });
    await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    const plain = document.querySelector('li[data-msg="m1"] .mention');
    expect([plain.querySelector(".mention-shown"), plain.querySelector(".mention-copied")]).toEqual([null, null]);
    expect(plain.querySelector('[aria-hidden="true"]').textContent).toBe("@小安");
  });

  it("copied words never carry a 备注名: a mention of one held without its own name goes by its account name", async () => {
    await openApp({ sync: () => syncOf([group(G1, { lastSeq: 1, readSeq: 1 })], [wire(G1, 1, BO, "@小安 你看", { mentions: [{ id: ANN, start: 0, length: 3 }] })], [principal(ME_ID, "me_one", "Mei"), { id: ANN, handle: "ann", displayName: "", kind: "human", remark: "阿安" }, principal(BO, "bo", "阿波")]) });
    await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    const tag = document.querySelector('li[data-msg="m1"] .mention');
    expect(tag.querySelector(".mention-shown").textContent).toBe("@阿安");
    expect(tag.querySelector(".mention-copied").textContent).toBe("@ann");
  });

  it("the @ list never writes a 备注名 into the text: one held without its own name goes by its account name", async () => {
    const { api } = await openApp({ sync: () => syncOf([group(G1)], [], [principal(ME_ID, "me_one", "Mei"), { id: ANN, handle: "ann", displayName: "", kind: "human", remark: "阿安" }, principal(BO, "bo", "阿波")]) });
    await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    const input = screen.getByLabelText("消息内容");
    fireEvent.change(input, { target: { value: "@", selectionStart: 1, selectionEnd: 1 } });
    fireEvent.click(screen.getAllByRole("option").find((o) => o.querySelector("strong").textContent === "阿安"));
    await flush();
    expect(input.value).toBe("@ann ");
    fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(api.sendMessage.mock.calls.at(-1)?.[1]).toEqual({ clientTxn: "tx-1", text: "@ann", mentions: [{ id: ANN, start: 0, length: 4 }] });
  });
});

describe("a card answered now shows the names it says now", () => {
  const AGG = "00000000-0000-4000-8000-0000000000b4";
  const held = (fields = {}) => ({ id: AGG, handle: "bo.cook", displayName: "厨师", kind: "agent", avatarVersion: 0, ownerId: BO, ...fields });
  const answer = { id: AGG, handle: "bo.cook", displayName: "大厨", avatarVersion: 0, kind: "agent", ownerId: BO, ownerName: "波波", intro: "", field: "" };
  const memberCard = async (principals) => {
    const agentCard = vi.fn(async () => answer);
    const conv = group(G1, { members: [...group(G1).members, { id: AGG, role: "speaker", isCreator: false }] });
    await openApp({ sync: () => ({ ...syncOf([conv], [], principals), social: { enabled: true } }), api: { agentCard }, handlers: { agentContacts: () => ({ mine: [], waiting: [] }) } });
    await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    await click(button("群资料"));
    const row = [...document.querySelectorAll(".side-col .member-rows li")].find((li) => li.querySelector(`[data-agent], .identity-line`)?.textContent.includes(principals.find((p) => p.id === AGG).remark ?? "厨师"));
    await click(row.querySelector("button"));
    expect(agentCard).toHaveBeenCalledWith(AGG);
    return within([...document.querySelectorAll('[role="dialog"]')].at(-1));
  };

  it("renamed since the page last heard of them, nobody named by me: the Agent's and its owner's new names — the title, the card, 添加, 主人 and who reads the chat", async () => {
    const top = await memberCard([...PRINCIPALS, held()]);
    expect(top.getByRole("heading").textContent).toBe("大厨");
    expect(top.getByText("大厨", { selector: "strong" })).toBeTruthy();
    expect(top.getByRole("button", { name: "添加大厨" })).toBeTruthy();
    expect(top.getByText("主人：波波")).toBeTruthy();
    expect(top.getByTestId("social-disclosure").textContent).toContain("波波");
    expect(top.queryByText(/^昵称：/)).toBeNull();
    expect(top.getByRole("button", { name: /^备注名/ }).textContent).toBe("备注名未设置");
  });

  it("named by me: my 备注名 for each, with the Agent's new name under it", async () => {
    const principals = [principal(ME_ID, "me_one", "Mei"), principal(ANN, "ann", "小安"), { ...principal(BO, "bo", "阿波"), remark: "老波" }, held({ remark: "做饭的" })];
    const top = await memberCard(principals);
    expect(top.getByRole("heading").textContent).toBe("做饭的");
    expect(top.getByText("做饭的", { selector: "strong" })).toBeTruthy();
    expect(top.getByText("昵称：大厨")).toBeTruthy();
    expect(top.getByText("主人：老波")).toBeTruthy();
    expect(top.getByRole("button", { name: /^备注名/ }).textContent).toBe("备注名做饭的");
  });
});
