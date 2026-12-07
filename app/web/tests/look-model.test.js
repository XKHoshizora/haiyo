// An Agent's look (形象, design 2026-12-07 §5-6) in the data layer and the courtesy shrink's arithmetic: the revision each reader may see
// (`lookRevisions`, absent on the wire = 0), set by every answer and push that names it; my own Agent's look as its record says it; and
// how a picked picture goes out (as it is, or drawn again at most 2048 on its long side).
import { describe, expect, it } from "vitest";
import * as M from "../src/data/model.js";
import { ownLookView } from "../src/data/viewmodel.js";
import { LOOK_TEXT, agentErrorText, lookReportErrorText } from "../src/data/errorTexts.js";
import { lookRevisionFor } from "../src/state/selectors.js";
import { LOOK_SIDE, MAX_LOOK_BYTES, lookShrinkPlan, pictureKind } from "../src/ui/avatarCrop.js";
import { AG1, AG2, ANN, PRINCIPALS, agentOf, agentPrincipal, syncOf } from "./fixtures.js";
import { parseCss, read, rulesFor } from "./css-rules.js";

const LOOK = (revision, fields = {}) => ({ revision, state: "shown", description: "", source: null, job: "idle", held: false, ...fields });
const withLook = (id, handle, name, lookRevision) => ({ ...agentPrincipal(id, handle, name), ...(lookRevision ? { lookRevision } : {}) });

describe("lookRevisions: the revision of each Agent's look this reader may see", () => {
  it("a sync says it for every Agent it names; absent is 0; a person is not looked at", () => {
    const s = M.applySync(M.initial(), syncOf([], [], [...PRINCIPALS, withLook(AG1, "a", "甲", 3), withLook(AG2, "b", "乙")]));
    expect(s.lookRevisions).toEqual({ [AG1]: 3, [AG2]: 0 });
    expect(lookRevisionFor(s, AG1)).toBe(3);
    expect(lookRevisionFor(s, AG2)).toBe(0);
    expect(lookRevisionFor(s, ANN)).toBe(0);
  });

  it("a later sync is the latest word for what it names (absent: 0 — removed, hidden or no longer mine to see); one it does not name keeps its", () => {
    let s = M.applySync(M.initial(), syncOf([], [], [...PRINCIPALS, withLook(AG1, "a", "甲", 3)]));
    s = M.applyLooks(s, [{ id: AG2, kind: "agent", lookRevision: 5 }]); // a card's
    s = M.applySync(s, syncOf([], [], [...PRINCIPALS, withLook(AG1, "a", "甲")]));
    expect(s.lookRevisions).toEqual({ [AG1]: 0, [AG2]: 5 });
  });

  it("a read's principals (history, search) replace each record whole: absent is 0", () => {
    let s = M.applySync(M.initial(), syncOf([], [], [...PRINCIPALS, withLook(AG1, "a", "甲", 2)]));
    s = M.applyPrincipals(s, { [AG1]: withLook(AG1, "a", "甲") });
    expect(s.lookRevisions[AG1]).toBe(0);
    s = M.applyPrincipals(s, [withLook(AG1, "a", "甲", 4)]);
    expect(s.lookRevisions[AG1]).toBe(4);
  });

  it("a look push sets it, 0 included; an avatar or handle push without it is 0 for an Agent held, and nothing for anyone else", () => {
    let s = M.applySync(M.initial(), syncOf([], [], [...PRINCIPALS, withLook(AG1, "a", "甲", 2)]));
    s = M.setLookRevision(s, AG1, 3);
    expect(lookRevisionFor(s, AG1)).toBe(3);
    s = M.setLookRevision(s, AG1, 0);
    expect(lookRevisionFor(s, AG1)).toBe(0);
    s = M.setLookRevision(s, AG1, 4);
    s = M.setLookRevision(s, AG1, undefined);
    expect(lookRevisionFor(s, AG1)).toBe(0);
    const before = s;
    expect(M.setLookRevision(s, ANN, undefined)).toBe(before);
    // (A bad number is none.)
    expect(lookRevisionFor(M.setLookRevision(s, AG1, -2), AG1)).toBe(0);
    expect(lookRevisionFor(M.setLookRevision(s, AG1, "7"), AG1)).toBe(0);
  });

  it("a card or a search answer names its Agents' looks; a page's own answer stands in only while nothing was heard", () => {
    let s = M.applyLooks(M.initial(), M.searchedEntries({ circle: [{ id: AG1, kind: "agent", lookRevision: 6 }, { id: ANN, kind: "human" }], exact: { agent: { id: AG2, kind: "agent" } } }));
    expect(s.lookRevisions).toEqual({ [AG1]: 6, [AG2]: 0 });
    expect(lookRevisionFor(s, AG1, 1)).toBe(6);
    expect(lookRevisionFor(M.initial(), AG1, 1)).toBe(1);
    expect(lookRevisionFor(M.initial(), AG1, undefined)).toBe(0);
    s = M.setLookRevision(s, AG1, 0);
    expect(lookRevisionFor(s, AG1, 6)).toBe(0);
  });

  it("my own Agent's record says its look (a private one too); a record that says nothing of a look leaves the revision as heard", () => {
    let s = M.applyAgent(M.initial(), agentOf(AG1, { look: LOOK(2, { state: "private", held: true }) }));
    expect(lookRevisionFor(s, AG1)).toBe(2);
    s = M.applyAgent(s, agentOf(AG1, { look: LOOK(3, { state: "none" }) }));
    expect(lookRevisionFor(s, AG1)).toBe(0);
    s = M.setLookRevision(s, AG1, 4);
    s = M.applyAgent(s, agentOf(AG1));
    expect(lookRevisionFor(s, AG1)).toBe(4);
    s = M.applyAgents(s, [agentOf(AG1, { look: null })]);
    expect(lookRevisionFor(s, AG1)).toBe(0);
  });

  it("an upload's or a removal's answer sets my Agent's look and its revision at once", () => {
    let s = M.applyAgent(M.initial(), agentOf(AG1, { look: null }));
    s = M.applyAgentLook(s, AG1, LOOK(1, { job: "queued" }));
    expect(s.agents[AG1].look).toEqual(LOOK(1, { job: "queued" }));
    expect(lookRevisionFor(s, AG1)).toBe(1);
    s = M.applyAgentLook(s, AG1, null);
    expect(s.agents[AG1].look).toBeNull();
    expect(lookRevisionFor(s, AG1)).toBe(0);
  });

  it("another account's sync forgets the looks heard before", () => {
    let s = M.applySync(M.initial(), syncOf([], [], [...PRINCIPALS, withLook(AG1, "a", "甲", 2)]));
    s = M.applyLooks(s, [{ id: AG2, kind: "agent", lookRevision: 9 }]);
    const other = { ...syncOf([], [], []), me: { id: "00000000-0000-4000-8000-00000000ffff", handle: "x", displayName: "X" } };
    expect(M.applySync(s, other).lookRevisions).toEqual({});
  });
});

