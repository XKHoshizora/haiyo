// @vitest-environment jsdom
// The Agent pages (list, create, edit, detail, pause, delete) and the "我的 Agent" group of the contacts, over the real
// data layer with the fake transport and fake routes.
import "./markdown-ready.js";
import { readFileSync } from "node:fs";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import {
  A1,
  A2,
  AG1,
  AG2,
  ANN,
  BO,
  D1,
  G1,
  ME_ID,
  MODELS,
  P1,
  PRINCIPALS,
  agentConv,
  agentOf,
  agentPrincipal,
  apiError,
  at,
  deferred,
  direct,
  emptySocial,
  fakeFile,
  group,
  providerOf,
  syncOf,
  usageOf,
  wire,
} from "./fixtures.js";
import { PEOPLE, click, dialog, elapse, flush, goContacts, inMain, installBrowser, mainText, openApp, push, rowNames, toastText } from "./harness.jsx";
import { pickerButton, pickerRow } from "./model-select-helpers.js";
import { optionsOf, pickOption } from "./select-helpers.js";
import { parseCss, read, rulesFor, specificity } from "./css-rules.js";
import { effectiveLevel } from "../src/pages/ModelPicker.jsx";
import { BAR_FOCUS_GAP } from "../src/pages/AgentForm.jsx";
import { ModelGoneTag } from "../src/pages/Agents.jsx";
import { StoreProvider, emptyState } from "../src/data/store.jsx";
import { forgetDrafts } from "../src/data/drafts.js";
import { greetingFailedNext } from "../src/pages/AgentChatBits.jsx";
import { REVEAL_MAX_LAG_MS } from "../src/ui/reveal.js";

beforeEach(() => {
  installBrowser();
  let n = 0;
  URL.createObjectURL = vi.fn(() => `blob:preview-${++n}`);
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const PROVIDER = providerOf();
const SITE_MODEL = { source: "site", id: "free-1" };

/** The routes the Agent form reads, answering as the service would; `over` replaces any of them. */
const formApi = (over = {}) => ({
  getModels: vi.fn(async () => MODELS),
  listProviders: vi.fn(async () => ({ providers: [PROVIDER] })),
  getUsage: vi.fn(async () => usageOf()),
  listAgents: vi.fn(() => new Promise(() => {})),
  ...over,
});

const rail = (name) => within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name });
const inList = () => within(document.querySelector(".list-col"));
const goAgents = async () => {
  fireEvent.click(rail(/^Agent/));
  await flush();
};
const openRow = async (name) => click(inList().getByText(name, { selector: ".row-name" }));
const rowOf = (name) => inList().getByText(name, { selector: ".row-name" }).closest("button");

/**
 * The app with my Agents (as `GET /api/agents` answers them) and their conversations, on the Agent page.
 * `models` and `providers` are what the form reads.
 */
async function openAgents({ agents = [], api = {}, models = MODELS, providers = [PROVIDER], social = emptySocial(), extra = [], others = [] } = {}) {
  const principals = [...PRINCIPALS, ...agents.map((a) => agentPrincipal(a.id, a.handle, a.name)), ...others];
  const conversations = [...extra, ...agents.map((a) => agentConv(a.conversationId, a.id, { agent: { paused: a.paused, deleted: a.deleted } }))];
  const sync = () => syncOf(conversations, [], principals);
  const app = await openApp({
    sync,
    social,
    api: formApi({ getModels: vi.fn(async () => models), listProviders: vi.fn(async () => ({ providers })), ...api }),
    handlers: { agents: () => ({ agents }), models: () => models },
  });
  await goAgents();
  return app;
}

const openCreate = async () => {
  await click(inList().getByRole("button", { name: "创建 Agent" }));
};
const type = (label, value) => fireEvent.change(inMain().getByLabelText(label), { target: { value } });
/** The model picker's button (labelled 模型). */
const modelBox = () => pickerButton("模型", document.querySelector(".main-col"));
/**
 * Opens the picker and chooses the row whose accessible name is `name` — or begins with it: a row reads its name, then
 * its marks (“小模型 · 免费 · 工具”).
 */
/** Picks a picture, adjusts nothing, and presses the dialog's own button, `label` (保存 where it stores at once, 确定 where it cannot). */
const pickAvatar = async (file, label = "保存") => {
  fireEvent.change(inMain().getByLabelText("选择头像图片"), { target: { files: [file] } });
  await flush();
  await click(within(dialog()).getByRole("button", { name: label }));
};
const sentCrop = (call) => {
  const sent = call[call.length - 1];
  expect(sent.name).toBe("avatar.webp");
  expect(sent.type).toBe("image/webp");
  return sent;
};
/** Chooses a model in the form's picker by its row's name (a label such as "小模型 · 免费" names the row 小模型). */
const chooseModel = async (name) => {
  if (modelBox().getAttribute("aria-expanded") !== "true") await click(modelBox());
  await click(pickerRow(name.split(" · ")[0]));
};
const levels = () => optionsOf(inMain().getByLabelText("思考程度")).map(([, text]) => text);
const createButton = () => inMain().getByRole("button", { name: /^创建 Agent$|^创建中…$/ });
const personaBox = () => inMain().getByLabelText("人设");
/** The line over a form that opened with what was typed in it before (its button's word at the end), or null. */
const keptLine = () => document.querySelector(".main-col .kept-draft")?.textContent ?? null;
const stepHistory = (move) =>
  act(async () => {
    move();
    await vi.advanceTimersByTimeAsync(50);
  });
/** The form's live line by its buttons (what holds it back). */
const statusLine = () => document.querySelector(".main-col .form-actions .form-status");
const sectionShown = () => document.querySelector(".rail-item.active").textContent;
/** The open chat's title (before the Agent tag the header puts after an Agent's name). */
const chatTitle = () => document.querySelector(".main-col .chat-head h2").firstChild.textContent;

describe("what was typed in the form and not saved", () => {
  const PERSONA = "说话温和，先问清楚再动手。".repeat(16);
  const leave = async () => {
    await click(inMain().getByRole("button", { name: /返回/ }));
    await stepHistory(() => {});
  };

  it("创建: a name and a long persona are there again after 返回, the browser's Back and a reload, with one line that says so; creating takes them away", async () => {
    const createAgent = vi.fn(async () => agentOf(AG1));
    await openAgents({ api: { createAgent } });
    await openCreate();
    expect(keptLine()).toBeNull();
    type("名称", "小管家");
    fireEvent.change(personaBox(), { target: { value: PERSONA } });
    await leave();
    await openCreate();
    expect(inMain().getByLabelText("名称").value).toBe("小管家");
    expect(personaBox().value).toBe(PERSONA);
    expect(keptLine()).toBe("上次没保存的内容还在这里。不要了");
    await stepHistory(() => window.history.back());
    await openCreate();
    expect(personaBox().value).toBe(PERSONA);
    // A reload: another page over the same tab's storage.
    cleanup();
    const kept = { ...sessionStorage };
    forgetDrafts();
    for (const [key, value] of Object.entries(kept)) sessionStorage.setItem(key, value);
    await openAgents({ api: { createAgent } });
    await openCreate();
    expect(personaBox().value).toBe(PERSONA);
    await click(createButton());
    expect(createAgent.mock.calls[0][0]).toMatchObject({ name: "小管家", persona: PERSONA });
    await goAgents();
    await openCreate();
    expect(personaBox().value).toBe("");
    expect(keptLine()).toBeNull();
  });

  it("不要了 empties the form at once and can be taken back; a picture picked cannot be kept, and the line says so", async () => {
    await openAgents();
    await openCreate();
    type("名称", "小管家");
    await pickAvatar(fakeFile("me.png", 10, "image/png"), "确定");
    await leave();
    await openCreate();
    expect(keptLine()).toBe("上次没保存的内容还在这里。图片要重新选。不要了");
    await click(inMain().getByRole("button", { name: "不要了" }));
    expect(inMain().getByLabelText("名称").value).toBe("");
    expect(keptLine()).toBeNull();
    await click(screen.getByRole("button", { name: "撤销" }));
    expect(inMain().getByLabelText("名称").value).toBe("小管家");
  });

  it("编辑: only what I changed comes back, over the Agent as it is now; one I changed that was changed elsewhere since says so; 取消 throws it away", async () => {
    const agent = agentOf(AG1, { intro: "旧简介", persona: "旧人设", model: SITE_MODEL });
    const app = await openAgents({ agents: [agent] });
    const edit = async () => {
      await openRow(agent.name);
      await click(inMain().getByRole("button", { name: /编辑/ }));
    };
    await edit();
    fireEvent.change(personaBox(), { target: { value: PERSONA } });
    await leave();
    app.transport.handlers.agent = () => ({ ...agent, intro: "别处的简介", persona: "别处的人设" });
    await push(app.transport, { type: "agent", id: AG1 });
    await flush();
    await edit();
    expect(personaBox().value).toBe(PERSONA);
    expect(inMain().getByLabelText("简介").value).toBe("别处的简介");
    expect(mainText()).toContain("这个 Agent 的配置刚刚在别处有改动，保存会用你这里的内容覆盖你改过的几项。");
    expect(keptLine()).toBe("上次没保存的内容还在这里。不要了");
    // Left and opened once more: it still would write over what was changed elsewhere, and still says so.
    await leave();
    await edit();
    expect(personaBox().value).toBe(PERSONA);
    expect(mainText()).toContain("这个 Agent 的配置刚刚在别处有改动，保存会用你这里的内容覆盖你改过的几项。");
    await click(inMain().getByRole("button", { name: "取消" }));
    await stepHistory(() => {});
    await edit();
    expect(personaBox().value).not.toBe(PERSONA);
    expect(keptLine()).toBeNull();
  });

  it("编辑: a save whose answer comes after the form was left, opened again and typed in closes nothing and throws nothing away", async () => {
    const agent = agentOf(AG1, { intro: "旧简介", persona: "旧人设", model: SITE_MODEL });
    const saving = deferred();
    await openAgents({ agents: [agent], api: { patchAgent: vi.fn(() => saving.promise) } });
    const edit = async () => {
      await openRow(agent.name);
      await click(inMain().getByRole("button", { name: /编辑/ }));
    };
    await edit();
    fireEvent.change(personaBox(), { target: { value: "先保存的人设" } });
    await click(inMain().getByRole("button", { name: /^保存/ }));
    await stepHistory(() => window.history.back());
    await edit();
    fireEvent.change(personaBox(), { target: { value: PERSONA } });
    await act(async () => saving.resolve({ ...agent, persona: "先保存的人设" }));
    await stepHistory(() => {});
    expect(personaBox().value).toBe(PERSONA);
    await leave();
    await edit();
    expect(personaBox().value).toBe(PERSONA);
  });
});

