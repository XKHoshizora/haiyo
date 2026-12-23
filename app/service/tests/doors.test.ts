import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, expect, it } from "vitest";
import { pairingCheck } from "../src/agents/external/contracts.ts";
import { stampDeadlines } from "../src/agents/external/sweep.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { appendSystem } from "../src/conversations/system.ts";
import { deliver, storeAskNames } from "../src/errands/deliver.ts";
import { recordAccepted } from "../src/errands/opening.ts";
import { addDelivery } from "../src/errands/store.ts";
import { exactTs } from "../src/memory/write.ts";
import type { ModelEvent, ModelGateway } from "../src/models/gateway.ts";
import { hermetic } from "./errands-b-config.ts";
import { api, befriend, group as makeGroup, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { refuseFinal, seedDone, seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";
import { ADMIN_ENV, ADMIN_ORIGIN, clearOperators, enrolledOwner, type Owner } from "./helpers/operators.ts";
import { providerBody } from "./helpers/providers.ts";
import { shapeKeys } from "./helpers/shape.ts";
import { seedSocial } from "./helpers/social.ts";

/**
 * NOBODY GETS IN BY AN ID. Every route that takes one is asked for a real thing by whoever it is not for, and must answer exactly as it
 * answers for an id that does not exist: the same status, the same body, nothing changed in any table. Where the design answers somebody
 * else differently on purpose, the row says what it answers and why.
 *
 * TO ADD A ROUTE: one row in DOORS, under its method and url. Its first part is the request as the page would send it, each id written as
 * the kind of thing it names (`the.group`); what is no path parameter goes into the body, or the query of a GET and a DELETE. If the thing
 * is of a new kind, `world()` makes one and says who besides its owner may reach it. The first test fails until the row is there.
 */
/** What the models say, at once, whoever calls them; the providers list the one. */
const models: ModelGateway = {
  async *stream(): AsyncGenerator<ModelEvent> {
    yield { type: "text", delta: "a persona" };
    yield { type: "finish", usage: null, truncated: false, toolCalls: [], assistant: [] };
  },
  listModels: async () => ["hush-model"],
};
const { blobs } = useProbeBlobs("af-doors-");
const ON = {
  ...SITE_ENV,
  ...ADMIN_ENV,
  EXTERNAL: JSON.stringify({ enabled: true, cloud: ["claude_app", "chatgpt", "grok"] }),
  ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }),
  MEMORY: JSON.stringify({ learn: { manner: "on", mannerAt: { complaint: 0.7, wish: 0.6, form: 0.7, persona: 0.5 } } }),
  CHAT_CHOICES: "on",
  ATTACHMENTS_PER_MESSAGE: "10",
};
const { app, db } = useApp({
  ...hermetic(ON, { social: { enabled: true }, friends: { groups: true } } as never),
  agentWorker: false,
  blobs,
  models,
  providerProbe: { test: async () => {}, listModels: async () => ["hush-model"] },
});
afterEach(() => clearOperators(db));

// ---------- who asks, and for what

/** Those who are not the thing's owner; `member` is still in the owner's group, the others were never in it or are out of it. */
const ASKERS = ["stranger", "left", "removed", "blocked", "member"] as const;
type Asker = (typeof ASKERS)[number];
/** One thing of a kind: its id, and who besides its owner may reach it (nothing is asked of them there, unless the row says `but`). */
interface Thing {
  id: string;
  known: readonly Asker[];
}
const thing = (id: string, ...known: Asker[]): Thing => ({ id, known });

/** In a request, the id of a thing of this kind (`the.group`). */
class The {
  constructor(readonly kind: string) {}
}
const the = new Proxy({} as Record<string, The>, { get: (_, kind) => new The(String(kind)) });
type Request = Record<string, unknown>;

interface Options {
  /** What it answers somebody who may know of the thing and still may not do this, or whom the design lets: the status, and why. */
  but?: Partial<Record<Asker, readonly [status: number, why: string]>>;
  /** The body is these bytes, not JSON. */
  raw?: () => Promise<{ type: string; payload: Buffer }>;
  /** Whom it is for, when that is not the owner. */
  by?: "mate" | "passer";
  /** It answers everybody the same, its owner too: why. */
  same?: string;
  /** Asked by its owner after everything else: it ends what other rows need. */
  last?: true;
  /** The askers take turns: the site runs only a few of these at once, and more are told it is busy. */
  inTurn?: true;
}
const all = (status: number, why: string): Options["but"] => Object.fromEntries(ASKERS.map((a) => [a, [status, why] as const]));
const picture = async () => ({ type: "image/png", payload: await plainPng(12, 16) });
const file = async () => ({ type: MULTIPART, payload: multipart([{ name: "file", filename: "a.txt", type: "text/plain", data: "a" }]) });

/** A value the request needs that is no id (a message's number, a card's version), read from the world. */
const now = (key: keyof World["values"]) => (w: World) => w.values[key];

// ---------- the table

const NOT_THE_CREATOR = "a member knows the group; only whoever made it may change it";
const NOT_THEIR_AGENT = "a member sees the Agent there; only its owner, or the group's creator, may do this to it";

