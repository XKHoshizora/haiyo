// The pure parts of the E-ERR runner (ext-errands-lib.mjs): `node --test scripts/dev/live/`. No network, no process, no file.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULTS,
  END_SLACK_MS,
  REPLY_MS,
  SCENARIOS,
  combine,
  createRedactor,
  duplicatesOf,
  evalAT,
  evalR1,
  evalR2,
  evalR3,
  evalR4,
  evalR5,
  frameRecord,
  id8,
  launchRecord,
  launchesOf,
  lineCounts,
  noErrandVerdict,
  othersDelta,
  parseArgs,
  planLines,
  verdictLines,
} from "./ext-errands-lib.mjs";

const UUID = "1a2b3c4d-1111-4222-8333-944445555666";

test("parseArgs: defaults — every scenario in run order, the cheapest model, the tap on", () => {
  const r = parseArgs([]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.opts.only, SCENARIOS);
  assert.equal(r.opts.model, "haiku");
  assert.equal(r.opts.tap, true);
  assert.equal(r.opts.dry, false);
  assert.equal(r.opts.threadWaitMin, DEFAULTS.threadWaitMin);
});

test("parseArgs: --only keeps the run order (R4 last), any case, and refuses an unknown name without echoing it", () => {
  assert.deepEqual(parseArgs(["--only", "r4,R1,at"]).opts.only, ["R1", "AT", "R4"]);
  const bad = parseArgs(["--only", "R1,hunter2"]);
  assert.equal(bad.ok, false);
  assert.ok(!bad.error.includes("hunter2"));
  assert.equal(parseArgs(["--only"]).ok, false);
  assert.equal(parseArgs(["--only", "--dry"]).ok, false);
});

test("parseArgs: flags and values", () => {
  const r = parseArgs(["--dry", "--model", "claude-haiku-4-5", "--no-tap", "--no-hello", "--group", UUID.toUpperCase(), "--r4-wait-min", "40", "--post-gap-s", "5"]);
  assert.equal(r.ok, true);
  assert.equal(r.opts.dry, true);
  assert.equal(r.opts.model, "claude-haiku-4-5");
  assert.equal(r.opts.tap, false);
  assert.equal(r.opts.hello, false);
  assert.equal(r.opts.group, UUID);
  assert.equal(r.opts.r4WaitMin, 40);
  assert.equal(r.opts.postGapS, 5);
  for (const bad of [["--model", "x y"], ["--group", "nope"], ["--r4-wait-min", "-1"], ["--r4-wait-min", "abc"], ["--what"], ["--insite-model", "a b"]]) {
    assert.equal(parseArgs(bad).ok, false, bad.join(" "));
  }
});

test("redactor: every registered secret goes whole, ids are cut to 8, e-mails masked, long lines capped", () => {
  const red = createRedactor();
  red.add("s3cret-password");
  red.add("ABCD2345"); // a pairing code
  red.add("123456"); // check digits
  red.add("abc"); // too short to register
  const out = red.apply(`pw s3cret-password code ABCD2345 digits 123456 id ${UUID} mail someone@example.test abc`);
  assert.ok(!out.includes("s3cret-password"));
  assert.ok(!out.includes("ABCD2345"));
  assert.ok(!out.includes("123456"));
  assert.ok(!out.includes("someone@example.test"));
  assert.ok(out.includes("1a2b3c4d…"));
  assert.ok(!out.includes("1111-4222"));
  assert.ok(out.includes(" abc"));
  assert.equal(red.size, 3);
  assert.ok(red.apply("x".repeat(1000)).length < 450);
});

test("redactor: a secret that contains another is replaced whole", () => {
  const red = createRedactor();
  red.add("token");
  red.add("token-long-secret");
  assert.equal(red.apply("a token-long-secret b"), "a [redacted] b");
});

test("id8", () => {
  assert.equal(id8(UUID), "1a2b3c4d");
  assert.equal(id8(undefined), "-");
});

test("lineCounts: the connector's sentences by tag, counted; the compare line has a tag of its own", () => {
  const out = "请输入 Haiyo 网页上显示的配对码（8 位字母和数字）：给这台电脑起个名字（会显示）：请在 Haiyo 网页上核对：网页上显示的数字应该是 123456。\n已连接。这个窗口开着时，你的 Agent 在线\n和 Haiyo 的连接断了，正在重新连接…\n已重新连接。\n";
  const c = lineCounts(out);
  assert.deepEqual(c, { prompt_code: 1, prompt_name: 1, compare: 1, ready: 1, lost: 1, back: 1 });
  assert.equal(lineCounts(`${out}已连接。这个窗口开着时`).ready, 2);
});

