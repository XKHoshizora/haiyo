import { createHmac } from "node:crypto";
import { z } from "zod";
import type { Tx } from "../../db.ts";
import type { ExternalPlanned } from "../port-impl.ts";
import type { Ask, ExternalStanding, Form } from "./authority.ts";
import { PRODUCTS, type Product } from "./kind.ts";
import type { Envelope, Rendered } from "./view.ts";

/**
 * External Agents — THE CONTRACTS of the wiring pass (docs/design/2026-12-08-external-agents-wiring.md §1, §2, §4 task X0): what the
 * tasks built apart from one another agree on before any of them is written. Types, three schemas and one function; no behaviour, no
 * database, no logging. Who builds against what:
 *
 * | contract | made by | read by |
 * |---|---|---|
 * | `pairingCheck`, `pairClaim`, `pairStatus`, `pairingStatusMessage`, the paths, the answers | here | P1 (routes), C1 (connector), `app/connector-stub`, W1 (the six digits) |
 * | `OwnerPairing*`, `ExternalAgentCreate`, `TestTurn` (the owner's side of the card) | here | P1, W1 |
 * | `RunOfferFrame`, `RunCancelFrame`, `CancelReason` | here | H1 (hub), C1 |
 * | `RenderRun`, `IssueToken`, `HubControl` | here | H1 implements; X2 (`wire.ts`), P1 (revoke on 断开 / re-pair), E1 (`cancel {interjection}`) call |
 * | `EXTERNAL_MIGRATIONS` | here | H1 (106), P1 (107) |
 * | `FORMS` / `formOf` (profile.ts): the one gate for opening a product | here | P1 (creation, pairing), W1 (what is listed) |
 * | `Config.externalSwitch` (config.ts, variable `EXTERNAL`) | here | X2 (the boot rule), P1 (refuses new pairings while off) |
 *
 * Settled here (attack finding 11): 帮我起草 is `agents/persona.ts draftPersona`, a call of the Agent's OWN model ("needs … a model that
 * can be called", AgentForm.jsx) — not ruling F's persona aid (`memory/persona-aid.ts`, the memory's proposal, which runs for an external
 * Agent as for any). An external Agent has no model of its own, so 帮我起草 stays hidden for it, as W1 built it.
 */

// ───────── pairing (wiring §2 "Pairing")

/** A pairing code: 8 characters of this alphabet (no 0 O 1 I L: read aloud and typed), single use, 10 minutes (migration 103). */
export const PAIRING_CODE = /^[A-HJ-KM-NP-Z2-9]{8}$/;
/** The operating systems a connector names itself as running on. */
export const CONNECTOR_OS = ["windows", "macos", "linux"] as const;

/** A connection's public key as it travels and is stored (`external_connections.public_key`, socket.ts `signedBy`): the raw 32 bytes of an Ed25519 key, base64. */
const publicKey = z
  .string()
  .max(64)
  .refine((v) => /^[A-Za-z0-9+/]{43}=$/.test(v) && Buffer.from(v, "base64").length === 32, "a raw Ed25519 public key, base64");

/**
 * THE six digits both screens show (wiring §2): the first four bytes of `HMAC-SHA256(key = the code, message = the raw public key)` read
 * as a big-endian number, its last six decimal digits (zero-padded). The owner compares them and the confirm carries them, so a code
 * someone else saw and claimed with another key shows other digits. Throws for a key that is not one.
 */
export function pairingCheck(code: string, key: string): string {
  const raw = Buffer.from(key, "base64");
  if (!publicKey.safeParse(key).success || raw.length !== 32) throw new Error("external pairing: not a public key");
  return String(createHmac("sha256", code).update(raw).digest().readUInt32BE(0) % 1_000_000).padStart(6, "0");
}

/** Connector → `POST CONNECTOR_PAIR_PATH` (no session; rate-limited per IP). The first claim of a code is final; a second voids the code for both. */
export const pairClaim = z.strictObject({
  code: z.string().regex(PAIRING_CODE),
  publicKey,
  /** The machine as its owner named it in the connector (shown on the card; never logged). */
  machine: z.string().trim().min(1).max(60),
  os: z.enum(CONNECTOR_OS),
  /**
   * The products the connector found installed: the owner's choice on the card is checked against them at 确认, and the connection is
   * bound to it (docs/design/2026-12-10-connector-several-products.md §2). A connector from before products claims Claude Code alone.
   */
  products: z.array(z.enum(PRODUCTS)).max(PRODUCTS.length),
});
export type PairClaim = z.infer<typeof pairClaim>;
/** Its answer: the digits to show. Any refusal (unknown, expired, used, claimed already) is the same 404 `not_found`. */
export interface PairClaimed {
  check: string;
}

