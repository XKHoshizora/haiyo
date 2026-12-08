import { describe, expect, it } from "vitest";
import { writeAsks, type Ask } from "../../src/agents/external/authority.ts";
import type { ExternalProfile } from "../../src/agents/external/profile.ts";
import { ASKED_ONLY, NO_MARK_ECHO, project, renderEnvelope, renderTurns, type Offered, type Projection } from "../../src/agents/external/view.ts";
import type { ModelCall, TurnPart } from "../../src/models/gateway.ts";
import { createAgentPort, type DbAgentPort } from "../../src/agents/port-impl.ts";
import type { RunTicket } from "../../src/agents/runtime/port.ts";
import type { Config } from "../../src/config.ts";
import { api, group, signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { useApp } from "../helpers/harness.ts";
import { MULTIPART, multipart } from "../helpers/multipart.ts";
import { SOCIAL_ON } from "../helpers/social.ts";

/**
 * External Agents, task S5 — the parity test of §3.1 (T) for the renderer: one fixture, TWO PRODUCERS. The same Agent's run of the same
 * rows is begun in-site (its model call) and then, the Agent made external, prepared from a profile equal to the site model's numbers; the
 * in-site call serialised by the renderer's own serializer (`renderTurns`) and the external envelope are equal — system text and every
 * turn — and the attachments the in-site call carries are exactly those the run's refs serve.
 */
/** The site's models as the tests' own, the model `fast` seeing images and reading PDFs: the photo is carried, and served. */
const MODELS = (JSON.parse(SITE_ENV.SITE_MODELS) as Array<{ id: string; contextTokens: number; maxOutputTokens: number; vision: boolean; pdf: boolean }>).map((m) =>
  m.id === "fast" ? { ...m, vision: true, pdf: true } : m,
);
const { app, db } = useApp({ env: { ...SITE_ENV, SITE_MODELS: JSON.stringify(MODELS), ATTACHMENTS_PER_MESSAGE: "10" }, config: SOCIAL_ON, agentWorker: false });
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgAAACAAAB4iG8MwAAAABJRU5ErkJggg==", "base64");
const MARK = "q9z7w2";
const FAST = MODELS.find((m) => m.id === "fast")!;
const FAST_PROFILE: ExternalProfile = { contextTokens: FAST.contextTokens, vision: FAST.vision, pdf: FAST.pdf, call: { maxOutputTokens: FAST.maxOutputTokens } };

let n = 0;
const person = (): Promise<Actor> => signUp(app, `exvp${++n}x${Math.floor(Math.random() * 1e6)}`);

function port(): DbAgentPort {
  const { db: pool, blobs, conversations, reads } = app.deps;
  return createAgentPort({ db: pool, config: app.deps.config as Config, blobs, realtime: app.realtime, conversations, reads, log: quiet, drawMark: () => MARK });
}

async function upload(who: Actor, conversation: string, filename: string, type: string, data: Buffer): Promise<string> {
  const r = await app.inject({
    method: "POST",
    url: `/api/conversations/${conversation}/attachments`,
    headers: { cookie: who.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename, type, data }]),
  });
  expect(r.statusCode).toBe(201);
  return r.json().id as string;
}

async function makeExternal(agentId: string, ownerId: string): Promise<void> {
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [agentId]);
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [ownerId]);
  await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'key', 'key', 'full')", [agentId, c.rows[0]!.id]);
}

/** The in-site call of `site` (begun as the worker begins it), then released. */
async function inSite(p: DbAgentPort, site: RunTicket) {
  await db.query("update agent_runs set status = 'running', started_at = now() where id = $1", [site.id]);
  const begun = await p.begin(site);
  if (!("call" in begun)) throw new Error(`not begun: ${JSON.stringify(begun)}`);
  await p.releaseRun(site.id);
  return begun.call;
}

