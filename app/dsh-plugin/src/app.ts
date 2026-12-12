import { hostname } from "node:os";
import { join } from "node:path";
import connectorPackage from "../../connector/package.json" with { type: "json" };
import { PRODUCT_BEFORE_PRODUCTS } from "../../connector/src/products/ids.ts";
import { ConnectorClient, type ClientEvent } from "../../connector/src/protocol/client.ts";
import { CLOSE } from "../../connector/src/protocol/frames.ts";
import { FileKeyStore, KeyNotPrivate, newKey, publicKeyOf, type KeyStore, type StoredKey } from "../../connector/src/protocol/key.ts";
import { claimPairing, codeOf, osOf, waitForConfirmation, type Claim, type Claimed, type PairState } from "../../connector/src/protocol/pairing.ts";
import type { OpenSocket } from "../../connector/src/protocol/ws.ts";
import { OwnChat, type ChatFetch } from "./chat.ts";
import { DshProduct, PRODUCT_ID, type ModelCall } from "./product.ts";
import { isRecord, pageFail, pageOk, routeOf, type DeskName, type PageName, type PageResult, type Route, type WorkerConfig } from "./protocol.ts";
import type { FetchLike } from "./site.ts";
import { StateFile } from "./state.ts";

/**
 * THE WORKER'S SIDE (docs/design/2026-12-11-dsh-desktop-plugin.md §3, §5, §6): to the site this plugin is a connector whose one product
 * is `deepseek_harness` — the connector's own pairing, key, socket and run frames (app/connector/src/protocol), one implementation. Its
 * key is kept in a folder of the plugin's own under the DSH home (`<dataDir>/keys`), never the command-line connector's store. Everything
 * here runs in the plugin's worker thread: a fault ends the worker (started again by the main thread), never the owner's app; the key
 * store's blocking helpers block only it. Logs carry types, ids, counts and codes only.
 */

/** What this connector declares (§4.4: one run at a time; ruling W1: no vendor sessions; no key — the owner's own set-up pays; it understands products). */
export const CAPABILITIES = { slots: 1, sessions: false, key: false, products: true } as const;
/** The connector's version, as the command-line connector says it. */
export const VERSION: string = connectorPackage.version;
/** contracts.ts `pairClaim.machine`: 1–60 characters. */
const MACHINE_MAX = 60;

/** Why a connection here stopped for good (the page says it in a line): revoked on the site, taken over, too old, another product. */
export type Notice = "revoked" | "replaced" | "too_old" | "product";
/** How a pairing stands, as the page polls it. */
export type PairView = { state: "idle" | "waiting" | "connected" | "void" | "expired" } | { state: "failed"; why: "paired_other" | "not_private" };

export interface AppDeps {
  deskWake?(agentId?: string): void;
  config: WorkerConfig;
  /** The model bridge to the main thread, and the app's current default route there. */
  model: ModelCall;
  defaultRoute(): Promise<Route | null>;
  log(level: "info" | "warn", text: string): void;
  /** Stand-ins of the tests; absent: the real ones. */
  store?: KeyStore;
  open?: OpenSocket;
  fetch?: FetchLike;
  /** The owner's own chat's two requests (src/chat.ts). */
  chatFetch?: ChatFetch;
  claim?: (site: string, c: Claim) => Promise<Claimed>;
  wait?: (site: string, code: string, key: StoredKey["privateKey"]) => Promise<Exclude<PairState, { state: "waiting" }>>;
  machine?: string;
  now?: () => Date;
}

/** The socket's address on the site. */
const socketUrl = (site: string): string => {
  const u = new URL(site);
  return `${u.protocol === "https:" ? "wss:" : "ws:"}//${u.host}/api/connector/ws`;
};

/** How this computer is named on the owner's Haiyo: its host name (1–60 characters), else the app's name. */
function machineName(): string {
  try {
    const name = Array.from(hostname().trim()).slice(0, MACHINE_MAX).join("");
    return name === "" ? "DeepSeek Harness" : name;
  } catch {
    return "DeepSeek Harness";
  }
}

export class WorkerApp {
  private readonly d: AppDeps;
  private readonly site: string;
  private readonly store: KeyStore;
  private readonly state: StateFile;
  private readonly product: DshProduct;
  private readonly chat: OwnChat;
  private readonly clients = new Map<string, ConnectorClient>();
  /** Each pairing started (and each disconnect) moves this on: a pairing's late end that is no longer the newest is dropped. */
  private pairGen = 0;
  private pairing: PairView = { state: "idle" };
  private notice: Notice | null = null;
  private stopped = false;

