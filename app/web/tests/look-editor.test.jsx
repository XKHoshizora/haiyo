// @vitest-environment jsdom
// The owner's side of an Agent's look (形象, design 2026-12-07 §3; task L4): the 形象 field of the edit form (pick, the courtesy shrink, the
// upload with its progress, replace, remove, the takedown's line), the description box and its states (being written, written, failed, no
// budget, no model; always writable by hand once the writer is done), 看图重写, the save with its revision (409 look_changed), and the
// picture on the Agent's 资料 tab. The service's routes are faked; the shrink is the stand-in of tests/avatar-fake.js.
import "./markdown-ready.js";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { A1, AG1, MODELS, PRINCIPALS, agentConv, agentOf, agentPrincipal, apiError, deferred, emptySocial, fakeFile, providerOf, syncOf, usageOf } from "./fixtures.js";
import { click, dialog, flush, inMain, installBrowser, mainText, openApp, push, toastText } from "./harness.jsx";
import { fake, resetFake, shrinkLook } from "./avatar-fake.js";
import { LOOK_TEXT } from "../src/data/errorTexts.js";

beforeEach(() => {
  installBrowser();
  resetFake();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const SITE = { source: "site", id: "free-1" };
// `writer`: whether 看图重写 can be served now (a vision model is there), as the service says on the owner's view.
const LOOK = (revision, fields = {}) => ({ revision, state: "shown", description: "", source: null, job: "idle", held: false, writer: true, ...fields });
const agent = (look = null, fields = {}) => agentOf(AG1, { model: SITE, look, ...fields });
const HINT = "半身或全身的图都可以，不用裁剪。别人在小助手的资料里也看得到这张图，请用你有权使用的图片。";
const BOX_HINT = "上传形象后会自动写好，可以改。小助手被问到长相时会照这个说。";

/** The app on my Agent 小助手 (its record `record()`, read again on every `agent` push), with the look's routes faked by `api`. */
async function openOwner(record, api = {}) {
  let current = record;
  const app = await openApp({
    sync: () => syncOf([agentConv(A1, AG1)], [], [...PRINCIPALS, { ...agentPrincipal(AG1), ...(current.look?.state && current.look.state !== "none" ? { lookRevision: current.look.revision } : {}) }]),
    social: emptySocial(),
    api: {
      getModels: vi.fn(async () => MODELS),
      listProviders: vi.fn(async () => ({ providers: [providerOf()] })),
      getUsage: vi.fn(async () => usageOf()),
      listAgents: vi.fn(() => new Promise(() => {})),
      ...api,
    },
    handlers: { agents: () => ({ agents: [current] }), agent: () => current, models: () => MODELS },
  });
  fireEvent.click(within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name: /^Agent/ }));
  await flush();
  await click(within(document.querySelector(".list-col")).getByText("小助手", { selector: ".row-name" }));
  const change = async (next) => {
    current = next;
    await push(app.transport, { type: "agent", id: AG1 });
    await flush();
  };
  return { ...app, change };
}
const openEdit = async (record, api) => {
  const app = await openOwner(record, api);
  await click(inMain().getByRole("button", { name: /编辑/ }));
  return app;
};
const pickLook = async (file = fakeFile("me.png", 3000, "image/png")) => {
  fireEvent.change(inMain().getByLabelText("选择形象图片"), { target: { files: [file] } });
  await flush();
};
const box = () => inMain().getByLabelText("小助手长什么样");
const queryBox = () => inMain().queryByLabelText("小助手长什么样");
const field = () => inMain().getByText("形象", { selector: ".field-label" }).closest(".field");
const typeBox = (value) => fireEvent.change(box(), { target: { value } });
const save = () => click(inMain().getByRole("button", { name: "保存" }));
const cardSrcs = () => [...document.querySelectorAll(".main-col img")].map((i) => i.getAttribute("src")).filter((s) => s.includes("/look/"));

