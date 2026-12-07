import { describe, expect, it } from "vitest";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";

// 举报这张形象: five a minute per person, as POST /api/reports (RATE_LIMIT_SCALE 1 here; look-report.test.ts runs with a wide scale).
const { app } = useApp({ env: { ...SITE_ENV, RATE_LIMIT_SCALE: "1" }, agentWorker: false });

describe("POST /api/agents/:id/look/report rate", () => {
  it("the sixth report in a minute is 429 rate_limited; another person is unaffected", async () => {
    const owner = await signUp(app, "lrlowner");
    const a = await signUp(app, "lrla");
    const agent = (await mustCreateAgent(app, owner, { handle: "lrlbot" })) as { id: string };
    const put = await app.inject({ method: "PUT", url: `/api/agents/${agent.id}/look`, headers: { cookie: owner.cookie, "content-type": "image/png" }, payload: await plainPng(20, 30) });
    expect(put.statusCode).toBe(200);
    // `a` may not see the look (nothing shared, the switch off): refused requests count too, as for every budget.
    const send = (who: Actor) => api(app, who, "POST", `/api/agents/${agent.id}/look/report`, { revision: 1 });
    for (let i = 0; i < 5; i++) expect([i, (await send(a)).status]).toEqual([i, 404]);
    expect(await send(a)).toEqual({ status: 429, json: { error: "rate_limited" } });
    expect((await send(owner)).status).toBe(201);
  });
});
