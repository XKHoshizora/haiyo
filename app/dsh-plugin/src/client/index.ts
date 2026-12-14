import { createElement, useCallback, useEffect, useRef, useState } from "react";
import { readOutcome, sendOutcome, type ChatAgent, type ChatRow, type Refusal } from "../chat-shape.ts";
import { EMPTY_TALK, FAILS_SAID, isSendKey, newTxn, POLL_MS, readNote, readOp, sending, talk, when, type Pending, type Talk, type TalkEvent } from "./conversation.ts";

/**
 * THE PAGE (docs/design/2026-12-11-dsh-desktop-plugin.md "The page"): 「Haiyo」 in the sidebar (`sidebar.panellist`) and its page (the
 * keyed `main` slot). Not connected: 「连接 Haiyo」 → the 配对码 from Haiyo's web card → six digits to compare → connected. Connected:
 * 在线 / 离线, the route in use with a picker, answers today, 「打开 Haiyo」, 「在这台电脑上断开」; under that strip, per Agent, the
 * desk session's button (docs/design/2026-12-12-dsh-native-session.md: 「在这里和 {name} 聊天」 opens a native conversation of DSH's
 * own — with what it means said next to it, and the turns not yet on Haiyo counted), then the owner's own chat with the Agent
 * (docs/design/2026-12-11-dsh-plugin-own-chat.md: read and written through the worker's two signed requests, polled while in view; a row
 * said at the desk marked so), one plain line at the foot. It holds no owner login. Every call goes to the plugin's Host half over DSH's
 * connection (`/api/haiyo/<name>`). React from the host's module table; theme tokens only; nothing added to `document.body`. An Agent is
 * named, never 「它」.
 */

const h = createElement;
const PANEL = "haiyo-dsh";

export const name = "haiyo-dsh-client";
/** Required: what the page cannot be without. DSH's workspace is not among them (looked up when used: `workspaceNow`). */
export const inject = ["slots", "connection"];

interface RpcResult {
  ok: boolean;
  value?: unknown;
  error?: { code?: string };
}
interface Connection {
  rpc: { call(channel: string, endpoint: string, payload: unknown, signal?: AbortSignal): Promise<RpcResult> };
}
interface Route {
  provider: string;
  model: string;
}
interface Status {
  connected: boolean;
  online: boolean;
  route: Route | null;
  answersToday: number;
  site: string;
  notice: "revoked" | "replaced" | "too_old" | "product" | null;
}
interface Routes {
  providers: Array<{ id: string; name: string; models: Array<{ id: string; name: string }> }>;
  fallback: Route | null;
}

/** DSH's workspace of the page: what opens a session in the native conversation window. */
interface Workspace {
  openSession?: (sessionId: string) => unknown;
}
/** The page's context as DSH hands it: services not injected are reached through `get`. */
interface Services {
  get?: (name: string) => unknown;
}

let connection: Connection | undefined;
let services: Services | undefined;
/** DSH's workspace service as an optional injection handed it (a second way in beside `get`: whichever the host version offers). */
let injectedWorkspace: Workspace | undefined;

/**
 * DSH's workspace, looked up when the desk's button is pressed — never required: the page, the pairing and the chat load without it. Absent
 * (another version of the app), or failing to be looked up: none, and the button says this version cannot.
 */
function workspaceNow(): Workspace | undefined {
  if (injectedWorkspace !== undefined) return injectedWorkspace;
  try {
    const w = services?.get?.("uiWorkspace");
    return typeof w === "object" && w !== null ? (w as Workspace) : undefined;
  } catch {
    return undefined;
  }
}

/** One call of the plugin's Host half; its value, or a thrown code. */
async function call<T>(endpoint: string, payload: Record<string, unknown> = {}): Promise<T> {
  const c = connection;
  if (c === undefined) throw new Error("no-connection");
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 30_000);
  try {
    const r = await c.rpc.call("/api", `haiyo/${endpoint}`, payload, abort.signal);
    if (r?.ok !== true) throw new Error(r?.error?.code ?? "failed");
    return r.value as T;
  } finally {
    clearTimeout(timer);
  }
}

// ---- words -------------------------------------------------------------------------------------------------------------------------

