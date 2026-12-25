// @vitest-environment jsdom
// A friend request nobody answered in time stays in 通讯录 and reads 已过期 for both of us, by the page's one clock and with no fetch: whoever
// asked is offered 重新添加, the other 添加好友, and it counts nowhere. A request on my Agent that runs out is asked about: the social fetch a
// `social` push makes. The service lists the open ones of those only, so its answer takes the row away; a friend request it lists a week
// longer, and so that one is asked about then. While the answer still lists it (this clock
// ahead of the service's) it is asked about again on the next ticks, 3 times in all per request and deadline, then never; one fetch per
// tick however many ran out; nothing while the connection is not live.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen, within } from "@testing-library/react";
import { dealtWith, lapsedRequests, relationOf } from "../src/state/social.js";
import { whyNot } from "../src/pages/PersonProfile.jsx";
import { ME } from "../src/data/identities.js";
import { AG1, ANN, BO, D1, PRINCIPALS, agentPrincipal, direct, emptySocial, syncOf, wire } from "./fixtures.js";
import { CY, DORA, NOW, PEOPLE, click, elapse, flush, goContacts, inMain, installBrowser, openApp, push, request, rowNames, toastText } from "./harness.jsx";

beforeEach(installBrowser);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const H = 3_600_000;
const at = (ms) => new Date(NOW + ms).toISOString();
const baseSync = () => syncOf([direct(D1, ANN, { lastSeq: 1, readSeq: 1 })], [wire(D1, 1, ANN, "早")]);
const socialWith = (over = {}) => ({ ...emptySocial(), friends: [PEOPLE[ANN]], ...over });
const fetches = (transport, what = "social") => transport.log.filter((x) => x === what).length;
const openRow = async (name) => click(screen.getByText(name, { selector: ".list-col .row-name" }));
const contactsBadge = () =>
  within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name: /^通讯录/ }).querySelector(".badge")?.textContent ?? null;

describe("lapsedRequests", () => {
  it("names each held request the service lists no more, with its deadline: the requests on my Agents and my own asks past it, a friend request a week past it", () => {
    const state = {
      relations: {
        [`p1|${ME}`]: { status: "incoming", requestId: "r1", expiresAt: at(-1) },
        [`${ME}|p2`]: { status: "pending", requestId: "r2", expiresAt: at(-7 * 24 * H) },
        [`p3|${ME}`]: { status: "incoming", requestId: "r3", expiresAt: at(-7 * 24 * H - 1) },
        [`p7|${ME}`]: { status: "incoming", requestId: "r7", expiresAt: at(-7 * 24 * H + 1) },
        [`${ME}|p4`]: { status: "established" },
      },
      social: { enabled: true },
      agentContacts: {
        waiting: [
          { agentId: "ag1", subject: { id: "p5" }, until: at(-H) },
          { agentId: "ag1", subject: { id: "p6" }, until: at(H) },
        ],
        mine: [
          { agentId: "x1", state: "requested", until: at(-1) },
          { agentId: "x2", state: "live", until: null },
          { agentId: "x3", state: "requested", until: at(H) },
        ],
      },
    };
    const friends = [`friend:r3:${at(-7 * 24 * H - 1)}`, `friend:r2:${at(-7 * 24 * H)}`];
    expect(lapsedRequests(state, NOW)).toEqual([...friends, `waiting:ag1:p5:${at(-H)}`, `asked:x1:${at(-1)}`]);
    expect(lapsedRequests({ ...state, social: { enabled: false } }, NOW)).toEqual(friends);
  });
});

