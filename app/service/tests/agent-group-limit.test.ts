import { expect, it } from "vitest";
import { hermetic } from "./errands-b-config.ts";
import { api, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";

// At the site's real scale. Keep the single sign-up here apart from the many owners in the membership tests.
const { app } = useApp({
  ...hermetic({ ...SITE_ENV, RATE_LIMIT_SCALE: "1" }, { social: { enabled: true }, friends: { groups: true } }),
  agentWorker: false,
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
  expect((await api(app, owner, "POST", `${group}/join`)).status).toBe(429);
  expect((await api(app, owner, "PATCH", group, { title: "闲聊" })).status).toBe(429);
});
