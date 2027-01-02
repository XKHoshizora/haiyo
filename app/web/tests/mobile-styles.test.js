// What the stylesheet and the page say for a phone (iPhone Safari): pinned as text, since jsdom runs no CSS engine. The
// behaviour itself (focus zoom, a tap) needs a real device; tests/mobile-layout.test.jsx and e2e/mobile.spec.mjs do the rest.
import { readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { effective, parseCss, px, read, rulesFor, specificity, stylesheet } from "./css-rules.js";

const rules = stylesheet();
/** With the social pages' own sheet, which the app loads beside it. */
const withSocial = [...rules, ...parseCss(read("src/styles/social.css"))];
const COARSE = "(pointer: coarse)";
const PHONE = "(max-width: 640px)";

const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
const merged = (list) => list.map((r) => r.decl).reduce((all, d) => ({ ...all, ...d }), {});
const plain = (selector) => merged(rulesFor(rules, selector, null));
const phone = (selector) => merged(rulesFor(rules, selector, PHONE));

describe("what stands under a message that was not sent", () => {
  it("on a narrow phone why it failed and its buttons go on to a next line, under the message's own side", () => {
    expect(plain(".msg-foot")["flex-wrap"]).toBe("wrap");
    expect(plain(".msg.mine .msg-foot")["justify-content"]).toBe("flex-end");
  });

  it("where one line cannot hold its buttons (360 px at 200 %), they stand one under the other, in a page no wider than the window", () => {
    expect(plain("body")["min-width"]).toBeUndefined();
    expect(plain(".msg-offers")["flex-wrap"]).toBe("wrap");
    expect(plain(".msg.mine .msg-offers")["justify-content"]).toBe("flex-end");
  });
});

describe("the first steps of a new account", () => {
  it("a label that has no room on one line goes on to the next inside its button, which grows with it", () => {
    const button = plain(".start-here .start-actions .btn");
    expect([button["white-space"], button.height, px(button["min-height"])]).toEqual(["normal", undefined, 44]);
    expect(plain(".btn").height).toBeUndefined();
  });
});

describe("the Agent form's model is a field among fields", () => {
  it("its button is as wide, as high and as framed as the plain Select's", () => {
    const model = plain(".field > .model-select .ams-trigger");
    for (const key of ["width", "padding", "border-radius", "border", "background", "font-size"]) expect(model[key], key).toBe(plain(".select-trigger")[key]);
    expect(model.height).toBe("auto");
    expect(plain(".field > .model-select").display).toBe("flex");
  });
});

describe("a text field never makes iOS zoom the page", () => {
  const floor = rules.filter((r) => r.conditions.length === 1 && r.conditions[0] === COARSE && r.decl["font-size"] !== undefined);
  const covered = (target) => floor.some((r) => r.selectors.some((s) => s.includes(target)) && /^max\(16px, 1rem\)\s*!important$/.test(r.decl["font-size"]));

  it("one rule under (pointer: coarse) sets 16px, or more where 字号 is larger, on every input, textarea, select, contenteditable and the composer's mirror", () => {
    for (const target of ["input", "textarea", "select", ".composer-mirror", "[contenteditable"]) expect(covered(target), target).toBe(true);
    // Not behind a width: an iPad is as much a touch screen as a phone.
    for (const r of floor) expect(r.conditions).toEqual([COARSE]);
  });

  it("leaves out the controls that show no text (checkbox, radio, range, file)", () => {
    const selector = floor.flatMap((r) => r.selectors).find((s) => s.includes("input"));
    for (const kind of ["checkbox", "radio", "range", "file"]) expect(selector).toContain(`[type="${kind}"]`);
  });

  it("no field on any page sets its own size inline", () => {
    for (const file of walk("src").filter((f) => /\.jsx$/.test(f))) {
      const source = read(file);
      for (const tag of source.match(/<(input|textarea|select)\b[^>]*>/g) ?? []) expect(tag, `${file}: ${tag}`).not.toMatch(/fontSize/);
    }
  });

  it("the desktop sizes below 16px exist (what the floor beats), so the floor is not dead", () => {
    const small = rules.filter((r) => r.conditions.length === 0 && r.selectors.some((s) => /(^|[\s>])(input|textarea)\b|\.composer-mirror/.test(s)) && px(r.decl["font-size"]) !== null && px(r.decl["font-size"]) < 16);
    expect(small.length).toBeGreaterThan(0);
  });

  it("the page's viewport meta keeps the user's zoom (no maximum-scale, no user-scalable) and covers the notch", () => {
    const meta = read("index.html").match(/<meta name="viewport" content="([^"]*)"/)[1];
    expect(meta).toContain("viewport-fit=cover");
    expect(meta).not.toMatch(/maximum-scale|user-scalable|minimum-scale/);
  });
});