const DOORS: Record<string, readonly [Request, Options?]> = {
  // People.
  "GET /api/principals/agent-card/:id": [{ id: the.openAgent }, { by: "mate" }],
  "PUT /api/principals/:id/remark": [{ id: the.named, remark: "x" }, { but: all(200, "whoever has a person's id may note a name for them, seen by nobody else") }],
  "GET /api/principals/:id/avatar": [{ id: the.named }, { but: all(200, "a person's picture is for everybody signed in, an Agent's for whoever shares a conversation with it") }],
  "GET /api/friend-requests/:id": [{ id: the.request }],
  "POST /api/friend-requests/:id/accept": [{ id: the.request }],
  "POST /api/friend-requests/:id/reject": [{ id: the.request }],
  "POST /api/friend-requests/:id/withdraw": [{ id: the.request }, { by: "passer" }],
  "DELETE /api/blocks/:principalId": [{ principalId: the.someone }, { same: "taking off a block that is not there is no news to anybody" }],
  "DELETE /api/bars/:personId": [{ personId: the.barred }],

  // The Agent: its owner's.
  "GET /api/agents/:id": [{ id: the.agent }],
  // (A model off the shelf writes only for the owner of an Agent that has it.)
  "POST /api/agents/draft-persona": [{ name: "x", model: { source: "site", id: "thinker" }, agentId: the.agent }],
  "PATCH /api/agents/:id": [{ id: the.agent, intro: "x" }],
  "PATCH /api/agents/:id (onto a provider)": [{ id: the.agent, model: { source: "provider", providerId: the.provider, model: "hush-model" } }],
  "POST /api/agents (on a provider)": [{ namePart: "by_door", name: "x", model: { source: "provider", providerId: the.provider, model: "hush-model" } }],
  "POST /api/agents/:id/pause": [{ id: the.agent }, { last: true }],
  "POST /api/agents/:id/resume": [{ id: the.agent }, { last: true }],
  "DELETE /api/agents/:id": [{ id: the.openAgent }, { last: true }],
  "GET /api/agents/:id/activity": [{ id: the.agent }],
  "PUT /api/agents/:id/appellations/:principalId": [{ id: the.agent, principalId: the.friend, appellation: "x" }],
  "DELETE /api/agents/:id/appellations/:principalId": [{ id: the.agent, principalId: the.friend }],
  "POST /api/agents/:id/proposals/:proposalId/confirm": [{ id: the.agent, proposalId: the.proposal }],
  "POST /api/agents/:id/proposals/:proposalId/discard": [{ id: the.agent, proposalId: the.proposal }],
  "POST /api/agents/:id/persona-facts/:seq": [{ id: the.agent, seq: now("personaCard"), move: false }],
  "PUT /api/agents/:id/avatar": [{ id: the.agent }, { raw: picture }],
  "POST /api/agents/:id/look/from-message": [{ id: the.agent, conversationId: the.ownChat, seq: 1 }],
  "POST /api/agents/:id/look/draft": [{ id: the.agent }],
  "POST /api/agents/:id/look/report": [{ id: the.look, revision: 1 }, { by: "mate" }],
  "GET /api/agents/:id/look/:size": [{ id: the.look, size: "card", rev: now("lookRevision") }],
  "PUT /api/agents/:id/look": [{ id: the.agent }, { raw: picture }],
  "DELETE /api/agents/:id/look": [{ id: the.agent, rev: now("lookRevision") }, { last: true }],

  // One the site's operator turned off: its owner is answered, and to everybody else it is gone, who sits with it in a group too.
  "GET /api/agents/:id/look/:size (one turned off)": [{ id: the.turnedOff, size: "card", rev: now("lookRevision") }],
  "POST /api/agent-contacts/open (one turned off)": [{ agentId: the.turnedOff }],
  "POST /api/conversations/:id/messages (to one turned off)": [{ id: the.turnedOffChat, text: "x", clientTxn: "door-6" }],

  // What it remembers.
  "GET /api/agents/:id/memory": [{ id: the.agent }],
  "GET /api/agents/:id/learned": [{ id: the.agent }],
  "POST /api/agents/:id/manners/:mannerId/confirm": [{ id: the.agent, mannerId: the.manner }],
  "DELETE /api/agents/:id/manners/:mannerId": [{ id: the.agent, mannerId: the.manner }],
  "POST /api/agents/:id/memory/notes": [{ id: the.agent, text: "x" }],
  "PATCH /api/agents/:id/memory/notes/:noteId": [{ id: the.agent, noteId: the.note, text: "x" }],
  "DELETE /api/agents/:id/memory/notes/:noteId": [{ id: the.agent, noteId: the.note }],
  "POST /api/agents/:id/memory/hearsay/:hearsayId/confirm": [{ id: the.agent, hearsayId: the.hearsay }],
  "DELETE /api/agents/:id/memory/hearsay/:hearsayId": [{ id: the.agent, hearsayId: the.hearsay }],
  "POST /api/agents/:id/memory/changes/:changeId/confirm": [{ id: the.agent, changeId: the.change }],
  "POST /api/agents/:id/memory/changes/:changeId/discard": [{ id: the.agent, changeId: the.change }],
  "POST /api/agents/:id/memory/changes/:changeId/undo": [{ id: the.agent, changeId: the.change }],
  "PATCH /api/memory/notes/:id": [{ id: the.ownNote, text: "x" }],
  "DELETE /api/memory/notes/:id": [{ id: the.ownNote }],

  // Whom it deals with.
  "GET /api/agents/:id/contacts": [{ id: the.agent }],
  "PUT /api/agents/:id/contact-policy": [{ id: the.agent, policy: "ask", picked: false, picks: [], dryRun: true }],
  "POST /api/agent-contacts/open": [{ agentId: the.openAgent }, { by: "mate" }],
  "POST /api/agent-contacts": [{ agentId: the.openAgent }, { by: "mate" }],
  "POST /api/agent-contacts/:agentId/:subjectId/approve": [{ agentId: the.agent, subjectId: the.friend }],
  "POST /api/agent-contacts/:agentId/:subjectId/decline": [{ agentId: the.agent, subjectId: the.friend }],
  "DELETE /api/agent-contacts/:agentId/:subjectId": [{ agentId: the.agent, subjectId: the.friend }, { last: true }],
  "GET /api/agents/:id/friends": [{ id: the.agent }],
  "POST /api/agent-friends": [{ agentId: the.yours, with: the.agent }],
  "POST /api/agent-friends/:id/approve": [{ id: the.asked }],
  "POST /api/agent-friends/:id/decline": [{ id: the.asked }],
  "POST /api/agent-friends/:id/withdraw": [{ id: the.friendship }],
  "POST /api/agent-friends/:id/pause": [{ id: the.friendship }],
  "POST /api/agent-friends/:id/resume": [{ id: the.friendship }],
  "DELETE /api/agent-friends/:id": [{ id: the.friendship }, { last: true }],
  "POST /api/reports": [{ agentId: the.face, reason: "spam" }, { by: "mate" }],
  "POST /api/reports/content (a person)": [{ kind: "person", personId: the.met, reason: "spam" }, { by: "mate" }],
  "POST /api/reports/content (a group)": [{ kind: "group", conversationId: the.group, reason: "spam" }],
  "POST /api/reports/content (a message)": [{ kind: "message", conversationId: the.direct, seq: now("mateSaid"), attach: true, reason: "spam" }],

  // Conversations: a group, an Agent's own chat, two people's, a friend's with the Agent, two Agents', a group of Agents, an outside Agent's.
  "POST /api/conversations": [{ title: "x", memberIds: [the.friend], agentIds: [the.yours] }],
  "POST /api/conversations (with an Agent)": [{ title: "x", memberIds: [], agentIds: [the.yours, the.agent] }],
  "GET /api/conversations/:id": [{ id: the.conversation }],
  "POST /api/sync/catchup": [{ positions: new Map([[the.conversation, 0]]) }],
  "PUT /api/conversations/:id/mute": [{ id: the.conversation, muted: true }],
  "PATCH /api/conversations/:id": [{ id: the.conversation, title: "x" }, { but: { member: [403, NOT_THE_CREATOR] } }],
  "GET /api/conversations/:id/avatar": [{ id: the.conversation }],
  "PUT /api/conversations/:id/avatar": [{ id: the.conversation }, { raw: picture, but: { member: [403, NOT_THE_CREATOR] } }],
  "DELETE /api/conversations/:id/avatar": [{ id: the.conversation }, { but: { member: [403, NOT_THE_CREATOR] }, last: true }],
  "GET /api/conversations/:id/members": [{ id: the.conversation }],
  "POST /api/conversations/:id/members": [{ id: the.conversation, principalId: the.yours }],
  "POST /api/conversations/:id/members (somebody else's Agent)": [{ id: the.conversation, principalId: the.external }],
  "POST /api/conversations/:id/join": [{ id: the.conversation }],
  "POST /api/conversations/:id/members/:principalId/remove": [{ id: the.group, principalId: the.seat, keepAgents: false }, { last: true }],
  "DELETE /api/conversations/:id/members/:principalId": [{ id: the.group, principalId: the.seat }, { last: true }],
  "GET /api/conversations/:id/messages": [{ id: the.conversation }],
  "GET /api/conversations/:id/messages/:seq": [{ id: the.conversation, seq: 1 }],
  "GET /api/conversations/:id/sent/:clientTxn": [{ id: the.conversation, clientTxn: the.txn }],
  "GET /api/conversations/:id/search": [{ id: the.conversation, q: "hush" }, { inTurn: true }],
  "POST /api/conversations/:id/messages": [{ id: the.conversation, text: "x", clientTxn: "door-1" }],
  "POST /api/conversations/:id/messages (a file)": [{ id: the.group, attachmentId: the.upload, clientTxn: "door-2" }],
  "POST /api/conversations/:id/messages (to an errand)": [{ id: the.errandChat, text: "x", errandReplyOf: the.personErrand, clientTxn: "door-3" }, { by: "mate" }],
  "POST /api/conversations/:id/albums": [{ id: the.group, attachmentIds: [the.albumOne, the.albumTwo], clientTxn: "door-4" }],
  "POST /api/conversations/:id/messages/:seq/recall": [{ id: the.conversation, seq: now("said") }, { but: { member: [403, "a member reads the message; only whoever wrote it may take it back"] } }],
  "POST /api/conversations/:id/messages/:seq/card": [{ id: the.conversation, seq: now("said"), option: 0, clientTxn: "door-5" }],
  "POST /api/conversations/:id/read": [{ id: the.conversation, seq: 1 }],
  "POST /api/conversations/:id/attachments": [{ id: the.conversation }, { raw: file }],
  "POST /api/conversations/:id/topic": [{ id: the.private }],
  "GET /api/conversations/:id/whispers": [{ id: the.private }],
  "GET /api/conversations/:id/timers": [{ id: the.conversation }],
  "GET /api/conversations/:id/run": [{ id: the.private }],
  "GET /api/conversations/:id/runs": [{ id: the.conversation }],
  "POST /api/conversations/:id/runs/retry": [{ id: the.conversation, runId: the.failedRun }],
  "POST /api/conversations/:id/runs/:runId/stop": [{ id: the.conversation, runId: the.run }],
  "POST /api/conversations/:id/runs/dismiss": [{ id: the.conversation, agentId: the.agent }],
  "POST /api/conversations/:id/pictures/redraw": [{ id: the.private, seq: now("replied") }],
  "POST /api/conversations/:id/agents/halt": [{ id: the.conversation }, { last: true }],
  "POST /api/conversations/:id/leave": [{ id: the.conversation, keepAgents: false }, { last: true }],
  "GET /api/conversations/:id/desk": [{ id: the.private }],
  "POST /api/conversations/:id/desk/withdraw": [{ id: the.private, requestId: the.deskRequest }],
  "POST /api/conversations/:id/desk/stop": [{ id: the.private, requestId: the.deskRequest }],
  "POST /api/agent-groups/:id/members": [{ id: the.agentGroup, memberIds: [the.yours] }],
  "PATCH /api/agent-groups/:id": [{ id: the.agentGroup, title: "x" }, { but: { member: [403, NOT_THE_CREATOR] } }],
  "PUT /api/agent-groups/:id/members/:agentId/pause": [{ id: the.agentGroup, agentId: the.face, paused: true }, { but: { member: [403, NOT_THEIR_AGENT] } }],
  "DELETE /api/agent-groups/:id/members/:agentId": [{ id: the.agentGroup, agentId: the.face }, { but: { member: [403, NOT_THEIR_AGENT] }, last: true }],

  // Files: whoever reads the message that carries one, for as long as they do.
  "GET /api/attachments/:id": [{ id: the.file }],
  "GET /api/attachments/:id/:name": [{ id: the.file, name: "a.txt" }],
  "GET /api/attachment-text/:id": [{ id: the.file }],
  "GET /api/pictures/:id/original": [{ id: the.file }],

  // Errands, asides, timers.
  "POST /api/errands/:id/notes/:kind/:noteId": [{ id: the.errand, kind: "owner", noteId: the.vaultNote, say: false }],
  "POST /api/errands/:id/notes": [{ id: the.errand, say: false }],
  "POST /api/errands/:id/send": [{ id: the.errand, version: now("version") }],
  "POST /api/errands/:id/summary": [{ id: the.errand, version: now("version") }],
  "POST /api/errands/:id/withdraw": [{ id: the.errand }],
  "POST /api/errands/:id/end": [{ id: the.errand }],
  "POST /api/errands/:id/decline": [{ id: the.personErrand }, { by: "mate" }],
  "POST /api/whispers/:id/accept": [{ id: the.whisper }],
  "POST /api/whispers/:id/decline": [{ id: the.whisper }],
  "GET /api/agents/:id/timers": [{ id: the.agent }],
  "PATCH /api/timers/:id": [{ id: the.timer, time: "09:00" }],
  "POST /api/timers/:id/stop": [{ id: the.roomTimer }],
  "POST /api/timers/:id/resume": [{ id: the.timer }],

  // Agents that run on the owner's computer, and the owner's own model providers.
  "GET /api/agents/:id/waiting": [{ id: the.external }],
  "POST /api/agents/:id/waiting/release": [{ id: the.external, calls: [the.call] }],
  "POST /api/agents/:id/waiting/dismiss": [{ id: the.external, calls: [the.call] }],
  "POST /api/external/pairings": [{ agentId: the.external }],
  "GET /api/external/pairings/:code": [{ code: the.code }],
  "POST /api/external/pairings/:code/confirm": [{ code: the.code, check: now("check"), product: "deepseek_harness" }],
  "POST /api/external/agents": [{ connectionId: the.connection, product: "deepseek_harness", billing: "subscription", namePart: "by_door_2", name: "x" }],
  "GET /api/external/agents/:id/test/:runId": [{ id: the.external, runId: the.testRun }],
  "POST /api/external/agents/:id/test": [{ id: the.external }],
  "POST /api/agents/:id/external/disconnect": [{ id: the.external }, { last: true }],
  "POST /api/providers/:id/detect": [{ id: the.provider }],
  "POST /api/providers/:id/test": [{ id: the.provider, model: "hush-model" }],
  "POST /api/providers/:id/models/list": [{ id: the.provider }],
  "POST /api/providers/:id/models/refresh": [{ id: the.provider }],
  "PATCH /api/providers/:id": [{ id: the.provider, name: "x" }],
  "DELETE /api/providers/:id": [{ id: the.provider }, { last: true }],

  // Last of all: a friend let go, and whom an asker has blocked or kept off (theirs to undo, so it comes after the undoing).
  "DELETE /api/friends/:principalId": [{ principalId: the.friend }, { last: true }],
  "PUT /api/blocks/:principalId": [{ principalId: the.named }, { but: all(200, "anybody may block a person, or an Agent they see") }],
  "PUT /api/bars/:personId": [{ personId: the.person }, { but: all(200, "anybody may stop dealings with a person") }],
};