/** What the connector signs to ask how its claim stands: only the key that claimed the code is answered. */
export const pairingStatusMessage = (code: string, nonce: string): Buffer => Buffer.from(`haiyo-pair-status\n${code}\n${nonce}`, "utf8");
/**
 * Connector → `POST CONNECTOR_STATUS_PATH`: the code, a nonce of its own and its key's signature (base64) of `pairingStatusMessage`. The
 * code is in the BODY (EXT-3: a path is what proxies and access logs keep); one that is not a code is the same 404 as an unknown one.
 */
export const pairStatus = z.strictObject({ code: z.string().max(64), nonce: z.string().min(16).max(64), sig: z.string().min(1).max(256) });
export type PairStatus = z.infer<typeof pairStatus>;
/**
 * Its answer: `waiting` (claimed, the owner has not confirmed), `confirmed` with the connection to authenticate sockets as and the product
 * it is bound to (§2: the connector keeps it with the pairing; a connector from before products passes it by), `void` (a second claim, a
 * wrong check, the owner cancelled) or `expired`. Anyone but the claimed key: 404 `not_found`.
 */
export type PairState = { state: "waiting" } | { state: "confirmed"; connectionId: string; generation: number; product: Product } | { state: "void" } | { state: "expired" };

/** The connector's two routes: constant paths, the code in each body (EXT-3). */
export const CONNECTOR_PAIR_PATH = "/api/connector/pair";
export const CONNECTOR_STATUS_PATH = "/api/connector/pair/status";

// ───────── the plugin page's own chat (docs/design/2026-12-11-dsh-plugin-own-chat.md revision 2; chat.ts answers them)

/**
 * The page's two requests: POST, JSON `{payload, sig}` — `payload` a JSON string `{connectionId, generation, at, ...op}` (`at` an ISO time
 * within `CHAT_SKEW_MS` of the site's clock), `sig` the connection's key's Ed25519 signature (base64) of `connectorChatMessage(path,
 * payload)`. No cookie, no session: the signature alone. read `{agentId?, after?, before?}` → `{agents, messages, older, latest}`; send
 * `{agentId, clientTxn, text}` → `{seq}`. Refusals: 403 `{refused: "not_allowed"}` (any failure of the one check, alike), 403 `{refused:
 * "account"}`, 429 `{refused: "limited"}`, 400 `{refused: "invalid"}`.
 */
export const CONNECTOR_CHAT_READ_PATH = "/api/connector/chat/read";
export const CONNECTOR_CHAT_SEND_PATH = "/api/connector/chat/send";
/**
 * One conversation at the desk and on Haiyo (docs/design/2026-12-12-dsh-native-session.md revision 3 and the third review's rulings): two
 * more requests of the same kind, the same check, the same refusals — and `{refused: "paused"}` (403) once the check passed, for an Agent
 * its owner paused (no session is started for it, no turn is recorded).
 * self `{agentId}` → `{name, persona, appellation, ownerName, notes}`: who the Agent is, for the desk session's one prompt section —
 * `appellation` as the site's prompt shows it (null: none), `notes` the site's own passage for the owner's own chat ("" with none).
 * turn `{agentId, turn, more, endedAt, said, answer}` → `{seqs}`: a finished desk turn recorded whole — `turn` `<session id>/<turn id>`,
 * `more` the continuation (0 first), `endedAt` when it ended at the desk (ISO; the payload's `at` stays the signature's time, refreshed on
 * every send), `said` the owner's typed words, `answer` the Agent's last answer or null (stopped, failed, cut off). `seqs`: the messages it
 * was stored as, in order; the same content again (as sent, byte for byte) is the same answer, other content under the same turn and `more`
 * `{refused: "invalid"}`. A continuation (`more` > 0) whose predecessor is not recorded yet: 409 `{refused: "order"}` — passing; send the
 * predecessor, then this again. A first part (`more` 0) must say something visible in `said` or `answer`; a continuation may be white space.
 */