describe("hover only where there is a hover", () => {
  it("every rule with :hover in a selector is inside @media (hover: hover)", () => {
    const loose = rules.filter((r) => r.selectors.some((s) => s.includes(":hover")) && !r.conditions.includes("(hover: hover)"));
    expect(loose.map((r) => r.selectors.join(", "))).toEqual([]);
  });

  it("a rule that mixes :hover with keyboard focus is split, so focus still shows on touch devices", () => {
    for (const r of rules.filter((x) => x.conditions.includes("(hover: hover)"))) expect(r.selectors.every((s) => s.includes(":hover")), r.selectors.join(", ")).toBe(true);
  });

  it("the focus ring of a button shows for the keyboard only (a tap leaves none)", () => {
    const sticky = rules.flatMap((r) => r.selectors).filter((s) => /(model|select)-trigger[^,]*:focus(?![-\w])/.test(s));
    expect(sticky).toEqual([]);
  });
});

describe("a tap is a tap", () => {
  it("tappable controls say touch-action: manipulation (no double-tap wait)", () => {
    const rule = rules.find((r) => r.conditions.length === 0 && r.decl["touch-action"] === "manipulation");
    expect(rule).toBeTruthy();
    for (const sel of ["button", "a", '[role="button"]', '[role="tab"]', "label", "summary"]) expect(rule.selectors).toContain(sel);
  });
});

describe("the Agent fallback letter is centred", () => {
  it("an element with both classes of the fallback is a grid that centres, whatever the .avatar-img rule says", () => {
    const classes = ["avatar-img", "avatar-fallback"];
    expect(effective(rules, classes, "display")).toBe("grid");
    expect(effective(rules, classes, "place-items")).toBe("center");
  });

  it("the specificity helper counts two classes as two", () => {
    expect(specificity(".avatar-img.avatar-fallback")).toEqual([0, 2, 0]);
  });
});

describe("the image viewer lays out against what is visible", () => {
  const viewerText = rulesFor(rules, ".viewer", null).map((r) => r.body).join(";");
  it("is fixed over the visible viewport, above the tab bar, sized in dynamic units", () => {
    expect(plain(".viewer").position).toBe("fixed");
    expect(viewerText).toMatch(/100dvh/);
    expect(viewerText).toMatch(/100dvw/);
    expect(Number(plain(".viewer")["z-index"])).toBeGreaterThan(Number(plain(".rail")["z-index"] ?? 0));
  });

  it("keeps its bar below the notch and its controls above the home indicator", () => {
    expect(plain(".viewer-bar").padding).toContain("env(safe-area-inset-top");
    expect(plain(".viewer-bar").padding).toContain("env(safe-area-inset-left");
    expect(plain(".viewer-stage").padding).toContain("env(safe-area-inset-bottom");
  });

  it("cuts a long sender or file name with an ellipsis instead of pushing the bar wider", () => {
    for (const selector of [".viewer-name", ".viewer-who"]) {
      expect(plain(selector)["text-overflow"], selector).toBe("ellipsis");
      expect(plain(selector)["white-space"], selector).toBe("nowrap");
      expect(plain(selector)["min-width"], selector).toBe("0");
    }
    expect(plain(".viewer-bar")["flex-wrap"]).toBe("nowrap");
  });
});