describe("the 形象 field", () => {
  it("the create form offers the picker too, without a description to edit yet", async () => {
    await openOwner(agent());
    await click(within(document.querySelector(".list-col")).getByRole("button", { name: "创建 Agent" }));
    expect(within(field()).getByRole("button", { name: "上传形象" })).toBeTruthy();
    expect(inMain().getByLabelText("选择形象图片")).toBeTruthy();
    expect(queryBox()).toBeNull();
  });

  it("empty: 上传形象 with the design's hint, no picture, no description box", async () => {
    await openEdit(agent());
    expect(within(field()).getByRole("button", { name: "上传形象" })).toBeTruthy();
    expect(within(field()).queryByRole("button", { name: "移除形象" })).toBeNull();
    expect(field().textContent).toContain(HINT);
    expect(cardSrcs()).toEqual([]);
    expect(queryBox()).toBeNull();
  });

  it("a picked picture is shrunk and sent at once (the shrunk file, never the picked one), its progress shown; 形象已更新, and the new picture with its box", async () => {
    const sent = deferred();
    let progress;
    const putAgentLook = vi.fn((_id, _file, options) => {
      progress = options.onProgress;
      return sent.promise;
    });
    const patchAgent = vi.fn();
    await openEdit(agent(), { putAgentLook, patchAgent });
    fireEvent.change(inMain().getByLabelText("简介"), { target: { value: "新简介" } });
    const picked = fakeFile("me.png", 3000, "image/png");
    await pickLook(picked);
    expect(shrinkLook).toHaveBeenCalledWith(picked);
    expect(putAgentLook).toHaveBeenCalledTimes(1);
    expect(putAgentLook.mock.calls[0][0]).toBe(AG1);
    const out = putAgentLook.mock.calls[0][1];
    expect(out).not.toBe(picked);
    expect(await out.text()).toBe("shrunk-look-bytes");
    expect(field().textContent).toContain("正在上传 0%");
    await act(async () => progress(0.45));
    expect(field().textContent).toContain("正在上传 45%");
    expect(within(field()).getByRole("button", { name: "上传形象" }).disabled).toBe(true);
    await act(async () => sent.resolve({ look: LOOK(1, { job: "queued" }) }));
    await flush();
    expect(toastText()).toBe("形象已更新");
    expect(field().textContent).not.toContain("正在上传");
    expect(within(field()).getByRole("button", { name: "更换形象" })).toBeTruthy();
    expect(within(field()).getByRole("button", { name: "移除形象" })).toBeTruthy();
    expect(within(field()).getByRole("button", { name: "查看小助手的形象" }).querySelector("img").getAttribute("src")).toBe(`/api/agents/${AG1}/look/card?rev=1`);
    // The box waits for the writer (read-only); the form's other edits stay, and nothing of the form was sent.
    expect(box().readOnly).toBe(true);
    expect(box().placeholder).toBe("正在看图写描述…");
    expect(inMain().getByLabelText("简介").value).toBe("新简介");
    expect(patchAgent).not.toHaveBeenCalled();
  });

  it("while the picture is made smaller, the line says so", async () => {
    const wait = deferred();
    fake.shrinkWait = wait.promise;
    const putAgentLook = vi.fn(async () => ({ look: LOOK(1) }));
    await openEdit(agent(), { putAgentLook });
    await pickLook();
    expect(field().textContent).toContain("正在处理图片…");
    expect(putAgentLook).not.toHaveBeenCalled();
    await act(async () => wait.resolve());
    await flush();
    expect(putAgentLook).toHaveBeenCalledTimes(1);
  });

  it("a refusal is said under the buttons, which stays, and as a notice; the look is as it was", async () => {
    const putAgentLook = vi.fn(async () => {
      throw apiError(400, "invalid_request");
    });
    await openEdit(agent(), { putAgentLook });
    await pickLook();
    expect(toastText()).toBe("形象需要是 PNG、JPEG、WebP 或 GIF 格式的图片。");
    expect(within(field()).getByText("形象需要是 PNG、JPEG、WebP 或 GIF 格式的图片。").className).toBe("field-msg");
    expect(within(field()).getByRole("button", { name: "上传形象" })).toBeTruthy();
    putAgentLook.mockImplementation(async () => {
      throw apiError(500, "internal");
    });
    await pickLook();
    expect(toastText()).toBe("形象没有保存成功，请再试一次。");
  });

  it("a file that is no picture is refused in the avatar's sentence, and nothing is shrunk or sent", async () => {
    const putAgentLook = vi.fn();
    await openEdit(agent(), { putAgentLook });
    await pickLook(fakeFile("notes.txt", 10, "text/plain"));
    expect(toastText()).toBe("这个文件不是图片，请换一张。");
    expect(shrinkLook).not.toHaveBeenCalled();
    expect(putAgentLook).not.toHaveBeenCalled();
  });

  it("a picture this browser cannot open is said in the avatar's sentence; nothing is sent", async () => {
    fake.shrinkFail = "这张图片打不开，请换成 JPG 或 PNG 格式的图片。";
    const putAgentLook = vi.fn();
    await openEdit(agent(), { putAgentLook });
    await pickLook(fakeFile("IMG_1.HEIC", 3000, "image/heic"));
    expect(toastText()).toBe("这张图片打不开，请换成 JPG 或 PNG 格式的图片。");
    expect(putAgentLook).not.toHaveBeenCalled();
  });

  it("更换形象 replaces it the same way: the new revision's picture is shown", async () => {
    const putAgentLook = vi.fn(async () => ({ look: LOOK(4, { job: "queued" }) }));
    await openEdit(agent(LOOK(3, { description: "旧的", source: "writer" })), { putAgentLook });
    expect(cardSrcs()).toEqual([`/api/agents/${AG1}/look/card?rev=3`]);
    await pickLook();
    expect(cardSrcs()).toEqual([`/api/agents/${AG1}/look/card?rev=4`]);
    expect(box().readOnly).toBe(true);
  });

  it("移除形象 takes it away at once (no question): 形象已移除, its box goes, 上传形象 again", async () => {
    const deleteAgentLook = vi.fn(async () => ({ look: null }));
    await openEdit(agent(LOOK(3, { description: "黑发", source: "owner" })), { deleteAgentLook });
    await click(within(field()).getByRole("button", { name: "移除形象" }));
    // With the revision shown: the service takes away that picture only (review finding 6).
    expect(deleteAgentLook).toHaveBeenCalledWith(AG1, 3);
    expect(dialog()).toBeNull();
    expect(toastText()).toBe("形象已移除");
    expect(queryBox()).toBeNull();
    expect(cardSrcs()).toEqual([]);
    expect(within(field()).getByRole("button", { name: "上传形象" })).toBe(document.activeElement);
  });

  // Review finding 6 (2026-12-07): another tab replaced the picture since this one was shown — the removal is refused (409 look_changed),
  // nothing is taken away, the Agent is read again and the new picture is shown, with a line that says so (pressing again is not invited
  // blindly: the owner sees the new picture first).
  it("移除形象 refused because the picture was replaced elsewhere (409 look_changed): its sentence, and the new picture shown", async () => {
    const deleteAgentLook = vi.fn(async () => {
      throw apiError(409, "look_changed");
    });
    const app = await openEdit(agent(LOOK(3, { description: "黑发", source: "owner" })), { deleteAgentLook });
    app.transport.handlers.agent = () => agent(LOOK(4, { job: "queued" }));
    await click(within(field()).getByRole("button", { name: "移除形象" }));
    expect(deleteAgentLook).toHaveBeenCalledWith(AG1, 3);
    expect(toastText()).toBe("形象刚换过，没有移除，请看一下新的形象。");
    await flush();
    expect(cardSrcs()).toEqual([`/api/agents/${AG1}/look/card?rev=4`]);
    expect(within(field()).getByRole("button", { name: "移除形象" })).toBeTruthy();
  });

  it("after an operator's takedown: its line under 形象 (also over a new picture, which stays private)", async () => {
    const app = await openEdit(agent(LOOK(5, { state: "none", held: true })));
    expect(field().textContent).toContain("管理员隐藏了这张形象。新上传的形象要等管理员看过才会给别人看。");
    expect(queryBox()).toBeNull();
    await app.change(agent(LOOK(6, { state: "private", held: true, job: "queued" })));
    expect(field().textContent).toContain("管理员隐藏了这张形象。");
    expect(queryBox()).toBeTruthy();
  });
});

