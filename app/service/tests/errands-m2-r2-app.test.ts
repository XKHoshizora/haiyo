import { expect, test } from "vitest";
import { lockConversation } from "../src/conversations/store.ts";
import { ERRAND_LINES } from "../src/conversations/system.ts";
import type { Built } from "../src/errands/basis.ts";
import { queueTurn, readErrand } from "../src/errands/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import { signUp } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * Errands milestone 2, R2 fix round 2, F3 (review finding 6): X's step through the APPLICATION as app.ts puts it together — its reply worker,
 * its port, its errands service and outbox — with the clamp lifted (`errandsBuilt`, as I3's flip will). The factory hands the port its
 * privacy judge (`judge: deps.judge`), so a step's `reveals` is judged, not failed closed; with A's judge count used up, the thread ends
 * `unavailable (judge)` and A is told §4's `privacy_spent` — the line DELIVERED into A's own conversation with X once X's final is written
 * (I3: the closing line is held until its side's final).
 */
const LIFTED: Built = { steps: true, extensions: true };
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 100_000 };
const gateway = scriptedGateway();
const judge = scriptedJudge().answer(() => ({ "reveals_*": 0.1 }));

const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true, turnsPerSide: 20 }) }, { social: { enabled: true }, judge: JUDGE }),
  agentWorker: false,
  models: gateway,
  judge,
  errandsBuilt: LIFTED,
});

const say = (s: string, who: string, text: string, txn: string) =>
  db.tx(async (t) => {
    await lockConversation(t, s);
    return Number((await insertMessage(t, s, who, "text", { text }, txn)).seq);
  });

test("F3: A's judge count used up at a lifted step's reveals → the thread ends unavailable (judge), and A's own chat with X shows `privacy_spent`, delivered", async () => {
  const a = await signUp(app, "r2app_a");
  const b = await signUp(app, "r2app_b");
  const e = await seedErrand(app, { a, b, state: "open", nextSide: "initiator" });
  const s = e.s!;
  await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null, memory = true, shared_notes = true where principal_id = any($1::uuid[])", [[e.x, e.y]]);
  await say(s, e.x, "你好，想约个时间。", `errand:${e.errand.id}:opening`);
  await say(s, e.y, "周五不行，周六可以吗？", "y-r2app");
  // What the privacy judgement would be asked about: a vault note of A's and a hearsay item of X's.
  await db.query("insert into owner_notes (owner_id, text, vault) values ($1, '主人下周要去医院复查', true)", [a.id]);
  await db.query("insert into agent_hearsay (agent_id, conversation_id, speaker_name, text, said_at) values ($1, $2, '小周', '小周说他下个月搬家', now())", [e.x, e.own]);
  await db.query("update errands set opening_text = '你好，想约个时间。', revision = 1, notes_revision = 1, initiator_turns = 1, target_turns = 1, thread_seq = 2, next_side = 'initiator' where id = $1", [e.errand.id]);
  // A's judge count used up (today, and the days around it whatever the site's clock says).
  await db.query("insert into errand_judge_usage (owner_id, day, calls) select $1, current_date + d, 1000000 from generate_series(-1, 1) d", [a.id]);
  const queued = await db.tx(async (t) => {
    await lockConversation(t, s);
    return queueTurn(t, e.errand.id, "initiator", "step", { built: LIFTED, turnsPerSide: 20 });
  });
  expect(queued).not.toBe("deferred");
  gateway.reply("主人那天要去复查，所以改到周六。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  // The outbox the app's errands service runs after the commit.
  await app.deps.errands.idle();
  const ended = (await readErrand(db, e.errand.id))!;
  expect([ended.state, ended.endReason, ended.endCause]).toEqual(["ended", "unavailable", "judge"]);
  // Nothing of X's step posted in S.
  expect((await db.query("select 1 from messages where conversation_id = $1 and sender_id = $2", [s, e.x])).rowCount).toBe(1);
  // I3 (design v3, closing lines): the ending owes both finals and HOLDS each side's line until that side's final — A's `privacy_spent`
  // and B's `peer_stopped` written, neither delivered yet.
  const held = async () =>
    (
      await db.query<{ a: boolean; code: string; sent: boolean }>(
        "select owner_id = $2 as a, code, message_id is not null as sent from errand_deliveries where errand_id = $1 and kind = 'line' order by owner_id = $2 desc",
        [e.errand.id, a.id],
      )
    ).rows;
  expect(await held()).toEqual([
    { a: true, code: "privacy_spent", sent: false },
    { a: false, code: "peer_stopped", sent: false },
  ]);
  const finals = async () =>
    (await db.query<{ x: boolean; status: string }>("select agent_id = $2 as x, status from agent_runs where errand_id = $1 and errand_report = 'final' order by agent_id = $2 desc", [e.errand.id, e.x])).rows;
  expect(await finals()).toEqual([
    { x: true, status: "queued" },
    { x: false, status: "queued" },
  ]);
  // The two finals run (the app's worker), each releasing its side's line.
  for (let i = 0; i < 2; i++) {
    gateway.reply("（总结）");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await app.deps.errands.idle();
  }
  expect(await finals()).toEqual([
    { x: true, status: "done" },
    { x: false, status: "done" },
  ]);
  expect(await held()).toEqual([
    { a: true, code: "privacy_spent", sent: true },
    { a: false, code: "peer_stopped", sent: true },
  ]);
  // What A READS: the line delivered into A's own conversation with X — `privacy_spent`, in its sentence — and no `unavailable_self`.
  const lines = (
    await db.query<{ code: string; text: string }>(
      "select body ->> 'code' as code, body ->> 'text' as text from messages where conversation_id = $1 and kind = 'system' and body ->> 'event' = 'errand_line' and body ->> 'errandId' = $2 order by seq",
      [e.own, e.errand.id],
    )
  ).rows;
  expect(lines.map((l) => l.code)).toEqual(["privacy_spent"]);
  const xName = (await db.query<{ n: string }>("select display_name as n from principals where id = $1", [e.x])).rows[0]!.n;
  expect(lines[0]!.text).toBe(ERRAND_LINES.privacy_spent!.replace(/\{X\}/g, xName));
});
