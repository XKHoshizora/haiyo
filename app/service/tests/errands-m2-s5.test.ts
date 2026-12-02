import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import type { Config } from "../src/config.ts";
import type { Built } from "../src/errands/basis.ts";
import { deliver, errandWireOf } from "../src/errands/deliver.ts";
import { acceptExtension, type ExtensionDeps } from "../src/errands/extension.ts";
import { endThread } from "../src/errands/opening.ts";
import { addDelivery, addExtension, passExtension } from "../src/errands/store.ts";
import { exactTs } from "../src/memory/write.ts";
import { MESSAGE_COLUMNS, toStored, type MessageRow } from "../src/messages/model.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Errands milestone 2, S5 (docs/design/2026-12-01-errands-m2-plan.md, the row S5; §5, D12): the limits — and, first, what this task carries
 * from the S4 re-review (K1: a vault card's offer revision kept apart from the release revision; K2: one version raise a commit at the fuse
 * and at every closing). Lifted through `built` (the pattern of errands-m2-s0b); the app itself is lifted too, so its routes read milestone 2.
 */
const LIFTED = { steps: true, extensions: true } as const satisfies Built;
const JUDGE = {
  model: "jev-1",
  channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }],
  timeoutMs: 500,
  dailyLimit: 100_000,
};
const judge = scriptedJudge();
const { app, db } = useApp({
  env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) },
  judge,
  agentWorker: false,
  config: { ...SOCIAL_ON, judge: JUDGE },
  built: LIFTED,
});

const log = { info: () => {}, error: () => {}, debug: () => {}, warn: () => {} } as unknown as FastifyBaseLogger;

let a: Actor;
let b: Actor;
beforeEach(async () => {
  judge.calls.splice(0);
  a = await signUp(app, "alice");
  b = await signUp(app, "bob");
});

const post = async (who: Actor, path: string, body: unknown) => {
  const r = await api(app, who, "POST", path, body);
  return { status: r.status, json: r.json };
};
const NOT_FOUND = { status: 404, json: { error: "not_found" } };

/** An open two-owner thread with A's card and B's card delivered. */
async function delivered(): Promise<SeededErrand> {
  const s = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
  await db.tx(async (t) => {
    await addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "card" });
    await addDelivery(t, { errandId: s.errand.id, ownerId: b.id, agentId: s.y, kind: "received" });
  });
  await deliver({ db, log }, s.errand.id);
  return s;
}

// ---------- K1 (S4 re-review #5): a vault card keeps the revision it OFFERED a note at apart from the revision a 说 releases it at.

let minutes = 0;
async function vaultNote(text: string): Promise<{ kind: "owner"; id: string; version: string }> {
  minutes++;
  const n = (
    await db.query<{ id: string; version: string }>(
      `insert into owner_notes (owner_id, text, vault, updated_at) values ($1, $2, true, now() - interval '1 day' + make_interval(mins => $3)) returning id, ${exactTs("updated_at")} as version`,
      [a.id, text, minutes],
    )
  ).rows[0]!;
  return { kind: "owner", ...n };
}
const shown = (n: { kind: "owner"; id: string; version: string }) => ({ kind: n.kind, id: n.id, version: n.version });
const rowsOf = async (errandId: string) =>
  (await db.query<{ note_id: string; how: string; revision: number }>("select note_id, how, revision from errand_notes where errand_id = $1 order by note_id", [errandId])).rows;
/** The vault cards delivered to A in A's own conversation, by revision → their notes as A's card reads them (lifted). */
async function vaultCards(s: SeededErrand): Promise<Map<number, Array<{ id: string; answer: unknown }>>> {
  const { rows } = await db.query<MessageRow>(`select ${MESSAGE_COLUMNS} from messages m where m.conversation_id = $1 and m.kind = 'system' order by m.seq`, [s.own]);
  const cards = rows.map(toStored).filter((m) => m.body.event === "errand_vault");
  const wire = await errandWireOf(db, cards, { errandsOn: true, socialOn: true, built: LIFTED });
  return new Map(cards.map((m) => [Number(m.body.revision ?? 0), ((wire.get(m.id)!.card as { notes: Array<{ id: string; answer: unknown }> }).notes ?? []).map((n) => ({ id: n.id, answer: n.answer }))]));
}

