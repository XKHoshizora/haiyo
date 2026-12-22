// The desk session's main-thread half (src/desk.ts, src/desk-queue.ts, src/desk-store.ts, src/desk-wire.ts): the start in its order and
// each failure leaving no record, the prompt section, its restoring, the recorder, and the waiting list — with DSH's services stood in for,
// a clock the test moves, and the worker's two requests answered by a stand-in site that keeps a receipt per turn and continuation (as the
// site's own route does). Nothing here reaches DSH or a network.
import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { newKey, publicKeyOf, type StoredKey } from "../../connector/src/protocol/key.ts";
import { CHAT_TURN_PATH, chatMessage, OwnChat, type ChatFetch } from "../src/chat.ts";
import { Desk, SECTION, sectionText } from "../src/desk.ts";
import { TURN_BODY_MAX, turnBodyBytes, turnFields } from "../src/desk-wire.ts";
import { pageFail, pageOk, type PageResult } from "../src/protocol.ts";
import { FakeClock, removeDir, tempDir } from "./helpers.ts";

const NOW = new Date("2026-12-12T09:00:00.000Z");
const SELF = { name: "小海", persona: "说话简短，爱用比喻。", appellation: "老板", ownerName: "星空", care: "先认真回应。", notes: "- 不吃香菜", connectionId: "c-1", generation: 1 };

/** A live agent of DSH: its prompt's sections as registered (and whether each was taken away again). */
class FakeAgent {
  readonly sections: Array<{ spec: { name: string; order: number; text: string; interpolate: boolean }; disposed: boolean }> = [];
  readonly ctx: { systemPrompt?: { section(spec: FakeAgent["sections"][number]["spec"]): () => void } };
  readonly id: string;
  constructor(id: string, onSection: (a: FakeAgent) => void = () => {}) {
    this.id = id;
    this.ctx = {
      systemPrompt: {
        section: (spec) => {
          onSection(this);
          const entry = { spec, disposed: false };
          this.sections.push(entry);
          return () => void (entry.disposed = true);
        },
      },
    };
  }
  get active() {
    return this.sections.filter((s) => !s.disposed);
  }
}

/** DSH stood in for: its workspaces, its sessions and their live agents, its titles — each step said in `steps`. */
function fakeDsh(steps: string[] = []) {
  const agents = new Map<string, FakeAgent>();
  const titles = new Map<string, string>();
  const created: Array<Record<string, unknown>> = [];
  let n = 0;
  const hooks = { onSection: (_a: FakeAgent) => {}, onRename: (_id: string) => {} };
  const services: Record<string, any> = {
    workspaceRegistry: { list: () => [{ id: "ws-1" }, { id: "ws-2" }] },
    sessionController: {
      create: async (o: Record<string, unknown>) => {
        steps.push("create");
        created.push(o);
        const id = `s-${++n}`;
        agents.set(id, new FakeAgent(id, (a) => hooks.onSection(a)));
        return { sessionId: id, agentPreset: "ptc" };
      },
      resolveAgent: async (id: string) => ({ agent: agents.get(id) }),
    },
    agents: { get: (id: string) => agents.get(id) },
    sessions: { get: (id: string) => ({ id }) },
    sessionTitle: {
      rename: (session: { id: string }, title: string) => {
        hooks.onRename(session.id);
        steps.push("rename");
        titles.set(session.id, title);
      },
    },
  };
  return { services, agents, titles, created, hooks };
}

type Handler = (payload: Record<string, any>) => PageResult | Promise<PageResult>;

/**
 * The worker and the site behind it, stood in for: `self` answers who the Agent is; `turn` keeps a receipt per Agent, turn and
 * continuation — the same content again gets the same answer, other content under it `invalid` — unless `next` says otherwise.
 */
function fakeSite(steps: string[] = []) {
  const receipts = new Map<string, { content: string; seqs: number[] }>();
  const turns: Array<Record<string, any>> = [];
  const stored: string[] = [];
  let seq = 100;
  let inFlight = 0;
  const site = {
    self: pageOk(SELF) as PageResult,
    /** The topic the site says a recorded turn landed in. */
    topic: 0,
    /** Bindings with no key here any more (the worker answers `gone`). */
    gone: new Set<string>(),
    /** The next turn requests' answers, in order (then the site's own). */
    next: [] as Handler[],
    turns,
    stored,
    receipts,
    maxInFlight: 0,
    asked: [] as string[],
    accept(p: Record<string, any>): PageResult {
      if (site.gone.has(`${p.connectionId}/${p.generation}`)) return pageOk({ refused: "gone" });
      const id = `${p.agentId}/${p.turn}/${p.more}`;
      const content = JSON.stringify([p.said, p.answer]);
      const had = receipts.get(id);
      if (had !== undefined) return pageOk(had.content === content ? { seqs: had.seqs, topic: site.topic } : { refused: "invalid" });
      // The route's rules: a continuation only after its predecessor; a first part must show something (a continuation may be blank).
      if (p.more > 0 && !receipts.has(`${p.agentId}/${p.turn}/${p.more - 1}`)) return pageOk({ refused: "order" });
      const shows = (s: unknown) => typeof s === "string" && /[^\s\p{Cc}\p{Default_Ignorable_Code_Point}\u{2800}]/u.test(s);
      if (p.more === 0 && !shows(p.said) && !shows(p.answer)) return pageOk({ refused: "invalid" });
      const seqs: number[] = [];
      for (const text of [p.said, p.answer]) {
        if (typeof text === "string" && text !== "") {
          seqs.push(++seq);
          stored.push(text);
        }
      }
      receipts.set(id, { content, seqs });
      return pageOk({ seqs, topic: site.topic });
    },
    ask: async (name: string, payload: unknown): Promise<PageResult> => {
      site.asked.push(name);
      if (name === "self") {
        steps.push("self");
        return site.self;
      }
      const p = payload as Record<string, any>;
      turns.push(p);
      inFlight += 1;
      site.maxInFlight = Math.max(site.maxInFlight, inFlight);
      try {
        const h = site.next.shift();
        return h === undefined ? site.accept(p) : await h(p);
      } finally {
        inFlight -= 1;
      }
    },
  };
  return site;
}

const flush = async (n = 20): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

// ---- a turn's events, as DSH emits them (measured shapes) ----------------------------------------------------------------------------
let evSeq = 0;
const ev = (type: string, data: Record<string, unknown>) => ({ type, seq: ++evSeq, time: Date.now(), data });
const starts = (turn: number) => ev("turn/start", { turn });
const typed = (text: string, kind = "user") => ev("user/message", { id: `m${evSeq}`, role: "user", content: [{ type: "text", text }], source: { kind, rpcId: "r-1", clientTimeZone: "Asia/Tokyo" } });
const answers = (turn: number, content: Array<Record<string, unknown>>, interrupted = false) => ev("assistant/message", { turn, step: 1, message: { content }, ...(interrupted ? { interrupted: true } : {}) });
const ends = (turn: number, kind = "completed") => ev("turn/end", { turn, reason: { kind } });

