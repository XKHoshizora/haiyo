import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, request, setAccount, setAccountChangedHandler, setUnauthenticatedHandler } from "../src/api/http.js";
import * as routes from "../src/api/routes.js";

const ID = "0b9c1c6e-0000-4000-8000-000000000001";
const ID2 = "0b9c1c6e-0000-4000-8000-000000000002";

let fetchMock;
function reply(status, body) {
  return new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

beforeEach(() => {
  fetchMock = vi.fn(async () => reply(200, { ok: true }));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  setUnauthenticatedHandler(null);
  vi.unstubAllGlobals();
});

it("what is shown for words that did not open comes without the service's own mark, which a browser draws as an empty box; any other text comes as it is", async () => {
  const shown = "（这段内容打不开了）";
  fetchMock.mockImplementation(async () => reply(200, { remark: `${shown}\uFDD2`, messages: [{ body: { text: `甲：${shown}\uFDD2，乙\uFDD2` } }] }));
  expect(await request("GET", "/api/x")).toEqual({ remark: shown, messages: [{ body: { text: `甲：${shown}，乙\uFDD2` } }] });
  fetchMock.mockImplementation(async () => reply(409, { error: "x", reason: `${shown}\uFDD2` }));
  await expect(request("GET", "/api/x")).rejects.toMatchObject({ code: "x", reason: shown });
});

describe("a send, and the question what became of it, that never get an answer (a phone changing networks)", () => {
  /** A request that hangs until it is cut. */
  const hangs = (_path, { signal } = {}) => new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));
  const outcome = (promise) => {
    const seen = { error: null };
    promise.catch((error) => (seen.error = error));
    return seen;
  };
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    setAccount(null);
  });

  it.each([
    ["a text", () => routes.sendMessage(ID, { clientTxn: "x", text: "a" })],
    ["an album", () => routes.sendAlbum(ID, { clientTxn: "x", attachmentIds: ["a", "b"] })],
    ["the lookup", () => routes.sentByTxn(ID, "x")],
  ])("%s ends within half a minute, as one that got no answer — while it is sent and while its answer is read", async (_what, call) => {
    fetchMock.mockImplementation(hangs);
    const sending = outcome(call());
    fetchMock.mockImplementation(async (path, init) => ({ ok: true, status: 200, text: () => hangs(path, init) }));
    const reading = outcome(call());
    await vi.advanceTimersByTimeAsync(5_000);
    expect([sending.error, reading.error]).toEqual([null, null]);
    await vi.advanceTimersByTimeAsync(25_000);
    for (const { error } of [sending, reading]) {
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ status: 0, code: "network_error" });
    }
  });

  it("one that is answered in time leaves nothing running", async () => {
    await routes.sendMessage(ID, { clientTxn: "x", text: "a" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a changed time zone that cannot be told first holds a send up no longer either", async () => {
    let zone = "Asia/Shanghai";
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function () {
      return { resolvedOptions: () => ({ timeZone: zone }) };
    });
    setAccount(ID);
    await routes.getMe();
    zone = "Asia/Tokyo";
    fetchMock.mockImplementation(hangs);
    const { error, ...rest } = await Promise.race([
      routes.sendMessage(ID, { clientTxn: "x", text: "a" }).catch((e) => ({ error: e })),
      vi.advanceTimersByTimeAsync(40_000).then(() => ({ error: null })),
    ]);
    expect(rest).toEqual({});
    expect(error).toMatchObject({ status: 0 });
  });
});