const waitingRow = (who, ms, extra = {}) => ({ agentId: AG1, subject: { id: who, handle: PEOPLE[who].handle, displayName: PEOPLE[who].displayName, avatarVersion: 0, kind: "human" }, since: at(-H), until: at(ms), ...extra });
/** The page with requests on my Agent; `contacts.waiting` is what the service answers from then on. */
async function openWaiting(rows, over = {}) {
  const contacts = { mine: [], waiting: rows };
  const opened = await openApp({
    sync: () => ({ ...syncOf([direct(D1, ANN, { lastSeq: 1, readSeq: 1 })], [wire(D1, 1, ANN, "早")], [...PRINCIPALS, { ...agentPrincipal(AG1), ownerId: PRINCIPALS[0].id }]), social: { enabled: true } }),
    social: socialWith(),
    handlers: { agentContacts: () => ({ ...contacts }) },
    ...over,
  });
  await goContacts();
  return { ...opened, contacts, asked: () => fetches(opened.transport, "agent-contacts") };
}

describe("a friend request that runs out while held", () => {
  const tag = () => document.querySelector(".main-col .rel-rows .tag").textContent;

  it("one sent to me stays in the list as 已过期, counts nowhere, and its card offers 添加好友 instead of 同意; nothing is asked", async () => {
    const sendFriendRequest = vi.fn(async () => ({ id: "r9" }));
    const { transport } = await openApp({ sync: baseSync, social: socialWith({ incoming: [request("r1", PEOPLE[CY], { expiresAt: at(90_000) })] }), api: { sendFriendRequest } });
    await goContacts();
    await openRow("小陈");
    expect(inMain().getByRole("button", { name: "同意" })).toBeTruthy();
    expect(contactsBadge()).toBe("1");
    const before = fetches(transport);
    await elapse(2 * 60_000);
    await flush();
    expect(rowNames()).toEqual(["小陈", "小安"]);
    expect(screen.getByText("小陈", { selector: ".list-col .row-name" }).closest("button").querySelector(".tag").textContent).toBe("已过期");
    expect(contactsBadge()).toBeNull();
    expect(tag()).toBe("已过期");
    expect(inMain().queryByRole("button", { name: /同意|拒绝|撤回/ })).toBeNull();
    await click(inMain().getByRole("button", { name: "添加好友" }));
    expect(sendFriendRequest).toHaveBeenCalledWith(PEOPLE[CY].handle);
    expect(fetches(transport)).toBeLessThanOrEqual(before + 1);
  });

  it("a week after that, on a page still open, it is asked about once, and the answer without it takes the row away", async () => {
    const { env, transport } = await openApp({ sync: baseSync, social: socialWith({ incoming: [request("r1", PEOPLE[CY], { expiresAt: at(90_000 - 7 * 24 * H) })] }) });
    await goContacts();
    expect(rowNames()).toEqual(["小陈", "小安"]);
    const before = fetches(transport);
    env.social = socialWith();
    await elapse(60_000);
    expect(fetches(transport)).toBe(before);
    await elapse(60_000);
    await flush();
    expect(rowNames()).toEqual(["小安"]);
    await elapse(5 * 60_000);
    expect(fetches(transport)).toBe(before + 1);
  });

  it("one I sent reads 已过期 with 重新添加, which asks them again; a stranger's sheet offers the same instead of 等待对方确认", async () => {
    const { env } = await openApp({
      sync: baseSync,
      social: socialWith({ outgoing: [request("r2", PEOPLE[DORA], { expiresAt: at(-H) })], incoming: [request("r3", PEOPLE[BO])] }),
      api: {
        sendFriendRequest: vi.fn(async () => {
          env.social = socialWith({ outgoing: [request("r4", PEOPLE[DORA])] });
          return { id: "r4" };
        }),
      },
    });
    await goContacts();
    // (What can still be answered comes first.)
    expect(rowNames()).toEqual(["阿波", "朵拉", "小安"]);
    await openRow("朵拉");
    expect(tag()).toBe("已过期");
    expect(inMain().queryByRole("button", { name: "撤回" })).toBeNull();
    await click(inMain().getByRole("button", { name: "重新添加" }));
    await flush();
    expect(toastText()).toBe("好友申请已发送");
    expect(tag()).toBe("待对方确认");
    expect(inMain().getByRole("button", { name: "撤回" })).toBeTruthy();
    expect(inMain().queryByRole("button", { name: "重新添加" })).toBeNull();
  });

  it("whyNot and relationOf: nothing stands between us once it lapsed, in every other place that asks", () => {
    const state = { account: { id: "me" }, blocks: [], relations: { [`${ME}|p1`]: { status: "pending", expiresAt: at(-1) }, [`p2|${ME}`]: { status: "incoming", expiresAt: at(-1) }, [`${ME}|p3`]: { status: "pending", expiresAt: at(H) } }, convs: {} };
    vi.useFakeTimers({ now: NOW });
    expect(["p1", "p2", "p3"].map((id) => relationOf(state, id))).toEqual([null, null, "outgoing"]);
    expect(["p1", "p2"].map((id) => whyNot(state, { id }))).toEqual(["", ""]);
    // (We did deal with each other: either can still be reported.)
    expect(["p1", "p2", "p4"].map((id) => dealtWith(state, id))).toEqual([true, true, false]);
  });
});

