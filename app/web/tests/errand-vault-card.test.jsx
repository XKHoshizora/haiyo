// @vitest-environment jsdom
// Errands (托办), W2: the vault card — 「这些在保险箱里，这次可能用得上：」, each note with 说 / 不说, 都说 / 都不说, and what came of each (wire:
// app/service/README.md "Errands", the `errand_vault` event's `system.card`, sent to the asking owner alone). System wording only.
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen, within } from "@testing-library/react";
import { A1, AG1, BO, ME_ID, MODELS, PRINCIPALS, agentConv, agentOf, agentPrincipal, apiError, notice, syncOf, wire } from "./fixtures.js";
import { click, installBrowser, openApp, push } from "./harness.jsx";import { parseCss, read, rulesFor } from "./css-rules.js";

beforeEach(installBrowser);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const SITE_FREE = { source: "site", id: "free-1" };
const E1 = "00000000-0000-4000-8000-00000000e001";
const Y = "00000000-0000-4000-8000-0000000000b9";
const target = { id: Y, handle: "xiaomi", displayName: "小米", avatarVersion: 0, kind: "agent", ownerId: BO, ownerName: "阿波", intro: "", field: "" };
const errandCard = notice(A1, 3, "托办：小助手 去找 小米", {
  event: "errand",
  actorId: AG1,
  errandId: E1,
  card: { state: "drafting", reason: null, target, opening: null, holdUntil: null, notes: [], conversationId: null, first: false },
});
const VAULT_NOTES = [
  { kind: "owner", id: "v1", text: "体检报告：花生过敏", answer: null },
  { kind: "owner", id: "v2", text: "上个月住院一周", answer: null },
  { kind: "self", id: "v3", text: "主人不想让别人知道的病史", answer: null },
];
const vaultCard = (seq, card = {}) =>
  notice(A1, seq, "保险箱里有几条这次可能用得上", { event: "errand_vault", actorId: AG1, errandId: E1, revision: 0, card: { notes: VAULT_NOTES, open: true, ...card } });
const BASE = [wire(A1, 1, ME_ID, "让小助手跟小米说说我的情况"), wire(A1, 2, AG1, "好。"), errandCard];

async function openChat(messages, { api = {}, social = { enabled: true } } = {}) {
  const record = agentOf(AG1, { model: SITE_FREE });
  const lastSeq = messages.reduce((max, m) => Math.max(max, m.seq), 0);
  const conversation = agentConv(A1, AG1, { lastSeq, readSeq: lastSeq, agent: { paused: false, deleted: false }, canSend: { ok: true } });
  const app = await openApp({
    sync: () => ({ ...syncOf([conversation], messages, [...PRINCIPALS, agentPrincipal()]), social }),
    api: {
      sayErrandNote: vi.fn(async () => ({ applied: true })),
      sayErrandNotes: vi.fn(async () => ({ applied: true })),
      listProviders: vi.fn(async () => ({ providers: [] })),
      ...api,
    },
    handlers: { agents: () => ({ agents: [record] }), agent: () => record, run: () => ({ run: null }), models: () => MODELS },
  });
  await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
  return app;
}

const li = (seq) => document.querySelector(`ol.messages li[data-msg="m${seq}"]`);
const inLi = (seq) => within(li(seq));
const row = (seq, text) => within(inLi(seq).getByText(text).closest("li"));
const buttons = (seq) => [...li(seq).querySelectorAll("button")].map((b) => b.textContent.trim());

