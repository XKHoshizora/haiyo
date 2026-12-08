import { createInterface } from "node:readline/promises";
import { findClaude, type Binary } from "./cli/claude.ts";
import { ClaudeProduct, REPLY_MS } from "./products/claude.ts";
import { CAPABILITIES, ConnectorClient, type ClientEvent } from "./protocol/client.ts";
import { CLOSE } from "./protocol/frames.ts";
import { KeyNotPrivate, keyStore, newKey, publicKeyOf, type KeyStore, type StoredKey } from "./protocol/key.ts";
import { claimPairing, codeOf, osOf, waitForConfirmation } from "./protocol/pairing.ts";
import { defaultRoot, prepareRoot, removeLeftovers, removeRootIfEmpty } from "./runroot.ts";
import { lazyApiKeys, type ApiKeyStore } from "./apikey.ts";
import { readHidden, takeApiKey, windowKey, type Hidden } from "./secret.ts";

/**
 * `haiyo-connect --site <origin> --pair [--key]` (wiring 2026-12-08 §3 "For the owner"): pair this computer (the page's code asked at a
 * prompt, the machine named once, the six digits shown to compare with the site's, the owner's 确认 awaited), keep the key, then stay
 * connected while the window is open. THE CODE IS NEVER AN ARGUMENT (EXT-3): a command line is kept in the shell's history and shown in the
 * process list; typed at the prompt it is in neither. Without `--pair`: connect with the key kept for that site. `--key`
 * (docs/design/2026-12-08-external-key-billing.md D1): this window also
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
  /** Where this computer remembers the owner's API key (K7: the system's own protected store, or none). */
  apiKeys: ApiKeyStore;
  platform: NodeJS.Platform;
  findClaude(): Binary | null;
  /**
   * Stays connected (each key its own connection) until the window closes or every connection ends; the program's exit code. `apiKey`: the
   * owner's Anthropic API key this window holds (null: none) — handed to the key launch alone; `keyFrom`: where it came from (`KeyFrom`) —
   * a typed one is remembered once a launch on it is accepted, and a refused one forgets only what it was (`keyKeeper`).
   */
  connect(o: { site: string; keys: StoredKey[]; binary: Binary; model: string; apiKey: string | null; keyFrom: KeyFrom }): Promise<number>;
  pollEveryMs?: number;
}

/** Where the window's key came from (secret.ts `windowKey`): the window's environment, this computer's protected store, the owner's paste. */
export type KeyFrom = "env" | "remembered" | "typed" | null;

