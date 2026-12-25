import { describe, expect, it } from "vitest";
import { DETECTION_WORDS, MODEL_REFUSED_OWN, agentErrorText, dayText, draftErrorText, friendErrorText, groupErrorText, interfaceName, modelUnavailableText, noQuotaText, otherInterfaces, profileErrorText, noModelList, providerErrorText, redrawErrorText, replyErrorText, resetTimeText, routeChangeText, runFailureText, unlistedText } from "../src/data/errorTexts.js";

const GENERIC = "操作没有成功，请稍后再试。";
const err = (code, status = 400) => ({ code, status, reason: null });

// Every code app/service/README.md documents for each route (plus the shared ones any route can answer).
const SHARED = ["rate_limited", "busy", "network_error", "invalid_request"];
const FRIEND_ROUTES = {
  lookup: ["not_found", "invalid_request", "rate_limited"],
  sendRequest: ["not_found", "invalid_request", "blocked", "already_friends", "request_pending", "rate_limited"],
  accept: ["not_found", "request_not_pending", "request_expired", "blocked"],
  reject: ["not_found", "request_not_pending", "request_expired"],
  withdraw: ["not_found", "request_not_pending", "request_expired"],
  unfriend: ["not_found"],
  block: ["invalid_request", "not_found", "rate_limited"],
  unblock: ["rate_limited"],
};
const GROUP_ROUTES = {
  create: ["invalid_request", "forbidden", "rate_limited"],
  rename: ["not_found", "forbidden", "invalid_request", "rate_limited"],
  add: ["not_found", "already_member", "forbidden", "rate_limited"],
  remove: ["not_found", "forbidden", "rate_limited"],
  leave: ["not_found", "rate_limited"],
  // The same two routes when the member is an Agent (batch 2C).
  addAgent: ["not_found", "already_member", "forbidden", "rate_limited"],
  removeAgent: ["not_found", "forbidden", "rate_limited"],
};

describe("friend and block refusals", () => {
  for (const [route, codes] of Object.entries(FRIEND_ROUTES)) {
    it(`${route}: every documented code has its own Chinese text, an unknown one is generic`, () => {
      for (const code of [...codes, ...SHARED]) {
        const text = friendErrorText(route, err(code));
        expect(text, `${route}/${code}`).toMatch(/[一-鿿]/);
        expect(text, `${route}/${code}`).not.toBe(GENERIC);
      }
      expect(friendErrorText(route, err("something_new"))).toBe(GENERIC);
      expect(friendErrorText(route, undefined)).toBe(GENERIC);
    });
  }
  it("the same code reads differently where it means something different", () => {
    expect(friendErrorText("accept", err("refused"))).not.toBe(friendErrorText("sendRequest", err("refused")));
    expect(friendErrorText("lookup", err("not_found"))).not.toBe(friendErrorText("accept", err("not_found")));
  });
});

describe("group refusals", () => {
  for (const [route, codes] of Object.entries(GROUP_ROUTES)) {
    it(`${route}: every documented code has its own Chinese text, an unknown one is generic`, () => {
      for (const code of [...codes, ...SHARED]) {
        const text = groupErrorText(route, err(code));
        expect(text, `${route}/${code}`).toMatch(/[一-鿿]/);
        expect(text, `${route}/${code}`).not.toBe(GENERIC);
      }
      expect(groupErrorText(route, err("something_new"))).toBe(GENERIC);
    });
  }
  it("forbidden says what it means on each route", () => {
    // Never a list of what it may be: the page rules out the others, and what is left is that the person has blocked me.
    expect(groupErrorText("add", err("forbidden"))).toBe("现在不能把对方加进这个群。");
    expect(groupErrorText("add", err("group_full"))).toContain("500");
    expect(groupErrorText("create", err("forbidden"))).toContain("换人");
    expect(groupErrorText("create", err("own_agent_required"))).toContain("自己的 Agent");
    expect(groupErrorText("create", err("group_full"))).toContain("500");
    expect(groupErrorText("rename", err("forbidden"))).toContain("创建者");
    expect(groupErrorText("remove", err("forbidden"))).toContain("创建者");
    expect(groupErrorText("add", err("already_member"))).toBe("对方已经在群里了。");
    expect(groupErrorText("add", err("rate_limited"))).toContain("太频繁");
  });
  it("adding or removing an Agent reads as being about an Agent, never about a friend", () => {
    expect(groupErrorText("addAgent", err("already_member"))).toBe("这个 Agent 已经在群里了。");
    expect(groupErrorText("addAgent", err("forbidden"))).toBe("没能添加：这个 Agent 可能已删除，或本群已满 500 人。");
    expect(groupErrorText("addAgent", err("not_found"))).toBe("你已不在这个群聊中。");
    expect(groupErrorText("removeAgent", err("forbidden"))).toBe("只有群的创建者和 Agent 的主人可以把 Agent 移出群聊。");
    expect(groupErrorText("removeAgent", err("not_found"))).toBe("这个 Agent 已经不在群里了。");
    for (const code of ["already_member", "forbidden", "not_found"]) expect(groupErrorText("addAgent", err(code))).not.toMatch(/好友|对方/);
  });
});