describe("the vault card", () => {
  it("says the lead, each note with 说 and 不说, 都说 and 都不说, and asks about 小米 by name", async () => {
    await openChat([...BASE, vaultCard(4)]);
    expect(inLi(4).getByText("这些在保险箱里，这次可能用得上：")).toBeTruthy();
    for (const note of VAULT_NOTES) {
      expect(row(4, note.text).getByRole("button", { name: "说" })).toBeTruthy();
      expect(row(4, note.text).getByRole("button", { name: "不说" })).toBeTruthy();
    }
    expect(inLi(4).getByRole("button", { name: "都说" })).toBeTruthy();
    expect(inLi(4).getByRole("button", { name: "都不说" })).toBeTruthy();
    expect(inLi(4).getByText("要告诉 小米 吗？不选也会先办着。")).toBeTruthy();
  });

  it("说 and 不说 answer for that one note (mine, or the Agent's own)", async () => {
    const { api } = await openChat([...BASE, vaultCard(4)]);
    await click(row(4, "体检报告：花生过敏").getByRole("button", { name: "说" }));
    expect(api.sayErrandNote).toHaveBeenCalledWith(E1, "owner", "v1", true);
    // A press's answer is no evidence that anything reached 小米 (fix round 1, finding 1): what is certainly true is said.
    expect(row(4, "体检报告：花生过敏").getByText("这次已经发出，下次会用上。")).toBeTruthy();
    expect(li(4).textContent).not.toContain("已告诉");
    await click(row(4, "主人不想让别人知道的病史").getByRole("button", { name: "不说" }));
    expect(api.sayErrandNote).toHaveBeenCalledWith(E1, "self", "v3", false);
    expect(row(4, "主人不想让别人知道的病史").getByText("这次不说")).toBeTruthy();
    expect(row(4, "主人不想让别人知道的病史").queryByRole("button")).toBeNull();
  });

  it("都说 and 都不说 answer for every note at once", async () => {
    const { api } = await openChat([...BASE, vaultCard(4), vaultCard(5)]);
    await click(inLi(4).getByRole("button", { name: "都说" }));
    expect(api.sayErrandNotes).toHaveBeenCalledWith(E1, true);
    expect(inLi(4).getAllByText("这次已经发出，下次会用上。").length).toBe(3);
    await click(inLi(5).getByRole("button", { name: "都不说" }));
    expect(api.sayErrandNotes).toHaveBeenCalledWith(E1, false);
    expect(inLi(5).getAllByText("这次不说").length).toBe(3);
    expect(buttons(4)).toEqual([]);
    expect(buttons(5)).toEqual([]);
  });

  it("an answered note shows its answer and offers nothing; the others are still asked", async () => {
    await openChat([
      ...BASE,
      vaultCard(4, { notes: [{ ...VAULT_NOTES[0], answer: "told" }, { ...VAULT_NOTES[1], answer: false }, VAULT_NOTES[2]] }),
    ]);
    expect(row(4, "体检报告：花生过敏").getByText("已告诉 小米")).toBeTruthy();
    expect(row(4, "上个月住院一周").getByText("这次不说")).toBeTruthy();
    expect(row(4, "体检报告：花生过敏").queryByRole("button")).toBeNull();
    expect(row(4, "主人不想让别人知道的病史").getByRole("button", { name: "说" })).toBeTruthy();
  });

  it("{applied: false} after 说 says 「这次已经发出，下次会用上。」 (one exchange: the opening has left)", async () => {
    await openChat([...BASE, vaultCard(4), vaultCard(5)], {
      api: { sayErrandNote: vi.fn(async () => ({ applied: false })), sayErrandNotes: vi.fn(async () => ({ applied: false })) },
    });
    await click(row(4, "体检报告：花生过敏").getByRole("button", { name: "说" }));
    expect(row(4, "体检报告：花生过敏").getByText("这次已经发出，下次会用上。")).toBeTruthy();
    expect(li(4).textContent).not.toContain("已告诉");
    await click(inLi(5).getByRole("button", { name: "都说" }));
    expect(inLi(5).getAllByText("这次已经发出，下次会用上。").length).toBe(3);
  });

  describe("已告诉 only on the service's word that it was told (fix round 1, finding 1)", () => {
    const LATER = "这次已经发出，下次会用上。";

    it("an empty success answer to 说 is no evidence: it says what is certainly true", async () => {
      await openChat([...BASE, vaultCard(4)], { api: { sayErrandNote: vi.fn(async () => null), sayErrandNotes: vi.fn(async () => ({})) } });
      await click(row(4, "体检报告：花生过敏").getByRole("button", { name: "说" }));
      expect(row(4, "体检报告：花生过敏").getByText(LATER)).toBeTruthy();
      await click(inLi(4).getByRole("button", { name: "都说" }));
      expect(inLi(4).getAllByText(LATER).length).toBe(3);
      expect(li(4).textContent).not.toContain("已告诉");
    });

    it("the round trip: 说 at M1, then the copy recorded `said` (re-published, and after a reload) still does not say told", async () => {
      const said = vaultCard(4, { notes: [{ ...VAULT_NOTES[0], answer: "said" }, VAULT_NOTES[1], VAULT_NOTES[2]] });
      const { transport } = await openChat([...BASE, vaultCard(4)], { api: { sayErrandNote: vi.fn(async () => ({ applied: false })) } });
      await click(row(4, "体检报告：花生过敏").getByRole("button", { name: "说" }));
      await push(transport, { type: "message", message: said });
      expect(row(4, "体检报告：花生过敏").getByText(LATER)).toBeTruthy();
      expect(li(4).textContent).not.toContain("已告诉");
      cleanup();
      // The page loaded again: only the stored copy is there.
      await openChat([...BASE, said]);
      expect(row(4, "体检报告：花生过敏").getByText(LATER)).toBeTruthy();
      expect(li(4).textContent).not.toContain("已告诉");
    });

    it("an answer that does not say it was delivered (`true`) reads as recorded, not told", async () => {
      await openChat([...BASE, vaultCard(4, { notes: [{ ...VAULT_NOTES[0], answer: true }, VAULT_NOTES[1], VAULT_NOTES[2]] })]);
      expect(row(4, "体检报告：花生过敏").getByText(LATER)).toBeTruthy();
      expect(li(4).textContent).not.toContain("已告诉");
    });

    it("a newer copy from the service stands over what a press here showed", async () => {
      const { transport } = await openChat([...BASE, vaultCard(4)], { api: { sayErrandNote: vi.fn(async () => ({ applied: false })) } });
      await click(row(4, "体检报告：花生过敏").getByRole("button", { name: "说" }));
      expect(row(4, "体检报告：花生过敏").getByText(LATER)).toBeTruthy();
      await push(transport, { type: "message", message: vaultCard(4, { notes: [{ ...VAULT_NOTES[0], answer: "told" }, VAULT_NOTES[1], VAULT_NOTES[2]] }) });
      expect(row(4, "体检报告：花生过敏").getByText("已告诉 小米")).toBeTruthy();
    });
  });

  it("a lapsed card says 「这次已经结束，不用选了。」 and offers nothing; what was answered still shows", async () => {
    await openChat([...BASE, vaultCard(4, { open: false, notes: [{ ...VAULT_NOTES[0], answer: false }, VAULT_NOTES[1], VAULT_NOTES[2]] })]);
    expect(inLi(4).getByText("这次已经结束，不用选了。")).toBeTruthy();
    expect(row(4, "体检报告：花生过敏").getByText("这次不说")).toBeTruthy();
    expect(buttons(4)).toEqual([]);
    expect(li(4).textContent).not.toContain("不选也会先办着");
  });

  it("lapsed with every note answered, it still says 「这次已经结束，不用选了。」 (fix round 1, finding 7)", async () => {
    await openChat([...BASE, vaultCard(4, { open: false, notes: VAULT_NOTES.map((n) => ({ ...n, answer: false })) })]);
    expect(inLi(4).getByText("这次已经结束，不用选了。")).toBeTruthy();
  });

  it("the card re-published as lapsed ends it where it is shown", async () => {
    const { transport } = await openChat([...BASE, vaultCard(4)]);
    await push(transport, { type: "message", message: vaultCard(4, { open: false }) });
    expect(inLi(4).getByText("这次已经结束，不用选了。")).toBeTruthy();
    expect(buttons(4)).toEqual([]);
  });

  describe("it follows its errand's ending (fix round 1, finding 5)", () => {
    it("a delayed same-seq copy still open does not reopen a lapsed card", async () => {
      const { transport } = await openChat([...BASE, vaultCard(4, { open: false })]);
      await push(transport, { type: "message", message: vaultCard(4) });
      expect(inLi(4).getByText("这次已经结束，不用选了。")).toBeTruthy();
      expect(buttons(4)).toEqual([]);
    });

    it("an errand ended (its card, or its ending line) lapses its vault card, whatever the vault card's own copy says", async () => {
      const endedCard = notice(A1, 3, "托办：小助手 去找 小米", { ...errandCard.system, card: { ...errandCard.system.card, state: "ended", reason: "cancelled" } });
      await openChat([BASE[0], BASE[1], endedCard, vaultCard(4)]);
      expect(inLi(4).getByText("这次已经结束，不用选了。")).toBeTruthy();
      expect(buttons(4)).toEqual([]);
      cleanup();
      const endLine = notice(A1, 5, "对方结束了这次对话。", { event: "errand_line", actorId: AG1, errandId: E1, code: "ended_other", n: 0, card: { code: "ended_other" } });
      await openChat([...BASE, vaultCard(4), endLine]);
      expect(inLi(4).getByText("这次已经结束，不用选了。")).toBeTruthy();
      expect(buttons(4)).toEqual([]);
    });
  });

  it("whose errand's card is paged out names no one (the frozen `errand_vault` is `{notes, open}`): no ask, the notes still offered", async () => {
    // (fix round 1 read a proposed `target` here; it is no field of the frozen shape, so it is not read.)
    await openChat([BASE[0], BASE[1], vaultCard(4, { target })]);
    expect(inLi(4).queryByText(/要告诉/)).toBeNull();
    expect(inLi(4).queryByText(/小米/)).toBeNull();
    expect(row(4, "上个月住院一周").getByRole("button", { name: "说" })).toBeTruthy();
    expect(inLi(4).getByRole("button", { name: "都说" })).toBeTruthy();
  });

  it("an owner's note and an Agent's own with the same id are two notes: a press on one answers it alone", async () => {
    const twins = [
      { kind: "owner", id: "v7", text: "主人那条", answer: null },
      { kind: "self", id: "v7", text: "Agent 自己那条", answer: null },
    ];
    const sayErrandNote = vi.fn(async () => ({ applied: false }));
    await openChat([...BASE, vaultCard(4, { notes: twins })], { api: { sayErrandNote } });
    await click(row(4, "Agent 自己那条").getByRole("button", { name: "不说" }));
    expect(sayErrandNote).toHaveBeenCalledWith(E1, "self", "v7", false);
    expect(row(4, "Agent 自己那条").getByText("这次不说")).toBeTruthy();
    expect(row(4, "主人那条").getByRole("button", { name: "说" })).toBeTruthy();
  });

  it("a refusal is said on the card, and the note is still asked", async () => {
    const sayErrandNote = vi.fn(async () => {
      throw apiError(429, "rate_limited");
    });
    await openChat([...BASE, vaultCard(4)], { api: { sayErrandNote } });
    await click(row(4, "上个月住院一周").getByRole("button", { name: "说" }));
    expect(inLi(4).getByRole("alert").textContent).toBe("操作太频繁了，请稍等一分钟再试。");
    expect(row(4, "上个月住院一周").getByRole("button", { name: "说" })).toBeTruthy();
  });

  it("a note whose kind the card does not give is answered only by 都说 / 都不说 (its route needs the kind)", async () => {
    await openChat([...BASE, vaultCard(4, { notes: [{ id: "v9", text: "没有种类的一条", answer: null }] })]);
    expect(row(4, "没有种类的一条").queryByRole("button")).toBeNull();
    expect(inLi(4).getByRole("button", { name: "都说" })).toBeTruthy();
  });

  it("no button while the site's Agent social switch is off; without the owner's card, nothing", async () => {
    await openChat([...BASE, vaultCard(4), notice(A1, 5, "保险箱里有几条这次可能用得上", { event: "errand_vault", actorId: AG1, errandId: E1, revision: 0 })], {
      social: { enabled: false },
    });
    expect(inLi(4).getByText("体检报告：花生过敏")).toBeTruthy();
    expect(buttons(4)).toEqual([]);
    // (Nor a question it offers no way to answer: re-review, the darkness nit.)
    expect(li(4).textContent).not.toContain("要告诉");
    expect(li(5)?.textContent ?? "").toBe("");
  });

  it("after 说 takes the note's buttons away, focus is on the card, not lost (fix round 1, finding 9)", async () => {
    await openChat([...BASE, vaultCard(4)]);
    const say = row(4, "体检报告：花生过敏").getByRole("button", { name: "说" });
    say.focus();
    await click(say);
    expect(document.activeElement).toBe(li(4).querySelector(".errand-vault-card"));
  });

  it("a pushed vault card and a pushed line count as unread at once (review finding 8: already so since W5)", async () => {
    const record = agentOf(AG1, { model: SITE_FREE });
    const conversation = agentConv(A1, AG1, { lastSeq: 3, readSeq: 3, agent: { paused: false, deleted: false }, canSend: { ok: true } });
    const { transport } = await openApp({
      sync: () => ({ ...syncOf([conversation], BASE, [...PRINCIPALS, agentPrincipal()]), social: { enabled: true } }),
      api: { listProviders: vi.fn(async () => ({ providers: [] })) },
      handlers: { agents: () => ({ agents: [record] }), agent: () => record, run: () => ({ run: null }), models: () => MODELS },
    });
    const badge = () => document.querySelector(".list-col .badge.inline")?.textContent ?? null;
    expect(badge()).toBeNull();
    await push(transport, { type: "message", message: vaultCard(4) });
    expect(badge()).toBe("1");
    await push(transport, { type: "message", message: notice(A1, 5, "已撤回，没有发出。", { event: "errand_line", actorId: AG1, errandId: E1, code: "withdrawn", n: 0, card: { code: "withdrawn" } }) });
    expect(badge()).toBe("2");
  });

  it("its controls are 44px targets on a coarse pointer or a narrow screen, and it fits a 360px column", async () => {
    await openChat([...BASE, vaultCard(4)]);
    expect(li(4).querySelector(".errand-face.errand-vault-card")).toBeTruthy();
    expect(li(4).classList.contains("errand-row")).toBe(true);
    const rules = parseCss(read("src/styles/social.css"));
    // 说 / 不说 are 44px; 都不说 / 都说 keep a compact face with a 44px box over it.
    for (const selector of [".errand-note .btn", ".errand-foot .btn::after"]) {
      expect(rulesFor(rules, selector, "(pointer: coarse), (max-width: 480px)").some((r) => r.decl["min-height"] === "44px"), selector).toBe(true);
    }
    expect(rulesFor(rules, ".errand-face", null).some((r) => r.decl["overflow-wrap"] === "anywhere")).toBe(true);
    expect(rulesFor(rules, ".errand-row > .errand-face", null).some((r) => r.decl["max-width"] === "100%")).toBe(true);
  });

  it("design A: the head (the lock, the lead, the question while it is asked), the notes, then 都不说 / 都说 at the footer's right, the affirmative last", async () => {
    await openChat([...BASE, vaultCard(4)]);
    expect(li(4).querySelector(".errand-head .errand-head-icon svg")).toBeTruthy();
    const head = [...li(4).querySelectorAll(".errand-head .errand-who > *")].map((x) => x.textContent);
    expect(head).toEqual(["这些在保险箱里，这次可能用得上：", "要告诉 小米 吗？不选也会先办着。"]);
    expect([...li(4).querySelectorAll(".errand-foot .errand-foot-actions button")].map((b) => b.textContent)).toEqual(["都不说", "都说"]);
  });

  it("lapsed: 「这次已经结束，不用选了。」 at the footer's left, no question in the head", async () => {
    await openChat([...BASE, vaultCard(4, { open: false })]);
    expect(li(4).querySelector(".errand-foot .errand-foot-state").textContent).toBe("这次已经结束，不用选了。");
    expect(li(4).querySelectorAll(".errand-head .errand-who > *")).toHaveLength(1);
  });
});
