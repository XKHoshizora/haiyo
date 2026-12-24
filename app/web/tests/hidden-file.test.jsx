// @vitest-environment jsdom
// A file an operator took out of a message that stays (the service's `message.hide {files}`): the message keeps its words and its other
// files, 已被管理员移除 stands where the file was, whether the page was open, away or reads the message for the first time.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import * as M from "../src/data/model.js";
import { toView } from "../src/data/viewmodel.js";
import { messageActions, quoteWords } from "../src/pages/messageActions.js";
import { viewerImages } from "../src/ui/ImageViewer.jsx";
import { A1, AG1, ANN, G1, ME_ID, PRINCIPALS, agentConv, agentOf, agentPrincipal, emptySocial, group, syncOf, wire } from "./fixtures.js";
import { flush, installBrowser, openApp, push } from "./harness.jsx";
import { album, storedPdf, storedPng } from "./albums.js";

beforeEach(() => installBrowser());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const GONE = "已被管理员移除";
const NOW = new Date(2026, 11, 24, 12, 0).getTime();
const [ONE, TWO, THREE] = [storedPng(1), storedPng(2), storedPdf(3)];
/** What the service sends once `gone` (places, from 1) of `files` are out: those left, and `removedFiles`. */
const after = (seq, text, files, gone) => {
  const left = files.filter((_, i) => !gone.includes(i + 1));
  const removedFiles = gone.map((index) => ({ id: files[index - 1].id, index, inline: files[index - 1].inline }));
  if (left.length > 1) return { ...album(G1, seq, ANN, left, text), removedFiles };
  return wire(G1, seq, ANN, text, left.length === 1 ? { kind: "file", attachment: left[0], removedFiles } : { removedFiles });
};
const model = (messages, removed) =>
  M.applySocial(M.applySync(M.initial(), { ...syncOf([group(G1, { lastSeq: messages.length, readSeq: messages.length })], messages, PRINCIPALS), ...(removed ? { removed } : {}) }), emptySocial());
const shown = (state) => toView(state, { now: NOW }).convs[G1].messages;

describe("what is held loses the file and reads as the service sends it from then on", () => {
  const cases = [
    ["a picture of three", "周末", [ONE, TWO, THREE], [2]],
    ["the document of three", "周末", [ONE, TWO, THREE], [3]],
    ["one of two", "看", [ONE, TWO], [1]],
    ["both of two with words", "看", [ONE, TWO], [1, 2]],
    ["a picture with words", "看", [ONE], [1]],
  ];
  it.each(cases)("%s", (_, text, files, gone) => {
    const sent = files.length > 1 ? album(G1, 1, ANN, files, text) : wire(G1, 1, ANN, text, { kind: "file", attachment: files[0] });
    let held = model([sent, wire(G1, 2, ANN, "然后")]);
    for (const place of gone) held = M.applyRemoved(held, G1, 1, false, [files[place - 1].id]);
    expect(shown(held)).toEqual(shown(model([after(1, text, files, gone), wire(G1, 2, ANN, "然后")])));
    expect(shown(held)[0].removed).toBeUndefined();
  });

  it("a page that was away reads it in the sync, for a message older than the sync sends; an older copy that comes late does not bring the file back", () => {
    const sent = album(G1, 1, ANN, [ONE, TWO, THREE], "周末");
    const old = model([sent, wire(G1, 2, ANN, "然后")]);
    const back = M.applySync(old, { ...syncOf([group(G1, { lastSeq: 2, readSeq: 2 })], [wire(G1, 2, ANN, "然后")], PRINCIPALS), short: [G1], removed: [{ conversationId: G1, seq: 1, files: [TWO.id] }] });
    const ids = (state) => shown(state)[0].attachments.map((f) => f.id);
    expect(ids(back)).toEqual([ONE.id, THREE.id]);
    expect(ids(M.applyMessageUpdate(back, sent))).toEqual([ONE.id, THREE.id]);
  });

  it("a quote of the message no longer names the file", () => {
    const sent = wire(G1, 1, ANN, "看", { kind: "file", attachment: ONE });
    const quoting = wire(G1, 2, ME_ID, "回它", { replyTo: { seq: 1, visible: true, senderId: ANN, text: "看", kind: "file", attachmentName: ONE.name } });
    const view = toView(M.applyRemoved(model([sent, quoting]), G1, 1, false, [ONE.id]), { now: NOW });
    expect(quoteWords(view, view.convs[G1].messages[1].quote)).toBe("看");
  });

  it("the menu, the viewer and the chat's line know only the files left", () => {
    const view = toView(model([after(1, "周末", [ONE, TWO, THREE], [2])]), { now: NOW });
    const msg = view.convs[G1].messages[0];
    const labels = messageActions({ state: view, dispatch() {}, actions: {}, msg, conv: view.convs[G1], onReply() {} }).map((a) => a.label);
    expect(labels.filter((l) => l.startsWith("下载"))).toEqual([`下载 ${ONE.name}`, `下载 ${THREE.name}`]);
    expect(viewerImages([msg]).map((x) => x.id)).toEqual(["m1:1"]);
    // (Its place among the files as they were sent, so that what is open on one of them stays on it.)
    expect(msg.attachments.map((f) => f.index)).toEqual([1, 3]);
  });
});

