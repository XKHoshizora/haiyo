// @vitest-environment jsdom
// External Agents (design 2026-12-01 revision 4, §8.1; task W1): the connect flow — the product, pairing with the check code (§4.1), the profile,
// billing (§8.2), DeepSeek Harness's log switch, the self-check in words and the unconfined choice (§4.5), the notices (§8.3), the test message
// and ✓ 「连接好了」 — over a double of the connect routes (none exists yet: NEED FOR INTEGRATION). The entry from 创建 Agent is drawn only where
// it is offered.
import "./markdown-ready.js";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { elapse, flush, installBrowser } from "./harness.jsx";
import { StoreProvider } from "../src/data/store.jsx";
import { CONNECT_COPY, ConnectAgent, PairingStep } from "../src/pages/ConnectAgent.jsx";
import { AgentForm } from "../src/pages/AgentForm.jsx";

beforeEach(() => {
  installBrowser();
  // (Nothing reaches a network: whatever the store asks for by itself is answered 404.)
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => ({ ok: false, status: 404, headers: { get: () => null }, text: async () => JSON.stringify({ error: "not_found" }) }));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const CODE = "ABCD2345";
const CONN = "00000000-0000-4000-8000-00000000cc01";
const AG = "00000000-0000-4000-8000-00000000ab01";
const CONV = "00000000-0000-4000-8000-00000000ab02";
const claimOf = (product, fields = {}) => ({
  state: "claimed",
  machine: "Mei 的笔记本",
  os: "Windows",
  check: "482913",
  products: [{ product, version: "2.1.0", form: "unconfined", formWhy: "还没做过隔离实验", billingSeen: "unknown", processor: "Anthropic", ...fields }],
});

/** A double of the connect routes: `sent` records each call and its body, in order. */
function double({ claim = claimOf("claude_code"), before = [{ state: "waiting" }], create = null, confirm = null, tests = [{ status: "done" }] } = {}) {
  const sent = [];
  const answers = [...before];
  let runs = 0;
  const routes = {
    pair: async (agentId) => (sent.push(["pair", agentId]), { code: CODE, expiresAt: "2026-12-03T10:10:00.000Z" }),
    pairing: async (code) => (sent.push(["pairing", code]), answers.length > 0 ? answers.shift() : claim),
    confirm: async (code, body) => {
      sent.push(["confirm", code, body]);
      if (confirm) return confirm(code, body);
      return { connectionId: CONN };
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
      const next = tests.shift() ?? { status: "done" };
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
/**
 * Lets the page's work run, then checks. The clock is fake (`installBrowser`): the polls (`pollMs` 0, which a fake clock sets 1 ms ahead
 * when made inside a tick) are let run by moving it on a few milliseconds.
 */
const until = async (fn) => {
  for (let i = 0; i < 10; i += 1) await elapse(1);
  await flush();
  return fn();
};

function open(d = double()) {
  render(
    <StoreProvider>
      <ConnectAgent routes={d.routes} pollMs={0} />
    </StoreProvider>,
  );
  return d;
}
async function toPaired(d, product = "Claude Code") {
  press(product);
  await until(() => expect(text()).toContain("电脑上显示的是"));
  press("确认");
  await until(() => expect(page().querySelector("form")).not.toBeNull());
}
async function fillProfile(name = "代码助手") {
  fireEvent.change(within(page()).getByLabelText("名称"), { target: { value: name } });
  fireEvent.change(within(page()).getByLabelText("账号名"), { target: { value: "coder" } });
  press("下一步");
}

describe("(1) the product", () => {
  it("「在我电脑上运行的」: the six local products; 「一直在线的助手（预览）」: the three hosted ones with what each says, none connectable yet", () => {
    open();
    expect(within(page()).getByRole("tab", { name: "在我电脑上运行的" })).toBeTruthy();
    const local = [...within(page()).getByRole("list", { name: "在我电脑上运行的" }).querySelectorAll("strong")].map((x) => x.textContent);
    expect(local).toEqual(["Claude Code", "Codex", "OpenCode", "Antigravity", "DeepSeek Harness", "Hermes Agent"]);
    fireEvent.click(within(page()).getByRole("tab", { name: "一直在线的助手（预览）" }));
    const hosted = within(page()).getByRole("list", { name: "一直在线的助手（预览）" });
    expect(hosted.textContent).toContain("回复要几分钟；需要在电脑上设一次 Routine");
    expect(hosted.textContent).toContain("只在你让 Muse 来看时回复");
    expect(within(hosted).queryAllByRole("button")).toHaveLength(0);
    expect(text()).toContain(CONNECT_COPY.hostedLater);
  });
});

describe("(2) pairing, with the check code (§4.1)", () => {
  it("the code to type on the machine; once it is claimed, the same check code and the machine's name — nothing is bound before 确认", async () => {
    const d = open();
    press("Claude Code");
    await flush();
    expect(text()).toContain(`haiyo-connect pair ${CODE}`);
    expect(text()).toContain("配对码 10 分钟内有效，只能用一次。");
    await until(() => expect(text()).toContain("电脑上显示的是 482913 吗？把「Mei 的笔记本 · Windows」连接到你的账号？"));
    expect(d.sent.some(([k]) => k === "confirm")).toBe(false);
    press("确认");
    await until(() => expect(d.sent.find(([k]) => k === "confirm")?.[1]).toBe(CODE));
    await until(() => expect(within(page()).getByLabelText("名称")).toBeTruthy());
  });

  it("不是: nothing is bound, a new code is asked for, and it says so", async () => {
    const d = open(double({ before: [] }));
    press("Claude Code");
    await until(() => expect(text()).toContain("电脑上显示的是"));
    press("不是");
    await until(() => expect(d.sent.filter(([k]) => k === "pair")).toHaveLength(2));
    expect(text()).toContain("没有连接。请在电脑上重新配对。");
    expect(d.sent.some(([k]) => k === "confirm")).toBe(false);
  });

  it("an expired code says so and offers a new one", async () => {
    const d = open(double({ before: [{ state: "expired" }] }));
    press("Claude Code");
    await until(() => expect(text()).toContain("配对码已过期。"));
    press("重新获取配对码");
    await until(() => expect(d.sent.filter(([k]) => k === "pair")).toHaveLength(2));
  });

  it("a machine without the product: said before anything is bound (no 确认), and the flow does not go on (fix round 1, finding 1)", async () => {
    const d = open(double({ claim: { ...claimOf("codex") } }));
    press("Claude Code");
    await until(() => expect(text()).toContain("「Mei 的笔记本」上没有找到 Claude Code。请先在这台电脑上装好 Claude Code，再重新配对。"));
    expect(within(page()).queryByRole("button", { name: "确认" })).toBeNull();
    expect(d.sent.some(([k]) => k === "confirm")).toBe(false);
    expect(page().querySelector("form")).toBeNull();
    press("重新获取配对码");
    await until(() => expect(d.sent.filter(([k]) => k === "pair")).toHaveLength(2));
  });

  it("an expired code at 确认: said, 确认 no longer offered, a new code offered (fix round 1, finding 8)", async () => {
    const d = open(double({ confirm: () => Promise.reject(refused("expired", 410)) }));
    press("Claude Code");
    await until(() => expect(text()).toContain("电脑上显示的是"));
    press("确认");
    await until(() => expect(text()).toContain("配对码已过期。"));
    expect(within(page()).queryByRole("button", { name: "确认" })).toBeNull();
    press("重新获取配对码");
    await until(() => expect(d.sent.filter(([k]) => k === "pair")).toHaveLength(2));
  });

  it("renewing a code after expiry (poll or 确认) clears the previous error beside the new confirmation (W1/W2 finishing, E / #8)", async () => {
    // Poll expiry → renew → new claim shows confirmation with no stale expiry error.
    const d1 = open(double({ before: [{ state: "expired" }] }));
    press("Claude Code");
    await until(() => expect(text()).toContain("配对码已过期。"));
    press("重新获取配对码");
    await until(() => expect(text()).toContain("电脑上显示的是 482913 吗？"));
    expect(text()).not.toContain("配对码已过期。");
    expect(page().querySelector('[role="alert"]')).toBeNull();
    expect(d1.sent.filter(([k]) => k === "pair")).toHaveLength(2);
    cleanup();
    // Expiry at 确认 → renew → new claim shows confirmation with no stale expiry error.
    let confirms = 0;
    const d2 = open(double({ confirm: () => (confirms++ === 0 ? Promise.reject(refused("expired", 410)) : { connectionId: CONN }) }));
    press("Claude Code");
    await until(() => expect(text()).toContain("电脑上显示的是"));
    press("确认");
    await until(() => expect(text()).toContain("配对码已过期。"));
    press("重新获取配对码");
    await until(() => expect(text()).toContain("电脑上显示的是 482913 吗？"));
    expect(text()).not.toContain("配对码已过期。");
    expect(page().querySelector('[role="alert"]')).toBeNull();
    expect(d2.sent.filter(([k]) => k === "pair")).toHaveLength(2);
  });

  it("renewing a code after a missing product clears the previous error beside the new confirmation (W1/W2 finishing, E / #8)", async () => {
    const d = open(double({ before: [{ ...claimOf("codex") }], claim: claimOf("claude_code") }));
    press("Claude Code");
    await until(() => expect(text()).toContain("「Mei 的笔记本」上没有找到 Claude Code。"));
    press("重新获取配对码");
    await until(() => expect(text()).toContain("电脑上显示的是 482913 吗？"));
    expect(text()).not.toContain("没有找到 Claude Code");
    expect(page().querySelector('[role="alert"]')).toBeNull();
    expect(d.sent.filter(([k]) => k === "pair")).toHaveLength(2);
  });

  it("a product with its own Haiyo plugin says it can pair there too", async () => {
    open(double({ claim: claimOf("hermes") }));
    press("Hermes Agent");
    await flush();
    expect(text()).toContain("或者在 Hermes Agent 的 Haiyo 插件里填这个配对码。");
  });
});

describe("re-pairing an Agent that exists (重新连接; fix round 1, finding 1)", () => {
  const repair = (d, onPaired = vi.fn()) => {
    render(
      <StoreProvider>
        <div className="connect-agent">
          <PairingStep product="claude_code" agentId={AG} routes={d.routes} pollMs={0} onPaired={onPaired} />
        </div>
      </StoreProvider>,
    );
    return onPaired;
  };

  it("onto a machine where the product is not found: said, nothing bound, nothing reported as reconnected", async () => {
    const d = double({ claim: { ...claimOf("claude_code"), products: [] } });
    const onPaired = repair(d);
    await until(() => expect(text()).toContain("「Mei 的笔记本」上没有找到 Claude Code。"));
    expect(within(page()).queryByRole("button", { name: "确认" })).toBeNull();
    expect(d.sent.some(([k]) => k === "confirm")).toBe(false);
    expect(onPaired).not.toHaveBeenCalled();
  });

  it("onto a machine where it is unconfined: §4.5's sentence and its choice, required before 确认, and sent with it", async () => {
    const d = double();
    const onPaired = repair(d);
    await until(() => expect(text()).toContain("电脑上显示的是 482913 吗？"));
    expect(text()).toContain(CONNECT_COPY.unconfined("Claude Code"));
    expect(within(page()).getByRole("button", { name: "确认" }).disabled).toBe(true);
    fireEvent.click(within(page()).getByRole("radio", { name: "只给它看我自己说的话" }));
    press("确认");
    await until(() => expect(onPaired).toHaveBeenCalled());
    expect(d.sent.find(([k]) => k === "confirm")).toEqual(["confirm", CODE, { contextChoice: "owner_words" }]);
  });

  it("onto a machine where it is in full form: no choice asked, 确认 binds it", async () => {
    const d = double({ claim: claimOf("claude_code", { form: "full" }) });
    const onPaired = repair(d);
    await until(() => expect(text()).toContain("电脑上显示的是"));
    expect(within(page()).queryAllByRole("radio")).toHaveLength(0);
    press("确认");
    await until(() => expect(onPaired).toHaveBeenCalled());
    expect(d.sent.find(([k]) => k === "confirm")).toEqual(["confirm", CODE, {}]);
  });
});

describe("(3)–(8) the rest of the flow", () => {
  it("a subscription, unconfined: §8.2's question, §4.5's sentence and choice, §8.3's line; the Agent made with all of it; the test; ✓ 连接好了", async () => {
    const d = open();
    await toPaired(d);
    // (3) the profile: an Agent's own rules (a name is needed).
    press("下一步");
    expect(text()).toContain("名称");
    expect(page().querySelector("form")).not.toBeNull();
    await fillProfile();
    // (4) §8.2, exact.
    await until(() => expect(text()).toContain("你的 Claude Code 用什么付费？"));
    for (const line of ["我的订阅（Pro、Max、Plus 等）", "只在你找它时回复。别人找它，先给你留言，你同意后它再回。Anthropic 不允许把订阅给别人用，违反可能被封号。", "我自己的 API key 或赠送额度", "别人找它也会自动回复，费用记在你的 key 上。", "Haiyo 看不到你的 key，只按你选的来。"])
      expect(text()).toContain(line);
    expect(within(page()).getByRole("button", { name: "下一步" }).disabled).toBe(true);
    fireEvent.click(within(page()).getByRole("radio", { name: /我的订阅/ }));
    press("下一步");
    // (6) the self-check in words: unconfined, why, the 仅主人 line, §4.5's sentence and its choice (none taken for the owner).
    await until(() => expect(text()).toContain("能回复谁"));
    expect(text()).toContain("仅主人（还没确认它碰不到电脑上的文件和命令）");
    expect(text()).toContain("还没做过隔离实验");
    expect(text()).toContain("暂时只回复主人：还没能确认它不会读到你电脑上的私人设置。");
    expect(text()).toContain("还没能确认 Claude Code 碰不到你电脑上的文件和命令。你找它时，群里或私信里别人的话也会交给它看，这些话可能诱导它在你的电脑上执行命令或读取文件。");
    expect(within(page()).getByRole("button", { name: "下一步" }).disabled).toBe(true);
    fireEvent.click(within(page()).getByRole("radio", { name: "只给它看我自己说的话" }));
    expect(within(page()).getByRole("radio", { name: "照常给它看（我知道风险）" })).toBeTruthy();
    press("下一步");
    // (7) §8.3, exact, with the company the self-check read.
    await until(() =>
      expect(text()).toContain("代码助手 由你自己的 Claude Code 回复，和 Haiyo 里的 Agent 一样能看到对话、用你的记忆。它读到的内容会交给 Anthropic；Claude Code 也可能有自己的记忆，Haiyo 管不到那边，也删不掉。"),
    );
    expect(d.sent.some(([k]) => k === "create")).toBe(false);
    press("知道了");
    await until(() => expect(text()).toContain("✓ 连接好了"));
    expect(d.sent.find(([k]) => k === "create")[1]).toEqual({ connectionId: CONN, product: "claude_code", namePart: "coder", name: "代码助手", billing: "subscription", contextChoice: "owner_words" });
    expect(d.sent).toContainEqual(["test", AG]);
  });

  it("a key-only product (Antigravity) asks no billing and is made on a key; full: no choice, no 仅主人 line", async () => {
    const d = open(double({ claim: claimOf("antigravity", { form: "full", formWhy: undefined, processor: "Google" }) }));
    await toPaired(d, "Antigravity");
    await fillProfile();
    await until(() => expect(text()).toContain("能回复谁"));
    expect(text()).not.toContain("用什么付费");
    expect(text()).toContain("全部功能");
    expect(text()).not.toContain("暂时只回复主人");
    expect(within(page()).queryAllByRole("radio")).toHaveLength(0);
    press("下一步");
    await until(() => expect(text()).toContain("它读到的内容会交给 Google；"));
    press("知道了");
    await until(() => expect(text()).toContain("✓ 连接好了"));
    expect(d.sent.find(([k]) => k === "create")[1]).toEqual({ connectionId: CONN, product: "antigravity", namePart: "coder", name: "代码助手", billing: "key" });
  });

  it("DeepSeek Harness: its log switch, off by default, sent as chosen", async () => {
    const d = open(double({ claim: claimOf("deepseek_harness", { form: "owner_only", processor: "DeepSeek" }) }));
    await toPaired(d, "DeepSeek Harness");
    await fillProfile();
    const logs = await until(() => within(page()).getByRole("switch", { name: /记录 Haiyo 的对话日志/ }));
    expect(logs.checked).toBe(false);
    fireEvent.click(logs);
    press("下一步");
    await until(() => expect(text()).toContain("能回复谁"));
    press("下一步");
    press("知道了");
    await until(() => expect(text()).toContain("✓ 连接好了"));
    expect(d.sent.find(([k]) => k === "create")[1]).toMatchObject({ product: "deepseek_harness", billing: "key", logs: true });
  });

  it("a key declared where the self-check sees a subscription says §8.2's line", async () => {
    const d = open(double({ claim: claimOf("codex", { form: "full", billingSeen: "subscription", processor: "OpenAI" }) }));
    await toPaired(d, "Codex");
    await fillProfile();
    await until(() => expect(text()).toContain("用什么付费"));
    fireEvent.click(within(page()).getByRole("radio", { name: /我自己的 API key/ }));
    press("下一步");
    await until(() => expect(text()).toContain("检测到 Codex 正在用订阅登录，别人找它会先给你留言，直到改用 key。"));
  });

  it("an unreadable processor: 「{产品} 和它所用的模型服务商」", async () => {
    const d = open(double({ claim: claimOf("opencode", { form: "full", processor: null }) }));
    await toPaired(d, "OpenCode");
    await fillProfile();
    fireEvent.click(await until(() => within(page()).getByRole("radio", { name: /我自己的 API key/ })));
    press("下一步");
    press("下一步");
    await until(() => expect(text()).toContain("它读到的内容会交给 OpenCode 和它所用的模型服务商；"));
  });

  it("a test message that gets no answer says why in the external words, and 重试 sends it again", async () => {
    const d = open(double({ claim: claimOf("antigravity", { form: "full" }), tests: [{ status: "running" }, { status: "failed", error: "agent_no_answer" }, { status: "done" }] }));
    await toPaired(d, "Antigravity");
    await fillProfile();
    await until(() => expect(text()).toContain("能回复谁"));
    press("下一步");
    press("知道了");
    await until(() => expect(text()).toContain("Antigravity 没有在时限内回复。可以重试。"));
    press("重试");
    await until(() => expect(text()).toContain("✓ 连接好了"));
    expect(d.sent.filter(([k]) => k === "test")).toHaveLength(2);
  });

  it("a refused connect says why and stays; nothing is made", async () => {
    const d = open(
      double({
        claim: claimOf("antigravity", { form: "full" }),
        create: () => {
          throw Object.assign(new Error("x"), { status: 409, code: "agent_limit" });
        },
      }),
    );
    await toPaired(d, "Antigravity");
    await fillProfile();
    await until(() => expect(text()).toContain("能回复谁"));
    press("下一步");
    press("知道了");
    await until(() => expect(page().querySelector('[role="alert"]')).not.toBeNull());
    expect(text()).toContain("知道了");
    expect(d.sent.some(([k]) => k === "test")).toBe(false);
    // (Said as creating any Agent says it — fix round 1, finding 8.)
    expect(text()).toContain("你的 Agent 数量已达到当前档位的上限。");
  });

  it("an account name already taken: back to the profile, said as creating any Agent says it (fix round 1, finding 8)", async () => {
    const d = open(double({ claim: claimOf("antigravity", { form: "full" }), create: () => Promise.reject(refused("handle_taken")) }));
    await toPaired(d, "Antigravity");
    await fillProfile();
    await until(() => expect(text()).toContain("能回复谁"));
    press("下一步");
    press("知道了");
    await until(() => expect(page().querySelector("form")).not.toBeNull());
    expect(text()).toContain("你已经有一个用这个账号名的 Agent 了，请换一个。");
  });

  it("the log switch is the choice of this pairing: on, backed out of, paired again — off, and sent off (fix round 1, finding 4)", async () => {
    const d = open(double({ claim: claimOf("deepseek_harness", { form: "owner_only", processor: "DeepSeek" }) }));
    await toPaired(d, "DeepSeek Harness");
    await fillProfile();
    fireEvent.click(await until(() => within(page()).getByRole("switch", { name: /记录 Haiyo 的对话日志/ })));
    // (Back to the profile, then to the product, and another pairing.)
    fireEvent.click(within(page()).getByRole("button", { name: "返回" }));
    fireEvent.click(within(page()).getByRole("button", { name: "返回" }));
    await toPaired(d, "DeepSeek Harness");
    press("下一步");
    const logs = await until(() => within(page()).getByRole("switch", { name: /记录 Haiyo 的对话日志/ }));
    expect(logs.checked).toBe(false);
    press("下一步");
    await until(() => expect(text()).toContain("能回复谁"));
    press("下一步");
    press("知道了");
    await until(() => expect(text()).toContain("✓ 连接好了"));
    expect(d.sent.find(([k]) => k === "create")[1]).toMatchObject({ logs: false });
  });

  it("a key declared while the self-check has not read the billing: the hold until it agrees is said (§2.3; fix round 1, finding 7)", async () => {
    const d = open(double({ claim: claimOf("codex", { form: "full", billingSeen: "unknown", processor: "OpenAI" }) }));
    await toPaired(d, "Codex");
    await fillProfile();
    fireEvent.click(await until(() => within(page()).getByRole("radio", { name: /我自己的 API key/ })));
    press("下一步");
    await until(() => expect(text()).toContain("能回复谁"));
    expect(text()).toContain(CONNECT_COPY.billingUnverified("Codex"));
  });

  it("…a subscription declared, or a key the self-check read, says no such hold", async () => {
    const d = open(double({ claim: claimOf("codex", { form: "full", billingSeen: "key", processor: "OpenAI" }) }));
    await toPaired(d, "Codex");
    await fillProfile();
    fireEvent.click(await until(() => within(page()).getByRole("radio", { name: /我自己的 API key/ })));
    press("下一步");
    await until(() => expect(text()).toContain("能回复谁"));
    expect(text()).not.toContain("先给你留言");
  });

  it("the test run: a later read refused says why; 重试 reads the same run again, it sends no second test (fix round 1, finding 5)", async () => {
    const d = open(double({ claim: claimOf("antigravity", { form: "full" }), tests: [{ status: "running" }, refused("internal", 500), { status: "done" }] }));
    await toPaired(d, "Antigravity");
    await fillProfile();
    await until(() => expect(text()).toContain("能回复谁"));
    press("下一步");
    press("知道了");
    await until(() => expect(page().querySelector('[aria-label="测试"] [role="alert"]')).not.toBeNull());
    expect(text()).not.toContain(CONNECT_COPY.testing);
    press("重试");
    await until(() => expect(text()).toContain("✓ 连接好了"));
    expect(d.sent.filter(([k]) => k === "test")).toHaveLength(1);
    expect(d.sent.filter(([k]) => k === "testRun").map(([, runId]) => runId)).toEqual(["r1", "r1", "r1"]);
  });

  it("the test run: the first read refused — 重试 reads that run again, no second test (fix round 1, finding 5)", async () => {
    const d = open(double({ claim: claimOf("antigravity", { form: "full" }), tests: [refused("internal", 500), { status: "done" }] }));
    await toPaired(d, "Antigravity");
    await fillProfile();
    await until(() => expect(text()).toContain("能回复谁"));
    press("下一步");
    press("知道了");
    await until(() => expect(page().querySelector('[aria-label="测试"] [role="alert"]')).not.toBeNull());
    press("重试");
    await until(() => expect(text()).toContain("✓ 连接好了"));
    expect(d.sent.filter(([k]) => k === "test")).toHaveLength(1);
  });

  it("the test run cancelled: an end, said, with 重试 sending a new test — it is not asked about forever (fix round 1, finding 5)", async () => {
    const d = open(double({ claim: claimOf("antigravity", { form: "full" }), tests: [{ status: "cancelled" }, { status: "done" }] }));
    await toPaired(d, "Antigravity");
    await fillProfile();
    await until(() => expect(text()).toContain("能回复谁"));
    press("下一步");
    press("知道了");
    await until(() => expect(text()).toContain(CONNECT_COPY.testFailed));
    for (let i = 0; i < 5; i += 1) await elapse(1);
    expect(d.sent.filter(([k]) => k === "testRun")).toHaveLength(1);
    press("重试");
    await until(() => expect(text()).toContain("✓ 连接好了"));
    expect(d.sent.filter(([k]) => k === "test")).toHaveLength(2);
  });

  it("the profile keeps an Agent's rules: no name, no next step", async () => {
    const d = open();
    await toPaired(d);
    press("下一步");
    expect(page().querySelector("form")).not.toBeNull();
    expect(text()).not.toContain("用什么付费");
  });
});

describe("the entry from 创建 Agent", () => {
  const form = (props) =>
    render(
      <StoreProvider>
        <AgentForm {...props} />
      </StoreProvider>,
    );
  it("drawn only where it is offered (nothing is switched on); it opens the connect flow", () => {
    form({});
    expect(screen.queryByRole("button", { name: "连接我自己的 Agent" })).toBeNull();
    cleanup();
    form({ connectOffered: true, connectRoutes: double().routes });
    fireEvent.click(screen.getByRole("button", { name: "连接我自己的 Agent" }));
    expect(document.querySelector(".connect-agent")).not.toBeNull();
  });
});
