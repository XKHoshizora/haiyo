import { afterEach, describe, expect, it } from "vitest";
import { parseStanding, type WithExternal } from "../../src/agents/external/authority.ts";
import { standingSql } from "../../src/agents/external/kind.ts";
import { createWaitingSeam, releaseWaiting, sweepWaiting, WAITING_COPY } from "../../src/agents/external/waiting.ts";
import { createAgentPort } from "../../src/agents/port-impl.ts";
import { actOnTriggered, maybeTrigger } from "../../src/agents/runs.ts";
import { readOwnedAgent } from "../../src/agents/store.ts";
import type { Config } from "../../src/config.ts";
import { lockConversation } from "../../src/conversations/store.ts";
import { insertMessage } from "../../src/messages/model.ts";
import { setExternalWire } from "../../src/messages/principals.ts";
import type { ReceiptTarget } from "../../src/messages/read.ts";
import { sendMessage } from "../../src/messages/send.ts";
import type { Hub } from "../../src/sync/hub.ts";
import { api, group, signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { useApp } from "../helpers/harness.ts";
import { closeAllSockets, connect, type TestSocket } from "../helpers/ws.ts";

/**
 * External Agents, wiring EI-9 (docs/design/2026-12-08-external-agents-wiring.md §1; design §2.4–§2.6, §8.3 "Sender"): the 留言's receipt
 * is pushed to its caller when it changes — on the answer (the external post, `DbAgentPort.postExternal`) and on the expiry (the sweep,
 * `sweepWaiting`) — so the caller's page shows 已回复 / 已过期 without reloading. Pushed as the caller's OWN message once more (its
 * `receipts` rendered for them alone), to them alone; what is pushed and logged names ids and a seq, never the answer's words.
 */

const { app, db } = useApp({ env: SITE_ENV, agentWorker: false });
afterEach(async () => {
  setExternalWire(null);
  delete (app.deps.config as WithExternal).external;
  await closeAllSockets();
});

let n = 0;
const tag = () => `${++n}${Math.floor(Math.random() * 1e6)}`;
const ANSWER = "ANSWER-TEXT-7f3c 看完了，明天见";
const MARK = "MARK1234";
// An answer in a group is posted only under the mark its run drew (conversation.ts): the run carries it, the text leads with it.
const SAID = { text: `${MARK}\n${ANSWER}`, reasoning: "", stopped: false, truncated: false };
/** The hub's fence, as it holds for a run it delivered (its own fences are hub.test.ts's). */
const HOLDS = async () => true;

/** Everything logged, as text: what must never hold a word of the answer. */
function recordingLog() {
  const lines: string[] = [];
  const put = (...a: unknown[]) => void lines.push(JSON.stringify(a));
  return { lines, log: { info: put, warn: put, error: put, debug: put, trace: put, fatal: put, child: () => recordingLog().log } };
}

/** A group of 主人甲 (owner), mia and ned, with the owner's external Agent 阿外 (Claude Code on a subscription: a call from mia is a 留言). */
async function world() {
  const t = tag();
  const [owner, mia, ned] = [await signUp(app, `ro${t}`), await signUp(app, `rm${t}`), await signUp(app, `rn${t}`)];
  await db.query("update principals set display_name = '主人甲' where id = $1", [owner.id]);
  const g = await group(app, owner, "外接的群", [mia, ned]);
  const made = (await mustCreateAgent(app, owner, { handle: `rx${t}`, name: "阿外" })) as { id: string };
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [made.id]);
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [owner.id]);
  await db.query(
    "insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form, processor) values ($1, $2, 'claude_code', 'local', 'cli', 'subscription', 'subscription', 'full', 'Anthropic')",
    [made.id, c.rows[0]!.id],
  );
  expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: made.id })).status).toBe(201);
  return { owner, mia, ned, g, x: made.id };
}

/** The seam as the wiring installs it, its receipt push recorded (and passed on to `then`, when given). */
function seamWith(receipts: ReceiptTarget[], then?: (r: ReceiptTarget) => void, log = recordingLog().log) {
  const seam = createWaitingSeam(standingSql, {
    push: {
      waitingLeft: () => {},
      receipt: (r) => {
        receipts.push(r);
        then?.(r);
      },
    },
    log: log as never,
    db,
  });
  (app.deps.config as WithExternal).external = seam;
  setExternalWire({ online: () => false });
  return seam;
}

