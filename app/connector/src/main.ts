import { createInterface } from "node:readline/promises";
import { findClaude, type Binary } from "./cli/claude.ts";
import { ClaudeProduct } from "./products/claude.ts";
import { ConnectorClient, type ClientEvent } from "./protocol/client.ts";
import { CLOSE } from "./protocol/frames.ts";
import { KeyNotPrivate, keyStore, newKey, publicKeyOf, type KeyStore, type StoredKey } from "./protocol/key.ts";
import { claimPairing, osOf, PAIRING_CODE, waitForConfirmation } from "./protocol/pairing.ts";
import { defaultRoot, removeRootIfEmpty } from "./runroot.ts";

/**
 * `haiyo-connect --site <origin> --code <code>` (wiring 2026-12-08 §3 "For the owner"): pair this computer (the machine named once, the six
 * digits shown to compare with the site's, the owner's 确认 awaited), keep the key, then stay connected while the window is open. Without
 * `--code`: connect with the key kept for that site. Everything it prints is a plain sentence with the next step — never the code, a key,
 * a token, the machine's name, or anything of a run.
 */
export const VERSION = "1.2.0";
/** `--model` unless given: an explicit alias, never the product's default (E1 residual risk 4: omitted, the largest model spends the owner's plan). */
export const DEFAULT_MODEL = "sonnet";
/** A `--model` value: an alias or a model's full name (`claude-…`, `…[1m]`), as the connector has always accepted it. */
const MODEL = /^[A-Za-z0-9._\-[\]]{1,64}$/;
/** contracts.ts `pairClaim.machine`: 1–60 characters (the site's own limit). */
const MACHINE_MAX = 60;

export interface MainIo {
  print(line: string): void;
  ask(question: string): Promise<string>;
  store: KeyStore;
  platform: NodeJS.Platform;
  findClaude(): Binary | null;
  /** Stays connected (each key its own connection) until the window closes or every connection ends; the program's exit code. */
  connect(o: { site: string; keys: StoredKey[]; binary: Binary; model: string }): Promise<number>;
  pollEveryMs?: number;
}

const SAY = {
  usage: "用法：haiyo-connect --site <Haiyo 网址> --code <连接码>。请复制 Haiyo 网页上给出的那一行，原样运行。",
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

function parse(argv: string[]): { site?: string; code?: string; model?: string } | null {
  const o: { site?: string; code?: string; model?: string } = {};
  for (let i = 0; i < argv.length; i += 2) {
    const v = argv[i + 1];
    if (v === undefined) return null;
    if (argv[i] === "--site") o.site = v;
    else if (argv[i] === "--code") o.code = v;
    else if (argv[i] === "--model") o.model = v;
    else return null;
  }
  return o;
}

export async function main(argv: string[], io: MainIo): Promise<number> {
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
    return io.connect({ site, keys, binary, model });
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
  return io.connect({ site, keys: [key], binary, model });
}

const ON_LINE = {
  ready: "已连接。这个窗口开着时，你的 Agent 在线；关掉窗口，Agent 就不在线了。",
  lost: "和 Haiyo 的连接断了，正在重新连接…",
  back: "已重新连接。",
  replaced: "另一个 haiyo-connect 窗口接管了这台电脑的连接，这个窗口停止。",
  revoked: "这台电脑和 Haiyo 的连接已经失效（可能在网页上断开了，或连接到了别处）。要再连接，请在 Haiyo 上重新点「连接 Agent」。",
  tooOld: "这个 haiyo-connect 版本太旧了，请换成新版本再运行。",
  selfCheck: "Claude Code 的启动检查没有通过，这次没有回复，消息也没有交给 Claude Code。请确认 Claude Code 是正常安装的版本。",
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
export function connectForReal(print: (l: string) => void, store?: Pick<KeyStore, "forget">, root: string = defaultRoot()): MainIo["connect"] {
  return ({ site, keys, binary, model }) =>
    new Promise<number>((resolve) => {
      const u = new URL(site);
      const url = `${u.protocol === "https:" ? "wss:" : "ws:"}//${u.host}/api/connector/ws`;
      const product = new ClaudeProduct({ binary, root, site, model });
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
      const stop = (): void => {
        for (const c of clients) c.stop();
        print(ON_LINE.stopped);
        end(0);
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      for (const c of clients) void c.start();
    });
}

/** The program as `bin/haiyo-connect.mjs` runs it. */
export async function run(argv: string[]): Promise<number> {
  const print = (l: string): void => void process.stdout.write(`${l}\n`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const store = keyStore();
  try {
    return await main(argv, {
      print,
      ask: (q) => rl.question(q),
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
