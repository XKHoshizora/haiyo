import { describe, expect, it } from "vitest";
import {
  alignItems,
  AUTHORITIES,
  authorityOfCall,
  callPart,
  canReply,
  interjectionPart,
  mayFold,
  othersRunAutomatically,
  ownerPart,
  parseStanding,
  releasePart,
  replyingFor,
  retryPart,
  retryRefusedByForm,
  standingOf,
  standingPart,
  testPart,
  validAsk,
  type Authority,
  type ExternalSeam,
  type ExternalStanding,
  type RecordedAsk,
} from "../../src/agents/external/authority.ts";
import { groupRunState, type Caller, type TriggeredBy } from "../../src/agents/runs.ts";

/**
 * External Agents, task S3 (design 2026-12-01 revision 4, §2.3, ruling C; fix round 1): the rules of authority as pure functions — which
 * act or standing a call on an external Agent comes to, the fold rule and what a fold rests on, the frozen part each act makes and its
 * constructors, the 重试's and the interjection's part, the form's refusal, `canReply`, the standing handed in, and the `replying` state
 * (§2.5). The integration file (authority-runs.test.ts) holds runs.ts to them through the database.
 */

const OWNER = "00000000-0000-4000-8000-0000000000aa";
const MIA = "00000000-0000-4000-8000-0000000000bb";

const standing = (over: Partial<ExternalStanding> = {}): ExternalStanding => ({
  hosted: false,
  billing: "subscription",
  billingSeen: "subscription",
  form: "full",
  bound: true,
  ...over,
});
const SUBSCRIPTION = standing();
const KEY = standing({ billing: "key", billingSeen: "key" });
const HOSTED = standing({ hosted: true, billing: "vendor", billingSeen: "unknown" });

const call = (by: Caller, triggeredBy: TriggeredBy) => ({ by, triggeredBy });
const ownersMessage = call({ id: OWNER, lane: "own" }, "human");
const ownersRelay = call({ id: OWNER, lane: "own" }, "agent");
const othersMessage = call({ id: MIA, lane: "others" }, "human");
const othersRelay = call({ id: MIA, lane: "others" }, "agent");
const nobodysRelay = call({ id: null, lane: "others" }, "agent");
const queued = (authority: Authority | null, offered = false) => ({ authority, offered });

const ask = (over: Partial<RecordedAsk> = {}): RecordedAsk => ({
  id: "r",
  producer: "external",
  authority: "key_standing",
  authorisedBy: null,
  items: [],
  standing: [],
  releaseId: null,
  conversationId: "c",
  ownerId: OWNER,
  caller: { id: MIA, lane: "others" },
  callSeqs: null,
  errandId: null,
  offered: false,
  ...over,
});

describe("authorityOfCall: what a call on an external Agent comes to (§2.3's table)", () => {
  it("the owner's own message is the owner's act, whatever the billing, the form or the family", () => {
    for (const s of [SUBSCRIPTION, KEY, HOSTED, standing({ form: "owner_only" }), standing({ form: "unconfined" })]) {
      expect(authorityOfCall(s, ownersMessage)).toBe("owner_message");
    }
  });

  it("on a subscription anything else is a 留言: another person, any relay — the owner's own Agent relaying for the owner too", () => {
    for (const c of [othersMessage, othersRelay, nobodysRelay, ownersRelay]) expect(authorityOfCall(SUBSCRIPTION, c)).toBe("waiting");
  });

  it("on a key, others' calls and relays run by the key's standing only while the self-check saw a key and the form is full", () => {
    for (const c of [othersMessage, othersRelay, nobodysRelay, ownersRelay]) expect(authorityOfCall(KEY, c)).toBe("key_standing");
    for (const s of [
      standing({ billing: "key", billingSeen: "unknown" }),
      standing({ billing: "key", billingSeen: "subscription" }),
      standing({ billing: "subscription", billingSeen: "key" }),
      standing({ billing: "key", billingSeen: "key", form: "owner_only" }),
      standing({ billing: "key", billingSeen: "key", form: "unconfined" }),
    ]) {
      expect(othersRunAutomatically(s)).toBe(false);
      expect(authorityOfCall(s, othersMessage)).toBe("waiting");
    }
  });

  it("a hosted assistant answers anyone who may reach it by its standing; a reply nobody asked for is never an external Agent's", () => {
    for (const c of [othersMessage, othersRelay, ownersRelay]) expect(authorityOfCall(HOSTED, c)).toBe("hosted_standing");
    expect(authorityOfCall(KEY, call({ id: null, lane: "proactive" }, "human"))).toBe("none");
  });
});