/** The back office: a person without a role is not signed in there (401), and the lowest role holds no permission (403). */
const BACK_OFFICE: Record<string, readonly [Request]> = {
  "POST /api/admin/commands/:name": [{ name: "report.material", operationId: now("operation"), input: { reportId: the.report }, reasonCategory: "test" }],
  "GET /api/admin/reports/:id/material": [{ id: the.report, operation: now("operation") }],
  "GET /api/admin/reports/:id/picture": [{ id: the.report, operation: now("operation") }],
  "GET /api/admin/people/:id": [{ id: the.person }],
  "GET /api/admin/people/:id/disable-preview": [{ id: the.person }],
  "GET /api/admin/people/:id/ledger": [{ id: the.spender }],
  "GET /api/admin/people/:id/usage": [{ id: the.spender }],
  "GET /api/admin/people/:id/usage/runs": [{ id: the.spender }],
  "GET /api/admin/people/:id/audit": [{ id: the.person }],
  "GET /api/admin/runs/:id/diagnostics": [{ id: the.failedRun }],
  "POST /api/admin/site/trials/:id/models": [{ id: the.trial, model: "hush-model" }],
};

/** Routes with a parameter that no asker could use an id of ours in. */
const NO_ID_OF_OURS: Record<string, string> = {
  "GET /api/auth/*": "the sign-in library's own pages",
  "POST /api/auth/*": "the sign-in library's own pages",
  "POST /api/admin/auth/*": "the sign-in library's own pages",
  "GET /api/principals/agent-card/*": "the answer for what is no id at all",
  "GET /api/push/avatar/:kind/:id/:exp/:sig": "fetched by a phone without a session: the signature decides (tests/push-avatar-link.test.ts)",
};