/** An external run of the same assignment: queued, its asks written as S3's writer does, prepared. */
async function external(p: DbAgentPort, run: { conversation: string; agentId: string; ownerId: string; callerId: string; lane: "own" | "others"; seqs: number[]; kind: Ask["kind"] }) {
  const made = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by)
     values ('reply', $1, $2, $3, 'queued', $4, $5, $6::bigint[], $7, 'human') returning id`,
    [run.conversation, run.agentId, run.ownerId, run.lane, run.callerId, run.seqs, Math.max(...run.seqs)],
  );
  const ticket: RunTicket = { id: made.rows[0]!.id, agentId: run.agentId, ownerId: run.ownerId, conversationId: run.conversation };
  const asks: Ask[] = run.seqs.map((seq) => ({
    seq,
    rev: null,
    kind: run.kind,
    authorisedBy: run.kind === "owner_message" ? run.ownerId : null,
    caller: { id: run.callerId, lane: run.lane },
    via: "human",
    errand: null,
  }));
  await db.tx((t) => writeAsks(t, ticket.id, asks, "new"));
  const out = await p.prepareExternalRun(ticket, FAST_PROFILE);
  if (!out.prepared) throw new Error(`not prepared: ${JSON.stringify(out)}`);
  return out.plan;
}

/**
 * The in-site call's parts, each bound to the attachment the external plan's part at the same place is (the serializer writes an attachment
 * by the ref of the very attachment it is; the in-site call does not say which). The two calls have their parts alike in number.
 */
function boundAlike(messages: ModelCall["messages"], view: Projection): Map<TurnPart, Offered> {
  const site = messages.flatMap((m) => m.parts);
  const ext = view.messages.flatMap((m) => m.parts);
  expect(site).toHaveLength(ext.length);
  const out = new Map<TurnPart, Offered>();
  site.forEach((part, i) => {
    const off = view.refs.get(ext[i]!);
    if (off !== undefined) out.set(part, off);
  });
  return out;
}

/** The blob bytes of attachment `id`. */
async function bytesOf(id: string): Promise<Buffer> {
  const { rows } = await db.query<{ blob_key: string }>("select blob_key from attachments where id = $1", [id]);
  const chunks: Buffer[] = [];
  for await (const c of await app.deps.blobs.get(rows[0]!.blob_key)) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

describe("parity (§3.1 T): the external envelope is the in-site call of the same rows, rendered alike", () => {
  it("the Agent's own conversation, a photo and a text file: the same system text and turns; the refs serve exactly what the in-site call carries", async () => {
    const p = port();
    const owner = await person();
    const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, persona: "A careful helper." });
    const own = agent.conversationId as string;
    const doc = await upload(owner, own, "plan.txt", "text/plain", Buffer.from("PLAN-FILE 周六去爬山\n带水和伞", "utf8"));
    const first = await api(app, owner, "POST", `/api/conversations/${own}/messages`, { text: "先看这个", attachmentId: doc, clientTxn: `exvp-a-${n}` });
    expect(first.status).toBe(201);
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where conversation_id = $1 and status = 'queued'", [own]);
    const photo = await upload(owner, own, "photo.png", "image/png", PNG);
    const sent = await api(app, owner, "POST", `/api/conversations/${own}/messages`, { text: "再看这张", attachmentId: photo, clientTxn: `exvp-b-${n}` });
    expect(sent.status).toBe(201);
    const seqs = [first.json.message.seq as number, sent.json.message.seq as number];
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where conversation_id = $1 and status = 'queued'", [own]);
    const made = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by)
       values ('reply', $1, $2, $3, 'queued', 'own', $3, $4::bigint[], $5, 'human') returning id`,
      [own, agent.id, owner.id, seqs, seqs[1]],
    );
    const call = await inSite(p, { id: made.rows[0]!.id, agentId: agent.id as string, ownerId: owner.id, conversationId: own });

    await makeExternal(agent.id as string, owner.id);
    const plan = await external(p, { conversation: own, agentId: agent.id as string, ownerId: owner.id, callerId: owner.id, lane: "own", seqs, kind: "owner_message" });
    const view = project(plan);
    const out = renderEnvelope(view, { asked: seqs, session: { resume: false, epoch: 1 }, choice: null });
    if (!out.ok) throw new Error(out.reason);

    expect(out.envelope.system).toBe(`${call.system}\n\n${ASKED_ONLY}`);
    expect(out.envelope.history).toEqual(renderTurns(call.messages, boundAlike(call.messages, view)));
    expect(JSON.stringify(out.envelope.history)).toContain("PLAN-FILE 周六去爬山");
    // What the in-site call carries of the attachments is what the refs serve: the photo's bytes and the file, by the very attachments.
    const parts = call.messages.flatMap((m) => m.parts);
    const image = parts.find((x) => x.type === "image");
    const carried = [...(parts.some((x) => x.type === "text" && x.text.startsWith("[文件：plan.txt]\n")) ? [doc] : []), ...(image ? [photo] : [])];
    expect(carried).toContain(doc);
    // The site model `fast` sees images or not (SITE_ENV): the photo is carried — and served — exactly when it does.
    expect(image !== undefined).toBe(FAST.vision);
    if (!FAST.vision) expect(parts).toContainEqual({ type: "text", text: "[图片：photo.png]" });
    expect([...out.served.values()].map((s) => s.attachmentId).sort()).toEqual(carried.sort());
    if (image) expect(Buffer.from((image as { data: Uint8Array }).data).equals(await bytesOf(photo))).toBe(true);
    expect(out.envelope.asked.map((a) => a.place)).toEqual(seqs);
  });

  it("an album (wiring 2026-12-08, EI-1): one turn, its files in the sender's order — the same turns as the in-site call, each ref its own file, and `asked` repeats it", async () => {
    const p = port();
    const owner = await person();
    const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, persona: "A careful helper." });
    const own = agent.conversationId as string;
    const front = await upload(owner, own, "front.png", "image/png", PNG);
    const note = await upload(owner, own, "note.txt", "text/plain", Buffer.from("ALBUM-NOTE 先看正面", "utf8"));
    const back = await upload(owner, own, "back.png", "image/png", Buffer.concat([PNG, Buffer.from([0])]));
    const sent = await api(app, owner, "POST", `/api/conversations/${own}/albums`, { text: "这三样一起看", attachmentIds: [front, note, back], clientTxn: `exvp-album-${n}` });
    expect(sent.status).toBe(201);
    const seqs = [sent.json.message.seq as number];
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where conversation_id = $1 and status = 'queued'", [own]);
    const made = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by)
       values ('reply', $1, $2, $3, 'queued', 'own', $3, $4::bigint[], $5, 'human') returning id`,
      [own, agent.id, owner.id, seqs, seqs[0]],
    );
    const call = await inSite(p, { id: made.rows[0]!.id, agentId: agent.id as string, ownerId: owner.id, conversationId: own });

    await makeExternal(agent.id as string, owner.id);
    const plan = await external(p, { conversation: own, agentId: agent.id as string, ownerId: owner.id, callerId: owner.id, lane: "own", seqs, kind: "owner_message" });
    const view = project(plan);
    const out = renderEnvelope(view, { asked: seqs, session: { resume: false, epoch: 1 }, choice: null });
    if (!out.ok) throw new Error(out.reason);

    // The album sentence is the in-site call's (an album is shown), and the turns are the same parts in the same order.
    expect(out.envelope.system).toBe(`${call.system}\n\n${ASKED_ONLY}`);
    expect(out.envelope.history).toEqual(renderTurns(call.messages, boundAlike(call.messages, view)));
    const last = out.envelope.history!.at(-1)!;
    const idOf = (ref: string) => [...out.served.values()].find((o) => o.ref === ref)!.attachmentId;
    expect(last.parts.map((x) => (x.type === "text" ? x.text.split("\n")[0] : idOf(x.ref)))).toEqual([
      "[图片：front.png]",
      front,
      "[文件：note.txt]",
      "ALBUM-NOTE 先看正面",
      "[图片：back.png]",
      back,
      "这三样一起看",
    ]);
    expect([...out.served.values()].map((o) => o.attachmentId).sort()).toEqual([front, note, back].sort());
    // `asked` is the album as shown, the text file by its ref (its content is in the history once).
    expect(out.envelope.asked).toHaveLength(1);
    expect(out.envelope.asked[0]!.parts.filter((x) => x.type === "attachment").map((x) => idOf((x as { ref: string }).ref))).toEqual([front, note, back]);
    expect(JSON.stringify(out.envelope.asked)).not.toContain("ALBUM-NOTE");
  });

  it("a group: a visitor's photo and words, labelled with the run's mark — the same system text, roster and labelled turns", async () => {
    const p = port();
    const owner = await person();
    const mia = await person();
    const ned = await person();
    const g = await group(app, owner, "楼里的群", [mia, ned]);
    const agent = (await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, persona: "A careful helper." })) as { id: string };
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    const photo = await upload(mia, g, "mia-photo.png", "image/png", PNG);
    const m = await api(app, mia, "POST", `/api/conversations/${g}/messages`, { text: "MIA-WORDS 看看", attachmentId: photo, clientTxn: `exvp-m-${n}` });
    expect(m.status).toBe(201);
    const nd = await api(app, ned, "POST", `/api/conversations/${g}/messages`, { text: "NED-WORDS 路过", clientTxn: `exvp-n-${n}` });
    expect(nd.status).toBe(201);
    const seq = m.json.message.seq as number;
    const made = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by)
       values ('reply', $1, $2, $3, 'queued', 'others', $4, array[$5::bigint], $5, 'human') returning id`,
      [g, agent.id, owner.id, mia.id, seq],
    );
    const call = await inSite(p, { id: made.rows[0]!.id, agentId: agent.id, ownerId: owner.id, conversationId: g });

    await makeExternal(agent.id, owner.id);
    const plan = await external(p, { conversation: g, agentId: agent.id, ownerId: owner.id, callerId: mia.id, lane: "others", seqs: [seq], kind: "key" });
    const view = project(plan);
    const out = renderEnvelope(view, { asked: [seq], session: { resume: false, epoch: 1 }, choice: null });
    if (!out.ok) throw new Error(out.reason);

    expect(out.envelope.header).toEqual({ mark: MARK, place: "group" });
    expect(call.system).not.toContain(NO_MARK_ECHO);
    expect(out.envelope.system).toBe(`${call.system}\n\n${ASKED_ONLY}\n${NO_MARK_ECHO}`);
    expect(out.envelope.system).toContain(MARK);
    expect(out.envelope.history).toEqual(renderTurns(call.messages, boundAlike(call.messages, view)));
    expect(JSON.stringify(out.envelope.history)).toContain("MIA-WORDS");
    expect(call.messages.some((x) => x.parts.some((y) => y.type === "image"))).toBe(true);
    expect([...out.served.values()].map((s) => s.attachmentId)).toEqual([photo]);
    expect(JSON.stringify(out.envelope.asked)).toContain("MIA-WORDS");
    expect(JSON.stringify(out.envelope.asked)).not.toContain("NED-WORDS");
  });
});
