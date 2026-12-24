// @vitest-environment jsdom
// External Agents (design 2026-12-01 revision 4, §8.1; wiring 2026-12-08 §3 "For the owner", task W1): the connect card against the routes
// of the service's agents/external/contracts.ts — (1) Claude Code, the only product of `V1_PRODUCTS`, gets a code; (2) the ONE line to run on
// the computer, with a copy button; (3) once a connector claimed the code, the machine's name and the same six digits, 确认 sends `check`;
// then the profile, what the Agent may answer (`FORMS`: 全部功能 on a subscription since 2026-12-07, others' calls first a 留言), the owner's
// notice, and the test turn: 可回复, or why not
// and what to do. Over a double of the routes (`routes`), answered in the contracts' shapes.
import "./markdown-ready.js";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { elapse, flush, installBrowser } from "./harness.jsx";
import { StoreProvider } from "../src/data/store.jsx";
import { CONNECT_COMMAND, CONNECT_COPY, CONNECT_KEY_COMMAND, CONNECT_RESTART_COMMAND, ConnectAgent, PairingStep, connectCopyOf, connectsVia, offeredFrom } from "../src/pages/ConnectAgent.jsx";
import { AgentForm } from "../src/pages/AgentForm.jsx";
import { FIELD_MAX, INTRO_MAX, profileProblems } from "../src/pages/agentProfile.js";
import { PRODUCT_NAME } from "../src/brand.js";

let clipboard;
beforeEach(() => {
  installBrowser();
  // (Nothing reaches a network: whatever the store asks for by itself is answered 404.)
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => ({ ok: false, status: 404, headers: { get: () => null }, text: async () => JSON.stringify({ error: "not_found" }) }));
  clipboard = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText: clipboard }, configurable: true });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const CODE = "ABCD2345";
const CODE2 = "WXYZ6789";
const CONN = "00000000-0000-4000-8000-00000000cc01";
const AG = "00000000-0000-4000-8000-00000000ab01";
const CONV = "00000000-0000-4000-8000-00000000ab02";
/** `OwnerPairingView` as GET …/pairings/:code answers it. */
const open = { state: "open", claim: null, connectionId: null };
const claimed = (claim = {}) => ({ state: "claimed", claim: { machine: "Mei 的笔记本", os: "windows", products: ["claude_code"], check: "048213", ...claim }, connectionId: null });
const confirmed = { state: "confirmed", claim: claimed().claim, connectionId: CONN };

/** A double of the connect routes: `sent` records each call and its body, in order. `views`: the pairing views in turn (the last repeats). */
function double({ views = [open, claimed()], confirm = null, create = null, tests = [{ state: "answered", code: null }] } = {}) {
  const sent = [];
  const queue = [...views];
  let codes = 0;
  let runs = 0;
  const routes = {
    pair: async (agentId) => (sent.push(["pair", agentId]), { code: (codes += 1) === 1 ? CODE : CODE2, expiresAt: "2026-12-08T10:10:00.000Z" }),
    pairing: async (code) => (sent.push(["pairing", code]), queue.length > 1 ? queue.shift() : queue[0]),
    confirm: async (code, body) => {
      sent.push(["confirm", code, body]);
      if (confirm) return confirm(code, body);
      queue.splice(0, queue.length, confirmed);
      return null;
    },
    create: async (body) => {
      sent.push(["create", body]);
      if (create) return create(body);
      return { id: AG, name: body.name, handle: `me.${body.namePart}`, conversationId: CONV, external: { product: body.product } };
    },
    test: async (agentId) => (sent.push(["test", agentId]), { runId: `r${(runs += 1)}` }),
    // (An Error in `tests` is a read that is refused.)
    testRun: async (agentId, runId) => {
      sent.push(["testRun", runId]);
      const next = tests.shift() ?? { state: "answered", code: null };
      if (next instanceof Error) throw next;
      return next;
    },
  };
  return { sent, routes };
}
const refused = (code, status = 409) => Object.assign(new Error(code), { status, code });

const page = () => document.querySelector(".connect-agent");
const text = () => page().textContent;
const press = (name) => fireEvent.click(within(page()).getByRole("button", { name }));
/** Lets the page's work run (the polls: `pollMs` 0 on the fake clock), then checks. */
const until = async (fn) => {
  for (let i = 0; i < 10; i += 1) await elapse(1);
  await flush();
  return fn();
};

/** The card (`handedOut`: whether the site hands out the connector — on unless a test says; review BLOCK 7). */
function openCard(d = double(), offers = undefined, handedOut = true) {
  render(
    <StoreProvider>
      <ConnectAgent routes={d.routes} pollMs={0} offers={offers} handedOut={handedOut} />
    </StoreProvider>,
  );
  return d;
}
/** What the site offers once the controller offers Claude Code on its owner's API key (`GET /api/models` `externalOffers`). */
const WITH_KEY = [{ product: "claude_code", forms: { subscription: "full", key: "full" } }];
/** What the site offers since Codex was opened on a subscription (2026-12-11: profile.ts `FORMS`). */
const WITH_CODEX = [...WITH_KEY, { product: "codex", forms: { subscription: "full" } }];
/** …and since DeepSeek Harness's desktop plugin was opened on a subscription (2026-12-11). */
const WITH_DSH = [...WITH_CODEX, { product: "deepseek_harness", forms: { subscription: "full" } }];
async function toPaired(d) {
  press("Claude Code");
  await until(() => expect(text()).toContain("电脑上显示的是"));
  press("确认");
  await until(() => expect(page().querySelector("form")).not.toBeNull());
}
async function fillProfile(name = "代码助手") {
  fireEvent.change(within(page()).getByLabelText("名称"), { target: { value: name } });
  fireEvent.change(within(page()).getByLabelText("账号名"), { target: { value: "coder" } });
  press("下一步");
}
async function toTest(d) {
  await toPaired(d);
  await fillProfile();
  await until(() => expect(text()).toContain("能回复谁"));
  press("下一步");
  await until(() => expect(within(page()).getByRole("button", { name: "知道了" })).toBeTruthy());
  press("知道了");
}
/** No raw code of a refusal reaches the page. */
const noRawCode = () => {
  for (const code of ["not_found", "expired", "void", "agent_offline", "self_check_failed", "internal", "agent_limit", "handle_taken", "agent_mystery"]) expect(text()).not.toContain(code);
};

describe("(1) the product", () => {
  it("only Claude Code (the products of V1_PRODUCTS) is listed: no hosted assistants, no other product — hidden, not greyed", () => {
    openCard();
    const listed = [...page().querySelectorAll(".member-rows strong")].map((x) => x.textContent);
    expect(listed).toEqual(["Claude Code"]);
    expect(within(page()).queryAllByRole("tab")).toHaveLength(0);
    // For whom it is, before anything is pressed; gone once one is chosen.
    expect(page().querySelector(".page-body > p.muted").textContent).toBe("给电脑上已经装了这些 Agent 的人用，要在那台电脑上设置。");
    for (const hidden of ["一直在线的助手", "Codex", "OpenCode", "Antigravity", "DeepSeek Harness", "Hermes", "Grok", "预览"]) expect(text()).not.toContain(hidden);
  });
});