describe("mayFold: what may fold into a queued external run, and what the fold rests on (§2.3 Folding)", () => {
  it("into the owner's message run: the owner's own message as the act; on a subscription nothing else", () => {
    expect(mayFold(SUBSCRIPTION, queued("owner_message"), ownersMessage)).toBe("act");
    for (const c of [ownersRelay, othersMessage, othersRelay]) expect(mayFold(SUBSCRIPTION, queued("owner_message"), c)).toBeNull();
  });

  it("on a key or hosted, the owner's own relay folds into the owner's run only as RESTING ON THE STANDING, never as the owner's act", () => {
    expect(mayFold(KEY, queued("owner_message"), ownersRelay)).toBe("standing");
    expect(mayFold(HOSTED, queued("owner_message"), ownersRelay)).toBe("standing");
  });

  it("into a standing's run: a call the SAME standing covers now; a key's never satisfies a hosted one's, nor the other way, nor a lost one", () => {
    expect(mayFold(KEY, queued("key_standing"), othersMessage)).toBe("act");
    expect(mayFold(HOSTED, queued("hosted_standing"), othersMessage)).toBe("act");
    expect(mayFold(HOSTED, queued("key_standing"), othersMessage)).toBeNull();
    expect(mayFold(KEY, queued("hosted_standing"), othersMessage)).toBeNull();
    expect(mayFold(standing({ billing: "key", billingSeen: "subscription" }), queued("key_standing"), othersMessage)).toBeNull();
  });

  it("an offered run takes nothing more, whatever its authority", () => {
    for (const a of ["owner_message", "key_standing", "hosted_standing"] as const) {
      expect(mayFold(KEY, queued(a, true), ownersMessage)).toBeNull();
      expect(mayFold(HOSTED, queued(a, true), othersMessage)).toBeNull();
    }
  });

  it("a run of any other act — an errand, a release, a 重试, a schedule, an interjection, the test turn — or none recorded is not foldable", () => {
    const others = AUTHORITIES.filter((a) => a !== "owner_message" && a !== "key_standing" && a !== "hosted_standing");
    expect(others).toEqual(["owner_errand", "owner_release", "owner_retry", "owner_schedule", "owner_interjection", "test"]);
    for (const a of [...others, null] as Array<Authority | null>) {
      for (const s of [SUBSCRIPTION, KEY, HOSTED]) expect(mayFold(s, queued(a), ownersMessage)).toBeNull();
    }
  });
});

