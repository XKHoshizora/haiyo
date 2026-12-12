import { expect, it } from "vitest";
import { plainDeskInput } from "../../src/agents/external/desk.ts";

it("only a bare typed line its sender marks as the first delivery qualifies, before the send renders a quote, caption, picked mention or errand chip", () => {
  const line = { text: "1", clientTxn: "a", fresh: true };
  expect(plainDeskInput(line)).toBe(true);
  expect(plainDeskInput({ ...line, mentions: [] })).toBe(true);
  // A retry, an older tab and anything else unmarked go the ordinary way.
  expect(plainDeskInput({ text: "1", clientTxn: "a" })).toBe(false);
  expect(plainDeskInput({ ...line, fresh: false })).toBe(false);
  expect(plainDeskInput({ ...line, fresh: "true" })).toBe(false);
  expect(plainDeskInput({ text: "1", clientTxn: "a", retry: true })).toBe(false);
  for (const extra of [{ replyToSeq: 1 }, { forwardOf: 1 }, { attachmentId: "a" }, { attachmentIds: ["a","b"] },
    { mentions: [{ id: "a", start: 0, length: 1 }] }, { errandReplyOf: "a" }, { newChip: true }, { retry: false }]) {
    expect(plainDeskInput({ ...line, ...extra })).toBe(false);
  }
});
