// @vitest-environment jsdom
// Assistants in a vendor's cloud, connected by URL (docs/design/2026-12-13-haiyo-mcp-connector.md, "First slice, 2026-12-16"), as the owner
// meets them: the connect card with the address to paste, Haiyo's own page where an assistant's sign-in lands (auth/ConnectPage.jsx), what
// the private chat says while a message waits, and the Agent's page. Over doubles that answer in the service's shapes.
import "./markdown-ready.js";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { installBrowser } from "./harness.jsx";
import { ApiError } from "../src/api/http.js";
import { AuthRoot } from "../src/auth/AuthRoot.jsx";
import { decide, parseRoute, takeReturn } from "../src/auth/router.js";
import { CONNECT_PAGE_COPY, ConnectPage } from "../src/auth/ConnectPage.jsx";
import { StoreProvider } from "../src/data/store.jsx";
import { connectedByUrl, EXTERNAL_COPY, externalRunLine, externalView, ownerOnlyLine } from "../src/data/viewmodel.js";
import { CLOUD_COPY, CLOUD_STEPS, cloudFrom, CloudStep, CONNECT_COPY, ConnectAgent } from "../src/pages/ConnectAgent.jsx";

configure({ asyncUtilTimeout: 5_000 });
vi.setConfig({ testTimeout: 15_000 });

let clipboard;
beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => ({ ok: false, status: 404, headers: { get: () => null }, text: async () => JSON.stringify({ error: "not_found" }) }));
  clipboard = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText: clipboard }, configurable: true });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
  takeReturn();
});

const ADDRESS = "https://haiyo.example/api/mcp";
const HANDLE = `hyq_${"a".repeat(43)}`;
const AG = "00000000-0000-4000-8000-00000000ab01";
const BACK = "https://claude.ai/api/mcp/auth_callback?code=x&state=y";
/** The service's record of such an Agent (`GET /api/agents` `external`). */
const external = (over = {}) => ({ product: "claude_app", mark: "外接 · Claude", family: "hosted", route: "mcp", form: "owner_only", formWhy: null, billing: "subscription", billingSeen: "unknown", bound: true, online: false, processor: "Anthropic", version: null, machine: null, schedule: [], checkFailed: false, keyRefused: false, ownerChat: false, ...over });

describe("the connect card", () => {
  beforeEach(installBrowser);
  const card = (cloud) => render(<StoreProvider><ConnectAgent routes={{}} offers={undefined} cloud={cloud} /></StoreProvider>);

  it("lists them below those on my computer, only as the site opens them, and only ones this page has the steps of", () => {
    card({ address: ADDRESS, products: ["claude_app", "chatgpt", "something_new"] });
    const list = screen.getByRole("list", { name: CLOUD_COPY.list });
    expect(within(list).getAllByRole("button").map((b) => b.textContent)).toEqual(["Claude", "ChatGPT"]);
    expect(screen.getByRole("list", { name: CONNECT_COPY.local })).toBeTruthy();
    cleanup();
    card(null);
    expect(screen.queryByRole("list", { name: CLOUD_COPY.list })).toBeNull();
    expect([cloudFrom(null), cloudFrom({ products: "all" }), cloudFrom({ products: ["muse"] })]).toEqual([[], [], []]);
  });

  it("one chosen: the address to copy, where it is pasted, what to expect; 返回 goes back to the list", async () => {
    card({ address: ADDRESS, products: ["claude_app"] });
    fireEvent.click(screen.getByRole("button", { name: "Claude" }));
    const step = screen.getByRole("region", { name: "连接 Claude" });
    expect(step.querySelector("code").textContent).toBe(ADDRESS);
    expect(step.textContent).toContain("不扣 Haiyo 的点数");
    expect(step.textContent).toContain("别人写的话不会交给 Claude");
    expect(within(step).getAllByRole("listitem").map((l) => l.textContent)).toEqual([...CLOUD_STEPS.claude_app.steps, CLOUD_COPY.then]);
    const open = within(step).getByRole("link", { name: "打开 Claude" });
    expect([open.getAttribute("href"), open.getAttribute("rel")]).toEqual(["https://claude.ai/customize/connectors", "noreferrer noopener"]);
    await act(async () => void fireEvent.click(within(step).getByRole("button", { name: CLOUD_COPY.copy })));
    expect(clipboard).toHaveBeenCalledWith(ADDRESS);
    expect(within(step).getByRole("status").textContent).toBe(CLOUD_COPY.copied);
    fireEvent.click(screen.getByRole("button", { name: /返回/ }));
    expect(screen.getByRole("list", { name: CLOUD_COPY.list })).toBeTruthy();
  });

  it("says who can add it where the vendor does not let everyone, and never calls an Agent or a product 「它」", () => {
    render(<CloudStep product="chatgpt" address={ADDRESS} />);
    expect(screen.getByText(/Business、Enterprise 和 Edu/)).toBeTruthy();
    const said = JSON.stringify([CLOUD_STEPS, ...Object.values(CLOUD_COPY).map((v) => (typeof v === "function" ? v("P") : v)), ...Object.values(CONNECT_PAGE_COPY).map((v) => (typeof v === "function" ? v("P", "C") : v))]);
    expect(said).not.toContain("它");
  });
});

