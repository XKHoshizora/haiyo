import { randomBytes } from "node:crypto";
import type { Queryable, Tx } from "../../db.ts";
import { placeOfType, type Place } from "../../social/place.ts";
import type { ConversationType } from "../../conversations/store.ts";
import { fileNumber } from "../tools/refs.ts";
import type { GivenLinks } from "../../messages/links.ts";
import type { Given } from "../given.ts";
import { PRODUCTS, type Product } from "./kind.ts";
import { keyed } from "../../words/lock.ts";

/**
 * External Agents (design 2026-12-01 revision 4, §4.2 Fences, §4.4 the run's tools, §3.2 attachments, §2.1 `external_tokens`; task M1,
 * the run-token part): the RUN TOKEN an external Agent's run calls the site's MCP endpoint with (mcp/server.ts), and THE fence every one
 * of its calls passes.
 *
 * - A token is issued with an OFFER (`issueRunToken`, in the offer's transaction, by the External hub, S2): it is of that run, of that
 *   offer and attempt, of the connection's generation at issue. Only a hash is kept (`external_tokens.token_hash`).
 * - Its secret is bound to the offer and attempt by the hash itself: `token_hash = sha256(secret ':' offer_id ':' attempt)`, computed by
 *   Postgres from the run's row at issue and again at every call. A re-offer (a new `offer_id`) or another attempt leaves every earlier
 *   token matching nothing — no column to forget, and no schema change.
 * - Every call is accepted by ONE statement (`fenceRun`) matching the token's Agent, run, offer, attempt, generation and the connection's
 *   CURRENT socket (`socket_seq`: a reconnected socket's heartbeat moves the run to it, S2), the run `running` (accepted) and neither
 *   interrupted (`interrupted`: a halt, a pause, a removal…) nor asked to stop (`stop_asked`), the connection live, the Agent not
 *   deleted, not paused and still a member of the run's conversation. Anything else is `stale`. The token dies when the run leaves
 *   `running`: no statement here is needed for that.
 * - The clock is read AFTER the statement (after the run's row lock when it takes one): the token's `expires_at`, the run's lease and
 *   its stored deadline (`deadline_at`, §2.4).
 *
 * The run's LEDGER (`agent_runs.fetched`, `RunLedger`) is opened with the token: the refs the plan offered, where the envelope's history
 * starts, and what the envelope spent of the run's one allowance (§3.2); the tools add to it under the run's row lock (mcp/server.ts).
 * Nothing here logs a token, a secret or anything of a conversation.
 */

/** How a run token starts: `hyr_<run id>.<secret>`. */
export const RUN_TOKEN_PREFIX = "hyr_";
/** Random bytes of a token's secret (256 bits). */
const SECRET_BYTES = 32;
const TOKEN_SHAPE = /^hyr_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/;
/** A ref as the plan names an attachment it offered (agents/tools/refs.ts numbers: `f1`). */
const REF_SHAPE = /^[A-Za-z0-9_-]{1,32}$/;
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** THE hash of a secret bound to run `r`'s offer and attempt (SQL; `$secret` the parameter holding the secret). */
const boundHash = (secret: string, r: string): string =>
  `encode(sha256(convert_to(${secret} || ':' || ${r}.offer_id::text || ':' || ${r}.attempt::text, 'UTF8')), 'hex')`;

/** What of the run's one allowance (§3.2: 10 images, 200 000 characters, 20 MiB a run) is spent, across the envelope and every fetch. */
export interface Spent {
  images: number;
  chars: number;
  bytes: number;
}

/**
 * `agent_runs.fetched` of a run that has a token: the plan's offered refs (ref → attachment id: only these are served), where what the
 * envelope's history shows begins (`BuiltContext.shownFrom`: `read_more` reads before it; null when it shows no placed message), what
 * the allowance has spent, how many tool calls were answered (`results`: any of them makes `ask_agent` `not_now`, as an earlier round's
 * result does in-site), whether `ask_agent` was used (once a reply), and how many calls the allowance refused.
 */
