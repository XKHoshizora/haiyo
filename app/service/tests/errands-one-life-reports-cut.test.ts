import { describe, expect, test } from "vitest";
import { oneLife } from "./errands-one-life-harness.ts";

/**
 * One life, the reports (§3): an interim whose FIRST message is too heavy to give whole writes nothing — today's reader gives it cut and
 * counts it covered, so the cut-off part would never be news again. The words stay news; the final, which pages whole, carries them.
 * (`stepThreadWeight` set small so an ordinary message is "too heavy".) Synthetic data.
 */
const h = oneLife({ tag: "olk", errands: { stepThreadWeight: 40 } });
const { w } = h;
const db = w.db;

describe("§3: an interim never records a cut message as covered", () => {
  test("P's long reply: an interim that would start with it cut writes nothing (no model call); a close owes the final, which reads the reply to its end", async () => {
    const { id, s } = await h.openCard();
    const long = `${"周六可以的，".repeat(30)}最后一句是带上三脚架`;
    const longSeq = await h.reply(id, s, long);
    w.route = "done";
    expect(await h.runWith("好的，周六见。")).toBe(true);
    // The first interim's range begins with the opening, which fits; the long reply after it does not: left out, NOT counted covered.
    expect(await h.runWith("我已经问了小周。")).toBe(true);
    const first = await h.reportsOf(id);
    expect(first).toEqual([{ kind: "interim", upto: longSeq - 1 }]);
    // The next interim's range begins with the long reply: given cut it would be counted covered — nothing is written, nothing called.
    await h.reply(id, s, "在吗");
    expect(await h.runWith("在的。")).toBe(true);
    expect((await h.queuedOf(id)).map((r) => r.report)).toEqual(["interim"]);
    const before = w.gateway.calls.length;
    expect(await w.app.agentWorker.runOnce()).toBe(true);
    await h.idle();
    expect(w.gateway.calls.length).toBe(before);
    expect(await h.reportsOf(id)).toEqual(first);
    expect(await h.errandRow(id)).toMatchObject({ state: "open" });
    expect(await h.end(id)).toBe(200);
    expect((await h.owedOf(id)).map((o) => o.kind)).toEqual(["final"]);
    for (let i = 0; i < 20 && (await h.reportsOf(id)).length === 1; i++) expect(await h.runWith(`小周说周六可以，要带三脚架。${i}`)).toBe(true);
    expect((await h.reportsOf(id)).map((r) => r.kind)).toEqual(["interim", "final"]);
    const asked = JSON.stringify(w.gateway.calls.slice(before).map((c) => ({ system: c.system, messages: c.messages })));
    expect(asked).toContain("最后一句是带上三脚架");
    expect((await h.reportsOf(id)).at(-1)!.upto).toBe((await h.errandRow(id)).end_seq);
  });
});
