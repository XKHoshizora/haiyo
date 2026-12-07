import { describe, expect, test } from "vitest";
import { postAsAgent } from "../src/agents/conversation.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { queueTurn, readErrand } from "../src/errands/store.ts";
import { sweep } from "../src/errands/sweep.ts";
import { exactTs } from "../src/memory/write.ts";
import { insertMessage } from "../src/messages/model.ts";
import { signUp } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { CLAMPED, M1_QUEUE, seedErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * Errands milestone 2, S0b fix round 2, item B: the ANSWER's post (conversation.ts `errandRefusal`) keeps milestone 1's outcomes when Y's
 * first answer was shown a note that has changed since. Its order: the conversation S → both Agents → the errand → the checks (switches,
 * `reach`) → the clamp → B's notes rooms (`shownNoteChanged`, the post's last locks) → the clock (the thread's lifetime) → the changed note.
 * - The thread expired: it ends `expired`, whatever else changed — at milestone 1 the sweep ended it so, and the post now does at once.
 * - The thread live: the run is marked `notes_changed`, nothing is posted, the thread stays open for the retry.
 *
 * This file imports nothing of S0b (no `errands/basis.ts`, the post's `built` left out): both tests pass on 1fda8a6f, the commit before
 * S0b, as on the fixed code. The post's own outcome at the moment of expiry (ended there, the run `errand_ended`) is in
 * errands-m2-s0b.test.ts.
 * I3's flip: the constants are lifted (there, 72 h settles the thread `fuse_hours`, D3), so milestone 1's outcomes are pinned to the clamp
 * that still exists (`CLAMPED`, passed to the post, the queue and the sweep — the one thing of S0b this file now names).
 */
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, { social: { enabled: true } }),
  agentWorker: false,
});

/** The configuration with `turnsPerSide` 20 (its top). */
const twenty = (): Config => ({
  ...app.deps.config,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, turnsPerSide: 20 },
});
const log = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };

const textsOf = async (s: string, sender: string) =>
  (await db.query<{ text: string }>("select body ->> 'text' as text from messages where conversation_id = $1 and sender_id = $2 and kind <> 'system' order by seq", [s, sender])).rows.map((r) => r.text);
const interruptedOf = async (id: string) => (await db.query<{ interrupted: string | null }>("select interrupted from agent_runs where id = $1", [id])).rows[0]!.interrupted;

/**
 * A cross-owner thread of A's X with B's Y, `open`, X's opening in S, Y next; Y's first answer queued and then running (admitted, its
 * thread position read), shown one of B's notes, which B has since put in the vault; with `expired` the thread past its lifetime. Then
 * the answer's post.
 */
async function shownAnswer(tag: string, o: { expired: boolean }) {
  const seeded = await seedErrand(app, { a: await signUp(app, `m1_a_${tag}`), b: await signUp(app, `m1_b_${tag}`), state: "open", nextSide: "target" });
  const s = seeded.s!;
  await db.tx(async (t) => {
    await lockConversation(t, s);
    await insertMessage(t, s, seeded.x, "text", { text: "你好，我替主人来问问周末的安排。" }, `errand:${seeded.errand.id}:opening`);
  });
  await db.query("update errands set initiator_turns = 1, target_turns = 0, thread_seq = 1, next_side = 'target' where id = $1", [seeded.errand.id]);
  const b = (await readErrand(db, seeded.errand.id))!.targetOwnerId;
  const note = (
    await db.query<{ id: string; v: string }>(`insert into owner_notes (owner_id, text, vault) values ($1, '周末有空', false) returning id, ${exactTs("updated_at")} as v`, [b])
  ).rows[0]!;
  const q = await db.tx((t) => queueTurn(t, seeded.errand.id, "target", "answer", M1_QUEUE));
  if (q === "deferred") throw new Error("deferred");
  await db.query("update agent_runs set status = 'running', started_at = now(), errand_thread_seq = 1, shown_notes = $2::jsonb where id = $1", [
    q.run.id,
    JSON.stringify([{ kind: "owner", id: note.id, version: note.v }]),
  ]);
  await db.query("update owner_notes set vault = true where id = $1", [note.id]);
  if (o.expired) await db.query("update errands set opened_at = now() - interval '73 hours' where id = $1", [seeded.errand.id]);
  const posted = await db.tx((t) => postAsAgent(t, seeded.y, s, q.run.id, { text: "周六可以。", reasoning: "", stopped: false, truncated: false }, "k7f2ab", twenty(), "reply", seeded.errand.id, CLAMPED));
  return { errandId: seeded.errand.id, s, y: seeded.y, runId: q.run.id, posted };
}

describe("the answer's post with a changed shown note: milestone 1's outcomes (turnsPerSide 20)", () => {
  test("the thread expired AND a shown note changed → nothing posted, and the thread ends expired", async () => {
    const r = await shownAnswer("exp", { expired: true });
    expect(r.posted).toMatchObject({ refused: "errand_ended" });
    await sweep({ db, config: twenty(), log, post: async () => {}, notesPass: () => {}, built: CLAMPED });
    expect(await textsOf(r.s, r.y)).toEqual([]);
    const e = (await readErrand(db, r.errandId))!;
    expect([e.state, e.endReason, e.targetTurns]).toEqual(["ended", "expired", 0]);
  });

  test("a shown note changed, the thread live → notes_changed, nothing posted, the thread open for the retry", async () => {
    const r = await shownAnswer("live", { expired: false });
    expect(r.posted).toMatchObject({ refused: "errand_ended" });
    expect(await interruptedOf(r.runId)).toBe("notes_changed");
    expect(await textsOf(r.s, r.y)).toEqual([]);
    const e = (await readErrand(db, r.errandId))!;
    expect([e.state, e.targetTurns]).toEqual(["open", 0]);
  });
});
