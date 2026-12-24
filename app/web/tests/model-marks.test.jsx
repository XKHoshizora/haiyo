// @vitest-environment jsdom
// The marks of a model (src/ui/ModelMarks.jsx): the abilities the product uses (看图, 思考, 工具) in a fixed order, money first
// as text, nothing for what a model lacks, and a mark states only a known fact. On a page's rows (the provider pages) each ability
// mark holds its word AND its icon and the stylesheet shows the word; in the model picker (the owner's selector) the marks are the
// words under a model's name (pages/ModelSelect.jsx `rowDescription`). No layout runs in jsdom: the DOM and the rules are pinned
// here, the real layout is tested in e2e/modeltags.spec.mjs.
import React from "react";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { ModelSelect, rowDescription } from "../src/pages/ModelSelect.jsx";
import { modelChoices, pickerGroups } from "../src/pages/ModelPicker.jsx";
import { ABILITIES, ModelMarks, abilityMarks } from "../src/ui/ModelMarks.jsx";
import { parseCss, read, rulesFor } from "./css-rules.js";
import { pickerPanel, pickerRow, rowMarks, rowName, rowNote, typeInPicker } from "./model-select-helpers.js";

afterEach(cleanup);

const STATE = {
  siteModels: [
    { id: "all", label: "全能", tier: "paid", vision: true, pdf: true, reasoning: ["low", "high"], tools: true },
    { id: "bare", label: "素的", tier: "free", vision: false, pdf: false, reasoning: [], tools: false },
    { id: "silent", label: "没说的", tier: "free", vision: false, pdf: false, reasoning: [] },
  ],
  providers: {
    p1: {
      id: "p1",
      name: "DerpSeek",
      models: [
        { name: "deepseek-v4-flash-vision-exp", vision: true, pdf: false, reasoning: true, contextTokens: 64000, tools: true },
        { name: "deepseek-v4-flash", vision: false, pdf: false, reasoning: false, contextTokens: 64000 },
        // What the catalogue reports beside what is stored (the service's `reportedTools`, and what the model takes and answers with).
        { name: "deepseek-chat", vision: false, pdf: false, reasoning: false, contextTokens: 64000, reportedTools: true },
        { name: "qwen-plus", vision: false, pdf: false, reasoning: true, contextTokens: 64000, tools: false, reportedTools: true },
        { name: "qwen-omni-turbo", vision: true, pdf: false, reasoning: false, contextTokens: 64000, tools: true, reportedTools: true, audioIn: true, videoIn: true, audioOut: true },
      ],
    },
  },
  providerDefaults: { contextTokens: 16000, maxOutputTokens: 2048 },
};
const groupsOf = () => pickerGroups({ choices: modelChoices(STATE), modelsKnown: true, providersKnown: true });
const openPicker = () => {
  render(<ModelSelect label="模型" groups={groupsOf()} onChange={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: "模型" }));
};
const row = (name) => pickerRow(name);
/** The marks of a row in the picker, in order (each one's word). */
const marksUnder = (name) => rowMarks(row(name));
/** The real marks of an element (a gap that only keeps a column's room is not one). */
const marks = (el) => [...el.querySelectorAll(".model-mark:not(.model-gap)")];
const wordsOf = (el) => marks(el).map((m) => m.querySelector(".model-mark-text")?.textContent ?? m.textContent);

