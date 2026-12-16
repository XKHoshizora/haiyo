import { createInterface } from "node:readline/promises";
import { KEY_VARS_SCRUBBED, PRODUCTS, VENDORS, VENDOR_BEFORE_VENDORS, vendorsOf } from "./products/index.ts";
import { PRODUCT_BEFORE_PRODUCTS } from "./products/ids.ts";
import { REPLY_MS, type Binary, type BuiltProduct, type LoginEnd, type ProductRecord, type RunEnd, type Vendor } from "./products/product.ts";
import { CAPABILITIES, ConnectorClient, UNDERSTANDS_PRODUCTS, type ClientEvent } from "./protocol/client.ts";
import { CLOSE } from "./protocol/frames.ts";
import { KeyNotPrivate, keyStore, newKey, publicKeyOf, type KeyStore, type StoredKey } from "./protocol/key.ts";
import { claimPairing, codeOf, osOf, waitForConfirmation } from "./protocol/pairing.ts";
import type { OpenSocket } from "./protocol/ws.ts";
import { defaultRoot, prepareRoot, removeLeftovers, removeRootIfEmpty } from "./runroot.ts";
import { SELF } from "./self.ts";
import { lazyApiKeys, type ApiKeyStore } from "./apikey.ts";
import { readHidden, takeApiKey, takeApiKeys, windowKey, type Hidden } from "./secret.ts";
import { proxyHosts } from "./proxy.ts";

/**
 * `haiyo-connect --site <origin> --pair [--key]` (wiring 2026-12-08 §3 "For the owner"): pair this computer (the page's code asked at a
 * prompt, the machine named once, the six digits shown to compare with the site's, the owner's 确认 awaited), keep the key, then stay
 * connected while the window is open. THE CODE IS NEVER AN ARGUMENT (EXT-3): a command line is kept in the shell's history and shown in the
 * process list; typed at the prompt it is in neither. Without `--pair`: connect with the keys kept for that site. `--key`
 * (docs/design/2026-12-08-external-key-billing.md D1): this window also holds the owner's API key of each vendor its products are paid by —
 * taken from the vendor's variable when the window has it, else asked for, nothing of it shown — so others' messages to a key Agent are
 * answered on it. `haiyo-connect --login <product>` (review BLOCK 7): that product's own login (`ProductRecord.login`) — the line a window
 * shows when the product's home has none — and nothing else. Everything it prints is a plain sentence with the next step — never the code,
 * a key, a token, the machine's name, or anything of a run.
 *
 * ONE CONNECTOR, SEVERAL PRODUCTS (docs/design/2026-12-10-connector-several-products.md): every product is a record of products/index.ts
 * (`PRODUCTS`) — this file reads the list and names none. Pairing claims the products found here; the site binds the connection to the one
 * the owner picked, and this computer keeps it with the pairing; each window serves its pairings, ONE instance of each of their products
 * (§4), each built with its own vendor's key alone (§5). A product not on this computer: its connections' runs end `product_missing`, the
 * others keep working.
 */
export const VERSION = "1.4.0";
/** contracts.ts `pairClaim.machine`: 1–60 characters (the site's own limit). */
const MACHINE_MAX = 60;

/** A product this window serves: its record, its binary here (null: not installed — its runs end `product_missing`), its model (null: the product's own). */
export interface Served {
  record: ProductRecord;
  binary: Binary | null;
  model: string | null;
}
/** A vendor's key this window holds, and where it came from (`KeyFrom`). */
export interface HeldKey {
  key: string;
  from: Exclude<KeyFrom, null>;
}
/** What a window connects (`MainIo.connect`): the site, its pairings (each key its own connection), the products they are of, the keys held by vendor id. */
export interface WindowPlan {
  site: string;
  keys: StoredKey[];
  served: readonly Served[];
  held: Readonly<Record<string, HeldKey>>;
}

export interface MainIo {
  print(line: string): void;
  ask(question: string): Promise<string>;
  /**
   * Every supported vendor's key the window's environment held, by vendor id — TAKEN OUT of this process's environment (secret.ts
   * `takeApiKeys`) before anything else: no child inherits one.
   */
  takeKeys(): Readonly<Record<string, string>>;
  /** The owner's paste at `prompt`, nothing of it shown (secret.ts `readHidden`): typed, a terminal that cannot hide it, or Ctrl+C. */
  askKey(prompt: string): Promise<Hidden>;
  store: KeyStore;
  /** Where this computer remembers the owner's API keys (K7: the system's own protected store, or none). */
  apiKeys: ApiKeyStore;
  platform: NodeJS.Platform;
  /** The products this connector knows (absent: `PRODUCTS`). */
  products?: readonly ProductRecord[];
  /** Product `p`'s binary on this computer (null: not installed). */
  find(p: ProductRecord): Binary | null;
  /**
   * Stays connected (each key its own connection) until the window closes or every connection ends; the program's exit code. Each vendor's
   * key held (`held`) is handed to its own products' key launches alone; where it came from (`KeyFrom`) — a typed one is remembered once a
   * launch on it is accepted, and a refused one forgets only what it was (`keyKeeper`).
   */
  connect(o: WindowPlan): Promise<number>;
  /** (`--login`) Runs `record`'s own login (`ProductRecord.login`) with `binary` under `root`, the terminal handed to it; absent: as is. */
  login?(record: ProductRecord, binary: Binary, root: string): Promise<LoginEnd>;
  /** The run root (absent: runroot.ts `defaultRoot`). */
  root?: string;
  pollEveryMs?: number;
}

