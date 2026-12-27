// @vitest-environment jsdom
// What is copied out of a chat in one press: 复制 under an Agent's answer.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen, within } from "@testing-library/react";
import { AG1, ANN, BO, G1, ME_ID, PRINCIPALS, agentPrincipal, group, syncOf, wire } from "./fixtures.js";
import { click, installBrowser, openApp, toastText } from "./harness.jsx";
import { album, storedPdf, storedPng } from "./albums.js";
import { rulesFor, stylesheet } from "./css-rules.js";

beforeEach(installBrowser);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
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

  it("copies the answer as its menu does, and says so; a person's message, and an answer without words, have none", async () => {
    const answer = "@阿波 **周六**见";
    await openGroupChat([
      wire(G1, 1, ANN, "大家好"),
      wire(G1, 2, ME_ID, "几点？"),
      wire(G1, 3, AG1, answer, { mentions: [{ id: BO, start: 0, length: 3 }] }),
      album(G1, 4, AG1, [storedPng(1), storedPdf(2)], "两个都要"),
      album(G1, 5, AG1, [storedPng(3), storedPdf(4)]),
      wire(G1, 6, AG1, "", { removed: true }),
    ]);
    expect([1, 2, 3, 4, 5, 6].map((seq) => under(seq)?.textContent.trim() ?? null)).toEqual([null, null, "复制", "复制", null, null]);
    const writeText = vi.fn(async () => {});
    clipboard({ writeText });
    await click(under(3));
    expect([writeText.mock.lastCall, toastText()]).toEqual([[answer], "已复制"]);
    await click(under(4));
    expect(writeText).toHaveBeenLastCalledWith("两个都要");
    writeText.mockRejectedValueOnce(new Error("denied"));
    await click(under(3));
    expect(toastText()).toBe("没能复制，请再试一次");
  });

  it("is drawn without a hover, on a touch screen too, in the line that is there anyway", () => {
    const plain = drawn(".msg-copy", null);
    expect([plain.opacity, plain.height, drawn(".msg-foot", null)["min-height"]]).toEqual([undefined, "18px", "18px"]);
    // (A selection swept over two messages takes their words, not this one's.)
    expect(plain["user-select"]).toBe("none");
    const touch = "(pointer: coarse), (max-width: 480px)";
    const [up, , down] = drawn(".msg-copy::after", touch).inset.match(/-?\d+/g).map(Number);
    expect(parseInt(drawn(".msg-copy", touch).height, 10) - up - down).toBe(44);
  });
});