describe("ModelMarks", () => {
  it("看图 + 思考 + 工具: three marks in a fixed order whatever order they come in, after the money", () => {
    const { container } = render(<ModelMarks marks={["tools", "reasoning", "vision", "paid"]} />);
    expect(wordsOf(container)).toEqual(["需余额", "看图", "思考", "工具"]);
    expect(within(container).getAllByRole("img").map((m) => m.getAttribute("aria-label"))).toEqual(["看图", "思考", "工具"]);
  });

  it("a model with none shows none (and no placeholder)", () => {
    const { container } = render(<ModelMarks marks={[]} />);
    expect(container.querySelectorAll(".model-mark, .model-gap")).toHaveLength(0);
    expect(container.textContent).toBe("");
  });

  it("each ability mark holds its word and its icon (the stylesheet shows one of them), and a title that says it in full; the money is text only", () => {
    const { container } = render(<ModelMarks marks={["free", "vision", "reasoning", "tools"]} />);
    const all = marks(container);
    expect(all.map((m) => m.getAttribute("title"))).toEqual([null, "能看图片", "支持思考", "会用工具（查聊天记录、看文件）"]);
    expect(all.map((m) => m.querySelector("svg") !== null)).toEqual([false, true, true, true]);
    expect(all.map((m) => m.querySelector(".model-mark-text")?.textContent ?? null)).toEqual([null, "看图", "思考", "工具"]);
    expect(all[0].textContent).toBe("免费");
    // The icon is decoration (the mark has its name), the word is not read twice.
    expect(all[1].querySelector("svg").getAttribute("aria-hidden")).toBe("true");
    expect(all[1].querySelector(".model-mark-text").getAttribute("aria-hidden")).toBe("true");
  });

  it("the shared tracks keep the columns aligned without copies of missing marks", () => {
    const { container } = render(<ModelMarks marks={["free", "tools"]} columns={["price", "vision", "reasoning", "tools"]} decorative />);
    const cells = [...container.querySelectorAll("[data-col]")];
    expect(cells.map((c) => c.dataset.col)).toEqual(["price", "tools"]);
    expect(cells[1].style.gridColumn).toBe("4");
    expect(container.querySelector(".model-gap")).toBeNull();
  });

  it("five marks leave room for the name, keep audio visible and say the full set on the row", () => {
    const marks = ["free", "vision", "reasoning", "tools", "audioIn"];
    render(<ModelSelect label="模型" groups={[{ id: "g", label: "组", empty: "无", options: [{ key: "a", name: "甲", marks }] }]} onChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "模型" }));
    const option = row("甲");
    expect(option.querySelector(".model-more").textContent).toBe("+2");
    expect(option.querySelector('[aria-label="听语音"]')).not.toBeNull();
    expect(option.title).toContain("甲");
    for (const word of ["免费", "看图", "思考", "工具", "听语音"]) {
      expect(option.title).toContain(word);
      expect(option.getAttribute("aria-label")).toContain(word);
    }
    expect(pickerPanel().querySelector(".model-legend").textContent).toContain("听语音");
  });
});

describe("the price column", () => {
  it("every price chip carries the longest price word as its sizer, so the column is one width whichever word a row has", () => {
    const { container } = render(
      <>
        <ModelMarks marks={["free"]} columns={["price"]} />
        <ModelMarks marks={["paid"]} columns={["price"]} />
        <ModelMarks marks={[]} columns={["price"]} />
      </>,
    );
    expect([...container.querySelectorAll('[data-col="price"]')].map((c) => c.dataset.sizer)).toEqual(["不花点数", "不花点数"]);
    const rules = parseCss(read("src/styles.css"));
    const decl = Object.assign({}, ...rulesFor(rules, '.model-mark[data-col="price"]::after', null).map((r) => r.decl));
    expect(decl).toMatchObject({ content: "attr(data-sizer)", visibility: "hidden" });
    // The word is an element in the same grid cell as the sizer (a bare text node would fall to a second row under it: the chip empty, the word below).
    const word = container.querySelector('.model-mark-free[data-col="price"] > .model-price-word');
    expect(word?.textContent).toBe("免费");
    // No price chip holds a bare text node (only an element can be given the cell).
    for (const chip of container.querySelectorAll('[data-col="price"]')) expect([...chip.childNodes].filter((n) => n.nodeType === 3)).toEqual([]);
    expect(Object.assign({}, ...rulesFor(rules, '.model-mark[data-col="price"] > .model-price-word', null).map((r) => r.decl))).toMatchObject({ "grid-area": "1 / 1" });
    expect(Object.assign({}, ...rulesFor(rules, '.model-mark[data-col="price"]::after', null).map((r) => r.decl))).toMatchObject({ "grid-area": "1 / 1" });
    // (And no minimum width of its own to stand in for it.)
    expect(read("src/styles.css")).not.toMatch(/data-col="price"\][^{]*\{[^}]*min-width/);
  });
});