/** Where a window's key came from (secret.ts `windowKey`): the window's environment, this computer's protected store, the owner's paste. */
export type KeyFrom = "env" | "remembered" | "typed" | null;

const SAY = {
  usage: "用法：haiyo-connect --site <Haiyo 网址> --pair [--key]。请复制 Haiyo 网页上给出的那一行，原样运行。",
  /** (EXT-3) The code, typed from the page at this prompt — never on the command line. */
  askCode: "请输入 Haiyo 网页上显示的配对码（8 位字母和数字）：",
  codeAgain: "配对码是 8 位字母和数字，请对照网页再输入一次：",
  codeRefused: "这个配对码不能用（可能输错了，或已经过期、被用过）。请对照网页上的配对码再输入一次（网页上的配对码过期了，就在网页上重新获取）：",
  askKey: (v: Vendor) => `请粘贴你的 ${v.name} API key，然后按回车（输入时不显示）：`,
  /** K7: what this computer remembered is used, where it is and how to remove it. */
  keyRemembered: (where: string, v: Vendor) => `使用这台电脑上保存的 ${v.name} API key（${where}）。要删除它，把这一行里的 --key 换成 --forget-key 运行一次。`,
  keySaved: (where: string) => `这个 API key 回复成功了，已经${where}。下次运行这一行不用再粘贴；要删除它，把这一行里的 --key 换成 --forget-key 运行一次。`,
  keyNotKept: "这台电脑上没有能加密保存 key 的地方，所以没有保存它；下次运行这一行还要再粘贴一次。",
  keyForgotten: "已删除这台电脑上为这个 Haiyo 保存的 API key。以后要用 key，运行带 --key 的那一行，再粘贴一次。",
  /** (Review B6) Nothing was saved for this Haiyo: nothing deleted. */
  keyNoneToForget: "这台电脑上没有为这个 Haiyo 保存 API key，不用删除。以后要用 key，运行带 --key 的那一行，再粘贴一次。",
  /** (EXTK-K3) The store did not delete it (a locked keychain, no permission): never 「已删除」. */
  keyNotForgotten: "没能删除这台电脑上为这个 Haiyo 保存的 API key（系统钥匙串可能锁着，或没有权限）。请解锁或处理好权限后，再运行一次这一行。",
  /** (EXTK-K3) A typed key that answered, after its site's key was deleted in another window since this one started: not saved. */
  keyForgottenElsewhere: "这个 API key 回复成功了，但你在别的窗口里删除过这台电脑上保存的 key，所以没有保存它；下次运行带 --key 的那一行还要再粘贴一次。",
  keyFromEnv: (v: Vendor) => `这个窗口里已经设置了 ${v.envVar}，就用它回复别人（不会保存）。`,
  noKey: "没有输入 key：这个窗口不用 key，别人找你的 Agent 会先变成给你的留言。要用 key，关掉这个窗口，再运行那一行。",
  cannotHide: (v: Vendor) =>
    `这个终端没法在输入时隐藏 key，所以没有问 key，也没有连接。请在 PowerShell（Windows）或“终端”（Mac）里运行那一行；或者先在这个窗口里设置好 ${v.envVar}，再运行。`,
  badSite: "网址不对。请复制 Haiyo 网页上给出的那一行，原样运行。",
  /** An explicit `--model` the product's record refuses (never silently another, paid, model — review #33). */
  badModel: (p: ProductRecord) => `--model 后面的模型名不对（${p.model.rule}）。请改正后再运行；不写 --model 就用 ${p.model.safe ?? `${p.name} 自己的默认模型`}。`,
  /** The same, before it is known which product the window will serve: no product here takes that name. */
  badModelAny: (products: readonly ProductRecord[]) =>
    products.length === 1 ? SAY.badModel(products[0]!) : "--model 后面的模型名不是这台电脑上任何一个 AI 产品的模型名。请改正后再运行；不写 --model 就用每个产品自己的默认模型。",
  /** (§8) `--model` names one product's model: a window serving pairings of several products cannot take it. */
  modelMixed: (names: readonly string[]) =>
    `这个窗口要连接的 Agent 用的不是同一个 AI 产品（${names.join("、")}），--model 只能用在只有一种产品的时候。请去掉 --model 再运行，每个产品会用它自己的默认模型。`,
  /** No product this connector knows is on this computer: nothing is paired or connected. */
  noProduct: (names: readonly string[]) =>
    names.length === 1
      ? `这台电脑上没有找到 ${names[0]}。请先安装 ${names[0]} 并登录，再运行这一行。`
      : `这台电脑上没有找到 ${names.join("、")} 中的任何一个。请先安装其中一个并登录，再运行这一行。`,
  /** (§2) A pairing kept here names a product this version does not know: that connection is not made, nothing of it read or run. */
  unknownProduct: "这台电脑上有一个 Agent 的连接用的 AI 产品，这个版本的 haiyo-connect 不认识，所以没有连接它。请在 Haiyo 上重新下载 haiyo-connect，换掉原来的文件，再运行这一行。",
  /** (§2) The site bound the connection to a product this computer did not say it has: nothing kept. */
  pairedOther: "Haiyo 上选的 AI 产品不是这台电脑上找到的，为了安全这次没有连接。请在 Haiyo 上重新点「连接 Agent」，选这台电脑上装好的产品。",
  notPaired: "这台电脑还没有连接到这个 Haiyo。请在 Haiyo 上点「连接 Agent」，运行网页给出的那一行（带 --pair）。",
  /** (`--login`, review BLOCK 7) How the product's own login ended, in one line. */
  loggedIn: (p: string) => `${p} 已经在 haiyo-connect 给它准备的文件夹里登录好了，用 ${p} 的 Agent 现在可以回复（开着的 haiyo-connect 窗口不用重开）。`,
  notLoggedIn: (p: string) => `${p} 还没有在 haiyo-connect 给它准备的文件夹里登录好。请再运行一次这一行，在打开的网页里完成登录。`,
  loginHomeRefused: (p: string, folder: string) =>
    `haiyo-connect 给 ${p} 准备的文件夹 ${folder} 里有不该有的东西（指向别处的链接，或 config.toml、hooks.json、rules、AGENTS.md），为了安全没有登录。请删除这个文件夹（它若是一个链接，只删除链接本身），再运行这一行。`,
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

type Args = { site?: string; model?: string; login?: string; pair?: boolean; key?: boolean; forgetKey?: boolean };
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
    else if (argv[i] === "--login") o.login = v;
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

/** The record of product `id` among `products`, or null (a product this connector does not know). */
const recordOf = (products: readonly ProductRecord[], id: string | undefined): ProductRecord | null => products.find((p) => p.id === (id ?? PRODUCT_BEFORE_PRODUCTS)) ?? null;

/**
 * (§8) The model the window launches with: `--model` when the pairings it serves are of ONE product (several Agents of it included) and
 * that product's record takes the name — refused before anything connects otherwise, with the reason; without the flag, undefined (each
 * product its own safe default).
 */
function modelFor(records: readonly ProductRecord[], model: string | undefined): { model: string | undefined } | { refused: string } {
  if (model === undefined) return { model };
  if (records.length > 1) return { refused: SAY.modelMixed(records.map((r) => r.name)) };
  if (records.length === 1 && !records[0]!.model.check(model)) return { refused: SAY.badModel(records[0]!) };
  return { model };
}

/**
 * The key this window will hold for `vendor` (key billing D1, F8, F9): the window's own variable of that vendor (not asked; said so only with
 * `--key`, the line of a key Agent — never to the owner of a subscription Agent whose window happens to have one), else — `--key` — the
 * owner's paste, nothing of it shown; an empty paste is none (said so). A terminal that cannot hide what is typed: said, nothing connected
 * (exit 1). Ctrl+C at the prompt: the program stops (exit 130), never connected without the key it asked for. Never printed; with `--key`
 * the key this computer remembers for the vendor is used without asking (K7), and a typed one goes to the window to be remembered once a
 * launch on it is accepted.
 */
async function apiKeyOf(io: MainIo, site: string, fromEnv: string | null, wanted: boolean, vendor: Vendor): Promise<{ key: string | null; from: KeyFrom } | { exit: number }> {
  const got = await windowKey({ fromEnv, wanted, ask: () => io.askKey(SAY.askKey(vendor)), source: { remembered: () => io.apiKeys.load(site, vendor.id) } });
  if ("stop" in got) {
    if (got.stop === "cannot_hide") return io.print(SAY.cannotHide(vendor)), { exit: 1 };
    return io.print(ON_LINE.stopped), { exit: 130 };
  }
  if (got.from === "env" && wanted) io.print(SAY.keyFromEnv(vendor));
  else if (got.from === "remembered") io.print(SAY.keyRemembered(io.apiKeys.where ?? "", vendor));
  else if (wanted && got.key === null) io.print(SAY.noKey);
  return { key: got.key, from: got.from };
}

/** (§5) The keys this window holds: one per vendor of `records` — the products it serves that are on this computer — each asked (or found) as `apiKeyOf` says. */
async function keysOf(io: MainIo, site: string, fromEnv: Readonly<Record<string, string>>, wanted: boolean, records: readonly ProductRecord[]): Promise<{ held: Record<string, HeldKey> } | { exit: number }> {
  const held: Record<string, HeldKey> = {};
  for (const vendor of vendorsOf(records)) {
    const got = await apiKeyOf(io, site, fromEnv[vendor.id] ?? null, wanted, vendor);
    if ("exit" in got) return got;
    if (got.key !== null && got.from !== null) held[vendor.id] = { key: got.key, from: got.from };
  }
  return { held };
}

/**
 * (Review BLOCK 7) `--login <product>`, alone: that product's own login in its home under the run root — run by this connector, never a
 * shell line the owner pastes (`ProductRecord.login`) — then said in one line. Not a product with a login of its own, or any other flag
 * beside it: the usage. The run root not this account's alone, or in a git work tree: said, nothing run (as a window says it).
 */
async function loginOf(io: MainIo, products: readonly ProductRecord[], args: Args): Promise<number> {
  const record = products.find((p) => p.id === args.login && p.login !== undefined) ?? null;
  if (record === null || args.site !== undefined || args.model !== undefined || args.pair === true || args.key === true || args.forgetKey === true) return io.print(SAY.usage), 2;
  const binary = io.find(record);
  if (binary === null) return io.print(SAY.noProduct([record.name])), 1;
  const root = io.root ?? defaultRoot();
  const unsafe = prepareRoot(root);
  if (unsafe !== null) return io.print(unsafe === "git" ? ON_LINE.rootInGit(root) : ON_LINE.rootUnsafe(root)), 1;
  const done = await (io.login ?? ((r: ProductRecord, b: Binary, at: string) => r.login!({ binary: b, root: at })))(record, binary, root);
  if (done.end === "missing") return io.print(SAY.noProduct([record.name])), 1;
  if (done.end === "home_refused") return io.print(SAY.loginHomeRefused(record.name, done.folder)), 1;
  return io.print(done.end === "logged_in" ? SAY.loggedIn(record.name) : SAY.notLoggedIn(record.name)), done.end === "logged_in" ? 0 : 1;
}

/**
 * A line that runs this connector with `args` (review BLOCK 7: a product's login is one of these, never a shell line of its own): `node`
 * and the bin's absolute path, as the page's own lines start it — the path quoted only when it holds a character a shell would read
 * (single quotes: PowerShell's on Windows, the window's own shell; a POSIX shell's elsewhere).
 */
export function connectorLine(args: readonly string[], platform: NodeJS.Platform = process.platform, bin: string = SELF): string {
  const path = /^[A-Za-z0-9_.\\/:-]+$/.test(bin) ? bin : platform === "win32" ? `'${bin.replaceAll("'", "''")}'` : `'${bin.replaceAll("'", "'\\''")}'`;
  return ["node", path, ...args].join(" ");
}

export async function main(argv: string[], io: MainIo): Promise<number> {
  // First, before any child process is started (the keychain, icacls, a product): every vendor's key out of this process's environment.
  const fromEnv = io.takeKeys();
  const products = io.products ?? PRODUCTS;
  const args = parse(argv);
  if (args !== null && args.login !== undefined) return loginOf(io, products, args);
  if (args === null || args.site === undefined) return io.print(SAY.usage), 2;
  const site = siteOf(args.site);
  if (site === null) return io.print(SAY.badSite), 2;
  // (K7) Forgetting the remembered keys — every vendor's this connector knows (§5) — is all this line does.
  if (args.forgetKey === true) {
    if (args.key === true || args.pair === true) return io.print(SAY.usage), 2;
    // (EXTK-K3, review B6) Said as it went: 「已删除」 only for a key really deleted; any delete the store could not do is said.
    const done = vendorsOf(products).map((v) => io.apiKeys.forget(site, v.id));
    if (done.includes("failed")) return io.print(SAY.keyNotForgotten), 1;
    return io.print(done.includes("deleted") ? SAY.keyForgotten : SAY.keyNoneToForget), 0;
  }
  // Each product's binary, looked for once: the program starts when at least one product it knows is on this computer.
  const found = new Map(products.map((p) => [p.id, io.find(p)] as const));
  const installed = products.filter((p) => found.get(p.id) !== null);
  if (installed.length === 0) return io.print(SAY.noProduct(products.map((p) => p.name))), 1;
  // An explicit model that no product here takes is refused, never replaced: another model is another price (review #33).
  if (args.model !== undefined && !installed.some((p) => p.model.check(args.model!))) return io.print(SAY.badModelAny(installed)), 2;
  const servedOf = (records: readonly ProductRecord[], model: string | undefined): Served[] =>
    records.map((record) => ({ record, binary: found.get(record.id) ?? null, model: model ?? record.model.safe }));

  if (args.pair !== true) {
    // Every Agent paired on this computer with this site (one key per connection — review #5): all of them come back online — but one of
    // a product this version does not know (§2: nothing of it read or run).
    const kept = io.store.load(site);
    if (kept.length === 0) return io.print(SAY.notPaired), 1;
    const keys = kept.filter((k) => recordOf(products, k.product) !== null);
    if (keys.length < kept.length) io.print(SAY.unknownProduct);
    if (keys.length === 0) return 1;
    const records = [...new Set(keys.map((k) => recordOf(products, k.product)!))];
    // (Review BLOCK 5) A product not on this computer is served — its runs end `product_missing` — but nothing is asked or checked for it:
    // no key of its vendor read or asked for, no `--model` held against it. Its pairing never stops the window, nor prompts.
    const here = records.filter((r) => found.get(r.id) !== null);
    const model = modelFor(here, args.model);
    if ("refused" in model) return io.print(model.refused), 2;
    const held = await keysOf(io, site, fromEnv, args.key === true, here);
    if ("exit" in held) return held.exit;
    return io.connect({ site, keys, served: servedOf(records, model.model), held: held.held });
  }

  // Before anything is asked or claimed: a key this computer cannot keep private is never made (review #4).
  if (!io.store.canKeepPrivately()) return io.print(SAY.notPrivate), 1;
  let code = await askCode(io, SAY.askCode);
  let machine = (await io.ask(SAY.askName)).trim();
  while (machine.length === 0 || machine.length > MACHINE_MAX) machine = (await io.ask(SAY.nameAgain)).trim();
  const privateKey = newKey();
  // (§2) The products found here: the owner's choice on the card is checked against them, and the site binds the connection to it.
  const claim = () => claimPairing(site, { code, publicKey: publicKeyOf(privateKey), machine, os: osOf(io.platform), products: installed.map((p) => p.id) });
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
  // (§2) The product the site bound the connection to — one this computer said it has (a site from before products names none: the one
  // product there was) — kept with the pairing; anything else is kept nowhere.
  const record = installed.find((p) => p.id === (state.product ?? PRODUCT_BEFORE_PRODUCTS)) ?? null;
  if (record === null) return io.print(SAY.pairedOther), 1;
  const key: StoredKey = { site, connectionId: state.connectionId, generation: state.generation, privateKey, product: record.id };
  try {
    io.store.save(key);
  } catch (e) {
    if (!(e instanceof KeyNotPrivate)) throw e;
    return io.print(SAY.notKept), 1;
  }
  io.print(SAY.confirmed);
  // (§8) Paired and kept; a `--model` its product refuses is said, and this window does not connect (the line without it does).
  const model = modelFor([record], args.model);
  if ("refused" in model) return io.print(model.refused), 2;
  // Only the key just paired: an Agent paired earlier may be online in another window (connecting it here would take it over).
  const held = await keysOf(io, site, fromEnv, args.key === true, [record]);
  if ("exit" in held) return held.exit;
  return io.connect({ site, keys: [key], served: servedOf([record], model.model), held: held.held });
}

export const ON_LINE = {
  ready: "已连接。这个窗口开着时，你的 Agent 在线；关掉窗口，Agent 就不在线了。",
  lost: "和 Haiyo 的连接断了，正在重新连接…",
  /** The window started and the site did not answer (no network, or the site away): said once, tried again until it does. */
  unreached: "还没有连上 Haiyo，会一直再试。请检查这台电脑的网络；连上以后这里会说。",
  back: "已重新连接。",
  replaced: "另一个 haiyo-connect 窗口接管了这台电脑的连接，这个窗口停止。",
  revoked: "这台电脑和 Haiyo 的连接已经失效（可能在网页上断开了，或连接到了别处）。要再连接，请在 Haiyo 上重新点「连接 Agent」。",
  /** The site refused this build as too old (4426): said plainly, with where the way to update is (the 连接 card knows how it is had). */
  tooOld: "这个连接程序太旧了，Haiyo 不再接受它。请更新连接程序：在 Haiyo 上打开你的 Agent，「连接」里写着怎么获取最新的，然后再运行这一行。",
  /**
   * (Review B7, BLOCK 1) What is true of the message when the check fails: found before anything of the run was given (`given` false: the
   * probe a product makes first — the run said to have cost nothing), the product never had it; found at a launch of a proven combination
   * (`given`), the message HAD been handed over — what it produced is not used, and the product is stopped at once.
   */
  selfCheck: (product: string, given: boolean) =>
    given
      ? `${product} 的启动检查没有通过，这次没有回复。这条消息在检查之前已经交给了 ${product}；${product} 输出的内容一概没有采用，进程已经停止。请确认 ${product} 是正常安装的版本。`
      : `${product} 的启动检查没有通过，这次没有回复。这条消息没有交给 ${product}。请确认 ${product} 是正常安装的版本。`,
  /** A refused key (D6) this computer remembered — deleted now (EXTK-K2: only one that WAS the refused key; review B6: only when it really was). */
  keyRefused: (v: Vendor) =>
    `${v.name} 没有接受这个窗口里的 API key（可能填错了，或额度用完了），别人找你的 Agent 会先变成给你的留言。这台电脑上保存的 key 已删除。要换 key：在这个窗口里按 Ctrl+C 停下，再运行那一行，粘贴新的 key。`,
  /** (EXTK-K2) The refused key was the window's own variable: nothing this computer remembers is touched. */
  keyRefusedEnv: (v: Vendor) =>
    `${v.name} 没有接受这个窗口里的 API key（可能填错了，或额度用完了），别人找你的 Agent 会先变成给你的留言。这个 key 是这个窗口里设置的 ${v.envVar}。要换 key：在这个窗口里按 Ctrl+C 停下，改好 ${v.envVar}，再运行那一行。`,
  /** (EXTK-K2) A typed key not saved yet: nothing of it is on this computer. */
  keyRefusedUnsaved: (v: Vendor) =>
    `${v.name} 没有接受这个窗口里的 API key（可能填错了，或额度用完了），别人找你的 Agent 会先变成给你的留言。这个 key 没有保存在这台电脑上。要换 key：在这个窗口里按 Ctrl+C 停下，再运行那一行，粘贴新的 key。`,
  /** (Review B6) The refused key was the one remembered, but it was no longer saved here (another window deleted it): never 「已删除」. */
  keyRefusedGone: (v: Vendor) =>
    `${v.name} 没有接受这个窗口里的 API key（可能填错了，或额度用完了），别人找你的 Agent 会先变成给你的留言。这台电脑上已经没有保存这个 key 了。要换 key：在这个窗口里按 Ctrl+C 停下，再运行那一行，粘贴新的 key。`,
  /** (EXTK-K3) The refused, remembered key could not be deleted (a locked keychain): never 「已删除」. */
  keyRefusedKept: (v: Vendor) =>
    `${v.name} 没有接受这个窗口里的 API key（可能填错了，或额度用完了），别人找你的 Agent 会先变成给你的留言。这台电脑上保存的这个 key 没能删除（系统钥匙串可能锁着）。要换 key：在这个窗口里按 Ctrl+C 停下，把那一行里的 --key 换成 --forget-key 运行一次，再运行带 --key 的那一行，粘贴新的 key。`,
  stopped: "已停止，你的 Agent 现在不在线。",
  /**
   * (2026-12-16, the ruling on keeping the proxy) The products go out through the proxy this window names: said once, at the start, by its
   * host and port alone (proxy.ts `proxyHosts`) — never a user name or password its address may carry.
   */
  proxy: (products: string, hosts: readonly string[]) =>
    `${products} 会通过这个窗口设置的代理${hosts.length > 0 ? ` ${hosts.join("、")} ` : ""}连接自己的服务。`,
  /** A run found the product not logged in (or its login expired): `line` — this connector's own login line — for one with a login of its own. */
  notLoggedIn: (product: string, process: string, line: string | null) =>
    line === null
      ? `${product} 还没有登录，或者登录过期了，所以这次没有回复。请另开一个终端窗口，运行 ${process}，登录一次；登录好以后这个窗口不用重开。`
      : `${product} 在 haiyo-connect 给它准备的文件夹里还没有登录，或者登录过期了，所以这次没有回复。请另开一个终端窗口，运行下面这一行，登录一次；登录好以后这个窗口不用重开：\n${line}`,
  /** The owner's own plan is used up for now: nothing to fix here. */
  limitReached: (product: string) => `你的 ${product} 到了用量上限，所以这次没有回复。额度恢复以后会照常回复，这个窗口不用重开。`,
  /**
   * (Review BLOCK 4) A product that runs one run at a time keeps that slot after this: its Agents reply again only once the window is
   * started again — so the next step says so, for every product alike.
   */
  killFailed: (product: string, process: string) =>
    `有一次回复用到的 ${product} 进程没能确认全部结束。请打开任务管理器（Mac 上是活动监视器），结束名为 ${process} 的进程，然后在这个窗口里按 Ctrl+C 停下，再运行那一行。`,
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
  /** (§2) A product this window serves is not on this computer: its Agents' replies end so; the others work. Said once, at the start. */
  productMissing: (product: string) =>
    `这台电脑上没有找到 ${product}，用 ${product} 的 Agent 现在不能回复（其他 Agent 照常）。装好 ${product} 后，在这个窗口里按 Ctrl+C 停下，再运行这一行。`,
  /**
   * A product whose launches read a login of their own (products/product.ts `needsLogin`) finds none there: its Agents cannot reply until
   * the owner runs the line once — this connector's `--login` (`connectorLine`); each run reads the login again, so this window goes on as
   * it is. Said once, at the start.
   */
  loginNeeded: (product: string, command: string) =>
    `${product} 在 haiyo-connect 给它准备的文件夹里还没有登录（不用你平时的登录），用 ${product} 的 Agent 现在不能回复（其他 Agent 照常）。请另开一个终端窗口，运行下面这一行，在打开的网页里登录一次；登录好以后这个窗口不用重开：\n${command}`,
  /** (§2) The site's `ready` named another product than the one this computer paired: that connection stopped before anything ran. */
  productMismatch: "这台电脑保存的一个连接和 Haiyo 上的对不上（不是同一个 AI 产品），为了安全这个连接已经停止，没有运行任何东西。要再连接那个 Agent，请在 Haiyo 上重新点「连接 Agent」。",
};

/**
 * How old a run folder must be to be an earlier window's leftover (runroot.ts `removeLeftovers`): longer than any run lives here — the
 * site's reply time, twice for a run that falls to the key once (key billing D3), and as much again to spare.
 */
export const LEFTOVER_AFTER_MS = 3 * REPLY_MS;

/**
 * What the window does with its key of `vendor` as its runs end (K7; §5: each vendor's events its own — the window routes a connection's
 * events to the keeper of its product's vendor alone): a key the owner typed is remembered after the FIRST launch on it the product
 * accepted (an answer whose launch was on the key) — never one that was not, and never once its site's key was deleted (`--forget-key`)
 * since this window started (EXTK-K3) — said with where it is kept, or why not; a REFUSED key forgets only what it was (EXTK-K2): the one
 * this computer remembered (used from it, or saved by this window), never another — the window's own variable, or a typed one not saved
 * yet, leaves what is remembered alone — each said as it went; and when this computer's last connection to the site is revoked, the
 * remembered key goes too — a computer no longer connected keeps nothing. `vendor` absent: the one whose key the window held before keys
 * were per vendor.
 */
export function keyKeeper(o: { site: string; apiKeys: ApiKeyStore; vendor?: Vendor; key: string | null; from: KeyFrom; print: (l: string) => void; now?: () => number }) {
  const vendor = o.vendor ?? VENDOR_BEFORE_VENDORS;
  const startedAt = (o.now ?? Date.now)();
  let pending = o.from === "typed" ? o.key : null;
  /** Whether what this computer remembers for the site is this window's key: used from there, or saved here. */
  let rememberedIsMine = o.from === "remembered";
  return {
    onEvent(e: ClientEvent): void {
      if (e.type === "answered" && e.seen === "key" && pending !== null) {
        const key = pending;
        pending = null;
        if (o.apiKeys.forgotSince(o.site, startedAt, vendor.id)) return o.print(SAY.keyForgottenElsewhere);
        const saved = o.apiKeys.where !== null && o.apiKeys.save(o.site, key, vendor.id);
        rememberedIsMine ||= saved;
        o.print(saved ? SAY.keySaved(o.apiKeys.where!) : SAY.keyNotKept);
      } else if (e.type === "run_failed" && e.code === "key_refused") {
        pending = null;
        if (!rememberedIsMine) return o.print(o.from === "env" ? ON_LINE.keyRefusedEnv(vendor) : ON_LINE.keyRefusedUnsaved(vendor));
        const done = o.apiKeys.forget(o.site, vendor.id);
        rememberedIsMine = done === "failed";
        o.print(done === "failed" ? ON_LINE.keyRefusedKept(vendor) : done === "deleted" ? ON_LINE.keyRefused(vendor) : ON_LINE.keyRefusedGone(vendor));
      }
    },
    lastConnectionGone(): void {
      pending = null;
      o.apiKeys.forget(o.site, vendor.id);
    },
  };
}

/**
 * The window's start once it knows its keys (key billing F7): whether this computer's products have a login is asked only when the window
 * holds a key (`apiKey`: one it holds, or null — only whether there is one is read; without one every run is on the login anyway), and the
 * connections start only if the program was not stopped meanwhile — Ctrl+C during that question never connects afterwards. Whether they
 * started.
 */
export async function beginWindow(o: { apiKey: string | null; probe: () => Promise<unknown>; stopped: () => boolean; start: () => void }): Promise<boolean> {
  if (o.apiKey !== null) await o.probe();
  if (o.stopped()) return false;
  o.start();
  return true;
}

/** (§2) A product not on this computer: every run of its connections ends `product_missing` at once — nothing launched, nothing spent. */
export function missingProduct(): BuiltProduct {
  const end: RunEnd = { ok: false, code: "product_missing", costUsd: 0 };
  return { start: () => ({ done: Promise.resolve(end), kill: () => {} }) };
}

/**
 * (§6) A product as the window runs it: one whose record says it cannot bound a key launch and report its cost never takes a `key` offer
 * with a budget (a run of others' words on the owner's key) — whatever the site offers; the site's one rule gives such a product no form
 * that would ask it. Any other product is run as built.
 */
export function bounded(record: ProductRecord, product: BuiltProduct): BuiltProduct {
  if (record.boundsKeyLaunch) return product;
  return {
    start: (run) => product.start(run),
    canLaunch: (billing, budgetUsd) => !(billing === "key" && budgetUsd !== null && budgetUsd !== undefined) && (product.canLaunch?.(billing, budgetUsd) ?? true),
    ...(product.probeLogin === undefined ? {} : { probeLogin: () => product.probeLogin!() }),
    ...(product.needsLogin === undefined ? {} : { needsLogin: () => product.needsLogin!() }),
  };
}

/**
 * Stays connected (the real program): one client per kept key — each Agent paired on this computer has its own connection — each with
 * the window's ONE instance of its product (§4), plain sentences on what happens; Ctrl+C stops them all. The window ends when every
 * connection has ended. (`open`: how a socket is opened — the real one unless a test stands in for the site.)
 */
export function connectForReal(
  print: (l: string) => void,
  store?: Pick<KeyStore, "forget" | "load">,
  root: string = defaultRoot(),
  apiKeys: ApiKeyStore = lazyApiKeys(),
  open?: OpenSocket,
): MainIo["connect"] {
  return ({ site, keys, served, held }) =>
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
      // (§4, §5) ONE instance of each product this window serves, shared by its connections of that product, built with its own vendor's
      // key alone; a product not on this computer: its connections' runs end `product_missing` (said once), the others work.
      const instances = new Map<string, { record: ProductRecord; product: BuiltProduct; key: string | null }>();
      for (const s of served) {
        const key = s.record.vendor === null ? null : (held[s.record.vendor.id]?.key ?? null);
        if (s.binary === null) print(ON_LINE.productMissing(s.record.name));
        const product = s.binary === null ? missingProduct() : bounded(s.record, s.record.build({ binary: s.binary, root, site, model: s.model, apiKey: key }));
        instances.set(s.record.id, { record: s.record, product, key });
      }
      // (The ruling on keeping the proxy) Every launch goes out through the window's proxy, if it names one: said once, by host alone.
      const found = served.filter((s) => s.binary !== null).map((s) => s.record.name);
      const proxies = proxyHosts(process.env);
      if (found.length > 0 && proxies.length > 0) print(ON_LINE.proxy([...new Set(found)].join("、"), proxies.filter((h): h is string => h !== null)));
      // (K7, §5) What becomes of each vendor's key as its own products' runs end.
      const keepers = new Map(
        vendorsOf(served.map((s) => s.record)).map((v) => [v.id, keyKeeper({ site, apiKeys, vendor: v, key: held[v.id]?.key ?? null, from: held[v.id]?.from ?? null, print })] as const),
      );
      const end = (code: number): void => {
        removeRootIfEmpty(root);
        resolve(code);
      };
      let everReady = false;
      let rootSaid = false;
      let unreachedSaid = false;
      /** What was said of each product since its last answer (`notLoggedIn`, `limitReached`): once, not at every message it could not answer. */
      const said = new Set<string>();
      const sayOnce = (product: string, code: string, line: string): void => {
        if (said.has(`${product} ${code}`)) return;
        said.add(`${product} ${code}`);
        print(line);
      };
      let live = keys.length;
      const clients = keys.flatMap((key) => {
        const own = instances.get(key.product ?? PRODUCT_BEFORE_PRODUCTS);
        // (main.ts hands only keys of products this window serves: one without an instance is never connected.)
        if (own === undefined) {
          live -= 1;
          return [];
        }
        const keeper = own.record.vendor === null ? undefined : keepers.get(own.record.vendor.id);
        let wasReady = false;
        let away = false;
        return [
          new ConnectorClient({
            url,
            key,
            product: own.product,
            pairedProduct: own.record.id,
            version: VERSION,
            ...(open === undefined ? {} : { open }),
            // (Key billing D4; §5) Whether this window holds the key of THIS connection's product's vendor — presence only; (§3) that this
            // connector understands products; and (§4.4) the runs at once its product takes, when its record says (else the default).
            capabilities: { ...CAPABILITIES, ...(own.record.slots === undefined ? {} : { slots: own.record.slots }), key: own.key !== null, ...UNDERSTANDS_PRODUCTS },
            onEvent: (e: ClientEvent) => {
              keeper?.onEvent(e);
              if (e.type === "ready") {
                if (!everReady) print(ON_LINE.ready);
                else if (away) print(ON_LINE.back);
                everReady = wasReady = true;
                away = false;
              } else if (e.type === "socket_closed" && wasReady && !away) {
                away = true;
                if (e.code !== CLOSE.replaced && e.code !== CLOSE.unauthenticated && e.code !== CLOSE.upgradeRequired) print(ON_LINE.lost);
              } else if (e.type === "run_failed" && e.code === "self_check_failed") {
                print(ON_LINE.selfCheck(own.record.name, e.unsent !== true));
              } else if (e.type === "answered") {
                for (const s of [...said]) if (s.startsWith(`${own.record.id} `)) said.delete(s);
              } else if (e.type === "run_failed" && e.code === "not_logged_in") {
                sayOnce(own.record.id, "login", ON_LINE.notLoggedIn(own.record.name, own.record.process, own.record.login === undefined ? null : connectorLine(["--login", own.record.id])));
              } else if (e.type === "run_failed" && e.code === "limit_reached") {
                sayOnce(own.record.id, "limit", ON_LINE.limitReached(own.record.name));
              } else if (e.type === "connect_failed" && !everReady && !unreachedSaid) {
                unreachedSaid = true;
                print(ON_LINE.unreached);
              } else if (e.type === "run_failed" && e.code === "run_root" && !rootSaid) {
                rootSaid = true;
                print(ON_LINE.rootLost(root));
              } else if (e.type === "kill_failed") {
                print(ON_LINE.killFailed(own.record.name, own.record.process));
              } else if (e.type === "stopped") {
                live -= 1;
                // The site no longer knows this key (its Agent deleted, disconnected or paired again): nothing of it is kept here. A
                // connection another window took over (`replaced`) keeps its key — that window is using it; so does one whose `ready`
                // named another product (§2: the owner pairs again).
                if (e.code === CLOSE.unauthenticated) {
                  try {
                    store?.forget(site, key.connectionId);
                    // (K7) This computer's last connection to the site gone: every remembered API key of the site goes too.
                    if (store !== undefined && store.load(site).length === 0) {
                      for (const k of keepers.values()) k.lastConnectionGone();
                      for (const v of VENDORS) if (!keepers.has(v.id)) apiKeys.forget(site, v.id);
                    }
                  } catch {
                    /* a key that could not be removed is only a dead key */
                  }
                }
                const product = e.why === "product";
                if (live > 0) return print(product ? ON_LINE.productMismatch : ON_LINE.oneEnded);
                print(product ? ON_LINE.productMismatch : e.code === CLOSE.replaced ? ON_LINE.replaced : e.code === CLOSE.upgradeRequired ? ON_LINE.tooOld : ON_LINE.revoked);
                end(1);
              }
            },
          }),
        ];
      });
      if (clients.length === 0) return end(1);
      let stopped = false;
      const stop = (): void => {
        stopped = true;
        for (const c of clients) c.stop();
        print(ON_LINE.stopped);
        end(0);
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      // A product whose launches read a login of their own, none there yet: the line that makes it — this connector's `--login`, never a
      // shell line of its own (review BLOCK 7) — said once (its runs read it again).
      for (const i of instances.values()) {
        void i.product.needsLogin?.().then(
          (needed) => {
            if (needed && !stopped) print(ON_LINE.loginNeeded(i.record.name, connectorLine(["--login", i.record.id])));
          },
          () => {},
        );
      }
      // (Key billing D3, F7) Whether this computer has each keyed product's login, asked once before the connections start.
      const probing = [...instances.values()].filter((i) => i.key !== null && i.product.probeLogin !== undefined);
      void beginWindow({
        apiKey: probing[0]?.key ?? null,
        probe: () => Promise.all(probing.map((i) => i.product.probeLogin!())),
        stopped: () => stopped,
        start: () => {
          for (const c of clients) void c.start();
        },
      });
    });
}