// [name, call, method, path, body]  (body undefined: no body and no content type)
const table = [
  ["register", () => routes.register({ email: "a@b.test", password: "pppppppppp", displayName: "A", handle: "alice" }), "POST", "/api/register", { email: "a@b.test", password: "pppppppppp", displayName: "A", handle: "alice" }],
  ["signIn", () => routes.signIn({ email: "a@b.test", password: "x" }), "POST", "/api/auth/sign-in/email", { email: "a@b.test", password: "x" }],
  ["signOut", () => routes.signOut(), "POST", "/api/auth/sign-out", undefined],
  ["verifyEmail", () => routes.verifyEmail("t k"), "GET", "/api/auth/verify-email?token=t+k", undefined],
  ["requestPasswordReset", () => routes.requestPasswordReset({ email: "a@b.test" }), "POST", "/api/auth/request-password-reset", { email: "a@b.test" }],
  ["resetPassword", () => routes.resetPassword({ newPassword: "n", token: "t" }), "POST", "/api/auth/reset-password", { newPassword: "n", token: "t" }],
  ["getMe", () => routes.getMe(), "GET", "/api/me", undefined],
  ["updateMe", () => routes.updateMe("新名字"), "PATCH", "/api/me", { displayName: "新名字" }],
  ["lookupPrincipal", () => routes.lookupPrincipal("bob"), "GET", "/api/principals/lookup?handle=bob", undefined],
  // Finding someone's Agent (find-agent design, D1, D6): the suggestions typed along, the explicit step, and the card by id.
  ["searchPrincipals", () => routes.searchPrincipals("小 林%_"), "GET", "/api/principals/search?q=%E5%B0%8F+%E6%9E%97%25_", undefined],
  ["searchPrincipals (exact)", () => routes.searchPrincipals("@ann_li", { exact: true }), "GET", "/api/principals/search?q=%40ann_li&exact=1", undefined],
  ["searchPrincipals (not exact)", () => routes.searchPrincipals("ann", { exact: false }), "GET", "/api/principals/search?q=ann", undefined],
  ["agentCard", () => routes.agentCard(ID), "GET", `/api/principals/agent-card/${ID}`, undefined],
  ["personCard", () => routes.personCard(ID), "GET", `/api/principals/person-card/${ID}`, undefined],
  ["getSocial", () => routes.getSocial(), "GET", "/api/social", undefined],
  ["sendFriendRequest", () => routes.sendFriendRequest("bob"), "POST", "/api/friend-requests", { handle: "bob" }],
  ["sendFriendRequest (with a sentence)", () => routes.sendFriendRequest("bob", "你好"), "POST", "/api/friend-requests", { handle: "bob", note: "你好" }],
  ["getFriendRequest", () => routes.getFriendRequest(ID), "GET", `/api/friend-requests/${ID}`, undefined],
  ["acceptFriendRequest", () => routes.acceptFriendRequest(ID), "POST", `/api/friend-requests/${ID}/accept`, undefined],
  ["rejectFriendRequest", () => routes.rejectFriendRequest(ID), "POST", `/api/friend-requests/${ID}/reject`, undefined],
  ["withdrawFriendRequest", () => routes.withdrawFriendRequest(ID), "POST", `/api/friend-requests/${ID}/withdraw`, undefined],
  ["removeFriend", () => routes.removeFriend(ID), "DELETE", `/api/friends/${ID}`, undefined],
  ["blockPrincipal", () => routes.blockPrincipal(ID), "PUT", `/api/blocks/${ID}`, undefined],
  ["unblockPrincipal", () => routes.unblockPrincipal(ID), "DELETE", `/api/blocks/${ID}`, undefined],
  ["createGroup", () => routes.createGroup({ title: "team", memberIds: [ID, ID2] }), "POST", "/api/conversations", { title: "team", memberIds: [ID, ID2] }],
  ["getConversation", () => routes.getConversation(ID), "GET", `/api/conversations/${ID}`, undefined],
  ["renameGroup", () => routes.renameGroup(ID, "new"), "PATCH", `/api/conversations/${ID}`, { title: "new" }],
  ["listMembers", () => routes.listMembers(ID), "GET", `/api/conversations/${ID}/members`, undefined],
  ["addMember", () => routes.addMember(ID, ID2), "POST", `/api/conversations/${ID}/members`, { principalId: ID2 }],
  ["removeMember", () => routes.removeMember(ID, ID2), "DELETE", `/api/conversations/${ID}/members/${ID2}`, undefined],
  ["removePerson", () => routes.removePerson(ID, ID2, true), "POST", `/api/conversations/${ID}/members/${ID2}/remove`, { keepAgents: true }],
  ["leaveGroup", () => routes.leaveGroup(ID, true), "POST", `/api/conversations/${ID}/leave`, { keepAgents: true }],
  ["joinGroup", () => routes.joinGroup(ID), "POST", `/api/conversations/${ID}/join`, undefined],
  ["sendMessage", () => routes.sendMessage(ID, { text: "hi", replyToSeq: 3, clientTxn: "tx_1" }), "POST", `/api/conversations/${ID}/messages`, { text: "hi", replyToSeq: 3, clientTxn: "tx_1" }],
  ["sendMessage (file)", () => routes.sendMessage(ID, { attachmentId: ID2, clientTxn: "tx_2" }), "POST", `/api/conversations/${ID}/messages`, { attachmentId: ID2, clientTxn: "tx_2" }],
  ["listMessages", () => routes.listMessages(ID), "GET", `/api/conversations/${ID}/messages`, undefined],
  ["listMessages (page)", () => routes.listMessages(ID, { before: 31, limit: 30 }), "GET", `/api/conversations/${ID}/messages?before=31&limit=30`, undefined],
  ["getMessage", () => routes.getMessage(ID, 7), "GET", `/api/conversations/${ID}/messages/7`, undefined],
  ["markRead", () => routes.markRead(ID, 12), "POST", `/api/conversations/${ID}/read`, { seq: 12 }],
  ["setUnread", () => routes.setUnread(ID, true), "PUT", `/api/conversations/${ID}/unread`, { unread: true }],
  ["setHidden", () => routes.setHidden(ID, 12), "PUT", `/api/conversations/${ID}/hidden`, { seq: 12 }],
  ["setHidden (back)", () => routes.setHidden(ID, null), "PUT", `/api/conversations/${ID}/hidden`, { seq: null }],
  ["clearChat", () => routes.clearChat(ID, 12), "PUT", `/api/conversations/${ID}/cleared`, { seq: 12 }],
  ["registerWebPush", () => routes.registerWebPush({ endpoint: "https://push.example/1", keys: { p256dh: "p", auth: "a" } }), "POST", "/api/push/web", { endpoint: "https://push.example/1", keys: { p256dh: "p", auth: "a" } }],
  ["getSync", () => routes.getSync(), "GET", "/api/sync?held=", undefined],
  ["getSync (held)", () => routes.getSync([ID, ID2]), "GET", `/api/sync?held=${ID}%2C${ID2}`, undefined],
  ["getSync (more held than can be named)", () => routes.getSync(null), "GET", "/api/sync", undefined],
  ["catchUp", () => routes.catchUp({ [ID]: 4 }), "POST", "/api/sync/catchup", { positions: { [ID]: 4 } }],
  ["requestWsTicket", () => routes.requestWsTicket(), "POST", "/api/ws-ticket", undefined],
  ["searchConversation", () => routes.searchConversation(ID, { q: "100% 报告" }), "GET", `/api/conversations/${ID}/search?q=100%25+%E6%8A%A5%E5%91%8A`, undefined],
  ["searchConversation (page)", () => routes.searchConversation(ID, { q: "a", before: 9, limit: 20 }), "GET", `/api/conversations/${ID}/search?q=a&before=9&limit=20`, undefined],
  ["searchConversation (narrowed)", () => routes.searchConversation(ID, { q: "a", kind: "file", from: ID }), "GET", `/api/conversations/${ID}/search?q=a&kind=file&from=${ID}`, undefined],
  ["searchConversation (no words)", () => routes.searchConversation(ID, { kind: "picture", before: null }), "GET", `/api/conversations/${ID}/search?kind=picture`, undefined],
  ["conversationDays", () => routes.conversationDays(ID, "2026-11"), "GET", `/api/conversations/${ID}/days?month=2026-11`, undefined],
  ["searchAll", () => routes.searchAll({ q: "a" }), "GET", "/api/search?q=a", undefined],
  ["searchAll (ended early)", () => routes.searchAll({ q: "a", signal: new AbortController().signal }), "GET", "/api/search?q=a", undefined],
  ["searchAll (cursor)", () => routes.searchAll({ q: "a", before: "cur+sor/=", limit: 5 }), "GET", "/api/search?q=a&before=cur%2Bsor%2F%3D&limit=5", undefined],
  // Agents, proposals, replies, providers, usage, site models (batch 2A)
  ["listAgents", () => routes.listAgents(), "GET", "/api/agents", undefined],
  ["createAgent", () => routes.createAgent({ handle: "helper", name: "小助手", model: null }), "POST", "/api/agents", { handle: "helper", name: "小助手", model: null }],
  ["getAgent", () => routes.getAgent(ID), "GET", `/api/agents/${ID}`, undefined],
  ["getFirstLook", () => routes.getFirstLook(ID), "GET", `/api/agents/${ID}?firstLook=1`, undefined],
  ["patchAgent", () => routes.patchAgent(ID, { name: "新", model: null }), "PATCH", `/api/agents/${ID}`, { name: "新", model: null }],
  ["pauseAgent", () => routes.pauseAgent(ID), "POST", `/api/agents/${ID}/pause`, undefined],
  ["resumeAgent", () => routes.resumeAgent(ID), "POST", `/api/agents/${ID}/resume`, undefined],
  ["deleteAgent", () => routes.deleteAgent(ID), "DELETE", `/api/agents/${ID}`, undefined],
  ["draftPersona", () => routes.draftPersona({ name: "小助手", model: { source: "site", id: "m" } }), "POST", "/api/agents/draft-persona", { name: "小助手", model: { source: "site", id: "m" } }],
  ["confirmProposal", () => routes.confirmProposal(ID, ID2), "POST", `/api/agents/${ID}/proposals/${ID2}/confirm`, undefined],
  ["confirmProposal (edits)", () => routes.confirmProposal(ID, ID2, { persona: "改过的" }), "POST", `/api/agents/${ID}/proposals/${ID2}/confirm`, { persona: "改过的" }],
  ["discardProposal", () => routes.discardProposal(ID, ID2), "POST", `/api/agents/${ID}/proposals/${ID2}/discard`, undefined],
  ["getRuns", () => routes.getRuns(), "GET", "/api/runs/latest", undefined],
  ["getRun", () => routes.getRun(ID), "GET", `/api/conversations/${ID}/run`, undefined],
  ["stopRun", () => routes.stopRun(ID, ID2), "POST", `/api/conversations/${ID}/runs/${ID2}/stop`, undefined],
  ["retryRun", () => routes.retryRun(ID, ID2), "POST", `/api/conversations/${ID}/runs/retry`, { runId: ID2 }],
  ["dismissRun", () => routes.dismissRun(ID), "POST", `/api/conversations/${ID}/runs/dismiss`, undefined],
  ["resetTopic", () => routes.resetTopic(ID), "POST", `/api/conversations/${ID}/topic`, undefined],
  // An Agent's reply in a group, and the stop for Agent-to-Agent talk (batch 2C)
  ["getGroupRuns", () => routes.getGroupRuns(ID), "GET", `/api/conversations/${ID}/runs`, undefined],
  ["dismissRun (a group's Agent)", () => routes.dismissRun(ID, ID2), "POST", `/api/conversations/${ID}/runs/dismiss`, { agentId: ID2 }],
  ["haltAgents", () => routes.haltAgents(ID), "POST", `/api/conversations/${ID}/agents/halt`, undefined],
  // Whispers (悄悄话): a conversation's, a page at a time, and the two answers
  ["listWhispers", () => routes.listWhispers(ID, { before: 11, limit: 100 }), "GET", `/api/conversations/${ID}/whispers?before=11&limit=100`, undefined],
  ["listWhispers (newest)", () => routes.listWhispers(ID), "GET", `/api/conversations/${ID}/whispers`, undefined],
  ["acceptWhisper", () => routes.acceptWhisper(ID), "POST", `/api/whispers/${ID}/accept`, undefined],
  ["declineWhisper", () => routes.declineWhisper(ID), "POST", `/api/whispers/${ID}/decline`, undefined],
  ["listProviders", () => routes.listProviders(), "GET", "/api/providers", undefined],
  ["createProvider", () => routes.createProvider({ name: "p", protocol: "gemini", baseUrl: "https://g.example", apiKey: "k-12345678" }), "POST", "/api/providers", { name: "p", protocol: "gemini", baseUrl: "https://g.example", apiKey: "k-12345678" }],
  ["patchProvider", () => routes.patchProvider(ID, { name: "q" }), "PATCH", `/api/providers/${ID}`, { name: "q" }],
  ["deleteProvider", () => routes.deleteProvider(ID), "DELETE", `/api/providers/${ID}`, undefined],
  ["testProvider", () => routes.testProvider(ID), "POST", `/api/providers/${ID}/test`, undefined],
  ["testProvider (model)", () => routes.testProvider(ID, "gpt-x"), "POST", `/api/providers/${ID}/test`, { model: "gpt-x" }],
  // One provider, several interfaces (design 2026-12-04 §10): the test through one interface, the two detections.
  ["testProvider (interface)", () => routes.testProvider(ID, undefined, "anthropic"), "POST", `/api/providers/${ID}/test`, { protocol: "anthropic" }],
  ["testProvider (model, interface)", () => routes.testProvider(ID, "gpt-x", "openai_chat"), "POST", `/api/providers/${ID}/test`, { model: "gpt-x", protocol: "openai_chat" }],
  ["createProvider (interfaces)", () => routes.createProvider({ name: "p", baseUrl: "https://r.example", apiKey: "k-12345678", interfaces: ["openai_chat", "anthropic"] }), "POST", "/api/providers", { name: "p", baseUrl: "https://r.example", apiKey: "k-12345678", interfaces: ["openai_chat", "anthropic"] }],
  ["detectInterfaces", () => routes.detectInterfaces({ baseUrl: "https://r.example", apiKey: "k-12345678" }), "POST", "/api/providers/detect", { baseUrl: "https://r.example", apiKey: "k-12345678" }],
  ["detectProviderInterfaces", () => routes.detectProviderInterfaces(ID, { baseUrl: "https://r.example/v2" }), "POST", `/api/providers/${ID}/detect`, { baseUrl: "https://r.example/v2" }],
  ["detectProviderInterfaces (as saved)", () => routes.detectProviderInterfaces(ID), "POST", `/api/providers/${ID}/detect`, undefined],
  ["listProviderModels", () => routes.listProviderModels(ID), "POST", `/api/providers/${ID}/models/list`, undefined],
  ["getUsage", () => routes.getUsage(), "GET", "/api/usage", undefined],
  ["getRecipients", () => routes.getRecipients(), "GET", "/api/site/recipients", undefined],
  ["getModels", () => routes.getModels(), "GET", "/api/models", undefined],
  // External Agents (wiring 2026-12-08 §1 EI-8): 重试 of an external Agent's failure in a social conversation names the Agent.
  ["retryRun (an Agent named)", () => routes.retryRun(ID, ID2, ID), "POST", `/api/conversations/${ID}/runs/retry`, { runId: ID2, agentId: ID }],
  // The connect card's routes (service contracts.ts: OWNER_PAIRINGS_PATH, ownerConfirm, externalAgentCreate, TestTurn, DISCONNECT_PATH).
  ["createPairing", () => routes.createPairing(), "POST", "/api/external/pairings", {}],
  ["createPairing (an Agent again)", () => routes.createPairing(ID), "POST", "/api/external/pairings", { agentId: ID }],
  ["getPairing", () => routes.getPairing("ABCD2345"), "GET", "/api/external/pairings/ABCD2345", undefined],
  ["confirmPairing", () => routes.confirmPairing("ABCD2345", { check: "048213" }), "POST", "/api/external/pairings/ABCD2345/confirm", { check: "048213" }],
  [
    "createExternalAgent",
    () => routes.createExternalAgent({ connectionId: ID, product: "claude_code", billing: "subscription", namePart: "coder", name: "代码助手" }),
    "POST",
    "/api/external/agents",
    { connectionId: ID, product: "claude_code", billing: "subscription", namePart: "coder", name: "代码助手" },
  ],
  ["startExternalTest", () => routes.startExternalTest(ID), "POST", `/api/external/agents/${ID}/test`, {}],
  ["getExternalTest", () => routes.getExternalTest(ID, ID2), "GET", `/api/external/agents/${ID}/test/${ID2}`, undefined],
  ["disconnectExternal", () => routes.disconnectExternal(ID), "POST", `/api/agents/${ID}/external/disconnect`, {}],
  // An Agent's look (形象, design 2026-12-07 §6): the owner's removal, 看图重写 and its save; anyone's report of the revision shown.
  ["deleteAgentLook", () => routes.deleteAgentLook(ID, 3), "DELETE", `/api/agents/${ID}/look?rev=3`, undefined],
  ["draftAgentLook", () => routes.draftAgentLook(ID), "POST", `/api/agents/${ID}/look/draft`, undefined],
  ["patchAgent (the look's description)", () => routes.patchAgent(ID, { lookDescription: "黑发", lookRevision: 3 }), "PATCH", `/api/agents/${ID}`, { lookDescription: "黑发", lookRevision: 3 }],
  ["reportAgentLook", () => routes.reportAgentLook(ID, { revision: 3, note: "不合适" }), "POST", `/api/agents/${ID}/look/report`, { revision: 3, note: "不合适" }],
];

