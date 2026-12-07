import { createInterface } from "node:readline/promises";
import { findClaude, type Binary } from "./cli/claude.ts";
import { ClaudeProduct, REPLY_MS } from "./products/claude.ts";
import { CAPABILITIES, ConnectorClient, type ClientEvent } from "./protocol/client.ts";
import { CLOSE } from "./protocol/frames.ts";
import { KeyNotPrivate, keyStore, newKey, publicKeyOf, type KeyStore, type StoredKey } from "./protocol/key.ts";
import { claimPairing, osOf, PAIRING_CODE, waitForConfirmation } from "./protocol/pairing.ts";
import { defaultRoot, prepareRoot, removeLeftovers, removeRootIfEmpty } from "./runroot.ts";
import { readHidden, takeApiKey, windowKey, type Hidden } from "./secret.ts";

/**
 * `haiyo-connect --site <origin> --code <code> [--key]` (wiring 2026-12-08 §3 "For the owner"): pair this computer (the machine named once,
 * the six digits shown to compare with the site's, the owner's 确认 awaited), keep the key, then stay connected while the window is open.
 * Without `--code`: connect with the key kept for that site. `--key` (docs/design/2026-12-08-external-key-billing.md D1): this window also
 * holds the owner's Anthropic API key — taken from `ANTHROPIC_API_KEY` when the window has it, else asked for, nothing of it shown — so
 * others' messages to a key Agent are answered on it. Everything it prints is a plain sentence with the next step — never the code, a key,
 * a token, the machine's name, or anything of a run.
 */
export const VERSION = "1.3.0";
/** `--model` unless given: an explicit alias, never the product's default (E1 residual risk 4: omitted, the largest model spends the owner's plan). */
export const DEFAULT_MODEL = "sonnet";
/** A `--model` value: an alias or a model's full name (`claude-…`, `…[1m]`), as the connector has always accepted it. */
const MODEL = /^[A-Za-z0-9._\-[\]]{1,64}$/;
/** contracts.ts `pairClaim.machine`: 1–60 characters (the site's own limit). */
const MACHINE_MAX = 60;

export interface MainIo {
  print(line: string): void;
  ask(question: string): Promise<string>;
  /** `ANTHROPIC_API_KEY` of the window, TAKEN OUT of this process's environment (secret.ts `takeApiKey`): no child inherits it. */
  takeKey(): string | null;
  /** The owner's paste at `prompt`, nothing of it shown (secret.ts `readHidden`): typed, a terminal that cannot hide it, or Ctrl+C. */
  askKey(prompt: string): Promise<Hidden>;
  store: KeyStore;
  platform: NodeJS.Platform;
  findClaude(): Binary | null;
  /**
   * Stays connected (each key its own connection) until the window closes or every connection ends; the program's exit code. `apiKey`: the
   * owner's Anthropic API key this window holds (null: none) — handed to the key launch alone.
   */
  connect(o: { site: string; keys: StoredKey[]; binary: Binary; model: string; apiKey: string | null }): Promise<number>;
  pollEveryMs?: number;
}