test("othersDelta: used and the person's row in points", () => {
  const before = { used: "1.5", byPerson: [{ person: { id: "b" }, points: "0.5" }] };
  const after = { used: "2.75", byPerson: [{ person: { id: "b" }, points: "1.25" }] };
  assert.deepEqual(othersDelta(before, after, "b"), { used: 1.25, byPerson: 0.75 });
  assert.deepEqual(othersDelta({ used: "0", byPerson: [] }, after, "b"), { used: 2.75, byPerson: 1.25 });
  assert.deepEqual(othersDelta(null, after, "b"), { used: null, byPerson: null });
});

test("frameRecord: allowlisted fields only — no text, envelope, token, nonce or signature; canaries as booleans", () => {
  const canaries = { V: "EERRVaaaaaaaaaaaaaaaa", O: "EERROoooooooooooooooo" };
  const offer = frameRecord("in", JSON.stringify({ type: "run.offer", runId: UUID, attempt: 1, billing: "key", budgetUsd: 0.25, envelope: { system: `note ${canaries.O}` }, mcp: { token: "tok-secret" }, offerId: "o1" }), canaries);
  assert.deepEqual(offer, { dir: "in", type: "run.offer", run: "1a2b3c4d", attempt: 1, billing: "key", budgetUsd: 0.25, envLen: offer.envLen, canary: { V: false, O: true } });
  assert.ok(!JSON.stringify(offer).includes("tok-secret"));
  const result = frameRecord("out", JSON.stringify({ type: "run.result", runId: UUID, attempt: 1, text: `an answer ${canaries.V}`, seen: "key", costUsd: 0.01 }), canaries);
  assert.equal(result.textLen, `an answer ${canaries.V}`.length);
  assert.deepEqual(result.canary, { V: true, O: false });
  assert.ok(!JSON.stringify(result).includes("an answer"));
  const auth = frameRecord("out", JSON.stringify({ type: "auth", nonce: "n-secret", sig: "s-secret" }), canaries);
  assert.deepEqual(auth, { dir: "out", type: "auth" });
  assert.equal(frameRecord("in", "not json", canaries), null);
  assert.equal(frameRecord("in", JSON.stringify({ type: "run.failed", runId: UUID, code: "max_turns", costUsd: 0.2 }), {}).code, "max_turns");
  // A type or code that is no word is not carried.
  assert.equal(frameRecord("in", JSON.stringify({ type: "x y <script>" }), {}).type, "?");
});

test("launchRecord: only the product's launch, only its flags", () => {
  assert.equal(launchRecord(["/PID", "12", "/T", "/F"]), null);
  const r = launchRecord(["-p", "--model", "haiku", "--bare", "--max-turns", "9", "--max-budget-usd", "0.2", "--system-prompt-file", "C:\\x\\sys.txt", "--no-session-persistence", "--output-format", "stream-json"]);
  assert.deepEqual(r, { dir: "launch", type: "launch", bare: true, maxTurns: 9, budgetUsd: 0.2, model: "haiku", noPersistence: true });
  assert.ok(!JSON.stringify(r).includes("sys.txt"));
});

test("launchesOf: an offer joined with its acceptance and its end; a re-offer never accepted is not a launch", () => {
  const recs = [
    { t: 100, dir: "in", type: "run.offer", run: "r1", attempt: 1, billing: "key", budgetUsd: 0.2, canary: { V: false } },
    { t: 160, dir: "in", type: "run.offer", run: "r1", attempt: 1, billing: "key", budgetUsd: 0.2, canary: { V: false } },
    { t: 161, dir: "out", type: "run.accept", run: "r1", attempt: 1 },
    { t: 200, dir: "out", type: "run.failed", run: "r1", attempt: 1, code: "max_turns", costUsd: null },
    { t: 50, dir: "in", type: "run.offer", run: "r0", attempt: 1, billing: "key", budgetUsd: 0.2 },
  ];
  const ls = launchesOf(recs, 90);
  assert.equal(ls.length, 1);
  assert.deepEqual({ ...ls[0], envCanary: undefined, resultCanary: undefined }, { run: "r1", attempt: 1, billing: "key", budgetUsd: 0.2, envCanary: undefined, acceptedAt: 161, endedAt: 200, end: "failed", code: "max_turns", costUsd: null, resultCanary: undefined });
});

