import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { fsBlobStore } from "../src/attachments/blob.ts";
import { COMMANDS } from "../src/admin/commands.ts";
import { ROLE_PERMISSIONS, type Permission, type Role } from "../src/admin/permissions.ts";
import { reach } from "../src/social/reach.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { bootstrapOwner } from "../src/admin/operators.ts";
import { mailNewReport } from "../src/admin/report-notice.ts";
import { ADMIN_ENV, OWNER_EMAIL, clearOperators, enrolledOwner, type Owner } from "./helpers/operators.ts";
import { SOCIAL_ON, seedSocial } from "./helpers/social.ts";

/**
 * B4 of the back office (docs/design/2026-12-07-admin-foundation.md §2d, §2f, §3 B, Revision 4): the Agent report queue through the
 * dispatcher — `agent.disable {reportId}` closes that report `disabled` and disables its Agent in ONE transaction (the replies others
 * asked of it stop; its owner's own go on), `report.dismiss` only closes it, and `report.material` (查看举报材料) records the opening of a
 * report's material before any of it is handed out: the note and the reported look picture, to that operator, for 5 minutes, through
 * the two GET routes naming that operation. No word of a note in a receipt, an audit row or a log line.
 */
const dir = mkdtempSync(path.join(tmpdir(), "af-adminrep-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const lines: string[] = [];
const { app, db } = useApp({
  blobs: fsBlobStore(dir),
  env: { ...SITE_ENV, ...ADMIN_ENV, RATE_LIMIT_SCALE: "1000" },
  config: SOCIAL_ON,
  agentWorker: false,
  logStream: { write: (l: string) => void lines.push(l) },
});
const on = { social: { enabled: true } } as const;
/** The app as the people's helpers reach it: on the user host (as tests/admin-host.test.ts). */
const people = new Proxy(app, {
  get(target, prop) {
    if (prop !== "inject") return Reflect.get(target, prop);
    return (opts: { headers?: Record<string, string> }) => target.inject({ ...opts, headers: { host: new URL(target.deps.config.appOrigin).host, ...opts.headers } } as never);
  },
});

beforeEach(async () => {
  await clearOperators(db);
  lines.length = 0;
});

const NOTE = "NOTE_CANARY 他一直发广告 <b>";
let n = 0;
async function world() {
  const tag = `${++n}${Math.random().toString(36).slice(2, 5)}`;
  const owner = await signUp(people, `ro${tag}`);
  const visitor = await signUp(people, `rv${tag}`);
  const agent = (await mustCreateAgent(people, owner, { handle: `ry${tag}` })) as { id: string; conversationId: string };
  const { conversationId } = await seedSocial(people, { owner, agentId: agent.id, visitor });
  return { tag, owner, visitor, agent, social: conversationId };
}
const report = async (who: Actor, agentId: string, note?: string) => {
  const r = await api(people, who, "POST", "/api/reports", { agentId, reason: "spam", ...(note === undefined ? {} : { note }) });
  expect(r.status).toBe(201);
  return r.json.id as string;
};
const makeRun = async (o: { conv: string; agent: string; owner: string; status: "queued" | "running"; lane: "own" | "others"; caller: string }) =>
  (
    await db.query<{ id: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, lane, caller_id, started_at)
       values ('reply', $1, $2, $3, $4, 0, 'human', $5, $6, case when $4 = 'running' then now() end) returning id`,
      [o.conv, o.agent, o.owner, o.status, o.lane, o.caller],
    )
  ).rows[0]!.id;
const runOf = async (id: string) => (await db.query(`select status, error, interrupted from agent_runs where id = $1`, [id])).rows[0];
const send = (b: Owner["b"], name: string, body: Record<string, unknown>) => b.call("POST", `/api/admin/commands/${name}`, body);
const body = (input: Record<string, unknown>, operationId: string = randomUUID()) => ({ operationId, input, reasonCategory: "other", caseRef: "R-1208-2" });
async function proven(owner: Owner, name: string, input: Record<string, unknown>, operationId: string = randomUUID()) {
  // The proof for exactly this command as it is sent (the dispatcher's `proofHash`).
  const b = body(input, operationId);
  expect((await owner.prove({ command: name, ...b })).status).toBe(200);
  return send(owner.b, name, b);
}
const audit = async () => (await db.query("select command, outcome, target_ids, fields from admin_audit where actor <> 'maintenance' order by id")).rows;
const reportRow = async (id: string) => (await db.query("select handled_at is not null as handled, outcome from agent_reports where id = $1", [id])).rows[0];

describe("the registry", () => {
  it("agent.disable stops someone (agents.moderate); report.dismiss (agents.moderate) and report.material (reports.material) are ordinary but need a fresh proof all the same; each takes a report's id and nothing else", () => {
    expect(COMMANDS["agent.disable"]).toMatchObject({ permission: "agents.moderate", danger: "stops-someone" });
    expect(COMMANDS["report.dismiss"]).toMatchObject({ permission: "agents.moderate", danger: "normal", proof: true });
    expect(COMMANDS["report.material"]).toMatchObject({ permission: "reports.material", danger: "normal", proof: true });
    for (const name of ["agent.disable", "report.dismiss", "report.material"]) {
      expect(COMMANDS[name]!.input.safeParse({ reportId: randomUUID() }).success).toBe(true);
      expect(COMMANDS[name]!.input.safeParse({ reportId: randomUUID(), outcome: "disabled" }).success).toBe(false);
      expect(COMMANDS[name]!.input.safeParse({ handle: "a.b" }).success).toBe(false);
    }
  });
});

describe("举报", () => {
  it("lists ids, reason, time and state (who is involved: below), oldest open first even across a tie, then what has been handled; reports.read alone opens the list", async () => {
    const o = await enrolledOwner(app, db);
    const w = await world();
    const ids = [await report(w.visitor, w.agent.id, NOTE), await report(w.owner, w.agent.id)].sort();
    await db.query("update agent_reports set created_at = now() where agent_id = $1", [w.agent.id]);
    const list = (query = "") => o.b.call("GET", `/api/admin/reports${query}`);
    const first = await list("?limit=1");
    expect(first.status).toBe(200);
    const who = { agent: expect.any(Object), owner: expect.any(Object), reporter: expect.any(Object), person: null, groupTitle: null };
    // (An Agent's report: the social conversation its reporter shares with the Agent, when there is one — the visitor's, not the owner's.)
    const shared = (await db.query("select conversation_id from agent_reports where id = $1", [ids[0]])).rows[0].conversation_id;
    expect(first.json).toEqual({
      rows: [{ id: ids[0], kind: "agent", agentId: w.agent.id, personId: null, conversationId: shared, attached: false, reporterId: expect.any(String), reason: "spam", createdAt: expect.any(String), outcome: null, disabled: false, agentGone: false, ...who }],
      next: ids[0],
    });
    // Even if the first report is closed while the page is open, the second one is still next.
    await proven(o, "agent.disable", { reportId: ids[0] });
    expect((await list(`?after=${first.json.next}&limit=1`)).json).toMatchObject({ rows: [{ id: ids[1], disabled: true }], next: null });
    expect((await list("?queue=handled")).json).toMatchObject({ rows: [{ id: ids[0], disabled: true, outcome: "disabled" }], next: null });
    await db.query("update agents set deleted_at = now() where principal_id = $1", [w.agent.id]);
    expect((await list()).json.rows[0].agentGone).toBe(true);
    for (const q of ["?queue=all", "?after=bad", "?limit=101", "?note=true"]) expect((await list(q)).status).toBe(400);
    await db.query("update operators set role = 'support' where id = $1", [o.operatorId]);
    for (const q of ["", "?queue=handled", "?queue=looks"]) expect((await list(q)).status).toBe(403);
  }, 120_000);

  it("names the Agent, its owner and the reporter (display name, handle; the owner's id) to an operator with people.read — and to one without it, only the ids; a deleted Agent or an erased person is null, the ids stay", async () => {
    const o = await enrolledOwner(app, db);
    const w = await world();
    const id = await report(w.visitor, w.agent.id, NOTE);
    await db.query("update principals set display_name = $2 where id = $1", [w.visitor.id, "<b>举报人</b>"]);
    const agentName = (await db.query<{ n: string }>("select display_name as n from principals where id = $1", [w.agent.id])).rows[0]!.n;
    const rows = async (queue = "open") => {
      const r = await o.b.call("GET", `/api/admin/reports?queue=${queue}`);
      expect(r.status).toBe(200);
      expect(JSON.stringify(r.json)).not.toContain("NOTE_CANARY");
      return r.json.rows as Array<Record<string, unknown>>;
    };
    const ids = { id, kind: "agent", agentId: w.agent.id, personId: null, conversationId: w.social, attached: false, reporterId: w.visitor.id, reason: "spam", createdAt: expect.any(String), outcome: null, disabled: false, agentGone: false };
    const nobody = { person: null, groupTitle: null };
    const agent = { name: agentName, handle: `${w.owner.handle}.ry${w.tag}` };
    const owner = { id: w.owner.id, name: `ro${w.tag}`, handle: w.owner.handle };
    // A name is handed over as it is (the page shows it as text).
    expect(await rows()).toEqual([{ ...ids, agent, owner, reporter: { name: "<b>举报人</b>", handle: w.visitor.handle }, ...nobody }]);

    // Without people.read (a role that may read the queue alone): the row as it was, the ids and nothing of who they are.
    const presets = ROLE_PERMISSIONS as Record<Role, readonly Permission[]>;
    const kept = presets.moderator;
    presets.moderator = ["reports.read"];
    try {
      await db.query("update operators set role = 'moderator' where id = $1", [o.operatorId]);
      const alone = await rows();
      expect(alone).toEqual([ids]);
      expect(Object.keys(alone[0]!).sort()).toEqual(Object.keys(ids).sort());
    } finally {
      presets.moderator = kept;
      await db.query("update operators set role = 'owner' where id = $1", [o.operatorId]);
    }

    // Gone: an Agent deleted (its name part is free: the full handle may name another Agent now) — its owner is still named; a person
    // erased. The ids stay as they were.
    await db.query("update agents set deleted_at = now() where principal_id = $1", [w.agent.id]);
    await db.query("insert into erasures (principal_id) values ($1)", [w.visitor.id]);
    expect(await rows()).toEqual([{ ...ids, agentGone: true, agent: null, owner, reporter: null, ...nobody }]);
    await db.query("insert into erasures (principal_id) values ($1)", [w.owner.id]);
    expect(await rows()).toEqual([{ ...ids, agentGone: true, agent: null, owner: null, reporter: null, ...nobody }]);
    // The handled queue names them likewise.
    await proven(o, "report.dismiss", { reportId: id });
    expect(await rows("handled")).toEqual([{ ...ids, outcome: "dismissed", agentGone: true, agent: null, owner: null, reporter: null, ...nobody }]);
    // Reading the list writes no audit row.
    expect((await audit()).map((r) => r.command)).toEqual(["report.dismiss"]);
  }, 120_000);
});

describe("agent.enable {agentId}", () => {
  it("lifts only the live Agent's disable, once, with a proof and a receipt; the decision on the report stands", async () => {
    const o = await enrolledOwner(app, db);
    const w = await world();
    const id = await report(w.visitor, w.agent.id);
    await proven(o, "agent.disable", { reportId: id });
    const command = "agent.enable";
    const b = body({ agentId: w.agent.id });
    // A restore is not a stop (its button is not red), but it asks for the proof as the disable does.
    expect(COMMANDS[command]).toMatchObject({ permission: "agents.moderate", danger: "normal", proof: true });
    expect((await send(o.b, command, body({ reportId: id }))).status).toBe(400);
    expect((await send(o.b, command, b)).json.error).toBe("proof_required");
    expect((await o.prove({ command, ...b })).status).toBe(200);
    const done = await send(o.b, command, b);
    expect(done.json.receipt.result).toEqual({ agentId: w.agent.id, wasDisabled: true });
    expect((await audit()).at(-1)).toEqual({ command, outcome: "ok", target_ids: [`principal:${w.agent.id}`], fields: { wasDisabled: true } });
    expect(await reportRow(id)).toEqual({ handled: true, outcome: "disabled" });
    expect(await reach(db, w.visitor.id, w.agent.id, "social", on)).toBe("ok");
    expect((await send(o.b, command, b)).json).toEqual({ replayed: true, receipt: done.json.receipt });
    expect((await proven(o, command, b.input)).json.receipt.result.wasDisabled).toBe(false);
    await db.query("update agents set deleted_at = now(), disabled_at = now() where principal_id = $1", [w.agent.id]);
    expect((await proven(o, command, b.input)).status).toBe(404);
    expect((await proven(o, command, { agentId: w.owner.id })).status).toBe(404);
    await db.query("update operators set role = 'support' where id = $1", [o.operatorId]);
    expect((await send(o.b, command, b)).status).toBe(403);
  }, 120_000);
});

describe("agent.disable {reportId}", () => {
  it("closes the report `disabled` and disables its Agent in one transaction: others' replies stop, the owner's own go on, reach is gone; once", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const id = await report(w.visitor, w.agent.id, NOTE);
    const others = await makeRun({ conv: w.social, agent: w.agent.id, owner: w.owner.id, status: "queued", lane: "others", caller: w.visitor.id });
    const own = await makeRun({ conv: w.agent.conversationId, agent: w.agent.id, owner: w.owner.id, status: "running", lane: "own", caller: w.owner.id });

    expect(await send(owner.b, "agent.disable", body({ reportId: id }))).toMatchObject({ status: 403, json: { error: "proof_required" } });
    expect(await reportRow(id)).toEqual({ handled: false, outcome: null });

    const done = await proven(owner, "agent.disable", { reportId: id });
    expect(done.status).toBe(200);
    expect(done.json.receipt.result).toEqual({ reportId: id, agentId: w.agent.id, outcome: "disabled", agentGone: false, wasDisabled: false, ended: { queued: 1, running: 0 } });
    expect(await reportRow(id)).toEqual({ handled: true, outcome: "disabled" });
    expect((await db.query("select disabled_at is not null as d from agents where principal_id = $1", [w.agent.id])).rows[0]).toEqual({ d: true });
    expect(await runOf(others)).toMatchObject({ status: "cancelled", error: "access_ended" });
    expect(await runOf(own)).toMatchObject({ status: "running", interrupted: null });
    expect(await reach(db, w.visitor.id, w.agent.id, "social", on)).toBe("gone");
    expect((await audit()).at(-1)).toEqual({ command: "agent.disable", outcome: "ok", target_ids: [`report:${id}`, `principal:${w.agent.id}`], fields: { agentGone: false, wasDisabled: false, queued: 1, running: 0 } });

    // Handled once: a second disable of the same report, or a dismissal of it, is refused and changes nothing.
    expect(await proven(owner, "agent.disable", { reportId: id })).toMatchObject({ status: 409, json: { error: "already_handled" } });
    expect(await proven(owner, "report.dismiss", { reportId: id })).toMatchObject({ status: 409, json: { error: "already_handled" } });
    expect(await proven(owner, "agent.disable", { reportId: randomUUID() })).toMatchObject({ status: 404, json: { error: "not_found" } });
    // A second report of an Agent disabled already: closed, nothing more stopped, said so.
    const later = await report(w.owner, w.agent.id);
    const again = await proven(owner, "agent.disable", { reportId: later });
    expect(again.json.receipt.result).toMatchObject({ wasDisabled: true, agentGone: false });
    expect(JSON.stringify(await audit())).not.toContain("NOTE_CANARY");
  }, 120_000);

  it("an Agent deleted since: the report is closed `disabled`, there is nothing to disable", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const id = await report(w.visitor, w.agent.id);
    await db.query("update agents set deleted_at = now() where principal_id = $1", [w.agent.id]);
    const done = await proven(owner, "agent.disable", { reportId: id });
    expect(done.json.receipt.result).toMatchObject({ outcome: "disabled", agentGone: true, ended: { queued: 0, running: 0 } });
    expect(await reportRow(id)).toEqual({ handled: true, outcome: "disabled" });
    expect((await db.query("select disabled_at from agents where principal_id = $1", [w.agent.id])).rows[0].disabled_at).toBeNull();
  }, 120_000);
});

describe("report.dismiss", () => {
  it("closes the report `dismissed` and does nothing else; a role without agents.moderate is refused", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const id = await report(w.visitor, w.agent.id);
    const others = await makeRun({ conv: w.social, agent: w.agent.id, owner: w.owner.id, status: "queued", lane: "others", caller: w.visitor.id });
    // A signed-in browser alone (no fresh password + code for this very request) dismisses nothing.
    expect(await send(owner.b, "report.dismiss", body({ reportId: id }))).toMatchObject({ status: 403, json: { error: "proof_required" } });
    expect(await reportRow(id)).toEqual({ handled: false, outcome: null });
    const done = await proven(owner, "report.dismiss", { reportId: id });
    expect(done).toMatchObject({ status: 200, json: { receipt: { result: { reportId: id, agentId: w.agent.id, outcome: "dismissed" } } } });
    expect(await reportRow(id)).toEqual({ handled: true, outcome: "dismissed" });
    expect((await db.query("select disabled_at from agents where principal_id = $1", [w.agent.id])).rows[0].disabled_at).toBeNull();
    expect(await runOf(others)).toMatchObject({ status: "queued" });
    const other = await report(w.owner, w.agent.id);
    await db.query("update operators set role = 'support' where id = $1", [owner.operatorId]);
    expect(await send(owner.b, "report.dismiss", body({ reportId: other }))).toMatchObject({ status: 403, json: { error: "forbidden" } });
    expect(await reportRow(other)).toEqual({ handled: false, outcome: null });
  }, 120_000);
});

describe("report.material (查看举报材料)", () => {
  it("even with a proof the operator gets no material if the opening cannot be recorded", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const id = await report(w.visitor, w.agent.id, NOTE);
    const operationId = randomUUID();
    const read = (part: string) => owner.b.call("GET", `/api/admin/reports/${id}/${part}?operation=${operationId}`);
    // Refuse just the successful opening, late enough for the command to have found the report and for the proof to have been
    // checked. Even a caller who knows the operation id must get neither material route. The refusal's own audit row grants
    // nothing. Only a committed opening and its receipt may turn the same id into a way to read the note.
    await db.query("alter table admin_audit add constraint test_refuse_open check (command <> 'report.material' or outcome <> 'ok') not valid");
    try {
      const r = await proven(owner, "report.material", { reportId: id }, operationId);
      expect([r.status, !!r.json.receipt, JSON.stringify(r.json).includes(NOTE)]).toEqual([500, false, false]);
    } finally {
      await db.query("alter table admin_audit drop constraint test_refuse_open");
    }
    expect((await audit()).at(-1)?.outcome).toBe("failed");
    for (const part of ["material", "picture"]) {
      const r = await read(part);
      expect([r.status, r.json.error, JSON.stringify(r.json).includes(NOTE)]).toEqual([403, "material_not_granted", false]);
    }
    const opened = await proven(owner, "report.material", { reportId: id }, operationId);
    expect(opened.status).toBe(200);
    expect((await audit()).at(-1)?.outcome).toBe("ok");
    const note = await read("material");
    expect([note.status, note.json.note === NOTE]).toEqual([200, true]);
  });

  it("an Agent report: nothing is handed out without the recorded operation; after it, the note to that operator for 5 minutes; never in a receipt, the audit or a log line", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const id = await report(w.visitor, w.agent.id, NOTE);
    const none = await owner.b.call("GET", `/api/admin/reports/${id}/material?operation=${randomUUID()}`);
    expect(none).toMatchObject({ status: 403, json: { error: "material_not_granted" } });
    // A signed-in browser alone records nothing and so opens nothing: no word of the note under that operation, then or later.
    const unproven = randomUUID();
    expect(await send(owner.b, "report.material", body({ reportId: id }, unproven))).toMatchObject({ status: 403, json: { error: "proof_required" } });
    for (const route of ["material", "picture"]) {
      const r = await owner.b.call("GET", `/api/admin/reports/${id}/${route}?operation=${unproven}`);
      expect(r).toMatchObject({ status: 403, json: { error: "material_not_granted" } });
      expect(JSON.stringify(r.json)).not.toContain("NOTE_CANARY");
    }
    expect((await audit()).at(-1)).toEqual({ command: "report.material", outcome: "proof_required", target_ids: [], fields: {} });

    const operationId = randomUUID();
    const opened = await proven(owner, "report.material", { reportId: id }, operationId);
    expect(opened.status).toBe(200);
    expect(opened.json.receipt.result).toEqual({ reportId: id, kind: "agent", agentId: w.agent.id, hasNote: true, hasPicture: false, hasMessage: false });
    expect(opened.json.once).toBeUndefined();
    const read = await owner.b.call("GET", `/api/admin/reports/${id}/material?operation=${operationId}`);
    expect(read).toMatchObject({ status: 200, json: { kind: "agent", note: NOTE, hasPicture: false } });
    // Not for another report, nor a picture it has none of.
    const other = await report(w.owner, w.agent.id);
    expect((await owner.b.call("GET", `/api/admin/reports/${other}/material?operation=${operationId}`)).status).toBe(403);
    expect((await owner.b.call("GET", `/api/admin/reports/${id}/picture?operation=${operationId}`)).status).toBe(404);
    // Recorded before anything was handed out, with what it is — never the note.
    expect((await audit()).at(-1)).toEqual({ command: "report.material", outcome: "ok", target_ids: [`report:${id}`, `principal:${w.agent.id}`], fields: { kind: "agent", hasNote: true, hasPicture: false, hasMessage: false } });
    const stored = JSON.stringify((await db.query("select receipt from admin_operations")).rows);
    for (const where of [stored, JSON.stringify(await audit()), lines.join("\n")]) expect(where).not.toContain("NOTE_CANARY");
    // The report is not handled by being read.
    expect(await reportRow(id)).toEqual({ handled: false, outcome: null });
    // 5 minutes later the operation grants nothing: another is recorded to read it again.
    await db.query("update admin_operations set created_at = now() - interval '5 minutes 1 second' where id = $1", [operationId]);
    expect((await owner.b.call("GET", `/api/admin/reports/${id}/material?operation=${operationId}`)).status).toBe(403);
    // A role without reports.material: neither the command nor the read.
    await db.query("update operators set role = 'support' where id = $1", [owner.operatorId]);
    expect(await send(owner.b, "report.material", body({ reportId: id }))).toMatchObject({ status: 403, json: { error: "forbidden" } });
    expect((await owner.b.call("GET", `/api/admin/reports/${id}/material?operation=${operationId}`)).status).toBe(403);
    // Unknown report: 404, recorded as such.
    await db.query("update operators set role = 'owner' where id = $1", [owner.operatorId]);
    expect(await proven(owner, "report.material", { reportId: randomUUID() })).toMatchObject({ status: 404, json: { error: "not_found" } });
  }, 120_000);

  it("a look report: the note and the reported revision's picture (the site's WebP), while it is still the Agent's picture", async () => {
    const owner = await enrolledOwner(app, db);
    const w = await world();
    const co = await signUp(people, `rc${w.tag}`);
    const g = await group(people, w.owner, "look", [co, w.visitor]);
    expect((await api(people, w.owner, "POST", `/api/conversations/${g}/members`, { principalId: w.agent.id })).status).toBe(201);
    const put = await people.inject({ method: "PUT", url: `/api/agents/${w.agent.id}/look`, headers: { cookie: w.owner.cookie, "content-type": "image/png" }, payload: await plainPng(24, 30) });
    expect(put.statusCode).toBe(200);
    const revision = (JSON.parse(put.body) as { look: { revision: number } }).look.revision;
    const rep = await api(people, co, "POST", `/api/agents/${w.agent.id}/look/report`, { revision, note: NOTE });
    expect(rep.status).toBe(201);
    const id = rep.json.id as string;
    // The picture and the note have only the recorded way in. An Agent decision could never close this report (migration 089).
    expect((await owner.b.call("GET", "/api/admin/reports")).json.rows).toEqual([]);
    expect((await owner.b.call("GET", "/api/admin/reports?queue=looks")).json).toEqual({
      rows: [{
        id, kind: "look", agentId: w.agent.id, personId: null, conversationId: null, attached: false, reporterId: co.id, createdAt: expect.any(String), reason: "look", outcome: null, disabled: false, agentGone: false,
        person: null, groupTitle: null,
        agent: { name: expect.any(String), handle: `${w.owner.handle}.ry${w.tag}` },
        owner: { id: w.owner.id, name: `ro${w.tag}`, handle: w.owner.handle },
        reporter: { name: `rc${w.tag}`, handle: co.handle },
      }],
      next: null,
    });

    const operationId = randomUUID();
    const opened = await proven(owner, "report.material", { reportId: id }, operationId);
    expect(opened.json.receipt.result).toEqual({ reportId: id, kind: "look", agentId: w.agent.id, hasNote: true, hasPicture: true, hasMessage: false });
    expect((await owner.b.call("GET", `/api/admin/reports/${id}/material?operation=${operationId}`)).json).toEqual({ kind: "look", note: NOTE, hasPicture: true });
    const picture = await app.inject({ method: "GET", url: `/api/admin/reports/${id}/picture?operation=${operationId}`, headers: { host: new URL(ADMIN_ENV.ADMIN_ORIGIN).host, cookie: owner.b.cookie } });
    expect(picture.statusCode).toBe(200);
    expect(picture.headers["content-type"]).toBe("image/webp");
    expect(picture.headers["cache-control"]).toBe("no-store");
    expect(picture.rawPayload.subarray(0, 4).toString("latin1")).toBe("RIFF");
    expect(picture.rawPayload.subarray(8, 12).toString("latin1")).toBe("WEBP");
    // Replaced since: nothing of the reported revision is left to hand out.
    expect((await people.inject({ method: "PUT", url: `/api/agents/${w.agent.id}/look`, headers: { cookie: w.owner.cookie, "content-type": "image/png" }, payload: await plainPng(26, 30) })).statusCode).toBe(200);
    expect((await owner.b.call("GET", `/api/admin/reports/${id}/picture?operation=${operationId}`)).status).toBe(404);
    expect(lines.join("\n")).not.toContain("NOTE_CANARY");
  }, 120_000);
});

/**
 * The owners hear of a report when it is made (the terms' §6: reports are read and handled within 24 hours; App Review 1.2: a timely
 * response): one `report_received` mail to every active owner, in the report's own transaction. It names the kind of report and the
 * back office's queue — never the note, a name, a handle or an id.
 */
describe("a new report is mailed to the site's owners", () => {
  const notices = async () =>
    (await db.query<{ recipient: string; subject: string; body: string }>("select recipient, subject, body from mail_outbox where kind = 'report_received' order by id")).rows;
  const lookOf = async (w: Awaited<ReturnType<typeof world>>) => {
    const put = await people.inject({ method: "PUT", url: `/api/agents/${w.agent.id}/look`, headers: { cookie: w.owner.cookie, "content-type": "image/png" }, payload: await plainPng(24, 30) });
    expect(put.statusCode).toBe(200);
    return (JSON.parse(put.body) as { look: { revision: number } }).look.revision;
  };

  it("an Agent report: one mail to the owner, with the queue's address and no word of the report; the open report again, none", async () => {
    await bootstrapOwner(app.operatorAuth!, { email: OWNER_EMAIL, name: "所有者" });
    const w = await world();
    const id = await report(w.visitor, w.agent.id, NOTE);
    const mails = await notices();
    expect(mails).toHaveLength(1);
    expect(mails[0]!.recipient).toBe(OWNER_EMAIL);
    expect(mails[0]!.body).toContain(`${ADMIN_ENV.ADMIN_ORIGIN}/reports`);
    expect(mails[0]!.body).toContain("一个 Agent");
    expect(mails[0]!.body).toContain("24 小时");
    for (const secret of ["NOTE_CANARY", id, w.agent.id, w.owner.handle, w.visitor.handle, `ry${w.tag}`, `ro${w.tag}`, `rv${w.tag}`])
      expect([secret, `${mails[0]!.subject}\n${mails[0]!.body}`.includes(secret)]).toEqual([secret, false]);
    // Reported again while that report waits: the same report, nothing new to tell.
    expect(await report(w.visitor, w.agent.id, "again")).toBe(id);
    expect(await notices()).toHaveLength(1);
    expect(lines.join("\n")).not.toContain("NOTE_CANARY");
  }, 120_000);

  it("a look report: one mail that says it is a look; again while open, none; an owner disabled since is not told", async () => {
    const { operatorId } = await bootstrapOwner(app.operatorAuth!, { email: OWNER_EMAIL, name: "所有者" });
    const w = await world();
    const revision = await lookOf(w);
    const first = await api(people, w.visitor, "POST", `/api/agents/${w.agent.id}/look/report`, { revision, note: NOTE });
    expect(first.status).toBe(201);
    expect((await notices()).map((m) => m.body.includes("一张 Agent 形象"))).toEqual([true]);
    expect((await api(people, w.visitor, "POST", `/api/agents/${w.agent.id}/look/report`, { revision })).json).toEqual({ id: first.json.id });
    expect(await notices()).toHaveLength(1);
    await db.query("update operators set disabled_at = now() where id = $1", [operatorId]);
    const other = await signUp(people, `rz${w.tag}`);
    await seedSocial(people, { owner: w.owner, agentId: w.agent.id, visitor: other });
    expect(await report(other, w.agent.id)).toEqual(expect.any(String));
    expect(await notices()).toHaveLength(1);
  }, 120_000);

  it("when the hour's cap is reached, the last mail says that more may come without a mail", async () => {
    await bootstrapOwner(app.operatorAuth!, { email: OWNER_EMAIL, name: "所有者" });
    const policy = { deliver: true, perAddressHour: 2 };
    expect(await db.tx((t) => mailNewReport(t, "agent", app.deps.config, policy))).toBe(1);
    expect(await db.tx((t) => mailNewReport(t, "look", app.deps.config, policy))).toBe(1);
    expect(await db.tx((t) => mailNewReport(t, "agent", app.deps.config, policy))).toBe(0);
    const bodies = (await notices()).map((m) => m.body.includes("之后可能还有新的举报"));
    expect(bodies).toEqual([false, true]);
  }, 120_000);

  it("with no owner yet, a report is made as ever and nothing is mailed", async () => {
    const w = await world();
    expect(await report(w.visitor, w.agent.id, NOTE)).toEqual(expect.any(String));
    expect(await notices()).toEqual([]);
  }, 120_000);
});
