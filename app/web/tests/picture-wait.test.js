// Pictures in chat, the wait: the timing of a picture's waiting box and its stage line (ui/pictureTiming.js, pages/AgentChatBits.jsx),
// whether the picture that lands develops in the box's loader — and that the stylesheet says what the code says. (The loader and the
// status line themselves: tests/hoshizora-components.test.jsx; the wait in a chat: tests/picture-wait-chat.test.jsx.)
import { describe, expect, it } from "vitest";
import {
  DRAWING_LINE,
  PICTURE_BOX_AFTER_MS,
  PICTURE_FAILED_LINE,
  PICTURE_SETTLE_MS,
  PICTURE_USUAL_MS,
  PICTURE_WATCHED_MS,
  SITE_PICTURE,
  pictureArrives,
  pictureStage,
  waitBoxSize,
} from "../src/ui/pictureTiming.js";
import { parseCss, read, rulesFor } from "./css-rules.js";

describe("the box and its line", () => {
  it("a drawing says 正在画图…, which is also what its loader is called; a failed card is read as 图片创作失败", () => {
    expect(DRAWING_LINE).toBe("正在画图…");
    expect(PICTURE_FAILED_LINE).toBe("图片创作失败");
  });

  it("the box takes the size the site asks every picture for (`pictureSize`): each of its three shapes, as that picture is drawn", () => {
    expect(waitBoxSize(1440, { width: 1024, height: 1024 })).toEqual({ width: 280, height: 280, cropped: false });
    expect(waitBoxSize(1440, { width: 1536, height: 1024 })).toEqual({ width: 280, height: 187, cropped: false });
    expect(waitBoxSize(1440, { width: 1024, height: 1536 })).toEqual({ width: 213, height: 320, cropped: false });
    // Not said (an older service): the square, as before.
    expect(waitBoxSize(1440, null)).toEqual(waitBoxSize(1440));
  });

  it("the box takes the site picture's shape (a square by default) at a picture's size: 280 × 280 with columns, smaller on a phone", () => {
    expect(SITE_PICTURE).toEqual({ width: 1024, height: 1024 });
    expect(waitBoxSize(1440)).toEqual({ width: 280, height: 280, cropped: false });
    const phone = waitBoxSize(375);
    expect(phone.width).toBe(phone.height);
    expect(phone.width).toBeLessThan(280);
  });

  it("the line's stage: drawing as usual until the usual 30 s, then taking longer (its words: tests/picture-wait-chat.test.jsx)", () => {
    expect(PICTURE_USUAL_MS).toBe(30_000);
    expect(pictureStage(0)).toBe("usual");
    expect(pictureStage(12_000)).toBe("usual");
    expect(pictureStage(29_999)).toBe("usual");
    expect(pictureStage(30_000)).toBe("long");
    expect(pictureStage(600_000)).toBe("long");
  });

  it("the box shows after a second of drawing; the watched rule is 300 ms", () => {
    expect(PICTURE_BOX_AFTER_MS).toBe(1000);
    expect(PICTURE_WATCHED_MS).toBe(300);
  });
});

