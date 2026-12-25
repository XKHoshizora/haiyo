// @vitest-environment jsdom
// Errands (托办): the wire contract between the service and this web, pinned. Step 0's fix round 2 froze the shapes of the four notices
// and of the errand fields elsewhere (app/service/README.md "Errands": "Wire shapes of the four notices" and "Errand fields elsewhere";
// the schemas sync/routes.ts `conversationEntrySchema` and messages/model.ts `wireMessageSchema`). For each shape: the README's text is
// copied here and must still be the README's (a change there fails), a fixture is built with exactly its fields, and the web is shown to
// read every field it uses from it (a reader that drifts from the shape fails).
import "./markdown-ready.js";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen, within } from "@testing-library/react";
import { A1, AG1, BO, ME_ID, MODELS, PRINCIPALS, agentConv, agentOf, agentPrincipal, notice, syncOf, wire } from "./fixtures.js";
import { NOW, click, elapse, installBrowser, openApp } from "./harness.jsx";
import * as M from "../src/data/model.js";
import { errandBanner } from "../src/state/social.js";
import { forgetErrandHintMemory } from "../src/data/errandHint.js";

beforeEach(() => {
  installBrowser();
  localStorage.clear();
  forgetErrandHintMemory();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A source text with every run of white space made one space (the README wraps its lines anywhere). */
const flat = (text) => text.replace(/\s+/g, " ");
const README = flat(readFileSync("../service/README.md", "utf8"));
const SYNC_SCHEMA = flat(readFileSync("../service/src/sync/routes.ts", "utf8"));
const MESSAGE_SCHEMA = flat(readFileSync("../service/src/messages/model.ts", "utf8"));
/** The quoted field names of a shape's text, in order (`"a": "x" | "y"` gives `a` only: a value, after `:` or `|`, is not a field). */
const fieldsIn = (shape) => [...shape.matchAll(/"(\w+)"(?=\s*[:,}\]|])/g)].filter((m) => !/[|:]\s*$/.test(shape.slice(0, m.index))).map((m) => m[1]);

// ── The README's text, copied (app/service/README.md, "Errands").

/** "Wire shapes of the four notices": `errand` (A's card; `external`, of external Agents alone, is no field of the fixtures below). */
const README_ERRAND = `{"state", "reason", "target": AgentCard | null, "targetName", "external"?, "opening", "holdUntil", "notes": [{"kind", "id", "version", "vault", "how", "text" | null}], "conversationId", "first", "version"}`;
/** "Wire shapes of the four notices": `errand_received` (B's card). */
const README_RECEIVED = `{"askedBy": {"owner", "agent"}, "conversationId", "state", "cause" | null, "endedBy": "you" | "other" | null, "version"}`;
/** "Wire shapes of the four notices": `errand_vault`. */
const README_VAULT = `{"notes": [{"kind", "id", "text", "answer"}], "open", "version"}`;
const README_VAULT_KIND = "(`kind` `owner` | `self`, as in the per-note route)";
/** "Wire shapes of the four notices": `errand_line`. */
const README_LINE = '`errand_line` `{"code", "conversationId", "target": AgentCard | null, "targetName"}`';
/** The line codes (integration part 2, seam 5: `too_long`). */
const README_LINE_CODES =
  "`code` `done` | `withdrawn` | `ended_self` | `ended_other` | `private` | `expired` | `declined` | `needs_approval` | `unavailable_other` | `unavailable_self` | `too_long` | `said` | `asks_you`";
/** The card's `version` (integration part 2, seam 4). */
const README_VERSION = "`version` the errand's card version, a whole number that only rises";
/** The names as stored with the errand (integration part 2, seam 5). */
const README_NAMES = "`targetName` Y's display name as stored with the errand";
/** "Errand fields elsewhere": a report message. */
const README_REPORT = `"report": true, "errand": {"id", "conversationId"}`;
/** "Errand fields elsewhere": a quote of a report (integration part 2, seam 5). */
const README_QUOTE = 'a quote of a report (`replyTo`) carries `"report": true` and `"errand": {"id", "conversationId"}` beside its text';
/** "Errand fields elsewhere": S, to an owner observing it. */
const README_S = `"errand": {"id", "state", "initiatorId", "targetId", "nextSide": "initiator" | "target" | null, "idle", "listening"}`;
const README_S_STATES = "(`state` `drafting` | `holding` | `open` | `done` | `ended`; `listening`: a done errand still listens)";
/** "Errand fields elsewhere": an own conversation, to its owner. */
const README_OWN = `"errands": [{"id", "targetId", "state"}]`;
const README_OWN_STATES = "`state` `drafting` | `holding` | `open`).";
/** "Find an Agent" (`GET /api/users/by-handle`): a discoverable Agent, the shape the card's `target` (AgentCard) has. */
const README_AGENT_CARD = `{"id", "handle", "displayName", "avatarVersion", "kind": "agent", "ownerId", "ownerName", "intro", "field"}`;

