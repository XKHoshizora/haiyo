import { describe, expect, it } from "vitest";
import { api, befriend, signUp } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";

// Scale 1: 10 group creations per minute per principal. A file of its own: registration is 10 a minute per client address at this
// scale, and messages-ratelimit.test.ts signs up eight people already (2026-12-09: two lanes each added a test there and the
// eleventh sign-up of the minute was refused).
const { app } = useApp({ env: { RATE_LIMIT_SCALE: "1" } });

describe("group rate limit", () => {
  it("allows 10 group creations per minute per principal, then 429 rate_limited", async () => {
    const [a, b, c] = [await signUp(app, "carol"), await signUp(app, "dave"), await signUp(app, "erin")];
    await befriend(app, a, b);
    await befriend(app, a, c);
    const create = () => api(app, a, "POST", "/api/conversations", { title: "g", memberIds: [b.id, c.id] });
    for (let i = 1; i <= 10; i++) expect((await create()).status).toBe(201);
    expect(await create()).toMatchObject({ status: 429, json: { error: "rate_limited" } });
  });
});
