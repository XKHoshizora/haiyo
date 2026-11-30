import { describe, expect, it } from "vitest";
import {
  AUTHORITIES,
  authorityOfCall,
  canReply,
  interjectionPart,
  mayFold,
  othersRunAutomatically,
  partOfCall,
  replyingFor,
  retryPart,
  retryRefusedByForm,
  type Authority,
  type ExternalStanding,
} from "../../src/agents/external/authority.ts";
import { groupRunState, type Caller, type TriggeredBy } from "../../src/agents/runs.ts";

/**
 * External Agents, task S3 (design 2026-12-01 revision 4, §2.3, ruling C): the rules of authority as pure functions — which act or standing
 * a call on an external Agent comes to, the fold rule, the 重试's and the interjection's frozen part, the form's refusal, `canReply`, and
 * the `replying` state (§2.5). The integration file (authority-runs.test.ts) holds runs.ts to them.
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

describe("mayFold: what may fold into a queued external run (§2.3 Folding)", () => {
  it("into the owner's message run on a subscription: only the owner's own message", () => {
    expect(mayFold(SUBSCRIPTION, "owner_message", ownersMessage)).toBe(true);
    for (const c of [ownersRelay, othersMessage, othersRelay]) expect(mayFold(SUBSCRIPTION, "owner_message", c)).toBe(false);
  });

  it("on a key folding is as in-site: the identity rule alone decides (the caller checks it)", () => {
    expect(mayFold(KEY, "owner_message", ownersRelay)).toBe(true);
    expect(mayFold(KEY, "key_standing", othersMessage)).toBe(true);
    expect(mayFold(HOSTED, "hosted_standing", othersMessage)).toBe(true);
  });

  it("a standing's run takes no more once the standing is gone (the self-check saw a subscription since)", () => {
    expect(mayFold(standing({ billing: "key", billingSeen: "subscription" }), "key_standing", othersMessage)).toBe(false);
  });

  it("a run of any other act — an errand, a release, a 重试, a schedule, an interjection, the test turn — or none recorded is not foldable", () => {
    const others = AUTHORITIES.filter((a) => a !== "owner_message" && a !== "key_standing" && a !== "hosted_standing");
    expect(others).toEqual(["owner_errand", "owner_release", "owner_retry", "owner_schedule", "owner_interjection", "test"]);
    for (const a of [...others, null] as Array<Authority | null>) {
      for (const s of [SUBSCRIPTION, KEY, HOSTED]) expect(mayFold(s, a, ownersMessage)).toBe(false);
    }
  });
});

describe("the frozen ask (ruling C): what each act authorises", () => {
  it("a call's run: the owner's act names the owner, a standing nobody; the sequences sorted as given", () => {
    expect(partOfCall("owner_message", OWNER, [17])).toEqual({ authority: "owner_message", authorisedBy: OWNER, seqs: [17], revs: null });
    expect(partOfCall("key_standing", OWNER, [17, 120])).toEqual({ authority: "key_standing", authorisedBy: null, seqs: [17, 120] });
    expect(partOfCall("hosted_standing", OWNER, [9])).toMatchObject({ authorisedBy: null });
  });

  it("重试: the failed run's asked sequences that still stand, at its revisions; the owner's act", () => {
    expect(retryPart(OWNER, { id: "r", authority: "key_standing", seqs: [9, 12, 101], revs: [3] }, [12, 101, 130])).toEqual({
      authority: "owner_retry",
      authorisedBy: OWNER,
      seqs: [12, 101],
      revs: [3],
    });
    // Nothing recorded (a run from before its authority was): what still stands.
    expect(retryPart(OWNER, undefined, [12, 101])).toEqual({ authority: "owner_retry", authorisedBy: OWNER, seqs: [12, 101], revs: null });
  });

  it("an interjection: the replaced run's part and the owner's message", () => {
    expect(interjectionPart(OWNER, { id: "r", authority: "key_standing", seqs: [1, 11], revs: [2] }, 105)).toEqual({
      authority: "owner_interjection",
      authorisedBy: OWNER,
      seqs: [1, 11, 105],
      revs: [2],
    });
    expect(interjectionPart(OWNER, undefined, 105)).toMatchObject({ seqs: [105], revs: null });
  });

  it("仅主人 binds every release: in owner_only and unconfined a 重试 of someone else's lane is refused, the owner's own never", () => {
    for (const form of ["owner_only", "unconfined"] as const) {
      expect(retryRefusedByForm(standing({ form }), "others")).toBe(true);
      expect(retryRefusedByForm(standing({ form }), "own")).toBe(false);
    }
    expect(retryRefusedByForm(KEY, "others")).toBe(false);
  });
});

describe("canReply and the replying state", () => {
  it("an in-site Agent replies while it has a model; an external one while it is bound, whatever its model", () => {
    expect(canReply({ model: { source: "site" } }, null)).toBe(true);
    expect(canReply({ model: null }, null)).toBe(false);
    expect(canReply({ model: null }, standing({ bound: true }))).toBe(true);
    expect(canReply({ model: { source: "site" } }, standing({ bound: false }))).toBe(false);
  });

  it("members see an external Agent replying only once its run is running (§2.5); an in-site run's state is unchanged", () => {
    expect([replyingFor("queued", "external"), replyingFor("running", "external")]).toEqual([false, true]);
    expect([replyingFor("queued", "site"), replyingFor("queued", undefined), replyingFor("running", null)]).toEqual([true, true, true]);
    const row = (status: "queued" | "running", producer?: string) => ({ status, dismissed_at: null, lane: "others" as const, producer });
    expect([groupRunState(row("queued", "external"), "member"), groupRunState(row("running", "external"), "member")]).toEqual([null, "replying"]);
    expect([groupRunState(row("queued"), "member"), groupRunState(row("queued", "site"), "owner")]).toEqual(["replying", "replying"]);
  });
});