describe("animate or not", () => {
  const NOW = 1_000_000;
  const base = { picture: true, seq: 5, since: 4, boxAt: NOW - 20_000, now: NOW };

  it("the reply of the run whose box was watched, carrying a picture: it shows through the dots", () => {
    expect(pictureArrives(base)).toBe(true);
    expect(pictureArrives({ ...base, boxAt: NOW - PICTURE_WATCHED_MS })).toBe(true);
  });

  it("a box shown under 300 ms, or never shown: the picture is simply there", () => {
    expect(pictureArrives({ ...base, boxAt: NOW - PICTURE_WATCHED_MS + 1 })).toBe(false);
    expect(pictureArrives({ ...base, boxAt: null })).toBe(false);
  });

  it("a reply whose picture did not come takes over the box's failed loader whenever its box was shown — however briefly", () => {
    const failed = { ...base, picture: false, failed: true };
    expect(pictureArrives(failed)).toBe(true);
    expect(pictureArrives({ ...failed, boxAt: NOW - 1 })).toBe(true);
    expect(pictureArrives({ ...failed, boxAt: null })).toBe(false);
    expect(pictureArrives({ ...failed, seq: 4 })).toBe(false);
  });

  it("a reply without a picture, or a message of history (not after the run's start), never animates", () => {
    expect(pictureArrives({ ...base, picture: false })).toBe(false);
    expect(pictureArrives({ ...base, seq: 4 })).toBe(false);
    expect(pictureArrives({ ...base, seq: 2 })).toBe(false);
    expect(pictureArrives({ ...base, since: null })).toBe(false);
    expect(pictureArrives({ ...base, seq: undefined })).toBe(false);
  });
});

describe("what the stylesheet says", () => {
  const rules = parseCss(read("src/styles.css"));

  it("the box never fades out (a drawing that ends without a picture leaves the failed card); the loader fills its box, the box's corners its own", () => {
    expect(rulesFor(rules, ".picture-wait[data-leaving]", null)).toEqual([]);
    const [loader] = rulesFor(rules, ".picture-loader", null);
    expect(loader.decl).toMatchObject({ position: "absolute", inset: "0", "pointer-events": "none" });
    expect(rulesFor(rules, ".picture-loader .ail-frame", null)[0].decl["border-radius"]).toBe("0");
  });

  it("an arriving picture is hidden under the loader until it has developed (the loader's last frame is the picture)", () => {
    expect(rulesFor(rules, ".attachment-image[data-arrival] img", null)[0].decl.opacity).toBe("0");
    expect(rulesFor(rules, ".attachment-image[data-arrival]", null)[0].decl.position).toBe("relative");
    // The engine chooses each picture's shape: the box eases to it (the stylesheet's moment is the code's), the loader's frame filling
    // the box at every frame of that; at once under reduced motion.
    expect(rulesFor(rules, ":root", null).map((r) => r.decl["--picture-settle"]).filter(Boolean)).toEqual([`${PICTURE_SETTLE_MS}ms`]);
    expect(rulesFor(rules, ".attachment-image[data-arrival]", null)[0].decl.transition.startsWith("width var(--picture-settle)")).toBe(true);
    expect(rulesFor(rules, ".attachment-image[data-arrival] .image-open", null)[0].decl.transition.startsWith("aspect-ratio var(--picture-settle)")).toBe(true);
    expect(rulesFor(rules, ".attachment-image[data-arrival] .image-open", "(prefers-reduced-motion: reduce)")[0].decl.transition).toBe("none");
    expect(rulesFor(rules, ".picture-loader .ail-frame", null)[0].decl["aspect-ratio"]).toBe("auto");
  });

  it("the status line is drawn in the page's colours: its words the muted text, the sheen the page's purple", () => {
    const [own] = rulesFor(rules, ".typing-indicator.ati-root", null);
    expect(own.decl).toMatchObject({ color: "var(--ink-3)", "--ati-dim": "var(--ink-3)", "--ati-bright": "var(--purple-dark)" });
    // The line under a picture being drawn rises in the muted colour it always had; its count in figures of one width.
    expect(rulesFor(rules, ".typing-indicator.typing-wave.ati-root", null)[0].decl["--ati-bright"]).toBe("var(--ink-3)");
    expect(rulesFor(rules, ".typing-after", null)[0].decl["font-variant-numeric"]).toBe("tabular-nums");
  });

  it("the failure page's words and button stand in a row under its circular arrow (the component centres them on it when it has no header)", () => {
    const [glyph] = rulesFor(rules, '.picture-loader .ail[data-fail="glyph"] .ail-frame:first-child .ail-fail', null);
    expect(glyph.decl).toMatchObject({ "align-content": "flex-end" });
  });
});
