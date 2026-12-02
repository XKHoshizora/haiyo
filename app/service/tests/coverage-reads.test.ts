import { afterEach, describe, expect, it } from "vitest";
import { READ_FILE, READ_ON } from "../src/agents/tools/file.ts";
import { TOOL_MATERIAL } from "../src/agents/runtime/prompt.ts";
import { weight } from "../src/metering/tokens.ts";
import { ContextPlan, coversWhole, withReads, type FileReads } from "../src/agents/runtime/context.ts";
import { storedFilesProblem, type AttachmentCoverage } from "../src/messages/model.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { latestRunId, mustCreateAgent } from "./helpers/agents.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";

/**
 * T4 part 4, item A (rereview finding 3): what the sender's coverage line says of a file `read_file` reached is computed from the
 * characters model calls that were ANSWERED actually received — the union of the non-empty ranges of its pages (after any cut, never
 * from a round that was dropped) — never inferred from a page having been asked for or having reached the end. "read" (`shown`) only
 * when that union covers the whole text; any other delivery "partly read" (`truncated`); a page that delivered nothing, nothing.
 * The pages are small here (`TOOLS.resultMaxWeight` 80): a page with `next` holds a few dozen characters, the last page more, and a
 * file whose name is long enough gets a page with none.
 */

const model = {
  id: "eyes",
  label: "eyes",
  tier: "free",
  protocol: "anthropic",
  baseUrl: "https://api.example.test/v1",
  apiKeyEnv: "READS_TEST_KEY",
  model: "eyes-1",
  inputMicroPerToken: 1,
  outputMicroPerToken: 0,
  maxOutputTokens: 4096,
  contextTokens: 1_000_000,
  vision: true,
  pdf: true,
  reasoning: [],
};
const ENV = { READS_TEST_KEY: "not-a-real-key", SITE_MODELS: JSON.stringify([model]), TOOLS: JSON.stringify({ resultMaxWeight: 80 }) };
const gateway = scriptedGateway();
const store = useProbeBlobs("af-reads-");
const { app, db } = useApp({ env: ENV, models: gateway, blobs: store.blobs, agentWorker: false, tools: true });

afterEach(() => {
  expect(gateway.pending()).toBe(0);
});

let txn = 0;
async function owned(name: string) {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { handle: `${name}_bot`, model: { source: "site", id: "eyes" }, persona: "简短。", memory: false });
  return { owner, conv: agent.conversationId as string };
}
async function upload(who: Actor, conv: string, filename: string, data: string): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: `/api/conversations/${conv}/attachments`,
    headers: { cookie: who.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename, type: "application/octet-stream", data: Buffer.from(data) }]),
  });
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}
/**
 * An album of two texts that use up the call's file characters and `third`, which is then left out (`text_budget`): the record has a
 * file not shown, so this run's reads are kept (coverage-record.test.ts `sendAlbum`, as T0's shape stores an album).
 */
async function albumWith(who: Actor, conv: string, third: [string, string]) {
  const files: Array<[string, string]> = [["a.txt", "a".repeat(100_000)], ["b.txt", "b".repeat(100_000)], third];
  const ids: string[] = [];
  for (const [name, data] of files) ids.push(await upload(who, conv, name, data));
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { attachmentId: ids[0], text: "汇总", clientTxn: `rd${++txn}` });
  expect(sent.status).toBe(201);
  const seq = sent.json.message.seq as number;
  const rows = await db.query<{ id: string; name: string; size: number; inline: boolean; mime: string }>("select id::text as id, name, size::int as size, inline, mime from attachments where id = any($1::uuid[])", [ids]);
  const body = { text: "汇总", attachments: ids.map((id) => rows.rows.find((r) => r.id === id)!) };
  expect(storedFilesProblem(body)).toBe(null);
  await db.query("update messages set body = $3::jsonb where conversation_id = $1 and seq = $2", [conv, seq, JSON.stringify(body)]);
  await db.query("update attachments set message_id = (select id from messages where conversation_id = $1 and seq = $2) where id = any($3::uuid[])", [conv, seq, ids]);
  return ids;
}
const thirdItem = async (conv: string) => {
  const c = (await db.query<{ c: Array<{ items: unknown[] }> }>("select attachment_coverage as c from agent_runs where id = $1", [await latestRunId(db, conv)])).rows[0]!.c;
  return c[0]!.items[2];
};
const read = (from?: number) => ({ name: READ_FILE, input: { file: "f3", ...(from === undefined ? {} : { from }) } });
/** The pages read_file answered in this run, as the last request carried them: `[from, next, characters of text]`. */
function pagesSent(before: number): Array<[number, number | null, number]> {
  const steps = gateway.calls[gateway.calls.length - 1]!.steps ?? gateway.calls[gateway.calls.length - 2]!.steps ?? [];
  expect(gateway.calls.length).toBeGreaterThan(before);
  return steps.flatMap((s) => s.results.map((r) => r.output as { from: number; next: number | null; text: string })).map((p) => [p.from, p.next, Array.from(p.text).length]);
}
const TEXT = "x".repeat(60);