describe("the phone's bottom tab bar (the rail below 641px)", () => {
  it("is a full-width row of equal columns with a hairline above it and the home indicator's room below", () => {
    const rail = phone(".rail");
    expect(rail.display).toBe("grid");
    expect(rail["grid-template-columns"]).toMatch(/repeat\(4,\s*(1fr|minmax\(0,\s*1fr\))\)/);
    expect(rail["border-top"]).toContain("1px solid");
    expect(rail["padding-bottom"]).toContain("env(safe-area-inset-bottom");
    expect(rail.width).toBe("100%");
  });

  it("each target is at least 44px high, the icon above a 11–12px label, the current one in the accent colour", () => {
    const item = phone(".rail-item");
    expect(px(item["min-height"])).toBeGreaterThanOrEqual(44);
    expect(px(item["font-size"])).toBeGreaterThanOrEqual(11);
    expect(px(item["font-size"])).toBeLessThanOrEqual(12);
    expect(item["flex-direction"]).toBe("column");
    expect(phone(".rail-item.active").color).toBe("var(--purple-dark)");
  });

  it("the shell stacks the columns above it; the toast stands at the top, so it never meets the bar (tests/toast.test.jsx)", () => {
    expect(phone(".app")["flex-direction"]).toBe("column");
    expect(rules.filter((r) => r.selectors.some((s) => s.includes(".toast")) && "bottom" in r.decl)).toEqual([]);
  });

  it("desktop and tablet keep the left rail exactly as it was", () => {
    const base = plain(".rail");
    expect(base.width).toBe("var(--rail)");
    expect(base["flex-direction"]).toBe("column");
    expect(base["border-right"]).toBe("1px solid var(--line)");
    expect(base.display).toBe("flex");
    // (The one-column layout below 861px keeps its 60px rail; only the phone query turns it over.)
    expect(merged(rulesFor(rules, ":root", "(max-width: 860px)"))["--rail"]).toBe("60px");
  });

  it("the shell keeps clear of the notch and the sides (the home indicator's room is the containers': see C, I3 below)", () => {
    const app = plain(".app");
    expect(app.padding).toContain("env(safe-area-inset-top");
    expect(app.padding).toContain("env(safe-area-inset-left");
  });
});

describe("a button's width does not change while it saves", () => {
  it("the avatar dialog's save button has a floor wide enough for 保存中…", () => {
    expect(plain(".btn-save")["min-width"]).toMatch(/4em/);
  });
});

describe("the chat header on a phone is one row", () => {
  const narrow = (selector, condition = "(max-width: 860px)") => merged(rulesFor(rules, selector, condition));
  it("does not wrap: the actions keep their size at the right of the same row, the title gives way", () => {
    expect(narrow(".chat-head")["flex-wrap"]).toBe("nowrap");
    expect(narrow(".chat-head-actions").flex).toBe("none");
    expect(narrow(".chat-head-actions")["flex-basis"]).toBeUndefined();
    expect(plain(".chat-title")["min-width"]).toBe("0");
  });

  it("every control of it is a 44px target", () => {
    expect(px(narrow(".chat-head .icon-btn")["min-width"] ?? narrow(".chat-head .icon-btn").width)).toBeGreaterThanOrEqual(44);
    expect(px(narrow(".chat-head .icon-btn").height)).toBeGreaterThanOrEqual(44);
    expect(px(narrow(".icon-btn.boxed").width)).toBeGreaterThanOrEqual(44);
  });

  it("the subtitle hides below 340px so nothing overlaps at 320", () => {
    expect(narrow(".chat-title p", "(max-width: 339px)").display).toBe("none");
  });
});

