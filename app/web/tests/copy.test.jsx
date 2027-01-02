// @vitest-environment jsdom
// What is copied out of a chat in one press: 复制 under an Agent's answer, and 复制图片 in a picture's menu.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { A1, AG1, AG2, ANN, BO, G1, ME_ID, MODELS, PRINCIPALS, agentConv, agentOf, agentPrincipal, group, syncOf, wire } from "./fixtures.js";
import { click, flush, installBrowser, openApp, toastText } from "./harness.jsx";
import { album, storedPdf, storedPng } from "./albums.js";
import { rulesFor, stylesheet } from "./css-rules.js";
import { copyPicture } from "../src/ui/copyPicture.js";

beforeEach(installBrowser);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete navigator.clipboard;
});

const people = [...PRINCIPALS, agentPrincipal()];
async function openGroupChat(messages) {
  const lastSeq = messages.at(-1).seq;
  await openApp({ sync: () => syncOf([group(G1, { lastSeq, readSeq: lastSeq })], messages, people) });
  await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
}
const li = (seq) => document.querySelector(`ol.messages li[data-msg="m${seq}"]`);
const drawn = (selector, condition) => Object.assign({}, ...rulesFor(stylesheet(), selector, condition).map((rule) => rule.decl));
const clipboard = (value) => Object.defineProperty(navigator, "clipboard", { configurable: true, value });

