import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";

const { app, db } = useApp({ env: SITE_ENV, agentWorker: false });
const down = readFileSync(new URL("../migrations/173_timer_lines.sql", import.meta.url), "utf8").split("-- Down Migration")[1]!;
const UNDONE = new Error("the test's own rollback");

it("undoing 173 with two timers of one message at one time leaves the first running, and forgets the lines before the newest", async () => {
  const owner = await signUp(app, "undo173");
  const agent = await mustCreateAgent(app, owner);
  const rule = JSON.stringify({ repeat: "daily", time: "08:00" });
  for (const [n, what, seq] of [[1, "吃药", 5], [2, "浇花", 5], [3, "浇花", 7]] as const)
    await db.query(
      `insert into agent_timers (agent_id, owner_id, conversation_id, n, rule, what, said, said_seq, said_seqs, next_at)
       values ($1, $2, $3, $4, $5::jsonb, $6, '话', $7, array[3, $7::bigint], now() + interval '1 day')`,
      [agent.id, owner.id, agent.conversationId, n, rule, what, seq],
    );
  await expect(
    db.tx(async (t) => {
      await t.query(down);
      const { rows } = await t.query("select n, state, why, next_at is null as never, to_jsonb(a) ? 'said_seqs' as lines from agent_timers a where agent_id = $1 order by n", [agent.id]);
      expect(rows).toEqual([
        { n: 1, state: "on", why: null, never: false, lines: false },
        { n: 2, state: "stopped", why: "owner", never: true, lines: false },
        { n: 3, state: "on", why: null, never: false, lines: false },
      ]);
      throw UNDONE;
    }),
  ).rejects.toBe(UNDONE);
});