// ───────── Agents, replies and providers (batch 2A): every code app/service/README.md documents for each route.
const AGENT_ROUTES = {
  create: ["handle_taken", "agent_limit", "invalid_request", "rate_limited"],
  edit: ["agent_deleted", "not_found", "invalid_request", "rate_limited"],
  pause: ["agent_deleted", "not_found", "rate_limited"],
  resume: ["agent_deleted", "not_found", "rate_limited"],
  delete: ["not_found", "rate_limited"],
  avatar: ["invalid_request", "too_large", "agent_deleted", "not_found", "rate_limited"],
  draft: ["invalid_request", "no_quota", "context_too_small", "thinking_exhausted", "rate_limited", "provider_rejected", "provider_unpaid", "provider_unavailable", "address_not_allowed", "model_refused", "content_refused", "answer_refused", "busy"],
  confirm: ["not_found", "agent_deleted", "stale_proposal", "invalid_request", "rate_limited"],
  discard: ["not_found", "agent_deleted", "stale_proposal", "rate_limited"],
};
const REPLY_ROUTES = {
  stop: ["not_found", "rate_limited"],
  retry: ["busy_run", "agent_paused", "agent_deleted", "invalid_request", "not_found", "rate_limited"],
  dismiss: ["not_found", "rate_limited"],
  topic: ["cannot_send", "not_found", "rate_limited"],
  // 让 Agent 停下 (batch 2C)
  halt: ["not_found", "forbidden", "rate_limited"],
};
const PROVIDER_ROUTES = {
  create: ["provider_limit", "name_taken", "invalid_request", "rate_limited"],
  edit: ["name_taken", "invalid_request", "not_found", "rate_limited"],
  delete: ["provider_in_use", "not_found", "rate_limited"],
  test: ["provider_rejected", "provider_unpaid", "provider_unavailable", "address_not_allowed", "not_found", "rate_limited"],
  list: ["provider_rejected", "provider_unpaid", "provider_unavailable", "address_not_allowed", "not_found", "rate_limited"],
};

for (const [label, textOf, routes] of [
  ["Agent", agentErrorText, AGENT_ROUTES],
  ["reply", replyErrorText, REPLY_ROUTES],
  ["provider", providerErrorText, PROVIDER_ROUTES],
]) {
  describe(`${label} refusals`, () => {
    for (const [route, codes] of Object.entries(routes)) {
      it(`${route}: every documented code has its own Chinese text, an unknown one is generic`, () => {
        for (const code of [...codes, ...SHARED]) {
          const text = textOf(route, err(code));
          expect(text, `${route}/${code}`).toMatch(/[一-鿿]/);
          expect(text, `${route}/${code}`).not.toBe(GENERIC);
        }
        expect(textOf(route, err("something_new"))).toBe(GENERIC);
        expect(textOf(route, undefined)).toBe(GENERIC);
      });
    }
  });
}

describe("changing my account name (Task N)", () => {
  it("says the name is taken, or when the year is up (a local date)", () => {
    expect(profileErrorText("handle", err("handle_taken", 409))).toBe("这个名字已经有人用了");
    // The day it really is possible: an instant later than midnight rounds up to the next local day.
    const availableAt = new Date(2027, 10, 21, 9, 30).toISOString();
    expect(profileErrorText("handle", { ...err("handle_change_too_soon", 429), availableAt })).toBe("离上次改名还不到一年，2027年11月22日起可以再改");
    const atMidnight = new Date(2027, 10, 21).toISOString();
    expect(profileErrorText("handle", { ...err("handle_change_too_soon", 429), availableAt: atMidnight })).toBe("离上次改名还不到一年，2027年11月21日起可以再改");
    expect(dayText(new Date(2027, 11, 31, 23, 59).toISOString())).toBe("2028年1月1日");
    expect(dayText("not a time")).toBeNull();
    // The create form's refusal states the name part's real range.
    expect(agentErrorText("create", err("invalid_request"))).toContain("账号名需 2–24 位");
    expect(profileErrorText("handle", err("handle_change_too_soon", 429))).toBe("离上次改名还不到一年，暂时不能再改");
    expect(profileErrorText("handle", err("invalid_request"))).toBe("账号名为 3 到 24 位小写字母、数字或下划线");
  });
});

