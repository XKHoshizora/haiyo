import { expect, it } from "vitest";
import { plainDeskInput } from "../../src/agents/external/desk.ts";

it("only a bare typed line qualifies before the send renders a quote, caption, picked mention or errand chip", () => {
  const line = { text: "1", clientTxn: "a" };
  expect(plainDeskInput({ ...line, retry: false })).toBe(true);
  expect(plainDeskInput({ ...line, retry: true })).toBe(false);
  expect(plainDeskInput(line)).toBe(true);
  expect(plainDeskInput({ ...line, mentions: [] })).toBe(true);
  for (const extra of [{ replyToSeq: 1 }, { forwardOf: 1 }, { attachmentId: "a" }, { attachmentIds: ["a","b"] },
    { mentions: [{ id: "a", start: 0, length: 1 }] }, { errandReplyOf: "a" }, { newChip: true }]) {
    expect(plainDeskInput({ ...line, ...extra })).toBe(false);
  }
});