describe("(2) the code and the one line to run", () => {
  it("open: one code asked for; the one line with this site — the code NOT in it (EXT-3: typed at the computer's prompt, never in a shell's history) but shown beside it; a copy button that copies exactly the line; nothing bound", async () => {
    const d = openCard(double({ views: [open] }));
    press("Claude Code");
    await until(() => expect(text()).toContain(CONNECT_COMMAND()));
    expect(text()).not.toContain(CONNECT_COPY.localHow);
    expect(d.sent.filter(([k]) => k === "pair")).toEqual([["pair", null]]);
    // (Runnable as shown, from any folder, the same in PowerShell, zsh and bash: where a browser puts a download, no placeholder in it.)
    expect(CONNECT_COMMAND()).toBe(`node "$HOME/Downloads/haiyo-connect.mjs" --site ${window.location.origin} --pair`);
    expect(CONNECT_COMMAND()).not.toMatch(/[<>]/);
    expect(document.querySelector(".connect-command").textContent).not.toContain(CODE);
    expect(document.querySelector(".connect-code").textContent).toBe(`配对码：${CODE}`);
    expect(text()).toContain(CONNECT_COPY.run);
    expect(CONNECT_COPY.run).toContain("配对码");
    // The program itself, from this very site: one file, its name the line's — and what the line needs, said under it.
    const program = within(page()).getByRole("link", { name: "下载 haiyo-connect" });
    expect([program.getAttribute("href"), program.getAttribute("download")]).toEqual(["/haiyo-connect.mjs", "haiyo-connect.mjs"]);
    expect(text()).toContain(CONNECT_COPY.needs);
    expect(text()).not.toContain("代码所在的文件夹");
    expect(text()).toContain("配对码 10 分钟内有效，只能用一次。");
    expect(within(page()).getByRole("status").textContent).toContain(CONNECT_COPY.waiting);
    press("复制");
    await flush();
    expect(clipboard).toHaveBeenCalledWith(CONNECT_COMMAND());
    expect(text()).toContain(CONNECT_COPY.copied);
    expect(d.sent.some(([k]) => k === "confirm")).toBe(false);
  });

  it("Node.js, which the line needs, is one press away: the official download (a computer without it has nothing to run the line)", async () => {
    openCard(double({ views: [open] }));
    press("Claude Code");
    await until(() => expect(text()).toContain(CONNECT_COMMAND()));
    const node = within(page()).getByRole("link", { name: CONNECT_COPY.getNode });
    expect(node.getAttribute("href")).toBe("https://nodejs.org/");
    expect(text()).toContain(CONNECT_COPY.elsewhere);
  });

  it("a site that hands out no connector (review BLOCK 7: its distribution switch off, the default): no download — the card says plainly that it is for testers and how they run it, from Haiyo's code", async () => {
    const d = openCard(double({ views: [open] }), undefined, false);
    press("Claude Code");
    const line = CONNECT_COMMAND(undefined, false);
    expect(line).toBe(`node app/connector/bin/haiyo-connect.mjs --site ${window.location.origin} --pair`);
    await until(() => expect(document.querySelector(".connect-command").textContent).toBe(line));
    expect(text()).toContain(CONNECT_COPY.runTester);
    expect(CONNECT_COPY.runTester).toContain("还没有公开下载");
    expect(CONNECT_COPY.runTester).toContain("代码所在的文件夹");
    expect(within(page()).queryByRole("link", { name: "下载 haiyo-connect" })).toBeNull();
    expect(page().querySelector("a[download]")).toBeNull();
    expect(text()).not.toContain(CONNECT_COPY.elsewhere);
    expect(within(page()).getByRole("link", { name: CONNECT_COPY.getNode })).toBeTruthy();
    press("复制");
    await flush();
    expect(clipboard).toHaveBeenCalledWith(line);
    expect(d.sent.filter(([k]) => k === "pair")).toEqual([["pair", null]]);
  });

  it("without a word from the site, nothing is offered to download (the store's last read: none yet)", async () => {
    render(
      <StoreProvider>
        <ConnectAgent routes={double({ views: [open] }).routes} pollMs={0} />
      </StoreProvider>,
    );
    press("Claude Code");
    await until(() => expect(document.querySelector(".connect-command").textContent).toBe(CONNECT_COMMAND(undefined, false)));
    expect(page().querySelector("a[download]")).toBeNull();
  });

  it("a copy the browser refuses says how to copy it by hand", async () => {
    clipboard.mockRejectedValue(new Error("denied"));
    document.execCommand = () => false;
    openCard(double({ views: [open] }));
    press("Claude Code");
    await until(() => expect(text()).toContain(CONNECT_COMMAND()));
    press("复制");
    await until(() => expect(text()).toContain(CONNECT_COPY.copyFailed));
  });

  it("a code that cannot be had says why, with a way on", async () => {
    const d = double();
    d.routes.pair = async () => {
      throw refused("internal", 500);
    };
    openCard(d);
    press("Claude Code");
    await until(() => expect(page().querySelector('[role="alert"]')).not.toBeNull());
    expect(within(page()).getByRole("button", { name: "重新获取配对码" })).toBeTruthy();
    noRawCode();
  });
});

