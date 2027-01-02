import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, expect, it } from "vitest";
import { applyLedger } from "../src/accounts/store.ts";
import { pairingCheck } from "../src/agents/external/contracts.ts";
import { stampDeadlines } from "../src/agents/external/sweep.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { appendSystem } from "../src/conversations/system.ts";
import { deliver, storeAskNames } from "../src/errands/deliver.ts";
import { recordAccepted } from "../src/errands/opening.ts";
import { addDelivery } from "../src/errands/store.ts";
import { exactTs } from "../src/memory/write.ts";
import type { Tx } from "../src/db.ts";
import { postChoices } from "../src/messages/choices.ts";
import { insertMessage, type MessageBody, type StoredMessage } from "../src/messages/model.ts";
import type { ModelEvent, ModelGateway } from "../src/models/gateway.ts";
import { insertConnection } from "../src/site-store.ts";
import { hermetic } from "./errands-b-config.ts";
import { api, befriend, group as makeGroup, signIn, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { refuseFinal, seedDone, seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";
import { ADMIN_ENV, ADMIN_ORIGIN, clearOperators, enrolledOwner, type Owner } from "./helpers/operators.ts";
import { providerBody } from "./helpers/providers.ts";
import { takesAnId } from "./helpers/shape.ts";
import { seedSocial } from "./helpers/social.ts";

/**
 * NOBODY GETS IN BY AN ID. Every route that takes one is asked for a real thing by whoever it is not for, and must answer exactly as it
 * answers for an id that does not exist: the same status, the same body, nothing changed in any table. Where the design answers somebody
 * else differently on purpose, the row says what it answers and why. Whoever it is for asks the same afterwards, and must get what they ask.
 *
 * TO ADD A ROUTE: one row in DOORS, under its method and url: the status it answers whom it is for, then the request as the page would send
 * it, each id written as the kind of thing it names (`the.group`); what is no path parameter goes into the body, or the query of a GET and a
 * DELETE. What the path's `:id` is follows from how the path begins (OF_PATH) and is written only where it is something else; a GET of
 * nothing but that `:id` needs no row at all. If the thing is of a new kind, `world()` makes one, says who besides its owner may reach it,
 * and makes one more for each row that uses it up. The first test fails until the row is there.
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
  MEMORY: JSON.stringify({ learn: { manner: "on", mannerAt: { complaint: 0.7, wish: 0.6, form: 0.7, persona: 0.5 }, self: "on" } }),
  IMAGES: JSON.stringify({ enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 1, costMicroUsd: 1 }, siteUsdPerDay: 1 }),
  LOOK: JSON.stringify({ model: "thinker" }),
  CHAT_CHOICES: "on",
  ATTACHMENTS_PER_MESSAGE: "10",
};
const { app, db } = useApp({
  ...hermetic(ON, { social: { enabled: true }, friends: { groups: true } } as never),
  agentWorker: false,
  blobs,
  models,
  providerProbe: { test: async () => {}, listModels: async () => ["hush-model"] },
  tools: true,
  imageEngine: { model: "none", generate: async () => ({ kind: "made", bytes: await plainPng(12, 16) }) },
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
  /** Who may do this as its owner may, and is therefore not asked: why. (Of a GET nothing need be said: whoever knows the thing reads it.) */
  may?: Partial<Record<Asker, string>>;
  /** The body is these bytes, not JSON. */
  raw?: () => Promise<{ type: string; payload: Buffer }>;
  /** Whom it is for, when that is not the owner. */
  by?: "mate" | "passer";
  /** It answers everybody the same, its owner too: why. */
  same?: string;
  /** Nobody may ask it, its owner is only told another thing than the rest: what the status, no success then, says. */
  refuses?: string;
  /** Asked by its owner after everything else: it ends what other rows need. */
  last?: true;
  /** The askers take turns: the site runs only a few of these at once, and more are told it is busy. */
  inTurn?: true;
}
const all = (status: number, why: string): Options["but"] => Object.fromEntries(ASKERS.map((a) => [a, [status, why] as const]));
const may = (why: string, ...who: Asker[]): Options["may"] => Object.fromEntries(who.map((a) => [a, why]));
const picture = async () => ({ type: "image/png", payload: await plainPng(12, 16) });
const file = async () => ({ type: MULTIPART, payload: multipart([{ name: "file", filename: "a.txt", type: "text/plain", data: "a" }]) });

/** A value the request needs that is no id (a message's number, a card's version), read from the world. */
const now = (key: keyof World["values"]) => (w: World) => w.values[key];

// ---------- the table

/** What the `:id` of a path is, by how the path begins. */
const OF_PATH: Record<string, The | undefined> = {
  "/api/friend-requests": the.request,
  "/api/agents": the.agent,
  "/api/me/devices": the.device,
  "/api/memory/notes": the.ownNote,
  "/api/memory/permits": the.permit,
  "/api/agent-friends": the.friendship,
  "/api/conversations": the.conversation,
  "/api/agent-groups": the.agentGroup,
  "/api/attachments": the.file,
  "/api/attachment-text": the.file,
  "/api/pictures": the.file,
  "/api/errands": the.errand,
  "/api/whispers": the.whisper,
  "/api/timers": the.timer,
  "/api/external/agents": the.external,
  "/api/providers": the.provider,
  "/api/admin/people": the.person,
};
/** What a request must have for the path's `:id`, if its url has one. */
const ofPath = (url: string): Request => {
  const begins = Object.keys(OF_PATH).find((path) => url.startsWith(`${path}/:id`));
  return begins === undefined ? {} : { id: OF_PATH[begins] };
};

const NOT_THE_CREATOR = "a member knows the group; only whoever made it may change it";
const NOT_THEIR_AGENT = "a member sees the Agent there; only its owner, or the group's creator, may do this to it";
const A_MEMBERS_TOO: Options = { may: may("every member of the group does this in it, for themself", "member") };
const TO_BE_FOUND: Options["may"] = may("whoever finds the Agent may ask to talk to it", "stranger", "left", "removed", "member");
const PROVIDED = { source: "provider", providerId: the.provider, model: "hush-model" };

type Row = readonly [status: number, request?: Request, options?: Options];
const DOORS: Record<string, Row> = {
  // People.
  "GET /api/principals/agent-card/:id": [200, { id: the.openAgent }, { by: "mate" }],
  "GET /api/principals/person-card/:id": [200, { id: the.named }, { but: all(200, "whoever has a person's id finds them, as by their account name; an Agent's id finds nobody") }],
  "PUT /api/principals/:id/remark": [200, { id: the.named, remark: "x" }, { but: all(200, "whoever has a person's id may note a name for them, seen by nobody else") }],
  "GET /api/principals/:id/avatar": [200, { id: the.named }, { but: all(200, "a person's picture is for everybody signed in, an Agent's for whoever shares a conversation with it") }],
  "POST /api/friend-requests/:id/accept": [200],
  "POST /api/friend-requests/:id/reject": [200],
  "POST /api/friend-requests/:id/withdraw": [200, {}, { by: "passer" }],
  "DELETE /api/blocks/:principalId": [200, { principalId: the.someone }, { same: "taking off a block that is not there is no news to anybody" }],
  "DELETE /api/bars/:personId": [200, { personId: the.barred }],
  "DELETE /api/me/devices/:id": [200],

  // The Agent: its owner's.
  // (A model off the shelf writes only for the owner of an Agent that has it.)
  "POST /api/agents/draft-persona": [200, { name: "x", model: { source: "site", id: "thinker" }, agentId: the.agent }],
  "POST /api/agents/draft-persona (on a provider)": [200, { name: "x", model: PROVIDED }],
  "PATCH /api/agents/:id": [200, { intro: "x" }],
  "PATCH /api/agents/:id (onto a provider)": [200, { model: PROVIDED }],
  "PATCH /api/me (its memory kept by a provider)": [200, { memoryModel: PROVIDED }],
  "POST /api/agents (on a provider)": [201, { namePart: "by_door", name: "x", model: PROVIDED }],
  "POST /api/agents/:id/pause": [200, {}, { last: true }],
  "POST /api/agents/:id/resume": [200, {}, { last: true }],
  "DELETE /api/agents/:id": [200, { id: the.spare }, { last: true }],
  "PUT /api/agents/:id/appellations/:principalId": [200, { principalId: the.friend, appellation: "x" }],
  "DELETE /api/agents/:id/appellations/:principalId": [200, { principalId: the.friend }],
  "POST /api/agents/:id/proposals/:proposalId/discard": [200, { proposalId: the.proposal }],
  "POST /api/agents/:id/proposals/:proposalId/confirm": [200, { proposalId: the.proposal }],
  "POST /api/agents/:id/proposals/:proposalId/confirm (edited)": [200, { id: the.spare, proposalId: the.spareProposal, persona: "x" }],
  "POST /api/agents/:id/persona-facts/:seq": [200, { seq: now("personaCard"), move: false }],
  "PUT /api/agents/:id/avatar": [200, {}, { raw: picture }],
  "POST /api/agents/:id/look/from-message": [200, { conversationId: the.ownChat, seq: now("drawn") }, { last: true }],
  "POST /api/agents/:id/look/draft": [200],
  "POST /api/agents/:id/look/report": [201, { id: the.look, revision: 1 }, { by: "mate", may: may("whoever sees the picture may report it", "member") }],
  "GET /api/agents/:id/look/:size": [200, { id: the.look, size: "card", rev: 1 }],
  "PUT /api/agents/:id/look": [200, {}, { raw: picture, last: true }],
  "DELETE /api/agents/:id/look": [200, { id: the.spare, rev: 1 }],

  // One the site's operator turned off: its owner is answered, and to everybody else it is gone, who sits with it in a group too.
  "GET /api/agents/:id/look/:size (one turned off)": [200, { id: the.turnedOff, size: "card", rev: 1 }],
  "POST /api/agent-contacts/open (one turned off)": [409, { agentId: the.turnedOff }, { refuses: "it is their own, which needs no opening" }],
  "POST /api/conversations/:id/messages (to one turned off)": [201, { id: the.turnedOffChat, text: "x", clientTxn: "door-6" }],

  // What it remembers.
  "POST /api/agents/:id/manners/:mannerId/confirm": [200, { mannerId: the.manner }],
  "DELETE /api/agents/:id/manners/:mannerId": [200, { mannerId: the.manner }],
  "PATCH /api/agents/:id/self/:lineId": [200, { lineId: the.selfLine, text: "x" }],
  "DELETE /api/agents/:id/self/:lineId": [200, { lineId: the.selfLine }],
  "POST /api/agents/:id/memory/notes": [201, { text: "x" }],
  "PATCH /api/agents/:id/memory/notes/:noteId": [200, { noteId: the.note, text: "x" }],
  "DELETE /api/agents/:id/memory/notes/:noteId": [200, { noteId: the.note }],
  "POST /api/agents/:id/memory/hearsay/:hearsayId/confirm": [201, { hearsayId: the.hearsay }],
  "DELETE /api/agents/:id/memory/hearsay/:hearsayId": [200, { hearsayId: the.hearsay }],
  "POST /api/agents/:id/memory/changes/:changeId/confirm": [200, { changeId: the.change }],
  "POST /api/agents/:id/memory/changes/:changeId/discard": [200, { changeId: the.change }],
  "POST /api/agents/:id/memory/changes/:changeId/undo": [200, { changeId: the.change }],
  "PATCH /api/memory/notes/:id": [200, { text: "x" }],
  "DELETE /api/memory/notes/:id": [200],
  "DELETE /api/memory/permits/:id": [200],

  // Whom it deals with.
  "PUT /api/agents/:id/contact-policy": [200, { policy: "ask", picked: false, picks: [], dryRun: true }],
  "POST /api/agent-contacts/open": [200, { agentId: the.openAgent }, { by: "mate", may: TO_BE_FOUND }],
  "POST /api/agent-contacts": [202, { agentId: the.openAgent }, { by: "mate", may: TO_BE_FOUND }],
  "POST /api/agent-contacts/:agentId/:subjectId/approve": [200, { agentId: the.openAgent, subjectId: the.caller }],
  "POST /api/agent-contacts/:agentId/:subjectId/decline": [200, { agentId: the.openAgent, subjectId: the.caller }],
  "DELETE /api/agent-contacts/:agentId/:subjectId": [200, { agentId: the.agent, subjectId: the.friend }, { last: true }],
  "POST /api/agent-friends": [201, { agentId: the.agent, with: the.mates }],
  "POST /api/agent-friends (with one not to be found)": [409, { agentId: the.yours, with: the.agent }, { refuses: "it is their own, and two of one's own are no friends" }],
  "POST /api/agent-friends/:id/approve": [200, { id: the.asked }],
  "POST /api/agent-friends/:id/decline": [200, { id: the.asked }],
  "POST /api/agent-friends/:id/withdraw": [200],
  "POST /api/agent-friends/:id/pause": [200],
  "POST /api/agent-friends/:id/resume": [200],
  "DELETE /api/agent-friends/:id": [200, {}, { last: true }],
  "POST /api/reports": [201, { agentId: the.face, reason: "spam" }, { by: "mate", may: may("whoever sees the Agent may report it", "member", "blocked") }],
  "POST /api/reports/content (a person)": [201, { kind: "person", personId: the.met, reason: "spam" }, { by: "mate", may: may("whoever has met a person may report them", "left", "removed", "blocked", "member") }],
  "POST /api/reports/content (a group)": [201, { kind: "group", conversationId: the.group, reason: "spam" }, A_MEMBERS_TOO],
  "POST /api/reports/content (a message)": [201, { kind: "message", conversationId: the.direct, seq: now("mateSaid"), attach: true, reason: "spam" }],

  // Conversations: a group, an Agent's own chat, two people's, a friend's with the Agent, two Agents', a group of Agents, an outside Agent's.
  "POST /api/conversations": [201, { title: "x", memberIds: [the.friend], agentIds: [the.yours] }],
  "POST /api/conversations (with an Agent)": [201, { title: "x", memberIds: [], agentIds: [the.yours, the.agent] }],
  "POST /api/sync/catchup": [200, { positions: new Map([[the.conversation, 0]]) }, A_MEMBERS_TOO],
  "PUT /api/conversations/:id/mute": [200, { muted: true }, A_MEMBERS_TOO],
  "PUT /api/conversations/:id/pin": [200, { pinned: true }, A_MEMBERS_TOO],
  "PUT /api/conversations/:id/unread": [200, { unread: true }, A_MEMBERS_TOO],
  "PUT /api/conversations/:id/hidden": [200, { seq: 1 }, A_MEMBERS_TOO],
  "PUT /api/conversations/:id/cleared": [200, { seq: 1 }, A_MEMBERS_TOO],
  "POST /api/conversations/:id/taken-out/seen": [200, {}, { but: { member: [200, "it is said of one's own stay that ended, and theirs has not"] }, same: "having read of a removal that is not there is no news to anybody" }],
  "PATCH /api/conversations/:id": [200, { title: "x" }, { but: { member: [403, NOT_THE_CREATOR] } }],
  "PUT /api/conversations/:id/avatar": [200, {}, { raw: picture, but: { member: [403, NOT_THE_CREATOR] } }],
  "DELETE /api/conversations/:id/avatar": [200, {}, { but: { member: [403, NOT_THE_CREATOR] }, last: true }],
  "PUT /api/conversations/:id/notice": [200, { text: "x", clientTxn: "door-notice" }, { but: { member: [403, NOT_THE_CREATOR] } }],
  "PUT /api/conversations/:id/notice/seen": [200, { seq: 1 }, A_MEMBERS_TOO],
  "DELETE /api/conversations/:id/notice": [200, {}, { but: { member: [403, NOT_THE_CREATOR] } }],
  "PUT /api/conversations/:id/creator": [200, { id: the.agentGroup, principalId: the.heir }, { but: { member: [403, NOT_THE_CREATOR] }, last: true }],
  "POST /api/conversations/:id/members": [201, { principalId: the.yours }, A_MEMBERS_TOO],
  "POST /api/conversations/:id/members (somebody else's Agent)": [201, { principalId: the.external }],
  "POST /api/conversations/:id/join": [200, {}, A_MEMBERS_TOO],
  "POST /api/conversations/:id/members/:principalId/remove": [200, { id: the.group, principalId: the.seat, keepAgents: false }, { last: true, may: may("it is how a member leaves", "member") }],
  "DELETE /api/conversations/:id/members/:principalId": [200, { id: the.group, principalId: the.seat }, { last: true, may: may("it is how a member leaves", "member") }],
  "GET /api/conversations/:id/messages/:seq": [200, { seq: 1 }],
  "GET /api/conversations/:id/messages/:seq/record": [200, { seq: now("passedOn") }],
  "GET /api/conversations/:id/sent/:clientTxn": [200, { clientTxn: the.txn }],
  "GET /api/conversations/:id/search": [200, { q: "hush" }, { inTurn: true }],
  "GET /api/conversations/:id/search (what one person said)": [200, { from: the.friend }, { inTurn: true }],
  "GET /api/conversations/:id/days": [200, { month: "2026-12" }],
  "GET /api/pictures/:id/small": [200, { id: the.drawing }],
  "POST /api/conversations/:id/messages": [201, { text: "x", clientTxn: "door-1" }, A_MEMBERS_TOO],
  "POST /api/conversations/:id/messages (a file)": [201, { id: the.group, attachmentId: the.upload, clientTxn: "door-2" }],
  "POST /api/conversations/:id/messages (to an errand)": [201, { id: the.errandChat, text: "x", errandReplyOf: the.personErrand, clientTxn: "door-3" }, { by: "mate" }],
  "POST /api/conversations/:id/albums": [201, { id: the.group, attachmentIds: [the.albumOne, the.albumTwo], clientTxn: "door-4" }],
  // (`:id` is where it goes. What it is asked to take along is somebody's private chat.)
  "POST /api/conversations/:id/forwards": [201, { from: the.ownChat, seqs: [now("saidAlone")], clientTxn: "door-7" }],
  "POST /api/conversations/:id/messages/:seq/recall": [200, { seq: now("said") }, { but: { member: [404, "a member reads the message; to take it back it has to be one of their own, or there is none"] } }],
  "POST /api/conversations/:id/messages/:seq/card": [201, { id: the.group, seq: now("asking"), option: 0, clientTxn: "door-5" }, { but: { member: [409, "a member reads the question; only whom the Agent asked may tap an answer"] } }],
  "POST /api/conversations/:id/read": [200, { seq: 1 }, A_MEMBERS_TOO],
  "POST /api/conversations/:id/attachments": [201, {}, { raw: file, ...A_MEMBERS_TOO }],
  "POST /api/conversations/:id/topic": [201, { id: the.private }],
  "GET /api/conversations/:id/whispers": [200, { id: the.private }],
  "GET /api/conversations/:id/run": [200, { id: the.private }],
  "POST /api/conversations/:id/runs/:runId/stop": [200, { runId: the.run }],
  "POST /api/conversations/:id/runs/retry": [201, { id: the.retryChat, runId: the.retryRun }],
  "POST /api/conversations/:id/runs/dismiss": [200, { agentId: the.agent }],
  "POST /api/conversations/:id/pictures/redraw": [201, { id: the.drawChat, seq: now("notDrawn") }],
  "POST /api/conversations/:id/agents/halt": [200, {}, { last: true, ...A_MEMBERS_TOO }],
  "POST /api/conversations/:id/leave": [200, { keepAgents: false }, { last: true, ...A_MEMBERS_TOO }],
  "GET /api/conversations/:id/desk": [200, { id: the.desk }],
  "POST /api/conversations/:id/desk/withdraw": [200, { id: the.desk, requestId: the.deskRequest }],
  "POST /api/conversations/:id/desk/stop": [200, { id: the.desk, requestId: the.deskRequest }],
  "POST /api/agent-groups/:id/members": [200, { memberIds: [the.yours] }, A_MEMBERS_TOO],
  "POST /api/agent-groups/:id/members (somebody else's Agent)": [200, { memberIds: [the.spare] }],
  "PATCH /api/agent-groups/:id": [200, { title: "x" }, { but: { member: [403, NOT_THE_CREATOR] } }],
  "PUT /api/agent-groups/:id/members/:agentId/pause": [200, { agentId: the.face, paused: true }, { but: { member: [403, NOT_THEIR_AGENT] } }],
  "DELETE /api/agent-groups/:id/members/:agentId": [200, { agentId: the.face }, { but: { member: [403, NOT_THEIR_AGENT] }, last: true }],

  // Files: whoever reads the message that carries one, for as long as they do.
  "GET /api/attachments/:id/:name": [200, { name: "a.txt" }],

  // Errands, asides, timers.
  "POST /api/errands/:id/notes/:kind/:noteId": [200, { kind: "owner", noteId: the.vaultNote, say: false }],
  "POST /api/errands/:id/notes": [200, { say: false }],
  "POST /api/errands/:id/send": [200, { version: now("version") }],
  "POST /api/errands/:id/summary": [200, { version: now("version") }],
  "POST /api/errands/:id/withdraw": [200],
  "POST /api/errands/:id/end": [200],
  "POST /api/errands/:id/decline": [200, { id: the.personErrand }, { by: "mate" }],
  "POST /api/whispers/:id/accept": [200],
  "POST /api/whispers/:id/decline": [200],
  // (A timer names itself, once: the id of one that is somebody else's is refused, tests/timers-page.test.ts.)
  "POST /api/timers": [201, { id: randomUUID(), agentId: the.agent, what: "hush", rule: { repeat: "daily", time: "09:00" } }],
  "PATCH /api/timers/:id": [200, { time: "09:00" }],
  "POST /api/timers/:id/stop": [200, { id: the.roomTimer }, { may: may("whoever is in the group may stop a timer that speaks there", "member") }],
  "POST /api/timers/:id/resume": [200],

  // Agents that run on the owner's computer, and the owner's own model providers.
  "GET /api/agents/:id/waiting": [200, { id: the.external }],
  "POST /api/agents/:id/waiting/release": [200, { id: the.external, calls: [the.call] }],
  "POST /api/agents/:id/waiting/dismiss": [200, { id: the.external, calls: [the.call] }],
  "POST /api/external/pairings": [201, { agentId: the.external }],
  "GET /api/external/pairings/:code": [200, { code: the.code }],
  "POST /api/external/pairings/:code/confirm": [200, { code: the.code, check: now("check"), product: "deepseek_harness" }],
  "POST /api/external/agents": [201, { connectionId: the.connection, product: "deepseek_harness", billing: "subscription", namePart: "by_door_2", name: "x" }],
  "GET /api/external/agents/:id/test/:runId": [200, { runId: the.testRun }],
  "POST /api/external/agents/:id/test": [201],
  "POST /api/agents/:id/external/disconnect": [204, { id: the.external }, { last: true }],
  "POST /api/providers/:id/detect": [200],
  "POST /api/providers/:id/test": [200],
  "POST /api/providers/:id/test (a model)": [200, { model: "hush-model" }],
  "POST /api/providers/:id/models/list": [200],
  "POST /api/providers/:id/models/refresh": [200],
  "PATCH /api/providers/:id": [200, { name: "x" }],
  "PATCH /api/providers/:id (another key)": [200, { apiKey: "sk-another-key-0001" }],
  "PATCH /api/providers/:id (another address)": [200, { baseUrl: "https://elsewhere.example.test/v1", apiKey: "sk-another-key-0002" }],
  "DELETE /api/providers/:id": [200, {}, { last: true }],

  // Last of all: a friend let go, and whom an asker has blocked or kept off (theirs to undo, so it comes after the undoing).
  "DELETE /api/friends/:principalId": [200, { principalId: the.friend }, { last: true }],
  "PUT /api/blocks/:principalId": [200, { principalId: the.named }, { but: all(200, "anybody may block a person, or an Agent they see") }],
  "PUT /api/bars/:personId": [200, { personId: the.person }, { but: all(200, "anybody may stop dealings with a person") }],
};

/** The back office: a person without a role is not signed in there (401), and the lowest role holds no permission (403). */
const BACK_OFFICE: Record<string, Row> = {
  "POST /api/admin/commands/:name": [200, { name: "report.material", operationId: now("operation"), input: { reportId: the.report }, reasonCategory: "test" }],
  "GET /api/admin/reports/:id/material": [200, { id: the.report, operation: now("operation") }],
  "GET /api/admin/reports/:id/picture": [200, { id: the.report, operation: now("operation") }],
  "GET /api/admin/reports": [200, { queue: "looks", after: the.report }],
  "GET /api/admin/people": [200, { id: the.person }],
  "GET /api/admin/people/:id": [200],
  "GET /api/admin/people/:id/disable-preview": [200],
  "GET /api/admin/people/:id/ledger": [200, { id: the.spender }],
  "GET /api/admin/people/:id/usage": [200, { id: the.spender }],
  "GET /api/admin/people/:id/usage/runs": [200, { id: the.spender }],
  "GET /api/admin/people/:id/audit": [200],
  "GET /api/admin/runs/:id/diagnostics": [200, { id: the.failedRun }],
  "POST /api/admin/site/trials": [200, { connection: the.siteConnection, key: "a-key-entered-now" }],
  "POST /api/admin/site/trials/:id/models": [200, { id: the.trial, model: "hush-model" }],
};

/**
 * Routes that take an id no asker could use one of ours in, and those that take it in a message a computer signs with its key, or for a
 * sign-in an app has begun: why, or the test that asks them with somebody else's.
 */
const NOT_ASKED: Record<string, string> = {
  "GET /api/auth/*": "the sign-in library's own pages",
  "POST /api/auth/*": "the sign-in library's own pages",
  "POST /api/admin/auth/*": "the sign-in library's own pages",
  "GET /api/principals/agent-card/*": "the answer for what is no id at all",
  "GET /api/principals/person-card/*": "the same",
  "GET /api/push/avatar/:kind/:id/:exp/:sig": "fetched by a phone without a session: the signature decides (tests/push-avatar-link.test.ts)",
  "POST /api/connector/pair/status": "signed: tests/external/pairing.test.ts, \"status is answered only to the claimed key\"",
  "POST /api/connector/chat/read": "signed: tests/external/owner-chat.test.ts, \"another connection's Agent, another owner's Agent\"",
  "POST /api/connector/chat/send": "signed: the same test",
  "POST /api/connector/chat/self": "signed: tests/external/owner-desk.test.ts, \"refused as the one check refuses\"",
  "POST /api/connector/chat/turn": "signed: the same file, for a turn",
  "POST /api/connector/chat/desk": "signed: tests/external/remote-desk.test.ts, \"another computer, the owner's own or somebody else's\"",
  "POST /api/external/grants/approve": "for a sign-in opened in this session: tests/external/cloud-attacks.test.ts, E1",
};

/** (A HEAD is asked with its GET's row.) */
const nameOf = (r: { method: string; url: string }) => `${r.method === "HEAD" ? "GET" : r.method} ${r.url}`;
const routeOf = (key: string) => key.replace(/ \(.*\)$/, "");
/** The rows, and one for every GET of nothing but its path's `:id`: whoever has the thing reads it. */
function doors(): Array<[key: string, status: number, request: Request, options: Options]> {
  const named = new Set([...Object.keys(DOORS), ...Object.keys(BACK_OFFICE), ...Object.keys(NOT_ASKED)].map(routeOf));
  const plain = app.routeList.filter((r) => nameOf(r).startsWith("GET ") && !named.has(nameOf(r)) && /^[^:*]*:id[^:*]*$/.test(r.url) && "id" in ofPath(r.url) && !takesAnId(r.schema?.querystring));
  const rows: Array<[string, Row]> = [...[...new Set(plain.map(nameOf))].map((name): [string, Row] => [name, [200]]), ...Object.entries(DOORS)];
  return rows.map(([key, [status, request, options = {}]]) => [key, status, { ...ofPath(key.split(" ")[1]!), ...request }, options]);
}

it("every route that takes an id is in the table, and the table names no route that is gone", () => {
  const known = new Set([...doors().map(([key]) => key), ...Object.keys(BACK_OFFICE), ...Object.keys(NOT_ASKED)].map(routeOf));
  const asksForOne = app.routeList.filter((r) => /[:*]/.test(r.url) || takesAnId(r.schema?.body) || takesAnId(r.schema?.querystring));
  expect([...new Set(asksForOne.map(nameOf))].filter((name) => !known.has(name))).toEqual([]);
  const served = new Set(app.routeList.map(nameOf));
  expect([...known].filter((name) => !served.has(name))).toEqual([]);
});

// ---------- the world: one owner's things

interface World {
  people: Record<Asker | "owner" | "mate" | "passer", Actor>;
  /** An Agent of each one's own (the owner's: another than the table's). */
  yours: Record<Asker | "owner" | "mate" | "passer", string>;
  /** The conversations of an asker's own: a group with that Agent in it, and its own chat. */
  chats: Record<Asker, readonly string[]>;
  things: Record<string, readonly Thing[]>;
  values: { said: number; saidAlone: number; passedOn: number; mateSaid: number; check: string; personaCard: number; asking: number; drawn: number; notDrawn: number; version: number; operation: string };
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
  const yours = {} as World["yours"];
  const chatsOf = {} as World["chats"];
  for (const who of ASKERS) {
    const mine = await agentOf(people[who], { name: "Mine", intro: "" });
    const other = await agentOf(people[who], { name: "Mine too", intro: "" });
    const myGroup = (await must(people[who], "POST", "/api/conversations", { title: "Mine", memberIds: [], agentIds: [mine.id, other.id] })).id as string;
    [yours[who], chatsOf[who]] = [mine.id, [myGroup, mine.conversationId]];
  }

  const { conversationId: direct } = await befriend(site, owner, mate);
  await befriend(site, owner, blocked);
  const group = await makeGroup(site, owner, "hush group", [member, left, removed]);
  await must(left, "POST", `/api/conversations/${group}/leave`, { keepAgents: false });
  await must(owner, "POST", `/api/conversations/${group}/members/${removed.id}/remove`, { keepAgents: false });

  const x = await agentOf(owner, { persona: "hush persona" });
  const y = (await agentOf(mate)).id as string;
  const asks = (await agentOf(mate)).id as string;
  const { id: openAgent, conversationId: drawChat } = await agentOf(owner);
  const spare = (await agentOf(owner, { persona: "hush persona" })).id as string;
  // (Whose last reply failed, and nothing since.)
  const { id: silent, conversationId: silentChat } = await agentOf(owner);
  const e = await agentOf(owner);
  const off = await agentOf(owner);
  const external = e.id as string;
  const agent = x.id as string;
  const own = x.conversationId as string;
  await must(owner, "POST", `/api/conversations/${group}/members`, { principalId: agent });
  await must(owner, "POST", `/api/conversations/${group}/members`, { principalId: off.id });
  for (const path of [`/api/agents/${agent}/avatar`, `/api/agents/${agent}/look`, `/api/agents/${off.id}/look`, `/api/agents/${spare}/look`, `/api/conversations/${group}/avatar`]) await send(owner, path, await picture());
  await send(passer, "/api/me/avatar", await picture());

  // Who deals with whom: the friend's chat with the Agent (and the blocked person's, from before), the two Agents friends, a group of them.
  const friendChat = (await seedSocial(site, { owner, agentId: agent, visitor: mate })).conversationId;
  await seedSocial(site, { owner, agentId: agent, visitor: blocked });
  const friendship = await must(owner, "POST", "/api/agent-friends", { agentId: agent, with: y });
  await db.query("update agents set contact_policy = 'ask' where principal_id = any($1)", [[openAgent, asks]]);
  const pending = await must(owner, "POST", "/api/agent-friends", { agentId: agent, with: asks });
  const asked = [await must(mate, "POST", "/api/agent-friends", { agentId: y, with: openAgent }), await must(mate, "POST", "/api/agent-friends", { agentId: asks, with: openAgent })];
  const agentGroup = (await must(owner, "POST", "/api/conversations", { title: "hush Agents", memberIds: [], agentIds: [agent, y] })).id as string;
  await must(owner, "POST", `/api/conversations/${agentGroup}/members`, { principalId: member.id });
  const requests: string[] = [];
  const callers = [await person("hush caller"), await person("hush other caller")];
  for (const who of callers) await must(who, "POST", "/api/agent-contacts", { agentId: openAgent });
  for (const who of [...callers, passer]) requests.push((await must(who, "POST", "/api/friend-requests", { handle: owner.handle })).id);

  // What was said and sent.
  const say = async (who: Actor, conversation: string, body: Record<string, unknown>, clientTxn: string = randomUUID()) =>
    Number((await must(who, "POST", `/api/conversations/${conversation}/messages`, { clientTxn, ...body })).message.seq);
  const txn = randomUUID();
  const said = await say(owner, group, { text: "hush" }, txn);
  const saidAlone = await say(owner, own, { text: "hush" });
  const passedOn = Number((await must(owner, "POST", `/api/conversations/${group}/forwards`, { from: group, seqs: [said], merged: true, clientTxn: randomUUID() })).messages[0].seq);
  const toDraw = await say(owner, drawChat, { text: "hush" });
  await say(owner, silentChat, { text: "hush" });
  const mateSaid = await say(mate, direct, { text: "hush" });
  /** A message of an Agent's, written as its reply is stored; `then` in the same transaction. */
  const speaks = (who: string, conversation: string, body: Record<string, unknown>, then: (t: Tx, m: StoredMessage) => Promise<unknown> = async () => {}) =>
    db.tx(async (t) => {
      await lockConversation(t, conversation);
      const m = await insertMessage(t, conversation, who, "text", { text: "hush", ...body } as MessageBody, null);
      await then(t, m);
      return m.seq;
    });
  const card = { question: "hush", options: ["a", "b"], askedId: owner.id, sourceSeq: said };
  const asking = await speaks(agent, group, { card }, (t, m) => postChoices(t, m, randomUUID(), card));
  const notDrawn = await speaks(openAgent, drawChat, { pictureNote: { status: "not_made" }, pictureFor: toDraw });
  const upload = async () => (await send(owner, `/api/conversations/${group}/attachments`, await file(), "POST")).id as string;
  const sent = await upload();
  await say(owner, group, { attachmentId: sent });
  await blobs.put("hush-original", await plainPng(12, 16));
  await db.query("update attachments set original_key = 'hush-original', original_size = 1, original_mime = 'image/png' where id = $1", [sent]);
  const drawing = await one(
    "insert into attachments (conversation_id, uploader_id, blob_key, name, size, mime, inline) values ($1, $2, 'hush-original', 'a.png', 1, 'image/png', true) returning id",
    [own, agent],
  );
  const drawn = await speaks(agent, own, { attachment: { id: drawing, name: "a.png", size: 1, inline: true, mime: "image/png" } }, async (t, m) => {
    await t.query("update attachments set message_id = $2 where id = $1", [drawing, m.id]);
    await t.query(
      `insert into image_generations (owner_id, agent_id, conversation_id, trigger_seq, requester_id, state, model, price_version, reserved_micro, free_micro, attachment_id, stored_at, closed_at)
       values ($1, $2, $3, 1, $1, 'captured', 'm', '1', 1, 1, $4, now(), now())`,
      [owner.id, agent, own, drawing],
    );
  });

  // The Agent's replies, its memory, its timers, its owner's aside.
  const failed = (conversation: string, by = agent) =>
    one(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, error, covers_seq, finished_at)
       select 'reply', $1, $2, $3, 'failed', 'provider_unavailable', seq, now() from conversations where id = $1 returning id`,
      [conversation, by, owner.id],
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
  await db.tx((t) => applyLedger(t, owner.id, 1_000_000_000n, "grant", null));
  const message = await one("select id from messages where conversation_id = $1 order by seq limit 1", [own]);
  const proposal = (of: string) => one("insert into persona_proposals (agent_id, message_id, base_persona_version, persona) values ($1, $2, 1, 'hush') returning id", [of, message]);
  const manner = () =>
    one(
      `with m as (insert into agent_manners (agent_id, direction, text, form) values ($1, 'shorter', 'hush', 1) returning id)
       insert into agent_manner_lines (manner_id, message_id, score) select id, $2, 1 from m returning manner_id as id`,
      [agent, message],
    );
  const selfLine = () => one("insert into agent_self_lines (agent_id, text, persona_version) values ($1, 'hush', 1) returning id", [agent]);
  const note = await one("insert into agent_notes (agent_id, text, vault) values ($1, 'hush', false) returning id", [agent]);
  const heard = () =>
    one("insert into agent_hearsay (agent_id, conversation_id, speaker_id, speaker_name, text, said_at) values ($1, $2, $3, 'hush', 'hush', now()) returning id", [agent, group, member.id]);
  const change = (status: string) =>
    one("insert into memory_changes (owner_id, agent_id, conversation_id, status, ops) values ($1, $2, $3, $4, '[]'::jsonb) returning id", [owner.id, agent, own, status]);
  const ownNote = () => one("insert into owner_notes (owner_id, text, vault) values ($1, 'hush', true) returning id", [owner.id]);
  // Of the very person it is about, who is one of the askers: what they may be told is the owner's to end, and theirs not even to find.
  const permit = await one("insert into tell_permits (owner_id, person_id, called, matter, words, created_at) values ($1, $2, 'hush', 'hush', 'hush', now()) returning id", [owner.id, member.id]);
  let n = 0;
  const timer = (conversation: string) =>
    one(
      `insert into agent_timers (agent_id, owner_id, conversation_id, n, rule, what, said, next_at)
       values ($1, $2, $3, $4, '{"repeat": "daily", "time": "08:00"}', 'hush', 'hush', now() + interval '1 day') returning id`,
      [agent, owner.id, conversation, ++n],
    );
  const whisper = (conversation: string) => one(
    `insert into whispers (conversation_id, owner_id, agent_id, after_seq, kind, body)
     select id, $2, $3, seq, 'memory', '{"text": "hush", "actions": ["tell", "dismiss"]}'::jsonb from conversations where id = $1 returning id`,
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
  const provider = async (name: string) => (await must(owner, "POST", "/api/providers", providerBody({ name, models: [{ name: "hush-model" }] }))).id as string;
  const connection = await one(
    "insert into external_connections (owner_id, kind, machine, public_key, product) values ($1, 'connector', 'hush laptop', 'hush-key', 'deepseek_harness') returning id",
    [owner.id],
  );
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null where principal_id = $1", [external]);
  await db.query(
    `insert into external_agents (agent_id, connection_id, product, family, route, billing, form, owner_chat) values ($1, $2, 'deepseek_harness', 'local', 'plugin', 'subscription', 'full', true)`,
    [external, connection],
  );
  // What waits for the owner to let it through, and two lines on their way to the computer: one waiting, one at work there.
  const { conversationId: calling } = await seedSocial(site, { owner, agentId: external, visitor: mate });
  for (let i = 0; i < 2; i++) await say(mate, calling, { text: "hush" });
  const calls = (await db.query<{ id: string }>("select id from external_waiting where agent_id = $1 order by seq", [external])).rows;
  const deskRequest = async (seq: number, state: string, command: string | null) => {
    await db.query(
      `insert into external_desk_jobs (agent_id, owner_id, conversation_id, seq, request_id, login, connection_id, generation, epoch, topic, command, state, handed_at, lease_until)
       select $1, $2, $3, $4, $5, 'x', $6, 1, 0, 0, $7, $8, now(), now() + interval '1 hour'`,
      [external, owner.id, e.conversationId, seq, `hush-${seq}`, connection, command, state],
    );
    return `hush-${seq}`;
  };
  const deskRequests = [await deskRequest(1, "waiting", "hush"), await deskRequest(2, "claimed", null)];
  const testRun = (await must(owner, "POST", `/api/external/agents/${external}/test`)).runId as string;
  await db.query("update agent_runs set status = 'failed', error = 'agent_offline', finished_at = now() where id = $1", [testRun]);
  const code = (await must(owner, "POST", "/api/external/pairings", {})).code as string;
  const key = randomBytes(32).toString("base64");
  await db.query(
    "update external_pairings set claimed_key = $2, claimed_machine = 'hush laptop', claimed_os = 'windows', claimed_products = '{deepseek_harness}', claimed_at = now() where code = $1",
    [code, key],
  );

  // The owner signed in on another device too.
  await signIn(site, owner.email, owner.password);
  const device = await one(`select s.id from "session" s join principals p on p.auth_user_id = s."userId" where p.id = $1 order by s."createdAt" desc limit 1`, [owner.id]);

  // The endings: the Agent is not to be found by looking, whoever left is no friend, one is blocked and one is kept off.
  for (const id of [agent, off.id]) await must(member, "POST", `/api/agents/${id}/look/report`, { revision: 1 });
  const report = await one("select id from look_reports where agent_id = $1", [agent]);
  await db.query("update agents set contact_policy = 'none' where principal_id = any($1)", [[agent, external, spare]]);
  await db.query("update agents set contact_policy = 'ask', disabled_at = now() where principal_id = $1", [off.id]);
  for (const ex of [left, removed]) await must(owner, "DELETE", `/api/friends/${ex.id}`);
  await must(owner, "PUT", `/api/blocks/${blocked.id}`);
  await must(owner, "PUT", `/api/bars/${passer.id}`);

  const operator = await enrolledOwner(app, db);
  const siteConnection = randomUUID();
  await db.tx((t) =>
    insertConnection(
      t,
      { id: siteConnection, vendor: "other", name: "hush", protocol: "openai_chat", baseUrl: "https://hush.example.test/v1", keyOrigins: ["https://hush.example.test"], slot: `connection:${siteConnection}`, variable: null, listing: [] },
      "1",
    ),
  );
  const tried = await operator.b.call("POST", "/api/admin/site/trials", { connection: siteConnection, key: "a-key-entered-now" });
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
    chats: chatsOf,
    things: {
      conversation: chats,
      private: chats.map((c) => thing(c.id)),
      group: [thing(group, "member")],
      agentGroup: [thing(agentGroup, "member")],
      ownChat: [thing(own)],
      direct: [thing(direct)],
      errandChat: [thing(friendChat), thing(group, "member")],
      drawChat: [thing(drawChat)],
      desk: [thing(e.conversationId)],
      // One Agent, as its owner has it; as whoever shares a conversation with it sees it; its picture, which a block hides; one to be found.
      agent: [thing(agent)],
      face: [thing(agent, "member", "blocked")],
      look: [thing(agent, "member")],
      openAgent: [thing(openAgent, "stranger", "left", "removed", "member")],
      spare: [thing(spare)],
      turnedOff: [thing(off.id)],
      turnedOffChat: [thing(off.conversationId)],
      seat: [thing(agent), thing(member.id, "member")],
      // (Who can be given the group of Agents; nothing else asks of it what only its creator may.)
      heir: [thing(member.id, "member")],
      friend: [thing(mate.id)],
      caller: callers.map((c) => thing(c.id)),
      mates: [thing(y, ...ASKERS)],
      someone: [thing(passer.id)],
      person: [thing(passer.id, ...ASKERS)],
      named: [thing(passer.id, ...ASKERS), thing(agent, "member", "blocked")],
      barred: [thing(passer.id)],
      device: [thing(device)],
      spender: [thing(owner.id)],
      met: [thing(owner.id, "left", "removed", "blocked", "member")],
      request: requests.map((id) => thing(id)),
      friendship: [thing(friendship.id), thing(pending.id)],
      asked: asked.map((a) => thing(a.id)),
      txn: [thing(txn)],
      file: [thing(sent, "member")],
      drawing: [thing(drawing)],
      upload: [thing(await upload())],
      albumOne: [thing(await upload())],
      albumTwo: [thing(await upload())],
      run: run.map((id) => thing(id)),
      failedRun: failedRun.map((id) => thing(id)),
      retryChat: [thing(group, "member"), thing(silentChat)],
      retryRun: [thing(failedRun[0]!), thing(await failed(silentChat, silent))],
      proposal: [thing(await proposal(agent)), thing(await proposal(agent))],
      spareProposal: [thing(await proposal(spare))],
      manner: [thing(await manner()), thing(await manner())],
      selfLine: [thing(await selfLine()), thing(await selfLine())],
      note: [thing(note)],
      ownNote: [thing(await ownNote())],
      permit: [thing(permit)],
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
      call: calls.map((c) => thing(c.id)),
      deskRequest: deskRequests.map((id) => thing(id)),
      code: [thing(code)],
      provider: [thing(await provider("hush provider")), thing(await provider("hush other provider"))],
      report: [thing(report)],
      trial: [thing(tried.json.trial.id)],
      siteConnection: [thing(siteConnection)],
    },
    values: { said, saidAlone, passedOn, asking, drawn, notDrawn, mateSaid, check: pairingCheck(code, key), personaCard: Number(personaCard.seq), version: 7, operation: randomUUID() },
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
let everyTable = "";
async function holdings(): Promise<Map<string, string>> {
  if (everyTable === "") {
    const tables = await db.query<{ name: string }>("select tablename as name from pg_tables where schemaname = 'public' and tablename <> all ('{session,security_log,operator_sessions,admin_audit}') order by 1");
    everyTable = tables.rows.map(({ name }) => `select '${name}' as name, count(*) || ' rows, sum ' || coalesce(sum(hashtext(t::text)::bigint), 0) as held from public."${name}" t`).join(" union all ");
  }
  return new Map((await db.query<{ name: string; held: string }>(everyTable)).rows.map((r) => [r.name, r.held]));
}
const changedIn = (before: Map<string, string>, after: Map<string, string>): string[] => [...after].filter(([name, held]) => before.get(name) !== held).map(([name]) => name);

/** What a request names first, of which an asker has one of their own: an Agent, or a conversation. The rest of it then must belong to that. */
const AGENTS = ["agent", "external", "openAgent", "spare", "look"];
const CHATS = ["conversation", "private", "group", "agentGroup", "ownChat", "errandChat", "desk"];

it("whoever a thing is not for gets the answer of an id that does not exist, and changes nothing", { timeout: 600_000 }, async () => {
  const w = await world();
  const wrong: string[] = [];
  const onSite = (who: keyof World["people"]) => ({ host: "localhost:5173", cookie: w.people[who].cookie });
  const heads = new Set(app.routeList.filter((r) => r.method === "HEAD" && !r.derived).map((r) => r.url));
  /** The ways to ask for a row's things: as many as the longest of its kinds has. */
  const ways = (request: Request) => Math.max(1, ...kindsOf(request).map((kind) => (kind === "yours" ? 1 : w.things[kind]!.length)));
  const nth = (kind: string, i: number): Thing => w.things[kind]![i % w.things[kind]!.length]!;
  const rows = doors();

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
  for (const [key, , request, options] of rows) {
    const [verb, url] = key.split(" ") as [string, string];
    // (What the design lets an asker do is theirs to have done.)
    const allowed = Object.values(options.but ?? {}).some(([status]) => status < 300);
    if (allowed || asked.length === 10) await look();
    asked.push(key);
    const kinds = kindsOf(request);
    /** Whom the row says something of, and has nothing to say of: nobody. */
    const said = new Set([...Object.keys(options.but ?? {}), ...Object.keys(options.may ?? {})]);
    for (const method of verb === "GET" && heads.has(url) ? ["GET", "HEAD"] : [verb]) {
      const nothing = new Map<string, Promise<Answer>>();
      const asks = async (who: Asker) => {
        const say = (what: string) => wrong.push(`${method} ${key.slice(verb.length + 1)}, ${who}, ${what}`);
        /** Asked for what `pick` names, and for the same with an id nobody has wherever it is not `keeps`: one answer, whatever is there. */
        const alike = async (way: string, pick: (kind: string) => string, keeps: (kind: string) => boolean, reaches = false) => {
          const got = await ask(w, onSite(who), method, key, request, options, pick);
          if (got.body.includes("hush")) say(`${way}: tells something of the owner's: ${told(got)}`);
          if (reaches && got.status === options.but![who]![0]) return void said.delete(who);
          const which = kinds.filter(keeps).map((kind) => `${kind} ${pick(kind)}`).join();
          if (!nothing.has(which)) nothing.set(which, ask(w, onSite(who), method, key, request, options, (kind) => (keeps(kind) ? pick(kind) : nobodys(kind))));
          const none = await nothing.get(which)!;
          if (!sameAnswer(got, none) || got.status === 429) say(`${way}: ${told(got)}, and for an id that does not exist ${told(none)}`);
        };
        for (let i = 0; i < ways(request); i++) {
          const theirs = (kind: string) => kind === "yours" || nth(kind, i).known.includes(who);
          const real = (kind: string) => (kind === "yours" ? w.yours[who] : nth(kind, i).id);
          const reaches = kinds.every(theirs);
          if (reaches && !options.but?.[who]) {
            if (options.may?.[who]) said.delete(who);
            else if (verb !== "GET") say(`way ${i}: may reach it, and the row says neither what that answers (\`but\`) nor why it is not asked (\`may\`)`);
            continue;
          }
          await alike(`way ${i}`, real, (kind) => theirs(kind) && !reaches, reaches);
          // Once more with an Agent, or a conversation, of the asker's own in the first place and the other's thing after it: that the two
          // belong together has to be asked too.
          const [first, ...rest] = kinds;
          const others = rest.filter((kind) => kind !== "yours");
          if (others.some(theirs) || i >= Math.max(0, ...others.map((kind) => w.things[kind]!.length))) continue;
          const own = AGENTS.includes(first!) ? [w.yours[who]] : CHATS.includes(first!) ? w.chats[who] : [];
          for (const mine of own) await alike(`way ${i}, with one of their own`, (kind) => (kind === first ? mine : real(kind)), (kind) => kind === first || kind === "yours");
        }
      };
      if (options.inTurn) for (const who of ASKERS) await asks(who);
      else await Promise.all(ASKERS.map(asks));
    }
    for (const who of said) wrong.push(`${key}: what it says of ${who} was never seen`);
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
    for (const [key, [status, more]] of Object.entries(BACK_OFFICE)) {
      const request = { ...ofPath(key.split(" ")[1]!), ...more };
      const [got, none] = [await ask(w, inOffice(cookie), key.split(" ")[0]!, key, request, {}, (kind) => nth(kind, 0).id), await ask(w, inOffice(cookie), key.split(" ")[0]!, key, request, {}, nobodys)];
      if (got.status !== (refused ?? status) || sameAnswer(got, none) !== (refused !== null)) wrong.push(`${key}, ${who}: ${told(got)}, and for an id that does not exist ${told(none)}`);
    }
    if (refused !== null) wrong.push(...changedIn(before, await holdings()).map((name) => `the back office, ${who}: changed ${name}`));
  }

  // Each row proves something only if the same request does what it asks for whom the thing is for: in one of its ways, for one of a kind
  // may be used up, or be what another row is about. And not if an id that does not exist is told the same.
  // (A message can be taken back for two minutes: they begin now, however long the asking took.)
  await db.query("update messages set created_at = now() + interval '1 hour' where conversation_id = $1 and seq = $2", [nth("group", 0).id, w.values.said]);
  for (const [key, status, request, options] of [...rows].sort(([, , , a], [, , , b]) => Number(a.last ?? false) - Number(b.last ?? false))) {
    const by = options.by ?? "owner";
    if ((status >= 300) !== (options.refuses !== undefined)) wrong.push(`${key}: ${status} is no success, and the row does not say why (\`refuses\`), or the other way round`);
    const verb = key.split(" ")[0]!;
    const got: Answer[] = [];
    for (let i = 0; i < ways(request) && got.at(-1)?.status !== status; i++) {
      got.push(await ask(w, onSite(by), verb, key, request, options, (kind) => (kind === "yours" ? w.yours[by] : nth(kind, i).id)));
    }
    if (got.at(-1)!.status !== status) wrong.push(`${key}: ${by} gets ${got.map(told).join(" / ")}, not ${status}`);
    else if (!options.same && sameAnswer(got.at(-1)!, await ask(w, onSite(by), verb, key, request, options, nobodys))) wrong.push(`${key}: an id that does not exist is told the same, ${told(got.at(-1)!)}`);
  }

  expect(wrong).toEqual([]);
});