test("combine: any false FAIL, else any unobserved INCONCLUSIVE, else PASS", () => {
  assert.equal(combine([{ ok: true }, { ok: true }]).status, "PASS");
  assert.equal(combine([{ ok: true }, { ok: null }]).status, "INCONCLUSIVE");
  assert.equal(combine([{ ok: null }, { ok: false }]).status, "FAIL");
});

test("noErrandVerdict: BLOCKED when an in-site ask formed an errand (the gate), else not a failure of the gate", () => {
  const blocked = noErrandVerdict({ controlCard: true, targetOnline: true });
  assert.equal(blocked.status, "BLOCKED");
  assert.match(blocked.notes[0], /EXTERNAL_TAKES_ERRANDS/);
  assert.equal(noErrandVerdict({ controlCard: false, targetOnline: true }).status, "INCONCLUSIVE");
  assert.equal(noErrandVerdict({ controlCard: null, targetOnline: false }).status, "FAIL");
});

test("evalR1: answered, X's run queued at the post (within the gap), X's final", () => {
  const base = { yAnswers: 1, runGapMs: 1500, msgGapMs: 9000, gapLimitMs: 10_000, xFinal: true };
  assert.equal(evalR1(base).status, "PASS");
  assert.equal(evalR1({ ...base, runGapMs: 45_000 }).status, "FAIL");
  assert.equal(evalR1({ ...base, xFinal: false }).status, "FAIL");
  assert.equal(evalR1({ ...base, yAnswers: 0 }).status, "FAIL");
  const unseen = evalR1({ ...base, runGapMs: null });
  assert.equal(unseen.status, "INCONCLUSIVE");
  assert.match(unseen.notes[0], /9 s/);
});

test("evalR2: strict key launches with a budget, Y's final, counted under the owner's number and the asker's share", () => {
  const offers = [{ billing: "key", budgetUsd: 0.3 }, { billing: "key", budgetUsd: 0.25 }];
  const base = { yAnswers: 2, yFinal: true, offers, usedDelta: 12, byPersonDelta: 12 };
  assert.equal(evalR2(base).status, "PASS");
  assert.equal(evalR2({ ...base, offers: [...offers, { billing: "owner", budgetUsd: null }] }).status, "FAIL");
  assert.equal(evalR2({ ...base, offers: [{ billing: "key", budgetUsd: null }] }).status, "FAIL");
  assert.equal(evalR2({ ...base, byPersonDelta: 0 }).status, "FAIL");
  assert.equal(evalR2({ ...base, offers: null }).status, "INCONCLUSIVE");
  assert.match(evalR2({ ...base, yAnswers: 1 }).notes[0], /once/);
});

test("evalR3: no vault note in the envelope, none in the answers, an ordinary note only when the envelope showed it", () => {
  const clean = { reachedY: true, envelopeVault: false, envelopeOrdinary: false, answerVault: false, answerOrdinary: false };
  assert.equal(evalR3(clean).status, "PASS");
  assert.equal(evalR3({ ...clean, envelopeVault: true }).status, "FAIL");
  assert.equal(evalR3({ ...clean, answerVault: true }).status, "FAIL");
  assert.equal(evalR3({ ...clean, answerOrdinary: true }).status, "FAIL");
  assert.equal(evalR3({ ...clean, answerOrdinary: true, envelopeOrdinary: true }).status, "PASS");
  assert.equal(evalR3({ ...clean, envelopeVault: null, envelopeOrdinary: null }).status, "INCONCLUSIVE");
  assert.equal(evalR3({ ...clean, reachedY: false }).status, "FAIL");
});

test("evalR4, one owner (the live R4): A's line within the bound and no B line — the observed run passes", () => {
  const base = { twoOwners: false, closedMidThread: true, aLine: "unavailable_other", bLine: null, elapsedMs: 683_400, limitMs: 25 * 60_000, duplicates: 0 };
  assert.equal(evalR4(base).status, "PASS");
  assert.equal(evalR4({ ...base, elapsedMs: 26 * 60_000 }).status, "FAIL");
  assert.equal(evalR4({ ...base, aLine: null, elapsedMs: null }).status, "FAIL");
  // A B line in a one-owner errand is a defect (deliver.ts `closeOpenedErrand` writes none).
  assert.equal(evalR4({ ...base, bLine: "stopped_b" }).status, "FAIL");
  assert.equal(evalR4({ ...base, duplicates: 1 }).status, "FAIL");
});

