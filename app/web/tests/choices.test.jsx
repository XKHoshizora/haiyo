// @vitest-environment jsdom
import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MessageItem } from "../src/pages/Messages.jsx";
import { canReport, replyTarget } from "../src/pages/messageActions.js";
import { StoreProvider } from "../src/data/store.jsx";
import { WEB_BUILD } from "../src/build.js";
import { ChoiceCard } from "../src/pages/ChoiceCard.jsx";
import { hitText, searchHitView, toView } from "../src/data/viewmodel.js";
import { createActions } from "../src/data/actions.js";
import * as M from "../src/data/model.js";
import { lastPreview } from "../src/state/selectors.js";
import { click, flush, installBrowser, openApp, openAtFoot, push } from "./harness.jsx";
import { A1, A2, AG1, ANN, BO, G1, ME_ID, PRINCIPALS, agentConv, agentPrincipal, group, principal, syncOf, wire } from "./fixtures.js";

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

it("the response alone closes the held question, and removal takes the answer and its quotes along", async () => {
  const offer = wire(G1, 1, ANN, "请选", { card: { ...card, askedId: ME_ID } });
  const tap = wire(G1, 2, ME_ID, "", { kind: "tap", tap: { card: 1, option: 1, label: "周日", preview: "[选项] 周日" } });
  delete tap.text;
  let model = M.applySync(M.initial(), syncOf([group(G1, { lastSeq: 1, readSeq: 1 })], [offer]));
  const api = { tapChoice: vi.fn().mockResolvedValue({ message: tap }) };
  const { actions } = createActions({
    getModel: () => model, setModel: next => { model = next; }, api, uuid: () => "key", now: Date.now, epoch: () => 1,
  });
  expect(await actions.tapChoice(G1, 1, 1)).toEqual({ ok: true });
  expect(api.tapChoice).toHaveBeenCalledWith(G1, 1, { option: 1, clientTxn: "key" });
  expect(model.messages[G1][0].card.selected).toBe(1);
  expect(model.messages[G1][1].tap.option).toBe(1);
  const quoted = wire(G1, 3, ANN, "收到", { replyTo: { seq: 2, visible: true, text: tap.tap.preview } });
  model = M.applyPosted(model, quoted);
  const stripped = M.applyRemoved(model, G1, 1).messages[G1];
  expect(stripped.slice(0, 2).every(m => m.removed)).toBe(true);
  expect(stripped[2].replyTo).toEqual({ seq: 2, visible: false });
});
const card = { question: "哪一天？", options: ["周六", "周日"], closesAt: new Date(Date.now()+86400000).toISOString(), closed: null };
const inStore = (card) => <StoreProvider initialState={{ people: {}, agents: {} }}>{card}</StoreProvider>;
it("only the person asked can use the labelled buttons and a choice stays checked", async () => {
  const pick = vi.fn().mockResolvedValue({ ok: true });
  const draw = (mine, selected = null) => inStore(<ChoiceCard card={{ ...card, selected }} mine={mine} maker="甲" asked="乙" onPick={pick} />);
  const { rerender } = render(draw(false));
  expect(screen.getByRole("group", { name: card.question })).toBeTruthy();
  expect(screen.getByText(/问的是乙/)).toBeTruthy();
  expect(screen.getAllByRole("button").every(b => b.disabled)).toBe(true);
  rerender(draw(true));
  fireEvent.click(screen.getByRole("button", { name: "周日" }));
  expect(pick).toHaveBeenCalledWith(1);
  await screen.findByText("已选：周日");
  rerender(draw(true, 1));
  expect(screen.getByRole("button", { pressed: true }).disabled).toBe(true);
});
it("a tap that a paused Agent did not take says so and leaves the buttons to be tapped again", async () => {
  const pick = vi.fn().mockResolvedValueOnce({ ok: false, code: "agent_paused" }).mockResolvedValue({ ok: true });
  render(inStore(<ChoiceCard card={{ ...card, selected: null }} mine maker="小记" onPick={pick} />));
  fireEvent.click(screen.getByRole("button", { name: "周日" }));
  await screen.findByText("小记已暂停，恢复后再点");
  fireEvent.click(screen.getByRole("button", { name: "周日" }));
  await screen.findByText("已选：周日");
});
it("once the card is over, the line no longer asks to tap when the Agent is back", async () => {
  const pick = vi.fn().mockResolvedValue({ ok: false, code: "agent_paused" });
  const draw = (closed) => inStore(<ChoiceCard card={{ ...card, closed, selected: null }} mine maker="小记" onPick={pick} />);
  const { rerender } = render(draw(null));
  fireEvent.click(screen.getByRole("button", { name: "周日" }));
  await screen.findByText("小记已暂停，恢复后再点");
  rerender(draw("moved_on"));
  expect(screen.queryByText("小记已暂停，恢复后再点")).toBeNull();
  expect(screen.getByText("已结束")).toBeTruthy();
});
it("a textless tap has plain words in the chat list and search", () => {
  const tap = wire(G1, 1, ME_ID, "", { kind: "tap", tap: { card: 0, option: 1, label: "周日", preview: "[选项] 周日" } });
  delete tap.text;
  const state = toView(M.applySync(M.initial(), syncOf([group(G1, { lastSeq: 1, readSeq: 1 })], [tap])), { now: Date.now() });
  expect(lastPreview(state, state.convs[G1])).toBe("你：[选项] 周日");
  expect(hitText(searchHitView(tap, { meId: ME_ID, now: Date.now() }), "周日")).toContain("[选项] 周日");
  const offered = wire(G1, 2, ANN, "请选", { card });
  expect(hitText(searchHitView(offered, { meId: ME_ID, now: Date.now() }), "周日")).toContain("周日");
});

