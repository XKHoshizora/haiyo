import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";

/**
 * Under test, a password costs a sixteenth of the work (vitest `setupFiles`: every test file). Better Auth hashes and checks
 * passwords with Node's scrypt (`@better-auth/utils/password`: N = 16384, r = 16); here scrypt runs at N = 1024 — the same
 * function, the same stored form (`salt:key`), every hash and every check made as in production, only cheaper. A
 * registration and a sign-in cost one scrypt each, about 150 ms on a machine other test runs share and a large part of the
 * whole suite's time; at N = 1024 they take a few ms. The mature frameworks do the same in their test settings (Rails'
 * `min_cost` for bcrypt, Django's fast password hasher). Nothing else in the app uses scrypt, and no hash made under test
 * outlives its test database.
 */
const TEST_N = 1024;
const scrypt = crypto.scrypt;
type Done = (err: Error | null, key: Buffer) => void;
crypto.scrypt = ((password: crypto.BinaryLike, salt: crypto.BinaryLike, keylen: number, options: crypto.ScryptOptions | Done, done?: Done): void => {
  if (typeof options === "function") return scrypt(password, salt, keylen, options);
  const { N, cost, ...rest } = options;
  return scrypt(password, salt, keylen, { ...rest, N: Math.min(N ?? cost ?? 16384, TEST_N) }, done!);
}) as typeof crypto.scrypt;
// What `import { scrypt } from "node:crypto"` sees (the ES module's named export) follows the change.
syncBuiltinESMExports();
