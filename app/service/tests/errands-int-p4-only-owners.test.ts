import { beforeEach, describe, expect, it } from "vitest";
import { ASK_AGENT } from "../src/agents/tools/ask.ts";
import { loadConfig } from "../src/config.ts";
import { INTENT_QUESTION } from "../src/errands/judge.ts";
import { ownerMayErrand } from "../src/errands/owners.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * Errands, integration part 4, item 3: `ERRANDS.onlyOwners` is read the same way by its three readers — whether a run is offered
 * `ask_agent` (agents/port-impl.ts `mayAsk`), whether the ask goes on (errands/ask.ts), and a recipient's `only` flag (errands/recipient.ts
 * `flagsOf`) — through one helper (errands/owners.ts `ownerMayErrand`): empty is every owner; a listed id matches whatever its letters' case.
 * Before, `mayAsk` compared case-sensitively, so an upper-case uuid in the list (the schema takes one) hid `ask_agent` from that owner.
 */
describe("ownerMayErrand", () => {
  const id = "0b9c6f1e-4a2d-4c3b-9e8f-7a6b5c4d3e2f";
  it("empty: every owner; listed: the owner in any case, either side; not listed: no", () => {
    expect(ownerMayErrand([], id)).toBe(true);
    expect(ownerMayErrand([id], id)).toBe(true);
    expect(ownerMayErrand([id.toUpperCase()], id)).toBe(true);
    expect(ownerMayErrand([id], id.toUpperCase())).toBe(true);
    expect(ownerMayErrand(["11111111-2222-4333-8444-555555555555"], id)).toBe(false);
  });
  it("the schema takes an upper-case uuid as it is (so the readers must compare without case)", () => {
    const c = loadConfig({
      DATABASE_URL: "postgres://x.invalid/x",
      AUTH_SECRET: "test-secret-test-secret-test-secret-0000",
      PROVIDER_KEY_SECRET: "test-provider-key-secret-0000000000",
      APP_ORIGIN: "http://localhost:5173",
      ERRANDS: JSON.stringify({ onlyOwners: [id.toUpperCase()] }),
    });
    expect(c.errands.onlyOwners).toEqual([id.toUpperCase()]);
  });
});

const JUDGE = {
  model: "jev-1",
  channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }],
  timeoutMs: 2000,
  dailyLimit: 100_000,
};
const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ holdSeconds: 0, sweepMs: 3_600_000 }) }, { social: { enabled: true }, judge: JUDGE }),
  models: gateway,
  judge,
  agentWorker: false,
  tools: true,
});
const intent = Object.fromEntries(Object.keys(INTENT_QUESTION.options).map((o) => [o, o === "ask_contact" ? 0.9 : o === "mention" ? 0.1 : 0]));

describe("an upper-case uuid in onlyOwners, on the real app", () => {
  let a: Actor;
  let b: Actor;
  let x: { id: string; own: string };
  let yHandle: string;
  let listed: string[];
  beforeEach(async () => {
    listed = app.deps.config.errands.onlyOwners as string[];
    gateway.calls.splice(0);
    judge.answer(() => ({ intent }));
    a = await signUp(app, "onlya");
    b = await signUp(app, "onlyb");
    await befriend(app, a, b);
    const xs = await mustCreateAgent(app, a, { handle: "onlyx", name: "小记", model: { source: "site", id: "fast" } });
    const ys = await mustCreateAgent(app, b, { handle: "onlyy", name: "阿默", model: { source: "site", id: "fast" } });
    x = { id: xs.id as string, own: xs.conversationId as string };
    yHandle = `${b.handle}.onlyy`;
    await db.query("update agents set contact_policy = 'contacts' where principal_id = $1", [ys.id]);
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    // A listed, as an operator may have typed the id: upper case. (B is listed too, so B's side is not what decides.)
    listed.splice(0, listed.length, a.id.toUpperCase(), b.id.toUpperCase());
  });

  it("A is offered ask_agent and the ask starts", async () => {
    try {
      const sent = await api(app, a, "POST", `/api/conversations/${x.own}/messages`, { text: `让 @${yHandle} 帮我问问周六的事`, clientTxn: "only1" });
      expect(sent.status).toBe(201);
      gateway.callTools([{ name: ASK_AGENT, input: {} }]).reply("好的。");
      gateway.reply("阿默你好。");
      expect(await app.agentWorker.runOnce()).toBe(true);
      await app.deps.errands.idle();
      expect(gateway.calls[0]!.tools?.some((t) => t.name === ASK_AGENT)).toBe(true);
      const shown = (gateway.calls[1]!.steps ?? []).flatMap((s) => s.results).find((r) => r.name === ASK_AGENT)!.output as { state: string };
      expect(shown.state).toBe("started");
    } finally {
      listed.splice(0, listed.length);
    }
  });
});
