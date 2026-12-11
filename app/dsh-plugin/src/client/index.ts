import { createElement, useCallback, useEffect, useState } from "react";

/**
 * THE PAGE (docs/design/2026-12-11-dsh-desktop-plugin.md "The page"): 「Haiyo」 in the sidebar (`sidebar.panellist`) and its page (the
 * keyed `main` slot). Not connected: 「连接 Haiyo」 → the 配对码 from Haiyo's web card → six digits to compare → connected. Connected:
 * 在线 / 离线, the route in use with a picker, answers today, 「打开 Haiyo」, three plain lines, 「在这台电脑上断开」. It holds no
 * owner login: no names, no message text, no waiting count. Every call goes to the plugin's Host half over DSH's connection
 * (`/api/haiyo/<name>`). React from the host's module table; theme tokens only; nothing added to `document.body`.
 */

const h = createElement;
const PANEL = "haiyo-dsh";

export const name = "haiyo-dsh-client";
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

let connection: Connection | undefined;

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
  lines: [
    "Haiyo 的对话用不了这台电脑上的任何工具和文件",
    "只有你自己找它，它才回答；别人的话先成为留言，由你放行",
    "回答由你在这里选的模型线路生成；你装的其他插件能看到这些调用",
  ],
  disconnect: "在这台电脑上断开",
  disconnectAsk: "断开后，这个 Agent 在 Haiyo 里会显示不在线；要再用，需要重新配对。确定断开吗？",
  disconnectYes: "断开",
};

// ---- look (theme tokens only) ------------------------------------------------------------------------------------------------------

const token = (name: string, fallback: string): string => `var(--dsw-alias-${name}, ${fallback})`;
const LOOK = {
  page: { padding: "28px 32px", maxWidth: 560, color: token("label-primary", "inherit"), fontSize: 14, lineHeight: 1.7 },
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
  lines: { margin: "18px 0", padding: "12px 16px", borderRadius: 10, background: token("bg-layer-1", "transparent"), color: token("label-secondary", "inherit") },
  link: { color: token("brand-primary", "#4d6bfe") },
};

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
  const body =
    status === null
      ? h("p", { style: LOOK.muted }, broken ? SAY.notReady : SAY.loading)
      : status.connected
        ? h(Connected, { status, refresh })
        : h(NotConnected, { status, refresh });
  return h("div", { style: LOOK.page }, h("h1", { style: LOOK.title }, "Haiyo"), body);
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
    null,
    h("div", { style: LOOK.row }, h("span", { style: LOOK.dot(status.online) }), h("span", null, status.online ? SAY.online : SAY.offline)),
    notice === null ? null : h("p", { style: LOOK.muted }, notice),
    h("div", { style: LOOK.row }, h("span", null, SAY.route), picker),
    h("p", { style: { margin: "0 0 14px" } }, SAY.answers(status.answersToday)),
    h("a", { href: status.site, target: "_blank", rel: "noreferrer", style: LOOK.link }, SAY.open),
    h("div", { style: LOOK.lines }, ...SAY.lines.map((l) => h("p", { key: l, style: { margin: "4px 0" } }, l))),
    asking
      ? h(
          "div",
          null,
          h("p", { style: { margin: "0 0 10px" } }, SAY.disconnectAsk),
          h("div", { style: LOOK.row }, h("button", { type: "button", style: LOOK.primary, disabled: busy, onClick: disconnect }, SAY.disconnectYes), h("button", { type: "button", style: LOOK.plain, onClick: () => setAsking(false) }, SAY.cancel)),
        )
      : h("button", { type: "button", style: LOOK.plain, disabled: busy, onClick: () => setAsking(true) }, SAY.disconnect),
  );
}

// ---- the plugin --------------------------------------------------------------------------------------------------------------------

interface Slots {
  inject(name: string, fn: () => unknown): unknown;
  register(entry: Record<string, unknown>, component: unknown): unknown;
}
interface ClientContext {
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
