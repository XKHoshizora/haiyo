import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { SEARCH_MESSAGES } from "../src/agents/tools/index.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, PNG } from "./helpers/agents.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";
import { closeAllSockets, connect, type TestSocket } from "./helpers/ws.ts";

/**
 * Several attachments in one message, STEP-0 ACCEPTANCE (design 2026-12-01 §3, §10; T4): nothing that exists changes. Every message
 * shape a writer makes today — a text, a text with a mention, a legacy one-file message (a picture, a text file, a PDF, a CSV; with a
 * caption and without), a quote of a file and of a text, the notices a group's making writes, and an Agent's reply carrying a persona
 * proposal card — is written through today's routes, then read through every reader on the service:
 *   - the wire, for each reader: the single route, the history page, `/api/sync` (its messages and its conversation list's entries),
 *     and every live push frame;
 *   - both search routes (global and in a conversation);
 *   - what the model is given (`system`, `systemWithoutTools` and every part of `messages`, a picture's bytes by length and digest);
 *   - the Agent's search tool's result, as the next call carries it.
 * What these give is pinned as ONE snapshot (`__snapshots__/multiattach-step0-golden.test.ts.snap`), ids, times and dates made
 * placeholders in order of first appearance. The snapshot was written by this file on the integrated step-0 tree (T4). This file
 * imports only what existed before albums (and every helper it uses is unchanged since `7661ca19`), so it runs, unchanged, against
 * `7661ca19`'s service source — the code before albums — to compare: put that commit's `app/service/src` in place, run this file
 * alone, put HEAD's back. (T4 could not run that comparison: its checkout needed an approval the session did not have; see the T4
 * report.) Changed by hand since, twice: a search says how far it looked (`lookedTo`, 2026-12-24); an Agent's search gives what was said right before and after a result (`said_before`, `said_after`, 2026-12-24). The byte-level wire golden, `multiattach-wire-golden.test.ts`, is T0's and stays untouched.
 */
const model = {
  id: "eyes",
  label: "eyes",
  tier: "free",
  protocol: "anthropic",
  baseUrl: "https://api.example.test/v1",
  apiKeyEnv: "GOLDEN_TEST_KEY",
  model: "eyes-1",
  inputMicroPerToken: 1,
  outputMicroPerToken: 0,
  maxOutputTokens: 4096,
  contextTokens: 1_000_000,
  vision: true,
  pdf: true,
  reasoning: [],
};
const gateway = scriptedGateway();
const store = useProbeBlobs("af-golden-");
const { app } = useApp({ env: { GOLDEN_TEST_KEY: "not-a-real-key", SITE_MODELS: JSON.stringify([model]) }, models: gateway, blobs: store.blobs, agentWorker: false, tools: true });

afterEach(async () => {
  await closeAllSockets();
});

const PDF = Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n", "latin1");

let txn = 0;
async function upload(who: Actor, conv: string, filename: string, data: Buffer | string): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: `/api/conversations/${conv}/attachments`,
    headers: { cookie: who.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename, type: "application/octet-stream", data }]),
  });
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}
async function send(who: Actor, conv: string, body: Record<string, unknown>): Promise<number> {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { ...body, clientTxn: `gold${++txn}` });
  if (sent.status !== 201) throw new Error(`send: ${sent.status} ${JSON.stringify(sent.json)}`);
  return sent.json.message.seq as number;
}

/** Bytes as their length and digest; everything else as it is (deep). */
function plain(v: unknown): unknown {
  if (v instanceof Uint8Array) return `<bytes ${v.length} ${createHash("sha256").update(v).digest("hex").slice(0, 16)}>`;
  if (typeof v === "string" && v.length > 200 && /^[A-Za-z0-9+/=]+$/.test(v)) return `<base64 ${v.length} ${createHash("sha256").update(v).digest("hex").slice(0, 16)}>`;
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k]) => k !== "signal").map(([k, x]) => [k, plain(x)]));
  return v;
}
/**
 * The whole result as one JSON value with ids, timestamps, dates and clock times replaced, in order of first appearance; and what a reply
 * cost, which goes by the length of what its model read: 1月3日 is shorter than 12月28日.
 */
function normalised(v: unknown): unknown {
  const ids = new Map<string, string>();
  const text = JSON.stringify(plain(v))
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, (id) => {
      const k = id.toLowerCase();
      if (!ids.has(k)) ids.set(k, `<id${ids.size + 1}>`);
      return ids.get(k)!;
    })
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})/g, "<ts>")
    .replace(/\d{4}-\d{2}-\d{2}/g, "<date>")
    .replace(/\d{4}年\d{1,2}月\d{1,2}日/g, "<date>")
    .replace(/\d{1,2}月\d{1,2}日/g, "<date>")
    .replace(/(星期|周)[一二三四五六日天]/g, "<weekday>")
    .replace(/\b\d{1,2}:\d{2}(:\d{2})?\b/g, "<time>")
    .replace(/"points":"0\.\d+"/g, '"points":"<cost>"');
  return JSON.parse(text);
}