describe("Haiyo's page for an assistant that asks to connect", () => {
  const ASKED = { product: "claude_app", name: "Claude", host: "claude.ai", processor: "Anthropic", agents: [] };
  const apiOf = (over = {}) => ({ getConnectRequest: vi.fn(async () => ASKED), approveConnect: vi.fn(async () => ({ redirect: BACK })), denyConnect: vi.fn(async () => ({ redirect: `${BACK}&no` })), ...over });
  const open = (api, handle = HANDLE) => {
    const go = vi.fn();
    const onHome = vi.fn();
    render(<ConnectPage api={api} handle={handle} go={go} onHome={onHome} />);
    return { go, onHome };
  };

  it("says which app asks, what it will and will not see, and where the browser goes back to; nothing is answered by looking", async () => {
    const api = apiOf();
    const { go } = open(api);
    await screen.findByRole("heading", { name: "把 Claude 连到 Haiyo？" });
    const page = document.body.textContent;
    for (const words of ["claude.ai", "Anthropic 会按自己的规则处理和保存", "别人写的话、你的其他聊天，Claude 都看不到", "如果不是你刚才点的连接，请按「取消」"]) expect(page).toContain(words);
    expect(api.getConnectRequest).toHaveBeenCalledWith(HANDLE);
    expect([api.approveConnect.mock.calls, go.mock.calls]).toEqual([[], []]);
  });

  it("连接 with a new Agent, named after the product unless I name it; then the browser goes where the service says, once", async () => {
    const api = apiOf();
    const { go } = open(api);
    const name = await screen.findByLabelText("名字");
    expect(name.value).toBe("Claude");
    fireEvent.change(name, { target: { value: "Travel" } });
    fireEvent.click(screen.getByRole("button", { name: "连接" }));
    await waitFor(() => expect(go).toHaveBeenCalledWith(BACK));
    expect(api.approveConnect.mock.calls).toEqual([[HANDLE, { name: "Travel", namePart: "travel" }]]);
    expect(screen.getByRole("button", { name: "正在回到 Claude…" }).disabled).toBe(true);
  });

  it("an account name that is taken is made again without asking; any other refusal is said and can be tried again", async () => {
    const refusals = [new ApiError(409, "handle_taken"), new ApiError(403, "agent_limit")];
    const api = apiOf({ approveConnect: vi.fn(async () => { const e = refusals.shift(); if (e) throw e; return { redirect: BACK }; }) });
    const { go } = open(api);
    fireEvent.click(await screen.findByRole("button", { name: "连接" }));
    const said = (await screen.findByRole("alert")).textContent;
    expect(said).not.toContain("agent_limit");
    expect(api.approveConnect.mock.calls.map(([, c]) => c.namePart)).toEqual(["claude", expect.stringMatching(/^agent_[a-z0-9]{6}$/)]);
    expect(go).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "连接" }));
    await waitFor(() => expect(go).toHaveBeenCalledTimes(1));
  });

  it("an Agent it had before is offered first; a live connection is replaced only when I choose so, and the words say it", async () => {
    const agents = [{ id: "live", name: "出差时的我", connected: true }, { id: AG, name: "旧的那位", connected: false }];
    const api = apiOf({ getConnectRequest: vi.fn(async () => ({ ...ASKED, agents })) });
    open(api);
    await screen.findByRole("group", { name: "用哪一位 Agent？" });
    expect(screen.getAllByRole("radio").map((r) => [r.parentElement.textContent, r.checked])).toEqual([
      ["接着用 出差时的我（现在的连接会断开，换成这一个）", false],
      ["接着用 旧的那位", true],
      ["新建一位", false],
    ]);
    expect(screen.queryByLabelText("名字")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "连接" }));
    await waitFor(() => expect(api.approveConnect).toHaveBeenCalledWith(HANDLE, { agentId: AG }));
    cleanup();
    const only = apiOf({ getConnectRequest: vi.fn(async () => ({ ...ASKED, agents: [agents[0]] })) });
    open(only);
    await screen.findByRole("group");
    expect(screen.getAllByRole("radio").map((r) => r.checked)).toEqual([false, true]);
  });

  it("取消 goes back too, and makes nothing", async () => {
    const api = apiOf();
    const { go } = open(api);
    fireEvent.click(await screen.findByRole("button", { name: "取消" }));
    await waitFor(() => expect(go).toHaveBeenCalledWith(`${BACK}&no`));
    expect(api.approveConnect).not.toHaveBeenCalled();
  });

  it("a request that is over, or none at all: what to do, and the way home; a failure of the moment can be read again", async () => {
    const { onHome } = open(apiOf({ getConnectRequest: vi.fn(async () => { throw new ApiError(404, "connect_gone"); }) }));
    await screen.findByRole("heading", { name: CONNECT_PAGE_COPY.goneTitle });
    fireEvent.click(screen.getByRole("button", { name: "打开 Haiyo" }));
    expect(onHome).toHaveBeenCalled();
    cleanup();
    const none = apiOf({ getConnectRequest: vi.fn(async () => { throw new ApiError(404, "connect_gone"); }) });
    open(none, "");
    await screen.findByRole("heading", { name: CONNECT_PAGE_COPY.goneTitle });
    expect(none.getConnectRequest).toHaveBeenCalledWith("");
    cleanup();
    let tries = 0;
    open(apiOf({ getConnectRequest: vi.fn(async () => { if ((tries += 1) === 1) throw new ApiError(0, "network_error"); return ASKED; }) }));
    fireEvent.click(await screen.findByRole("button", { name: "重试" }));
    await screen.findByRole("heading", { name: "把 Claude 连到 Haiyo？" });
  });

  it("on a site that opens no assistant this way, /connect is an address like any other: home at once, not a word of connecting", async () => {
    for (const handle of ["", HANDLE]) {
      const api = apiOf({ getConnectRequest: vi.fn(async () => { throw new ApiError(404, "not_found"); }) });
      const { onHome, go } = open(api, handle);
      await waitFor(() => expect(onHome).toHaveBeenCalledTimes(1));
      expect([document.body.textContent.includes("连接"), document.body.textContent.includes("助手"), go.mock.calls]).toEqual([false, false, []]);
      cleanup();
    }
  });
});