describe("on the screen", () => {
  async function open(messages) {
    const app = await openApp({ sync: () => syncOf([group(G1, { lastSeq: messages.length, readSeq: messages.length })], messages, PRINCIPALS), api: {} });
    fireEvent.click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    await flush();
    return app;
  }
  const row = (seq) => document.querySelector(`li[data-msg='m${seq}']`);

  it("an open chat: the picture's cell says so in its place, the others and the words stay", async () => {
    const { transport } = await open([album(G1, 1, ANN, [ONE, TWO, THREE], "周末的照片")]);
    expect(row(1).querySelectorAll(".album-grid > *")).toHaveLength(2);
    await push(transport, { type: "removed", conversationId: G1, seq: 1, files: [TWO.id] });
    const cells = [...row(1).querySelectorAll(".album-grid > *")];
    expect(cells).toHaveLength(2);
    expect(cells[0].querySelector("img").getAttribute("src")).toContain(ONE.id);
    expect(cells[1].textContent).toBe(GONE);
    expect(row(1).innerHTML).not.toContain(TWO.id);
    expect(row(1).textContent).toContain("周末的照片");
    expect(within(row(1)).getByText(THREE.name)).toBeTruthy();
  });

  it("a file's card says so in its place; a picture sent with words leaves the words under it", async () => {
    await open([after(1, "周末", [ONE, TWO, THREE], [3]), after(2, "看这个", [ONE], [1])]);
    expect(row(1).querySelector(".album-files").textContent).toContain(GONE);
    expect(row(1).textContent).not.toContain(THREE.name);
    const [card, bubble] = [row(2).querySelector(".file-card"), row(2).querySelector(".bubble")];
    expect(card.textContent).toContain(GONE);
    expect(bubble.textContent).toBe("看这个");
    expect(card.compareDocumentPosition(bubble) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  /** My own chat with my Agent, whose one line is `text` with `extra`. */
  async function openOwn(text, extra) {
    const app = await openApp({
      sync: () => syncOf([agentConv(A1, AG1, { lastSeq: 1, readSeq: 1 })], [wire(A1, 1, AG1, text, extra)], [...PRINCIPALS, agentPrincipal()]),
      api: {},
      handlers: { agents: () => ({ agents: [agentOf(AG1)] }), agent: () => agentOf(AG1), run: () => ({ run: null }) },
    });
    fireEvent.click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
    await flush();
    return app;
  }

  it("the files an Agent wrote keep the order they were sent in, the one taken out among them", async () => {
    const [FOUR, FIVE] = [storedPdf(4), storedPdf(5)];
    // (Its picture comes first of all; the places count it.)
    const { transport } = await openOwn("做好了", { attachment: ONE, files: [THREE, FOUR, FIVE] });
    const cards = () => [...row(1).querySelectorAll(".album-files > li")].map((li) => (li.textContent.includes(GONE) ? GONE : [THREE, FOUR, FIVE].find((f) => li.textContent.includes(f.name)).name));
    expect(cards()).toEqual([THREE.name, FOUR.name, FIVE.name]);
    await push(transport, { type: "removed", conversationId: A1, seq: 1, files: [THREE.id] });
    expect(cards()).toEqual([GONE, FOUR.name, FIVE.name]);
    await push(transport, { type: "removed", conversationId: A1, seq: 1, files: [FOUR.id] });
    expect(cards()).toEqual([GONE, GONE, FIVE.name]);
  });

  it("a draft of a persona whose picture was taken out says so over the draft", async () => {
    await openOwn("", { proposal: { id: "00000000-0000-4000-8000-000000000aaa", status: "open", persona: "耐心的规划师" }, removedFiles: [{ id: ONE.id, index: 1, inline: true }] });
    expect(row(1).querySelector(".file-card").textContent).toContain(GONE);
    expect(row(1).textContent).toContain("耐心的规划师");
    expect(row(1).querySelector(".bubble")).toBeNull();
  });
});