export const CONNECTOR_CHAT_SELF_PATH = "/api/connector/chat/self";
export const CONNECTOR_CHAT_DESK_PATH = "/api/connector/chat/desk";
export const CONNECTOR_CHAT_TURN_PATH = "/api/connector/chat/turn";
/** What the page's key signs: the request's path exactly and the payload string byte for byte, UTF-8. */
export const connectorChatMessage = (path: string, payload: string): Buffer => Buffer.from(`haiyo-connector-chat\n${path}\n${payload}`, "utf8");
/** How far a request's `at` may be from the site's clock, either way. */
export const CHAT_SKEW_MS = 60_000;

// The owner's side (signed in; the card of ConnectAgent.jsx).
export const OWNER_PAIRINGS_PATH = "/api/external/pairings";
/** `POST OWNER_PAIRINGS_PATH {agentId?}` (`agentId`: pairing an existing external Agent again) → the code, bound to the owner AND this session. */
export interface OwnerPairingMade {
  code: string;
  expiresAt: string;
}
/** `GET OWNER_PAIRINGS_PATH/:code` → how it stands, as the card draws it. `claim` once a connector claimed it: what to compare. */
export interface OwnerPairingView {
  state: "open" | "claimed" | "confirmed" | "void" | "expired";
  claim: { machine: string; os: (typeof CONNECTOR_OS)[number]; products: Product[]; check: string } | null;
  /** Once confirmed: the connection made (what `ExternalAgentCreate` names). */
  connectionId: string | null;
}
/**
 * `POST OWNER_PAIRINGS_PATH/:code/confirm`: binds only if `check` is the stored claim's, same session, in one statement — and binds the
 * connection to `product`, the owner's choice on the card (§2), which must be one the connector claimed it found and, for a new connection,
 * one `FORMS` opens; pairing an existing Agent again binds its own product. Absent (a page from before products): the Agent's product when
 * one is paired again, else `PRODUCT_BEFORE_PRODUCTS` (kind.ts).
 * `ownerChat` (docs/design/2026-12-11-dsh-plugin-own-chat.md §How 1): pairing an existing Agent again, of a product connected through a
 * plugin (profile.ts `routeOf`), the new binding's grant — `true` only when this 确认 says so; absent or false, and for any other product or
 * a new connection, nothing is granted (never the old binding's value).
 */
export const ownerConfirm = z.strictObject({
  check: z.string().regex(/^\d{6}$/),
  contextChoice: z.enum(["all", "owner_words"]).optional(),
  product: z.enum(PRODUCTS).optional(),
  ownerChat: z.boolean().optional(),
});
/**
 * `POST /api/external/agents`: an external Agent on a confirmed connection of the caller's (through `createAgent`: tier limit, handle check).
 * `product`: any of the products (§9) — what is offered is `formOf`'s alone (profile.ts `FORMS`, the one gate), and it must be the product
 * the connection is bound to (§2). `ownerChat` (docs/design/2026-12-11-dsh-plugin-own-chat.md §How 1): the grant of the plugin page's own
 * chat, as the card's box showed it — kept only for a product connected through a plugin (profile.ts `routeOf`); absent, false, or any
 * other product: not granted.
 */
export const externalAgentCreate = z.strictObject({
  connectionId: z.uuid(),
  product: z.enum(PRODUCTS),
  billing: z.enum(["subscription", "key"]),
  namePart: z.string(),
  name: z.string(),
  intro: z.string().optional(),
  field: z.string().optional(),
  persona: z.string().optional(),
  ownerChat: z.boolean().optional(),
});
/** `POST /api/external/agents/:id/test` → `{runId}`; `GET …/test/:runId` → this. The answer is never posted, never returned: status only. */
export interface TestTurn {
  state: "waiting" | "answered" | "failed";
  /** Why it failed, as the card says it (a code of `RUN_FAILURES`' kind; never the product's words). */
  code: string | null;
}
/**
 * The connector's failures the site KEEPS for the computer's owner (review #31): its own check of the product did not pass (wiring §3, the
 * `init` assertion) — nothing was sent to the model, and every run will fail so until it passes —, or Anthropic did not accept the API key
 * the window holds (`key_refused`, key billing D6: wrong, or no credit left; migration 111). Kept on the connection
 * (`external_connections.check_failed`) from that run's end until a result clears it; any other code of `run.failed` is counted, never
 * kept. An allowlist: never the product's words.
 */
export const CHECK_FAILURES = ["self_check_failed", "key_refused"] as const;
export type CheckFailure = (typeof CHECK_FAILURES)[number];
/** What the owner's view of an external Agent (`GET /api/agents/:id` `external`, agents/routes.ts) says of it: `checkFailed` while one is kept. */
export interface ExternalCheckView {
  checkFailed: boolean;
}

