// @vitest-environment jsdom
// A group's name in a phone's chat header (pages/ChatView.jsx `groupPictureStepsAside`): no break inside a short name. The picture steps
// aside when the name is cut beside it, and when a name that breaks beside it fits on one line without it (「两个人的小 / 群」 at 360px, the
// walk of 2026-12-16); a long name that breaks anyway keeps the picture, and a wide screen always does.
import { describe, expect, it } from "vitest";
import { groupPictureStepsAside } from "../src/pages/ChatView.jsx";

/** A name that measures `withPicture` beside the picture and `without` in its place. */
const name = (withPicture, without) => (shown) => (shown ? withPicture : without);

describe("a group's picture on a phone", () => {
  it("steps aside for a short name that would break beside it and fits on one line without it", () => {
    expect(groupPictureStepsAside(true, name({ clipped: false, lines: 2 }, { clipped: false, lines: 1 }))).toBe(true);
  });

  it("stays beside a name that fits on one line", () => {
    expect(groupPictureStepsAside(true, name({ clipped: false, lines: 1 }, { clipped: false, lines: 1 }))).toBe(false);
  });

  it("stays beside a long name that breaks with it or without it (its two lines are not cut)", () => {
    expect(groupPictureStepsAside(true, name({ clipped: false, lines: 2 }, { clipped: false, lines: 2 }))).toBe(false);
  });

  it("steps aside for a name cut beside it, as before", () => {
    expect(groupPictureStepsAside(true, name({ clipped: true, lines: 2 }, { clipped: false, lines: 2 }))).toBe(true);
  });

  it("never steps aside on a wide screen, and is not even measured there", () => {
    let measured = 0;
    expect(groupPictureStepsAside(false, () => (measured += 1, { clipped: true, lines: 3 }))).toBe(false);
    expect(measured).toBe(0);
  });
});