const SAY = {
  usage: "用法：haiyo-connect --site <Haiyo 网址> --code <连接码> [--key]。请复制 Haiyo 网页上给出的那一行，原样运行。",
  askKey: "请粘贴你的 Anthropic API key，然后按回车（输入时不显示，不会保存）：",
  keyFromEnv: "这个窗口里已经设置了 ANTHROPIC_API_KEY，就用它回复别人（不会保存）。",
  noKey: "没有输入 key：这个窗口不用 key，别人找你的 Agent 会先变成给你的留言。要用 key，关掉这个窗口，再运行那一行。",
  cannotHide:
    "这个终端没法在输入时隐藏 key，所以没有问 key，也没有连接。请在 PowerShell（Windows）或“终端”（Mac）里运行那一行；或者先在这个窗口里设置好 ANTHROPIC_API_KEY，再运行。",
  badSite: "网址不对。请复制 Haiyo 网页上给出的那一行，原样运行。",
  badCode: "连接码不对。请复制 Haiyo 网页上给出的那一行，原样运行。",
  badModel: `--model 后面的模型名不对（只能是字母、数字和 . _ - [ ]，最多 64 个字，例如 sonnet）。请改正后再运行；不写 --model 就用 ${DEFAULT_MODEL}。`,
  noClaude: "这台电脑上没有找到 Claude Code。请先安装 Claude Code 并登录，再运行这一行。",
  notPaired: "这台电脑还没有连接到这个 Haiyo。请在 Haiyo 上点「连接 Agent」，运行网页给出的那一行（带 --code）。",
  askName: `给这台电脑起个名字（会显示在你的 Haiyo 上，最多 ${MACHINE_MAX} 个字）：`,
  nameAgain: `名字不能空着，也不能超过 ${MACHINE_MAX} 个字，请再输入一次。`,
  notFound: "这个连接码不能用了（可能已过期或已被用过）。请在 Haiyo 上重新点「连接 Agent」，用新的那一行。",
  mismatch: "两边的核对数字对不上，为了安全这次没有连接。请在 Haiyo 上重新点「连接 Agent」。",
  unreachable: "连不上 Haiyo。请检查网络，再运行一次这一行。",
  compare: (check: string) => `请在 Haiyo 网页上核对：网页上显示的数字应该是 ${check}。一样的话，在网页上点「确认」。`,
  waiting: "等待你在网页上确认…",
  confirmed: "已确认，这台电脑已连接到你的 Haiyo。",
  void: "这次连接已取消。要再连接，请在 Haiyo 上重新点「连接 Agent」。",
  expired: "连接码已过期。请在 Haiyo 上重新点「连接 Agent」，用新的那一行。",
  notPrivate:
    "这台电脑的连接钥匙没法设成只有你能读，所以这次没有连接。请确认 haiyo-connect 的数据文件夹（Windows 上在 %LOCALAPPDATA%\\haiyo-connect）在你自己的电脑上，你的账户对它有完全控制权限，然后再运行这一行。",
  notKept:
    "这台电脑的连接钥匙没法设成只有你能读，所以没有保存，这次连接没有完成。请确认 haiyo-connect 的数据文件夹（Windows 上在 %LOCALAPPDATA%\\haiyo-connect）你的账户有完全控制权限，然后在 Haiyo 上重新点「连接 Agent」。",
};

function siteOf(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  try {
    const u = new URL(raw);
    const local = u.hostname === "127.0.0.1" || u.hostname === "localhost";
    if (!(u.protocol === "https:" || (u.protocol === "http:" && local)) || (u.pathname !== "/" && u.pathname !== "") || u.search !== "" || u.username !== "") return null;
    return u.origin;
  } catch {
    return null;
  }
}

function parse(argv: string[]): { site?: string; code?: string; model?: string; key?: boolean } | null {
  const o: { site?: string; code?: string; model?: string; key?: boolean } = {};
  for (let i = 0; i < argv.length; i += 2) {
    // `--key` alone: this window answers others on the owner's own key (no value: the key is never typed on a command line).
    if (argv[i] === "--key") {
      if (o.key === true) return null;
      o.key = true;
      i -= 1;
      continue;
    }
    const v = argv[i + 1];
    if (v === undefined) return null;
    if (argv[i] === "--site") o.site = v;
    else if (argv[i] === "--code") o.code = v;
    else if (argv[i] === "--model") o.model = v;
    else return null;
  }
  return o;
}

/**
 * The key this window will hold (key billing D1, F8, F9): the window's own `ANTHROPIC_API_KEY` (not asked; said so only with `--key`, the
 * line of a key Agent — never to the owner of a subscription Agent whose window happens to have one), else — `--key` — the owner's paste,
 * nothing of it shown; an empty paste is none (said so). A terminal that cannot hide what is typed: said, nothing connected (exit 1).
 * Ctrl+C at the prompt: the program stops (exit 130), never connected without the key it asked for. Never printed, never kept.
 */
async function apiKeyOf(io: MainIo, fromEnv: string | null, wanted: boolean): Promise<{ key: string | null } | { exit: number }> {
  const got = await windowKey({ fromEnv, wanted, ask: () => io.askKey(SAY.askKey) });
  if ("stop" in got) {
    if (got.stop === "cannot_hide") return io.print(SAY.cannotHide), { exit: 1 };
    return io.print(ON_LINE.stopped), { exit: 130 };
  }
  if (fromEnv !== null && wanted) io.print(SAY.keyFromEnv);
  else if (wanted && got.key === null) io.print(SAY.noKey);
  return got;
}

