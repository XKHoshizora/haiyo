import { createInterface } from "node:readline/promises";
import { findClaude, type Binary } from "./cli/claude.ts";
import { ClaudeProduct } from "./products/claude.ts";
import { ConnectorClient, type ClientEvent } from "./protocol/client.ts";
import { CLOSE } from "./protocol/frames.ts";
import { keyStore, newKey, publicKeyOf, type KeyStore, type StoredKey } from "./protocol/key.ts";
import { claimPairing, osOf, PAIRING_CODE, waitForConfirmation } from "./protocol/pairing.ts";
import { defaultRoot } from "./runroot.ts";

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
  /** Stays connected until the window closes or the connection ends; the program's exit code. */
  connect(o: { site: string; key: StoredKey; binary: Binary; model: string }): Promise<number>;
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
    const key = io.store.load(site);
    if (key === null) return io.print(SAY.notPaired), 1;
    return io.connect({ site, key, binary, model });
  }

  const code = args.code;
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
  io.store.save(key);
  io.print(SAY.confirmed);
  return io.connect({ site, key, binary, model });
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
};

/** Stays connected (the real program): the client with Claude Code, plain sentences on what happens; Ctrl+C stops it. */
export function connectForReal(print: (l: string) => void): MainIo["connect"] {
  return ({ site, key, binary, model }) =>
    new Promise<number>((resolve) => {
      const u = new URL(site);
      const url = `${u.protocol === "https:" ? "wss:" : "ws:"}//${u.host}/api/connector/ws`;
      let wasReady = false;
      let away = false;
      const product = new ClaudeProduct({ binary, root: defaultRoot(), site, model });
      const client = new ConnectorClient({
        url,
        key,
        product,
        version: VERSION,
        onEvent: (e: ClientEvent) => {
          if (e.type === "ready") {
            print(wasReady ? ON_LINE.back : ON_LINE.ready);
            wasReady = true;
            away = false;
          } else if (e.type === "socket_closed" && wasReady && !away) {
            away = true;
            if (e.code !== CLOSE.replaced && e.code !== CLOSE.unauthenticated && e.code !== CLOSE.upgradeRequired) print(ON_LINE.lost);
          } else if (e.type === "run_failed" && e.code === "self_check_failed") {
            print(ON_LINE.selfCheck);
          } else if (e.type === "stopped") {
            print(e.code === CLOSE.replaced ? ON_LINE.replaced : e.code === CLOSE.upgradeRequired ? ON_LINE.tooOld : ON_LINE.revoked);
            resolve(1);
          }
        },
      });
      const stop = (): void => {
        client.stop();
        print(ON_LINE.stopped);
        resolve(0);
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      void client.start();
    });
}

/** The program as `bin/haiyo-connect.mjs` runs it. */
export async function run(argv: string[]): Promise<number> {
  const print = (l: string): void => void process.stdout.write(`${l}\n`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await main(argv, {
      print,
      ask: (q) => rl.question(q),
      store: keyStore(),
      platform: process.platform,
      findClaude: () => findClaude(),
      connect: (o) => {
        rl.close();
        return connectForReal(print)(o);
      },
    });
  } finally {
    rl.close();
  }
}
