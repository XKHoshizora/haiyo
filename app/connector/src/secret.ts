/**
 * THE OWNER'S ANTHROPIC API KEY in this window (docs/design/2026-12-08-external-key-billing.md D1): held in this process's memory only,
 * handed to the key launch's environment and to nothing else — never argv, a file, the key store, a frame, an event or a log, never another
 * child (`icacls`, `taskkill`, `claude auth status`, the subscription launch). Nothing of it is stored in this pass.
 *
 * Where it comes from, in this order: `ANTHROPIC_API_KEY` already in the window's environment (used without asking); a remembered key
 * (`KeySource.remembered` — the one seam for remembering it across restarts, which this pass does not: whether to is the owner's question);
 * else, when the line carries `--key`, the owner's paste at a prompt that shows nothing of what is typed.
 */
const ENV_KEY = "ANTHROPIC_API_KEY";

/**
 * Takes the key OUT of `env` (the process's own environment by default): whatever it held — set, empty or absent — the variable is gone
 * from it afterwards, so no child this process starts inherits it. The key, trimmed, or null.
 */
export function takeApiKey(env: NodeJS.ProcessEnv = process.env): string | null {
  const names = Object.keys(env).filter((k) => k.toUpperCase() === ENV_KEY);
  let key: string | null = null;
  for (const name of names) {
    const v = env[name]?.trim() ?? "";
    if (key === null && v !== "") key = v;
    delete env[name];
  }
  return key;
}

/** Where a key may be remembered (none in this pass). */
export interface KeySource {
  remembered(): string | null;
}
export const NOTHING_REMEMBERED: KeySource = { remembered: () => null };

/**
 * The key this window holds: the environment's (already taken out of it: `fromEnv`), else a remembered one, else — `wanted` (`--key`) — the
 * owner's answer at `ask`; empty answers are no key. Null: this window holds none.
 */
export async function windowKey(o: { fromEnv: string | null; wanted: boolean; ask: () => Promise<string>; source?: KeySource }): Promise<string | null> {
  if (o.fromEnv !== null) return o.fromEnv;
  const kept = (o.source ?? NOTHING_REMEMBERED).remembered();
  if (kept !== null && kept.trim() !== "") return kept.trim();
  if (!o.wanted) return null;
  const typed = (await o.ask()).trim();
  return typed === "" ? null : typed;
}

/** A terminal's input as `readHidden` uses it (process.stdin, or a test's stand-in). */
export interface HiddenInput {
  isTTY?: boolean;
  setRawMode?(on: boolean): unknown;
  on(event: "data", fn: (chunk: Buffer | string) => void): unknown;
  off(event: "data", fn: (chunk: Buffer | string) => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

/**
 * Reads one line WITHOUT ECHO: `prompt` is written, then what is typed is kept and nothing of it written back (no character, no mask) —
 * Enter ends it, Backspace takes the last character back, Ctrl+C or Ctrl+D gives up (an empty answer). A paste arrives as one chunk and is
 * read the same. Input that is no terminal (piped) has nothing to echo: its first line is read as it comes.
 */
export function readHidden(prompt: string, input: HiddenInput, write: (s: string) => void): Promise<string> {
  return new Promise((resolve) => {
    write(prompt);
    const raw = input.isTTY === true && typeof input.setRawMode === "function";
    if (raw) input.setRawMode!(true);
    let typed = "";
    const done = (value: string): void => {
      input.off("data", onData);
      if (raw) input.setRawMode!(false);
      input.pause();
      write("\n");
      resolve(value);
    };
    const onData = (chunk: Buffer | string): void => {
      for (const ch of Array.from(typeof chunk === "string" ? chunk : chunk.toString("utf8"))) {
        if (ch === "\r" || ch === "\n") return done(typed);
        if (ch === "\u0003" || ch === "\u0004") return done("");
        if (ch === "\u007f" || ch === "\b") {
          typed = Array.from(typed).slice(0, -1).join("");
          continue;
        }
        if (ch < " ") continue;
        typed += ch;
      }
    };
    input.on("data", onData);
    input.resume();
  });
}
