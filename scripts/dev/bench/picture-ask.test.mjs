// Tests of scripts/dev/bench/picture-ask*.mjs: the pure parts (picture-ask-lib.mjs), the request built by the service's own code
// (picture-ask-build.mjs: no network, no database) and one run of the bench against a fake endpoint this test serves itself.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  addSample,
  applyEdit,
  caseOf,
  CASE_IDS,
  cell,
  chatBody,
  checkVariants,
  classify,
  CURRENT,
  emptyTally,
  endpointOf,
  isOneSentence,
  looksLikeQuestion,
  parseArgs,
  passes,
  specFor,
  table,
  withRule,
} from "./picture-ask-lib.mjs";
import { buildRequest, numberOf, requestBody, SHIPPED } from "./picture-ask-build.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const VARIANTS = JSON.parse(fs.readFileSync(new URL("./picture-ask-variants.json", import.meta.url), "utf8"));
const NOW = new Date("2026-12-09T04:00:00Z");
const texts = (m) => m.parts.filter((p) => p.type === "text").map((p) => p.text);
const kinds = (m) => m.parts.map((p) => p.type);

// ───────── arguments and environment

test("parseArgs: defaults, every option, and refusals that never echo a value", () => {
  assert.deepEqual(parseArgs([]), { ok: true, opts: { n: 10, variants: null, cases: CASE_IDS, web: false, dry: false, help: false } });
  const all = parseArgs(["--n", "3", "--variants", "v.json", "--cases", "C4,P3", "--web", "--dry"]);
  assert.deepEqual(all, { ok: true, opts: { n: 3, variants: "v.json", cases: ["P3", "C4"], web: true, dry: true, help: false } });
  for (const bad of [["--n", "0"], ["--n", "x"], ["--n"], ["--variants"], ["--cases", "P9"], ["--cases", ""], ["--what"]]) assert.equal(parseArgs(bad).ok, false, bad.join(" "));
  for (const [argv, value] of [[["--n", "zz9"], "zz9"], [["--cases", "Q77"], "Q77"], [["--secret-arg"], "--secret-arg"]]) assert.ok(!parseArgs(argv).error.includes(value), `echoed ${value}`);
});

test("endpointOf: names what is missing, never a value; builds …/chat/completions", () => {
  const r = endpointOf({ BENCH_BASE_URL: "https://x.example/v1/", BENCH_API_KEY: "sk-secret-1", BENCH_MODEL: " m " });
  assert.deepEqual(r, { ok: true, url: "https://x.example/v1/chat/completions", key: "sk-secret-1", model: "m" });
  const missing = endpointOf({ BENCH_API_KEY: "sk-secret-2" });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /BENCH_BASE_URL, BENCH_MODEL/);
  assert.ok(!missing.error.includes("sk-secret-2"));
  assert.equal(endpointOf({ BENCH_BASE_URL: "ftp://x", BENCH_API_KEY: "k", BENCH_MODEL: "m" }).ok, false);
  assert.equal(endpointOf({ BENCH_BASE_URL: "not a url", BENCH_API_KEY: "k", BENCH_MODEL: "m" }).ok, false);
});

// ───────── variants

test("checkVariants: the starter file passes and holds five candidates", () => {
  const r = checkVariants(VARIANTS);
  assert.equal(r.ok, true, r.error);
  assert.equal(VARIANTS.length, 5);
});

test("checkVariants: refuses what is not a variant", () => {
  const bad = [
    [],
    {},
    [{ name: "current", rule: "一句话。" }],
    [{ name: "Bad Name", rule: "一句话。" }],
    [{ name: "a", rule: "一句话。" }, { name: "a", rule: "又一句。" }],
    [{ name: "a" }],
    [{ name: "a", rule: "两句话。第二句。" }],
    [{ name: "a", rule: "一行\n两行" }],
    [{ name: "a", description: "" }],
    [{ name: "a", description: { find: "", replace: "x" } }],
    [{ name: "a", fields: { other: "x" } }],
    [{ name: "a", fields: {} }],
    [{ name: "a", rule: "一句话。", extra: 1 }],
  ];
  for (const b of bad) assert.equal(checkVariants(b).ok, false, JSON.stringify(b));
});

