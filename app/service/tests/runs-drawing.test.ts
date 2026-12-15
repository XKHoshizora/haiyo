import { afterEach, describe, expect, it } from "vitest";
import { RUN_COLUMNS, type RunRow } from "../src/agents/runs.ts";
import type { ImageEngine } from "../src/images/engine.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * A reply that is drawing, as a page that loaded or connected again meanwhile reads it (`GET …/run`, `GET …/runs`): the `activity`
 * push said `image` when the drawing began and is not sent again, so the answer says it — while the run's picture record is reserved
 * or dispatched (its request to the vendor about to leave or not answered yet), and only then. Runs and records are written by hand:
 * the worker never runs here and no engine is called.
 */
const IMAGES = { enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 6_000_000, costMicroUsd: 6000 }, siteUsdPerDay: 1 };
const ENV = { ...SITE_ENV, IMAGES: JSON.stringify(IMAGES) };
const engine: ImageEngine = { model: "gpt-image-2.6-sunburst", generate: async () => ({ kind: "made", bytes: await plainPng(64, 48) }) };
const gateway = scriptedGateway();
const { app, db } = useApp({ env: ENV, models: gateway, agentWorker: false, tools: true, imageEngine: engine });

afterEach(() => {
  expect(gateway.pending()).toBe(0);
});

const FAST = { source: "site", id: "fast" } as const;
let txn = 0;
const say = async (who: Actor, conv: string, text: string): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `dr${++txn}` });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
  return sent.json.message.seq as number;
};

/** A reply of `agentId` to its owner's message `seq` in `conv`, running now (as the worker's claim leaves it); any reply queued before it is gone. */
async function running(conv: string, agentId: string, ownerId: string, seq: number): Promise<RunRow> {
  await db.query("update agent_runs set status = 'cancelled', finished_at = now() where conversation_id = $1 and status in ('queued', 'running')", [conv]);
  const { rows } = await db.query<RunRow>(
    `insert into agent_runs as r (purpose, conversation_id, agent_id, owner_id, status, covers_seq, call_seqs, triggered_by, started_at)
     values ('reply', $1, $2, $3, 'running', $4, array[$4]::bigint[], 'human', now()) returning ${RUN_COLUMNS}`,
    [conv, agentId, ownerId, seq],
  );
  return rows[0]!;
}

/** The run's picture record for the message at `seq`, in `state`. */
async function picture(run: RunRow, conv: string, agentId: string, ownerId: string, seq: number, state: "reserved" | "dispatched"): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into image_generations (owner_id, agent_id, conversation_id, trigger_seq, requester_id, run_id, state, model, price_version, reserved_micro, subject, dispatched_at)
     values ($1, $2, $3, $4, $1, $5, $6, 'm', '1', 0, '', case when $6 = 'dispatched' then now() end)
     returning id`,
    [ownerId, agentId, conv, seq, run.id, state],
  );
  return rows[0]!.id;
}
const moveTo = (id: string, state: string, closed = false) =>
  db.query("update image_generations set state = $2, dispatched_at = coalesce(dispatched_at, now()), closed_at = case when $3 then now() end where id = $1", [id, state, closed]);

describe("a reply that is drawing, read again by a page that loaded or connected since", () => {
  it("its Agent's own conversation: GET …/run says activity image while the record is reserved or dispatched; stored, or the run ended, it says nothing", async () => {
    const owner = await signUp(app, "draw_own");
    const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短地回答。" });
    const conv = agent.conversationId as string;
    const seq = await say(owner, conv, "画一只橘猫");
    const run = await running(conv, agent.id, owner.id, seq);
    const read = async () => (await api(app, owner, "GET", `/api/conversations/${conv}/run`)).json;
    const live = { id: run.id, status: "running", retryable: false };

    expect(await read()).toEqual({ run: live });
    const record = await picture(run, conv, agent.id, owner.id, seq, "reserved");
    expect(await read()).toEqual({ run: live, activity: "image" });
    await moveTo(record, "dispatched");
    expect(await read()).toEqual({ run: live, activity: "image" });
    // Stored: the picture is made and the reply's words are still to come — no longer drawing.
    await db.query("update image_generations set state = 'stored', stored_at = now() where id = $1", [record]);
    expect(await read()).toEqual({ run: live });
    // An open record of a run that has ended says nothing either.
    await moveTo(record, "dispatched");
    await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [run.id]);
    expect(await read()).toEqual({ run: { ...live, status: "done" } });
  });

  it("a group: GET …/runs says activity image on the drawing Agent's entry, to its owner and to every other member; once the record failed, nothing", async () => {
    const owner = await signUp(app, "draw_owner");
    const member = await signUp(app, "draw_member");
    const g = await group(app, owner, "draw", [member, await signUp(app, "draw_third")]);
    const agent = await mustCreateAgent(app, owner, { handle: "painter", name: "painter", model: FAST, persona: "简短地回答。" });
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    const seq = await say(owner, g, "画一只橘猫");
    const run = await running(g, agent.id, owner.id, seq);
    const record = await picture(run, g, agent.id, owner.id, seq, "dispatched");
    const runs = async (who: Actor) => (await api(app, who, "GET", `/api/conversations/${g}/runs`)).json.runs;
    const live = { id: run.id, status: "running", retryable: false };

    expect(await runs(member)).toEqual([{ agentId: agent.id, state: "replying", activity: "image" }]);
    expect(await runs(owner)).toEqual([{ agentId: agent.id, state: "replying", run: live, activity: "image" }]);
    await moveTo(record, "failed", true);
    expect(await runs(member)).toEqual([{ agentId: agent.id, state: "replying" }]);
    expect(await runs(owner)).toEqual([{ agentId: agent.id, state: "replying", run: live }]);
  });
});
