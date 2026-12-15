// @vitest-environment jsdom
// A look at creation, design 2026-12-13. Drive the real form and the owner's actions. In particular the price has to be there
// before the press, and the form that can create an Agent must be gone BEFORE a picture's answer comes back.
import "./markdown-ready.js";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { AG1, MODELS, PRINCIPALS, agentOf, apiError, deferred, fakeFile, syncOf, usageOf } from "./fixtures.js";
import { click, flush, inMain, installBrowser, mainText, openApp } from "./harness.jsx";
import { pickerButton, pickerRows } from "./model-select-helpers.js";
import { fake, resetFake, shrinkLook } from "./avatar-fake.js";
import { FIRST_LOOK_CHECKS } from "../src/pages/LookEditor.jsx";

beforeEach(() => {
  installBrowser();
  resetFake();
  Object.defineProperty(URL, "createObjectURL", { value: vi.fn(() => "blob:preview"), configurable: true });
  Object.defineProperty(URL, "revokeObjectURL", { value: vi.fn(), configurable: true });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const models = { ...MODELS, picturesAvailable: true, picturePoints: "26.5", pictureVendor: "Studio" };
const look = { revision: 1, state: "shown", description: "", source: null, job: "queued", writer: true, held: false };
const button = (name) => inMain().getByRole("button", { name });
const type = (label, value) => fireEvent.change(inMain().getByLabelText(label), { target: { value } });
const create = () => click(button("创建 Agent"));
const generate = () => click(button("按档案生成"));
const pick = async () => {
  fireEvent.change(inMain().getByLabelText("选择形象图片"), { target: { files: [fakeFile("a.png", 3000, "image/png")] } });
  await flush();
};
async function open({ catalogue = models, api = {}, profile = true } = {}) {
  const createAgent = vi.fn(async (body) => ({ ...agentOf(AG1), ...body, ...(body.lookPoints ? { firstLook: "drawing" } : {}) }));
  const getFirstLook = vi.fn(() => new Promise(() => {}));
  await openApp({
    sync: () => syncOf([], [], PRINCIPALS),
    api: {
      getModels: vi.fn(async () => catalogue),
      listProviders: vi.fn(async () => ({ providers: [] })),
      getUsage: vi.fn(async () => usageOf()),
      listAgents: vi.fn(() => new Promise(() => {})),
      createAgent,
      getFirstLook,
      ...api,
    },
    handlers: { agents: () => ({ agents: [] }), models: () => catalogue },
  });
  await click(within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name: /^Agent/ }));
  await click(within(document.querySelector(".list-col")).getByRole("button", { name: "创建 Agent" }));
  type("名称", "画师");
  await click(pickerButton("模型", document.querySelector(".main-col")));
  await click(pickerRows()[0]);
  if (profile) type("简介", "爱看海");
  return { createAgent, getFirstLook };
}