it("every route that takes an id is in the table, and the table names no route that is gone", () => {
  const routeOf = (key: string) => key.replace(/ \(.*\)$/, "");
  const known = new Set([...Object.keys(DOORS), ...Object.keys(BACK_OFFICE), ...Object.keys(NO_ID_OF_OURS)].map(routeOf));
  // (A HEAD is asked with its GET's row.)
  const nameOf = (r: { method: string; url: string }) => `${r.method === "HEAD" ? "GET" : r.method} ${r.url}`;
  const takesAnId = app.routeList.filter((r) => /[:*]/.test(r.url) || [...shapeKeys(r.schema?.body), ...shapeKeys(r.schema?.querystring)].some((k) => /Ids?$/.test(k)));
  expect([...new Set(takesAnId.map(nameOf))].filter((name) => !known.has(name))).toEqual([]);
  const served = new Set(app.routeList.map(nameOf));
  expect([...known].filter((name) => !served.has(name))).toEqual([]);
});

// ---------- the world: one owner's things

interface World {
  people: Record<Asker | "owner" | "mate" | "passer", Actor>;
  /** An Agent of each one's own (the owner's: another than the table's). */
  yours: Record<Asker | "owner" | "mate" | "passer", string>;
  things: Record<string, readonly Thing[]>;
  values: { said: number; replied: number; mateSaid: number; check: string; personaCard: number; lookRevision: number; version: number; operation: string };
  operator: Owner;
}

/** The people's routes answer on their own host only, since the back office has one: every call of the helpers goes there. */
const site = new Proxy({} as FastifyInstance, {
  get: (_, prop) => (prop === "inject" ? (o: { headers?: Record<string, string> }) => app.inject({ ...o, headers: { host: "localhost:5173", ...o.headers } } as never) : Reflect.get(app, prop)),
});