describe("(3) the machine's name and the same six digits; 确认 sends them", () => {
  it("claimed: the machine's name and its system, the six digits the computer shows; 确认 sends `check`, nothing before", async () => {
    const d = openCard();
    press("Claude Code");
    await until(() => expect(text()).toContain("电脑上显示的是 048213 吗？把「Mei 的笔记本 · Windows」连接到你的账号？"));
    expect(page().querySelector(".connect-digits").textContent).toBe("048213");
    // (The one line and the code are not shown once the code is claimed.)
    expect(text()).not.toContain(CONNECT_COMMAND());
    expect(text()).not.toContain(CODE);
    expect(d.sent.some(([k]) => k === "confirm")).toBe(false);
    press("确认");
    // (Connector-several-products §2) Claude Code chosen: no product named — what both the site before products and the one with them bind
    // then, so a page left open across a service taken back still confirms.
    await until(() => expect(d.sent.find(([k]) => k === "confirm")).toEqual(["confirm", CODE, { check: "048213" }]));
  });

  it("a 确认 answered after 返回 moves nothing on: the card stays where 返回 took it, and the next pairing is its own (W12fin, last line)", async () => {
    let answer;
    const OLD = "00000000-0000-4000-8000-00000000cc08";
    const d = openCard(double({ confirm: () => new Promise((resolve) => (answer = () => resolve({ connectionId: OLD }))) }));
    press("Claude Code");
    await until(() => expect(text()).toContain("电脑上显示的是"));
    press("确认");
    await flush();
    press("返回");
    await until(() => expect(within(page()).getByRole("button", { name: "Claude Code" })).toBeTruthy());
    answer();
    await until(() => expect(within(page()).getByRole("button", { name: "Claude Code" })).toBeTruthy());
    expect(page().querySelector("form")).toBeNull();
    // A new pairing: its own code, asked about until its own 确认 — the old one's answer moved nothing on.
    press("Claude Code");
    await until(() => expect(text()).toContain("电脑上显示的是"));
    expect(d.sent.filter(([k]) => k === "pair")).toHaveLength(2);
    expect(d.sent.at(-1)).toEqual(["pairing", CODE2]);
    expect(page().querySelector("form")).toBeNull();
  });

  it("confirmed: the connection made is read from the pairing when 确认's answer does not carry it, and the Agent is made on it", async () => {
    const d = openCard();
    await toPaired(d);
    expect(d.sent.filter(([k, code]) => k === "pairing" && code === CODE).length).toBeGreaterThan(1);
    await fillProfile();
    await until(() => expect(text()).toContain("能回复谁"));
    press("下一步");
    press("知道了");
    await until(() => expect(d.sent.find(([k]) => k === "create")?.[1].connectionId).toBe(CONN));
  });

  it("…and from 确认's answer when it carries it", async () => {
    const OTHER = "00000000-0000-4000-8000-00000000cc07";
    const d = openCard(double({ confirm: () => ({ connectionId: OTHER }) }));
    await toPaired(d);
    await fillProfile();
    await until(() => expect(text()).toContain("能回复谁"));
    press("下一步");
    press("知道了");
    await until(() => expect(d.sent.find(([k]) => k === "create")?.[1].connectionId).toBe(OTHER));
  });

  it("a wrong check refused (the code is void with it): one plain sentence, 确认 gone, a new code offered — no raw code", async () => {
    const d = openCard(double({ confirm: () => Promise.reject(refused("not_found", 404)) }));
    press("Claude Code");
    await until(() => expect(text()).toContain("电脑上显示的是"));
    press("确认");
    await until(() => expect(text()).toContain(CONNECT_COPY.confirmRefused));
    expect(within(page()).queryByRole("button", { name: "确认" })).toBeNull();
    expect(page().querySelector("form")).toBeNull();
    noRawCode();
    press("重新获取配对码");
    await until(() => expect(d.sent.filter(([k]) => k === "pair")).toHaveLength(2));
    expect(d.sent.some(([k, code]) => k === "pairing" && code === CODE2)).toBe(true);
    expect(text()).not.toContain(CONNECT_COPY.confirmRefused);
  });

  it("a 确认 that fails for another reason keeps the claim: said, and 确认 can be pressed again", async () => {
    let first = true;
    const d = openCard(double({ confirm: () => (first ? ((first = false), Promise.reject(refused("internal", 500))) : { connectionId: CONN }) }));
    press("Claude Code");
    await until(() => expect(text()).toContain("电脑上显示的是"));
    press("确认");
    await until(() => expect(page().querySelector('[role="alert"]')).not.toBeNull());
    noRawCode();
    press("确认");
    await until(() => expect(page().querySelector("form")).not.toBeNull());
    expect(d.sent.filter(([k]) => k === "confirm")).toHaveLength(2);
  });

  it("a 确认 whose answer was lost (it bound, the response dropped): the pairing is read once, and confirmed it goes on — never a second 确认", async () => {
    for (const lostAnswer of [new TypeError("Failed to fetch"), refused("internal", 502)]) {
      const d = double();
      d.routes.confirm = async (code, body) => {
        d.sent.push(["confirm", code, body]);
        // (The service bound it; what came back never arrived.)
        d.routes.pairing = async (c) => (d.sent.push(["pairing", c]), confirmed);
        throw lostAnswer;
      };
      openCard(d);
      press("Claude Code");
      await until(() => expect(text()).toContain("电脑上显示的是"));
      press("确认");
      await until(() => expect(page().querySelector("form")).not.toBeNull());
      expect(d.sent.filter(([k]) => k === "confirm")).toHaveLength(1);
      expect(text()).not.toContain(CONNECT_COPY.confirmRefused);
      await fillProfile();
      await until(() => expect(text()).toContain("能回复谁"));
      press("下一步");
      press("知道了");
      await until(() => expect(d.sent.find(([k]) => k === "create")?.[1].connectionId).toBe(CONN));
      cleanup();
    }
  });

  it("a code claimed twice (void) says so and offers a new one", async () => {
    const d = openCard(double({ views: [open, { state: "void", claim: null, connectionId: null }] }));
    press("Claude Code");
    await until(() => expect(text()).toContain(CONNECT_COPY.void));
    press("重新获取配对码");
    await until(() => expect(d.sent.filter(([k]) => k === "pair")).toHaveLength(2));
  });

  it("an expired code says so and offers a new one", async () => {
    const d = openCard(double({ views: [open, { state: "expired", claim: null, connectionId: null }] }));
    press("Claude Code");
    await until(() => expect(text()).toContain(CONNECT_COPY.expired));
    press("重新获取配对码");
    await until(() => expect(d.sent.filter(([k]) => k === "pair")).toHaveLength(2));
    noRawCode();
  });

  it("a computer that has no Claude Code: said before anything is bound, no 确认", async () => {
    const d = openCard(double({ views: [open, claimed({ products: [] })] }));
    press("Claude Code");
    await until(() => expect(text()).toContain("「Mei 的笔记本」上没有找到 Claude Code。请先在这台电脑上装好 Claude Code，再重新获取配对码。"));
    expect(within(page()).queryByRole("button", { name: "确认" })).toBeNull();
    expect(d.sent.some(([k]) => k === "confirm")).toBe(false);
  });

  it("不是: nothing is bound, a new code is asked for, and it says so", async () => {
    const d = openCard();
    press("Claude Code");
    await until(() => expect(text()).toContain("电脑上显示的是"));
    press("不是");
    await until(() => expect(d.sent.filter(([k]) => k === "pair")).toHaveLength(2));
    expect(text()).toContain(CONNECT_COPY.notThis);
    expect(d.sent.some(([k]) => k === "confirm")).toBe(false);
  });
});

describe("pairing an Agent that exists again (重新连接)", () => {
  it("the code is asked for that Agent; 确认 sends the check and reports the machine", async () => {
    const d = double();
    const onPaired = vi.fn();
    render(
      <StoreProvider>
        <div className="connect-agent">
          <PairingStep product="claude_code" agentId={AG} routes={d.routes} pollMs={0} onPaired={onPaired} />
        </div>
      </StoreProvider>,
    );
    await until(() => expect(text()).toContain("电脑上显示的是 048213 吗？"));
    expect(d.sent[0]).toEqual(["pair", AG]);
    press("确认");
    await until(() => expect(onPaired).toHaveBeenCalledWith({ connectionId: CONN, machine: "Mei 的笔记本", os: "windows" }));
    expect(d.sent.find(([k]) => k === "confirm")).toEqual(["confirm", CODE, { check: "048213" }]);
  });

  it("an Agent of another product: 确认 names it (the site binds the connection to it)", async () => {
    const d = double({ views: [open, claimed({ products: ["codex"] })] });
    const onPaired = vi.fn();
    render(
      <StoreProvider>
        <div className="connect-agent">
          <PairingStep product="codex" agentId={AG} routes={d.routes} pollMs={0} onPaired={onPaired} />
        </div>
      </StoreProvider>,
    );
    await until(() => expect(text()).toContain("电脑上显示的是 048213 吗？"));
    press("确认");
    await until(() => expect(onPaired).toHaveBeenCalledWith({ connectionId: CONN, machine: "Mei 的笔记本", os: "windows" }));
    expect(d.sent.find(([k]) => k === "confirm")).toEqual(["confirm", CODE, { check: "048213", product: "codex" }]);
  });
});