describe("routes.js builds the service's method, path and body", () => {
  it.each(table)("%s", async (_name, call, method, path, body) => {
    await call();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(path);
    expect(init.method).toBe(method);
    expect(init.credentials).toBe("same-origin");
    if (body === undefined) {
      expect(init.body).toBeUndefined();
      expect(init.headers["Content-Type"]).toBeUndefined();
    } else {
      expect(JSON.parse(init.body)).toEqual(body);
      expect(init.headers["Content-Type"]).toBe("application/json");
    }
  });

  it("encodes path segments", async () => {
    await routes.getMessage("a/b", 1);
    expect(fetchMock.mock.calls[0][0]).toBe("/api/conversations/a%2Fb/messages/1");
    await routes.agentCard("a/b");
    expect(fetchMock.mock.calls[1][0]).toBe("/api/principals/agent-card/a%2Fb");
  });

  it("searchPrincipals passes an abort signal through, so a newer suggestion can end an older one", async () => {
    const controller = new AbortController();
    await routes.searchPrincipals("an", { signal: controller.signal });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/principals/search?q=an");
    expect(init.signal).toBe(controller.signal);
  });

  it("uploadAgentAvatar PUTs the raw image bytes to the Agent's avatar", async () => {
    const file = new File(["png"], "a.png", { type: "image/png" });
    await routes.uploadAgentAvatar(ID, file);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`/api/agents/${ID}/avatar`);
    expect(init).toMatchObject({ method: "PUT", credentials: "same-origin", body: file });
    expect(init.headers["Content-Type"]).toBe("image/png");
    await routes.uploadAgentAvatar(ID, new File(["?"], "a", { type: "" }));
    expect(fetchMock.mock.calls[1][1].headers["Content-Type"]).toBe("application/octet-stream");
  });
});