describe("a file's coverage is the union of the characters answered calls received (T4 part 4, item A)", () => {
  it("a page that delivered zero characters adds nothing: the file stays as admitted, not 'partly read'", async () => {
    const { owner, conv } = await owned("rdempty");
    // A name that takes the page's room: the page from 0 fits with none of the text, and not with one character of it.
    const pageWeight = (name: string, text: string) => weight(JSON.stringify({ about: TOOL_MATERIAL, name, from: 0, next: 0, note: READ_ON, text }));
    let name = "c.txt";
    while (pageWeight(`n${name}`, "") <= 80) name = `n${name}`;
    expect(pageWeight(name, "")).toBeLessThanOrEqual(80);
    expect(pageWeight(name, "x")).toBeGreaterThan(80);
    const ids = await albumWith(owner, conv, [name, TEXT]);
    const before = gateway.calls.length;
    gateway.callTools([read()]).reply("好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(pagesSent(before)).toEqual([[0, 0, 0]]);
    expect(await thirdItem(conv)).toEqual({ i: 3, id: ids[2], state: "omitted", reason: "text_budget" });
  });

  it("reading only the last page (it reaches the end) is 'partly read', never 'read'", async () => {
    const { owner, conv } = await owned("rdlast");
    const ids = await albumWith(owner, conv, ["c.txt", TEXT]);
    const before = gateway.calls.length;
    gateway.callTools([read(59)]).reply("好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(pagesSent(before)).toEqual([[59, null, 1]]);
    expect(await thirdItem(conv)).toEqual({ i: 3, id: ids[2], state: "truncated", reason: "text_budget" });
  });

  it("pages read out of order that together cover everything: 'read'", async () => {
    const { owner, conv } = await owned("rdorder");
    const ids = await albumWith(owner, conv, ["c.txt", TEXT]);
    const before = gateway.calls.length;
    gateway.callTools([read(30)]).callTools([read(0)]).reply("好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const pages = pagesSent(before);
    // The second half to the end first, then the start: a page that stops before the end, past where the first began.
    expect(pages[0]).toEqual([30, null, 30]);
    expect(pages[1]![0]).toBe(0);
    expect(pages[1]![1]).not.toBe(null);
    expect(pages[1]![2]).toBeGreaterThanOrEqual(30);
    expect(pages[1]![2]).toBeLessThan(60);
    expect(await thirdItem(conv)).toEqual({ i: 3, id: ids[2], state: "shown" });
  });

  it("a round that was dropped (422) adds nothing: only the page an answered call carried counts — 'partly read'", async () => {
    const { owner, conv } = await owned("rddrop");
    const ids = await albumWith(owner, conv, ["c.txt", TEXT]);
    // Round 2 carries the first page and is answered (it reads the rest); round 3, carrying the rest, is refused; the plain call answers.
    gateway.callTools([read(0)]).callTools([read(30)]).fail("provider_unavailable", { status: 422 }).reply("好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await thirdItem(conv)).toEqual({ i: 3, id: ids[2], state: "truncated", reason: "text_budget" });
  });
});

describe("withReads: the union of the ranges delivered", () => {
  const record: AttachmentCoverage = [
    {
      seq: 1,
      senderId: "u",
      n: 2,
      items: [
        { i: 1, id: "x", state: "omitted", reason: "budget" },
        { i: 2, id: "y", state: "truncated" },
      ],
    },
  ];
  const reads = (entries: Array<[string, FileReads]>) => new Map(entries);

  it("covers the whole only with no gap from 0 to the known end", () => {
    expect(coversWhole([[30, 60], [0, 30]], 60)).toBe(true);
    expect(coversWhole([[0, 29], [30, 60]], 60)).toBe(false);
    expect(coversWhole([[59, 60]], 60)).toBe(false);
    expect(coversWhole([[0, 60]], null)).toBe(false);
  });

  it("a read covering all is shown; part of it truncated; a file never read as admitted; the context's own prefix of a cut text counts", () => {
    expect(withReads(record, reads([["x", { ranges: [[10, 20], [0, 10]], total: 20 }]]))[0]!.items).toEqual([{ i: 1, id: "x", state: "shown" }, record[0]!.items[1]]);
    expect(withReads(record, reads([["x", { ranges: [[19, 20]], total: 20 }]]))[0]!.items[0]).toEqual({ i: 1, id: "x", state: "truncated", reason: "budget" });
    expect(withReads(record, reads([["x", { ranges: [], total: null }]]))[0]!.items[0]).toEqual(record[0]!.items[0]);
    // The call showed y's first 40 characters (a text it cut); read_file the rest: read whole. Without the prefix: still partly read.
    const rest = reads([["y", { ranges: [[40, 90]], total: 90 }]]);
    expect(withReads(record, rest, new Map([["y", 40]]))[0]!.items[1]).toEqual({ i: 2, id: "y", state: "shown" });
    expect(withReads(record, rest)[0]!.items[1]).toEqual({ i: 2, id: "y", state: "truncated" });
  });

  it("a plan says how many characters it showed of each text it cut, and of no other", () => {
    const plan = new ContextPlan(
      [{ role: "user", text: "", attachments: [{ id: "t", name: "t.txt", image: false }, { id: "w", name: "w.txt", image: false }], source: { seq: 1, senderId: "u" } }],
      100_000,
    );
    expect(plan.offer(0, { type: "text", text: "甲乙…", chars: 2, cut: true }, 0)).toBe(true);
    expect(plan.offer(0, { type: "text", text: "丙", chars: 1 }, 1)).toBe(true);
    expect([...plan.shownChars()]).toEqual([["t", 2]]);
  });
});