/** `POST /api/agents/:id/external/disconnect` → 204. */
export const DISCONNECT_PATH = (agentId: string): string => `/api/agents/${agentId}/external/disconnect`;

// ───────── the socket's frames this pass adds to (hub.ts sends them; the connector reads them)

/**
 * Who may pay for a run's launch (key billing D2; authority.ts `launchBillingOf`), decided by the site per run, never by the connector:
 * - `key`: only the owner's own Anthropic API key, the key launch (`--bare`, which cannot read a login) — any run carrying another person's
 *   words under the key standing; a connector without a key never accepts it;
 * - `subscription`: only the product's own login, the key never passed — an Agent its owner declared on a subscription;
 * - `owner`: a key Agent's run of its owner's own acts — the login when the computer has one, else the key.
 * An offer without the field is `subscription` (a site from before it).
 */
export const LAUNCH_BILLINGS = ["key", "subscription", "owner"] as const;
export type LaunchBilling = (typeof LAUNCH_BILLINGS)[number];

/** `run.offer` as it is sent once the adapters are in (wiring §2): the envelope and the run's MCP access; NO `session` (ruling W1: nothing resumes). */
export interface RunOfferFrame {
  type: "run.offer";
  offerId: string;
  runId: string;
  attempt: number;
  generation: number;
  /** When the offer lapses unless accepted (ISO). */
  deadline: string;
  envelope: Envelope;
  mcp: RunMcp;
  /** Who may pay for its launch (`LaunchBilling`). */
  billing: LaunchBilling;
  /**
   * The most the launch may spend, in US dollars (`--max-budget-usd`; key billing D5): only on a `key` run — what is left of its owner's one
   * daily number for others, plus the run's own nominal (authority.ts `budgetOf`). Null: no budget (the owner's own acts, a subscription).
   */
  budgetUsd: number | null;
}

/**
 * What the connector read of a launch, with its end (key billing D4, D5; socket.ts): `seen` — which payer the launch actually used, from its
 * `init` (`run.result` only: a key is never written from a failure); `costUsd` — the product's own `total_cost_usd` (a list-price
 * estimate), on a result or a failure.
 */
export const SEEN_BILLINGS = ["key", "subscription"] as const;
export type SeenBilling = (typeof SEEN_BILLINGS)[number];
export interface LaunchReport {
  seen?: SeenBilling | undefined;
  costUsd?: number | undefined;
}
/** The run's tools: where (the site's `RUN_MCP_PATH`, absolute), the bearer token (held in memory only), and the tools' names (the launch's `--allowedTools`). */
export interface RunMcp {
  url: string;
  token: string;
  tools: string[];
}
/**
 * Why a running run's product is told to stop: its reply time is over, its lease was lost (sweep.ts), its owner said something new in
 * the errand it is working on (E1: the step is re-planned), its connection was revoked (断开, a re-pair, a deleted Agent), or its owner
 * pressed 停止 (`stopped`).
 */
export type CancelReason = "timeout" | "lost" | "interjection" | "revoked" | "stopped";
export interface RunCancelFrame {
  type: "run.cancel";
  offerId: string;
  reason: CancelReason;
}
/** Close codes this pass adds to socket.ts `CONNECTOR_CLOSE`: `revoked` shares 4401 (the connection is no longer one), `shutdown` is 1001. */
export const CLOSE_REVOKED = 4401;
/**
 * `ws`'s code for "try again later": what a connector socket gets while the site's switch is off, or while its owner is disabled by an
 * operator. Here, not in socket.ts: the hub closes with it too (`disableOwner`), and socket.ts reads the hub's `SLOTS` as it loads — a
 * value the hub took from socket.ts would close an import cycle.
 */
export const CLOSE_TRY_LATER = 1013;

// ───────── the hub's adapters and control (H1 implements them in hub.ts; X2's wire.ts passes and exposes them)

type Planned = Extract<ExternalPlanned, { planned: true }>;
/**
 * The envelope of an admitted plan, made in the offer's transaction (hub.ts `HubDeps.render`): `project` with the run tools' passage,
 * then `renderEnvelope` for the run's asks — fresh `history` always (no sessions). `{ok: false}` ends the run with its reason as the
 * code; it is never sent.
 */