describe("the widths are one number each", () => {
  it("the stylesheet's media queries use the constants of ui/breakpoints.js", async () => {
    const { ONE_COLUMN_MAX, PHONE_MAX, SIDE_OVER_MAX } = await import("../src/ui/breakpoints.js");
    const conditions = new Set(rules.flatMap((r) => r.conditions));
    expect(conditions.has(`(max-width: ${ONE_COLUMN_MAX}px)`)).toBe(true);
    expect(conditions.has(`(max-width: ${PHONE_MAX}px)`)).toBe(true);
    expect(conditions.has(`(max-width: ${SIDE_OVER_MAX}px)`)).toBe(true);
    const { PHONE_QUERY } = await import("../src/ui/pointer.js");
    expect(PHONE_QUERY).toBe(`(max-width: ${PHONE_MAX}px)`);
  });

  it("the Agent form has two widths only: its columns by its own width (the container query at 720px), its phone bar by the app's mobile width", async () => {
    const { ONE_COLUMN_MAX } = await import("../src/ui/breakpoints.js");
    const formRules = rules.filter((r) => r.selectors.some((s) => /^\.(agent-form|form-columns|form-bar)\b/.test(s)) && r.conditions.some((c) => /width/.test(c)));
    expect(formRules.length).toBeGreaterThan(0);
    for (const rule of formRules) expect(["agentform (min-width: 720px)", `(max-width: ${ONE_COLUMN_MAX}px)`], rule.selectors.join(", ")).toContain(rule.conditions.at(-1));
  });
});

describe("the touch floor cannot shrink a field", () => {
  it("no rule of the stylesheet sizes a field above 16px (the floor sets 16px at 标准: a larger authored size would be lost)", () => {
    const fields = rules.filter((r) => r.selectors.some((s) => /(^|[\s>])(input|textarea|select)\b|\.composer-mirror|-input\b/.test(s)));
    for (const r of fields) if (px(r.decl["font-size"]) !== null) expect(px(r.decl["font-size"]), r.selectors.join(", ")).toBeLessThanOrEqual(16);
  });
});

describe("the title of a profile-style page keeps a minimum and the actions wrap", () => {
  it("a header column that is not the actions has a 12em basis and a 12em (or row) minimum, at every width", () => {
    const rule = plain(".profile-head > div:not(.head-actions)");
    expect(rule.flex).toBe("1 1 12em");
    expect(rule["min-width"]).toBe("min(12em, 100%)");
    // No narrow rule takes the minimum away again: with it a long word is not broken per letter, though the title, a row of its own, has to say
    // `anywhere` for a name of forty letters to break at all (e2e/chat-width.spec.mjs measures it on a phone).
    expect(rules.filter((r) => r.selectors.some((x) => /\.profile-head > div(?!:not)/.test(x)) && r.decl["min-width"] === "0")).toEqual([]);
    expect(rules.filter((x) => x.selectors.includes(".profile-head h2")).map((r) => r.decl["overflow-wrap"]).filter(Boolean)).toEqual(["anywhere"]);
    expect(plain(".profile-head")["flex-wrap"]).toBe("wrap");
  });

  it("on a phone the three buttons of my own Agent's page (发消息, 编辑, 暂停全部会话) fill one row, narrower inside so that 360px hold them", () => {
    const button = merged(rulesFor(rules, ".agent-detail .head-actions .btn", "(max-width: 480px)"));
    expect([button.flex, px(button["padding-inline"])]).toEqual(["1 1 auto", 10]);
  });
});