describe("the profile, what it may answer, the notice, the test turn", () => {
  it("the profile's limits are any Agent's, from the one place that has them (W1): too long an intro or field is said in the same words", async () => {
    const d = openCard();
    await toPaired(d);
    fireEvent.change(within(page()).getByLabelText("名称"), { target: { value: "代码助手" } });
    fireEvent.change(within(page()).getByLabelText("简介"), { target: { value: "字".repeat(INTRO_MAX + 1) } });
    fireEvent.change(within(page()).getByLabelText("擅长领域"), { target: { value: "字".repeat(FIELD_MAX + 1) } });
    press("下一步");
    await flush();
    expect(text()).toContain(profileProblems({ intro: "字".repeat(INTRO_MAX + 1) }).intro);
    expect(text()).toContain(profileProblems({ field: "字".repeat(FIELD_MAX + 1) }).field);
    expect(profileProblems({ intro: "字".repeat(INTRO_MAX), field: "字".repeat(FIELD_MAX) })).toEqual({ intro: "", field: "", persona: "" });
  });

  it("a subscription, 全部功能: what that means said plainly; the Agent made with exactly what creation takes; the test turn waiting, then 可回复", async () => {
    const d = openCard(double({ tests: [{ state: "waiting", code: null }, { state: "waiting", code: null }, { state: "answered", code: null }] }));
    await toPaired(d);
    // (The profile asks for nothing creation does not take: no memory switches.)
    expect(within(page()).queryAllByRole("switch")).toHaveLength(0);
    await fillProfile();
    await until(() => expect(text()).toContain("能回复谁"));
    // (No billing question: Claude Code is offered on a subscription only in this version.)
    expect(text()).not.toContain("用什么付费");
    expect(text()).toContain("全部功能");
    // (Not the reduced form's words: neither 仅主人 nor its line, nor what 仅主人 means.)
    expect(text()).not.toContain("仅主人");
    expect(text()).not.toContain("暂时只回复主人");
    expect(text()).not.toContain(CONNECT_COPY.ownerOnlyHow("代码助手", "Claude Code", "Anthropic"));
    const how = CONNECT_COPY.fullHow("代码助手", "Claude Code", "Anthropic");
    expect(text()).toContain(how);
    // (§8.2 said plainly, by the Agent's name: the owner answered at once; anyone else first a 留言, answered once the owner agrees; why.)
    expect(how).toContain("你找 代码助手，代码助手 直接回复。");
    expect(how).toContain("别人找 代码助手（在群里 @代码助手，或单独给 代码助手 发消息），会先给你留言");
    expect(how).toContain("同意后，代码助手 再回复。");
    expect(how).toContain("Anthropic 不允许把订阅给别人用，违反可能被封号。");
    expect(how).not.toContain("它");
    press("下一步");
    await until(() => expect(text()).toContain(CONNECT_COPY.connected("代码助手", "Claude Code", "Anthropic")));
    expect(d.sent.some(([k]) => k === "create")).toBe(false);
    press("知道了");
    // (The clock is not moved: the turn is still waiting.)
    await flush();
    expect(text()).toContain(CONNECT_COPY.testing);
    expect(d.sent.find(([k]) => k === "create")[1]).toEqual({ connectionId: CONN, product: "claude_code", billing: "subscription", namePart: "coder", name: "代码助手" });
    expect(d.sent).toContainEqual(["test", AG]);
    await until(() => expect(text()).toContain("✓ 连接好了，代码助手 可回复。"));
    expect(d.sent.filter(([k]) => k === "testRun")).toHaveLength(3);
    expect(within(page()).getByRole("button", { name: "进入会话" })).toBeTruthy();
    // (Once paired, the line that brings it back online needs no code: the first one's code is spent.)
    expect(CONNECT_RESTART_COMMAND()).toBe(`node "$HOME/Downloads/haiyo-connect.mjs" --site ${window.location.origin}`);
    // (The file lost, or too old: here again.)
    expect(within(page()).getByRole("link", { name: "重新下载 haiyo-connect" }).getAttribute("href")).toBe("/haiyo-connect.mjs");
    expect(page().querySelector(".connect-command").textContent).toBe(CONNECT_RESTART_COMMAND());
    expect(text()).toContain(CONNECT_COPY.restart("代码助手"));
    expect(text()).not.toContain(CODE);
  });

  it("the card never offers 定时处理, and no copy calls the Agent 「它」", async () => {
    const d = openCard();
    await toPaired(d);
    await fillProfile();
    await until(() => expect(text()).toContain("能回复谁"));
    expect(text()).not.toContain("它");
    press("下一步");
    await until(() => expect(text()).toContain("代码助手 由你自己的 Claude Code 回复"));
    expect(text()).not.toContain("它");
    expect(text()).not.toContain("定时处理");
  });

  it("failed with a code the site knows: why, in one sentence, and what to do; 重试 sends a new test turn", async () => {
    const d = openCard(double({ tests: [{ state: "failed", code: "agent_offline" }, { state: "answered", code: null }] }));
    await toTest(d);
    await until(() => expect(text()).toContain("你的电脑一直不在线，代码助手 这次没有回复。"));
    expect(text()).toContain(CONNECT_COPY.testNext);
    // (A window closed meanwhile is opened again by the line with no code — never the first one, whose code is spent.)
    expect(page().querySelector(".connect-command").textContent).toBe(CONNECT_RESTART_COMMAND());
    noRawCode();
    press("重试");
    await until(() => expect(text()).toContain("✓ 连接好了，代码助手 可回复。"));
    expect(d.sent.filter(([k]) => k === "test")).toHaveLength(2);
  });

  it("failed because nobody is logged in there, or the plan is used up: that, with its own next step — never to look whether the window is open", async () => {
    for (const [code, said] of [
      ["agent_signed_out", "电脑上的 Claude Code 还没有登录，或者登录过期了"],
      ["agent_used_up", "你的 Claude Code 到了用量上限"],
      ["agent_config", "Claude Code 的设置有问题"],
    ]) {
      const d = openCard(double({ tests: [{ state: "failed", code }] }));
      await toTest(d);
      await until(() => expect(text()).toContain(said));
      expect(text()).not.toContain(CONNECT_COPY.testNext);
      cleanup();
    }
  });

  it("failed because the computer's check did not pass (self_check_failed): said plainly, with what to do", async () => {
    const d = openCard(double({ tests: [{ state: "failed", code: "self_check_failed" }] }));
    await toTest(d);
    await until(() => expect(text()).toContain(CONNECT_COPY.selfCheckFailed("代码助手", "Claude Code")));
    noRawCode();
  });

  it("failed with a code the card does not know, or none: the plain sentence and what to do — never the code", async () => {
    for (const code of ["agent_mystery", null]) {
      const d = openCard(double({ tests: [{ state: "failed", code }] }));
      await toTest(d);
      await until(() => expect(text()).toContain(CONNECT_COPY.testFailed));
      expect(text()).toContain(CONNECT_COPY.testNext);
      noRawCode();
      cleanup();
    }
  });

  it("a read of the test turn refused: said, and 重试 reads the same run again — no second test turn", async () => {
    const d = openCard(double({ tests: [{ state: "waiting", code: null }, refused("internal", 500), { state: "answered", code: null }] }));
    await toTest(d);
    await until(() => expect(page().querySelector('[aria-label="测试"] [role="alert"]')).not.toBeNull());
    noRawCode();
    press("重试");
    await until(() => expect(text()).toContain("可回复"));
    expect(d.sent.filter(([k]) => k === "test")).toHaveLength(1);
    expect(d.sent.filter(([k]) => k === "testRun").map(([, runId]) => runId)).toEqual(["r1", "r1", "r1"]);
  });

  it("a refused creation says why as creating any Agent says it, and stays; an account name taken goes back to the profile", async () => {
    const d = openCard(double({ create: () => Promise.reject(refused("agent_limit")) }));
    await toTest(d);
    await until(() => expect(text()).toContain("你的 Agent 数量已达到当前档位的上限。"));
    expect(d.sent.some(([k]) => k === "test")).toBe(false);
    noRawCode();
    cleanup();
    const d2 = openCard(double({ create: () => Promise.reject(refused("handle_taken")) }));
    await toTest(d2);
    await until(() => expect(page().querySelector("form")).not.toBeNull());
    expect(text()).toContain("你已经有一个用这个账号名的 Agent 了，请换一个。");
  });

  it("the profile keeps an Agent's rules: no name, no next step", async () => {
    const d = openCard();
    await toPaired(d);
    press("下一步");
    expect(page().querySelector("form")).not.toBeNull();
    expect(text()).not.toContain("能回复谁");
  });
});