describe("the sentences batch 2A names", () => {
  const NOW = new Date(2026, 10, 16, 12, 0).getTime();
  it("each code reads as what it means", () => {
    expect(agentErrorText("create", err("agent_limit"))).toBe("你的 Agent 数量已达到当前档位的上限。");
    expect(agentErrorText("create", err("handle_taken"))).toBe("你已经有一个用这个账号名的 Agent 了，请换一个。");
    expect(agentErrorText("edit", err("agent_deleted"))).toBe("这个 Agent 已删除。");
    expect(replyErrorText("retry", err("agent_paused"))).toBe("这个 Agent 已暂停，恢复后才能重试。");
    expect(replyErrorText("retry", err("busy_run"))).toBe("正在回复中，请等这次回复结束。");
    expect(agentErrorText("confirm", err("stale_proposal"))).toBe("这份提议已失效，请让 Agent 重新生成一份。");
    expect(agentErrorText("draft", err("context_too_small"))).toContain("上下文");
    expect(providerErrorText("create", err("provider_limit"))).toBe("最多只能添加 10 个模型供应商。");
    expect(providerErrorText("create", err("name_taken"))).toBe("你已经有一个同名的供应商了，请换个名称。");
    expect(providerErrorText("test", err("address_not_allowed"))).toBe("这个接口地址不被允许：需要是 https 开头的公网地址。");
    // A saved key that can no longer be opened is answered provider_rejected too: the sentence asks for the key again.
    expect(providerErrorText("test", err("provider_rejected"))).toBe("供应商拒绝了这个密钥，或已保存的密钥无法再使用。请重新填写密钥并保存，然后再试。");
    expect(providerErrorText("list", err("provider_rejected"))).toBe("供应商拒绝了这个密钥，或已保存的密钥无法再使用。请重新填写密钥并保存，然后再试。");
    expect(providerErrorText("test", err("provider_unavailable"))).toBe("没能从供应商得到回答。请检查接口地址，稍后再试。");
    expect(agentErrorText("draft", err("busy", 503))).toBe("服务现在有点忙，请稍后再试。");
    // A 404 on the reply routes is "not yours / not here", never "it has ended".
    for (const route of ["stop", "retry", "dismiss", "topic"]) expect(replyErrorText(route, err("not_found", 404))).toBe("找不到要操作的内容，它可能已经不存在了。");
    expect(replyErrorText("stop", err("no_run", 0))).toBe("现在没有正在进行的回复。");
    // 让 Agent 停下 (batch 2C)
    expect(replyErrorText("halt", err("rate_limited", 429))).toBe("叫停太频繁了，请稍等一会儿再试。");
    expect(replyErrorText("halt", err("not_found", 404))).toBe("你已不在这个群聊中。");
    expect(replyErrorText("halt", err("forbidden", 403))).toBe("只有群里的人可以让 Agent 停下。");
  });

  it("an Agent's reply in a group that was halted, or whose Agent was taken out: why, and nothing to retry", () => {
    expect(runFailureText({ id: "r", status: "cancelled", error: "halted", retryable: false }, NOW)).toBe("已被群成员叫停。");
    expect(runFailureText({ id: "r", status: "cancelled", error: "agent_removed", retryable: false }, NOW)).toBe("已不在这个群里，这条回复没有发出。");
    // (Should either come as a failure, it reads the same.)
    expect(runFailureText({ id: "r", status: "failed", error: "halted", retryable: false }, NOW)).toBe("已被群成员叫停。");
    expect(runFailureText({ id: "r", status: "failed", error: "agent_removed", retryable: false }, NOW)).toBe("已不在这个群里，这条回复没有发出。");
  });

  it("provider_in_use names the Agents that use it", () => {
    const inUse = { code: "provider_in_use", status: 409, agents: [{ id: "a", name: "小助手" }, { id: "b", name: "写作助手" }] };
    expect(providerErrorText("delete", inUse)).toBe("还有 Agent 在使用这个供应商：小助手、写作助手。请先给这些 Agent 换一个模型。");
    expect(providerErrorText("delete", { code: "provider_in_use", status: 409 })).toBe("还有 Agent 在使用这个供应商，请先给这些 Agent 换一个模型。");
  });

  // One mapping from what the provider's address did to a sentence, for 测试连接 and 同步模型 alike: an answer (any HTTP status) is
  // said to be an answer; only no answer at all is "连不上".
  const CLASSES = [
    ["404, not offered", "provider_unavailable", "404", "供应商有回应，但这个地址没有模型列表（404）。可以手动添加模型。"],
    ["405, not offered", "provider_unavailable", "405", "供应商有回应，但这个地址没有模型列表（405）。可以手动添加模型。"],
    ["401, key refused", "provider_rejected", "401", "供应商拒绝了这个密钥，或已保存的密钥无法再使用。请重新填写密钥并保存，然后再试。（供应商返回的状态码：401）"],
    ["403, key refused", "provider_rejected", "403", "供应商拒绝了这个密钥，或已保存的密钥无法再使用。请重新填写密钥并保存，然后再试。（供应商返回的状态码：403）"],
    ["key refused, no status (a saved key that cannot be opened)", "provider_rejected", undefined, "供应商拒绝了这个密钥，或已保存的密钥无法再使用。请重新填写密钥并保存，然后再试。"],
    ["429, too many", "provider_unavailable", "429", "供应商说请求太频繁（429），请稍后再试。"],
    ["500, its own trouble", "provider_unavailable", "500", "供应商那边出了问题（500），请稍后再试。"],
    ["503, its own trouble", "provider_unavailable", "503", "供应商那边出了问题（503），请稍后再试。"],
    ["200, not a list", "provider_unavailable", "200", "供应商有回应，但回应里没有模型列表。可以手动添加模型。"],
    ["400, any other answer", "provider_unavailable", "400", "供应商没有给出模型列表（400）。可以手动添加模型。"],
    ["no answer (timeout, DNS, TLS, a redirect)", "provider_unavailable", undefined, "没能从供应商得到回答。请检查接口地址，稍后再试。"],
    ["a status that is no number is never shown", "provider_unavailable", "<b>oops</b>", "没能从供应商得到回答。请检查接口地址，稍后再试。"],
    ["address refused", "address_not_allowed", undefined, "这个接口地址不被允许：需要是 https 开头的公网地址。"],
  ];

  it("测试连接 and 同步模型: one sentence per class of what the address did, the same for both", () => {
    for (const [label, code, upstreamStatus, sentence] of CLASSES) {
      const error = { code, status: 200, reason: null, upstreamStatus };
      expect([label, providerErrorText("test", error)]).toEqual([label, sentence]);
      // In the 同步模型 dialog the "other answer" class is followed by the dialog's own add-by-hand line: said once there.
      expect([label, providerErrorText("list", error)]).toEqual([label, label.startsWith("400") ? sentence.replace("可以手动添加模型。", "") : sentence]);
    }
  });

  it("noModelList: only an answer that says the address has no list (404, 405, a 200 that is none)", () => {
    const of = (code, upstreamStatus) => noModelList({ code, status: 200, reason: null, upstreamStatus });
    expect(["404", "405", "200"].map((s) => of("provider_unavailable", s))).toEqual([true, true, true]);
    expect([of("provider_unavailable", "500"), of("provider_unavailable", "429"), of("provider_unavailable", undefined), of("provider_rejected", "404"), of("address_not_allowed", undefined), noModelList(undefined)]).toEqual([
      false, false, false, false, false, false,
    ]);
  });

  it("同步模型 (the model list) says what 测试连接 says, the provider's status and the missing model list included", () => {
    for (const [code, upstreamStatus] of [["provider_unavailable", "500"], ["provider_rejected", "401"], ["provider_unavailable", "404"], ["provider_unavailable", "405"], ["provider_unavailable", undefined], ["address_not_allowed", undefined]]) {
      const error = { code, status: 200, reason: null, upstreamStatus };
      expect([code, upstreamStatus, providerErrorText("list", error)]).toEqual([code, upstreamStatus, providerErrorText("test", error)]);
    }
  });

  it("no_quota: the free allowance and the balance are used up (with when it comes back), or the balance alone", () => {
    const tonight = new Date(2026, 10, 17, 0, 0).toISOString();
    expect(noQuotaText({ reason: "free_and_balance", resetsAt: tonight }, NOW)).toBe("今天的免费额度和余额都已用完，免费额度将在明天 00:00 重置。");
    expect(noQuotaText({ reason: "free_and_balance", resetsAt: new Date(2026, 10, 16, 16, 0).toISOString() }, NOW)).toBe("今天的免费额度和余额都已用完，免费额度将在今天 16:00 重置。");
    expect(noQuotaText({ reason: "free_and_balance", resetsAt: new Date(2026, 10, 20, 8, 5).toISOString() }, NOW)).toBe("今天的免费额度和余额都已用完，免费额度将在 11月20日 08:05 重置。");
    // A card of yesterday, read once the allowance is back: what was, and no promise of a time that is over.
    for (const over of [NOW, NOW - 60_000, NOW - 40 * 3_600_000]) {
      expect(noQuotaText({ reason: "free_and_balance", resetsAt: new Date(over).toISOString() }, NOW)).toBe("当时免费额度和余额都用完了，现在免费额度已经重置。");
    }
    // Task TZ: with no time, no clock time is named (the day ends at the site's accounting midnight, not the viewer's).
    expect(noQuotaText({ reason: "free_and_balance" }, NOW)).toBe("今天的免费额度和余额都已用完，免费额度会在每天重置。");
    expect(noQuotaText({ reason: "balance" }, NOW)).toBe("余额不足：这个模型需要余额才能使用。");
    expect(agentErrorText("draft", { code: "no_quota", status: 402, reason: "balance" }, NOW)).toBe("余额不足：这个模型需要余额才能使用。");
  });

  it("task TZ: one reset instant (the UTC accounting midnight) reads in each viewer's own clock — Tokyo and Los Angeles", () => {
    // 2026-12-07 20:00 UTC: Tokyo is already at 12-08 05:00, Los Angeles still at 12-07 12:00. The accounting day ends at 12-08 00:00 UTC.
    const now = Date.parse("2026-12-07T20:00:00Z");
    const resetsAt = "2026-12-08T00:00:00.000Z";
    expect(resetTimeText(resetsAt, now, "Asia/Tokyo")).toBe("今天 09:00");
    expect(resetTimeText(resetsAt, now, "America/Los_Angeles")).toBe("今天 16:00");
    // Earlier the same UTC day: Tokyo is on 12-07 still, so the reset is tomorrow there; Los Angeles is on 12-06, so it is a date.
    const early = Date.parse("2026-12-07T02:00:00Z");
    expect(resetTimeText(resetsAt, early, "Asia/Tokyo")).toBe("明天 09:00");
    expect(resetTimeText(resetsAt, early, "America/Los_Angeles")).toBe("明天 16:00");
    expect(resetTimeText(resetsAt, Date.parse("2026-12-06T02:00:00Z"), "America/Los_Angeles")).toBe("12月7日 16:00");
    expect(resetTimeText("not a time", now, "Asia/Tokyo")).toBe(null);
  });

  it("a run's failure, for the status line under the conversation", () => {
    const tonight = new Date(2026, 10, 17, 0, 0).toISOString();
    const failed = (error, fields = {}) => ({ id: "r", status: "failed", error, retryable: true, ...fields });
    const texts = ["provider_rejected", "provider_unpaid", "provider_unavailable", "address_not_allowed", "context_too_small", "busy"].map((code) => runFailureText(failed(code), NOW));
    for (const text of texts) expect(text).toMatch(/[一-鿿]/);
    expect(new Set(texts).size).toBe(texts.length);
    // An account at the vendor without money: said as such for my own provider; the site's is not mine to pay.
    expect(runFailureText(failed("provider_unpaid"), NOW, "provider")).toBe("你在模型供应商那里的余额不足，这次没有回复。充值后可以重试，或换一个模型。");
    expect(runFailureText(failed("provider_unpaid"), NOW, "site")).toBe(runFailureText(failed("provider_unavailable"), NOW, "site"));
    expect(runFailureText(failed("no_quota", { resetsAt: tonight }), NOW)).toBe("今天的免费额度和余额都已用完，免费额度将在明天 00:00 重置。");
    expect(runFailureText(failed("no_quota"), NOW)).toBe("余额不足：这个模型需要余额才能使用。");
    expect(runFailureText(failed("busy"), NOW)).toContain("没有扣费");
    expect(runFailureText(failed("something_new"), NOW)).toBe("这次没有回复成功。");
    expect(runFailureText({ id: "r", status: "cancelled", error: "agent_paused" }, NOW)).toBe("已暂停，这次回复已取消。");
    expect(runFailureText({ id: "r", status: "cancelled", error: "agent_deleted" }, NOW)).toBe("已删除，这次回复已取消。");
    // Nothing failed: a new topic left the reply nothing to answer; a finished or stopped reply; no run.
    expect(runFailureText({ id: "r", status: "cancelled" }, NOW)).toBe("");
    expect(runFailureText({ id: "r", status: "done" }, NOW)).toBe("");
    expect(runFailureText({ id: "r", status: "stopped" }, NOW)).toBe("");
    expect(runFailureText(null, NOW)).toBe("");
  });

  it("every error a failed run can carry has its own sentence (none falls back to the generic one)", () => {
    const failed = (error) => ({ id: "r", status: "failed", error, retryable: true });
    const codes = ["no_quota", "provider_rejected", "provider_unavailable", "address_not_allowed", "context_too_small", "thinking_exhausted", "took_too_long", "picture_not_made", "busy", "rate_limited", "agent_paused", "agent_deleted", "model_gone", "model_refused", "content_refused", "answer_refused"];
    const texts = codes.map((code) => runFailureText(failed(code), NOW));
    for (const [i, text] of texts.entries()) expect(text, codes[i]).not.toBe("这次没有回复成功。");
    expect(new Set(texts).size).toBe(codes.length);
    for (const source of ["site", "provider"]) expect(runFailureText(failed("picture_not_made"), NOW, source) === "这次没有画出图片。").toBe(true);
    expect(runFailureText(failed("rate_limited"), NOW)).toBe("发得太快了，请稍后重试。");
    expect(runFailureText(failed("model_gone"), NOW)).toBe("这个模型不可用，换一个模型。");
    expect(runFailureText(failed("agent_paused"), NOW)).toBe("已暂停，这次没有回复。");
    expect(runFailureText(failed("agent_deleted"), NOW)).toBe("已删除，这次没有回复。");
  });

  it("a draft with a site model never sends the person to a vendor's account: only its own model does", () => {
    for (const code of ["provider_rejected", "provider_unpaid", "provider_unavailable", "address_not_allowed", "model_refused"]) {
      expect(draftErrorText({ code, status: 502 }, "site")).toBe("站点提供的这个模型暂时用不了，请稍后重试，或换一个模型。");
      expect(draftErrorText({ code, status: 502 }, "provider")).toBe(agentErrorText("draft", { code, status: 502 }));
    }
    expect(draftErrorText({ code: "rate_limited", status: 429 }, "site")).toBe(agentErrorText("draft", { code: "rate_limited", status: 429 }));
  });

  it("thinking_exhausted: its own sentences for a reply and for a draft", () => {
    const run = { id: "r", status: "failed", error: "thinking_exhausted", retryable: true };
    expect(runFailureText(run, NOW)).toBe("模型把这次的输出额度都用在了思考上，没有写出回答。可以重试，或把思考程度调低。");
    expect(runFailureText(run, NOW, "site")).toBe(runFailureText(run, NOW, "provider"));
    expect(agentErrorText("draft", { code: "thinking_exhausted", status: 502 })).toBe("模型把输出额度都用在了思考上，没有写出内容。可以再试一次，或把思考程度调低。");
  });

  it("content its provider refused: the message or the answer, told apart, whoever's model it is", () => {
    const run = (error, retryable) => ({ id: "r", status: "failed", error, retryable });
    expect(runFailureText(run("content_refused", false), NOW)).toBe("模型服务不接受这次的内容，所以没有回复。这些内容不会再发给这个模型，可以接着聊别的，或换一个模型。");
    expect(runFailureText(run("answer_refused", true), NOW)).toBe("模型服务拦下了这次的回答，所以没有回复。可以重试，或换一个模型。");
    expect(runFailureText(run("answer_refused", false), NOW, null, false)).toBe("模型服务拦下了这次的回答，所以没有回复。可以换一个模型。");
    for (const code of ["content_refused", "answer_refused"]) {
      expect(runFailureText(run(code, false), NOW, "site"), code).toBe(runFailureText(run(code, false), NOW, "provider"));
      expect(draftErrorText({ code, status: 502 }, "site"), code).toBe(agentErrorText("draft", { code, status: 502 }));
    }
  });

  it("took_too_long: the reply's own time ran out while the model was still working — never 连不上, whoever's model it is", () => {
    const run = { id: "r", status: "failed", error: "took_too_long", retryable: true };
    expect(runFailureText(run, NOW)).toBe("这次想得太久，没有等到回复。可以重试，或把思考程度调低一些。");
    expect(runFailureText(run, NOW, "site")).toBe(runFailureText(run, NOW, "provider"));
    expect(runFailureText(run, NOW)).not.toContain("连不上");
  });

  it("a site model's key or address is not the owner's to check: its own sentence; a provider's (or unknown) as before", () => {
    const failed = (error) => ({ id: "r", status: "failed", error, retryable: false });
    const SITE = "站点提供的这个模型暂时用不了，请稍后重试，或换一个模型。";
    for (const code of ["provider_rejected", "provider_unavailable", "address_not_allowed"]) {
      expect(runFailureText(failed(code), NOW, "site"), code).toBe(SITE);
      expect(runFailureText(failed(code), NOW, "provider"), code).toBe(runFailureText(failed(code), NOW));
      expect(runFailureText(failed(code), NOW, null), code).not.toBe(SITE);
    }
    expect(runFailureText(failed("provider_rejected"), NOW, "provider")).toBe("供应商拒绝了密钥，这次没有回复。改好密钥后可以重试，或换一个模型。");
    // (Where no 重试 stands beside it, none is spoken of.)
    expect(runFailureText(failed("provider_rejected"), NOW, "provider", false)).toBe("供应商拒绝了密钥，这次没有回复。改好密钥后再发一次，或换一个模型。");
    // The other codes read the same whatever the model.
    for (const code of ["context_too_small", "busy", "rate_limited", "no_quota", "model_gone"]) {
      expect(runFailureText(failed(code), NOW, "site"), code).toBe(runFailureText(failed(code), NOW, "provider"));
    }
  });
});

