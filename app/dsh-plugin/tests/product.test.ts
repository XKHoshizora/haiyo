// The run loop (src/product.ts) against a stand-in model (the main-thread bridge's shape) and the site's run endpoint on 127.0.0.1.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { EMPTY_REMINDER, type RunInput } from "../../connector/src/products/product.ts";
import { composeMessage } from "../../connector/src/products/message.ts";
import { DshProduct, MAX_ROUNDS, type ModelCall } from "../src/product.ts";
import type { Route } from "../src/protocol.ts";
import { calls, envelope, hangs, runEndpoint, runInput, says, scriptedModel, TOKEN } from "./helpers.ts";

const ROUTE: Route = { provider: "deepseek-account", model: "deepseek-v4" };

describe("a run of DeepSeek Harness", () => {
  let site: Awaited<ReturnType<typeof runEndpoint>>;
  before(async () => {
    site = await runEndpoint();
  });
  after(() => site.close());

  const product = (model: ModelCall, over: { replyMs?: number; route?: Route | null } = {}) =>
    new DshProduct({ site: site.origin, model, route: async () => (over.route === undefined ? ROUTE : over.route), ...(over.replyMs === undefined ? {} : { replyMs: over.replyMs }) });
  const run = (over: Partial<RunInput> = {}, mcp = {}) => runInput(site.origin, over, mcp);

  test("a plain answer: our system text, the conversation as one message, exactly the offered tools — the answer is the model's text", async () => {
    const m = scriptedModel([says("你好，我很好。")]);
    site.calls.length = 0;
    const end = await product(m.model).start(run()).done;
    assert.deepEqual(end, { ok: true, text: "你好，我很好。", truncated: false, seen: "subscription" });
    assert.equal(m.requests.length, 1);
    const r = m.requests[0]!;
    assert.equal(r.provider, ROUTE.provider);
    assert.equal(r.model, ROUTE.model);
    assert.equal(r.system, "SYSTEM-TEXT persona and notes");
    assert.deepEqual(r.messages, [{ role: "user", content: [{ type: "text", text: composeMessage(envelope()) }] }]);
    // The site lists three; the offer names two: those two only, the site's schemas.
    assert.deepEqual(r.tools.map((t) => t.name), ["read_more", "read_attachment"]);
    assert.deepEqual(r.tools[1]!.parameters, { type: "object", properties: { ref: { type: "string" } }, required: ["ref"] });
    assert.deepEqual(site.calls.map((c) => [c.method, c.auth]), [["tools/list", `Bearer ${TOKEN}`]]);
  });

  test("one tool round: the call goes to the site with the run's token, its text is fed back, the model's next answer is the answer", async () => {
    const m = scriptedModel([calls("read_more", { before: 3 }), says("前面说的是计划。")]);
    site.calls.length = 0;
    const end = await product(m.model).start(run()).done;
    assert.deepEqual(end, { ok: true, text: "前面说的是计划。", truncated: false, seen: "subscription" });
    assert.deepEqual(site.calls.map((c) => c.method), ["tools/list", "tools/call"]);
    assert.deepEqual(site.calls[1]!.params, { name: "read_more", arguments: { before: 3 } });
    assert.equal(site.calls[1]!.auth, `Bearer ${TOKEN}`);
    const second = m.requests[1]!.messages as Array<Record<string, any>>;
    assert.equal(second.length, 3);
    // The assistant turn as the model made it (its replay state kept), then the tool's answer for that call.
    assert.equal(second[1]!.role, "assistant");
    assert.deepEqual(second[1]!.source, { kind: "model", provider: ROUTE.provider, model: ROUTE.model, replayState: { response: { id: "resp-1" }, blocks: [{}, { sig: "x" }] } });
    assert.deepEqual(second[2]!.content, [{ type: "text", text: "EARLIER-PART for read_more" }]);
    assert.equal(second[2]!.toolCallId, "call-1");
    assert.deepEqual(second[2]!.source, { kind: "tool", callId: "call-1" });
    assert.equal(second[2]!.isError, false);
  });

  test("a part of a tool's answer that is not text reaches the model as a short name in brackets, never its bytes", async () => {
    const own = await runEndpoint((c) =>
      c.method === "tools/list"
        ? { body: { jsonrpc: "2.0", id: 1, result: { tools: [{ name: "read_attachment", description: "", inputSchema: { type: "object" } }] } } }
        : { body: { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "{\"name\":\"a.png\"}" }, { type: "image", mimeType: "image/png", data: "QUJDREVGRw==" }] } } },
    );
    try {
      const m = scriptedModel([calls("read_attachment", { ref: "i0" }), says("看到了")]);
      const p = new DshProduct({ site: own.origin, model: m.model, route: async () => ROUTE });
      await p.start(runInput(own.origin, {}, { tools: ["read_attachment"] })).done;
      const fed = (m.requests[1]!.messages as Array<Record<string, any>>)[2]!.content[0].text as string;
      assert.equal(fed, "{\"name\":\"a.png\"}\n〔图片〕");
      assert.ok(!fed.includes("QUJD"));
    } finally {
      await own.close();
    }
  });

  test("a call of a tool the offer did not name, or with arguments that are no JSON object, is refused here — never sent to the site", async () => {
    const m = scriptedModel([calls("ask_agent", {}, "c1"), { finish: "tool-calls", blocks: [{ type: "tool-call", id: "c2", name: "read_more", arguments: "{not json" }] }, says("好")]);
    site.calls.length = 0;
    const end = await product(m.model).start(run()).done;
    assert.equal(end.ok, true);
    assert.deepEqual(site.calls.map((c) => c.method), ["tools/list"]);
    const third = m.requests[2]!.messages as Array<Record<string, any>>;
    assert.equal(third[2]!.isError, true);
    assert.equal(third[4]!.isError, true);
  });

  test("tools on another origin than the paired site: offer_incomplete — nothing asked of the model, nothing sent anywhere", async () => {
    const m = scriptedModel([says("x")]);
    site.calls.length = 0;
    const end = await product(m.model).start(run({}, { url: "https://evil.example/api/mcp/run" })).done;
    assert.deepEqual(end, { ok: false, code: "offer_incomplete" });
    assert.equal(m.requests.length, 0);
    assert.equal(site.calls.length, 0);
  });

  test("no envelope, no tools, or no history: offer_incomplete", async () => {
    const m = scriptedModel([says("x")]);
    for (const r of [run({ envelope: null }), run({ mcp: null }), run({ envelope: envelope({ history: null }) })]) {
      assert.deepEqual(await product(m.model).start(r).done, { ok: false, code: "offer_incomplete" });
    }
    assert.equal(m.requests.length, 0);
  });

  test("no route picked here and none in the app: product_missing", async () => {
    const m = scriptedModel([says("x")]);
    assert.deepEqual(await product(m.model, { route: null }).start(run()).done, { ok: false, code: "product_missing" });
    assert.equal(m.requests.length, 0);
  });

  test(`${MAX_ROUNDS} rounds of tool calls and still no answer: max_turns — no seventh model call`, async () => {
    const m = scriptedModel([calls("read_more", {})]);
    const end = await product(m.model).start(run()).done;
    assert.deepEqual(end, { ok: false, code: "max_turns" });
    assert.equal(m.requests.length, MAX_ROUNDS);
  });

  test("past the run's one reply time: timeout, the model call aborted", async () => {
    const m = scriptedModel([hangs]);
    const started = Date.now();
    const end = await product(m.model, { replyMs: 150 }).start(run()).done;
    assert.deepEqual(end, { ok: false, code: "timeout" });
    assert.ok(Date.now() - started < 2_000);
    assert.equal(m.signals[0]!.aborted, true);
  });

  test("the site's cancel (kill): cancelled, the model call aborted at once", async () => {
    const m = scriptedModel([hangs]);
    const handle = product(m.model).start(run());
    while (m.signals.length === 0) await new Promise((r) => setTimeout(r, 5));
    handle.kill("cancel");
    handle.kill("cancel");
    assert.deepEqual(await handle.done, { ok: false, code: "cancelled" });
    assert.equal(m.signals[0]!.aborted, true);
  });

  test("the run's token refused by the site (401): cancelled — the run is not this computer's any more", async () => {
    const stale = await runEndpoint((c) =>
      c.method === "tools/list"
        ? { body: { jsonrpc: "2.0", id: 1, result: { tools: [{ name: "read_more", description: "", inputSchema: {} }] } } }
        : { status: 401, body: { jsonrpc: "2.0", id: 1, error: { code: -32001, message: "stale" } } },
    );
    try {
      const m = scriptedModel([calls("read_more", {}), says("x")]);
      const p = new DshProduct({ site: stale.origin, model: m.model, route: async () => ROUTE });
      assert.deepEqual(await p.start(runInput(stale.origin, {}, { tools: ["read_more"] })).done, { ok: false, code: "cancelled" });
      assert.equal(m.requests.length, 1);
    } finally {
      await stale.close();
    }
  });

  test("an empty answer: the same call once more with the connector's reminder; empty again — empty_answer", async () => {
    const m = scriptedModel([says("  \n ")]);
    const end = await product(m.model).start(run()).done;
    assert.deepEqual(end, { ok: false, code: "empty_answer" });
    assert.equal(m.requests.length, 2);
    const text = (r: number) => ((m.requests[r]!.messages[0] as Record<string, any>).content[0].text as string);
    assert.ok(!text(0).includes(EMPTY_REMINDER));
    assert.ok(text(1).startsWith(text(0)));
    assert.ok(text(1).trimEnd().endsWith(EMPTY_REMINDER));
  });

  test("an empty answer and then a real one: the real one", async () => {
    const m = scriptedModel([says(""), says("这次有了")]);
    assert.deepEqual(await product(m.model).start(run()).done, { ok: true, text: "这次有了", truncated: false, seen: "subscription" });
  });

  test("an answer over 8 000 characters is cut there and said (truncated) — characters counted as code points", async () => {
    const long = "好😀".repeat(5_000);
    const m = scriptedModel([says(long)]);
    const end = await product(m.model).start(run()).done;
    assert.ok(end.ok);
    if (!end.ok) return;
    assert.equal(end.truncated, true);
    assert.equal(Array.from(end.text).length, 8_000);
    assert.equal(end.text, Array.from(long).slice(0, 8_000).join(""));
  });

  test("cut off at the model's output cap (max-tokens) with text: that text is the answer; its tool calls are never run", async () => {
    const m = scriptedModel([{ finish: "max-tokens", blocks: [{ type: "text", text: "说到一半" }, { type: "tool-call", id: "t", name: "read_more", arguments: "{" }] }]);
    site.calls.length = 0;
    assert.deepEqual(await product(m.model).start(run()).done, { ok: true, text: "说到一半", truncated: false, seen: "subscription" });
    assert.deepEqual(site.calls.map((c) => c.method), ["tools/list"]);
  });

  test("the model's own failure (an error finish), or a bridge that throws: product_error", async () => {
    const failed = scriptedModel([{ finish: "error", failure: { code: "RATE_LIMIT" }, blocks: [] }]);
    assert.deepEqual(await product(failed.model).start(run()).done, { ok: false, code: "product_error" });
    const thrown = scriptedModel([async () => Promise.reject(new Error("bridge gone"))]);
    assert.deepEqual(await product(thrown.model).start(run()).done, { ok: false, code: "product_error" });
  });

  test("the site's tool list unreadable: the answer is made from the conversation alone (no tools offered)", async () => {
    const down = await runEndpoint(() => ({ status: 503, body: {} }));
    try {
      const m = scriptedModel([says("照样回答")]);
      const p = new DshProduct({ site: down.origin, model: m.model, route: async () => ROUTE });
      assert.equal((await p.start(runInput(down.origin)).done).ok, true);
      assert.deepEqual(m.requests[0]!.tools, []);
    } finally {
      await down.close();
    }
  });

  test("only the owner's own set-up pays: subscription and owner runs, never a key run", async () => {
    const p = product(scriptedModel([says("x")]).model);
    assert.equal(p.canLaunch("key"), false);
    assert.equal(p.canLaunch("subscription"), true);
    assert.equal(p.canLaunch("owner"), true);
    assert.deepEqual(await p.start(run({ billing: "key" })).done, { ok: false, code: "key_missing" });
  });

  test("start never throws and done never rejects, whatever it is handed", async () => {
    const m = scriptedModel([says("x")]);
    const p = product(m.model);
    const garbage: unknown[] = [
      null,
      undefined,
      5,
      "run",
      {},
      { envelope: 5, mcp: "x" },
      { envelope: { system: 1 }, mcp: { url: 1 } },
      { envelope: { system: "s", history: [{ parts: 5 }], asked: [] }, mcp: { url: `${site.origin}/x`, token: "t", tools: [] } },
      { envelope: { system: "s", history: [], asked: [null] }, mcp: { url: `${site.origin}/x`, token: "t", tools: [7] } },
      { envelope: envelope(), mcp: { url: "not a url", token: "t", tools: [] } },
    ];
    for (const g of garbage) {
      const handle = p.start(g as RunInput);
      const end = await handle.done;
      assert.equal(end.ok, false, JSON.stringify(g));
      handle.kill("stop");
    }
    const broken = new DshProduct({ site: "::not a site::", model: m.model, route: () => Promise.reject(new Error("no")) });
    assert.deepEqual(await broken.start(run()).done, { ok: false, code: "offer_incomplete" });
    const throwing = new DshProduct({ site: site.origin, model: m.model, route: () => { throw new Error("sync"); } });
    assert.deepEqual(await throwing.start(run()).done, { ok: false, code: "product_missing" });
  });
});