const SAY = {
  loading: "正在读取…",
  notReady: "插件还没准备好，请稍后再打开这一页。",
  connect: "连接 Haiyo",
  where: "在 Haiyo 上点「连接 Agent」，选 DeepSeek Harness，网页上会给你一个配对码。",
  codeHint: "配对码（8 位字母和数字）",
  next: "下一步",
  cancel: "取消",
  compare: (check: string) => `请在 Haiyo 网页上核对：网页上显示的数字应该是 ${check}。一样的话，在网页上点「确认」。`,
  waiting: "等待你在网页上确认…",
  why: {
    bad_code: "配对码是 8 位字母和数字，请对照网页再输入一次。",
    not_found: "这个配对码不能用（可能输错了，或已经过期、被用过）。请对照网页再输入一次；网页上的配对码过期了，就在网页上重新获取。",
    check_mismatch: "两边的核对数字对不上，为了安全这次没有连接。请在 Haiyo 上重新点「连接 Agent」。",
    unreachable: "连不上 Haiyo。请检查网络，再试一次。",
    not_private: "这台电脑的连接钥匙没法设成只有你能读，所以这次没有连接。",
    void: "这次连接已取消。要再连接，请在 Haiyo 上重新点「连接 Agent」。",
    expired: "配对码已过期。请在 Haiyo 上重新点「连接 Agent」，用新的配对码。",
    paired_other: "Haiyo 上选的不是 DeepSeek Harness，为了安全这次没有连接。请在 Haiyo 上重新点「连接 Agent」，选 DeepSeek Harness。",
    other: "这次没有连接成功，请再试一次。",
  } as Record<string, string>,
  notice: {
    revoked: "这台电脑和 Haiyo 的连接已经失效（可能在网页上断开了）。要再连接，请点「连接 Haiyo」。",
    replaced: "这个连接已停止。请点「在这台电脑上断开」，再重新连接。",
    product: "这个连接已停止。请点「在这台电脑上断开」，再重新连接。",
    too_old: "这个插件版本太旧了，请更新后再用。",
  } as Record<string, string>,
  online: "在线",
  offline: "离线",
  route: "回答用的模型线路",
  routeNone: "还没有可用的模型线路",
  answers: (n: number) => `今天回答了 ${n} 次`,
  open: "打开 Haiyo",
  // One line at the foot: true of every Agent here — with several, none is named.
  footer: (name: string | null) =>
    `别人在 Haiyo 上找${name === null ? "你的 Agent" : ` ${name}`}，用不了这台电脑的任何工具和文件；别人的话先成为留言，由你放行。回答由你在这里选的模型线路生成；你装的其他插件能看到这些调用`,
  desk: {
    start: (name: string) => `在这里和 ${name} 聊天`,
    starting: "正在打开…",
    about: (name: string) =>
      `${name} 在这里能用这台电脑上的工具和文件。你在这里说的话和 ${name} 最后的回答会同步到 Haiyo，回答里引用的文件内容也在其中；过程不会。这段对话由 DeepSeek Harness 按你在那里的设置保管。`,
    // Under an Agent's own button, unnamed; for an Agent not listed here, named as this computer kept it (else 「你的 Agent」).
    waiting: (n: number, name?: string | null) => (name === undefined ? `有 ${n} 轮对话还没同步到 Haiyo` : `有 ${n} 轮和${name === null ? "你的 Agent " : ` ${name} `}的对话还没同步到 Haiyo`),
    stuck: (n: number, name?: string | null) => (name === undefined ? `有 ${n} 轮对话只留在了 DeepSeek Harness` : `有 ${n} 轮和${name === null ? "你的 Agent " : ` ${name} `}的对话只留在了 DeepSeek Harness`),
    writeFailed: "同步记录读写失败，对话暂时只留在 DeepSeek Harness",
    unopened: "这段对话已经建好，但没能打开",
    reopen: "再打开一次",
    over: (name: string) => `下面是你和 ${name} 在 Haiyo 上的整段聊天。从下面的输入框发消息，${name} 只聊天。`,
    badge: "在 DeepSeek Harness",
    why: (why: unknown, name: string): string => {
      switch (why) {
        case "unavailable":
          return "暂时连不上 Haiyo，稍后再试";
        case "limited":
          return "点得太快了，稍等一下再试";
        case "not_allowed":
        case "gone":
          return "请在 Haiyo 里重新连接，并允许在 DeepSeek Harness 里聊天";
        case "account":
          return "请先在 Haiyo 网页上登录处理一下账号";
        case "paused":
          return `${name} 在 Haiyo 上暂停了，恢复后再试`;
        case "no_service":
          return "这个版本的 DeepSeek Harness 不支持";
        case "write":
          return "没能在这台电脑上保存，请再试一次";
        case "create":
        case "section":
        case "rename":
          return "DeepSeek Harness 没能新建这段对话，请再试一次";
        default:
          return "这次没能开始，请再试一次";
      }
    },
  },
  disconnect: "在这台电脑上断开",
  disconnectAsk: "断开后，这个 Agent 在 Haiyo 里会显示不在线；要再用，需要重新配对。确定断开吗？",
  disconnectYes: "断开",
  chat: {
    none: "重新配对后可以在这里聊天",
    pick: "选择 Agent",
    earlier: "更早的消息",
    box: (name: string) => `发消息给 ${name}`,
    send: "发送",
    retry: "重试",
    remove: "移除",
    note: {
      closed: "这台电脑现在不能查看这个对话了。请在 Haiyo 里重新连接。",
      account: "请先在 Haiyo 网页上登录处理一下账号",
      away: "暂时连不上 Haiyo，稍后会自动重试",
    },
    failed: {
      unavailable: "没发出去",
      not_allowed: "没发出去",
      limited: "发得太快了，稍等一下再发",
      invalid: "这条消息发不了",
      account: "请先在 Haiyo 网页上登录处理一下账号",
    } satisfies Record<Refusal, string>,
  },
};

// ---- look (theme tokens only) ------------------------------------------------------------------------------------------------------