describe("its place in the sign-in gate", () => {
  it("is a page of its own: signed out it waits for the sign-in, with the terms due they come first", () => {
    const route = parseRoute({ pathname: "/connect/", search: "" });
    expect(route).toEqual({ name: "connect" });
    expect([decide(route, "loading"), decide(route, "out"), decide(route, "terms"), decide(route, "in")]).toEqual([{ view: "loading" }, { redirect: "/signin" }, { view: "accept" }, { view: "connect" }]);
  });

  it("signed in: shown without the app, and no data layer runs for it; signed out: the handle waits in this tab's memory alone", async () => {
    const layer = { start: vi.fn(), stop: vi.fn(), onSignedOut: () => () => {}, isRetired: () => false };
    const site = { getSite: vi.fn(async () => ({ mailDelivered: true, termsRequired: true })) };
    window.history.replaceState(null, "", `/connect#${HANDLE}`);
    const api = { ...site, getMe: vi.fn(async () => ({ id: "p", termsAccepted: true })), getConnectRequest: vi.fn(async () => ({ product: "claude_app", name: "Claude", host: "claude.ai", processor: "Anthropic", agents: [] })) };
    render(<AuthRoot api={api} createLayer={() => layer}>{() => <p>THE APP</p>}</AuthRoot>);
    await screen.findByRole("heading", { name: "把 Claude 连到 Haiyo？" });
    expect([api.getConnectRequest.mock.calls, layer.start.mock.calls, screen.queryByText("THE APP")]).toEqual([[[HANDLE]], [], null]);
    cleanup();
    window.history.replaceState(null, "", `/connect#${HANDLE}`);
    const out = { ...site, getMe: vi.fn(async () => { throw new ApiError(401, "unauthenticated"); }) };
    render(<AuthRoot api={out} createLayer={() => layer}>{() => <p>THE APP</p>}</AuthRoot>);
    await waitFor(() => expect(window.location.pathname).toBe("/signin"));
    expect(window.location.hash).toBe("");
    expect(JSON.stringify({ ...window.localStorage, ...window.sessionStorage })).not.toContain(HANDLE);
    expect(takeReturn()).toBe(`/connect#${HANDLE}`);
  });

  it("with the service's routes for it absent (the gate shut), signed in: the app, at home", async () => {
    const layer = { start: vi.fn(), stop: vi.fn(), onSignedOut: () => () => {}, isRetired: () => false };
    window.history.replaceState(null, "", `/connect#${HANDLE}`);
    const api = { getSite: vi.fn(async () => ({ mailDelivered: true, termsRequired: true })), getMe: vi.fn(async () => ({ id: "p", termsAccepted: true })), getConnectRequest: vi.fn(async () => { throw new ApiError(404, "not_found"); }) };
    render(<AuthRoot api={api} createLayer={() => layer}>{() => <p>THE APP</p>}</AuthRoot>);
    await screen.findByText("THE APP");
    expect([window.location.pathname, window.location.hash]).toEqual(["/", ""]);
  });
});

