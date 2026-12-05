// The composer's pickers stand above their anchors, under the chat's header (ui/abovePlacement.js; fix round 1 of fix-kbd3, review #3).
import { describe, expect, it } from "vitest";
import { PICKER_GAP, aboveRoom } from "../src/ui/abovePlacement.js";

describe("aboveRoom: how high a picker may be between the header and its anchor", () => {
  it("the anchor's top less the gap, less the header's bottom; never negative", () => {
    // A rotated phone, the keyboard up: the header ends at 52, the editor's top at 120 — a picker of at most 60px.
    expect(aboveRoom(120, 52)).toBe(120 - PICKER_GAP - 52);
    expect(aboveRoom(40, 52)).toBe(0);
    // No header (or one above the screen): the room reaches the screen's top.
    expect(aboveRoom(500, -30)).toBe(500 - PICKER_GAP);
    expect(PICKER_GAP).toBe(8);
  });
});
