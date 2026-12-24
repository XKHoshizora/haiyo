// External Agents (design 2026-12-01 revision 4, §8.1; wiring 2026-12-08 §3 "For the owner", task W1): 创建 Agent → 「连接我自己的 Agent」.
// The card against the service's routes (agents/external/contracts.ts — `OWNER_PAIRINGS_PATH`, `OwnerPairingView`, `ownerConfirm`,
// `externalAgentCreate`, `TestTurn`; api/routes.js carries them): (1) the product — what the site offers (`externalOffers`: its `FORMS`, the
// one gate that opens a product), and below them the assistants in a vendor's cloud the site opens (`externalCloud`), which take an address
// and no code (`CloudStep`; the rest of their way is the assistant's own page and auth/ConnectPage.jsx); (2) a code, and the ONE line to run on the computer, with a copy
// button — for a product connected through a plugin in its own desktop app (`PRODUCT_META.via`), where in that app the code is typed, and no
// line; (3) once a connector claimed the code, the machine's name and the same six digits the computer shows —
// 确认 sends them (`check`) with the product chosen here (`product`: the site binds the connection to it, docs/design/2026-12-10-connector-
// several-products.md §2) and only it binds; then the profile, what the Agent may answer (the form the site offers, worded from it), the
// owner's notice (§8.3) and 知道了, which makes the Agent; then the test turn: 可回复, or why not and what to do. `PairingStep` is also the
// 连接 card's 重新连接 (Agents.jsx): an Agent that exists, paired again. A product connected through a plugin is also asked, by one ticked box
// on the notice and on the 确认 of pairing it again, for its app page's own chat (`ownerChat`, docs/design/2026-12-11-dsh-plugin-own-chat.md).
// The entry is drawn only where the site says external Agents are on (Agents.jsx: `/api/models` `external`).
import React, { useCallback, useEffect, useRef, useState } from "react";
import { useStore } from "../data/store.jsx";
import * as api from "../api/routes.js";
import { PRODUCT_NAME } from "../brand.js";
import { agentErrorText, commonErrorText } from "../data/errorTexts.js";
import { EXTERNAL_COPY, externalFailureLine, productLabel } from "../data/viewmodel.js";
import { AGENT_HANDLE_HINT, agentName as agentNameProblem, namePart as namePartProblem } from "../auth/validation.js";
import { Btn, Field, Notice, focusInvalid } from "../ui/primitives.jsx";
import { ChevronLeft } from "../icons.js";
import { AvatarEditor } from "./AvatarEditor.jsx";
import { copyText } from "./messageActions.js";
import { NamePartInput, openAgentChat, personaOf } from "./AgentForm.jsx";
import { randomPart, suggestHandle } from "./agentHandle.js";
import { profileProblems } from "./agentProfile.js";

/** The connect routes (api/routes.js, the shapes of contracts.ts); injectable so the card is tested against a double. */
export const CONNECT_ROUTES = {
  pair: api.createPairing,
  pairing: api.getPairing,
  confirm: api.confirmPairing,
  create: api.createExternalAgent,
  test: api.startExternalTest,
  testRun: api.getExternalTest,
};

/**
 * The connector, handed out by this very site as one file (docs/design/2026-12-16-external-agents-last-slices.md slice 1; the web build puts
 * it beside the page: app/connector/build.mjs), so it is always the version this site speaks to — ONLY while the site says it hands it out
 * (`useHandedOut`: the service's EXTERNAL `download`, off until the post-quantum identity the owner asked for is in). Until then the people
 * who test it run it from Haiyo's own code, as before: `CHECKOUT_BIN`, from the code's top folder.
 */
const PROGRAM = "haiyo-connect.mjs";
/**
 * How the handed-out file is run, from any folder and the same in PowerShell, zsh and bash: each of them reads `$HOME` inside double quotes,
 * and a browser puts a download in that folder's `Downloads` unless its owner chose another (`CONNECT_COPY.elsewhere` says what to change
 * then) — so the line runs as shown, no placeholder in it. `npx haiyo-connect` replaces it once the package is published.
 */
const HANDED_OUT_BIN = `node "$HOME/Downloads/${PROGRAM}"`;
/** How a tester runs it while the site hands nothing out: from the top folder of Haiyo's code (Node runs its TypeScript directly). */
const CHECKOUT_BIN = "node app/connector/bin/haiyo-connect.mjs";
const binOf = (handedOut) => (handedOut ? HANDED_OUT_BIN : CHECKOUT_BIN);
/** Where Node.js is had (the official site), for a computer without it. */
export const NODE_DOWNLOAD = "https://nodejs.org/";
/**
 * THE ONE LINE the owner runs on the computer to pair it. The code is NOT in it (EXT-3): the window asks for it at its prompt — a command
 * line is kept in the shell's history and shown in the process list — and the card shows the code beside the line to type there.
 * `handedOut`: the line of the file this site hands out (else a tester's, from the code).
 */
export const CONNECT_COMMAND = (origin = window.location.origin, handedOut = true) => `${binOf(handedOut)} --site ${origin} --pair`;
/** The line that brings a paired computer back online (main.ts: without `--code` it connects with the key kept for that site). */
export const CONNECT_RESTART_COMMAND = (origin = window.location.origin, handedOut = true) => `${binOf(handedOut)} --site ${origin}`;
/**
 * The same line for an Agent on its owner's own API key (docs/design/2026-12-08-external-key-billing.md D1, K7): `--key` — the window uses
 * the key this computer remembers, else asks for it, nothing of it shown, and remembers it once a reply on it went through. The key itself is
 * never on a line.
 */
export const CONNECT_KEY_COMMAND = (origin = window.location.origin, handedOut = true) => `${CONNECT_RESTART_COMMAND(origin, handedOut)} --key`;
/** The line that deletes the key this computer remembers for this site (K7: `--forget-key`, and nothing else). */
export const CONNECT_FORGET_COMMAND = (origin = window.location.origin, handedOut = true) => `${CONNECT_RESTART_COMMAND(origin, handedOut)} --forget-key`;

/**
 * Whether this site hands out the connector (`GET /api/models` `connectorDownload`, the store's `connectorHandedOut`): `handedOut` when the
 * caller says (the card passes its own word on, tests say it), else the store's last read — not before any.
 */
export function useHandedOut(handedOut) {
  const store = useStore();
  return handedOut ?? store?.actions?.connectorHandedOut?.() === true;
}

/**
 * What each product is, beside what the site offers of it: `processor`, who reads what it is given (§8.3's {公司}); `vendor`, whose
 * subscription or API key it runs on; `via`, how it connects — `terminal`: the command-line connector, a line run in a terminal on the
 * computer; `plugin`: a plugin with a page inside the product's own desktop app, where the code is typed and which keeps the Agent online
 * while the app is open (no line, no window: `connectCopyOf`). Codex since 2026-12-11 (the service's `FORMS`: on a subscription alone — the
 * card then asks no billing question and says nothing of a key). DeepSeek Harness since 2026-12-11, through its desktop plugin
 * (docs/design/2026-12-11-dsh-desktop-plugin.md: on a subscription alone; it answers on whichever model route the owner picked in the
 * plugin's page, so its processor is that route's provider, said as such).
 */