describe("what the card offers is the site's (key billing D8)", () => {
  it("each product it knows, with the billings and forms the site sends; nothing else; a site that says nothing: a subscription, as before", () => {
    expect(offeredFrom(WITH_KEY)).toEqual([{ product: "claude_code", forms: { subscription: "full", key: "full" }, vendor: "Anthropic", processor: "Anthropic", via: "terminal" }]);
    // Codex, known since 2026-12-11: shown when the site offers it, with OpenAI as its vendor and processor.
    expect(offeredFrom(WITH_CODEX)).toEqual([
      { product: "claude_code", forms: { subscription: "full", key: "full" }, vendor: "Anthropic", processor: "Anthropic", via: "terminal" },
      { product: "codex", forms: { subscription: "full" }, vendor: "OpenAI", processor: "OpenAI", via: "terminal" },
    ]);
    // DeepSeek Harness, known since 2026-12-11: connected through its desktop plugin; its processor the route the owner picked there.
    expect(offeredFrom(WITH_DSH).at(-1)).toEqual({
      product: "deepseek_harness",
      forms: { subscription: "full" },
      vendor: "DeepSeek Harness",
      processor: "你在 DeepSeek Harness 里选的模型服务商",
      via: "plugin",
    });
    expect(offeredFrom([{ product: "opencode", forms: { subscription: "full" } }, { product: "claude_code", forms: { key: "unconfined", vendor: "full" } }, null])).toEqual([]);
    expect(offeredFrom(null)).toEqual([{ product: "claude_code", forms: { subscription: "full" }, vendor: "Anthropic", processor: "Anthropic", via: "terminal" }]);
  });
});

describe("Codex on a subscription alone (the site's FORMS since 2026-12-11)", () => {
  it("listed beside Claude Code; 确认 names Codex; no billing question; 全部功能 in Codex's and OpenAI's words; nothing of a key anywhere; made on the subscription", async () => {
    const d = openCard(double({ views: [open, claimed({ products: ["claude_code", "codex"] })] }), WITH_CODEX);
    expect([...page().querySelectorAll(".member-rows strong")].map((x) => x.textContent)).toEqual(["Claude Code", "Codex"]);
    const noKey = () => expect(text()).not.toMatch(/key/i);
    press("Codex");
    await until(() => expect(text()).toContain("电脑上显示的是"));
    expect(text()).toContain("连接 Codex");
    noKey();
    press("确认");
    await until(() => expect(page().querySelector("form")).not.toBeNull());
    expect(d.sent.find(([k]) => k === "confirm")).toEqual(["confirm", CODE, { check: "048213", product: "codex" }]);
    await fillProfile();
    // One billing offered: no question — straight to what it may answer.
    await until(() => expect(text()).toContain("能回复谁"));
    expect(text()).not.toContain(CONNECT_COPY.billingQuestion("代码助手"));
    expect(text()).toContain("全部功能");
    expect(text()).toContain(CONNECT_COPY.fullHow("代码助手", "Codex", "OpenAI"));
    noKey();
    press("下一步");
    await until(() => expect(text()).toContain(CONNECT_COPY.connected("代码助手", "Codex", "OpenAI")));
    noKey();
    press("知道了");
    await until(() => expect(text()).toContain(CONNECT_COPY.done("代码助手")));
    expect(d.sent.find(([k]) => k === "create")).toEqual(["create", { connectionId: CONN, product: "codex", billing: "subscription", namePart: "coder", name: "代码助手" }]);
    // The line that brings the computer back: without --key.
    expect(page().querySelector(".connect-command").textContent).toBe(CONNECT_RESTART_COMMAND());
    noKey();
  });
});

