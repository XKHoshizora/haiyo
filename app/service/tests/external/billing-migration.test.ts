import { afterAll, describe, expect, it } from "vitest";
import { runMigrations, undoMigration } from "../../src/migrate.ts";
import { settle } from "../../src/metering/settle.ts";
import { signUp } from "../helpers/actors.ts";
import { SITE_ENV } from "../helpers/agents.ts";
import { testDatabaseUrl } from "../helpers/env.ts";
import { seedErrand } from "../helpers/errands.ts";
import { useApp } from "../helpers/harness.ts";
import { SOCIAL_ON } from "../helpers/social.ts";

/**
 * External Agents, task S6 (fix round 1, review finding 7): migration 085's Down on a POPULATED database. An external Agent's admitted
 * and settled answer of another owner's errand is left as never admitted — `source`, `billing` and `admitted_at` cleared — so it counts
 * toward nothing any more (not an asker's turn), and its usage row, which charged nothing, loses its source; the Up puts the schema back.
 * Through the real runner on this database; whatever happens, the last step puts every migration back.
 */
const { app, db } = useApp({ env: SITE_ENV, config: SOCIAL_ON, agentWorker: false });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
let n = 0;
const person = () => signUp(app, `exbm${++n}x${Math.floor(Math.random() * 1e6)}`);

describe("085 on a populated database", () => {
  it("Down leaves an external errand answer as never admitted (no asker turn), its usage row without a source; Up puts the schema back", async () => {
    expect(await last()).toBe("085_external_billing");
    const a = await person();
    const b = await person();
    const { errand, s } = await seedErrand(app, { a, b, state: "open" });
    const { rows } = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, admitted_at, started_at,
                               errand_id, errand_step, source, billing)
       values ('reply', 'running', $1, $2, $3, $4, 'others', 'agent', now(), now(), $5, 'answer', 'external', 'key') returning id`,
      [s, errand.targetId, errand.targetOwnerId, errand.ownerId, errand.id],
    );
    const id = rows[0]!.id;
    await db.tx((t) => settle(t, app.deps.config, id, null, { inputChars: 0, outputChars: 0 }, "done", new Date(), { log: app.log }));
    const turns = async () =>
      (await db.query<{ n: number }>("select count(*)::int as n from agent_runs where errand_id = $1 and errand_step = 'answer' and admitted_at is not null", [errand.id])).rows[0]!.n;
    expect(await turns()).toBe(1);
    try {
      await undoMigration(url, "085_external_billing", sure);
      expect(await last()).toBe("084_external_waiting");
      expect((await db.query("select source, model, admitted_at from agent_runs where id = $1", [id])).rows).toEqual([{ source: null, model: null, admitted_at: null }]);
      expect((await db.query("select source, model, cost_micro::text as cost from usage_records where run_id = $1", [id])).rows).toEqual([{ source: null, model: null, cost: "0" }]);
      // Not an asker's turn any more (the per-asker numbers count admitted answers by `admitted_at`).
      expect(await turns()).toBe(0);
      // The old checks hold again: an external row is refused.
      await expect(db.query("update agent_runs set source = 'external' where id = $1", [id])).rejects.toThrow();
      await expect(db.query("update usage_records set source = 'external' where run_id = $1", [id])).rejects.toThrow();
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe("085_external_billing");
      // And the new ones again.
      await expect(db.query("update usage_records set source = 'site' where run_id = $1", [id])).rejects.toThrow();
      await db.query("update agent_runs set source = 'external', billing = 'key', admitted_at = now() where id = $1", [id]);
      await db.query("update usage_records set source = 'external' where run_id = $1", [id]);
    } finally {
      await runMigrations(url, { quiet: true });
    }
  }, 120_000);
});
