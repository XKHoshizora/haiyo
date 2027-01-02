// @vitest-environment jsdom
// The face at the head of a card or a page, opened large by a tap (pages/FaceButton.jsx): where there is a picture somebody chose, and nowhere else.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { A1, AG1, ANN, BO, D1, G1, ME_ID, MODELS, agentConv, agentOf, agentPrincipal, direct, emptySocial, group, principal, syncOf, usageOf, wire } from "./fixtures.js";
import { PEOPLE, button, click, dialog, flush, goContacts, inMain, installBrowser, openApp, push } from "./harness.jsx";
import { rulesFor, stylesheet } from "./css-rules.js";
import { avatarChosen, avatarUrl } from "../src/api/routes.js";

beforeEach(installBrowser);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const AGB = "00000000-0000-4000-8000-0000000000b9";
const MEMBER = (id, isCreator = false) => ({ id, role: "speaker", isCreator });
/** The service's word: whose avatar, at which version, is a picture. Any other is the letter. */
const chosen = (...urls) => vi.fn(async (url) => urls.includes(url));

/** The app: a chat with 小安, my Agent 小助手's, and a group of 小安, 阿波, 小助手 and me; `versions`: their avatars' (1 unless said), `groupPicture`: the group's. */
async function open({ avatarChosen, versions = {}, groupPicture = null } = {}) {
  const at = (p) => ({ ...p, avatarVersion: versions[p.id] ?? 1 });
  const app = await openApp({
    sync: () => ({
      ...syncOf(
        [
          direct(D1, ANN, { lastSeq: 1, readSeq: 1 }),
          agentConv(A1, AG1),
          group(G1, { lastSeq: 1, readSeq: 1, avatarVersion: groupPicture, members: [MEMBER(ME_ID, true), MEMBER(ANN), MEMBER(BO), MEMBER(AG1)] }),
        ],
        [wire(D1, 1, ANN, "早"), wire(G1, 1, BO, "大家好")],
        [principal(ME_ID, "me_one", "Mei"), principal(ANN, "ann", "小安"), principal(BO, "bo", "阿波"), { ...agentPrincipal(AG1), ownerId: ME_ID }].map(at),
      ),
      social: { enabled: true },
    }),
    social: { ...emptySocial(), friends: [PEOPLE[ANN]] },
    api: {
      avatarChosen,
      getModels: vi.fn(async () => MODELS),
      listProviders: vi.fn(async () => ({ providers: [] })),
      getUsage: vi.fn(async () => usageOf()),
      listAgents: vi.fn(() => new Promise(() => {})),
    },
    handlers: { agents: () => ({ agents: [agentOf(AG1, { avatarVersion: 1, model: { source: "site", id: "free-1" } })] }), models: () => MODELS },
  });
  return app;
}
const openRow = (name) => click(within(document.querySelector(".list-col")).getByText(name, { selector: ".row-name" }));
const shown = () => document.querySelector(".viewer .viewer-img")?.getAttribute("src") ?? null;
/** Presses the one face of `root` that opens, says which picture came, and closes it again. */
async function tapFace(name, root = document) {
  const face = within(root === document ? document.body : root).getByRole("button", { name: `查看${name}的头像` });
  await click(face);
  const src = shown();
  expect(document.querySelector(".viewer .viewer-img").hasAttribute("data-round")).toBe(true);
  expect(within(document.querySelector(".viewer")).getByText(`${name}的头像`)).toBeTruthy();
  fireEvent.keyDown(window, { key: "Escape" });
  await flush();
  expect(shown()).toBeNull();
  expect(document.activeElement).toBe(face);
  return src;
}
const faces = () => screen.queryAllByRole("button", { name: /^查看.+的头像$/ });