describe("K1: the vault card's offer revision", () => {
  test("说 on card 0 while the errand is at revision 1: staged at 2 (released only by the extension's post), and card 0 — the card pressed — shows it said; card 1 does not list it", async () => {
    const s = await delivered();
    await db.query("update errands set notes_revision = 0 where id = $1", [s.errand.id]);
    const n1 = await vaultNote("我下个月要搬家");
    const n2 = await vaultNote("我在准备换工作");
    for (const n of [n1, n2]) await db.query("insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how) values ($1, 0, 'owner', $2, $3, true, 'related')", [s.errand.id, n.id, n.version]);
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "vault", n: 0 }));
    // The thread moved on to revision 1 (an extension posted); its own vault card of revision 1 delivered too.
    await db.query("update errands set revision = 1, notes_revision = 1 where id = $1", [s.errand.id]);
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "vault", n: 1 }));
    await deliver({ db, log }, s.errand.id);
    expect(await post(a, `/api/errands/${s.errand.id}/notes/owner/${n1.id}`, { say: true, notes: [shown(n1)], revision: 0 })).toEqual({ status: 200, json: { applied: true } });
    expect((await rowsOf(s.errand.id)).find((r) => r.note_id === n1.id)).toEqual({ note_id: n1.id, how: "said", revision: 2 });
    const cards = await vaultCards(s);
    expect(cards.get(0)).toEqual(expect.arrayContaining([{ id: n1.id, answer: "said" }, { id: n2.id, answer: null }]));
    expect(cards.get(1)).toEqual([]);
    // Answered from card 0 already: a second 说 changes nothing. 不说 from that card takes it back, still on card 0.
    expect(await post(a, `/api/errands/${s.errand.id}/notes/owner/${n1.id}`, { say: true, notes: [shown(n1)], revision: 0 })).toEqual(NOT_FOUND);
    expect(await post(a, `/api/errands/${s.errand.id}/notes/owner/${n1.id}`, { say: false, notes: [shown(n1)], revision: 0 })).toEqual({ status: 200, json: { applied: false } });
    expect((await vaultCards(s)).get(0)).toEqual(expect.arrayContaining([{ id: n1.id, answer: "unsaid" }]));
  });
});

// ---------- K2 (S4 re-review #7): one card-version raise a commit — at the extension's post that reaches the fuse, and at every closing.

const versionOf = async (errandId: string): Promise<number> => Number((await db.query<{ v: string }>("select version::text as v from errands where id = $1", [errandId])).rows[0]!.v);
/** Far above the clock's microseconds: a raise from it is exactly + 1. */
const FAR = 4_000_000_000_000_000;
const config = (errands: Partial<Config["errands"]> = {}): Config => ({
  ...app.deps.config,
  judge: JUDGE,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, revealsAt: 0.5, turnsPerSide: 20, ...errands },
});
const extDeps = (c: Config = config()): ExtensionDeps => ({ db, judge, config: c, log, built: LIFTED });

/** An open thread (A's card delivered) with an extension passed at R + 1 and its run running in S. */
async function passedWithRun(): Promise<SeededErrand & { runId: string }> {
  const s = await delivered();
  await db.query("update errands set notes_revision = 1 where id = $1", [s.errand.id]);
  await db.tx(async (t) => {
    await addExtension(t, { errandId: s.errand.id, revision: 1, callSeqs: [], reportId: null });
    expect(await passExtension(t, s.errand.id, 1)).toBe(true);
    await t.query("delete from errand_owed where errand_id = $1 and kind = 'extension'", [s.errand.id]);
  });
  const runId = (await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at,
                             errand_id, errand_step, errand_revision)
     values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', 0, '{}', now(), $4, 'extension', 1) returning id`,
    [s.s, s.x, a.id, s.errand.id],
  )).rows[0]!.id;
  return { ...s, runId };
}

describe("K2: one version raise a commit", () => {
  test("the extension's post taking X from 19 to 20: posted and settled by the fuse in one commit — the version + 1", async () => {
    const s = await passedWithRun();
    await db.query("update errands set initiator_fuse = 19, version = $2 where id = $1", [s.errand.id, FAR]);
    expect(await acceptExtension(extDeps(), s.runId, "我主人说 5 月 2 号到 6 号都有空")).toBe("posted");
    expect((await db.query("select state, fuse from errands where id = $1", [s.errand.id])).rows[0]).toEqual({ state: "done", fuse: "turns" });
    expect(await versionOf(s.errand.id)).toBe(FAR + 1);
  });

  test("an extension refused at the fuse (X at 20 already): settled with its closing — the version + 1", async () => {
    const s = await passedWithRun();
    await db.query("update errands set initiator_fuse = 20, version = $2 where id = $1", [s.errand.id, FAR]);
    expect(await acceptExtension(extDeps(), s.runId, "我主人说 5 月 2 号到 6 号都有空")).toBe("refused");
    expect((await db.query("select state, fuse from errands where id = $1", [s.errand.id])).rows[0]).toEqual({ state: "done", fuse: "turns" });
    expect(await versionOf(s.errand.id)).toBe(FAR + 1);
  });

  test("End with its closing (both finals owed, B's line): the version + 1", async () => {
    const s = await delivered();
    await db.query("update errands set version = $2 where id = $1", [s.errand.id, FAR]);
    expect(await endThread({ db, config: app.deps.config, log, built: LIFTED }, s.errand.id, a.id)).toBe("ended");
    expect((await db.query("select count(*)::int as n from errand_owed where errand_id = $1 and kind = 'final'", [s.errand.id])).rows[0]).toEqual({ n: 2 });
    expect(await versionOf(s.errand.id)).toBe(FAR + 1);
  });
});

