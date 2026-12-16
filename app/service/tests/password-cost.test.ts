import { hashPassword, verifyPassword } from "better-auth/crypto";
import crypto from "node:crypto";
import { describe, expect, it } from "vitest";

/** tests/helpers/password-cost.ts: under test, Better Auth's password hashing runs at a sixteenth of its work, and nothing else changes. */
describe("passwords under test", () => {
  it("are hashed and checked by Better Auth's own functions, in its stored form: the right password passes, a wrong one does not", async () => {
    const hash = await hashPassword("a good long password");
    expect(hash).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/);
    expect(await verifyPassword({ hash, password: "a good long password" })).toBe(true);
    expect(await verifyPassword({ hash, password: "a good long passworD" })).toBe(false);
  });

  it("cost scrypt at N = 1024 whatever N the caller asks for (16384 for Better Auth)", async () => {
    const key = (N: number, via: typeof crypto.scrypt) =>
      new Promise<string>((ok, no) => via("pw", "salt", 64, { N, r: 16, p: 1, maxmem: 128 * 16384 * 16 * 2 }, (e, k) => (e ? no(e) : ok(k.toString("hex")))));
    const asked = await key(16384, crypto.scrypt);
    expect(asked).toBe(await key(1024, crypto.scrypt));
    expect(asked).toBe(crypto.scryptSync("pw", "salt", 64, { N: 1024, r: 16, p: 1 }).toString("hex"));
  });
});