it("moving to a live card at the same sequence in another conversation resets expiry", () => {
  const draw = (id, closesAt) => {
    const offer = wire(id, 1, AG1, "请选", { card: { ...card, askedId: ME_ID, closesAt } });
    const state = toView(M.applySync(M.initial(), syncOf([agentConv(id, AG1, { lastSeq: 1 })], [offer], [agentPrincipal()])), { now: Date.now() });
    const conv = state.convs[id];
    return <StoreProvider initialState={state}><MessageItem msg={conv.messages[0]} conv={conv} /></StoreProvider>;
  };
  const { rerender } = render(draw(A1, new Date(0).toISOString()));
  expect(screen.getByRole("button", { name: "周六" }).disabled).toBe(true);
  rerender(draw(A2, card.closesAt));
  expect(screen.getByRole("button", { name: "周六" }).disabled).toBe(false);
});

it("another person's tap cannot be reported and a hidden question is not an operator removal", () => {
  const messages = [wire(G1, 1, ANN), wire(G1, 2, ANN, "", { kind: "tap", tap: { label: "甲", preview: "[选项] 甲" } }), wire(G1, 3, ANN, "", { kind: "tap" })];
  const state = toView(M.applySync(M.initial(), syncOf([group(G1, { lastSeq: 3 })], messages)), { now: Date.now() });
  const conv = state.convs[G1];
  expect(conv.messages.map(m => canReport(m, conv))).toEqual([true, false, false]);
  expect(conv.messages[2].text).toBe("选项不可见");
});

const poll = { ...card, mode: "vote", preview: "[投票] 哪一天？", eligible: 8, version: 2,
  counts: [6, 0], participants: 6, picks: [], voters: Array.from({ length: 5 }, (_, i) => ({ id: String(i), name: "成员" + i, options: [0] })) };