describe("the frozen ask (ruling C): what each act authorises, and only what its constructor allows", () => {
  it("a call's run: the owner's act names the owner, a standing nobody; the relays beside the owner's message rest on the standing", () => {
    expect(callPart("owner_message", OWNER, [17], [18])).toEqual({ authority: "owner_message", authorisedBy: OWNER, items: [{ seq: 17, rev: null }], standing: [18], releaseId: null });
    expect(callPart("key_standing", OWNER, [17, 120])).toMatchObject({ authority: "key_standing", authorisedBy: null, standing: [] });
    expect(callPart("hosted_standing", OWNER, [9])).toMatchObject({ authorisedBy: null });
  });

  it("each constructor takes only its own authorities: no ownerless release, no standing named an owner's act, no release id missing", () => {
    expect(() => standingPart("owner_message" as never, [1])).toThrow();
    expect(() => ownerPart("owner_release" as never, OWNER, [{ seq: 1, rev: 1 }])).toThrow();
    expect(() => ownerPart("key_standing" as never, OWNER, [{ seq: 1, rev: null }])).toThrow();
    expect(() => ownerPart("owner_message", "", [{ seq: 1, rev: null }])).toThrow();
    expect(() => ownerPart("owner_retry", OWNER, [{ seq: 1, rev: null }], [2])).toThrow();
    expect(() => releasePart("", "rel", [{ seq: 1, rev: 1 }])).toThrow();
    expect(() => releasePart(OWNER, "", [{ seq: 1, rev: 1 }])).toThrow();
    expect(releasePart(OWNER, "rel", [{ seq: 1, rev: 4 }])).toMatchObject({ authority: "owner_release", authorisedBy: OWNER, releaseId: "rel" });
    expect(testPart(OWNER, [3])).toMatchObject({ authority: "test", authorisedBy: OWNER });
  });

  it("items keep their own revisions when sorted; one seq at two revisions is refused", () => {
    expect(alignItems([{ seq: 12, rev: 3 }, { seq: 9, rev: 5 }, { seq: 12, rev: 3 }])).toEqual({ seqs: [9, 12], revs: [5, 3] });
    expect(alignItems([{ seq: 4, rev: null }, { seq: 2, rev: null }])).toEqual({ seqs: [2, 4], revs: null });
    expect(alignItems([{ seq: 4, rev: null }, { seq: 2, rev: 7 }])).toEqual({ seqs: [2, 4], revs: [7, null] });
    expect(() => alignItems([{ seq: 4, rev: 1 }, { seq: 4, rev: 2 }])).toThrow();
  });

  it("重试: exactly what the failed run was asked of the calls that still stand, each at its revision; nothing left, no part", () => {
    const failed = ask({ items: [{ seq: 9, rev: 1 }, { seq: 12, rev: 3 }, { seq: 101, rev: null }], standing: [130] });
    expect(retryPart(OWNER, failed, [12, 101, 130, 140])).toEqual({
      authority: "owner_retry",
      authorisedBy: OWNER,
      items: [
        { seq: 12, rev: 3 },
        { seq: 101, rev: null },
        { seq: 130, rev: null },
      ],
      standing: [],
      releaseId: null,
    });
    expect(retryPart(OWNER, failed, [140])).toBeNull();
  });

  it("a recorded ask a retry may reproduce: an external run's with an authority and something asked", () => {
    expect(validAsk(ask({ items: [{ seq: 1, rev: null }] }))).toBe(true);
    expect(validAsk(ask({ items: [] }))).toBe(false);
    expect(validAsk(ask({ authority: null, items: [{ seq: 1, rev: null }] }))).toBe(false);
    expect(validAsk(ask({ producer: "site", items: [{ seq: 1, rev: null }] }))).toBe(false);
    expect(validAsk(null)).toBe(false);
  });

  it("an interjection: the replaced run's part (its revisions kept) and the owner's message", () => {
    expect(interjectionPart(OWNER, ask({ items: [{ seq: 1, rev: 2 }, { seq: 11, rev: 2 }] }), 105)).toEqual({
      authority: "owner_interjection",
      authorisedBy: OWNER,
      items: [
        { seq: 1, rev: 2 },
        { seq: 11, rev: 2 },
        { seq: 105, rev: null },
      ],
      standing: [],
      releaseId: null,
    });
    expect(interjectionPart(OWNER, null, 105)).toMatchObject({ items: [{ seq: 105, rev: null }] });
  });

  it("仅主人 binds every release: in owner_only and unconfined only the owner's own words are re-asked — never by lane alone", () => {
    for (const form of ["owner_only", "unconfined"] as const) {
      expect(retryRefusedByForm(standing({ form }), false)).toBe(true);
      expect(retryRefusedByForm(standing({ form }), true)).toBe(false);
    }
    expect(retryRefusedByForm(KEY, false)).toBe(false);
  });
});

describe("canReply, the standing handed in, and the replying state", () => {
  it("canReply(agent) — one signature: an in-site Agent while it has a model; an external one while it is bound, whatever its model", () => {
    expect(canReply({ model: { source: "site" } })).toBe(true);
    expect(canReply({ model: null })).toBe(false);
    expect(canReply({ model: null, external: null })).toBe(false);
    expect(canReply({ model: null, external: standing({ bound: true }) })).toBe(true);
    expect(canReply({ model: { source: "site" }, external: standing({ bound: false }) })).toBe(false);
  });

  it("the standing is a value on the Agent's row: none without a seam (no lookup); with a seam a row that carries none is a wiring error", () => {
    const seam = {} as ExternalSeam;
    expect(standingOf({ id: "a" }, undefined)).toBeNull();
    expect(standingOf({ id: "a", external: KEY }, undefined)).toBeNull();
    expect(standingOf({ id: "a", external: KEY }, seam)).toBe(KEY);
    expect(standingOf({ id: "a", external: null }, seam)).toBeNull();
    expect(() => standingOf({ id: "a" }, seam)).toThrow();
    expect(parseStanding({ ...KEY })).toEqual(KEY);
    expect(parseStanding(null)).toBeNull();
    expect(() => parseStanding({ ...KEY, form: "half" })).toThrow();
  });

  it("members see an external Agent replying only once its run is running (§2.5); an in-site run's state is unchanged", () => {
    expect([replyingFor("queued", "external"), replyingFor("running", "external")]).toEqual([false, true]);
    expect([replyingFor("queued", "site"), replyingFor("queued", undefined), replyingFor("running", null)]).toEqual([true, true, true]);
    const row = (status: "queued" | "running", producer?: string) => ({ status, dismissed_at: null, lane: "others" as const, producer });
    expect([groupRunState(row("queued", "external"), "member"), groupRunState(row("running", "external"), "member")]).toEqual([null, "replying"]);
    expect([groupRunState(row("queued"), "member"), groupRunState(row("queued", "site"), "owner")]).toEqual(["replying", "replying"]);
  });
});
