import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ASK_KINDS,
  canReply,
  decideCall,
  decideWaitedCall,
  deferredAskOf,
  interjectionAsk,
  isOwnerMessage,
  ownersOwnWords,
  parseStanding,
  partition,
  replacementAsks,
  replyingFor,
  retryAsks,
  standingKind,
  standingOf,
  type Ask,
  type ErrandTuple,
  type ExternalSeam,
  type ExternalStanding,
} from "../../src/agents/external/authority.ts";
import { groupRunState, type Caller, type TriggeredBy } from "../../src/agents/runs.ts";

/**
 * External Agents, task S3, fix round 2 (the root shape: one row per asked sequence, migration 100): THE evaluator (`partition`) and what
 * is decided through it — a fresh call (`decideCall`), a 重试 (`retryAsks`) — as pure functions; the interjection's row; `canReply`, the
 * standing handed in, the `replying` state (§2.5). Each rule here has a one-line mutation named in the S3 report that turns a test of this
 * file or of authority-runs.test.ts red. The integration file holds runs.ts and the writer to them through the database.
 */

const OWNER = "00000000-0000-4000-8000-0000000000aa";
const MIA = "00000000-0000-4000-8000-0000000000bb";

const standing = (over: Partial<ExternalStanding> = {}): ExternalStanding => ({ hosted: false, billing: "subscription", billingSeen: "subscription", form: "full", bound: true, ...over });
const SUBSCRIPTION = standing();
const KEY = standing({ billing: "key", billingSeen: "key" });
const KEY_UNSEEN = standing({ billing: "key", billingSeen: "unknown" });
const KEY_ONLY = standing({ billing: "key", billingSeen: "key", form: "owner_only" });
const HOSTED = standing({ hosted: true, billing: "vendor", billingSeen: "unknown" });

const call = (by: Caller, triggeredBy: TriggeredBy) => ({ by, triggeredBy });
const ownersMessage = call({ id: OWNER, lane: "own" }, "human");
const ownersRelay = call({ id: OWNER, lane: "own" }, "agent");
const othersMessage = call({ id: MIA, lane: "others" }, "human");
const othersRelay = call({ id: MIA, lane: "others" }, "agent");

const ERRAND: ErrandTuple = { id: "00000000-0000-4000-8000-0000000000ee", step: "answer", report: null, turn: 2, revision: 1 };
const row = (over: Partial<Ask> = {}): Ask => ({ seq: 10, rev: null, kind: "owner_message", authorisedBy: OWNER, caller: { id: OWNER, lane: "own" }, via: "human", errand: null, ...over });
const ownerMsg = row();
const ownerRelayOnKey = row({ seq: 11, kind: "key", authorisedBy: null, via: "agent" });
const miaOnKey = row({ seq: 12, kind: "key", authorisedBy: null, caller: { id: MIA, lane: "others" } });
const miaOnHosted = row({ seq: 13, kind: "hosted", authorisedBy: null, caller: { id: MIA, lane: "others" } });
const seqsOf = (asks: readonly Ask[]) => asks.map((a) => a.seq);
const split = (asks: Ask[], s: ExternalStanding) => {
  const p = partition({ ownerId: OWNER, asks }, s);
  return { run: seqsOf(p.run), wait: seqsOf(p.wait) };
};

describe("the kinds: one per row, the same list as the table's check (migration 100's, as 107 rewrote it for the test turn)", () => {
  it("ASK_KINDS is exactly the kinds external_run_asks admits", () => {
    const kindsIn = (file: string, pattern: RegExp) =>
      pattern.exec(readFileSync(new URL(`../../migrations/${file}`, import.meta.url), "utf8"))![1]!.split(",").map((k) => k.trim().replace(/'/g, ""));
    const first = kindsIn("100_external_run_asks.sql", /kind text not null check \(kind in \(([^)]*)\)\)/);
    // 107's Up (the file's first statement of the check; its Down puts 100's list back).
    const now = kindsIn("107_external_pairing_claims.sql", /add constraint external_run_asks_kind_check\s+check \(kind in \(([^)]*)\)\)/);
    expect(now.filter((k) => !first.includes(k))).toEqual(["owner_test"]);
    expect([...ASK_KINDS].sort()).toEqual(now.sort());
  });
});