it("a poll shows names, counts and at most five faces, announces a vote and explains replacement", async () => {
  expect(WEB_BUILD).toBeGreaterThanOrEqual(4);
  const pick = vi.fn().mockResolvedValue({ ok: true, picks: [0] });
  const names = vi.fn().mockResolvedValue([...poll.voters, { id: "6", name: "成员5", options: [0] }]);
  const draw = (extras) => <StoreProvider initialState={{ people: {}, agents: {} }}>
    <ChoiceCard card={{ ...poll, ...extras }} maker="向导" gone onPick={pick} onNames={names} />
  </StoreProvider>;
  const { rerender } = render(draw({}));
  expect(screen.getByRole("group", { name: card.question })).toBeTruthy();
  const row = screen.getByRole("button", { name: /周六.*6 票.*成员0/ });
  expect(row.querySelectorAll(".poll-face")).toHaveLength(5);
  expect(row.querySelector(".poll-bar").style.width).toBe("75%");
  expect(names).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("查看全部 6 人"));
  await screen.findByText(/成员5/);
  expect(names).toHaveBeenCalledTimes(1);
  fireEvent.click(row);
  expect(pick).toHaveBeenCalledWith(0, true);
  expect((await screen.findByText("已投：周六")).closest('[aria-live="polite"]')).toBeTruthy();
  rerender(draw({ closed: "replaced", picks: [0] }));
  expect(screen.getByText("已被新的投票代替")).toBeTruthy();
  expect(screen.getByRole("button", { pressed: true }).disabled).toBe(true);
  rerender(draw({ closed: "time", picks: [0] }));
  expect(screen.getByText("已结束")).toBeTruthy();
  rerender(draw({ mode: "signup", picks: [0,1] }));
  expect(screen.getAllByRole("button", { pressed: true })).toHaveLength(2);
  // A row that is mine says so; what a tap on any other does is another word, so that who brings what is read at a glance.
  expect(screen.getAllByText(/ · (我带|认领)$/).map((el) => el.textContent.split(" · ")[1])).toEqual(["我带", "我带", ...Array(poll.options.length - 2).fill("认领")]);
});

it("a vote that ended because everybody has voted says so, also to one whose change of mind came just after the last vote", async () => {
  const pick = vi.fn().mockResolvedValue({ ok: false, code: "closed" });
  const draw = (extras) => inStore(<ChoiceCard card={{ ...poll, picks: [0], ...extras }} maker="向导" onPick={pick} onNames={vi.fn()} />);
  const { rerender } = render(draw({}));
  fireEvent.click(screen.getByRole("button", { name: /^周日/ }));
  await screen.findByText("刚刚结束了");
  rerender(draw({ closed: "all_voted", counts: [7, 1], participants: 8, version: 3 }));
  expect(screen.getByText("大家都投了，已结束").closest('[aria-live="polite"]')).toBeTruthy();
  expect(screen.queryByText("刚刚结束了")).toBeNull();
  expect(screen.getAllByRole("button", { name: /票/ }).every((b) => b.disabled)).toBe(true);
});

it("who voted is called what they are called now: a rename and a 备注名 of mine show on the card and in the open list, though it was read before; what stands behind a name stays", async () => {
  installBrowser();
  const [CY, ZED] = ["00000000-0000-4000-8000-0000000000c1", "00000000-0000-4000-8000-0000000000c2"];
  const voter = (id, name) => ({ id, name, options: [0] });
  // (Two are called alike, and one of them has left; one who left before this page knew anybody is held nowhere.)
  const voters = [voter(ME_ID, "Mei"), voter(ANN, "小安"), voter(BO, "阿波 @bo"), voter(CY, "阿波 @cy（已退群）"), voter(ZED, "阿泽（已退群）")];
  const offer = wire(G1, 1, AG1, "投票", { card: { ...poll, askedId: ANN, asked: "小安", maker: "小助手", voters } });
  const members = [...group().members, { id: AG1, role: "speaker", isCreator: false }];
  const sync = () => syncOf([group(G1, { members, lastSeq: 1, readSeq: 1 })], [offer], [...PRINCIPALS, principal(CY, "cy", "阿波"), agentPrincipal()]);
  const getMessage = vi.fn(async () => ({ message: offer }));
  const { transport } = await openApp({ sync, api: { getMessage } });
  await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
  const names = () => screen.getByRole("button", { name: /^周六/ }).getAttribute("aria-label").split("，").at(-1);
  const all = () => document.querySelector(".poll-names").lastChild.textContent;
  expect(names()).toBe("Mei、小安、阿波 @bo、阿波 @cy（已退群）、阿泽（已退群）");
  await click("查看全部 6 人");
  fireEvent(document.querySelector(".poll-names"), new Event("toggle"));
  await flush();
  expect(all()).toBe(names());
  for (const [id, handle, displayName] of [[ANN, "ann", "安安"], [ME_ID, "me_one", "小梅"]]) await push(transport, { type: "principal", id, avatarVersion: 0, handle, displayName });
  await push(transport, { type: "remark", id: BO, remark: "老波" });
  const now = "小梅、安安、老波、阿波 @cy（已退群）、阿泽（已退群）";
  expect([names(), all()]).toEqual([now, now]);
  expect(getMessage).toHaveBeenCalledTimes(1);
  // Two I call alike now are told apart.
  await push(transport, { type: "remark", id: ANN, remark: "老波" });
  expect(names()).toBe("小梅、老波 @ann、老波 @bo、阿波 @cy（已退群）、阿泽（已退群）");
});

