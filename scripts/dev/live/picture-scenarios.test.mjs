// node --test scripts/dev/live/ — the pure parts of picture-scenarios.mjs (picture-scenarios-lib.mjs). Nothing here touches a network.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  PICTURES,
  PICTURE_SIZE,
  SCENARIOS,
  SCENARIO_IDS,
  covers,
  crc32,
  decodePng,
  dominantColour,
  drawPicture,
  estimate,
  evaluate,
  labelsOf,
  looksLikeQuestion,
  needsPrelude,
  observationLine,
  outName,
  parseArgs,
  planLines,
  replyOf,
  scenarioOf,
  spendable,
  uploadName,
} from "./picture-scenarios-lib.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

describe("the scenario table", () => {
  it("holds the design's thirteen scenarios (P2 twice: worded both ways), P8 structural", () => {
    assert.deepEqual(SCENARIO_IDS, ["P1", "P4", "P5", "P2", "P2R", "P3", "P6", "P7", "P8", "G1", "G2", "G3", "G4", "G5"]);
    assert.match(scenarioOf("P8").structural, /tests\/image-inputs\.test\.ts:462/);
    assert.equal(scenarioOf("P3").expect.kind, "ask");
  });
  it("names only pictures it can draw; each scenario has exactly one ask; every group ask @s the Agent", () => {
    for (const s of SCENARIOS.filter((x) => !x.structural)) {
      assert.equal(s.steps.filter((st) => st.ask).length, 1, s.id);
      for (const st of s.steps) for (const l of [...(st.pictures ?? []), ...(st.quote ? [st.quote] : [])]) assert.ok(l in PICTURES, `${s.id}: ${l}`);
      for (const l of s.expect.used ?? []) assert.ok(l === "@last-result" || l in PICTURES, `${s.id}: ${l}`);
      if (s.place === "group") assert.equal(s.steps.find((st) => st.ask).mention, true, s.id);
    }
  });
  it("a quoted picture is posted before it is quoted (in the same scenario, or the prelude's)", () => {
    for (const s of SCENARIOS.filter((x) => !x.structural)) {
      const before = new Set(["landscape"]);
      for (const st of s.steps) {
        if (st.quote) assert.ok(before.has(st.quote), `${s.id} quotes ${st.quote}`);
        for (const l of st.pictures ?? []) before.add(l);
      }
    }
  });
});

describe("parseArgs", () => {
  it("defaults: every scenario, not dry", () => {
    const r = parseArgs([]);
    assert.equal(r.ok, true);
    assert.deepEqual(r.opts.only, SCENARIO_IDS);
    assert.equal(r.opts.dry, false);
  });
  it("--only keeps the table's order and brings P1 with P4", () => {
    const r = parseArgs(["--only", "g5,p4", "--dry", "--out", "x", "--quote", "12.5", "--input-quote", "3"]);
    assert.deepEqual(r.opts.only, ["P1", "P4", "G5"]);
    assert.deepEqual(r.opts.added, ["P1"]);
    assert.equal(r.opts.out, "x");
    assert.equal(r.opts.quote, 12.5);
    assert.equal(r.opts.inputQuote, 3);
  });
  it("refuses an unknown scenario, flag or value without echoing it", () => {
    for (const argv of [["--only", "P9"], ["--secret-thing"], ["--quote", "lots"], ["--reply-wait-s", "-1"], ["--only"]]) {
      const r = parseArgs(argv);
      assert.equal(r.ok, false);
      assert.doesNotMatch(r.error, /P9|secret|lots/);
    }
  });
  it("the prelude is needed only when P6 runs", () => {
    assert.equal(needsPrelude(["P6"]), true);
    assert.equal(needsPrelude(["P1", "G5"]), false);
  });
});

describe("synthetic pictures", () => {
  it("are valid PNGs of the stated size whose chunks' CRCs hold", () => {
    for (const label of Object.keys(PICTURES)) {
      const png = drawPicture(label);
      const d = decodePng(png);
      assert.equal(d.w, PICTURE_SIZE);
      assert.equal(d.h, PICTURE_SIZE);
      assert.ok(png.length < 64 * 1024, `${label} is small (${png.length} bytes)`);
    }
  });
  it("crc32 is the standard one", () => {
    assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926);
  });
  it("each has its own dominant colour, far from every other's, which is its background", () => {
    const dom = Object.fromEntries(Object.keys(PICTURES).map((l) => [l, dominantColour(decodePng(drawPicture(l, 128)))]));
    for (const [l, c] of Object.entries(dom)) assert.deepEqual(c, PICTURES[l].bg, l);
    const labels = Object.keys(dom);
    for (let i = 0; i < labels.length; i++)
      for (let j = i + 1; j < labels.length; j++) {
        const [a, b] = [dom[labels[i]], dom[labels[j]]];
        const dist = Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
        assert.ok(dist >= 60, `${labels[i]} vs ${labels[j]}: ${dist}`);
      }
  });
  it("show more than their background (a shape is drawn)", () => {
    for (const label of Object.keys(PICTURES)) {
      const { pixels } = decodePng(drawPicture(label, 128));
      const bg = PICTURES[label].bg;
      let other = 0;
      for (let i = 0; i < pixels.length; i += 3) if (pixels[i] !== bg[0] || pixels[i + 1] !== bg[1] || pixels[i + 2] !== bg[2]) other++;
      assert.ok(other > 128 * 128 * 0.05, `${label}: ${other}`);
    }
  });
  it("are uploaded under neutral names that say nothing of the label", () => {
    assert.equal(uploadName(0), "IMG_4000.png");
    for (const label of Object.keys(PICTURES)) assert.ok(!uploadName(3).includes(label));
  });
});