const token = (name: string, fallback: string): string => `var(--dsw-alias-${name}, ${fallback})`;
const LOOK = {
  // The page takes the whole window, as the app's own conversation page does (the owner, 2026-12-12): its height is what is left under
  // it (`useFill`), a centred column of the app's own measure, the status in one strip on top, the messages filling the middle and
  // scrolling there, the box held at the bottom.
  page: { padding: "18px 32px 12px", boxSizing: "border-box", display: "flex", flexDirection: "column", color: token("label-primary", "inherit"), fontSize: 14, lineHeight: 1.7 },
  column: { width: "100%", maxWidth: 880, margin: "0 auto", flex: 1, minHeight: 0, display: "flex", flexDirection: "column" },
  fill: { flex: 1, minHeight: 0, display: "flex", flexDirection: "column" },
  head: { display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap", margin: "0 0 8px" },
  headTitle: { fontSize: 18, fontWeight: 600, margin: 0 },
  headEnd: { marginLeft: "auto", display: "flex", alignItems: "center", gap: 14 },
  status: { display: "flex", alignItems: "center", gap: 6 },
  small: { fontSize: 13, color: token("label-secondary", "inherit") },
  foot: { fontSize: 12, lineHeight: 1.5, textAlign: "center", color: token("label-tertiary", "#999"), margin: "8px 0 0" },
  title: { fontSize: 20, fontWeight: 600, margin: "0 0 16px" },
  row: { display: "flex", alignItems: "center", gap: 8, margin: "0 0 14px", flexWrap: "wrap" },
  muted: { color: token("label-secondary", "inherit"), margin: "0 0 14px" },
  error: { color: token("state-error-primary", "#d93025"), margin: "0 0 14px" },
  primary: {
    // Fixed colours, not theme tokens: found live 2026-12-11, a theme whose brand token is white left the label white on white.
    background: "#4d6bfe",
    color: "#fff",
    border: "none",
    borderRadius: 8,
    padding: "6px 16px",
    fontSize: 14,
    cursor: "pointer",
  },
  plain: {
    background: "transparent",
    color: token("label-primary", "inherit"),
    border: `1px solid ${token("border-l2", "rgba(127,127,127,.35)")}`,
    borderRadius: 8,
    padding: "6px 16px",
    fontSize: 14,
    cursor: "pointer",
  },
  field: {
    background: token("bg-layer-2", "transparent"),
    color: token("label-primary", "inherit"),
    border: `1px solid ${token("border-l2", "rgba(127,127,127,.35)")}`,
    borderRadius: 8,
    padding: "6px 10px",
    fontSize: 14,
    minWidth: 220,
  },
  check: { fontSize: 28, fontWeight: 600, letterSpacing: 6, margin: "0 0 10px" },
  dot: (on: boolean) => ({ width: 8, height: 8, borderRadius: 4, background: on ? token("state-success-primary", "#1e8e3e") : token("label-tertiary", "#999") }),
  link: { color: token("brand-primary", "#4d6bfe") },
  list: { flex: 1, minHeight: 0, overflowY: "auto", padding: "8px 4px 8px 0" },
  earlier: { textAlign: "center", margin: "0 0 8px" },
  message: { margin: "0 0 14px" },
  // The owner's own words: a bubble on the right, as in the app's own conversations.
  mine: { margin: "0 0 14px", display: "flex", flexDirection: "column", alignItems: "flex-end" },
  bubble: { maxWidth: "78%", padding: "8px 14px", borderRadius: 16, background: token("bg-layer-2", "rgba(127,127,127,.18)") },
  composer: { display: "flex", alignItems: "flex-end", gap: 10, padding: "10px 12px", borderRadius: 16, border: `1px solid ${token("border-l2", "rgba(127,127,127,.35)")}`, background: token("bg-layer-1", "rgba(127,127,127,.12)") },
  who: { fontWeight: 600 },
  time: { marginLeft: 8, fontSize: 12, color: token("label-tertiary", "#999") },
  // The desk: per Agent, the button and, beside it, small, what it means.
  deskRow: { display: "flex", alignItems: "center", gap: 12, margin: "2px 0 6px" },
  deskButton: { flexShrink: 0, whiteSpace: "nowrap" },
  deskAbout: { flex: 1, minWidth: 0, fontSize: 12, lineHeight: 1.5, color: token("label-secondary", "inherit") },
  deskLine: { fontSize: 12, color: token("label-secondary", "inherit"), margin: "0 0 6px" },
  over: { fontSize: 12, color: token("label-tertiary", "#999"), margin: "6px 0 2px" },
  badge: { marginLeft: 6, padding: "0 6px", fontSize: 11, borderRadius: 6, border: `1px solid ${token("border-l2", "rgba(127,127,127,.35)")}`, color: token("label-secondary", "inherit") },
  text: { whiteSpace: "pre-wrap", wordBreak: "break-word" },
  files: { fontSize: 13, color: token("label-secondary", "inherit"), wordBreak: "break-word" },
  pending: { opacity: 0.55 },
  failed: { display: "flex", alignItems: "center", gap: 10, fontSize: 13, color: token("state-error-primary", "#d93025") },
  note: { fontSize: 13, color: token("label-secondary", "inherit"), margin: "0 0 10px" },
  quiet: {
    background: "transparent",
    border: "none",
    padding: 0,
    fontSize: 13,
    color: token("label-secondary", "inherit"),
    textDecoration: "underline",
    cursor: "pointer",
  },
  box: {
    background: "transparent",
    color: token("label-primary", "inherit"),
    border: "none",
    outline: "none",
    padding: "4px 2px",
    fontSize: 14,
    fontFamily: "inherit",
    lineHeight: 1.6,
    flex: 1,
    minWidth: 0,
    boxSizing: "border-box",
    resize: "none",
    display: "block",
  },
};

/** What `useFill` measures: the page's own element. */
interface Box {
  getBoundingClientRect?: () => { top: number };
}
/**
 * The page's height: the window's, less what is above the page — measured, since the host's slot gives the page no height of its own.
 * Unknown (no window, another host): null, and the page is as tall as what is in it.
 */
function useFill(): [{ current: Box | null }, number | null] {
  const ref = useRef<Box | null>(null);
  const [height, setHeight] = useState<number | null>(null);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    const measure = (): void => {
      const top = ref.current?.getBoundingClientRect?.().top;
      if (typeof top === "number" && typeof window.innerHeight === "number") setHeight(Math.max(360, Math.floor(window.innerHeight - top)));
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);
  return [ref, height];
}
/** The fixed-colour button (`LOOK.primary`), faded while it cannot be pressed. */
const primaryWhen = (on: boolean) => ({ ...LOOK.primary, opacity: on ? 1 : 0.5, cursor: on ? "pointer" : "default" });

// ---- the page ----------------------------------------------------------------------------------------------------------------------

function HaiyoIcon(props: { size?: number }) {
  const size = props.size ?? 16;
  return h(
    "svg",
    { width: size, height: size, viewBox: "0 0 24 24", fill: "none", "aria-hidden": true },
    h("path", { d: "M5 5.5A2.5 2.5 0 0 1 7.5 3h9A2.5 2.5 0 0 1 19 5.5v7a2.5 2.5 0 0 1-2.5 2.5H11l-4 3.5V15h0.5A2.5 2.5 0 0 1 5 12.5z", stroke: "currentColor", strokeWidth: 1.6, strokeLinejoin: "round" }),
    h("path", { d: "M9.5 7v5M14.5 7v5M9.5 9.5h5", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round" }),
  );
}

function HaiyoPage() {
  const [status, setStatus] = useState<Status | null>(null);
  const [broken, setBroken] = useState(false);
  const refresh = useCallback(() => {
    call<Status>("status").then(
      (s) => {
        setStatus(s);
        setBroken(false);
      },
      () => setBroken(true),
    );
  }, []);
  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 5_000);
    return () => clearInterval(timer);
  }, [refresh]);
  const [page, height] = useFill();
  const title = h("h1", { style: LOOK.title }, "Haiyo");
  const body =
    status === null
      ? [title, h("p", { style: LOOK.muted }, broken ? SAY.notReady : SAY.loading)]
      : status.connected
        ? [h(Connected, { status, refresh })] // its own strip carries the title
        : [title, h(NotConnected, { status, refresh })];
  return h("div", { ref: page, style: { ...LOOK.page, ...(height === null ? {} : { height }) } }, h("div", { style: LOOK.column }, ...body));
}

