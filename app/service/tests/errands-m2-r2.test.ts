import { describe, expect, test } from "vitest";
import { BUILT } from "../src/errands/basis.ts";
import { api, signUp } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * Errands milestone 2, R2 (docs/design/2026-12-01-errands-m2-plan.md, the task table's row R2; D5, D6, D4): X's step — its input (D5), one
 * snapshot with the guard state and `errand_basis` on the run, the guard and `reveals` outside any transaction, the post under basis.ts's
 * order with the basis re-validated and one regeneration (D6); `consult_owner` for `step` and `answer` (D4). Every rule runs with the clamp
 * lifted through the `built` dependency (as I3's flip will); with the shipped constants milestone 1 is unchanged. The app here is SHIPPED.
 */
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, { social: { enabled: true } }),
  agentWorker: false,
});

describe("R2, carried C3: milestone 1 unchanged — the press route is no route until built", () => {
  test("shipped, POST /api/errands/:id/summary is the app's own 404 for an unknown path: the same answer, no statement, no press counted", async () => {
    expect(BUILT.steps).toBe(false);
    const a = await signUp(app, "r2c3a");
    const b = await signUp(app, "r2c3b");
    const s = await seedErrand(app, { a, b, state: "done" });
    let statements = 0;
    const pool = db.pool as unknown as { query: (...x: unknown[]) => unknown; connect: (...x: unknown[]) => unknown };
    const query = pool.query;
    const connect = pool.connect;
    pool.query = (...x: unknown[]) => (statements++, query.apply(db.pool, x));
    pool.connect = (...x: unknown[]) => (statements++, connect.apply(db.pool, x));
    let pressed: Awaited<ReturnType<typeof api>>;
    let unknown: Awaited<ReturnType<typeof api>>;
    try {
      pressed = await api(app, a, "POST", `/api/errands/${s.errand.id}/summary`, { version: 0 });
      unknown = await api(app, a, "POST", `/api/errands/${s.errand.id}/no-such-route`, { version: 0 });
    } finally {
      pool.query = query;
      pool.connect = connect;
    }
    expect(pressed.status).toBe(404);
    expect(pressed).toEqual(unknown);
    expect(statements).toBe(0);
    expect(app.routeList.some((r) => r.url === "/api/errands/:id/summary")).toBe(false);
  });
});