describe("the Agent list", () => {
  it("lists my Agents with the prototype's row (status tag, field, model); a deleted one last, marked 已删除", async () => {
    const agents = [
      agentOf(AG2, { handle: "cook", name: "厨师", conversationId: A2, deleted: true, field: "做饭", model: SITE_MODEL, createdAt: at(1) }),
      agentOf(AG1, { field: "旅行规划", model: SITE_MODEL, createdAt: at(2) }),
    ];
    await openAgents({ agents });
    expect(document.querySelector(".list-col h1").textContent).toBe("我的 Agent");
    // The deleted one is not in the list: one collapsed entry holds it (its chat history stays readable there).
    expect(rowNames()).toEqual(["小助手"]);
    expect(inList().getByRole("button", { name: "已删除（1）" }).getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(inList().getByRole("button", { name: "已删除（1）" }));
    expect(rowNames()).toEqual(["小助手", "厨师"]);
    // It can be closed again, also while one of those Agents is the page that is open.
    fireEvent.click(rowOf("厨师"));
    await flush();
    expect(inList().getByRole("button", { name: "已删除（1）" }).getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(inList().getByRole("button", { name: "已删除（1）" }));
    expect(rowNames()).toEqual(["小助手"]);
    expect(inList().getByRole("button", { name: "已删除（1）" }).getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(inList().getByRole("button", { name: "已删除（1）" }));
    expect(rowNames()).toEqual(["小助手", "厨师"]);
    expect(rowOf("小助手").querySelector(".tag").textContent).toBe("可回复");
    expect(rowOf("小助手").querySelector(".row-preview").textContent).toBe("旅行规划 · 小模型");
    // 小模型 is of no known brand: the generic mark.
    expect(rowOf("小助手").querySelector(".row-preview .lab-logo").dataset.brand).toBe("generic");
    expect(rowOf("厨师").querySelector(".tag").textContent).toBe("已删除");
  });

  it("已删除（N） stays where it is: the deleted Agents open below it, close again on a second press, and the focus stays on it", async () => {
    const agents = [
      agentOf(AG2, { handle: "cook", name: "厨师", conversationId: A2, deleted: true, model: SITE_MODEL, createdAt: at(1) }),
      agentOf(AG1, { model: SITE_MODEL, createdAt: at(2) }),
    ];
    await openAgents({ agents });
    const toggle = inList().getByRole("button", { name: "已删除（1）" });
    const items = () => [...document.querySelectorAll(".list-col .agent-rows > li")];
    const at_ = (el) => items().indexOf(el.closest("li"));
    expect(at_(toggle)).toBe(1);
    toggle.focus();
    fireEvent.click(toggle);
    // The same button, at the same place, still focused; the deleted one right below it.
    expect(inList().getByRole("button", { name: "已删除（1）" })).toBe(toggle);
    expect(at_(toggle)).toBe(1);
    expect(document.activeElement).toBe(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(at_(rowOf("厨师"))).toBe(2);
    expect(toggle.compareDocumentPosition(rowOf("厨师")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(rowNames()).toEqual(["小助手", "厨师"]);
    fireEvent.click(toggle);
    expect(rowNames()).toEqual(["小助手"]);
    expect(at_(toggle)).toBe(1);
    expect(document.activeElement).toBe(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("says how to start when there is none", async () => {
    await openAgents();
    // The next step itself, as on the other empty pages (pages/StartHere.jsx), never a sentence pointing at a "+" in a corner.
    for (const part of [".list-col", ".main-col"]) {
      const start = document.querySelector(`${part} .start-here`);
      expect(start.querySelector(".start-line").textContent).toBe("还没有 Agent");
      expect([...start.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["创建我的第一个 Agent"]);
    }
    expect(document.querySelector(".list-col").textContent).toContain("Agent 是你自己的 AI 伙伴，能陪你聊天，也能帮你做事。");
    expect(document.querySelector(".list-col").textContent).not.toMatch(/右上角|你拥有的/);
  });

  it("an Agent whose record is not loaded yet shows its row in a neutral state, and never a form", async () => {
    const principals = [...PRINCIPALS, agentPrincipal(AG1)];
    await openApp({
      sync: () => syncOf([agentConv(A1, AG1)], [], principals),
      api: formApi(),
      handlers: { agents: () => new Promise(() => {}), models: () => MODELS },
    });
    await goAgents();
    expect(rowOf("小助手").querySelector(".row-preview").textContent).toBe("正在读取…");
    expect(rowOf("小助手").querySelector(".tag")).toBeNull();
    await openRow("小助手");
    expect(mainText()).toContain("正在读取资料…");
    expect(inMain().queryByRole("button", { name: /编辑/ })).toBeNull();
    expect(inMain().queryByRole("button", { name: /暂停/ })).toBeNull();
    expect(inMain().queryByRole("button", { name: /删除/ })).toBeNull();
    expect(document.querySelector(".main-col input, .main-col textarea, .main-col select")).toBeNull();
  });

  it("an Agent without a model says so instead of 可回复", async () => {
    await openAgents({ agents: [agentOf(AG1, { model: null })] });
    expect(rowOf("小助手").querySelector(".tag").textContent).toBe("未选模型");
    expect(rowOf("小助手").querySelector(".row-preview").textContent).toBe("未填写擅长领域 · 未选择模型");
  });

  it("an Agent whose model is gone (modelUsable false) says 这个模型不可用，换一个模型。 by its model on its page; one whose model is there does not", async () => {
    await openAgents({ agents: [agentOf(AG1, { model: SITE_MODEL, modelUsable: false })] });
    await openRow("小助手");
    const modelRow = () => [...document.querySelectorAll(".main-col dt")].find((dt) => dt.textContent === "模型").nextElementSibling;
    expect(modelRow().textContent).toContain("小模型");
    expect(modelRow().textContent).toContain("这个模型不可用，换一个模型。");
    // Nor does it claim 可回复: its tag reads 模型不可用 — in the list as text (the row is a button already), on its page
    // a button that opens where its model is chosen.
    expect(mainText()).not.toContain("可回复");
    expect(rowOf("小助手").querySelector(".tag").textContent).toBe("模型不可用");
    expect(within(rowOf("小助手")).queryByRole("button")).toBeNull();
    const fix = inMain().getByRole("button", { name: "模型不可用，换一个模型" });
    expect(fix.textContent).toBe("模型不可用");
    await click(fix);
    // No quick model switch on this page: the edit form opens, and in it the menu of models, as the switch would open its own.
    expect(personaBox()).toBeTruthy();
    expect(modelBox().getAttribute("aria-expanded")).toBe("true");
    expect(pickerRow("小模型")).toBeTruthy();
    cleanup();

    await openAgents({ agents: [agentOf(AG1, { model: SITE_MODEL, modelUsable: true })] });
    await openRow("小助手");
    expect(modelRow().textContent).toContain("小模型");
    expect(mainText()).not.toContain("这个模型不可用");
    expect(rowOf("小助手").querySelector(".tag").textContent).toBe("可回复");
    expect(inMain().queryByRole("button", { name: /模型不可用/ })).toBeNull();
  });

  it("a focus on the model field asked for by the tag does not outlive the form it was asked for: no model to choose there, leave, edit again — nothing is focused", async () => {
    const now = { models: { siteModels: [], providerDefaults: MODELS.providerDefaults }, providers: [] };
    await openAgents({
      agents: [agentOf(AG1, { model: SITE_MODEL, modelUsable: false })],
      api: { getModels: vi.fn(async () => now.models), listProviders: vi.fn(async () => ({ providers: now.providers })) },
    });
    await openRow("小助手");
    await click(inMain().getByRole("button", { name: "模型不可用，换一个模型" }));
    // Nothing can be chosen here: the form says so, and no picker is shown to focus.
    expect(mainText()).toContain("还没有可用的模型");
    await click(inMain().getByRole("button", { name: "取消" }));

    now.models = MODELS;
    now.providers = [PROVIDER];
    await click(inMain().getByRole("button", { name: /编辑/ }));
    expect(modelBox()).toBeTruthy();
    expect(document.activeElement).not.toBe(modelBox());
    expect(modelBox().getAttribute("aria-expanded")).not.toBe("true");
  });

  it("the 模型不可用 tag is the Agent's owner's only: for anyone else nothing of it is rendered — no text, no element", () => {
    const agent = agentOf(AG1, { model: SITE_MODEL, modelUsable: false });
    render(
      <StoreProvider initialState={emptyState()}>
        <span data-testid="mine">
          <ModelGoneTag agent={{ ...agent, mine: true }} />
        </span>
        <span data-testid="theirs">
          <ModelGoneTag agent={{ ...agent, mine: false }} />
        </span>
      </StoreProvider>,
    );
    expect(within(screen.getByTestId("mine")).getByRole("button", { name: "模型不可用，换一个模型" }).textContent).toBe("模型不可用");
    expect(screen.getByTestId("theirs").childNodes).toHaveLength(0);
    expect(screen.getByTestId("theirs").textContent).toBe("");
  });
});

describe("creating an Agent", () => {
  it("with only a name posts exactly that and the site's first model, chosen already, and lands in its conversation", async () => {
    let app;
    const createAgent = vi.fn(async () => {
      app.env.sync = () => syncOf([agentConv(A1, AG1)], [wire(A1, 1, AG1, "你好，我是 MyBot。")], [...PRINCIPALS, agentPrincipal(AG1, "mybot", "MyBot")]);
      return agentOf(AG1, { handle: "mybot", name: "MyBot", model: SITE_MODEL });
    });
    app = await openAgents({ api: { createAgent } });
    await openCreate();
    type("名称", "  MyBot ");
    expect(inMain().getByLabelText("账号名").value).toBe("mybot");
    expect(modelBox().textContent).toBe("小模型");
    await click(createButton());
    expect(createAgent).toHaveBeenCalledTimes(1);
    expect(createAgent.mock.calls[0][0]).toEqual({
      namePart: "mybot",
      name: "MyBot",
      replyMode: "always",
      groupMentions: "members",
      chainBudget: "50",
      reasoning: "none",
      model: SITE_MODEL,
    });
    await flush();
    expect(sectionShown()).toContain("消息");
    expect(chatTitle()).toBe("MyBot");
  });

  // The user test of 2026-12-04: between landing in the new chat and its greeting (seconds), the chat shows the Agent writing — the
  // indicator any reply has — whether the service's pushes (the new conversation, its greeting's run queued) come before the create
  // answer or after it. Nothing is faked: the run is the service's (`GET …/run`, the `run` push).
  for (const order of ["pushes before the answer", "pushes after the answer"]) {
    it(`lands in a chat that shows the greeting being written (${order}), with no message yet`, async () => {
      const R1 = "00000000-0000-4000-8000-0000000000e5";
      let app;
      const queued = { id: R1, status: "queued", coversSeq: 0 };
      const createAgent = vi.fn(async () => {
        app.env.sync = () => syncOf([agentConv(A1, AG1)], [], [...PRINCIPALS, agentPrincipal(AG1, "mybot", "MyBot")]);
        app.transport.handlers.run = () => ({ run: queued });
        if (order === "pushes before the answer") {
          push(app.transport, { type: "conversation", id: A1 });
          push(app.transport, { type: "run", conversationId: A1, run: queued });
        }
        return agentOf(AG1, { handle: "mybot", name: "MyBot", model: SITE_MODEL, persona: "" });
      });
      app = await openAgents({ api: { createAgent } });
      app.transport.handlers.run = () => ({ run: null });
      await openCreate();
      type("名称", "MyBot");
      await chooseModel("小模型 · 免费");
      await click(createButton());
      await flush();
      if (order === "pushes after the answer") {
        await push(app.transport, { type: "conversation", id: A1 });
        await push(app.transport, { type: "run", conversationId: A1, run: queued });
      }
      await flush();
      expect(window.location.pathname).toBe(`/chat/${A1}`);
      const list = document.querySelector("ol.messages");
      expect(list.textContent).toContain("正在回复…");
      expect(inMain().getByRole("button", { name: "停止生成" })).not.toBeNull();
      // The one item is the reply being written: no message of the Agent's is there yet, and none is made up. (Above it, the time line its
      // message will take, the first of the conversation: nothing moves when it comes.)
      const items = [...list.querySelectorAll(":scope > li:not(.msg-time)")].filter((li) => li.textContent !== "");
      expect(items.map((li) => li.className)).toEqual(["msg theirs streaming"]);
      expect(items[0].previousElementSibling.matches(".msg-time")).toBe(true);
      expect(items[0].textContent).toContain("正在回复…");
    });
  }

  // The owner, 2026-12-04: 「明明创建了，怎么没反应，接下来会发生什么，我该做什么？」 — the seconds between 创建 and the Agent's first words.
  describe("the greeting the create answer names", () => {
    const R1 = "00000000-0000-4000-8000-0000000000e6";
    const queued = { id: R1, status: "queued", retryable: false, greets: true };
    const LINE = "已创建。MyBot 正在向你打招呼…";
    const list = () => document.querySelector("ol.messages");
    // (The time line its greeting will take aside.)
    const shown = () => [...list().querySelectorAll(":scope > li:not(.msg-time)")].filter((li) => li.textContent !== "");
    const runPush = (app, run) => push(app.transport, { type: "run", conversationId: A1, run: { ...queued, ...run } });
    /** Creates MyBot, its create answer carrying `greeting` (none: omitted); the run's own read (`GET …/run`) never answers. */
    async function created({ greeting = queued, persona = "", replyMode = "always" } = {}) {
      let app;
      const createAgent = vi.fn(async () => {
        app.env.sync = () => syncOf([agentConv(A1, AG1)], [], [...PRINCIPALS, agentPrincipal(AG1, "mybot", "MyBot")]);
        return { ...agentOf(AG1, { handle: "mybot", name: "MyBot", model: SITE_MODEL, persona, replyMode }), ...(greeting ? { greeting } : {}) };
      });
      app = await openAgents({ api: { createAgent } });
      app.transport.handlers.run = () => new Promise(() => {});
      await openCreate();
      type("名称", "MyBot");
      await chooseModel("小模型 · 免费");
      await click(createButton());
      await flush();
      expect(window.location.pathname).toBe(`/chat/${A1}`);
      return app;
    }

    it("is shown being written from the chat's first frame — no push, no answer of its run's own read: the page's line, then 正在回复…, and no message", async () => {
      await created();
      expect(shown().map((li) => li.className)).toEqual(["msg-system greeting-wait", "msg theirs streaming"]);
      expect(shown()[0].textContent).toBe(LINE);
      expect(shown()[0].getAttribute("role")).toBe("status");
      expect(shown()[1].textContent).toContain("正在回复…");
      // The line is the page's: no avatar, no name, nothing of a message.
      expect(shown()[0].querySelector(".msg-meta, .bubble")).toBeNull();
    });

    it("streams its text as any reply does, the line above it; the line goes once its message arrives", async () => {
      const app = await created({ persona: "简短。" });
      await runPush(app, { status: "running" });
      await push(app.transport, { type: "delta", conversationId: A1, runId: R1, text: "你好，我是 MyBot。" });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(REVEAL_MAX_LAG_MS + 100);
      });
      expect(shown().map((li) => li.className)).toEqual(["msg-system greeting-wait", "msg theirs streaming"]);
      expect(shown()[1].textContent).toContain("你好，我是 MyBot。");
      await push(app.transport, { type: "message", message: wire(A1, 1, AG1, "你好，我是 MyBot。") });
      await runPush(app, { status: "done" });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(REVEAL_MAX_LAG_MS + 100);
      });
      expect(list().textContent).not.toContain(LINE);
      expect(list().querySelector("li.greeting-wait")).toBeNull();
      expect(list().textContent).toContain("你好，我是 MyBot。");
    });

    it("a set-up greeting that failed at the provider replaces the line with the failed-reply line, which says that any message starts the set-up — no 重试, no animation left", async () => {
      const app = await created();
      await runPush(app, { status: "failed", error: "provider_rejected", retryable: false });
      expect(list().querySelector("li.greeting-wait")).toBeNull();
      expect(list().querySelector("li.streaming")).toBeNull();
      const failed = list().querySelector("li.run-status");
      expect(failed).not.toBeNull();
      // (The Agent by its name, never 「它」.)
      expect(failed.textContent).toContain("给 MyBot 发一条消息，就会开始设定。");
      expect(failed.textContent).toContain(greetingFailedNext("MyBot"));
      expect(failed.textContent).not.toContain("它");
      expect(within(failed).queryByRole("button", { name: /重试/ })).toBeNull();
      // Nor does the empty conversation's hint stand beside it.
      expect(list().textContent).not.toContain("说点什么吧");
    });

    it("an Agent that answers only when called: its failed set-up greeting says to call it — an ordinary message would start nothing", async () => {
      const app = await created({ replyMode: "mention" });
      await runPush(app, { status: "failed", error: "provider_rejected", retryable: false });
      const failed = list().querySelector("li.run-status");
      expect(failed.textContent).toContain("在消息里 @MyBot，就会开始设定。");
      expect(failed.textContent).toContain(greetingFailedNext("MyBot", true));
      expect(failed.textContent).not.toContain("给 MyBot 发一条消息");
    });

    it("a hello that could not be made (a persona given) ends quietly: the line and the animation go, the empty conversation's hint stays", async () => {
      const app = await created({ persona: "简短。" });
      await runPush(app, { status: "cancelled" });
      expect(list().querySelector("li.greeting-wait")).toBeNull();
      expect(list().querySelector("li.streaming")).toBeNull();
      expect(list().querySelector("li.run-status")).toBeNull();
      expect(list().textContent).toContain("和 MyBot 说点什么吧。");
    });

    it("no greeting queued (a persona given, the owner's replies a minute used up): the empty conversation as before — no line, no animation", async () => {
      await created({ greeting: null, persona: "简短。" });
      expect(list().querySelector("li.greeting-wait")).toBeNull();
      expect(list().querySelector("li.streaming")).toBeNull();
      expect(list().textContent).toContain("和 MyBot 说点什么吧。");
    });
  });

  it("the chat it lands in takes the form's entry, also when the conversation arrives a moment later: Back is the Agent list, never the form or the Agent's page", async () => {
    let app;
    const createAgent = vi.fn(async () => {
      app.env.sync = () => syncOf([agentConv(A1, AG1)], [wire(A1, 1, AG1, "你好，我是 MyBot。")], [...PRINCIPALS, agentPrincipal(AG1, "mybot", "MyBot")]);
      return agentOf(AG1, { handle: "mybot", name: "MyBot", model: SITE_MODEL });
    });
    app = await openAgents({ api: { createAgent } });
    await openCreate();
    expect(window.location.pathname).toBe("/agents/new");
    const formIndex = window.history.state.index;
    type("名称", "MyBot");
    await chooseModel("小模型 · 免费");
    await click(createButton());
    await flush();
    expect(window.location.pathname).toBe(`/chat/${A1}`);
    expect(window.history.state.index).toBe(formIndex);
    await act(async () => {
      window.history.back();
      await vi.advanceTimersByTimeAsync(60);
    });
    await flush();
    expect(window.location.pathname).toBe("/agents");
  });

  it("a person who moved on before the conversation arrived keeps the entry they are in: the chat is pushed over it", async () => {
    const createAgent = vi.fn(async () => agentOf(AG1, { handle: "mybot", name: "MyBot", model: SITE_MODEL }));
    const app = await openAgents({ api: { createAgent } });
    await openCreate();
    type("名称", "MyBot");
    await chooseModel("小模型 · 免费");
    await click(createButton());
    await flush();
    await click(rail(/^通讯录/));
    expect(window.location.pathname).toBe("/contacts");
    const index = window.history.state.index;
    app.env.sync = () => syncOf([agentConv(A1, AG1)], [wire(A1, 1, AG1, "你好，我是 MyBot。")], [...PRINCIPALS, agentPrincipal(AG1, "mybot", "MyBot")]);
    await act(async () => app.layer.actions.syncNow());
    await flush();
    expect(window.location.pathname).toBe(`/chat/${A1}`);
    expect(window.history.state.index).toBe(index + 1);
    await act(async () => {
      window.history.back();
      await vi.advanceTimersByTimeAsync(60);
    });
    await flush();
    expect(window.location.pathname).toBe("/contacts");
  });

  it("on a phone: after creating, Back is the Agent list with the tab bar, and 消息 is the conversation list (twice over), not the new chat again", async () => {
    window.matchMedia = (query) => ({ matches: ["(max-width: 640px)", "(max-width: 860px)", "(pointer: coarse)"].includes(query), media: query, addEventListener() {}, removeEventListener() {} });
    try {
      let app;
      const createAgent = vi.fn(async () => {
        app.env.sync = () => syncOf([agentConv(A1, AG1)], [wire(A1, 1, AG1, "你好，我是 MyBot。")], [...PRINCIPALS, agentPrincipal(AG1, "mybot", "MyBot")]);
        return agentOf(AG1, { handle: "mybot", name: "MyBot", model: SITE_MODEL });
      });
      app = await openAgents({ api: { createAgent } });
      await openCreate();
      type("名称", "MyBot");
      await chooseModel("小模型 · 免费");
      await click(createButton());
      await flush();
      expect(window.location.pathname).toBe(`/chat/${A1}`);
      expect(screen.queryByRole("navigation", { name: "主导航" })).toBeNull();
      await act(async () => {
        window.history.back();
        await vi.advanceTimersByTimeAsync(60);
      });
      await flush();
      expect(window.location.pathname).toBe("/agents");
      for (let i = 0; i < 2; i += 1) {
        await click(rail(/^消息/));
        expect(window.location.pathname).toBe("/");
        expect(document.querySelector(".app").dataset.pane).toBe("list");
        expect(document.querySelector(".app").dataset.tabbar).toBe("on");
        expect(rowNames()).toContain("MyBot");
      }
    } finally {
      delete window.matchMedia;
    }
  });

  it("a model is chosen from the start: the site's first in its own order, though the picker lists 不花点数 first; without a site model, the first of mine that can be used; choosing none is nothing to be kept", async () => {
    const local = { ...MODELS.siteModels[0], id: "local", tier: "none", label: "本地模型" };
    await openAgents({ models: { ...MODELS, siteModels: [...MODELS.siteModels, local] } });
    await openCreate();
    expect(modelBox().textContent).toBe("小模型");
    // It is no answer of mine: a form left with it alone kept nothing.
    await click(inMain().getByRole("button", { name: /返回/ }));
    await openCreate();
    expect(keptLine()).toBeNull();
    cleanup();

    const own = PROVIDER.models.find((m) => m.name === "gpt-x");
    const createAgent = vi.fn(async () => agentOf(AG1));
    await openAgents({
      models: { siteModels: [], providerDefaults: MODELS.providerDefaults },
      providers: [providerOf(undefined, { models: [{ ...own, name: "off", unavailable: "interface_off", declared: ["openai_responses"] }, own] })],
      api: { createAgent },
    });
    await openCreate();
    expect(modelBox().textContent).toBe("gpt-x");
    type("名称", "MyBot");
    await click(createButton());
    expect(createAgent.mock.calls[0][0].model).toEqual({ source: "provider", providerId: PROVIDER.id, model: "gpt-x" });
  });

  it("the model chosen for me stays while it is offered, whatever comes first in a list read later; gone, the first takes its place", async () => {
    const [small, large] = MODELS.siteModels;
    const answer = deferred();
    const getModels = vi.fn(() => answer.promise);
    const app = await openAgents({ api: { getModels } });
    await openCreate();
    // (The list held from the connection is shown at once, while the form reads it afresh.)
    expect(modelBox().textContent).toBe("小模型");
    await act(async () => answer.resolve({ ...MODELS, siteModels: [large, small] }));
    await flush();
    expect(modelBox().textContent).toBe("小模型");
    getModels.mockImplementation(async () => ({ ...MODELS, siteModels: [large] }));
    await act(async () => app.layer.actions.loadModels());
    await flush();
    expect(modelBox().textContent).toContain("大模型");
    // The one that took its place is the one that stays now.
    getModels.mockImplementation(async () => ({ ...MODELS, siteModels: [small, large] }));
    await act(async () => app.layer.actions.loadModels());
    await flush();
    expect(modelBox().textContent).toContain("大模型");
  });

  it("an Agent of mine that has no model is not given one by opening its form", async () => {
    const patchAgent = vi.fn();
    await openAgents({ agents: [agentOf(AG1, { model: null })], api: { patchAgent } });
    await openRow("小助手");
    await click(inMain().getByRole("button", { name: /编辑/ }));
    expect(modelBox().textContent).toBe("请选择模型");
    expect(statusLine().textContent).toBe("还差一样：模型");
  });

  it("更多 holds the account name, filled in: closed until something is wrong with it, then open and not shut again under my typing", async () => {
    const createAgent = vi.fn(async () => {
      throw apiError(409, "handle_taken");
    });
    await openAgents({ api: { createAgent } });
    await openCreate();
    const more = inMain().getByText("更多", { selector: "summary" }).closest("details");
    expect(more.open).toBe(false);
    expect(more.contains(inMain().getByLabelText("账号名"))).toBe(true);
    expect(more.contains(inMain().getByLabelText("名称"))).toBe(false);
    expect(more.contains(modelBox())).toBe(false);
    // By its words, and shut again.
    await click(inMain().getByText("更多", { selector: "summary" }));
    expect(more.open).toBe(true);
    await click(inMain().getByText("更多", { selector: "summary" }));
    expect(more.open).toBe(false);
    type("名称", "MyBot");
    await click(createButton());
    expect(more.open).toBe(true);
    expect(more.textContent).toContain("你已经有一个用这个账号名的 Agent 了，请换一个。");
    // (The refusal goes at the first letter; the box stays.)
    type("账号名", "mybot2");
    expect(more.textContent).not.toContain("请换一个");
    expect(more.open).toBe(true);
  });

  it("the bar's status line says what is still missing (名称, 账号名); the button always reads 创建 Agent, enabled once nothing is", async () => {
    const createAgent = vi.fn();
    await openAgents({ api: { createAgent } });
    await openCreate();
    const submit = () => inMain().getByRole("button", { name: "创建 Agent" });
    const says = (text, disabled) => {
      // The missing words live only in the status line (nothing generic, and nothing once nothing is missing); the button never says them.
      expect(statusLine().textContent).toBe(disabled ? text : "");
      expect(submit().textContent).toBe("创建 Agent");
      expect(submit().disabled).toBe(disabled);
      expect(inMain().queryByRole("button", { name: /^还差/ })).toBeNull();
    };
    // The account name is suggested and a model is chosen, so at first one thing is missing.
    says("还差一样：名称", true);
    type("账号名", "");
    says("还差：名称、账号名", true);
    type("账号名", "mybot");
    type("名称", "MyBot");
    says("创建 Agent", false);
    type("账号名", " ");
    says("还差一样：账号名", true);
    // Enter in a field sends nothing while something is missing.
    fireEvent.submit(inMain().getByLabelText("名称").closest("form"));
    await flush();
    expect(createAgent).not.toHaveBeenCalled();
  });

  it("missing fields reach keyboard and screen-reader users: one persistent status line, Enter focuses the first missing field, the three are aria-required", async () => {
    const createAgent = vi.fn();
    await openAgents({ api: { createAgent } });
    await openCreate();
    const live = statusLine();
    expect(live.getAttribute("role")).toBe("status");
    for (const label of ["名称", "账号名"]) expect(inMain().getByLabelText(label).getAttribute("aria-required"), label).toBe("true");
    expect(modelBox().getAttribute("aria-required")).toBe("true");
    const enter = async () => {
      fireEvent.submit(inMain().getByLabelText("名称").closest("form"));
      await flush();
    };
    // Nothing typed: 名称.
    await enter();
    expect(document.activeElement).toBe(inMain().getByLabelText("名称"));
    expect(live.textContent).toBe("还差一样：名称");
    // A name, and the account name emptied: 更多 is open round it.
    type("名称", "MyBot");
    type("账号名", "");
    await enter();
    expect(document.activeElement).toBe(inMain().getByLabelText("账号名"));
    expect(document.activeElement.closest("details").open).toBe(true);
    expect(statusLine()).toBe(live);
    expect(live.textContent).toBe("还差一样：账号名");
    expect(createAgent).not.toHaveBeenCalled();
    // No model can be used (mine is there, with why not): the picker.
    cleanup();
    forgetDrafts();
    await openAgents({
      models: { siteModels: [], providerDefaults: MODELS.providerDefaults },
      providers: [providerOf(undefined, { models: [{ ...PROVIDER.models[0], unavailable: "interface_off", declared: ["openai_responses"] }] })],
    });
    await openCreate();
    expect(statusLine().textContent).toBe("还差：名称、模型");
    type("名称", "MyBot");
    await enter();
    expect(document.activeElement).toBe(modelBox());
    // On the edit page the two it has are required too (the account name is read-only there).
    cleanup();
    await openAgents({ agents: [agentOf(AG1, { model: SITE_MODEL })] });
    await openRow("小助手");
    await click(inMain().getByRole("button", { name: /编辑/ }));
    expect(inMain().getByLabelText("名称").getAttribute("aria-required")).toBe("true");
    expect(modelBox().getAttribute("aria-required")).toBe("true");
    type("名称", " ");
    fireEvent.submit(inMain().getByLabelText("名称").closest("form"));
    await flush();
    expect(document.activeElement).toBe(inMain().getByLabelText("名称"));
    expect(statusLine().textContent).toBe("还差一样：名称");
    expect(inMain().getByRole("button", { name: "保存" }).disabled).toBe(true);
  });

  it("a real Enter keypress in a one-line box, the button disabled (so the browser sends nothing), focuses the first missing field; one that confirms an input method's candidate, or in the persona, does not", async () => {
    const createAgent = vi.fn();
    const off = { ...PROVIDER.models[0], unavailable: "interface_off", declared: ["openai_responses"] };
    await openAgents({ models: { siteModels: [], providerDefaults: MODELS.providerDefaults }, providers: [providerOf(undefined, { models: [off] })], api: { createAgent } });
    await openCreate();
    // What the browser does: the keydown reaches the form; a disabled submit button means no submit event follows (jsdom sends none either).
    const press = (box, init = {}) => {
      box.focus();
      return fireEvent.keyDown(box, { key: "Enter", code: "Enter", keyCode: 13, ...init });
    };
    const submitted = vi.fn();
    inMain().getByLabelText("名称").closest("form").addEventListener("submit", submitted);
    type("名称", "MyBot");
    expect(inMain().getByRole("button", { name: "创建 Agent" }).disabled).toBe(true);
    // The name typed, the model missing: Enter in 名称 goes to the model's picker, and the key's default (implicit submission) is taken.
    expect(press(inMain().getByLabelText("名称"))).toBe(false);
    expect(document.activeElement).toBe(modelBox());
    // From 简介 (any one-line box): the same.
    expect(press(inMain().getByLabelText("简介"))).toBe(false);
    expect(document.activeElement).toBe(modelBox());
    // 名称 emptied: from 擅长领域 to 名称.
    type("名称", "");
    press(inMain().getByLabelText("擅长领域"));
    expect(document.activeElement).toBe(inMain().getByLabelText("名称"));
    // Enter confirming a candidate belongs to the input method; a new line in the persona is the textarea's.
    expect(press(inMain().getByLabelText("简介"), { isComposing: true, keyCode: 229 })).toBe(true);
    expect(document.activeElement).toBe(inMain().getByLabelText("简介"));
    expect(press(personaBox())).toBe(true);
    expect(document.activeElement).toBe(personaBox());
    expect(submitted).not.toHaveBeenCalled();
    expect(createAgent).not.toHaveBeenCalled();
    // Nothing missing: Enter is left to the browser (its implicit submission, the button enabled).
    cleanup();
    await openAgents({ api: { createAgent } });
    await openCreate();
    type("名称", "MyBot");
    expect(press(inMain().getByLabelText("简介"))).toBe(true);
    expect(document.activeElement).toBe(inMain().getByLabelText("简介"));
  });

  it("while the models load or no provider exists, that reason stays AND a missing 名称 or 账号名 is still said (not the model)", async () => {
    const providers = deferred();
    await openAgents({ api: { listProviders: vi.fn(() => providers.promise) } });
    await openCreate();
    const reasons = () => [...statusLine().querySelectorAll(".reason")].map((r) => r.textContent);
    expect(reasons()).toEqual(["正在读取可用的模型…", "还差一样：名称"]);
    expect(inMain().getByRole("button", { name: "创建 Agent" }).disabled).toBe(true);
    type("账号名", "");
    expect(reasons()).toEqual(["正在读取可用的模型…", "还差：名称、账号名"]);
    fireEvent.submit(inMain().getByLabelText("名称").closest("form"));
    await flush();
    expect(document.activeElement).toBe(inMain().getByLabelText("名称"));
    type("名称", "MyBot");
    type("账号名", "mybot");
    expect(reasons()).toEqual(["正在读取可用的模型…"]);
    expect(inMain().getByRole("button", { name: "创建 Agent" }).disabled).toBe(true);
    cleanup();
    forgetDrafts();

    await openAgents({ models: { siteModels: [], providerDefaults: MODELS.providerDefaults }, providers: [] });
    await openCreate();
    expect(reasons()).toEqual(["还没有可用的模型，需要先添加模型供应商", "还差一样：名称"]);
    expect(inMain().getByRole("button", { name: "创建 Agent" }).disabled).toBe(true);
    type("名称", "MyBot");
    expect(reasons()).toEqual(["还没有可用的模型，需要先添加模型供应商"]);
    expect(inMain().getByRole("button", { name: "创建 Agent" }).disabled).toBe(true);
  });

  it("必填 only in the first card's title on the create page; no 选填 words or asterisks; no 主人 row on the create or the edit page", async () => {
    await openAgents({ agents: [agentOf(AG1, { model: SITE_MODEL })] });
    await openCreate();
    // The owner's layout (2026-12-05) heads the first card 基本设置（必填）: that title is the one place the word is.
    expect(mainText().split("必填")).toHaveLength(2);
    expect(inMain().getByRole("heading", { name: "基本设置（必填）" })).toBeTruthy();
    for (const word of ["选填", "*", "主人：", "你（不可修改）"]) expect(mainText()).not.toContain(word);
    expect([...document.querySelectorAll(".main-col .field-label, .main-col label")].map((l) => l.textContent)).not.toContain("主人");
    await openRow("小助手");
    await click(inMain().getByRole("button", { name: /编辑/ }));
    expect(personaBox()).toBeTruthy();
    for (const word of ["必填", "选填", "*", "你（不可修改）"]) expect(mainText()).not.toContain(word);
    expect([...document.querySelectorAll(".main-col .field-label, .main-col label")].map((l) => l.textContent)).not.toContain("主人");
  });

  it("keeps the blocking reasons that are not a missing field: the models still loading", async () => {
    const providers = deferred();
    await openAgents({ api: { listProviders: vi.fn(() => providers.promise) } });
    await openCreate();
    type("名称", "MyBot");
    const submit = inMain().getByRole("button", { name: "创建 Agent" });
    expect(submit.disabled).toBe(true);
    expect(document.querySelector(".main-col .form-actions .reason").textContent).toBe("正在读取可用的模型…");
    expect(statusLine().textContent).toBe("正在读取可用的模型…");
  });

  it("suggests an account name from an ASCII name, a random one otherwise, and never changes one I typed", async () => {
    await openAgents();
    await openCreate();
    const handleBox = () => inMain().getByLabelText("账号名");
    expect(handleBox().value).toMatch(/^agent_[a-z0-9]{6}$/);
    const random = handleBox().value;
    type("名称", "My Bot 2");
    expect(handleBox().value).toBe("my_bot_2");
    type("名称", "小助手");
    expect(handleBox().value).toBe(random);
    type("名称", "a");
    expect(handleBox().value).toBe(random);
    // A name part may be 2 characters (family names).
    type("名称", "ab");
    expect(handleBox().value).toBe("ab");
    type("账号名", "my_own");
    type("名称", "Different");
    expect(handleBox().value).toBe("my_own");
    expect(mainText()).toContain("创建后不可修改");
  });

  it("checks the fields as the service does, inline, before any request", async () => {
    const createAgent = vi.fn();
    await openAgents({ api: { createAgent } });
    await openCreate();
    await chooseModel("小模型 · 免费");
    // (A name left empty is not refused here: the button says it is missing, above.)
    type("名称", "名".repeat(21));
    type("账号名", "No");
    type("简介", "介".repeat(41));
    type("擅长领域", "领".repeat(21));
    fireEvent.change(personaBox(), { target: { value: "人".repeat(20001) } });
    await click(createButton());
    for (const text of ["名称不超过 20 个字", "账号名为 2 到 24 位小写字母、数字或下划线", "简介不超过 40 个字", "擅长领域不超过 20 个字", "人设不超过 20000 个字"]) {
      expect(screen.getByText(text)).toBeTruthy();
    }
    expect(createAgent).not.toHaveBeenCalled();
    expect(inMain().getByLabelText("名称").getAttribute("aria-invalid")).toBe("true");
    expect(mainText()).toContain("20001 / 20000");
  });

  it("sends what was filled in: intro, field, persona (trimmed), reply mode, reasoning, a provider model", async () => {
    const createAgent = vi.fn(async () => agentOf(AG1));
    await openAgents({ api: { createAgent } });
    await openCreate();
    type("名称", "旅行家");
    type("账号名", "traveller");
    type("简介", " 陪你规划旅行 ");
    type("擅长领域", "旅行");
    await chooseModel("gpt-x");
    pickOption(inMain().getByLabelText("思考程度"), "high");
    fireEvent.change(personaBox(), { target: { value: "\n你是一位旅行家。\n" } });
    pickOption(inMain().getByLabelText("私聊回复方式"), "mention");
    await click(createButton());
    expect(createAgent.mock.calls[0][0]).toEqual({
      namePart: "traveller",
      name: "旅行家",
      intro: "陪你规划旅行",
      field: "旅行",
      persona: "你是一位旅行家。",
      replyMode: "mention",
      groupMentions: "members",
      chainBudget: "50",
      reasoning: "high",
      model: { source: "provider", providerId: P1, model: "gpt-x" },
    });
  });

  it("handle_taken shows under the account name, not as a toast", async () => {
    const createAgent = vi.fn(async () => {
      throw apiError(409, "handle_taken");
    });
    await openAgents({ api: { createAgent } });
    await openCreate();
    type("名称", "MyBot");
    await chooseModel("小模型 · 免费");
    await click(createButton());
    const handleField = inMain().getByLabelText("账号名").closest(".field");
    expect(handleField.textContent).toContain("你已经有一个用这个账号名的 Agent 了，请换一个。");
    expect(inMain().getByLabelText("账号名").getAttribute("aria-invalid")).toBe("true");
    expect(toastText()).toBeNull();
    expect(sectionShown()).toContain("Agent");
  });

  it("agent_limit shows inline with the tier's limit, not as a toast", async () => {
    const createAgent = vi.fn(async () => {
      throw apiError(403, "agent_limit");
    });
    const getUsage = vi.fn(async () => usageOf({ agentLimit: 20, agentCount: 20 }));
    await openAgents({ api: { createAgent, getUsage } });
    await openCreate();
    type("名称", "MyBot");
    await chooseModel("小模型 · 免费");
    await click(createButton());
    expect(mainText()).toContain("你的 Agent 数量已达到当前档位的上限（最多 20 个）。删除不用的 Agent 后可以再创建。");
    expect(toastText()).toBeNull();
  });

  it("a refusal said above the bar (after both columns, maybe screens below the button pressed) is scrolled into view when it comes", async () => {
    const scrolled = [];
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function scrollIntoView(options) {
      scrolled.push([this, options]);
    });
    const createAgent = vi.fn(async () => {
      throw apiError(403, "agent_limit");
    });
    await openAgents({ api: { createAgent } });
    await openCreate();
    type("名称", "MyBot");
    await chooseModel("小模型 · 免费");
    scrolled.length = 0;
    await click(createButton());
    const notice = [...document.querySelectorAll(".main-col form > .notice")].find((n) => n.textContent.includes("上限"));
    expect(notice).toBeTruthy();
    expect(scrolled.map(([el]) => el)).toContain(notice);
    expect(scrolled.find(([el]) => el === notice)[1]).toMatchObject({ block: "nearest" });
  });

  it("the refusal is scrolled to again when its text grows (agent_limit gains the tier's number once the usage is read)", async () => {
    const scrolled = [];
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function scrollIntoView() {
      scrolled.push(this);
    });
    const createAgent = vi.fn(async () => {
      throw apiError(403, "agent_limit");
    });
    const usage = deferred();
    let reads = 0;
    // The page's own first read answers at once, without a limit (the notice starts with the plain words); the one the refusal asks for waits.
    const getUsage = vi.fn(async () => (reads++ === 0 ? usageOf({ agentLimit: undefined }) : usage.promise));
    await openAgents({ api: { createAgent, getUsage } });
    await openCreate();
    type("名称", "MyBot");
    await chooseModel("小模型 · 免费");
    scrolled.length = 0;
    await click(createButton());
    const notice = () => [...document.querySelectorAll(".main-col form > .notice")].find((n) => n.textContent.includes("上限"));
    expect(notice().textContent).not.toContain("最多");
    const before = scrolled.filter((el) => el === notice()).length;
    expect(before).toBeGreaterThan(0);
    await act(async () => usage.resolve(usageOf({ agentLimit: 20, agentCount: 20 })));
    await flush();
    expect(notice().textContent).toContain("最多 20 个");
    expect(scrolled.filter((el) => el === notice()).length).toBeGreaterThan(before);
  });

  it("while it is sent the button keeps its words (创建 Agent / 保存), disabled, and the form cannot be sent twice", async () => {
    const pending = deferred();
    const createAgent = vi.fn(() => pending.promise);
    await openAgents({ api: { createAgent } });
    await openCreate();
    type("名称", "MyBot");
    await chooseModel("小模型 · 免费");
    await click(createButton());
    expect(createButton().textContent).toBe("创建 Agent");
    expect(createButton().disabled).toBe(true);
    expect(inMain().queryByRole("button", { name: "创建中…" })).toBeNull();
    fireEvent.submit(createButton().closest("form"));
    await flush();
    expect(createAgent).toHaveBeenCalledTimes(1);
    cleanup();
    // Editing: 保存 throughout.
    const saving = deferred();
    const patchAgent = vi.fn(() => saving.promise);
    await openAgents({ agents: [agentOf(AG1, { model: SITE_MODEL })], api: { patchAgent } });
    await openRow("小助手");
    await click(inMain().getByRole("button", { name: /编辑/ }));
    type("简介", "新的简介");
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(patchAgent).toHaveBeenCalledTimes(1);
    const save = inMain().getByRole("button", { name: "保存" });
    expect(save.textContent).toBe("保存");
    expect(save.disabled).toBe(true);
    expect(inMain().queryByRole("button", { name: "保存中…" })).toBeNull();
  });

  it("uploads the picked avatar once the Agent exists", async () => {
    let app;
    const order = [];
    const createAgent = vi.fn(async () => {
      order.push("create");
      app.env.sync = () => syncOf([agentConv(A1, AG1)], [], [...PRINCIPALS, agentPrincipal(AG1, "mybot", "MyBot")]);
      return agentOf(AG1, { handle: "mybot", name: "MyBot", model: SITE_MODEL });
    });
    const uploadAgentAvatar = vi.fn(async () => {
      order.push("avatar");
      return { ok: true };
    });
    app = await openAgents({ api: { createAgent, uploadAgentAvatar } });
    await openCreate();
    const file = fakeFile("bot.png", 1000, "image/png");
    // Nothing exists to store it on yet: the dialog's button says 确定 (never 保存) and makes no request.
    fireEvent.change(inMain().getByLabelText("选择头像图片"), { target: { files: [file] } });
    await flush();
    expect(within(dialog()).queryByRole("button", { name: "保存" })).toBeNull();
    await click(within(dialog()).getByRole("button", { name: "确定" }));
    expect(dialog()).toBeNull();
    expect(document.querySelector('img[alt="新头像预览"]').getAttribute("src")).toBe("blob:preview-1");
    expect(uploadAgentAvatar).not.toHaveBeenCalled();
    expect(createAgent).not.toHaveBeenCalled();
    type("名称", "MyBot");
    await chooseModel("小模型 · 免费");
    await click(createButton());
    expect(order).toEqual(["create", "avatar"]);
    expect(uploadAgentAvatar.mock.calls[0][0]).toBe(AG1);
    expect(sentCrop(uploadAgentAvatar.mock.calls[0])).not.toBe(file);
    await flush();
    expect(sectionShown()).toContain("消息");
  });

  it("holds the crop as a preview whose URL is revoked when it is dropped, replaced and when the form goes away", async () => {
    await openAgents({ api: { uploadAgentAvatar: vi.fn() } });
    await openCreate();
    await pickAvatar(fakeFile("bot.png", 1000, "image/png"), "确定");
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    await pickAvatar(fakeFile("bot.png", 1000, "image/png"), "确定");
    expect(URL.revokeObjectURL).toHaveBeenLastCalledWith("blob:preview-1");
    await click(inMain().getByRole("button", { name: "不用这张" }));
    expect(URL.revokeObjectURL).toHaveBeenLastCalledWith("blob:preview-2");
    await pickAvatar(fakeFile("bot.png", 1000, "image/png"), "确定");
    cleanup();
    expect(URL.revokeObjectURL).toHaveBeenLastCalledWith("blob:preview-3");
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(3);
  });

  it("nothing picked, or the pick dropped (不用这张): 取消 leaves at once and nothing is uploaded", async () => {
    const createAgent = vi.fn();
    const uploadAgentAvatar = vi.fn();
    await openAgents({ api: { createAgent, uploadAgentAvatar } });
    await openCreate();
    await pickAvatar(fakeFile("bot.png", 1000, "image/png"), "确定");
    await click(inMain().getByRole("button", { name: "不用这张" }));
    expect(document.querySelector('img[alt="新头像预览"]')).toBeNull();
    await click(inMain().getByRole("button", { name: "取消" }));
    expect(dialog()).toBeNull();
    expect(document.querySelector(".list-col h1").textContent).toBe("我的 Agent");
    expect(createAgent).not.toHaveBeenCalled();
    expect(uploadAgentAvatar).not.toHaveBeenCalled();
  });

  it("an avatar that fails to upload leaves the Agent created and says why on its page", async () => {
    let app;
    const createAgent = vi.fn(async () => {
      app.env.sync = () => syncOf([agentConv(A1, AG1)], [], [...PRINCIPALS, agentPrincipal(AG1, "mybot", "MyBot")]);
      return agentOf(AG1, { handle: "mybot", name: "MyBot", model: SITE_MODEL });
    });
    const uploadAgentAvatar = vi.fn(async () => {
      throw apiError(413, "too_large");
    });
    app = await openAgents({ api: { createAgent, uploadAgentAvatar } });
    await openCreate();
    await pickAvatar(fakeFile("bot.png", 1000, "image/png"), "确定");
    type("名称", "MyBot");
    await chooseModel("小模型 · 免费");
    await click(createButton());
    await flush();
    expect(sectionShown()).toContain("Agent");
    expect(document.querySelector(".main-col .profile-head h2").textContent).toContain("MyBot");
    expect(mainText()).toContain("Agent 已创建，但头像没有上传成功：头像不能超过 2 MB。");
    expect(rowNames()).toEqual(["MyBot"]);
  });
});

describe("the form's cards (the owner's layout, 2026-12-05)", () => {
  // Every setting offered: the site judges and searches the web, the model thinks, 主动参与群聊 is on.
  const ALL = { ...MODELS, proactiveAvailable: true, webSearchAvailable: true, webSearchPoints: "0.8" };
  const form = () => document.querySelector(".main-col form");
  /** The labels of a part of the form, in document order (a field's label, a switch's). */
  const labelsIn = (el) =>
    [...el.querySelectorAll(".field > label, .field > .field-label, label.check")].filter((l) => !l.closest(".avatar-editor .field")).map((l) => l.textContent.trim());
  // (Collapsed cards are regions too: only what is in them is hidden.)
  const regions = () => within(form()).getAllByRole("region", { hidden: true });
  const regionNames = () => regions().map((r) => r.getAttribute("aria-label") ?? document.getElementById(r.getAttribute("aria-labelledby")).textContent);
  const CARDS = {
    "Agent 档案": ["头像", "形象", "怎么称呼你", "简介", "擅长领域", "人设"],
    回复方式: ["思考程度", "回复别人时的思考程度", "私聊回复方式"],
    群聊: ["群里谁可以叫这个 Agent", "和别的 Agent 聊天最多花（点）", "主动参与群聊", "话多话少", "主动回复时的思考程度", "群里没找到时悄悄告诉我"],
    能力: ["联网搜索"],
    记忆: ["记忆", "先问我再记", "使用共用的“关于我”"],
  };
  const SETTINGS = ["回复方式", "群聊", "能力", "记忆"];
  /** A setting card's heading button. */
  const toggle = (title) => within(form()).getByRole("button", { name: title });
  /**
   * The window as a phone (the app's mobile width, 860px or less) or wide (anything wider: a desktop window, a tablet; the form then in one
   * column or two, which only the stylesheet decides) for the rest of the test; `resize(to)` changes it as a rotation or a resized window
   * would, telling the media queries' listeners.
   */
  const screenAs = (kind) => {
    let now = kind;
    const listeners = new Set();
    const PHONE_QUERIES = ["(max-width: 640px)", "(max-width: 860px)", "(pointer: coarse)"];
    window.matchMedia = (query) => ({
      get matches() {
        return now === "phone" && PHONE_QUERIES.includes(query);
      },
      media: query,
      addEventListener: (_type, listener) => listeners.add(listener),
      removeEventListener: (_type, listener) => listeners.delete(listener),
    });
    return {
      resize: (to) =>
        act(() => {
          now = to;
          for (const listener of [...listeners]) listener();
        }),
    };
  };
  const asPhone = () => screenAs("phone");
  /** A setting card's summary line (the toggle's description) on a phone. */
  const summary = (title) => {
    const button = toggle(title);
    const line = document.getElementById(button.getAttribute("aria-describedby"));
    expect(button.contains(line)).toBe(true);
    return line.textContent;
  };
  afterEach(() => {
    delete window.matchMedia;
  });

  it("creating: 基本设置（必填） (名称, 模型 with the provider note, 账号名 in 更多), Agent 档案, then the four setting cards — every setting in exactly one, in that order; the left column's cards, then the right's", async () => {
    await openAgents({ models: ALL });
    await openCreate();
    await chooseModel("gpt-x");
    fireEvent.click(inMain().getByRole("switch", { name: "主动参与群聊" }));
    expect(regionNames()).toEqual(["基本设置（必填）", ...Object.keys(CARDS)]);
    const [first, ...cards] = regions();
    expect(first.classList.contains("form-first")).toBe(true);
    expect(within(first).getByRole("heading", { name: "基本设置（必填）" }).querySelector("svg[aria-hidden='true']")).toBeTruthy();
    expect(labelsIn(first)).toEqual(["名称", "模型", "账号名"]);
    expect(first.textContent).toContain("会发送给所选模型的服务商");
    cards.forEach((card, i) => expect([regionNames()[i + 1], labelsIn(card)]).toEqual(Object.entries(CARDS)[i]));
    // Nothing outside them, and nothing twice.
    expect(labelsIn(form())).toEqual(["名称", "模型", "账号名", ...Object.values(CARDS).flat()]);
    // Two columns in the DOM: the left holds 基本设置 and Agent 档案, the right the four setting cards (CSS sets them side by side).
    const columns = [...form().querySelectorAll(".form-columns > .form-col")];
    expect(columns).toHaveLength(2);
    expect(regions().map((r) => columns.indexOf(r.closest(".form-col")))).toEqual([0, 0, 1, 1, 1, 1]);
    // Under Agent 档案's title: the quiet line, no heading of its own.
    expect(within(cards[0]).getByText("下面的可以先空着").tagName).toBe("P");
    expect(within(form()).queryByRole("heading", { name: "下面的可以先空着" })).toBeNull();
    // Keyboard order is the order on screen: nothing reorders it.
    expect(form().querySelectorAll("[tabindex]:not([tabindex='0']):not([tabindex='-1'])")).toHaveLength(0);
    for (const style of [...form().querySelectorAll("[style]")]) expect(style.getAttribute("style")).not.toMatch(/order|flex-direction:\s*(row|column)-reverse/);
    // No title calls an Agent 它.
    for (const heading of within(form()).getAllByRole("heading")) expect(heading.textContent).not.toContain("它");
  });

  it("下面的可以先空着 and, while the persona is empty, the line about the chat — by the Agent's name once it has one, never 它", async () => {
    await openAgents();
    await openCreate();
    const lines = () => [...document.querySelectorAll(".main-col .form-later p")].map((p) => p.textContent);
    expect(lines()).toEqual(["下面的可以先空着", "人设留空的话，Agent 会在聊天里和你一起定。"]);
    type("名称", "小橘");
    expect(lines()[1]).toBe("人设留空的话，小橘会在聊天里和你一起定。");
    type("名称", "  ");
    expect(lines()[1]).toBe("人设留空的话，Agent 会在聊天里和你一起定。");
    expect(lines()[1]).not.toContain("它");
    // A persona written: nothing is left to work out in the chat.
    fireEvent.change(personaBox(), { target: { value: "你是小橘。" } });
    expect(lines()).toEqual(["下面的可以先空着"]);
    fireEvent.change(personaBox(), { target: { value: "   " } });
    expect(lines()).toEqual(["下面的可以先空着", "人设留空的话，Agent 会在聊天里和你一起定。"]);
  });

  it("editing: the first card reads 基本设置 (no 必填), the account name read-only in it; the same cards after it", async () => {
    await openAgents({ agents: [agentOf(AG1, { model: { source: "provider", providerId: P1, model: "gpt-x" }, proactive: true })], models: ALL });
    await openRow("小助手");
    await click(inMain().getByRole("button", { name: /编辑/ }));
    expect(mainText()).not.toContain("必填");
    expect(mainText()).not.toContain("基本信息");
    const first = within(form()).getByRole("region", { name: "基本设置" });
    expect(first.classList.contains("form-first")).toBe(true);
    expect(within(first).getByRole("heading", { name: "基本设置" })).toBeTruthy();
    expect(labelsIn(first)).toEqual(["名称", "模型", "账号名"]);
    expect(first.textContent).toContain("（名字部分创建后不可修改，前面跟随你的账号名）");
    expect(regionNames()).toEqual(["基本设置", ...Object.keys(CARDS)]);
    const cards = regions().slice(1);
    // (形象 under 头像 once the Agent exists — design 2026-12-07 §3 — and, with a picture, its description right under it.)
    expect(labelsIn(cards[0])).toEqual(["头像", "形象", "小助手怎么称呼你", "小助手怎么称呼别人", "简介", "擅长领域", "人设"]);
    expect(labelsIn(cards[2])[0]).toBe("群里谁可以叫小助手");
    expect(first.compareDocumentPosition(cards[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("能力 is there only while there is an ability to switch: with no web search offered, no empty card", async () => {
    await openAgents();
    await openCreate();
    expect(regionNames()).toEqual(["基本设置（必填）", "Agent 档案", "回复方式", "群聊", "记忆"]);
  });

  it("wider than a phone (one column or two: a desktop window, a tablet): the four setting cards are always open and not collapsible — a plain heading, no button, no chevron, no summary", async () => {
    for (const setUp of [() => {}, () => screenAs("wide")]) {
      setUp();
      await openAgents({ models: ALL });
      await openCreate();
      for (const title of SETTINGS) {
        const card = inMain().getByRole("region", { name: title });
        const heading = within(card).getByRole("heading", { name: title });
        expect(heading.querySelector("button, svg"), title).toBeNull();
        expect(card.querySelector(".form-card-summary"), title).toBeNull();
        expect(card.querySelector(".form-card-body").hidden, title).toBe(false);
      }
      expect(form().querySelectorAll(".form-card-head button, .form-card-head [aria-expanded]")).toHaveLength(0);
      for (const name of ["联网搜索", "记忆", "先问我再记"]) expect(inMain().getByRole("switch", { name }), name).toBeTruthy();
      cleanup();
    }
  });

  it("on a phone: 基本设置 and Agent 档案 always open; the four setting cards start closed, each heading a button (named by the title, described by its summary) that one tap opens and another closes", async () => {
    asPhone();
    await openAgents({ models: ALL });
    await openCreate();
    expect(regionNames()).toEqual(["基本设置（必填）", ...Object.keys(CARDS)]);
    expect(within(form()).queryByRole("button", { name: /基本设置|Agent 档案/ })).toBeNull();
    for (const label of ["名称", "账号名", "简介", "人设"]) expect(inMain().getByLabelText(label).closest("[hidden]"), label).toBeNull();
    for (const title of SETTINGS) {
      const button = toggle(title);
      expect(button.getAttribute("aria-expanded"), title).toBe("false");
      expect(button.closest("h3")).toBeTruthy();
      expect(button.querySelector("svg[aria-hidden='true']"), title).toBeTruthy();
      // Named by the title alone; the summary is its description, said once.
      expect(document.getElementById(button.getAttribute("aria-labelledby")).textContent).toBe(title);
      expect(summary(title)).not.toBe("");
      const body = document.getElementById(button.getAttribute("aria-controls"));
      expect(body.hidden, title).toBe(true);
      expect(button.closest("section").contains(body)).toBe(true);
    }
    // Closed, what a card holds is not there at all (its values are the form's): nothing of it is focusable or in the accessibility tree.
    for (const label of ["私聊回复方式", "和别的 Agent 聊天最多花（点）"]) expect(inMain().queryByLabelText(label), label).toBeNull();
    expect(inMain().queryByRole("button", { name: "私聊回复方式" })).toBeNull();
    expect(inMain().queryByRole("textbox", { name: "和别的 Agent 聊天最多花（点）" })).toBeNull();
    for (const name of ["联网搜索", "记忆"]) expect(inMain().queryByRole("switch", { name }), name).toBeNull();
    fireEvent.click(toggle("回复方式"));
    expect(toggle("回复方式").getAttribute("aria-expanded")).toBe("true");
    expect(inMain().getByLabelText("私聊回复方式").closest("[hidden]")).toBeNull();
    expect(toggle("群聊").getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle("回复方式"));
    expect(toggle("回复方式").getAttribute("aria-expanded")).toBe("false");
    // The region keeps its name, the title.
    expect(inMain().getByRole("region", { name: "回复方式" })).toBeTruthy();
  });

  it("on a phone each summary says the card's current values, from the form's own labels, live — never 它", async () => {
    asPhone();
    await openAgents({ models: ALL });
    await openCreate();
    // No model yet: no thinking part. 主动参与 offered (the site judges): said.
    expect(summary("回复方式")).toBe("收到消息时回复");
    expect(summary("群聊")).toBe("所有群成员可以叫 · 不主动参与");
    expect(summary("能力")).toBe("联网搜索：开");
    expect(summary("记忆")).toBe("记忆：开 · 直接记");
    // A model that thinks: its level, by the level's label.
    await chooseModel("gpt-x");
    expect(summary("回复方式")).toBe("收到消息时回复 · 思考：不思考");
    // (A closed card holds nothing: each is opened to change it, and closed again.)
    const inCard = (title, change) => {
      fireEvent.click(toggle(title));
      change();
      fireEvent.click(toggle(title));
    };
    inCard("回复方式", () => {
      pickOption(inMain().getByLabelText("思考程度"), "high");
      pickOption(inMain().getByLabelText("私聊回复方式"), "mention");
    });
    expect(summary("回复方式")).toBe("仅在我点名时回复 · 思考：高");
    // A model that does not think: the part goes.
    await chooseModel("小模型 · 免费");
    expect(summary("回复方式")).toBe("仅在我点名时回复");
    inCard("群聊", () => {
      pickOption(inMain().getByLabelText("群里谁可以叫这个 Agent"), "owner");
      fireEvent.click(within(form()).getByLabelText("主动参与群聊"));
    });
    expect(summary("群聊")).toBe("仅我可以叫 · 主动参与");
    inCard("能力", () => fireEvent.click(within(form()).getByLabelText("联网搜索")));
    expect(summary("能力")).toBe("联网搜索：关");
    inCard("记忆", () => fireEvent.click(within(form()).getByLabelText("先问我再记")));
    expect(summary("记忆")).toBe("记忆：开 · 先问我再记");
    inCard("记忆", () => fireEvent.click(within(form()).getByRole("switch", { name: "记忆" })));
    expect(summary("记忆")).toBe("记忆：关");
    // Closed again: the summaries say what was set.
    for (const title of SETTINGS) expect(toggle(title).getAttribute("aria-expanded"), title).toBe("false");
    for (const title of SETTINGS) expect(summary(title)).not.toContain("它");
  });

  it("on a phone, with no judgement model on the site: 群聊's summary says 不主动参与", async () => {
    asPhone();
    await openAgents();
    await openCreate();
    expect(summary("群聊")).toBe("所有群成员可以叫 · 不主动参与");
  });

  it("on a phone, the summaries say what takes effect: an Agent saved with 主动参与 on, the site without a judgement model now — 不主动参与; a model no longer offered — no thinking level from its saved one", async () => {
    asPhone();
    // Saved with 主动参与 on and a level of thinking, on a model the site no longer lists and with no judgement model now.
    const gone = agentOf(AG1, { model: { source: "site", id: "gone-model" }, reasoning: "high", proactive: true });
    await openAgents({ agents: [gone], models: { ...MODELS, proactiveAvailable: false } });
    await openRow("小助手");
    await click(inMain().getByRole("button", { name: /编辑/ }));
    expect(summary("群聊")).toBe("所有群成员可以叫 · 不主动参与");
    expect(summary("回复方式")).toBe("收到消息时回复");
    // The card itself still shows the switch, on, with why it does nothing.
    fireEvent.click(toggle("群聊"));
    expect(inMain().getByRole("switch", { name: "主动参与群聊" }).checked).toBe(true);
    expect(inMain().getByText("站点现在没有配置判断模型，主动参与不会生效。可以先关掉。")).toBeTruthy();
  });

  it("on a phone, a card closed while a select's list is open takes the list with it (nothing of a closed card is left in the page)", async () => {
    const screen_ = screenAs("wide");
    await openAgents({ models: ALL });
    await openCreate();
    // Opened wide (cards open), its list opened, then narrowed to a phone where the card is closed by hand.
    await screen_.resize("phone");
    fireEvent.click(inMain().getByLabelText("私聊回复方式"));
    expect(document.querySelector('[role="listbox"]')).not.toBeNull();
    fireEvent.click(toggle("回复方式"));
    expect(toggle("回复方式").getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(inMain().queryByLabelText("私聊回复方式")).toBeNull();
  });

  it("opened on a phone, widened (cards open, no buttons), a select's list opened, narrowed again: the card is closed as it was, and its list is gone with it", async () => {
    const other = screenAs("phone");
    await openAgents({ models: ALL });
    await openCreate();
    await other.resize("wide");
    fireEvent.click(inMain().getByLabelText("私聊回复方式"));
    expect(document.querySelector('[role="listbox"]')).not.toBeNull();
    await other.resize("phone");
    expect(toggle("回复方式").getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector('[role="listbox"]')).toBeNull();
  });

  it("on a phone, 记忆 closed while the answer to the 回顾 question is on its way opens again when that answer is refused, the refusal in view", async () => {
    asPhone();
    const gate = deferred();
    const record = agentOf(AG1, { model: SITE_MODEL, memory: false });
    const patchAgent = vi.fn(() => gate.promise);
    const app = await openAgents({ agents: [record], api: { patchAgent } });
    app.transport.handlers.agent = () => record;
    await openRow("小助手");
    await click(inMain().getByRole("button", { name: /编辑/ }));
    fireEvent.click(toggle("记忆"));
    fireEvent.click(inMain().getByRole("switch", { name: "记忆" }));
    fireEvent.click(inMain().getByRole("button", { name: "也回顾一下" }));
    await flush();
    expect(patchAgent).toHaveBeenCalledTimes(1);
    fireEvent.click(toggle("记忆"));
    expect(toggle("记忆").getAttribute("aria-expanded")).toBe("false");
    gate.reject(apiError(409, "agent_deleted"));
    await flush();
    expect(toggle("记忆").getAttribute("aria-expanded")).toBe("true");
    const alert = within(inMain().getByRole("region", { name: "记忆" })).getByRole("alert");
    expect(alert.textContent).not.toBe("");
    expect(alert.closest("[hidden]")).toBeNull();
    // The other cards stay as they were.
    for (const title of ["回复方式", "群聊"]) expect(toggle(title).getAttribute("aria-expanded"), title).toBe("false");
  });

  it("what is scrolled to is kept clear of the bar by the bar's height as drawn (one status line or two, the home indicator's room), measured again when it changes", async () => {
    const observers = [];
    const had = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(callback) {
        this.callback = callback;
        observers.push(this);
      }
      observe() {}
      disconnect() {}
    };
    let height = 156;
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function offsetHeight() {
      return this.classList.contains("form-bar") ? height : 0;
    });
    try {
      asPhone();
      await openAgents({ models: { siteModels: [], providerDefaults: MODELS.providerDefaults }, providers: [] });
      await openCreate();
      // Two status lines (no provider, 名称 empty) on a phone: taller than the stylesheet's 120px before it is measured.
      expect([...statusLine().querySelectorAll(".reason")].map((r) => r.textContent)).toEqual(["还没有可用的模型，需要先添加模型供应商", "还差一样：名称"]);
      expect(form().style.getPropertyValue("--form-bar-room")).toBe(`${156 + BAR_FOCUS_GAP}px`);
      height = 96;
      act(() => observers.forEach((o) => o.callback([])));
      expect(form().style.getPropertyValue("--form-bar-room")).toBe(`${96 + BAR_FOCUS_GAP}px`);
      // The form's own bottom padding (a desktop's) lifts the stuck bar too: it is counted.
      form().style.paddingBottom = "28px";
      act(() => observers.forEach((o) => o.callback([])));
      expect(form().style.getPropertyValue("--form-bar-room")).toBe(`${96 + 28 + BAR_FOCUS_GAP}px`);
    } finally {
      if (had) globalThis.ResizeObserver = had;
      else delete globalThis.ResizeObserver;
    }
  });

  it("phone and wide follow the window live; the collapsed default is read once, and a card opened by hand stays open across a resize", async () => {
    const screen_ = screenAs("phone");
    await openAgents({ models: ALL });
    await openCreate();
    fireEvent.click(toggle("群聊"));
    // Widened to two columns: no buttons, everything open.
    await screen_.resize("wide");
    expect(form().querySelectorAll(".form-card-head button")).toHaveLength(0);
    for (const title of SETTINGS) expect(inMain().getByRole("region", { name: title }).querySelector(".form-card-body").hidden, title).toBe(false);
    // Back to one column: each card as it was — 群聊 open, the others closed (not re-read from the window).
    await screen_.resize("phone");
    expect(toggle("群聊").getAttribute("aria-expanded")).toBe("true");
    for (const title of ["回复方式", "能力", "记忆"]) expect(toggle(title).getAttribute("aria-expanded"), title).toBe("false");
    cleanup();
    // Opened wide and narrowed: the cards stay open (the default was read when the form opened), now collapsible.
    const other = screenAs("wide");
    await openAgents({ models: ALL });
    await openCreate();
    await other.resize("phone");
    for (const title of SETTINGS) expect(toggle(title).getAttribute("aria-expanded"), title).toBe("true");
  });

  it("on a phone, a closed card whose field is in error opens itself when the error is shown, and the field takes the focus — each time the form is sent", async () => {
    asPhone();
    const createAgent = vi.fn();
    await openAgents({ api: { createAgent } });
    await openCreate();
    type("名称", "MyBot");
    await chooseModel("小模型 · 免费");
    fireEvent.click(toggle("群聊"));
    type("和别的 Agent 聊天最多花（点）", "0");
    fireEvent.click(toggle("群聊"));
    expect(toggle("群聊").getAttribute("aria-expanded")).toBe("false");
    // (The focus moves on the next frame (`focusInvalid`): here, a timer the test runs.)
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => setTimeout(() => callback(0), 0));
    await click(createButton());
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(toggle("群聊").getAttribute("aria-expanded")).toBe("true");
    const box = inMain().getByLabelText("和别的 Agent 聊天最多花（点）");
    expect(box.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(box);
    expect(createAgent).not.toHaveBeenCalled();
    // Closed again with the error still there, and sent again: open again.
    fireEvent.click(toggle("群聊"));
    expect(toggle("群聊").getAttribute("aria-expanded")).toBe("false");
    await click(createButton());
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(toggle("群聊").getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(inMain().getByLabelText("和别的 Agent 聊天最多花（点）"));
    // The other cards stay as they were.
    for (const title of ["回复方式", "记忆"]) expect(toggle(title).getAttribute("aria-expanded"), title).toBe("false");
    expect(createAgent).not.toHaveBeenCalled();
  });

  it("the bottom bar, last in the form: the one status line on the left, 取消 and the primary button on the right", async () => {
    await openAgents();
    await openCreate();
    const bar = form().querySelector(".form-bar");
    expect(form().lastElementChild).toBe(bar);
    expect(bar.firstElementChild).toBe(statusLine());
    expect(within(bar).getAllByRole("button").map((b) => b.textContent)).toEqual(["取消", "创建 Agent"]);
    expect(within(bar).getByRole("button", { name: "创建 Agent" }).getAttribute("type")).toBe("submit");
    // The live region is not duplicated: one status line in the form, in the bar.
    expect(form().querySelectorAll(".form-status")).toHaveLength(1);
    expect(within(bar).getAllByRole("status")).toEqual([statusLine()]);
    expect(statusLine().textContent).toBe("还差一样：名称");
    // Every field comes before it (the tab order ends with the bar).
    for (const field of form().querySelectorAll("input, textarea, select")) expect(field.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("the stylesheet: two columns (7:5) once the form's own content box is 720px wide — a container query on the form, no media query — the bar sticky, scrolled-to fields kept clear of it", () => {
    const css = parseCss(read("src/styles.css"));
    const decl = (selector, condition = null) => Object.assign({}, ...rulesFor(css, selector, condition).map((r) => r.decl));
    expect(decl(".agent-form").container).toBe("agentform / inline-size");
    // The bar's height as the form measures it (AgentForm.jsx `--form-bar-room`), a fixed room only until it has.
    expect(decl(".agent-form")["scroll-padding-bottom"]).toMatch(/^var\(--form-bar-room, \d+px\)$/);
    expect(decl(".form-columns").display).toBe("flex");
    const wide = decl(".form-columns", "agentform (min-width: 720px)");
    expect(wide.display).toBe("grid");
    expect(wide["grid-template-columns"]).toBe("minmax(0, 7fr) minmax(0, 5fr)");
    // The columns follow nothing else: no viewport media query lays them out.
    expect(css.filter((r) => r.selectors.includes(".form-columns") && r.conditions.length > 0).map((r) => r.conditions)).toEqual([["agentform (min-width: 720px)"]]);
    expect(decl(".form-bar").position).toBe("sticky");
    expect(decl(".form-bar").bottom).toContain("env(safe-area-inset-bottom)");
    expect(decl(".page-body")["padding-bottom"]).toContain("env(safe-area-inset-bottom)");
  });

  it("the stylesheet: a notice directly in the form is as wide as the columns (it outweighs the forms' field-width notice rule); names break inside the cards; a switch has its own keyboard ring", () => {
    const css = parseCss(read("src/styles.css"));
    const later = (a, b) => {
      const [sa, sb] = [specificity(a.selector), specificity(b.selector)];
      const cmp = sa[0] - sb[0] || sa[1] - sb[1] || sa[2] - sb[2];
      return cmp > 0 || (cmp === 0 && a.order > b.order);
    };
    /** The rule (selector and its order) that sets `property` for `selector`, outside any condition or under `condition`. */
    const rule = (selector, property, condition = null) => {
      const found = rulesFor(css, selector, condition).filter((r) => property in r.decl).at(-1);
      expect(found, `${selector} ${property}`).toBeTruthy();
      return { selector, order: found.order, value: found.decl[property] };
    };
    // The forms' own rule caps a notice at the fields' width; the Agent form's notice (a refusal, a change elsewhere) beats it.
    const general = rule("form.page-body .notice", "max-width");
    const own = css.filter((r) => r.conditions.length === 0 && "max-width" in r.decl).flatMap((r) => r.selectors.filter((s) => /agent-form > \.notice$/.test(s)).map((s) => ({ selector: s, order: r.order, value: r.decl["max-width"] })));
    expect(own).toHaveLength(1);
    expect(later(own[0], general)).toBe(true);
    expect(own[0].value).toBe(rule(".agent-form > .form-bar", "max-width").value);
    const wide = rule(own[0].selector, "max-width", "agentform (min-width: 720px)");
    expect(wide.value).toBe(rule(".form-columns", "max-width", "agentform (min-width: 720px)").value);
    // An Agent's name of 20 Latin letters, the read-only account name: broken inside the card rather than past it.
    expect(rule(".form-card", "overflow-wrap").value).toBe("anywhere");
    // The switch: the fields' rule takes the outline away; the switch's focus-visible rule outweighs it, a ring set off from the track.
    const SWITCH = '.switch-row > .check input[role="switch"]';
    const ring = rule(`${SWITCH}:focus-visible`, "outline");
    expect(ring.value).toMatch(/^[1-9]\d*px solid var\(--[\w-]+\)$/);
    expect(Number.parseFloat(rule(`${SWITCH}:focus-visible`, "outline-offset").value)).toBeGreaterThan(0);
    expect(later(ring, rule(".field input", "outline"))).toBe(true);
    expect(rule(".field input", "outline").value).toBe("none");
  });

  it("the stylesheet, a phone (the app's mobile width, 860px): the status line on a row of its own, 取消 and the primary side by side across the width (the primary wider), the home indicator's room inside the bar, which sits at the foot after the last card", () => {
    const css = parseCss(read("src/styles.css"));
    const narrow = (selector) => Object.assign({}, ...rulesFor(css, selector, "(max-width: 860px)").map((r) => r.decl));
    expect(narrow(".form-bar .form-status").flex).toBe("1 1 100%");
    expect(narrow(".form-bar > .btn").flex).toBe("1 1 0");
    expect(Number(narrow(".form-bar > .btn-primary")["flex-grow"])).toBeGreaterThan(1);
    expect(narrow(".form-bar")["padding-bottom"]).toContain("env(safe-area-inset-bottom)");
    expect(narrow(".form-bar").bottom).toBe("0");
    expect(narrow(".form-bar")["margin-top"]).toMatch(/^\d+px$/);
    // No room under the bar at the end of the scroll: it never lifts off the foot (and, in the flow, it never covers the last card).
    expect(narrow(".agent-form")["padding-bottom"]).toBe("0");
  });

  it("the create note says in two short sentences where one talks with the Agent and what it cannot do; the same with and without web search; never 'no tools'", async () => {
    await openAgents({ models: ALL });
    await openCreate();
    // Quiet text at the foot of the left column, under Agent 档案 (no notice any more).
    const note = () => document.querySelector(".main-col .form-col .form-note").textContent;
    expect(document.querySelector(".main-col .form-note").previousElementSibling).toBe(inMain().getByRole("region", { name: "Agent 档案" }));
    expect([...document.querySelectorAll(".main-col .notice")].some((n) => n.textContent.includes("创建后，你和"))).toBe(false);
    expect(note()).toBe("创建后，你和 Agent 会有一个专属会话；你也可以把 Agent 拉进你的群。Agent 不能运行程序，也不能操作你的电脑。");
    expect(mainText()).not.toContain("没有工具");
    cleanup();
    await openAgents();
    await openCreate();
    expect(note()).toBe("创建后，你和 Agent 会有一个专属会话；你也可以把 Agent 拉进你的群。Agent 不能运行程序，也不能操作你的电脑。");
  });
});

describe("帮我起草", () => {
  const ready = async (api) => {
    const app = await openAgents({ api });
    await openCreate();
    return app;
  };

  it("is enabled once a name is set, the model being chosen already; it fills the persona box and sends nothing else", async () => {
    const draftPersona = vi.fn(async () => ({ persona: "你是一位美食助手。" }));
    const createAgent = vi.fn();
    await ready({ draftPersona, createAgent });
    const draft = () => inMain().getByRole("button", { name: /帮我起草|起草中…/ });
    expect(draft().disabled).toBe(true);
    type("名称", "美食家");
    expect(draft().disabled).toBe(false);
    type("简介", "推荐好吃的");
    await click(draft());
    expect(draftPersona).toHaveBeenCalledWith({ name: "美食家", intro: "推荐好吃的", model: SITE_MODEL });
    expect(personaBox().value).toBe("你是一位美食助手。");
    expect(mainText()).toContain("已填入起草的内容，创建后才会生效。");
    expect(createAgent).not.toHaveBeenCalled();
    expect(createButton().disabled).toBe(false);
  });

  it("sends 怎么称呼你 (trimmed) when it is filled in, so the persona addresses me so; not when it is empty", async () => {
    const draftPersona = vi.fn(async () => ({ persona: "你是小橘，叫主人阿星。" }));
    await ready({ draftPersona });
    type("名称", "小橘");
    await chooseModel("小模型 · 免费");
    type("怎么称呼你", "  阿星 ");
    await click(inMain().getByRole("button", { name: "帮我起草" }));
    expect(draftPersona).toHaveBeenLastCalledWith({ name: "小橘", ownerAppellation: "阿星", model: SITE_MODEL });
    // Emptied: not sent (the draft is as it always was).
    type("怎么称呼你", "   ");
    await click(inMain().getByRole("button", { name: "帮我起草" }));
    await click(within(dialog()).getByRole("button", { name: "起草并替换" }));
    expect(draftPersona).toHaveBeenLastCalledWith({ name: "小橘", model: SITE_MODEL });
    expect(draftPersona).toHaveBeenCalledTimes(2);
  });

  it("a field it is written from that creating would refuse (怎么称呼你, 简介, 擅长领域, 名称) blocks it with that field's inline error: no call, nothing charged", async () => {
    const draftPersona = vi.fn(async () => ({ persona: "你是小橘。" }));
    await ready({ draftPersona });
    const draft = () => inMain().getByRole("button", { name: "帮我起草" });
    const hint = () => personaBox().closest(".field").querySelector(".field-hint:last-of-type").textContent;
    type("名称", "小橘");
    await chooseModel("小模型 · 免费");
    type("怎么称呼你", "称".repeat(21));
    // Ready by its own hint (a name and a model): nothing there tells me to fill in what is filled in.
    expect(draft().disabled).toBe(false);
    expect(hint()).not.toContain("填写名称并选择模型后");
    expect(inMain().getByLabelText("怎么称呼你").getAttribute("aria-invalid")).toBeNull();
    // (The focus moves on the next frame, as for any invalid field (`focusInvalid`): here, a timer the test runs.)
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => setTimeout(() => callback(0), 0));
    await click(draft());
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(draftPersona).not.toHaveBeenCalled();
    const appellation = inMain().getByLabelText("怎么称呼你");
    expect(appellation.getAttribute("aria-invalid")).toBe("true");
    expect(appellation.closest(".field").textContent).toContain("称呼最多 20 个字，不能换行。");
    expect(document.activeElement).toBe(appellation);
    // Only the fields it is written from are judged: the persona (not sent) says nothing yet.
    fireEvent.change(personaBox(), { target: { value: "人".repeat(20001) } });
    expect(personaBox().closest(".field").textContent).not.toContain("人设不超过");
    fireEvent.change(personaBox(), { target: { value: "" } });
    // A 41-character 简介 likewise, its own error and no hint about 名称 and 模型.
    type("怎么称呼你", "阿星");
    type("简介", "介".repeat(41));
    expect(hint()).not.toContain("填写名称并选择模型后");
    await click(draft());
    expect(draftPersona).not.toHaveBeenCalled();
    expect(inMain().getByLabelText("简介").closest(".field").textContent).toContain("简介不超过 40 个字");
    // Put right: it drafts, with the appellation.
    type("简介", "陪我读书");
    await click(draft());
    expect(draftPersona).toHaveBeenCalledWith({ name: "小橘", intro: "陪我读书", ownerAppellation: "阿星", model: SITE_MODEL });
    cleanup();

    // A name too long: its error, not the 名称 and 模型 hint.
    const second = vi.fn(async () => ({ persona: "x" }));
    await ready({ draftPersona: second });
    type("名称", "名".repeat(21));
    await chooseModel("小模型 · 免费");
    expect(hint()).not.toContain("填写名称并选择模型后");
    await click(draft());
    expect(second).not.toHaveBeenCalled();
    expect(inMain().getByLabelText("名称").closest(".field").textContent).toContain("名称不超过 20 个字");
  });

  it("sits in one row with the persona's character count, the count centred on the button", async () => {
    await ready();
    const row = inMain().getByRole("button", { name: "帮我起草" }).parentElement;
    expect(row.matches(".field > .member-actions")).toBe(true);
    expect(row.textContent).toContain("0 / 20000");
    // jsdom has no layout (e2e/agents.spec.mjs measures it): here, the rule the row relies on.
    const css = readFileSync("src/styles.css", "utf8");
    const rule = css.split("\n").find((line) => line.startsWith(".field > .member-actions {")) ?? "";
    expect(rule).toMatch(/align-items:\s*center/);
  });

  it("替换已写的人设？ keeps the modal contract: the page inert, focus in, Esc closes it and the focus is back on 帮我起草", async () => {
    await ready({ draftPersona: vi.fn(async () => ({ persona: "起草的人格" })) });
    type("名称", "美食家");
    await chooseModel("小模型 · 免费");
    fireEvent.change(personaBox(), { target: { value: "我自己写的" } });
    const draft = inMain().getByRole("button", { name: "帮我起草" });
    draft.focus();
    await click(draft);
    const app = document.querySelector(".app").closest("body > *");
    expect(app.hasAttribute("inert")).toBe(true);
    expect(dialog().contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement, { key: "Escape" });
    await flush();
    expect(dialog()).toBeNull();
    expect(app.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(inMain().getByRole("button", { name: "帮我起草" }));
    expect(personaBox().value).toBe("我自己写的");
  });

  it("asks before replacing text I wrote; cancelling keeps it and sends nothing", async () => {
    const draftPersona = vi.fn(async () => ({ persona: "起草的人格" }));
    await ready({ draftPersona });
    type("名称", "美食家");
    await chooseModel("小模型 · 免费");
    fireEvent.change(personaBox(), { target: { value: "我自己写的" } });
    await click(inMain().getByRole("button", { name: "帮我起草" }));
    expect(dialog().textContent).toContain("起草的内容会替换现在的人设。");
    await click(within(dialog()).getByRole("button", { name: "取消" }));
    expect(draftPersona).not.toHaveBeenCalled();
    expect(personaBox().value).toBe("我自己写的");
    await click(inMain().getByRole("button", { name: "帮我起草" }));
    await click(within(dialog()).getByRole("button", { name: "起草并替换" }));
    expect(draftPersona).toHaveBeenCalledTimes(1);
    expect(personaBox().value).toBe("起草的人格");
  });

  it("shows a busy state while drafting and cannot be pressed twice; the box cannot be typed into meanwhile", async () => {
    const pending = deferred();
    const draftPersona = vi.fn(() => pending.promise);
    await ready({ draftPersona });
    type("名称", "美食家");
    await chooseModel("小模型 · 免费");
    await click(inMain().getByRole("button", { name: "帮我起草" }));
    const busy = inMain().getByRole("button", { name: "起草中…" });
    expect(busy.disabled).toBe(true);
    await click(busy);
    expect(draftPersona).toHaveBeenCalledTimes(1);
    expect(personaBox().readOnly).toBe(true);
    await act(async () => pending.resolve({ persona: "好了" }));
    await flush();
    expect(personaBox().value).toBe("好了");
    expect(personaBox().readOnly).toBe(false);
  });

  it("a refusal is said under the persona box, never as a toast", async () => {
    const draftPersona = vi.fn(async () => {
      throw apiError(402, "no_quota", "balance");
    });
    await ready({ draftPersona });
    type("名称", "美食家");
    await chooseModel("大模型 · 需余额");
    await click(inMain().getByRole("button", { name: "帮我起草" }));
    const field = personaBox().closest(".field");
    expect(field.textContent).toContain("余额不足：这个模型需要余额才能使用。");
    expect(toastText()).toBeNull();
    expect(personaBox().value).toBe("");
    draftPersona.mockImplementation(async () => {
      throw apiError(400, "context_too_small");
    });
    await click(inMain().getByRole("button", { name: "帮我起草" }));
    expect(field.textContent).toContain("所选模型的上下文太小，放不下起草所需的内容，请换一个模型。");
    fireEvent.change(personaBox(), { target: { value: "我自己来写" } });
    expect(field.textContent).not.toContain("所选模型的上下文太小");
    expect(field.querySelector('[role="alert"]')).toBeNull();
  });
});

describe("思考程度", () => {
  it("lists only the levels the chosen model allows, and is hidden for a model that allows none", async () => {
    // (A provider whose interface has 最高: on Gemini, and on Chat Completions for a model listing no levels, the list ends at 很高, tests/agent-form-levels.test.jsx.)
    await openAgents({ providers: [providerOf(undefined, { protocol: "anthropic" })] });
    await openCreate();
    expect(inMain().queryByLabelText("思考程度")).toBeNull();
    await chooseModel("小模型 · 免费");
    expect(inMain().queryByLabelText("思考程度")).toBeNull();
    await chooseModel("大模型 · 需余额");
    expect(levels()).toEqual(["不思考", "低", "高"]);
    await chooseModel("gpt-x");
    expect(levels()).toEqual(["不思考", "低", "中", "高", "很高", "最高"]);
    // A level the next model does not list becomes the nearest one below it that it does (最高 → 高), 不思考 when there is none.
    pickOption(inMain().getByLabelText("思考程度"), "max");
    await chooseModel("大模型 · 需余额");
    expect(inMain().getByLabelText("思考程度").value).toBe("high");
    // (The level I picked is not forgotten by a model that could not take it: back on one that lists it, it is 最高 again.)
    await chooseModel("gpt-x");
    expect(inMain().getByLabelText("思考程度").value).toBe("max");
    pickOption(inMain().getByLabelText("思考程度"), "medium");
    await chooseModel("大模型 · 需余额");
    expect(inMain().getByLabelText("思考程度").value).toBe("low");
    await chooseModel("plain");
    expect(inMain().queryByLabelText("思考程度")).toBeNull();
  });

  it("a provider model that lists its positive levels still offers off until a refusal", async () => {
    const listing = providerOf(undefined, {
      protocol: "anthropic",
      models: [
        { name: "some-levels", vision: false, pdf: false, reasoning: true, contextTokens: 64000, reasoningLevels: ["low", "high", "max"] },
        { name: "all-levels", vision: false, pdf: false, reasoning: true, contextTokens: 64000 },
      ],
    });
    await openAgents({ providers: [listing] });
    await openCreate();
    await chooseModel("some-levels");
    expect(levels()).toEqual(["不思考", "低", "高", "最高"]);
    pickOption(inMain().getByLabelText("思考程度"), "max");
    await chooseModel("all-levels");
    expect(levels()).toEqual(["不思考", "低", "中", "高", "很高", "最高"]);
    expect(inMain().getByLabelText("思考程度").value).toBe("max");
    pickOption(inMain().getByLabelText("思考程度"), "xhigh");
    await chooseModel("some-levels");
    expect(inMain().getByLabelText("思考程度").value).toBe("high");
  });

  // The one rule (the service's `callLevel`, here `effectiveLevel`): the saved level when the model lists it, else the nearest listed one below.
  it("effectiveLevel: the saved level when listed, else the nearest listed level below it, 不思考 when none is", () => {
    expect(effectiveLevel(["none", "low"], "low")).toBe("low");
    expect(effectiveLevel(["none", "low"], "max")).toBe("low");
    expect(effectiveLevel(["none", "low", "high"], "medium")).toBe("low");
    expect(effectiveLevel(["none", "low", "high"], "xhigh")).toBe("high");
    expect(effectiveLevel(["none", "high", "max"], "low")).toBe("none");
    expect(effectiveLevel(["none"], "max")).toBe("none");
    expect(effectiveLevel(["max", "low"], "high")).toBe("low");
    for (const level of ["none", "low", "medium", "high", "xhigh", "max"]) expect(effectiveLevel(["none", "low", "medium", "high", "xhigh", "max"], level)).toBe(level);
    expect(effectiveLevel(["none", "low"], "unknown")).toBe("none");
  });

  describe("an Agent whose saved level its model no longer lists", () => {
    const pageLevel = () => [...document.querySelectorAll(".main-col .kv-row")].find((row) => row.querySelector("dt").textContent === "思考程度").querySelector("dd").textContent;
    const narrowed = (reasoningLevels) => providerOf(undefined, { models: [{ name: "gpt-x", vision: false, pdf: false, reasoning: true, contextTokens: 64000, ...(reasoningLevels ? { reasoningLevels } : {}) }] });
    const onProvider = (reasoning) => agentOf(AG1, { intro: "旧简介", model: { source: "provider", providerId: P1, model: "gpt-x" }, reasoning });
    const open = async (record, providers) => {
      const patchAgent = vi.fn(async (_id, patch) => ({ ...record, ...patch }));
      const app = await openAgents({ agents: [record], providers, api: { patchAgent } });
      app.transport.handlers.agent = () => record;
      await openRow("小助手");
      return { app, patchAgent };
    };
    const edit = () => click(inMain().getByRole("button", { name: /编辑/ }));

    it("a provider model narrowed to 低 and 中 under a saved 很高: its page and the edit form both say 中, the level it runs at", async () => {
      const { patchAgent } = await open(onProvider("xhigh"), [narrowed(["low", "medium"])]);
      expect(pageLevel()).toBe("中");
      await edit();
      expect(levels()).toEqual(["不思考", "低", "中"]);
      expect(inMain().getByLabelText("思考程度").value).toBe("medium");
      // Nothing I did not touch is sent: the saved level is not rewritten by looking at it, nor by saving something else.
      type("简介", "新简介");
      await click(inMain().getByRole("button", { name: "保存" }));
      expect(patchAgent).toHaveBeenCalledTimes(1);
      expect(patchAgent.mock.calls[0][1]).toEqual({ intro: "新简介" });
    });

    it("another model picked and the first picked again is no change of mine: the saved level is not sent; saved on the other model, the level goes with it", async () => {
      const { patchAgent } = await open(onProvider("xhigh"), [narrowed(["low", "medium"])]);
      await edit();
      await chooseModel("大模型 · 需余额");
      expect(inMain().getByLabelText("思考程度").value).toBe("high");
      await chooseModel("gpt-x");
      expect(inMain().getByLabelText("思考程度").value).toBe("medium");
      type("简介", "新简介");
      await click(inMain().getByRole("button", { name: "保存" }));
      expect(patchAgent.mock.calls[0][1]).toEqual({ intro: "新简介" });
      cleanup();
      // Saved on the other model: the model and the level it will run at there go together (the service checks them together).
      const second = await open(onProvider("xhigh"), [narrowed(["low", "medium"])]);
      await edit();
      await chooseModel("大模型 · 需余额");
      await click(inMain().getByRole("button", { name: "保存" }));
      expect(second.patchAgent.mock.calls[0][1]).toEqual({ model: { source: "site", id: "paid-1" }, reasoning: "high" });
    });

    it("the level I pick there is sent, also the one already shown", async () => {
      const { patchAgent } = await open(onProvider("xhigh"), [narrowed(["low", "medium"])]);
      await edit();
      pickOption(inMain().getByLabelText("思考程度"), "low");
      await click(inMain().getByRole("button", { name: "保存" }));
      expect(patchAgent.mock.calls[0][1]).toEqual({ reasoning: "low" });
    });

    it("a site model the same: 大模型 lists 低 and 高, a saved 中 shows 低 and a saved 最高 shows 高", async () => {
      await open(agentOf(AG1, { model: { source: "site", id: "paid-1" }, reasoning: "medium" }), [PROVIDER]);
      expect(pageLevel()).toBe("低");
      await edit();
      expect(inMain().getByLabelText("思考程度").value).toBe("low");
      cleanup();
      await open(agentOf(AG1, { model: { source: "site", id: "paid-1" }, reasoning: "max" }), [PROVIDER]);
      expect(pageLevel()).toBe("高");
    });

    it("a model that is gone (nothing known of what it lists) shows the saved level", async () => {
      await open(agentOf(AG1, { model: { source: "provider", providerId: P1, model: "retired" }, reasoning: "high", modelUsable: false }), [PROVIDER]);
      expect(pageLevel()).toBe("高");
    });
  });
});

describe("no model source at all", () => {
  it("the form says so and leads to Settings › 模型供应商; nothing can be created", async () => {
    const createAgent = vi.fn();
    await openAgents({ api: { createAgent }, models: { siteModels: [], providerDefaults: MODELS.providerDefaults }, providers: [] });
    await openCreate();
    expect(mainText()).toContain("还没有可用的模型");
    expect(inMain().queryByLabelText("模型")).toBeNull();
    type("名称", "MyBot");
    expect(createButton().disabled).toBe(true);
    expect(document.querySelector(".main-col .form-actions .reason").textContent).toBe("还没有可用的模型，需要先添加模型供应商");
    await click(inMain().getByRole("button", { name: "添加模型供应商" }));
    expect(sectionShown()).toContain("设置");
    expect(createAgent).not.toHaveBeenCalled();
  });
});

describe("family names: an Agent's account name hangs under mine (Task N)", () => {
  it("the create form shows my handle as a fixed prefix before the name part, and sends the name part", async () => {
    const createAgent = vi.fn(async () => agentOf(AG1, { handle: "me_one.jarvis", name: "贾维斯" }));
    await openAgents({ api: { createAgent } });
    await openCreate();
    const field = inMain().getByLabelText("账号名").closest(".field");
    expect(field.querySelector(".handle-prefix").textContent).toBe("me_one.");
    expect(field.textContent).toContain("2 到 24 位小写字母、数字或下划线");
    type("名称", "贾维斯");
    type("账号名", "jarvis");
    await chooseModel("小模型 · 免费");
    await click(createButton());
    expect(createAgent.mock.calls[0][0]).toMatchObject({ namePart: "jarvis", name: "贾维斯" });
    expect(createAgent.mock.calls[0][0]).not.toHaveProperty("handle");
  });

  it("the Agent page, its edit form and the list show the full handle; deleting it says the name part is free again", async () => {
    const agent = agentOf(AG1, { handle: "me_one.jarvis", name: "贾维斯", model: SITE_MODEL });
    await openAgents({ agents: [agent] });
    await openRow("贾维斯");
    expect(document.querySelector(".main-col .profile-head").textContent).toContain("@me_one.jarvis · 主人：你");
    await click(inMain().getByRole("button", { name: /删除/ }));
    expect(dialog().textContent).toContain("贾维斯不会再回复。账号名 @me_one.jarvis 可以给你的新 Agent 再用。");
    await click(within(dialog()).getByRole("button", { name: "取消" }));
    await click(inMain().getByRole("button", { name: /编辑/ }));
    expect(inMain().queryByLabelText("账号名")).toBeNull();
    // The name part never changes; the part before it is my account name, and follows it.
    expect(mainText()).toContain("me_one.jarvis（名字部分创建后不可修改，前面跟随你的账号名）");
  });
});

describe("editing an Agent", () => {
  const agent = () =>
    agentOf(AG1, { intro: "旧简介", field: "旅行", persona: "你是旅行家。", personaVersion: 1, model: { source: "site", id: "paid-1" }, reasoning: "low" });

  it("opens filled in, sends only what changed, and returns to the detail", async () => {
    const patchAgent = vi.fn(async (_id, patch) => ({ ...agent(), ...patch }));
    await openAgents({ agents: [agent()], api: { patchAgent } });
    await openRow("小助手");
    await click(inMain().getByRole("button", { name: /编辑/ }));
    expect(inMain().getByLabelText("名称").value).toBe("小助手");
    expect(inMain().getByLabelText("简介").value).toBe("旧简介");
    expect(personaBox().value).toBe("你是旅行家。");
    expect(inMain().getByLabelText("思考程度").value).toBe("low");
    expect(inMain().queryByLabelText("账号名")).toBeNull();
    expect(mainText()).toContain("@helper");
    type("简介", "新简介");
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(patchAgent).toHaveBeenCalledWith(AG1, { intro: "新简介" });
    expect(document.querySelector(".main-col .lead").textContent).toBe("新简介");
  });

  it("saving closes the form like its own back: the entry under the Agent page is the one Back reaches, no entry points into the saved form", async () => {
    const patchAgent = vi.fn(async (_id, patch) => ({ ...agent(), ...patch }));
    await openAgents({ agents: [agent()], api: { patchAgent } });
    await openRow("小助手");
    const pageIndex = window.history.state.index;
    await click(inMain().getByRole("button", { name: /编辑/ }));
    expect(window.history.state.index).toBe(pageIndex + 1);
    type("简介", "新简介");
    await click(inMain().getByRole("button", { name: "保存" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(window.location.pathname).toBe(`/agents/${AG1}`);
    expect(window.history.state.index).toBe(pageIndex);
    // Back from the Agent page is the list, never the form.
    await act(async () => {
      window.history.back();
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(window.location.pathname).toBe("/agents");
  });

  it("a changed model is sent with its reasoning level", async () => {
    const patchAgent = vi.fn(async (_id, patch) => ({ ...agent(), ...patch }));
    await openAgents({ agents: [agent()], api: { patchAgent } });
    await openRow("小助手");
    await click(inMain().getByRole("button", { name: /编辑/ }));
    await chooseModel("小模型 · 免费");
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(patchAgent).toHaveBeenCalledWith(AG1, { model: SITE_MODEL, reasoning: "none" });
  });

  it("a refusal stays on the form, inline; an Agent deleted meanwhile is then shown as deleted", async () => {
    const patchAgent = vi.fn(async () => {
      throw apiError(400, "invalid_request");
    });
    const app = await openAgents({ agents: [agent()], api: { patchAgent } });
    app.transport.handlers.agent = () => agent();
    await openRow("小助手");
    await click(inMain().getByRole("button", { name: /编辑/ }));
    type("简介", "新简介");
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(mainText()).toContain("填写的内容有误，或所选模型、思考程度不可用。");
    expect(toastText()).toBeNull();
    expect(inMain().getByLabelText("简介").value).toBe("新简介");

    patchAgent.mockImplementation(async () => {
      throw apiError(409, "agent_deleted");
    });
    app.transport.handlers.agent = () => ({ ...agent(), deleted: true });
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(document.querySelector(".main-col .profile-head h2").textContent).toContain("已删除");
    expect(inMain().queryByRole("button", { name: "保存" })).toBeNull();
    expect(toastText()).toBeNull();
  });

  const CHANGED_ELSEWHERE = "这个 Agent 的配置刚刚在别处有改动，保存会用你这里的内容覆盖你改过的几项。";
  /** The record changes elsewhere while the form is open (another device, a confirmed proposal): an `agent` push. */
  const changeElsewhere = async (app, fields) => {
    app.transport.handlers.agent = () => ({ ...agent(), ...fields });
    await push(app.transport, { type: "agent", id: AG1 });
    await flush();
  };
  const openEdit = async (api = {}) => {
    const app = await openAgents({ agents: [agent()], api });
    await openRow("小助手");
    await click(inMain().getByRole("button", { name: /编辑/ }));
    return app;
  };

  it("a field changed elsewhere that I did not touch shows the new value and is not sent back", async () => {
    const patchAgent = vi.fn(async (_id, patch) => ({ ...agent(), persona: "别处改的人格", personaVersion: 2, ...patch }));
    const app = await openEdit({ patchAgent });
    await changeElsewhere(app, { persona: "别处改的人格", personaVersion: 2 });
    expect(personaBox().value).toBe("别处改的人格");
    type("简介", "新简介");
    expect(mainText()).not.toContain(CHANGED_ELSEWHERE);
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(patchAgent).toHaveBeenCalledTimes(1);
    expect(patchAgent.mock.calls[0][1]).toEqual({ intro: "新简介" });
  });

  it("a field I touched that changes elsewhere keeps my text, says that saving overwrites it, and sends only mine", async () => {
    const patchAgent = vi.fn(async (_id, patch) => ({ ...agent(), ...patch }));
    const app = await openEdit({ patchAgent });
    fireEvent.change(personaBox(), { target: { value: "我改过的人格" } });
    await changeElsewhere(app, { persona: "别处改的人格", personaVersion: 2, intro: "别处改的简介" });
    expect(personaBox().value).toBe("我改过的人格");
    expect(inMain().getByLabelText("简介").value).toBe("别处改的简介");
    expect(mainText()).toContain(CHANGED_ELSEWHERE);
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(patchAgent.mock.calls[0][1]).toEqual({ persona: "我改过的人格" });
  });

  it("a stored reasoning level the model no longer takes is not reset by saving another field", async () => {
    const stale = agentOf(AG1, { intro: "旧简介", model: { source: "site", id: "free-1" }, reasoning: "high" });
    const patchAgent = vi.fn(async (_id, patch) => ({ ...stale, ...patch }));
    await openAgents({ agents: [stale], api: { patchAgent } });
    await openRow("小助手");
    await click(inMain().getByRole("button", { name: /编辑/ }));
    expect(inMain().queryByLabelText("思考程度")).toBeNull();
    type("简介", "新简介");
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(patchAgent.mock.calls[0][1]).toEqual({ intro: "新简介" });
  });

  describe("the avatar", () => {
    const png = () => fakeFile("bot.png", 1000, "image/png");
    const pick = pickAvatar;
    /** Every place the page shows this Agent's avatar (the editor's picture and the list row). */
    const shown = () => [...document.querySelectorAll(`img[src^="/api/principals/${AG1}/avatar"]`)].map((i) => i.getAttribute("src"));

    it("the dialog's 保存 stores it at once, by itself: one request, the form is not submitted and its other edits stay", async () => {
      const patchAgent = vi.fn(async (_id, patch) => ({ ...agent(), ...patch }));
      const uploadAgentAvatar = vi.fn(async () => ({ ok: true }));
      await openEdit({ patchAgent, uploadAgentAvatar });
      const before = shown();
      expect(before.length).toBeGreaterThanOrEqual(2);
      expect(before.every((src) => src === `/api/principals/${AG1}/avatar`)).toBe(true);
      const file = png();
      type("简介", "新简介");
      await pick(file);
      // One request, for this Agent, carrying the crop and never the picked file; nothing of the form went out.
      expect(uploadAgentAvatar).toHaveBeenCalledTimes(1);
      expect(uploadAgentAvatar.mock.calls[0][0]).toBe(AG1);
      expect(sentCrop(uploadAgentAvatar.mock.calls[0])).not.toBe(file);
      expect(await sentCrop(uploadAgentAvatar.mock.calls[0]).text()).toBe("cropped-bytes");
      expect(patchAgent).not.toHaveBeenCalled();
      // Still on the form, with what was typed; the dialog is closed and the new picture shows wherever the old one did.
      expect(inMain().getByLabelText("简介").value).toBe("新简介");
      expect(dialog()).toBeNull();
      expect(toastText()).toBe("头像已更新");
      const after = shown();
      expect(after.length).toBe(before.length);
      // (A URL of this change: the service's version, 0 until its push, and a token of the change — never a version of its own.)
      expect(after.every((src) => src === after[0])).toBe(true);
      expect(after[0]).toMatch(new RegExp(`^/api/principals/${AG1}/avatar\\?v=0\\.tx-\\d+$`));
      // The form's own 保存 then sends the other edits alone.
      await click(inMain().getByRole("button", { name: "保存" }));
      expect(patchAgent).toHaveBeenCalledTimes(1);
      expect(patchAgent.mock.calls[0][1]).toEqual({ intro: "新简介" });
      expect(uploadAgentAvatar).toHaveBeenCalledTimes(1);
      expect(document.querySelector(".main-col .lead").textContent).toBe("新简介");
    });

    it("a refusal is said in the dialog, which stays with the choice; nothing of the form is sent", async () => {
      const patchAgent = vi.fn();
      const uploadAgentAvatar = vi.fn(async () => {
        throw apiError(413, "too_large");
      });
      await openEdit({ patchAgent, uploadAgentAvatar });
      await pick(png());
      expect(within(dialog()).getByRole("alert").textContent).toBe("头像不能超过 2 MB。");
      expect(toastText()).toBeNull();
      expect(patchAgent).not.toHaveBeenCalled();
      // The same picture and framing are still there: 保存 again, once the service takes it, stores it.
      uploadAgentAvatar.mockImplementation(async () => ({ ok: true }));
      await click(within(dialog()).getByRole("button", { name: "保存" }));
      expect(uploadAgentAvatar).toHaveBeenCalledTimes(2);
      expect(await sentCrop(uploadAgentAvatar.mock.calls[1]).text()).toBe("cropped-bytes");
      expect(dialog()).toBeNull();
      expect(patchAgent).not.toHaveBeenCalled();
    });

    it("the dialog is not inside the form (Enter on its slider cannot submit it), and focus is back on 更换头像 after 保存", async () => {
      const patchAgent = vi.fn();
      const uploadAgentAvatar = vi.fn(async () => ({ ok: true }));
      await openEdit({ patchAgent, uploadAgentAvatar });
      const chooseBtn = inMain().getByRole("button", { name: "更换头像" });
      chooseBtn.focus();
      fireEvent.change(inMain().getByLabelText("选择头像图片"), { target: { files: [png()] } });
      await flush();
      expect(dialog().closest("form")).toBeNull();
      await click(within(dialog()).getByRole("button", { name: "保存" }));
      expect(document.activeElement).toBe(chooseBtn);
      expect(chooseBtn.textContent).toBe("更换头像");
      expect(patchAgent).not.toHaveBeenCalled();
    });

    it("while the form's own 保存 is under way, 更换头像 does not open: the save leaves the page with whatever dialog was open", async () => {
      const pending = deferred();
      const patchAgent = vi.fn(() => pending.promise);
      const uploadAgentAvatar = vi.fn();
      await openEdit({ patchAgent, uploadAgentAvatar });
      type("简介", "新简介");
      await click(inMain().getByRole("button", { name: "保存" }));
      expect(patchAgent).toHaveBeenCalledTimes(1);
      // The picker is not opened (a save that ends in leaving the page would take the dialog, and the crop with it).
      const opener = inMain().getByRole("button", { name: "更换头像" });
      const picker = vi.spyOn(inMain().getByLabelText("选择头像图片"), "click");
      await click(opener);
      expect(opener.disabled).toBe(true);
      expect(picker).not.toHaveBeenCalled();
      expect(dialog()).toBeNull();
      // The save ends and the form goes: nothing was picked, nothing uploaded.
      await act(async () => pending.resolve({ ...agent(), intro: "新简介" }));
      await flush();
      expect(uploadAgentAvatar).not.toHaveBeenCalled();
    });

    it("the picker may leave the focus on another field: 保存 still gives it back to 更换头像", async () => {
      const uploadAgentAvatar = vi.fn(async () => ({ ok: true }));
      await openEdit({ uploadAgentAvatar });
      // (On a phone the tap on the button does not move the DOM focus: the field that had it still has it when the picker closes.)
      inMain().getByLabelText("简介").focus();
      fireEvent.change(inMain().getByLabelText("选择头像图片"), { target: { files: [png()] } });
      await flush();
      await click(within(dialog()).getByRole("button", { name: "保存" }));
      expect(document.activeElement).toBe(inMain().getByRole("button", { name: "更换头像" }));
    });

    it("nothing picked: the form's 保存 leaves at once and uploads nothing", async () => {
      const patchAgent = vi.fn();
      const uploadAgentAvatar = vi.fn();
      await openEdit({ patchAgent, uploadAgentAvatar });
      await click(inMain().getByRole("button", { name: "保存" }));
      expect(uploadAgentAvatar).not.toHaveBeenCalled();
      expect(patchAgent).not.toHaveBeenCalled();
      expect(document.querySelector(".main-col [role=tablist]")).toBeTruthy();
    });

    it("cancelling the dialog uploads nothing and leaves the form as it was", async () => {
      const uploadAgentAvatar = vi.fn();
      await openEdit({ uploadAgentAvatar });
      fireEvent.change(inMain().getByLabelText("选择头像图片"), { target: { files: [png()] } });
      await flush();
      await click(within(dialog()).getByRole("button", { name: "取消" }));
      expect(dialog()).toBeNull();
      expect(uploadAgentAvatar).not.toHaveBeenCalled();
      expect(inMain().getByLabelText("简介")).toBeTruthy();
    });
  });
});

describe("群里谁可以叫… (groupMentions), in the Agent's name once it has one (design §8)", () => {
  const box = () => inMain().getByLabelText(/^群里谁可以叫/);

  it("creating: 所有群成员 by default, 仅我 sends owner; the hint says the owner pays", async () => {
    const createAgent = vi.fn(async () => agentOf(AG1));
    await openAgents({ api: { createAgent } });
    await openCreate();
    expect(inMain().getByLabelText("群里谁可以叫这个 Agent")).toBe(box());
    expect(box().value).toBe("members");
    expect(optionsOf(box()).map(([, text]) => text)).toEqual(["所有群成员", "仅我"]);
    expect(box().closest(".field").textContent).toContain("被叫到时会在群里回复，费用算你的。");
    type("名称", "MyBot");
    pickOption(box(), "owner");
    await chooseModel("小模型 · 免费");
    await click(createButton());
    expect(createAgent.mock.calls[0][0]).toMatchObject({ groupMentions: "owner" });
  });

  it("editing: opens with the stored choice and sends it only when changed; the Agent's page shows it", async () => {
    const record = agentOf(AG1, { model: SITE_MODEL, groupMentions: "owner" });
    const patchAgent = vi.fn(async (_id, patch) => ({ ...record, ...patch }));
    await openAgents({ agents: [record], api: { patchAgent } });
    await openRow("小助手");
    expect(document.querySelector(".main-col .kv").textContent).toContain("群里谁可以叫小助手仅我");
    await click(inMain().getByRole("button", { name: /编辑/ }));
    expect(inMain().getByLabelText("群里谁可以叫小助手")).toBe(box());
    expect(box().value).toBe("owner");
    type("简介", "新简介");
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(patchAgent.mock.calls[0][1]).toEqual({ intro: "新简介" });
    await click(inMain().getByRole("button", { name: /编辑/ }));
    pickOption(box(), "members");
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(patchAgent.mock.calls[1][1]).toEqual({ groupMentions: "members" });
    expect(document.querySelector(".main-col .kv").textContent).toContain("群里谁可以叫小助手所有群成员");
  });
});

describe("和别的 Agent 聊天最多花 (chainBudget, batch 2C)", () => {
  const LABEL = "和别的 Agent 聊天最多花（点）";
  const box = () => inMain().getByLabelText(LABEL);
  const HELP = "花到这个数就先停下，有人说话后重新算。";
  const WRONG = "请填写 1 到 100000 之间的点数（最多 6 位小数）";
  const kv = () => document.querySelector(".main-col .kv").textContent;

  it("creating: 50 by default, right under 群里谁可以叫这个 Agent, with what it means; what I type is sent as a decimal string", async () => {
    const createAgent = vi.fn(async () => agentOf(AG1));
    await openAgents({ api: { createAgent } });
    await openCreate();
    expect(box().value).toBe("50");
    expect(box().closest(".field").textContent).toContain(HELP);
    expect(box().closest(".field").previousElementSibling).toBe(inMain().getByLabelText("群里谁可以叫这个 Agent").closest(".field"));
    type("名称", "MyBot");
    type(LABEL, " 012.50 ");
    await chooseModel("小模型 · 免费");
    await click(createButton());
    expect(createAgent.mock.calls[0][0]).toMatchObject({ chainBudget: "12.5" });
  });

  it("refuses what is not 1–100000 points (up to 6 decimals), inline, before any request", async () => {
    const createAgent = vi.fn(async () => agentOf(AG1));
    await openAgents({ api: { createAgent } });
    await openCreate();
    type("名称", "MyBot");
    await chooseModel("小模型 · 免费");
    // (Left empty it is not refused: it is not said — below.)
    for (const value of ["0", "0.5", "100001", "100000.000001", "abc", "1e3", "-5", "1.1234567", "１０"]) {
      type(LABEL, value);
      await click(createButton());
      expect(box().closest(".field").textContent, value).toContain(WRONG);
      expect(box().getAttribute("aria-invalid"), value).toBe("true");
    }
    expect(createAgent).not.toHaveBeenCalled();
    for (const value of ["1", "100000", "99.999999"]) {
      type(LABEL, value);
      expect(box().closest(".field").textContent, value).not.toContain(WRONG);
    }
    await click(createButton());
    expect(createAgent.mock.calls[0][0]).toMatchObject({ chainBudget: "99.999999" });
  });

  it("left empty it is not said: create takes the service's default (shown as the placeholder), edit keeps the stored amount", async () => {
    const createAgent = vi.fn(async () => agentOf(AG1));
    await openAgents({ api: { createAgent } });
    await openCreate();
    type("名称", "MyBot");
    await chooseModel("小模型 · 免费");
    type(LABEL, "  ");
    expect(box().getAttribute("placeholder")).toBe("50");
    expect(createButton().disabled).toBe(false);
    expect(box().getAttribute("aria-invalid")).toBeNull();
    await click(createButton());
    expect(createAgent).toHaveBeenCalledTimes(1);
    expect(createAgent.mock.calls[0][0]).not.toHaveProperty("chainBudget");
    cleanup();

    const record = agentOf(AG1, { model: SITE_MODEL, chainBudget: "80" });
    const patchAgent = vi.fn(async (_id, patch) => ({ ...record, ...patch }));
    await openAgents({ agents: [record], api: { patchAgent } });
    await openRow("小助手");
    await click(inMain().getByRole("button", { name: /编辑/ }));
    type(LABEL, "");
    expect(box().getAttribute("placeholder")).toBe("80");
    type("简介", "新的简介");
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(patchAgent.mock.calls[0][1]).toEqual({ intro: "新的简介" });
  });

  it("editing: opens with the stored value and sends it only when it changed; the Agent's page shows it", async () => {
    const record = agentOf(AG1, { model: SITE_MODEL, chainBudget: "80" });
    const patchAgent = vi.fn(async (_id, patch) => ({ ...record, ...patch }));
    await openAgents({ agents: [record], api: { patchAgent } });
    await openRow("小助手");
    expect(kv()).toContain("和别的 Agent 聊天最多花80 点");
    await click(inMain().getByRole("button", { name: /编辑/ }));
    expect(box().value).toBe("80");
    type(LABEL, "80.0");
    type("简介", "新简介");
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(patchAgent.mock.calls[0][1]).toEqual({ intro: "新简介" });
    await click(inMain().getByRole("button", { name: /编辑/ }));
    type(LABEL, "100000");
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(patchAgent.mock.calls[1][1]).toEqual({ chainBudget: "100000" });
    expect(kv()).toContain("和别的 Agent 聊天最多花100,000 点");
  });

  it("a record that does not say it reads as the default, 50", async () => {
    await openAgents({ agents: [agentOf(AG1, { model: SITE_MODEL })] });
    await openRow("小助手");
    expect(kv()).toContain("和别的 Agent 聊天最多花50 点");
  });
});

describe("where an Agent replies (batch 2C)", () => {
  const G2 = "00000000-0000-4000-8000-0000000000c4";
  const live = () => agentOf(AG1, { model: SITE_MODEL });

  it("the create form says it replies in its own conversation, and in the groups I bring it to", async () => {
    await openAgents();
    await openCreate();
    expect(mainText()).toContain("创建后，你和 Agent 会有一个专属会话；你也可以把 Agent 拉进你的群。");
    expect(mainText()).not.toContain("只在这个会话里回复你");
  });

  it("最近做了什么 opens on demand, follows every page in order and links a visit to its thread", async () => {
    const getAgentActivity = vi.fn(async (_, before) => {
      if (!before) return { items: [
        { at: at(5), kind: "errand", direction: "incoming", other: "对方", state: "waiting", askOwner: "queued", reported: false, threadId: G1 },
        { at: at(4), kind: "talk", room: "friend", where: "好友", count: 6, unasked: 2 },
      ], next: "second" };
      if (before === "second") return { items: [
        { at: at(3), kind: "group", action: "pulled", where: "群聊", by: "群主" },
        { at: at(2), kind: "made", action: "file", file: "notes.md", room: "own" },
      ], next: "third" };
      return { items: [
        { at: at(1), kind: "memory", operation: "add", book: "self", note: "记下的事", room: "own" },
        { at: at(0), kind: "made", action: "file", room: "own", for: "我" },
      ], next: null };
    });
    await openAgents({ agents: [live()], extra: [group(G1)], api: { getAgentActivity } });
    await openRow("小助手");
    expect(getAgentActivity.mock.calls.length).toBe(0);
    await click(inMain().getByRole("tab", { name: "最近做了什么" }));
    const more = () => inMain().queryByRole("button", { name: "查看更多" });
    await click(more());
    await click(more());
    expect(more()).toBeNull();
    expect(getAgentActivity.mock.calls.map(([id, before]) => [id === AG1, before])).toEqual([[true, undefined], [true, "second"], [true, "third"]]);
    const rows = inMain().getAllByRole("listitem");
    expect(rows.length).toBe(6);
    expect(rows.map((r) => r.querySelector("time")?.dateTime)).toEqual([5, 4, 3, 2, 1, 0].map(at));
    expect(rows[0].textContent.includes("还没送达")).toBe(true);
    expect(rows[1].textContent.includes("主动说了 2 条")).toBe(true);
    expect(rows[2].textContent.includes("群主")).toBe(true);
    expect(rows[3].textContent.includes("notes.md")).toBe(true);
    // (Of one in a message I cleared the name does not come.)
    expect(rows[5].textContent).toContain("在「你们的私聊」为我写了一个文件");
    expect(rows[5].textContent).not.toContain("undefined");
    expect(rows[4].textContent.includes("记下的事")).toBe(false);
    expect(rows[4].textContent.includes("记下了一条笔记")).toBe(true);
    expect(within(rows[4]).getByRole("link").getAttribute("href") === `/agents/${AG1}`).toBe(true);
    const link = within(rows[0]).getByRole("link");
    expect(link.getAttribute("href") === `/chat/${G1}`).toBe(true);
    await click(link);
    expect(chatTitle() === "周末小组").toBe(true);
  });

  it.each([
    ["open", true, "还在谈 · 已向你汇报"],
    ["over", true, "已结束 · 已告诉你"],
    ["over", false, "已结束 · 还没告诉你"],
  ])("最近做了什么 says of a visit that is %s (told: %s): %s", async (state, reported, words) => {
    const getAgentActivity = vi.fn(async () => ({ items: [{ at: at(1), kind: "errand", direction: "outgoing", other: "对方", state, reported, threadId: G1 }], next: null }));
    await openAgents({ agents: [live()], api: { getAgentActivity } });
    await openRow("小助手");
    await click(inMain().getByRole("tab", { name: "最近做了什么" }));
    expect(inMain().getAllByRole("listitem")[0].textContent).toContain(words);
  });

  it("最近做了什么 can retry a failed read and says when there is nothing to list", async () => {
    const getAgentActivity = vi.fn().mockRejectedValueOnce(apiError(500)).mockResolvedValue({ items: [], next: null });
    await openAgents({ agents: [live()], api: { getAgentActivity } });
    await openRow("小助手");
    await click(inMain().getByRole("tab", { name: "最近做了什么" }));
    await click(inMain().getByRole("button", { name: "重试" }));
    expect(mainText().includes("小助手还没有活动记录")).toBe(true);
  });

  it("参与的会话 lists its own conversation and the groups it is in now, each opening its chat", async () => {
    const members = [ME_ID, ANN, AG1].map((id, i) => ({ id, role: "speaker", isCreator: i === 0 }));
    const extra = [group(G1, { members }), group(G2, { title: "另一个群" })];
    await openAgents({ agents: [live()], extra });
    await openRow("小助手");
    await click(inMain().getByRole("tab", { name: "参与的会话" }));
    const items = inMain().getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0].textContent).toContain("Agent 私聊");
    expect(items[1].textContent).toContain("周末小组");
    expect(items[1].textContent).toContain("群聊");
    // The group's second line is its counts (the header's component): the people and the Agent in it; never an empty line.
    expect([...items[1].querySelectorAll(".head-count")].map((el) => el.getAttribute("aria-label"))).toEqual(["2 人", "1 个 Agent"]);
    for (const p of items[1].querySelectorAll("p")) expect(p.textContent.trim().length > 0 || p.querySelector("[aria-label]") !== null, "no empty paragraph").toBe(true);
    expect(mainText()).not.toContain("另一个群");
    await click(within(items[1]).getByRole("button", { name: "进入查看" }));
    expect(sectionShown()).toContain("消息");
    expect(chatTitle()).toBe("周末小组");
  });

  it("the line on when it replies in groups follows 群里谁可以叫小助手", async () => {
    const members = [ME_ID, ANN, AG1].map((id, i) => ({ id, role: "speaker", isCreator: i === 0 }));
    await openAgents({ agents: [agentOf(AG1, { model: SITE_MODEL, groupMentions: "owner" })], extra: [group(G1, { members })] });
    await openRow("小助手");
    await click(inMain().getByRole("tab", { name: "参与的会话" }));
    expect(mainText()).toContain("小助手也在下面这些群里：只看得到进群之后的消息与附件，只有你 @ 小助手时才回复。");
    expect(mainText()).not.toContain("群成员 @ 小助手时回复");
  });

  it("with 所有群成员 it says 群成员 @ 小助手时回复", async () => {
    const members = [ME_ID, ANN, AG1].map((id, i) => ({ id, role: "speaker", isCreator: i === 0 }));
    await openAgents({ agents: [agentOf(AG1, { model: SITE_MODEL, groupMentions: "members" })], extra: [group(G1, { members })] });
    await openRow("小助手");
    await click(inMain().getByRole("tab", { name: "参与的会话" }));
    expect(mainText()).toContain("群成员 @ 小助手时回复。");
  });
});

describe("someone else's Agent (batch 2C)", () => {
  it("in a group I share with its owner is not one of my Agents: not listed here, nor under 我的 Agent", async () => {
    const OAG = "00000000-0000-4000-8000-0000000000b9";
    const annBot = { ...agentPrincipal(OAG, "annbot", "安的助手"), ownerId: ANN, intro: "帮小安记事", field: "记事" };
    const members = [ME_ID, ANN, OAG].map((id, i) => ({ id, role: "speaker", isCreator: i === 0 }));
    const listAgents = vi.fn(async () => ({ agents: [agentOf(AG1, { model: SITE_MODEL })] }));
    await openAgents({
      agents: [agentOf(AG1, { model: SITE_MODEL })],
      extra: [group(G1, { members })],
      others: [annBot],
      social: { ...emptySocial(), friends: [PEOPLE[ANN]] },
      api: { listAgents },
    });
    expect(rowNames()).toEqual(["小助手"]);
    // (Nothing of mine is waiting for its record: the list is not asked for again.)
    expect(listAgents).not.toHaveBeenCalled();
    await goContacts();
    expect(rowNames()).toEqual(["小安", "小助手"]);
  });
});

describe("the model's logo", () => {
  it("shows the brand's mark before a known model's name in the list and on the page", async () => {
    const agents = [agentOf(AG1, { field: "旅行", model: { source: "provider", providerId: P1, model: "gpt-x" } })];
    await openAgents({ agents });
    expect(rowOf("小助手").querySelector(".row-preview .lab-logo").dataset.brand).toBe("openai");
    await openRow("小助手");
    expect(document.querySelector(".main-col .kv .lab-logo").dataset.brand).toBe("openai");
  });
});

describe("the Agent's page", () => {
  const live = () => agentOf(AG1, { intro: "陪你规划旅行", field: "旅行", persona: "你是旅行家。", model: SITE_MODEL });

  it("shows the profile; there is no device tab", async () => {
    await openAgents({ agents: [live()] });
    await openRow("小助手");
    expect(document.querySelector(".main-col .profile-head h2").textContent).toContain("可回复");
    expect(mainText()).toContain("@helper · 主人：你");
    const kv = document.querySelector(".main-col .kv").textContent;
    for (const text of ["你（不可修改）", "旅行", "小模型", "你是旅行家。", "收到消息时回复"]) expect(kv).toContain(text);
    expect(kv).not.toContain("群内回复方式");
    expect(document.querySelector(".main-col .kv .lab-logo").dataset.brand).toBe("generic");
    const tabs = within(inMain().getByRole("tablist", { name: "Agent 分区" })).getAllByRole("tab").map((t) => t.textContent);
    expect(tabs).toEqual(["资料", "参与的会话", "最近做了什么", "定时任务", "记忆宫殿"]);
    expect(document.querySelector(".main-col input, .main-col select")).toBeNull();
  });

  it("参与的会话 lists its one conversation and opens it", async () => {
    await openAgents({ agents: [live()] });
    await openRow("小助手");
    await click(inMain().getByRole("tab", { name: "参与的会话" }));
    expect(inMain().getAllByRole("listitem")).toHaveLength(1);
    await click(inMain().getByRole("button", { name: "进入查看" }));
    expect(sectionShown()).toContain("消息");
    expect(chatTitle()).toBe("小助手");
  });

  it("发消息, its page's main button, is the way into its chat with the cursor in the box; a paused one keeps it", async () => {
    for (const paused of [false, true]) {
      await openAgents({ agents: [{ ...live(), paused }] });
      await openRow("小助手");
      const buttons = [...document.querySelectorAll(".main-col .head-actions button")];
      expect(buttons.map((b) => b.textContent.trim())).toEqual(["发消息", "编辑", paused ? "恢复全部会话" : "暂停全部会话"]);
      expect(buttons.map((b) => b.classList.contains("btn-primary"))).toEqual([true, false, false]);
      await click(buttons[0]);
      expect(sectionShown()).toContain("消息");
      expect(chatTitle()).toBe("小助手");
      expect(document.activeElement).toBe(screen.getByLabelText("消息内容"));
      cleanup();
    }
  });
  it("pause and resume toggle the tag and call their routes", async () => {
    const pauseAgent = vi.fn(async () => ({ ...live(), paused: true }));
    const resumeAgent = vi.fn(async () => ({ ...live(), paused: false }));
    await openAgents({ agents: [live()], api: { pauseAgent, resumeAgent } });
    await openRow("小助手");
    await click(inMain().getByRole("button", { name: "暂停全部会话" }));
    expect(pauseAgent).toHaveBeenCalledWith(AG1);
    expect(resumeAgent).not.toHaveBeenCalled();
    expect(document.querySelector(".main-col .profile-head h2").textContent).toContain("已暂停全部会话");
    expect(rowOf("小助手").querySelector(".tag").textContent).toBe("已暂停");
    expect(mainText()).toContain("已暂停全部会话，这期间的消息不会补回复。");
    await click(inMain().getByRole("button", { name: "恢复全部会话" }));
    expect(resumeAgent).toHaveBeenCalledWith(AG1);
    expect(pauseAgent).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".main-col .profile-head h2").textContent).toContain("可回复");
  });

  it("a refused pause says why", async () => {
    const pauseAgent = vi.fn(async () => {
      throw apiError(409, "agent_deleted");
    });
    await openAgents({ agents: [live()], api: { pauseAgent } });
    await openRow("小助手");
    await click(inMain().getByRole("button", { name: "暂停全部会话" }));
    expect(toastText()).toBe("这个 Agent 已删除。");
  });

  it("the question before deleting names the things it was still to do at a set time", async () => {
    const getAgentTimers = vi.fn(async () => ({ timers: [{ id: "t1", state: "on" }, { id: "t2", state: "paused" }, { id: "t3", state: "stopped" }, { id: "t4", state: "done" }] }));
    await openAgents({ agents: [live()], api: { getAgentTimers } });
    await openRow("小助手");
    await click(inMain().getByRole("button", { name: /删除 Agent/ }));
    expect(getAgentTimers).toHaveBeenCalledWith(AG1);
    expect(within(dialog()).getByText("2 个定时任务会一起停掉。")).toBeTruthy();
  });

  it("delete asks first, then the Agent is listed last as 已删除 and offers no actions; its chat stays reachable", async () => {
    const other = agentOf(AG2, { handle: "cook", name: "厨师", conversationId: A2, model: SITE_MODEL, createdAt: at(5) });
    const deleteAgent = vi.fn(async () => ({ ...live(), deleted: true }));
    await openAgents({ agents: [live(), other], api: { deleteAgent } });
    expect(rowNames()).toEqual(["小助手", "厨师"]);
    await openRow("小助手");
    await click(inMain().getByRole("button", { name: /删除 Agent/ }));
    expect(dialog().textContent).toContain("删除后不可恢复。");
    expect(dialog().textContent).toContain("聊天记录会保留，只能查看。");
    // (Nothing set for a time: not a word of it.)
    expect(dialog().textContent).not.toContain("定时任务");
    await click(within(dialog()).getByRole("button", { name: "取消" }));
    expect(deleteAgent).not.toHaveBeenCalled();
    await click(inMain().getByRole("button", { name: /删除 Agent/ }));
    await click(within(dialog()).getByRole("button", { name: "确认删除" }));
    expect(deleteAgent).toHaveBeenCalledWith(AG1);
    expect(dialog()).toBeNull();
    expect(rowNames()).toEqual(["厨师", "小助手"]);
    expect(rowOf("小助手").querySelector(".tag").textContent).toBe("已删除");
    expect(document.querySelector(".main-col .profile-head h2").textContent).toContain("已删除");
    for (const name of [/发消息/, /编辑/, /暂停/, /恢复/, /删除 Agent/]) expect(inMain().queryByRole("button", { name })).toBeNull();
    await click(inMain().getByRole("tab", { name: "参与的会话" }));
    await click(inMain().getByRole("button", { name: "进入查看" }));
    expect(chatTitle()).toBe("小助手");
  });
});

describe("contacts: 我的 Agent", () => {
  it("lists my Agents that are not deleted under 我的 Agent, below my friends; a row opens its chat", async () => {
    const agents = [agentOf(AG1, { model: SITE_MODEL }), agentOf(AG2, { handle: "cook", name: "厨师", conversationId: A2, deleted: true })];
    await openAgents({
      agents,
      social: { ...emptySocial(), friends: [PEOPLE[ANN]] },
      extra: [direct(D1, ANN, { lastSeq: 1, readSeq: 1 })],
    });
    await goContacts();
    const labels = [...document.querySelectorAll(".list-col .rows-label")].map((x) => x.textContent);
    expect(labels).toEqual(["好友", "我的 Agent"]);
    expect(rowNames()).toEqual(["小安", "小助手"]);
    const row = rowOf("小助手");
    expect(row.querySelector(".tag").textContent).toBe("Agent");
    expect(row.querySelector(".row-preview").textContent).toBe("@helper");
    expect(inList().getByRole("button", { name: "添加好友" })).toBeTruthy();
    await click(row);
    expect(sectionShown()).toContain("消息");
    expect(chatTitle()).toBe("小助手");
  });

  it("the search box finds my Agents by name or account name", async () => {
    await openAgents({ agents: [agentOf(AG1, { model: SITE_MODEL })], social: { ...emptySocial(), friends: [PEOPLE[ANN]] } });
    await goContacts();
    const box = screen.getByLabelText("搜索联系人的名字或账号");
    fireEvent.change(box, { target: { value: "@help" } });
    expect(rowNames()).toEqual(["小助手"]);
    fireEvent.change(box, { target: { value: "小安" } });
    expect(rowNames()).toEqual(["小安"]);
  });

  const press = (name) => click(inList().getByRole("tab", { name }));
  const pressed = () => inList().getByRole("tab", { selected: true }).textContent;
  const said = () => document.querySelector(".list-col .rows-empty")?.textContent;

  it("全部, 好友 and Agent stand under the search: my Agents are one press away however many friends I have, and each list shows from its top", async () => {
    await openAgents({ agents: [agentOf(AG1, { model: SITE_MODEL })], social: { ...emptySocial(), friends: [PEOPLE[ANN], PEOPLE[BO]] } });
    await goContacts();
    expect(inList().getAllByRole("tab").map((x) => x.textContent)).toEqual(["全部", "好友", "Agent"]);
    expect(pressed()).toBe("全部");
    expect(rowNames()).toEqual(["阿波", "小安", "小助手"]);
    document.querySelector(".list-col .rows").scrollTop = 900;
    await press("Agent");
    expect(rowNames()).toEqual(["小助手"]);
    expect(document.querySelector(".list-col .rows").scrollTop).toBe(0);
    await press("好友");
    expect(rowNames()).toEqual(["阿波", "小安"]);
    // The search looks among those pressed, and says which it looked among.
    const box = screen.getByLabelText("搜索联系人的名字或账号");
    fireEvent.change(box, { target: { value: "小助手" } });
    expect(said()).toBe("没有找到匹配的好友");
    await press("全部");
    expect(rowNames()).toEqual(["小助手"]);
  });

  it("Back from an Agent's chat comes to the Agents again, not to the top of everybody", async () => {
    await openAgents({ agents: [agentOf(AG1, { model: SITE_MODEL })], social: { ...emptySocial(), friends: [PEOPLE[ANN]] } });
    await goContacts();
    await press("Agent");
    await click(rowOf("小助手"));
    expect(chatTitle()).toBe("小助手");
    window.history.back();
    await elapse(60);
    expect(sectionShown()).toContain("通讯录");
    expect(pressed()).toBe("Agent");
    expect(rowNames()).toEqual(["小助手"]);
  });

  it("Back to another page leaves what I pressed last: that page's entry says nothing of 通讯录", async () => {
    await openAgents({ agents: [agentOf(AG1, { model: SITE_MODEL })], social: { ...emptySocial(), friends: [PEOPLE[ANN]] } });
    await goContacts();
    await press("Agent");
    await click(rail(/^消息/));
    expect(window.history.state.nav).toEqual({});
    await click(rail(/^通讯录/));
    expect(pressed()).toBe("Agent");
    await press("全部");
    window.history.back();
    await elapse(60);
    expect(sectionShown()).toContain("消息");
    await click(rail(/^通讯录/));
    expect(pressed()).toBe("全部");
  });

  it("beside an open page the list's place is followed too: Back does not put an older one into the list pressed since", async () => {
    await openAgents({ agents: [agentOf(AG1, { model: SITE_MODEL })], social: { ...emptySocial(), friends: [PEOPLE[ANN], PEOPLE[BO]] } });
    await goContacts();
    const list = document.querySelector(".list-col .rows");
    Object.defineProperty(list, "clientHeight", { configurable: true, value: 600 });
    list.scrollTop = 500;
    fireEvent.scroll(list);
    await click(rowOf("小安"));
    await press("Agent");
    fireEvent.scroll(list);
    await press("全部");
    fireEvent.scroll(list);
    expect(list.scrollTop).toBe(0);
    window.history.back();
    await elapse(60);
    expect(window.location.pathname).toBe("/contacts");
    expect(document.querySelector(".list-col .rows")).toBe(list);
    expect(list.scrollTop).toBe(0);
  });

  it("nobody of the kind pressed: says so; nobody at all: the two next steps, whatever is pressed", async () => {
    await openAgents({ agents: [agentOf(AG1, { model: SITE_MODEL })], social: emptySocial() });
    await goContacts();
    await press("好友");
    expect(said()).toBe("还没有好友");
    cleanup();
    await openAgents({ agents: [], social: { ...emptySocial(), friends: [PEOPLE[ANN]] } });
    await goContacts();
    await press("Agent");
    expect(said()).toBe("还没有 Agent");
    cleanup();
    await openAgents({ agents: [], social: emptySocial() });
    await goContacts();
    await press("Agent");
    expect(said()).toBeUndefined();
    expect(inList().getByText("还没有联系人")).toBeTruthy();
  });
});

describe("称呼 (how an Agent addresses its owner and others)", () => {
  const OAG = "00000000-0000-4000-8000-0000000000b9";
  const DORA_P = Object.values(PEOPLE).find((p) => p.displayName === "朵拉");
  // Created, the label names the Agent (「小助手怎么称呼你」); before it exists, 「怎么称呼你」 (design §8).
  const FIELD = /^(小助手)?怎么称呼你$/;
  const ANN_ENTRY = { principalId: ANN, kind: "human", handle: "ann", name: "小安", appellation: "安姐" };
  const BOT_ENTRY = { principalId: OAG, kind: "agent", handle: "annbot", name: "安的助手", appellation: "小助理" };
  const record = (extra = {}) => agentOf(AG1, { model: SITE_MODEL, ownerAppellation: null, appellations: [], ...extra });
  // Me, my Agent, 小安, 阿波 and 小安's Agent in one group; 朵拉 is only a friend of mine.
  const MEMBERS = [ME_ID, AG1, ANN, BO, OAG].map((id, i) => ({ id, role: "speaker", isCreator: i === 0 }));
  const annBot = { ...agentPrincipal(OAG, "annbot", "安的助手"), ownerId: ANN };
  const world = (rec, api = {}, extra = {}) => ({
    agents: [rec],
    extra: [group(G1, { members: MEMBERS })],
    others: [annBot],
    social: { ...emptySocial(), friends: [PEOPLE[ANN], DORA_P] },
    api,
    ...extra,
  });
  const openEdit = async (rec, api = {}, extra = {}) => {
    const app = await openAgents(world(rec, api, extra));
    await openRow("小助手");
    await click(inMain().getByRole("button", { name: /编辑/ }));
    return app;
  };
  // (称呼 is in the card Agent 档案 since the form's cards, 2026-12-05.)
  const section = () => inMain().getByRole("region", { name: "Agent 档案" });
  const ownerBox = () => inMain().getByLabelText(FIELD);
  const rows = () => [...section().querySelectorAll(".appellation-rows li:not(.rows-empty)")];
  const rowOfName = (name) => rows().find((li) => li.textContent.includes(name));
  const rowInput = (name) => within(rowOfName(name)).getByLabelText(`给${name}的称呼`);
  const save = () => click(inMain().getByRole("button", { name: "保存" }));

  describe("小助手怎么称呼你", () => {
    it("the create form shows only this field, with its placeholder and hint, and nothing of the list", async () => {
      await openAgents({});
      await openCreate();
      expect(section().contains(ownerBox())).toBe(true);
      expect(inMain().getByLabelText("怎么称呼你")).toBe(ownerBox());
      expect(ownerBox().getAttribute("placeholder")).toBe("留空就用你的名字");
      expect(ownerBox().closest(".field").textContent).toContain("最多 20 个字。只影响怎么叫你，不影响谁是主人。");
      expect(mainText()).not.toContain("怎么称呼别人");
      expect(mainText()).not.toContain("添加称呼");
    });

    it("creating: sent trimmed when filled in, not at all when empty", async () => {
      const createAgent = vi.fn(async () => agentOf(AG1));
      await openAgents({ api: { createAgent } });
      await openCreate();
      type("名称", "MyBot");
      await chooseModel("小模型 · 免费");
      await click(createButton());
      expect(createAgent.mock.calls[0][0]).not.toHaveProperty("ownerAppellation");
      await openCreate();
      type("名称", "MyBot");
      type(FIELD, "  老板  ");
      await chooseModel("小模型 · 免费");
      await click(createButton());
      expect(createAgent.mock.calls[1][0]).toMatchObject({ ownerAppellation: "老板" });
    });

    it("is refused inline above 20 characters (counted as characters, not code units), before any request", async () => {
      const createAgent = vi.fn(async () => agentOf(AG1));
      await openAgents({ api: { createAgent } });
      await openCreate();
      type("名称", "MyBot");
      await chooseModel("小模型 · 免费");
      type(FIELD, "𠮷".repeat(21));
      await click(createButton());
      expect(ownerBox().closest(".field").textContent).toContain("称呼最多 20 个字，不能换行。");
      expect(ownerBox().getAttribute("aria-invalid")).toBe("true");
      expect(createAgent).not.toHaveBeenCalled();
      type(FIELD, `  ${"𠮷".repeat(20)}  `);
      expect(ownerBox().closest(".field").textContent).not.toContain("称呼最多");
      await click(createButton());
      expect(createAgent.mock.calls[0][0]).toMatchObject({ ownerAppellation: "𠮷".repeat(20) });
    });

    it("editing: opens with the stored value; sent only when changed, null when cleared", async () => {
      const rec = record({ ownerAppellation: "老板" });
      const patchAgent = vi.fn(async (_id, patch) => ({ ...rec, ...patch }));
      await openEdit(rec, { patchAgent });
      expect(ownerBox().value).toBe("老板");
      type(FIELD, " 老板 ");
      type("简介", "新简介");
      await save();
      expect(patchAgent.mock.calls[0][1]).toEqual({ intro: "新简介" });
      await click(inMain().getByRole("button", { name: /编辑/ }));
      type(FIELD, "大哥");
      await save();
      expect(patchAgent.mock.calls[1][1]).toEqual({ ownerAppellation: "大哥" });
      await click(inMain().getByRole("button", { name: /编辑/ }));
      type(FIELD, "  ");
      await save();
      expect(patchAgent.mock.calls[2][1]).toEqual({ ownerAppellation: null });
    });

    it("editing with none stored: leaving it empty sends nothing", async () => {
      const patchAgent = vi.fn(async (_id, patch) => ({ ...record(), ...patch }));
      await openEdit(record(), { patchAgent });
      expect(ownerBox().value).toBe("");
      type(FIELD, "   ");
      type("简介", "新简介");
      await save();
      expect(patchAgent.mock.calls[0][1]).toEqual({ intro: "新简介" });
    });

    it("changed elsewhere while I have not touched it shows the new value; one I touched keeps my text and says that saving overwrites it", async () => {
      const rec = record({ ownerAppellation: "老板" });
      const patchAgent = vi.fn(async (_id, patch) => ({ ...rec, ...patch }));
      const app = await openEdit(rec, { patchAgent });
      const elsewhere = async (fields) => {
        app.transport.handlers.agent = () => ({ ...rec, ...fields });
        await push(app.transport, { type: "agent", id: AG1 });
        await flush();
      };
      await elsewhere({ ownerAppellation: "大哥" });
      expect(ownerBox().value).toBe("大哥");
      expect(mainText()).not.toContain("刚刚在别处有改动");
      type(FIELD, "我的叫法");
      await elsewhere({ ownerAppellation: "老大" });
      expect(ownerBox().value).toBe("我的叫法");
      expect(mainText()).toContain("刚刚在别处有改动");
      await save();
      expect(patchAgent.mock.calls[0][1]).toEqual({ ownerAppellation: "我的叫法" });
    });

    it("the Agent's page shows it when set, and no row when not", async () => {
      await openAgents(world(record({ ownerAppellation: "老板" })));
      await openRow("小助手");
      expect(document.querySelector(".main-col .kv").textContent).toContain("小助手怎么称呼你老板");
      cleanup();
      await openAgents(world(record()));
      await openRow("小助手");
      expect(document.querySelector(".main-col .kv").textContent).not.toContain("怎么称呼你");
    });
  });

  describe("小助手怎么称呼别人", () => {
    it("lists each stored entry with name, @handle and an Agent badge for Agents; the Agent's page counts them", async () => {
      const rec = record({ appellations: [ANN_ENTRY, BOT_ENTRY] });
      await openAgents(world(rec));
      await openRow("小助手");
      expect(document.querySelector(".main-col .kv").textContent).toContain("小助手怎么称呼别人2 个");
      await click(inMain().getByRole("button", { name: /编辑/ }));
      expect(section().textContent).toContain("小助手怎么称呼别人");
      expect(rows()).toHaveLength(2);
      expect(rowOfName("小安").textContent).toContain("@ann");
      expect(rowOfName("小安").querySelector(".tag")).toBeNull();
      expect(rowInput("小安").value).toBe("安姐");
      expect(rowOfName("安的助手").textContent).toContain("@annbot");
      expect(rowOfName("安的助手").querySelector(".tag").textContent).toBe("Agent");
      expect(rowInput("安的助手").value).toBe("小助理");
      expect(within(rowOfName("小安")).getByRole("button", { name: "移除" })).toBeTruthy();
    });

    it("says so when there is none, and the Agent's page has no such row", async () => {
      await openAgents(world(record()));
      await openRow("小助手");
      expect(document.querySelector(".main-col .kv").textContent).not.toContain("怎么称呼别人");
      await click(inMain().getByRole("button", { name: /编辑/ }));
      expect(section().textContent).toContain("还没有给别人设称呼。");
      expect(rows()).toHaveLength(0);
    });

    it("an entry whose target is no longer a friend or a member is still listed and can be removed", async () => {
      const GONE = "00000000-0000-4000-8000-0000000000a9";
      const gone = { principalId: GONE, kind: "human", handle: "gone", name: "老朋友", appellation: "老哥" };
      const rec = record({ appellations: [gone] });
      const deleteAppellation = vi.fn(async () => ({ ...rec, appellations: [] }));
      await openEdit(rec, { deleteAppellation });
      expect(rowOfName("老朋友").textContent).toContain("@gone");
      expect(rowInput("老朋友").value).toBe("老哥");
      await click(within(rowOfName("老朋友")).getByRole("button", { name: "移除" }));
      expect(deleteAppellation).toHaveBeenCalledWith(AG1, GONE);
      expect(section().textContent).toContain("还没有给别人设称呼。");
    });

    it("an Agent that is no longer in a group with it (the service gives no name or handle) shows as 已不在同一个群里的 Agent, with no handle, and can still be edited and removed", async () => {
      const GONE_BOT = "00000000-0000-4000-8000-0000000000aa";
      const gone = { principalId: GONE_BOT, kind: "agent", handle: null, name: null, appellation: "老机器人" };
      const rec = record({ appellations: [gone] });
      const putAppellation = vi.fn(async (_id, _pid, body) => ({ ...rec, appellations: [{ ...gone, appellation: body.appellation }] }));
      const deleteAppellation = vi.fn(async () => ({ ...rec, appellations: [] }));
      await openEdit(rec, { putAppellation, deleteAppellation });
      const row = rowOfName("已不在同一个群里的 Agent");
      expect(row.querySelector("strong").textContent).toBe("已不在同一个群里的 Agent");
      expect(row.textContent).not.toContain("@");
      expect(rowInput("已不在同一个群里的 Agent").value).toBe("老机器人");
      fireEvent.change(rowInput("已不在同一个群里的 Agent"), { target: { value: "旧机器人" } });
      fireEvent.blur(rowInput("已不在同一个群里的 Agent"));
      await flush();
      expect(putAppellation).toHaveBeenCalledWith(AG1, GONE_BOT, { appellation: "旧机器人" });
      await click(within(rowOfName("已不在同一个群里的 Agent")).getByRole("button", { name: "移除" }));
      expect(deleteAppellation).toHaveBeenCalledWith(AG1, GONE_BOT);
      expect(section().textContent).toContain("还没有给别人设称呼。");
    });

    it("添加称呼 opens a picker of my friends and the people and Agents of its groups, less itself, me and those listed, as 通讯录 orders them", async () => {
      const rec = record({ appellations: [BOT_ENTRY] });
      await openEdit(rec, {}, { social: { ...emptySocial(), friends: [PEOPLE[ANN], { ...DORA_P, displayName: "Dora" }] } });
      expect(inMain().queryByLabelText("选择好友或群成员")).toBeNull();
      await click(inMain().getByRole("button", { name: "添加称呼" }));
      const picker = inMain().getByLabelText("选择好友或群成员");
      // Nothing chosen: the button says what to do; the list holds the people only.
      expect(picker.textContent).toBe("选择好友或群成员");
      // 小安 is both a friend and a member: once. 安的助手 is listed already; 小助手 is the Agent; Mei is me.
      // (A Latin name stands among the Chinese ones, under its letter.)
      expect(optionsOf(picker).map(([, text]) => text)).toEqual(["阿波 @bo", "Dora @dora", "小安 @ann"]);
      expect(inMain().getByPlaceholderText("称呼")).toBeTruthy();
    });

    it("an Agent not yet listed shows its badge in the picker", async () => {
      await openEdit(record());
      await click(inMain().getByRole("button", { name: "添加称呼" }));
      expect(optionsOf(inMain().getByLabelText("选择好友或群成员")).map(([, text]) => text)).toContain("安的助手 @annbot · Agent");
    });

    it("chosen and named, it is saved by PUT and the list is the view the service answers with", async () => {
      const rec = record();
      const putAppellation = vi.fn(async () => ({ ...rec, appellations: [ANN_ENTRY] }));
      await openEdit(rec, { putAppellation });
      await click(inMain().getByRole("button", { name: "添加称呼" }));
      pickOption(inMain().getByLabelText("选择好友或群成员"), ANN);
      fireEvent.change(inMain().getByPlaceholderText("称呼"), { target: { value: "  安姐  " } });
      await click(inMain().getByRole("button", { name: "保存称呼" }));
      expect(putAppellation).toHaveBeenCalledWith(AG1, ANN, { appellation: "安姐" });
      expect(rows()).toHaveLength(1);
      expect(rowInput("小安").value).toBe("安姐");
      expect(inMain().queryByLabelText("选择好友或群成员")).toBeNull();
    });

    it("does not send an empty or too long appellation: the error is said in the section", async () => {
      const putAppellation = vi.fn(async () => record());
      await openEdit(record(), { putAppellation });
      await click(inMain().getByRole("button", { name: "添加称呼" }));
      pickOption(inMain().getByLabelText("选择好友或群成员"), ANN);
      fireEvent.change(inMain().getByPlaceholderText("称呼"), { target: { value: "字".repeat(21) } });
      await click(inMain().getByRole("button", { name: "保存称呼" }));
      expect(section().textContent).toContain("称呼最多 20 个字，不能换行。");
      expect(putAppellation).not.toHaveBeenCalled();
    });

    it("a stored one is edited in place: saved on blur or Enter when it changed, never when it did not", async () => {
      const rec = record({ appellations: [ANN_ENTRY] });
      const putAppellation = vi.fn(async (_id, _pid, body) => ({ ...rec, appellations: [{ ...ANN_ENTRY, appellation: body.appellation }] }));
      await openEdit(rec, { putAppellation });
      fireEvent.focus(rowInput("小安"));
      fireEvent.blur(rowInput("小安"));
      await flush();
      expect(putAppellation).not.toHaveBeenCalled();
      fireEvent.change(rowInput("小安"), { target: { value: "安安" } });
      fireEvent.blur(rowInput("小安"));
      await flush();
      expect(putAppellation).toHaveBeenCalledTimes(1);
      expect(putAppellation).toHaveBeenLastCalledWith(AG1, ANN, { appellation: "安安" });
      fireEvent.change(rowInput("小安"), { target: { value: " 小安姐 " } });
      fireEvent.keyDown(rowInput("小安"), { key: "Enter" });
      await flush();
      expect(putAppellation).toHaveBeenLastCalledWith(AG1, ANN, { appellation: "小安姐" });
      // Enter here never saves the Agent's form: it is still open.
      expect(inMain().getByRole("button", { name: "保存" })).toBeTruthy();
    });

    it("emptied, a row goes back to what is stored and sends nothing (移除 is how it goes)", async () => {
      const rec = record({ appellations: [ANN_ENTRY] });
      const putAppellation = vi.fn(async () => rec);
      await openEdit(rec, { putAppellation });
      fireEvent.change(rowInput("小安"), { target: { value: "  " } });
      fireEvent.blur(rowInput("小安"));
      await flush();
      expect(putAppellation).not.toHaveBeenCalled();
      expect(rowInput("小安").value).toBe("安姐");
    });

    it("移除 calls DELETE and the list is the view the service answers with", async () => {
      const rec = record({ appellations: [ANN_ENTRY, BOT_ENTRY] });
      const deleteAppellation = vi.fn(async () => ({ ...rec, appellations: [BOT_ENTRY] }));
      await openEdit(rec, { deleteAppellation });
      await click(within(rowOfName("小安")).getByRole("button", { name: "移除" }));
      expect(deleteAppellation).toHaveBeenCalledWith(AG1, ANN);
      expect(rows().map((li) => li.textContent.includes("安的助手"))).toEqual([true]);
    });

    it("移除 that answers 404 (taken back elsewhere already) is as done: no sentence, the Agent is fetched again and the row goes", async () => {
      const rec = record({ appellations: [ANN_ENTRY, BOT_ENTRY] });
      const deleteAppellation = vi.fn(async () => {
        throw apiError(404, "not_found");
      });
      const app = await openEdit(rec, { deleteAppellation });
      const fetched = vi.fn(() => ({ ...rec, appellations: [BOT_ENTRY] }));
      app.transport.handlers.agent = fetched;
      await click(within(rowOfName("小安")).getByRole("button", { name: "移除" }));
      await flush();
      expect(deleteAppellation).toHaveBeenCalledWith(AG1, ANN);
      expect(fetched).toHaveBeenCalled();
      expect(rows().map((li) => li.textContent.includes("安的助手"))).toEqual([true]);
      expect(section().textContent).not.toContain("现在不能给这个人设称呼");
      expect(section().querySelector('[role="alert"]')).toBeNull();
      expect(toastText()).toBeNull();
    });

    it("a refusal is said under its own row: 400, 404 and too_many with their sentences, anything else the generic one", async () => {
      const rec = record({ appellations: [ANN_ENTRY, BOT_ENTRY] });
      const refuse = (status, code) => async () => {
        throw apiError(status, code);
      };
      const putAppellation = vi.fn(refuse(404, "not_found"));
      await openEdit(rec, { putAppellation });
      const say = async (name, text) => {
        fireEvent.change(rowInput(name), { target: { value: `新${name}` } });
        fireEvent.blur(rowInput(name));
        await flush();
        expect(rowOfName(name).textContent).toContain(text);
      };
      await say("小安", "现在不能给这个人设称呼：对方需要是你的好友，或者和这个 Agent 在同一个群里。");
      // Only that row.
      expect(rowOfName("安的助手").textContent).not.toContain("现在不能");
      putAppellation.mockImplementation(refuse(400, "invalid_request"));
      await say("安的助手", "称呼最多 20 个字，不能换行。");
      putAppellation.mockImplementation(refuse(409, "too_many"));
      await say("小安", "一个 Agent 最多设 100 个称呼。");
      putAppellation.mockImplementation(refuse(500, "internal"));
      await say("小安", "操作没有成功，请稍后再试。");
      expect(toastText()).toBeNull();
    });

    it("a refused addition keeps the picker open with the sentence", async () => {
      const putAppellation = vi.fn(async () => {
        throw apiError(409, "too_many");
      });
      await openEdit(record(), { putAppellation });
      await click(inMain().getByRole("button", { name: "添加称呼" }));
      pickOption(inMain().getByLabelText("选择好友或群成员"), ANN);
      fireEvent.change(inMain().getByPlaceholderText("称呼"), { target: { value: "安姐" } });
      await click(inMain().getByRole("button", { name: "保存称呼" }));
      expect(section().textContent).toContain("一个 Agent 最多设 100 个称呼。");
      expect(inMain().getByLabelText("选择好友或群成员")).toBeTruthy();
    });
  });

  describe("keys, Enter, input methods and 移除", () => {
    const add = async (api) => {
      await openEdit(record(), api);
      await click(inMain().getByRole("button", { name: "添加称呼" }));
      pickOption(inMain().getByLabelText("选择好友或群成员"), ANN);
      fireEvent.change(inMain().getByPlaceholderText("称呼"), { target: { value: "安姐" } });
    };

    it("Enter in the add row saves the appellation and neither saves nor leaves the Agent's form", async () => {
      const putAppellation = vi.fn(async () => ({ ...record(), appellations: [ANN_ENTRY] }));
      const patchAgent = vi.fn(async () => record());
      await add({ putAppellation, patchAgent });
      // Its default (submitting the form the row sits in) is prevented: `fireEvent` answers false.
      expect(fireEvent.keyDown(inMain().getByPlaceholderText("称呼"), { key: "Enter" })).toBe(false);
      await flush();
      expect(putAppellation).toHaveBeenCalledWith(AG1, ANN, { appellation: "安姐" });
      expect(patchAgent).not.toHaveBeenCalled();
      expect(inMain().getByRole("button", { name: "保存" })).toBeTruthy();
      expect(rows()).toHaveLength(1);
    });

    it("Enter that confirms an input method's candidate saves nothing, in a row and in the add row", async () => {
      const putAppellation = vi.fn(async () => record());
      await add({ putAppellation });
      fireEvent.keyDown(inMain().getByPlaceholderText("称呼"), { key: "Enter", isComposing: true });
      fireEvent.keyDown(inMain().getByPlaceholderText("称呼"), { key: "Enter", keyCode: 229 });
      await flush();
      expect(putAppellation).not.toHaveBeenCalled();
      cleanup();
      const rec = record({ appellations: [ANN_ENTRY] });
      await openEdit(rec, { putAppellation });
      fireEvent.change(rowInput("小安"), { target: { value: "安安" } });
      fireEvent.keyDown(rowInput("小安"), { key: "Enter", isComposing: true });
      fireEvent.keyDown(rowInput("小安"), { key: "Enter", keyCode: 229 });
      await flush();
      expect(putAppellation).not.toHaveBeenCalled();
    });

    it("移除 on a row with an unsaved edit drops the edit, and the box shows what is stored again: only the DELETE is sent", async () => {
      const rec = record({ appellations: [ANN_ENTRY] });
      const putAppellation = vi.fn(async () => rec);
      const deleteAppellation = vi.fn(async () => {
        throw apiError(500, "internal");
      });
      await openEdit(rec, { putAppellation, deleteAppellation });
      const remove = within(rowOfName("小安")).getByRole("button", { name: "移除" });
      fireEvent.change(rowInput("小安"), { target: { value: "安安" } });
      // Leaving the box for 移除 (by Tab, say): the edit is dropped where it is seen.
      fireEvent.blur(rowInput("小安"), { relatedTarget: remove });
      expect(rowInput("小安").value).toBe("安姐");
      await click(remove);
      expect(putAppellation).not.toHaveBeenCalled();
      expect(deleteAppellation).toHaveBeenCalledWith(AG1, ANN);
      // The removal failed: the row stays, showing what is stored.
      expect(rowInput("小安").value).toBe("安姐");
    });
  });
});

describe("主动参与群聊 (proactive replies)", () => {
  const SWITCH = "主动参与群聊";
  const LEVEL = "话多话少";
  /** The daily budget of proactive replies is gone (the limits redesign): the owner's one number for others' use covers them. */
  const AMOUNT = "主动回复每天最多花";
  const HELPER = "打开后，群里有人说到擅长领域里的事，没人 @ 也可能回复。花的是你的点。";
  const UNAVAILABLE = "现在还不能打开主动参与：站点没有配置判断模型。";
  const LOST = "站点现在没有配置判断模型，主动参与不会生效。可以先关掉。";
  const ON_SITE = { ...MODELS, proactiveAvailable: true };
  const OFF_SITE = { ...MODELS, proactiveAvailable: false };
  const box = () => inMain().getByLabelText(SWITCH);
  const kv = () => document.querySelector(".main-col .kv").textContent;
  const proactive = (fields = {}) => ({ proactive: true, proactiveLevel: "normal", ...fields });
  const save = () => click(inMain().getByRole("button", { name: "保存" }));

  const createOn = async (models, choose = () => {}) => {
    const createAgent = vi.fn(async () => agentOf(AG1));
    await openAgents({ api: { createAgent }, models });
    await openCreate();
    type("名称", "MyBot");
    await chooseModel("小模型 · 免费");
    choose();
    await click(createButton());
    return createAgent;
  };
  const openEditOf = async (fields, models = ON_SITE) => {
    const record = agentOf(AG1, { model: SITE_MODEL, ...fields });
    const patchAgent = vi.fn(async (_id, patch) => ({ ...record, ...patch }));
    const app = await openAgents({ agents: [record], api: { patchAgent }, models });
    // A refusal makes the Agent be fetched again: it is still the record.
    app.transport.handlers.agent = () => record;
    await openRow("小助手");
    await click(inMain().getByRole("button", { name: /编辑/ }));
    return { app, patchAgent, record };
  };

  it("the site has no judgement model: nothing on the form, nothing sent on create or edit", async () => {
    await openAgents({ models: OFF_SITE });
    await openCreate();
    expect(screen.queryByLabelText(SWITCH)).toBeNull();
    cleanup();
    const createAgent = await createOn(OFF_SITE);
    for (const key of ["proactive", "proactiveLevel"]) expect(createAgent.mock.calls[0][0]).not.toHaveProperty(key);
    cleanup();
    const { patchAgent } = await openEditOf(proactive({ proactive: false }), OFF_SITE);
    expect(screen.queryByLabelText(SWITCH)).toBeNull();
    type("简介", "新简介");
    await save();
    expect(patchAgent.mock.calls[0][1]).toEqual({ intro: "新简介" });
  });

  it("before the site's models have answered, an Agent that has it on shows nothing of it — not the switch, not why it would not work", async () => {
    let answer;
    const models = new Promise((resolve) => (answer = resolve));
    await openEditOf(proactive(), models);
    expect(screen.queryByLabelText(SWITCH)).toBeNull();
    expect(mainText()).not.toContain(LOST);
    await act(async () => {
      answer(OFF_SITE);
      await flush();
    });
    expect(box().checked).toBe(true);
    expect(document.getElementById(box().getAttribute("aria-describedby"))?.textContent).toBe(LOST);
  });

  it("the site has lost its judgement model: an Agent that has it on shows the switch alone, saying so, to turn it off — never on", async () => {
    const { patchAgent } = await openEditOf(proactive({ proactiveLevel: "more" }), OFF_SITE);
    expect(box().checked).toBe(true);
    expect(document.getElementById(box().getAttribute("aria-describedby"))?.textContent).toBe(LOST);
    expect(screen.queryByLabelText(LEVEL)).toBeNull();
    expect(screen.queryByLabelText(AMOUNT)).toBeNull();
    // Off and on again: as it was, nothing of it sent.
    fireEvent.click(box());
    fireEvent.click(box());
    type("简介", "新简介");
    await save();
    expect(patchAgent.mock.calls[0][1]).toEqual({ intro: "新简介" });
    // Off: that alone is sent.
    await click(inMain().getByRole("button", { name: /编辑/ }));
    fireEvent.click(box());
    expect(box().checked).toBe(false);
    await save();
    expect(patchAgent.mock.calls[1][1]).toEqual({ proactive: false });
  });

  it("an answer without the flag is read as no judgement model", async () => {
    await openAgents({ models: MODELS });
    await openCreate();
    expect(screen.queryByLabelText(SWITCH)).toBeNull();
  });

  it("creating: the switch is off by default, with its helper; its level appears only while it is on, and there is no amount of its own", async () => {
    await openAgents({ models: ON_SITE });
    await openCreate();
    expect(box().checked).toBe(false);
    expect(document.getElementById(box().getAttribute("aria-describedby"))?.textContent).toBe(HELPER);
    expect(screen.queryByLabelText(LEVEL)).toBeNull();
    expect(screen.queryByLabelText(AMOUNT)).toBeNull();
    fireEvent.click(box());
    expect(optionsOf(inMain().getByLabelText(LEVEL))).toEqual([
      ["less", "少说"],
      ["normal", "适中"],
      ["more", "多说"],
    ]);
    expect(inMain().getByLabelText(LEVEL).value).toBe("normal");
    expect(screen.queryByLabelText(AMOUNT)).toBeNull();
    fireEvent.click(box());
    expect(screen.queryByLabelText(LEVEL)).toBeNull();
  });

  it("creating: off sends nothing about it, even after the level was changed and the switch turned off again", async () => {
    const createAgent = await createOn(ON_SITE, () => {
      fireEvent.click(box());
      pickOption(inMain().getByLabelText(LEVEL), "more");
      fireEvent.click(box());
    });
    expect(createAgent).toHaveBeenCalledTimes(1);
    for (const key of ["proactive", "proactiveLevel", "proactiveBudget"]) expect(createAgent.mock.calls[0][0]).not.toHaveProperty(key);
  });

  it("creating: on with the default sends proactive and normal, and no budget", async () => {
    const createAgent = await createOn(ON_SITE, () => fireEvent.click(box()));
    expect(createAgent.mock.calls[0][0]).toMatchObject({ proactive: true, proactiveLevel: "normal" });
    expect(createAgent.mock.calls[0][0]).not.toHaveProperty("proactiveBudget");
  });

  it("creating: the level picked is sent", async () => {
    const createAgent = await createOn(ON_SITE, () => {
      fireEvent.click(box());
      pickOption(inMain().getByLabelText(LEVEL), "less");
    });
    expect(createAgent.mock.calls[0][0]).toMatchObject({ proactive: true, proactiveLevel: "less" });
  });

  it("creating: 409 proactive_unavailable is said inline", async () => {
    const createAgent = vi.fn(async () => {
      throw apiError(409, "proactive_unavailable");
    });
    await openAgents({ api: { createAgent }, models: ON_SITE });
    await openCreate();
    type("名称", "MyBot");
    await chooseModel("小模型 · 免费");
    fireEvent.click(box());
    await click(createButton());
    expect(mainText()).toContain(UNAVAILABLE);
    expect(toastText()).toBeNull();
  });

  it("editing: opens on what is stored", async () => {
    await openEditOf(proactive({ proactiveLevel: "more" }));
    expect(box().checked).toBe(true);
    expect(inMain().getByLabelText(LEVEL).value).toBe("more");
    expect(screen.queryByLabelText(AMOUNT)).toBeNull();
    cleanup();
    await openEditOf(proactive({ proactive: false }));
    expect(box().checked).toBe(false);
    expect(screen.queryByLabelText(LEVEL)).toBeNull();
  });

  it("editing: turning it on sends only { proactive: true }", async () => {
    const { patchAgent } = await openEditOf(proactive({ proactive: false }));
    fireEvent.click(box());
    await save();
    expect(patchAgent.mock.calls[0][1]).toEqual({ proactive: true });
  });

  it("editing: only the level, only the level", async () => {
    const { patchAgent } = await openEditOf(proactive());
    pickOption(inMain().getByLabelText(LEVEL), "less");
    await save();
    expect(patchAgent.mock.calls[0][1]).toEqual({ proactiveLevel: "less" });
  });

  it("editing: turning it off sends only { proactive: false }, whatever level was picked meanwhile", async () => {
    const { patchAgent } = await openEditOf(proactive());
    pickOption(inMain().getByLabelText(LEVEL), "less");
    fireEvent.click(box());
    await save();
    expect(patchAgent.mock.calls[0][1]).toEqual({ proactive: false });
  });

  it("editing: the site loses its judgement model while the form is open with the switch on: the block goes and nothing about it is sent", async () => {
    let answer = ON_SITE;
    const record = agentOf(AG1, { model: SITE_MODEL, ...proactive({ proactive: false }) });
    const patchAgent = vi.fn(async (_id, patch) => ({ ...record, ...patch }));
    const app = await openAgents({ agents: [record], api: { patchAgent, getModels: vi.fn(async () => answer) }, models: ON_SITE });
    await openRow("小助手");
    await click(inMain().getByRole("button", { name: /编辑/ }));
    fireEvent.click(box());
    pickOption(inMain().getByLabelText(LEVEL), "more");
    answer = OFF_SITE;
    await act(async () => {
      await app.layer.actions.loadModels();
    });
    expect(screen.queryByLabelText(SWITCH)).toBeNull();
    type("简介", "新简介");
    await save();
    expect(patchAgent.mock.calls[0][1]).toEqual({ intro: "新简介" });
  });

  it("editing: 409 proactive_unavailable is said inline", async () => {
    const { patchAgent } = await openEditOf(proactive({ proactive: false }));
    patchAgent.mockImplementation(async () => {
      throw apiError(409, "proactive_unavailable");
    });
    fireEvent.click(box());
    await save();
    expect(mainText()).toContain(UNAVAILABLE);
    expect(toastText()).toBeNull();
    expect(box().checked).toBe(true);
  });

  it("editing: a change made elsewhere to a setting I did not touch shows; one I touched stays, with the notice", async () => {
    const CHANGED = "这个 Agent 的配置刚刚在别处有改动，保存会用你这里的内容覆盖你改过的几项。";
    const { app, patchAgent, record } = await openEditOf(proactive({ proactive: false }));
    const elsewhere = async (fields) => {
      app.transport.handlers.agent = () => ({ ...record, ...fields });
      await push(app.transport, { type: "agent", id: AG1 });
      await flush();
    };
    await elsewhere(proactive({ proactiveLevel: "more" }));
    expect(box().checked).toBe(true);
    expect(inMain().getByLabelText(LEVEL).value).toBe("more");
    expect(mainText()).not.toContain(CHANGED);
    pickOption(inMain().getByLabelText(LEVEL), "less");
    await elsewhere(proactive({ proactiveLevel: "normal" }));
    expect(inMain().getByLabelText(LEVEL).value).toBe("less");
    expect(mainText()).toContain(CHANGED);
    await save();
    expect(patchAgent.mock.calls[0][1]).toEqual({ proactiveLevel: "less" });
  });

  it("the Agent's page: no row while it is off or the service says nothing; how readily, and no daily budget", async () => {
    const show = async (extra) => {
      await openAgents({ agents: [agentOf(AG1, { model: SITE_MODEL, ...extra })], models: ON_SITE });
      await openRow("小助手");
      return kv();
    };
    expect(await show({})).not.toContain(SWITCH);
    cleanup();
    expect(await show(proactive({ proactive: false }))).not.toContain(SWITCH);
    cleanup();
    expect(await show(proactive({ proactiveLevel: "less" }))).toContain("主动参与群聊少说");
    cleanup();
    // A stale answer with the old budget and spend: neither is said.
    const text = await show(proactive({ proactiveLevel: "more", proactiveBudget: "20.5", proactiveSpentToday: "20" }));
    expect(text).toContain("主动参与群聊多说");
    expect(text).not.toContain("每天最多花");
    expect(text).not.toContain("今天花了");
  });
});

describe("the 记忆 section of the form", () => {
  const MEMORY = "记忆";
  const ASK = "先问我再记";
  const SHARED = "使用共用的“关于我”";
  const HELPER = "记住关于你的事和自己学到的事。记忆每天有自己的额度，不占用你聊天的额度。";
  // (By role: the group around them is a region named 记忆 too.)
  const sw = (label) => inMain().getByRole("switch", { name: label });
  const save = () => click(inMain().getByRole("button", { name: "保存" }));
  const openEditOf = async (fields = {}) => {
    const record = agentOf(AG1, { model: SITE_MODEL, ...fields });
    const patchAgent = vi.fn(async (_id, patch) => ({ ...record, ...patch }));
    const app = await openAgents({ agents: [record], api: { patchAgent } });
    app.transport.handlers.agent = () => record;
    await openRow("小助手");
    await click(inMain().getByRole("button", { name: /编辑/ }));
    /** The record changes elsewhere while the form is open (another tab): an `agent` push. */
    const elsewhere = async (changed) => {
      app.transport.handlers.agent = () => ({ ...record, ...changed });
      await push(app.transport, { type: "agent", id: AG1 });
      await flush();
    };
    return { patchAgent, elsewhere };
  };

  it("the 记忆 card, last, has three switches with the helper; a record that says nothing is the service's defaults", async () => {
    await openEditOf();
    const memory = inMain().getByRole("region", { name: "记忆" });
    expect([...document.querySelectorAll(".main-col form .form-card")].at(-1)).toBe(memory);
    for (const label of [MEMORY, ASK, SHARED]) expect(memory.contains(sw(label))).toBe(true);
    expect(inMain().getByText(HELPER)).toBeTruthy();
    expect(sw(MEMORY).getAttribute("aria-describedby")).toBe(inMain().getByText(HELPER).id);
    expect([sw(MEMORY).checked, sw(ASK).checked, sw(SHARED).checked]).toEqual([true, false, true]);
    for (const label of [MEMORY, ASK, SHARED]) expect(sw(label).getAttribute("role")).toBe("switch");
  });

  it("the switches show the record's values", async () => {
    await openEditOf({ memory: true, memoryAsk: true, sharedNotes: false });
    expect([sw(MEMORY).checked, sw(ASK).checked, sw(SHARED).checked]).toEqual([true, true, false]);
  });

  it("saving without touching them sends none of them", async () => {
    const { patchAgent } = await openEditOf({ memory: true, memoryAsk: false, sharedNotes: true });
    type("名称", "新名字");
    await save();
    expect(patchAgent.mock.calls[0][1]).toEqual({ name: "新名字" });
  });

  it("each switch sends only itself, and one put back as it was sends nothing", async () => {
    const { patchAgent } = await openEditOf();
    fireEvent.click(sw(ASK));
    await save();
    expect(patchAgent.mock.calls[0][1]).toEqual({ memoryAsk: true });
    cleanup();
    const second = await openEditOf();
    fireEvent.click(sw(SHARED));
    await save();
    expect(second.patchAgent.mock.calls[0][1]).toEqual({ sharedNotes: false });
    cleanup();
    const third = await openEditOf();
    fireEvent.click(sw(ASK));
    fireEvent.click(sw(ASK));
    await save();
    expect(third.patchAgent).not.toHaveBeenCalled();
  });

  it("with 记忆 off the other two are disabled; turning it off sends only memory: false", async () => {
    const { patchAgent } = await openEditOf();
    expect([sw(ASK).matches(":disabled"), sw(SHARED).matches(":disabled")]).toEqual([false, false]);
    fireEvent.click(sw(MEMORY));
    expect([sw(ASK).matches(":disabled"), sw(SHARED).matches(":disabled")]).toEqual([true, true]);
    await save();
    expect(patchAgent.mock.calls[0][1]).toEqual({ memory: false });
  });

  describe("turning 记忆 back on for an Agent that had it off", () => {
    const QUESTION = "关掉期间聊过的内容，要不要也让小助手回顾一下？";
    const ONLY_LATER = "只记以后的";
    const LOOK_BACK = "也回顾一下";
    const question = () => inMain().queryByText(QUESTION);

    it("opens with the other two disabled; turning it on does not turn it on yet: it asks, inline, whether to look back at what was said while it was off", async () => {
      const { patchAgent } = await openEditOf({ memory: false });
      expect(sw(MEMORY).checked).toBe(false);
      expect([sw(ASK).matches(":disabled"), sw(SHARED).matches(":disabled")]).toEqual([true, true]);
      expect(question()).toBeNull();
      fireEvent.click(sw(MEMORY));
      expect(sw(MEMORY).checked).toBe(false);
      expect(question()).toBeTruthy();
      const buttons = within(question().closest(".memory-catch-up")).getAllByRole("button");
      expect(buttons.map((b) => b.textContent)).toEqual([ONLY_LATER, LOOK_BACK]);
      expect(buttons[0].className).toMatch(/primary/);
      expect(patchAgent).not.toHaveBeenCalled();
    });

    it("只记以后的 turns it on at once with catchUp false; 也回顾一下 with catchUp true; the switch is then on and the question gone", async () => {
      for (const [label, catchUp] of [[ONLY_LATER, false], [LOOK_BACK, true]]) {
        const { patchAgent } = await openEditOf({ memory: false });
        fireEvent.click(sw(MEMORY));
        await click(inMain().getByRole("button", { name: label }));
        expect(patchAgent.mock.calls.map((c) => c[1])).toEqual([{ memory: true, catchUp }]);
        expect(sw(MEMORY).checked).toBe(true);
        expect(question()).toBeNull();
        expect([sw(ASK).matches(":disabled"), sw(SHARED).matches(":disabled")]).toEqual([false, false]);
        // Saving afterwards does not send it again.
        await save();
        expect(patchAgent).toHaveBeenCalledTimes(1);
        cleanup();
      }
    });

    it("one decision at a time: while the request is under way both buttons wait; a refusal is said under the question and the switch stays off", async () => {
      const gate = deferred();
      const record = agentOf(AG1, { model: SITE_MODEL, memory: false });
      const patchAgent = vi.fn(() => gate.promise);
      const app = await openAgents({ agents: [record], api: { patchAgent } });
      app.transport.handlers.agent = () => record;
      await openRow("小助手");
      await click(inMain().getByRole("button", { name: /编辑/ }));
      fireEvent.click(sw(MEMORY));
      fireEvent.click(inMain().getByRole("button", { name: ONLY_LATER }));
      await flush();
      const buttons = within(question().closest(".memory-catch-up")).getAllByRole("button");
      expect(buttons.map((b) => b.disabled)).toEqual([true, true]);
      fireEvent.click(buttons[1]);
      expect(patchAgent).toHaveBeenCalledTimes(1);
      gate.reject(apiError(409, "agent_deleted"));
      await flush();
      expect(within(question().closest(".memory-catch-up")).getByRole("alert").textContent).not.toBe("");
      expect(sw(MEMORY).checked).toBe(false);
    });

    it("under the question, how far back it looks, from the site's real numbers (GET /api/models memoryCatchUp); the buttons are unchanged", async () => {
      const record = agentOf(AG1, { model: SITE_MODEL, memory: false });
      const app = await openAgents({ agents: [record], models: { ...MODELS, memoryCatchUp: { days: 7, lines: 150 } } });
      app.transport.handlers.agent = () => record;
      await openRow("小助手");
      await click(inMain().getByRole("button", { name: /编辑/ }));
      expect(inMain().queryByText(/最多回看最近/)).toBeNull();
      fireEvent.click(sw(MEMORY));
      const box = question().closest(".memory-catch-up");
      expect(within(box).getByText("最多回看最近 7 天、每个群最近 150 条。")).toBeTruthy();
      expect(within(box).getAllByRole("button").map((b) => b.textContent)).toEqual([ONLY_LATER, LOOK_BACK]);
    });

    it("a service that does not say how far back it looks: the question alone, no made-up numbers", async () => {
      await openEditOf({ memory: false });
      fireEvent.click(sw(MEMORY));
      expect(question()).toBeTruthy();
      expect(inMain().queryByText(/最多回看最近/)).toBeNull();
    });

    it("the question is announced: a polite live region is there, empty, before it asks, and the question is put into that same region", async () => {
      await openEditOf({ memory: false });
      const section = sw(MEMORY).closest("section");
      // Present before anything is said in it (a region that arrives with its text already inside is often not announced).
      const live = within(section).getByRole("status");
      expect(live.textContent).toBe("");
      fireEvent.click(sw(MEMORY));
      expect(within(section).getByRole("status")).toBe(live);
      expect(live.textContent).toBe(QUESTION);
      // Answered or closed, it is emptied again (and so announces the question afresh the next time).
      fireEvent.keyDown(document, { key: "Escape" });
      expect(live.textContent).toBe("");
      expect(within(section).getByRole("status")).toBe(live);
    });

    it("memory turned on elsewhere (another tab) while the question is open: the question closes, the switch follows the record, and a later 保存 does not send memory", async () => {
      const { patchAgent, elsewhere } = await openEditOf({ memory: false });
      fireEvent.click(sw(MEMORY));
      expect(question()).toBeTruthy();
      await elsewhere({ memory: true });
      expect(question()).toBeNull();
      expect(sw(MEMORY).checked).toBe(true);
      type("名称", "新名字");
      await save();
      expect(patchAgent.mock.calls.map((c) => c[1])).toEqual([{ name: "新名字" }]);
    });

    it("记忆 switched off in this form before the record turned it off elsewhere: after 只记以后的 the switch is on, nothing says it changed elsewhere, and 保存 never sends memory again", async () => {
      const { patchAgent, elsewhere } = await openEditOf({ memory: true });
      fireEvent.click(sw(MEMORY));
      await elsewhere({ memory: false });
      // On again: the record says off, so it asks.
      fireEvent.click(sw(MEMORY));
      expect(question()).toBeTruthy();
      await click(inMain().getByRole("button", { name: ONLY_LATER }));
      expect(question()).toBeNull();
      expect(sw(MEMORY).checked).toBe(true);
      expect(mainText()).not.toContain("别处有改动");
      type("名称", "新名字");
      await save();
      expect(patchAgent.mock.calls.map((c) => c[1])).toEqual([{ memory: true, catchUp: false }, { name: "新名字" }]);
    });

    it("Esc, or a press anywhere else, leaves it off and sends nothing", async () => {
      const { patchAgent } = await openEditOf({ memory: false });
      fireEvent.click(sw(MEMORY));
      fireEvent.keyDown(document, { key: "Escape" });
      expect(question()).toBeNull();
      expect(sw(MEMORY).checked).toBe(false);
      fireEvent.click(sw(MEMORY));
      expect(question()).toBeTruthy();
      fireEvent.pointerDown(inMain().getByText(HELPER));
      expect(question()).toBeNull();
      expect(sw(MEMORY).checked).toBe(false);
      await save();
      expect(patchAgent).not.toHaveBeenCalled();
    });

    it("turning it off stays one click, and creating an Agent never asks", async () => {
      const { patchAgent } = await openEditOf({ memory: true });
      fireEvent.click(sw(MEMORY));
      expect(question()).toBeNull();
      await save();
      expect(patchAgent.mock.calls[0][1]).toEqual({ memory: false });
      cleanup();
      await openAgents({ api: { createAgent: vi.fn(async () => agentOf(AG1)) } });
      await openCreate();
      fireEvent.click(sw(MEMORY));
      fireEvent.click(sw(MEMORY));
      expect(question()).toBeNull();
      expect(sw(MEMORY).checked).toBe(true);
    });
  });

  it("creating: the defaults send none of them; a changed one is sent", async () => {
    const createAgent = vi.fn(async () => agentOf(AG1));
    await openAgents({ api: { createAgent } });
    await openCreate();
    type("名称", "MyBot");
    await chooseModel("小模型 · 免费");
    await click(createButton());
    for (const key of ["memory", "memoryAsk", "sharedNotes"]) expect(createAgent.mock.calls[0][0]).not.toHaveProperty(key);
    cleanup();
    const second = vi.fn(async () => agentOf(AG1));
    await openAgents({ api: { createAgent: second } });
    await openCreate();
    type("名称", "MyBot");
    await chooseModel("小模型 · 免费");
    fireEvent.click(sw(ASK));
    fireEvent.click(sw(SHARED));
    await click(createButton());
    expect(second.mock.calls[0][0]).toMatchObject({ memoryAsk: true, sharedNotes: false });
    expect(second.mock.calls[0][0]).not.toHaveProperty("memory");
  });
});

describe("群里没找到时悄悄告诉我", () => {
  const LABEL = "群里没找到时悄悄告诉我";
  const HELPER = "在别处查到了，会先悄悄问你要不要告诉大家。";
  const sw = () => inMain().getByLabelText(LABEL);
  const save = () => click(inMain().getByRole("button", { name: "保存" }));
  const openEditOf = async (fields = {}) => {
    const record = agentOf(AG1, { model: SITE_MODEL, ...fields });
    const patchAgent = vi.fn(async (_id, patch) => ({ ...record, ...patch }));
    const app = await openAgents({ agents: [record], api: { patchAgent } });
    app.transport.handlers.agent = () => record;
    await openRow("小助手");
    await click(inMain().getByRole("button", { name: /编辑/ }));
    return { patchAgent };
  };

  it("a switch with its helper, on when the record says nothing (the service's default), showing the record's value", async () => {
    await openEditOf();
    expect(sw().getAttribute("role")).toBe("switch");
    expect(sw().checked).toBe(true);
    expect(sw().getAttribute("aria-describedby")).toBe(inMain().getByText(HELPER).id);
    cleanup();
    await openEditOf({ whisperElsewhere: false });
    expect(sw().checked).toBe(false);
  });

  it("editing sends it only when changed; creating sends it only when off", async () => {
    const { patchAgent } = await openEditOf({ whisperElsewhere: true });
    fireEvent.click(sw());
    await save();
    expect(patchAgent.mock.calls[0][1]).toEqual({ whisperElsewhere: false });
    cleanup();
    const createAgent = vi.fn(async () => agentOf(AG1));
    await openAgents({ api: { createAgent } });
    await openCreate();
    type("名称", "MyBot");
    await chooseModel("小模型 · 免费");
    await click(createButton());
    expect(createAgent.mock.calls[0][0]).not.toHaveProperty("whisperElsewhere");
    cleanup();
    const off = vi.fn(async () => agentOf(AG1));
    await openAgents({ api: { createAgent: off } });
    await openCreate();
    type("名称", "MyBot");
    await chooseModel("小模型 · 免费");
    fireEvent.click(sw());
    await click(createButton());
    expect(off.mock.calls[0][0]).toMatchObject({ whisperElsewhere: false });
  });
});

describe("联网搜索 (only while the site offers web search)", () => {
  const LABEL = "联网搜索";
  // The product owner's line (lane websearch2), its price from the service's `webSearchPoints`.
  const HELPER = "联网搜索由站点提供，每次约 0.8 点，先用每日免费额度。搜索词会发给外部的搜索服务。";
  const ON_SITE = { ...MODELS, webSearchAvailable: true, webSearchPoints: "0.8" };
  const sw = () => inMain().queryByLabelText(LABEL);
  const save = () => click(inMain().getByRole("button", { name: "保存" }));
  const openEditOf = async (fields = {}, models = ON_SITE) => {
    const record = agentOf(AG1, { model: SITE_MODEL, ...fields });
    const patchAgent = vi.fn(async (_id, patch) => ({ ...record, ...patch }));
    const app = await openAgents({ agents: [record], api: { patchAgent }, models });
    app.transport.handlers.agent = () => record;
    await openRow("小助手");
    await click(inMain().getByRole("button", { name: /编辑/ }));
    return { patchAgent };
  };
  const createOn = async (models, choose = () => {}) => {
    const createAgent = vi.fn(async () => agentOf(AG1));
    await openAgents({ api: { createAgent }, models });
    await openCreate();
    type("名称", "MyBot");
    await chooseModel("小模型 · 免费");
    choose();
    await click(createButton());
    return createAgent;
  };

  it("the site offers none (the switch off, or no key): no switch on the form, nothing sent on create or edit", async () => {
    const { patchAgent } = await openEditOf({}, MODELS);
    expect(sw()).toBeNull();
    expect(inMain().queryByText(HELPER)).toBeNull();
    type("简介", "新的简介");
    await save();
    expect(patchAgent.mock.calls[0][1]).not.toHaveProperty("webSearch");
    cleanup();
    expect((await createOn(MODELS)).mock.calls[0][0]).not.toHaveProperty("webSearch");
  });

  it("the site offers it: a switch with its line, on unless the record says off; edit sends it when changed, create only when off", async () => {
    const { patchAgent } = await openEditOf({ webSearch: true });
    expect(sw().getAttribute("role")).toBe("switch");
    expect(sw().checked).toBe(true);
    expect(sw().getAttribute("aria-describedby")).toBe(inMain().getByText(HELPER).id);
    fireEvent.click(sw());
    await save();
    expect(patchAgent.mock.calls[0][1]).toEqual({ webSearch: false });
    cleanup();
    await openEditOf({ webSearch: false });
    expect(sw().checked).toBe(false);
    cleanup();
    expect((await createOn(ON_SITE)).mock.calls[0][0]).not.toHaveProperty("webSearch");
    cleanup();
    expect((await createOn(ON_SITE, () => fireEvent.click(sw()))).mock.calls[0][0]).toMatchObject({ webSearch: false });
  });

  it("the money hint of the chain budget says that a provider-model Agent's web searches are charged, and bounded by it, only while the site offers web search (fix round 1, I2)", async () => {
    const CHAIN = "和别的 Agent 聊天最多花（点）";
    const hintOf = (label) => document.getElementById(inMain().getByLabelText(label).getAttribute("aria-describedby"))?.textContent;
    const open = async (models) => {
      await openAgents({ models: { ...models, proactiveAvailable: true } });
      await openCreate();
      expect(hintOf(CHAIN)).toBe("花到这个数就先停下，有人说话后重新算。");
      // The exact rule is folded under the line one needs to decide.
      const fold = inMain().getByLabelText(CHAIN).closest(".field").querySelector("details");
      expect(fold.open).toBe(false);
      expect(fold.querySelector("summary").textContent).toBe("怎么算的");
      return fold.querySelector("p").textContent;
    };
    expect(await open(ON_SITE)).toBe("只算被别的 Agent 叫到时花的点数，有人直接 @ 时不受这个数限制。用你自己供应商模型的 Agent，模型本身不扣点，但联网搜索扣点，也算在这个数里。");
    cleanup();
    // The site offering none: the words as before, to the character.
    expect(await open(MODELS)).toBe("只算被别的 Agent 叫到时花的点数，有人直接 @ 时不受这个数限制。用你自己供应商模型的 Agent 不扣点，这个数不起作用。");
  });

  it("a price of 0 says only where the words go (no 每次约 0 点)", async () => {
    await openEditOf({ webSearch: true }, { ...MODELS, webSearchAvailable: true, webSearchPoints: "0" });
    expect(inMain().getByText("搜索词会发给外部的搜索服务。").id).toBe(sw().getAttribute("aria-describedby"));
  });

  it("its line says the price the service gives (13 for Exa's default), and without one says only where the words go", async () => {
    await openEditOf({ webSearch: true }, { ...MODELS, webSearchAvailable: true, webSearchPoints: "13" });
    expect(inMain().getByText("联网搜索由站点提供，每次约 13 点，先用每日免费额度。搜索词会发给外部的搜索服务。").id).toBe(sw().getAttribute("aria-describedby"));
    cleanup();
    await openEditOf({ webSearch: true }, { ...MODELS, webSearchAvailable: true, webSearchPoints: "<b>1</b>" });
    expect(inMain().getByText("搜索词会发给外部的搜索服务。").id).toBe(sw().getAttribute("aria-describedby"));
  });
});

it("a short landscape screen scrolls the Agent header away with the content", async () => {
  await openAgents({ agents: [agentOf(AG1)] });
  await openRow("小助手");
  const page = inMain().getByRole("region", { name: "Agent 管理" });
  const css = parseCss(read("src/styles.css"));
  const decl = (selector) => Object.assign({}, ...rulesFor(css, selector, "(max-height: 480px)").map((r) => r.decl));
  expect(page.matches(".agent-detail")).toBe(true);
  expect(decl(".agent-detail")["overflow-y"]).toBe("auto");
  expect(decl(".agent-detail > .page-body")).toMatchObject({ flex: "none", overflow: "visible" });
});

it("a failed Agent list and the incomplete detail share one retry", async () => {
  const listAgents = vi.fn().mockRejectedValueOnce(apiError(503, "busy")).mockResolvedValue({ agents: [agentOf(AG1)] });
  await openApp({
    sync: () => syncOf([agentConv(A1, AG1)], [], [...PRINCIPALS, agentPrincipal(AG1)]),
    api: formApi({ listAgents }),
    handlers: { agents: () => { throw apiError(503, "busy"); }, models: () => MODELS },
  });
  await goAgents();
  expect(inList().getByRole("button", { name: "重试" })).toBeTruthy();
  await openRow("小助手");
  await click(inMain().getByRole("button", { name: "重试" }));
  expect(listAgents).toHaveBeenCalledTimes(2);
  expect(inMain().getByRole("tab", { name: "资料" })).toBeTruthy();
  expect(inList().queryByRole("button", { name: "重试" })).toBeNull();
});