export type RenderRun = (t: Tx, plan: Planned, o: { standing: ExternalStanding; asks: readonly Ask[]; offerId: string; attempt: number }) => Promise<Rendered> | Rendered;
/** The run's token and ledger, issued after rendering with what it served (hub.ts `HubDeps.runToken`; tokens.ts `issueRunToken`). */
export type IssueToken = (t: Tx, run: { runId: string; offerId: string; attempt: number }, rendered: Extract<Rendered, { ok: true }>, plan: Planned) => Promise<RunMcp>;
/** What the rest of the service may ask of the hub (wire.ts hands it out; null wire: nothing external is on). */
export interface HubControl {
  /** Whether external Agent `agentId` has a live socket now (this process). */
  online(agentId: string): boolean;
  /** Tells a running run's product to stop, and why. Never ends the run: its caller does, under its own locks. */
  cancel(runId: string, why: CancelReason): void;
  /**
   * The connection is no longer one: its socket closed (`CLOSE_REVOKED`), its running runs told `run.cancel {revoked}`. With `agentId`,
   * only that Agent is detached and its runs cancelled; the socket stays while the connection serves another Agent. With `offers`: the
   * offers to cancel are exactly these — what ran on the connection as the caller read it under the binding's lock (review #6: never a run
   * a replacement connection accepted after that commit); without, the running runs found now.
   */
  revoke(connectionId: string, o?: { agentId?: string; offers?: readonly string[] }): Promise<void>;
  /** A run was queued: offered now on the live sockets (X2), not at the next sweep. Never throws; without a socket, nothing. */
  wake(): void;
  /** A hint only. The socket carries neither text nor the right to run anything. */
  deskWake?(agentId: string): void;
  /**
   * External Agent `agentId` was made on connection `connectionId` (its creation committed): served by the connection's live socket here
   * from now on, as if its `ready` had listed it — online at once, not only after the connector connects again (the live run of
   * 2026-12-09). Without a socket of the connection here, nothing: its next `ready` lists it. (Optional: a test's double need not.)
   */
  adopt?(connectionId: string, agentId: string): void;
  /**
   * 停用账号 (B34 review B1), after the disable committed: the person's running external replies told to stop and ended, and every socket
   * of theirs here closed 1013 (the client keeps its key; its auth is refused while they are disabled). (Optional: the hub has it; a
   * test's double of the other members need not.)
   */
  disableOwner?(ownerId: string): Promise<void>;
}

/**
 * THE HUB OF THIS PROCESS, for code that is handed no app (runs.ts, the errands): what wire.ts bound, or null while nothing external is
 * wired — then there is no external run to cancel, wake or revoke. Set and unset by wire.ts alone (`only`: unset only while it is
 * still that one, so an app closing does not take away the hub of an app built after it — tests).
 */
let control: HubControl | null = null;
export const hubControl = (): HubControl | null => control;
export function setHubControl(c: HubControl | null, only?: HubControl): void {
  if (only !== undefined && control !== only) return;
  control = c;
}

// ───────── migrations this pass adds (097–099 are the review branch's; 100–105 are the lane's)

export const EXTERNAL_MIGRATIONS = {
  /** H1: `agent_runs.processor`, written at acceptance (EI-10). */
  runProcessor: "106_external_run_processor",
  /** P1: `external_pairings.session_id`, `claimed_os`, `claimed_products`, `agent_id`, `connection_id`; the ask kind `owner_test`. */
  pairing: "107_external_pairing_claims",
  /** Fix round (review #31): `external_connections.check_failed`. */
  checkFailed: "108_external_check_failed",
  /** Key billing K1: `check_failed` keeps `key_refused`; `agent_runs.external_cost_micro`. */
  keyBilling: "111_external_key_billing",
  /** One connector, several products §2: `external_connections.product`, the product a connection is bound to at pairing. */
  connectionProduct: "125_external_connection_product",
  /** The plugin page's own chat §How 1: `external_agents.owner_chat`, the grant on the Agent's binding. */
  ownerChat: "126_external_owner_chat",
  /** One conversation at the desk and on Haiyo, ruling 1: `external_desk_turns`, the receipts of the desk turns recorded. */
  deskTurns: "127_external_desk_turns",
  deskJobs: "132_external_desk_jobs",
  deskSessions: "133_desk_sessions",
} as const;

/** A form as creation stores it (`external_agents.form`), from `formOf` — never from what a connector reports. */
export type { Form };
