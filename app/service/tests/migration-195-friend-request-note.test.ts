import { expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { undoAfter } from "./helpers/migrations.ts";

const { app } = useApp({ agentWorker: false });
const url = testDatabaseUrl();
const NAME = "195_friend_request_note";

const ask = (from: Actor, to: Actor, note: string) => api(app, from, "POST", "/api/friend-requests", { handle: to.handle, note });
const incoming = async (who: Actor) => (await api(app, who, "GET", "/api/social")).json.incoming as Array<{ id: string; note?: string }>;

it("without the column a friend request is sent, read and answered as before it, its sentence dropped; the Up after it takes one again", async () => {
  const [a, b, c] = [await signUp(app, "mig_asker"), await signUp(app, "mig_asked"), await signUp(app, "mig_later")];
  const before = await ask(a, b, "没有这一列以前写的");
  expect((await incoming(b))[0]!.note).toBe("没有这一列以前写的");
  try {
    await undoAfter(url, NAME);
    await undoMigration(url, NAME, { quiet: true, confirmed: true });

    expect((await incoming(b)).map((r) => [r.id, "note" in r])).toEqual([[before.json.id, false]]);
    const sent = await ask(c, b, "存不下的一句");
    expect(sent.status).toBe(201);
    expect((await incoming(b)).map((r) => [r.id, "note" in r])).toEqual([[sent.json.id, false], [before.json.id, false]]);
    expect((await api(app, b, "POST", `/api/friend-requests/${sent.json.id}/accept`)).status).toBe(200);
    expect((await api(app, a, "POST", `/api/friend-requests/${before.json.id}/withdraw`)).status).toBe(200);
  } finally {
    await runMigrations(url, { quiet: true });
  }
  expect((await ask(a, b, "又能写了")).status).toBe(201);
  expect((await incoming(b))[0]!.note).toBe("又能写了");
  expect(DOWN_REMOVES[NAME]).toMatch(/^195's Down drops friend_requests\.note/);
}, 120_000);