describe("standingKind: the standing others' calls run under now — key ≠ hosted ≠ subscription", () => {
  it("hosted for a hosted assistant; key only declared key, SEEN key, in the full form; none otherwise", () => {
    expect([HOSTED, KEY, KEY_UNSEEN, KEY_ONLY, SUBSCRIPTION, standing({ billing: "subscription", billingSeen: "key" })].map(standingKind)).toEqual([
      "hosted",
      "key",
      null,
      null,
      null,
      null,
    ]);
  });
});

describe("partition — THE evaluator: which rows may run now", () => {
  it("an owner's act always runs in the full form, whatever the billing", () => {
    for (const s of [SUBSCRIPTION, KEY, HOSTED, KEY_UNSEEN]) expect(split([ownerMsg, row({ seq: 20, kind: "owner_release", rev: 3, caller: { id: MIA, lane: "others" } })], s)).toEqual({ run: [10, 20], wait: [] });
  });

  it("a standing's row runs only under the SAME standing now: key under key; never under hosted or a subscription — and hosted only under hosted", () => {
    expect(split([ownerRelayOnKey, miaOnKey, miaOnHosted], KEY)).toEqual({ run: [11, 12], wait: [13] });
    expect(split([ownerRelayOnKey, miaOnKey, miaOnHosted], HOSTED)).toEqual({ run: [13], wait: [11, 12] });
    expect(split([ownerRelayOnKey, miaOnKey, miaOnHosted], SUBSCRIPTION)).toEqual({ run: [], wait: [11, 12, 13] });
    expect(split([ownerRelayOnKey, miaOnKey], KEY_UNSEEN)).toEqual({ run: [], wait: [11, 12] });
  });

  it("in a reduced form an owner's act runs only for the owner's own words — never someone else's call, never the owner's own Agent's relay (lane own too)", () => {
    const retriedMia = row({ seq: 30, kind: "owner_retry", caller: { id: MIA, lane: "others" } });
    const retriedRelay = row({ seq: 31, kind: "owner_retry", via: "agent" });
    const retriedWords = row({ seq: 32, kind: "owner_retry" });
    const ownErrand = row({ seq: 33, kind: "owner_errand", via: "agent", errand: ERRAND });
    for (const form of ["owner_only", "unconfined"] as const) {
      expect(split([ownerMsg, retriedMia, retriedRelay, retriedWords, ownErrand], standing({ ...KEY, form }))).toEqual({ run: [10, 32, 33], wait: [30, 31] });
    }
    expect([ownerMsg, retriedMia, retriedRelay, ownErrand].map((a) => ownersOwnWords(a, OWNER))).toEqual([true, false, false, true]);
  });
});

describe("decideCall: a fresh call, by THE evaluator on the row it would write", () => {
  it("the owner's own message is an owner_message row signed by the owner, whatever the billing, the form or the family", () => {
    for (const s of [SUBSCRIPTION, KEY, HOSTED, KEY_ONLY]) expect(decideCall(s, OWNER, ownersMessage, 7)).toEqual(row({ seq: 7 }));
  });

  it("anyone else's call and any relay — the owner's own Agent relaying for the owner too — is a row of the standing now, nobody's act", () => {
    expect(decideCall(KEY, OWNER, othersMessage, 7)).toEqual(row({ seq: 7, kind: "key", authorisedBy: null, caller: { id: MIA, lane: "others" } }));
    expect(decideCall(KEY, OWNER, ownersRelay, 7)).toEqual(row({ seq: 7, kind: "key", authorisedBy: null, via: "agent" }));
    expect(decideCall(HOSTED, OWNER, othersRelay, 7)).toMatchObject({ kind: "hosted", authorisedBy: null, via: "agent" });
  });

  it("with no standing now (a subscription, a key unseen, a reduced form) it is a 留言; a reply nobody asked for is none", () => {
    for (const s of [SUBSCRIPTION, KEY_UNSEEN, KEY_ONLY]) for (const c of [othersMessage, othersRelay, ownersRelay]) expect(decideCall(s, OWNER, c, 7)).toBe("waiting");
    expect(decideCall(KEY, OWNER, call({ id: null, lane: "proactive" }, "agent"), 7)).toBe("none");
  });

  it("item 2: a person's call LABELLED own whose caller is not the Agent's owner is no owner's act — never signed by the owner", () => {
    const labelled = call({ id: MIA, lane: "own" }, "human");
    expect(isOwnerMessage(labelled, OWNER)).toBe(false);
    expect(decideCall(SUBSCRIPTION, OWNER, labelled, 7)).toBe("waiting");
    expect(decideCall(KEY, OWNER, labelled, 7)).toMatchObject({ kind: "key", authorisedBy: null });
  });
});

