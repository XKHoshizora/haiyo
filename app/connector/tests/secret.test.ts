// THE OWNER'S API KEY IN THIS WINDOW (docs/design/2026-12-08-external-key-billing.md D1) and the run folders an earlier window left (R8):
// the key taken out of the process's environment so no child inherits it, asked for with nothing shown, never kept.
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { removeLeftovers } from "../src/runroot.ts";
import { readHidden, takeApiKey, windowKey, type HiddenInput } from "../src/secret.ts";
import { removeDir, tempDir } from "./helpers.ts";

const dirs: string[] = [];
after(() => dirs.forEach(removeDir));

/** A terminal stand-in: what was typed arrives as chunks; raw mode recorded. */
function terminal(chunks: string[], tty = true): HiddenInput & { raw: boolean[] } {
  let fn: ((c: Buffer | string) => void) | null = null;
  const t = {
    isTTY: tty,
    raw: [] as boolean[],
    setRawMode(on: boolean) {
      t.raw.push(on);
    },
    on(_e: "data", f: (c: Buffer | string) => void) {
      fn = f;
    },
    off() {
      fn = null;
    },
    resume() {
      queueMicrotask(() => {
        for (const c of chunks) fn?.(Buffer.from(c, "utf8"));
      });
    },
    pause() {},
  };
  return t;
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

  it("is the environment's, else a remembered one (none in this pass), else — asked for — the paste; an empty paste is none", async () => {
    let asked = 0;
    const ask = async () => (asked++, "  sk-pasted  ");
    assert.equal(await windowKey({ fromEnv: "sk-env", wanted: true, ask }), "sk-env");
    assert.equal(asked, 0, "the environment's is used without asking");
    assert.equal(await windowKey({ fromEnv: null, wanted: false, ask }), null);
    assert.equal(await windowKey({ fromEnv: null, wanted: true, ask }), "sk-pasted");
    assert.equal(await windowKey({ fromEnv: null, wanted: true, ask: async () => "   " }), null);
    assert.equal(await windowKey({ fromEnv: null, wanted: false, ask, source: { remembered: () => "sk-kept" } }), "sk-kept");
  });

  it("is read with nothing shown: raw mode on and off again, no character written back; Backspace takes one back; Enter ends it", async () => {
    const written: string[] = [];
    const t = terminal(["sk-ant-", "abcX\u007f", "def\r"]);
    assert.equal(await readHidden("PROMPT:", t, (s) => written.push(s)), "sk-ant-abcdef");
    assert.deepEqual(t.raw, [true, false]);
    assert.deepEqual(written, ["PROMPT:", "\n"], "nothing of what was typed");
  });

  it("Ctrl+C gives up (an empty answer); input that is no terminal is read to its line end", async () => {
    assert.equal(await readHidden("P:", terminal(["sk-1", "\u0003"]), () => {}), "");
    const piped = terminal(["sk-piped\nrest"], false);
    assert.equal(await readHidden("P:", piped, () => {}), "sk-piped");
    assert.deepEqual(piped.raw, []);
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
