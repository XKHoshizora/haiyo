// Under test, a password costs a sixteenth of the work (vitest `setupFiles`, every test file). Better Auth hashes and checks
// passwords with Node's scrypt (`@better-auth/utils/password`: N = 16384, r = 16); here scrypt runs at N = 1024 — the same
// function, the same stored form (`salt:key`), every hash and every check made as in production, only cheaper. A
// registration and a sign-in cost one scrypt each, about 150 ms on a machine other test runs share and a large part of the
// whole suite's time; at N = 1024 they take a few ms. The mature frameworks do the same in their test settings (Rails'
// `min_cost` for bcrypt, Django's fast password hasher). Nothing else in the app uses scrypt, and no hash made under test
// outlives its test database.
// Plain JavaScript, so that every Node process the tests start (the CLI, run as a child: `demo:seed` stores a password the
// test then signs in with) loads it too, through NODE_OPTIONS, and hashes the same way.
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";

const TEST_N = 1024;
if (!crypto.scrypt.atTestCost) {
  const scrypt = crypto.scrypt;
  const cheaper = (password, salt, keylen, options, done) => {
    if (typeof options === "function") return scrypt(password, salt, keylen, options);
    const { N, cost, ...rest } = options ?? {};
    return scrypt(password, salt, keylen, { ...rest, N: Math.min(N ?? cost ?? 16384, TEST_N) }, done);
  };
  cheaper.atTestCost = true;
  crypto.scrypt = cheaper;
  // What `import { scrypt } from "node:crypto"` sees (the ES module's named export) follows the change.
  syncBuiltinESMExports();
}
const self = `--import="${import.meta.url}"`;
if (!(process.env.NODE_OPTIONS ?? "").includes(self)) process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} ${self}`.trim();