const PRODUCT_META = Object.freeze({
  claude_code: Object.freeze({ vendor: "Anthropic", processor: "Anthropic", via: "terminal" }),
  codex: Object.freeze({ vendor: "OpenAI", processor: "OpenAI", via: "terminal" }),
  deepseek_harness: Object.freeze({ vendor: "DeepSeek Harness", processor: "你在 DeepSeek Harness 里选的模型服务商", via: "plugin" }),
});
/** How `product` connects (`PRODUCT_META.via`); a product this card does not know connects as every product did before plugins: a terminal. */
export const connectsVia = (product) => (Object.hasOwn(PRODUCT_META, product) ? PRODUCT_META[product].via : "terminal");
/** The one product there was before products: what a site binds a connection to when 确认 names none. */
const PRODUCT_BEFORE_PRODUCTS = "claude_code";
const FORM_NAMES = new Set(["full", "owner_only"]);
/** A site that says nothing of what it offers (from before key billing): what it offered then — Claude Code on a subscription, 全部功能. */
const BEFORE_OFFERS = Object.freeze([{ product: "claude_code", forms: Object.freeze({ subscription: "full" }) }]);

/**
 * The products the card offers, as the SERVICE decides them (`GET /api/models` `externalOffers`: profile.ts `FORMS` keyed (product,
 * billing) — key billing D8, the one table creation reads too): each product this card knows (`PRODUCT_META`), with the billings offered
 * and the form each is given; anything else the site sends is left out. A billing appears only once the site offers it.
 */
export function offeredFrom(raw) {
  if (!Array.isArray(raw)) return BEFORE_OFFERS.map((o) => ({ ...o, ...PRODUCT_META[o.product] }));
  return raw.flatMap((o) => {
    if (!o || typeof o !== "object" || !Object.hasOwn(PRODUCT_META, o.product) || !o.forms || typeof o.forms !== "object") return [];
    const forms = Object.fromEntries(["subscription", "key"].filter((b) => FORM_NAMES.has(o.forms[b])).map((b) => [b, o.forms[b]]));
    return Object.keys(forms).length > 0 ? [{ product: o.product, forms, ...PRODUCT_META[o.product] }] : [];
  });
}

/** How the connector names its system (contracts.ts `CONNECTOR_OS`), as people write it. */
const OS_LABELS = { windows: "Windows", macos: "macOS", linux: "Linux" };
const osLabel = (os) => OS_LABELS[os] ?? os;

/**
 * The card's lines. System wording, in no Agent's voice; an Agent is called by its name. §4.1's question, §8.3's owner line (with the
 * Agent's name where the design wrote 「它」) and §4.5's 仅主人 line (EXTERNAL_COPY.ownerOnly, the Agent by its name too) are the design's.
 */
/** How the computer's window is stopped, said the same wherever the card asks for it (F9). */
const STOP_WINDOW = "在电脑上运行那一行的窗口里按 Ctrl+C 停下";
/**
 * Where the computer keeps the key it remembers (K7), in words for anyone: per system, as the window says it (connector apikey.ts
 * `KEPT_WHERE` — all three systems the connector runs on).
 */
const KEPT_WHERE = `加密保存在这台电脑上（Windows 用你的 Windows 账户加密，Mac 和 Linux 存在系统钥匙串里），只有你的账户能读，${PRODUCT_NAME} 看不到`;
/** What the line with `--key` does, said after it (K7: remembered after the first reply that went through on it). */
const keyAsked = (vendor) =>
  `运行后会请你粘贴 ${vendor} API key（输入时不显示）。第一次用这个 key 回复成功后，这个 key 会${KEPT_WHERE}；以后运行这一行不用再粘贴。`;

const COPY_FAILED = "没能复制。请选中上面这一行，手动复制。";