export interface RunLedger extends Spent {
  offered: Record<string, string>;
  /**
   * The seq at and before which the plan shows nothing (fix round 1, B2): a group's asker's line as the plan drew it, a topic reset of
   * the own conversation, 0 when nothing bounds it. The tools never reach at or before it, whatever the line is recomputed as later
   * (an asker who leaves can move `askerLine` back): they keep to the later of the two.
   */
  historyAfter: number;
  shownFrom: number | null;
  /**
   * What the plan was narrowed to (wiring 2026-12-08, EI-3): `owner_words` when the owner chose it (§4.5, `external_agents.context_choice`)
   * — then the run's tools obey it too (mcp/server.ts: only a file of the owner's own message is served, and nothing of anyone else's is
   * paged in); `all` otherwise. A ledger written before this field is `all` (no Agent could choose then).
   */
  projection: Projected;
  /**
   * What the run was given (agents/given.ts), kept from its offer to its post: whether any of it is somebody else's text, and a mark of
   * every address in it (`linkMark`: no address can be read back from one). A ledger written before these: somebody else's, no address.
   */
  foreign: boolean;
  links: string[];
  results: number;
  asked: boolean;
  refused: number;
}

/** How far a run's plan reaches (`RunLedger.projection`). */
export type Projected = "all" | "owner_words";

/** What the offer hands `issueRunToken` (S2, from the plan it offers and the envelope it sends). */
export interface TokenOffer {
  /** When the token stops being accepted whatever the run's state (the hub's offer and reply deadlines, §2.4). */
  expiresAt: Date;
  /** Ref → attachment id; a ref in any form `fileNumber` reads (`f1`, `〔f1〕`) is stored as its one form. */
  offered: Record<string, string>;
  /** `RunLedger.historyAfter`: where the plan's history begins (exclusive), as the plan drew it. */
  historyAfter: number;
  shownFrom: number | null;
  spent: Spent;
  /** `RunLedger.projection`; absent: `all`. */
  projection?: Projected;
  /** What the envelope holds (agents/given.ts). Absent: not known, so read as somebody else's text with no address in it. */
  given?: Given;
}

/** At most this many addresses of a run are marked: a row stays small whatever a file holds. One past them is shown as text. */
const LINKS_MAX = 1_000;
/**
 * The mark of an address in run `runId`'s ledger, that run's own: not the address, not comparable between runs, and not to be found out by
 * hashing likely ones, for it is made with the service's key (words/lock.ts). Its beginning is enough. After a start with another key a run
 * under way knows its marks no more: an address in its reply is then shown as text.
 */
const linkMark = (runId: string, href: string): string => keyed(runId, href).slice(0, 20);

/** `ledger` of run `runId`, once the run has also been handed `given`. */
export const ledgerRead = (runId: string, ledger: RunLedger, given: Pick<Given, "foreign" | "addresses">): RunLedger => ({
  ...ledger,
  foreign: ledger.foreign || given.foreign,
  links: [...new Set([...ledger.links, ...[...given.addresses].map((href) => linkMark(runId, href))])].slice(0, LINKS_MAX),
});

/** What the post of run `runId` asks of its ledger. */
export const ledgerLinks = (runId: string, ledger: RunLedger): GivenLinks => ({ foreign: ledger.foreign, has: (href) => ledger.links.includes(linkMark(runId, href)) });

/** The plan's refs, each in its one form (`fileNumber`, as the in-site refs keep them), checked; two refs of one form are refused. */
function offeredRefs(offered: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [given, id] of Object.entries(offered)) {
    const ref = fileNumber(given);
    if (!REF_SHAPE.test(ref) || typeof id !== "string" || !UUID_SHAPE.test(id) || Object.hasOwn(out, ref)) throw new Error("external run token: a ref is malformed");
    out[ref] = id;
  }
  return out;
}

const count = (v: unknown): number => {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw new Error("external run token: a count is not a count");
  return v;
};

