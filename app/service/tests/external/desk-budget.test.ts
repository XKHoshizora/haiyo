import { expect, it } from "vitest";
import { SITE_ENV } from "../helpers/agents.ts";
import { useApp } from "../helpers/harness.ts";
import { ownerChatKit } from "../helpers/owner-chat.ts";

// Exercise the production budgets. The ordinary harness scale is high enough to hide four busy windows competing with Stop.
const { app, db } = useApp({ env: { ...SITE_ENV, EXTERNAL: JSON.stringify({ enabled: true }), RATE_LIMIT_SCALE: "1" }, agentWorker: false });
const { call, person, pair, agentOn, signed } = ownerChatKit(app, db, "bd");

it("four busy chats spend all 120 reads without spending a stop, withdrawal or fresh resend", async () => {
  const owner = await person();
  const pc = await pair(owner);
  const agent = await agentOn(owner, pc, { ownerChat: true });
  const base = `/api/conversations/${agent.conversationId}`;
  const desk = (fields: object) => signed("/api/connector/chat/desk", pc, { agentId: agent.id, mode: "ask", ...fields });
  const send = (clientTxn: string) => call(owner, "POST", base + "/messages", { text: "1", clientTxn, fresh: true });
  await desk({ enabled: true, counter: 1 });
  const first = await send("one");
  await send("two");
  await desk({ take: true, epoch: 1 });
  const read = () => call(owner, "GET", base + "/desk?seqs=" + first.json.message.seq);
  for (let beat = 0; beat < 30; beat++) {
    for (let window = 0; window < 4; window++) expect((await read()).status).toBe(200);
  }
  expect((await read()).status).toBe(429);
  expect((await call(owner, "POST", base + "/desk/stop", { requestId: "one" })).status).toBe(200);
  expect((await call(owner, "POST", base + "/desk/withdraw", { requestId: "two" })).status).toBe(200);
  expect((await send("fresh")).status).toBe(201);
}, 30_000);