describe("复制 under an Agent's answer", () => {
  const under = (seq) => within(li(seq)).queryByRole("button", { name: "复制整条消息" });
  const SOL = { model: { source: "site", id: "gpt-6-sol", label: "GPT-6 Sol" }, reasoning: "medium", points: "6.9" };

  /** Opens the chat `conv` with AG1, mine or a friend's, called `name` in the list. */
  async function openWith(conv, messages, { mine = true, name = "小助手" } = {}) {
    const everyone = [...PRINCIPALS, { ...agentPrincipal(), ownerId: mine ? ME_ID : BO }, { ...agentPrincipal(AG2, "other", "小帮手"), ownerId: BO }];
    await openApp({
      sync: () => ({ ...syncOf([{ ...conv, lastSeq: messages.length, readSeq: messages.length }], messages, everyone), social: { enabled: true } }),
      handlers: { agents: () => ({ agents: mine ? [agentOf()] : [] }), models: () => MODELS },
    });
    await click(screen.getByText(name, { selector: ".list-col .row-name" }));
  }
  /** A chat of the social kind with these who speak and those who watch. */
  const social = (type, speakers, watchers, more) => {
    const members = [...speakers.map((id) => ({ id, role: "speaker", isCreator: false })), ...watchers.map((id) => ({ id, role: "observer", isCreator: false }))];
    return { ...agentConv(A1, AG1), type, agentId: undefined, title: more.kind === "group" ? "两个 Agent" : null, myRole: speakers.includes(ME_ID) ? "speaker" : "observer", members, social: more };
  };

  it("copies the answer as its menu does, and says so; my message, and an answer without words, have none", async () => {
    const answer = "好，**周六**见";
    await openWith(agentConv(), [
      wire(A1, 1, ME_ID, "几点？"),
      wire(A1, 2, AG1, answer, { via: SOL }),
      wire(A1, 3, AG1, "说不好"),
      album(A1, 4, AG1, [storedPng(1), storedPdf(2)], "两个都要"),
      album(A1, 5, AG1, [storedPng(3), storedPdf(4)]),
      wire(A1, 6, AG1, "", { removed: true }),
    ]);
    expect([1, 2, 3, 4, 5, 6].map((seq) => under(seq)?.textContent.trim() ?? null)).toEqual([null, "复制", "复制", "复制", null, null]);
    const writeText = vi.fn(async () => {});
    clipboard({ writeText });
    await click(under(2));
    expect([writeText.mock.lastCall, toastText()]).toEqual([[answer], "已复制"]);
    await click(under(4));
    expect(writeText).toHaveBeenLastCalledWith("两个都要");
    writeText.mockRejectedValueOnce(new Error("denied"));
    await click(under(2));
    expect(toastText()).toBe("没能复制，请再试一次");
  });

  it("ends the line that says which model answered; an answer without such a line has it in its foot", async () => {
    await openWith(agentConv(), [wire(A1, 1, AG1, "好的", { via: SOL }), wire(A1, 2, AG1, "嗯")]);
    const line = under(1).parentElement;
    expect([line.textContent, line.lastElementChild === under(1), li(1).querySelector(".msg-foot").contains(under(1))]).toEqual(["GPT-6 Sol · 思考：中 复制", true, false]);
    expect(li(2).querySelector(".msg-foot").contains(under(2))).toBe(true);
  });

  it("a friend's Agent I talk to has it too; among several, or where I only watch, the message's menu alone", async () => {
    const said = [wire(A1, 1, AG1, "好的")];
    const agents = [{ id: AG1, ownerId: BO }];
    await openWith(social("agent_social", [ME_ID, AG1], [BO], { participants: [ME_ID, AG1], agents }), said, { mine: false });
    expect(under(1)?.closest(".msg-foot")).toBeTruthy();
    cleanup();
    const both = [{ id: AG1, ownerId: ME_ID }, { id: AG2, ownerId: BO }];
    await openWith(group(A1, { title: "周末小组", members: [ME_ID, ANN, AG1].map((id) => ({ id, role: "speaker", isCreator: id === ME_ID })) }), [wire(A1, 1, AG1, "好的", { via: SOL })], { name: "周末小组" });
    expect([under(1), li(1).querySelector(".msg-via").textContent]).toEqual([null, "GPT-6 Sol · 思考：中"]);
    fireEvent.contextMenu(li(1).querySelector(".bubble"), { clientX: 50, clientY: 50 });
    expect(screen.getByRole("menuitem", { name: "复制" })).toBeTruthy();
    cleanup();
    await openWith(social("agent_social", [AG1, AG2], [ME_ID, BO], { kind: "group", participants: [AG1, AG2], agents: both }), said, { name: "两个 Agent" });
    expect(li(1).querySelector(".bubble").textContent).toBe("好的");
    expect(under(1)).toBeNull();
  });

  it("is drawn without a hover, on a touch screen too, no taller than the line it stands in; a long name of a model gives way to it", () => {
    const plain = drawn(".msg-copy", null);
    expect([plain.opacity, plain["min-height"], plain.flex, drawn(".msg-foot", null)["min-height"]]).toEqual([undefined, "18px", "none", "18px"]);
    expect([drawn(".msg-via-row > .msg-via", null)["min-width"], drawn(".msg-via-name", null)["text-overflow"]]).toEqual(["0", "ellipsis"]);
    // (A selection swept over two messages takes their words, not this one's.)
    expect(plain["user-select"]).toBe("none");
    const touch = "(pointer: coarse), (max-width: 480px)";
    const [up, , down] = drawn(".msg-copy::after", touch).inset.match(/-?\d+/g).map(Number);
    expect(18 - up - down).toBe(44);
    // 用量 under it, as tall as a finger itself, begins where its reach ends (e2e/touch-targets measures the folded line over it).
    const apart = parseInt(drawn(".msg-main", null).gap, 10) + parseInt(drawn(".msg-via-row + .msg-picture-note:has(> .text-link)", touch)["margin-top"], 10);
    expect(apart).toBeGreaterThanOrEqual(-down);
  });
});