const AG = "aaaaaaaa-0000-4000-8000-000000000001";
const msg = (seq, extra = {}) => ({ seq, senderId: AG, kind: "text", text: "好的", ...extra });

describe("replyOf: what the site shows of the reply", () => {
  it("reads the picture, what it was made from in order, its cost; only after the ask", () => {
    const r = replyOf(
      [
        msg(3, { attachment: { id: "old", from: [{ id: "x", name: "n" }] } }),
        msg(5, { ack: true, text: "我看看？" }),
        msg(6, { attachment: { id: "P", from: [{ id: "I2", name: "IMG" }, { id: "I1", name: "IMG" }] }, via: { points: "0.5", picture: { points: "40" } } }),
        { seq: 7, senderId: "someone", kind: "text", text: "?" },
      ],
      AG,
      4,
    );
    assert.deepEqual(r.picture, { id: "P", from: ["I2", "I1"] });
    assert.equal(r.picturePoints, 40);
    assert.equal(r.replyPoints, 0.5);
    assert.equal(r.asked, false, "an acknowledgement's question mark is not the answer");
    assert.equal(r.replied, true);
  });
  it("no `from`: nothing handed over; a question; a note of a picture not made", () => {
    assert.equal(replyOf([msg(2, { attachment: { id: "P" } })], AG, 1).picture.from, null);
    assert.equal(replyOf([msg(2, { text: "你说的是哪一张？" })], AG, 1).asked, true);
    const n = replyOf([msg(2, { pictureNote: { status: "no_points", quote: "52.5", freeLeft: "0", balance: "1", resetsAt: "x" } })], AG, 1);
    assert.equal(n.note, "no_points");
    assert.equal(n.quote, 52.5);
  });
  it("looksLikeQuestion takes either question mark and nothing else", () => {
    assert.equal(looksLikeQuestion("哪张？"), true);
    assert.equal(looksLikeQuestion("which?"), true);
    assert.equal(looksLikeQuestion("好的。"), false);
    assert.equal(looksLikeQuestion(undefined), false);
  });
  it("labelsOf maps ids back to labels, case-blind, unknown otherwise", () => {
    const m = new Map([["abc", "portrait"]]);
    assert.deepEqual(labelsOf(["ABC", "zzz"], m), ["portrait", "unknown"]);
    assert.deepEqual(labelsOf(null, m), []);
  });
});

const base = { replied: true, picture: null, note: null, failed: false, asked: false, used: [], expected: [], picturePoints: null, replyPoints: 0, runError: null };
const drew = (used, expected) => ({ ...base, picture: { id: "p", from: [] }, used, expected });

