// The load tool's databases (node --test scripts/dev/load/database.test.mjs): where it will connect, and that two runs at once never touch
// each other's. The second half needs the test database's server (TEST_DATABASE_URL, or app/service/.env) and makes empty databases there
// (each one dropped waits for the server's next checkpoint: minutes when others drop theirs too).
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { assertWhere, checkedAddress, Databases } from "./database.mjs";

test("an address is taken only when nothing in it can lead elsewhere", () => {
  assert.equal(checkedAddress("postgres://u:p@127.0.0.1:15432/af_test").port, "15432");
  assert.equal(checkedAddress("postgresql://u:p@localhost/af_test?sslmode=disable").hostname, "localhost");
  assert.throws(() => checkedAddress("postgres://u:p@db.example.com/af_test"), /not on this machine/);
  assert.throws(() => checkedAddress("socket:/run/postgresql?db=af_test"), /not on this machine/);
  // The driver takes these for its own settings: the first two go to another host than the address names.
  assert.throws(() => checkedAddress("postgres://u:p@localhost/af_test?host=db.example.com"), /does not know: host/);
  assert.throws(() => checkedAddress("postgres://u:p@localhost/af_test?sslmode=disable&hostaddr=10.0.0.5&port=1"), /does not know: hostaddr, port/);
  assert.throws(() => checkedAddress("postgres://u:p@localhost/af_test?options=-csearch_path%3Dx"), /does not know: options/);
});

test("the server itself must say that it is on this machine, and that the connection is in the database that was meant", () => {
  assertWhere({ address: "127.0.0.1", name: "af_test_x" }, "af_test_x");
  assertWhere({ address: "::1", name: "af_test_x" }, "af_test_x");
  for (const address of ["10.0.0.5", "128.0.0.1", "fe80::1", null]) assert.throws(() => assertWhere({ address, name: "af_test_x" }, "af_test_x"), /not on this machine/);
  assert.throws(() => assertWhere({ address: "127.0.0.1", name: "af_dev" }, "af_test_x"), /another database/);
});

test("a database that is no test database gets no load databases beside it", () => {
  assert.throws(() => new Databases(checkedAddress("postgres://u:p@localhost/af_dev")), /not a test database/);
});

let server = null;
try {
  server = await Databases.open();
} catch (err) {
  console.error(`(no server to test on: ${err.code ?? err.message})`);
}
after(() => server?.close());

/** Which of `names` are there. */
const there = async (names) => (await server.server.query("select datname as name from pg_database where datname = any($1) order by datname", [names])).rows.map((r) => r.name);

test("two runs at once have a database each, and what one ends or sweeps is never the other's", { skip: server === null }, async () => {
  const [a, b] = [await Databases.open(), await Databases.open()];
  try {
    assert.notEqual(a.run.name, b.run.name);
    await a.makeRun(async () => {});
    await b.sweep();
    await b.makeRun(async () => {});
    await a.sweep();
    assert.deepEqual(await there([a.run.name, b.run.name]), [a.run.name, b.run.name].sort());
  } finally {
    await a.close();
  }
  try {
    assert.deepEqual(await there([a.run.name, b.run.name]), [b.run.name]);
  } finally {
    await b.close();
  }
  assert.deepEqual(await there([a.run.name, b.run.name]), []);
});

test("what a killed run left goes when the next one begins", { skip: server === null }, async () => {
  const killed = await Databases.open();
  await killed.makeRun(async () => {});
  await server.sweep();
  assert.deepEqual(await there([killed.run.name]), [killed.run.name]);
  await killed.server.end(); // its connection, and its locks with it
  await server.sweep();
  assert.deepEqual(await there([killed.run.name]), []);
});

test("a kept world is written once, by one run at a time, and one that was not finished is not kept", { skip: server === null }, async () => {
  const name = "tooltest";
  const world = server.named("loadworld", name).name;
  assert.deepEqual(await there([world]), [], "a world of this name is left from an earlier test: --forget tooltest");
  const what = "people=1 seed=1";
  const [a, b, c] = [await Databases.open(), await Databases.open(), await Databases.open()];
  let written = 0;
  const write = async (into) => {
    assert.equal(into.name, world);
    written += 1;
  };
  try {
    await assert.rejects(a.copyWorld(name, what, async () => {
      await assert.rejects(b.copyWorld(name, what, write), /another run/);
      await assert.rejects(b.forget(name), /another run/);
      throw new Error("the run was ended");
    }), /the run was ended/);
  } finally {
    await a.close();
  }
  try {
    assert.deepEqual(await there([world]), []);
    await b.copyWorld(name, what, write);
    await c.copyWorld(name, what, write);
    assert.equal(written, 1);
    assert.deepEqual(await there([world, b.run.name, c.run.name]), [world, b.run.name, c.run.name].sort());
  } finally {
    await Promise.all([b.close(), c.close()]);
  }
  assert.deepEqual(await there([world, b.run.name, c.run.name]), [world]);
  await server.forget(name);
  assert.deepEqual(await there([world]), []);
});