describe("复制图片 in a picture's menu", () => {
  const labels = (seq) => {
    fireEvent.contextMenu(li(seq).querySelector(".attachment-image, .album-cell, .file-card, .doc-preview"), { clientX: 50, clientY: 50 });
    const said = [...document.querySelectorAll(".bubble-menu button")].map((b) => b.textContent);
    fireEvent.pointerDown(document.body);
    return said;
  };
  const press = (seq) => {
    fireEvent.contextMenu(li(seq).querySelector(".attachment-image"), { clientX: 50, clientY: 50 });
    fireEvent.click(screen.getByRole("menuitem", { name: "复制图片" }));
  };
  const messages = [
    wire(G1, 1, ANN, "", { kind: "file", attachment: storedPng(1) }),
    wire(G1, 2, AG1, "画好了", { attachment: storedPng(2) }),
    album(G1, 3, ANN, [storedPng(3), storedPng(4)]),
    wire(G1, 4, ANN, "", { kind: "file", attachment: storedPdf(5) }),
  ];

  /** A browser that can: what each press handed the clipboard, and the pictures as `size` says they are. */
  function browser({ size = [600, 400], supports = () => true } = {}) {
    const write = vi.fn(async ([item]) => void (await item.parts["image/png"]));
    clipboard({ write });
    vi.stubGlobal("ClipboardItem", class { constructor(parts) { this.parts = parts; } static supports = supports; });
    const decoded = [];
    vi.stubGlobal("Image", class { naturalWidth = size[0]; naturalHeight = size[1]; async decode() { decoded.push(this.src); } });
    const drawnTo = [];
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function () {
      return { drawImage: (...at) => drawnTo.push([this.width, this.height, ...at.slice(1)]) };
    });
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done, type) => done(new Blob(["x"], { type })));
    return { write, decoded, drawnTo };
  }

  it("puts one picture, or the one an Agent drew, on the clipboard as a PNG, asked for inside the press; not for several, nor another file", async () => {
    const { write, decoded, drawnTo } = browser();
    await openGroupChat(messages);
    expect([1, 2, 3, 4].map((seq) => labels(seq).filter((label) => /复制|保存/.test(label)))).toEqual([["复制图片", "保存图片"], ["复制", "复制图片", "保存图片"], [], []]);
    for (const seq of [1, 2]) {
      press(seq);
      // Asked already, before the picture was made: Safari takes it no other way.
      expect(write).toHaveBeenCalledTimes(seq);
      expect(decoded).toHaveLength(seq);
      await flush();
      expect(toastText()).toBe("已复制");
      expect((await write.mock.lastCall[0][0].parts["image/png"]).type).toBe("image/png");
      expect(decoded.at(-1)).toBe(li(seq).querySelector(".attachment-image img").getAttribute("src"));
    }
    expect(drawnTo).toEqual([[600, 400, 0, 0, 600, 400], [600, 400, 0, 0, 600, 400]]);
    write.mockRejectedValueOnce(new Error("denied"));
    press(1);
    await flush();
    expect(toastText()).toBe("没能复制，请再试一次");
  });

  it("of a very large picture a smaller copy, its shape kept: a phone draws no canvas that big", async () => {
    const { drawnTo } = browser({ size: [12000, 6000] });
    await openGroupChat(messages);
    press(1);
    await flush();
    const [[width, height]] = drawnTo;
    expect([width * height <= 16_000_000, Math.abs(width / height - 2) < 0.01, width > 5000]).toEqual([true, true, true]);
    expect(toastText()).toBe("已复制");
  });

  it("refused at once, of a picture that could not be drawn either: it says no, and nothing goes wrong unheard", async () => {
    vi.useRealTimers();
    const unheard = vi.fn();
    process.on("unhandledRejection", unheard);
    try {
      browser().write.mockRejectedValueOnce(new Error("denied"));
      vi.stubGlobal("Image", class { decode = async () => Promise.reject(new Error("broken")); });
      expect(await copyPicture("/a.png")).toBe(false);
      await new Promise((done) => setTimeout(done, 20));
      expect(unheard).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unheard);
    }
  });

  it("is not there where the browser cannot", async () => {
    browser({ supports: (type) => type !== "image/png" });
    await openGroupChat(messages);
    expect(labels(1)).not.toContain("复制图片");
    vi.unstubAllGlobals();
    expect(labels(1)).toEqual(["回复", "转发", "多选", "保存图片", "举报"]);
  });
});