describe("ownLookView: my Agent's look as the owner's view reads it", () => {
  it("null without a look; a takedown's hold without a picture is kept (its line is said)", () => {
    expect(ownLookView(null)).toBeNull();
    expect(ownLookView(undefined)).toBeNull();
    expect(ownLookView({ revision: 0, state: "shown" })).toBeNull();
    expect(ownLookView({ revision: 2, state: "gone" })).toBeNull();
    expect(ownLookView(LOOK(2, { state: "none", held: true }))).toEqual({ revision: 2, state: "none", picture: false, description: "", source: null, job: "idle", held: true, writer: false });
  });
  it("`writer` (看图重写 can be served now) only when the service says true (review finding 19)", () => {
    expect(ownLookView(LOOK(2, { writer: true })).writer).toBe(true);
    expect(ownLookView(LOOK(2, { writer: "yes" })).writer).toBe(false);
    expect(ownLookView(LOOK(2, { job: "no_model", writer: true }))).toMatchObject({ job: "no_model", writer: true });
  });
  it("a picture with its description, its source and its job; an unknown job reads idle", () => {
    expect(ownLookView(LOOK(5, { description: "黑发", source: "writer", job: "running" }))).toMatchObject({ revision: 5, picture: true, description: "黑发", source: "writer", job: "running" });
    expect(ownLookView(LOOK(5, { job: "dreaming", source: "someone" }))).toMatchObject({ job: "idle", source: null });
  });
});