describe("DeepSeek Harness, connected through its desktop plugin (the site's FORMS since 2026-12-11; docs/design/2026-12-11-dsh-desktop-plugin.md)", () => {
  const DSH = "DeepSeek Harness";
  const words = connectCopyOf("deepseek_harness");
  /** Nothing of a terminal anywhere on the card: no command block, no copy button, no line, window or terminal named. */
  const noTerminal = () => {
    expect(page().querySelector(".connect-command")).toBeNull();
    expect(within(page()).queryByRole("button", { name: "复制" })).toBeNull();
    expect(text()).not.toMatch(/终端|窗口|那一行|新的一行|Ctrl\+C|haiyo-connect|node app/);
  };
  const plugin = (views = [open, claimed({ products: ["deepseek_harness"] })], tests = undefined) =>
    openCard(double({ views, ...(tests ? { tests } : {}) }), WITH_DSH);
  async function toDshTest(d) {
    press(DSH);
    await until(() => expect(text()).toContain("电脑上显示的是"));
    press("确认");
    await until(() => expect(page().querySelector("form")).not.toBeNull());
    await fillProfile();
    await until(() => expect(text()).toContain("能回复谁"));
    press("下一步");
    await until(() => expect(within(page()).getByRole("button", { name: "知道了" })).toBeTruthy());
    press("知道了");
    return d;
  }

  it("its lines, as the owner reads them: where in the app the code is typed, what keeps the Agent online, what it means — none of a terminal", () => {
    expect(connectsVia("deepseek_harness")).toBe("plugin");
    expect(words.run).toBe(
      `在电脑上打开 DeepSeek Harness，在左边点「${PRODUCT_NAME}」（没有的话先在「插件市场」里装上 ${PRODUCT_NAME} 插件），点「连接 ${PRODUCT_NAME}」，输入下面的配对码，然后会显示 6 位数字：`,
    );
    expect(words.waiting).toBe("等你在 DeepSeek Harness 里输入配对码…");
    const again = `请重新获取配对码，再在 DeepSeek Harness 的 ${PRODUCT_NAME} 页面里输入新的配对码。`;
    for (const k of ["expired", "void", "confirmRefused", "notThis"]) expect(words[k].endsWith(again)).toBe(true);
    expect(words.expired).toBe(`配对码已过期。${again}`);
    expect(words.restart("代码助手")).toBe("代码助手 在 DeepSeek Harness 开着时在线。电脑上的 DeepSeek Harness 关掉了，重新打开它就行，不用再配对。");
    expect(words.fullHow("代码助手")).toBe(
      `代码助手 用你自己的 DeepSeek Harness 回复（你在 ${PRODUCT_NAME} 插件页面里选的那条模型线路）。你找 代码助手，代码助手 直接回复。别人找 代码助手（在群里 @代码助手，或单独给 代码助手 发消息），会先给你留言，你在 代码助手 的「留言」里同意后，代码助手 再回复。DeepSeek Harness 的条款不允许把服务借给别人用。`,
    );
    expect(words.fullHow("代码助手")).not.toMatch(/订阅|封号/);
    // The notice at connect: the processor is a phrase, read straight after 交给; no memory of the app's (a run leaves nothing there).
    const notice = words.connected("代码助手", DSH, "你在 DeepSeek Harness 里选的模型服务商");
    expect(notice).toContain("代码助手 读到的内容会交给你在 DeepSeek Harness 里选的模型服务商；");
    expect(notice).not.toContain("也可能有自己的记忆");
    // Every line it may say, by the Agent's name, of no terminal.
    const lines = [
      ...["run", "waiting", "expired", "void", "confirmRefused", "notThis", "testNext"].map((k) => words[k]),
      ...["restart", "fullHow", "selfCheckFailed", "selfCheckFailedNow"].map((k) => words[k]("代码助手", DSH)),
      notice,
    ];
    for (const line of lines) expect(line).not.toMatch(/终端|窗口|那一行|新的一行|Ctrl\+C/);
    // (「它」 is said only of the app — 重新打开它 — and of the code, as for every product — 也用了它 — never of the Agent.)
    for (const line of lines) expect(line.replace("重新打开它", "").replace("也用了它", "")).not.toContain("它");
  });

  it("listed third; the code and where to type it — no line, no copy button; 确认 names DeepSeek Harness; 全部功能 in its words; the notice; made on the subscription; back online by opening the app", async () => {
    // Open: the code to type in the plugin's page, how long it holds, what the card waits for — no line, no copy button.
    plugin([open]);
    expect([...page().querySelectorAll(".member-rows strong")].map((x) => x.textContent)).toEqual(["Claude Code", "Codex", DSH]);
    press(DSH);
    await until(() => expect(text()).toContain(words.run));
    expect(text()).toContain(`连接 ${DSH}`);
    expect(document.querySelector(".connect-code").textContent).toBe(`配对码：${CODE}`);
    expect(text()).toContain(CONNECT_COPY.codeValid);
    expect(within(page()).getByRole("status").textContent).toContain(words.waiting);
    noTerminal();
    cleanup();
    const d = plugin();
    press(DSH);
    await until(() => expect(text()).toContain("电脑上显示的是 048213 吗？"));
    noTerminal();
    press("确认");
    await until(() => expect(page().querySelector("form")).not.toBeNull());
    expect(d.sent.find(([k]) => k === "confirm")).toEqual(["confirm", CODE, { check: "048213", product: "deepseek_harness" }]);
    await fillProfile();
    // One billing offered: no question — straight to what it may answer.
    await until(() => expect(text()).toContain("能回复谁"));
    expect(text()).not.toContain(CONNECT_COPY.billingQuestion("代码助手"));
    expect(text()).toContain("全部功能");
    expect(text()).toContain(words.fullHow("代码助手"));
    expect(text()).not.toContain(CONNECT_COPY.fullHow("代码助手", DSH, "DeepSeek Harness"));
    expect(text()).not.toMatch(/订阅|封号|key/i);
    expect(text()).not.toContain("它");
    noTerminal();
    press("下一步");
    await until(() => expect(text()).toContain(words.connected("代码助手", DSH, "你在 DeepSeek Harness 里选的模型服务商")));
    expect(text()).not.toContain("它");
    noTerminal();
    press("知道了");
    await until(() => expect(text()).toContain(CONNECT_COPY.done("代码助手")));
    // (The plugin page's own chat, its box left ticked: sent as shown.)
    expect(d.sent.find(([k]) => k === "create")).toEqual(["create", { connectionId: CONN, product: "deepseek_harness", billing: "subscription", namePart: "coder", name: "代码助手", ownerChat: true }]);
    // What brings it back online: the app opened again — no line.
    expect(page().querySelector(".connect-restart").textContent).toBe(words.restart("代码助手"));
    expect(text()).not.toContain(CONNECT_COPY.restart("代码助手"));
    noTerminal();
  });

  it("a test turn that got no answer: why, then to check the app is open — no line; 重试 sends a new one", async () => {
    const d = await toDshTest(plugin(undefined, [{ state: "failed", code: "agent_offline" }, { state: "answered", code: null }]));
    await until(() => expect(text()).toContain(`你的电脑一直不在线，代码助手 这次没有回复。${words.testNext}`));
    expect(words.testNext).toBe("请确认电脑上的 DeepSeek Harness 还开着，再按「重试」。");
    expect(text()).toContain(words.restart("代码助手"));
    expect(text()).not.toContain(CONNECT_COPY.testNext);
    noTerminal();
    press("重试");
    await until(() => expect(text()).toContain("✓ 连接好了，代码助手 可回复。"));
    expect(d.sent.filter(([k]) => k === "test")).toHaveLength(2);
  });

  it("a safety check it never makes (the command line's), were it reported: said in the plugin's way — still no line", async () => {
    await toDshTest(plugin(undefined, [{ state: "failed", code: "self_check_failed" }]));
    await until(() => expect(text()).toContain(words.selfCheckFailed("代码助手", DSH)));
    expect(text()).not.toContain(CONNECT_COPY.selfCheckFailed("代码助手", DSH));
    noTerminal();
  });

  it("a code that is lost — expired, claimed twice, a 确认 refused, 不是 — is said with where to type a new one, never a line to run", async () => {
    plugin([open, { state: "expired", claim: null, connectionId: null }]);
    press(DSH);
    await until(() => expect(text()).toContain(words.expired));
    noTerminal();
    cleanup();
    plugin([open, { state: "void", claim: null, connectionId: null }]);
    press(DSH);
    await until(() => expect(text()).toContain(words.void));
    noTerminal();
    cleanup();
    const refusedOne = openCard(double({ views: [open, claimed({ products: ["deepseek_harness"] })], confirm: () => Promise.reject(refused("not_found", 404)) }), WITH_DSH);
    press(DSH);
    await until(() => expect(text()).toContain("电脑上显示的是"));
    press("确认");
    await until(() => expect(text()).toContain(words.confirmRefused));
    expect(refusedOne.sent.filter(([k]) => k === "confirm")).toHaveLength(1);
    noTerminal();
    cleanup();
    const notMine = plugin();
    press(DSH);
    await until(() => expect(text()).toContain("电脑上显示的是"));
    press("不是");
    await until(() => expect(notMine.sent.filter(([k]) => k === "pair")).toHaveLength(2));
    expect(text()).toContain(words.notThis);
    noTerminal();
  });

  it("paired again (the 连接 card's 重新连接): where to type the code, no line; 确认 names DeepSeek Harness", async () => {
    const d = double({ views: [open, claimed({ products: ["deepseek_harness"] })] });
    const onPaired = vi.fn();
    render(
      <StoreProvider>
        <div className="connect-agent">
          <PairingStep product="deepseek_harness" agentId={AG} routes={d.routes} pollMs={0} onPaired={onPaired} />
        </div>
      </StoreProvider>,
    );
    // (Before the first ask: the code and where to type it.)
    await flush();
    expect(text()).toContain(words.run);
    expect(text()).toContain(`配对码：${CODE}`);
    noTerminal();
    await until(() => expect(text()).toContain("电脑上显示的是 048213 吗？"));
    press("确认");
    // (The plugin page's own chat asked on this 确认 too — its box left ticked: sent, and reported, as shown.)
    await until(() => expect(onPaired).toHaveBeenCalledWith({ connectionId: CONN, machine: "Mei 的笔记本", os: "windows", ownerChat: true }));
    expect(d.sent.find(([k]) => k === "confirm")).toEqual(["confirm", CODE, { check: "048213", product: "deepseek_harness", ownerChat: true }]);
  });

  describe("its page's own chat (docs/design/2026-12-11-dsh-plugin-own-chat.md): one ticked box, sent as shown", () => {
    const LINE = "允许 DeepSeek Harness 查看和发送你和 代码助手 的单聊，并把你在那里和 代码助手 的对话同步到这里";
    const box = () => within(page()).queryByRole("checkbox", { name: LINE });

    it("its line: the product by its label, the Agent by its name; the command-line products have none", () => {
      expect(words.ownerChat("代码助手")).toBe(LINE);
      expect(connectCopyOf("codex").ownerChat).toBeUndefined();
      expect(CONNECT_COPY.ownerChat).toBeUndefined();
    });

    it("on the last step before the Agent is made, ticked; unticked, creation says so — and only there", async () => {
      const d = plugin();
      press(DSH);
      await until(() => expect(text()).toContain("电脑上显示的是"));
      // (A new connection's 确认: not asked there — the Agent does not exist yet.)
      expect(box()).toBeNull();
      press("确认");
      await until(() => expect(page().querySelector("form")).not.toBeNull());
      expect(d.sent.find(([k]) => k === "confirm")[2]).toEqual({ check: "048213", product: "deepseek_harness" });
      await fillProfile();
      await until(() => expect(text()).toContain("能回复谁"));
      expect(box()).toBeNull();
      press("下一步");
      await until(() => expect(box()).not.toBeNull());
      expect(box().checked).toBe(true);
      fireEvent.click(box());
      expect(box().checked).toBe(false);
      press("知道了");
      await until(() => expect(text()).toContain(CONNECT_COPY.done("代码助手")));
      expect(d.sent.find(([k]) => k === "create")[1]).toEqual({ connectionId: CONN, product: "deepseek_harness", billing: "subscription", namePart: "coder", name: "代码助手", ownerChat: false });
    });

    it("on the 确认 of pairing it again: the same line by the Agent's name, ticked; unticked, 确认 carries false", async () => {
      const d = double({ views: [open, claimed({ products: ["deepseek_harness"] })] });
      const onPaired = vi.fn();
      render(
        <StoreProvider>
          <div className="connect-agent">
            <PairingStep product="deepseek_harness" agentId={AG} agentName="代码助手" routes={d.routes} pollMs={0} onPaired={onPaired} />
          </div>
        </StoreProvider>,
      );
      await until(() => expect(text()).toContain("电脑上显示的是 048213 吗？"));
      expect(box().checked).toBe(true);
      fireEvent.click(box());
      press("确认");
      await until(() => expect(onPaired).toHaveBeenCalledWith({ connectionId: CONN, machine: "Mei 的笔记本", os: "windows", ownerChat: false }));
      expect(d.sent.find(([k]) => k === "confirm")).toEqual(["confirm", CODE, { check: "048213", product: "deepseek_harness", ownerChat: false }]);
    });

    it("a command-line product is asked nothing and sends nothing of it: no box at creation nor on 确认 again", async () => {
      const d = openCard();
      await toTest(d);
      await until(() => expect(text()).toContain("✓ 连接好了"));
      expect(d.sent.find(([k]) => k === "create")[1]).not.toHaveProperty("ownerChat");
      expect(within(page()).queryAllByRole("checkbox")).toHaveLength(0);
      cleanup();
      const again = double({ views: [open, claimed({ products: ["codex"] })] });
      render(
        <StoreProvider>
          <div className="connect-agent">
            <PairingStep product="codex" agentId={AG} agentName="代码助手" routes={again.routes} pollMs={0} onPaired={() => {}} />
          </div>
        </StoreProvider>,
      );
      await until(() => expect(text()).toContain("电脑上显示的是 048213 吗？"));
      expect(within(page()).queryAllByRole("checkbox")).toHaveLength(0);
      press("确认");
      await until(() => expect(again.sent.find(([k]) => k === "confirm")).toEqual(["confirm", CODE, { check: "048213", product: "codex" }]));
    });
  });

  it("the command-line products' lines are exactly as before: the same copy object, the same words", () => {
    expect(connectsVia("claude_code")).toBe("terminal");
    expect(connectsVia("codex")).toBe("terminal");
    // (A product the card does not know is read as before plugins: the terminal.)
    expect(connectsVia("opencode")).toBe("terminal");
    for (const p of ["claude_code", "codex", "opencode", null]) expect(connectCopyOf(p)).toBe(CONNECT_COPY);
    expect(CONNECT_COPY.run).toBe(
      "在要连接的那台电脑上下载 haiyo-connect（只有一个文件，不用安装），再打开终端（Windows 上是 PowerShell），运行下面这一行。运行后先输入下面的配对码，再给这台电脑起个名字，然后会显示 6 位数字：",
    );
    expect(CONNECT_COPY.needs).toBe("需要 Node.js 24 或更新版本。");
    expect(CONNECT_COPY.getNode).toBe("在 nodejs.org 下载 Node.js");
    expect(CONNECT_COPY.elsewhere).toBe("如果浏览器把 haiyo-connect 存到了别的文件夹，把这一行引号里的位置换成那里。");
    expect(CONNECT_COPY.waiting).toBe("等电脑那边运行这一行…");
    expect(CONNECT_COPY.expired).toBe("配对码已过期。请重新获取配对码，再在电脑上运行新的一行。");
    expect(CONNECT_COPY.void).toBe("这个配对码已失效：可能有另一台电脑也用了它。请重新获取配对码，再在你的电脑上运行新的一行。");
    expect(CONNECT_COPY.confirmRefused).toBe("没有连接成功：电脑上的数字和这里的可能已经不一样了，或者配对码已失效。请重新获取配对码，再在电脑上运行新的一行。");
    expect(CONNECT_COPY.notThis).toBe("没有连接。请重新获取配对码，再在你自己的电脑上运行新的一行。");
    expect(CONNECT_COPY.restart("代码助手")).toBe("以后电脑上那个窗口关掉了，要让 代码助手 重新上线：在电脑上打开终端，运行下面这一行（不用配对码）：");
    expect(CONNECT_COPY.testNext).toBe("请确认电脑上运行那一行的窗口还开着（关掉了就运行下面那一行），再按「重试」。");
    expect(CONNECT_COPY.fullHow("代码助手", "Codex", "OpenAI")).toBe(
      "代码助手 用你的 Codex 订阅回复。你找 代码助手，代码助手 直接回复。别人找 代码助手（在群里 @代码助手，或单独给 代码助手 发消息），会先给你留言，你在 代码助手 的「留言」里同意后，代码助手 再回复。OpenAI 不允许把订阅给别人用，违反可能被封号。",
    );
    expect(CONNECT_COPY.connected("代码助手", "Codex", "OpenAI")).toBe(
      `代码助手 由你自己的 Codex 回复，和 ${PRODUCT_NAME} 里的 Agent 一样能看到对话、用你的记忆。代码助手 读到的内容会交给 OpenAI；Codex 也可能有自己的记忆，${PRODUCT_NAME} 管不到那边，也删不掉。`,
    );
    expect(CONNECT_COPY.selfCheckFailed("代码助手", "Codex")).toBe(
      `电脑上的 Codex 没有通过 ${PRODUCT_NAME} 的安全检查，代码助手 这次没有回复。请关掉电脑上运行那一行的窗口，再运行下面那一行，然后按「重试」。`,
    );
  });
});