/** `who` calls 阿外 in the group (a mention): kept as a 留言, as messages/routes.ts sends it. Its seq. */
async function leaveCall(w: Awaited<ReturnType<typeof world>>, who: Actor, seam: ReturnType<typeof seamWith>, text: string): Promise<number> {
  const res = await db.tx(async (t) => {
    const sent = await sendMessage(t, w.g, who.id, { text, clientTxn: `rr${tag()}`, mentions: [{ id: w.x, start: 0, length: 3 }] }, app.deps.config);
    return { message: sent.message, seq: sent.message.seq, triggered: await maybeTrigger(t, sent.lock, sent.message, app.deps.config) };
  });
  // Published after commit as the route does: the hub's fan-out goes by seq range, so a message never published would ride along with the
  // next one (the answer's) and stand in for the push under test.
  app.deps.conversations.publish({ messages: [res.message, ...res.triggered.notices], conversations: [] }, app.log);
  await app.realtime.idle();
  actOnTriggered(res.triggered, { announce: () => {}, log: app.log, interrupt: () => {}, tell: () => {}, pushAfterCommit: seam.pushAfterCommit });
  expect((await db.query("select 1 from external_waiting where agent_id = $1 and seq = $2 and state = 'waiting'", [w.x, res.seq])).rowCount).toBe(1);
  return res.seq;
}

/** The owner's 让它处理 of the call at `seq`: its run, made running as the hub's acceptance leaves it. */
async function released(w: Awaited<ReturnType<typeof world>>, seam: ReturnType<typeof seamWith>, seq: number): Promise<string> {
  const row = (await db.query<{ id: string }>("select id from external_waiting where agent_id = $1 and seq = $2", [w.x, seq])).rows[0]!;
  const out = await db.tx(async (t) => {
    const held = (await readOwnedAgent(t, w.owner.id, w.x, standingSql))!;
    return releaseWaiting(t, w.owner.id, { id: held.id, external: parseStanding(held.external) }, seam, [row.id], "release");
  });
  const runId = out.calls[0]!.runId!;
  await db.query("update agent_runs set status = 'running', started_at = now(), external_mark = $2 where id = $1", [runId, MARK]);
  return runId;
}

