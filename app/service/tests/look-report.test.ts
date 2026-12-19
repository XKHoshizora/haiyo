import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { REPORT_NOTE_MAX } from "../src/social/reports.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";

/**
 * 举报这张形象 (design docs/design/2026-12-07-agent-look.md §5, task L5's service part): `POST /api/agents/:id/look/report
 * {revision, note?}`. Whoever may see that look (`lookSeenSql`) may report the revision they were shown; anything else — no such
 * Agent, no look, a look not theirs to see, a revision that is no longer the current one — is the same 404, so nobody learns of a
 * look by reporting it. One open report per reporter, Agent and revision (`look_reports_one_open_idx`): a repeat is answered with the
 * first. NOT gated by the social switch: this file runs with it off. Five a minute: look-report-limit.test.ts.
 */
const lines: string[] = [];
const { app, db } = useApp({ env: { ...SITE_ENV, RATE_LIMIT_SCALE: "1000" }, agentWorker: false, logStream: { write: (line) => void lines.push(line) } });

let n = 0;
const tag = () => `${++n}${Math.random().toString(36).slice(2, 5)}`;

async function upload(owner: Actor, agentId: string): Promise<number> {
  const res = await app.inject({ method: "PUT", url: `/api/agents/${agentId}/look`, headers: { cookie: owner.cookie, "content-type": "image/png" }, payload: await plainPng(20, 30) });
  expect(res.statusCode).toBe(200);
  return (JSON.parse(res.body) as { look: { revision: number } }).look.revision;
}

async function seat(conv: string, principalId: string): Promise<void> {
  await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) select id, $2, 'speaker', seq from conversations where id = $1", [conv, principalId]);
}

/** An owner, an Agent with a look (revision 1) seated in a group with `co`, and a stranger who shares nothing with it. */
async function world() {
  const t = tag();
  const owner = await signUp(app, `lro${t}`);
  const co = await signUp(app, `lrc${t}`);
  const stranger = await signUp(app, `lrs${t}`);
  const agent = (await mustCreateAgent(app, owner, { handle: `lry${t}` })) as { id: string };
  const g = await group(app, owner, "look report", [co, await signUp(app, `lrm${t}`)]);
  await seat(g, agent.id);
  const revision = await upload(owner, agent.id);
  return { owner, co, stranger, agent, group: g, revision };
}

const report = (who: Actor, agentId: string, body: unknown) => api(app, who, "POST", `/api/agents/${agentId}/look/report`, body);
const rows = async (agentId: string) =>
  (await db.query<{ id: string; reporter_id: string; revision: number; note: string; handled_at: Date | null; outcome: string | null }>(
    "select id, reporter_id, revision, note, handled_at, outcome from look_reports where agent_id = $1 order by created_at, id",
    [agentId],
  )).rows;

