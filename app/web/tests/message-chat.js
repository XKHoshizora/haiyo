import { vi } from "vitest";
import { screen } from "@testing-library/react";
import { A1, AG1, MODELS, PRINCIPALS, agentConv, agentOf, agentPrincipal, syncOf } from "./fixtures.js";
import { click, openApp } from "./harness.jsx";

export async function openReplyChat(messages) {
  const record = agentOf(AG1, { model: { source: "site", id: "free-1" } });
  const lastSeq = messages.reduce((max, m) => Math.max(max, m.seq), 0);
  const conversation = agentConv(A1, AG1, { lastSeq, readSeq: lastSeq });
  const app = await openApp({
    sync: () => syncOf([conversation], messages, [...PRINCIPALS, agentPrincipal()]),
    handlers: { agents: () => ({ agents: [record] }), agent: () => record, models: () => MODELS },
    api: { listProviders: vi.fn(async () => ({ providers: [] })) },
  });
  await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
  return app;
}
export const row = (seq) => document.querySelector(`ol.messages li[data-msg="m${seq}"]`);

export const SITE_FREE = { source: "site", id: "free-1" };

export async function openCardChat(messages, api, social = { enabled: true }, fields = {}) {
  const record = agentOf(AG1, { model: SITE_FREE });
  const lastSeq = messages.reduce((max, m) => Math.max(max, m.seq), 0);
  const conversation = agentConv(A1, AG1, { lastSeq, readSeq: lastSeq, agent: { paused: false, deleted: false }, canSend: { ok: true }, ...fields });
  const app = await openApp({
    sync: () => ({ ...syncOf([conversation], messages, [...PRINCIPALS, agentPrincipal()]), social }),
    api,
    handlers: { agents: () => ({ agents: [record] }), agent: () => record, run: () => ({ run: null }), models: () => MODELS },
  });
  await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
  return app;
}