it("everybody who voted, opened at the chat's foot, comes into sight", async () => {
  installBrowser();
  const offer = wire(G1, 1, AG1, "投票", { card: { ...poll, askedId: ANN, asked: "小安", maker: "小助手" } });
  const members = [...group().members, { id: AG1, role: "speaker", isCreator: false }];
  await openApp({ sync: () => syncOf([group(G1, { members, lastSeq: 1, readSeq: 1 })], [offer], [...PRINCIPALS, agentPrincipal()]), api: { getMessage: vi.fn(() => new Promise(() => {})) } });
  await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
  expect(await openAtFoot(screen.getByText("查看全部 6 人"))).toBe(300);
});

it("an erased account keeps no old name, whether the card knows of it and this page still holds it from before, or the other way round", () => {
  const CY = "00000000-0000-4000-8000-0000000000c1";
  const voters = [{ id: ANN, name: "已注销用户", options: [0] }, { id: BO, name: "阿波", options: [0] }, { id: CY, name: "阿成（已退群）", options: [0] }];
  const asked = { askedId: ANN, asked: "已注销用户", maker: "小助手" };
  const members = [...group().members, { id: AG1, role: "speaker", isCreator: false }];
  const offers = [wire(G1, 1, AG1, "投票", { card: { ...poll, ...asked, counts: [3, 0], voters } }), wire(G1, 2, AG1, "请选", { card: { ...card, ...asked, selected: null } })];
  const state = toView(M.applySync(M.initial(), syncOf([group(G1, { members, lastSeq: 2, readSeq: 2 })], offers, [...PRINCIPALS, { ...principal(CY, "gone_1", "已注销用户"), erased: true }, agentPrincipal()])), { now: Date.now() });
  expect(state.people[ANN].name).toBe("小安");
  const conv = state.convs[G1];
  render(<StoreProvider initialState={state}>{conv.messages.map((m) => <MessageItem key={m.id} msg={m} conv={conv} />)}</StoreProvider>);
  expect(document.querySelector(".poll-who").textContent).toBe("已注销用户、阿波、已注销用户");
  expect(screen.getByText(/^问的是/).textContent).toBe("问的是已注销用户");
});

it("whom an errand may be for, and whom a question was for, are called what they are called now", () => {
  const who = [{ id: ANN, name: "小安", handle: "@ann", type: "好友" }];
  const offer = wire(G1, 1, AG1, "请选", { card: { ...card, askedId: ANN, asked: "小安", maker: "小助手", selected: null } });
  const forWhom = { ...card, question: "哪一个？", options: ["小安（好友） @ann"], who, selected: null };
  const members = [...group().members, { id: AG1, role: "speaker", isCreator: false }];
  const model = M.applyRemark(M.applySync(M.initial(), syncOf([group(G1, { members, lastSeq: 1, readSeq: 1 })], [offer], [...PRINCIPALS, agentPrincipal()])), ANN, "阿安");
  const state = toView(model, { now: Date.now() });
  const conv = state.convs[G1];
  render(<StoreProvider initialState={state}>
    <MessageItem msg={conv.messages[0]} conv={conv} />
    <ChoiceCard card={forWhom} mine maker="小助手" onPick={vi.fn()} />
  </StoreProvider>);
  expect(screen.getByText(/^问的是/).textContent).toBe("问的是阿安");
  expect(document.querySelector(".choice-who .errand-who-1").textContent).toBe("阿安");
  // Read out, and once it is chosen, they are the same.
  expect(screen.getByRole("button", { name: "阿安（好友） @ann" })).toBeTruthy();
  cleanup();
  const theirs = { id: "g1", name: "小明", handle: "@ann.ming", type: "Agent", owner: "小安" };
  render(<StoreProvider initialState={{ ...state, agents: { ...state.agents, g1: { id: "g1", name: "小明", displayName: "小明", handle: "@ann.ming", ownerId: ANN } } }}>
    <ChoiceCard card={{ ...forWhom, options: ["小安（好友） @ann", "小明（小安的 Agent） @ann.ming"], who: [who[0], theirs], selected: 1 }} mine maker="小助手" onPick={vi.fn()} />
  </StoreProvider>);
  expect(screen.getByRole("button", { name: "小明（阿安的 Agent） @ann.ming" })).toBeTruthy();
  expect(screen.getByText("已选：小明（阿安的 Agent） @ann.ming")).toBeTruthy();
});