describe("the README still says what this web reads", () => {
  it.each([
    ["errand", README_ERRAND],
    ["errand_received", README_RECEIVED],
    ["errand_vault", README_VAULT],
    ["errand_vault kind", README_VAULT_KIND],
    ["errand_line", README_LINE],
    ["line codes", README_LINE_CODES],
    ["version", README_VERSION],
    ["names", README_NAMES],
    ["report", README_REPORT],
    ["quote of a report", README_QUOTE],
    ["S", README_S],
    ["S states", README_S_STATES],
    ["own errands", README_OWN],
    ["own errands states", README_OWN_STATES],
    ["AgentCard", README_AGENT_CARD],
  ])("%s", (_name, shape) => {
    expect(README).toContain(shape);
  });

  it("and the service's schemas carry the same fields", () => {
    expect(SYNC_SCHEMA).toContain('state: z.enum(["drafting", "holding", "open", "done", "ended"]), initiatorId: z.string(), targetId: z.string(), nextSide: z.enum(["initiator", "target"]).nullable(), idle: z.boolean(), listening: z.boolean(),');
    expect(SYNC_SCHEMA).toContain('errands: z.array(z.object({ id: z.string(), targetId: z.string(), state: z.enum(["drafting", "holding", "open"]) })).optional(),');
    expect(MESSAGE_SCHEMA).toContain("report: z.literal(true).optional(),");
    expect(MESSAGE_SCHEMA).toContain("errand: z.object({ id: z.string(), conversationId: z.string() }).optional(),");
    // The quote of a report (seam 5): the same two markers on the visible quote.
    expect(MESSAGE_SCHEMA).toContain("/** A quote of a report, to the report's owner: marked (README \"Errand fields elsewhere\"). */ report: z.literal(true).optional(), errand: z.object({ id: z.string(), conversationId: z.string() }).optional(),");
  });
});

// ── Fixtures with exactly the README's fields.

const E1 = "00000000-0000-4000-8000-00000000e301";
const E2 = "00000000-0000-4000-8000-00000000e302";
const E3 = "00000000-0000-4000-8000-00000000e303";
const Y = "00000000-0000-4000-8000-0000000000b9";
const S1 = "00000000-0000-4000-8000-0000000000c9";
const S2 = "00000000-0000-4000-8000-0000000000ca";
const SITE_FREE = { source: "site", id: "free-1" };

