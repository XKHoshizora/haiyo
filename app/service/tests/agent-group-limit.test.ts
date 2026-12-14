import { expect, it } from "vitest";
import { hermetic } from "./errands-b-config.ts";
import { api, befriend, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";

// At the site's real scale. Keep the single sign-up here apart from the many owners in the membership tests.
const { app } = useApp({
  ...hermetic({ ...SITE_ENV, RATE_LIMIT_SCALE: "1" }, { social: { enabled: true }, friends: { groups: true } }),
  agentWorker: false,
});

it("joining an ordinary group has one address and repeated successes spend the same twenty changes", async () => {
  const me = await signUp(app, "joining");
  const friend = await signUp(app, "pulling");
  await befriend(app, me, friend);
  const agent = await mustCreateAgent(app, me, { handle: "joining_agent", model: { source: "site", id: "fast" } });
  const made = await api(app, me, "POST", "/api/conversations", { title: "1", memberIds: [friend.id], agentIds: [agent.id] });
  expect(made.status).toBe(201);
  const group = `/api/conversations/${made.json.id}`;
  expect((await api(app, me, "POST", `${group}/leave`, { keepAgents: true })).status).toBe(200);
  // Neither the invitation form nor a second address can take the seat or buy more attempts.
  const inviteSelf = () => api(app, me, "POST", `${group}/members`, { principalId: me.id });
  expect((await inviteSelf()).status).toBe(409);
  expect((await api(app, me, "POST", `/api/agent-groups/${made.json.id}/join`)).status).toBe(404);
  const join = () => api(app, me, "POST", `${group}/join`);
  for (let i = 0; i < 20; i++) expect(await join()).toMatchObject({ status: 200, json: { ok: true } });
  expect((await join()).status).toBe(429);
  expect((await inviteSelf()).status).toBe(409);
});

it("unsuccessful removals count against the same twenty changes a minute as joining or renaming", async () => {
  const owner = await signUp(app, "grouplimit");
  const make = (handle: string) => mustCreateAgent(app, owner, { handle, model: { source: "site", id: "fast" } });
  const first = await make("first"), second = await make("second"), outside = await make("outside");
  const made = await api(app, owner, "POST", "/api/conversations", { title: "g", memberIds: [], agentIds: [first.id, second.id] });
  expect(made.status).toBe(201);
  const group = `/api/agent-groups/${made.json.id}`;
  const remove = () => api(app, owner, "DELETE", `${group}/members/${outside.id}`);
  // Creation was the first change. A nonexistent stay still costs an attempt.
  for (let i = 1; i < 20; i++) expect((await remove()).status).toBe(404);
  expect((await remove()).status).toBe(429);
  expect((await api(app, owner, "POST", `/api/conversations/${made.json.id}/join`)).status).toBe(429);
  expect((await api(app, owner, "PATCH", group, { title: "闲聊" })).status).toBe(429);
});