async function world(): Promise<World> {
  const must = async (who: Actor, method: "POST" | "PUT" | "DELETE", url: string, body?: unknown) => {
    const r = await api(site, who, method, url, body);
    if (r.status >= 300) throw new Error(`world: ${method} ${url} ${r.status} ${JSON.stringify(r.json)}`);
    return r.json;
  };
  const one = async (sql: string, params: unknown[]) => (await db.query<{ id: string }>(sql, params)).rows[0]!.id;
  const send = async (who: Actor, url: string, raw: { type: string; payload: Buffer }, method: "POST" | "PUT" = "PUT") => {
    const r = await site.inject({ method, url, headers: { cookie: who.cookie, "content-type": raw.type }, payload: raw.payload });
    if (r.statusCode >= 300) throw new Error(`world: ${method} ${url} ${r.statusCode} ${r.body}`);
    return r.json();
  };

  // Whatever is the owner's, or the owner's friend's, says "hush": no answer to anybody else may.
  const person = (name: string) => signUp(site, name);
  const [owner, mate, passer] = [await person("hush owner"), await person("hush mate"), await person("passer")];
  const [stranger, left, removed, blocked, member] = [await person("stranger"), await person("left"), await person("removed"), await person("blocked"), await person("member")];
  const people = { owner, mate, passer, stranger, left, removed, blocked, member };
  const agentOf = async (who: Actor, over: Record<string, unknown> = {}) => mustCreateAgent(site, who, { name: "hush Agent", intro: "hush", model: { source: "site", id: "fast" }, ...over });
  const yours = Object.fromEntries(await Promise.all([stranger, left, removed, blocked, member].map(async (a, i) => [ASKERS[i]!, (await agentOf(a, { name: "Mine", intro: "" })).id]))) as World["yours"];

  const { conversationId: direct } = await befriend(site, owner, mate);
  await befriend(site, owner, blocked);
  const group = await makeGroup(site, owner, "hush group", [member, left, removed]);
  await must(left, "POST", `/api/conversations/${group}/leave`, { keepAgents: false });
  await must(owner, "POST", `/api/conversations/${group}/members/${removed.id}/remove`, { keepAgents: false });

  const x = await agentOf(owner, { persona: "hush persona" });
  const y = (await agentOf(mate)).id as string;
  const openAgent = (await agentOf(owner)).id as string;
  const e = await agentOf(owner);
  const off = await agentOf(owner);
  const external = e.id as string;
  const agent = x.id as string;
  const own = x.conversationId as string;
  await must(owner, "POST", `/api/conversations/${group}/members`, { principalId: agent });
  await must(owner, "POST", `/api/conversations/${group}/members`, { principalId: off.id });
  for (const path of [`/api/agents/${agent}/avatar`, `/api/agents/${agent}/look`, `/api/agents/${off.id}/look`, `/api/conversations/${group}/avatar`]) await send(owner, path, await picture());
  await send(passer, "/api/me/avatar", await picture());

  // Who deals with whom: the friend's chat with the Agent (and the blocked person's, from before), the two Agents friends, a group of them.
  const friendChat = (await seedSocial(site, { owner, agentId: agent, visitor: mate })).conversationId;
  await seedSocial(site, { owner, agentId: agent, visitor: blocked });
  const friendship = await must(owner, "POST", "/api/agent-friends", { agentId: agent, with: y });
  await db.query("update agents set contact_policy = 'ask' where principal_id = $1", [openAgent]);
  const asked = await must(mate, "POST", "/api/agent-friends", { agentId: y, with: openAgent });
  const agentGroup = (await must(owner, "POST", "/api/conversations", { title: "hush Agents", memberIds: [], agentIds: [agent, y] })).id as string;
  await must(owner, "POST", `/api/conversations/${agentGroup}/members`, { principalId: member.id });
  const request = (await must(passer, "POST", "/api/friend-requests", { handle: owner.handle })).id as string;

  // What was said and sent.
  const say = async (who: Actor, conversation: string, body: Record<string, unknown>, clientTxn: string = randomUUID()) =>
    Number((await must(who, "POST", `/api/conversations/${conversation}/messages`, { clientTxn, ...body })).message.seq);
  const txn = randomUUID();
  const said = await say(owner, group, { text: "hush" }, txn);
  await say(owner, own, { text: "hush" });
  const mateSaid = await say(mate, direct, { text: "hush" });
  const replied = await db.query<{ seq: string }>(
    `with c as (update conversations set seq = seq + 1 where id = $1 returning seq)
     insert into messages (conversation_id, seq, sender_id, kind, body) select $1, c.seq, $2, 'text', '{"text": "hush"}'::jsonb from c returning seq::text`,
    [group, agent],
  );
  const upload = async () => (await send(owner, `/api/conversations/${group}/attachments`, await file(), "POST")).id as string;
  const sent = await upload();
  await say(owner, group, { attachmentId: sent });
  await blobs.put("hush-original", await plainPng(12, 16));
  await db.query("update attachments set original_key = 'hush-original', original_size = 1, original_mime = 'image/png' where id = $1", [sent]);

  // The Agent's replies, its memory, its timers, its owner's aside.
  const failed = (conversation: string) =>
    one(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, error, covers_seq, finished_at)
       select 'reply', $1, $2, $3, 'failed', 'provider_unavailable', seq, now() from conversations where id = $1 returning id`,
      [conversation, agent, owner.id],
    );
  const queued = (conversation: string) =>
    one(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, status, covers_seq)
       select 'reply', $1, $2, $3, $3, 'own', 'human', 'queued', seq from conversations where id = $1 returning id`,
      [conversation, agent, owner.id],
    );
  await db.query("update agent_runs set status = 'cancelled', finished_at = now() where owner_id = $1 and status = 'queued'", [owner.id]);
  const failedRun = [await failed(group), await failed(own)];
  const run = [await queued(group), await queued(own)];
  await db.query("insert into usage_records (owner_id, agent_id, run_id, purpose, source, model, outcome) values ($1, $2, $3, 'reply', 'site', 'fast', 'failed')", [owner.id, agent, failedRun[0]]);
  await db.query("insert into balance_ledger (owner_id, delta_micro, reason) values ($1, 1, 'grant')", [owner.id]);
  const message = await one("select id from messages where conversation_id = $1 order by seq limit 1", [own]);
  const proposal = () => one("insert into persona_proposals (agent_id, message_id, base_persona_version, persona) values ($1, $2, 1, 'hush') returning id", [agent, message]);
  const manner = () =>
    one(
      `with m as (insert into agent_manners (agent_id, direction, text, form) values ($1, 'shorter', 'hush', 1) returning id)
       insert into agent_manner_lines (manner_id, message_id, score) select id, $2, 1 from m returning manner_id as id`,
      [agent, message],
    );
  const note = await one("insert into agent_notes (agent_id, text, vault) values ($1, 'hush', false) returning id", [agent]);
  const heard = () =>
    one("insert into agent_hearsay (agent_id, conversation_id, speaker_id, speaker_name, text, said_at) values ($1, $2, $3, 'hush', 'hush', now()) returning id", [agent, group, member.id]);
  const change = (status: string) =>
    one("insert into memory_changes (owner_id, agent_id, conversation_id, status, ops) values ($1, $2, $3, $4, '[]'::jsonb) returning id", [owner.id, agent, own, status]);
  const ownNote = () => one("insert into owner_notes (owner_id, text, vault) values ($1, 'hush', true) returning id", [owner.id]);
  let n = 0;
  const timer = (conversation: string) =>
    one(
      `insert into agent_timers (agent_id, owner_id, conversation_id, n, rule, what, said, next_at)
       values ($1, $2, $3, $4, '{"repeat": "daily", "time": "08:00"}', 'hush', 'hush', now() + interval '1 day') returning id`,
      [agent, owner.id, conversation, ++n],
    );
  const whisper = (conversation: string) => one(
    `insert into whispers (conversation_id, owner_id, agent_id, after_seq, kind, body)
     select id, $2, $3, seq, 'found_elsewhere', '{"text": "hush", "actions": ["tell", "dismiss"]}'::jsonb from conversations where id = $1 returning id`,
    [conversation, owner.id, agent],
  );
  const personaCard = await db.tx(async (t) => {
    await lockConversation(t, own);
    return appendSystem(t, own, { event: "persona_fact", actorId: agent, agentId: agent, sentence: "hush", personaVersion: 1, expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
  });

  // Errands of the Agent: one over with its report refused, one under way (two notes of the vault to answer for), one held, one being
  // written; and one put to the friend themself.
  const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never;
  const over = await seedErrand(site, { a: owner, b: mate, x: agent, y, state: "open" });
  await db.tx((t) => seedDone(t, over.errand.id));
  await refuseFinal(db, over.errand.id, ["initiator"], { create: true });
  const open = await seedErrand(site, { a: owner, b: mate, x: agent, y, state: "open" });
  const vaultNotes = [await ownNote(), await ownNote()];
  for (const id of vaultNotes) {
    await db.query(
      `insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how) select $1, 0, 'owner', id, ${exactTs("updated_at")}, true, 'related' from owner_notes where id = $2`,
      [open.errand.id, id],
    );
  }
  await db.tx((t) => addDelivery(t, { errandId: open.errand.id, ownerId: owner.id, agentId: agent, kind: "vault", n: 0 }));
  await deliver({ db, log }, open.errand.id);
  const held = await seedErrand(site, { a: owner, x: agent, y: openAgent, state: "holding" });
  await db.query("update errands set opening_text = 'hush', hold_until = now() + interval '1 hour', notes_revision = 0 where id = $1", [held.errand.id]);
  await db.tx((t) => recordAccepted(t, held.errand.id, new Date()));
  const writing = await seedErrand(site, { a: owner, x: agent, y: external, state: "drafting" });
  const personErrand = await one(
    `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, conversation_id, strong, state, opened_at, target_kind)
     values ($1, $2, $3, $3, $4, $5, true, 'open', now(), 'person') returning id`,
    [owner.id, agent, mate.id, own, friendChat],
  );
  await storeAskNames(db, personErrand);
  await db.query("update errands set version = 7");

  // An Agent on the owner's computer, a pairing begun, a provider.
  const provider = (await must(owner, "POST", "/api/providers", providerBody({ name: "hush provider", models: [{ name: "hush-model" }] }))).id as string;
  const connection = await one(
    "insert into external_connections (owner_id, kind, machine, public_key, product) values ($1, 'connector', 'hush laptop', 'hush-key', 'deepseek_harness') returning id",
    [owner.id],
  );
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null where principal_id = $1", [external]);
  await db.query(
    `insert into external_agents (agent_id, connection_id, product, family, route, billing, form, owner_chat) values ($1, $2, 'deepseek_harness', 'local', 'plugin', 'subscription', 'full', true)`,
    [external, connection],
  );
  const testRun = (await must(owner, "POST", `/api/external/agents/${external}/test`)).runId as string;
  const code = (await must(owner, "POST", "/api/external/pairings", {})).code as string;
  const key = randomBytes(32).toString("base64");
  await db.query(
    "update external_pairings set claimed_key = $2, claimed_machine = 'hush laptop', claimed_os = 'windows', claimed_products = '{deepseek_harness}', claimed_at = now() where code = $1",
    [code, key],
  );

  // The endings: the Agent is not to be found by looking, whoever left is no friend, one is blocked and one is kept off.
  await must(member, "POST", `/api/agents/${agent}/look/report`, { revision: 1 });
  const report = await one("select id from look_reports", []);
  await db.query("update agents set contact_policy = 'none' where principal_id = any($1)", [[agent, external]]);
  await db.query("update agents set contact_policy = 'ask', disabled_at = now() where principal_id = $1", [off.id]);
  for (const ex of [left, removed]) await must(owner, "DELETE", `/api/friends/${ex.id}`);
  await must(owner, "PUT", `/api/blocks/${blocked.id}`);
  await must(owner, "PUT", `/api/bars/${passer.id}`);

  const operator = await enrolledOwner(app, db);
  const tried = await operator.b.call("POST", "/api/admin/site/trials", { siteModel: "fast" });
  if (tried.json?.ok !== true) throw new Error(`world: a trial ${tried.status} ${JSON.stringify(tried.json)}`);

  // The Agent's model has gone off the shelf: nobody else can choose it, and it keeps it.
  app.deps.config.siteModels.find((m) => m.id === "thinker")!.offShelf = true;
  await db.query("update agents set site_model_id = 'thinker' where principal_id = $1", [agent]);
  // What the external Agents' sweep would write by itself meanwhile (when a waiting reply is given up) is written now.
  await stampDeadlines(db);

  const chats = [thing(group, "member"), thing(own), thing(direct), thing(friendChat), thing(open.s!), thing(agentGroup, "member"), thing(e.conversationId)];
  return {
    people,
    yours: { ...yours, owner: openAgent, mate: y, passer: y },
    things: {
      conversation: chats,
      private: chats.map((c) => thing(c.id)),
      group: [thing(group, "member")],
      agentGroup: [thing(agentGroup, "member")],
      ownChat: [thing(own)],
      direct: [thing(direct)],
      errandChat: [thing(friendChat), thing(group, "member")],
      // One Agent, as its owner has it; as whoever shares a conversation with it sees it; its picture, which a block hides; one to be found.
      agent: [thing(agent)],
      face: [thing(agent, "member", "blocked")],
      look: [thing(agent, "member")],
      openAgent: [thing(openAgent, "stranger", "left", "removed", "member")],
      turnedOff: [thing(off.id)],
      turnedOffChat: [thing(off.conversationId)],
      seat: [thing(agent), thing(member.id, "member")],
      friend: [thing(mate.id)],
      someone: [thing(passer.id)],
      person: [thing(passer.id, ...ASKERS)],
      named: [thing(passer.id, ...ASKERS), thing(agent, "member", "blocked")],
      barred: [thing(passer.id)],
      spender: [thing(owner.id)],
      met: [thing(owner.id, "left", "removed", "blocked", "member")],
      request: [thing(request)],
      friendship: [thing(friendship.id)],
      asked: [thing(asked.id)],
      txn: [thing(txn)],
      file: [thing(sent, "member")],
      upload: [thing(await upload())],
      albumOne: [thing(await upload())],
      albumTwo: [thing(await upload())],
      run: run.map((id) => thing(id)),
      failedRun: failedRun.map((id) => thing(id)),
      proposal: [thing(await proposal()), thing(await proposal())],
      manner: [thing(await manner()), thing(await manner())],
      note: [thing(note)],
      ownNote: [thing(await ownNote())],
      vaultNote: vaultNotes.map((id) => thing(id)),
      hearsay: [thing(await heard()), thing(await heard())],
      change: [thing(await change("applied")), thing(await change("pending")), thing(await change("pending"))],
      timer: [thing(await timer(own)), thing(await timer(group))],
      roomTimer: [thing(await timer(group), "member"), thing(await timer(own))],
      whisper: [thing(await whisper(group)), thing(await whisper(own))],
      errand: [open, held, writing, over].map((s) => thing(s.errand.id)),
      personErrand: [thing(personErrand)],
      external: [thing(external)],
      connection: [thing(connection)],
      testRun: [thing(testRun)],
      call: [thing(randomUUID())],
      deskRequest: [thing(randomUUID())],
      code: [thing(code)],
      provider: [thing(provider)],
      report: [thing(report)],
      trial: [thing(tried.json.trial.id)],
    },
    values: { said, replied: Number(replied.rows[0]!.seq), mateSaid, check: pairingCheck(code, key), personaCard: Number(personaCard.seq), lookRevision: 1, version: 7, operation: randomUUID() },
    operator,
  };
}

// ---------- asking

/** An id of this kind that nobody has. */
const nobodys = (kind: string): string => (kind === "code" ? "ZZZZZZZZ" : randomUUID());

/** `value` with every id written in, as `pick` chooses it. */
function filled(value: unknown, w: World, pick: (kind: string) => string): unknown {
  const go = (v: unknown): unknown => filled(v, w, pick);
  if (value instanceof The) return pick(value.kind);
  if (typeof value === "function") return value(w);
  if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [go(k), go(v)]));
  if (Array.isArray(value)) return value.map(go);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, go(v)]));
  return value;
}
/** The kinds of thing a request names. */
function kindsOf(value: unknown): string[] {
  if (value instanceof The) return [value.kind];
  if (value instanceof Map) return [...value.keys()].flatMap(kindsOf);
  return value !== null && typeof value === "object" ? Object.values(value).flatMap(kindsOf) : [];
}