describe("a group's avatar routes", () => {
  it("uploadGroupAvatar PUTs the raw bytes; removeGroupAvatar DELETEs; both for the one conversation", async () => {
    const file = new File(["webp"], "avatar.webp", { type: "image/webp" });
    await routes.uploadGroupAvatar(ID, file);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`/api/conversations/${ID}/avatar`);
    expect(init).toMatchObject({ method: "PUT", credentials: "same-origin", body: file });
    expect(init.headers["Content-Type"]).toBe("image/webp");
    await routes.removeGroupAvatar(ID);
    expect(fetchMock.mock.calls[1][0]).toBe(`/api/conversations/${ID}/avatar`);
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ method: "DELETE" });
  });

  it("builds the versioned URL of a group's avatar", () => {
    expect(routes.groupAvatarUrl(ID)).toBe(`/api/conversations/${ID}/avatar`);
    expect(routes.groupAvatarUrl(ID, 0)).toBe(`/api/conversations/${ID}/avatar`);
    expect(routes.groupAvatarUrl(ID, 3)).toBe(`/api/conversations/${ID}/avatar?v=3`);
    expect(routes.groupAvatarUrl("a/b", 1)).toBe("/api/conversations/a%2Fb/avatar?v=1");
  });
});

describe("an Agent's look: its files and whether one is still mine to see", () => {
  it("the file of one size at one revision (the card's and the viewer's)", () => {
    expect(routes.agentLookUrl(ID, "card", 3)).toBe(`/api/agents/${ID}/look/card?rev=3`);
    expect(routes.agentLookUrl(ID, "full", 12)).toBe(`/api/agents/${ID}/look/full?rev=12`);
    expect(routes.agentLookUrl("a/b", "card", 1)).toBe("/api/agents/a%2Fb/look/card?rev=1");
  });

  it("lookStillShown HEADs the large file: 2xx yes, 404 no, anything else (or no answer) not known", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));
    await expect(routes.lookStillShown(ID, 3)).resolves.toBe(true);
    expect(fetchMock.mock.calls[0][0]).toBe(`/api/agents/${ID}/look/full?rev=3`);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: "HEAD", credentials: "same-origin" });
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(routes.lookStillShown(ID, 3)).resolves.toBe(false);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(routes.lookStillShown(ID, 3)).resolves.toBeNull();
    fetchMock.mockRejectedValueOnce(new TypeError("offline"));
    await expect(routes.lookStillShown(ID, 3)).resolves.toBeNull();
  });
});