describe("the table of marks", () => {
  const ALL_TRUE = { vision: true, reasoning: true, tools: true, pdf: true, audioIn: true, videoIn: true, imageOut: true, videoOut: true, audioOut: true };

  it("holds the whole vocabulary, each with its word, name and icon; 看图, 思考, 工具 and 听语音 are shown now", () => {
    expect(ABILITIES.map((a) => [a.kind, a.text, a.shown])).toEqual([
      ["vision", "看图", true],
      ["reasoning", "思考", true],
      ["tools", "工具", true],
      ["audioIn", "听语音", true],
      ["videoIn", "看视频", false],
      ["pdf", "读 PDF", false],
      ["imageOut", "画图", false],
      ["videoOut", "生成视频", false],
      ["audioOut", "生成语音", false],
    ]);
    for (const a of ABILITIES) expect([typeof a.title, typeof a.Icon, typeof a.from], a.kind).toEqual(["string", "object", "function"]);
  });

  it("a mark states only a known fact: every row reads true only from its own field being exactly true (absent, null, 'true', 1 are no)", () => {
    expect(abilityMarks({})).toEqual([]);
    for (const a of ABILITIES) {
      expect(a.from({}), `${a.kind} absent`).toBe(false);
      expect(a.from({ [a.kind]: null }), `${a.kind} null`).toBe(false);
      expect(a.from({ [a.kind]: "true" }), `${a.kind} text`).toBe(false);
      expect(a.from({ [a.kind]: 1 }), `${a.kind} number`).toBe(false);
      expect(a.from({ [a.kind]: false }), `${a.kind} false`).toBe(false);
      expect(a.from({ [a.kind]: true }), `${a.kind} true`).toBe(true);
    }
    expect(abilityMarks({ tools: true })).toEqual(["tools"]);
  });

  it("工具, the one rule, here and nowhere else: stored true, yes; stored false, never; nothing stored, what the catalogue reports", () => {
    const tools = ABILITIES.find((a) => a.kind === "tools").from;
    const cases = [
      [{ tools: true }, true],
      [{ tools: true, reportedTools: true }, true],
      [{ tools: false }, false],
      // A failure found, or its owner's word, wins over the catalogue.
      [{ tools: false, reportedTools: true }, false],
      [{ reportedTools: true }, true],
      [{}, false],
      // Only exactly true reports: the service sends `reportedTools` as true or not at all.
      [{ reportedTools: false }, false],
      [{ reportedTools: "true" }, false],
      [{ reportedTools: 1 }, false],
      [{ reportedTools: null }, false],
    ];
    for (const [model, shown] of cases) expect([JSON.stringify(model), tools(model)]).toEqual([JSON.stringify(model), shown]);
    expect(abilityMarks({ reportedTools: true })).toEqual(["tools"]);
    expect(abilityMarks({ tools: false, reportedTools: true, vision: true })).toEqual(["vision"]);
  });

  it("the names of what the catalogue reports are one list (data/reported.js): the table, the provider's models, the site's and a listed row all read it, and none spells the names again", async () => {
    const shared = await import("../src/data/reported.js");
    const marks = await import("../src/ui/ModelMarks.jsx");
    expect(shared.REPORTED).toEqual(["reportedTools", "audioIn", "videoIn", "imageOut", "videoOut", "audioOut", "alwaysThinks"]);
    expect(Object.isFrozen(shared.REPORTED)).toBe(true);
    expect(marks.REPORTED).toBe(shared.REPORTED);
    expect(marks.reportedOf).toBe(shared.reportedOf);
    expect(shared.reportedOf({ reportedTools: true, audioIn: "true", videoOut: true, tools: true, name: "m" })).toEqual({ reportedTools: true, videoOut: true });
    expect(shared.reportedOf(undefined)).toEqual({});
    // The two data files that keep the fields import the list; a seventh name is added in one place.
    for (const file of ["src/data/model.js", "src/data/actions.js"]) {
      const text = read(file);
      expect([file, /from "\.\/reported\.js"/.test(text), /"(?:audioIn|videoIn|imageOut|videoOut|audioOut)"/.test(text)]).toEqual([file, true, false]);
    }
  });

  it("the reserved rows read the fields the service now carries (videoIn, pdf, imageOut, videoOut, audioOut) and are still not drawn", () => {
    const MEDIA = { videoIn: "videoIn", pdf: "pdf", imageOut: "imageOut", videoOut: "videoOut", audioOut: "audioOut" };
    for (const [kind, field] of Object.entries(MEDIA)) {
      const row = ABILITIES.find((a) => a.kind === kind);
      expect([kind, row.shown, row.from({ [field]: true }), row.from({})]).toEqual([kind, false, true, false]);
    }
    const everything = { audioIn: true, videoIn: true, pdf: true, imageOut: true, videoOut: true, audioOut: true, reportedTools: true };
    expect(abilityMarks(everything)).toEqual(["tools", "audioIn"]);
    const { container } = render(<ModelMarks marks={abilityMarks(everything)} />);
    expect(wordsOf(container)).toEqual(["工具", "听语音"]);
  });

  it("a reserved row never renders (nor is it said under a model's name in the picker), even when the model's data says it is true", () => {
    expect(abilityMarks(ALL_TRUE)).toEqual(["vision", "reasoning", "tools", "audioIn"]);
    const { container } = render(<ModelMarks marks={Object.keys(ALL_TRUE)} />);
    expect(wordsOf(container)).toEqual(["看图", "思考", "工具", "听语音"]);
    expect(container.textContent).not.toMatch(/PDF|生成语音|视频|画图/);
    render(<ModelSelect label="模型" groups={[{ id: "g", label: "组", empty: "无", options: [{ key: "a", name: "甲", marks: Object.keys(ALL_TRUE) }] }]} onChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "模型" }));
    expect(marksUnder("甲")).toEqual(["看图", "思考", "工具", "听语音"]);
  });

  it("flipping `shown` on one row draws it, in table order, with its accessible name (and puts it in the legend); flipped back, it is gone", () => {
    const row2 = ABILITIES.find((a) => a.kind === "pdf");
    row2.shown = true;
    try {
      const { container } = render(<ModelMarks marks={["tools", "pdf", "vision"]} />);
      expect(wordsOf(container)).toEqual(["看图", "工具", "读 PDF"]);
      expect(within(container).getByRole("img", { name: "读 PDF" }).getAttribute("title")).toBe("能直接读 PDF");
      expect(abilityMarks({ pdf: true })).toEqual(["pdf"]);
    } finally {
      row2.shown = false;
    }
    cleanup();
    const { container } = render(<ModelMarks marks={["tools", "pdf", "vision"]} />);
    expect(wordsOf(container)).toEqual(["看图", "工具"]);
  });
});

