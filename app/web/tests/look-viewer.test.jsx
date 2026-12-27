// @vitest-environment jsdom
// Others' side of an Agent's look (形象, design 2026-12-07 §3 "Where it appears", §5; task L5): the chat header's avatar opening it in the
// one-picture viewer, 会话资料 showing it in the avatar's place, the Agent's card, 举报这张形象 bound to the revision shown (whether the site's
// social switch is on or off), and the viewer closing when the revision goes to 0 — by a push, or as the service says after a reconnect.
// A look shows only while `lookRevision` > 0; the card size is asked for on the page, the full size in the viewer.
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { A1, AG1, BO, G1, MODELS, ME_ID, PRINCIPALS, agentConv, agentOf, agentPrincipal, apiError, group, syncOf, usageOf, wire } from "./fixtures.js";
import { click, dialog, flush, installBrowser, openApp, push, toastText } from "./harness.jsx";

beforeEach(installBrowser);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const AGB = "00000000-0000-4000-8000-0000000000b2"; // 阿波's Agent
const SV = "00000000-0000-4000-8000-000000003001"; // I speak with AGB
const bob = (lookRevision = 3) => ({ ...agentPrincipal(AGB), ownerId: BO, displayName: "小帮手", handle: "bo.helper", ...(lookRevision ? { lookRevision } : {}) });
const visiting = () => ({
  id: SV,
  type: "agent_social",
  title: null,
  myRole: "speaker",
  closed: false,
  canSend: { ok: true },
  social: { participants: [ME_ID, AGB], agents: [{ id: AGB, ownerId: BO }] },
  members: [
    { id: ME_ID, role: "speaker", isCreator: false },
    { id: AGB, role: "speaker", isCreator: false },
    { id: BO, role: "observer", isCreator: false },
  ],
  lastSeq: 1,
  readSeq: 1,
  unread: 0,
});
const SITE = { source: "site", id: "free-1" };

/** The app with my conversation with 阿波's 小帮手 open (its look at `look`, 0 for none). `on`: the site's social switch. */
async function openVisitor({ look = 3, on = false, api = {}, mine = null } = {}) {
  const env = { look };
  const app = await openApp({
    sync: () => ({ ...syncOf([agentConv(A1, AG1), visiting()], [wire(SV, 1, AGB, "你好呀")], [...PRINCIPALS, bob(env.look), { ...agentPrincipal(AG1), ownerId: ME_ID, ...(mine ? { lookRevision: mine } : {}) }]), ...(on ? { social: { enabled: true } } : {}) }),
    api: {
      getModels: vi.fn(async () => MODELS),
      listProviders: vi.fn(async () => ({ providers: [] })),
      getUsage: vi.fn(async () => usageOf()),
      listAgents: vi.fn(() => new Promise(() => {})),
      getAgentContacts: vi.fn(async () => ({ policy: "ask", picked: false, picks: [], rows: [], conversations: [] })),
      reportAgentLook: vi.fn(async () => ({ ok: true })),
      lookStillShown: vi.fn(async () => true),
      ...api,
    },
    handlers: {
      agents: () => ({ agents: [agentOf(AG1, { model: SITE, ...(mine ? { look: { revision: mine, state: "shown", description: "", source: null, job: "idle", held: false } } : {}) })] }),
      models: () => MODELS,
    },
  });
  return { ...app, env };
}
const openChat = (name) => click(screen.getByText(name, { selector: ".list-col .row-name" }));
const header = () => document.querySelector(".main-col .chat-head");
const lookButton = (name = "小帮手") => within(header()).queryByRole("button", { name: `查看${name}的形象` });
const viewerImg = () => document.querySelector(".viewer .viewer-img");
const lookPush = (app, lookRevision, id = AGB) => push(app.transport, { type: "principal", id, avatarVersion: 0, handle: "bo.helper", lookRevision });

