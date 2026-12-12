import { describe, expect, it, vi } from "vitest";
import { sweepDiagnostics, writeDiagnostics } from "../src/agents/diagnostics.ts";
import { signUp } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";

const { app, db } = useApp({ agentWorker: false });
const record = {
  version: 1, window_tokens: 16000, window_basis: "saved", output_cap: 2048, thinking_allowance: 0, reasoning_asked: "none", reasoning_sent: "none",
  system_tokens: 700, history_budget: 11000, tool_reservation: 0, shown_entries: 2, summary_backlog: 0, summary_carried: false,
  tools_offered: 0, tools_removed_for_room: false, drawing: "unavailable", tool_rounds: 0, forced_final: null, plain_fallback: false,
};

async function fixture() {
  const owner = await signUp(app, "records");
  const agent = await mustCreateAgent(app, owner);
  const { id, revision } = (await db.query(
    `insert into agent_runs (purpose, owner_id, agent_id, conversation_id, status, covers_seq, finished_at)
     values ('reply', $1, $2, $3, 'done', 1, now()) returning id, xmin::text as revision`,
    [owner.id, agent.id, agent.conversationId],
  )).rows[0];
  const run = { id, ownerId: owner.id, agentId: agent.id, conversationId: agent.conversationId };
  const warn = vi.fn();
  const write = async () => {
    await writeDiagnostics(db, { warn }, run, revision, record);
    expect(warn).not.toHaveBeenCalled();
  };
  const read = async () => (await db.query("select diagnostics from agent_runs where id = $1", [id])).rows[0]?.diagnostics;
  return { run, write, read };
}

describe("a reply's one late update", () => {
  it("the sweep clears only the record after thirty days and a late write cannot put it back", async () => {
    const { run, write, read } = await fixture();
    expect(await read()).toBeNull();
    await write();
    expect(await read()).toEqual(record);
    await sweepDiagnostics(db);
    expect(await read()).toEqual(record);
    await db.query("update agent_runs set finished_at = now() - interval '31 days' where id = $1", [run.id]);
    await sweepDiagnostics(db);
    await write();
    expect(await read()).toBeNull();
  });

  it("a deleted run stays gone and a conversation's scrub of a retained run wins even when the record was still null", async () => {
    const { run, write, read } = await fixture();
    await db.query("update agent_runs set diagnostics = null where conversation_id = $1", [run.conversationId]);
    await write();
    expect(await read()).toBeNull();
    await db.query("delete from agent_runs where id = $1", [run.id]);
    await write();
    expect(await read()).toBeUndefined();
  });

  it("a retained run loses its record when the conversation is anonymised, even if the late update follows", async () => {
    const { run, write, read } = await fixture();
    await write();
    expect(await read()).toEqual(record);
    const other = (await db.query("insert into conversations (type, creator_id, title) values ('group', $1, 'G') returning id", [run.ownerId])).rows[0].id;
    await db.query("update agent_runs set conversation_id = $2 where id = $1", [run.id, other]);
    await write();
    expect(await read()).toBeNull();
  });

  it.each([true, false])("erasure clears the account's records whether the update reached the run first or not (%s)", async (first) => {
    const { run, write, read } = await fixture();
    if (first) await write();
    await db.query("insert into erasures (principal_id) values ($1)", [run.ownerId]);
    await write();
    expect(await read()).toBeNull();
  });
});
