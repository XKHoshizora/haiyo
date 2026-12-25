// External Agents (design 2026-12-01 revision 4; task W2), the view model: the mark 「外接 · {产品}」 on every Agent that is external (the
// owner's record and the public profile alike), the company line in the notices that carry it, the 留言 receipts under the sender's
// message, and `replying` only once an external Agent's run is RUNNING (§2.5). An in-site Agent's view is unchanged: no key is added.
import { describe, expect, it } from "vitest";
import * as M from "../src/data/model.js";
import { EXTERNAL_COPY, externalFailureText, externalRunLine, externalView, isReplying, productLabel, retryOffered, runActive, toView } from "../src/data/viewmodel.js";
import { ME } from "../src/data/identities.js";
import { A1, AG1, AG2, ANN, BO, G1, ME_ID, PRINCIPALS, agentConv, agentOf, agentPrincipal, group, notice, runOf, syncOf, wire } from "./fixtures.js";

const NOW = new Date(2026, 10, 16, 12, 0).getTime();
/** The owner's view of an external Agent (agents/routes.ts `toView`'s `external`, S8). */
const LOCAL = {
  product: "claude_code",
  family: "local",
  route: "cli",
  form: "owner_only",
  formWhy: "还没确认它读不到电脑上的私人设置",
  billing: "subscription",
  billingSeen: "unknown",
  bound: true,
  online: false,
  processor: "Anthropic",
  version: "2.1.0",
  machine: "Mei 的笔记本",
};
const OAG = "00000000-0000-4000-8000-0000000000b9"; // 小安's Agent

const withAgents = (sync, agents) => M.applyAgents(M.applySync(M.initial(), sync), agents);
const ownChat = (agent, run = null) => {
  let m = withAgents(syncOf([agentConv(A1, AG1)], [], [...PRINCIPALS, agentPrincipal(AG1)]), [agentOf(AG1, agent)]);
  if (run) m = M.applyRun(m, A1, run);
  return toView(m, { now: NOW });
};