describe("the description box (「小助手长什么样」)", () => {
  it("being written: read-only, its placeholder; it fills in by itself and can then be changed", async () => {
    const app = await openEdit(agent(LOOK(2, { job: "running" })));
    expect(box().readOnly).toBe(true);
    expect(box().placeholder).toBe("正在看图写描述…");
    expect(inMain().queryByRole("button", { name: "看图重写" })).toBeNull();
    expect(box().closest(".field").textContent).toContain(BOX_HINT);
    await app.change(agent(LOOK(2, { description: "二次元半身像，黑色短发。", source: "writer" })));
    expect(box().readOnly).toBe(false);
    expect(box().value).toBe("二次元半身像，黑色短发。");
    expect(inMain().getByRole("button", { name: "看图重写" })).toBeTruthy();
  });

  it("saved with the form's 保存, with the revision it is about; only what changed is sent", async () => {
    const patchAgent = vi.fn(async (_id, patch) => agent(LOOK(2, { description: patch.lookDescription ?? "旧", source: "owner" })));
    await openEdit(agent(LOOK(2, { description: "旧", source: "writer" })), { patchAgent });
    typeBox("  黑色短发，红色围巾。 ");
    await save();
    expect(patchAgent).toHaveBeenCalledWith(AG1, { lookDescription: "黑色短发，红色围巾。", lookRevision: 2 });
  });

  it("nothing typed in it: 保存 sends nothing of it", async () => {
    const patchAgent = vi.fn(async (_id, patch) => ({ ...agent(LOOK(2, { description: "旧", source: "writer" })), ...patch }));
    await openEdit(agent(LOOK(2, { description: "旧", source: "writer" })), { patchAgent });
    fireEvent.change(inMain().getByLabelText("简介"), { target: { value: "新简介" } });
    await save();
    expect(patchAgent.mock.calls[0][1]).toEqual({ intro: "新简介" });
  });

  it("no cap but the persona's far limit: 20000 characters go, 20001 are refused in the box's own sentence", async () => {
    // (The field in error takes the focus at the next frame.)
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => setTimeout(() => callback(0), 0));
    const patchAgent = vi.fn(async () => agent(LOOK(2, { description: "x", source: "owner" })));
    await openEdit(agent(LOOK(2, { description: "", job: "idle" })), { patchAgent });
    typeBox("长".repeat(20001));
    await save();
    expect(patchAgent).not.toHaveBeenCalled();
    expect(box().closest(".field").querySelector('[role="alert"]').textContent).toBe("描述不超过 20000 个字");
    expect(document.activeElement).toBe(box());
    typeBox("长".repeat(20000));
    await save();
    expect(patchAgent.mock.calls[0][1].lookDescription).toHaveLength(20000);
  });

  it("typed and left: it is there again, and says each time that the same picture's description was written elsewhere since", async () => {
    const app = await openEdit(agent(LOOK(2, { description: "旧", source: "writer" })));
    const leave = async () => {
      await click(inMain().getByRole("button", { name: /返回/ }));
      await act(async () => void (await vi.advanceTimersByTimeAsync(50)));
    };
    const edit = () => click(inMain().getByRole("button", { name: /编辑/ }));
    typeBox("我写的描述");
    await leave();
    await app.change(agent(LOOK(2, { description: "别处写的", source: "owner" })));
    for (let time = 0; time < 2; time++) {
      await edit();
      expect(box().value).toBe("我写的描述");
      expect(mainText()).toContain("这个 Agent 的配置刚刚在别处有改动，保存会用你这里的内容覆盖你改过的几项。");
      await leave();
    }
  });

  it("409 look_changed (the picture changed meanwhile): nothing saved, the form stays, its line, and the box shows the new picture's", async () => {
    let first = true;
    const patchAgent = vi.fn(async (_id, patch) => {
      if (first) {
        first = false;
        throw apiError(409, "look_changed");
      }
      return { ...agent(LOOK(3, { job: "running" })), ...patch };
    });
    const app = await openEdit(agent(LOOK(2, { description: "旧", source: "writer" })), { patchAgent });
    app.transport.handlers.agent = () => agent(LOOK(3, { job: "running" }));
    fireEvent.change(inMain().getByLabelText("简介"), { target: { value: "新简介" } });
    typeBox("我写的描述");
    await save();
    expect(patchAgent.mock.calls[0][1]).toEqual({ intro: "新简介", lookDescription: "我写的描述", lookRevision: 2 });
    expect(box().closest(".field").textContent).toContain(LOOK_TEXT.changed);
    expect(box().readOnly).toBe(true);
    expect(mainText()).not.toContain("填写的内容有误");
    expect(toastText()).toBeNull();
    await save();
    expect(patchAgent.mock.calls[1][1]).toEqual({ intro: "新简介" });
  });

  it("a picture changed elsewhere while I typed: the box shows the new one's, and says mine was not saved", async () => {
    const app = await openEdit(agent(LOOK(2, { description: "旧", source: "writer" })));
    typeBox("我写的描述");
    await app.change(agent(LOOK(3, { job: "queued" })));
    expect(box().closest(".field").textContent).toContain(LOOK_TEXT.changed);
    expect(box().value).toBe("");
    expect(box().readOnly).toBe(true);
  });

  it("a picture taken away elsewhere while I typed: the box goes with it, and the 形象 field says what I typed was not saved (LOOK-23)", async () => {
    const putAgentLook = vi.fn(async () => ({ look: LOOK(3, { job: "queued" }) }));
    const app = await openEdit(agent(LOOK(2, { description: "旧", source: "writer" })), { putAgentLook });
    typeBox("我写的描述");
    await app.change(agent(null));
    expect(queryBox()).toBeNull();
    expect(field().textContent).toContain(LOOK_TEXT.removedElsewhere);
    expect(within(field()).getByRole("status").textContent).toBe(LOOK_TEXT.removedElsewhere);
    // A new picture here: the line goes, and the box is the new one's.
    await pickLook();
    expect(field().textContent).not.toContain(LOOK_TEXT.removedElsewhere);
    expect(box().value).toBe("");
  });

  it("a picture taken away elsewhere when I had typed nothing: nothing to say", async () => {
    expect(LOOK_TEXT.removedElsewhere).toBeTruthy();
    const app = await openEdit(agent(LOOK(2, { description: "旧", source: "writer" })));
    await app.change(agent(null));
    expect(queryBox()).toBeNull();
    expect(field().textContent).not.toContain(LOOK_TEXT.removedElsewhere);
  });

  it("a picture I changed here myself says nothing of what I typed (the box is the new one's)", async () => {
    const putAgentLook = vi.fn(async () => ({ look: LOOK(3, { job: "queued" }) }));
    await openEdit(agent(LOOK(2, { description: "旧", source: "writer" })), { putAgentLook });
    typeBox("我写的描述");
    await pickLook();
    expect(box().closest(".field").textContent).not.toContain(LOOK_TEXT.changed);
    expect(box().placeholder).toBe("正在看图写描述…");
  });

  it.each([
    ["failed", {}, LOOK_TEXT.failed, true],
    ["no_budget", {}, LOOK_TEXT.noBudget, true],
    ["no_model", { writer: false }, LOOK_TEXT.noModel, false],
  ])("a job that ended %s: the box is empty and writable, its line says so; 看图重写 offered: %s", async (job, fields, line, offered) => {
    await openEdit(agent(LOOK(2, { job, ...fields })));
    expect(box().readOnly).toBe(false);
    expect(box().value).toBe("");
    expect(box().closest(".field").textContent).toContain(line);
    expect(Boolean(inMain().queryByRole("button", { name: "看图重写" }))).toBe(offered);
    // Once something is written, the invitation goes.
    typeBox("自己写的");
    expect(box().closest(".field").textContent).not.toContain(line);
  });

  // Review finding 19 (2026-12-07): `job` is history — `no_model` says there was no vision model when that picture came. Whether 看图重写
  // is offered (and the no-model line said) is what the service can do now (`writer`).
  it("a picture that came while there was no vision model, and there is one now: 看图重写 offered, no no-model line; no vision model now: hidden, its line, whatever the job", async () => {
    const app = await openEdit(agent(LOOK(2, { job: "no_model", writer: true })));
    expect(inMain().getByRole("button", { name: "看图重写" })).toBeTruthy();
    expect(box().closest(".field").textContent).not.toContain(LOOK_TEXT.noModel);
    await app.change(agent(LOOK(2, { job: "idle", writer: false })));
    expect(inMain().queryByRole("button", { name: "看图重写" })).toBeNull();
    expect(box().closest(".field").textContent).toContain(LOOK_TEXT.noModel);
  });

  it("看图重写 only fills the box (nothing is saved): its line, and 撤销 puts back what was there", async () => {
    const draftAgentLook = vi.fn(async () => ({ description: "重写的：银色长发。" }));
    const patchAgent = vi.fn();
    await openEdit(agent(LOOK(2, { description: "旧的描述", source: "writer" })), { draftAgentLook, patchAgent });
    typeBox("我改了一点");
    await click(inMain().getByRole("button", { name: "看图重写" }));
    expect(draftAgentLook).toHaveBeenCalledWith(AG1);
    expect(box().value).toBe("重写的：银色长发。");
    expect(box().closest(".field").textContent).toContain("已填入新的描述，保存后才会生效。");
    expect(patchAgent).not.toHaveBeenCalled();
    await click(within(box().closest(".field")).getByRole("button", { name: "撤销" }));
    expect(box().value).toBe("我改了一点");
    expect(box().closest(".field").textContent).not.toContain("已填入新的描述");
  });

  it("看图重写 then 保存 saves the new text with its revision", async () => {
    const draftAgentLook = vi.fn(async () => ({ description: "重写的" }));
    const patchAgent = vi.fn(async (_id, patch) => agent(LOOK(2, { description: patch.lookDescription, source: "owner" })));
    await openEdit(agent(LOOK(2, { description: "旧的", source: "writer" })), { draftAgentLook, patchAgent });
    await click(inMain().getByRole("button", { name: "看图重写" }));
    await save();
    expect(patchAgent).toHaveBeenCalledWith(AG1, { lookDescription: "重写的", lookRevision: 2 });
  });

  it.each([
    ["no_model", apiError(409, "look_draft_unavailable", "no_model"), LOOK_TEXT.noModel, false],
    ["no_budget", apiError(409, "look_draft_unavailable", "no_budget"), LOOK_TEXT.noBudget, true],
    ["a failed draft", apiError(502, "look_draft_failed"), LOOK_TEXT.failed, true],
  ])("看图重写 refused (%s): its line; the box keeps its text; the button stays only where it can help", async (_, error, line, offered) => {
    const draftAgentLook = vi.fn(async () => {
      throw error;
    });
    await openEdit(agent(LOOK(2, { description: "旧的", source: "writer" })), { draftAgentLook });
    await click(inMain().getByRole("button", { name: "看图重写" }));
    expect(box().closest(".field").textContent).toContain(line);
    expect(box().value).toBe("旧的");
    expect(Boolean(inMain().queryByRole("button", { name: "看图重写" }))).toBe(offered);
    expect(toastText()).toBeNull();
  });
});