describe("decideWaitedCall: a call that waited, by the kind it was ACCEPTED under (item 6)", () => {
  it("a key call runs only under key — taken under a hosted standing it is NOT a hosted row; an owner's message stays the owner's; no kept kind: a 留言", () => {
    const key = { kind: "key" as const, authorisedBy: null };
    expect(decideWaitedCall(KEY, OWNER, key, othersMessage, 7)).toEqual(row({ seq: 7, kind: "key", authorisedBy: null, caller: { id: MIA, lane: "others" } }));
    expect(decideWaitedCall(HOSTED, OWNER, key, othersMessage, 7)).toBe("waiting");
    expect(decideWaitedCall(SUBSCRIPTION, OWNER, { kind: "owner_message", authorisedBy: OWNER }, ownersMessage, 7)).toEqual(row({ seq: 7 }));
    expect(decideWaitedCall(HOSTED, OWNER, undefined, othersMessage, 7)).toBe("waiting");
    expect(deferredAskOf(row({ kind: "hosted", authorisedBy: null }))).toEqual({ kind: "hosted", authorisedBy: null });
    expect(() => deferredAskOf(row({ kind: "owner_retry" }))).toThrow();
  });
});

describe("the interjection's replacement (item 1)", () => {
  it("is asked every row of the cancelled answer, each copied as the owner's interjection — the standing's question too — signed by the owner who interjected", () => {
    const keyQuestion = row({ seq: 9, kind: "key", authorisedBy: null, caller: { id: MIA, lane: "others" }, via: "agent", errand: ERRAND });
    const act = interjectionAsk(OWNER, { caller: { id: MIA, lane: "others" }, errand: ERRAND }, 12);
    expect(replacementAsks([keyQuestion, act])).toEqual([{ ...keyQuestion, kind: "owner_interjection", authorisedBy: OWNER }, act]);
    expect(() => replacementAsks([keyQuestion])).toThrow();
    // Under a subscription its whole ask still runs (the owner's act), in the full form.
    expect(split(replacementAsks([keyQuestion, act]), SUBSCRIPTION)).toEqual({ run: [9, 12], wait: [] });
  });
});

describe("migration 100 owns only its own objects (item 7)", () => {
  it("its Up alters no other table, and its Down drops exactly what its Up created — never agent_runs.offered_at", () => {
    const sql = readFileSync(new URL("../../migrations/100_external_run_asks.sql", import.meta.url), "utf8");
    const [up, down] = sql.split("-- Down Migration");
    const code = (s: string) => s.replace(/--.*$/gm, "");
    expect(code(up!)).not.toMatch(/alter table/i);
    const created = [...code(up!).matchAll(/create (table|function) (\w+)/gi)].map((m) => `${m[1]!.toLowerCase()} ${m[2]}`).sort();
    const dropped = [...code(down!).matchAll(/drop (table|function) (\w+)/gi)].map((m) => `${m[1]!.toLowerCase()} ${m[2]}`).sort();
    expect(dropped).toEqual(created);
    expect(code(down!).replace(/drop (table|function) \w+(\(\))?;/gi, "").trim()).toBe("");
  });
});