describe("the mark: the Agent's view carries `external` only when it is external", () => {
  it("my in-site Agent's view has no `external` key (unchanged)", () => {
    expect(ownChat({}).agents[AG1]).not.toHaveProperty("external");
  });

  it("my external Agent's view carries the owner's fields and its mark", () => {
    expect(ownChat({ external: LOCAL }).agents[AG1].external).toEqual({
      product: "claude_code",
      productLabel: "Claude Code",
      mark: "外接 · Claude Code",
      family: "local",
      route: "cli",
      form: "owner_only",
      formWhy: "还没确认它读不到电脑上的私人设置",
      billing: "subscription",
      billingSeen: "unknown",
      bound: true,
      online: false,
      processor: "Anthropic",
      version: "2.1.0",
      machine: "Mei 的笔记本",
    });
  });

  it("a failed self-check of its computer (`checkFailed`, review #31) is kept when it is a boolean, and only then", () => {
    expect(ownChat({ external: { ...LOCAL, checkFailed: true } }).agents[AG1].external.checkFailed).toBe(true);
    expect(ownChat({ external: { ...LOCAL, checkFailed: false } }).agents[AG1].external.checkFailed).toBe(false);
    expect(ownChat({ external: { ...LOCAL, checkFailed: "yes" } }).agents[AG1].external).not.toHaveProperty("checkFailed");
  });

  it("a refused key of its window (`keyRefused`, key billing D6) is kept when it is a boolean, and only then", () => {
    expect(ownChat({ external: { ...LOCAL, keyRefused: true } }).agents[AG1].external.keyRefused).toBe(true);
    expect(ownChat({ external: { ...LOCAL, keyRefused: "yes" } }).agents[AG1].external).not.toHaveProperty("keyRefused");
  });

  it("key billing's failure lines say what happened, by the Agent's name (F9): the key refused, too many steps, the day's amount for others spent and nothing sent", () => {
    expect(EXTERNAL_COPY.failed.key_refused("小助手")).toContain("API key");
    expect(EXTERNAL_COPY.failed.max_turns("小助手")).toContain("小助手");
    const spent = EXTERNAL_COPY.failed.budget_spent("小助手");
    expect(spent).toBe("今天别人能花你的额度用完了，小助手 这次停下了，什么也没有发出去。");
    for (const line of [EXTERNAL_COPY.failed.key_refused("小助手"), EXTERNAL_COPY.failed.max_turns("小助手"), spent]) expect(line).not.toContain("它");
  });

  it("someone else's Agent carries the mark from its public profile (`external {product}`); a person or an in-site Agent none", () => {
    const sync = syncOf([group(G1, { members: [{ id: ME_ID, role: "speaker", isCreator: true }, { id: ANN, role: "speaker", isCreator: false }, { id: OAG, role: "speaker", isCreator: false }, { id: AG2, role: "speaker", isCreator: false }] })], [], [
      ...PRINCIPALS,
      { ...agentPrincipal(OAG, "annbot", "安的助手"), ownerId: ANN, external: { product: "hermes" } },
      { ...agentPrincipal(AG2, "bobbot", "波的助手"), ownerId: BO },
    ]);
    const v = toView(M.applySync(M.initial(), sync), { now: NOW });
    expect(v.agents[OAG].external).toEqual({ product: "hermes", productLabel: "Hermes Agent", mark: "外接 · Hermes Agent" });
    expect(v.agents[AG2]).not.toHaveProperty("external");
    expect(v.people[ANN]).not.toHaveProperty("external");
  });

  it("my Agent known only by its principal entry carries the mark too", () => {
    const v = toView(M.applySync(M.initial(), syncOf([agentConv(A1, AG1)], [], [...PRINCIPALS, { ...agentPrincipal(AG1), ownerId: ME_ID, external: { product: "codex" } }])), { now: NOW });
    expect(v.agents[AG1]).toMatchObject({ loaded: false, external: { mark: "外接 · Codex" } });
  });

  it("every product of §9 has its name; an unknown one is shown by its id; anything but a product is no mark", () => {
    expect(["claude_code", "codex", "opencode", "antigravity", "deepseek_harness", "hermes", "dots", "grok", "muse"].map(productLabel)).toEqual([
      "Claude Code",
      "Codex",
      "OpenCode",
      "Antigravity",
      "DeepSeek Harness",
      "Hermes Agent",
      "dots",
      "Grok Bot",
      "Muse",
    ]);
    expect(externalView({ product: "newthing" })?.mark).toBe("外接 · newthing");
    for (const bad of [null, undefined, "claude_code", {}, { product: "" }, { product: 3 }]) expect(externalView(bad)).toBeNull();
  });

  it("owner fields of the wrong shape are left out, never defaulted", () => {
    expect(externalView({ product: "codex", form: "wide", bound: "yes", online: 1, billing: "free", route: "ssh", family: "space", processor: 7 })).toEqual({
      product: "codex",
      productLabel: "Codex",
      mark: "外接 · Codex",
    });
    expect(externalView({ product: "codex", processor: null })).toEqual({ product: "codex", productLabel: "Codex", mark: "外接 · Codex", processor: null });
  });
});