describe("the 资料 tab", () => {
  it("without a look: exactly as before (no picture, no button)", async () => {
    await openOwner(agent());
    expect(cardSrcs()).toEqual([]);
    expect(inMain().queryByRole("button", { name: "查看小助手的形象" })).toBeNull();
    expect(document.querySelector(".main-col .look-beside")).toBeNull();
  });

  it("with a look: the card-size picture beside the intro; it opens the large one, with no 举报 for its owner; Esc closes it", async () => {
    await openOwner(agent(LOOK(7, { description: "黑发", source: "writer" }), { intro: "旅行规划" }));
    const opener = inMain().getByRole("button", { name: "查看小助手的形象" });
    expect(opener.querySelector("img").getAttribute("src")).toBe(`/api/agents/${AG1}/look/card?rev=7`);
    expect(opener.closest(".look-beside").querySelector(".lead").textContent).toBe("旅行规划");
    await click(opener);
    const viewer = dialog();
    expect(viewer.querySelector(".viewer-img").getAttribute("src")).toBe(`/api/agents/${AG1}/look/full?rev=7`);
    expect(within(viewer).getByText("小助手的形象")).toBeTruthy();
    expect(within(viewer).queryByRole("button", { name: "举报这张形象" })).toBeNull();
    expect(within(viewer).queryByRole("link", { name: /下载/ })).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    await flush();
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("a takedown with no picture shows no picture", async () => {
    await openOwner(agent(LOOK(5, { state: "none", held: true })));
    expect(cardSrcs()).toEqual([]);
  });
});
