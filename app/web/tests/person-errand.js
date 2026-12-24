import { vi } from "vitest";
import { screen } from "@testing-library/react";
import { A1, AG1, BO, MODELS, ME_ID, PRINCIPALS, agentConv, agentOf, agentPrincipal, syncOf, usageOf, wire } from "./fixtures.js";
import { NOW, click, openApp } from "./harness.jsx";

export const H = 3600_000;
export const DB = "00000000-0000-4000-8000-000000006003"; // my own chat with BO, my friend
export const AGB = "00000000-0000-4000-8000-0000000000b6"; // BO's Agent 小帮手 (X, when I am P)
export const S = "00000000-0000-4000-8000-000000006001"; // P (me) with BO's AGB
export const SA = "00000000-0000-4000-8000-000000006002"; // ANN (P) with my AG1, as I (A) watch it
export const E1 = "00000000-0000-4000-8000-00000000e601";
export const E0 = "00000000-0000-4000-8000-00000000e600"; // an earlier card in the same S
export const QUESTION = "小周你好，阿波想问你这周末要不要一起去旅行？";

export function personFixtures({ canSend, status = { close: null } } = {}) {
  /** S's `errand` for a person errand (the wire of etp-P2-report "Exact wire shapes"), me the person asked. */
  const personErrand = (fields = {}) => ({
    id: E1,
    state: "open",
    initiatorId: AGB,
    targetId: ME_ID,
    nextSide: null,
    idle: false,
    listening: false,
    ...status,
    targetKind: "person",
    ownerId: BO,
    ownerName: "阿波",
    agentName: "小帮手",
    expiresAt: new Date(NOW + 72 * H).toISOString(),
    ...fields,
  });
  /** S as P (me) reads it: P and X speak, A (BO) watches. */
  const sOf = (fields = {}) => ({
    id: S,
    type: "agent_social",
    title: null,
    myRole: "speaker",
    closed: false,
    canSend: canSend ?? { ok: true },
    social: { participants: [ME_ID, AGB], agents: [{ id: AGB, ownerId: BO }] },
    members: [
      { id: ME_ID, role: "speaker", isCreator: false },
      { id: AGB, role: "speaker", isCreator: false },
      { id: BO, role: "observer", isCreator: false },
    ],
    lastSeq: 1,
    readSeq: 1,
    unread: 0,
    errand: personErrand(),
    ...fields,
  });
  return { personErrand, sOf };
}

export const PEOPLE = [...PRINCIPALS, { ...agentPrincipal(AGB, "bo.helper", "小帮手"), ownerId: BO }, { ...agentPrincipal(AG1), ownerId: ME_ID }];
export const opening = (seq = 1, id = E1, text = QUESTION) => wire(S, seq, AGB, text, { errand: { id }, errandReplyOf: id });

export function baseApi(over = {}) {
  return {
    getModels: vi.fn(async () => MODELS),
    listProviders: vi.fn(async () => ({ providers: [] })),
    getUsage: vi.fn(async () => usageOf()),
    listAgents: vi.fn(() => new Promise(() => {})),
    getAgentContacts: vi.fn(async () => ({ policy: "ask", picked: false, picks: [], rows: [], conversations: [] })),
    declineErrand: vi.fn(async () => ({ ok: true })),
    endErrand: vi.fn(async () => ({ ok: true })),
    withdrawErrand: vi.fn(async () => ({ ok: true })),
    sendErrandNow: vi.fn(async () => ({ outcome: "posted", card: null })),
    ...over,
  };
}

/** The app with S in my list, as P; S opened. `env.convs` is what a later fetch of S answers; `others`: my other conversations. */
export async function openPersonChat(conv, messages = [opening()], { api = {}, others = [] } = {}) {
  const env = { convs: [conv, ...others] };
  const app = await openApp({
    sync: () => ({ ...syncOf([agentConv(A1, AG1), ...env.convs], messages, PEOPLE), social: { enabled: true } }),
    api: baseApi(api),
    handlers: { agents: () => ({ agents: [agentOf(AG1, { model: { source: "site", id: "free-1" } })] }), models: () => MODELS },
  });
  await click(screen.getByText("小帮手", { selector: ".list-col .row-name" }));
  return { ...app, env };
}