describe("running-only `replying` (§2.5)", () => {
  it("an in-site run is active queued or running; an external one only running", () => {
    expect([runActive("queued"), runActive("running"), runActive("failed")]).toEqual([true, true, false]);
    expect([runActive("queued", true), runActive("running", true), runActive("done", true)]).toEqual([false, true, false]);
  });

  it("the Agent's own conversation asks the same one question as a group's row (W2: no second list of statuses to drift apart)", () => {
    for (const status of ["queued", "running", "done", "failed", "cancelled"]) {
      for (const external of [false, true]) {
        expect(isReplying(runOf("r1", status), external)).toBe(runActive(status, external));
        // A reply whose message is here is not being written any more.
        expect(isReplying({ ...runOf("r1", status), posted: true }, external)).toBe(false);
      }
    }
    expect(isReplying(null)).toBe(false);
  });

  /** A group with my Agent AG1 in it, its slot pushed `run`. */
  const groupWith = (agent, run) => {
    const conv = group(G1, { members: [{ id: ME_ID, role: "speaker", isCreator: true }, { id: ANN, role: "speaker", isCreator: false }, { id: AG1, role: "speaker", isCreator: false }] });
    let m = withAgents(syncOf([conv], [], [...PRINCIPALS, { ...agentPrincipal(AG1), ownerId: ME_ID }]), [agentOf(AG1, agent)]);
    m = M.applyGroupRun(m, G1, AG1, { run });
    return toView(m, { now: NOW }).convs[G1].agentRuns;
  };

  it("in a group, my external Agent's queued run shows no `replying` row; running, it does; an in-site queued one does (unchanged)", () => {
    expect(groupWith({ external: { ...LOCAL, online: true } }, runOf("r1", "queued"))).toEqual([]);
    expect(groupWith({ external: { ...LOCAL, online: true } }, runOf("r1", "running"))).toMatchObject([{ agentId: AG1, mine: true, kind: "replying" }]);
    expect(groupWith({}, runOf("r1", "queued"))).toMatchObject([{ agentId: AG1, mine: true, kind: "replying" }]);
  });

  it("in a group, my external Agent's owner lines (fix round 1, finding 6): offline while queued, 「已交给 …」 on its row once running", () => {
    expect(groupWith({ external: LOCAL }, runOf("r1", "queued"))).toEqual([
      expect.objectContaining({ agentId: AG1, mine: true, kind: "external", line: "你的电脑现在不在线，小助手 上线后会接着回复。" }),
    ]);
    expect(groupWith({ external: LOCAL }, runOf("r1", "running"))).toEqual([
      expect.objectContaining({ agentId: AG1, mine: true, kind: "replying", line: "已交给 Claude Code，可能要几分钟" }),
    ]);
    // (An in-site row carries no `line` key, queued or running.)
    for (const status of ["queued", "running"]) expect(groupWith({}, runOf("r1", status))[0]).not.toHaveProperty("line");
  });

  it("the owner's own chat: 「你的电脑现在不在线…」 while queued and offline, 「已交给 {产品}…」 once running, nothing for an in-site Agent", () => {
    const line = (agent, run) => {
      const v = ownChat(agent, run);
      return externalRunLine(v.agents[AG1], v.convs[A1].run);
    };
    expect(line({ external: LOCAL }, runOf("r1", "queued"))).toBe("你的电脑现在不在线，小助手 上线后会接着回复。");
    expect(line({ external: { ...LOCAL, online: true } }, runOf("r1", "queued"))).toBeNull();
    expect(line({ external: LOCAL }, runOf("r1", "running"))).toBe("已交给 Claude Code，可能要几分钟");
    expect(line({ external: LOCAL }, runOf("r1", "failed"))).toBeNull();
    // A hosted assistant has no computer of the owner's: no offline line.
    expect(line({ external: { ...LOCAL, product: "grok", family: "hosted", route: "mcp", billing: "vendor", online: false } }, runOf("r1", "queued"))).toBeNull();
    expect(line({}, runOf("r1", "queued"))).toBeNull();
    expect(line({}, runOf("r1", "running"))).toBeNull();
  });
});

