import { describe, expect, test } from "vitest";
import { oneLife } from "./errands-one-life-harness.ts";

/**
 * A person card has one life, what each side reads (docs/design/2026-12-08-person-card-one-life.md §6, §10 task 7): A's card (`deliver.ts`)
 * and S's `errand` in sync carry, for a person errand, `targetKind: "person"`, `expiresAt` and `close` from the ONE function
 * `personCloseSql` — null while open, else the last column of §1's table, a legacy `done` row `answered`; to P the same field is only
 * `null | "closed"`. `consulting` and `answered` are off the person wire. The line `supplement_unsent` has its sentence (the owner never
 * reads a raw code or the unknown line's words). Synthetic data.
 */
const h = oneLife({ tag: "olw" });
const { w } = h;
const db = w.db;

/** What A's card, A's sync and P's sync say of the card now. */
async function sides(id: string, s: string) {
  const card = await h.cardOf(id);
  const a = await h.syncOf(w.a, s);
  const p = await h.syncOf(w.zhou, s);
  return { card, a, p };
}
const ISO = expect.stringMatching(/^\d{4}-\d\d-\d\dT/);

describe("§6: an open card", () => {
  test("A's card: targetKind person, expiresAt, close null — no consulting, no answered; both syncs: close null, no consulting, no answered", async () => {
    const { id, s } = await h.openCard();
    const { card, a, p } = await sides(id, s);
    expect(card).toMatchObject({ state: "open", targetKind: "person", expiresAt: ISO, close: null });
    expect(card).not.toHaveProperty("consulting");
    expect(card).not.toHaveProperty("answered");
    for (const e of [a, p]) {
      expect(e).toMatchObject({ id, state: "open", targetKind: "person", expiresAt: ISO, close: null });
      expect(e).not.toHaveProperty("consulting");
      expect(e).not.toHaveProperty("answered");
    }
  });
});

describe("§6: how it closed — A reads the table's column, P only that it closed", () => {
  test("A's 结束: ended_self", async () => {
    const { id, s } = await h.openCard();
    expect(await h.end(id)).toBe(200);
    const { card, a, p } = await sides(id, s);
    expect(card).toMatchObject({ state: "ended", targetKind: "person", close: "ended_self" });
    expect(a).toMatchObject({ close: "ended_self" });
    expect(p).toMatchObject({ close: "closed" });
  });

  test("P's 不回答 before any reply: declined_by_person; after a reply: ended_other", async () => {
    const one = await h.openCard();
    expect(await h.decline(one.id)).toBe(200);
    expect((await sides(one.id, one.s)).card).toMatchObject({ close: "declined_by_person" });
    expect((await sides(one.id, one.s)).p).toMatchObject({ close: "closed" });
    const two = await h.openCard("帮我问问小周下周要不要一起吃饭");
    await h.reply(two.id, two.s, "可以呀");
    expect(await h.runWith("好的，我跟阿丽说。")).toBe(true);
    expect(await h.decline(two.id)).toBe(200);
    const { card, a } = await sides(two.id, two.s);
    expect(card).toMatchObject({ close: "ended_other" });
    expect(a).toMatchObject({ close: "ended_other" });
  });

  test("the deadline after P replied: answered (no line); before any reply: no_reply", async () => {
    const one = await h.openCard();
    await h.reply(one.id, one.s, "好啊，几点？");
    expect(await h.runWith("上午九点见")).toBe(true);
    await h.age(one.id, h.lifetimeMs() + 60_000);
    await h.sweepNow();
    while ((await h.queuedOf(one.id)).length > 0) expect(await h.runWith("小周说好的，周六上午九点。")).toBe(true);
    expect((await sides(one.id, one.s)).card).toMatchObject({ state: "ended", close: "answered" });
    expect((await sides(one.id, one.s)).a).toMatchObject({ close: "answered" });
    expect((await sides(one.id, one.s)).p).toMatchObject({ close: "closed" });
    const two = await h.openCard("帮我问问小周下周要不要一起吃饭");
    await h.age(two.id, h.lifetimeMs() + 60_000);
    await h.sweepNow();
    expect((await sides(two.id, two.s)).card).toMatchObject({ state: "ended", close: "no_reply" });
  });

  test("a legacy done row (097's legacy-closed card): answered on both of A's surfaces, closed to P", async () => {
    const { id, s } = await h.openCard();
    await db.query("update errands set state = 'done', next_side = null, end_seq = 1 where id = $1", [id]);
    const { card, a, p } = await sides(id, s);
    expect(card).toMatchObject({ state: "done", close: "answered" });
    expect(a).toMatchObject({ close: "answered" });
    expect(p).toMatchObject({ close: "closed" });
  });
});

describe("§4, §6: the line supplement_unsent has its sentence", () => {
  test("a supplement removed by a close: A's line names it in words — never the code, never the unknown line's words", async () => {
    const { id } = await h.openCard();
    await h.ask("跟小周说顺便带上三脚架");
    expect(await h.end(id)).toBe(200);
    expect(await h.linesOf(id)).toContain("supplement_unsent");
    const { rows } = await db.query<{ text: string }>(
      "select m.body ->> 'text' as text from errand_deliveries d join messages m on m.id = d.message_id where d.errand_id = $1 and d.code = 'supplement_unsent'",
      [id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.text).toBe("小助 还没发出的补充没有发给 小周。");
  });
});