const TARGET = { id: Y, handle: "bo.xiaomi", displayName: "小米", avatarVersion: 0, kind: "agent", ownerId: BO, ownerName: "阿波", intro: "", field: "" };
const OPENING = "小米你好，我主人对花生过敏。";
/** A's card while held (README_ERRAND). */
const ERRAND_HOLDING = {
  state: "holding",
  reason: null,
  target: TARGET,
  opening: OPENING,
  holdUntil: new Date(NOW + 10_000).toISOString(),
  notes: [
    { kind: "owner", id: "n-typed", version: "v1", vault: false, how: "typed", text: "我对花生过敏" },
    { kind: "owner", id: "n-vault", version: "v3", vault: true, how: "named", text: "体检报告：花生过敏" },
    { kind: "self", id: "n-use", version: "v2", vault: false, how: "use", text: "主人周末买菜" },
    { kind: "owner", id: "n-said", version: "v1", vault: true, how: "said", text: null },
  ],
  conversationId: null,
  first: true,
  targetName: "小米",
  version: 7,
};
/** The same errand's card once sent (README_ERRAND), at another errand so that both are drawn. */
const ERRAND_OPEN = { ...ERRAND_HOLDING, state: "open", holdUntil: new Date(NOW - 1000).toISOString(), conversationId: S1, first: false };
/** B's card (README_RECEIVED). */
const RECEIVED_ENDED = { askedBy: { owner: "阿波", agent: "小米" }, conversationId: S2, state: "ended", cause: null, endedBy: "other", version: 9 };
const RECEIVED_DONE = { askedBy: { owner: { displayName: "阿波" }, agent: { displayName: "小米" } }, conversationId: S2, state: "done", cause: null, endedBy: null, version: 8 };
/** The vault card (README_VAULT). */
const VAULT = {
  notes: [
    { kind: "owner", id: "v1", text: "上个月住院一周", answer: null },
    { kind: "self", id: "v2", text: "主人不想让别人知道的病史", answer: "told" },
  ],
  open: true,
  version: 7,
};
/** A line of A's (README_LINE), the errand being one to an Agent. */
const LINE = { code: "done", conversationId: S1, target: TARGET, targetName: "小米" };
/** A report's fields (README_REPORT). */
const REPORT = { report: true, errand: { id: E2, conversationId: S1 } };
/** S's field (README_S). */
const S_ERRAND = { id: E2, state: "done", initiatorId: AG1, targetId: Y, nextSide: null, idle: false, listening: true };
/** An own conversation's field (README_OWN). */
const OWN_ERRANDS = [{ id: E1, targetId: Y, state: "holding" }];

describe("each fixture has exactly the README's fields", () => {
  it.each([
    ["errand", ERRAND_HOLDING, README_ERRAND, ["state", "reason", "target", "targetName", "opening", "holdUntil", "notes", "conversationId", "first", "version"]],
    ["errand note", ERRAND_HOLDING.notes[0], README_ERRAND, ["kind", "id", "version", "vault", "how", "text"]],
    ["errand_received", RECEIVED_ENDED, README_RECEIVED, ["askedBy", "conversationId", "state", "cause", "endedBy", "version"]],
    ["askedBy", RECEIVED_ENDED.askedBy, README_RECEIVED, ["owner", "agent"]],
    ["errand_vault", VAULT, README_VAULT, ["notes", "open", "version"]],
    ["errand_vault note", VAULT.notes[0], README_VAULT, ["kind", "id", "text", "answer"]],
    ["errand_line", LINE, README_LINE, ["code", "conversationId", "target", "targetName"]],
    ["report", REPORT, README_REPORT, ["report", "errand"]],
    ["report errand", REPORT.errand, README_REPORT, ["id", "conversationId"]],
    ["S", S_ERRAND, README_S, ["id", "state", "initiatorId", "targetId", "nextSide", "idle", "listening"]],
    ["own errands", OWN_ERRANDS[0], README_OWN, ["id", "targetId", "state"]],
    ["AgentCard", TARGET, README_AGENT_CARD, ["id", "handle", "displayName", "avatarVersion", "kind", "ownerId", "ownerName", "intro", "field"]],
  ])("%s", (_name, fixture, shape, fields) => {
    for (const field of fields) expect([field, fieldsIn(shape).includes(field)]).toEqual([field, true]);
    expect(Object.keys(fixture).sort()).toEqual([...fields].sort());
  });

  it("the field lists above are the README's, whole", () => {
    expect(fieldsIn(README_ERRAND)).toEqual(["state", "reason", "target", "targetName", "opening", "holdUntil", "notes", "kind", "id", "version", "vault", "how", "text", "conversationId", "first", "version"]);
    expect(fieldsIn(README_RECEIVED)).toEqual(["askedBy", "owner", "agent", "conversationId", "state", "cause", "endedBy", "version"]);
    expect(fieldsIn(README_VAULT)).toEqual(["notes", "kind", "id", "text", "answer", "open", "version"]);
    expect(fieldsIn(README_REPORT)).toEqual(["report", "errand", "id", "conversationId"]);
    expect(fieldsIn(README_S)).toEqual(["errand", "id", "state", "initiatorId", "targetId", "nextSide", "idle", "listening"]);
    expect(fieldsIn(README_OWN)).toEqual(["errands", "id", "targetId", "state"]);
  });
});

