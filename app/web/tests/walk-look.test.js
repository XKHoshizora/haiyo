// What a walk through the app at 360, 768 and 1440 px found drawn wrong, held by the stylesheets (no CSS engine runs in jsdom: the rules
// themselves are read, tests/css-rules.js): a line glued to the button above it, 复制 standing over a line of code on a touch screen, a
// failed reply's notice centred under its icon, 移除 dropped under a long name, an Agent's status cut to 「可回」, and controls a finger
// cannot quite reach (the composer's tools, a page's 返回, a dialog's ×, a row's buttons).
import { describe, expect, it } from "vitest";
import { parseCss, px, read, rulesFor, stylesheet } from "./css-rules.js";

const rules = stylesheet();
const others = parseCss(read("src/styles/others.css"));
const merged = (list) => list.map((r) => r.decl).reduce((all, d) => ({ ...all, ...d }), {});
const at = (selector, condition) => merged(rulesFor(rules, selector, condition));
const TOUCH = "(pointer: coarse), (max-width: 480px)";

describe("the account screens", () => {
  it("keep the card's own line under the form 12px from the button, as the links below it are", () => {
    expect(at(".auth-card > p.muted", null)["margin-top"]).toBe("12px");
    expect(at(".btn.auth-submit", null)["margin-top"]).toBe("12px");
    expect(at(".auth-foot", null)["margin-top"]).toBe("12px");
  });
});

describe("a block of code without a hover", () => {
  it("shows 复制", () => {
    expect(at(".md-copy", "(hover: none)").opacity).toBe("1");
  });

  it("keeps the code's own top where there is no 复制 (a diagram's source)", () => {
    expect(rules.some((r) => r.selectors.includes(".md-code > pre") && r.decl["padding-top"])).toBe(false);
  });
});

describe("a notice in the timeline", () => {
  it("reads from its icon's side like every other notice, not centred under it", () => {
    expect(at(".msg-system", null)["text-align"]).toBe("center");
    expect(at(".msg-system .notice", null)["text-align"]).toBe("start");
  });
});

describe("a member row whose face and name are one button", () => {
  it("lets a long name wrap inside the button and keeps 移除 beside it on a narrow page", () => {
    expect(at(".member-rows .member-open", "(max-width: 860px)")["flex-basis"]).toBe("7.5rem");
  });
});

describe("a line one types in, on a touch screen", () => {
  const tall = rules.filter((r) => r.conditions.length === 1 && r.conditions[0] === TOUCH && r.decl["min-height"] === "44px");
  it("is a finger's 44px high: one rule for every input that takes text, every choice, and the model's button among the fields", () => {
    const one = tall.find((r) => r.selectors.includes("select"));
    expect(one).toBeTruthy();
    const input = one.selectors.find((s) => s.startsWith("input"));
    // (What is not typed in keeps its own size.)
    for (const kind of ["checkbox", "radio", "range", "file", "button", "submit"]) expect(input).toContain(`:not([type="${kind}"])`);
    expect(input).not.toMatch(/search|time|date|password/);
    expect(one.selectors).toEqual(expect.arrayContaining([".select-trigger", ".field > .model-select .ams-trigger"]));
    // It comes after every rule that sets one of them lower, and none of those is `!important`.
    for (const s of [".field > .model-select .ams-trigger", ".select-trigger"]) for (const r of rulesFor(rules, s, null)) expect(r.order, s).toBeLessThan(one.order);
  });

  it("a search box's frame is as high as its line, with its border", () => {
    for (const s of [".search", ".chat-search"]) {
      expect(at(s, TOUCH)["min-height"], s).toBe("46px");
      expect(rulesFor(rules, s, TOUCH)[0].order).toBeGreaterThan(rulesFor(rules, s, null)[0].order);
    }
  });
});

describe("a dialog whose title is a person's name", () => {
  it("lets a name of forty wide letters wrap, so that the × keeps its place on a narrow phone", () => {
    expect(at(".modal-head h2", null)).toMatchObject({ "min-width": "0", "overflow-wrap": "anywhere" });
    expect(at(".modal-head .icon-btn", null).flex).toBe("none");
    // 「{name}的 Agent」 under it: the same name, or the sheet would scroll sideways.
    expect(at(".modal-body h3", null)["overflow-wrap"]).toBe("anywhere");
  });
});

describe("my Agents' list", () => {
  const rule = (selector) => merged(others.filter((r) => r.conditions.length === 0 && r.selectors.includes(selector)));
  it("lets a long name give way down to its six characters before its status tag gives any", () => {
    const name = rule(".agent-rows .row-top .row-name");
    expect(name["min-width"]).toBe("min(6em, 50%)");
    const [, shrink] = name.flex.split(/\s+/).map(Number);
    const [, tagShrink] = rule(".agent-rows .row-top .tag").flex.split(/\s+/).map(Number);
    expect(shrink).toBeGreaterThanOrEqual(100 * tagShrink);
  });

  it("cuts a tag that must give way with an ellipsis: a box of text, its line the tag's height inside its border", () => {
    const tag = rule(".agent-rows .row-top .tag");
    expect(tag).toMatchObject({ display: "inline-block", "text-overflow": "ellipsis", "white-space": "nowrap", overflow: "hidden" });
    expect(px(at(".tag", null)["min-height"]) - 2).toBe(px(tag["line-height"]));
  });
});

