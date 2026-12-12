import { describe, expect, it } from "vitest";
import { withoutLine } from "../../src/agents/external/chat.ts";

// A mixed desk turn: the recorder joins what the owner typed with "\n\n"; the phone line is stored already, so only the rest is new.
describe("withoutLine", () => {
  it("takes out one whole typed message, wherever it stood in the turn, and joins the rest as the recorder does", () => {
    expect(withoutLine("1", "1")).toBe("");
    expect(withoutLine("2\n\n1", "1")).toBe("2");
    expect(withoutLine("1\n\n2", "1")).toBe("2");
    expect(withoutLine("2\n\n1\n\n4", "1")).toBe("2\n\n4");
    expect(withoutLine("1\n\n1", "1")).toBe("1");
    expect(withoutLine("a\n\nb\n\nc", "a\n\nb")).toBe("c");
  });

  it("never a part of a message: not there as a whole message, nothing is taken out", () => {
    expect(withoutLine("12", "1")).toBeNull();
    expect(withoutLine("21\n\n3", "1")).toBeNull();
    expect(withoutLine("2\n\n13", "1")).toBeNull();
    expect(withoutLine("2", "1")).toBeNull();
    expect(withoutLine("2", "")).toBeNull();
  });
});
