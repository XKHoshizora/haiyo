import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";

// The look's budgets at their real size (RATE_LIMIT_SCALE 1 here; the other look files run with a wide scale).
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

// Review LOOK-H2 (L1): the upload's budgets (the avatar budget, 10 a minute, and the Agent writes) are counted before its body is read,
// so a signed-in person over them holds no 8 MB buffer at all: the refusal comes while the body is still arriving.
describe("PUT /api/agents/:id/look budget", () => {
  it("the eleventh upload in a minute is 429 before its body has arrived", async () => {
    const owner = await signUp(app, "lrlup");
    const agent = (await mustCreateAgent(app, owner, { handle: "lrlupbot" })) as { id: string };
    const put = (payload: Buffer | Readable) =>
      app.inject({ method: "PUT", url: `/api/agents/${agent.id}/look`, headers: { cookie: owner.cookie, "content-type": "image/png" }, payload });
    for (let i = 0; i < 10; i++) expect([i, (await put(Buffer.from("not a picture"))).statusCode]).toEqual([i, 400]);
    // A body that has sent its first bytes and not ended: the answer must not wait for the rest.
    const body = new Readable({ read() {} });
    body.push((await plainPng(20, 30)).subarray(0, 16));
    const answer = put(body).then((r) => ({ status: r.statusCode, json: JSON.parse(r.body) as unknown }));
    const early = await Promise.race([answer, new Promise<"waiting">((r) => setTimeout(() => r("waiting"), 3000))]);
    body.push(null);
    expect(early).toEqual({ status: 429, json: { error: "rate_limited" } });
    await answer;
  });
});
