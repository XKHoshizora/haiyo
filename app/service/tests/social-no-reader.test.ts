import { afterEach, describe, expect, it } from "vitest";
import { api, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON, seedSocial } from "./helpers/social.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

// Plan A3b (design §2, §8 test 4): a social conversation has no reader position. Nobody sees how far the Agent (or its owner)
// has read, and no read of the owner's is announced to the visitor.
const { app } = useApp({ env: SITE_ENV, config: SOCIAL_ON, agentWorker: false });
afterEach(closeAllSockets);

/** Whether any object at any depth carries a position of someone else's (the Agent's or the other side's). */
const hasPosition = (value: unknown): boolean => {
  if (Array.isArray(value)) return value.some(hasPosition);
  if (value && typeof value === "object") return Object.entries(value).some(([k, v]) => k === "peerReadSeq" || k === "agentReadSeq" || hasPosition(v));
  return false;
};

describe("no peer read position in a social conversation", () => {
  it("the visitor and the owner see only their own position on the socket and in sync", async () => {
    const owner = await signUp(app, "nrowner");
    const v = await signUp(app, "nrvisitor");
    const agent = (await mustCreateAgent(app, owner, { handle: "nrbot" })) as { id: string };
    const { conversationId: conv } = await seedSocial(app, { owner, agentId: agent.id, visitor: v });
    expect((await api(app, v, "POST", `/api/conversations/${conv}/messages`, { text: "hi", clientTxn: "nr1" })).status).toBe(201);
    const visitorSocket = await connect(app, v);
    const ownerSocket = await connect(app, owner);
    const before = visitorSocket.events.length;
    // The owner reads everything, twice (the second moves nothing).
    const read = await api(app, owner, "POST", `/api/conversations/${conv}/read`, { seq: 2 });
    expect(read).toMatchObject({ status: 200, json: { readSeq: 2 } });
    expect((await api(app, owner, "POST", `/api/conversations/${conv}/read`, { seq: 2 })).status).toBe(200);
    // Both sockets have seen the following message before we count. The owner's repeated read is silent and
    // neither party gets the other's marker, even though both positions happen to be the same number.
    expect((await api(app, v, "POST", `/api/conversations/${conv}/read`, { seq: 2 })).status).toBe(200);
    expect((await api(app, v, "POST", `/api/conversations/${conv}/messages`, { text: "again", clientTxn: "nr2" })).status).toBe(201);
    await ownerSocket.next((e) => e.type === "message");
    await visitorSocket.next((e) => e.type === "message" && e.message.text === "again");
    for (const [s, reader] of [[visitorSocket, v], [ownerSocket, owner]] as const) {
      const reads = s.events.filter((e) => e.type === "read");
      expect(reads.length).toBe(1);
      expect(reads[0]?.principalId === reader.id && reads[0]?.conversationId === conv && reads[0]?.seq === 2).toBe(true);
    }
    expect(visitorSocket.events.length).toBeGreaterThan(before);
    // Reads: the visitor's own position, no one else's.
    const sync = (await api(app, v, "GET", "/api/sync")).json;
    const entry = sync.conversations.find((c: { id: string }) => c.id === conv);
    expect(entry).toMatchObject({ readSeq: 2 });
    expect("peerReadSeq" in entry).toBe(false);
    for (const [label, body] of [
      ["sync", sync],
      ["one conversation", (await api(app, v, "GET", `/api/conversations/${conv}`)).json],
      ["members", (await api(app, v, "GET", `/api/conversations/${conv}/members`)).json],
      ["history", (await api(app, v, "GET", `/api/conversations/${conv}/messages`)).json],
      ["catch-up", (await api(app, v, "POST", "/api/sync/catchup", { positions: { [conv]: 0 } })).json],
    ] as const) {
      expect([label, hasPosition(body)]).toEqual([label, false]);
    }
    // The owner's own entry is theirs: their readSeq, still no peer's.
    const ours = (await api(app, owner, "GET", "/api/sync")).json.conversations.find((c: { id: string }) => c.id === conv);
    expect(ours).toMatchObject({ readSeq: 2 });
    expect("peerReadSeq" in ours).toBe(false);
  });
});