describe("what a refusal of the look says", () => {
  const e = (code, reason = null) => ({ code, reason, status: 400 });
  it("the upload: the avatar's sentences for the look's own limits; anything else is the design's 「形象没有保存成功」", () => {
    expect(agentErrorText("look", e("invalid_request"))).toBe("形象需要是 PNG、JPEG、WebP 或 GIF 格式的图片。");
    expect(agentErrorText("look", e("image_too_large"))).toBe("图片太大（超过 4000 万像素），请换一张。");
    expect(agentErrorText("look", e("too_large"))).toBe("形象不能超过 8 MB。");
    expect(agentErrorText("look", e("internal"))).toBe("形象没有保存成功，请再试一次。");
    expect(agentErrorText("look", e("network_error"))).toBe("连不上服务，请检查网络后重试。");
    expect(agentErrorText("lookRemove", e("internal"))).toBe("形象没有移除成功，请再试一次。");
    // Replaced elsewhere since it was shown (review finding 6): nothing was taken away, and the new picture is to be looked at first.
    expect(agentErrorText("lookRemove", { code: "look_changed", status: 409 })).toBe("形象刚换过，没有移除，请看一下新的形象。");
  });
  it("看图重写 by the service's reason; a failed draft invites writing by hand", () => {
    expect(agentErrorText("lookDraft", e("look_draft_unavailable", "no_model"))).toBe(LOOK_TEXT.noModel);
    expect(agentErrorText("lookDraft", e("look_draft_unavailable", "no_budget"))).toBe(LOOK_TEXT.noBudget);
    expect(agentErrorText("lookDraft", e("look_draft_unavailable", "no_look"))).toBe(LOOK_TEXT.gone);
    expect(agentErrorText("lookDraft", e("look_draft_failed"))).toBe(LOOK_TEXT.failed);
    // (Any other action's generic sentence is unchanged.)
    expect(agentErrorText("pause", e("internal"))).toBe("操作没有成功，请稍后再试。");
  });
  it("the report: a picture gone is said so", () => {
    expect(lookReportErrorText(e("not_found"))).toBe("这张形象已经不在了，不用再举报。");
    expect(lookReportErrorText(e("rate_limited"))).toBe("举报太频繁了，请稍等一分钟再试。");
  });
});

describe("the look's stylesheet", () => {
  const z = (rules, selector) => Number(Object.assign({}, ...rulesFor(rules, selector, null).map((r) => r.decl))["z-index"]);
  it("a dialog opened from the viewer (举报这张形象) stands above the viewer, and under the toast", () => {
    const rules = parseCss(`${read("src/styles.css")}\n${read("src/styles/look.css")}`);
    expect(z(rules, ".viewer ~ .modal-backdrop")).toBeGreaterThan(z(rules, ".viewer"));
    expect(z(rules, ".viewer ~ .modal-backdrop")).toBeLessThan(z(rules, ".toast-region"));
    expect(z(rules, ".modal-backdrop")).toBeLessThan(z(rules, ".viewer"));
  });
  it("is loaded with the app's others", () => {
    expect(read("src/main.jsx")).toContain('import "./styles/look.css";');
  });
});

describe("the courtesy shrink (design §3): how a picked picture goes out", () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]);
  const ascii = (text) => Uint8Array.from([...text].map((c) => c.charCodeAt(0)));

  it("knows the four kinds the service takes by their first bytes, and nothing else", () => {
    expect(pictureKind(png)).toBe("png");
    expect(pictureKind(jpeg)).toBe("jpeg");
    expect(pictureKind(ascii("GIF89a...."))).toBe("gif");
    expect(pictureKind(ascii("RIFF....WEBPVP8 "))).toBe("webp");
    expect(pictureKind(ascii("....ftypheic"))).toBeNull();
    expect(pictureKind(ascii("BM......"))).toBeNull();
    expect(pictureKind(new Uint8Array(0))).toBeNull();
  });

  it("a PNG, JPEG, WebP or GIF within 2048 on its long side and 8 MB goes as it was picked", () => {
    expect(LOOK_SIDE).toBe(2048);
    expect(MAX_LOOK_BYTES).toBe(8 * 1024 * 1024);
    expect(lookShrinkPlan({ kind: "png", size: { width: 2048, height: 1200 }, bytes: 3_000_000 })).toEqual({ as: "picked" });
    expect(lookShrinkPlan({ kind: "jpeg", size: { width: 900, height: 2048 }, bytes: MAX_LOOK_BYTES })).toEqual({ as: "picked" });
  });

  it("anything larger, heavier or of another kind is drawn again at most 2048 on its long side: WebP first, PNG kept for a picture that can be transparent, JPEG last", () => {
    expect(lookShrinkPlan({ kind: "png", size: { width: 2049, height: 100 }, bytes: 10 })).toEqual({ as: "shrunk", side: 2048, types: ["image/webp", "image/png", "image/jpeg"] });
    expect(lookShrinkPlan({ kind: "jpeg", size: { width: 4000, height: 3000 }, bytes: 4_000_000 })).toEqual({ as: "shrunk", side: 2048, types: ["image/webp", "image/jpeg"] });
    expect(lookShrinkPlan({ kind: "webp", size: { width: 1000, height: 1000 }, bytes: MAX_LOOK_BYTES + 1 }).as).toBe("shrunk");
    // A phone's HEIC (no kind the service takes) and a picture whose size the header does not say.
    expect(lookShrinkPlan({ kind: null, size: { width: 800, height: 600 }, bytes: 100 })).toEqual({ as: "shrunk", side: 2048, types: ["image/webp", "image/jpeg"] });
    expect(lookShrinkPlan({ kind: "gif", size: null, bytes: 100 }).types).toEqual(["image/webp", "image/png", "image/jpeg"]);
  });
});