describe("the pages on a phone (the owner's TestFlight screenshots, A to C)", () => {
  const NARROW = "(max-width: 860px)";
  const narrow = (selector) => merged(rulesFor(rules, selector, NARROW));

  it("B: the list is drawn straight on the page — no panel behind it, so no edge under the status bar", () => {
    expect(narrow(".list-col").background).toBe("none");
  });

  it("C, I3: the home indicator's room is a property of the containers and the rail, at every width, exactly once — the shell itself is never padded at the bottom", () => {
    // No rule pads the shell at the bottom, in any media (it clipped every page at a hard edge with a band under it).
    for (const rule of rules.filter((r) => r.selectors.some((s) => /^\.app\b(?![-\w])/.test(s) && !s.includes(" ")))) {
      expect(rule.decl["padding-bottom"], rule.selectors.join()).toBeUndefined();
      if (rule.decl.padding) expect(rule.decl.padding.trim().split(/\s+/)[2], rule.selectors.join()).toBe("0");
    }
    // The scrolling containers and the rail carry it, with no width condition on any of these rules.
    const plainDecl = (selector) => merged(rulesFor(rules, selector, null));
    for (const scroller of [".page-body", ".side-body"]) expect(plainDecl(scroller)["padding-bottom"], scroller).toContain("env(safe-area-inset-bottom)");
    expect(plainDecl(".chat")["padding-bottom"]).toBe("env(safe-area-inset-bottom)");
    expect(plainDecl('.app:not([data-tabbar="on"]) .list-col > .rows')["padding-bottom"]).toContain("env(safe-area-inset-bottom)");
    // The room belongs to the page's own list, not to every `.rows` below the shell (a modal's list has its own padding).
    for (const rule of rules.filter((r) => r.selectors.some((x) => /\.rows\b/.test(x)) && String(r.decl["padding-bottom"] ?? "").includes("env("))) {
      for (const selector of rule.selectors.filter((x) => /\.rows\b/.test(x))) expect(selector, selector).toMatch(/\.list-col\s*>\s*\.rows/);
    }
    expect(plainDecl(".rail")["padding-bottom"]).toContain("env(safe-area-inset-bottom)");
    // Once: with the tab bar below the list, the bar has the room (the list does not add it again).
    expect(rulesFor(rules, ".rows", null).every((r) => !String(r.decl["padding-bottom"] ?? "").includes("env("))).toBe(true);
    // And the overlay panel sits on the screen's bottom edge: its own body carries the room.
    expect(plainDecl(".side-col")["bottom"] ?? merged(rulesFor(rules, ".side-col", "(max-width: 1099px)")).bottom).toBe("0");
  });

  it("A: the sign-in page is a scrolling layer over the visible part, its card centred by auto margins (a tall card starts at the top, never centred out of reach)", () => {
    const page = plain(".auth-page");
    expect(page.position).toBe("fixed");
    expect(page.inset).toBe("0");
    expect(page["overflow-y"]).toBe("auto");
    expect(plain(".auth-card").margin).toBe("auto");
    expect(page["place-items"]).toBeUndefined();
    // Any single child is centred (the loading line, the crash fallback), not only a card; several things go in one stack.
    expect(plain(".auth-page > *").margin).toBe("auto");
    expect(plain(".auth-stack")["flex-direction"]).toBe("column");
    // The eye in a password box: a finger's width beside the words, and Edge's own eye does not stand next to it.
    expect(plain(".password-input .icon-btn").width).toBe("44px");
    expect(parseInt(plain(".password-input input")["padding-right"], 10)).toBeGreaterThanOrEqual(44);
    expect(plain(".password-input input::-ms-reveal").display).toBe("none");
    expect(plain(".auth-stack")["align-items"]).toBe("center");
  });

  it("A: the background covers whatever height is shown: a flat base colour under the gradient, no repeat", () => {
    const body = plain("body");
    expect(body["background-repeat"]).toBe("no-repeat");
    expect(body["background-color"]).toBeTruthy();
  });

  it("the page gradient is not `background-attachment: fixed` (not needed: the shell never scrolls the document; iOS paints it as scroll anyway. This does NOT claim to fix the blank band on the long forms)", () => {
    for (const rule of rules) expect(rule.decl["background-attachment"], rule.selectors.join(",")).not.toBe("fixed");
    expect(plain("body")["background-attachment"] ?? "scroll").toBe("scroll");
  });
});