type Step = { at: "start" } | { at: "code" } | { at: "compare"; check: string };

function NotConnected(props: { status: Status; refresh: () => void }) {
  const [step, setStep] = useState<Step>({ at: "start" });
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [why, setWhy] = useState<string | null>(null);

  // Comparing: the pairing's state, asked every 2 s until it is decided.
  useEffect(() => {
    if (step.at !== "compare") return;
    let live = true;
    const ask = (): void => {
      call<{ state: string; why?: string }>("pair-status").then(
        (p) => {
          if (!live) return;
          if (p.state === "connected") return props.refresh();
          if (p.state === "waiting" || p.state === "idle") return;
          setWhy(p.state === "failed" ? (p.why ?? "other") : p.state);
          setStep({ at: "code" });
        },
        () => {},
      );
    };
    const timer = setInterval(ask, 2_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [step]);

  const submit = (): void => {
    if (busy) return;
    setBusy(true);
    setWhy(null);
    call<{ ok: boolean; check?: string; why?: string }>("pair-start", { code }).then(
      (r) => {
        setBusy(false);
        if (r.ok && typeof r.check === "string") {
          setCode("");
          setStep({ at: "compare", check: r.check });
        } else setWhy(r.why ?? "other");
      },
      () => {
        setBusy(false);
        setWhy("unreachable");
      },
    );
  };

  const whyLine = why === null ? null : h("p", { style: LOOK.error }, SAY.why[why] ?? SAY.why.other);
  if (step.at === "start") {
    const notice = props.status.notice === null ? null : (SAY.notice[props.status.notice] ?? null);
    return h(
      "div",
      null,
      notice === null ? null : h("p", { style: LOOK.muted }, notice),
      // Not connected (any more): what the desk still holds here is said all the same — that is when it matters.
      h(Desk, { agents: [] }),
      h("button", { type: "button", style: LOOK.primary, onClick: () => setStep({ at: "code" }) }, SAY.connect),
    );
  }
  if (step.at === "code") {
    return h(
      "div",
      null,
      h("p", { style: LOOK.muted }, SAY.where),
      whyLine,
      h(
        "div",
        { style: LOOK.row },
        h("input", {
          style: LOOK.field,
          value: code,
          placeholder: SAY.codeHint,
          autoFocus: true,
          spellCheck: false,
          autoComplete: "off",
          maxLength: 20,
          onChange: (e: { target: { value: string } }) => setCode(e.target.value),
          onKeyDown: (e: { key: string }) => {
            if (e.key === "Enter") submit();
          },
        }),
        h("button", { type: "button", style: LOOK.primary, disabled: busy || code.trim() === "", onClick: submit }, SAY.next),
        h("button", { type: "button", style: LOOK.plain, onClick: () => (setWhy(null), setStep({ at: "start" })) }, SAY.cancel),
      ),
    );
  }
  return h("div", null, h("p", { style: LOOK.check }, step.check), h("p", { style: LOOK.muted }, SAY.compare(step.check)), h("p", { style: LOOK.muted }, SAY.waiting));
}

function Connected(props: { status: Status; refresh: () => void }) {
  const { status } = props;
  const [routes, setRoutes] = useState<Routes | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    call<Routes>("routes").then(
      (r) => live && setRoutes(r),
      () => live && setRoutes({ providers: [], fallback: null }),
    );
    return () => {
      live = false;
    };
  }, []);

  const current = status.route ?? routes?.fallback ?? null;
  const options: Array<{ value: string; label: string; route: Route; group: string }> = [];
  for (const p of routes?.providers ?? []) {
    for (const m of p.models) options.push({ value: `${p.id}\n${m.id}`, label: m.name, route: { provider: p.id, model: m.id }, group: p.name });
  }
  const currentValue = current === null ? "" : `${current.provider}\n${current.model}`;
  if (current !== null && !options.some((o) => o.value === currentValue)) {
    options.unshift({ value: currentValue, label: `${current.provider} · ${current.model}`, route: current, group: "" });
  }
  const groups = [...new Set(options.map((o) => o.group))];
  const pick = (value: string): void => {
    const chosen = options.find((o) => o.value === value);
    if (chosen === undefined || busy) return;
    setBusy(true);
    call("set-route", { provider: chosen.route.provider, model: chosen.route.model }).then(
      () => {
        setBusy(false);
        props.refresh();
      },
      () => setBusy(false),
    );
  };
  // Asked once more before it is done: a disconnect here needs a new pairing to undo (found live: pressed by mistake).
  const [asking, setAsking] = useState(false);
  const disconnect = (): void => {
    if (busy) return;
    setAsking(false);
    setBusy(true);
    call("disconnect").then(
      () => {
        setBusy(false);
        props.refresh();
      },
      () => setBusy(false),
    );
  };

  const notice = status.notice === null ? null : (SAY.notice[status.notice] ?? null);
  const picker =
    options.length === 0
      ? h("span", { style: { color: token("label-secondary", "inherit") } }, routes === null ? SAY.loading : SAY.routeNone)
      : h(
          "select",
          { style: LOOK.field, value: currentValue, disabled: busy, onChange: (e: { target: { value: string } }) => pick(e.target.value) },
          ...groups.map((g) => {
            const items = options.filter((o) => o.group === g).map((o) => h("option", { key: o.value, value: o.value }, o.label));
            return g === "" ? items : h("optgroup", { key: g, label: g }, ...items);
          }),
        );
  return h(
    "div",
    { style: LOOK.fill },
    // One strip: what the page is, whether it is on, the route, today's count; to the right, Haiyo's web and the way out.
    h(
      "div",
      { style: LOOK.head },
      h("h1", { style: LOOK.headTitle }, "Haiyo"),
      h("span", { style: LOOK.status }, h("span", { style: LOOK.dot(status.online) }), h("span", null, status.online ? SAY.online : SAY.offline)),
      h("span", { style: LOOK.status }, h("span", { style: LOOK.small }, SAY.route), picker),
      h("span", { style: LOOK.small }, SAY.answers(status.answersToday)),
      h(
        "span",
        { style: LOOK.headEnd },
        h("a", { href: status.site, target: "_blank", rel: "noreferrer", style: { ...LOOK.link, fontSize: 13 } }, SAY.open),
        asking ? null : h("button", { type: "button", style: LOOK.quiet, disabled: busy, onClick: () => setAsking(true) }, SAY.disconnect),
      ),
    ),
    notice === null ? null : h("p", { style: LOOK.muted }, notice),
    asking
      ? h(
          "div",
          null,
          h("p", { style: { margin: "0 0 10px" } }, SAY.disconnectAsk),
          h("div", { style: LOOK.row }, h("button", { type: "button", style: LOOK.primary, disabled: busy, onClick: disconnect }, SAY.disconnectYes), h("button", { type: "button", style: LOOK.plain, onClick: () => setAsking(false) }, SAY.cancel)),
        )
      : null,
    // The desk, the chat, and the line at the foot (which names the Agent when there is one: the chat knows them).
    h("div", { style: LOOK.fill }, h(Chat, null)),
  );
}

