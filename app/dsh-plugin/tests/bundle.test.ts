// The shipped files (dist/, made by `node build.mjs`): each parses; the Host half loads, starts the REAL worker bundle in a worker thread
// and carries a page call to it; the page bundle registers its sidebar entry and page and says the spec's words — and its chat, driven
// with a React that keeps state (tests/mini-react.ts), shows each state from what DSH's connection answers. No DSH, no network: the
// worker is given a site on 127.0.0.1 and no key, so it connects nowhere.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { after, describe, test } from "node:test";
import { removeDir, tempDir, until } from "./helpers.ts";
import { button, findAll, miniReact, texts } from "./mini-react.ts";

const DIST = join(import.meta.dirname, "..", "dist");
const built = ["index.mjs", "worker.mjs", "client.js"].every((f) => existsSync(join(DIST, f)));

describe("the shipped bundles", { skip: built ? false : "dist/ not built — run `node build.mjs`" }, () => {
  const dir = tempDir();
  const disposers: Array<() => void> = [];
  after(() => {
    for (const d of disposers) d();
    removeDir(dir);
  });

  test("each parses as the JavaScript it is shipped as", () => {
    for (const f of ["index.mjs", "worker.mjs", "client.js"]) {
      const r = spawnSync(process.execPath, ["--check", join(DIST, f)], { encoding: "utf8" });
      assert.equal(r.status, 0, `${f}: ${r.stderr}`);
    }
  });

  test("the Host half loads, starts the real worker, and a page call reaches it and comes back", async () => {
    const mod = (await import(pathToFileURL(join(DIST, "index.mjs")).href)) as { name: string; inject: unknown; apply(ctx: unknown, config: unknown): void };
    assert.equal(mod.name, "haiyo-dsh");
    assert.ok(Array.isArray(mod.inject));
    const logs: string[] = [];
    const routes = new Map<string, { fetch(r: Request): Promise<Response> }>();
    const ctx = {
      get: (name: string) => (name === "dshHomePath" ? (sub: string) => join(dir, sub) : undefined),
      effect: (fn: () => () => void) => void disposers.push(fn()),
      inject: (_n: string[], fn: (c: unknown) => void) => fn({ connection: { fetch: { register: (r: { path: string; fetch(r: Request): Promise<Response> }) => void routes.set(r.path, r) } } }),
      logger: { info: (m: string) => void logs.push(m), warn: (m: string) => void logs.push(m) },
    };
    mod.apply(ctx, { site: "http://127.0.0.1:9" });
    await until(() => logs.includes("haiyo-dsh: worker started"), "the worker's start", 10_000);
    const call = async (name: string, payload: unknown) => {
      const res = await routes.get(`/api/haiyo/${name}`)!.fetch(
        new Request(`http://dsh.local/api/haiyo/${name}`, { method: "POST", body: JSON.stringify({ type: "client-request", rpcId: "r", method: `haiyo/${name}`, payload }) }),
      );
      return ((await res.json()) as { result: { ok: boolean; value: unknown } }).result;
    };
    assert.deepEqual(await call("status", {}), { ok: true, value: { connected: false, online: false, route: null, answersToday: 0, site: "http://127.0.0.1:9", notice: null } });
    assert.deepEqual(await call("pair-start", { code: "nope" }), { ok: true, value: { ok: false, why: "bad_code" } });
    // Nothing logged carried a word of what was asked.
    assert.ok(logs.every((l) => !l.includes("nope")));
  });

  test("the page registers 「Haiyo」 in the sidebar and its page, and says the spec's words", () => {
    let factory: ((require: (id: string) => unknown) => Record<string, any>) | null = null;
    runInNewContext(readFileSync(join(DIST, "client.js"), "utf8"), { window: { __ModuleLoader__: { load: (m: { id: string; factory: typeof factory }) => (assert.equal(m.id, "haiyo-dsh"), (factory = m.factory)) } } });
    const el = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({ type, props: props ?? {}, children });
    const react = { createElement: el, useState: (v: unknown) => [typeof v === "function" ? (v as () => unknown)() : v, () => {}], useEffect: () => {}, useCallback: (f: unknown) => f, useRef: (v: unknown) => ({ current: v }) };
    const plugin = factory!((id) => {
      assert.equal(id, "react");
      return react;
    });
    assert.equal(plugin.name, "haiyo-dsh-client");
    const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
    // DSH's workspace is not required: without it the page, the pairing and the chat load as ever (it is asked for when the button is pressed).
    assert.deepEqual(plain(plugin.inject), ["slots", "connection"]);
    assert.ok(!plain(plugin.inject).includes("uiWorkspace"));
    const registered: Array<[Record<string, unknown>, unknown]> = [];
    const slots = {
      inject: (_name: string, fn: () => unknown) => fn(),
      register: (entry: Record<string, unknown>, component: unknown) => (registered.push([entry, component]), () => {}),
    };
    plugin.apply({ slots, connection: { rpc: { call: async () => ({ ok: false }) } }, effect: (fn: () => unknown) => fn(), inject: (_n: string[], fn: (c: unknown) => unknown) => fn({ slots }) });
    assert.deepEqual(plain(registered.map(([e]) => e)), [
      { name: "main", key: "haiyo-dsh" },
      { name: "sidebar.panellist", id: "haiyo-dsh", order: 20, label: "Haiyo" },
    ]);

    /** The words a component tree says (function components called with the hooks above). */
    const words = (node: any): string[] => {
      if (node === null || node === undefined || node === false) return [];
      if (typeof node === "string" || typeof node === "number") return [String(node)];
      if (Array.isArray(node)) return node.flatMap(words);
      if (typeof node.type === "function") return words(node.type({ ...node.props, children: node.children }));
      return node.children.flatMap(words);
    };
    const page = registered[0]![1] as () => unknown;
    assert.ok(words(page()).includes("正在读取…"));
    // The two states, rendered from the page's own parts.
    const status = { connected: true, online: true, route: { provider: "p", model: "m" }, answersToday: 3, site: "https://haiyo.org", notice: null };
    const text = words({ type: findComponent(factory!, react, "Connected"), props: { status, refresh: () => {} }, children: [] }).join("\n");
    // One line at the foot (no Agent known yet: none named).
    const foot = "别人在 Haiyo 上找你的 Agent，用不了这台电脑的任何工具和文件；别人的话先成为留言，由你放行。回答由你在这里选的模型线路生成；你装的其他插件能看到这些调用";
    for (const line of ["在线", "今天回答了 3 次", "打开 Haiyo", "在这台电脑上断开", foot]) {
      assert.ok(text.split("\n").includes(line), line);
    }
    for (const gone of ["Haiyo 的对话用不了这台电脑上的任何工具和文件", "只有你自己找 Agent 时才会回答；别人的话先成为留言，由你放行"]) assert.ok(!text.includes(gone), gone);
    const start = words({ type: findComponent(factory!, react, "NotConnected"), props: { status: { ...status, connected: false }, refresh: () => {} }, children: [] }).join("\n");
    assert.ok(start.includes("连接 Haiyo"));
  });

  // ---- the owner's own chat, the page's side, driven through the built bundle with a React that keeps state ------------------------

  const CONNECTED = { connected: true, online: true, route: null, answersToday: 0, site: "https://haiyo.test", notice: null };
  const BASE = { status: () => CONNECTED, routes: () => ({ providers: [], fallback: null }) };
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const textarea = (tree: Tree) => findAll(tree, (n) => n.type === "textarea")[0]!;
  const faded = (tree: Tree) => findAll(tree, (n) => n.props.style?.opacity === 0.55);

  test("the chat with no Agent granted to this computer: one line, no box", async () => {
    const p = mount({ ...BASE, "chat-read": () => ({ agents: [], messages: [], older: false, latest: null }) });
    const words = texts(await p.settle());
    assert.ok(words.includes("重新配对后可以在这里聊天"));
    assert.ok(!words.includes("发送"));
    assert.equal(findAll(await p.settle(), (n) => n.type === "textarea").length, 0);
    p.unmount();
    assert.equal(p.timers.size, 0, "nothing left running");
  });

  test("one Agent: its rows (who, time, text, attachments), 「更早的消息」, the box; a message pending → failed with 重试 → retried as the same transaction → read back as a row", async () => {
    const nine = new Date();
    nine.setHours(9, 5, 0, 0);
    const at = nine.toISOString();
    const rows = [
      { seq: 10, from: "owner", text: "早", at, attachments: [] },
      { seq: 11, from: "agent", text: "早上好\n今天有什么安排？", at, attachments: ["plan.pdf"] },
    ];
    let sendAnswer: unknown = { refused: "unavailable" };
    let poll: unknown = { messages: [], older: true, latest: 11 };
    const p = mount({
      ...BASE,
      "chat-read": (x) => (x.agentId === undefined ? { agents: [{ agentId: "a-1", name: "小海" }] } : x.after === undefined ? { messages: rows, older: true, latest: 11 } : poll),
      "chat-send": () => sendAnswer,
    });
    let tree = await p.settle();
    let words = texts(tree);
    for (const w of ["小海", "09:05", "早", "早上好\n今天有什么安排？", "〔plan.pdf〕", "更早的消息", "发送"]) assert.ok(words.includes(w), w);
    assert.equal(findAll(tree, (n) => n.type === "select").length, 0, "one Agent: no picker");
    assert.deepEqual(p.chatCalls(), [
      ["chat-read", {}],
      ["chat-read", { agentId: "a-1" }],
    ]);
    assert.equal(textarea(tree).props.placeholder, "发消息给 小海");
    // The box sits on its own panel at the bottom of the page (as the app's own conversation box does); 发送 keeps its fixed colours.
    assert.equal(findAll(tree, (n) => n.props.style?.background === "var(--dsw-alias-bg-layer-1, rgba(127,127,127,.12))" && findAll([n], (m) => m.type === "textarea").length === 1).length, 1);
    assert.deepEqual([button(tree, "发送").props.style.background, button(tree, "发送").props.style.color], ["#4d6bfe", "#fff"]);
    assert.equal(button(tree, "发送").props.disabled, true, "nothing typed: 发送 cannot be pressed");

    // Typed; Enter while an input method composes sends nothing; Enter then sends — shown at once, faded.
    textarea(tree).props.onChange({ target: { value: "明天见" } });
    tree = await p.settle();
    textarea(tree).props.onKeyDown({ key: "Enter", shiftKey: false, nativeEvent: { isComposing: true }, preventDefault: () => {} });
    textarea(tree).props.onKeyDown({ key: "Enter", shiftKey: true, nativeEvent: { isComposing: false }, preventDefault: () => {} });
    tree = await p.settle();
    assert.equal(p.chatCalls().filter(([n]) => n === "chat-send").length, 0);
    let prevented = false;
    textarea(tree).props.onKeyDown({ key: "Enter", shiftKey: false, nativeEvent: { isComposing: false }, preventDefault: () => (prevented = true) });
    tree = await p.settle();
    assert.equal(prevented, true);
    const first = p.chatCalls().filter(([n]) => n === "chat-send");
    assert.equal(first.length, 1);
    const txn = (first[0]![1] as { clientTxn: string }).clientTxn;
    assert.match(txn, UUID);
    assert.deepEqual(first[0]![1], { agentId: "a-1", clientTxn: txn, text: "明天见" });
    assert.equal(textarea(tree).props.value, "");
    words = texts(tree);
    for (const w of ["明天见", "没发出去", "重试"]) assert.ok(words.includes(w), w);
    assert.equal(faded(tree).length, 1);

    // Too fast: said so; then the retry goes through — every try the same transaction — and the poll right after reads it back.
    sendAnswer = { refused: "limited" };
    button(tree, "重试").props.onClick();
    tree = await p.settle();
    assert.ok(texts(tree).includes("发得太快了，稍等一下再发"));
    sendAnswer = { seq: 12 };
    poll = { messages: [{ seq: 12, from: "owner", text: "明天见", at, attachments: [] }], older: true, latest: 12 };
    button(tree, "重试").props.onClick();
    tree = await p.settle();
    const sends = p.chatCalls().filter(([n]) => n === "chat-send");
    assert.equal(sends.length, 3);
    assert.ok(sends.every(([, x]) => (x as { clientTxn: string }).clientTxn === txn));
    assert.deepEqual(p.chatCalls().at(-1), ["chat-read", { agentId: "a-1", after: 11 }]);
    words = texts(tree);
    assert.equal(words.filter((w) => w === "明天见").length, 1, "read back: one row, not a row and a pending one");
    assert.ok(!words.includes("没发出去") && !words.includes("重试"));
    assert.equal(faded(tree).length, 0);
    // The site will never take this one: said, and it can be removed.
    sendAnswer = { refused: "invalid" };
    textarea(tree).props.onChange({ target: { value: "坏的" } });
    tree = await p.settle();
    button(tree, "发送").props.onClick();
    tree = await p.settle();
    assert.ok(texts(tree).includes("这条消息发不了"));
    button(tree, "移除").props.onClick();
    tree = await p.settle();
    assert.ok(!texts(tree).includes("坏的"));

    // 「更早的消息」: the rows before the oldest shown.
    poll = { messages: [], older: true, latest: 12 };
    const earlier = { messages: [{ seq: 4, from: "agent", text: "上周的事", at, attachments: [] }], older: false, latest: 12 };
    p.handlers["chat-read"] = (x) => (x.before !== undefined ? earlier : x.after !== undefined ? poll : { agents: [] });
    button(tree, "更早的消息").props.onClick();
    tree = await p.settle();
    assert.deepEqual(p.chatCalls().at(-1), ["chat-read", { agentId: "a-1", before: 10 }]);
    assert.ok(texts(tree).includes("上周的事"));
    assert.ok(!texts(tree).includes("更早的消息"));

    // Polled every 3 s after the cursor while in view; out of view, nothing is asked; back in view, at once.
    const reads = () => p.chatCalls().filter(([n]) => n === "chat-read").length;
    let n = reads();
    p.every(3_000);
    tree = await p.settle();
    assert.equal(reads(), n + 1);
    assert.deepEqual(p.chatCalls().at(-1), ["chat-read", { agentId: "a-1", after: 12 }]);
    p.document.visibilityState = "hidden";
    p.every(3_000);
    tree = await p.settle();
    assert.equal(reads(), n + 1);
    p.document.visibilityState = "visible";
    p.document.fire("visibilitychange");
    tree = await p.settle();
    assert.equal(reads(), n + 2);

    // Polls that fail: nothing said for two; the line after three; this computer no longer allowed: said, and no more polls.
    poll = { refused: "unavailable" };
    for (let i = 0; i < 2; i++) {
      p.every(3_000);
      tree = await p.settle();
    }
    assert.ok(!texts(tree).includes("暂时连不上 Haiyo，稍后会自动重试"));
    p.every(3_000);
    tree = await p.settle();
    assert.ok(texts(tree).includes("暂时连不上 Haiyo，稍后会自动重试"));
    poll = { refused: "not_allowed" };
    p.every(3_000);
    tree = await p.settle();
    assert.ok(texts(tree).includes("这台电脑现在不能查看这个对话了。请在 Haiyo 里重新连接。"));
    n = reads();
    p.every(3_000);
    p.every(3_000);
    tree = await p.settle();
    assert.equal(reads(), n);
    assert.equal(textarea(tree).props.disabled, true);
    p.unmount();
    assert.equal(p.timers.size, 0, "nothing left running");
  });

  test("several Agents: a picker of their names above the chat; another pick starts afresh (rows, messages on their way, timers)", async () => {
    const row = (seq: number, text: string) => ({ seq, from: "agent", text, at: new Date().toISOString(), attachments: [] });
    const p = mount({
      ...BASE,
      "chat-read": (x) =>
        x.agentId === undefined
          ? { agents: [{ agentId: "a-1", name: "小海" }, { agentId: "a-2", name: "小月" }] }
          : { messages: [x.agentId === "a-1" ? row(5, "海边的话") : row(7, "月亮的话")], older: false, latest: x.agentId === "a-1" ? 5 : 7 },
      "chat-send": () => ({ refused: "unavailable" }),
    });
    let tree = await p.settle();
    const select = findAll(tree, (n) => n.type === "select")[0]!;
    assert.equal(select.props.value, "a-1");
    assert.deepEqual(texts(select.children), ["小海", "小月"]);
    assert.ok(texts(tree).includes("海边的话"));
    textarea(tree).props.onChange({ target: { value: "留在小海这里" } });
    tree = await p.settle();
    button(tree, "发送").props.onClick();
    tree = await p.settle();
    assert.ok(texts(tree).includes("留在小海这里"));
    const polls = () => [...p.timers.values()].filter((t) => t.every && t.ms === 3_000).length;
    const before = polls();
    findAll(tree, (n) => n.type === "select")[0]!.props.onChange({ target: { value: "a-2" } });
    tree = await p.settle();
    const words = texts(tree);
    assert.ok(words.includes("月亮的话"));
    assert.ok(!words.includes("海边的话") && !words.includes("留在小海这里"));
    assert.equal(textarea(tree).props.placeholder, "发消息给 小月");
    assert.deepEqual(p.chatCalls().at(-1), ["chat-read", { agentId: "a-2" }]);
    assert.equal(polls(), before, "the old chat's poll stopped, the new one's started");
    p.unmount();
    assert.equal(p.timers.size, 0);
  });

  test("the Agents' list that cannot be read: asked again every 3 s, the line after three tries; the account said at once", async () => {
    let answer: unknown = { refused: "unavailable" };
    const p = mount({ ...BASE, "chat-read": () => answer });
    let tree = await p.settle();
    p.every(3_000);
    tree = await p.settle();
    assert.ok(!texts(tree).includes("暂时连不上 Haiyo，稍后会自动重试"));
    p.every(3_000);
    tree = await p.settle();
    assert.ok(texts(tree).includes("暂时连不上 Haiyo，稍后会自动重试"));
    answer = { refused: "account" };
    p.every(3_000);
    tree = await p.settle();
    assert.ok(texts(tree).includes("请先在 Haiyo 网页上登录处理一下账号"));
    answer = { agents: [{ agentId: "a-1", name: "小海" }], messages: [], older: false, latest: null };
    p.every(3_000);
    tree = await p.settle();
    assert.equal(textarea(tree).props.placeholder, "发消息给 小海");
    p.unmount();
  });

  // ---- the desk session, the page's side -----------------------------------------------------------------------------------------

  /** Every text of the page that says 「它」: there must be none (an Agent is named; the app is named too). */
  const saysIt = (words: string[]) => words.filter((w) => w.includes("它"));
  const oneAgent = (rows: unknown[] = []) => (x: Record<string, any>) => (x.agentId === undefined ? { agents: [{ agentId: "a-1", name: "小海" }] } : { messages: rows, older: false, latest: null });
  const ABOUT = "小海 在这里能用这台电脑上的工具和文件。你在这里说的话和 小海 最后的回答会同步到 Haiyo，回答里引用的文件内容也在其中；过程不会。这段对话由 DeepSeek Harness 按你在那里的设置保管。";
  const WRITE_FAILED = "同步记录读写失败，对话暂时只留在 DeepSeek Harness";

  test("per Agent: 「在这里和 {name} 聊天」 in the fixed colours, what it means beside it, the turns waiting and those left only in DeepSeek Harness; the line over the chat; a desk row marked; one line at the foot naming the Agent — and 「它」 never for an Agent", async () => {
    const at = new Date().toISOString();
    const p = mount(
      {
        ...BASE,
        "chat-read": oneAgent([
          { seq: 1, from: "owner", text: "网页上说的", at, attachments: [] },
          { seq: 2, from: "owner", text: "桌面上问的", at, attachments: [], desk: true },
          { seq: 3, from: "agent", text: "桌面上答的", at, attachments: [], desk: true },
        ]),
        "desk-status": () => ({ agents: { "a-1": { sessions: 1, waiting: 2, stuck: 1, writeFailed: false } }, writeFailed: false }),
      },
      { uiWorkspace: { openSession: () => {} } },
    );
    const tree = await p.settle();
    const words = texts(tree);
    assert.ok(JSON.stringify(tree).includes("让手机和网页也能让 小海 在这台电脑上干活"));
    const start = button(tree, "在这里和 小海 聊天");
    assert.deepEqual([start.props.style.background, start.props.style.color], ["#4d6bfe", "#fff"]);
    for (const w of [
      ABOUT,
      "有 2 轮对话还没同步到 Haiyo",
      "有 1 轮对话只留在了 DeepSeek Harness",
      "下面是你和 小海 在 Haiyo 上的整段聊天。从下面的输入框发消息，小海 只聊天。",
      "别人在 Haiyo 上找 小海，用不了这台电脑的任何工具和文件；别人的话先成为留言，由你放行。回答由你在这里选的模型线路生成；你装的其他插件能看到这些调用",
    ]) {
      assert.ok(words.includes(w), w);
    }
    // The mark: beside the time of each row said at the desk, of no other.
    assert.equal(words.filter((w) => w === "在 DeepSeek Harness").length, 2);
    // One line at the foot, and none of the three it replaced.
    assert.equal(findAll(tree, (n) => n.props.style?.textAlign === "center" && n.props.style?.fontSize === 12).length, 1);
    assert.ok(!words.some((w) => w.includes("只有你自己找") || w.startsWith("Haiyo 的对话用不了")));
    assert.ok(!words.includes(WRITE_FAILED));
    assert.deepEqual(saysIt(words), []);
    // The counts asked again every 5 s while in view.
    const asked = p.deskCalls().length;
    p.every(5_000);
    await p.settle();
    assert.equal(p.deskCalls().length, asked + 1);
    p.unmount();
    assert.equal(p.timers.size, 0, "nothing left running");
  });

  test("the button: the session made, then opened in the app's own window; each failure in plain words; if the app would not open it, 「再打开一次」 opens that same session", async () => {
    const opened: string[] = [];
    let start: unknown = { ok: true, sessionId: "s-9" };
    let openFails = false;
    const p = mount(
      { ...BASE, "chat-read": oneAgent(), "desk-status": () => ({ agents: {}, writeFailed: false }), "desk-start": () => start },
      {
        uiWorkspace: {
          openSession: (id: string) => {
            if (openFails) throw new Error("not now");
            opened.push(id);
          },
        },
      },
    );
    let tree = await p.settle();
    button(tree, "在这里和 小海 聊天").props.onClick();
    tree = await p.settle();
    assert.deepEqual(
      p.deskCalls().filter(([n]) => n === "desk-start"),
      [["desk-start", { agentId: "a-1" }]],
    );
    assert.deepEqual(opened, ["s-9"]);
    const failures: Array<[string, string]> = [
      ["unavailable", "暂时连不上 Haiyo，稍后再试"],
      ["limited", "点得太快了，稍等一下再试"],
      ["not_allowed", "请在 Haiyo 里重新连接，并允许在 DeepSeek Harness 里聊天"],
      ["account", "请先在 Haiyo 网页上登录处理一下账号"],
      ["paused", "小海 在 Haiyo 上暂停了，恢复后再试"],
      ["no_service", "这个版本的 DeepSeek Harness 不支持"],
      ["write", "没能在这台电脑上保存，请再试一次"],
      ["create", "DeepSeek Harness 没能新建这段对话，请再试一次"],
      ["rename", "DeepSeek Harness 没能新建这段对话，请再试一次"],
      ["something new", "这次没能开始，请再试一次"],
    ];
    for (const [why, said] of failures) {
      start = { ok: false, why };
      button(tree, "在这里和 小海 聊天").props.onClick();
      tree = await p.settle();
      assert.ok(texts(tree).includes(said), why);
    }
    assert.deepEqual(opened, ["s-9"]);
    start = { ok: true, sessionId: "s-10" };
    openFails = true;
    button(tree, "在这里和 小海 聊天").props.onClick();
    tree = await p.settle();
    // An empty session is not in DSH's sidebar: the owner is never sent there — the same session is opened again from here.
    assert.ok(!texts(tree).some((w) => w.includes("会话列表")));
    assert.ok(texts(tree).includes("这段对话已经建好，但没能打开"));
    button(tree, "再打开一次").props.onClick();
    tree = await p.settle();
    assert.ok(texts(tree).includes("这段对话已经建好，但没能打开"), "still failing: still offered");
    openFails = false;
    button(tree, "再打开一次").props.onClick();
    tree = await p.settle();
    assert.deepEqual(opened, ["s-9", "s-10"]);
    assert.equal(p.deskCalls().filter(([n]) => n === "desk-start").length, failures.length + 2, "no second session made");
    assert.ok(!texts(tree).includes("再打开一次"));
    assert.deepEqual(saysIt(texts(tree)), []);
    p.unmount();
  });

  test("an Agent no longer listed — disconnected, deleted, its grant withdrawn — still has its counts shown, named as this computer kept it: on the chat's page and on the page to connect again", async () => {
    let list: unknown = { agents: [{ agentId: "a-1", name: "小海" }], messages: [], older: false, latest: null };
    let status: unknown = CONNECTED;
    const desk = { agents: { "a-1": { sessions: 1, waiting: 1, stuck: 0 }, "a-9": { sessions: 2, waiting: 2, stuck: 3 } }, names: { "a-1": "小海", "a-9": "旧海" }, writeFailed: false };
    const p = mount({ ...BASE, status: () => status, "chat-read": (x) => (x.agentId === undefined ? list : { messages: [], older: false, latest: null }), "desk-status": () => desk });
    let words = texts(await p.settle());
    for (const w of ["有 1 轮对话还没同步到 Haiyo", "有 2 轮和 旧海 的对话还没同步到 Haiyo", "有 3 轮和 旧海 的对话只留在了 DeepSeek Harness"]) assert.ok(words.includes(w), w);
    p.unmount();
    // No Agent may chat from here any more: the counts stay, each named.
    list = { refused: "not_allowed" };
    const q = mount({ ...BASE, "chat-read": () => list, "desk-status": () => desk });
    words = texts(await q.settle());
    for (const w of ["重新配对后可以在这里聊天", "有 1 轮和 小海 的对话还没同步到 Haiyo", "有 2 轮和 旧海 的对话还没同步到 Haiyo", "有 3 轮和 旧海 的对话只留在了 DeepSeek Harness"]) assert.ok(words.includes(w), w);
    q.unmount();
    // Not connected at all: the same, on the page to connect again; a count of an Agent whose name was never kept, named so.
    status = { ...CONNECTED, connected: false };
    const r = mount({ ...BASE, status: () => status, "desk-status": () => ({ ...desk, agents: { ...desk.agents, "a-0": { waiting: 4, stuck: 0 } }, writeFailed: true }) });
    words = texts(await r.settle());
    for (const w of ["连接 Haiyo", "有 1 轮和 小海 的对话还没同步到 Haiyo", "有 3 轮和 旧海 的对话只留在了 DeepSeek Harness", "有 4 轮和你的 Agent 的对话还没同步到 Haiyo", WRITE_FAILED]) assert.ok(words.includes(w), w);
    assert.deepEqual(saysIt(words), []);
    r.unmount();
    assert.equal(r.timers.size, 0);
  });

  test("without the app's workspace to open a session in, the button makes nothing — it says this version cannot", async () => {
    for (const uiWorkspace of [undefined, {}, { openSession: "no" }]) {
      const p = mount({ ...BASE, "chat-read": oneAgent(), "desk-status": () => ({}), "desk-start": () => ({ ok: true, sessionId: "s-1" }) }, { uiWorkspace });
      let tree = await p.settle();
      button(tree, "在这里和 小海 聊天").props.onClick();
      tree = await p.settle();
      assert.equal(p.deskCalls().filter(([n]) => n === "desk-start").length, 0);
      assert.ok(texts(tree).includes("这个版本的 DeepSeek Harness 不支持"));
      p.unmount();
    }
  });

  test("several Agents: a button for each, the line at the foot naming none; a write here that failed said once, under them", async () => {
    const p = mount(
      {
        ...BASE,
        "chat-read": (x) => (x.agentId === undefined ? { agents: [{ agentId: "a-1", name: "小海" }, { agentId: "a-2", name: "小月" }] } : { messages: [], older: false, latest: null }),
        "desk-status": () => ({ agents: { "a-2": { sessions: 1, waiting: 3, stuck: 0, writeFailed: true } }, writeFailed: true }),
      },
      { uiWorkspace: { openSession: () => {} } },
    );
    const tree = await p.settle();
    const words = texts(tree);
    button(tree, "在这里和 小海 聊天");
    button(tree, "在这里和 小月 聊天");
    assert.deepEqual(words.filter((w) => /^有 \d+ 轮/.test(w)), ["有 3 轮对话还没同步到 Haiyo"]);
    assert.ok(words.includes("别人在 Haiyo 上找你的 Agent，用不了这台电脑的任何工具和文件；别人的话先成为留言，由你放行。回答由你在这里选的模型线路生成；你装的其他插件能看到这些调用"));
    assert.ok(!words.some((w) => w.startsWith("别人在 Haiyo 上找 ")));
    assert.equal(words.filter((w) => w === WRITE_FAILED).length, 1);
    assert.deepEqual(saysIt(words), []);
    p.unmount();
  });

  test("the key and the signing stay in the worker: the Host half's bundle has no crypto, the worker's has", () => {
    assert.ok(!readFileSync(join(DIST, "index.mjs"), "utf8").includes("node:crypto"));
    assert.ok(readFileSync(join(DIST, "worker.mjs"), "utf8").includes("node:crypto"));
  });
});