describe("a face that opens large", () => {
  it("a friend's picture on their card, and beside their chat", async () => {
    await open({ avatarChosen: chosen(avatarUrl(ANN, 1)) });
    await goContacts();
    await openRow("小安");
    expect(await tapFace("小安")).toBe(avatarUrl(ANN, 1));
    await click(inMain().getByRole("button", { name: "发消息" }));
    await click(button("会话资料"));
    expect(await tapFace("小安", document.querySelector(".side-hero"))).toBe(avatarUrl(ANN, 1));
  });

  it("the letter drawn without a picture opens nothing; asked about at version 0 too, which may be old: whoever asks to be my friend may have chosen a picture since", async () => {
    const avatarChosen = chosen();
    await open({ avatarChosen });
    await goContacts();
    await openRow("小安");
    expect(avatarChosen).toHaveBeenCalledWith(avatarUrl(ANN, 1));
    expect(faces()).toEqual([]);
    cleanup();
    const again = chosen(avatarUrl(ANN));
    await open({ avatarChosen: again, versions: { [ANN]: 0 } });
    await goContacts();
    await openRow("小安");
    expect(again.mock.calls).toEqual([[avatarUrl(ANN)]]);
    expect(await tapFace("小安")).toBe(avatarUrl(ANN));
  });

  it("my Agent's picture on its page", async () => {
    await open({ avatarChosen: chosen(avatarUrl(AG1, 1)) });
    await click(within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name: /^Agent/ }));
    await openRow("小助手");
    expect(await tapFace("小助手", document.querySelector(".profile-head"))).toBe(avatarUrl(AG1, 1));
  });

  it("a group's own picture in 群资料, a member's on the sheet their face there opens; never on the small ones, nor the members' faces put together", async () => {
    const avatarChosen = chosen(avatarUrl(BO, 1), avatarUrl(AG1, 1));
    await open({ avatarChosen, groupPicture: 3 });
    await openRow("周末小组");
    await click(button("群资料"));
    expect(faces()).toHaveLength(1);
    expect(avatarChosen).not.toHaveBeenCalled();
    expect(await tapFace("周末小组", document.querySelector(".side-hero"))).toBe(`/api/conversations/${G1}/avatar?v=3`);
    for (const [id, name] of [[BO, "阿波"], [AG1, "小助手"]]) {
      await click(within(document.querySelector(".member-grid")).getByText(name).closest("button"));
      expect(await tapFace(name, dialog())).toBe(avatarUrl(id, 1));
      await click(within(dialog()).getByRole("button", { name: "关闭" }));
    }
    cleanup();
    await open({ avatarChosen });
    await openRow("周末小组");
    await click(button("群资料"));
    expect(document.querySelector(".side-hero .group-avatar")).toBeTruthy();
    expect(faces()).toEqual([]);
  });

  // Every face opened above carries `data-round` (tapFace): a person's, an Agent's and a group's are all chosen in the circle of 调整头像.
  it("is shown as the circle it was chosen in: nothing of the square file outside it", () => {
    const [round] = rulesFor(stylesheet(), ".viewer-img[data-round]", null);
    expect(round?.decl).toMatchObject({ "border-radius": "50%", "aspect-ratio": "1", "object-fit": "cover" });
  });

  it("a picture changed while it is open is the one shown; one taken away closes it", async () => {
    const app = await open({ avatarChosen: chosen(avatarUrl(ANN, 1), avatarUrl(ANN, 2)) });
    await goContacts();
    await openRow("小安");
    await click(faces()[0]);
    const to = async (avatarVersion) => {
      await push(app.transport, { type: "principal", id: ANN, avatarVersion, handle: "ann", displayName: "小安" });
      await flush();
    };
    await to(2);
    expect(shown()).toBe(avatarUrl(ANN, 2));
    await to(3);
    expect(shown()).toBeNull();
    expect(faces()).toEqual([]);
  });
});

describe("whether an avatar is a picture somebody chose", () => {
  it.each([
    ["image/webp", 200, true],
    ["image/jpeg", 200, true],
    ["image/svg+xml", 200, false],
    ["application/json; charset=utf-8", 404, false],
  ])("%s (%i): %s", async (type, status, answer) => {
    const fetch = vi.fn(async () => new Response(null, { status, headers: { "content-type": type } }));
    vi.stubGlobal("fetch", fetch);
    expect(await avatarChosen(avatarUrl(AGB, 4))).toBe(answer);
    expect(fetch).toHaveBeenCalledWith(avatarUrl(AGB, 4), { method: "HEAD", credentials: "same-origin" });
  });

  it("no answer: not known to be one", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("offline"))));
    expect(await avatarChosen(avatarUrl(AGB))).toBe(false);
  });
});