describe("what a finger presses on a touch screen or a narrow page", () => {
  it("reaches the composer's tools at 44px: a ring of 7px round their drawn 30px, 14px between them so that the rings meet without overlapping", () => {
    const drawn = parseFloat(at(".composer-tools > .icon-btn", null).width);
    expect(drawn).toBe(30);
    const ring = at(".composer-tools > .icon-btn::after", TOUCH);
    expect(ring).toMatchObject({ content: '""', position: "absolute", inset: "-7px" });
    // Its lower edge passes over the strip that resizes the box: the ring is above the strip, so a tap there is the tool's, not nothing.
    expect(Number(ring["z-index"])).toBeGreaterThan(Number(at(".composer-resize", null)["z-index"]));
    expect(drawn + 14).toBe(44);
    expect(at(".composer-tools", TOUCH).gap).toBe("14px");
    expect(at(".composer-tools > .icon-btn", TOUCH).position).toBe("relative");
    expect(merged(rules.filter((r) => r.conditions.includes(TOUCH) && r.selectors.includes(".composer-tools .menu-anchor > .icon-btn::after"))).inset).toBe("-7px");
  });

  it("reaches the × that ends a line at 44px, as far as it is drawn smaller: the row keeps its height", () => {
    for (const row of [".chat-search", ".group-notice", ".emoji-heading", ".proposal-about-row", ".notify-bar"]) expect(at(`${row} .icon-btn`, TOUCH), row).toEqual({});
    const close = ":is(.chat-search, .group-notice, .emoji-heading, .proposal-about-row, .notify-bar) > .icon-btn";
    expect(at(close, TOUCH).position).toBe("relative");
    expect(at(`${close}::after`, TOUCH)).toMatchObject({ content: '""', position: "absolute", inset: "min(0px, calc(50% - 22px))" });
  });

  it("reaches the filter pills and a page's tabs at 44px: drawn 34px, a 5px ring above and below, inside the row's own padding (the row scrolls sideways: a ring outside it would be cut and make it scroll)", () => {
    expect(at(".pills button", null)["min-height"]).toBe("34px");
    expect(at(".pills button::after", TOUCH)).toMatchObject({ content: '""', position: "absolute", inset: "-5px 0" });
    expect(at(".pills button", TOUCH).position).toBe("relative");
    const row = at(".page .pills", TOUCH);
    expect(row).toMatchObject({ "padding-top": "5px", "margin-top": "-5px" });
    expect(at(".pills", TOUCH)).toMatchObject({ "padding-top": "5px", "margin-top": "-5px" });
    // Below, the row's own bottom padding (12px in a list, 10px on a page) holds the ring.
    expect(parseFloat(at(".pills", null).padding.split(/\s+/)[2])).toBeGreaterThanOrEqual(5);
    expect(parseFloat(at(".page .pills", null).padding.split(/\s+/)[2])).toBeGreaterThanOrEqual(5);
  });

  it("keeps the rings 思考过程 and the errand card's chips and links already have", () => {
    expect(at(".thinking > summary::before", TOUCH).height).toBe("44px");
    const social = parseCss(read("src/styles/social.css"));
    const ring = (selector) => merged(social.filter((r) => r.conditions.includes(TOUCH) && r.selectors.includes(selector)));
    for (const selector of [".errand-counter::before", ".errand-foot .text-link::after", ".errand-line .text-link::after"]) expect(ring(selector)["min-height"], selector).toBe("44px");
  });

  it("makes a page's 返回, a dialog's, the details panel's and a notice's × and the buttons of the rows meant (members, blocks, a request) 44px", () => {
    expect(at(".back", TOUCH)["min-height"]).toBe("44px");
    expect(at(".modal-head .icon-btn", TOUCH)).toMatchObject({ width: "44px", height: "44px" });
    expect(at(".side-head .icon-btn", TOUCH)).toMatchObject({ width: "44px", height: "44px" });
    expect(at(".notice-actions > .icon-btn", TOUCH)).toMatchObject({ width: "44px", height: "44px" });
    expect(at(":is(.blocks-rows, .people-rows, .rel-rows) .member-actions .btn", TOUCH)["min-height"]).toBe("44px");
    // (Not every row's: the provider page's, the look field's and the sync list's keep their sizes.)
    expect(rules.some((r) => r.conditions.includes(TOUCH) && r.selectors.includes(".member-actions .btn"))).toBe(false);
  });
});
