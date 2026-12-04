import { beforeEach, expect, test } from "vitest";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { CLAMPED, seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Errands milestone 2, S5: as shipped (the constants: nothing lifted) `POST /api/errands/:id/summary` is no route — the app's own answer
 * to an unknown path, before any session, statement or press counted — exactly as before milestone 2 (only reports by obligation record a
 * refused final: clamped, there is nothing to press).
 * I3's flip: the constants are lifted, so this file's app is pinned to the clamp (`CLAMPED`) — milestone 1's answer, kept while the
 * clamp exists; the lifted routes are the milestone-2 suites'.
 */
const { app, db } = useApp({ env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, agentWorker: false, config: SOCIAL_ON, errandsBuilt: CLAMPED });

let a: Actor;
let b: Actor;
beforeEach(async () => {
  a = await signUp(app, "alice");
  b = await signUp(app, "bob");
});

test("clamped (milestone 1, as shipped until I3's flip): the summary press answers exactly what an unknown path answers, and writes nothing", async () => {
  const s = await seedErrand(app, { a, b, state: "ended" });
  await db.query("insert into errand_owed (errand_id, side, kind, revision, tries, refused_at) values ($1, 'initiator', 'final', 0, 1, now())", [s.errand.id]);
  const press = await api(app, a, "POST", `/api/errands/${s.errand.id}/summary`, { version: 0 });
  const unknown = await api(app, a, "POST", `/api/errands/${s.errand.id}/no-such-route`, { version: 0 });
  expect({ status: press.status, json: press.json }).toEqual({ status: unknown.status, json: unknown.json });
  expect(press.status).toBe(404);
  expect((await db.query("select 1 from agent_runs where errand_id = $1", [s.errand.id])).rowCount).toBe(0);
  expect(app.hasRoute({ method: "POST", url: "/api/errands/:id/summary" })).toBe(false);
});