// ---- the owner's own chat ----------------------------------------------------------------------------------------------------------

/** Whether the page is in view (a page out of view asks nothing). */
const inView = (): boolean => typeof document === "undefined" || document.visibilityState !== "hidden";

/** `fn` whenever the page comes back into view; returns how to stop. */
function onBackInView(fn: () => void): () => void {
  if (typeof document === "undefined" || typeof document.addEventListener !== "function") return () => {};
  const listener = (): void => {
    if (inView()) fn();
  };
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
}

/** The Agents this computer may chat with: unknown until a list came back, and how asking for it fares meanwhile. */
interface Agents {
  list: ChatAgent[] | null;
  fails: number;
  why: Refusal | null;
}

/**
 * The chat under the status lines. The Agents this computer may chat with are asked when the page opens (and again while that fails):
 * none → one line; one → its chat; several → a picker above it. The chat is keyed by its Agent: another pick starts afresh — the old
 * one's rows, its messages on their way and its timers go with it (as they do when the connection goes and this page with it).
 */
function Chat() {
  const [agents, setAgents] = useState<Agents>({ list: null, fails: 0, why: null });
  const [picked, setPicked] = useState("");
  useEffect(() => {
    let live = true;
    let asking = false;
    let known = false;
    const ask = (): void => {
      if (!live || known || asking) return;
      asking = true;
      call<unknown>("chat-read", {})
        .then(
          (v) => {
            if (!live) return;
            const r = readOutcome(v);
            // `not_allowed`: no connection here may chat — as when none is granted (a new pairing grants it).
            if (r.ok || r.why === "not_allowed") {
              // (review 2026-12-11) Settled only once an Agent is there: with none, the next tick asks again — an Agent made, or
              // granted, after this page opened is found without reopening it.
              known = r.ok && r.value.agents.length > 0;
              setAgents({ list: r.ok ? r.value.agents : [], fails: 0, why: null });
            } else setAgents((a) => ({ ...a, fails: a.fails + 1, why: r.why }));
          },
          () => {
            if (live) setAgents((a) => ({ ...a, fails: a.fails + 1, why: "unavailable" }));
          },
        )
        .catch(() => {})
        .then(() => void (asking = false));
    };
    ask();
    const timer = setInterval(() => inView() && ask(), POLL_MS);
    const stop = onBackInView(ask);
    return () => {
      live = false;
      clearInterval(timer);
      stop();
    };
  }, []);

  const alone = { ...LOOK.muted, margin: "18px 0 0" };
  const list = agents.list;
  const foot = h("div", { style: LOOK.foot }, SAY.footer(list !== null && list.length === 1 ? list[0]!.name : null));
  const body = (): unknown => {
    // (No Agent to chat with from here: the desk's counts are still shown — this computer's own record, named as it kept them.)
    if (list === null) {
      if (agents.why === "account") return [h(Desk, { key: "desk", agents: [] }), h("p", { key: "why", style: alone }, SAY.chat.note.account)];
      return [h(Desk, { key: "desk", agents: [] }), agents.fails >= FAILS_SAID ? h("p", { key: "why", style: alone }, SAY.chat.note.away) : null];
    }
    if (list.length === 0) return [h(Desk, { key: "desk", agents: [] }), h("p", { key: "why", style: alone }, SAY.chat.none)];
    const current = list.find((a) => a.agentId === picked) ?? list[0]!;
    return h(
      "div",
      { style: LOOK.fill },
      // Every Agent the chat lists may be talked with at the desk (the site lists only bindings whose grant covers both).
      h(Desk, { key: "desk", agents: list }),
      list.length > 1
        ? h(
            "div",
            { style: { margin: "0 0 10px" } },
            h(
              "select",
              { style: LOOK.field, value: current.agentId, "aria-label": SAY.chat.pick, onChange: (e: { target: { value: string } }) => setPicked(e.target.value) },
              ...list.map((a) => h("option", { key: a.agentId, value: a.agentId }, a.name)),
            ),
          )
        : null,
      h(Conversation, { key: current.agentId, agentId: current.agentId, name: current.name }),
    );
  };
  return h("div", { style: LOOK.fill }, h("div", { style: LOOK.fill }, body()), foot);
}

/** How often the desk's counts are asked while the page is open and in view. */
const DESK_POLL_MS = 5_000;