it.each([true, false])("clears the retry only when a refresh confirms the requested selection (%s)", async chosen => {
  const pick = vi.fn().mockResolvedValue({ ok: false });
  const initial = chosen ? [] : [0];
  const draw = (picks, version) => <StoreProvider initialState={{ people: {}, agents: {} }}>
    <ChoiceCard card={{ ...poll, picks, version }} onPick={pick} onNames={vi.fn()} />
  </StoreProvider>;
  const { rerender } = render(draw(initial, 2));
  fireEvent.click(screen.getAllByRole("button", { pressed: !chosen })[0]);
  await screen.findByText(/请再试一次/);
  rerender(draw(initial, 3));
  expect(Boolean(screen.queryByText(/请再试一次/))).toBe(true);
  rerender(draw(chosen ? [0] : [], 4));
  expect(Boolean(screen.queryByText(/请再试一次/))).toBe(false);
  rerender(draw(initial, 5));
  expect(Boolean(screen.queryByText(/请再试一次/))).toBe(false);
});

it("every row of an open poll keeps its place for faces, so a first vote moves nothing under a finger", () => {
  const draw = (extras) => <StoreProvider initialState={{ people: {}, agents: {} }}>
    <ChoiceCard card={{ ...poll, voters: [], counts: [0, 0], participants: 0, picks: [], ...extras }} maker="向导" onPick={vi.fn()} onNames={vi.fn()} />
  </StoreProvider>;
  const { container, rerender } = render(draw({}));
  expect(container.querySelectorAll(".poll-people")).toHaveLength(poll.options.length);
  rerender(draw({ closed: "time" }));
  expect(container.querySelectorAll(".poll-people")).toHaveLength(0);
});

it("an answer replaces only the held card and older updates cannot undo it", async () => {
  const offer = wire(G1, 1, ANN, "请选", { card: poll });
  const updated = { ...offer, card: { ...poll, version: 3, counts: [6, 1], participants: 7, picks: [1] } };
  let model = M.applySync(M.initial(), syncOf([group(G1, { lastSeq: 1, readSeq: 1 })], [offer]));
  const api = { tapChoice: vi.fn().mockResolvedValue({ message: updated }) };
  const { actions } = createActions({
    getModel: () => model, setModel: next => { model = next; }, api, uuid: () => "key", now: Date.now, epoch: () => 1,
  });
  expect(await actions.tapChoice(G1, 1, 1, true)).toEqual({ ok: true, picks: [1] });
  expect(api.tapChoice).toHaveBeenCalledWith(G1, 1, { option: 1, chosen: true, clientTxn: "key" });
  expect(model.messages[G1]).toHaveLength(1);
  model = M.applyMessageUpdate(model, offer);
  expect(model.messages[G1][0].card.version).toBe(3);
  const state = toView(model, { now: Date.now() });
  expect(state.convs[G1].messages[0].card.picks).toEqual([1]);
  expect(lastPreview(state, state.convs[G1])).toContain("[投票] 哪一天？");
  expect(hitText(searchHitView(offer, { meId: ME_ID, now: Date.now() }), "周日")).toContain("周日");
  expect(replyTarget(state.convs[G1].messages[0]).text).toBe(poll.preview);
  const removed = M.applyRemoved(model, G1, 1);
  expect(M.applyMessageUpdate(removed, updated).messages[G1][0].removed).toBe(true);
});