export const CONNECT_COPY = Object.freeze({
  entry: "连接我自己的 Agent",
  local: "在我电脑上运行的",
  /** Over their list: for whom this is (each of them is a program its owner has on a computer), and where the rest is done. */
  localHow: "给电脑上已经装了这些 Agent 的人用，要在那台电脑上设置。",
  /** §4.1: the owner's question beside the machine's name, the same six digits on both screens. */
  check: (check, machine, os) => `电脑上显示的是 ${check} 吗？把「${machine} · ${osLabel(os)}」连接到你的账号？`,
  run: "在要连接的那台电脑上下载 haiyo-connect（只有一个文件，不用安装），再打开终端（Windows 上是 PowerShell），运行下面这一行。运行后先输入下面的配对码，再给这台电脑起个名字，然后会显示 6 位数字：",
  /** The same while the site hands nothing out (`useHandedOut`): said plainly that it is for testers, and how they run it. */
  runTester: `连接程序还没有公开下载，现在只给测试的人用：在要连接的那台电脑上打开终端（Windows 上是 PowerShell），进入 ${PRODUCT_NAME} 代码所在的文件夹（最外层、里面有 app 文件夹的那个），运行下面这一行。运行后先输入下面的配对码，再给这台电脑起个名字，然后会显示 6 位数字：`,
  /** Under a tester's other lines (to come back online, to forget the key): where they are run. */
  testerWhere: `测试期间，这一行要在 ${PRODUCT_NAME} 代码所在的文件夹（最外层、里面有 app 文件夹的那个）里运行。`,
  download: "下载 haiyo-connect",
  /** Beside the line that brings a paired computer back: the file deleted, or the window said it is too old. */
  downloadAgain: "重新下载 haiyo-connect",
  /** What the line needs, with where to get it (`NODE_DOWNLOAD`, the link `getNode`): a computer without Node.js has nothing to run it. */
  needs: "需要 Node.js 24 或更新版本。",
  getNode: "在 nodejs.org 下载 Node.js",
  elsewhere: "如果浏览器把 haiyo-connect 存到了别的文件夹，把这一行引号里的位置换成那里。",
  /** The code beside the line, to type at the window's prompt (EXT-3: never in the line). */
  code: "配对码：",
  /** Once paired: the line with no code (the first one's code is spent), for a window closed or a computer restarted. */
  restart: (agent) => `以后电脑上那个窗口关掉了，要让 ${agent} 重新上线：在电脑上打开终端，运行下面这一行（不用配对码）：`,
  copy: "复制",
  copied: "已复制。",
  copyFailed: COPY_FAILED,
  codeValid: "配对码 10 分钟内有效，只能用一次。",
  waiting: "等电脑那边运行这一行…",
  expired: "配对码已过期。请重新获取配对码，再在电脑上运行新的一行。",
  void: "这个配对码已失效：可能有另一台电脑也用了它。请重新获取配对码，再在你的电脑上运行新的一行。",
  confirmRefused: "没有连接成功：电脑上的数字和这里的可能已经不一样了，或者配对码已失效。请重新获取配对码，再在电脑上运行新的一行。",
  notThis: "没有连接。请重新获取配对码，再在你自己的电脑上运行新的一行。",
  notFound: (product, machine) => `「${machine}」上没有找到 ${product}。请先在这台电脑上装好 ${product}，再重新获取配对码。`,
  /**
   * What 仅主人 means on a subscription, by the Agent's name (owner_only: others' calls are 留言, never released — §4.5, §2.3): who can make
   * it reply (the owner alone, in its own chat or by @ in a group), who reads a reply in a group (everyone there), and that the group's
   * other words may go with the owner's (labelled context) — review #32.
   */
  ownerOnlyHow: (agent, product, vendor) =>
    `${agent} 用你的 ${product} 订阅回复，只有你能让 ${agent} 回复：在和 ${agent} 的会话里，或在群里 @${agent}。${agent} 在群里的回复，群里的人都能看到；群里别人说的话，也可能和你的话一起交给 ${agent}。别人找 ${agent}，会变成给你的留言，${agent} 不会回复他们。${vendor} 不允许把订阅给别人用。`,
  /**
   * What the full form means on a subscription (§8.2's subscription answer, by the Agent's name; §2.3: others' calls are 留言 the owner
   * releases): the owner is answered at once; anyone else — an @ in a group, a message of their own — first becomes a 留言 for the owner,
   * answered once the owner agrees there (the 留言 tab's 让 {名字} 处理); and why: the vendor's terms.
   */
  fullHow: (agent, product, vendor) =>
    `${agent} 用你的 ${product} 订阅回复。你找 ${agent}，${agent} 直接回复。别人找 ${agent}（在群里 @${agent}，或单独给 ${agent} 发消息），会先给你留言，你在 ${agent} 的「留言」里同意后，${agent} 再回复。${vendor} 不允许把订阅给别人用，违反可能被封号。`,
  /** What the full form means on the owner's own API key (key billing §5): everyone answered at once, on the key, within the one number. */
  keyHow: (agent, vendor) =>
    `${agent} 用你自己的 ${vendor} API key 回复。你找 ${agent}，别人找 ${agent}（在群里 @${agent}，或单独给 ${agent} 发消息），${agent} 都会直接回复，费用记在你的 key 上。别人每天最多能花你多少，按「别人怎么用我的 Agent」里的额度算。`,
  /**
   * What 仅主人 means on the owner's own API key (connector-several-products §6: a product that cannot bound its key launch answers its
   * owner alone there): never a promise of replies to others — their calls are 留言 it does not answer.
   */
  keyOwnerOnlyHow: (agent, vendor) =>
    `${agent} 用你自己的 ${vendor} API key 回复，只有你能让 ${agent} 回复：在和 ${agent} 的会话里，或在群里 @${agent}。别人找 ${agent}，会变成给你的留言，${agent} 不会回复他们。`,
  /**
   * §8.2's question, verbatim but for the Agent's name where it wrote 「它」 (review #32) and the key's label (key billing R4: the vendor's own
   * API key — relay credits are not supported).
   */
  billingQuestion: (agent) => `${agent} 用什么付费？`,
  billingSubscription: "我的订阅（Pro、Max、Plus 等）",
  /** Each billing's line, from the form the site offers on it (§9): an `owner_only` one never promises replies to others. */
  billingSubscriptionHow: (agent, vendor, form = "full") =>
    form === "full"
      ? `只在你找 ${agent} 时回复。别人找 ${agent}，先给你留言，你同意后 ${agent} 再回。${vendor} 不允许把订阅给别人用，违反可能被封号。`
      : `只在你找 ${agent} 时回复。别人找 ${agent}，会变成给你的留言，${agent} 不会回复他们。${vendor} 不允许把订阅给别人用，违反可能被封号。`,
  billingKey: (vendor) => `我自己的 ${vendor} API key`,
  billingKeyHow: (agent, form = "full") =>
    form === "full" ? `别人找 ${agent} 也会自动回复，费用记在你的 key 上。` : `只在你找 ${agent} 时回复，费用记在你的 key 上。别人找 ${agent}，会变成给你的留言。`,
  billingNote: `${PRODUCT_NAME} 看不到你的 key，只按你选的来。`,
  /** The key chosen while the computer's window runs the line (D1): that window is stopped and started again, asking for the key. */
  keyRun: (vendor) => `要用 key：${STOP_WINDOW}，再运行下面这一行。${keyAsked(vendor)}`,
  /** The same for an Agent whose computer is not running the line now (F9): nothing to stop — the line is run in a terminal. */
  keyStart: (vendor) => `在电脑上打开终端，运行下面这一行。${keyAsked(vendor)}`,
  /**
   * The key the window holds was refused (D6), on the test step and on the 连接 card: no 重试 — the key is what to change. The page does not
   * know where that key came from (the window's ANTHROPIC_API_KEY, one typed, one saved) nor whether a saved one was deleted (review B6: a
   * refused environment key leaves a saved one in place): the window does, and says how to change it there — so the owner is sent to it.
   */
  keyRefused: (agent, vendor) =>
    `${vendor} 没有接受电脑上那个窗口里的 API key（可能填错了，或额度用完了），别人找 ${agent} 会先给你留言。这个 key 从哪里来、这台电脑上还有没有保存，电脑上那个窗口里写着；要换 key，照那个窗口里写的做。`,
  /**
   * K7: when a key is remembered and how to remove it (the 连接 card of a key Agent). The site does not know whether this computer kept one
   * (only after a reply went through on it, and only where a keychain answers): the line says when one is kept, never that one was used.
   */
  keyKept: `粘贴进窗口的 API key，在第一次回复成功后会${KEPT_WHERE}（写在系统环境变量里的 key 不会保存）。如果这台电脑上保存了 key，要删除就在电脑上运行下面这一行：`,
  ownerOnlyLine: EXTERNAL_COPY.ownerOnly,
  /** §8.3, the owner at connect, once — the Agent by its name where the design wrote 「它」. */
  connected: (agent, product, company) =>
    `${agent} 由你自己的 ${product} 回复，和 ${PRODUCT_NAME} 里的 Agent 一样能看到对话、用你的记忆。${agent} 读到的内容会交给 ${company}；${product} 也可能有自己的记忆，${PRODUCT_NAME} 管不到那边，也删不掉。`,
  done: (agent) => `连接好了，${agent} 可回复。`,
  testing: "正在发一条测试消息…",
  testFailed: "测试消息没有收到回复。",
  testUnread: "还不知道测试消息有没有收到回复。",
  /** What to do after a test turn that got no answer. */
  testNext: "请确认电脑上运行那一行的窗口还开着（关掉了就运行下面那一行），再按「重试」。",
  /** The connector's own check of the product did not pass (wiring §3, `self_check_failed`): nothing was sent to the model. */
  selfCheckFailed: (agent, product) =>
    `电脑上的 ${product} 没有通过 ${PRODUCT_NAME} 的安全检查，${agent} 这次没有回复。请关掉电脑上运行那一行的窗口，再运行下面那一行，然后按「重试」。`,
  /** The same, on the Agent's 连接 card while the service reports the failed check (`external.checkFailed`, review #31): no 重试 there. */
  selfCheckFailedNow: (agent, product) =>
    `电脑上的 ${product} 没有通过 ${PRODUCT_NAME} 的安全检查，${agent} 现在不能回复。请关掉电脑上运行那一行的窗口，再运行下面那一行。`,
});

/**
 * The lines that differ for a product connected through a plugin inside its own desktop app (`via: "plugin"`: DeepSeek Harness), under
 * CONNECT_COPY's names and arguments: the code is typed in the plugin's 「{PRODUCT_NAME}」 page, and the app being open is what keeps the
 * Agent online — nothing is run, no window is named. `product`: the product's name. (The safety check is the command-line connector's: it
 * does not happen to a plugin, but if it is ever reported its lines say the plugin's way too.)
 */