  constructor(d: AppDeps) {
    this.d = d;
    this.site = d.config.site;
    this.store = d.store ?? new FileKeyStore(join(d.config.dataDir, "keys"));
    this.state = new StateFile(join(d.config.dataDir, "state.json"), d.now);
    this.product = new DshProduct({
      site: this.site,
      model: d.model,
      route: async () => this.state.route ?? (await d.defaultRoute()),
      ...(d.fetch === undefined ? {} : { fetch: d.fetch }),
      onEvent: (e) => d.log("info", `run ${e.type}${typeof e.code === "string" ? ` code=${e.code}` : ""}`),
    });
    // (Own chat) Signed with the keys kept here for the configured site, read fresh at each call; asked only of that site.
    this.chat = new OwnChat({
      site: this.site,
      keys: () => this.keys(),
      // (The desk session) a turn's exact binding: a store that cannot be read now throws — a passing failure, not a binding gone.
      exactKey: (connectionId, generation) => this.store.load(this.site).find((k) => k.product === PRODUCT_ID && k.connectionId === connectionId && k.generation === generation) ?? null,
      ...(d.chatFetch === undefined ? {} : { fetch: d.chatFetch }),
      ...(d.now === undefined ? {} : { now: d.now }),
      log: (text) => d.log("info", text),
    });
  }

  /** Every Agent paired here with the configured site comes online. */
  start(): void {
    for (const k of this.keys()) this.connect(k);
  }

  stop(): void {
    this.stopped = true;
    this.pairGen += 1;
    for (const c of this.clients.values()) c.stop();
    this.clients.clear();
  }

  /** One page call; never rejects. */
  async page(name: PageName | string, payload: unknown): Promise<PageResult> {
    try {
      switch (name) {
        case "status":
          return pageOk(this.status());
        case "pair-start":
          return pageOk(await this.pairStart(payload));
        case "pair-status":
          return pageOk(this.pairing);
        case "set-route": {
          const route = routeOf(payload);
          if (route === null) return pageFail("haiyo/bad-route");
          this.state.setRoute(route);
          return pageOk(this.status());
        }
        case "disconnect":
          this.disconnect();
          return pageOk(this.status());
        case "chat-read":
          return pageOk(await this.chat.read(payload));
        case "chat-send":
          return pageOk(await this.chat.send(payload));
        default:
          return pageFail("haiyo/unknown");
      }
    } catch {
      return pageFail("haiyo/internal");
    }
  }

  /** One of the main thread's desk requests (docs/design/2026-12-12-dsh-native-session.md); never rejects. */
  async desk(name: DeskName | string, payload: unknown): Promise<PageResult> {
    try {
      if (name === "exchange") return pageOk(await this.chat.exchange(payload));
      if (name === "self") return pageOk(await this.chat.self(payload));
      if (name === "turn") return pageOk(await this.chat.turn(payload));
      return pageFail("haiyo/unknown");
    } catch {
      return pageFail("haiyo/internal");
    }
  }

  private status() {
    return {
      connected: this.keys().length > 0,
      online: [...this.clients.values()].some((c) => c.ready),
      route: this.state.route,
      answersToday: this.state.answersToday(),
      site: this.site,
      notice: this.notice,
    };
  }

  /** The keys kept here for the configured site, of this product. */
  private keys(): StoredKey[] {
    try {
      return this.store.load(this.site).filter((k) => k.product === PRODUCT_ID);
    } catch {
      return [];
    }
  }

  private connect(k: StoredKey): void {
    if (this.stopped) return;
    this.clients.get(k.connectionId)?.stop();
    const client = new ConnectorClient({
      url: socketUrl(this.site),
      key: k,
      product: this.product,
      pairedProduct: PRODUCT_ID,
      version: VERSION,
      capabilities: { ...CAPABILITIES },
      ...(this.d.open === undefined ? {} : { open: this.d.open }),
      onEvent: (e) => this.onClientEvent(k, client, e),
    });
    this.clients.set(k.connectionId, client);
    void client.start().catch(() => this.d.log("warn", "client start failed"));
  }