export async function main(argv: string[], io: MainIo): Promise<number> {
  // First, before any child process is started (the keychain, icacls, the product): the window's key out of this process's environment.
  const fromEnv = io.takeKey();
  const args = parse(argv);
  if (args === null || args.site === undefined) return io.print(SAY.usage), 2;
  const site = siteOf(args.site);
  if (site === null) return io.print(SAY.badSite), 2;
  if (args.code !== undefined && !PAIRING_CODE.test(args.code)) return io.print(SAY.badCode), 2;
  // An explicit model that is not a model name is refused, never replaced: another model is another price (review #33).
  if (args.model !== undefined && !MODEL.test(args.model)) return io.print(SAY.badModel), 2;
  const model = args.model ?? DEFAULT_MODEL;
  const binary = io.findClaude();
  if (binary === null) return io.print(SAY.noClaude), 1;

  if (args.code === undefined) {
    // Every Agent paired on this computer with this site (one key per connection — review #5): all of them come back online.
    const keys = io.store.load(site);
    if (keys.length === 0) return io.print(SAY.notPaired), 1;
    const held = await apiKeyOf(io, fromEnv, args.key === true);
    if ("exit" in held) return held.exit;
    return io.connect({ site, keys, binary, model, apiKey: held.key });
  }

  const code = args.code;
  // Before anything is claimed: a key this computer cannot keep private is never made (review #4).
  if (!io.store.canKeepPrivately()) return io.print(SAY.notPrivate), 1;
  let machine = (await io.ask(SAY.askName)).trim();
  while (machine.length === 0 || machine.length > MACHINE_MAX) machine = (await io.ask(SAY.nameAgain)).trim();
  const privateKey = newKey();
  const claimed = await claimPairing(site, { code, publicKey: publicKeyOf(privateKey), machine, os: osOf(io.platform), products: ["claude_code"] });
  if (!claimed.ok) return io.print(claimed.why === "check_mismatch" ? SAY.mismatch : claimed.why === "unreachable" ? SAY.unreachable : SAY.notFound), 1;
  io.print(SAY.compare(claimed.check));
  io.print(SAY.waiting);
  const state = await waitForConfirmation(site, code, privateKey, io.pollEveryMs === undefined ? {} : { everyMs: io.pollEveryMs });
  if (state.state !== "confirmed") return io.print(state.state === "void" ? SAY.void : SAY.expired), 1;
  const key: StoredKey = { site, connectionId: state.connectionId, generation: state.generation, privateKey };
  try {
    io.store.save(key);
  } catch (e) {
    if (!(e instanceof KeyNotPrivate)) throw e;
    return io.print(SAY.notKept), 1;
  }
  io.print(SAY.confirmed);
  // Only the key just paired: an Agent paired earlier may be online in another window (connecting it here would take it over).
  const held = await apiKeyOf(io, fromEnv, args.key === true);
  if ("exit" in held) return held.exit;
  return io.connect({ site, keys: [key], binary, model, apiKey: held.key });
}

const ON_LINE = {
  ready: "已连接。这个窗口开着时，你的 Agent 在线；关掉窗口，Agent 就不在线了。",
  lost: "和 Haiyo 的连接断了，正在重新连接…",
  back: "已重新连接。",
  replaced: "另一个 haiyo-connect 窗口接管了这台电脑的连接，这个窗口停止。",
  revoked: "这台电脑和 Haiyo 的连接已经失效（可能在网页上断开了，或连接到了别处）。要再连接，请在 Haiyo 上重新点「连接 Agent」。",
  tooOld: "这个 haiyo-connect 版本太旧了，请换成新版本再运行。",
  selfCheck: "Claude Code 的启动检查没有通过，这次没有回复，消息也没有交给 Claude Code。请确认 Claude Code 是正常安装的版本。",
  keyRefused:
    "Anthropic 没有接受这个窗口里的 API key（可能填错了，或额度用完了），别人找你的 Agent 会先变成给你的留言。换好 key 后，关掉这个窗口，再运行那一行。",
  stopped: "已停止，你的 Agent 现在不在线。",
  killFailed:
    "有一次回复用到的 Claude Code 进程没能确认全部结束。请打开任务管理器（Mac 上是活动监视器），结束名为 claude 的进程；之后 Agent 照常工作。",
  /** One of several connections of this window ended; the others go on (review #5: several Agents paired on this computer). */
  oneEnded: "这个窗口里有一个 Agent 的连接停止了（被另一个 haiyo-connect 窗口接管，或在网页上断开、重新连接过）。其他 Agent 照常在线；要再连接那个 Agent，请在 Haiyo 上重新点「连接 Agent」。",
};

/**
 * Stays connected (the real program): one client per kept key — each Agent paired on this computer has its own connection — all with
 * Claude Code, plain sentences on what happens; Ctrl+C stops them all. The window ends when every connection has ended.
 */
/**
 * How old a run folder must be to be an earlier window's leftover (runroot.ts `removeLeftovers`): longer than any run lives here — the
 * site's reply time, twice for a run that falls to the key once (key billing D3), and as much again to spare.
 */
