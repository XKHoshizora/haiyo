import { hashPassword, verifyPassword } from "better-auth/crypto";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { atRealPasswordCost } from "./helpers/password-cost.mjs";

/** tests/helpers/password-cost.mjs: under test, Better Auth's password hashing runs at a sixteenth of its work, and nothing else changes. */
describe("passwords under test", () => {
  it("are hashed and checked by Better Auth's own functions, in its stored form: the right password passes, a wrong one does not", async () => {
    const hash = await hashPassword("a good long password");
    expect(hash).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/);
    expect(await verifyPassword({ hash, password: "a good long password" })).toBe(true);
    expect(await verifyPassword({ hash, password: "a good long passworD" })).toBe(false);
  });

  it("cost scrypt at N = 1024 whatever N the caller asks for (16384 for Better Auth)", async () => {
    const key = (N: number) =>
      new Promise<string>((ok, no) => crypto.scrypt("pw", "salt", 64, { N, r: 16, p: 1, maxmem: 128 * 16384 * 16 * 2 }, (e, k) => (e ? no(e) : ok(k.toString("hex")))));
    const asked = await key(16384);
    expect(asked).toBe(await key(1024));
    expect(asked).toBe(crypto.scryptSync("pw", "salt", 64, { N: 1024, r: 16, p: 1 }).toString("hex"));
  });

  it("cost Better Auth's own N = 16384 again for a test that compares timings, until it gives the test cost back", async () => {
    const key = () =>
      new Promise<string>((ok, no) => crypto.scrypt("pw", "salt", 64, { N: 16384, r: 16, p: 1, maxmem: 128 * 16384 * 16 * 2 }, (e, k) => (e ? no(e) : ok(k.toString("hex")))));
    const full = crypto.scryptSync("pw", "salt", 64, { N: 16384, r: 16, p: 1, maxmem: 128 * 16384 * 16 * 2 }).toString("hex");
    const cheap = await key();
    const back = atRealPasswordCost();
    try {
      expect(await key()).toBe(full);
    } finally {
      back();
    }
    expect(await key()).toBe(cheap);
    expect(cheap).not.toBe(full);
  });

  it("cost the same in a Node process the tests start (the CLI, as a child): a password it stores is checked here", async () => {
    const cwd = fileURLToPath(new URL("..", import.meta.url));
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--input-type=module", "-e", 'import { hashPassword } from "better-auth/crypto"; console.log(await hashPassword("a child\'s password"));'],
      { cwd, env: process.env },
    );
    expect(await verifyPassword({ hash: stdout.trim(), password: "a child's password" })).toBe(true);
  });
});