describe("the phone's model sheet (the owner's selector's own, at most 600 px wide): the owner's ruling on its size", () => {
  it("at most 45 % of the height the selector measures of what is visible (--screen), all of it: its header, its sources, its search and its list", () => {
    expect(plain(".model-select .ams .ams-popup.ams-sheet.ams-multi")["max-height"]).toBe("calc(var(--screen, 100dvh) * 0.45)");
  });

  it("its placement is the selector's own: no rule of the page overrules it (no !important on any of its parts)", () => {
    const ours = rules.filter((r) => r.selectors.some((x) => x.includes(".model-select") && x.includes(".ams")));
    expect(ours.length).toBeGreaterThan(0);
    for (const r of ours) for (const [property, value] of Object.entries(r.decl)) expect(value, `${r.selectors.join(", ")} { ${property} }`).not.toMatch(/!important/);
  });
});

describe("M: the composite group avatar is one component whose layout depends only on its size", () => {
  const PLACING = ["transform", "margin", "position", "left", "right", "top", "bottom", "width", "height", "inset", "translate", "scale"];
  it("no rule from outside the component reaches the members it lays out (a descendant selector on .avatar or .avatar-img moves them out of their places)", () => {
    for (const rule of rules) {
      for (const selector of rule.selectors) {
        if (selector.startsWith(".group-avatar")) continue;
        // A descendant `.avatar` (with a space before it, not a child of the thing named) is any avatar below it — a composite's members too.
        if (!/\s\.avatar(-[\w-]+)?(?![\w-])/.test(selector.replace(/\s*>\s*/g, ">"))) continue;
        for (const property of PLACING) expect(rule.decl[property], `${selector} { ${property} }`).toBeUndefined();
      }
    }
  });

  it("the header scales the whole picture (its own box), as a direct child", () => {
    const header = rules.filter((r) => r.selectors.some((x) => x.includes(".chat-head") && x.includes("avatar")) && r.decl.transform);
    expect(header.length).toBeGreaterThan(0);
    for (const r of header) for (const selector of r.selectors.filter((x) => x.includes("avatar"))) expect(selector).toMatch(/\.chat-head\s*>\s*\./);
  });
});

describe("the folded sources' enlarged target (a touch screen, a narrow page) leaves 回复 its presses", () => {
  const TARGET = "(pointer: coarse), (max-width: 480px)";
  const under = (selector) => merged(rules.filter((r) => r.conditions.length === 1 && r.conditions[0] === TARGET && r.selectors.includes(selector)));

  it("the target exists only there, 44px high", () => {
    expect(under(".msg-lookups > .sources-toggle::before").height).toBe("44px");
    expect(rules.filter((r) => r.selectors.some((s) => s.includes(".sources-toggle::before"))).every((r) => r.conditions[0] === TARGET)).toBe(true);
  });

  it("回复 under a reply lies over it wherever the target is, whatever the pointer: drawn (a mouse, or the keyboard's focus on a touch screen) it is positioned and raised", () => {
    // Raised wherever the target is; on a touch screen it is positioned already (not drawn, absolute), so only its level is set.
    expect(under(".msg.theirs .msg-action")["z-index"]).toBe("2");
    expect(under(".msg.theirs .msg-action").position).toBeUndefined();
    // Drawn by the keyboard's focus (a touch screen makes it `static` then, which takes no level): positioned.
    expect(under(".msg.theirs .msg-action:focus-visible").position).toBe("relative");
    // Drawn for a mouse on a narrow page: positioned.
    const fine = merged(rules.filter((r) => r.conditions.length === 1 && r.conditions[0] === "(max-width: 480px) and (pointer: fine)" && r.selectors.includes(".msg.theirs .msg-action")));
    expect(fine.position).toBe("relative");
    // The rule it must beat on a touch screen, so this is not dead.
    expect(merged(rulesFor(rules, ".msg-action:focus-visible", COARSE)).position).toBe("static");
  });
});