/** The ledger as stored, checked (a row written by anything but `issueRunToken` and the tools is refused). */
export function parseLedger(v: unknown): RunLedger {
  if (typeof v !== "object" || v === null) throw new Error("external run token: the run has no ledger");
  const o = v as Record<string, unknown>;
  const offered = o.offered;
  if (typeof offered !== "object" || offered === null) throw new Error("external run token: the ledger has no refs");
  for (const [ref, id] of Object.entries(offered)) if (!REF_SHAPE.test(ref) || fileNumber(ref) !== ref || typeof id !== "string" || !UUID_SHAPE.test(id)) throw new Error("external run token: a ref is malformed");
  if (o.shownFrom !== null) count(o.shownFrom);
  if (typeof o.asked !== "boolean") throw new Error("external run token: the ledger's ask is malformed");
  if (o.projection !== undefined && o.projection !== "all" && o.projection !== "owner_words") throw new Error("external run token: the ledger's projection is malformed");
  return {
    offered: { ...(offered as Record<string, string>) },
    historyAfter: count(o.historyAfter),
    shownFrom: o.shownFrom as number | null,
    projection: (o.projection as Projected | undefined) ?? "all",
    foreign: o.foreign !== false,
    links: Array.isArray(o.links) ? o.links.filter((mark): mark is string => typeof mark === "string") : [],
    images: count(o.images),
    chars: count(o.chars),
    bytes: count(o.bytes),
    results: count(o.results),
    asked: o.asked,
    refused: count(o.refused),
  };
}

/**
 * Issues the run token of run `run.runId`'s offer `run.offerId`, attempt `run.attempt` (S2 calls it in the offer's transaction, which holds
 * the run's row; the token travels in `run.offer`'s `mcp`), and opens the run's ledger (`RunLedger`). Only while the run is `queued` under
 * exactly that offer and attempt, of an external Agent whose connection — its owner's — is live at the run's generation; otherwise it
 * throws and writes nothing. A run is accepted under one offer only (a re-offer follows an offer never accepted, §2.4), so the ledger is
 * opened afresh with each offer's envelope. Returns the token, shown nowhere else and never stored.
 */
export async function issueRunToken(t: Tx, run: { runId: string; offerId: string; attempt: number }, offer: TokenOffer): Promise<string> {
  const offered = offeredRefs(offer.offered);
  const historyAfter = count(offer.historyAfter);
  if (offer.shownFrom !== null) count(offer.shownFrom);
  const spent = { images: count(offer.spent.images), chars: count(offer.spent.chars), bytes: count(offer.spent.bytes) };
  const secret = randomBytes(SECRET_BYTES).toString("base64url");
  const { rows } = await t.query<{ id: string }>(
    `insert into external_tokens (kind, owner_id, agent_id, connection_id, run_id, token_hash, generation, expires_at)
     select 'run', r.owner_id, r.agent_id, xc.id, r.id, ${boundHash("$4::text", "r")}, xc.generation, $5
       from agent_runs r
       join agents a on a.principal_id = r.agent_id and a.producer = 'external'
       join external_agents xa on xa.agent_id = r.agent_id
       join external_connections xc on xc.id = xa.connection_id and xc.owner_id = r.owner_id
      where r.id = $1 and r.offer_id = $2::uuid and r.attempt = $3 and r.status = 'queued' and r.producer = 'external'
        and r.generation = xc.generation and xc.revoked_at is null
     returning id`,
    [run.runId, run.offerId, run.attempt, secret, offer.expiresAt],
  );
  if (rows.length !== 1) throw new Error("external run token: the run is not queued under that offer on a live connection");
  const projection = offer.projection ?? "all";
  if (projection !== "all" && projection !== "owner_words") throw new Error("external run token: the projection is malformed");
  const opened: RunLedger = { offered, historyAfter, shownFrom: offer.shownFrom, projection, foreign: false, links: [], ...spent, results: 0, asked: false, refused: 0 };
  const ledger = ledgerRead(run.runId, opened, offer.given ?? { foreign: true, addresses: new Set() });
  await t.query("update agent_runs set fetched = $2::jsonb where id = $1", [run.runId, JSON.stringify(ledger)]);
  return `${RUN_TOKEN_PREFIX}${run.runId}.${secret}`;
}

/** A run its token was accepted for (`fenceRun`): what its tools read. */
export interface FencedRun {
  runId: string;
  agentId: string;
  ownerId: string;
  conversationId: string;
  place: Place;
  /** The run's last call: nothing after it is shown (`ContextRun.upTo`'s rule). */
  coversSeq: number;
  /** A group run's mark (`agent_runs.external_mark`), taken out of what the tools show; null elsewhere. */
  mark: string | null;
  /** `mayAsk`, decided at preparation (`agent_runs.may_ask`). */
  mayAsk: boolean;
  product: Product;
  ledger: RunLedger;
}