describe("the chat header", () => {
  it("with a look, the Agent's avatar is the button 「查看小帮手的形象」; it opens the large picture (`full` of the revision shown), with 举报这张形象 and no download", async () => {
    await openVisitor();
    await openChat("小帮手");
    const opener = lookButton();
    expect(opener).toBeTruthy();
    expect(opener.querySelector(".avatar")).toBeTruthy();
    await click(opener);
    expect(viewerImg().getAttribute("src")).toBe(`/api/agents/${AGB}/look/full?rev=3`);
    expect(viewerImg().hasAttribute("data-round")).toBe(false); // the whole of it: a face alone is a circle (face-button.test.jsx)
    expect(within(dialog()).getByText("小帮手的形象")).toBeTruthy();
    expect(within(dialog()).getByRole("button", { name: "举报这张形象" })).toBeTruthy();
    expect(within(dialog()).queryByRole("link", { name: /下载/ })).toBeNull();
    expect(within(dialog()).queryByRole("link", { name: "在新标签页打开原图" })).toBeNull();
    expect(dialog().querySelector(".viewer-count")).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    await flush();
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(lookButton());
  });

  it("Back closes it, and nothing else (its own history entry)", async () => {
    await openVisitor();
    await openChat("小帮手");
    const path = window.location.pathname;
    await click(lookButton());
    expect(dialog()).toBeTruthy();
    await act(async () => {
      window.history.back();
      await vi.advanceTimersByTimeAsync(50);
    });
    await flush();
    expect(dialog()).toBeNull();
    expect(window.location.pathname).toBe(path);
  });

  it("without a look the avatar is drawn as before: no button, nothing asked of a look", async () => {
    await openVisitor({ look: 0 });
    await openChat("小帮手");
    expect(lookButton()).toBeNull();
    expect(header().querySelector(".avatar")).toBeTruthy();
    expect([...document.querySelectorAll("img")].some((i) => (i.getAttribute("src") ?? "").includes("/look/"))).toBe(false);
  });

  it.each(["change", "withdrawal"])("a push of revision 0 (taken away, hidden, no longer mine to see) closes the open viewer, and the avatar is no button any more (%s)", async (kind) => {
    const app = await openVisitor();
    await openChat("小帮手");
    await click(lookButton());
    expect(viewerImg()).toBeTruthy();
    if (kind === "change") await lookPush(app, 0);
    else await push(app.transport, { type: "principal", id: AGB, lookRevision: 0 });
    await flush();
    expect(dialog()).toBeNull();
    expect(lookButton()).toBeNull();
  });

  it("a push of a new revision shows the new picture in the open viewer", async () => {
    const app = await openVisitor();
    await openChat("小帮手");
    await click(lookButton());
    await lookPush(app, 4);
    await flush();
    expect(viewerImg().getAttribute("src")).toBe(`/api/agents/${AGB}/look/full?rev=4`);
  });

  it("an avatar push without a revision (absent: 0) takes the look away too", async () => {
    const app = await openVisitor();
    await openChat("小帮手");
    await push(app.transport, { type: "principal", id: AGB, avatarVersion: 2, handle: "bo.helper" });
    await flush();
    expect(lookButton()).toBeNull();
  });

  it("after a reconnect, an open viewer asks the service whether its picture is still mine to see: no closes it, yes keeps it", async () => {
    const lookStillShown = vi.fn(async () => true);
    const app = await openVisitor({ api: { lookStillShown } });
    await openChat("小帮手");
    await click(lookButton());
    await act(async () => app.transport.socket.drop(1006));
    await act(async () => app.timers.advance(60_000));
    await flush();
    expect(lookStillShown).toHaveBeenCalledWith(AGB, 3);
    expect(viewerImg()).toBeTruthy();
    lookStillShown.mockImplementation(async () => false);
    await act(async () => app.transport.socket.drop(1006));
    await act(async () => app.timers.advance(60_000));
    await flush();
    expect(lookStillShown).toHaveBeenCalledTimes(2);
    expect(dialog()).toBeNull();
  });

  it("my own Agent's conversation: its avatar opens my Agent's look, with no 举报", async () => {
    await openVisitor({ mine: 6 });
    await openChat("小助手");
    await click(lookButton("小助手"));
    expect(viewerImg().getAttribute("src")).toBe(`/api/agents/${AG1}/look/full?rev=6`);
    expect(within(dialog()).queryByRole("button", { name: "举报这张形象" })).toBeNull();
  });
});