/** What came back, the ids that were asked for written out of it (a refusal may say again what it was asked). */
interface Answer {
  status: number;
  type: string;
  body: string;
}
async function ask(w: World, headers: Record<string, string>, method: string, key: string, request: Request, options: Options, pick: (kind: string) => string): Promise<Answer> {
  const asked = new Set<string>();
  const rest = filled(request, w, (kind) => {
    const id = pick(kind);
    asked.add(id);
    return id;
  }) as Request;
  const url = key.split(" ")[1]!.replace(/:(\w+)/g, (_, name: string) => {
    const value = String(rest[name]);
    delete rest[name];
    return value;
  });
  const inQuery = ["GET", "HEAD", "DELETE"].includes(method);
  const query = inQuery && Object.keys(rest).length > 0 ? `?${new URLSearchParams(rest as Record<string, string>)}` : "";
  const raw = await options.raw?.();
  const res = (await app.inject({
    method: method as "GET",
    url: url + query,
    headers: { ...headers, ...(raw ? { "content-type": raw.type } : {}) },
    ...(raw ? { payload: raw.payload } : inQuery ? {} : { payload: rest }),
  })) as LightMyRequestResponse;
  let body = res.body;
  for (const id of asked) body = body.replaceAll(id, "(the id)");
  return { status: res.statusCode, type: `${res.headers["content-type"] ?? ""} ${res.headers["content-length"] ?? ""}`, body };
}
const told = (a: Answer): string => `${a.status} ${a.body.slice(0, 120)}`;
const sameAnswer = (a: Answer, b: Answer): boolean => a.status === b.status && a.type === b.type && a.body === b.body;