/** A port of this app whose `pushRefused` (the sender's own message pushed again) is recorded, then done. */
function portRecording(pushed: Array<[string, string, number]>, log = recordingLog().log) {
  const real = app.realtime as Hub;
  const realtime = new Proxy(real, {
    get(target, prop) {
      if (prop === "pushRefused")
        return (c: string, s: string, q: number) => {
          pushed.push([c, s, q]);
          target.pushRefused(c, s, q);
        };
      const v = Reflect.get(target, prop) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
  const { db: pool, blobs, conversations, reads } = app.deps;
  return createAgentPort({ db: pool, config: app.deps.config as Config, blobs, realtime, conversations, reads, log: log as never });
}

/** Makes the 留言 at `seq` eight days old (its `expires_at` follows `arrived_at`), as wire.test.ts does. */
async function age(agentId: string, seq: number): Promise<void> {
  const old = (await db.query<Record<string, unknown>>("select * from external_waiting where agent_id = $1 and seq = $2", [agentId, seq])).rows[0]!;
  await db.query("delete from external_waiting where id = $1", [old.id]);
  await db.query(
    `insert into external_waiting (id, agent_id, owner_id, conversation_id, seq, caller_id, lane, via, askers, receipt_to, converted, arrived_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now() - interval '8 days')`,
    [old.id, old.agent_id, old.owner_id, old.conversation_id, old.seq, old.caller_id, old.lane, old.via, old.askers, old.receipt_to, old.converted],
  );
}

/** The push of `seq`'s message carrying receipts, on `socket` from event `from` on; null when none comes within `ms`. */
async function receiptPush(socket: TestSocket, seq: number, from: number, ms: number) {
  try {
    return await socket.next((e) => e.type === "message" && e.message?.seq === seq && Array.isArray(e.message?.receipts), { from, timeoutMs: ms });
  } catch {
    return null;
  }
}
// How long a socket is given for a push the hub's queue makes in milliseconds: generous for a loaded test machine, short enough that the
// "nobody else" checks do not drag (they wait the full time).
const PUSH_MS = 2000;

describe("EI-9 — the receipt is pushed on the answer (postExternal)", () => {
  it("the post hands the hub the CALLER's message once (conversation, caller, seq) and nothing for anyone else; neither that nor the log holds a word of the answer", async () => {
    const w = await world();
    const receipts: ReceiptTarget[] = [];
    const seam = seamWith(receipts);
    const seq = await leaveCall(w, w.mia, seam, "@阿外 帮我看看");
    const runId = await released(w, seam, seq);
    const pushed: Array<[string, string, number]> = [];
    const { lines, log } = recordingLog();
    const port = portRecording(pushed, log);
    const run = { id: runId, agentId: w.x, ownerId: w.owner.id, conversationId: w.g };
    expect(await port.postExternal(run, SAID, HOLDS)).toBe("posted");
    expect(pushed).toEqual([[w.g, w.mia.id, seq]]);
    expect(lines.join("\n")).not.toContain("ANSWER-TEXT");
    // What the caller's copy now reads: answered, no receipt.
    const page = (await api<{ messages: Array<{ seq: number; receipts?: unknown }> }>(app, w.mia, "GET", `/api/conversations/${w.g}/messages`)).json.messages;
    expect(page.find((m) => m.seq === seq)?.receipts).toEqual([]);
  });

  it("an owner's own run (no 留言 answered): nothing is pushed again", async () => {
    const w = await world();
    seamWith([]);
    const said = await db.tx(async (t) => (await lockConversation(t, w.g), (await insertMessage(t, w.g, w.owner.id, "text", { text: "自己说一句" }, null)).seq));
    const { rows } = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by, started_at, source, billing, admitted_at, external_mark)
       values ('reply', $1, $2, $3, 'running', 'own', $3, $4::bigint[], $4[1], 'human', now(), 'external', 'subscription', now(), $5) returning id`,
      [w.g, w.x, w.owner.id, [said], MARK],
    );
    const pushed: Array<[string, string, number]> = [];
    const port = portRecording(pushed);
    expect(await port.postExternal({ id: rows[0]!.id, agentId: w.x, ownerId: w.owner.id, conversationId: w.g }, SAID, HOLDS)).toBe("posted");
    expect(pushed).toEqual([]);
  });

  // Written need (EI-9, for the owner of sync/hub.ts): `pushCharged` (sync/hub.ts:669-670) pushes a message again only when its rendering
  // carries `via`, `refused`, a memory notice or an errand's card — a caller's message whose only change is its `receipts` is dropped there.
  // The one-line change: `|| hasReceiptUpdate(message)` (messages/read.ts:202, written for it). Then remove `.fails`.
  it("end to end: the caller's socket gets their message with `receipts: []`; the owner's and ned's sockets get no such push; the push holds no word of the answer", async () => {
    const w = await world();
    const seam = seamWith([]);
    const seq = await leaveCall(w, w.mia, seam, "@阿外 帮我看看");
    const runId = await released(w, seam, seq);
    const [mia, ned, owner] = [await connect(app, w.mia), await connect(app, w.ned), await connect(app, w.owner)];
    const port = portRecording([]);
    expect(await port.postExternal({ id: runId, agentId: w.x, ownerId: w.owner.id, conversationId: w.g }, SAID, HOLDS)).toBe("posted");
    const got = await receiptPush(mia, seq, 0, PUSH_MS);
    expect(got?.message.receipts).toEqual([]);
    expect(JSON.stringify(got)).not.toContain("ANSWER-TEXT");
    expect([await receiptPush(ned, seq, 0, PUSH_MS), await receiptPush(owner, seq, 0, PUSH_MS)]).toEqual([null, null]);
  });
});

describe("EXT-20 — the owner's notice a restart left unmade is made by the sweep", () => {
  it("a 留言 kept with its send, its notice never stored (the process gone between): the next sweep stores and pushes it — once; a call whose sender was told is not told again", async () => {
    const w = await world();
    const notified: string[] = [];
    const seam = createWaitingSeam(standingSql, { push: { waitingLeft: (n) => void notified.push(n.agentId) }, log: recordingLog().log as never, db });
    (app.deps.config as WithExternal).external = seam;
    setExternalWire({ online: () => false });
    // The send commits the 留言; its after-commit step (the notice) never runs.
    const seq = await db.tx(async (t) => {
      const sent = await sendMessage(t, w.g, w.mia.id, { text: "@阿外 有人吗", clientTxn: `rr${tag()}`, mentions: [{ id: w.x, start: 0, length: 3 }] }, app.deps.config);
      await maybeTrigger(t, sent.lock, sent.message, app.deps.config);
      return sent.message.seq;
    });
    const noticesOf = async () => (await db.query<{ text: string }>("select text from external_waiting_notices where agent_id = $1", [w.x])).rows.map((r) => r.text);
    expect(await noticesOf()).toEqual([]);
    // A call made in the last sweep's period may still be having its notice made by its own send: left alone.
    await sweepWaiting(db, seam);
    expect(await noticesOf()).toEqual([]);
    // Kept a minute ago: its notice is due, and made now.
    const old = (await db.query<Record<string, unknown>>("select * from external_waiting where agent_id = $1 and seq = $2", [w.x, seq])).rows[0]!;
    await db.query("delete from external_waiting where id = $1", [old.id]);
    await db.query(
      `insert into external_waiting (id, agent_id, owner_id, conversation_id, seq, caller_id, lane, via, askers, receipt_to, converted, arrived_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now() - interval '1 minute')`,
      [old.id, old.agent_id, old.owner_id, old.conversation_id, old.seq, old.caller_id, old.lane, old.via, old.askers, old.receipt_to, old.converted],
    );
    await sweepWaiting(db, seam);
    expect(await noticesOf()).toEqual([WAITING_COPY.noticeGroup((await db.query<{ n: string }>("select display_name as n from principals where id = $1", [w.mia.id])).rows[0]!.n, "外接的群", "阿外")]);
    expect(notified).toEqual([w.x]);
    await sweepWaiting(db, seam);
    expect(await noticesOf()).toHaveLength(1);
    expect(notified).toEqual([w.x]);
  });
});

describe("EI-9 — the receipt is pushed on the expiry (sweepWaiting)", () => {
  it("the sweep hands the push each expired call's caller message once, after commit; a call still waiting is not pushed; the log holds nothing of anyone's words", async () => {
    const w = await world();
    const receipts: ReceiptTarget[] = [];
    const { lines, log } = recordingLog();
    // Pushed after commit: the expiry is already what another connection reads when the push is handed over.
    let readAtPush: Promise<unknown> | null = null;
    const seam = seamWith(
      receipts,
      (r) => {
        if (r.conversationId === w.g) readAtPush = db.query("select state from external_waiting where agent_id = $1 and seq = $2", [w.x, r.seq]).then((q) => q.rows[0]);
      },
      log,
    );
    const old = await leaveCall(w, w.mia, seam, "@阿外 OLD-CALL-TEXT 再问一句");
    const fresh = await leaveCall(w, w.ned, seam, "@阿外 我也问问");
    await age(w.x, old);
    const seamChecked = seam;
    const swept = await sweepWaiting(db, seamChecked);
    expect(swept.expired).toBeGreaterThanOrEqual(1);
    expect(receipts.filter((r) => r.conversationId === w.g)).toEqual([{ conversationId: w.g, readerId: w.mia.id, seq: old }]);
    expect(await readAtPush).toEqual({ state: "expired" });
    expect(receipts.some((r) => r.seq === fresh && r.conversationId === w.g)).toBe(false);
    expect(lines.join("\n")).not.toContain("OLD-CALL-TEXT");
    // The next sweep pushes nothing more for it.
    receipts.length = 0;
    await sweepWaiting(db, seamChecked);
    expect(receipts.filter((r) => r.conversationId === w.g)).toEqual([]);
    const page = (await api<{ messages: Array<{ seq: number; receipts?: unknown }> }>(app, w.mia, "GET", `/api/conversations/${w.g}/messages`)).json.messages;
    expect(page.find((m) => m.seq === old)?.receipts).toEqual([{ agentId: w.x, state: "expired", text: WAITING_COPY.expired("主人甲", "阿外") }]);
  });

  it("a push that throws is logged as a code and never stops the sweep", async () => {
    const w = await world();
    const { lines, log } = recordingLog();
    const seam = seamWith(
      [],
      () => {
        throw new Error("socket gone");
      },
      log,
    );
    const seq = await leaveCall(w, w.mia, seam, "@阿外 再问一句");
    await age(w.x, seq);
    await expect(sweepWaiting(db, seam)).resolves.toMatchObject({ expired: expect.any(Number) });
    expect(lines.some((l) => l.includes("external_receipt_push_failed"))).toBe(true);
    expect((await db.query("select state from external_waiting where agent_id = $1 and seq = $2", [w.x, seq])).rows).toEqual([{ state: "expired" }]);
  });

  // Written need (EI-9, for the owner of sync/hub.ts): as above — `pushCharged` drops a message whose only change is `receipts`. The wiring
  // (X2's wire.ts) passes `receipt: (r) => realtime.pushRefused(r.conversationId, r.readerId, r.seq)`, as this test does. Then remove `.fails`.
  it("end to end: the caller's socket gets their message with the expiry receipt; ned's does not", async () => {
    const w = await world();
    const seam = seamWith([], (r) => (app.realtime as Hub).pushRefused(r.conversationId, r.readerId, r.seq));
    const seq = await leaveCall(w, w.mia, seam, "@阿外 再问一句");
    await age(w.x, seq);
    const [mia, ned] = [await connect(app, w.mia), await connect(app, w.ned)];
    await sweepWaiting(db, seam);
    const got = await receiptPush(mia, seq, 0, PUSH_MS);
    expect(got?.message.receipts).toEqual([{ agentId: w.x, state: "expired", text: WAITING_COPY.expired("主人甲", "阿外") }]);
    expect(await receiptPush(ned, seq, 0, PUSH_MS)).toBeNull();
  });
});