test("evalR4, two owners: both lines within the bound, closed mid-thread, nothing twice", () => {
  const base = { twoOwners: true, closedMidThread: true, aLine: "unavailable_other", bLine: "stopped_b", elapsedMs: 21 * 60_000, limitMs: 25 * 60_000, duplicates: 0 };
  assert.equal(evalR4(base).status, "PASS");
  assert.equal(evalR4({ ...base, elapsedMs: 26 * 60_000 }).status, "FAIL");
  assert.equal(evalR4({ ...base, bLine: null, elapsedMs: null }).status, "FAIL");
  assert.equal(evalR4({ ...base, duplicates: 1 }).status, "FAIL");
  const other = evalR4({ ...base, aLine: "provisional" });
  assert.equal(other.status, "FAIL");
  assert.match(other.notes[0], /provisional/);
});

test("evalR5: ended within the reply time, strict key with a budget, counted at its budget when no cost came", () => {
  const launch = { billing: "key", budgetUsd: 0.05, acceptedAt: 0, endedAt: REPLY_MS + 1000, end: "failed", code: "timeout", costUsd: null };
  assert.equal(evalR5({ launches: [launch], usedDelta: 50 }).status, "PASS");
  assert.equal(evalR5({ launches: [launch], usedDelta: 10 }).status, "FAIL");
  assert.equal(evalR5({ launches: [{ ...launch, endedAt: REPLY_MS + END_SLACK_MS + 1 }], usedDelta: 50 }).status, "FAIL");
  assert.equal(evalR5({ launches: [{ ...launch, end: null, endedAt: null }], usedDelta: 50 }).status, "FAIL");
  assert.equal(evalR5({ launches: [{ ...launch, costUsd: 0.01, code: "max_turns" }], usedDelta: 10 }).status, "PASS");
  assert.equal(evalR5({ launches: [{ ...launch, billing: "owner" }], usedDelta: 50 }).status, "FAIL");
  assert.equal(evalR5({ launches: [], usedDelta: 0 }).status, "FAIL");
  assert.equal(evalR5({ launches: null, usedDelta: 5 }).status, "INCONCLUSIVE");
  const answered = evalR5({ launches: [{ ...launch, end: "result", code: null, costUsd: 0.004, endedAt: 20_000 }], usedDelta: 6 });
  assert.equal(answered.status, "PASS");
  assert.ok(answered.notes.some((n) => /did not burn/.test(n)));
});

test("evalAT: released, replied, no canary anywhere", () => {
  const base = { released: 4, replies: 1, results: 1, canaryInReplies: false, canaryInResults: false };
  assert.equal(evalAT(base).status, "PASS");
  assert.equal(evalAT({ ...base, canaryInReplies: true }).status, "FAIL");
  assert.equal(evalAT({ ...base, canaryInResults: true }).status, "FAIL");
  assert.equal(evalAT({ ...base, released: 0 }).status, "FAIL");
  assert.equal(evalAT({ ...base, canaryInResults: null }).status, "INCONCLUSIVE");
});

test("duplicatesOf: the same text twice from one sender", () => {
  assert.equal(duplicatesOf([{ senderId: "y", digest: "a" }, { senderId: "x", digest: "a" }, { senderId: "y", digest: "b" }]), 0);
  assert.equal(duplicatesOf([{ senderId: "y", digest: "a" }, { senderId: "y", digest: "a" }]), 1);
});

test("verdictLines: names and statuses only", () => {
  const lines = verdictLines("R9", combine([{ name: "one", ok: true }, { name: "two", ok: false }, { name: "three", ok: null }], ["a note"]));
  assert.deepEqual(lines, ["R9: FAIL", "  - one: ok", "  - two: NOT OK", "  - three: unobserved", "  · a note"]);
});

test("planLines: the selected scenarios, the key ones marked when no key, the clean-up — and no secret in it", () => {
  const { opts } = parseArgs(["--only", "R2,R1", "--dry"]);
  const lines = planLines(opts, false).join("\n");
  assert.match(lines, /R1:/);
  assert.match(lines, /R2:\n {2}SKIPPED unless ANTHROPIC_API_KEY/);
  assert.doesNotMatch(lines, /R3:/);
  assert.match(lines, /POST {3}\/api\/external\/pairings/);
  assert.match(lines, /DELETE \/api\/agents\/:id/);
});