  private onClientEvent(k: StoredKey, client: ConnectorClient, e: ClientEvent): void {
    if (this.clients.get(k.connectionId) !== client) return;
    if (e.type === "ready" || e.type === "desk.wake") this.d.deskWake?.(typeof e.agentId === "string" ? e.agentId : undefined);
    if (e.type === "answered") this.state.countAnswer();
    else if (e.type === "run_failed") this.d.log("info", `run failed code=${String(e.code)}`);
    else if (e.type === "ready" || e.type === "socket_closed") this.d.log("info", `socket ${e.type}${typeof e.code === "number" ? ` code=${e.code}` : ""}`);
    else if (e.type === "stopped") {
      this.d.log("warn", `connection stopped ${e.why === "product" ? "why=product" : `code=${String(e.code)}`}`);
      if (e.code === CLOSE.unauthenticated) {
        // The site no longer knows this key (its Agent deleted, disconnected or paired again): nothing of it is kept here.
        this.clients.delete(k.connectionId);
        this.forget(k.connectionId);
        this.notice = "revoked";
      } else {
        this.notice = e.why === "product" ? "product" : e.code === CLOSE.upgradeRequired ? "too_old" : "replaced";
      }
    }
  }

  private forget(connectionId: string): void {
    try {
      this.store.forget(this.site, connectionId);
    } catch {
      this.d.log("warn", "key not forgotten");
    }
  }

  /**
   * PAIRING (the connector's own, app/connector/src/main.ts): the owner's code claimed with this computer's new public key, the name of
   * this computer and the one product here; the six digits the site must show, computed here; then the owner's 确认 awaited in the
   * background (the page polls `pair-status`). The code is never logged or kept.
   */
  private async pairStart(payload: unknown): Promise<{ ok: true; check: string } | { ok: false; why: string }> {
    const code = codeOf(isRecord(payload) && typeof payload.code === "string" ? payload.code : "");
    if (code === null) return { ok: false, why: "bad_code" };
    // Before anything is claimed: a key this computer cannot keep private is never made (review #4).
    if (!this.store.canKeepPrivately()) return { ok: false, why: "not_private" };
    const gen = ++this.pairGen;
    this.pairing = { state: "idle" };
    const privateKey = newKey();
    const claim = this.d.claim ?? claimPairing;
    const claimed = await claim(this.site, { code, publicKey: publicKeyOf(privateKey), machine: this.d.machine ?? machineName(), os: osOf(process.platform), products: [PRODUCT_ID] });
    if (gen !== this.pairGen) return { ok: false, why: "superseded" };
    if (!claimed.ok) return { ok: false, why: claimed.why };
    this.pairing = { state: "waiting" };
    void this.confirmation(gen, code, privateKey).catch(() => {
      if (gen === this.pairGen) this.pairing = { state: "expired" };
    });
    return { ok: true, check: claimed.check };
  }

  private async confirmation(gen: number, code: string, privateKey: StoredKey["privateKey"]): Promise<void> {
    const wait = this.d.wait ?? ((site, c, key) => waitForConfirmation(site, c, key));
    const s = await wait(this.site, code, privateKey);
    if (gen !== this.pairGen || this.stopped) return;
    if (s.state !== "confirmed") return void (this.pairing = { state: s.state });
    // (connector-several-products §2) The product the site bound the connection to must be this one — else nothing is kept.
    if ((s.product ?? PRODUCT_BEFORE_PRODUCTS) !== PRODUCT_ID) return void (this.pairing = { state: "failed", why: "paired_other" });
    const key: StoredKey = { site: this.site, connectionId: s.connectionId, generation: s.generation, privateKey, product: PRODUCT_ID };
    try {
      this.store.save(key);
    } catch (e) {
      this.d.log("warn", e instanceof KeyNotPrivate ? "key not private" : "key not saved");
      return void (this.pairing = { state: "failed", why: "not_private" });
    }
    // (The page) the route in use: the app's current default when he connected, unless he picked one here already.
    if (this.state.route === null) {
      const route = await this.d.defaultRoute().catch(() => null);
      if (route !== null && this.state.route === null) this.state.setRoute(route);
    }
    if (gen !== this.pairGen || this.stopped) return;
    this.notice = null;
    this.connect(key);
    this.pairing = { state: "connected" };
    this.d.log("info", "paired");
  }

  /** (The page's 「在这台电脑上断开」) Every connection here stopped and its key forgotten; the Agent shows offline in Haiyo until paired again. */
  private disconnect(): void {
    this.pairGen += 1;
    this.pairing = { state: "idle" };
    for (const c of this.clients.values()) c.stop();
    this.clients.clear();
    for (const k of this.keys()) this.forget(k.connectionId);
    this.notice = null;
    this.d.log("info", "disconnected");
  }
}
