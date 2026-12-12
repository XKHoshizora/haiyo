/**
 * What the plugin's two threads say to each other (docs/design/2026-12-11-dsh-desktop-plugin.md §5): the worker holds the key, the
 * socket and the run loop; the main thread of the DSH Host holds only the model call and the page's calls. Every message is plain data
 * (structured clone): ids, codes, counts, route names — and a run's own request and answer, which never reach a log.
 */

/** A model route of the owner's DSH: a registered provider and one of its models. */
export interface Route {
  provider: string;
  model: string;
}

/** One tool as the model is offered it (dsh-llm `ToolSchema`). */
export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** A content block as the model's stream assembles it (dsh-llm `ContentBlock`: text, reasoning, tool-call…). */
export type Block = { type: string; [field: string]: unknown };

/** One model request the worker asks for: DSH's `GenerateOptions` without the signal (the main thread owns it). */
export interface ModelRequest {
  provider: string;
  model: string;
  system: string;
  messages: unknown[];
  tools: ToolSchema[];
}

/**
 * One provider attempt's end, assembled on the main thread (`streamOnce`): the finish kind (`stop`, `tool-calls`, `max-tokens`,
 * `aborted`, `error`, or null when the stream ended without one), the failure's code only, the blocks in stream order, the adapter's
 * replay state (lossless JSON by dsh-llm's contract), the usage numbers.
 */
export interface ModelReply {
  finish: string | null;
  failure?: { code: string };
  blocks: Block[];
  replayState?: unknown;
  usage?: Record<string, number>;
}

/**
 * The page's calls (`/api/haiyo/<name>`); `chat-read` and `chat-send` are the owner's own chat (docs/design/2026-12-11-dsh-plugin-own-chat.md);
 * `desk-start` and `desk-status` the desk session (docs/design/2026-12-12-dsh-native-session.md), both answered on the main thread.
 */
export const PAGE_NAMES = ["status", "pair-start", "pair-status", "routes", "set-route", "disconnect", "chat-read", "chat-send", "desk-start", "desk-status", "desk-switch"] as const;
export type PageName = (typeof PAGE_NAMES)[number];

/** What the main thread asks the worker for the desk session (never the page: these have no route). */
export const DESK_NAMES = ["self", "turn", "exchange"] as const;
export type DeskName = (typeof DESK_NAMES)[number];

/** A page call's answer, as DSH's connection carries it (`server-response.result`). */
export type PageResult = { ok: true; value: unknown } | { ok: false; error: { code: string; message: string; details: Record<string, never> } };
export const pageOk = (value: unknown): PageResult => ({ ok: true, value });
export const pageFail = (code: string): PageResult => ({ ok: false, error: { code, message: code, details: {} } });

/** Worker → main thread. */
export type ToMain =
  | { op: "desk-wake"; agentId?: string }
  | { op: "llm"; id: number; options: ModelRequest }
  | { op: "abort"; id: number }
  | { op: "default-route"; id: number }
  | { op: "reply"; id: number; result: PageResult }
  | { op: "log"; level: "info" | "warn"; text: string };

/** Main thread → worker. A `desk` request is answered with `reply`, as a page call is. */
export type ToWorker =
  | ({ op: "llm-result"; id: number } & ModelReply)
  | { op: "default-route-result"; id: number; route: Route | null }
  | { op: "page"; id: number; name: PageName; payload: unknown }
  | { op: "desk"; id: number; name: DeskName; payload: unknown };

/** What the worker is started with. */
export interface WorkerConfig {
  /** The plugin's own folder under the DSH home. */
  dataDir: string;
  /** The paired site's origin (the patch row's `site`). */
  site: string;
}

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A route as stored or sent: two short names, or null. */
export function routeOf(v: unknown): Route | null {
  if (!isRecord(v)) return null;
  const { provider, model } = v;
  const name = (s: unknown): s is string => typeof s === "string" && s.length > 0 && s.length <= 200;
  return name(provider) && name(model) ? { provider, model } : null;
}

/**
 * The site's origin from the plugin's configuration: https, or http on this computer (a local site); an origin alone (no path, query or
 * user) — as the command-line connector takes `--site` (app/connector/src/main.ts `siteOf`). Null: not one.
 */
export function siteOf(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  try {
    const u = new URL(raw);
    const local = u.hostname === "127.0.0.1" || u.hostname === "localhost";
    if (!(u.protocol === "https:" || (u.protocol === "http:" && local)) || (u.pathname !== "/" && u.pathname !== "") || u.search !== "" || u.username !== "") return null;
    return u.origin;
  } catch {
    return null;
  }
}
