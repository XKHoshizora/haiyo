// One simulated person of the load tool (evening.mjs): the web client's own engine (app/web/src/data/sync.js, socket.js and model.js, as
// they are) on a transport of this person's session, and the requests the pages make around it — opening a chat, reading back, marking
// read, sending — as app/web/src/pages/ChatView.jsx and data/actions.js make them. Each person comes from an address of their own
// (`x-real-ip`, the service's CLIENT_IP_HEADER), so the service's real limits stay in force and none of them is met by everybody together.
import { createHmac } from "node:crypto";
import http from "node:http";
import { performance } from "node:perf_hooks";
import { openSocket } from "../../../app/web/src/api/socket.js";
import { applyOlder, applyPosted, initial, setRead } from "../../../app/web/src/data/model.js";
import { start } from "../../../app/web/src/data/sync.js";
import { ASKED } from "./counts.mjs";
import { serviceRequire } from "./database.mjs";

const { WebSocket } = serviceRequire("ws");
/** ChatView.jsx READ_DELAY_MS: a chat in view is marked read this long after its newest message came. */
const READ_DELAY_MS = 500;
/** A message as many characters as people write; padded with it is nothing anybody said. */
const FILLER = "一条测试用的消息，内容没有意义。";

export const addressOf = (n) => `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;

/** The cookie Better Auth sets for session `token`: its value signed with AUTH_SECRET. */
export const cookieOf = (token, secret) => `better-auth.session_token=${encodeURIComponent(`${token}.${createHmac("sha256", secret).update(token).digest("base64")}`)}`;

export class Refused extends Error {
  constructor(status, code) {
    super(`${status} ${code}`);
    this.status = status;
    this.code = code;
  }
}

/** The connections every person's requests share, as a proxy in front of the service would. */
export const agent = new http.Agent({ keepAlive: true, maxSockets: Infinity });

/** One of them for the whole evening: who goes and comes back later goes on with their own numbers (`random`, `sent`). */
export class Person {
  /**
   * @param {object} who {id, token} of world.mjs
   * @param {object} o {origin, secret, number (their address), random, ledger (evening.mjs)}
   */
  constructor(who, { origin, secret, number, random, ledger }) {
    this.id = who.id;
    this.random = random;
    this.ledger = ledger;
    this.origin = origin;
    this.headers = { cookie: cookieOf(who.token, secret), origin, "x-real-ip": addressOf(number + 1), "x-account": who.id, "x-time-zone": "Asia/Shanghai" };
    this.model = initial();
    this.engine = null;
    this.open = null;
    this.status = null;
    this.readTimer = null;
    this.sent = 0;
    /** The connection now being made: when it began, and what it is told as once live. */
    this.connecting = null;
  }

  /** `asked`: what the service counts its statements under (counts.mjs). */
  request(label, method, path, body, asked = label) {
    const from = performance.now();
    const raw = Buffer.isBuffer(body?.bytes);
    const payload = body === undefined ? null : raw ? body.bytes : Buffer.from(JSON.stringify(body));
    return new Promise((done, failed) => {
      const req = http.request(this.origin + path, {
        method,
        agent,
        headers: { ...this.headers, [ASKED]: asked, ...(payload ? { "content-type": raw ? body.type : "application/json", "content-length": payload.length } : {}) },
      });
      req.on("error", (err) => {
        this.ledger.refused(label, err.code ?? "network");
        failed(new Refused(0, "network"));
      });
      req.on("response", (res) => {
        const parts = [];
        res.on("data", (c) => parts.push(c));
        res.on("error", failed);
        res.on("end", () => {
          this.ledger.request(label, performance.now() - from);
          const bytes = Buffer.concat(parts);
          if (res.statusCode < 400) return done(String(res.headers["content-type"]).includes("json") ? JSON.parse(bytes) : bytes);
          let code = "";
          try {
            code = JSON.parse(bytes).error;
          } catch {
            // (no JSON: the status alone)
          }
          this.ledger.refused(label, `${res.statusCode} ${code}`);
          failed(new Refused(res.statusCode, code));
        });
      });
      req.end(payload);
    });
  }

  transport() {
    const get = (label, path) => this.request(label, "GET", path);
    const at = (id) => `/api/conversations/${id}`;
    const headers = this.headers;
    class Socket extends WebSocket {
      constructor(url) {
        super(url, { headers });
      }
    }
    return {
      connect: ({ onEvent, onClose }) => {
        this.connecting ??= { from: performance.now(), as: "coming back" };
        return openSocket({
          requestTicket: () => this.request("ticket", "POST", "/api/ws-ticket"),
          urlFor: (ticket) => `${this.origin.replace("http", "ws")}/api/ws?ticket=${ticket}`,
          WebSocketImpl: Socket,
          onEvent: (event) => {
            this.heard(event);
            onEvent(event);
          },
          onClose,
        });
      },
      getSync: () => get("sync", "/api/sync"),
      catchUp: (positions) => this.request("catch up", "POST", "/api/sync/catchup", { positions }),
      getConversation: (id) => get("conversation", at(id)),
      getSocial: () => get("social", "/api/social"),
      listAgentContacts: () => get("agent contacts", "/api/agent-contacts"),
      listAgents: () => get("agents", "/api/agents"),
      getAgent: (id) => get("agent", `/api/agents/${id}`),
      getMessage: (id, seq) => get("message", `${at(id)}/messages/${seq}`),
      getRuns: () => get("latest runs", "/api/runs/latest"),
      getRun: (id) => get("run", `${at(id)}/run`),
      getGroupRuns: (id) => get("group runs", `${at(id)}/runs`),
      getModels: () => get("models", "/api/models"),
      getSite: () => get("site", "/api/site"),
    };
  }

  /** Opens the app, as a page load does: who am I, then the engine's first connection. Resolves once it is live. */
  async openApp() {
    this.connecting = { from: performance.now(), as: "opening the app" };
    await this.request("me", "GET", "/api/me");
    return new Promise((live) => {
      this.onLive = live;
      this.engine = start(this.transport(), {
        getModel: () => this.model,
        setModel: (m) => {
          this.model = m;
        },
        random: this.random,
        accountId: this.id,
        onSite: () => {},
        onSignedOut: () => this.ledger.refused("session", "signed out"),
        onStatus: (status) => {
          this.status = status;
          if (status !== "live" || !this.connecting) return;
          const now = performance.now();
          this.ledger.time(this.connecting.as, now - this.connecting.from);
          this.ledger.back(this.id, now);
          this.connecting = null;
          this.onLive?.();
          this.onLive = null;
        },
      });
    });
  }

  /** The app goes to the background: its socket goes, what it holds stays. */
  pause() {
    this.leaveChat();
    this.engine.pause();
  }

  resume() {
    this.connecting = { from: performance.now(), as: "coming back" };
    return new Promise((live) => {
      this.onLive = live;
      this.engine.resume();
    });
  }

  /** They do something in the page: after a goodbye it waits no longer for its turn to come back (data/store.jsx). */
  touch() {
    this.engine?.wake();
  }

  closeApp() {
    this.leaveChat();
    this.engine?.stop();
    this.engine = null;
    this.model = initial();
  }

  // ───────── what reaches them

  heard(event) {
    const now = performance.now();
    if (event.type === "delta") {
      if (event.text) this.ledger.firstWord(this.id, event.conversationId, event.runId, now);
      return;
    }
    if (event.type === "run" && event.run?.status === "running") this.ledger.underWay(this.id, event.conversationId, event.run.id);
    if (event.type !== "message") return;
    const { message } = event;
    const { conversationId, seq, senderId } = message;
    if (senderId !== this.id) this.ledger.seen(this.id, conversationId, seq, senderId, now);
    if (this.open !== conversationId) return;
    if (message.attachment?.inline) this.request("photo shown", "GET", `/api/attachments/${message.attachment.id}`).catch(() => {});
    this.readSoon();
  }

  // ───────── what they do

  chats() {
    return Object.values(this.model.conversations);
  }
  newest(id) {
    return this.model.messages[id]?.at(-1)?.seq ?? 0;
  }

  openChat(id) {
    this.leaveChat();
    this.open = id;
    const chat = this.model.conversations[id];
    if (chat.type === "agent" || chat.members.some((m) => this.model.principals[m]?.kind === "agent")) this.engine.request({ openRun: id });
    this.readSoon();
  }
  leaveChat() {
    this.open = null;
    clearTimeout(this.readTimer);
  }

  readSoon() {
    clearTimeout(this.readTimer);
    const id = this.open;
    this.readTimer = setTimeout(async () => {
      const seq = this.newest(id);
      if (this.open !== id || this.status !== "live" || seq <= (this.model.conversations[id]?.readSeq ?? seq)) return;
      try {
        await this.request("mark read", "POST", `/api/conversations/${id}/read`, { seq });
        this.model = setRead(this.model, id, seq);
      } catch {
        // (counted by the ledger; the next message asks again)
      }
    }, READ_DELAY_MS);
  }

  /** Scrolls back one page in the open chat. */
  async readBack() {
    const id = this.open;
    const before = this.model.messages[id]?.[0]?.seq ?? 0;
    if (before <= 1) return;
    const from = performance.now();
    const page = await this.request("history", "GET", `/api/conversations/${id}/messages?before=${before}&limit=50`);
    this.ledger.time("a page of history", performance.now() - from);
    if (this.model.conversations[id]) this.model = applyOlder(this.model, id, page);
  }

  /** Sends into the open chat: `mention` {id, handle} calls an Agent there, `photo` {bytes, type} goes with it. */
  async send({ mention = null, photo = null } = {}) {
    const id = this.open;
    const chat = this.model.conversations[id];
    const own = chat.type === "agent";
    const asked = own || mention ? "a message to an Agent" : photo ? "a message with a photo" : chat.type === "direct" ? "a message in a chat of 2" : Math.abs(chat.members.length - 20) <= 5 ? "a message in a group of about 20" : "a message in another group";
    let attachmentId;
    if (photo) attachmentId = (await this.request("photo sent", "POST", `/api/conversations/${id}/attachments`, photo)).id;
    const at = mention ? `@${mention.handle}` : "";
    const text = `${at}${at ? " " : ""}${FILLER.repeat(1 + Math.floor(this.random() * 4))}`;
    const from = performance.now();
    if (own || mention) this.ledger.called(this.id, id, own ? null : mention.id, from);
    this.sent += 1;
    let answer;
    try {
      answer = await this.request("send", "POST", `/api/conversations/${id}/messages`, {
        clientTxn: `load-${this.sent}-${Math.floor(this.random() * 1e9)}`,
        text,
        ...(own ? { fresh: true } : {}),
        ...(attachmentId ? { attachmentId } : {}),
        ...(mention ? { mentions: [{ id: mention.id, start: 0, length: at.length }] } : {}),
      }, asked);
    } catch (err) {
      this.ledger.notCalled(this.id, id);
      throw err;
    }
    this.ledger.sent(id, answer.message.seq, from);
    this.model = applyPosted(this.model, answer.message);
  }
}
