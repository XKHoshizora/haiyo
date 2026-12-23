import { expect, it } from "vitest";
import { changeSweep } from "../src/app.ts";
import { sweepSessions } from "../src/auth/session-sweep.ts";
import { useApp } from "./helpers/harness.ts";
import { ADMIN_ENV } from "./helpers/operators.ts";

/** A sign-in row past its 90 days stayed for good, with the browser's description. Now the changes' sweep deletes it. */
const { app, db } = useApp({ env: { ...ADMIN_ENV }, agentWorker: false });

async function signIns(schema: "public" | "operator_auth", rows: Array<[id: string, expiresInMinutes: number]>): Promise<void> {
  const login = `${schema}-login`;
  await db.query(`insert into ${schema}."user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values ($1, 'n', $2, true, now(), now()) on conflict do nothing`, [login, `${schema}@example.test`]);
  for (const [id, minutes] of rows)
    await db.query(`insert into ${schema}."session" (id, token, "userId", "userAgent", "expiresAt", "updatedAt") values ($1, $1, $2, 'a browser', now() + make_interval(mins => $3), now())`, [id, login, minutes]);
}
const left = async (schema: string) => (await db.query<{ id: string }>(`select id from ${schema}."session" order by id`)).rows.map((r) => r.id);

it("deletes the sign-ins past their expiry, people's and the back office's, and keeps the live ones", async () => {
  // (The clean-up between files empties `public` alone: a file before this one on the same database may have left an operator signed in.)
  await db.query(`delete from operator_auth."session"`);
  await signIns("public", [["p-old", -1], ["p-older", -60 * 24 * 30], ["p-live", 5]]);
  await signIns("operator_auth", [["o-old", -1], ["o-live", 5]]);
  expect(await sweepSessions(db)).toBe(3);
  expect(await left("public")).toEqual(["p-live"]);
  expect(await left("operator_auth")).toEqual(["o-live"]);
});

it("runs on the changes' sweep, in bounded batches, and logs only the count", async () => {
  await signIns("public", [["a", -5], ["b", -4], ["c", -3]]);
  expect(await sweepSessions(db, new Date(), { batch: 1, batches: 2 })).toBe(2);
  expect(await left("public")).toEqual(["c"]);
  const lines: Array<Record<string, unknown>> = [];
  const log = { info: (d: Record<string, unknown>) => void lines.push(d), warn: (d: Record<string, unknown>) => void lines.push(d), error: () => {} };
  await changeSweep(app.deps, app.deps.config, log as never, null);
  expect(await left("public")).toEqual([]);
  expect(lines).toContainEqual({ metric: "expired_sessions_removed", count: 1 });
  expect(JSON.stringify(lines)).not.toContain("a browser");
});