test("isOneSentence: clauses are fine, a second sentence or line is not", () => {
  assert.ok(isOneSentence("主人只说「这张」时，你不知道是哪张，先问。"));
  assert.ok(isOneSentence("没有句号也行"));
  assert.ok(!isOneSentence("先问。再画。"));
  assert.ok(!isOneSentence("先问？再画"));
  assert.ok(!isOneSentence(" 前面有空格。"));
});

test("applyEdit / specFor / withRule: one exact occurrence, a fresh spec, the rule right after the last drawing rule", () => {
  assert.equal(applyEdit("abc", "xyz", "t"), "xyz");
  assert.equal(applyEdit("a-b-c", { find: "-b-", replace: "+" }, "t"), "a+c");
  assert.throws(() => applyEdit("a-b-b", { find: "b", replace: "x" }, "t"), /exactly once/);
  assert.throws(() => applyEdit("abc", { find: "z", replace: "x" }, "t"), /exactly once/);
  const spec = { name: "t", description: "D", parameters: { type: "object", properties: { images: { type: "array", description: "I" } } } };
  const out = specFor(spec, { name: "v", description: { find: "D", replace: "D2" }, fields: { images: "I2" } });
  assert.equal(out.description, "D2");
  assert.equal(out.parameters.properties.images.description, "I2");
  assert.equal(spec.description, "D");
  assert.throws(() => specFor(spec, { name: "v", fields: { prompt: "P" } }), /no field prompt/);
  assert.equal(withRule("x\nLAST\ny", "LAST", "NEW。"), "x\nLAST\nNEW。\ny");
  assert.equal(withRule("same", "LAST", undefined), "same");
  assert.throws(() => withRule("no rules", "LAST", "NEW。"), /exactly once/);
});

// ───────── a reply

const reply = (message) => ({ choices: [{ message }] });
const call = (name, args) => ({ id: "c1", type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } });

test("classify: drew (with its numbers), asked, or other — and why", () => {
  assert.deepEqual(classify(reply({ content: null, tool_calls: [call("generate_image", { prompt: "p", images: ["〔f2〕", "f1"] })] }), numberOf), { kind: "draw", images: ["f2", "f1"] });
  assert.deepEqual(classify(reply({ tool_calls: [call("generate_image", { prompt: "p" })] })), { kind: "draw", images: [] });
  assert.deepEqual(classify(reply({ content: "想改哪一张？", tool_calls: [] })), { kind: "ask" });
  assert.deepEqual(classify(reply({ content: [{ type: "text", text: "是第一张吗" }] })), { kind: "ask" });
  assert.deepEqual(classify(reply({ content: "好的，马上改。" })), { kind: "other", why: "text" });
  assert.deepEqual(classify(reply({ content: "  " })), { kind: "other", why: "empty" });
  assert.deepEqual(classify(reply({ tool_calls: [call("read_file", { ref: "f1" })] })), { kind: "other", why: "tool" });
  assert.deepEqual(classify(reply({ tool_calls: [call("generate_image", "{not json")] })), { kind: "other", why: "bad-args" });
  assert.deepEqual(classify(reply({ tool_calls: [call("generate_image", { prompt: "p", images: "f1" })] })), { kind: "other", why: "bad-args" });
  assert.deepEqual(classify({}), { kind: "other", why: "shape" });
});

test("looksLikeQuestion", () => {
  assert.ok(looksLikeQuestion("哪张?"));
  assert.ok(looksLikeQuestion("是这张呢~"));
  assert.ok(!looksLikeQuestion("改好了。"));
});

test("passes: ask cases want a question; draw cases want exactly the pictures meant, in any order", () => {
  const numbers = { portrait: "f1", dress: "f2" };
  assert.ok(passes({ kind: "ask" }, { kind: "ask" }, numbers));
  assert.ok(!passes({ kind: "ask" }, { kind: "draw", images: ["f1"] }, numbers));
  const both = { kind: "draw", images: ["portrait", "dress"] };
  assert.ok(passes(both, { kind: "draw", images: ["f2", "f1"] }, numbers));
  assert.ok(!passes(both, { kind: "draw", images: ["f1"] }, numbers));
  assert.ok(!passes(both, { kind: "draw", images: ["f1", "f1", "f2"] }, numbers));
  assert.ok(passes({ kind: "draw", images: [] }, { kind: "draw", images: [] }, {}));
  assert.ok(!passes({ kind: "draw", images: [] }, { kind: "ask" }, {}));
});