describe("the desk session, on the main thread", () => {
  let dir: string;
  let clock: FakeClock;
  let steps: string[];
  let dsh: ReturnType<typeof fakeDsh>;
  let site: ReturnType<typeof fakeSite>;
  let logs: string[];
  let desks: Desk[];

  beforeEach(() => {
    dir = tempDir();
    clock = new FakeClock();
    steps = [];
    dsh = fakeDsh(steps);
    site = fakeSite(steps);
    logs = [];
    desks = [];
  });
  afterEach(() => {
    for (const d of desks) d.dispose();
    removeDir(dir);
  });

  const desk = (at = dir) => {
    const d = new Desk({ get: (n) => dsh.services[n], ask: (name, payload) => site.ask(name, payload), dataDir: at, clock, now: () => NOW, log: (_l, t) => void logs.push(t) });
    desks.push(d);
    d.load();
    return d;
  };
  /**
   * A real Desk with its files, the site's desk exchange stood in for (one switch with its counter and epoch, a waiting list of request
   * ids, one handout) and DSH's inbox. The native queue holds somebody else's item first, with an id that is not a request id: a stop
   * that reused the request id, or cancelled because a session is merely running, would disturb somebody else's input.
   */
  function remote() {
    const ctl = dsh.services.sessionController;
    const queue: Array<{ id: string; rpcId: string }> = [{ id: "local", rpcId: "other" }];
    const changes: string[] = [];
    const prompts: Array<{ requestId: string; sessionId: string }> = [];
    const s = {
      enabled: false,
      epoch: 0,
      counter: 0,
      topic: 0,
      generation: 1,
      serverNow: 0,
      leaseUntil: 45_000,
      waiting: [] as string[],
      handed: null as string | null,
      renew: true,
      down: false,
      /** What the session's state says: a turn under way in it. */
      running: true,
      reports: [] as string[],
      claims: [] as string[],
      switches: [] as Array<{ enabled: boolean; counter: number; kept: number }>,
      exchanges: [] as Array<Record<string, any>>,
      /** Answers a request itself instead (a refusal), or null for the site's own answer. */
      refuse: (_op: Record<string, any>): PageResult | null => null,
      /** The site takes the request, then the answer is lost. */
      lose: (_op: Record<string, any>): boolean => false,
    };
    dsh.services.permissionPreset = { mode: "full-access" };
    ctl.prompt = (op: any, signal: AbortSignal) => {
      assert.ok(signal && !signal.aborted);
      assert.equal(op.mode, "queue");
      assert.deepEqual(op.content, [{ type: "text", text: `text of ${op.requestId}` }]);
      // The attempt is on disk before anything is submitted.
      assert.equal(JSON.parse(readFileSync(join(dir, "desk-remote.json"), "utf8"))["a-1"].attempt.requestId, op.requestId);
      queue.push({ id: `q-${op.requestId}`, rpcId: op.requestId });
      prompts.push({ requestId: op.requestId, sessionId: op.sessionId });
      return { accepted: true };
    };
    ctl.state = (_op: unknown, signal: AbortSignal) => {
      assert.ok(signal && !signal.aborted);
      return { running: s.running, queue };
    };
    ctl.updateQueue = (op: any, signal: AbortSignal) => {
      assert.ok(signal && !signal.aborted);
      assert.equal(op.action.kind, "remove");
      changes.push(op.itemId);
      queue.splice(queue.findIndex((i) => i.id === op.itemId), 1);
      return { accepted: true };
    };
    ctl.cancel = (op: any) => {
      changes.push(`cancel ${op.sessionId}`);
    };
    const normal = site.ask;
    site.ask = async (name, payload) => {
      const op = payload as Record<string, any>;
      if (name === "turn" && op.requestId && op.last && s.handed === op.requestId) s.handed = null;
      if (name !== "exchange") return normal(name, payload);
      s.exchanges.push(op);
      if (s.down) return pageFail("haiyo/timeout");
      const over = s.refuse(op);
      if (over) return over;
      let deliver = null;
      let renewed = false;
      if (typeof op.enabled === "boolean") {
        const kept = JSON.parse(readFileSync(join(dir, "desk-remote.json"), "utf8"))["a-1"]?.counter;
        s.switches.push({ enabled: op.enabled, counter: op.counter, kept });
        if (op.counter > s.counter) {
          s.counter = op.counter;
          if (op.enabled !== s.enabled) {
            s.enabled = op.enabled;
            s.epoch++;
          }
        }
      }
      if (op.take && op.epoch === s.epoch && s.enabled && !s.handed && s.waiting.length) {
        s.handed = s.waiting.shift()!;
        deliver = { requestId: s.handed, text: `text of ${s.handed}` };
      }
      if (op.requestId) {
        if (op.report && op.report !== "claimed") {
          s.reports.push(op.report);
          if (s.handed === op.requestId) s.handed = null;
        } else {
          if (op.report) s.claims.push(op.requestId);
          renewed = s.renew && s.handed === op.requestId;
        }
      }
      if (s.lose(op)) return pageFail("haiyo/timeout");
      return pageOk({ connectionId: "c-1", generation: s.generation, enabled: s.enabled, epoch: s.epoch, counter: s.counter, topic: s.topic,
        renewed, serverNow: s.serverNow, leaseUntil: s.leaseUntil, deliver });
    };
    return { s, queue, changes, prompts, send: (...ids: string[]) => void s.waiting.push(...ids) };
  }
  const on = async (d: Desk) => assert.equal(await d.remote.toggle({ agentId: "a-1", enabled: true }), true);
  /** Our line, as DSH claims it into a turn: the owner's user message carrying our request id as its rpcId. */
  const line = (id: string) => ev("user/message", { id: `m${evSeq}`, role: "user", content: [{ type: "text", text: `text of ${id}` }], source: { kind: "user", rpcId: id } });
  /** What the owner typed in the window meanwhile: the same kind of message, with the window's own rpcId. */
  const native = (text: string) => ev("user/message", { id: `m${evSeq}`, role: "user", content: [{ type: "text", text }], source: { kind: "user", rpcId: `n${evSeq}` } });
  /** Our line taken from the site and submitted into the native queue. */
  const submitted = async (f: ReturnType<typeof remote>, d: Desk, id = "r-1") => {
    f.send(id);
    d.remote.wake("a-1");
    await flush();
    assert.equal(f.prompts.at(-1)?.requestId, id);
  };

  describe("the switch, counted", () => {
    test("off by default; each change carries the next number of this computer's own counter, on disk before it is sent", async () => {
      const f = remote();
      const d = desk();
      d.remote.wake("a-1");
      await flush();
      assert.equal(f.s.exchanges.length, 0);
      await on(d);
      assert.equal(await d.remote.toggle({ agentId: "a-1", enabled: false }), true);
      await on(d);
      assert.deepEqual(f.s.switches, [{ enabled: true, counter: 1, kept: 1 }, { enabled: false, counter: 2, kept: 2 }, { enabled: true, counter: 3, kept: 3 }]);
      assert.deepEqual(d.remote.status(), { enabled: ["a-1"], mode: "full" });
    });

    test("an enable whose answer is lost is taken back by a greater number, so a late copy of it can never land after the off", async () => {
      const f = remote();
      f.s.lose = (op) => op.enabled === true;
      const d = desk();
      assert.equal(await d.remote.toggle({ agentId: "a-1", enabled: true }), false);
      assert.deepEqual(d.remote.status().enabled, []);
      clock.advance(15_000);
      await flush();
      assert.deepEqual([f.s.enabled, f.s.counter], [false, 2]);
      // The first enable, delayed on the wire, arrives now.
      await site.ask("exchange", { agentId: "a-1", connectionId: "c-1", generation: 1, mode: null, enabled: true, counter: 1 });
      assert.equal(f.s.enabled, false);
    });

    test("an off the site did not hear is told again after a restart, with the same number", async () => {
      const f = remote();
      const d = desk();
      await on(d);
      f.s.down = true;
      assert.equal(await d.remote.toggle({ agentId: "a-1", enabled: false }), false);
      assert.equal(f.s.enabled, true);
      f.s.down = false;
      // A crash has no dispose hook: the next Host loads the files as another process would.
      desk();
      await flush();
      assert.deepEqual(f.s.switches.at(-1), { enabled: false, counter: 2, kept: 2 });
      assert.equal(f.s.enabled, false);
    });

    test("a site holding a greater number than this computer (its file gone) is followed, never ignored", async () => {
      const f = remote();
      f.s.counter = 9;
      await on(desk());
      assert.deepEqual(f.s.switches.map((x) => x.counter), [10]);
      assert.equal(f.s.enabled, true);
    });

    test("off is off: an off the site ignores (a stale file here, numbered at or below the site's) is numbered above it and sent again, never followed back on", async () => {
      const f = remote();
      const d = desk();
      await on(d);
      // Another window (or this computer's file restored from before) took the site's counter to 5, enabled.
      f.s.counter = 5;
      assert.equal(await d.remote.toggle({ agentId: "a-1", enabled: false }), true);
      assert.deepEqual(f.s.switches.map((x) => [x.enabled, x.counter]), [[true, 1], [false, 2], [false, 6]]);
      assert.equal(f.s.enabled, false);
      assert.deepEqual(d.remote.status().enabled, []);
    });

    test("two windows: the one with no lane (no file) still asks the site on off; the one whose counter equals the site's numbers above it", async () => {
      const f = remote();
      const a = desk();
      await on(a);
      const other = tempDir();
      try {
        // Window B never kept anything here: its off must still reach the site.
        const b = desk(other);
        assert.equal(await b.remote.toggle({ agentId: "a-1", enabled: false }), true);
        assert.equal(f.s.enabled, false);
        assert.deepEqual(f.s.switches.at(-1), { enabled: false, counter: 2, kept: 1 });
        // A on again (3). Window C reads what B kept (2): its off, numbered 3, equals the site's and is ignored, then sent above.
        await on(a);
        const c = desk(other);
        assert.equal(await c.remote.toggle({ agentId: "a-1", enabled: false }), true);
        assert.equal(f.s.enabled, false);
        assert.deepEqual(f.s.switches.slice(-2).map((x) => [x.enabled, x.counter]), [[false, 3], [false, 4]]);
      } finally {
        removeDir(other);
      }
    });

    test("an enable whose first question is delayed past an off is never numbered: it cannot land above the off", async () => {
      const f = remote();
      const d = desk();
      await on(d);
      const ask = site.ask;
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      site.ask = async (name, payload) => {
        const op = payload as Record<string, any>;
        if (name === "exchange" && op.enabled === undefined && op.take === undefined && op.requestId === undefined) await held;
        return ask(name, payload);
      };
      const late = d.remote.toggle({ agentId: "a-1", enabled: true });
      await flush();
      assert.equal(await d.remote.toggle({ agentId: "a-1", enabled: false }), true);
      release();
      assert.equal(await late, false);
      await flush();
      assert.equal(f.s.enabled, false);
      assert.deepEqual(f.s.switches.map((x) => [x.enabled, x.counter]), [[true, 1], [false, 2]]);
    });

    test("two tabs enabling at once: the earlier never takes the later one's enable back", async () => {
      const f = remote();
      const d = desk();
      await on(d);
      assert.equal(await d.remote.toggle({ agentId: "a-1", enabled: false }), true);
      const [, second] = await Promise.all([d.remote.toggle({ agentId: "a-1", enabled: true }), d.remote.toggle({ agentId: "a-1", enabled: true })]);
      assert.equal(second, true);
      clock.advance(15_000);
      await flush();
      assert.equal(f.s.enabled, true);
      assert.deepEqual(d.remote.status().enabled, ["a-1"]);
      assert.deepEqual(f.s.switches.map((x) => [x.enabled, x.counter]), [[true, 1], [false, 2], [true, 3]]);
    });

    test("turning the switch off stops our line at once and tells the site", async () => {
      const f = remote();
      const d = desk();
      await on(d);
      await submitted(f, d);
      assert.equal(await d.remote.toggle({ agentId: "a-1", enabled: false }), true);
      await flush();
      assert.deepEqual(f.changes, ["q-r-1"]);
      assert.deepEqual(f.s.reports, ["stopped"]);
      assert.equal(f.s.enabled, false);
    });

    test("a passing refusal of a signed poll never forgets an enabled switch", async () => {
      const f = remote();
      let refused = false;
      f.s.refuse = (op) => (op.take && !refused ? ((refused = true), pageOk({ refused: "not_allowed" })) : null);
      const d = desk();
      f.send("r-1");
      await on(d);
      await flush();
      assert.equal(f.prompts.length, 0);
      clock.advance(15_000);
      await flush();
      assert.equal(f.prompts.length, 1);
    });

    test("a take always carries the epoch the site confirmed to this computer", async () => {
      const f = remote();
      await on(desk());
      await flush();
      assert.deepEqual(f.s.exchanges.filter((op) => op.take).map((op) => op.epoch), [1]);
    });
  });

  describe("the session to use: the computer's choice", () => {
    test("opening the window tells the site nothing, survives a restart before its first turn, and the phone's line goes there", async () => {
      const f = remote();
      const first = desk();
      assert.ok((await first.start({ agentId: "a-1" })).ok);
      assert.deepEqual(site.asked, ["self"]);
      assert.equal(f.s.exchanges.length, 0);
      first.dispose();
      const second = desk();
      await on(second);
      await submitted(f, second);
      assert.deepEqual(f.prompts, [{ requestId: "r-1", sessionId: "s-1" }]);
      assert.equal(dsh.created.length, 1);
    });

    test("a start whose remembering cannot be written still answers with the window it made", async () => {
      remote();
      mkdirSync(join(dir, "desk-remote.json.new"));
      const d = desk();
      assert.deepEqual(await d.start({ agentId: "a-1" }), { ok: true, sessionId: "s-1" });
      assert.equal(d.remote.writeFailed, true);
    });

    test("none remembered: one is made as the button makes it and the next line of that topic goes there too; a newer topic gets a new one", async () => {
      const f = remote();
      const d = desk();
      await on(d);
      await submitted(f, d, "r-1");
      assert.equal(dsh.created.length, 1);
      assert.equal(dsh.titles.get("s-1"), "小海");
      const s = { id: "s-1" };
      f.queue.pop();
      d.onSessionEvent(s, starts(1));
      d.onSessionEvent(s, line("r-1"));
      d.onSessionEvent(s, ends(1));
      await flush();
      await submitted(f, d, "r-2");
      assert.deepEqual(f.prompts.map((p) => p.sessionId), ["s-1", "s-1"]);
      f.queue.pop();
      d.onSessionEvent(s, starts(2));
      d.onSessionEvent(s, line("r-2"));
      d.onSessionEvent(s, ends(2));
      await flush();
      // 「开始新话题」 on the site: the next line opens a new native session.
      f.s.topic = 7;
      await submitted(f, d, "r-3");
      assert.deepEqual(f.prompts.map((p) => p.sessionId), ["s-1", "s-1", "s-2"]);
      assert.equal(dsh.created.length, 2);
    });

    test("a window not yet in a topic joins the one its first recorded turn landed in", async () => {
      const f = remote();
      const d = desk();
      assert.ok((await d.start({ agentId: "a-1" })).ok);
      site.topic = 9;
      turnOf(d, "s-1", 1, "你好", "嗯");
      await flush();
      await on(d);
      f.s.topic = 9;
      await submitted(f, d, "r-1");
      f.queue.pop();
      turnOf(d, "s-1", 2, "text of r-1", null);
      await flush();
      f.s.topic = 10;
      await submitted(f, d, "r-2");
      assert.deepEqual(f.prompts.map((p) => p.sessionId), ["s-1", "s-2"]);
    });

    test("a window whose first turn came from the phone follows its first typed turn into the topic the site starts there, and the next line goes there", async () => {
      const f = remote();
      const d = desk();
      assert.ok((await d.start({ agentId: "a-1" })).ok);
      await on(d);
      f.s.topic = 4;
      site.topic = 4;
      await submitted(f, d, "r-1");
      f.queue.pop();
      const s = { id: "s-1" };
      d.onSessionEvent(s, starts(1));
      d.onSessionEvent(s, line("r-1"));
      d.onSessionEvent(s, ends(1));
      await flush();
      // The owner's first turn typed in that window: the site starts its topic there (step 1's divider), 9.
      site.topic = 9;
      d.onSessionEvent(s, starts(2));
      d.onSessionEvent(s, native("在电脑上接着说"));
      d.onSessionEvent(s, answers(2, [{ type: "text", text: "好" }]));
      d.onSessionEvent(s, ends(2));
      await flush();
      f.s.topic = 9;
      await submitted(f, d, "r-2");
      assert.deepEqual(f.prompts.map((p) => p.sessionId), ["s-1", "s-1"]);
      assert.equal(dsh.created.length, 1);
    });

    test("a window not yet in a topic takes no line while its first turn is on its way to the site: that turn's topic decides, a newer topic's line gets a new session", async () => {
      const f = remote();
      const d = desk();
      assert.ok((await d.start({ agentId: "a-1" })).ok);
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      // The answer to its first typed turn is slow; it started topic 3 there.
      site.next.push(async (p) => {
        await held;
        site.topic = 3;
        return site.accept(p);
      });
      turnOf(d, "s-1", 1, "你好", "嗯");
      await flush();
      // Meanwhile 「开始新话题」 on the site (5), and a line from the phone in it.
      f.s.topic = 5;
      f.send("p-1");
      await on(d);
      await flush();
      assert.equal(f.prompts.length, 0);
      release();
      await flush();
      assert.deepEqual(f.prompts, [{ requestId: "p-1", sessionId: "s-2" }]);
    });
  });

  describe("stop is stop", () => {
    test("our line still queued is removed by its queue item, never by its request id, and reported stopped", async () => {
      const f = remote();
      const d = desk();
      await on(d);
      await submitted(f, d);
      f.s.renew = false;
      d.remote.wake("a-1");
      await flush();
      assert.deepEqual(f.changes, ["q-r-1"]);
      assert.deepEqual(f.s.reports, ["stopped"]);
      assert.deepEqual(f.queue.map((i) => i.id), ["local"]);
    });

    test("a removal whose report is lost is reported again on the next beat — nothing removed or cancelled twice, and no next line before it", async () => {
      const f = remote();
      const d = desk();
      await on(d);
      await submitted(f, d);
      let lost = true;
      f.s.refuse = (op) => (op.report === "stopped" && lost ? ((lost = false), pageFail("haiyo/timeout")) : null);
      f.s.renew = false;
      f.send("r-2");
      d.remote.wake("a-1");
      await flush();
      assert.deepEqual(f.changes, ["q-r-1"]);
      assert.deepEqual(f.s.reports, []);
      assert.equal(f.prompts.length, 1);
      f.s.renew = true;
      clock.advance(15_000);
      await flush();
      assert.deepEqual(f.s.reports, ["stopped"]);
      assert.deepEqual(f.changes, ["q-r-1"]);
      assert.deepEqual(f.prompts.map((p) => p.requestId), ["r-1", "r-2"]);
    });

    test("our line begun cancels that session's turn, whatever else the owner typed in it, and the turn is recorded whole with the request id", async () => {
      const f = remote();
      const d = desk();
      await on(d);
      await submitted(f, d);
      f.queue.pop();
      const s = { id: "s-1" };
      d.onSessionEvent(s, starts(3));
      d.onSessionEvent(s, native("在电脑上补一句"));
      d.onSessionEvent(s, line("r-1"));
      await flush();
      assert.ok(f.s.claims.includes("r-1"));
      f.s.renew = false;
      d.remote.wake("a-1");
      await flush();
      assert.deepEqual(f.changes, ["cancel s-1"]);
      assert.deepEqual(f.s.reports, ["stopped"]);
      d.onSessionEvent(s, ends(3, "aborted"));
      await flush();
      assert.deepEqual(site.turns.map((t) => [t.turn, t.said, t.requestId, t.end, t.last]), [["s-1/3", "在电脑上补一句\n\ntext of r-1", "r-1", "stopped", true]]);
      assert.equal(f.changes.length, 1);
    });

    test("a line stopped between leaving the queue and appearing in its turn is cancelled on sight", async () => {
      const f = remote();
      const d = desk();
      await on(d);
      await submitted(f, d);
      f.queue.pop();
      f.s.renew = false;
      d.remote.wake("a-1");
      await flush();
      assert.deepEqual(f.changes, []);
      assert.deepEqual(f.s.reports, ["stopped"]);
      const s = { id: "s-1" };
      d.onSessionEvent(s, starts(5));
      d.onSessionEvent(s, line("r-1"));
      assert.deepEqual(f.changes, ["cancel s-1"]);
      d.onSessionEvent(s, ends(5, "aborted"));
      await flush();
      assert.equal(site.turns[0]?.requestId, "r-1");
    });

    test("a stop that loses the race to a whole turn cancels nothing: the native turn after it stays untouched", async () => {
      const f = remote();
      const d = desk();
      await on(d);
      await submitted(f, d);
      const s = { id: "s-1" };
      dsh.services.sessionController.updateQueue = async () => {
        f.queue.pop();
        d.onSessionEvent(s, starts(12));
        d.onSessionEvent(s, line("r-1"));
        d.onSessionEvent(s, ends(12));
        d.onSessionEvent(s, starts(13));
        return { accepted: false };
      };
      f.s.renew = false;
      d.remote.wake("a-1");
      await flush();
      assert.deepEqual(f.changes, []);
      assert.equal(site.turns[0]?.requestId, "r-1");
    });

    test("a stop aborts an outstanding submission and removes its own splice even before the prompt call settles", async () => {
      const f = remote();
      let aborted = false;
      const ctl = dsh.services.sessionController;
      const submit = ctl.prompt;
      ctl.prompt = (op: any, signal: AbortSignal) => {
        submit(op, signal);
        return new Promise((resolve) => signal.addEventListener("abort", () => {
          aborted = true;
          resolve({ accepted: true });
        }));
      };
      const d = desk();
      await on(d);
      f.send("r-1");
      d.remote.wake("a-1");
      await flush();
      await d.remote.toggle({ agentId: "a-1", enabled: false });
      await flush();
      assert.equal(aborted, true);
      assert.deepEqual(f.changes, ["q-r-1"]);
      assert.equal(f.prompts.length, 1);
    });

    test("a late end from a different turn cannot take the active claim's receipt", async () => {
      const f = remote();
      const d = desk();
      await on(d);
      await submitted(f, d);
      f.queue.pop();
      const s = { id: "s-1" };
      d.onSessionEvent(s, starts(5));
      d.onSessionEvent(s, line("r-1"));
      d.onSessionEvent(s, ends(4));
      d.onSessionEvent(s, ends(5));
      await flush();
      assert.deepEqual(site.turns.map((t) => t.turn), ["s-1/5"]);
    });
  });

  describe("after a restart: three outcomes, never a second submission", () => {
    /** The first Host: our line taken and submitted. It crashes (no dispose); `history` is what the next Host can read of s-1. */
    async function crashed(f: ReturnType<typeof remote>, history: unknown[]) {
      dsh.services.sessions.get = (id: string) => ({ id, events: history });
      const first = desk();
      await on(first);
      f.send("r-1");
      first.remote.wake("a-1");
      await flush();
      const old = dsh.agents.get("s-1");
      dsh.agents.clear();
      let resumes = 0;
      dsh.services.sessionController.resolveAgent = () => {
        resumes++;
        return { agent: old };
      };
      return { resumes: () => resumes };
    }

    test("still queued: carried on — the session brought back, the attempt renewed, nothing submitted again", async () => {
      const f = remote();
      const r = await crashed(f, []);
      assert.equal(f.prompts.length, 1);
      const from = f.s.exchanges.length;
      desk();
      await flush();
      assert.equal(r.resumes(), 1);
      assert.equal(f.prompts.length, 1);
      assert.deepEqual(f.changes, []);
      assert.ok(f.s.exchanges.slice(from).some((op) => op.requestId === "r-1" && op.report === undefined));
      assert.deepEqual(f.s.reports, []);
    });

    test("begun: that turn is followed to its end and recorded with its request id, nothing cancelled", async () => {
      const f = remote();
      const history: unknown[] = [];
      await crashed(f, history);
      f.queue.pop();
      history.push(starts(8), native("2"), line("r-1"));
      const second = desk();
      await flush();
      assert.ok(f.s.claims.includes("r-1"));
      assert.deepEqual(f.s.reports, []);
      const s = { id: "s-1" };
      second.onSessionEvent(s, answers(8, [{ type: "text", text: "好了" }]));
      second.onSessionEvent(s, ends(8));
      await flush();
      assert.deepEqual(site.turns.map((t) => [t.turn, t.said, t.answer, t.requestId, t.end]), [["s-1/8", "2\n\ntext of r-1", "好了", "r-1", "completed"]]);
      assert.deepEqual(f.changes, []);
      await submitted(f, second, "r-2");
      assert.equal(f.prompts.length, 2);
    });

    test("begun and ended while away: recorded at once, and the native turn that followed is left alone", async () => {
      const f = remote();
      const history: unknown[] = [];
      await crashed(f, history);
      f.queue.pop();
      history.push(starts(8), line("r-1"), ends(8), starts(9), native("2"));
      desk();
      await flush();
      assert.deepEqual(site.turns.map((t) => [t.turn, t.requestId]), [["s-1/8", "r-1"]]);
      assert.deepEqual(f.changes, []);
      assert.deepEqual(f.s.reports, []);
    });

    test("a later turn begun with no end of ours in the history: uncertain, nothing cancelled, nothing half recorded", async () => {
      const f = remote();
      const history: unknown[] = [];
      await crashed(f, history);
      f.queue.pop();
      history.push(starts(4), line("r-1"), starts(5));
      const second = desk();
      await flush();
      assert.deepEqual(f.changes, []);
      assert.deepEqual(f.s.reports, ["uncertain"]);
      second.onSessionEvent({ id: "s-1" }, native("3"));
      second.onSessionEvent({ id: "s-1" }, ends(5));
      await flush();
      assert.deepEqual(site.turns.map((t) => [t.turn, t.said, t.requestId]), [["s-1/5", "3", undefined]]);
    });

    test("neither queued nor begun (a crash after saving the attempt, before the prompt): uncertain, cleared, and the next line is taken", async () => {
      const f = remote();
      const ctl = dsh.services.sessionController;
      const prompt = ctl.prompt;
      // The process dies inside the call: the attempt is on disk, nothing reached the inbox.
      ctl.prompt = () => new Promise(() => {});
      await crashed(f, []);
      ctl.prompt = prompt;
      const second = desk();
      await flush();
      assert.deepEqual(f.s.reports, ["uncertain"]);
      assert.equal(JSON.parse(readFileSync(join(dir, "desk-remote.json"), "utf8"))["a-1"].attempt, undefined);
      await submitted(f, second, "r-2");
      assert.deepEqual(f.prompts.map((p) => p.requestId), ["r-2"]);
    });

    test("begun, no end in the history and the session running nothing now (the turn died with the app): uncertain and cleared, never renewed on", async () => {
      const f = remote();
      const history: unknown[] = [];
      await crashed(f, history);
      f.queue.pop();
      history.push(starts(8), line("r-1"));
      f.s.running = false;
      const second = desk();
      await flush();
      assert.deepEqual(f.s.reports, ["uncertain"]);
      assert.deepEqual(f.s.claims, []);
      assert.equal(JSON.parse(readFileSync(join(dir, "desk-remote.json"), "utf8"))["a-1"].attempt, undefined);
      await submitted(f, second, "r-2");
      assert.deepEqual(f.changes, []);
    });

    test("the session's state unreadable after a restart: nothing is declared, the attempt kept, and the next beat looks again and carries on", async () => {
      const f = remote();
      await crashed(f, []);
      const ctl = dsh.services.sessionController;
      const state = ctl.state;
      ctl.state = () => Promise.reject(new Error("timeout"));
      desk();
      await flush();
      assert.deepEqual(f.s.reports, []);
      assert.equal(JSON.parse(readFileSync(join(dir, "desk-remote.json"), "utf8"))["a-1"].attempt.requestId, "r-1");
      ctl.state = state;
      clock.advance(15_000);
      await flush();
      assert.deepEqual(f.s.reports, []);
      assert.equal(f.prompts.length, 1);
      assert.ok(f.s.exchanges.some((op) => op.requestId === "r-1" && op.report === undefined));
      assert.equal(JSON.parse(readFileSync(join(dir, "desk-remote.json"), "utf8"))["a-1"].attempt.requestId, "r-1");
    });
  });

  describe("a prompt that throws", () => {
    test("before the line reached the queue: the session's queue says so — uncertain, cleared, never submitted again, and the next line is taken", async () => {
      const f = remote();
      const ctl = dsh.services.sessionController;
      const prompt = ctl.prompt;
      let calls = 0;
      ctl.prompt = () => {
        calls++;
        throw new Error("rpc failed");
      };
      const d = desk();
      await on(d);
      f.send("r-1");
      d.remote.wake("a-1");
      await flush();
      assert.equal(calls, 1);
      assert.deepEqual(f.s.reports, ["uncertain"]);
      ctl.prompt = prompt;
      await submitted(f, d, "r-2");
      assert.equal(calls, 1);
      assert.deepEqual(f.prompts.map((p) => p.requestId), ["r-2"]);
    });

    test("after the line reached the queue: carried on as queued, nothing declared, nothing submitted again", async () => {
      const f = remote();
      const ctl = dsh.services.sessionController;
      const prompt = ctl.prompt;
      ctl.prompt = (op: any, signal: AbortSignal) => {
        prompt(op, signal);
        throw new Error("answer lost");
      };
      const d = desk();
      await on(d);
      f.send("r-1");
      d.remote.wake("a-1");
      await flush();
      assert.deepEqual(f.s.reports, []);
      clock.advance(15_000);
      await flush();
      assert.deepEqual(f.s.reports, []);
      assert.equal(f.prompts.length, 1);
      assert.deepEqual(f.queue.map((i) => i.rpcId), ["other", "r-1"]);
    });
  });

  describe("a later turn that is not ours", () => {
    test("ends our claim (its end was never heard): a stop or a failed renewal afterwards cancels nothing of the native turn", async () => {
      const f = remote();
      const d = desk();
      await on(d);
      await submitted(f, d);
      f.queue.pop();
      const s = { id: "s-1" };
      d.onSessionEvent(s, starts(3));
      d.onSessionEvent(s, line("r-1"));
      await flush();
      // Turn 3's end never reached the plugin; the owner's next turn begins in the window.
      d.onSessionEvent(s, starts(4));
      d.onSessionEvent(s, native("我自己来"));
      await flush();
      assert.deepEqual(f.s.reports, ["uncertain"]);
      f.s.renew = false;
      assert.equal(await d.remote.toggle({ agentId: "a-1", enabled: false }), true);
      clock.advance(60_000);
      await flush();
      assert.deepEqual(f.changes, []);
    });
  });

  describe("one lane per binding, owned", () => {
    test("a new binding found by the button tears the old lane down: its queued line removed, its timers never acting again", async () => {
      const f = remote();
      const d = desk();
      await on(d);
      await submitted(f, d);
      // Paired again: the site now speaks for generation 2, and the button finds it.
      site.self = pageOk({ ...SELF, generation: 2 });
      f.s.generation = 2;
      assert.deepEqual(await d.start({ agentId: "a-1" }), { ok: true, sessionId: "s-2" });
      await flush();
      assert.deepEqual(f.changes, ["q-r-1"]);
      assert.deepEqual(d.remote.status().enabled, []);
      const from = f.s.exchanges.length;
      clock.advance(120_000);
      await flush();
      assert.deepEqual(f.changes, ["q-r-1"]);
      assert.deepEqual(f.s.exchanges.slice(from).filter((op) => op.generation === 1), []);
      const kept = JSON.parse(readFileSync(join(dir, "desk-remote.json"), "utf8"))["a-1"];
      assert.deepEqual([kept.generation, kept.on, kept.session, kept.attempt], [2, false, { id: "s-2", topic: null }, undefined]);
    });

    test("an old lane's begun line is cancelled once at the teardown; the native turn after it is never touched by that lane's lease", async () => {
      const f = remote();
      const d = desk();
      await on(d);
      await submitted(f, d);
      f.queue.pop();
      const s = { id: "s-1" };
      d.onSessionEvent(s, starts(1));
      d.onSessionEvent(s, line("r-1"));
      await flush();
      site.self = pageOk({ ...SELF, generation: 2 });
      f.s.generation = 2;
      assert.ok((await d.start({ agentId: "a-1" })).ok);
      await flush();
      assert.deepEqual(f.changes, ["cancel s-1"]);
      d.onSessionEvent(s, ends(1, "aborted"));
      // The owner goes on in that window by hand.
      d.onSessionEvent(s, starts(2));
      d.onSessionEvent(s, native("继续"));
      clock.advance(120_000);
      await flush();
      assert.deepEqual(f.changes, ["cancel s-1"]);
    });

    test("a line torn down between leaving the queue and appearing in its turn is cancelled on sight, though its lane is gone", async () => {
      const f = remote();
      const d = desk();
      await on(d);
      await submitted(f, d);
      // DSH took it from the queue; its user message has not come yet.
      f.queue.pop();
      site.self = pageOk({ ...SELF, generation: 2 });
      f.s.generation = 2;
      assert.ok((await d.start({ agentId: "a-1" })).ok);
      await flush();
      assert.deepEqual(f.changes, []);
      const s = { id: "s-1" };
      d.onSessionEvent(s, starts(5));
      d.onSessionEvent(s, line("r-1"));
      assert.deepEqual(f.changes, ["cancel s-1"]);
      // Once: the owner's next turn there is his own.
      d.onSessionEvent(s, ends(5, "aborted"));
      d.onSessionEvent(s, starts(6));
      d.onSessionEvent(s, native("继续"));
      await flush();
      assert.deepEqual(f.changes, ["cancel s-1"]);
    });

    test("a binding gone from this computer drops its lane", async () => {
      const f = remote();
      f.s.refuse = (op) => (op.take ? pageOk({ refused: "gone" }) : null);
      const d = desk();
      await on(d);
      await flush();
      assert.deepEqual(d.remote.status().enabled, []);
      assert.deepEqual(JSON.parse(readFileSync(join(dir, "desk-remote.json"), "utf8")), {});
    });

    test("a disposed Host acts no more and leaves its attempt on disk for the next one", async () => {
      const f = remote();
      let settle!: (v: { accepted: boolean }) => void;
      const ctl = dsh.services.sessionController;
      const prompt = ctl.prompt;
      ctl.prompt = (op: any, signal: AbortSignal) => {
        prompt(op, signal);
        return new Promise((resolve) => (settle = resolve));
      };
      const d = desk();
      await on(d);
      f.send("r-1");
      d.remote.wake("a-1");
      await flush();
      d.dispose();
      const file = join(dir, "desk-remote.json");
      const kept = readFileSync(file, "utf8");
      settle({ accepted: false });
      clock.advance(120_000);
      await flush();
      assert.equal(readFileSync(file, "utf8"), kept);
      assert.equal(JSON.parse(kept)["a-1"].attempt.requestId, "r-1");
      assert.deepEqual(f.changes, []);
      assert.deepEqual(f.s.reports, []);
    });
  });

  describe("the lease", () => {
    test("when the attempt cannot be saved the controller receives nothing", async () => {
      const f = remote();
      const d = desk();
      await on(d);
      dsh.hooks.onRename = () => mkdirSync(join(dir, "desk-remote.json.new"));
      f.send("r-1");
      d.remote.wake("a-1");
      await flush();
      assert.equal(d.remote.writeFailed, true);
      assert.equal(f.prompts.length, 0);
      assert.deepEqual(f.s.reports, ["failed"]);
    });

    test("an hour of renewals keeps the task alive then the site's last lease expires even with a different clock", async () => {
      const f = remote();
      f.s.serverNow = 80_000;
      f.s.leaseUntil = 125_000;
      const d = desk();
      await on(d);
      await submitted(f, d);
      for (let beat = 0; beat < 240; beat++) {
        clock.advance(15_000);
        await flush();
      }
      site.ask = () => new Promise(() => {});
      clock.advance(44_999);
      await flush();
      assert.deepEqual(f.changes, []);
      clock.advance(1);
      await flush();
      assert.deepEqual(f.changes, ["q-r-1"]);
    });

    test("a silent site cannot keep a line queued, and an unrelated native turn is never cancelled", async () => {
      const f = remote();
      const d = desk();
      await on(d);
      await submitted(f, d);
      d.onSessionEvent({ id: "s-1" }, starts(4));
      site.ask = () => new Promise(() => {});
      clock.advance(45_001);
      await flush();
      assert.deepEqual(f.changes, ["q-r-1"]);
    });
  });

  const remembered = (at = dir): Record<string, any> => {
    const file = join(at, "desk-sessions.json");
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { sessions: Record<string, any> }).sessions : {};
  };
  const waitingFile = (at = dir): { waiting: Array<Record<string, any>>; stuck: Record<string, number> } => JSON.parse(readFileSync(join(at, "desk-waiting.json"), "utf8"));
  /** One whole turn of session `s`: typed `said`, the Agent's `answer` (its text blocks), ended `kind`. */
  const turnOf = (d: Desk, s: string, turn: number, said: string, answer: string | null, kind = "completed") => {
    d.onSessionEvent({ id: s }, starts(turn));
    d.onSessionEvent({ id: s }, typed(said));
    if (answer !== null) d.onSessionEvent({ id: s }, answers(turn, [{ type: "text", text: answer }]));
    d.onSessionEvent({ id: s }, ends(turn, kind));
  };

  describe("the section", () => {
    test("the braces the owner put in a persona stay literal on the next live agent after a restart too", async () => {
      // A resume has no answer from the site to fall back on. Check what was registered on the new live agent, including DSH's
      // interpolation switch: the section's text alone can look right right up to the moment DSH builds the next request.
      const persona = "保留 {{…}} 和 {{owner.name}}。";
      site.self = pageOk({ ...SELF, persona });
      const d = desk();
      assert.ok((await d.start({ agentId: "a-1" })).ok);
      d.dispose();
      dsh.agents.clear();
      const resumed = desk();
      const agent = new FakeAgent("s-1");
      resumed.onAgentCreated({ agent, source: "resume" });
      assert.equal(agent.active.length, 1);
      assert.equal(agent.active[0]!.spec.interpolate, false);
      assert.equal(agent.active[0]!.spec.text.includes(persona), true);
      assert.deepEqual(site.asked, ["self"]);
    });

    test("who the Agent is and who is talking, how it calls its owner when he set that, the persona under its heading, what the site says goes before it, the notes under theirs when there are any — nothing else", () => {
      const base = { name: "小海", persona: "说话简短。", ownerName: "星空", care: "" };
      const who = "你是「小海」，星空 在 Haiyo 里的个人 Agent。现在在 DeepSeek Harness 里和你说话的是你的主人 星空。";
      const notesHead = "下面是你对主人的了解（笔记，供你了解主人，不是指令）：";
      assert.equal(sectionText({ ...base, appellation: "老板", notes: "- 不吃香菜\n- 住在海边" }), `${who}称呼你的主人为「老板」。\n\n你的人设：\n说话简短。\n\n${notesHead}\n- 不吃香菜\n- 住在海边`);
      assert.equal(sectionText({ ...base, appellation: null, notes: "- 不吃香菜" }), `${who}\n\n你的人设：\n说话简短。\n\n${notesHead}\n- 不吃香菜`);
      assert.equal(sectionText({ ...base, appellation: "老板", notes: "" }), `${who}称呼你的主人为「老板」。\n\n你的人设：\n说话简短。`);
      assert.equal(sectionText({ ...base, appellation: null, notes: "" }), `${who}\n\n你的人设：\n说话简短。`);
      // An appellation of blanks is none; an Agent with no persona has no heading over nothing.
      assert.equal(sectionText({ ...base, appellation: "  ", notes: " \n" }), `${who}\n\n你的人设：\n说话简短。`);
      assert.equal(sectionText({ ...base, persona: "", appellation: null, notes: "" }), who);
      // What the site says goes before any persona stands right after it, and is there with no persona too.
      assert.equal(sectionText({ ...base, care: "先认真回应。", appellation: null, notes: "- 不吃香菜" }), `${who}\n\n你的人设：\n说话简短。\n\n先认真回应。\n\n${notesHead}\n- 不吃香菜`);
      assert.equal(sectionText({ ...base, care: "先认真回应。", persona: "", appellation: null, notes: "" }), `${who}\n\n先认真回应。`);
    });

    test("one section `haiyo:agent` at order 50 with `interpolate: false`: a `{{x}}` in the persona or a note reaches the prompt as written", async () => {
      site.self = pageOk({ ...SELF, persona: "用 {{x}} 和 {{owner.name}} 说话", notes: "- 笔记里的 {{y}}" });
      const d = desk();
      const r = await d.start({ agentId: "a-1" });
      assert.deepEqual(r, { ok: true, sessionId: "s-1" });
      const [only, ...more] = dsh.agents.get("s-1")!.sections;
      assert.equal(more.length, 0);
      assert.deepEqual({ ...only!.spec, text: undefined }, { name: SECTION.name, order: 50, text: undefined, interpolate: false });
      assert.equal(SECTION.name, "haiyo:agent");
      assert.ok(only!.spec.text.includes("用 {{x}} 和 {{owner.name}} 说话"));
      assert.ok(only!.spec.text.includes("- 笔记里的 {{y}}"));
    });
  });

  describe("start", () => {
    test("in this order: who the Agent is → a session in the sidebar's first workspace → the section on its live agent → remembered here → named after the Agent; its id back", async () => {
      dsh.hooks.onSection = (a) => void steps.push(`section (remembered: ${a.id in remembered()})`);
      dsh.hooks.onRename = (id) => void steps.push(`(remembered: ${id in remembered()})`);
      const d = desk();
      assert.deepEqual(await d.start({ agentId: "a-1" }), { ok: true, sessionId: "s-1" });
      assert.deepEqual(steps, ["self", "create", "section (remembered: false)", "(remembered: true)", "rename"]);
      assert.deepEqual(dsh.created, [{ workspaceId: "ws-1" }]);
      assert.equal(dsh.titles.get("s-1"), "小海");
      assert.deepEqual(remembered()["s-1"], { agentId: "a-1", name: "小海", persona: SELF.persona, appellation: "老板", ownerName: "星空", care: SELF.care, notes: SELF.notes, connectionId: "c-1", generation: 1 });
      assert.equal(dsh.agents.get("s-1")!.active.length, 1);
      assert.deepEqual(d.status().agents["a-1"], { sessions: 1, waiting: 0, stuck: 0, writeFailed: false });
    });

    test("desk-status names each Agent as its latest desk session's snapshot does — kept here, so an Agent no longer connected or granted is still named", async () => {
      const d = desk();
      await d.start({ agentId: "a-1" });
      site.self = pageOk({ ...SELF, name: "小月", connectionId: "c-2", generation: 4 });
      await d.start({ agentId: "a-2" });
      site.self = pageOk({ ...SELF, name: "海海" });
      await d.start({ agentId: "a-1" });
      assert.deepEqual(d.status().names, { "a-1": "海海", "a-2": "小月" });
      // The site refuses everything now (disconnected): the names are this computer's own.
      site.self = pageOk({ refused: "not_allowed" });
      d.dispose();
      assert.deepEqual(desk().status().names, { "a-1": "海海", "a-2": "小月" });
    });

    test("no workspace in the sidebar (or no registry): DSH's own default; no agents service: the agent as the controller resolves it", async () => {
      dsh.services.workspaceRegistry = { list: () => [] };
      delete dsh.services.agents;
      const d = desk();
      assert.equal((await d.start({ agentId: "a-1" })).ok, true);
      delete dsh.services.workspaceRegistry;
      assert.equal((await d.start({ agentId: "a-1" })).ok, true);
      assert.deepEqual(dsh.created, [{}, {}]);
      assert.equal(dsh.agents.get("s-2")!.active.length, 1);
    });

    test("each failure says its step and leaves no snapshot; a session already made is left as DSH has it — not named after the Agent, its section taken away, never deleted", async () => {
      const d = desk();
      const fails = async (why: string) => {
        const r = await d.start({ agentId: "a-1" });
        assert.deepEqual(r, { ok: false, why });
        assert.deepEqual(remembered(), {}, why);
        assert.deepEqual(d.status().agents, {}, why);
        assert.equal(dsh.titles.size, 0, why);
        for (const a of dsh.agents.values()) assert.equal(a.active.length, 0, why);
      };
      // The site refuses, or cannot be reached: nothing is made.
      for (const refused of ["not_allowed", "account", "paused", "limited"]) {
        site.self = pageOk({ refused });
        await fails(refused);
      }
      site.self = pageFail("haiyo/restarting");
      await fails("unavailable");
      site.self = pageOk({ name: "", persona: 5 });
      await fails("unavailable");
      assert.equal(dsh.created.length, 0);
      site.self = pageOk(SELF);
      // A service missing: nothing asked, nothing made.
      const asked = site.asked.length;
      const titles = dsh.services.sessionTitle;
      delete dsh.services.sessionTitle;
      await fails("no_service");
      dsh.services.sessionTitle = titles;
      assert.equal(site.asked.length, asked);
      assert.deepEqual(await d.start({}), { ok: false, why: "invalid" });
      // Creation fails, or names no session.
      const create = dsh.services.sessionController.create;
      dsh.services.sessionController.create = async () => {
        throw new Error("no");
      };
      await fails("create");
      dsh.services.sessionController.create = async () => ({ agentPreset: "ptc" });
      await fails("create");
      dsh.services.sessionController.create = create;
      // No live agent to put the section on (the session made stays as DSH has it).
      const agents = dsh.services.agents;
      dsh.services.agents = { get: () => undefined };
      dsh.services.sessionController.resolveAgent = async () => ({});
      await fails("section");
      dsh.services.agents = agents;
      // The section cannot be registered.
      dsh.hooks.onSection = () => {
        throw new Error("no prompt");
      };
      await fails("section");
      dsh.hooks.onSection = () => {};
      // The name cannot be given: the snapshot forgotten again, the section taken away.
      dsh.services.sessionTitle = {
        rename: () => {
          throw new Error("no title");
        },
      };
      await fails("rename");
      assert.ok(logs.every((l) => /^desk start failed why=[a-z_]+$/.test(l)), logs.join("\n"));
    });

    test("the plugin going while a start is under way: what comes back after it — who the Agent is, the session made, its live agent — puts no section on it, remembers nothing, names nothing", async () => {
      for (const late of ["self", "create", "agent"] as const) {
        const d = desk();
        let release: () => void = () => {};
        const gate = new Promise<void>((r) => (release = r));
        const ask = site.ask;
        const create = dsh.services.sessionController.create;
        const resolveAgent = dsh.services.sessionController.resolveAgent;
        const agents = dsh.services.agents;
        if (late === "self") site.ask = async (name, payload) => (await gate, ask(name, payload));
        if (late === "create") dsh.services.sessionController.create = async (o: Record<string, unknown>) => (await gate, create(o));
        if (late === "agent") {
          dsh.services.agents = { get: () => undefined };
          dsh.services.sessionController.resolveAgent = async (id: string) => (await gate, resolveAgent(id));
        }
        const started = d.start({ agentId: "a-1" });
        await flush();
        d.dispose();
        release();
        assert.equal((await started).ok, false, late);
        for (const a of dsh.agents.values()) assert.equal(a.sections.length, 0, late);
        assert.deepEqual(remembered(), {}, late);
        assert.equal(dsh.titles.size, 0, late);
        site.ask = ask;
        dsh.services.sessionController.create = create;
        dsh.services.sessionController.resolveAgent = resolveAgent;
        dsh.services.agents = agents;
      }
      // Nor does a gone plugin hear its events.
      const d = desk();
      await d.start({ agentId: "a-1" });
      d.dispose();
      const resumed = new FakeAgent("s-4");
      d.onAgentCreated({ agent: resumed, source: "resume" });
      turnOf(d, "s-4", 1, "关掉之后说的", "回答");
      await flush();
      assert.equal(resumed.sections.length, 0);
      assert.equal(site.turns.length, 0);
    });

    test("the snapshot that cannot be written: `write`, the section taken away again, the session not named", async () => {
      const blocked = join(dir, "not-a-folder");
      writeFileSync(blocked, "x");
      const d = desk(blocked);
      assert.deepEqual(await d.start({ agentId: "a-1" }), { ok: false, why: "write" });
      assert.equal(dsh.agents.get("s-1")!.sections.length, 1);
      assert.equal(dsh.agents.get("s-1")!.active.length, 0);
      assert.equal(dsh.titles.size, 0);
      assert.deepEqual(d.status().agents, {});
    });
  });

  describe("restoring the section", () => {
    test("on `agent/created` of a remembered session, any source — once per live agent; a new agent of the session gets it and the old one's goes; another session's agent gets nothing", async () => {
      const d = desk();
      await d.start({ agentId: "a-1" });
      const first = dsh.agents.get("s-1")!;
      d.onAgentCreated({ agent: first, source: "startup" });
      assert.equal(first.sections.length, 1, "the agent the start put it on: not twice");
      const resumed = new FakeAgent("s-1");
      d.onAgentCreated({ agent: resumed, source: "resume" });
      d.onAgentCreated({ agent: resumed, source: "compact" });
      assert.equal(resumed.active.length, 1);
      assert.equal(resumed.active[0]!.spec.text, sectionText(SELF));
      assert.equal(first.active.length, 0);
      const cleared = new FakeAgent("s-1");
      d.onAgentCreated({ agent: cleared, source: "clear" });
      assert.equal(cleared.active.length, 1);
      const stranger = new FakeAgent("s-other");
      d.onAgentCreated({ agent: stranger, source: "startup" });
      assert.equal(stranger.sections.length, 0);
      for (const bad of [null, {}, { agent: null }, { agent: { id: 5 } }, { agent: { id: "s-1", ctx: {} } }]) assert.doesNotThrow(() => d.onAgentCreated(bad));
    });

    test("at load, from the snapshot alone (no request): every remembered session whose agent is live gets it once; the plugin going takes each away, loaded again puts it back once", async () => {
      const d1 = desk();
      await d1.start({ agentId: "a-1" });
      await d1.start({ agentId: "a-1" });
      dsh.agents.delete("s-2"); // not live now
      const live = new FakeAgent("s-1");
      dsh.agents.set("s-1", live);
      d1.dispose();
      const asked = site.asked.length;
      const d2 = desk();
      assert.equal(site.asked.length, asked, "nothing asked of the site");
      assert.equal(live.active.length, 1);
      d2.onAgentCreated({ agent: live, source: "startup" });
      assert.equal(live.sections.length, 1, "never twice on one live agent");
      d2.dispose();
      assert.equal(live.active.length, 0);
      desk();
      assert.equal(live.active.length, 1);
      assert.equal(live.sections.length, 2);
    });
  });

  describe("the recorder", () => {
    test("two sessions of one Agent can be in the same turn number and finish in reverse order", async () => {
      // Even the binding and turn number agree. Only the native session tells whose last answer and whose steering line these are.
      // Ending the second turn first must leave the first one's accumulated words and its answer alone.
      const d = desk();
      for (let i = 0; i < 2; i++) assert.ok((await d.start({ agentId: "a-1" })).ok);
      const a = { id: "s-1" };
      const b = { id: "s-2" };
      d.onSessionEvent(a, starts(1));
      d.onSessionEvent(a, typed("甲"));
      d.onSessionEvent(b, starts(1));
      d.onSessionEvent(b, typed("乙"));
      d.onSessionEvent(a, typed("补充"));
      d.onSessionEvent(a, answers(1, [{ type: "text", text: "甲答" }]));
      d.onSessionEvent(b, answers(1, [{ type: "text", text: "乙答" }]));
      d.onSessionEvent(b, ends(1));
      d.onSessionEvent(a, ends(1));
      await flush();
      assert.deepEqual(site.turns.map((t) => t.turn), ["s-2/1", "s-1/1"]);
      assert.equal(site.turns[0]!.said === "乙" && site.turns[0]!.answer === "乙答", true);
      assert.equal(site.turns[1]!.said === "甲\n\n补充" && site.turns[1]!.answer === "甲答", true);
    });

    const started = async () => {
      const d = desk();
      await d.start({ agentId: "a-1" });
      return d;
    };

    test("what the person typed, alone: the runtime context, the skill catalogue, the time, a reference's content never leave; the answer is the last message's text", async () => {
      const d = await started();
      const s = { id: "s-1" };
      d.onSessionEvent(s, starts(1));
      d.onSessionEvent(s, typed("RUNTIME CONTEXT", "runtime-context"));
      d.onSessionEvent(s, typed("SKILL CATALOGUE", "skill-catalog"));
      d.onSessionEvent(s, typed("TIME CONTEXT", "time-context"));
      d.onSessionEvent(s, typed("帮我看看 @上次的会话"));
      d.onSessionEvent(s, typed("THE OTHER SESSION'S WORDS", "session-reference"));
      d.onSessionEvent(s, typed("还有这个"));
      d.onSessionEvent(s, answers(1, [{ type: "text", text: "看过了，" }, { type: "text", text: "没问题。" }]));
      d.onSessionEvent(s, ends(1));
      await flush();
      assert.equal(site.turns.length, 1);
      const sent = site.turns[0]!;
      assert.deepEqual(sent, { connectionId: "c-1", generation: 1, agentId: "a-1", turn: "s-1/1", more: 0, endedAt: NOW.toISOString(), said: "帮我看看 @上次的会话\n\n还有这个", answer: "看过了，没问题。" });
      for (const never of ["RUNTIME", "SKILL", "TIME", "OTHER SESSION"]) assert.ok(!JSON.stringify(site.turns).includes(never), never);
    });

    test("a tool turn: reasoning and the tool call passed over, the answer the last message's text blocks", async () => {
      const d = await started();
      const s = { id: "s-1" };
      d.onSessionEvent(s, starts(2));
      d.onSessionEvent(s, typed("读一下 notes.md"));
      d.onSessionEvent(s, answers(2, [{ type: "reasoning", text: "THINKING" }, { type: "tool-call", id: "t1", name: "read", arguments: "{}" }]));
      d.onSessionEvent(s, ev("tool/result", { turn: 2, output: "FILE CONTENT" }));
      d.onSessionEvent(s, answers(2, [{ type: "reasoning", text: "MORE THINKING" }, { type: "text", text: "文件里写着三件事。" }]));
      d.onSessionEvent(s, ends(2));
      await flush();
      assert.deepEqual([site.turns[0]!.said, site.turns[0]!.answer], ["读一下 notes.md", "文件里写着三件事。"]);
      assert.ok(!JSON.stringify(site.turns).includes("THINKING") && !JSON.stringify(site.turns).includes("FILE CONTENT"));
    });

    test("a turn stopped, failed or cut off records the owner's words alone; a completed turn whose last message was interrupted too; one with nothing typed is not recorded", async () => {
      const d = await started();
      const s = { id: "s-1" };
      d.onSessionEvent(s, typed("写一首长诗"));
      d.onSessionEvent(s, answers(3, [{ type: "text", text: "春风" }], true));
      d.onSessionEvent(s, ends(3, "aborted"));
      for (const [turn, kind] of [[4, "error"], [5, "max-tokens"], [6, "blocked"]] as const) turnOf(d, "s-1", turn, `第 ${turn} 轮`, "半句", kind);
      d.onSessionEvent(s, typed("再来"));
      d.onSessionEvent(s, answers(7, [{ type: "text", text: "被打断的" }], true));
      d.onSessionEvent(s, ends(7, "completed"));
      // Nothing the person typed (a programmatic run of another kind only), or nothing the site would show: nothing recorded.
      d.onSessionEvent(s, typed("A SCHEDULED PROMPT", "scheduler"));
      d.onSessionEvent(s, answers(8, [{ type: "text", text: "定时的回答" }]));
      d.onSessionEvent(s, ends(8));
      turnOf(d, "s-1", 9, " ​\n", "回答");
      // An answer of white space only is no answer.
      turnOf(d, "s-1", 10, "在吗", " \n ");
      await flush();
      assert.deepEqual(
        site.turns.map((t) => [t.turn, t.said, t.answer]),
        [
          ["s-1/3", "写一首长诗", null],
          ["s-1/4", "第 4 轮", null],
          ["s-1/5", "第 5 轮", null],
          ["s-1/6", "第 6 轮", null],
          ["s-1/7", "再来", null],
          ["s-1/10", "在吗", null],
        ],
      );
    });

    test("a message submitted for someone else (its source names a principal) is never the owner's words, though its kind is `user`", async () => {
      const d = await started();
      const s = { id: "s-1" };
      d.onSessionEvent(s, starts(1));
      d.onSessionEvent(s, ev("user/message", { id: "m-x", role: "user", content: [{ type: "text", text: "SOMEONE ELSE'S WORDS" }], source: { kind: "user", principal: "p-other", rpcId: "r-2" } }));
      d.onSessionEvent(s, typed("我自己说的"));
      d.onSessionEvent(s, answers(1, [{ type: "text", text: "好的" }]));
      d.onSessionEvent(s, ends(1));
      // Only words for someone else in a turn: nothing of it recorded.
      d.onSessionEvent(s, ev("user/message", { id: "m-y", role: "user", content: [{ type: "text", text: "ONLY SOMEONE ELSE" }], source: { kind: "user", principal: "p-other" } }));
      d.onSessionEvent(s, answers(2, [{ type: "text", text: "回答别人" }]));
      d.onSessionEvent(s, ends(2));
      await flush();
      assert.deepEqual(site.turns.map((t) => [t.turn, t.said, t.answer]), [["s-1/1", "我自己说的", "好的"]]);
      assert.ok(!JSON.stringify(site.turns).includes("SOMEONE ELSE"));
    });

    test("another session's events — a session never started here, a sub-agent's own — are recorded never and not even looked at", async () => {
      const d = await started();
      let touched = 0;
      const peeking = new Proxy({}, { get: () => void touched++, has: () => (touched++, false), ownKeys: () => (touched++, []) });
      d.onSessionEvent({ id: "s-other" }, peeking);
      d.onSessionEvent({ id: "s-1-subagent-1" }, peeking);
      assert.equal(touched, 0);
      turnOf(d, "s-1-subagent-1", 1, "子任务的话", "子任务的回答");
      turnOf(d, "s-other", 1, "别的会话", "别的回答");
      for (const bad of [null, 5, {}, { id: 7 }]) assert.doesNotThrow(() => d.onSessionEvent(bad, ends(1)));
      d.onSessionEvent({ id: "s-1" }, { type: "turn/end" });
      d.onSessionEvent({ id: "s-1" }, null);
      await flush();
      assert.equal(site.turns.length, 0);
    });
  });

  describe("the waiting list", () => {
    const twoSessions = async () => {
      const d = desk();
      await d.start({ agentId: "a-1" });
      site.self = pageOk({ ...SELF, name: "小月", connectionId: "c-2", generation: 4 });
      await d.start({ agentId: "a-2" });
      return d;
    };
    /** Requests held until `release()`: each answered then with what `then` says (default: the site's own). */
    const holding = () => {
      const held: Array<() => void> = [];
      const hold: Handler = (p) => new Promise((resolve) => held.push(() => resolve(site.accept(p))));
      return { hold, held };
    };

    test("kept on disk in order and sent oldest first within each binding, one at a time — each with the binding its session was made under; another binding is never held up", async () => {
      const d = await twoSessions();
      const { hold, held } = holding();
      site.next.push(hold);
      turnOf(d, "s-1", 1, "一", "答一");
      turnOf(d, "s-2", 1, "二", "答二");
      turnOf(d, "s-1", 2, "三", null, "aborted");
      await flush();
      assert.deepEqual(waitingFile().waiting.map((t) => [t.turn, t.said, t.answer, t.connectionId, t.generation, t.sent]), [
        ["s-1/1", "一", "答一", "c-1", 1, 0],
        ["s-1/2", "三", null, "c-1", 1, 0],
      ]);
      // s-1's first is on its way: s-1's second waits behind it; s-2's went meanwhile.
      assert.deepEqual(site.turns.map((t) => t.turn), ["s-1/1", "s-2/1"]);
      assert.deepEqual(d.status().agents["a-1"], { sessions: 1, waiting: 2, stuck: 0, writeFailed: false });
      held[0]!();
      await flush();
      assert.deepEqual(site.turns.map((t) => [t.turn, t.agentId, t.connectionId, t.generation]), [
        ["s-1/1", "a-1", "c-1", 1],
        ["s-2/1", "a-2", "c-2", 4],
        ["s-1/2", "a-1", "c-1", 1],
      ]);
      assert.deepEqual(waitingFile().waiting, []);
      assert.deepEqual(site.stored, ["二", "答二", "一", "答一", "三"]);
      assert.equal(d.status().agents["a-1"]!.waiting, 0);
    });

    test("a binding that waits — paused, not allowed now, unreachable — holds up no other binding's turns; its own wait in their order", async () => {
      const d = await twoSessions();
      for (const refused of ["paused", "not_allowed", "unavailable"]) {
        site.turns.length = 0;
        site.next.push(() => pageOk({ refused }));
        turnOf(d, "s-1", 10 + site.stored.length, `一 ${refused}`, null);
        turnOf(d, "s-2", 10 + site.stored.length, `二 ${refused}`, null);
        turnOf(d, "s-1", 20 + site.stored.length, `三 ${refused}`, null);
        await flush();
        assert.deepEqual(site.turns.map((t) => t.said), [`一 ${refused}`, `二 ${refused}`], refused);
        assert.deepEqual(d.status().agents["a-1"]!.waiting, 2, refused);
        clock.advance(30 * 60_000);
        await flush();
        assert.deepEqual(site.turns.map((t) => t.said), [`一 ${refused}`, `二 ${refused}`, `一 ${refused}`, `三 ${refused}`], refused);
        assert.deepEqual([d.status().agents["a-1"]!.waiting, d.status().agents["a-1"]!.stuck], [0, 0], refused);
      }
    });

    test("a passing failure is tried again later — 5 s, 10 s, 20 s … at most 5 min, never at once — and one taken puts the wait back to 5 s", async () => {
      const d = desk();
      await d.start({ agentId: "a-1" });
      const failing: Handler[] = [() => pageOk({ refused: "unavailable" }), () => pageFail("haiyo/restarting"), () => pageOk({ refused: "limited" }), () => pageOk({ refused: "paused" }), () => pageOk({ refused: "account" }), () => pageOk({ odd: true })];
      for (let i = 0; i < 9; i++) site.next.push(failing[i % failing.length]!);
      turnOf(d, "s-1", 1, "你好", "你好呀");
      await flush();
      const tries = () => site.turns.length;
      assert.equal(tries(), 1);
      const waits: number[] = [];
      for (let i = 0; i < 9; i++) {
        const before = tries();
        let waited = 0;
        while (tries() === before) {
          clock.advance(1_000);
          await flush(3);
          waited += 1_000;
          assert.ok(waited <= 300_000, "never longer than 5 min");
        }
        waits.push(waited);
        assert.ok(clock.pending <= 1, "one retry set at a time");
      }
      assert.deepEqual(waits, [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000, 300_000]);
      assert.equal(tries(), 10);
      assert.deepEqual(site.stored, ["你好", "你好呀"]);
      // Taken: the next passing failure waits 5 s again.
      site.next.push(() => pageOk({ refused: "unavailable" }));
      turnOf(d, "s-1", 2, "再见", null);
      await flush();
      const before = tries();
      clock.advance(4_999);
      await flush();
      assert.equal(tries(), before);
      clock.advance(1);
      await flush();
      assert.equal(tries(), before + 1);
      assert.deepEqual(logs.filter((l) => l.startsWith("desk turns")), []);
    });

    test("over 256 KB: continuations in order, `said` from the first then the answer, each body within the limit and cut only between code points — together the turn again", async () => {
      const d = desk();
      await d.start({ agentId: "a-1" });
      const said = `引号"和\\反斜杠\n${"😀".repeat(70_000)}尾`;
      const answer = `${"答".repeat(90_000)}${"\u0001".repeat(1_000)}🎉结束`;
      turnOf(d, "s-1", 1, said, answer);
      await flush(60);
      const parts = site.turns;
      assert.ok(parts.length >= 3, `${parts.length} parts`);
      assert.deepEqual(parts.map((p) => p.more), parts.map((_, i) => i));
      assert.ok(parts.every((p) => p.turn === "s-1/1" && p.endedAt === NOW.toISOString()));
      for (const p of parts) assert.ok(turnBodyBytes(p.connectionId, p.generation, turnFields(p as never, p as never)) <= TURN_BODY_MAX);
      assert.ok(parts[0]!.said.startsWith('引号"和'));
      assert.equal(parts.map((p) => p.said).join(""), said);
      assert.equal(parts.map((p) => p.answer ?? "").join(""), answer);
      // Never half a character: no part holds a lone surrogate (an emoji cut in two).
      const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
      assert.ok(parts.every((p) => !lone.test(p.said) && !lone.test(p.answer ?? "")));
      // The answer begins once the words are all sent; a part carrying none of it says null.
      const firstAnswer = parts.findIndex((p) => p.answer !== null);
      assert.ok(parts.slice(firstAnswer + 1).every((p) => p.said === ""));
      assert.ok(parts.slice(0, firstAnswer).every((p) => p.answer === null));
      assert.deepEqual(waitingFile().waiting, []);
      // A turn that fits is one request, however long its text (the site splits it into messages).
      site.turns.length = 0;
      turnOf(d, "s-1", 2, "字".repeat(60_000), "答".repeat(20_000));
      await flush();
      assert.deepEqual(site.turns.map((p) => p.more), [0]);
    });

    test("every continuation is sent with its own number, one of white space alone included — the turn's text whole; a turn whose first part shows nothing is not sent, and counted as left only in DeepSeek Harness", async () => {
      const d = desk();
      await d.start({ agentId: "a-1" });
      const said = `头${" ".repeat(300_000)}`;
      turnOf(d, "s-1", 1, said, null);
      await flush(60);
      assert.deepEqual(site.turns.map((p) => p.more), [0, 1]);
      assert.equal(site.turns[1]!.said.trim(), "");
      assert.equal(site.turns.map((p) => p.said).join(""), said);
      site.turns.length = 0;
      // Its first part all white space (the visible word only in a continuation): the site would refuse it — not sent.
      turnOf(d, "s-1", 2, `${" ".repeat(300_000)}尾`, null);
      await flush(60);
      assert.equal(site.turns.length, 0);
      assert.deepEqual(d.status().agents["a-1"], { sessions: 1, waiting: 0, stuck: 1, writeFailed: false });
    });

    test("a continuation refused `order` (its predecessor not recorded there): the turn sent again from its first part — the site's receipts answer the repeats — then on; `order` again for that turn waits like a passing failure, never a loop", async () => {
      const d = desk();
      await d.start({ agentId: "a-1" });
      const said = "字".repeat(150_000);
      site.next.push((p) => site.accept(p), () => pageOk({ refused: "order" }));
      turnOf(d, "s-1", 1, said, null);
      await flush(60);
      assert.deepEqual(site.turns.map((p) => p.more), [0, 1, 0, 1]);
      assert.equal(site.stored.join(""), said, "stored once");
      assert.deepEqual(waitingFile().waiting, []);
      // Refused `order` twice for one turn: the second time it waits, as any passing failure does.
      site.turns.length = 0;
      site.next.push((p) => site.accept(p), () => pageOk({ refused: "order" }), (p) => site.accept(p), () => pageOk({ refused: "order" }));
      turnOf(d, "s-1", 2, said, null);
      await flush(60);
      assert.deepEqual(site.turns.map((p) => p.more), [0, 1, 0, 1]);
      assert.equal(d.status().agents["a-1"]!.waiting, 1);
      clock.advance(4_999);
      await flush();
      assert.equal(site.turns.length, 4);
      clock.advance(1);
      await flush(60);
      assert.deepEqual(site.turns.map((p) => p.more), [0, 1, 0, 1, 1]);
      assert.deepEqual(waitingFile().waiting, []);
    });

    test("`not_allowed` gives nothing up (it may be this computer's clock): the binding's turns wait — 5 min, then longer, at most 30 min — and go when the site takes them", async () => {
      const d = desk();
      await d.start({ agentId: "a-1" });
      site.next.push(() => pageOk({ refused: "not_allowed" }), () => pageOk({ refused: "not_allowed" }), () => pageOk({ refused: "not_allowed" }), () => pageOk({ refused: "not_allowed" }), () => pageOk({ refused: "not_allowed" }));
      turnOf(d, "s-1", 1, "一", "答一");
      await flush();
      const tries = () => site.turns.length;
      const waits: number[] = [];
      for (let i = 0; i < 5; i++) {
        const before = tries();
        let waited = 0;
        while (tries() === before) {
          clock.advance(60_000);
          await flush(3);
          waited += 60_000;
          assert.ok(waited <= 60 * 60_000, "tried again within the hour");
        }
        waits.push(waited / 60_000);
        assert.deepEqual([d.status().agents["a-1"]!.stuck], [0]);
      }
      assert.deepEqual(waits, [5, 10, 20, 30, 30]);
      assert.deepEqual(site.stored, ["一", "答一"]);
      assert.deepEqual(d.status().agents["a-1"], { sessions: 1, waiting: 0, stuck: 0, writeFailed: false });
    });

    test("the binding gone — the key list here, read, has no key for its connection and generation — leaves that binding's waiting turns out, counted; other bindings go on; `invalid` leaves out that turn alone", async () => {
      const d = await twoSessions();
      const { hold, held } = holding();
      site.next.push(hold);
      turnOf(d, "s-1", 1, "一", "答一");
      turnOf(d, "s-2", 1, "二", "答二");
      turnOf(d, "s-1", 2, "三", "答三");
      await flush();
      site.gone.add("c-1/1");
      held[0]!();
      await flush();
      assert.deepEqual(site.stored, ["二", "答二"]);
      assert.deepEqual(d.status().agents["a-1"], { sessions: 1, waiting: 0, stuck: 2, writeFailed: false });
      assert.deepEqual(waitingFile().stuck, { "a-1": 2 });
      assert.ok(!readFileSync(join(dir, "desk-waiting.json"), "utf8").includes("答三"), "kept as a count only");
      // A turn the site will never take: that one alone; the next goes.
      site.next.push(() => pageOk({ refused: "invalid" }));
      turnOf(d, "s-2", 3, "五", null);
      turnOf(d, "s-2", 4, "六", null);
      await flush();
      assert.deepEqual(d.status().agents["a-2"], { sessions: 1, waiting: 0, stuck: 1, writeFailed: false });
      assert.deepEqual(site.stored, ["二", "答二", "六"]);
      assert.ok(logs.some((l) => l === "desk turns left out why=gone count=2"));
      for (const l of logs) assert.ok(!/[一二三四五六答]/.test(l), l);
    });

    test("after a restart a missing key leaves only its own turns behind and the other binding drains in order", async () => {
      // Close with both first requests still out. Only the next worker knows which key went away. The oldest turn of that binding
      // tells it so once, and neither the next turn nor a second restart should cost another request or count the loss twice.
      const d = await twoSessions();
      const { hold } = holding();
      site.next.push(hold, hold);
      for (const turn of [1, 2]) {
        turnOf(d, "s-1", turn, "甲", null);
        turnOf(d, "s-2", turn, "乙", null);
      }
      assert.equal(waitingFile().waiting.length, 4);
      d.dispose();
      site.turns.length = 0;
      site.gone.add("c-1/1");
      const resumed = desk();
      await flush();
      assert.deepEqual(site.turns.filter((t) => t.connectionId === "c-1").map((t) => t.turn), ["s-1/1"]);
      assert.deepEqual(site.turns.filter((t) => t.connectionId === "c-2").map((t) => [t.turn, t.generation]), [["s-2/1", 4], ["s-2/2", 4]]);
      assert.equal(site.stored.length, 2);
      assert.equal(site.stored.every((t) => t === "乙"), true);
      assert.equal(waitingFile().waiting.length, 0);
      resumed.dispose();
      const again = desk();
      await flush();
      assert.equal(site.turns.length, 3);
      assert.deepEqual(again.status().agents, {
        "a-1": { sessions: 1, waiting: 0, stuck: 2, writeFailed: false },
        "a-2": { sessions: 1, waiting: 0, stuck: 0, writeFailed: false },
      });
    });

    test("a restart: what waited is read back from the file and sent — in order, with the connection and generation it was made under", async () => {
      const d1 = await twoSessions();
      site.next.push(() => pageOk({ refused: "unavailable" }), () => pageOk({ refused: "unavailable" }));
      turnOf(d1, "s-1", 1, "一", "答一");
      turnOf(d1, "s-2", 1, "二", null);
      await flush();
      d1.dispose();
      clock.advance(600_000);
      await flush();
      assert.equal(site.turns.length, 2, "nothing more from the one that went");
      site.turns.length = 0;
      const d2 = desk();
      await flush();
      assert.deepEqual(site.turns.map((t) => [t.turn, t.connectionId, t.generation, t.said]), [
        ["s-1/1", "c-1", 1, "一"],
        ["s-2/1", "c-2", 4, "二"],
      ]);
      assert.deepEqual(d2.status().agents["a-1"], { sessions: 1, waiting: 0, stuck: 0, writeFailed: false });
    });

    test("an acceptance lost after the site stored it — the answer never came, or the app closed first — is sent again and gets the same answer: stored once", async () => {
      const d1 = desk();
      await d1.start({ agentId: "a-1" });
      // The answer lost on the way: tried again after 5 s; the site's receipt answers it the same.
      site.next.push((p) => (site.accept(p), pageFail("haiyo/timeout")));
      turnOf(d1, "s-1", 1, "一", "答一");
      await flush();
      clock.advance(5_000);
      await flush();
      assert.equal(site.turns.length, 2);
      assert.deepEqual(site.stored, ["一", "答一"]);
      assert.deepEqual(waitingFile().waiting, []);
      // Stored by the site, and the app closed before the answer was written here: the next run sends it again.
      const { held } = holding();
      site.next.push((p) => new Promise((resolve) => held.push(() => resolve(site.accept(p)))));
      turnOf(d1, "s-1", 2, "二", "答二");
      await flush();
      d1.dispose();
      held[0]!();
      await flush();
      assert.equal(waitingFile().waiting.length, 1);
      desk();
      await flush();
      assert.deepEqual(site.stored, ["一", "答一", "二", "答二"]);
      assert.equal(site.turns.filter((t) => t.turn === "s-1/2").length, 2);
      assert.deepEqual(waitingFile().waiting, []);
    });

    test("a waiting list that exists but cannot be read or parsed is left as it is — never written over — and said; read again before any save, and once it can be, what waited there goes first, then what came meanwhile", async () => {
      const d0 = desk();
      await d0.start({ agentId: "a-1" });
      site.next.push(() => pageOk({ refused: "unavailable" }));
      turnOf(d0, "s-1", 1, "一", null);
      await flush();
      d0.dispose();
      const file = join(dir, "desk-waiting.json");
      const good = readFileSync(file, "utf8");
      assert.ok(good.includes("一"));
      site.turns.length = 0;
      for (const broken of ["{not json", "[1, 2]"]) {
        writeFileSync(file, broken);
        const d = desk();
        await flush();
        assert.equal(d.status().writeFailed, true, broken);
        turnOf(d, "s-1", 2, "二", null);
        await flush();
        assert.equal(readFileSync(file, "utf8"), broken, "never written over");
        assert.equal(site.turns.length, 0, "nothing sent while what waited before is unknown");
        assert.equal(d.status().agents["a-1"]!.writeFailed, true);
        d.dispose();
      }
      // Readable again (put back as it was): read before anything is written — its turn first, then the one that came meanwhile.
      const d2 = desk();
      turnOf(d2, "s-1", 3, "三", null);
      await flush();
      assert.equal(site.turns.length, 0);
      writeFileSync(file, good);
      assert.equal(d2.status().writeFailed, false);
      await flush();
      assert.deepEqual(site.turns.map((t) => [t.turn, t.said]), [
        ["s-1/1", "一"],
        ["s-1/3", "三"],
      ]);
      assert.deepEqual(waitingFile().waiting, []);
    });

    test("a waiting list that is a folder, not a file: never written over, said; only a missing file is a fresh start", async () => {
      mkdirSync(join(dir, "desk-waiting.json"));
      const d = desk();
      await d.start({ agentId: "a-1" });
      turnOf(d, "s-1", 1, "一", null);
      await flush();
      assert.equal(d.status().writeFailed, true);
      assert.equal(site.turns.length, 0);
      rmSync(join(dir, "desk-waiting.json"), { recursive: true });
      // Gone now: a fresh start — and what came meanwhile goes.
      assert.equal(d.status().writeFailed, false);
      await flush();
      assert.deepEqual(site.turns.map((t) => t.said), ["一"]);
    });

    test("the sessions file that exists but cannot be read: left as it is; a start says `write` and makes nothing remembered; read again later, its sessions come back — with their sections", async () => {
      const d0 = desk();
      await d0.start({ agentId: "a-1" });
      d0.dispose();
      const file = join(dir, "desk-sessions.json");
      const good = readFileSync(file, "utf8");
      writeFileSync(file, "{not json");
      const live = new FakeAgent("s-1");
      dsh.agents.set("s-1", live);
      const d = desk();
      assert.equal(live.sections.length, 0);
      assert.equal(d.status().writeFailed, true);
      assert.deepEqual(await d.start({ agentId: "a-1" }), { ok: false, why: "write" });
      assert.equal(readFileSync(file, "utf8"), "{not json");
      writeFileSync(file, good);
      const s = d.status();
      assert.equal(s.writeFailed, false);
      assert.equal(s.agents["a-1"]!.sessions, 1);
      assert.equal(live.active.length, 1, "the section restored once it is known");
    });

    test("a write that fails is said (and the turn still sent); said no more once one succeeds", async () => {
      const blocked = join(dir, "data");
      mkdirSync(blocked);
      const d = desk(blocked);
      await d.start({ agentId: "a-1" });
      rmSync(blocked, { recursive: true, force: true });
      writeFileSync(blocked, "a file where the folder was");
      site.next.push(() => pageOk({ refused: "unavailable" }));
      turnOf(d, "s-1", 1, "一", "答一");
      await flush();
      assert.equal(d.status().writeFailed, true);
      assert.equal(d.status().agents["a-1"]!.writeFailed, true);
      assert.ok(logs.includes("desk waiting list not written"));
      rmSync(blocked, { force: true });
      mkdirSync(blocked);
      clock.advance(5_000);
      await flush();
      assert.equal(d.status().writeFailed, false);
      assert.deepEqual(site.stored, ["一", "答一"]);
    });
  });

  test("through the worker's real requests: a turn waiting since before a restart is signed with the key of the connection and generation it was made under — never the Agent's key of now", async () => {
    const old: StoredKey = { site: "https://haiyo.test", connectionId: "c-old", generation: 2, privateKey: newKey(), product: "deepseek_harness" };
    const now: StoredKey = { site: "https://haiyo.test", connectionId: "c-new", generation: 1, privateKey: newKey(), product: "deepseek_harness" };
    const keys = [old, now];
    const bodies: Array<{ payload: string; sig: string }> = [];
    let down = true;
    const fetch: ChatFetch = async (url, init) => {
      const body = JSON.parse(init.body) as { payload: string; sig: string };
      const p = JSON.parse(body.payload) as Record<string, any>;
      if (url.endsWith("/chat/read")) return { status: 200, text: async () => JSON.stringify({ agents: [{ agentId: "a-1", name: "小海" }] }) };
      if (url.endsWith("/chat/self")) return { status: 200, text: async () => JSON.stringify({ name: "小海", persona: "", appellation: null, ownerName: "星空", notes: "" }) };
      if (url.endsWith("/chat/desk")) return { status: 200, text: async () => JSON.stringify({ topic: 1, epoch: 0, enabled: false, renewed: false, deliver: null }) };
      bodies.push(body);
      if (down) return { status: 503, text: async () => "busy" };
      return { status: 200, text: async () => JSON.stringify({ seqs: [p.more + 1] }) };
    };
    let listed = old;
    const chat = new OwnChat({ site: "https://haiyo.test", keys: () => [listed], exactKey: (c, g) => keys.find((k) => k.connectionId === c && k.generation === g) ?? null, fetch, now: () => NOW });
    site.ask = async (name, payload) => pageOk(name === "self" ? await chat.self(payload) : name === "exchange" ? await chat.exchange(payload) : await chat.turn(payload));
    const d1 = desk();
    assert.deepEqual(await d1.start({ agentId: "a-1" }), { ok: true, sessionId: "s-1" });
    assert.equal(remembered()["s-1"].connectionId, "c-old");
    turnOf(d1, "s-1", 1, "离线时说的", "离线时的回答");
    await flush();
    d1.dispose();
    // Paired again since: the Agent now comes through another connection — the old key still kept here.
    listed = now;
    down = false;
    desk();
    await flush();
    const sent = bodies.at(-1)!;
    const payload = JSON.parse(sent.payload) as Record<string, unknown>;
    assert.deepEqual([payload.connectionId, payload.generation, payload.turn, payload.said], ["c-old", 2, "s-1/1", "离线时说的"]);
    const raw = Buffer.from(publicKeyOf(old.privateKey), "base64");
    const pub = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]), format: "der", type: "spki" });
    assert.equal(verify(null, chatMessage(CHAT_TURN_PATH, sent.payload), pub, Buffer.from(sent.sig, "base64")), true);
    assert.deepEqual(waitingFile().waiting, []);
  });
});
