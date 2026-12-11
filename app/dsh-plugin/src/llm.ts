import { isRecord, routeOf, type Block, type ModelReply, type ModelRequest, type Route } from "./protocol.ts";

/**
 * THE MODEL CALL, on the Host's main thread (docs/design/2026-12-11-dsh-desktop-plugin.md §1): DSH's one supported way for a plugin to
 * call a model — `ctx.get('llm').stream({provider, model, system, messages, tools, signal})`, ONE provider attempt — assembled by hand
 * as the measured probe did (.work/dsh-probe/plugin/index.mjs `streamOnce`): blocks from `block-end` by index, the usage numbers, the
 * finish kind and its failure's code, the replay state from the finish chunk. Never throws: a stream that fails is an `error` finish
 * (`aborted` once its signal is). Nothing of a request or an answer is logged.
 */

/** The part of DSH's `LlmRuntime` this plugin uses. */
export interface LlmService {
  stream(options: Record<string, unknown>): AsyncIterable<unknown>;
  listProviders?(): unknown;
  listModels?(provider: string): unknown;
}

/** Deeply frozen, as the loop's own requests reach the adapters (dsh-llm: no listener or adapter rewrites them). */
function frozen<T>(v: T): T {
  if (typeof v === "object" && v !== null && !Object.isFrozen(v)) {
    for (const x of Object.values(v)) frozen(x);
    Object.freeze(v);
  }
  return v;
}

/** One provider attempt for `request`, assembled. */
export async function streamOnce(llm: LlmService, request: ModelRequest, signal: AbortSignal): Promise<ModelReply> {
  const blocks: Block[] = [];
  /** Text streamed into a block that was never closed (dsh-llm `BlockAssembler` assembles an open block from its deltas). */
  const open = new Map<number, string>();
  let finish: string | null = null;
  let failure: { code: string } | undefined;
  let replayState: unknown;
  let usage: Record<string, number> | undefined;
  try {
    const options = {
      provider: request.provider,
      model: request.model,
      system: request.system,
      messages: frozen(request.messages),
      tools: frozen(request.tools),
      signal,
    };
    for await (const chunk of llm.stream(options)) {
      if (!isRecord(chunk)) continue;
      const index = typeof chunk.index === "number" && Number.isSafeInteger(chunk.index) && chunk.index >= 0 && chunk.index < 10_000 ? chunk.index : null;
      if (chunk.type === "text-delta" && index !== null && typeof chunk.text === "string") open.set(index, (open.get(index) ?? "") + chunk.text);
      else if (chunk.type === "block-end" && index !== null && isRecord(chunk.block) && typeof chunk.block.type === "string") blocks[index] = chunk.block as Block;
      else if (chunk.type === "usage" && isRecord(chunk.usage)) usage = numbersOf(chunk.usage);
      else if (chunk.type === "finish" && isRecord(chunk.reason)) {
        finish = typeof chunk.reason.kind === "string" ? chunk.reason.kind : null;
        replayState = chunk.replayState;
        const f = chunk.reason.failure;
        if (isRecord(f) && typeof f.code === "string") failure = { code: /^[A-Z0-9_]{1,40}$/.test(f.code) ? f.code : "OTHER" };
      }
    }
  } catch {
    return { finish: signal.aborted ? "aborted" : "error", failure: { code: signal.aborted ? "ABORTED" : "STREAM_FAILED" }, blocks: [] };
  }
  for (const [index, text] of open) if (blocks[index] === undefined) blocks[index] = { type: "text", text };
  return {
    finish,
    blocks: blocks.filter((b) => b !== undefined),
    ...(failure === undefined ? {} : { failure }),
    ...(replayState === undefined ? {} : { replayState }),
    ...(usage === undefined ? {} : { usage }),
  };
}

function numbersOf(v: Record<string, unknown>): Record<string, number> {
  return Object.fromEntries(Object.entries(v).filter((e): e is [string, number] => typeof e[1] === "number" && Number.isFinite(e[1])));
}

/** The owner's routes as the page offers them: each registered provider and the models it advertises. */
export interface Routes {
  providers: Array<{ id: string; name: string; models: Array<{ id: string; name: string }> }>;
  /** The app's current default route (what a new conversation of his would use), or null. */
  fallback: Route | null;
}

const PROVIDERS_MAX = 40;
const MODELS_MAX = 200;
/** How long one provider's catalogue is waited for. */
const MODELS_MS = 5_000;

const nameOf = (v: unknown, fallback: string): string => (typeof v === "string" && v !== "" ? v.slice(0, 200) : fallback);

/** The providers DSH has registered (`listProviders()`: `{id, name}` in registration order). Never throws. */
export function providersOf(llm: LlmService | undefined): Array<{ id: string; name: string }> {
  try {
    const list = llm?.listProviders?.();
    if (!Array.isArray(list)) return [];
    return list
      .filter(isRecord)
      .filter((p) => typeof p.id === "string" && p.id !== "")
      .slice(0, PROVIDERS_MAX)
      .map((p) => ({ id: (p.id as string).slice(0, 200), name: nameOf(p.name, p.id as string) }));
  } catch {
    return [];
  }
}

/** Every provider with its advertised models (each catalogue bounded in time), and the app's default. Never rejects. */
export async function listRoutes(llm: LlmService | undefined, fallback: Route | null): Promise<Routes> {
  const providers = await Promise.all(
    providersOf(llm).map(async (p) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const listed = await Promise.race([
          Promise.resolve().then(() => llm?.listModels?.(p.id)),
          new Promise<undefined>((resolve) => {
            timer = setTimeout(() => resolve(undefined), MODELS_MS);
          }),
        ]);
        const models = Array.isArray(listed)
          ? listed
              .filter(isRecord)
              .filter((m) => typeof m.id === "string" && m.id !== "")
              .slice(0, MODELS_MAX)
              .map((m) => ({ id: (m.id as string).slice(0, 200), name: nameOf(m.name, m.id as string) }))
          : [];
        return { ...p, models };
      } catch {
        return { ...p, models: [] };
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  return { providers, fallback };
}

/** The app's current default route (`agentDefaultModel.currentSelection()`), or null. Never throws. */
export function defaultRouteOf(service: unknown): Route | null {
  try {
    if ((typeof service !== "object" && typeof service !== "function") || service === null) return null;
    const pick = (service as { currentSelection?: unknown }).currentSelection;
    return typeof pick === "function" ? routeOf(pick.call(service)) : null;
  } catch {
    return null;
  }
}