describe("an external reply's `via` and an external failure's words (W1 carried K5)", () => {
  const ownWith = (via, agent = { external: LOCAL }) => {
    const m = M.applySync(M.initial(), syncOf([agentConv(A1, AG1, { lastSeq: 1, readSeq: 1 })], [wire(A1, 1, AG1, "好的", { via })], [...PRINCIPALS, agentPrincipal(AG1)]));
    return toView(M.applyAgents(m, [agentOf(AG1, agent)]), { now: NOW }).convs[A1].messages[0].via;
  };

  it("a completed external reply carries its owner-only `via`: the product and what paid", () => {
    expect(ownWith({ source: "external", product: "claude_code", billing: "subscription" })).toEqual({ external: { product: "claude_code", productLabel: "Claude Code", billing: "subscription" } });
    expect(ownWith({ source: "external", product: "grok", billing: "vendor" })).toEqual({ external: { product: "grok", productLabel: "Grok Bot", billing: "vendor" } });
    // (A billing of another shape is left out; no product is no `via`.)
    expect(ownWith({ source: "external", product: "codex", billing: "free" })).toEqual({ external: { product: "codex", productLabel: "Codex" } });
    expect(ownWith({ source: "external", product: 3 })).toBeNull();
  });

  it("an in-site reply's `via` is as before", () => {
    expect(ownWith({ model: { source: "site", id: "free-1", label: "小模型" }, reasoning: "none", points: "1" }, {})).toEqual({ model: { source: "site", id: "free-1", label: "小模型" }, reasoning: "none", points: "1" });
  });

  it("each external failure has its own words; anything else none (the in-site words stay)", () => {
    const agent = { name: "小助手", external: { productLabel: "Claude Code", family: "local" } };
    const failed = (error) => runOf("r", "failed", { error, retryable: true });
    expect(externalFailureText(agent, failed("agent_offline"))).toBe("你的电脑一直不在线，小助手 这次没有回复。可以重试。");
    expect(externalFailureText(agent, failed("agent_no_answer"))).toBe("Claude Code 没有在时限内回复。可以重试。");
    expect(externalFailureText(agent, failed("agent_lost"))).toBe("和 Claude Code 的连接断了，不知道 小助手 回完没有，这次没有回复。可以重试。");
    expect(externalFailureText(agent, failed("agent_error"))).toBe("Claude Code 出错了，这次没有回复。可以重试。");
    expect(externalFailureText(agent, failed("agent_config"))).toBe("Claude Code 的设置有问题，这次没有回复。请检查电脑上的 Claude Code。");
    // Not logged in, or the plan used up: what it is and the next step — never "it broke, try again", which would only fail again.
    expect(externalFailureText(agent, failed("agent_signed_out"))).toBe("电脑上的 Claude Code 还没有登录，或者登录过期了，小助手 这次没有回复。照电脑上那个窗口里写的登录一次，再重试。");
    expect(externalFailureText(agent, failed("agent_used_up"))).toBe("你的 Claude Code 到了用量上限，小助手 这次没有回复。额度恢复以后就能照常回复。");
    // 可以重试 only where 重试 is offered: a run that is not retryable says no such thing (fix round 1, finding 12).
    expect(externalFailureText(agent, runOf("r", "failed", { error: "agent_offline", retryable: false }))).toBe("你的电脑一直不在线，小助手 这次没有回复。");
    expect(externalFailureText(agent, runOf("r", "failed", { error: "agent_error", retryable: false }))).toBe("Claude Code 出错了，这次没有回复。");
    expect(externalFailureText(agent, runOf("r", "failed", { error: "busy" }))).toBeNull();
    expect(externalFailureText({ name: "x" }, runOf("r", "failed", { error: "agent_lost" }))).toBeNull();
    expect(externalFailureText(agent, runOf("r", "done"))).toBeNull();
  });

  it("fix wave W7: no 重试 for an external Agent's failed run in an errand's thread — the errand queues it again by itself, and 重试 there would only answer busy or nothing to retry; everywhere else as the run says", () => {
    const agent = { name: "小助手", external: { productLabel: "Claude Code", family: "local" } };
    const lost = runOf("r", "failed", { error: "agent_lost", retryable: true });
    const thread = { type: "agent_social", errand: { id: "e1", state: "open", nextSide: "target" } };
    expect(retryOffered(thread, agent, lost)).toBe(false);
    expect(externalFailureText(agent, lost, thread)).toBe("和 Claude Code 的连接断了，不知道 小助手 回完没有，这次没有回复。");
    // The same run anywhere else: offered, said.
    expect(retryOffered({ type: "agent" }, agent, lost)).toBe(true);
    expect(externalFailureText(agent, lost, { type: "agent" })).toMatch(/可以重试。$/);
    // An in-site Agent in an errand's thread: as its run says.
    expect(retryOffered(thread, { name: "站内" }, lost)).toBe(true);
    expect(retryOffered(thread, agent, runOf("r", "failed", { error: "agent_lost", retryable: false }))).toBe(false);
  });
});