const SAY = {
  usage: "用法：haiyo-connect --site <Haiyo 网址> --pair [--key]。请复制 Haiyo 网页上给出的那一行，原样运行。",
  /** (EXT-3) The code, typed from the page at this prompt — never on the command line. */
  askCode: "请输入 Haiyo 网页上显示的配对码（8 位字母和数字）：",
  codeAgain: "配对码是 8 位字母和数字，请对照网页再输入一次：",
  codeRefused: "这个配对码不能用（可能输错了，或已经过期、被用过）。请对照网页上的配对码再输入一次（网页上的配对码过期了，就在网页上重新获取）：",
  askKey: "请粘贴你的 Anthropic API key，然后按回车（输入时不显示）：",
  /** K7: what this computer remembered is used, where it is and how to remove it. */
  keyRemembered: (where: string) => `使用这台电脑上保存的 Anthropic API key（${where}）。要删除它，把这一行里的 --key 换成 --forget-key 运行一次。`,
  keySaved: (where: string) => `这个 API key 回复成功了，已经${where}。下次运行这一行不用再粘贴；要删除它，把这一行里的 --key 换成 --forget-key 运行一次。`,
  keyNotKept: "这台电脑上没有能加密保存 key 的地方，所以没有保存它；下次运行这一行还要再粘贴一次。",
  keyForgotten: "已删除这台电脑上为这个 Haiyo 保存的 API key。以后要用 key，运行带 --key 的那一行，再粘贴一次。",
  /** (Review B6) Nothing was saved for this Haiyo: nothing deleted. */
  keyNoneToForget: "这台电脑上没有为这个 Haiyo 保存 API key，不用删除。以后要用 key，运行带 --key 的那一行，再粘贴一次。",
  /** (EXTK-K3) The store did not delete it (a locked keychain, no permission): never 「已删除」. */
  keyNotForgotten: "没能删除这台电脑上为这个 Haiyo 保存的 API key（系统钥匙串可能锁着，或没有权限）。请解锁或处理好权限后，再运行一次这一行。",
  /** (EXTK-K3) A typed key that answered, after its site's key was deleted in another window since this one started: not saved. */
  keyForgottenElsewhere: "这个 API key 回复成功了，但你在别的窗口里删除过这台电脑上保存的 key，所以没有保存它；下次运行带 --key 的那一行还要再粘贴一次。",
  keyFromEnv: "这个窗口里已经设置了 ANTHROPIC_API_KEY，就用它回复别人（不会保存）。",
  noKey: "没有输入 key：这个窗口不用 key，别人找你的 Agent 会先变成给你的留言。要用 key，关掉这个窗口，再运行那一行。",
  cannotHide:
    "这个终端没法在输入时隐藏 key，所以没有问 key，也没有连接。请在 PowerShell（Windows）或“终端”（Mac）里运行那一行；或者先在这个窗口里设置好 ANTHROPIC_API_KEY，再运行。",
  badSite: "网址不对。请复制 Haiyo 网页上给出的那一行，原样运行。",
  badModel: `--model 后面的模型名不对（只能是字母、数字和 . _ - [ ]，最多 64 个字，例如 sonnet）。请改正后再运行；不写 --model 就用 ${DEFAULT_MODEL}。`,
  noClaude: "这台电脑上没有找到 Claude Code。请先安装 Claude Code 并登录，再运行这一行。",
  notPaired: "这台电脑还没有连接到这个 Haiyo。请在 Haiyo 上点「连接 Agent」，运行网页给出的那一行（带 --pair）。",
  askName: `给这台电脑起个名字（会显示在你的 Haiyo 上，最多 ${MACHINE_MAX} 个字）：`,
  nameAgain: `名字不能空着，也不能超过 ${MACHINE_MAX} 个字，请再输入一次。`,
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

type Args = { site?: string; model?: string; pair?: boolean; key?: boolean; forgetKey?: boolean };
const FLAGS: Record<string, "pair" | "key" | "forgetKey"> = { "--pair": "pair", "--key": "key", "--forget-key": "forgetKey" };

function parse(argv: string[]): Args | null {
  const o: Args = {};
  for (let i = 0; i < argv.length; i += 2) {
    // Flags alone, each at most once: `--pair` (this computer is paired: the code is asked at a prompt, never given here — EXT-3); `--key`
    // (this window answers others on the owner's own key; the key is never typed on a command line either); `--forget-key` (K7: what this
    // computer remembers for the site is deleted, and nothing else is done).
    const flag = FLAGS[argv[i]!];
    if (flag !== undefined) {
      if (o[flag] === true) return null;
      o[flag] = true;
      i -= 1;
      continue;
    }
    const v = argv[i + 1];
    if (v === undefined) return null;
    if (argv[i] === "--site") o.site = v;
    else if (argv[i] === "--model") o.model = v;
    else return null;
  }
  return o;
}

/** (EXT-3) The code from the prompt: asked until it is one (`prompt` the first time, then `SAY.codeAgain`). */
async function askCode(io: MainIo, prompt: string): Promise<string> {
  let code = codeOf(await io.ask(prompt));
  while (code === null) code = codeOf(await io.ask(SAY.codeAgain));
  return code;
}

/**
 * The key this window will hold (key billing D1, F8, F9): the window's own `ANTHROPIC_API_KEY` (not asked; said so only with `--key`, the
 * line of a key Agent — never to the owner of a subscription Agent whose window happens to have one), else — `--key` — the owner's paste,
 * nothing of it shown; an empty paste is none (said so). A terminal that cannot hide what is typed: said, nothing connected (exit 1).
 * Ctrl+C at the prompt: the program stops (exit 130), never connected without the key it asked for. Never printed; with `--key` the key this
 * computer remembers is used without asking (K7), and a typed one goes to the window to be remembered once a launch on it is accepted.
 */
async function apiKeyOf(io: MainIo, site: string, fromEnv: string | null, wanted: boolean): Promise<{ key: string | null; from: KeyFrom } | { exit: number }> {
  const got = await windowKey({ fromEnv, wanted, ask: () => io.askKey(SAY.askKey), source: { remembered: () => io.apiKeys.load(site) } });
  if ("stop" in got) {
    if (got.stop === "cannot_hide") return io.print(SAY.cannotHide), { exit: 1 };
    return io.print(ON_LINE.stopped), { exit: 130 };
  }
  if (got.from === "env" && wanted) io.print(SAY.keyFromEnv);
  else if (got.from === "remembered") io.print(SAY.keyRemembered(io.apiKeys.where ?? ""));
  else if (wanted && got.key === null) io.print(SAY.noKey);
  return { key: got.key, from: got.from };
}

export async function main(argv: string[], io: MainIo): Promise<number> {
  // First, before any child process is started (the keychain, icacls, the product): the window's key out of this process's environment.
  const fromEnv = io.takeKey();
  const args = parse(argv);
  if (args === null || args.site === undefined) return io.print(SAY.usage), 2;
  const site = siteOf(args.site);
  if (site === null) return io.print(SAY.badSite), 2;
  // (K7) Forgetting the remembered key is all this line does.
  if (args.forgetKey === true) {
    if (args.key === true || args.pair === true) return io.print(SAY.usage), 2;
    // (EXTK-K3, review B6) Said as it went: 「已删除」 only for a key really deleted.
    const done = io.apiKeys.forget(site);
    return done === "failed" ? (io.print(SAY.keyNotForgotten), 1) : (io.print(done === "deleted" ? SAY.keyForgotten : SAY.keyNoneToForget), 0);
  }
  // An explicit model that is not a model name is refused, never replaced: another model is another price (review #33).
  if (args.model !== undefined && !MODEL.test(args.model)) return io.print(SAY.badModel), 2;
  const model = args.model ?? DEFAULT_MODEL;
  const binary = io.findClaude();
  if (binary === null) return io.print(SAY.noClaude), 1;

  if (args.pair !== true) {
    // Every Agent paired on this computer with this site (one key per connection — review #5): all of them come back online.
    const keys = io.store.load(site);
    if (keys.length === 0) return io.print(SAY.notPaired), 1;
    const held = await apiKeyOf(io, site, fromEnv, args.key === true);
    if ("exit" in held) return held.exit;
    return io.connect({ site, keys, binary, model, apiKey: held.key, keyFrom: held.from });
  }

  // Before anything is asked or claimed: a key this computer cannot keep private is never made (review #4).
  if (!io.store.canKeepPrivately()) return io.print(SAY.notPrivate), 1;
  let code = await askCode(io, SAY.askCode);
  let machine = (await io.ask(SAY.askName)).trim();
  while (machine.length === 0 || machine.length > MACHINE_MAX) machine = (await io.ask(SAY.nameAgain)).trim();
  const privateKey = newKey();
  const claim = () => claimPairing(site, { code, publicKey: publicKeyOf(privateKey), machine, os: osOf(io.platform), products: ["claude_code"] });
  let claimed = await claim();
  // A code the site refuses — typed wrong, or expired, or used — is asked again (the site answers them alike; a mistype is the likely one).
  while (!claimed.ok && claimed.why === "not_found") {
    code = await askCode(io, SAY.codeRefused);
    claimed = await claim();
  }
  if (!claimed.ok) return io.print(claimed.why === "check_mismatch" ? SAY.mismatch : SAY.unreachable), 1;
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
  const held = await apiKeyOf(io, site, fromEnv, args.key === true);
  if ("exit" in held) return held.exit;
  return io.connect({ site, keys: [key], binary, model, apiKey: held.key, keyFrom: held.from });
}

export const ON_LINE = {
  ready: "已连接。这个窗口开着时，你的 Agent 在线；关掉窗口，Agent 就不在线了。",
  lost: "和 Haiyo 的连接断了，正在重新连接…",
  back: "已重新连接。",
  replaced: "另一个 haiyo-connect 窗口接管了这台电脑的连接，这个窗口停止。",
  revoked: "这台电脑和 Haiyo 的连接已经失效（可能在网页上断开了，或连接到了别处）。要再连接，请在 Haiyo 上重新点「连接 Agent」。",
  tooOld: "这个 haiyo-connect 版本太旧了，请换成新版本再运行。",
  /**
   * (Review B7) The message is written at once (EXT-INITWAIT), before the check reads the product's `init`: when the check then fails, the
   * message HAD been handed over — what it produced is not used, and the product is stopped at once.
   */
  selfCheck: "Claude Code 的启动检查没有通过，这次没有回复。这条消息在检查之前已经交给了 Claude Code；Claude Code 输出的内容一概没有采用，进程已经停止。请确认 Claude Code 是正常安装的版本。",
  /** A refused key (D6) this computer remembered — deleted now (EXTK-K2: only one that WAS the refused key; review B6: only when it really was). */
  keyRefused:
    "Anthropic 没有接受这个窗口里的 API key（可能填错了，或额度用完了），别人找你的 Agent 会先变成给你的留言。这台电脑上保存的 key 已删除。要换 key：在这个窗口里按 Ctrl+C 停下，再运行那一行，粘贴新的 key。",
  /** (EXTK-K2) The refused key was the window's own ANTHROPIC_API_KEY: nothing this computer remembers is touched. */
  keyRefusedEnv:
    "Anthropic 没有接受这个窗口里的 API key（可能填错了，或额度用完了），别人找你的 Agent 会先变成给你的留言。这个 key 是这个窗口里设置的 ANTHROPIC_API_KEY。要换 key：在这个窗口里按 Ctrl+C 停下，改好 ANTHROPIC_API_KEY，再运行那一行。",
  /** (EXTK-K2) A typed key not saved yet: nothing of it is on this computer. */
  keyRefusedUnsaved:
    "Anthropic 没有接受这个窗口里的 API key（可能填错了，或额度用完了），别人找你的 Agent 会先变成给你的留言。这个 key 没有保存在这台电脑上。要换 key：在这个窗口里按 Ctrl+C 停下，再运行那一行，粘贴新的 key。",
  /** (Review B6) The refused key was the one remembered, but it was no longer saved here (another window deleted it): never 「已删除」. */
  keyRefusedGone:
    "Anthropic 没有接受这个窗口里的 API key（可能填错了，或额度用完了），别人找你的 Agent 会先变成给你的留言。这台电脑上已经没有保存这个 key 了。要换 key：在这个窗口里按 Ctrl+C 停下，再运行那一行，粘贴新的 key。",
  /** (EXTK-K3) The refused, remembered key could not be deleted (a locked keychain): never 「已删除」. */
  keyRefusedKept:
    "Anthropic 没有接受这个窗口里的 API key（可能填错了，或额度用完了），别人找你的 Agent 会先变成给你的留言。这台电脑上保存的这个 key 没能删除（系统钥匙串可能锁着）。要换 key：在这个窗口里按 Ctrl+C 停下，把那一行里的 --key 换成 --forget-key 运行一次，再运行带 --key 的那一行，粘贴新的 key。",
  stopped: "已停止，你的 Agent 现在不在线。",
  killFailed:
    "有一次回复用到的 Claude Code 进程没能确认全部结束。请打开任务管理器（Mac 上是活动监视器），结束名为 claude 的进程；之后 Agent 照常工作。",
  /**
   * (Security S4-3) The folder runs are made in could not be made this account's alone — another account of this computer made it first,
   * or left an entry of its own on it: nothing is run there, and nothing is connected.
   */
  rootUnsafe: (root: string) =>
    `回复要在这台电脑的文件夹 ${root} 里运行，但这个文件夹不是只有你的账户能用（可能是这台电脑上的其他账户先建了它），为了安全这次没有连接。请删除这个文件夹（删不掉就用管理员身份删除），再运行这一行。`,
  /** The same found while the window runs (a run refused `run_root`): said once. */
  rootLost: (root: string) =>
    `回复要在这台电脑的文件夹 ${root} 里运行，但这个文件夹现在不是只有你的账户能用，为了安全没有在里面回复。请在这个窗口里按 Ctrl+C 停下，删除这个文件夹（删不掉就用管理员身份删除），再运行那一行。`,
  /** The same folder inside a git work tree (never so for the default one): nothing is run there. */
  rootInGit: (root: string) => `回复要在文件夹 ${root} 里运行，但它在一个 git 仓库里面，为了安全这次没有连接。请在 git 仓库以外的地方运行这一行。`,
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
 * What the window does with its key as its runs end (K7): a key the owner typed is remembered after the FIRST launch on it the product
 * accepted (an answer whose launch was on the key) — never one that was not, and never once its site's key was deleted (`--forget-key`)
 * since this window started (EXTK-K3) — said with where it is kept, or why not; a REFUSED key forgets only what it was (EXTK-K2): the one
 * this computer remembered (used from it, or saved by this window), never another — the window's own `ANTHROPIC_API_KEY`, or a typed one
 * not saved yet, leaves what is remembered alone — each said as it went; and when this computer's last connection to the site is revoked,
 * the remembered key goes too — a computer no longer connected keeps nothing.
 */
export function keyKeeper(o: { site: string; apiKeys: ApiKeyStore; key: string | null; from: KeyFrom; print: (l: string) => void; now?: () => number }) {
  const startedAt = (o.now ?? Date.now)();
  let pending = o.from === "typed" ? o.key : null;
  /** Whether what this computer remembers for the site is this window's key: used from there, or saved here. */
  let rememberedIsMine = o.from === "remembered";
  return {
    onEvent(e: ClientEvent): void {
      if (e.type === "answered" && e.seen === "key" && pending !== null) {
        const key = pending;
        pending = null;
        if (o.apiKeys.forgotSince(o.site, startedAt)) return o.print(SAY.keyForgottenElsewhere);
        const saved = o.apiKeys.where !== null && o.apiKeys.save(o.site, key);
        rememberedIsMine ||= saved;
        o.print(saved ? SAY.keySaved(o.apiKeys.where!) : SAY.keyNotKept);
      } else if (e.type === "run_failed" && e.code === "key_refused") {
        pending = null;
        if (!rememberedIsMine) return o.print(o.from === "env" ? ON_LINE.keyRefusedEnv : ON_LINE.keyRefusedUnsaved);
        const done = o.apiKeys.forget(o.site);
        rememberedIsMine = done === "failed";
        o.print(done === "failed" ? ON_LINE.keyRefusedKept : done === "deleted" ? ON_LINE.keyRefused : ON_LINE.keyRefusedGone);
      }
    },
    lastConnectionGone(): void {
      pending = null;
      o.apiKeys.forget(o.site);
    },
  };
}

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

export function connectForReal(
  print: (l: string) => void,
  store?: Pick<KeyStore, "forget" | "load">,
  root: string = defaultRoot(),
  apiKeys: ApiKeyStore = lazyApiKeys(),
): MainIo["connect"] {
  return ({ site, keys, binary, model, apiKey, keyFrom }) =>
    new Promise<number>((resolve) => {
      const u = new URL(site);
      const url = `${u.protocol === "https:" ? "wss:" : "ws:"}//${u.host}/api/connector/ws`;
      // (Security S4-3) The run root this account's alone, outside any git work tree — or nothing is connected, said with what to do. Then
      // (R8, F7) an earlier window's leftovers, only under it.
      const rootNow = prepareRoot(root);
      if (rootNow !== null) {
        print(rootNow === "git" ? ON_LINE.rootInGit(root) : ON_LINE.rootUnsafe(root));
        return resolve(1);
      }
      removeLeftovers(root, LEFTOVER_AFTER_MS);
      const product = new ClaudeProduct({ binary, root, site, model, apiKey });
      const keeper = keyKeeper({ site, apiKeys, key: apiKey, from: keyFrom, print });
      const end = (code: number): void => {
        removeRootIfEmpty(root);
        resolve(code);
      };
      let everReady = false;
      let rootSaid = false;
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
            keeper.onEvent(e);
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
            } else if (e.type === "run_failed" && e.code === "run_root" && !rootSaid) {
              rootSaid = true;
              print(ON_LINE.rootLost(root));
            } else if (e.type === "kill_failed") {
              print(ON_LINE.killFailed);
            } else if (e.type === "stopped") {
              live -= 1;
              // The site no longer knows this key (its Agent deleted, disconnected or paired again): nothing of it is kept here. A
              // connection another window took over (`replaced`) keeps its key — that window is using it.
              if (e.code === CLOSE.unauthenticated) {
                try {
                  store?.forget(site, key.connectionId);
                  // (K7) This computer's last connection to the site gone: the remembered API key goes too.
                  if (store !== undefined && store.load(site).length === 0) keeper.lastConnectionGone();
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
  const apiKeys = lazyApiKeys();
  try {
    return await main(argv, {
      print,
      ask: (q) => rl.question(q),
      takeKey: () => fromEnv,
      apiKeys,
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
        return connectForReal(print, store, defaultRoot(), apiKeys)(o);
      },
    });
  } finally {
    rl.close();
  }
}
