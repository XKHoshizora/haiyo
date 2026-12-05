// @vitest-environment jsdom
// The avatar editor inside our iOS shell that offers `photo.pick` (src/shell/bridge.js `pickPhoto`): the shell's own photo picker instead of the
// file input — and, outside such a shell, the file input exactly as before.
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { StoreProvider, emptyState } from "../src/data/store.jsx";
import * as bridge from "../src/shell/bridge.js";
import { AvatarEditor, PICK_AGAIN, PICK_GRACE_MS } from "../src/pages/AvatarEditor.jsx";
import { ToastRegion } from "../src/ui/Toast.jsx";
import { decodeAvatar, fake, resetFake } from "./avatar-fake.js";
import { fakeFile } from "./fixtures.js";
import { HELLO, PICK_HELLO, installShell, jpegBase64 } from "./shell-fake.js";

let inputClick;
/** Whether the editor is drawn (false: the layout stopped drawing the page it is on). */
let drawn;
beforeEach(() => {
  resetFake();
  drawn = true;
  vi.spyOn(Element.prototype, "getClientRects").mockImplementation(function rects() {
    return !drawn && this.closest(".avatar-editor") ? [] : [{ top: 0 }];
  });
  inputClick = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
  URL.createObjectURL = vi.fn(() => "blob:preview");
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
  cleanup();
  bridge.stopShell();
  delete window.webkit;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const settle = () => act(async () => {
  for (let i = 0; i < 10; i += 1) await new Promise((done) => setTimeout(done, 0));
});
const PHOTO = () => ({ name: "IMG_0007.JPG", type: "image/jpeg", data: jpegBase64(2000).data });

/** The editor as a page shows it: storing at once (`upload`, 更换头像), or holding the crop for later (`onPick`, 选择头像). */
function mount({ holding = false } = {}) {
  const upload = vi.fn(async () => ({ ok: true }));
  const onPick = vi.fn();
  render(
    <StoreProvider initialState={emptyState()}>
      {holding ? <AvatarEditor id={null} onPick={onPick} /> : <AvatarEditor upload={upload} />}
      <input aria-label="昵称" />
      <ToastRegion />
    </StoreProvider>,
  );
  return { upload, onPick, opener: screen.getByRole("button", { name: holding ? "选择头像" : "更换头像" }) };
}
const line = () => document.querySelector(".avatar-editor p");
const dialog = () => document.querySelector('[role="dialog"]');
const press = async (button) => {
  fireEvent.click(button);
  await settle();
};
async function inShell(photo, hello = PICK_HELLO) {
  const shell = installShell({ hello, photo });
  await bridge.startShell();
  return shell;
}

describe("outside a shell that offers photo.pick: the file input, as before", () => {
  it("in a browser the press clicks the file input and asks nothing of a shell", async () => {
    const { opener } = mount();
    await press(opener);
    expect(inputClick).toHaveBeenCalledTimes(1);
    expect(window.webkit).toBeUndefined();
    expect(line().textContent).not.toBe(PICK_AGAIN);
  });

  it.each([
    ["an older shell (no `calls`)", HELLO],
    ["a shell whose `calls` lack photo.pick", { ...HELLO, calls: ["badge.set"] }],
  ])("in %s the press clicks the file input and photo.pick is never asked", async (_, hello) => {
    const shell = await inShell(PHOTO(), hello);
    const { opener } = mount({ holding: true });
    await press(opener);
    await press(opener);
    expect(inputClick).toHaveBeenCalledTimes(2);
    expect(shell.named("photo.pick")).toEqual([]);
  });

  it("a file chosen from the input still opens the dialog", async () => {
    mount();
    fireEvent.change(screen.getByLabelText("选择头像图片"), { target: { files: [fakeFile("me.png", 100, "image/png")] } });
    await settle();
    expect(within(dialog()).getByText("调整头像")).toBeTruthy();
  });
});

describe("inside a shell that offers photo.pick", () => {
  it("the press asks the shell (maxPixel 1024), not the file input; the photo goes into the dialog, and 保存 uploads the crop", async () => {
    const shell = await inShell(PHOTO());
    const { opener, upload } = mount();
    await press(opener);
    expect(inputClick).not.toHaveBeenCalled();
    expect(shell.named("photo.pick")).toEqual([{ name: "photo.pick", args: { maxPixel: 1024 } }]);
    expect(within(dialog()).getByText("调整头像")).toBeTruthy();
    const decoded = decodeAvatar.mock.calls[0][0];
    expect(decoded).toBeInstanceOf(File);
    expect(decoded.name).toBe("IMG_0007.JPG");
    expect(decoded.type).toBe("image/jpeg");
    await press(within(dialog()).getByRole("button", { name: "保存" }));
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload.mock.calls[0][0].name).toBe("avatar.webp");
    expect(dialog()).toBeNull();
  });

  it("a form that holds the crop: 选择头像 → the photo → 确定 holds it, as with a file from the input", async () => {
    await inShell(PHOTO());
    const { opener, onPick } = mount({ holding: true });
    await press(opener);
    await press(within(dialog()).getByRole("button", { name: "确定" }));
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "换一张" })).toBe(opener);
  });

  it("the photo goes through the same checks as a chosen file (a reply larger than 20 MB is refused before decoding)", async () => {
    await inShell(PHOTO());
    const { opener } = mount();
    const real = File;
    // (A 20 MB JPEG in base64 is slow to build in a test: the File the bridge makes says it is larger.)
    vi.stubGlobal("File", class extends real {
      get size() {
        return 21 * 1024 * 1024;
      }
    });
    await press(opener);
    vi.unstubAllGlobals();
    expect(dialog()).toBeNull();
    expect(decodeAvatar).not.toHaveBeenCalled();
    expect(line().textContent).toBe("图片不能超过 20 MB。");
  });

  it("a cancel changes nothing: no dialog, no file input, no message; the focus is back on the button", async () => {
    await inShell({ cancelled: true });
    const { opener } = mount();
    const before = line().textContent;
    screen.getByLabelText("选择头像图片").focus();
    await press(opener);
    expect(dialog()).toBeNull();
    expect(inputClick).not.toHaveBeenCalled();
    expect(line().textContent).toBe(before);
    expect(document.activeElement).toBe(opener);
  });

  it.each([
    ["busy", { error: "busy" }],
    ["unreadable", { error: "unreadable" }],
    ["a reply of the wrong shape", { name: "a.jpg", type: "image/png", data: jpegBase64().data }],
    ["base64 that does not decode", { name: "a.jpg", type: "image/jpeg", data: "!!!!" }],
    ["a refusal (forbidden)", () => Promise.reject(new Error("forbidden"))],
    ["a refusal (malformed)", () => Promise.reject(new Error("malformed"))],
  ])("%s: the line says to press again (no file input opened late), and the next press opens the file input", async (_, photo) => {
    const shell = await inShell(photo);
    const { opener } = mount();
    await press(opener);
    expect(inputClick).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
    expect(line().textContent).toBe(PICK_AGAIN);
    expect(line().className).toBe("field-msg");
    // Read out (the line is no alert of its own): through the toast's live region, as a refused file is.
    expect(screen.getByRole("status").textContent).toBe(PICK_AGAIN);
    expect(document.activeElement).toBe(opener);
    await press(opener);
    expect(inputClick).toHaveBeenCalledTimes(1);
    expect(shell.named("photo.pick")).toHaveLength(1);
    expect(line().textContent).not.toBe(PICK_AGAIN);
    expect(line().className).toBe("field-hint");
    // Only that press: the one after asks the shell again.
    shell.replies["photo.pick"] = PHOTO();
    await press(opener);
    expect(shell.named("photo.pick")).toHaveLength(2);
    expect(inputClick).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeTruthy();
  });

  it("a timeout of the bridge falls back the same way", async () => {
    vi.useFakeTimers();
    await inShell(() => new Promise(() => {}));
    const { opener } = mount();
    fireEvent.click(opener);
    await act(() => vi.advanceTimersByTimeAsync(bridge.TIMEOUT_MS["photo.pick"] + 1));
    expect(line().textContent).toBe(PICK_AGAIN);
    fireEvent.click(opener);
    expect(inputClick).toHaveBeenCalledTimes(1);
  });

  it("a second press while the picker is open does nothing", async () => {
    let answer;
    const shell = await inShell(() => new Promise((done) => (answer = done)));
    const { opener } = mount();
    fireEvent.click(opener);
    await settle();
    fireEvent.click(opener);
    fireEvent.click(opener);
    await settle();
    expect(shell.named("photo.pick")).toHaveLength(1);
    expect(inputClick).not.toHaveBeenCalled();
    answer(PHOTO());
    await settle();
    expect(dialog()).toBeTruthy();
    expect(decodeAvatar).toHaveBeenCalledTimes(1);
  });

  it(`a shell that does not answer: presses within ${PICK_GRACE_MS} ms do nothing; a press after that opens the file input, and the late answer is dropped`, async () => {
    vi.useFakeTimers();
    let answer;
    const shell = await inShell(() => new Promise((done) => (answer = done)));
    const { opener } = mount();
    fireEvent.click(opener);
    await act(() => vi.advanceTimersByTimeAsync(PICK_GRACE_MS - 1));
    fireEvent.click(opener);
    expect(inputClick).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1));
    fireEvent.click(opener);
    expect(inputClick).toHaveBeenCalledTimes(1);
    expect(shell.named("photo.pick")).toHaveLength(1);
    answer(PHOTO());
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(dialog()).toBeNull();
    expect(decodeAvatar).not.toHaveBeenCalled();
    expect(line().textContent).not.toBe(PICK_AGAIN);
  });

  it("a photo chosen after the grace, before any retry, is still taken", async () => {
    vi.useFakeTimers();
    let answer;
    await inShell(() => new Promise((done) => (answer = done)));
    const { opener } = mount();
    fireEvent.click(opener);
    await act(() => vi.advanceTimersByTimeAsync(PICK_GRACE_MS * 20));
    answer(PHOTO());
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(inputClick).not.toHaveBeenCalled();
    expect(dialog()).toBeTruthy();
  });

  it("a photo that comes once the editor is no longer drawn (the page beside the list gone in one column) is dropped: no dialog over another page", async () => {
    let answer;
    await inShell(() => new Promise((done) => (answer = done)));
    const { opener } = mount();
    fireEvent.click(opener);
    await settle();
    drawn = false;
    screen.getByLabelText("昵称").focus();
    answer(PHOTO());
    await settle();
    expect(dialog()).toBeNull();
    expect(decodeAvatar).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByLabelText("昵称"));
  });

  it.each([
    ["a cancel", { cancelled: true }],
    ["a failure", { error: "busy" }],
  ])("%s that answers after the person moved on to another field leaves the focus there", async (what, reply) => {
    let answer;
    await inShell(() => new Promise((done) => (answer = done)));
    const { opener } = mount();
    opener.focus();
    fireEvent.click(opener);
    await settle();
    const nickname = screen.getByLabelText("昵称");
    nickname.focus();
    answer(reply);
    await settle();
    expect(document.activeElement).toBe(nickname);
    if (what === "a failure") expect(line().textContent).toBe(PICK_AGAIN);
  });

  it("a cancel when the focus was lost meanwhile (on the body) puts it back on the button", async () => {
    let answer;
    await inShell(() => new Promise((done) => (answer = done)));
    const { opener } = mount();
    opener.focus();
    fireEvent.click(opener);
    await settle();
    opener.blur();
    expect(document.activeElement).toBe(document.body);
    answer({ cancelled: true });
    await settle();
    expect(document.activeElement).toBe(opener);
  });

  it("a photo of the shell that cannot be read (the dialog says so): the next press opens the file input, not the same picker", async () => {
    const shell = await inShell(PHOTO());
    const { opener } = mount();
    fake.fail = "这张图片无法读取，请换一张。";
    await press(opener);
    expect(within(dialog()).getByRole("alert").textContent).toBe("这张图片无法读取，请换一张。");
    await press(within(dialog()).getByRole("button", { name: "知道了" }));
    expect(dialog()).toBeNull();
    await press(opener);
    expect(inputClick).toHaveBeenCalledTimes(1);
    expect(shell.named("photo.pick")).toHaveLength(1);
  });

  it("an answer that comes after the editor is gone is dropped quietly", async () => {
    let answer;
    await inShell(() => new Promise((done) => (answer = done)));
    const { opener } = mount();
    fireEvent.click(opener);
    await settle();
    cleanup();
    answer(PHOTO());
    await settle();
    expect(dialog()).toBeNull();
    expect(decodeAvatar).not.toHaveBeenCalled();
  });

  it("a hello that answers late (after its request timed out) turns the shell's picker on from then", async () => {
    vi.useFakeTimers();
    let hello;
    const shell = installShell({ hello: () => new Promise((done) => (hello = done)), photo: { cancelled: true } });
    bridge.startShell();
    await vi.advanceTimersByTimeAsync(bridge.TIMEOUT_MS.hello);
    const { opener } = mount();
    fireEvent.click(opener);
    expect(inputClick).toHaveBeenCalledTimes(1);
    hello(PICK_HELLO);
    await act(() => vi.advanceTimersByTimeAsync(0));
    fireEvent.click(opener);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(inputClick).toHaveBeenCalledTimes(1);
    expect(shell.named("photo.pick")).toHaveLength(1);
  });
});