function pluginCopy(product) {
  const again = `请重新获取配对码，再在 ${product} 的 ${PRODUCT_NAME} 页面里输入新的配对码。`;
  const unchecked = `电脑上的 ${product} 没有通过 ${PRODUCT_NAME} 的安全检查`;
  return {
    run: `在电脑上打开 ${product}，在左边点「${PRODUCT_NAME}」（没有的话先在「插件市场」里装上 ${PRODUCT_NAME} 插件），点「连接 ${PRODUCT_NAME}」，输入下面的配对码，然后会显示 6 位数字：`,
    waiting: `等你在 ${product} 里输入配对码…`,
    expired: `配对码已过期。${again}`,
    void: `这个配对码已失效：可能有另一台电脑也用了它。${again}`,
    confirmRefused: `没有连接成功：电脑上的数字和这里的可能已经不一样了，或者配对码已失效。${again}`,
    notThis: `没有连接。${again}`,
    restart: (agent) => `${agent} 在 ${product} 开着时在线。电脑上的 ${product} 关掉了，重新打开它就行，不用再配对。`,
    testNext: `请确认电脑上的 ${product} 还开着，再按「重试」。`,
    /** No subscription of a vendor's: the owner's own set-up in the app, on the model route picked in the plugin's page; its terms. */
    fullHow: (agent) =>
      `${agent} 用你自己的 ${product} 回复（你在 ${PRODUCT_NAME} 插件页面里选的那条模型线路）。你找 ${agent}，${agent} 直接回复。别人找 ${agent}（在群里 @${agent}，或单独给 ${agent} 发消息），会先给你留言，你在 ${agent} 的「留言」里同意后，${agent} 再回复。${product} 的条款不允许把服务借给别人用。`,
    /**
     * §8.3 for a plugin: `company` is a phrase (PRODUCT_META's `processor`), not a name, so it follows 交给 directly; what lies beyond the
     * site is the app's other plugins, which can see its model calls (the design's §7) — no product memory, a run leaving nothing in the app.
     */
    connected: (agent, _product, company) =>
      `${agent} 由你自己的 ${product} 回复，和 ${PRODUCT_NAME} 里的 Agent 一样能看到对话、用你的记忆。${agent} 读到的内容会交给${company}；你在 ${product} 里装的其他插件也能看到这些内容，${PRODUCT_NAME} 管不到那边，也删不掉。`,
    selfCheckFailed: (agent) => `${unchecked}，${agent} 这次没有回复。请关掉电脑上的 ${product} 再重新打开，然后按「重试」。`,
    selfCheckFailedNow: (agent) => `${unchecked}，${agent} 现在不能回复。请关掉电脑上的 ${product} 再重新打开。`,
    /**
     * The owner's chat with the Agent in the app (docs/design/2026-12-11-dsh-plugin-own-chat.md §How 1; since 2026-12-12 one conversation
     * at the desk and on Haiyo, docs/design/2026-12-12-dsh-native-session.md): the one line beside the ticked box, on the last step before
     * the Agent is made and on the 确认 of pairing it again — the Agent by its name: what it already allows (the app's page reads and
     * writes this chat), then what it adds (the chat there comes here). Only a plugin product has it.
     */
    ownerChat: (agent) => `允许 ${product} 查看和发送你和 ${agent} 的单聊，并把你在那里和 ${agent} 的对话同步到这里`,
  };
}

/**
 * The plugin page's own chat, asked as one ticked box (`words.ownerChat`, the Agent by its name): what is sent is what it shows — the owner
 * may untick it. Only for a product connected through a plugin.
 */
function OwnerChatBox({ line, checked, onChange, disabled = false }) {
  return (
    <label className="connect-owner-chat">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
      <span>{line}</span>
    </label>
  );
}

/** The card's lines for `product`: CONNECT_COPY, with a plugin product's own (`pluginCopy`) where it connects through a plugin. */
export const connectCopyOf = (product) =>
  connectsVia(product) === "plugin" ? Object.freeze({ ...CONNECT_COPY, ...pluginCopy(productLabel(product) ?? product) }) : CONNECT_COPY;

const FORM_WORDS = { full: "全部功能", owner_only: "仅主人" };


/**
 * Why a test turn failed, as the card says it: the site's own words for a code it knows, else the plain sentence — then what to do, in
 * `words` (`connectCopyOf` the product), unless the words say it themselves (`EXTERNAL_COPY.ownNext`: not logged in, the plan used up).
 */
function testFailureLine(code, agent, product, vendor, words) {
  if (code === "self_check_failed") return words.selfCheckFailed(agent, product);
  if (code === "key_refused") return words.keyRefused(agent, vendor);
  const known = typeof code === "string" && Object.hasOwn(EXTERNAL_COPY.failed, code);
  return `${known ? externalFailureLine(code, agent, product, false) : words.testFailed}${EXTERNAL_COPY.ownNext.has(code) ? "" : words.testNext}`;
}

/** What the line needs (Node.js 24, with the official download one press away) and, for the handed-out file, where the browser may put it. */
function NodeNeeded({ handedOut }) {
  return (
    <p className="muted">
      {CONNECT_COPY.needs}
      <a className="text-link" href={NODE_DOWNLOAD} target="_blank" rel="noreferrer">
        {CONNECT_COPY.getNode}
      </a>
      {handedOut ? `。${CONNECT_COPY.elsewhere}` : "。"}
    </p>
  );
}

/** The connector's one file, from this site: a button that downloads it, under the name the lines run it by. */
function ProgramLink({ small = false, children }) {
  return (
    <div className="stack-actions">
      <a className={`btn btn-ghost${small ? " btn-sm" : ""}`} href={`/${PROGRAM}`} download={PROGRAM}>
        {children}
      </a>
    </div>
  );
}

/**
 * Once paired: how Agent `agent` of `product` is brought back online. Through the command-line connector, the line with no code
 * (`CONNECT_RESTART_COMMAND`) — for an Agent on its owner's own API key (`withKey`) the line with `--key`, the window asking for the key again
 * (it keeps none): with how to stop the window that runs the line now (`running`), else how to run it in a terminal. Through a plugin
 * (`via: "plugin"`), no line: its app open again is all (`connectCopyOf`'s `restart`).
 */
export function RestartLine({ agent, product = PRODUCT_BEFORE_PRODUCTS, withKey = false, vendor = "Anthropic", running = false, handedOut }) {
  const out = useHandedOut(handedOut);
  const runsLine = connectsVia(product) === "terminal";
  const keyed = withKey && runsLine;
  return (
    <div className="connect-restart">
      <p className="muted">{keyed ? (running ? CONNECT_COPY.keyRun(vendor) : CONNECT_COPY.keyStart(vendor)) : connectCopyOf(product).restart(agent)}</p>
      {runsLine && (
        <>
          <pre className="connect-command">
            <code>{keyed ? CONNECT_KEY_COMMAND(undefined, out) : CONNECT_RESTART_COMMAND(undefined, out)}</code>
          </pre>
          {out ? <ProgramLink small>{CONNECT_COPY.downloadAgain}</ProgramLink> : <p className="muted">{CONNECT_COPY.testerWhere}</p>}
        </>
      )}
    </div>
  );
}