/** What every table holds: its rows counted and summed up. (Not the logs of who asked, nor the sessions.) */
async function holdings(): Promise<Map<string, string>> {
  const tables = await db.query<{ name: string }>("select tablename as name from pg_tables where schemaname = 'public' and tablename <> all ('{session,security_log,operator_sessions,admin_audit}') order by 1");
  const { rows } = await db.query<{ name: string; held: string }>(
    tables.rows.map(({ name }) => `select '${name}' as name, count(*) || ' rows, sum ' || coalesce(sum(hashtext(t::text)::bigint), 0) as held from public."${name}" t`).join(" union all "),
  );
  return new Map(rows.map((r) => [r.name, r.held]));
}
const changedIn = (before: Map<string, string>, after: Map<string, string>): string[] => [...after].filter(([name, held]) => before.get(name) !== held).map(([name]) => name);

it("whoever a thing is not for gets the answer of an id that does not exist, and changes nothing", { timeout: 300_000 }, async () => {
  const w = await world();
  const wrong: string[] = [];
  const onSite = (who: keyof World["people"]) => ({ host: "localhost:5173", cookie: w.people[who].cookie });
  const heads = new Set(app.routeList.filter((r) => r.method === "HEAD" && !r.derived).map((r) => r.url));
  /** The ways to ask for a row's things: as many as the longest of its kinds has. */
  const ways = (request: Request) => Math.max(1, ...kindsOf(request).map((kind) => (kind === "yours" ? 1 : w.things[kind]!.length)));
  const nth = (kind: string, i: number): Thing => w.things[kind]![i % w.things[kind]!.length]!;

  // The askers, on every row, at once. (What an id that does not exist is answered is asked once a row, by the first who needs it: it can
  // depend on nobody. A request that also names something of the asker's own keeps that part real.)
  let before = await holdings();
  /** The rows asked since the tables were last looked at: ten at a time, for the looking is most of the test's time. */
  let asked: string[] = [];
  const look = async (allowed = false) => {
    const after = await holdings();
    const changed = changedIn(before, after);
    if (!allowed && changed.length > 0) wrong.push(`changed ${changed.join(", ")}: one of ${asked.join("; ")}`);
    [before, asked] = [after, []];
  };
  for (const [key, [request, options = {}]] of Object.entries(DOORS)) {
    const [verb, url] = key.split(" ") as [string, string];
    // (What the design lets an asker do is theirs to have done.)
    const allowed = Object.values(options.but ?? {}).some(([status]) => status < 300);
    if (allowed || asked.length === 10) await look();
    asked.push(key);
    for (const method of verb === "GET" && heads.has(url) ? ["GET", "HEAD"] : [verb]) {
      const nothing = new Map<string, Promise<Answer>>();
      const asks = async (who: Asker) => {
        for (let i = 0; i < ways(request); i++) {
          const theirs = (kind: string) => kind === "yours" || nth(kind, i).known.includes(who);
          const real = (kind: string) => (kind === "yours" ? w.yours[who] : nth(kind, i).id);
          const kinds = kindsOf(request);
          const reaches = kinds.every(theirs);
          const but = options.but?.[who];
          if (reaches && !but) continue;
          const got = await ask(w, onSite(who), method, key, request, options, real);
          const say = (what: string) => wrong.push(`${method} ${key.slice(verb.length + 1)}, ${who}, way ${i}: ${what}`);
          if (got.body.includes("hush")) say(`tells something of the owner's: ${told(got)}`);
          if (reaches && got.status === but![0]) continue;
          const keeps = (kind: string) => theirs(kind) && !reaches;
          const which = kinds.filter(keeps).map((kind) => `${kind} ${real(kind)}`).join();
          if (!nothing.has(which)) nothing.set(which, ask(w, onSite(who), method, key, request, options, (kind) => (keeps(kind) ? real(kind) : nobodys(kind))));
          const none = await nothing.get(which)!;
          if (!sameAnswer(got, none) || got.status === 429) say(`${told(got)}, and for an id that does not exist ${told(none)}`);
        }
      };
      if (options.inTurn) for (const who of ASKERS) await asks(who);
      else await Promise.all(ASKERS.map(asks));
    }
    if (allowed) await look(true);
  }
  await look();

  // The back office: its owner sees the thing; a person without a role, and the same operator in the lowest role, are not told there is one.
  const inOffice = (cookie: string) => ({ host: new URL(ADMIN_ORIGIN).host, origin: ADMIN_ORIGIN, cookie });
  const operators = [
    ["its owner", w.operator.b.cookie, null],
    ["a person", w.people.member.cookie, 401],
    ["the lowest role", w.operator.b.cookie, 403],
  ] as const;
  for (const [who, cookie, refused] of operators) {
    if (refused === 403) await db.query("update operators set role = 'readonly'");
    before = await holdings();
    for (const [key, [request]] of Object.entries(BACK_OFFICE)) {
      const [got, none] = [await ask(w, inOffice(cookie), key.split(" ")[0]!, key, request, {}, (kind) => nth(kind, 0).id), await ask(w, inOffice(cookie), key.split(" ")[0]!, key, request, {}, nobodys)];
      if (refused === null ? sameAnswer(got, none) : !sameAnswer(got, none) || got.status !== refused) wrong.push(`${key}, ${who}: ${told(got)}, and for an id that does not exist ${told(none)}`);
    }
    if (refused !== null) wrong.push(...changedIn(before, await holdings()).map((name) => `the back office, ${who}: changed ${name}`));
  }

  // Each row proves something only if the same request, from whom the thing is for, is answered otherwise.
  const rows = Object.entries(DOORS).sort(([, [, a]], [, [, b]]) => Number(a?.last ?? false) - Number(b?.last ?? false));
  for (const [key, [request, options = {}]] of rows) {
    if (options.same) continue;
    const by = options.by ?? "owner";
    const verb = key.split(" ")[0]!;
    const none = await ask(w, onSite(by), verb, key, request, options, nobodys);
    const got: Answer[] = [];
    for (let i = 0; i < ways(request); i++) {
      got.push(await ask(w, onSite(by), verb, key, request, options, (kind) => (kind === "yours" ? w.yours[by] : nth(kind, i).id)));
      if (!sameAnswer(got[i]!, none)) break;
    }
    if (sameAnswer(got.at(-1)!, none)) wrong.push(`${key}: ${by} gets no more than for an id that does not exist (${told(none)})`);
  }

  expect(wrong).toEqual([]);
});