/**
 * THE fence (§4.2): run token `raw`'s run, when one statement finds it accepted — token, run, offer, attempt, generation and the
 * connection's current socket matching, as the header says — and, read after that statement, its token unexpired and its lease held
 * (`now`). Null for anything else, a malformed token included. `lock`: the statement takes the run's row `for update` (the one lock: a
 * tool that writes the ledger, inside its transaction).
 */
export async function fenceRun(q: Queryable, raw: string, now: () => Date, lock = false): Promise<FencedRun | null> {
  const shape = TOKEN_SHAPE.exec(raw);
  if (shape === null) return null;
  const { rows } = await q.query<{
    agent_id: string;
    owner_id: string;
    conversation_id: string;
    covers_seq: string | null;
    external_mark: string | null;
    may_ask: boolean | null;
    fetched: unknown;
    product: string;
    type: ConversationType;
    own: string;
    expires_at: Date;
    lease_until: Date | null;
    deadline_at: Date | null;
  }>(
    `select r.agent_id, r.owner_id, r.conversation_id, r.covers_seq::text as covers_seq, r.external_mark, r.may_ask, r.fetched, xa.product,
            c.type, ac.conversation_id as own, tk.expires_at, r.lease_until, r.deadline_at
       from agent_runs r
       join external_tokens tk on tk.run_id = r.id and tk.kind = 'run' and tk.agent_id = r.agent_id and tk.owner_id = r.owner_id
                              and tk.token_hash = ${boundHash("$2::text", "r")}
       join external_connections xc on xc.id = tk.connection_id and xc.owner_id = r.owner_id
       join external_agents xa on xa.agent_id = r.agent_id and xa.connection_id = xc.id
       join agents a on a.principal_id = r.agent_id
       join principals p on p.id = r.agent_id and p.owner_id = r.owner_id
       join conversations c on c.id = r.conversation_id
       join agent_conversations ac on ac.agent_id = r.agent_id
      where r.id = $1 and r.status = 'running' and r.producer = 'external' and r.accepted_at is not null
        and r.interrupted is null and not r.stop_asked
        and tk.revoked_at is null and tk.generation = xc.generation and r.generation = xc.generation and xc.revoked_at is null
        and r.socket_seq = xc.socket_seq
        and a.producer = 'external' and a.deleted_at is null and not a.paused
        and exists (select 1 from memberships m where m.conversation_id = r.conversation_id and m.principal_id = r.agent_id and m.left_seq is null)
      ${lock ? "for update of r" : ""}`,
    [shape[1], shape[2]],
  );
  const r = rows[0];
  if (!r) return null;
  // The clock, after the statement (and the lock it may have waited on).
  const at = now().getTime();
  // The run's stored deadline (§2.4: the reply time once accepted) ends it whether or not the sweep has applied it yet.
  if (r.expires_at.getTime() <= at || r.lease_until === null || r.lease_until.getTime() <= at) return null;
  if (r.deadline_at !== null && r.deadline_at.getTime() <= at) return null;
  if (r.covers_seq === null || !(PRODUCTS as readonly string[]).includes(r.product)) return null;
  let place: Place;
  try {
    place = placeOfType(r.type, r.conversation_id, { conversationId: r.own });
  } catch {
    return null;
  }
  return {
    runId: shape[1]!,
    agentId: r.agent_id,
    ownerId: r.owner_id,
    conversationId: r.conversation_id,
    place,
    coversSeq: Number(r.covers_seq),
    mark: place === "own" ? null : r.external_mark,
    mayAsk: r.may_ask === true,
    product: r.product as Product,
    ledger: parseLedger(r.fetched),
  };
}

/** Writes run `runId`'s ledger (inside the transaction whose `fenceRun(…, lock)` holds its row). */
export async function writeLedger(t: Tx, runId: string, ledger: RunLedger): Promise<void> {
  await t.query("update agent_runs set fetched = $2::jsonb where id = $1", [runId, JSON.stringify(parseLedger(ledger))]);
}