// ───────── an assistant in a vendor's cloud, connected by URL (the service's agents/external/cloud/)

/**
 * Where each assistant takes an address, in the order its own help says it (read 2026-12-16: claude.com/docs/connectors/custom/add-unlisted.md;
 * developers.openai.com/plugins/deploy/connect-chatgpt.md and help.openai.com/en/articles/12584461; docs.grok.com/grok-bot/computer-and-apps.md).
 * Its buttons are named as it names them. An assistant the site opens that this client does not know is left out.
 */
export const CLOUD_STEPS = Object.freeze({
  claude_app: Object.freeze({
    page: "https://claude.ai/customize/connectors",
    steps: Object.freeze(["点 Add，再点 Add custom connector。", "把网址粘进去，点 Continue，再点 Add。", "点 Connect。"]),
  }),
  chatgpt: Object.freeze({
    page: "https://chatgpt.com/plugins",
    steps: Object.freeze(["点加号，再点 Add custom MCP server。", "把网址粘进去，选 I understand and want to continue，再点 Create as a plugin。", "第一次用到时点连接。"]),
    note: "目前只有 ChatGPT 的 Business、Enterprise 和 Edu 工作区能这样添加，而且要由管理员来加。",
  }),
  grok: Object.freeze({
    page: null,
    steps: Object.freeze(["在电脑上打开 Grok Bot，进连接应用的页面，选 Add a custom connector。", "把网址粘进去，保存。", "点 Connect。"]),
  }),
});
export const CLOUD_COPY = Object.freeze({
  list: "在云端的助手",
  listHow: "用一个网址连接，电脑上不用装东西。",
  copy: "复制网址",
  copied: "已复制。",
  copyFailed: COPY_FAILED,
  open: (product) => `打开 ${product}`,
  /** The last step, after the vendor's own: Haiyo's page (auth/ConnectPage.jsx). */
  then: `然后会回到 ${PRODUCT_NAME}，在那里选一位 Agent，就连好了。`,
  /** What this kind is, said once, before anything is connected: it looks in, it spends the owner's own allowance, it reads the owner alone. */
  what: (product) =>
    `${product} 不会一直守在这里。想让 ${product} 看消息，就在 ${product} 里说一句「看看 ${PRODUCT_NAME} 有没有消息」，回复会出现在你们的私聊里。用的是你自己的 ${product} 额度，不扣 ${PRODUCT_NAME} 的点数。别人写的话不会交给 ${product}。`,
});

/** The assistants the card offers, as the SITE opens them (`GET /api/models` `externalCloud`), each one this client has the steps of. */
export const cloudFrom = (raw) => (Array.isArray(raw?.products) ? raw.products.filter((p) => Object.hasOwn(CLOUD_STEPS, p)) : []);

/** How `product` is connected: the address, where it is pasted, what to expect. Nothing is waited for here: the rest is done in the assistant. */
export function CloudStep({ product, address = null }) {
  const [copied, setCopied] = useState(null); // null | true | false
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const label = productLabel(product) ?? product;
  const how = CLOUD_STEPS[product];
  const url = address ?? `${window.location.origin}/api/mcp`;
  const copy = async () => {
    const done = await copyText(url);
    if (alive.current) setCopied(done);
  };
  return (
    <section className="connect-cloud" aria-label={`连接 ${label}`}>
      <p>{CLOUD_COPY.what(label)}</p>
      {how?.note && <p className="muted">{how.note}</p>}
      <pre className="connect-command">
        <code>{url}</code>
      </pre>
      <div className="stack-actions row-actions">
        <Btn variant="primary" onClick={copy}>
          {CLOUD_COPY.copy}
        </Btn>
        {how?.page && (
          <a className="btn btn-ghost" href={how.page} target="_blank" rel="noreferrer noopener">
            {CLOUD_COPY.open(label)}
          </a>
        )}
      </div>
      {copied !== null && (
        <p className="field-msg" role={copied ? "status" : "alert"}>
          {copied ? CLOUD_COPY.copied : CLOUD_COPY.copyFailed}
        </p>
      )}
      {how && (
        <ol>
          {how.steps.map((s) => (
            <li key={s}>{s}</li>
          ))}
          <li>{CLOUD_COPY.then}</li>
        </ol>
      )}
    </section>
  );
}

// ───────── (2) and (3): the code, the one line, the six digits — also the 连接 card's 重新连接

/**
 * The pairing of a computer: a code and the one line to run there (through a plugin: where in its app the code is typed, no line), then —
 * once a connector claimed it — the machine's name and the same six digits on both screens and the owner's 确认, which sends them (`check`)
 * and is the only act that binds. `product`: what is connected (named in the lines; a computer that has not got it is said, never offered to
 * confirm); `agentId`: an Agent that exists, paired again — of a product connected through a plugin, 确认 also carries the plugin page's own
 * chat as its box shows it (`ownerChat`; the line names the Agent, `agentName`): the new binding takes that, never the old one's.
 * `onPaired({connectionId, machine, os, ownerChat?})`: bound (`ownerChat` when 确认 carried it). Every refusal is said, with a way on.
 */