describe("the company line (§3.5, §8.3) in the notices that carry it", () => {
  const groupOf = (messages, principals) =>
    toView(M.applySync(M.initial(), syncOf([group(G1, { lastSeq: messages.length, readSeq: messages.length })], messages, [...PRINCIPALS, ...principals])), { now: NOW }).convs[G1].messages;
  const annbot = { ...agentPrincipal(OAG, "annbot", "安的助手"), ownerId: ANN, external: { product: "claude_code" } };

  it("member_joined of an external Agent: the sentence, then the line naming its company", () => {
    const [m] = groupOf([notice(G1, 1, "小安邀请安的助手加入了群聊", { event: "member_joined", actorId: ANN, principalId: OAG, external: { agentId: OAG, product: "claude_code", processor: "Anthropic" } })], [annbot]);
    expect(m.text).toBe("小安邀请安的助手加入了群聊。安的助手 是外接的 Claude Code，安的助手 读到的内容会交给 Anthropic 处理和保存。");
  });

  it("an unreadable processor: 「{产品} 背后的公司和模型服务商」", () => {
    const [m] = groupOf([notice(G1, 1, "x", { event: "member_joined", actorId: ANN, principalId: OAG, external: { agentId: OAG, product: "opencode", processor: null } })], [annbot]);
    expect(m.text).toBe("小安邀请安的助手加入了群聊。安的助手 是外接的 OpenCode，安的助手 读到的内容会交给 OpenCode 背后的公司和模型服务商 处理和保存。");
  });

  it("an in-site member_joined is unchanged; a malformed `external` adds nothing", () => {
    const [plain, bad] = groupOf(
      [
        notice(G1, 1, "x", { event: "member_joined", actorId: ME_ID, principalId: ANN }),
        notice(G1, 2, "x", { event: "member_joined", actorId: ME_ID, principalId: ANN, external: { product: 3 } }),
      ],
      [],
    );
    expect(plain.text).toBe("你邀请小安加入了群聊");
    expect(bad.text).toBe("你邀请小安加入了群聊");
  });

  it("external_processor (the company changed; a later joiner's first open): the line with the company now", () => {
    const [m] = groupOf([notice(G1, 1, "x", { event: "external_processor", actorId: OAG, agentId: OAG, external: { agentId: OAG, product: "hermes", processor: "Nous Research" } })], [annbot]);
    expect(m).toMatchObject({ text: "安的助手 是外接的 Hermes Agent，安的助手 读到的内容会交给 Nous Research 处理和保存。" });
    expect(m.hidden).toBeUndefined();
  });

  it("social_opened stays hidden for an in-site Agent (unchanged) and shows the company line for an external one", () => {
    const [inSite, external] = groupOf(
      [
        notice(G1, 1, "这是小安的 Agent。", { event: "social_opened", actorId: ANN, ownerIds: [ANN] }),
        notice(G1, 2, "这是小安的 Agent。", { event: "social_opened", actorId: ANN, ownerIds: [ANN], external: { agentId: OAG, product: "codex", processor: "OpenAI" } }),
      ],
      [annbot],
    );
    expect(inSite.hidden).toBe(true);
    expect(external.text).toBe("安的助手 是外接的 Codex，安的助手 读到的内容会交给 OpenAI 处理和保存。");
  });

  it("a notice of two external Agents (a list) says both companies", () => {
    const both = [{ agentId: OAG, product: "codex", processor: "OpenAI" }, null, { agentId: AG2, product: "claude_code", processor: "Anthropic" }];
    const [m] = groupOf([notice(G1, 1, "x", { event: "social_opened", actorId: ANN, ownerIds: [ANN, ME_ID], external: both })], [annbot, agentPrincipal(AG2, "me_one.two", "小二")]);
    expect(m.text).toBe("安的助手 是外接的 Codex，安的助手 读到的内容会交给 OpenAI 处理和保存。小二 是外接的 Claude Code，小二 读到的内容会交给 Anthropic 处理和保存。");
  });
});