it("a withdrawal asks for that state and announces the selection the server actually returned", async () => {
  const pick = vi.fn().mockResolvedValue({ ok: true, picks: [0] });
  render(<StoreProvider initialState={{ people: {}, agents: {} }}>
    <ChoiceCard card={{ ...poll, mode: "signup", picks: [0] }} maker="向导" onPick={pick} />
  </StoreProvider>);
  fireEvent.click(screen.getByRole("button", { pressed: true }));
  expect(pick).toHaveBeenCalledWith(0, false);
  await screen.findByText("已认领：周六");
});

it("claiming one more says all that are mine now; one given back is said alone", async () => {
  const pick = vi.fn().mockResolvedValueOnce({ ok: true, picks: [1, 0] }).mockResolvedValueOnce({ ok: true, picks: [0] });
  const draw = (picks) => <StoreProvider initialState={{ people: {}, agents: {} }}>
    <ChoiceCard card={{ ...poll, mode: "signup", picks }} maker="向导" onPick={pick} />
  </StoreProvider>;
  const { rerender } = render(draw([0]));
  fireEvent.click(screen.getByRole("button", { name: /周日/ }));
  await screen.findByText("已认领：周六、周日");
  rerender(draw([0, 1]));
  fireEvent.click(screen.getByRole("button", { name: /周日/ }));
  await screen.findByText("已撤回：周日");
});

it.each([["vote", "已投"], ["signup", "已认领"]])("%s: what was answered here and then changed on another device is said as the card has it now", async (mode, did) => {
  const pick = vi.fn().mockResolvedValueOnce({ ok: true, picks: [0] }).mockResolvedValueOnce({ ok: true, picks: [] });
  const draw = (picks, version) => inStore(<ChoiceCard card={{ ...poll, mode, picks, version }} maker="向导" onPick={pick} onNames={vi.fn()} />);
  const { rerender } = render(draw([], 2));
  const line = () => document.querySelector("[aria-live]").textContent;
  const asked = line();
  fireEvent.click(screen.getByRole("button", { name: /^周六/ }));
  await screen.findByText(`${did}：周六`);
  // Somebody else's answer changes nothing of mine.
  rerender(draw([0], 3));
  rerender(draw([0], 4));
  expect(line()).toBe(`${did}：周六`);
  rerender(draw([1], 5));
  expect(line()).toBe(`${did}：周日`);
  rerender(draw([], 6));
  expect(line()).toBe(asked);
  // Taken back here, then answered elsewhere.
  rerender(draw([1], 7));
  fireEvent.click(screen.getByRole("button", { name: /^周日/ }));
  await screen.findByText("已撤回：周日");
  rerender(draw([], 8));
  expect(line()).toBe("已撤回：周日");
  rerender(draw([0], 9));
  expect(line()).toBe(`${did}：周六`);
});

it("a vote changed on another device before this one's answer came is said as it stands, not as taken back", async () => {
  let answered;
  const pick = vi.fn(() => new Promise(resolve => { answered = resolve; }));
  const draw = (picks, version) => inStore(<ChoiceCard card={{ ...poll, picks, version }} maker="向导" onPick={pick} onNames={vi.fn()} />);
  const { rerender } = render(draw([], 2));
  fireEvent.click(screen.getByRole("button", { name: /^周六/ }));
  rerender(draw([1], 4));
  await act(async () => answered({ ok: true, picks: [1] }));
  expect(document.querySelector("[aria-live]").textContent).toBe("已投：周日");
});