export function PairingStep({ product, agentId = null, agentName = "", routes = CONNECT_ROUTES, pollMs = 2000, onPaired, handedOut }) {
  const out = useHandedOut(handedOut);
  const [pairing, setPairing] = useState(null); // {code, expiresAt}
  const [claim, setClaim] = useState(null); // OwnerPairingView.claim
  const [line, setLine] = useState(null); // {tone, text}
  const [copied, setCopied] = useState(null); // null | true | false
  const [busy, setBusy] = useState(false);
  const [ownerChat, setOwnerChat] = useState(true);
  const alive = useRef(true);
  const timer = useRef(null);
  const label = productLabel(product) ?? product;
  const words = connectCopyOf(product);
  /** The one line to run, with its copy button: a product connected through the command line only. */
  const runsLine = connectsVia(product) === "terminal";
  /** The plugin page's own chat is asked on this 确认: an Agent that exists, paired again, of a plugin product. */
  const asksOwnerChat = agentId !== null && connectsVia(product) === "plugin";

  const stopPolling = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };
  const start = useCallback(
    async (nextLine = null) => {
      stopPolling();
      setClaim(null);
      setPairing(null);
      setCopied(null);
      setLine(nextLine);
      try {
        const answer = await routes.pair(agentId);
        if (alive.current) setPairing(answer);
      } catch (err) {
        if (alive.current) setLine({ tone: "alert", text: commonErrorText(err) });
      }
    },
    [routes, agentId],
  );

  useEffect(() => {
    alive.current = true;
    start();
    return () => {
      alive.current = false;
      stopPolling();
    };
  }, [start]);

  /** The code is gone (void, expired, a 确认 refused): said, and a new one offered. */
  const lost = (text) => {
    setClaim(null);
    setPairing(null);
    setLine({ tone: "alert", text });
  };

  // Asked again until a connector claims the code, or it ends (the code's own 10 minutes end it: `expired`).
  useEffect(() => {
    if (!pairing || claim) return undefined;
    let stopped = false;
    const poll = async () => {
      try {
        const view = await routes.pairing(pairing.code);
        if (stopped || !alive.current) return;
        if (view?.state === "claimed" && view.claim) {
          setLine((cur) => (cur?.tone === "alert" ? null : cur));
          setClaim(view.claim);
          return;
        }
        if (view?.state === "expired") return lost(words.expired);
        if (view?.state === "void") return lost(words.void);
      } catch (err) {
        if (stopped || !alive.current) return;
        setLine({ tone: "alert", text: commonErrorText(err) });
      }
      timer.current = setTimeout(poll, pollMs);
    };
    timer.current = setTimeout(poll, pollMs);
    return () => {
      stopped = true;
      stopPolling();
    };
  }, [pairing, claim, routes, pollMs]);

  const found = claim ? (Array.isArray(claim.products) ? claim.products : []).includes(product) : false;
  useEffect(() => {
    if (claim && !found) setLine({ tone: "alert", text: CONNECT_COPY.notFound(label, claim.machine) });
  }, [claim, found, label]);

  const copy = async () => {
    const done = await copyText(CONNECT_COMMAND(undefined, out));
    if (alive.current) setCopied(done);
  };

  const confirm = async () => {
    if (busy || !found) return;
    setBusy(true);
    setLine(null);
    const { code } = pairing;
    /** The connection the pairing was confirmed with, as it stands now (`OwnerPairingView.connectionId`), else null. */
    const confirmedAs = async () => {
      const view = await routes.pairing(code);
      return view?.state === "confirmed" && typeof view.connectionId === "string" ? view.connectionId : null;
    };
    // (Own chat) What the box shows as 确认 is pressed is what is sent, and what is reported.
    const granted = asksOwnerChat ? { ownerChat } : {};
    // Reported even if unmounted meanwhile, so a re-pair still updates the store.
    const paired = (connectionId) => onPaired({ connectionId, machine: claim.machine, os: claim.os, ...granted });
    try {
      // (§2) The product chosen on this card goes with 确认: the site binds the connection to it (an Agent paired again: its own). Claude
      // Code's is left out — the one a site from before products binds, and the one a site with them binds when none is named — so a page
      // left open across a service taken back confirms as before (the older service refuses a body naming one).
      const answer = await routes.confirm(code, { check: claim.check, ...(product === PRODUCT_BEFORE_PRODUCTS ? {} : { product }), ...granted });
      // The connection made: 确认's answer if it carries it, else the pairing as it stands now.
      const connectionId = typeof answer?.connectionId === "string" ? answer.connectionId : await confirmedAs();
      if (connectionId === null) {
        if (alive.current) lost(words.confirmRefused);
        return;
      }
      paired(connectionId);
    } catch (err) {
      // 确认 may have bound with its answer lost on the way (a dropped connection, a proxy's error): the pairing is read once, and if it is
      // confirmed the card goes on — a second 确认 would be refused, the code being spent (review #8).
      const connectionId = await confirmedAs().catch(() => null);
      if (connectionId !== null) return paired(connectionId);
      if (!alive.current) return;
      // A refused 确认 (a wrong check, another session, expired, claimed twice — all refused alike, and the code is void with it): a new code.
      // Anything else (the network, the service): said, the claim kept, 确认 can be pressed again.
      if (err?.status === 404 || err?.status === 410 || ["not_found", "expired", "void"].includes(err?.code)) lost(words.confirmRefused);
      else setLine({ tone: "alert", text: commonErrorText(err) });
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  const notThis = () => start({ tone: "status", text: words.notThis });

  return (
    <section className="connect-pairing" aria-label="配对">
      {pairing && !claim && (
        <>
          <p>{runsLine && !out ? CONNECT_COPY.runTester : words.run}</p>
          {runsLine && (
            <>
              {out && <ProgramLink>{CONNECT_COPY.download}</ProgramLink>}
              <pre className="connect-command">
                <code>{CONNECT_COMMAND(undefined, out)}</code>
              </pre>
              <div className="stack-actions">
                <Btn small onClick={copy}>
                  {CONNECT_COPY.copy}
                </Btn>
              </div>
              {copied !== null && (
                <p className="field-msg" role={copied ? "status" : "alert"}>
                  {copied ? CONNECT_COPY.copied : CONNECT_COPY.copyFailed}
                </p>
              )}
              <NodeNeeded handedOut={out} />
            </>
          )}
          <p className="connect-code">
            {CONNECT_COPY.code}
            <strong>{pairing.code}</strong>
          </p>
          <p className="muted">{CONNECT_COPY.codeValid}</p>
          <p className="muted" role="status">
            {words.waiting}
          </p>
        </>
      )}
      {claim && found && (
        <>
          <p className="connect-digits" aria-hidden="true">
            {claim.check}
          </p>
          <p className="connect-check" role="status">
            {CONNECT_COPY.check(claim.check, claim.machine, claim.os)}
          </p>
          {asksOwnerChat && <OwnerChatBox line={words.ownerChat(agentName)} checked={ownerChat} onChange={setOwnerChat} disabled={busy} />}
          <div className="stack-actions">
            <Btn variant="primary" disabled={busy} onClick={confirm}>
              {busy ? "处理中…" : "确认"}
            </Btn>
            <Btn disabled={busy} onClick={notThis}>
              不是
            </Btn>
          </div>
        </>
      )}
      {line && (
        <p className="field-msg" role={line.tone}>
          {line.text}
        </p>
      )}
      {((!pairing && !claim && line?.tone === "alert") || (claim && !found)) && (
        <div className="stack-actions">
          <Btn onClick={() => start()}>重新获取配对码</Btn>
        </div>
      )}
    </section>
  );
}

// ───────── the card

const STEPS = ["product", "pair", "profile", "billing", "form", "notices", "test"];

/**
 * 「连接我自己的 Agent」 (§8.1, as this pass offers it). `routes`: the connect routes (`CONNECT_ROUTES`, or a double); `onBack()`: back to
 * where it was entered (创建 Agent); `offers`: what the site offers (`GET /api/models` `externalOffers`; absent: the store's last read). The
 * Agent is made at 知道了 with exactly what creation takes (`externalAgentCreate`); then its test turn. The billing question (§8.2) is asked
 * where §8.1 puts it, after the profile — only when the product is offered on both a subscription and a key (key billing D8); the key
 * chosen, the card shows the line that starts the computer's window again asking for the key (`--key`). (No memory switches: creation does
 * not take them; they are the Agent's 编辑, as for any Agent.)
 */
export function ConnectAgent({ routes = CONNECT_ROUTES, pollMs = 2000, onBack, offers, handedOut, cloud }) {
  const { state, dispatch, actions } = useStore();
  const out = useHandedOut(handedOut);
  const offered = offeredFrom(offers !== undefined ? offers : actions.externalOffers?.());
  /** The assistants in a vendor's cloud the site opens, and the address to paste into them (`cloud`: a test's own). */
  const byUrl = cloud !== undefined ? cloud : actions.externalCloud?.();
  const assistants = cloudFrom(byUrl);
  const [assistant, setAssistant] = useState(null);
  const formRef = useRef(null);
  const [random] = useState(randomPart);
  const [step, setStep] = useState("product");
  const [product, setProduct] = useState(null);
  const [paired, setPaired] = useState(null); // {connectionId, machine, os}
  const [f, setF] = useState({ name: "", handle: suggestHandle("", random), intro: "", field: "", persona: "" });
  const [handleTyped, setHandleTyped] = useState(false);
  const [touched, setTouched] = useState(false);
  const [avatarFile, setAvatarFile] = useState(null);
  const [created, setCreated] = useState(null); // the Agent's record
  const [said, setSaid] = useState(null); // {tone, text}
  const [busy, setBusy] = useState(false);
  const [test, setTest] = useState(null); // {state, code?, text?, runId?, unread?}
  /** The plugin page's own chat, as its box shows it (ticked until the owner unticks it): a plugin product only. */
  const [ownerChat, setOwnerChat] = useState(true);
  const alive = useRef(true);
  const testTimer = useRef(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (testTimer.current !== null) clearTimeout(testTimer.current);
    };
  }, []);

  const chosen = offered.find((p) => p.product === product) ?? null;
  const label = productLabel(product) ?? "";
  const words = connectCopyOf(product);
  /** Whether the card asks for the plugin page's own chat (the last step before the Agent is made): a product connected through a plugin. */
  const asksOwnerChat = connectsVia(product) === "plugin";
  // The billings the service offers the product (`FORMS`): one is taken as it is; of two the owner answers §8.2's question.
  const billings = chosen ? Object.keys(chosen.forms) : [];
  const [picked, setPicked] = useState(null);
  const billing = billings.length === 1 ? billings[0] : picked;
  const form = chosen && billing ? chosen.forms[billing] : null;
  /** The steps this card walks: the billing question only when there is one to answer. */
  const steps = STEPS.filter((st) => st !== "billing" || billings.length > 1);
  const next = () => setStep(steps[steps.indexOf(step) + 1]);
  /**
   * Which pairing the card is on: a new one each time a product is chosen, the last one left by 返回. A pairing reports its 确认 even after
   * it was left (PairingStep: so a re-pair still updates the store); here such a late answer moves nothing on (W12fin, last line).
   */
  const pairingNow = useRef(0);
  const back = () => {
    setSaid(null);
    if (assistant !== null) return setAssistant(null);
    pairingNow.current += 1;
    const at = steps.indexOf(step);
    if (at <= 0 || step === "test") return onBack?.();
    // (A pairing is not stepped back into: going back from the profile starts at the product again.)
    setStep(steps[at - 1] === "pair" ? "product" : steps[at - 1]);
  };

  // ── the profile: the same rules as any Agent's (AgentForm's validators and limits).
  const name = f.name.trim();
  const persona = personaOf(f.persona);
  const errors = {
    name: agentNameProblem(f.name),
    handle: namePartProblem(f.handle),
    ...profileProblems({ intro: f.intro.trim(), field: f.field.trim(), persona }),
  };
  const shown = (key) => (touched ? errors[key] : "");
  const set = (key) => (event) => {
    const value = event.target.value;
    setF((cur) => ({ ...cur, [key]: value, ...(key === "name" && !handleTyped ? { handle: suggestHandle(value, random) } : {}) }));
  };
  const profileDone = (event) => {
    event.preventDefault();
    setTouched(true);
    if (Object.values(errors).some(Boolean)) {
      focusInvalid(formRef.current);
      return;
    }
    next();
  };

  // ── 知道了: the Agent is made (exactly `externalAgentCreate`'s fields), its avatar sent, then its test turn.
  const create = async () => {
    if (busy) return;
    setBusy(true);
    setSaid(null);
    const body = { connectionId: paired.connectionId, product, billing, namePart: f.handle, name };
    if (f.intro.trim()) body.intro = f.intro.trim();
    if (f.field.trim()) body.field = f.field.trim();
    if (persona) body.persona = persona;
    // (Own chat) As the box shows it; a command-line product is asked nothing and sends nothing of it.
    if (asksOwnerChat) body.ownerChat = ownerChat;
    try {
      const agent = await routes.create(body);
      let avatarText = null;
      if (alive.current && avatarFile && agent?.id) {
        const upload = await actions.uploadAgentAvatar(agent.id, avatarFile);
        if (!upload.ok) avatarText = upload.text;
      }
      // Held in the store and the records read again even if the card unmounted before creation answered.
      actions.confirmExternalAgent(agent);
      if (!alive.current) return;
      setCreated(agent);
      if (avatarText) setSaid({ tone: "alert", text: `${agent.name ?? name} 已连接，但头像没有上传成功：${avatarText}可以在「编辑」里重新上传。` });
      setStep("test");
      sendTest(agent);
    } catch (err) {
      if (!alive.current) return;
      // Said as creating any Agent says it (`agentErrorText("create")`); the account name taken goes back to where it is typed.
      if (err?.code === "handle_taken") setStep("profile");
      setSaid({ tone: "alert", text: agentErrorText("create", err) });
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  // ── the test turn (`TestTurn`): asked about while `waiting` (the service ends it by its own deadline: `failed`); `answered` is 可回复;
  // `failed` says why and what to do, and 重试 sends a new one. A read that is refused is said too, the run kept: 重试 reads that run again.
  const readTest = async (agent, runId) => {
    try {
      const turn = await routes.testRun(agent.id, runId);
      if (!alive.current) return;
      if (turn?.state === "waiting") {
        setTest({ state: "waiting", runId });
        testTimer.current = setTimeout(() => readTest(agent, runId), pollMs);
      } else if (turn?.state === "answered") setTest({ state: "answered", runId });
      else setTest({ state: "failed", code: typeof turn?.code === "string" ? turn.code : null, runId });
    } catch (err) {
      if (alive.current) setTest({ state: "failed", unread: true, text: `${CONNECT_COPY.testUnread}${commonErrorText(err)}`, runId });
    }
  };
  const sendTest = async (agent = created) => {
    setTest({ state: "waiting" });
    let runId;
    try {
      ({ runId } = await routes.test(agent.id));
    } catch (err) {
      if (alive.current) setTest({ state: "failed", text: commonErrorText(err) });
      return;
    }
    if (alive.current) await readTest(agent, runId);
  };
  const retryTest = () => {
    if (!test?.unread) return sendTest();
    setTest({ state: "waiting", runId: test.runId });
    return readTest(created, test.runId);
  };
  const agentName = created?.name ?? name;
  const openChat = () => {
    dispatch({ type: "nav", replace: true, patch: { agentView: "detail", agentId: created.id, agentTab: "profile", pane: "main" } });
    openAgentChat(state, dispatch, actions, created.conversationId, { replace: true });
  };

  return (
    <section className="page connect-agent" aria-label={CONNECT_COPY.entry}>
      <button type="button" className="back" onClick={back}>
        <ChevronLeft size={20} aria-hidden="true" /> 返回
      </button>
      <header className="profile-head">
        <div>
          <p className="eyebrow">我的 Agent</p>
          <h2>{CONNECT_COPY.entry}</h2>
        </div>
      </header>
      <div className="page-body form">
        {assistant !== null && (
          <>
            <h3>{`连接 ${productLabel(assistant)}`}</h3>
            <CloudStep product={assistant} address={byUrl.address} />
          </>
        )}
        {step === "product" && assistant === null && assistants.length > 0 && <h3>{CONNECT_COPY.local}</h3>}
        {step === "product" && assistant === null && <p className="muted">{CONNECT_COPY.localHow}</p>}
        {step === "product" && assistant === null && (
          <ul className="member-rows" aria-label={CONNECT_COPY.local}>
            {offered.map((p) => (
              <li key={p.product}>
                <button
                  type="button"
                  className="member-open"
                  onClick={() => {
                    pairingNow.current += 1;
                    setProduct(p.product);
                    setStep("pair");
                  }}
                >
                  <span className="member-body">
                    <strong>{productLabel(p.product)}</strong>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {step === "product" && assistant === null && assistants.length > 0 && (
          <>
            <h3>{CLOUD_COPY.list}</h3>
            <p className="muted">{CLOUD_COPY.listHow}</p>
            <ul className="member-rows" aria-label={CLOUD_COPY.list}>
              {assistants.map((p) => (
                <li key={p}>
                  <button type="button" className="member-open" onClick={() => setAssistant(p)}>
                    <span className="member-body">
                      <strong>{productLabel(p)}</strong>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}

        {step === "pair" && (
          <>
            <h3>{`连接 ${label}`}</h3>
            <PairingStep
              handedOut={out}
              key={pairingNow.current}
              product={product}
              routes={routes}
              pollMs={pollMs}
              onPaired={((pairing) => (p) => {
                if (!alive.current || pairing !== pairingNow.current) return;
                setPaired(p);
                next();
              })(pairingNow.current)}
            />
          </>
        )}

        {step === "profile" && (
          <form ref={formRef} onSubmit={profileDone} noValidate>
            {said && <Notice tone="warn">{said.text}</Notice>}
            <div className="field">
              <span className="field-label">头像</span>
              <AvatarEditor id={null} onPick={setAvatarFile} disabled={busy} />
            </div>
            <Field label="名称" error={shown("name")}>
              <input value={f.name} onChange={set("name")} autoComplete="off" placeholder="例如：我的代码助手" />
            </Field>
            <Field label="账号名" hint={AGENT_HANDLE_HINT} error={shown("handle")}>
              <NamePartInput
                prefix={`${state.account?.handle ?? ""}.`}
                value={f.handle}
                onChange={(event) => {
                  setHandleTyped(true);
                  setF((cur) => ({ ...cur, handle: event.target.value }));
                }}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
              />
            </Field>
            <Field label="简介" error={shown("intro")}>
              <input value={f.intro} onChange={set("intro")} autoComplete="off" />
            </Field>
            <Field label="擅长领域" error={shown("field")}>
              <input value={f.field} onChange={set("field")} autoComplete="off" />
            </Field>
            <Field label="人设" hint="决定 Agent 是谁、怎么说话。" error={shown("persona")}>
              <textarea rows={8} value={f.persona} onChange={set("persona")} />
            </Field>
            <div className="form-actions">
              <Btn variant="primary" type="submit">
                下一步
              </Btn>
            </div>
          </form>
        )}

        {step === "billing" && chosen && (
          <section aria-label="付费方式">
            <fieldset className="connect-billing">
              <legend>
                <h3>{CONNECT_COPY.billingQuestion(name)}</h3>
              </legend>
              {billings.map((b) => (
                <label key={b} className="connect-billing-option">
                  <input type="radio" name="billing" value={b} checked={picked === b} onChange={() => setPicked(b)} />
                  <span>
                    <strong>{b === "key" ? CONNECT_COPY.billingKey(chosen.vendor) : CONNECT_COPY.billingSubscription}</strong>
                    <span className="muted">
                      {b === "key" ? CONNECT_COPY.billingKeyHow(name, chosen.forms[b]) : CONNECT_COPY.billingSubscriptionHow(name, chosen.vendor, chosen.forms[b])}
                    </span>
                  </span>
                </label>
              ))}
              <p className="muted">{CONNECT_COPY.billingNote}</p>
            </fieldset>
            {picked === "key" && <RestartLine agent={name} product={product} withKey running vendor={chosen.vendor} handedOut={out} />}
            <div className="form-actions">
              <Btn variant="primary" disabled={picked === null} onClick={next}>
                下一步
              </Btn>
            </div>
          </section>
        )}

        {step === "form" && chosen && (
          <section aria-label="能回复谁">
            <h3>能回复谁</h3>
            <p>
              <strong>{FORM_WORDS[form] ?? form}</strong>
            </p>
            {form !== "full" && billing !== "key" && <Notice tone="info">{CONNECT_COPY.ownerOnlyLine(name)}</Notice>}
            {billing === "subscription" && form === "owner_only" && <p className="muted">{CONNECT_COPY.ownerOnlyHow(name, label, chosen.vendor)}</p>}
            {billing === "subscription" && form === "full" && <p className="muted">{words.fullHow(name, label, chosen.vendor)}</p>}
            {billing === "key" && form === "full" && <p className="muted">{CONNECT_COPY.keyHow(name, chosen.vendor)}</p>}
            {billing === "key" && form === "owner_only" && <p className="muted">{CONNECT_COPY.keyOwnerOnlyHow(name, chosen.vendor)}</p>}
            <div className="form-actions">
              <Btn variant="primary" onClick={next}>
                下一步
              </Btn>
            </div>
          </section>
        )}

        {step === "notices" && chosen && (
          <section aria-label="请先读一下">
            <Notice tone="info">{words.connected(name, label, chosen.processor)}</Notice>
            {asksOwnerChat && <OwnerChatBox line={words.ownerChat(name)} checked={ownerChat} onChange={setOwnerChat} disabled={busy} />}
            {said && (
              <p className="field-msg" role={said.tone}>
                {said.text}
              </p>
            )}
            <div className="form-actions">
              <Btn variant="primary" disabled={busy} onClick={create}>
                {busy ? "连接中…" : "知道了"}
              </Btn>
            </div>
          </section>
        )}

        {step === "test" && test && (
          <section aria-label="测试">
            {said && <Notice tone="warn">{said.text}</Notice>}
            {test.state === "answered" ? (
              <>
                <p className="connect-done" role="status">
                  ✓ {CONNECT_COPY.done(agentName)}
                </p>
                <div className="form-actions">
                  <Btn variant="primary" onClick={openChat}>
                    进入会话
                  </Btn>
                </div>
              </>
            ) : test.state === "failed" ? (
              <>
                <p className="field-msg" role="alert">
                  {test.text ?? testFailureLine(test.code, agentName, label, chosen?.vendor ?? "Anthropic", words)}
                </p>
                <div className="form-actions">
                  {/* (A refused key is not tried again: the key in the window is what to change — key billing D6.) */}
                  {test.code !== "key_refused" && (
                    <Btn variant="primary" onClick={retryTest}>
                      重试
                    </Btn>
                  )}
                  <Btn onClick={() => dispatch({ type: "nav", replace: true, patch: { agentView: "detail", agentId: created.id, agentTab: "profile", pane: "main" } })}>稍后再试</Btn>
                </div>
              </>
            ) : (
              <p className="muted" role="status">
                {CONNECT_COPY.testing}
              </p>
            )}
            <RestartLine agent={agentName} product={product} withKey={billing === "key"} running vendor={chosen?.vendor} handedOut={out} />
          </section>
        )}
      </div>
    </section>
  );
}
