/**
 * THE OWNER'S ANTHROPIC API KEY in this window (docs/design/2026-12-08-external-key-billing.md D1): held in this process's memory only,
 * handed to the key launch's environment and to nothing else — never argv, a plain file, the pairing key's store, a frame, an event or a
 * log, never another child (`icacls`, `taskkill`, `claude auth status`, the subscription launch) — but the system's own protected store
 * that remembers it (K7, apikey.ts: its helper gets it on stdin only).
 *
 * Where it comes from, in this order: `ANTHROPIC_API_KEY` already in the window's environment (used without asking, never remembered);
 * with `--key`, the key this computer remembers for the site (K7: apikey.ts, the system's own protected store), else the owner's paste at
 * a prompt that shows nothing of what is typed — remembered only once a launch on it was accepted (main.ts `keyKeeper`).
 */
const ENV_KEY = "ANTHROPIC_API_KEY";

/**
 * Takes the key in variable `name` (default Anthropic's, the one variable there was) OUT of `env` (the process's own environment by
 * default): whatever it held — set, empty or absent, in any case of its name — the variable is gone from it afterwards, so no child this
 * process starts inherits it. The key, trimmed, or null.
 */
export function takeApiKey(env: NodeJS.ProcessEnv = process.env, name: string = ENV_KEY): string | null {
  const upper = name.toUpperCase();
  const names = Object.keys(env).filter((k) => k.toUpperCase() === upper);
  let key: string | null = null;
  for (const name of names) {
    const v = env[name]?.trim() ?? "";
    if (key === null && v !== "") key = v;
    delete env[name];
  }
  return key;
}

/**
 * (docs/design/2026-12-10-connector-several-products.md §5) EVERY supported vendor's key variable taken out of `env` at once — before any
 * helper or product is started: what each held, by vendor id (a vendor whose variable held nothing is absent).
 */
export function takeApiKeys(vendors: ReadonlyArray<{ id: string; envVar: string }>, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const v of vendors) {
    const key = takeApiKey(env, v.envVar);
    if (key !== null) out[v.id] = key;
  }
  return out;
}

/** Where a key may be remembered (K7: apikey.ts `ApiKeyStore.load` for the site). */
export interface KeySource {
  remembered(): string | null;
}
export const NOTHING_REMEMBERED: KeySource = { remembered: () => null };

/** How a read of the key ended (key billing F8): typed (Enter), the terminal cannot hide what is typed or its input ended first, or Ctrl+C. */
export type Hidden = { kind: "typed"; value: string } | { kind: "cannot_hide" } | { kind: "stopped" };

/**
 * The key this window holds, and where from (`from`): the environment's (already taken out of it: `fromEnv`); else — `wanted` (`--key`) —
 * the one this computer remembers, else the owner's answer at `ask`; an empty answer is no key. `stop`: the owner stopped the program at
 * the prompt (Ctrl+C), or this terminal cannot hide what is typed — never a window connected without the key it was asked for by mistake.
 */
export async function windowKey(o: {
  fromEnv: string | null;
  wanted: boolean;
  ask: () => Promise<Hidden>;
  source?: KeySource;
}): Promise<{ key: string | null; from: "env" | "remembered" | "typed" | null } | { stop: "cannot_hide" | "stopped" }> {
  if (o.fromEnv !== null) return { key: o.fromEnv, from: "env" };
  if (!o.wanted) return { key: null, from: null };
  const kept = (o.source ?? NOTHING_REMEMBERED).remembered();
  if (kept !== null && kept.trim() !== "") return { key: kept.trim(), from: "remembered" };
  const typed = await o.ask();
  if (typed.kind !== "typed") return { stop: typed.kind };
  const key = typed.value.trim();
  return key === "" ? { key: null, from: null } : { key, from: "typed" };
}

/** A terminal's input as `readHidden` uses it (process.stdin, or a test's stand-in). */
export interface HiddenInput {
  isTTY?: boolean;
  setRawMode?(on: boolean): unknown;
  on(event: "data", fn: (chunk: Buffer | string) => void): unknown;
  on(event: "end", fn: () => void): unknown;
  off(event: "data", fn: (chunk: Buffer | string) => void): unknown;
  off(event: "end", fn: () => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

/**
 * Reads one line WITHOUT ECHO (key billing F8): `prompt` is written, then what is typed is kept and nothing of it written back (no character,
 * no mask) — Enter ends it, Backspace takes the last character back, a terminal's escape sequences (arrow keys, function keys) are dropped,
 * never kept; Ctrl+C (or Ctrl+D) stops (`stopped`). Input that is no terminal cannot hide what is typed: nothing is asked (`cannot_hide`),
 * and so is input that ends before a newline. A paste arrives as chunks and is read the same.
 */
export function readHidden(prompt: string, input: HiddenInput, write: (s: string) => void): Promise<Hidden> {
  if (input.isTTY !== true || typeof input.setRawMode !== "function") return Promise.resolve({ kind: "cannot_hide" });
  return new Promise((resolve) => {
    write(prompt);
    input.setRawMode!(true);
    let typed = "";
    /** Inside an escape sequence: `esc` just seen; `csi` / `ss3` its body, until its final character. */
    let escape: "esc" | "csi" | "ss3" | null = null;
    let settled = false;
    const done = (h: Hidden): void => {
      if (settled) return;
      settled = true;
      input.off("data", onData);
      input.off("end", onEnd);
      input.setRawMode!(false);
      input.pause();
      write("\n");
      resolve(h);
    };
    const onEnd = (): void => done({ kind: "cannot_hide" });
    const onData = (chunk: Buffer | string): void => {
      for (const ch of Array.from(typeof chunk === "string" ? chunk : chunk.toString("utf8"))) {
        if (escape === "esc") {
          escape = ch === "[" ? "csi" : ch === "O" ? "ss3" : null;
          continue;
        }
        if (escape === "ss3") {
          escape = null;
          continue;
        }
        if (escape === "csi") {
          // Its parameters and intermediates (0x20–0x3F), then one final character (0x40–0x7E).
          if (ch >= "@" && ch <= "~") escape = null;
          continue;
        }
        if (ch === "\u001b") {
          escape = "esc";
          continue;
        }
        if (ch === "\r" || ch === "\n") return done({ kind: "typed", value: typed });
        if (ch === "\u0003" || ch === "\u0004") return done({ kind: "stopped" });
        if (ch === "\u007f" || ch === "\b") {
          typed = Array.from(typed).slice(0, -1).join("");
          continue;
        }
        if (ch < " ") continue;
        typed += ch;
      }
    };
    input.on("data", onData);
    input.on("end", onEnd);
    input.resume();
  });
}
