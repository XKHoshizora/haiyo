import { beforeEach, describe, expect, test } from "vitest";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Errands, lane A, A13b (docs/design/2026-11-28-errands-plan.md, A13b; D24): an owner's Agent as the subject of a row on someone else's
 * Agent — the request X sent (「我的 Agent 发出的申请」) — is listed in the owner's `mine` with `subjectId`, and the owner may withdraw it
 * (`left`, its own row only); nobody else may; a person's own rows read exactly as before.
 */
const { app, db } = useApp({ env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, agentWorker: false, config: SOCIAL_ON });

let a: Actor;
let b: Actor;
let c: Actor;
let x: string;
let y: string;
beforeEach(async () => {
  a = await signUp(app, "alice");
  b = await signUp(app, "bob");
  c = await signUp(app, "carol");
  await befriend(app, a, b);
  x = (await mustCreateAgent(app, a)).id as string;
  y = (await mustCreateAgent(app, b)).id as string;
});

/** X's request on Y (what an errand's add flow leaves under 需要我同意). */
const requestOfX = () =>
  db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, until) values ($1, $2, $3, 'requested', now() + interval '7 days')", [y, x, a.id]);
const mine = async (who: Actor) => (await api(app, who, "GET", "/api/agent-contacts")).json.mine as Array<Record<string, unknown>>;

describe("Agent subjects in mine", () => {
  test("mine lists X's request with subjectId; the Agent's owner's waiting list shows it as before", async () => {
    await requestOfX();
    expect(await mine(a)).toEqual([{ agentId: y, subjectId: x, state: "requested", conversationId: null, since: expect.any(String), until: expect.any(String), ended: null, agent: { handle: expect.stringMatching(/^bob\./), displayName: expect.any(String), ownerName: expect.any(String) } }]);
    const waiting = (await api(app, b, "GET", "/api/agent-contacts")).json.waiting;
    expect(waiting).toMatchObject([{ agentId: y, subject: { id: x, kind: "agent", ownerId: a.id } }]);
    // Nobody else's mine has it.
    expect(await mine(b)).toEqual([]);
    expect(await mine(c)).toEqual([]);
  });

  test("A withdraws it → 200, left (its own row only); mine reads it ended", async () => {
    await requestOfX();
    expect((await api(app, a, "DELETE", `/api/agent-contacts/${y}/${x}`)).status).toBe(200);
    expect((await db.query("select state, end_reason from agent_contacts where agent_id = $1 and subject_id = $2", [y, x])).rows).toEqual([{ state: "ended", end_reason: "left" }]);
    expect(await mine(a)).toMatchObject([{ agentId: y, subjectId: x, state: "ended", ended: "ended" }]);
    expect((await api(app, a, "DELETE", `/api/agent-contacts/${y}/${x}`)).status).toBe(404);
  });

  test("a third person cannot withdraw it (404, nothing changed); nor can the Agent's owner (they decline a request)", async () => {
    await requestOfX();
    expect((await api(app, c, "DELETE", `/api/agent-contacts/${y}/${x}`)).status).toBe(404);
    expect((await api(app, b, "DELETE", `/api/agent-contacts/${y}/${x}`)).status).toBe(404);
    expect((await db.query("select state from agent_contacts where agent_id = $1 and subject_id = $2", [y, x])).rows).toEqual([{ state: "requested" }]);
  });

  test("a person's own rows carry no subjectId", async () => {
    await db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $2, 'live', 'approved')", [y, a.id]);
    const rows = await mine(a);
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0]!)).toEqual(["agentId", "state", "conversationId", "since", "until", "ended", "agent"]);
    expect(rows[0]).toMatchObject({ agentId: y, state: "live", ended: null });
  });

  test("a row of an Agent of A's that was deleted is not listed", async () => {
    await requestOfX();
    expect((await api(app, a, "DELETE", `/api/agents/${x}`)).status).toBeLessThan(300);
    expect(await mine(a)).toEqual([]);
  });
});