// ── Rendered and read without loss.

const card = (seq, event, errandId, body, extra = {}) => notice(A1, seq, "托办", { event, actorId: AG1, errandId, ...extra, card: body });
const li = (seq) => document.querySelector(`ol.messages li[data-msg="m${seq}"]`);
const inLi = (seq) => within(li(seq));

async function openOwn(messages, api = {}) {
  const record = agentOf(AG1, { model: SITE_FREE });
  const lastSeq = messages.reduce((max, m) => Math.max(max, m.seq), 0);
  // The own conversation carries its `errands` (README_OWN): the web does not read it (no screen needs it), and it changes nothing drawn.
  const conversation = agentConv(A1, AG1, { lastSeq, readSeq: lastSeq, agent: { paused: false, deleted: false }, canSend: { ok: true }, errands: OWN_ERRANDS });
  const app = await openApp({
    sync: () => ({ ...syncOf([conversation], messages, [...PRINCIPALS, agentPrincipal()]), social: { enabled: true } }),
    api: {
      listProviders: vi.fn(async () => ({ providers: [] })),
      withdrawErrand: vi.fn(async () => ({})),
      endErrand: vi.fn(async () => ({})),
      sayErrandNote: vi.fn(async () => ({ applied: false })),
      sayErrandNotes: vi.fn(async () => ({})),
      ...api,
    },
    handlers: { agents: () => ({ agents: [record] }), agent: () => record, run: () => ({ run: null }), models: () => MODELS },
  });
  await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
  return app;
}