describe("what the chat and its page say", () => {
  const agent = (over) => ({ id: AG, name: "小云", mine: true, external: externalView(external(over)) });

  it("a message that waits says who has to look and how to ask; not connected says so, run or no run", () => {
    expect(externalRunLine(agent(), { status: "queued" })).toBe("等 Claude 来看。在 Claude 里说一句「看看 Haiyo 有没有消息」。");
    expect(externalRunLine(agent(), null)).toBeNull();
    expect(externalRunLine(agent({ bound: false }), null)).toBe("小云 没有连接 Claude，看不到你现在写的话。到 小云 的资料页重新连接。");
    expect(externalRunLine({ ...agent({ bound: false }), mine: false }, null)).toBeNull();
    // (A computer's Agent is as it was.)
    const local = { ...agent(), external: externalView({ product: "codex", family: "local", route: "cli", billing: "subscription", bound: false, online: false }) };
    expect([externalRunLine(local, null), externalRunLine(local, { status: "queued" })]).toEqual([null, EXTERNAL_COPY.offline("小云")]);
  });

  it("why it answers me alone is said as it is for this kind", () => {
    const x = externalView(external());
    expect(connectedByUrl(x)).toBe(true);
    expect(ownerOnlyLine("小云", x)).toBe("小云 只回复你，只在和你的私聊里。别人写的话只留在 Haiyo，不会交给 Claude。");
    expect(ownerOnlyLine("小云", externalView({ product: "codex", route: "cli", billing: "key" }))).toBe(EXTERNAL_COPY.ownerOnly("小云"));
  });
});