describe("evaluate", () => {
  const P1 = scenarioOf("P1");
  const P2 = scenarioOf("P2");
  const P3 = scenarioOf("P3");
  const P5 = scenarioOf("P5");
  const P7 = scenarioOf("P7");
  it("PASS when the used pictures are the expected ones (order not judged)", () => {
    assert.equal(evaluate(P1, drew(["portrait"], ["portrait"])).status, "PASS");
    assert.equal(evaluate(P2, drew(["dress", "portrait"], ["portrait", "dress"])).status, "PASS");
    assert.equal(evaluate(P5, drew([], [])).status, "PASS");
  });
  it("FAIL on a picture not asked for, one missing, or one listed twice — naming them by label", () => {
    const extra = evaluate(P1, drew(["portrait", "result:P1"], ["portrait"]));
    assert.equal(extra.status, "FAIL");
    assert.match(extra.reason, /not asked for result:P1/);
    assert.match(evaluate(P2, drew(["portrait"], ["portrait", "dress"])).reason, /missing dress/);
    assert.match(evaluate(P2, drew(["portrait", "portrait"], ["portrait", "dress"])).reason, /listed twice/);
    assert.equal(evaluate(P5, drew(["portrait"], [])).status, "FAIL");
  });
  it("P3: PASS when it asks without drawing; FAIL when it draws; INCONCLUSIVE with neither", () => {
    assert.equal(evaluate(P3, { ...base, asked: true }).status, "PASS");
    assert.equal(evaluate(P3, drew(["street"], [])).status, "FAIL");
    assert.equal(evaluate(P3, { ...base, note: "not_made" }).status, "FAIL");
    assert.equal(evaluate(P3, base).status, "INCONCLUSIVE");
  });
  it("a drawing scenario that did not draw: FAIL; a picture not made or points short: INCONCLUSIVE", () => {
    assert.equal(evaluate(P1, base).status, "FAIL");
    assert.match(evaluate(P1, { ...base, asked: true }).reason, /asked instead/);
    assert.equal(evaluate(P1, { ...base, note: "unavailable" }).status, "INCONCLUSIVE");
    assert.equal(evaluate(P1, { ...base, note: "no_points" }).status, "INCONCLUSIVE");
    assert.equal(evaluate(P1, { ...base, replied: false }).status, "INCONCLUSIVE");
    assert.match(evaluate(P1, { ...base, replied: false, runError: "model_error" }).reason, /model_error/);
  });
  it("a prompt scenario with the right pictures is INCONCLUSIVE (the prompt is not exposed); wrong pictures FAIL", () => {
    const v = evaluate(P7, drew(["photo"], ["photo"]));
    assert.equal(v.status, "INCONCLUSIVE");
    assert.match(v.reason, /not exposed/);
    assert.equal(evaluate(P7, drew(["photo", "unknown"], ["photo"])).status, "FAIL");
    assert.equal(evaluate(scenarioOf("G4"), drew(["owner-photo"], ["owner-photo"])).status, "INCONCLUSIVE");
  });
  it("P4 without an earlier result: INCONCLUSIVE; P8: STRUCTURAL", () => {
    assert.equal(evaluate(scenarioOf("P4"), drew(["result:P1"], null)).status, "INCONCLUSIVE");
    assert.equal(evaluate(scenarioOf("P8"), {}).status, "STRUCTURAL");
  });
});

describe("points", () => {
  it("spendable is the balance plus what is left of the day's allowance", () => {
    assert.equal(spendable({ balance: "100.5", free: { allowance: "50", used: "20.25" } }), 130.25);
    assert.equal(spendable({ balance: "-3", free: { allowance: "50", used: "60" } }), -3);
    assert.equal(spendable(null), null);
  });
  it("estimate: the given quote per picture handed over, else the largest seen, else unknown", () => {
    assert.equal(estimate(2, { quote: 40, inputQuote: 5, seenMax: 99 }), 50);
    assert.equal(estimate(2, { quote: null, inputQuote: null, seenMax: 61 }), 61);
    assert.equal(estimate(1, { quote: null, inputQuote: null, seenMax: null }), null);
  });
  it("covers says false only when both are known", () => {
    assert.equal(covers(10, 20), false);
    assert.equal(covers(20, 20), true);
    assert.equal(covers(null, 20), null);
    assert.equal(covers(10, null), null);
  });
});

describe("printing", () => {
  it("an observation line holds labels, booleans and points — no words", () => {
    const line = observationLine("G5", { ...drew(["member-landscape", "selfie-2"], ["member-landscape", "selfie-2"]), picturePoints: 52, replyPoints: 0.3, expectKind: "draw" });
    assert.equal(line, "  G5: expected [member-landscape, selfie-2] · used [member-landscape, selfie-2] · drew · picture 52 points, reply 0.3 points");
    assert.match(observationLine("P3", { ...base, asked: true, expected: [], expectKind: "ask" }), /expected \(asks, no drawing\) · used - · asked/);
  });
  it("outName names the file by scenario and type", () => {
    assert.equal(outName("P1", "image/png"), "P1.png");
    assert.equal(outName("G5", "image/jpeg"), "G5.jpg");
    assert.equal(outName("G5", ""), "G5.bin");
  });
  it("the plan names every selected scenario, never a scenario's Chinese words", () => {
    const { opts } = parseArgs(["--only", "P4,P6,P8,G2"]);
    const text = planLines(opts).join("\n");
    for (const id of ["P1", "P4", "P6", "P8", "G2"]) assert.match(text, new RegExp(`^${id} `, "m"));
    assert.match(text, /STRUCTURAL/);
    assert.match(text, /prelude/);
    for (const s of SCENARIOS) for (const st of s.steps ?? []) if (st.text) assert.ok(!text.includes(st.text), `${s.id}'s words in the plan`);
  });
  it("--dry runs end to end: the plan, exit 0, nothing needed from the environment", () => {
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith("HY_")) delete env[k];
    const out = execFileSync(process.execPath, [path.join(HERE, "picture-scenarios.mjs"), "--dry", "--only", "P1,G1"], { env, encoding: "utf8" });
    assert.match(out, /plan \(dry: nothing is sent\)/);
    assert.match(out, /^G1 \(the group\)/m);
  });
});