describe("URL builders", () => {
  it("builds attachment and avatar URLs", () => {
    expect(routes.attachmentUploadUrl(ID)).toBe(`/api/conversations/${ID}/attachments`);
    expect(routes.attachmentUrl(ID)).toBe(`/api/attachments/${ID}`);
    expect(routes.pictureSmallUrl(ID)).toBe(`/api/pictures/${ID}/small`);
    expect(routes.avatarUrl(ID)).toBe(`/api/principals/${ID}/avatar`);
    expect(routes.avatarUrl(ID, 0)).toBe(`/api/principals/${ID}/avatar`);
    expect(routes.avatarUrl(ID, 3)).toBe(`/api/principals/${ID}/avatar?v=3`);
    expect(routes.myAvatarUploadUrl()).toBe("/api/me/avatar");
  });

  it("derives ws: or wss: from the page's own location", () => {
    vi.stubGlobal("location", { protocol: "http:", host: "127.0.0.1:5273" });
    expect(routes.socketUrl("t+1")).toBe("ws://127.0.0.1:5273/api/ws?ticket=t%2B1");
    vi.stubGlobal("location", { protocol: "https:", host: "family.example" });
    expect(routes.socketUrl("abc")).toBe("wss://family.example/api/ws?ticket=abc");
  });
});

