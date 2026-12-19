import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";

const { app, db } = useApp({ env: SITE_ENV, agentWorker: false });
const down = readFileSync(new URL("../migrations/169_report_additions.sql", import.meta.url), "utf8").split("-- Down Migration")[1]!;

it.each(["agent_reports", "look_reports"])("169 refuses to truncate combined evidence in %s on rollback", async (table) => {
  const owner = await signUp(app, "rollback169");
  const agent = await mustCreateAgent(app, owner);
  const note = "x".repeat(501);
  await db.query(table === "agent_reports"
    ? "insert into agent_reports (reporter_id, target_kind, agent_id, reason, note) values ($1, 'agent', $2, 'other', $3)"
    : "insert into look_reports (reporter_id, agent_id, revision, note) values ($1, $2, 1, $3)", [owner.id, agent.id, note]);
  await expect(db.tx((t) => t.query(down))).rejects.toMatchObject({ code: "23514", constraint: table + "_note_check" });
  expect((await db.query(`select char_length(note) as n from ${table} where reporter_id = $1`, [owner.id])).rows).toEqual([{ n: note.length }]);
});