describe("a request on my Agent that runs out while held", () => {
  it("is asked about once, and the answer without it takes the row away", async () => {
    const { contacts, asked } = await openWaiting([waitingRow(BO, 90_000)]);
    expect(screen.getByText("别人想添加我的 Agent")).toBeTruthy();
    const before = asked();
    contacts.waiting = [];
    await elapse(60_000);
    expect(asked()).toBe(before);
    await elapse(60_000);
    await flush();
    expect(asked()).toBe(before + 1);
    expect(screen.queryByText("别人想添加我的 Agent")).toBeNull();
    await elapse(5 * 60_000);
    expect(asked()).toBe(before + 1);
  });

  it("this clock ahead of the service's: while the answer still lists it, it is asked about again on the next ticks — 3 asks in all, then never", async () => {
    const { asked } = await openWaiting([waitingRow(BO, 90_000)]);
    const before = asked();
    await elapse(2 * 60_000);
    await flush();
    expect(asked()).toBe(before + 1);
    await elapse(60_000);
    await flush();
    expect(asked()).toBe(before + 2);
    await elapse(60_000);
    await flush();
    expect(asked()).toBe(before + 3);
    await elapse(10 * 60_000);
    expect(asked()).toBe(before + 3);
  });

  it("the count is per request and deadline for the page's life: one that leaves and comes back with the same deadline is not asked about afresh", async () => {
    const { contacts, asked, transport } = await openWaiting([waitingRow(BO, 90_000)]);
    const before = asked();
    await elapse(2 * 60_000);
    await flush();
    expect(asked()).toBe(before + 1);
    // Gone from one answer (asked again on the next tick), back in the next one: the two asks it had still count.
    contacts.waiting = [];
    await elapse(60_000);
    await flush();
    expect(asked()).toBe(before + 2);
    contacts.waiting = [waitingRow(BO, 90_000)];
    await push(transport, { type: "social" });
    await flush();
    const pushed = asked();
    await elapse(60_000);
    await flush();
    expect(asked()).toBe(pushed + 1);
    await elapse(10 * 60_000);
    expect(asked()).toBe(pushed + 1);
  });

  it("several that run out on the same tick are one fetch", async () => {
    const { contacts, asked } = await openWaiting([waitingRow(BO, 70_000), waitingRow(CY, 80_000)]);
    const before = asked();
    contacts.waiting = [];
    await elapse(2 * 60_000);
    await flush();
    expect(asked()).toBe(before + 1);
  });

  it("nothing is asked while the connection is not live (a reconnect fetches anyway)", async () => {
    const { asked, transport } = await openWaiting([waitingRow(BO, 90_000)]);
    const before = asked();
    transport.autoOpen = false;
    transport.socket.drop(1006);
    await flush();
    await elapse(2 * 60_000);
    expect(asked()).toBe(before);
  });
});
