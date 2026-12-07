// THE OWNER'S API KEY IN THIS WINDOW (docs/design/2026-12-08-external-key-billing.md D1) and the run folders an earlier window left (R8):
// the key taken out of the process's environment so no child inherits it, asked for with nothing shown, never kept.
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { removeLeftovers } from "../src/runroot.ts";
import { readHidden, takeApiKey, windowKey, type Hidden, type HiddenInput } from "../src/secret.ts";
import { removeDir, tempDir } from "./helpers.ts";

const dirs: string[] = [];
after(() => dirs.forEach(removeDir));

/** A terminal stand-in: what was typed arrives as chunks (then, `ends`, its input ends); raw mode recorded. */
function terminal(chunks: string[], o: { tty?: boolean; ends?: boolean } = {}): HiddenInput & { raw: boolean[] } {
  const fns: { data: ((c: Buffer | string) => void) | null; end: (() => void) | null } = { data: null, end: null };
  const t = {
    isTTY: o.tty ?? true,
    raw: [] as boolean[],
    setRawMode(on: boolean) {
      t.raw.push(on);
    },
    on(e: "data" | "end", f: ((c: Buffer | string) => void) & (() => void)) {
      fns[e] = f;
    },
    off(e: "data" | "end") {
      fns[e] = null;
    },
    resume() {
      queueMicrotask(() => {
        for (const c of chunks) fns.data?.(Buffer.from(c, "utf8"));
        if (o.ends) fns.end?.();
      });
    },
    pause() {},
  };
  return t as HiddenInput & { raw: boolean[] };
}

describe("the key this window holds", () => {
  it("is taken OUT of the environment (any spelling of the name), so no child started afterwards inherits it", () => {
    const env: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: "  sk-ant-1  ", PATH: "x" };
    assert.equal(takeApiKey(env), "sk-ant-1");
    assert.deepEqual(env, { PATH: "x" });
    const empty: NodeJS.ProcessEnv = { Anthropic_Api_Key: "  " };
    assert.equal(takeApiKey(empty), null);
    assert.deepEqual(empty, {});
    assert.equal(takeApiKey({}), null);
  });

  it("is the environment's, else a remembered one (none in this pass), else — asked for — the paste; an empty paste is none; a stop is a stop", async () => {
    let asked = 0;
    const ask = async (): Promise<Hidden> => (asked++, { kind: "typed", value: "  sk-pasted  " });
    const kept = { remembered: () => "sk-kept" };
    assert.deepEqual(await windowKey({ fromEnv: "sk-env", wanted: true, ask, source: kept }), { key: "sk-env", from: "env" });
    assert.equal(asked, 0, "the environment's is used without asking");
    assert.deepEqual(await windowKey({ fromEnv: null, wanted: false, ask }), { key: null, from: null });
    assert.deepEqual(await windowKey({ fromEnv: null, wanted: true, ask }), { key: "sk-pasted", from: "typed" });
    assert.deepEqual(await windowKey({ fromEnv: null, wanted: true, ask: async () => ({ kind: "typed", value: "   " }) }), { key: null, from: null });
    assert.deepEqual(await windowKey({ fromEnv: null, wanted: true, ask: async () => ({ kind: "stopped" }) }), { stop: "stopped" });
    assert.deepEqual(await windowKey({ fromEnv: null, wanted: true, ask: async () => ({ kind: "cannot_hide" }) }), { stop: "cannot_hide" });
    // (K7) The remembered key, only on a key Agent's line (--key), not asked for.
    assert.deepEqual(await windowKey({ fromEnv: null, wanted: true, ask, source: kept }), { key: "sk-kept", from: "remembered" });
    assert.deepEqual(await windowKey({ fromEnv: null, wanted: false, ask, source: kept }), { key: null, from: null });
    assert.equal(asked, 1);
  });

  it("is read with nothing shown: raw mode on and off again, no character written back; Backspace takes one back; Enter ends it", async () => {
    const written: string[] = [];
    const t = terminal(["sk-ant-", "abcX\u007f", "def\r"]);
    assert.deepEqual(await readHidden("PROMPT:", t, (s) => written.push(s)), { kind: "typed", value: "sk-ant-abcdef" });
    assert.deepEqual(t.raw, [true, false]);
    assert.deepEqual(written, ["PROMPT:", "\n"], "nothing of what was typed");
  });

  it("drops a terminal's escape sequences (arrow and function keys), never keeping them (F8)", async () => {
    const t = terminal(["sk-\u001b[D\u001b[1;5C", "ab\u001bOP", "c\u001b[200~d\r"]);
    assert.deepEqual(await readHidden("P:", t, () => {}), { kind: "typed", value: "sk-abcd" });
  });

  it("Ctrl+C (or Ctrl+D) stops — never a key, never an empty answer (F8)", async () => {
    assert.deepEqual(await readHidden("P:", terminal(["sk-1", "\u0003"]), () => {}), { kind: "stopped" });
    assert.deepEqual(await readHidden("P:", terminal(["\u0004"]), () => {}), { kind: "stopped" });
  });

  it("input that is no terminal is not asked at all, and input that ends before a newline ends it the same: it cannot hide what is typed (F8)", async () => {
    const written: string[] = [];
    const piped = terminal(["sk-piped\n"], { tty: false });
    assert.deepEqual(await readHidden("P:", piped, (s) => written.push(s)), { kind: "cannot_hide" });
    assert.deepEqual(written, [], "no prompt");
    assert.deepEqual(piped.raw, []);
    assert.deepEqual(await readHidden("P:", terminal(["sk-half"], { ends: true }), () => {}), { kind: "cannot_hide" });
  });
});

describe("the run folders an earlier window left (R8)", () => {
  it("are removed at a start when older than any run lives; a run of another window now, and anything not a run's, stay", () => {
    const root = tempDir("hy-left-");
    dirs.push(root);
    const old = join(root, "0123456789abcdef");
    const fresh = join(root, "fedcba9876543210");
    mkdirSync(join(old, "c", "cfg"), { recursive: true });
    writeFileSync(join(old, "c", "system.txt"), "SYSTEM");
    writeFileSync(join(old, "c", "cfg", ".claude.json"), "{}");
    mkdirSync(join(fresh, "w"), { recursive: true });
    mkdirSync(join(root, "not-a-run"));
    const hourAgo = (Date.now() - 3_600_000) / 1000;
    utimesSync(old, hourAgo, hourAgo);
    utimesSync(join(root, "not-a-run"), hourAgo, hourAgo);
    assert.equal(removeLeftovers(root, 15 * 60_000), 1);
    assert.deepEqual(readdirSync(root).sort(), ["fedcba9876543210", "not-a-run"]);
    assert.equal(removeLeftovers(join(root, "missing"), 0), 0);
  });
});
