// @vitest-environment jsdom
// An Agent can hand over a file (design 2026-12-10) — the web's reader: an Agent's TEXT reply that carries files it wrote (`files`,
// downloads) is drawn as the normal reply with a file card for each under its words, each card the one link that downloads it; files
// alone draw no empty bubble; the list's line for such a reply is 「[文件]」.
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen } from "@testing-library/react";
import { A1, AG1, ME_ID, MODELS, PRINCIPALS, agentConv, agentOf, agentPrincipal, syncOf, wire } from "./fixtures.js";
import { click, installBrowser, openApp } from "./harness.jsx";
import { toView } from "../src/data/viewmodel.js";
import * as M from "../src/data/model.js";

beforeEach(() => installBrowser());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const idOf = (n) => `00000000-0000-4000-8000-0000000e${String(n).padStart(4, "0")}`;
const file = (n, name, mime) => ({ id: idOf(n), name, size: 1200, inline: false, mime });
const still = (n) => ({ id: idOf(n), name: "图片.webp", size: 900, inline: true, mime: "image/webp" });

async function openChat(messages) {
  const record = agentOf(AG1, { model: { source: "site", id: "free-1" } });
  const lastSeq = messages.reduce((max, m) => Math.max(max, m.seq), 0);
  const conversation = agentConv(A1, AG1, { lastSeq, readSeq: lastSeq });
  const app = await openApp({
    sync: () => syncOf([conversation], messages, [...PRINCIPALS, agentPrincipal()]),
    handlers: { agents: () => ({ agents: [record] }), agent: () => record, models: () => MODELS },
    api: { listProviders: vi.fn(async () => ({ providers: [] })) },
  });
  await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
  return app;
}
const row = (seq) => document.querySelector(`ol.messages li[data-msg="m${seq}"]`);

describe("the reply's bubble", () => {
  it("draws a file card for each file under the reply's words, each a link that downloads it under its own name", async () => {
    await openChat([wire(A1, 1, ME_ID, "周报和名单都发我"), wire(A1, 2, AG1, "两个文件都在这里。", { files: [file(1, "周报.md", "text/markdown"), file(2, "名单.csv", "text/csv")] })]);
    const li = row(2);
    const cards = [...li.querySelectorAll("a.file-card-link")];
    expect(cards.map((a) => [a.getAttribute("href"), a.getAttribute("download")])).toEqual([
      [`/api/attachments/${idOf(1)}`, "周报.md"],
      [`/api/attachments/${idOf(2)}`, "名单.csv"],
    ]);
    expect(li.querySelector(".bubble").textContent).toContain("两个文件都在这里。");
    // The words come before the cards.
    expect(li.querySelector(".bubble").compareDocumentPosition(cards[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("files alone draw no empty bubble; beside a picture, the picture, then the card", async () => {
    await openChat([
      wire(A1, 1, ME_ID, "发我名单"),
      wire(A1, 2, AG1, "", { files: [file(3, "名单.csv", "text/csv")] }),
      wire(A1, 3, AG1, "", { attachment: still(4), files: [file(5, "说明.txt", "text/plain")] }),
    ]);
    expect(row(2).querySelectorAll("a.file-card-link")).toHaveLength(1);
    expect(row(2).querySelector(".bubble")).toBeNull();
    const picture = row(3).querySelector("img");
    const card = row(3).querySelector("a.file-card-link");
    expect(picture.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(row(3).querySelector(".bubble")).toBeNull();
  });
});

describe("the views built from the wire", () => {
  const model = (messages) =>
    M.applyAgents(M.applySync(M.initial(), syncOf([agentConv(A1, AG1, { lastSeq: 3, readSeq: 3 })], messages, [...PRINCIPALS, agentPrincipal()])), [agentOf(AG1)]);

  it("a reply with files stays kind `text` with `files` (downloads only, as many as a message carries: no count of their own); a reply without any has no such key", () => {
    const many = [1, 2, 3, 4, 5].map((n) => file(n, `第${n}份.txt`, "text/plain"));
    const view = toView(model([wire(A1, 1, AG1, "写好了", { files: [file(1, "周报.md", "text/markdown"), still(2), { id: 7 }] }), wire(A1, 2, AG1, "只有字"), wire(A1, 3, AG1, "很多", { files: many })]), { now: Date.now() });
    const [a, b, c] = view.convs[A1].messages;
    expect(a.kind).toBe("text");
    expect(a.files).toEqual([{ id: idOf(1), name: "周报.md", size: 1200, inline: false, url: `/api/attachments/${idOf(1)}`, mime: "text/markdown" }]);
    expect("picture" in a).toBe(false);
    expect("files" in b).toBe(false);
    expect(c.files.map((f) => f.name)).toEqual(["第1份.txt", "第2份.txt", "第3份.txt", "第4份.txt", "第5份.txt"]);
  });
});