describe("step 0 changes nothing that exists", () => {
  it("every old shape, through every reader on the service, reads as before albums (one snapshot, compared on 7661ca19)", async () => {
    const owner = await signUp(app, "gold_o");
    const mia = await signUp(app, "gold_m");
    const agent = (await mustCreateAgent(app, owner, { handle: "gold_bot", name: "小金", model: { source: "site", id: "eyes" }, persona: "简短。", memory: false })) as {
      id: string;
      conversationId: string;
    };
    const own = agent.conversationId;
    const sockets = new Map<Actor, TestSocket>([
      [owner, await connect(app, owner)],
      [mia, await connect(app, mia)],
    ]);

    // The Agent's own conversation: a text, a captioned picture, a captionless text file, a captioned PDF, a text quoting the picture.
    const seqs: Record<string, number> = {};
    seqs.hello = await send(owner, own, { text: "早上好" });
    seqs.photo = await send(owner, own, { attachmentId: await upload(owner, own, "照片.png", PNG), text: "看看这张" });
    seqs.note = await send(owner, own, { attachmentId: await upload(owner, own, "笔记.txt", "第一行\n第二行") });
    seqs.pdf = await send(owner, own, { attachmentId: await upload(owner, own, "合同.pdf", PDF), text: "合同在这" });
    seqs.ask = await send(owner, own, { text: "这张是哪里？", replyToSeq: seqs.photo });
    // The reply, with a persona proposal (a card).
    gateway.reply("是海边。\n<af-persona>你是小金，说话简短。</af-persona>");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const firstCall = gateway.calls.at(-1)!;
    // A reply that searches: the tool's result as the next call carries it.
    const find = await send(owner, own, { text: "找一下笔记" });
    gateway.callTools([{ name: SEARCH_MESSAGES, input: { query: "笔记" } }]).reply("找到了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const toolCall = gateway.calls.at(-1)!;

    // A group: the notices its making writes, the Agent added (a notice), a text with a mention, a captioned CSV quoting it, a text
    // quoting the CSV.
    const g = await group(app, owner, "金色读书会", [mia, await signUp(app, "gold_n")]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    const gs: Record<string, number> = {};
    gs.hi = await send(mia, g, { text: "@gold_o 你好" });
    gs.csv = await send(mia, g, { attachmentId: await upload(mia, g, "表格.csv", "a,b\n1,2\n"), text: "表格", replyToSeq: gs.hi });
    gs.re = await send(owner, g, { text: "收到", replyToSeq: gs.csv });
    // Every push reached both.
    for (const [who, s] of sockets) {
      await s.waitFor((e) => e.type === "message" && e.message.conversationId === g && e.message.seq === gs.re);
      if (who === owner) await s.waitFor((e) => e.type === "message" && e.message.conversationId === own && e.message.seq > find &&e.message.senderId === agent.id);
    }

    const read = async (who: Actor, conv: string) => {
      const history = (await api(app, who, "GET", `/api/conversations/${conv}/messages?limit=50`)).json.messages as Array<{ seq: number }>;
      const single = [];
      for (const m of history) single.push((await api(app, who, "GET", `/api/conversations/${conv}/messages/${m.seq}`)).json.message);
      const pushed = sockets.get(who)!.events.filter((e) => e.type === "message" && e.message.conversationId === conv).map((e) => e.message);
      return { history, single, pushed };
    };
    // (A conversation's members come in id order, and ids are random: they are put in the order of who they are.)
    const who = [owner.id, mia.id, agent.id];
    const rank = (id: string) => (who.includes(id) ? who.indexOf(id) : who.length);
    const syncOf = async (reader: Actor, convs: string[]) => {
      const sync = (await api(app, reader, "GET", "/api/sync")).json;
      return {
        messages: (sync.messages as Array<{ conversationId: string }>).filter((m) => convs.includes(m.conversationId)),
        conversations: (sync.conversations as Array<{ id: string; members?: Array<{ id: string }> }>)
          .filter((c) => convs.includes(c.id))
          .map((c) => (Array.isArray(c.members) ? { ...c, members: [...c.members].sort((a, b) => rank(a.id) - rank(b.id)) } : c)),
      };
    };
    const search = async (who: Actor, q: string, conv?: string) =>
      (await api(app, who, "GET", conv ? `/api/conversations/${conv}/search?q=${encodeURIComponent(q)}` : `/api/search?q=${encodeURIComponent(q)}`)).json;

    const result = {
      ownerOwn: await read(owner, own),
      ownerGroup: await read(owner, g),
      miaGroup: await read(mia, g),
      ownerSync: await syncOf(owner, [own, g]),
      miaSync: await syncOf(mia, [g]),
      search: {
        ownerNote: await search(owner, "笔记"),
        ownerContract: await search(owner, "合同"),
        ownerTable: await search(owner, "表格"),
        miaTableHere: await search(mia, "表格", g),
        ownerPhotoHere: await search(owner, "照片", own),
        ownerTextHere: await search(owner, "早上", own),
      },
      model: {
        first: { system: firstCall.system, systemWithoutTools: firstCall.systemWithoutTools, messages: firstCall.messages, tools: firstCall.tools?.map((t) => t.name) },
        tool: { messages: toolCall.messages, steps: toolCall.steps },
      },
    };
    // Every reader returns each message alike on every path (the history page, the single route, the push of it).
    for (const r of [result.ownerOwn, result.ownerGroup, result.miaGroup]) {
      for (const m of r.history) expect(r.single.find((s: { seq: number }) => s.seq === m.seq)).toEqual(m);
    }
    expect(normalised(result)).toMatchSnapshot();
  }, 120_000);
});