/** `desk-status` as the page reads it: per Agent, its counts, and the name this computer kept for it (anything missing is none). */
interface DeskStatus {
  remote?: { enabled: string[]; mode: "ask" | "full" | null };
  agents?: Record<string, { waiting?: unknown; stuck?: unknown } | undefined>;
  names?: Record<string, unknown>;
  writeFailed?: unknown;
}
const countOf = (v: unknown): number => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : 0);

/**
 * The desk (docs/design/2026-12-12-dsh-native-session.md "Step 1, as the owner meets it"): per Agent the chat lists, 「在这里和 {name}
 * 聊天」 — a native conversation of DeepSeek Harness made and opened in its own window — with, beside it, what that means; under it, the
 * turns that wait to be on Haiyo and those that stayed only in DeepSeek Harness. The counts of an Agent NOT listed (disconnected, deleted,
 * its grant withdrawn — exactly when they matter) are shown too, named as this computer kept it. The session is opened by the app's own
 * workspace, asked for when the button is pressed: an empty session is not listed in the sidebar (measured), so this page is the way in —
 * without that service nothing is made at all; when it would not open the session made, 「再打开一次」 opens that same one.
 */
function Desk(props: { agents: ChatAgent[] }) {
  const [counts, setCounts] = useState<DeskStatus | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [said, setSaid] = useState<{ agentId: string; text: string } | null>(null);
  /** A session made and remembered that the app did not open: opened again from here, never made twice. */
  const [unopened, setUnopened] = useState<{ agentId: string; sessionId: string } | null>(null);
  const live = useRef(true);
  const refresh = useCallback(() => {
    call<DeskStatus>("desk-status").then(
      (s) => {
        if (live.current) setCounts(s);
      },
      () => {},
    );
  }, []);
  useEffect(() => {
    live.current = true;
    refresh();
    const timer = setInterval(() => inView() && refresh(), DESK_POLL_MS);
    const stop = onBackInView(refresh);
    return () => {
      live.current = false;
      clearInterval(timer);
      stop();
    };
  }, [refresh]);

  /** `sessionId` opened in the app's own window; when it would not, kept to be opened again from here. */
  const show = (w: Workspace, agentId: string, sessionId: string): void => {
    Promise.resolve()
      .then(() => w.openSession!(sessionId))
      .then(
        () => {
          if (live.current) setUnopened(null);
        },
        () => {
          if (live.current) setUnopened({ agentId, sessionId });
        },
      );
  };

  const open = (a: ChatAgent): void => {
    if (busy !== null) return;
    const w = workspaceNow();
    if (typeof w?.openSession !== "function") return setSaid({ agentId: a.agentId, text: SAY.desk.why("no_service", a.name) });
    setBusy(a.agentId);
    setSaid(null);
    setUnopened(null);
    call<{ ok?: unknown; sessionId?: unknown; why?: unknown }>("desk-start", { agentId: a.agentId }).then(
      (r) => {
        if (!live.current) return;
        setBusy(null);
        refresh();
        if (r?.ok !== true || typeof r.sessionId !== "string") return setSaid({ agentId: a.agentId, text: SAY.desk.why(r?.why, a.name) });
        show(w, a.agentId, r.sessionId);
      },
      () => {
        if (!live.current) return;
        setBusy(null);
        setSaid({ agentId: a.agentId, text: SAY.desk.why("unavailable", a.name) });
      },
    );
  };
  const toggle = async (a: ChatAgent, enabled: boolean): Promise<void> => {
    if (busy !== null) return;
    setBusy(a.agentId);
    setSaid(null);
    const reply = await call<{ ok: boolean }>("desk-switch", { agentId: a.agentId, enabled }).catch(() => null);
    if (!live.current) return;
    setBusy(null);
    refresh();
    // An off is this computer's at once; only telling the site can wait (the plugin keeps trying). Say no more than that.
    if (!reply?.ok) setSaid({ agentId: a.agentId, text: enabled ? "还没能打开，请稍后再试。" : "这台电脑已不再接手机和网页的新消息；还没能告诉 Haiyo，会自动再试。" });
  };
  const reopen = (): void => {
    const w = workspaceNow();
    if (unopened !== null && typeof w?.openSession === "function") show(w, unopened.agentId, unopened.sessionId);
  };

  // (React 19 warns about a `key` that is given as undefined: leave it out when there is none.)
  const line = (text: string, key?: string) => h("p", key === undefined ? { style: LOOK.deskLine } : { key, style: LOOK.deskLine }, text);
  const rows = props.agents.map((a) => {
    const c = counts?.agents?.[a.agentId];
    const waiting = countOf(c?.waiting);
    const stuck = countOf(c?.stuck);
    return h(
      "div",
      { key: a.agentId },
      h(
        "div",
        { style: LOOK.deskRow },
        h("button", { type: "button", style: { ...primaryWhen(busy === null), ...LOOK.deskButton }, disabled: busy !== null, onClick: () => open(a) }, busy === a.agentId ? SAY.desk.starting : SAY.desk.start(a.name)),
        h("span", { style: LOOK.deskAbout }, SAY.desk.about(a.name)),
      ),
      h("label", { style: LOOK.deskLine },
        h("input", { type: "checkbox", role: "switch", checked: counts?.remote?.enabled.includes(a.agentId) ?? false,
          disabled: busy !== null || counts === null, onChange: (e: { target: { checked: boolean } }) => void toggle(a, e.target.checked) }),
        `让手机和网页也能让 ${a.name} 在这台电脑上干活`),
      line(counts?.remote?.mode === "full" ? `现在 ${a.name} 不问就能做任何事` : counts?.remote?.mode === "ask" ? "现在有些操作会先问你" : "还没读到 DeepSeek Harness 的权限设置。"),
      waiting > 0 ? line(SAY.desk.waiting(waiting)) : null,
      stuck > 0 ? line(SAY.desk.stuck(stuck)) : null,
      said?.agentId === a.agentId ? h("p", { style: { ...LOOK.error, margin: "0 0 6px" } }, said.text) : null,
      unopened?.agentId === a.agentId
        ? h("div", { style: LOOK.row }, h("span", { style: LOOK.small }, SAY.desk.unopened), h("button", { type: "button", style: LOOK.plain, onClick: reopen }, SAY.desk.reopen))
        : null,
    );
  });
  // The Agents not listed here (no longer connected or granted): their counts, each named.
  const listed = new Set(props.agents.map((a) => a.agentId));
  const others = Object.entries(counts?.agents ?? {})
    .filter(([agentId]) => !listed.has(agentId))
    .flatMap(([agentId, c]) => {
      const kept = counts?.names?.[agentId];
      const name = typeof kept === "string" && kept !== "" ? kept : null;
      const waiting = countOf(c?.waiting);
      const stuck = countOf(c?.stuck);
      return [waiting > 0 ? line(SAY.desk.waiting(waiting, name), `${agentId}-w`) : null, stuck > 0 ? line(SAY.desk.stuck(stuck, name), `${agentId}-s`) : null];
    });
  return h("div", { style: { margin: "0 0 4px" } }, ...rows, ...others, counts?.writeFailed === true ? h("p", { style: { ...LOOK.error, margin: "0 0 6px" } }, SAY.desk.writeFailed) : null);
}