describe("举报这张形象", () => {
  it("with the site's social switch off: the dialog sends the revision shown and the note; 已举报，管理员会看", async () => {
    const reportAgentLook = vi.fn(async () => ({ ok: true }));
    await openVisitor({ on: false, api: { reportAgentLook } });
    await openChat("小帮手");
    await click(lookButton());
    await click(within(dialog()).getByRole("button", { name: "举报这张形象" }));
    const report = [...document.querySelectorAll('[role="dialog"]')].at(-1);
    expect(within(report).getByRole("heading", { name: "举报这张形象" })).toBeTruthy();
    fireEvent.change(within(report).getByRole("textbox"), { target: { value: "  不合适  " } });
    await click(within(report).getByRole("button", { name: "提交举报" }));
    expect(reportAgentLook).toHaveBeenCalledWith(AGB, { revision: 3, note: "不合适" });
    expect(toastText()).toBe("已举报，管理员会看");
    // The report dialog is closed; the viewer is still there.
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  });

  it("bound to the revision shown when it was pressed: a picture replaced meanwhile is not the one reported", async () => {
    const reportAgentLook = vi.fn(async () => ({ id: "r1", fresh: false }));
    const app = await openVisitor({ api: { reportAgentLook } });
    await openChat("小帮手");
    await click(lookButton());
    await click(within(dialog()).getByRole("button", { name: "举报这张形象" }));
    await lookPush(app, 4);
    await flush();
    const report = [...document.querySelectorAll('[role="dialog"]')].at(-1);
    await click(within(report).getByRole("button", { name: "提交举报" }));
    expect(reportAgentLook).toHaveBeenCalledWith(AGB, { revision: 3 });
    expect(toastText()).toBe("已合并到之前的举报");
  });

  it("refused because that picture is gone (404): its sentence, and the dialog stays", async () => {
    const reportAgentLook = vi.fn(async () => {
      throw apiError(404, "not_found");
    });
    await openVisitor({ api: { reportAgentLook } });
    await openChat("小帮手");
    await click(lookButton());
    await click(within(dialog()).getByRole("button", { name: "举报这张形象" }));
    const report = [...document.querySelectorAll('[role="dialog"]')].at(-1);
    await click(within(report).getByRole("button", { name: "提交举报" }));
    expect(toastText()).toBe("这张形象已经不在了，不用再举报。");
    expect(within([...document.querySelectorAll('[role="dialog"]')].at(-1)).getByRole("heading", { name: "举报这张形象" })).toBeTruthy();
  });
});

describe("会话资料", () => {
  const openDetails = () => click(within(header()).getByRole("button", { name: "会话资料" }));

  it("the look stands in the 64px avatar's place, at card size, and opens the large one", async () => {
    await openVisitor();
    await openChat("小帮手");
    await openDetails();
    const hero = document.querySelector(".side-hero");
    const picture = within(hero).getByRole("button", { name: "查看小帮手的形象" });
    expect(picture.querySelector("img").getAttribute("src")).toBe(`/api/agents/${AGB}/look/card?rev=3`);
    expect(hero.querySelector(".avatar")).toBeNull();
    await click(picture);
    expect(viewerImg().getAttribute("src")).toBe(`/api/agents/${AGB}/look/full?rev=3`);
  });

  it("a card picture that did not load is not drawn — and is asked for again once the connection is back, its opener with it (LOOK-22)", async () => {
    const app = await openVisitor();
    await openChat("小帮手");
    await openDetails();
    const hero = () => document.querySelector(".side-hero");
    const picture = () => within(hero()).queryByRole("button", { name: "查看小帮手的形象" });
    await act(async () => fireEvent.error(picture().querySelector("img")));
    expect(picture()).toBeNull();
    // (Nothing else brings it back while the connection stays as it was.)
    await flush();
    expect(picture()).toBeNull();
    await act(async () => app.transport.socket.drop(1006));
    await act(async () => app.timers.advance(60_000));
    await flush();
    expect(picture().querySelector("img").getAttribute("src")).toBe(`/api/agents/${AGB}/look/card?rev=3`);
  });

  it("without a look, the avatar as before", async () => {
    await openVisitor({ look: 0 });
    await openChat("小帮手");
    await openDetails();
    const hero = document.querySelector(".side-hero");
    expect(hero.querySelector(".avatar")).toBeTruthy();
    expect(within(hero).queryByRole("button", { name: /的形象$/ })).toBeNull();
  });
});

