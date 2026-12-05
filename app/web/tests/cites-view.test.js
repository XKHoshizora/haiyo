// A reply's citations as the view gives them (design 2026-12-01 §7.1, ruling I): a file citation keeps the id of the file it cites
// (`ref.attachmentId`) end to end, so the chat can open the album at that file; an old citation, or a message citation, reads as before.
import { describe, expect, it } from "vitest";
import * as M from "../src/data/model.js";
import { toView } from "../src/data/viewmodel.js";
import { ANN, D1, ME_ID, direct, syncOf, wire } from "./fixtures.js";

const FILE_ID = "00000000-0000-4000-8000-00000000a002";
const TEXT = "见这里和那里。";

function citesOf(cites) {
  const sync = syncOf([direct(D1, ANN, { lastSeq: 3 })], [wire(D1, 1, ME_ID), wire(D1, 2, ME_ID, "", { kind: "file" }), wire(D1, 3, ANN, TEXT, { cites })]);
  return toView(M.applySync(M.initial(), sync), { now: 0 }).convs[D1].messages.find((m) => m.seq === 3).cites;
}

describe("citesView keeps the cited file's id", () => {
  it("a file citation with `ref.attachmentId` carries it beside its message", () => {
    expect(citesOf([{ at: 2, kind: "f", ref: { conversationId: D1, seq: 2, attachmentId: FILE_ID } }])).toEqual([
      { at: 2, kind: "f", conversationId: D1, seq: 2, attachmentId: FILE_ID },
    ]);
  });

  it("an old file citation (no id) and a message citation read exactly as before: no `attachmentId` key", () => {
    const cites = citesOf([
      { at: 1, kind: "m", ref: { conversationId: D1, seq: 1 } },
      { at: 2, kind: "f", ref: { conversationId: D1, seq: 2 } },
    ]);
    expect(cites).toEqual([
      { at: 1, kind: "m", conversationId: D1, seq: 1 },
      { at: 2, kind: "f", conversationId: D1, seq: 2 },
    ]);
    for (const c of cites) expect(Object.hasOwn(c, "attachmentId")).toBe(false);
  });

  it("an id that is not a string, or one on a message citation, is not carried (the citation itself still is)", () => {
    expect(
      citesOf([
        { at: 1, kind: "m", ref: { conversationId: D1, seq: 1, attachmentId: FILE_ID } },
        { at: 2, kind: "f", ref: { conversationId: D1, seq: 2, attachmentId: 7 } },
        { at: 3, kind: "f", ref: { conversationId: D1, seq: 2, attachmentId: "" } },
      ]),
    ).toEqual([
      { at: 1, kind: "m", conversationId: D1, seq: 1 },
      { at: 2, kind: "f", conversationId: D1, seq: 2 },
      { at: 3, kind: "f", conversationId: D1, seq: 2 },
    ]);
  });
});