export const LEFTOVER_AFTER_MS = 3 * REPLY_MS;

/**
 * The window's start once it knows its key (key billing F7): whether this computer's product has a login is asked only when the window
 * holds a key (without one every run is on the login anyway), and the connections start only if the program was not stopped meanwhile —
 * Ctrl+C during that question never connects afterwards. Whether they started.
 */
export async function beginWindow(o: { apiKey: string | null; probe: () => Promise<unknown>; stopped: () => boolean; start: () => void }): Promise<boolean> {
  if (o.apiKey !== null) await o.probe();
  if (o.stopped()) return false;
  o.start();
  return true;
}

export function connectForReal(print: (l: string) => void, store?: Pick<KeyStore, "forget">, root: string = defaultRoot()): MainIo["connect"] {
  return ({ site, keys, binary, model, apiKey }) =>
    new Promise<number>((resolve) => {
      const u = new URL(site);
      const url = `${u.protocol === "https:" ? "wss:" : "ws:"}//${u.host}/api/connector/ws`;
      // (R8, F7) An earlier window's leftovers, only under a root made safe first (this user's alone, outside any git work tree).
      if (prepareRoot(root) === null) removeLeftovers(root, LEFTOVER_AFTER_MS);
      const product = new ClaudeProduct({ binary, root, site, model, apiKey });
      const end = (code: number): void => {
        removeRootIfEmpty(root);
        resolve(code);
      };
      let everReady = false;
      let live = keys.length;
      const clients = keys.map((key) => {
        let wasReady = false;
        let away = false;
        return new ConnectorClient({
          url,
          key,
          product,
          version: VERSION,
          // (Key billing D4) Whether this window holds the owner's key — presence only.
          capabilities: { ...CAPABILITIES, key: apiKey !== null },
          onEvent: (e: ClientEvent) => {
            if (e.type === "ready") {
              if (!everReady) print(ON_LINE.ready);
              else if (away) print(ON_LINE.back);
              everReady = wasReady = true;
              away = false;
            } else if (e.type === "socket_closed" && wasReady && !away) {
              away = true;
              if (e.code !== CLOSE.replaced && e.code !== CLOSE.unauthenticated && e.code !== CLOSE.upgradeRequired) print(ON_LINE.lost);
            } else if (e.type === "run_failed" && e.code === "self_check_failed") {
              print(ON_LINE.selfCheck);
            } else if (e.type === "run_failed" && e.code === "key_refused") {
              print(ON_LINE.keyRefused);
            } else if (e.type === "kill_failed") {
              print(ON_LINE.killFailed);
            } else if (e.type === "stopped") {
              live -= 1;
              // The site no longer knows this key (its Agent deleted, disconnected or paired again): nothing of it is kept here. A
              // connection another window took over (`replaced`) keeps its key — that window is using it.
              if (e.code === CLOSE.unauthenticated) {
                try {
                  store?.forget(site, key.connectionId);
                } catch {
                  /* a key that could not be removed is only a dead key */
                }
              }
              if (live > 0) return print(ON_LINE.oneEnded);
              print(e.code === CLOSE.replaced ? ON_LINE.replaced : e.code === CLOSE.upgradeRequired ? ON_LINE.tooOld : ON_LINE.revoked);
              end(1);
            }
          },
        });
      });
      let stopped = false;
      const stop = (): void => {
        stopped = true;
        for (const c of clients) c.stop();
        print(ON_LINE.stopped);
        end(0);
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      void beginWindow({
        apiKey,
        probe: () => product.probeLogin(),
        stopped: () => stopped,
        start: () => {
          for (const c of clients) void c.start();
        },
      });
    });
}

/** The program as `bin/haiyo-connect.mjs` runs it. */
export async function run(argv: string[]): Promise<number> {
  // FIRST (key billing F7): the window's key out of this process's environment, before the key store or any child is made.
  const fromEnv = takeApiKey();
  const print = (l: string): void => void process.stdout.write(`${l}\n`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const store = keyStore();
  try {
    return await main(argv, {
      print,
      ask: (q) => rl.question(q),
      takeKey: () => fromEnv,
      askKey: (prompt) => {
        // The line reader would echo what is typed: closed first, the key read raw.
        rl.close();
        return readHidden(prompt, process.stdin, (s) => void process.stdout.write(s));
      },
      store,
      platform: process.platform,
      findClaude: () => findClaude(),
      connect: (o) => {
        rl.close();
        return connectForReal(print, store)(o);
      },
    });
  } finally {
    rl.close();
  }
}