describe("the Agent's card (a share link)", () => {
  const card = (lookRevision) => ({ id: AGB, handle: "bo.helper", displayName: "小帮手", avatarVersion: 0, kind: "agent", ownerId: BO, ownerName: "阿波", intro: "帮你记事", field: "", ...(lookRevision ? { lookRevision } : {}) });

  it("with a look: the card-size picture beside the rest, and 举报这张形象 under it, bound to that revision", async () => {
    const reportAgentLook = vi.fn(async () => ({ ok: true }));
    history.replaceState(null, "", `/a/${AGB}`);
    await openVisitor({ on: true, look: 0, api: { agentCard: vi.fn(async () => card(5)), reportAgentLook } });
    const sheet = dialog();
    const picture = within(sheet).getByRole("button", { name: "查看小帮手的形象" });
    expect(picture.querySelector("img").getAttribute("src")).toBe(`/api/agents/${AGB}/look/card?rev=5`);
    expect(within(sheet).getByText("帮你记事")).toBeTruthy();
    await click(within(sheet).getByRole("button", { name: "举报这张形象" }));
    const report = [...document.querySelectorAll('[role="dialog"]')].at(-1);
    await click(within(report).getByRole("button", { name: "提交举报" }));
    expect(reportAgentLook).toHaveBeenCalledWith(AGB, { revision: 5 });
  });

  it("without a look: the card as before", async () => {
    history.replaceState(null, "", `/a/${AGB}`);
    await openVisitor({ on: true, look: 0, api: { agentCard: vi.fn(async () => card(0)) } });
    const sheet = dialog();
    expect(within(sheet).getByText("帮你记事")).toBeTruthy();
    expect(within(sheet).queryByRole("button", { name: "举报这张形象" })).toBeNull();
    expect(sheet.querySelector(".look-beside")).toBeNull();
  });

  it("a removal push closes the picture on the card and its open viewer", async () => {
    history.replaceState(null, "", `/a/${AGB}`);
    const app = await openVisitor({ on: true, look: 0, api: { agentCard: vi.fn(async () => card(5)) } });
    await click(within(dialog()).getByRole("button", { name: "查看小帮手的形象" }));
    expect(viewerImg()).toBeTruthy();
    await lookPush(app, 0);
    await flush();
    expect(viewerImg()).toBeNull();
    expect(within(dialog()).queryByRole("button", { name: "查看小帮手的形象" })).toBeNull();
  });
});

// Review finding 20 (2026-12-07): the report dialog is drawn outside the viewer (a portal) but its keys pass through the viewer's handler
// on their way up; the viewer's shortcuts must not take what is typed into the note.
describe("keys typed into the report's note", () => {
  it("reach the note: the viewer's + - 0 and arrows leave a key whose target is outside it or editable; on the viewer they still zoom", async () => {
    await openVisitor();
    await openChat("小帮手");
    await click(lookButton());
    await click(within(dialog()).getByRole("button", { name: "举报这张形象" }));
    const report = [...document.querySelectorAll('[role="dialog"]')].at(-1);
    const note = within(report).getByRole("textbox");
    for (const key of ["+", "-", "0", "ArrowLeft", "ArrowRight"]) expect([key, fireEvent.keyDown(note, { key })]).toEqual([key, true]);
    expect(viewerImg().dataset.scale).toBe("1");
    // The report closed, a key on the viewer itself is its shortcut again.
    await click(within(report).getByRole("button", { name: "取消" }));
    expect(fireEvent.keyDown(document.querySelector(".viewer"), { key: "+" })).toBe(false);
    expect(Number(viewerImg().dataset.scale)).toBeGreaterThan(1);
  });
});