describe("the picker's rows (the words under a model's name)", () => {
  it("a provider model that can see (deepseek-v4-flash-vision-exp) is marked 看图; one that says nothing has no mark", () => {
    openPicker();
    expect(marksUnder("deepseek-v4-flash-vision-exp")).toEqual(["看图", "思考", "工具"]);
    expect(marksUnder("deepseek-v4-flash")).toEqual([]);
    expect(rowName(row("deepseek-v4-flash-vision-exp"))).toBe("deepseek-v4-flash-vision-exp");
  });

  it("a provider model with nothing stored that the catalogue reports is marked 工具; one stored false is not, whatever is reported; audio follows the service", () => {
    openPicker();
    expect(marksUnder("deepseek-chat")).toEqual(["工具"]);
    expect(marksUnder("qwen-plus")).toEqual(["思考"]);
    expect(marksUnder("qwen-omni-turbo")).toEqual(["看图", "工具", "听语音"]);
  });

  it("a site model says who processes it (the service's vendor) under its name in the picker, and is found by it; one at no named vendor says nothing", () => {
    const state = {
      ...STATE,
      siteModels: [
        { id: "zhipu_zai/glm", label: "GLM", tier: "free", vision: false, pdf: false, reasoning: [], tools: true, vendor: "Zhipu AI" },
        { id: "other/relayed", label: "Relayed", tier: "free", vision: false, pdf: false, reasoning: [], tools: true },
      ],
      providers: {},
    };
    const [choice] = modelChoices(state).site;
    expect(choice.terms.includes("zhipu ai")).toBe(true);
    render(<ModelSelect label="模型" groups={pickerGroups({ choices: modelChoices(state), modelsKnown: true, providersKnown: true })} onChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "模型" }));
    expect([rowNote(pickerRow("GLM")), rowNote(pickerRow("Relayed"))]).toEqual(["由 Zhipu AI 处理", ""]);
  });

  it("a site model keeps its own boolean tools (the operator's word); audio is the server's answer too", () => {
    const state = { ...STATE, siteModels: [{ id: "omni", label: "Omni", tier: "free", vision: true, pdf: false, reasoning: [], tools: false, audioIn: true, videoOut: true }], providers: {} };
    expect(modelChoices(state).site[0].marks).toEqual(["free", "vision", "audioIn"]);
    const video = ABILITIES.find((a) => a.kind === "videoOut");
    video.shown = true;
    try {
      expect(modelChoices(state).site[0].marks).toEqual(["free", "vision", "audioIn", "videoOut"]);
    } finally {
      video.shown = false;
    }
  });

  it("工具 only where the model's own field says true: a site model the operator says can, yes; one saying false or nothing, no", () => {
    openPicker();
    expect(marksUnder("全能")).toEqual(["需余额", "看图", "思考", "工具"]);
    expect(marksUnder("素的")).toEqual(["免费"]);
    expect(marksUnder("没说的")).toEqual(["免费"]);
  });

  it("in the picker the marks are icons (the money its word), in the table's order whatever order they come in, named by their words; under a name only why a row cannot be chosen", () => {
    render(<ModelSelect label="模型" groups={[{ id: "g", label: "组", empty: "无", options: [{ key: "a", name: "甲", marks: ["tools", "vision", "free"] }] }]} onChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "模型" }));
    expect(marksUnder("甲")).toEqual(["免费", "看图", "工具"]);
    expect(row("甲").querySelector('.model-mark[aria-label="看图"] svg')).not.toBeNull();
    expect(pickerPanel().querySelector(".model-legend").textContent).toBe("看图工具");
    expect(rowDescription({ name: "x", marks: ["tools", "vision", "free"] })).toBeUndefined();
    expect(rowDescription({ name: "x", marks: ["vision"], disabled: true, reason: "上下文太小" })).toBe("上下文太小");
    // A site model says who processes what is said to it.
    expect(rowDescription({ name: "x", marks: ["free"], processor: "Zhipu AI" })).toBe("由 Zhipu AI 处理");
  });

  it("the money only where a site model has a price: a provider's rows never say one", () => {
    openPicker();
    expect(marksUnder("素的")[0]).toBe("免费");
    expect(marksUnder("deepseek-v4-flash-vision-exp")).not.toContain("免费");
  });

  it("search narrows the rows by what is typed, across every group", () => {
    openPicker();
    typeInPicker("素的");
    expect(rowName(row("素的"))).toBe("素的");
    typeInPicker("vision-exp");
    expect(marksUnder("deepseek-v4-flash-vision-exp")).toEqual(["看图", "思考", "工具"]);
  });
});

describe("the stylesheet", () => {
  const rules = parseCss(read("src/styles.css"));
  const decl = (selector, condition = null) => Object.assign({}, ...rulesFor(rules, selector, condition).map((r) => r.decl));

  it("on a page's rows: the word and not the icon", () => {
    expect(decl(".model-mark-icon")).toMatchObject({ display: "none" });
  });

  it("the marks never shrink or wrap; no mark has a fixed width", () => {
    expect(decl(".model-marks")).toMatchObject({ flex: "none" });
    expect(decl(".model-mark")).toMatchObject({ "white-space": "nowrap" });
    const css = read("src/styles.css").replace(/\/\*[\s\S]*?\*\//g, "");
    const block = css.slice(css.indexOf("\n.model-marks {"), css.indexOf("\n.model-marks-row {"));
    expect(block).not.toMatch(/(^|[^-])width:\s*\d+px/);
  });
});