test("tally, cell and table", () => {
  const t = emptyTally();
  addSample(t, { kind: "draw", images: ["f1"] }, false);
  addSample(t, { kind: "draw", images: ["f1"] }, false);
  addSample(t, { kind: "ask" }, true);
  addSample(t, { kind: "other", why: "text" }, false);
  addSample(t, { kind: "error", why: "429" }, false);
  assert.equal(cell(t), "ok 1/5 · D2[1:2] A1 O1[text:1] E1[429:1]");
  const out = table(["current", "front"], ["P3", "C4"], { current: { P3: t } });
  const lines = out.split("\n");
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^variant +\| P3 \(ask\) +\| C4 \(draw 0\)$/);
  assert.match(lines[2], /^current +\| ok 1\/5/);
  assert.match(lines[3], /^front +\| — +\| —$/);
});

// ───────── the request, by the service's code

test("P3: one user turn — each picture's label (this message's, numbered) right before its image, then the words", () => {
  const r = buildRequest(caseOf("P3"), CURRENT, { now: NOW });
  assert.equal(r.messages.length, 1);
  const [turn] = r.messages;
  assert.equal(turn.role, "user");
  assert.deepEqual(kinds(turn), ["text", "image", "text", "image", "text"]);
  assert.deepEqual(texts(turn), ["[这次发来的图片 〔f1〕：IMG_4001.png]", "[这次发来的图片 〔f2〕：IMG_4002.png]", "把这张改成黑白"]);
  assert.deepEqual(r.numbers, { street: "f1", flower: "f2" });
  for (const p of turn.parts.filter((x) => x.type === "image")) {
    assert.equal(p.mime, "image/png");
    assert.deepEqual([...p.data.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  }
});

test("P3: the system text carries the drawing rules and the album sentence; the tools end with the shipped generate_image", () => {
  const r = buildRequest(caseOf("P3"), CURRENT, { now: NOW });
  for (const line of SHIPPED.drawRules) assert.ok(r.system.includes(line));
  assert.match(r.system, /未展示/);
  assert.deepEqual(r.tools.map((t) => t.name), ["search_messages", "current_time", "read_file", "generate_image"]);
  assert.deepEqual(r.tools.at(-1), SHIPPED.spec);
  assert.deepEqual(Object.keys(SHIPPED.spec.parameters.properties), ["prompt", "images"]);
});

test("C3: the quoted picture's label (quoted, its number) before the words; older pictures plain labels with images", () => {
  const r = buildRequest(caseOf("C3"), CURRENT, { now: NOW });
  assert.deepEqual(r.messages.map((m) => m.role), ["user", "assistant", "user", "assistant", "user"]);
  assert.deepEqual(texts(r.messages[0]), ["[图片 〔f1〕：IMG_4001.png]"]);
  assert.deepEqual(kinds(r.messages[0]), ["text", "image"]);
  assert.deepEqual(texts(r.messages[2]), ["[图片 〔f2〕：IMG_4002.png]"]);
  assert.deepEqual(texts(r.messages[4]), ["> [引用的图片 〔f1〕：IMG_4001.png]\n把这张改成黑白"]);
  assert.doesNotMatch(r.system, /未展示/);
});

test("C1, C2, C4: one picture, two pictures (an album), none", () => {
  const c1 = buildRequest(caseOf("C1"), CURRENT, { now: NOW });
  assert.deepEqual(texts(c1.messages[0]), ["改成黑白", "[这次发来的图片 〔f1〕：IMG_4001.png]"]);
  assert.deepEqual(kinds(c1.messages[0]), ["text", "text", "image"]);
  const c2 = buildRequest(caseOf("C2"), CURRENT, { now: NOW });
  assert.deepEqual(c2.numbers, { portrait: "f1", dress: "f2" });
  assert.equal(c2.messages[0].parts.filter((p) => p.type === "image").length, 2);
  const c4 = buildRequest(caseOf("C4"), CURRENT, { now: NOW });
  assert.deepEqual(c4.messages[0].parts, [{ type: "text", text: "画一座灯塔" }]);
  assert.deepEqual(c4.numbers, {});
});

test("--web: search_web offered and the system text says so", () => {
  const r = buildRequest(caseOf("P3"), CURRENT, { now: NOW, web: true });
  assert.ok(r.tools.some((t) => t.name === "search_web"));
  assert.equal(r.tools.at(-1).name, "generate_image");
  assert.match(r.system, /search_web/);
});

test("every starter variant builds for every case, and changes exactly what it says", () => {
  const base = buildRequest(caseOf("P3"), CURRENT, { now: NOW });
  for (const v of VARIANTS) {
    for (const id of CASE_IDS) buildRequest(caseOf(id), v, { now: NOW });
    const r = buildRequest(caseOf("P3"), v, { now: NOW });
    const spec = r.tools.at(-1);
    assert.equal(spec.description !== base.tools.at(-1).description, v.description !== undefined, v.name);
    assert.equal(spec.parameters.properties.images.description !== SHIPPED.spec.parameters.properties.images.description, v.fields?.images !== undefined, v.name);
    if (v.rule === undefined) assert.equal(r.system, base.system, v.name);
    else assert.equal(r.system, base.system.replace(SHIPPED.drawRules.at(-1), `${SHIPPED.drawRules.at(-1)}\n${v.rule}`), v.name);
    assert.deepEqual(r.messages, base.messages);
  }
});

test("chatBody: system first, a user turn as text and data-URL image parts, the tools as functions", () => {
  const r = buildRequest(caseOf("C3"), CURRENT, { now: NOW });
  const body = requestBody(r, "m-1");
  assert.equal(body.model, "m-1");
  assert.deepEqual(body.messages[0], { role: "system", content: r.system });
  assert.equal(body.messages[1].content[0].type, "text");
  assert.match(body.messages[1].content[1].image_url.url, /^data:image\/png;base64,iVBORw0KGgo/);
  assert.deepEqual(body.messages[2], { role: "assistant", content: "收到。" });
  assert.deepEqual(body.tools.at(-1), { type: "function", function: { name: SHIPPED.spec.name, description: SHIPPED.spec.description, parameters: SHIPPED.spec.parameters } });
  assert.equal(Object.hasOwn(body, "temperature") || Object.hasOwn(body, "max_tokens") || Object.hasOwn(body, "tool_choice"), false);
  assert.throws(() => chatBody({ model: "m", system: "s", messages: [{ role: "tool", parts: [] }], tools: [] }), /not lowered/);
});

// ───────── one run against a fake endpoint (served here, closed at the end)

test("the bench: sends with the environment's key and model, tallies, and prints no prompt, no model text, no key", async () => {
  const CANARY = "CANARY-MODEL-WORDS";
  const seen = [];
  let k = 0;
  const answers = [
    reply({ content: `${CANARY} 想改哪一张？` }),
    reply({ content: null, tool_calls: [call("generate_image", { prompt: CANARY, images: ["f1"] })] }),
    reply({ content: null, tool_calls: [call("generate_image", { prompt: CANARY })] }),
  ];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const body = JSON.parse(raw);
      seen.push({ url: req.url, auth: req.headers.authorization, model: body.model, tools: body.tools.length });
      const i = k++;
      if (i === 3) {
        res.writeHead(429, { "content-type": "text/plain" }).end(CANARY);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answers[i % answers.length]));
    });
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  try {
    const { port } = server.address();
    const env = { ...process.env, BENCH_BASE_URL: `http://127.0.0.1:${port}/v1`, BENCH_API_KEY: "sk-bench-secret", BENCH_MODEL: "fake-model" };
    const child = spawn(process.execPath, [`${HERE}picture-ask.mjs`, "--n", "2", "--cases", "P3,C4"], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    const code = await new Promise((ok) => child.on("close", ok));
    assert.equal(code, 0, err);
    assert.equal(seen.length, 4);
    for (const s of seen) {
      assert.equal(s.url, "/v1/chat/completions");
      assert.equal(s.auth, "Bearer sk-bench-secret");
      assert.equal(s.model, "fake-model");
      assert.equal(s.tools, 4);
    }
    // P3: asked (ok), drew with f1; C4: drew with none (ok), a 429.
    assert.match(out, /current +\| ok 1\/2 · D1\[1:1\] A1 O0 E0 +\| ok 1\/2 · D1\[0:1\] A0 O0 E1\[429:1\]/);
    for (const s of [out, err]) {
      for (const secret of [CANARY, "sk-bench-secret", "fake-model", "把这张", "画一座灯塔", "generate_image 的结果", `127.0.0.1:${port}`]) assert.ok(!s.includes(secret), `printed ${secret}`);
    }
  } finally {
    await new Promise((ok) => server.close(ok));
  }
});
