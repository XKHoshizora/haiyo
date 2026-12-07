import pg from "pg";
import { describe, expect, test } from "vitest";
import { personEndingsOn } from "../src/errands/person-reach.ts";
import { api, befriend, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * An errand to a person, P2 fix round 1, D (etp-P2-fix-prompt.md; review 11): with `ERRANDS.enabled` false, an ordinary unfriend, block (of a
 * person, of an Agent), bar and sync — each through its route — make NO statement P2 added: nothing reads a person errand (by `target_kind`
 * or by `target_id = target_owner_id`) or a person's reach. The statements are spied as `tests/errands-b-quiet.test.ts` spies them
 * (`pg.Client.prototype.query`). Synthetic data.
 */
const { app, db } = useApp({ env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: false }) }, agentWorker: false, config: { ...SOCIAL_ON } });

/** What P2 added on these paths, in any spelling: a person errand told by its column or by its two equal ids, or a person's reach. */
const P2 = /target_kind|target_id = e\.target_owner_id|target_id = target_owner_id|friendships prhf/;

async function statements(fn: () => Promise<unknown>): Promise<string[]> {
  const texts: string[] = [];
  const original = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
    const q = args[0] as string | { text?: string } | undefined;
    const text = typeof q === "string" ? q : q?.text;
    if (typeof text === "string") texts.push(text);
    return (original as (...a: unknown[]) => unknown).apply(this, args);
  } as typeof original;
  try {
    await fn();
    await app.realtime.idle();
  } finally {
    pg.Client.prototype.query = original;
  }
  return texts;
}

describe("errands off: the endings from outside and sync make no statement of P2's", () => {
  test("the switch: on only with errands and Agent social both on", () => {
    expect(personEndingsOn(app.deps.config)).toBe(false);
    const c = app.deps.config;
    expect(personEndingsOn({ errands: { ...c.errands, enabled: true }, social: { ...c.social, enabled: true } })).toBe(true);
    expect(personEndingsOn({ errands: { ...c.errands, enabled: true }, social: { ...c.social, enabled: false } })).toBe(false);
  });

  test("an unfriend, a block of a person, a block of an Agent, a bar (停止往来) and a sync, each through its route", async () => {
    const a = await signUp(app, "q_alice");
    const p = await signUp(app, "q_zhou");
    const q = await signUp(app, "q_cat");
    const r = await signUp(app, "q_dan");
    await befriend(app, a, p);
    await befriend(app, r, a);
    const x = (await mustCreateAgent(app, a, { handle: "q_xa", name: "小助", model: { source: "site", id: "fast" } })) as { id: string };
    const texts = await statements(async () => {
      expect((await api(app, a, "DELETE", `/api/friends/${p.id}`)).status).toBe(200);
      expect((await api(app, a, "PUT", `/api/blocks/${q.id}`)).status).toBe(200);
      expect((await api(app, r, "PUT", `/api/blocks/${x.id}`)).status).toBe(200);
      expect((await api(app, a, "PUT", `/api/bars/${p.id}`)).status).toBe(200);
      expect((await api(app, a, "GET", "/api/sync")).status).toBe(200);
    });
    expect(texts.length).toBeGreaterThan(0);
    // The block of the Agent went through to its ending (the statement that ends its blocker's rows on it ran).
    expect((await db.query("select 1 from blocks where blocker_id = $1 and blocked_id = $2", [r.id, x.id])).rows).toHaveLength(1);
    expect(texts.filter((s) => P2.test(s))).toEqual([]);
  });
});