describe("留言 receipts (§2.5, §8.3 Sender): the service's line under the message the call was in", () => {
  const groupOf = (messages) =>
    toView(M.applySync(M.initial(), syncOf([group(G1, { lastSeq: messages.length, readSeq: messages.length })], messages, [...PRINCIPALS, { ...agentPrincipal(OAG, "annbot", "安的助手"), ownerId: ANN }])), { now: NOW }).convs[G1].messages;
  const RECEIPT = "安的助手 暂时不能自动回复，已告诉 小安。";

  it("each receipt's text, once, beside the refusal lines (which stay as they were); a receipt of another shape is dropped", () => {
    const [m] = groupOf([
      wire(G1, 1, ME_ID, "@安的助手 在吗", {
        refused: [{ agentId: AG2, reason: "too_often" }],
        receipts: [
          { agentId: OAG, state: "waiting", text: RECEIPT },
          { agentId: OAG, state: "waiting", text: RECEIPT },
          { agentId: OAG, state: "lost", text: "x" },
          { agentId: OAG, state: "expired", text: "" },
          null,
        ],
      }),
    ]);
    expect(m.refused).toEqual(["太频繁，稍后再试"]);
    expect(m.receipts).toEqual([{ key: OAG, text: RECEIPT }]);
  });

  it("one line per Agent, keyed by its id (W1 carried K6): two Agents named alike (same owner) are two lines with two keys", () => {
    const [m] = groupOf([
      wire(G1, 1, ME_ID, "在吗", {
        receipts: [
          { agentId: OAG, state: "waiting", text: RECEIPT },
          { agentId: AG2, state: "waiting", text: RECEIPT },
        ],
      }),
    ]);
    expect(m.receipts).toEqual([
      { key: OAG, text: RECEIPT },
      { key: AG2, text: RECEIPT },
    ]);
  });

  it("an Agent's expiry leaves no waiting line of that Agent beside it, whichever comes first (W1 carried K6)", () => {
    const EXPIRED = "小安 7 天内没有处理这条留言，安的助手 不会回复它了。";
    for (const receipts of [
      [{ agentId: OAG, state: "waiting", text: RECEIPT }, { agentId: OAG, state: "expired", text: EXPIRED }],
      [{ agentId: OAG, state: "expired", text: EXPIRED }, { agentId: OAG, state: "waiting", text: RECEIPT }],
    ]) {
      const [m] = groupOf([wire(G1, 1, ME_ID, "在吗", { receipts })]);
      expect(m.receipts).toEqual([{ key: OAG, text: EXPIRED }]);
    }
  });

  // W1 carried K2 (W2 re-review #3): a re-push of my message, the SAME seq, carrying only new `receipts` — the waiting line turned into its
  // expiry, or gone once answered — replaces the copy held (model.js `chargedCopy`), and in a detached window too.
  const heldWithReceipt = () =>
    M.applySync(
      M.initial(),
      syncOf([group(G1, { lastSeq: 1, readSeq: 1 })], [wire(G1, 1, ME_ID, "在吗", { receipts: [{ agentId: OAG, state: "waiting", text: RECEIPT }] })], [...PRINCIPALS, { ...agentPrincipal(OAG, "annbot", "安的助手"), ownerId: ANN }]),
    );
  it("(the held copy reads its receipt)", () => {
    expect(toView(heldWithReceipt(), { now: NOW }).convs[G1].messages[0].receipts).toEqual([{ key: OAG, text: RECEIPT }]);
  });
  it("a re-pushed copy whose receipts were cleared replaces the one held: no waiting line", () => {
    const { state } = M.applyMessage(heldWithReceipt(), wire(G1, 1, ME_ID, "在吗", { receipts: [] }));
    expect(toView(state, { now: NOW }).convs[G1].messages[0]).not.toHaveProperty("receipts");
  });
  it("a re-pushed copy carrying the expiry replaces the waiting line with the expiry alone", () => {
    const EXPIRED = "小安 7 天内没有处理这条留言，安的助手 不会回复它了。";
    const { state } = M.applyMessage(heldWithReceipt(), wire(G1, 1, ME_ID, "在吗", { receipts: [{ agentId: OAG, state: "expired", text: EXPIRED }] }));
    expect(toView(state, { now: NOW }).convs[G1].messages[0].receipts).toEqual([{ key: OAG, text: EXPIRED }]);
  });
  it("a re-push of a message that never carried receipts and carries none is still not applied (unchanged)", () => {
    const held = M.applySync(M.initial(), syncOf([group(G1, { lastSeq: 1, readSeq: 1 })], [wire(G1, 1, ME_ID, "在吗")], PRINCIPALS));
    const { state } = M.applyMessage(held, wire(G1, 1, ME_ID, "改过的"));
    expect(state.messages[G1][0].text).toBe("在吗");
  });

  it("the expiry line is the service's too", () => {
    const [m] = groupOf([wire(G1, 1, ME_ID, "在吗", { receipts: [{ agentId: OAG, state: "expired", text: "小安 7 天内没有处理这条留言，安的助手 不会回复它了。" }] })]);
    expect(m.receipts).toEqual([{ key: OAG, text: "小安 7 天内没有处理这条留言，安的助手 不会回复它了。" }]);
  });

  it("a message without receipts is unchanged", () => {
    const [m] = groupOf([wire(G1, 1, ME_ID, "在吗")]);
    expect(m.refused).toEqual([]);
    expect(m).not.toHaveProperty("receipts");
    expect(m.from).toBe(ME);
  });
});

