// Under test, a password costs a sixteenth of the work (vitest `setupFiles`, every test file). Better Auth hashes and checks
// passwords with Node's scrypt (`@better-auth/utils/password`: N = 16384, r = 16); here scrypt runs at N = 1024 — the same
// function, the same stored form (`salt:key`), every hash and every check made as in production, only cheaper. A
// registration and a sign-in cost one scrypt each, about 150 ms on a machine other test runs share and a large part of the
// whole suite's time; at N = 1024 they take a few ms. The mature frameworks do the same in their test settings (Rails'
// `min_cost` for bcrypt, Django's fast password hasher). Nothing else in the app uses scrypt, and no hash made under test
// outlives its test database. A test that compares how long answers take, where the hash is what one path costs and the
// other must match, runs at the real cost (`atRealPasswordCost`).
// Plain JavaScript, so that every Node process the tests start (the CLI, run as a child: `demo:seed` stores a password the
// test then signs in with) loads it too, through NODE_OPTIONS, and hashes the same way. Only under vitest (VITEST, which
// those children inherit): imported anywhere else it changes nothing.
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";

const TEST_N = 1024;
const real = crypto.scrypt.realScrypt ?? crypto.scrypt;
const cheaper = (password, salt, keylen, options, done) => {
  if (typeof options === "function") return real(password, salt, keylen, options);
  const { N, cost, ...rest } = options ?? {};
  return real(password, salt, keylen, { ...rest, N: Math.min(N ?? cost ?? 16384, TEST_N) }, done);
};
cheaper.realScrypt = real;

const use = (scrypt) => {
  crypto.scrypt = scrypt;
  // What `import { scrypt } from "node:crypto"` sees (the ES module's named export) follows the change.
  syncBuiltinESMExports();
};

if (process.env.VITEST) {
  use(cheaper);
  const self = `--import="${import.meta.url}"`;
  if (!(process.env.NODE_OPTIONS ?? "").includes(self)) process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} ${self}`.trim();
}

/**
 * Better Auth's own cost for this test file (from now until the returned function is called): for a test that compares how
 * long two answers take where one of them is a hash. Processes the file starts meanwhile still hash at the test cost.
 */
export function atRealPasswordCost() {
  const before = crypto.scrypt;
  use(real);
  return () => use(before);
}