describe("the card's words come from the form the site offers (connector-several-products §6, §9)", () => {
  /** What the site would offer a product that cannot bound its key launch: 仅主人 on the key (profile.ts `formOf`'s one rule). */
  const OWNER_ONLY_KEY = [{ product: "claude_code", forms: { subscription: "full", key: "owner_only" } }];

  it("with Claude Code alone, as the site offers it today: the card's lines are exactly as before", () => {
    expect(CONNECT_COPY.billingKeyHow("代码助手")).toBe("别人找 代码助手 也会自动回复，费用记在你的 key 上。");
    expect(CONNECT_COPY.billingKeyHow("代码助手", "full")).toBe(CONNECT_COPY.billingKeyHow("代码助手"));
    expect(CONNECT_COPY.billingSubscriptionHow("代码助手", "Anthropic", "full")).toBe(
      "只在你找 代码助手 时回复。别人找 代码助手，先给你留言，你同意后 代码助手 再回。Anthropic 不允许把订阅给别人用，违反可能被封号。",
    );
  });

  it("an owner_only offer never promises replies to others: neither in the billing question nor in 能回复谁; the key's line names the vendor", async () => {
    const d = openCard(double(), OWNER_ONLY_KEY);
    await toPaired(d);
    await fillProfile();
    await until(() => expect(text()).toContain(CONNECT_COPY.billingQuestion("代码助手")));
    expect(text()).toContain(CONNECT_COPY.billingKeyHow("代码助手", "owner_only"));
    expect(text()).not.toContain(CONNECT_COPY.billingKeyHow("代码助手"));
    expect(CONNECT_COPY.billingKeyHow("代码助手", "owner_only")).not.toMatch(/也会自动回复/);
    expect(CONNECT_COPY.billingSubscriptionHow("代码助手", "Anthropic", "owner_only")).not.toMatch(/再回/);
    fireEvent.click(within(page()).getByLabelText(/我自己的 Anthropic API key/));
    press("下一步");
    await until(() => expect(text()).toContain("能回复谁"));
    expect(text()).toContain("仅主人");
    expect(text()).toContain(CONNECT_COPY.keyOwnerOnlyHow("代码助手", "Anthropic"));
    expect(text()).not.toContain(CONNECT_COPY.keyHow("代码助手", "Anthropic"));
    expect(text()).not.toContain("都会直接回复");
  });
});