describe("ApiError mapping", () => {
  it("maps {error, reason} bodies", async () => {
    fetchMock.mockResolvedValue(reply(403, { error: "cannot_send", reason: "blocked" }));
    const err = await request("POST", "/api/x", {}).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 403, code: "cannot_send", reason: "blocked" });
  });

  it("keeps the details the client shows: no_quota's resetsAt, provider_in_use's Agents", async () => {
    fetchMock.mockResolvedValueOnce(reply(402, { error: "no_quota", reason: "free_and_balance", resetsAt: "2026-11-16T16:00:00.000Z" }));
    await expect(request("POST", "/api/agents/draft-persona", {})).rejects.toMatchObject({ code: "no_quota", reason: "free_and_balance", resetsAt: "2026-11-16T16:00:00.000Z" });
    fetchMock.mockResolvedValueOnce(reply(409, { error: "provider_in_use", agents: [{ id: ID, name: "小助手" }, { id: 7 }, "x"] }));
    await expect(request("DELETE", `/api/providers/${ID2}`)).rejects.toMatchObject({ code: "provider_in_use", agents: [{ id: ID, name: "小助手" }] });
    fetchMock.mockResolvedValueOnce(reply(409, { error: "busy_run" }));
    const plain = await request("POST", "/api/x").catch((e) => e);
    expect(plain.resetsAt).toBeNull();
    expect(plain.agents).toBeNull();
  });

  it("keeps route_change's changes (design 2026-12-04 §6): only well-formed entries, each Agent as {id, name}, a destination or null", async () => {
    const from = { protocol: "anthropic", origin: "https://relay.example" };
    const to = { protocol: "openai_chat", origin: "https://relay.example" };
    fetchMock.mockResolvedValueOnce(
      reply(409, {
        error: "route_change",
        changes: [
          { model: "gpt-6-sol", agents: [{ id: ID, name: "Sol", extra: 1 }, { id: 7 }], from, to: { ...to, extra: true } },
          { model: "gone", agents: [{ id: ID2, name: "Two" }], from, to: null },
          { model: 5, agents: [] },
          "x",
        ],
      }),
    );
    const err = await request("PATCH", `/api/providers/${ID}`, {}).catch((e) => e);
    expect(err).toMatchObject({ status: 409, code: "route_change" });
    expect(err.changes).toEqual([
      { model: "gpt-6-sol", agents: [{ id: ID, name: "Sol" }], from, to },
      { model: "gone", agents: [{ id: ID2, name: "Two" }], from, to: null },
    ]);
    fetchMock.mockResolvedValueOnce(reply(409, { error: "busy_run" }));
    expect((await request("POST", "/api/x").catch((e) => e)).changes).toBeNull();
  });

  it("maps a body without a reason, including busy", async () => {
    fetchMock.mockResolvedValue(reply(503, { error: "busy" }));
    await expect(request("GET", "/api/search")).rejects.toMatchObject({ status: 503, code: "busy", reason: null });
  });

  it("falls back to unknown for a non-JSON error body", async () => {
    fetchMock.mockResolvedValue(new Response("<html>bad gateway</html>", { status: 502 }));
    await expect(request("GET", "/api/me")).rejects.toMatchObject({ status: 502, code: "unknown", reason: null });
  });

  it("maps a failed fetch to status 0 network_error", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    await expect(request("GET", "/api/me")).rejects.toMatchObject({ status: 0, code: "network_error" });
  });

  it("returns parsed JSON on success", async () => {
    fetchMock.mockResolvedValue(reply(201, { id: ID }));
    await expect(request("POST", "/api/conversations", {})).resolves.toEqual({ id: ID });
  });
});