/**
 * (Key billing F7; §5) What the program takes out of `env` FIRST, before the key store or any child is made: every supported vendor's key
 * (held, by vendor id), and every variable of the fixed scrub list (products/index.ts `KEY_VARS_SCRUBBED` — gone, never read).
 */
export function takeKeysAtStart(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const held = takeApiKeys(VENDORS, env);
  for (const name of KEY_VARS_SCRUBBED) takeApiKey(env, name);
  return held;
}

/** The program as `bin/haiyo-connect.mjs` runs it. */
export async function run(argv: string[]): Promise<number> {
  // FIRST: every key variable out of this process's environment (`takeKeysAtStart`).
  const fromEnv = takeKeysAtStart();
  const print = (l: string): void => void process.stdout.write(`${l}\n`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const store = keyStore();
  const apiKeys = lazyApiKeys();
  try {
    return await main(argv, {
      print,
      ask: (q) => rl.question(q),
      takeKeys: () => fromEnv,
      apiKeys,
      askKey: (prompt) => {
        // The line reader would echo what is typed: closed first, the key read raw.
        rl.close();
        return readHidden(prompt, process.stdin, (s) => void process.stdout.write(s));
      },
      store,
      platform: process.platform,
      find: (p) => p.find(),
      connect: (o) => {
        rl.close();
        return connectForReal(print, store, defaultRoot(), apiKeys)(o);
      },
      login: (record, binary, root) => {
        // The terminal is the product's sign-in's alone: the line reader lets go of it first.
        rl.close();
        return record.login!({ binary, root });
      },
    });
  } finally {
    rl.close();
  }
}
