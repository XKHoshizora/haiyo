import { expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { undoAfter } from "./helpers/migrations.ts";

const { app, db } = useApp({ agentWorker: false });
const url = testDatabaseUrl();
const NAME = "192_browser_push";
const ADDRESS = "https://fcm.googleapis.com/fcm/send/one";
const KEYS = { p256dh: `B${"a".repeat(86)}`, auth: "b".repeat(22) };

/** A device of `who`'s newest session, as the row says it: only the columns given are named, as the code before 192 names no key. */
async function add(who: Actor, row: Record<string, string | null>): Promise<unknown> {
  const names = Object.keys(row);
  return db.query(
    `insert into push_devices (principal_id, session_id, ${names.join(", ")})
     select $1, s.id, ${names.map((_, i) => `$${i + 2}`).join(", ")} from "session" s join principals p on p.auth_user_id = s."userId" where p.id = $1`,
    [who.id, ...Object.values(row)],
  );
}
const devices = async () => (await db.query("select principal_id, token, env from push_devices order by token")).rows;

it("a browser has an https address and both keys, a phone its token alone; what the code before it writes still goes in", async () => {
  const phone = await signUp(app, "mig_phone");
  await add(phone, { token: "a1".repeat(32), env: "production" });
  const web = await signUp(app, "mig_web");
  for (const wrong of [
    { token: ADDRESS, env: "web" },
    { token: ADDRESS, env: "web", p256dh: KEYS.p256dh, auth: null },
    { token: ADDRESS, env: "web", p256dh: null, auth: KEYS.auth },
    { token: ADDRESS, env: "web", ...KEYS, p256dh: "short" },
    { token: ADDRESS, env: "web", ...KEYS, auth: `${KEYS.auth}==` },
    { token: "http://fcm.googleapis.com/fcm/send/one", env: "web", ...KEYS },
    { token: `https://${"a".repeat(1993)}`, env: "web", ...KEYS },
    { token: "b2".repeat(32), env: "web", ...KEYS },
    { token: ADDRESS, env: "production" },
    { token: "b2".repeat(32), env: "production", ...KEYS },
    { token: "b2".repeat(32), env: "browser" },
  ] as Record<string, string | null>[]) await expect(add(web, wrong), JSON.stringify(Object.keys(wrong))).rejects.toMatchObject({ code: "23514" });
  await add(web, { token: `https://${"a".repeat(1992)}`, env: "web", ...KEYS });
  expect(await devices()).toHaveLength(2);
});

it("its Down takes the browsers and leaves the phones, and the Up after it takes browsers again", async () => {
  const phone = await signUp(app, "mig_phone");
  const web = await signUp(app, "mig_web");
  await add(phone, { token: "a1".repeat(32), env: "sandbox" });
  await add(web, { token: ADDRESS, env: "web", ...KEYS });
  const kept = [{ principal_id: phone.id, token: "a1".repeat(32), env: "sandbox" }];
  try {
    await undoAfter(url, NAME);
    await undoMigration(url, NAME, { quiet: true, confirmed: true });
    expect(await devices()).toEqual(kept);
    await expect(add(web, { token: ADDRESS, env: "web" })).rejects.toMatchObject({ code: "23514" });
    await expect(add(web, { token: ADDRESS, env: "production" })).rejects.toMatchObject({ code: "23514" });
  } finally {
    await runMigrations(url, { quiet: true });
  }
  expect(await devices()).toEqual(kept);
  await add(web, { token: ADDRESS, env: "web", ...KEYS });
  expect(await devices()).toHaveLength(2);
  expect(DOWN_REMOVES[NAME]).toMatch(/^192's Down deletes every browser/);
}, 120_000);
