import { expect } from "@playwright/test";
import { sendApi } from "./accounts.mjs";
import { settleNames } from "./db.mjs";
import { modelStub } from "./model-stub.mjs";

/** Let the first exchange and naming finish before scripting the errand. */
export async function prepareErrand(ann, bo, x, y) {
  expect((await bo.request.put(`/api/agents/${y.id}/contact-policy`, { data: { policy: "contacts", picked: false, picks: [] } })).status()).toBe(200);
  // History on the pair (resolver ruling R-c): A has written in A's own social conversation with Y, so 阿默 by name is strong.
  const added = await ann.request.post("/api/agent-contacts", { data: { agentId: y.id } });
  expect(added.status()).toBe(201);
  const social = (await added.json()).conversationId;
  await sendApi(ann, social, "你好");
  // Y's ordinary reply there takes the stub's default answer; nothing is scripted until it is stored (and the stub is quiet after it).
  await expect
    .poll(
      async () => ((await (await ann.request.get(`/api/conversations/${social}/messages`)).json()).messages ?? []).some((m) => m.senderId === y.id && m.kind === "text"),
      { message: "Y's reply to 你好 in A's social conversation with Y", timeout: 30_000 },
    )
    .toBe(true);
  await modelStub.quiet(4_000);
  // The four names as old as the in-process walk makes them (errands-ring1-walks `settle()`). Not needed for matching any more (the
  // 7-day rename rule was removed 2026-12-05); kept so both walks see the same rows.
  expect(await settleNames([ann.id, bo.id, x.id, y.id])).toBe(4);
}