describe("401 handler", () => {
  it("is called once per 401 and the ApiError is still thrown", async () => {
    const handler = vi.fn();
    setUnauthenticatedHandler(handler);
    fetchMock.mockImplementation(async () => reply(401, { error: "unauthenticated" }));
    await expect(request("GET", "/api/me")).rejects.toMatchObject({ status: 401, code: "unauthenticated" });
    expect(handler).toHaveBeenCalledTimes(1);
    await expect(request("GET", "/api/sync")).rejects.toBeInstanceOf(ApiError);
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("is not called for other errors, and a throwing handler does not replace the ApiError", async () => {
    const handler = vi.fn(() => {
      throw new Error("boom");
    });
    setUnauthenticatedHandler(handler);
    fetchMock.mockResolvedValue(reply(403, { error: "forbidden" }));
    await expect(request("GET", "/api/me")).rejects.toMatchObject({ code: "forbidden" });
    expect(handler).not.toHaveBeenCalled();
    fetchMock.mockResolvedValue(reply(401, { error: "unauthenticated" }));
    await expect(request("GET", "/api/me")).rejects.toMatchObject({ code: "unauthenticated" });
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

describe("the account a request is made for (T2 fix 3, S1)", () => {
  afterEach(() => {
    setAccount(null);
    setAccountChangedHandler(null);
  });

  it("is named on every request once the sign-in gate set it (X-Account), never on the gate's own reading of who is signed in", async () => {
    await routes.getSync();
    expect(fetchMock.mock.calls[0][1].headers["X-Account"]).toBeUndefined();
    setAccount("p-ann");
    await routes.getSync();
    await routes.catchUp({ [ID]: 4 });
    await routes.uploadAgentAvatar(ID, new File(["png"], "a.png", { type: "image/png" }));
    expect(fetchMock.mock.calls.slice(1).map(([, init]) => init.headers["X-Account"])).toEqual(["p-ann", "p-ann", "p-ann"]);
    await routes.getMe({ anyAccount: true });
    expect(fetchMock.mock.calls[4][1].headers["X-Account"]).toBeUndefined();
    setAccount(null);
    await routes.getSync();
    expect(fetchMock.mock.calls[5][1].headers["X-Account"]).toBeUndefined();
  });

  it("task TZ: every request says this browser's IANA zone (X-Time-Zone), the gate's own reading too; none when the browser says none", async () => {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    await routes.getMe({ anyAccount: true });
    setAccount("p-ann");
    await routes.getSync();
    await routes.uploadAgentAvatar(ID, new File(["png"], "a.png", { type: "image/png" }));
    expect(fetchMock.mock.calls.map(([, init]) => init.headers["X-Time-Zone"])).toEqual([zone, zone, zone]);
    // A browser in Tokyo, then one that moved to Los Angeles: the next request says the new zone.
    for (const tz of ["Asia/Tokyo", "America/Los_Angeles"]) {
      const spy = vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({ timeZone: tz });
      await routes.getSync();
      spy.mockRestore();
      expect(fetchMock.mock.calls.at(-1)[1].headers["X-Time-Zone"]).toBe(tz);
    }
    const none = vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({});
    await routes.getSync();
    none.mockRestore();
    expect(fetchMock.mock.calls.at(-1)[1].headers).not.toHaveProperty("X-Time-Zone");
  });

  it("task TZ: a page left open while its browser's zone changed tells the service the new zone (GET /api/me) before its next write — so the reply that write may start is in it; once, and never before a read", async () => {
    const at = (tz) => vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({ timeZone: tz });
    setAccount("p-ann");
    let spy = at("Asia/Tokyo");
    await routes.getSync();
    spy.mockRestore();
    // Landed in Los Angeles, the page still open: a read goes as it is; the next message is preceded by the start call that keeps the zone.
    spy = at("America/Los_Angeles");
    await routes.listMessages(ID);
    await routes.sendMessage(ID, { text: "到了", clientTxn: "tx_tz1" });
    await routes.sendMessage(ID, { text: "还在", clientTxn: "tx_tz2" });
    spy.mockRestore();
    const sent = fetchMock.mock.calls.map(([path, init]) => `${init.method} ${path} ${init.headers["X-Time-Zone"]}`);
    expect(sent).toEqual([
      "GET /api/sync?held= Asia/Tokyo",
      `GET /api/conversations/${ID}/messages America/Los_Angeles`,
      "GET /api/me America/Los_Angeles",
      `POST /api/conversations/${ID}/messages America/Los_Angeles`,
      `POST /api/conversations/${ID}/messages America/Los_Angeles`,
    ]);
    // A page that never made a start call (nothing told yet), or another account's page: nothing before its writes.
    setAccount("p-bob");
    fetchMock.mockClear();
    spy = at("Europe/Paris");
    await routes.sendMessage(ID, { text: "hi", clientTxn: "tx_tz3" });
    spy.mockRestore();
    setAccount(null);
    expect(fetchMock.mock.calls.map(([path, init]) => `${init.method} ${path}`)).toEqual([`POST /api/conversations/${ID}/messages`]);
  });

  it("an answer for another account (409 account_changed) reaches the handler and never settles: nothing of it is returned, no error either", async () => {
    const handler = vi.fn();
    setAccount("p-ann");
    setAccountChangedHandler(handler);
    fetchMock.mockResolvedValue(reply(409, { error: "account_changed" }));
    let settled = false;
    routes.catchUp({ [ID]: 4 }).then(
      () => (settled = true),
      () => (settled = true),
    );
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    // Any other 409 is an ordinary error.
    fetchMock.mockResolvedValue(reply(409, { error: "busy_run" }));
    await expect(routes.getSync()).rejects.toMatchObject({ status: 409, code: "busy_run" });
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

describe("uploadAttachment (XMLHttpRequest)", () => {
  let xhrs;
  class FakeXhr {
    constructor() {
      this.upload = {};
      this.headers = {};
      this.aborted = false;
      xhrs.push(this);
    }
    open(method, url) {
      this.method = method;
      this.url = url;
    }
    setRequestHeader(name, value) {
      this.headers[name] = value;
    }
    send(body) {
      this.body = body;
    }
    abort() {
      this.aborted = true;
      this.onabort?.();
    }
    answer(status, body) {
      this.status = status;
      this.responseText = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
      this.onload();
    }
  }
  beforeEach(() => {
    xhrs = [];
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
  });
  const pick = () => new File(["hello"], "报告.pdf", { type: "application/pdf" });

  it("POSTs multipart with one part named file, no Content-Type, and reports progress", async () => {
    const onProgress = vi.fn();
    const sent = routes.uploadAttachment(ID, pick(), { onProgress });
    const [xhr] = xhrs;
    expect(xhr).toMatchObject({ method: "POST", url: `/api/conversations/${ID}/attachments` });
    // And this browser's zone (task TZ), as on every request.
    expect(xhr.headers).toEqual({ Accept: "application/json", "X-Time-Zone": Intl.DateTimeFormat().resolvedOptions().timeZone });
    expect(xhr.body).toBeInstanceOf(FormData);
    expect([...xhr.body.keys()]).toEqual(["file"]);
    expect(xhr.body.get("file").name).toBe("报告.pdf");
    xhr.upload.onprogress({ lengthComputable: true, loaded: 1, total: 4 });
    xhr.upload.onprogress({ lengthComputable: false, loaded: 2, total: 0 });
    expect(onProgress.mock.calls).toEqual([[0.25]]);
    xhr.answer(201, { id: ID2, name: "报告.pdf", size: 5, inline: false });
    await expect(sent).resolves.toEqual({ id: ID2, name: "报告.pdf", size: 5, inline: false });
  });

  it("maps error bodies like request(), including reason", async () => {
    const sent = routes.uploadAttachment(ID, pick());
    xhrs[0].answer(413, { error: "too_large", reason: "quota" });
    await expect(sent).rejects.toMatchObject({ status: 413, code: "too_large", reason: "quota" });
    const plain = routes.uploadAttachment(ID, pick());
    xhrs[1].answer(502, "<html>bad gateway</html>");
    await expect(plain).rejects.toMatchObject({ status: 502, code: "unknown" });
  });

  it("a network failure is status 0 network_error; aborting is code aborted (also when already aborted)", async () => {
    const failed = routes.uploadAttachment(ID, pick());
    xhrs[0].onerror();
    await expect(failed).rejects.toMatchObject({ status: 0, code: "network_error" });
    const controller = new AbortController();
    const sent = routes.uploadAttachment(ID, pick(), { signal: controller.signal });
    controller.abort();
    expect(xhrs[1].aborted).toBe(true);
    await expect(sent).rejects.toMatchObject({ status: 0, code: "aborted" });
    await expect(routes.uploadAttachment(ID, pick(), { signal: controller.signal })).rejects.toMatchObject({ code: "aborted" });
    expect(xhrs).toHaveLength(2);
  });

  it("putAgentLook PUTs the raw picture with its own type (plain bytes when it says none), reporting progress, mapped like request()", async () => {
    const onProgress = vi.fn();
    const look = new File(["webp"], "look.webp", { type: "image/webp" });
    const sent = routes.putAgentLook(ID, look, { onProgress });
    const [xhr] = xhrs;
    expect(xhr).toMatchObject({ method: "PUT", url: `/api/agents/${ID}/look`, body: look });
    expect(xhr.headers["Content-Type"]).toBe("image/webp");
    xhr.upload.onprogress({ lengthComputable: true, loaded: 3, total: 4 });
    expect(onProgress.mock.calls).toEqual([[0.75]]);
    xhr.answer(200, { look: { revision: 1 } });
    await expect(sent).resolves.toEqual({ look: { revision: 1 } });
    const refused = routes.putAgentLook(ID, new File(["?"], "x", { type: "" }));
    expect(xhrs[1].headers["Content-Type"]).toBe("application/octet-stream");
    xhrs[1].answer(400, { error: "image_too_large" });
    await expect(refused).rejects.toMatchObject({ status: 400, code: "image_too_large" });
  });

  it("a 401 reaches the unauthenticated handler", async () => {
    const handler = vi.fn();
    setUnauthenticatedHandler(handler);
    const sent = routes.uploadAttachment(ID, pick());
    xhrs[0].answer(401, { error: "unauthenticated" });
    await expect(sent).rejects.toMatchObject({ status: 401 });
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