/** The chat's list element, as it is scrolled. */
interface Scroller {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

/**
 * One Agent's conversation: the newest rows when it opens, what is new every `POLL_MS` while the page is in view and at once after a
 * send, earlier ones on 「更早的消息」 (the view kept where it was); a list that stays at its bottom while the owner is there. A message
 * shows at once, faded, until it is read back as a row; failed, it stays with why and 重试 (the same transaction: never sent twice).
 */
function Conversation(props: { agentId: string; name: string }) {
  const { agentId, name } = props;
  // The conversation's data, changed only through `talk`. A ref, so the next poll reads what the last one brought at once.
  const data = useRef<Talk>(EMPTY_TALK);
  const [, rendered] = useState(0);
  const dispatch = useCallback((e: TalkEvent): void => {
    data.current = talk(data.current, e);
    rendered((n) => n + 1);
  }, []);
  const [draft, setDraft] = useState("");
  const [olderBusy, setOlderBusy] = useState(false);
  const live = useRef(true);
  const poll = useRef<() => void>(() => {});
  const list = useRef<Scroller | null>(null);
  const atBottom = useRef(true);
  const keep = useRef<{ height: number; top: number } | null>(null);
  const composing = useRef(false);

  useEffect(() => {
    live.current = true;
    let busy = false;
    let again = false;
    const once = (): void => {
      if (!live.current || data.current.closed) return;
      if (busy) return void (again = true);
      busy = true;
      const op = readOp(agentId, data.current);
      const mode = op.after === undefined ? "newest" : "after";
      call<unknown>("chat-read", op)
        .then(
          (v) => {
            if (!live.current) return;
            const r = readOutcome(v);
            dispatch(r.ok ? { type: "read", mode, rows: r.value.messages, older: r.value.older, latest: r.value.latest } : { type: "read-failed", why: r.why });
          },
          () => {
            if (live.current) dispatch({ type: "read-failed", why: "unavailable" });
          },
        )
        .catch(() => {})
        .then(() => {
          busy = false;
          if (again) {
            again = false;
            once();
          }
        });
    };
    poll.current = once;
    once();
    const timer = setInterval(() => inView() && once(), POLL_MS);
    const stop = onBackInView(once);
    return () => {
      live.current = false;
      clearInterval(timer);
      stop();
    };
  }, [agentId]);

  // After each render: earlier rows put in above keep the view where it was; else a list at its bottom stays there.
  useEffect(() => {
    const el = list.current;
    if (el === null) return;
    const k = keep.current;
    if (k !== null) {
      keep.current = null;
      el.scrollTop = el.scrollHeight - k.height + k.top;
    } else if (atBottom.current) el.scrollTop = el.scrollHeight;
  });
  const onScroll = (): void => {
    const el = list.current;
    if (el !== null) atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  };

  const earlier = (): void => {
    const oldest = data.current.rows[0]?.seq;
    if (olderBusy || oldest === undefined) return;
    setOlderBusy(true);
    call<unknown>("chat-read", { agentId, before: oldest })
      .then(
        (v) => {
          if (!live.current) return;
          setOlderBusy(false);
          const r = readOutcome(v);
          if (!r.ok) {
            if (r.why === "not_allowed") dispatch({ type: "read-failed", why: r.why });
            return;
          }
          const el = list.current;
          keep.current = el === null ? null : { height: el.scrollHeight, top: el.scrollTop };
          dispatch({ type: "older", rows: r.value.messages, older: r.value.older });
        },
        () => {
          if (live.current) setOlderBusy(false);
        },
      )
      .catch(() => {});
  };

  const deliver = (clientTxn: string, text: string): void => {
    call<unknown>("chat-send", { agentId, clientTxn, text })
      .then(
        (v) => {
          if (!live.current) return;
          const r = sendOutcome(v);
          if (!r.ok) return dispatch({ type: "send-failed", clientTxn, why: r.why });
          dispatch({ type: "sent", clientTxn, seq: r.value });
          poll.current();
        },
        () => {
          if (live.current) dispatch({ type: "send-failed", clientTxn, why: "unavailable" });
        },
      )
      .catch(() => {});
  };
  const send = (): void => {
    const t = data.current;
    if (draft.trim() === "" || sending(t) || t.closed) return;
    const clientTxn = newTxn();
    const text = draft;
    setDraft("");
    atBottom.current = true;
    dispatch({ type: "send", clientTxn, text });
    deliver(clientTxn, text);
  };
  const retry = (p: Pending): void => {
    if (sending(data.current) || data.current.closed) return;
    atBottom.current = true;
    dispatch({ type: "retry", clientTxn: p.clientTxn });
    deliver(p.clientTxn, p.text);
  };
  const remove = (p: Pending): void => dispatch({ type: "remove", clientTxn: p.clientTxn });

  const t = data.current;
  const now = new Date();
  const blocked = sending(t) || t.closed;
  const canSend = draft.trim() !== "" && !blocked;
  const note = readNote(t);
  return h(
    "div",
    { style: LOOK.fill },
    // What this list is: the one record on Haiyo, the desk's turns included — and what is sent from here is answered without this computer.
    h("p", { style: LOOK.over }, SAY.desk.over(name)),
    // Always there, rows or none: it is what holds the box at the bottom of the window.
    h(
      "div",
      { ref: list, style: LOOK.list, onScroll },
      t.older ? h("div", { style: LOOK.earlier }, h("button", { type: "button", style: LOOK.quiet, disabled: olderBusy, onClick: earlier }, olderBusy ? SAY.loading : SAY.chat.earlier)) : null,
      ...t.rows.map((r) => rowView(r, name, now)),
      ...t.pending.map((p) => pendingView(p, blocked, retry, remove)),
    ),
    note === null ? null : h("p", { style: LOOK.note }, SAY.chat.note[note]),
    h(
      "div",
      { style: LOOK.composer },
      h("textarea", {
        style: LOOK.box,
        rows: 2,
        value: draft,
        placeholder: SAY.chat.box(name),
        disabled: t.closed,
        onChange: (e: { target: { value: string } }) => setDraft(e.target.value),
        onCompositionStart: () => void (composing.current = true),
        onCompositionEnd: () => void (composing.current = false),
        onKeyDown: (e: Parameters<typeof isSendKey>[0] & { preventDefault(): void }) => {
          if (!isSendKey(e, composing.current)) return;
          e.preventDefault();
          send();
        },
      }),
      h("button", { type: "button", style: primaryWhen(canSend), disabled: !canSend, onClick: send }, SAY.chat.send),
    ),
  );
}

/**
 * A row: the owner's own in a bubble on the right, the Agent's under its name; when (and, for a row said at the desk, a small
 * 「在 DeepSeek Harness」 beside it), the text as written, its attachments by name.
 */
function rowView(r: ChatRow, name: string, now: Date) {
  const files = r.attachments.length === 0 ? null : h("div", { style: LOOK.files }, r.attachments.map((a) => `〔${a}〕`).join(" "));
  const desk = r.desk ? h("span", { style: LOOK.badge }, SAY.desk.badge) : null;
  if (r.from === "owner") {
    return h(
      "div",
      { key: `r${r.seq}`, style: LOOK.mine },
      h("div", { style: LOOK.bubble }, r.text === "" ? null : h("div", { style: LOOK.text }, r.text), files),
      h("div", null, h("span", { style: LOOK.time }, when(r.at, now)), desk),
    );
  }
  return h(
    "div",
    { key: `r${r.seq}`, style: LOOK.message },
    h("div", null, h("span", { style: LOOK.who }, name), h("span", { style: LOOK.time }, when(r.at, now)), desk),
    r.text === "" ? null : h("div", { style: LOOK.text }, r.text),
    files,
  );
}

/** One of the owner's messages on its way (faded); failed: why, and 重试 — or 移除 for one the site will never take. */
function pendingView(p: Pending, blocked: boolean, retry: (p: Pending) => void, remove: (p: Pending) => void) {
  const why = p.failed;
  const action =
    why === null || why === "not_allowed"
      ? null
      : why === "invalid"
        ? h("button", { type: "button", style: LOOK.quiet, onClick: () => remove(p) }, SAY.chat.remove)
        : h("button", { type: "button", style: LOOK.quiet, disabled: blocked, onClick: () => retry(p) }, SAY.chat.retry);
  return h(
    "div",
    { key: `p${p.clientTxn}`, style: LOOK.mine },
    h("div", { style: { ...LOOK.bubble, ...LOOK.pending } }, h("div", { style: LOOK.text }, p.text)),
    why === null ? null : h("div", { style: LOOK.failed }, h("span", null, SAY.chat.failed[why]), action),
  );
}

// ---- the plugin --------------------------------------------------------------------------------------------------------------------

interface Slots {
  inject(name: string, fn: () => unknown): unknown;
  register(entry: Record<string, unknown>, component: unknown): unknown;
}
interface ClientContext extends Services {
  slots: Slots;
  connection: Connection;
  effect(fn: () => () => void, label?: string): unknown;
  inject(names: string[], fn: (child: { slots: Slots }) => unknown): unknown;
}

/** One slot registration: an unknown slot (another host version) costs only itself. */
function seat(stops: Array<() => void>, register: () => unknown): void {
  try {
    const stop = register();
    if (typeof stop === "function") stops.push(stop as () => void);
  } catch {
    // this slot only
  }
}

export function apply(ctx: ClientContext): void {
  connection = ctx.connection;
  // (DSH's workspace is asked for only when the desk's button is pressed: `workspaceNow`.)
  services = ctx;
  // Optional, never required: a host without the service still gets the page (the button then says it is not supported).
  try {
    ctx.inject(["uiWorkspace"], (child) => {
      const w = (child as unknown as { uiWorkspace?: unknown }).uiWorkspace;
      if (typeof w === "object" && w !== null) injectedWorkspace = w as Workspace;
      return () => void (injectedWorkspace = undefined);
    });
  } catch {
    // no optional injection here: `get` is asked when the button is pressed
  }
  ctx.effect(() => {
    try {
      ctx.inject(["layout"], (page) => {
        const stops: Array<() => void> = [];
        const slots = page.slots;
        seat(stops, () => slots.inject("main", () => slots.register({ name: "main", key: PANEL }, HaiyoPage)));
        seat(stops, () => slots.inject("sidebar.panellist", () => slots.register({ name: "sidebar.panellist", id: PANEL, order: 20, label: "Haiyo" }, HaiyoIcon)));
        return () => {
          for (const stop of stops.reverse()) {
            try {
              stop();
            } catch {
              // gone already
            }
          }
        };
      });
    } catch {
      // no layout here: no page
    }
    return () => {};
  }, "haiyo-dsh-client.seats");
}
