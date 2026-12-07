import { beforeEach, expect, test } from "vitest";
import { exactTs } from "../src/memory/write.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { CLAMPED, seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Errands milestone 2, S4 fix round 1 (#3): the vault routes' body AS SHIPPED (the constants: nothing lifted) is milestone 1's — `{say}`,
 * any other key stripped, whatever it holds — so a body milestone 1 answered is answered the same, through HTTP.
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

test("clamped (milestone 1, as shipped until I3's flip): a body with extra keys — an empty notes, a malformed revision — is milestone 1's {say} (200, the note said as milestone 1 says it)", async () => {
  const s = await seedErrand(app, { a, b, state: "holding" });
  const n = (
    await db.query<{ id: string; version: string }>(`insert into owner_notes (owner_id, text, vault) values ($1, '我下个月要搬家', true) returning id, ${exactTs("updated_at")} as version`, [a.id])
  ).rows[0]!;
  await db.query("insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how) values ($1, 0, 'owner', $2, $3, true, 'related')", [s.errand.id, n.id, n.version]);
  const r = await api(app, a, "POST", `/api/errands/${s.errand.id}/notes/owner/${n.id}`, { say: true, notes: [], revision: -1 });
  expect({ status: r.status, json: r.json }).toEqual({ status: 200, json: { applied: false } });
  expect((await db.query("select how, revision from errand_notes where errand_id = $1", [s.errand.id])).rows).toEqual([{ how: "said", revision: 1 }]);
  const all = await api(app, a, "POST", `/api/errands/${s.errand.id}/notes`, { say: false, notes: [{ kind: "nope" }] });
  expect({ status: all.status, json: all.json }).toEqual({ status: 200, json: { applied: false } });
});