// ───────── one provider, several interfaces (docs/design/2026-12-04-provider-endpoints.md §9): every sentence, as the design writes it.
describe("one provider, several interfaces: what the owner reads (§9)", () => {
  const NOW = new Date(2026, 10, 16, 12, 0).getTime();
  const failed = (error) => ({ id: "r", status: "failed", error, retryable: false });
  const CHAT = "供应商说这个模型不能通过现在的接口使用，这次没有回复。请到“模型供应商”里这个模型的“高级”中换一个接口，或给 Agent 换一个模型。";
  const SITE = "站点的这个模型现在不能使用，这次没有回复。请换一个模型；如果一直这样，请联系站点管理员。";
  const DRAFT = "供应商说所选模型不能通过现在的接口使用。请到“模型供应商”里这个模型的“高级”中换一个接口，或换一个模型。";
  const INTERFACE_OFF = "供应商说明这个模型要通过 OpenAI Responses 使用，但这个供应商没有启用它。请在“各接口地址”里勾选它，或在这个模型的“高级”里选一个接口。";
  const ADDRESS_CHANGED = "接口地址改过以后还没有重新同步，不知道这个模型该走哪个接口。请点“同步模型”，或在这个模型的“高级”里选一个接口。";
  const KEY_REQUIRED = "接口地址换了域名，需要重新填写密钥。";

  it("the four interfaces are named as the provider page names them", () => {
    expect(["openai_chat", "openai_responses", "anthropic", "gemini"].map(interfaceName)).toEqual(["OpenAI Chat Completions", "OpenAI Responses", "Anthropic Messages", "Gemini API"]);
    expect([interfaceName("nonsense"), interfaceName(undefined), interfaceName(null)]).toEqual([null, null, null]);
  });

  it("chat: a model the provider refuses on the interface it was called through — a provider model's, then a site model's", () => {
    expect(runFailureText(failed("model_refused"), NOW)).toBe(CHAT);
    expect(runFailureText(failed("model_refused"), NOW, "provider")).toBe(CHAT);
    expect(runFailureText(failed("model_refused"), NOW, null)).toBe(CHAT);
    expect(runFailureText(failed("model_refused"), NOW, "site")).toBe(SITE);
    // A site model's passing failures keep the sentence they always had.
    expect(runFailureText(failed("provider_unavailable"), NOW, "site")).toBe("站点提供的这个模型暂时用不了，请稍后重试，或换一个模型。");
    // It is not retried (the service's word: `retryable: false`), and the line says nothing of waiting.
    expect(runFailureText(failed("model_refused"), NOW)).not.toMatch(/稍后|稍等/);
  });

  it("draft, memory: the one sentence for a refused model, shared by whatever shows it", () => {
    expect(agentErrorText("draft", err("model_refused"))).toBe(DRAFT);
    expect(MODEL_REFUSED_OWN).toBe(DRAFT);
  });

  it("the provider page's 测试: the interface it was refused on, the others it could be called through, then the status", () => {
    const refused = { code: "model_refused", status: 200, reason: null, protocol: "openai_chat", upstreamStatus: "400" };
    const withOthers = "供应商不支持通过 OpenAI Chat Completions 调用这个模型。可以在这个模型的“高级”里改用 OpenAI Responses、Anthropic Messages。（供应商返回的状态码：400）";
    expect(providerErrorText("chat", refused, ["openai_responses", "anthropic"])).toBe(withOthers);
    expect(providerErrorText("test", refused, ["openai_responses", "anthropic"])).toBe(withOthers);
    // With no other interface (or none that is one of ours) the owner is told where one would be ticked.
    expect(providerErrorText("chat", { ...refused, protocol: "anthropic", upstreamStatus: undefined }, [])).toBe(
      "供应商不支持通过 Anthropic Messages 调用这个模型。如果供应商还提供别的接口，在“各接口地址”里勾选它。",
    );
    expect(providerErrorText("chat", { ...refused, upstreamStatus: "<b>400</b>" }, ["nonsense"])).toBe(
      "供应商不支持通过 OpenAI Chat Completions 调用这个模型。如果供应商还提供别的接口，在“各接口地址”里勾选它。",
    );
    // What counts as another: an interface of that provider, other than the one refused on.
    expect(otherInterfaces({ endpoints: [{ protocol: "openai_chat" }, { protocol: "gemini" }, { protocol: "gemini" }] }, "openai_chat")).toEqual(["gemini"]);
    expect(otherInterfaces({ protocol: "openai_chat" }, "openai_chat")).toEqual([]);
    expect(otherInterfaces({ endpoints: [{ protocol: "openai_chat" }, { protocol: "nonsense" }] }, "anthropic")).toEqual(["openai_chat"]);
    expect(otherInterfaces(undefined, "anthropic")).toEqual([]);
  });

  it("a model no enabled interface serves: why it is unavailable, in the picker's row, the page and the Agent's 模型 row", () => {
    expect(modelUnavailableText("interface_off", ["openai_responses"])).toBe(INTERFACE_OFF);
    expect(modelUnavailableText("interface_off", ["anthropic", "openai_chat"])).toBe(
      "供应商说明这个模型要通过 Anthropic Messages、OpenAI Chat Completions 使用，但这个供应商没有启用它。请在“各接口地址”里勾选它，或在这个模型的“高级”里选一个接口。",
    );
    expect(modelUnavailableText("address_changed", ["anthropic"])).toBe(ADDRESS_CHANGED);
    // The view names what was declared; without it (or with nothing that is one of ours) there is no interface to offer for ticking, so
    // the sentence never says 别的接口: it names the one next step that exists, choosing an interface in the model's 高级.
    const NONE_NAMED = "这个模型不能通过这个供应商现在启用的接口使用。请在这个模型的“高级”里选一个接口。";
    for (const declared of [[], undefined, null, ["nonsense"]]) {
      const text = modelUnavailableText("interface_off", declared);
      expect(text, String(declared)).toBe(NONE_NAMED);
      expect(text).not.toContain("别的接口");
      expect(text).not.toContain("各接口地址");
    }
    expect(modelUnavailableText("address_changed")).toBe(ADDRESS_CHANGED);
    // Anything else is not a reason the service gives.
    expect([modelUnavailableText(undefined), modelUnavailableText("something_new"), modelUnavailableText(null, ["anthropic"])]).toEqual([null, null, null]);
  });

  it("a save that would move a live Agent's next turn: the confirmation's sentence, with what it would go from and to", () => {
    const changes = [
      { model: "gpt-6-sol", agents: [{ id: "a1", name: "小助手" }], from: { protocol: "anthropic", origin: "https://relay.example.com" }, to: { protocol: "openai_chat", origin: "https://relay.example.com" } },
      { model: "o9-pro", agents: [{ id: "a2", name: "写作助手" }, { id: "a3", name: "翻译助手" }], from: { protocol: "openai_chat", origin: "https://relay.example.com" }, to: null },
    ];
    expect(routeChangeText(changes)).toBe(
      "保存后，下面的 Agent 之后的对话会发到新的接口或地址：小助手（gpt-6-sol）：Anthropic Messages · relay.example.com → OpenAI Chat Completions · relay.example.com；写作助手（o9-pro）：OpenAI Chat Completions · relay.example.com → 不可用；翻译助手（o9-pro）：OpenAI Chat Completions · relay.example.com → 不可用。确定保存吗？",
    );
    // One Agent is named by its name, never by a pronoun.
    expect(routeChangeText(changes)).not.toContain("它");
    // (The service lists nothing only when nothing would move: then there is no list to introduce.)
    expect(routeChangeText([])).toBe("保存后，下面的 Agent 之后的对话会发到新的接口或地址。确定保存吗？");
    expect(routeChangeText(undefined)).toBe("保存后，下面的 Agent 之后的对话会发到新的接口或地址。确定保存吗？");
  });

  it("a change of the port alone is a change of address: the old origin and the new one are told apart", () => {
    const changes = [
      { model: "gpt-6-sol", agents: [{ id: "a1", name: "小助手" }], from: { protocol: "openai_chat", origin: "https://relay.example.com:8443" }, to: { protocol: "openai_chat", origin: "https://relay.example.com" } },
    ];
    expect(routeChangeText(changes)).toBe(
      "保存后，下面的 Agent 之后的对话会发到新的接口或地址：小助手（gpt-6-sol）：OpenAI Chat Completions · relay.example.com:8443 → OpenAI Chat Completions · relay.example.com。确定保存吗？",
    );
  });

  it("key_required: the address changed origin, so the key is asked for again", () => {
    expect(providerErrorText("edit", err("key_required", 400))).toBe(KEY_REQUIRED);
    expect(providerErrorText("create", err("key_required", 400))).toBe(KEY_REQUIRED);
  });

  it("detection words and the line for an interface that gave no list", () => {
    expect(DETECTION_WORDS).toMatchObject({ recent: "最近调用成功", present: "检测通过", not_detected: "未验证", failed: "检测失败", key_refused: "检测失败（密钥被拒绝）", blocked: "检测失败（地址被阻止）" });
    const from = { protocol: "anthropic", url: "https://relay.example/one/v1/messages" };
    const to = { protocol: "anthropic", url: "https://relay.example/two/v1/messages", state: "recent" };
    expect(routeChangeText([{ agents: [{ name: "A" }], model: "M", from, to }])).toContain(`${from.url} → Anthropic Messages · ${to.url}（最近调用成功）`);
    expect(unlistedText("gemini")).toBe("Gemini API 没有给出模型列表。");
    expect(unlistedText("openai_chat")).toBe("OpenAI Chat Completions 没有给出模型列表。");
  });

  it("no refusal says to wait: not the chat's, the page's, the draft's, the unavailable ones, the confirmation's, key_required", () => {
    const refusals = [
      CHAT,
      SITE,
      DRAFT,
      INTERFACE_OFF,
      ADDRESS_CHANGED,
      KEY_REQUIRED,
      runFailureText(failed("model_refused"), NOW),
      runFailureText(failed("model_refused"), NOW, "site"),
      agentErrorText("draft", err("model_refused")),
      providerErrorText("chat", { code: "model_refused", status: 200, reason: null, protocol: "openai_chat", upstreamStatus: "400" }, ["anthropic"]),
      providerErrorText("edit", err("key_required", 400)),
      modelUnavailableText("interface_off", ["openai_responses"]),
      modelUnavailableText("address_changed", ["anthropic"]),
      routeChangeText([{ model: "m", agents: [{ id: "a", name: "小助手" }], from: null, to: { protocol: "anthropic", origin: "https://a.example.com" } }]),
    ];
    for (const text of refusals) expect(text).not.toMatch(/稍后|稍等|再试一次|重试/);
  });
});

describe("redrawErrorText (重新生成 refused)", () => {
  it("says, the Agent by its name, why it could not draw now — before any reply was queued", () => {
    expect(redrawErrorText(err("pictures_off", 409), "小助手")).toBe("小助手现在不能画图。");
    expect(redrawErrorText(err("model_cannot_draw", 409), "小助手")).toBe("小助手现在用的模型不能画图，换一个支持工具的模型后再试。");
    expect(redrawErrorText(err("pictures_unavailable", 409), "小助手")).toBe("画图暂时不可用，过一会儿再让小助手重新生成。");
    expect(redrawErrorText(err("agent_paused", 409), "小助手")).toBe("小助手已暂停，恢复后才能重新生成。");
    // Drawn again since, or a new topic began: true of either, with what to do.
    expect(redrawErrorText(err("nothing_to_retry", 409), "小助手")).toBe("这张图不能再重新生成了。还想要的话，跟小助手再说一次。");
  });
});
