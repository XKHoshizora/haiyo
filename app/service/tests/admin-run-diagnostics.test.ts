import { randomUUID } from "node:crypto";
import { beforeEach, expect, it } from "vitest";
import { WHEN_ADMIN_WIRED } from "./helpers/external-routes.ts";
import { useApp } from "./helpers/harness.ts";
import { ADMIN_ENV, clearOperators, enrolledOwner, makePerson } from "./helpers/operators.ts";

const { app, db } = useApp({ env: ADMIN_ENV, agentWorker: false });
beforeEach(async () => { await clearOperators(db); });

const diagnostics = {
  version: 1, window_tokens: 16000, window_basis: "default", output_cap: 9024, thinking_allowance: 6976, reasoning_asked: "max", reasoning_sent: "max",
  system_tokens: 1000, history_budget: 500, tool_reservation: 5000, shown_entries: 1, summary_backlog: 0, summary_carried: false,
  tools_offered: 1, tools_removed_for_room: false, drawing: "offered", tool_rounds: 1, forced_final: "room", plain_fallback: false,
};

async function reply(owner: string, record: unknown, days = 0) {
  const agent = (await db.query("insert into principals (kind, handle, display_name, owner_id) values ('agent', $1, 'A', $2) returning id", ["a" + randomUUID().slice(0, 8), owner])).rows[0].id;
  const conversation = (await db.query("insert into conversations (type, creator_id, title) values ('group', $1, 'G') returning id", [owner])).rows[0].id;
  const id = (await db.query(
    `insert into agent_runs (purpose, owner_id, agent_id, conversation_id, status, covers_seq, finished_at, diagnostics)
     values ('reply', $1, $2, $3, 'done', 1, now() - $4 * interval '1 day', $5) returning id`,
    [owner, agent, conversation, days, record],
  )).rows[0].id;
  await db.query(
    `insert into usage_records (owner_id, agent_id, run_id, purpose, source, model, outcome, created_at)
     values ($1, $2, $3, 'reply', 'site', 'm', 'done', now() - $4 * interval '1 day')`,
    [owner, agent, id, days],
  );
  return id;
}

it("the usage tab pages through this person's replies alone and opens one record under the same permission", async () => {
  const operator = await enrolledOwner(app, db);
  const get = (path: string) => operator.b.call("GET", path);
  const owner = await makePerson(db, "usage");
  const list = `/api/admin/people/${owner.id}/usage/runs`;
  const path = (id: string) => `/api/admin/runs/${id}/diagnostics`;
  for (const route of WHEN_ADMIN_WIRED) expect(app.routeList.some((r) => `${r.method} ${r.url}` === route)).toBe(true);
  const old = await reply(owner.id, diagnostics, 40);
  const first = await reply(owner.id, null);
  const last = await reply(owner.id, diagnostics);
  await reply((await makePerson(db, "separate")).id, diagnostics);
  const page = await get(list + "?limit=1");
  expect(page.json).toEqual({ rows: [{ at: expect.any(String), id: last }], next: expect.any(String) });
  expect((await get(list + "?before=" + page.json.next)).json).toEqual({ rows: [{ at: expect.any(String), id: first }], next: null });
  expect((await get(path(last))).json).toEqual({ diagnostics });
  for (const id of [first, old]) expect((await get(path(id))).json).toEqual({ diagnostics: null });
  expect((await get(path(randomUUID()))).status).toBe(404);
  expect((await get(path("bad"))).status).toBe(400);
  expect((await get(path(last) + "?extra=1")).status).toBe(400);
  // A bad row, including an unexpected key, can never be a way around the closed record at the write.
  await db.query("update agent_runs set diagnostics = diagnostics || '{\"extra\":1}'::jsonb where id = $1", [last]);
  expect((await get(path(last))).json).toEqual({ diagnostics: null });
  await db.query("insert into erasures (principal_id) values ($1)", [owner.id]);
  expect((await get(path(last))).status).toBe(404);
  expect((await get(list)).json).toEqual({ rows: [], next: null });
  await db.query("update operators set role = 'support' where id = $1", [operator.operatorId]);
  for (const url of [list, path(last)]) expect((await get(url)).status).toBe(403);
});