type Tree = Awaited<ReturnType<ReturnType<typeof miniReact>["settle"]>>;
type Handler = (payload: Record<string, any>) => unknown;

/**
 * The built page, mounted in a fresh context with a React that keeps state: its timers held here (`every(ms)` runs each interval of
 * `ms` once, as if that long went by), a document whose visibility the test sets, DSH's connection answering from `handlers`, and DSH's
 * workspace (`uiWorkspace`: what opens a session) as `o` gives it.
 */
function mount(handlers: Record<string, Handler>, o: { uiWorkspace?: unknown } = {}) {
  const r = miniReact();
  const timers = new Map<number, { fn: () => void; ms: number; every: boolean }>();
  let seq = 0;
  const listeners = new Map<string, Set<() => void>>();
  const document = {
    visibilityState: "visible",
    addEventListener: (type: string, fn: () => void) => void (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(fn),
    removeEventListener: (type: string, fn: () => void) => void listeners.get(type)?.delete(fn),
    fire: (type: string) => {
      for (const fn of listeners.get(type) ?? []) fn();
    },
  };
  let factory: ((require: (id: string) => unknown) => Record<string, any>) | null = null;
  runInNewContext(readFileSync(join(DIST, "client.js"), "utf8"), {
    window: { __ModuleLoader__: { load: (m: { factory: typeof factory }) => void (factory = m.factory) } },
    setTimeout: (fn: () => void, ms: number) => (timers.set(++seq, { fn, ms, every: false }), seq),
    clearTimeout: (id: number) => void timers.delete(id),
    setInterval: (fn: () => void, ms: number) => (timers.set(++seq, { fn, ms, every: true }), seq),
    clearInterval: (id: number) => void timers.delete(id),
    AbortController,
    crypto: { randomUUID: () => randomUUID() },
    document,
  });
  const plugin = factory!((id) => {
    assert.equal(id, "react");
    return r.react;
  });
  const calls: Array<[string, unknown]> = [];
  const rpc = {
    call: async (_channel: string, endpoint: string, payload: unknown) => {
      const name = endpoint.replace(/^haiyo\//, "");
      const plain = JSON.parse(JSON.stringify(payload ?? {})) as Record<string, any>;
      calls.push([name, plain]);
      const h = handlers[name];
      return h === undefined ? { ok: false, error: { code: "haiyo/unknown" } } : { ok: true, value: h(plain) };
    },
  };
  let Page: unknown = null;
  const slots = {
    inject: (_n: string, fn: () => unknown) => fn(),
    register: (e: Record<string, unknown>, c: unknown) => (e.name === "main" && (Page = c), () => {}),
  };
  // DSH's context: its workspace reached through `get` (as a service not injected is), present only when `o` gives it.
  plugin.apply({
    slots,
    connection: { rpc },
    get: (name: string) => (name === "uiWorkspace" ? o.uiWorkspace : undefined),
    effect: (fn: () => unknown) => fn(),
    inject: (_n: string[], fn: (c: unknown) => unknown) => fn({ slots }),
  });
  const root = r.react.createElement(Page, null);
  return {
    handlers,
    timers,
    document,
    settle: () => r.settle(root),
    unmount: () => r.unmount(),
    every: (ms: number) => {
      for (const t of [...timers.values()]) if (t.every && t.ms === ms) t.fn();
    },
    /** The chat's calls, as the page made them. */
    chatCalls: () => calls.filter(([n]) => n.startsWith("chat-")),
    /** The desk's calls, as the page made them. */
    deskCalls: () => calls.filter(([n]) => n.startsWith("desk-")),
  };
}

/** A component of the page bundle by its name: the page's own tree reaches it once its status says so. */
function findComponent(factory: (require: (id: string) => unknown) => Record<string, any>, react: Record<string, unknown>, name: string): (props: any) => unknown {
  let found: ((props: any) => unknown) | null = null;
  const spy = {
    ...react,
    createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => {
      if (typeof type === "function" && type.name === name) found = type as (props: any) => unknown;
      return (react.createElement as (...a: unknown[]) => unknown)(type, props, ...children);
    },
    useState: (v: unknown) => [typeof v === "function" ? (v as () => unknown)() : v === null ? { connected: name === "Connected", online: true, route: null, answersToday: 0, site: "", notice: null } : v, () => {}],
  };
  const plugin = factory(() => spy);
  let page: (() => unknown) | null = null;
  const slots = { inject: (_n: string, fn: () => unknown) => fn(), register: (e: Record<string, unknown>, c: unknown) => (e.name === "main" && (page = c as () => unknown), () => {}) };
  plugin.apply({ slots, connection: {}, effect: (fn: () => unknown) => fn(), inject: (_n: string[], fn: (c: unknown) => unknown) => fn({ slots }) });
  page!();
  assert.ok(found, `component ${name}`);
  return found!;
}