it("those an errand may be for are told apart on their buttons, and one no longer found keeps the words it was shown with", async () => {
  const pick = vi.fn().mockResolvedValue({ ok: true });
  const who = [
    { id: "p1", name: "小明", handle: "@ming_li", type: "好友" },
    { id: "p2", name: "小明", handle: "@ming_wang", type: "好友", remark: "爬山的小明" },
    { id: "g1", name: "小明", handle: "@lin.ming", type: "Agent", owner: "小林" },
    { id: "g2", name: "小明", handle: "@me.ming", type: "Agent" },
    null,
  ];
  // (The words of each option are the service's, of the same person as they are now: read out on the button, and once one is chosen.)
  const options = ["小明（好友） @ming_li", "爬山的小明（好友） @ming_wang", "小明（小林的 Agent） @lin.ming", "小明（我的 Agent） @me.ming", "小明（小周的 Agent）"];
  render(<StoreProvider initialState={{ people: {}, agents: {} }}>
    <ChoiceCard card={{ ...card, question: "你说的是哪一个？", options, who, selected: null }} mine maker="小记" onPick={pick} />
  </StoreProvider>);
  const buttons = screen.getAllByRole("button");
  expect(buttons.map(b => b.getAttribute("aria-label"))).toEqual(options);
  expect(buttons.map(b => [...b.querySelectorAll(".errand-who-1, .errand-who-2")].map(e => e.textContent))).toEqual([
    ["小明", "好友 · @ming_li"],
    ["爬山的小明", "好友 · @ming_wang"],
    ["小明", "小林的 Agent · @lin.ming"],
    ["小明", "你的 Agent · @me.ming"],
    ["小明（小周的 Agent）"],
  ]);
  // The question is the reply right above: it is not drawn again, and the group is still called by it.
  expect(screen.queryByText("你说的是哪一个？")).toBeNull();
  expect(screen.getByRole("group", { name: "你说的是哪一个？" })).toBeTruthy();
  fireEvent.click(buttons[1]);
  expect(pick).toHaveBeenCalledWith(1);
  await screen.findByText("已选：爬山的小明（好友） @ming_wang");
  // Nor said twice where the message is found.
  const found = wire(A1, 2, AG1, "你说的是哪一个？", { card: { ...card, question: "你说的是哪一个？", options: options.slice(0, 2), who: who.slice(0, 2) } });
  expect(hitText(searchHitView(found, { meId: ME_ID, now: Date.now() }), "小明")).toBe("你说的是哪一个？ · 小明（好友） @ming_li · 爬山的小明（好友） @ming_wang");
});

it("whom an errand is for is over as soon as I write anything after it, and a choice the Agent makes up itself is not", () => {
  const who = [{ id: "p1", name: "小明", handle: "@ming_li", type: "好友" }, { id: "p2", name: "小明", handle: "@ming_wang", type: "好友" }];
  const asked = (extra) => wire(A1, 2, AG1, "你说的是哪一个？", { card: { ...card, askedId: ME_ID, ...extra } });
  const mine = (over = {}) => ({ ...wire(A1, 3, ME_ID, "第二个"), ...over });
  const open = (extra, after, sending = []) => {
    const state = toView(M.applySync(M.initial(), syncOf([agentConv(A1, AG1, { lastSeq: 3 })], [asked(extra), ...after], [agentPrincipal()])), { now: Date.now() });
    const conv = { ...state.convs[A1], messages: [...state.convs[A1].messages, ...sending] };
    render(<StoreProvider initialState={state}><MessageItem msg={conv.messages[0]} conv={conv} /></StoreProvider>);
    const live = screen.getAllByRole("button").filter(b => b.closest(".choice-card")).every(b => !b.disabled);
    const over = screen.queryByText("已结束") !== null;
    cleanup();
    expect(over).toBe(!live);
    return live;
  };
  expect(open({ who }, [])).toBe(true);
  expect(open({ who }, [mine()])).toBe(false);
  expect(open({}, [mine()])).toBe(true);
  // The Agent's own next line, one of mine taken back or not sent: none of them answers it. One on its way does.
  expect(open({ who }, [wire(A1, 3, AG1, "不急")])).toBe(true);
  expect(open({ who }, [mine({ recalled: true, removed: true, text: undefined })])).toBe(true);
  const pending = (status) => ({ id: "c1", seq: null, from: "me", kind: "text", text: "第二个", status, createdAt: new Date().toISOString() });
  expect(open({ who }, [], [pending("failed")])).toBe(true);
  expect(open({ who }, [], [pending("sending")])).toBe(false);
});