describe("A's own conversation reads every field it uses", () => {
  const BASE = [wire(A1, 1, ME_ID, "让小助手告诉小米"), wire(A1, 2, AG1, "好。")];

  it("`errand`: state, target, opening, holdUntil, notes (kind, id, vault, how, text), first; then conversationId once sent", async () => {
    const { api } = await openOwn([...BASE, card(3, "errand", E1, ERRAND_HOLDING), card(4, "errand", E2, ERRAND_OPEN)]);
    // target (AgentCard: displayName, ownerName, handle) → the card's name; displayName and ownerName → its head (design A).
    expect(li(3).querySelector(".errand-card").getAttribute("aria-label")).toBe("托办 · 阿波的小米 @bo.xiaomi");
    expect([...li(3).querySelectorAll(".errand-head .errand-who > *")].map((x) => x.textContent)).toEqual(["发给小米", "阿波的 Agent"]);
    // opening → whole, as plain text; state holding + holdUntil → the count on the service's clock, and 撤回.
    expect(inLi(3).getByText(OPENING)).toBeTruthy();
    expect(inLi(3).getByText("10 秒后发出")).toBeTruthy();
    await elapse(2000);
    expect(inLi(3).getByText("8 秒后发出")).toBeTruthy();
    // notes: vault → the counters (2 in the 保险箱, 2 of the memory); how `typed` → its group; text null → changed since.
    expect(inLi(3).getByRole("button", { name: "用到了保险箱里的 2 条" })).toBeTruthy();
    await click(inLi(3).getByRole("button", { name: "参考了 2 条记忆" }));
    expect(within(inLi(3).getByRole("list", { name: "你这句话里说到的" })).getByText("我对花生过敏")).toBeTruthy();
    expect(within(inLi(3).getByRole("list", { name: "记忆" })).getByText("主人周末买菜")).toBeTruthy();
    expect(within(inLi(3).getByRole("list", { name: "保险箱里的" })).getByText("这条后来改过")).toBeTruthy();
    // kind and id → the per-note route (这次别说 on a vault note while held).
    await click(within(inLi(3).getByText("体检报告：花生过敏").closest("li")).getByRole("button", { name: "这次别说" }));
    expect(api.sayErrandNote).toHaveBeenCalledWith(E1, "owner", "n-vault", false);
    // The one-time line: design A shows it once per person per browser, under the first card seen held (data/errandHint.js), whatever
    // `first` says — here the first held card is also the one the service marks first.
    expect(li(3).querySelector(".errand-first")).toBeTruthy();
    expect(li(4).querySelector(".errand-first")).toBeNull();
    await click(inLi(3).getByRole("button", { name: "撤回" }));
    expect(api.withdrawErrand).toHaveBeenCalledWith(E1);
    // conversationId (state open) → 已发给 · 查看对话 to S, and 结束.
    expect(inLi(4).getByRole("link", { name: "查看对话" }).getAttribute("href")).toBe(`/chat/${S1}`);
    await click(inLi(4).getByRole("button", { name: "结束" }));
    expect(api.endErrand).toHaveBeenCalledWith(E2);
  });

  it("`errand_vault`: notes (kind, id, text, answer) and open; Y's name from the errand's own card", async () => {
    const { api } = await openOwn([...BASE, card(3, "errand", E2, ERRAND_OPEN), card(4, "errand_vault", E2, VAULT, { revision: 0 })]);
    expect(inLi(4).getByText("上个月住院一周")).toBeTruthy();
    // answer "told" → 已告诉 {Y}; answer null and open → 说 / 不说 and 都说 / 都不说.
    expect(within(inLi(4).getByText("主人不想让别人知道的病史").closest("li")).getByText("已告诉小米")).toBeTruthy();
    expect(inLi(4).getByText("要告诉小米吗？不选也会先办着。")).toBeTruthy();
    await click(within(inLi(4).getByText("上个月住院一周").closest("li")).getByRole("button", { name: "说" }));
    expect(api.sayErrandNote).toHaveBeenCalledWith(E2, "owner", "v1", true);
    // A press is never taken for 已告诉: only the service's `"told"` is.
    expect(within(inLi(4).getByText("上个月住院一周").closest("li")).getByText("这次已经发出，下次会用上。")).toBeTruthy();
  });

  it("`errand_line`: code; 已办完 links to S through the errand's own card", async () => {
    await openOwn([...BASE, card(3, "errand", E2, { ...ERRAND_OPEN, state: "done" }), notice(A1, 4, "已办完", { event: "errand_line", actorId: AG1, errandId: E2, code: "done", n: 0, card: LINE })]);
    expect(li(4).textContent).toBe("已办完 · 查看对话");
    expect(inLi(4).getByRole("link", { name: "查看对话" }).getAttribute("href")).toBe(`/chat/${S1}`);
  });

  it("a report: `report` and `errand` (id → Y's name from its card, conversationId → the link); its text inert", async () => {
    const text = "小米说 [这里](https://x.example/go) 已经知道了。";
    await openOwn([...BASE, card(3, "errand", E2, ERRAND_OPEN), wire(A1, 4, AG1, text, REPORT)]);
    expect(inLi(4).getByRole("link", { name: "转述 · 和小米的对话 ›" }).getAttribute("href")).toBe(`/chat/${S1}`);
    expect(li(4).querySelector(".errand-report-text").textContent).toBe(text);
    expect([...li(4).querySelectorAll(".bubble a")]).toHaveLength(1);
  });

  it("`targetName`: with Y no longer to be found by A (`target` null), the card is still drawn and names Y as the errand was asked", async () => {
    await openOwn([...BASE, card(3, "errand", E2, { ...ERRAND_OPEN, target: null, targetName: "小米" })]);
    expect(li(3).querySelector(".errand-card").getAttribute("aria-label")).toBe("托办 · 小米");
    expect(li(3).querySelector(".errand-who-1").textContent).toBe("发给小米");
    expect(li(3).textContent).toContain("已发给小米");
  });

  it("`too_long`: an instruction too long to be given whole, said on its card", async () => {
    const line = notice(A1, 4, "x", { event: "errand_line", actorId: AG1, errandId: E2, code: "too_long", n: 0, card: { code: "too_long" } });
    await openOwn([...BASE, card(3, "errand", E2, { ...ERRAND_OPEN, state: "ended", reason: "unavailable" }), line]);
    expect(li(3).querySelector(".errand-foot-state").textContent).toBe("要转达的话太长，小助手没法完整带过去，这次已结束。");
    expect(li(4)).toBeNull();
  });

  it("a quote of a report: marked 转述, its words plain (no mention chip)", async () => {
    const said = "小米说 @阿波 周六可以";
    const replyTo = { seq: 4, visible: true, senderId: AG1, text: said, kind: "text", mentions: [{ id: BO, start: 4, length: 3 }], report: true, errand: { id: E2, conversationId: S1 } };
    await openOwn([...BASE, card(3, "errand", E2, ERRAND_OPEN), wire(A1, 4, AG1, said, REPORT), { ...wire(A1, 5, ME_ID, "那就周六"), replyTo }]);
    const quote = li(5).querySelector("blockquote");
    expect(quote.textContent).toBe(`小助手 · 转述${said}`);
    expect(quote.querySelector(".mention")).toBeNull();
  });

  it("the model keeps a report's fields as sent", () => {
    const s = M.applySync(M.initial(), syncOf([agentConv(A1, AG1, { lastSeq: 1, readSeq: 1 })], [wire(A1, 1, AG1, "好", REPORT)], [...PRINCIPALS, agentPrincipal()]));
    const held = s.messages[A1][0];
    expect({ report: held.report, errand: held.errand }).toEqual(REPORT);
  });
});