describe("P: nothing makes the chat column wider than the screen", () => {
  it("iOS never inflates text on its own: the root fixes the text size adjustment (both properties)", () => {
    const html = plain("html");
    expect(html["-webkit-text-size-adjust"]).toBe("100%");
    expect(html["text-size-adjust"]).toBe("100%");
  });

  it("the message scroller clips sideways; everything under a bubble is capped at the column; the sources list is capped and its rows truncate", () => {
    expect(plain(".messages")["overflow-x"]).toBe("hidden");
    expect(plain(".msg-main > *")["max-width"]).toBe("100%");
    expect(plain(".msg-main > *")["min-width"]).toBe("0");
    expect(plain(".web-sources")["max-width"]).toBe("100%");
    expect(plain(".web-sources > li")["max-width"]).toBe("100%");
    for (const part of [".web-source-title", ".web-source-host"]) {
      const rule = plain(part);
      expect([rule.overflow, rule["text-overflow"], rule["white-space"]], part).toEqual(["hidden", "ellipsis", "nowrap"]);
    }
    expect(plain(".bubble")["overflow-wrap"]).toBe("anywhere");
  });

  it("the header's second line ends with an ellipsis, never cut by the buttons; the model's trigger gives way first", () => {
    const line = plain(".chat-title p");
    expect([line.overflow, line["text-overflow"], line["white-space"]]).toEqual(["hidden", "ellipsis", "nowrap"]);
    expect(merged(rulesFor(rules, ".chat-title p:has(> .model-select, > .head-model)", null)).overflow).toBe("hidden");
    expect(plain(".chat-title .chat-sub")["text-overflow"]).toBe("ellipsis");
  });
});

describe("Q: a media bubble", () => {
  it("is capped at the column like a picture, a highlight and a visible focus like a picture, a 44px download on touch", () => {
    expect(plain(".attachment-media")["max-width"]).toBe("100%");
    expect(plain(".attachment-media")["overflow"]).toBe("hidden");
    expect(rules.some((r) => r.selectors.some((x) => x.includes(".msg.flash") && x.includes(".attachment-media")))).toBe(true);
    expect(merged(rulesFor(rules, ".attachment-media :focus-visible", null))["outline-offset"]).toBe("-2px");
    const touchSave = rules.filter((r) => r.selectors.includes(".attachment-media .media-save") && r.conditions.some((c) => c.includes("pointer: coarse")));
    expect(touchSave.length).toBeGreaterThan(0);
    expect(touchSave[0].decl["min-height"]).toBe("44px");
  });
});