describe("POST /api/agents/:id/look/report", () => {
  it("a co-member reports the revision they were shown, with the social switch off: 201 {id, fresh}; one row with the note; the log has no note", async () => {
    const w = await world();
    lines.length = 0;
    const NOTE = "NOTE_CANARY 这张图不合适";
    const res = await report(w.co, w.agent.id, { revision: w.revision, note: `  ${NOTE}  ` });
    expect(res.status).toBe(201);
    expect(res.json).toEqual({ id: expect.any(String), fresh: true });
    expect(await rows(w.agent.id)).toEqual([{ id: res.json.id, reporter_id: w.co.id, revision: w.revision, note: NOTE, handled_at: null, outcome: null }]);
    // Without a note: an empty one.
    const other = await signUp(app, `lrn${tag()}`);
    await seat(w.group, other.id);
    expect((await report(other, w.agent.id, { revision: w.revision })).status).toBe(201);
    expect((await rows(w.agent.id))[1]).toMatchObject({ reporter_id: other.id, note: "" });
    expect(lines.some((l) => l.includes("look_reported"))).toBe(true);
    expect(lines.join("\n")).not.toContain("NOTE_CANARY");
  });

  it("the same reporter can add to an open report's note, and a new revision is a new report", async () => {
    const w = await world();
    const first = await report(w.co, w.agent.id, { revision: w.revision, note: "first" });
    const again = await report(w.co, w.agent.id, { revision: w.revision, note: "second" });
    expect([first.status, again.status]).toEqual([201, 201]);
    expect(again.json.id).toBe(first.json.id);
    expect((await rows(w.agent.id)).map((r) => r.note)).toEqual(["first\n\n补充\nsecond"]);
    expect(again.json.fresh).toBe(false);
    // Once the operator handled it, reporting that revision again is a new report.
    await db.query("update look_reports set handled_at = now(), outcome = 'dismissed' where id = $1", [first.json.id]);
    const third = await report(w.co, w.agent.id, { revision: w.revision });
    expect(third.status).toBe(201);
    expect(third.json.id).not.toBe(first.json.id);
    // A replacement is another picture: reporting it is another report.
    const next = await upload(w.owner, w.agent.id);
    const fourth = await report(w.co, w.agent.id, { revision: next });
    expect(fourth.status).toBe(201);
    expect((await rows(w.agent.id)).map((r) => r.revision)).toEqual([w.revision, w.revision, next]);
  });

  it("a revision that is no longer the current one is 404 not_found, as for a look that is gone; nothing is written", async () => {
    const w = await world();
    const next = await upload(w.owner, w.agent.id);
    expect(next).toBe(w.revision + 1);
    expect(await report(w.co, w.agent.id, { revision: w.revision })).toEqual({ status: 404, json: { error: "not_found" } });
    // A removed look: the revision shown is gone too.
    expect((await api(app, w.owner, "DELETE", `/api/agents/${w.agent.id}/look?rev=${next}`)).status).toBe(200);
    expect(await report(w.co, w.agent.id, { revision: next })).toEqual({ status: 404, json: { error: "not_found" } });
    // A revision never made.
    expect(await report(w.co, w.agent.id, { revision: next + 5 })).toEqual({ status: 404, json: { error: "not_found" } });
    expect(await rows(w.agent.id)).toEqual([]);
  });

  it("whoever may not see the look cannot report it nor learn that it exists: every case answers exactly as an Agent with no look and as no Agent", async () => {
    const w = await world();
    const bare = (await mustCreateAgent(app, w.owner, { handle: `lrb${tag()}` })) as { id: string };
    const blocked = await signUp(app, `lrk${tag()}`);
    await seat(w.group, blocked.id);
    await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [w.owner.id, blocked.id]);
    const gone = { status: 404, json: { error: "not_found" } };
    const answers = [
      await report(w.stranger, w.agent.id, { revision: w.revision }), // shares nothing with it, and the switch is off: not discoverable
      await report(blocked, w.agent.id, { revision: w.revision }), // a co-member the owner blocks
      await report(w.co, bare.id, { revision: 1 }), // an Agent without a look
      await report(w.co, randomUUID(), { revision: 1 }), // no Agent
      await report(w.co, w.co.id, { revision: 1 }), // a person
    ];
    expect(answers).toEqual([gone, gone, gone, gone, gone]);
    // A disabled Agent's look is nobody's to see but its owner's.
    await db.query("update agents set disabled_at = now() where principal_id = $1", [w.agent.id]);
    expect(await report(w.co, w.agent.id, { revision: w.revision })).toEqual(gone);
    await db.query("update agents set disabled_at = null where principal_id = $1", [w.agent.id]);
    // A `private` look (an upload held by a takedown) likewise.
    await db.query("update agent_looks set state = 'private', held = true where agent_id = $1", [w.agent.id]);
    expect(await report(w.co, w.agent.id, { revision: w.revision })).toEqual(gone);
    expect(await rows(w.agent.id)).toEqual([]);
    // Signed out: 401.
    expect((await report(null as unknown as Actor, w.agent.id, { revision: w.revision })).status).toBe(401);
  });

  it("its owner may report it (they may see it; the page offers no button to them)", async () => {
    const w = await world();
    expect((await report(w.owner, w.agent.id, { revision: w.revision })).status).toBe(201);
  });

  it("the body: a positive whole revision, a note (text) of at most the report's limit", async () => {
    const w = await world();
    for (const body of [
      {},
      { revision: 0 },
      { revision: -1 },
      { revision: 1.5 },
      { revision: "1" },
      { revision: 2_147_483_648 },
      { revision: w.revision, note: "x".repeat(REPORT_NOTE_MAX + 1) },
      { revision: w.revision, note: "a\u0000b" },
      { revision: w.revision, note: 5 },
    ]) {
      expect([body, (await report(w.co, w.agent.id, body)).status]).toEqual([body, 400]);
    }
    expect((await api(app, w.co, "POST", "/api/agents/not-a-uuid/look/report", { revision: 1 })).status).toBe(400);
    expect((await report(w.co, w.agent.id, { revision: w.revision, note: "y".repeat(REPORT_NOTE_MAX) })).status).toBe(201);
    expect(await rows(w.agent.id)).toHaveLength(1);
    // Review LOOK-21: the limit counts characters (code points), so an emoji is one — the service takes 500 of them (1 000 UTF-16 units).
    const emoji = "😀".repeat(REPORT_NOTE_MAX);
    expect((await report(w.owner, w.agent.id, { revision: w.revision, note: `${emoji}😀` })).status).toBe(400);
    expect((await report(w.owner, w.agent.id, { revision: w.revision, note: emoji })).status).toBe(201);
    expect((await rows(w.agent.id)).map((r) => [...r.note].length)).toEqual([REPORT_NOTE_MAX, REPORT_NOTE_MAX]);
  });
});