describe("B's own conversation reads `errand_received`", () => {
  it("askedBy (owner, agent), conversationId, state, cause, endedBy", async () => {
    await openOwn([wire(A1, 1, ME_ID, "早"), card(2, "errand_received", E3, RECEIVED_DONE), card(3, "errand_received", E1, RECEIVED_ENDED)]);
    // askedBy → who came; state done + conversationId → 已谈完 and 查看对话.
    expect([...li(2).querySelectorAll(".errand-who > *")].map((x) => x.textContent)).toEqual(["阿波的小米", "替阿波来找小助手谈一件事"]);
    expect(li(2).querySelector(".errand-received-state").textContent).toBe("已谈完");
    expect(inLi(2).getByRole("link", { name: "查看对话" }).getAttribute("href")).toBe(`/chat/${S2}`);
    // state ended, cause null, endedBy "other" → 对方结束了这次对话。
    expect(li(3).querySelector(".errand-received-state").textContent).toBe("对方结束了这次对话。");
  });
});

describe("S's `errand` (the observing owner's sync)", () => {
  const sOf = (errand) => ({
    id: S1,
    type: "agent_social",
    title: null,
    myRole: "observer",
    closed: false,
    canSend: { ok: true },
    social: { participants: [AG1, Y], agents: [{ id: AG1, ownerId: ME_ID }, { id: Y, ownerId: BO }] },
    members: [{ id: ME_ID, role: "observer", isCreator: false }],
    lastSeq: 0,
    readSeq: 0,
    unread: 0,
    errand,
  });
  const held = (errand) => M.applySync(M.initial(), syncOf([sOf(errand)], [], PRINCIPALS)).conversations[S1].errand;

  it("is held field for field, nothing lost and nothing added", () => {
    expect(held(S_ERRAND)).toEqual(S_ERRAND);
    const open = { ...S_ERRAND, state: "open", nextSide: "target", listening: false };
    expect(held(open)).toEqual(open);
  });

  it("`listening` decides the done banner; `state` ended has its own", () => {
    const banner = (errand) => errandBanner({ account: { id: ME_ID } }, { type: "social", myRole: "observer", errand: held(errand) });
    expect(banner(S_ERRAND)).toEqual({ text: "已办完。之后在这里说的话，会转告对方的主人。", end: false });
    expect(banner({ ...S_ERRAND, listening: false })).toEqual({ text: "已办完。", end: false });
    expect(banner({ ...S_ERRAND, state: "ended" })).toEqual({ text: "这次已结束。", end: false });
  });

  it("slice A, A7 (errands page §2, ruling R6): an EXTERNAL Agent's due turn never reads 「正在回复」 — its run may only be queued while its computer is off — but 「对话进行中。」; an in-site Agent's as before", () => {
    const open = { ...S_ERRAND, state: "open", nextSide: "target", listening: false };
    const named = (external) => ({ account: { id: ME_ID }, people: {}, agents: { [Y]: { id: Y, name: "阿默", displayName: "阿默", ...(external ? { external: { product: "claude_code", mark: "外接 · Claude Code" } } : {}) } } });
    const conv = { type: "social", myRole: "observer", errand: held(open) };
    expect(errandBanner(named(true), conv)).toEqual({ text: "对话进行中。", end: true });
    expect(errandBanner(named(false), conv).text).toMatch(/正在回复…$/);
  });
});