describe("N: the chat header gives the title the room (the three controls stay 44px targets, drawn without boxes and with no gap; the title may take two lines)", () => {
  const narrow = (selector) => merged(rulesFor(rules, selector, "(max-width: 860px)"));
  it("the controls beside the title: no gap between 44px targets, no box around each", () => {
    expect(narrow(".chat-head-actions").gap).toBe("0");
    const bare = narrow(".chat-head-actions .icon-btn.boxed");
    expect(bare.background).toBe("none");
    expect(bare["box-shadow"]).toBe("none");
    expect(bare["border-color"]).toBe("transparent");
    expect(px(narrow(".chat-head .icon-btn").width)).toBeGreaterThanOrEqual(44);
  });

  // (That what is drawn small takes a finger is measured on the page: e2e/touch-targets.spec.mjs.)
  it("a button, a menu's line and a box with its words are high enough on a touch screen", () => {
    const TOUCH = "(pointer: coarse), (max-width: 480px)";
    const touch = (selector) => merged(rulesFor(rules, selector, TOUCH));
    expect(px(touch(".check-field .check")["min-height"])).toBeGreaterThanOrEqual(40);
    expect(px(touch(".btn:not(.btn-sm)")["min-height"])).toBeGreaterThanOrEqual(40);
    // (A menu's entries touch one another: each is a finger tall itself.)
    expect(px(touch(".menu button")["min-height"])).toBeGreaterThanOrEqual(44);
    expect(px(touch(".memory-actions .icon-btn")["min-height"])).toBeGreaterThanOrEqual(44);
    expect(px(touch(".memory-add-vault")["min-height"])).toBeGreaterThanOrEqual(44);
  });

  it("通讯录: a note between the rows begins where they do; 添加成员 does not touch the member above it", () => {
    for (const cond of [undefined, "(pointer: coarse), (max-width: 480px)"]) {
      for (const rule of rulesFor(withSocial, ".rows-note", cond)) if (rule.padding) expect(rule.padding).toMatch(/^\d+px 20px/);
    }
    expect(px(merged(rulesFor(rules, ".member-rows + .stack-actions"))["margin-top"])).toBeGreaterThanOrEqual(12);
  });

  it("最近学到的: the note under the cards keeps off the last one (stronger than the room's own `> p`, which has no room above)", () => {
    expect(px(merged(rulesFor(withSocial, ".memory-room > .learned-scope"))["margin-top"])).toBeGreaterThanOrEqual(8);
  });

  it("the Agent form's bar hides the fields it stands over: their words do not show through between its own", () => {
    expect(merged(rulesFor(rules, ".form-bar")).background).toBe("var(--surface-solid)");
  });

  it("who asks for my Agent and until when is read whole in the contacts, on a second line when the buttons leave no room", () => {
    expect(merged(rulesFor(withSocial, ".social-row .row-preview"))).toMatchObject({ "white-space": "normal", "overflow-wrap": "anywhere" });
  });

  it("the × of what I am replying to takes a finger, an errand's chip and a quote's alike", () => {
    expect(merged(rulesFor(withSocial, ".reply-chip .icon-btn", null)).position).toBe("relative");
    expect(merged(rulesFor(withSocial, ".reply-chip .icon-btn::after", "(pointer: coarse), (max-width: 480px)")).inset).toBe("-9px");
  });

  it("会话资料 laid over a chat hides it: nothing of the messages shows through", () => {
    const over = merged(rulesFor(rules, ".side-col", "(max-width: 1099px)"));
    expect(over.position).toBe("absolute");
    expect(over.background).toBe("var(--surface-solid)");
  });

  it("a page zoomed until little width is left: the name of a chat and of a row has a line of its own, never squeezed to nothing", () => {
    const at = (width, selector) => merged(rulesFor(rules, selector, `(max-width: ${width}px)`));
    expect(at(279, ".chat-head")["flex-wrap"]).toBe("wrap");
    expect(at(279, ".chat-head .chat-title").flex).toBe("1 0 100%");
    expect(at(239, ".row-top")["flex-wrap"]).toBe("wrap");
    expect(at(239, ".row-top .row-name").flex).toBe("1 0 100%");
  });

  it("a phone on its side: the mark over the rail gives its height to the entries", () => {
    const side = rules.filter((r) => r.conditions.includes("(min-width: 641px) and (max-height: 430px)") && r.selectors.includes(".rail .brand-mark"));
    expect(side.map((r) => r.decl.display)).toEqual(["none"]);
  });

  it("the title wraps to two lines before it is cut with an ellipsis", () => {
    const title = narrow(".chat-title h2");
    expect(title["white-space"]).toBe("normal");
    expect(title["-webkit-line-clamp"]).toBe("2");
  });
});

describe("F, D: one gutter, a tab bar of the usual height", () => {
  const horizontal = (padding) => {
    const parts = padding.trim().split(/\s+/);
    return [parts[1] ?? parts[0], parts[3] ?? parts[1] ?? parts[0]];
  };
  it("F: a detail page on a phone has the same left and right gutter as the lists and their headers", () => {
    const list = horizontal(plain(".list-head").padding);
    const page = horizontal(merged(rulesFor(rules, ".page", "(max-width: 860px)")).padding);
    expect(page).toEqual(list);
    expect(horizontal(plain(".list-note").padding)).toEqual(list);
    expect(plain(".rows-label").padding).toContain(list[0]);
  });

  it("D: the tab bar is the usual 50px of controls (its home-indicator room is its own bottom padding), and its items keep 44px targets", () => {
    // (Its words' part grows with 字号; 16px at 标准.)
    expect(merged(rulesFor(rules, ":root", PHONE))["--tabbar"]).toBe("calc(34px + 1rem)");
    expect(phone(".rail").padding).toBe("0");
    expect(phone(".rail")["padding-bottom"]).toBe("env(safe-area-inset-bottom)");
    expect(phone(".rail-item")["min-height"]).toBe("44px");
  });
});
