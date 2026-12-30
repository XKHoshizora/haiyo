import { expect, test } from "vitest";
import { api, signUp } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";
import { testBrowser } from "./helpers/web-push.ts";

/** Phones and browsers are registered and unbound within one budget: 30 a minute per person, whichever route. */
const { app } = useApp({ agentWorker: false, env: { RATE_LIMIT_SCALE: "1" } });

test("30 a minute per person over the three routes together, refused registrations too; then 429, and nobody else is touched", async () => {
  const [a, b] = [await signUp(app, "push_many"), await signUp(app, "push_few")];
  const { endpoint, keys } = testBrowser();
  const web = (who: typeof a, at = endpoint) => api(app, who, "POST", "/api/push/web", { endpoint: at, keys });
  for (let i = 0; i < 10; i++) {
    expect((await web(a, i % 2 === 0 ? endpoint : "https://example.com/")).status).toBe(i % 2 === 0 ? 200 : 400);
    expect((await api(app, a, "POST", "/api/push/devices", { token: "a1".repeat(32), env: "production" })).status).toBe(200);
    expect((await api(app, a, "DELETE", "/api/push/devices/current")).status).toBe(200);
  }
  expect(await web(a)).toEqual({ status: 429, json: { error: "rate_limited" } });
  expect((await web(b)).status).toBe(200);
});
