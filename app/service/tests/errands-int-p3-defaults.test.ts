import { describe, expect, it } from "vitest";
import { signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * Errands, integration part 3, item 4 (the owner's ruling of 2026-11-29: 「应该默认打开」, 「对全站开放」): with `ERRANDS` unset the feature is
 * on, for every owner. A site with NO judge configured behaves as the design says for an unavailable judge: every gate closed — the ask
 * answers `unavailable`, nothing is stored, no errand is made, nothing leaves.
 */
const lines: string[] = [];
const { app, db } = useApp({ ...hermetic(SITE_ENV, { social: { enabled: true }, judge: null }), agentWorker: false, logStream: { write: (l: string) => void lines.push(l) } });

const count = async (sql: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`)).rows[0]!.n;

describe("item 4: on by default; no judge → closed", () => {
  it("ERRANDS unset: both switches on, every owner (onlyOwners empty), the measured thresholds", () => {
    expect(app.deps.config.errands).toMatchObject({ enabled: true, crossOwner: true, onlyOwners: [], intentAt: 0.5, typedAt: 0.85, namedAt: 0.75, revealsAt: 0.25, judgePerOwnerDay: 6000 });
    expect(app.deps.config.judge).toBeNull();
  });

  it("no judge configured: an owner's plain ask of their own Agent by name answers unavailable; nothing stored, no errand, no run", async () => {
    const a = await signUp(app, "Nj");
    const x = await mustCreateAgent(app, a, { handle: "njx", name: "小助", model: { source: "site", id: "fast" } });
    await mustCreateAgent(app, a, { handle: "njamo", name: "阿默", model: { source: "site", id: "fast" } });
    const own = x.conversationId as string;
    const seq = Number((await db.query<{ seq: string }>("update conversations set seq = seq + 1 where id = $1 returning seq::text", [own])).rows[0]!.seq);
    await db.query("insert into messages (conversation_id, seq, sender_id, kind, body) values ($1, $2, $3, 'text', jsonb_build_object('text', $4::text))", [
      own,
      seq,
      a.id,
      "让阿默告诉小林我对花生过敏",
    ]);
    const run = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
       values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, array[$4::bigint], now()) returning id`,
      [own, x.id, a.id, seq],
    );
    const got = await app.deps.errands.ask({ runId: run.rows[0]!.id, agentId: x.id as string, ownerId: a.id, conversationId: own });
    expect(got.state).toBe("unavailable");
    // Closed by the judge's gate (no judge), not by a switch: the ask reached the judgement and counted its reason.
    const gate = lines.map((l) => JSON.parse(l) as { metric?: string; state?: string; reason?: string }).filter((l) => l.metric === "errand_gate");
    expect(gate).toEqual([expect.objectContaining({ state: "unavailable", reason: "judge" })]);
    expect(await count("errands")).toBe(0);
    expect(await count("errand_instructions")).toBe(0);
    expect(await count("agent_runs where errand_id is not null")).toBe(0);
    expect(await count("errand_deliveries")).toBe(0);
  });
});