describe("retryAsks: the owner's 重试 copies the failed run's rows as the owner's act, checked by THE evaluator", () => {
  const failed = [row({ seq: 10, rev: 4, kind: "key", authorisedBy: null, caller: { id: MIA, lane: "others" } }), row({ seq: 11, kind: "key", authorisedBy: null, caller: { id: MIA, lane: "others" } })];

  it("copies the rows still standing — seq, revision, caller, whose message and errand kept — as owner_retry signed by the owner", () => {
    expect(retryAsks(OWNER, failed, new Set([10, 11]), false, SUBSCRIPTION)).toEqual({
      asks: [row({ seq: 10, rev: 4, kind: "owner_retry", caller: { id: MIA, lane: "others" } }), row({ seq: 11, kind: "owner_retry", caller: { id: MIA, lane: "others" } })],
    });
    expect(retryAsks(OWNER, failed, new Set([11]), false, KEY)).toEqual({ asks: [row({ seq: 11, kind: "owner_retry", caller: { id: MIA, lane: "others" } })] });
  });

  it("a 重试 of a 重试 copies the same rows again — never fewer", () => {
    const first = retryAsks(OWNER, failed, new Set([10, 11]), false, KEY);
    if (!("asks" in first)) throw new Error("refused");
    expect(retryAsks(OWNER, first.asks, new Set([10, 11]), false, KEY)).toEqual(first);
  });

  it("nothing standing, or a later run answered one of them: nothing_to_retry; a reduced form and someone else's call: owner_only", () => {
    expect(retryAsks(OWNER, failed, new Set([]), false, KEY)).toEqual({ refused: "nothing_to_retry" });
    expect(retryAsks(OWNER, [], new Set([10]), false, KEY)).toEqual({ refused: "nothing_to_retry" });
    expect(retryAsks(OWNER, failed, new Set([10, 11]), true, KEY)).toEqual({ refused: "nothing_to_retry" });
    expect(retryAsks(OWNER, failed, new Set([10, 11]), false, KEY_ONLY)).toEqual({ refused: "owner_only" });
    expect(retryAsks(OWNER, [ownerMsg], new Set([10]), false, KEY_ONLY)).toEqual({ asks: [row({ kind: "owner_retry" })] });
  });
});

describe("the interjection's row", () => {
  it("is the owner's message against the cancelled ANSWER's caller and errand turn; any other step is refused", () => {
    expect(interjectionAsk(OWNER, { caller: { id: MIA, lane: "own" }, errand: ERRAND }, 40)).toEqual(
      row({ seq: 40, kind: "owner_interjection", caller: { id: MIA, lane: "own" }, errand: ERRAND }),
    );
    for (const step of ["opening", "extension", "step", "report"] as const) {
      expect(() => interjectionAsk(OWNER, { caller: { id: MIA, lane: "own" }, errand: { ...ERRAND, step } }, 40)).toThrow();
    }
  });
});

describe("canReply, the standing handed in, and the replying state", () => {
  it("canReply(agent) — one signature: an in-site Agent while it has a model; an external one while it is bound, whatever its model", () => {
    expect([canReply({ model: "m" }), canReply({ model: null }), canReply({ model: "m", external: null })]).toEqual([true, false, true]);
    expect([canReply({ model: null, external: KEY }), canReply({ model: "m", external: standing({ bound: false }) })]).toEqual([true, false]);
  });

  it("the standing is a value on the Agent's row: none without a seam (no lookup); with a seam a row that carries none is a wiring error", () => {
    const seam = {} as ExternalSeam;
    expect(standingOf({ id: "a", external: KEY }, undefined)).toBeNull();
    expect(standingOf({ id: "a", external: KEY }, seam)).toEqual(KEY);
    expect(standingOf({ id: "a", external: null }, seam)).toBeNull();
    expect(() => standingOf({ id: "a" }, seam)).toThrow();
    expect(parseStanding(JSON.parse(JSON.stringify(HOSTED)))).toEqual(HOSTED);
    expect(() => parseStanding({ ...KEY, billing: "free" })).toThrow();
  });

  it("members see an external Agent replying only once its run is running (§2.5); an in-site run's state is unchanged", () => {
    expect([replyingFor("queued", true), replyingFor("running", true), replyingFor("queued", false)]).toEqual([false, true, true]);
    const r = { status: "queued" as const, dismissed_at: null, lane: "others" as const };
    expect([groupRunState({ ...r, external: true }, "member"), groupRunState(r, "member")]).toEqual([null, "replying"]);
  });
});