describe("a look when I create an Agent", () => {
  it("shows the owner's price before the choice, submits it only on creation and watches the picture without creating again", async () => {
    const read = deferred();
    const { createAgent } = await open({ api: { getFirstLook: () => read.promise } });
    expect(mainText()).toContain("约 26.5 点");
    expect(mainText()).toContain("创作失败不收画图的点数，聊天照常计费。");
    await generate();
    expect(createAgent).not.toHaveBeenCalled();
    expect(button("取消生成")).toBeTruthy();
    await create();
    expect(createAgent.mock.calls[0][0].lookPoints).toBe("26.5");
    expect(mainText()).toContain("画师已创建");
    expect(mainText()).toContain("正在画");
    expect(inMain().queryByRole("button", { name: "创建 Agent" })).toBeNull();
    await act(async () => read.resolve({ ...agentOf(AG1), firstLook: "done", look }));
    await flush();
    expect(mainText()).toContain("已设为画师的形象");
    expect(document.querySelector('.main-col img[src*="/look/card"]')).toBeTruthy();
    expect(createAgent).toHaveBeenCalledTimes(1);
  });

  it("checks one drawing at a time until the saved picture arrives", async () => {
    const getFirstLook = vi.fn()
      .mockResolvedValueOnce({ ...agentOf(AG1), firstLook: "drawing" })
      .mockResolvedValueOnce({ ...agentOf(AG1), firstLook: "done", look });
    const { createAgent } = await open({ api: { getFirstLook } });
    await generate();
    await create();
    expect(getFirstLook).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    await flush();
    expect(getFirstLook).toHaveBeenCalledTimes(2);
    expect(document.querySelector('.main-col img[src*="/look/card"]')).toBeTruthy();
    expect(createAgent).toHaveBeenCalledTimes(1);
  });

  it("an empty profile spends nothing and leaves the interview to the Agent", async () => {
    const { createAgent } = await open({ profile: false });
    expect(button("按档案生成").disabled).toBe(true);
    await create();
    expect(createAgent.mock.calls[0][0].lookPoints).toBeUndefined();
  });

  it("undoing the choice or changing the model never leaves a charge armed", async () => {
    const { createAgent } = await open();
    await generate();
    await click(button("取消生成"));
    await generate();
    await click(pickerButton("模型", document.querySelector(".main-col")));
    await click(pickerRows()[1]);
    await create();
    expect(createAgent.mock.calls[0][0].lookPoints).toBeUndefined();
  });

  it("a picked picture replaces the drawing choice, stays local until creation, then goes through the upload action", async () => {
    const up = deferred();
    const uploadAgentLook = vi.fn(() => up.promise);
    const { createAgent } = await open({ api: { putAgentLook: uploadAgentLook } });
    await generate();
    await pick();
    expect(shrinkLook).toHaveBeenCalledTimes(1);
    expect(uploadAgentLook).not.toHaveBeenCalled();
    expect(inMain().getByAltText("形象预览")).toBeTruthy();
    await create();
    expect(createAgent.mock.calls[0][0].lookPoints).toBeUndefined();
    expect(uploadAgentLook.mock.calls[0][0]).toBe(AG1);
    expect(uploadAgentLook.mock.calls[0][1].size).toBe(fake.shrunk.length);
    expect(mainText()).toContain("正在上传");
    await act(async () => up.resolve({ look }));
    await flush();
    expect(mainText()).toContain("已设为画师的形象");
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:preview");
  });

  it("a failed upload leaves the Agent and a way to upload in 编辑", async () => {
    const { createAgent } = await open({ api: { putAgentLook: async () => { throw apiError(413, "too_large"); } } });
    await pick();
    await create();
    expect(mainText()).toContain("画师已创建");
    expect(mainText()).toContain("上传失败");
    expect(button("编辑资料")).toBeTruthy();
    expect(createAgent).toHaveBeenCalledTimes(1);
  });

  for (const [status, line] of [["failed", "这张图创作失败。"], ["no_points", "点数不够"], ["unavailable", "暂时画不了"], ["model_cannot_draw", "当前模型不能画图"], ["not_set", "设为形象"], ["superseded", "保留你的"]]) {
    it(`the Agent stays created with the next step when the answer is ${status}`, async () => {
      const { createAgent } = await open({ api: { getFirstLook: async () => ({ ...agentOf(AG1), firstLook: status }) } });
      await generate();
      await create();
      expect(mainText()).toContain("画师已创建");
      expect(mainText()).toContain(line);
      expect(button("编辑资料")).toBeTruthy();
      expect(createAgent).toHaveBeenCalledTimes(1);
    });
  }

  it("after my own upload or removal meanwhile, the page never sends me to 设为形象 the drawing", async () => {
    await open({ api: { getFirstLook: async () => ({ ...agentOf(AG1), firstLook: "superseded" }) } });
    await generate();
    await create();
    expect(mainText()).toContain("你已经自己改过形象");
    expect(mainText()).not.toContain("设为形象");
  });

  it("when the create answer did not say how the drawing goes, 重新查看 asks", async () => {
    const getFirstLook = vi.fn(async () => ({ ...agentOf(AG1), firstLook: "done", look }));
    const createAgent = vi.fn(async (body) => ({ ...agentOf(AG1), ...body }));
    await open({ api: { createAgent, getFirstLook } });
    await generate();
    await create();
    expect(mainText()).toContain("还没查到");
    expect(getFirstLook).not.toHaveBeenCalled();
    await click(button("重新查看"));
    expect(getFirstLook).toHaveBeenCalledTimes(1);
    expect(mainText()).toContain("已设为画师的形象");
  });

  it("stops asking on its own after a few minutes of drawing, and 重新查看 starts again", async () => {
    const getFirstLook = vi.fn(async () => ({ ...agentOf(AG1), firstLook: "drawing" }));
    await open({ api: { getFirstLook } });
    await generate();
    await create();
    for (let i = 0; i < FIRST_LOOK_CHECKS + 5; i += 1) await act(async () => vi.advanceTimersByTimeAsync(2000));
    await flush();
    expect(getFirstLook).toHaveBeenCalledTimes(FIRST_LOOK_CHECKS);
    expect(mainText()).toContain("还在画");
    await click(button("重新查看"));
    expect(getFirstLook).toHaveBeenCalledTimes(FIRST_LOOK_CHECKS + 1);
  });

  it("a lost read can be tried again without a second press to draw or a second creation", async () => {
    const getFirstLook = vi.fn().mockRejectedValueOnce(apiError(503, "busy")).mockResolvedValueOnce({ ...agentOf(AG1), firstLook: "done", look });
    const { createAgent } = await open({ api: { getFirstLook } });
    await generate();
    await create();
    await click(button("重新查看"));
    expect(mainText()).toContain("已设为画师的形象");
    expect(getFirstLook).toHaveBeenCalledTimes(2);
    expect(createAgent).toHaveBeenCalledTimes(1);
  });

  it("a picture the browser cannot read neither spends the cancelled quote nor prevents creation", async () => {
    const { createAgent } = await open();
    await generate();
    fake.shrinkFail = "图片打不开";
    await pick();
    expect(mainText()).toContain("图片打不开");
    await create();
    expect(createAgent.mock.calls[0][0].lookPoints).toBeUndefined();
  });

  it("a site without pictures and a model without tools both leave upload", async () => {
    await open({ catalogue: MODELS });
    expect(mainText()).toContain("这里暂时不能画图");
    expect(button("上传形象")).toBeTruthy();
    expect(inMain().queryByRole("button", { name: "按档案生成" })).toBeNull();
    cleanup();
    await open({ catalogue: { ...models, siteModels: models.siteModels.map((m) => ({ ...m, tools: false })) } });
    expect(mainText()).toContain("当前模型不能画图");
    expect(button("上传形象")).toBeTruthy();
    expect(inMain().queryByRole("button", { name: "按档案生成" })).toBeNull();
  });
});