// Review finding 5 (2026-12-07): someone who shares only a group with the Agent may see its look; from the group's member row they open
// it and can report it — with the site's social switch off (the row opens the picture) and on, the Agent not findable by them (its sheet).
describe("an Agent's look from a group's member row", () => {
  const withAgent = () => group(G1, { members: [...group(G1).members, { id: AGB, role: "speaker", isCreator: false }] });
  async function openGroup({ on, api = {} }) {
    const app = await openApp({
      sync: () => ({ ...syncOf([withAgent()], [], [...PRINCIPALS, bob(3)]), ...(on ? { social: { enabled: true } } : {}) }),
      api: {
        getModels: vi.fn(async () => MODELS),
        listProviders: vi.fn(async () => ({ providers: [] })),
        getUsage: vi.fn(async () => usageOf()),
        listAgents: vi.fn(() => new Promise(() => {})),
        getAgentContacts: vi.fn(async () => ({ policy: "ask", picked: false, picks: [], rows: [], conversations: [] })),
        lookStillShown: vi.fn(async () => true),
        ...api,
      },
      handlers: { agents: () => ({ agents: [] }), models: () => MODELS },
    });
    await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    await click(within(header()).getByRole("button", { name: "群资料" }));
    return app;
  }
  const side = () => within(document.querySelector(".side-col"));
  const lastDialog = () => [...document.querySelectorAll('[role="dialog"]')].at(-1);

  it("the switch off: the Agent's row is the button 「查看小帮手的形象」; it opens the large picture, with 举报这张形象 bound to that revision", async () => {
    const reportAgentLook = vi.fn(async () => ({ id: "r1" }));
    await openGroup({ on: false, api: { reportAgentLook } });
    // (A person's row opens the person, whatever the switch says.)
    expect(side().getByRole("button", { name: /阿波/ })).toBeTruthy();
    await click(side().getByRole("button", { name: "查看小帮手的形象" }));
    expect(viewerImg().getAttribute("src")).toBe(`/api/agents/${AGB}/look/full?rev=3`);
    await click(within(dialog()).getByRole("button", { name: "举报这张形象" }));
    await click(within(lastDialog()).getByRole("button", { name: "提交举报" }));
    expect(reportAgentLook).toHaveBeenCalledWith(AGB, { revision: 3 });
    expect(toastText()).toBe("已举报，管理员会看");
  });

  it("the switch on, its card not to be found by me (404): the member sheet shows the look and 举报这张形象", async () => {
    const reportAgentLook = vi.fn(async () => ({ id: "r1" }));
    const agentCard = vi.fn(async () => {
      throw apiError(404, "not_found");
    });
    await openGroup({ on: true, api: { reportAgentLook, agentCard } });
    await click(side().getByRole("button", { name: /小帮手/ }));
    expect(agentCard).toHaveBeenCalledWith(AGB);
    const sheet = lastDialog();
    const picture = within(sheet).getByRole("button", { name: "查看小帮手的形象" });
    expect(picture.querySelector("img").getAttribute("src")).toBe(`/api/agents/${AGB}/look/card?rev=3`);
    // Nothing more of the card than before: no owner, no add.
    expect(sheet.textContent).not.toMatch(/主人|添加/);
    await click(within(sheet).getByRole("button", { name: "举报这张形象" }));
    await click(within(lastDialog()).getByRole("button", { name: "提交举报" }));
    expect(reportAgentLook).toHaveBeenCalledWith(AGB, { revision: 3 });
    await click(picture);
    expect(viewerImg().getAttribute("src")).toBe(`/api/agents/${AGB}/look/full?rev=3`);
  });

  it("without a look the rows and the sheet are as before", async () => {
    const agentCard = vi.fn(async () => {
      throw apiError(404, "not_found");
    });
    const app = await openApp({
      sync: () => syncOf([withAgent()], [], [...PRINCIPALS, bob(0)]),
      api: { getModels: vi.fn(async () => MODELS), listProviders: vi.fn(async () => ({ providers: [] })), getUsage: vi.fn(async () => usageOf()), listAgents: vi.fn(() => new Promise(() => {})), agentCard },
      handlers: { agents: () => ({ agents: [] }), models: () => MODELS },
    });
    expect(app).toBeTruthy();
    await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    await click(within(header()).getByRole("button", { name: "群资料" }));
    expect(side().queryByRole("button", { name: /小帮手/ })).toBeNull();
  });
});