describe("the copy", () => {
  it("is the design's exact lines", () => {
    expect(EXTERNAL_COPY.mark("Codex")).toBe("外接 · Codex");
    expect(EXTERNAL_COPY.repliedBy("小安", "Codex")).toBe("由 小安 自己的 Codex 回复");
    expect(EXTERNAL_COPY.asleep("小助手")).toBe("电脑睡眠或关机时，小助手 不在线。");
    expect(EXTERNAL_COPY.billingMismatch("Codex", "小助手")).toBe("检测到 Codex 正在用订阅登录，别人找 小助手 会先给你留言，直到改用 key。");
  });

  it("the 仅主人 line is §4.5's, the Agent by its name where the service's own says 「它」 (review #32)", () => {
    expect(EXTERNAL_COPY.ownerOnly("小助手")).toBe("暂时只回复主人：还没能确认 小助手 不会读到你电脑上的私人设置。");
  });

  it("no line of the reduced form, the company or a failure calls the Agent 「它」 (review #32)", () => {
    const lines = [
      EXTERNAL_COPY.ownerOnly("小助手"),
      EXTERNAL_COPY.company("小助手", "Claude Code", null),
      EXTERNAL_COPY.company("小助手", "Claude Code", "Anthropic"),
      EXTERNAL_COPY.billingMismatch("Claude Code", "小助手"),
      ...Object.values(EXTERNAL_COPY.failed).map((line) => line("小助手", "Claude Code")),
    ];
    for (const line of lines) expect([line, line.includes("它")]).toEqual([line, false]);
  });
});