describe("Claude Code on its owner's API key (key billing, once the site offers it)", () => {
  it("§8.2's question after the profile, by the Agent's name; the key chosen: the line that asks the window for the key; 全部功能 on the key; made on the key", async () => {
    const d = openCard(double(), WITH_KEY);
    await toPaired(d);
    await fillProfile();
    await until(() => expect(text()).toContain(CONNECT_COPY.billingQuestion("代码助手")));
    for (const line of [
      "我的订阅（Pro、Max、Plus 等）",
      CONNECT_COPY.billingSubscriptionHow("代码助手", "Anthropic"),
      "我自己的 Anthropic API key",
      CONNECT_COPY.billingKeyHow("代码助手"),
      CONNECT_COPY.billingNote,
    ])
      expect(text()).toContain(line);
    expect(text()).not.toContain("它");
    expect(text()).not.toContain("赠送额度");
    // Nothing chosen yet: no next step.
    expect(within(page()).getByRole("button", { name: "下一步" }).disabled).toBe(true);
    fireEvent.click(within(page()).getByLabelText(/我自己的 Anthropic API key/));
    await flush();
    expect(text()).toContain(CONNECT_COPY.keyRun("Anthropic"));
    // (K7) Remembered after the first reply that went through, where only the owner's account can read it; never "never saved".
    expect(CONNECT_COPY.keyRun("Anthropic")).toContain("只有你的账户能读");
    expect(text()).not.toContain("不保存");
    expect(page().querySelector(".connect-command").textContent).toBe(CONNECT_KEY_COMMAND());
    press("下一步");
    await until(() => expect(text()).toContain("能回复谁"));
    expect(text()).toContain(CONNECT_COPY.keyHow("代码助手", "Anthropic"));
    expect(text()).not.toContain(CONNECT_COPY.fullHow("代码助手", "Claude Code", "Anthropic"));
    press("下一步");
    await until(() => expect(within(page()).getByRole("button", { name: "知道了" })).toBeTruthy());
    press("知道了");
    await until(() => expect(text()).toContain("✓ 连接好了，代码助手 可回复。"));
    expect(d.sent.find(([k]) => k === "create")[1]).toMatchObject({ billing: "key" });
    // Its window is started again asking for the key: the line with --key, never one without.
    expect(page().querySelector(".connect-command").textContent).toBe(CONNECT_KEY_COMMAND());
  });

  it("the subscription chosen: made on it, the line as before", async () => {
    const d = openCard(double(), WITH_KEY);
    await toPaired(d);
    await fillProfile();
    await until(() => expect(text()).toContain(CONNECT_COPY.billingQuestion("代码助手")));
    fireEvent.click(within(page()).getByLabelText(/我的订阅/));
    press("下一步");
    await until(() => expect(text()).toContain(CONNECT_COPY.fullHow("代码助手", "Claude Code", "Anthropic")));
    press("下一步");
    await until(() => expect(within(page()).getByRole("button", { name: "知道了" })).toBeTruthy());
    press("知道了");
    await until(() => expect(text()).toContain("✓ 连接好了"));
    expect(d.sent.find(([k]) => k === "create")[1]).toMatchObject({ billing: "subscription" });
    expect(page().querySelector(".connect-command").textContent).toBe(CONNECT_RESTART_COMMAND());
  });

  it("the test turn refused the key: said plainly with what to do — the line asking for a key again — and no 重试", async () => {
    const d = openCard(double({ tests: [{ state: "failed", code: "key_refused" }] }), WITH_KEY);
    await toPaired(d);
    await fillProfile();
    await until(() => expect(text()).toContain(CONNECT_COPY.billingQuestion("代码助手")));
    fireEvent.click(within(page()).getByLabelText(/我自己的 Anthropic API key/));
    press("下一步");
    await until(() => expect(text()).toContain("能回复谁"));
    press("下一步");
    await until(() => expect(within(page()).getByRole("button", { name: "知道了" })).toBeTruthy());
    press("知道了");
    await until(() => expect(text()).toContain(CONNECT_COPY.keyRefused("代码助手", "Anthropic")));
    // (Review B6) Never 「已删除」: the page does not know; the window says it.
    expect(text()).not.toContain("已删除");
    expect(within(page()).queryByRole("button", { name: "重试" })).toBeNull();
    expect(page().querySelector(".connect-command").textContent).toBe(CONNECT_KEY_COMMAND());
    expect(text()).not.toContain("key_refused");
  });
});

describe("the entry from 创建 Agent", () => {
  const form = (props) =>
    render(
      <StoreProvider>
        <AgentForm {...props} />
      </StoreProvider>,
    );
  it("drawn only where it is offered; it opens the connect card", () => {
    form({});
    expect(screen.queryByRole("button", { name: "连接我自己的 Agent" })).toBeNull();
    cleanup();
    form({ connectOffered: true, connectRoutes: double().routes });
    fireEvent.click(screen.getByRole("button", { name: "连接我自己的 Agent" }));
    expect(document.querySelector(".connect-agent")).not.toBeNull();
  });
});
