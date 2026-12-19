import assert from "node:assert/strict";
import { test } from "node:test";
import { productionTree } from "./notices-packages.mjs";

test("the web runtime reaches nested versions, peers and optional packages without pulling in build or test tools", () => {
  const manifest = { dependencies: { a: "1", b: "1", vite: "1", "@vitejs/plugin-react": "1" }, devDependencies: { vitest: "1" } };
  const lock = {
    "node_modules/a": { dependencies: { shared: "2" }, peerDependencies: { b: "1", vitest: "1", absent: "1" }, peerDependenciesMeta: { vitest: { optional: true }, absent: { optional: true } } },
    "node_modules/a/node_modules/shared": { version: "2", optionalDependencies: { native: "1" } },
    "node_modules/a/node_modules/native": { optional: true },
    "node_modules/b": { dependencies: { shared: "1" }, peerDependencies: { runtime: "1" } },
    "node_modules/shared": { version: "1", dependencies: { a: "1" } },
    "node_modules/runtime": {},
    "node_modules/vitest": { devOptional: true },
    "node_modules/vite": {},
    "node_modules/@vitejs/plugin-react": {},
  };
  assert.deepEqual(productionTree("web", manifest, lock), [
    "node_modules/a",
    "node_modules/a/node_modules/native",
    "node_modules/a/node_modules/shared",
    "node_modules/b",
    "node_modules/runtime",
    "node_modules/shared",
  ]);
});

test("a missing runtime edge fails the inventory instead of silently dropping the package", () => {
  assert.throws(() => productionTree("service", { dependencies: { absent: "1" } }, {}), /no locked absent/);
});

test("a package with no third-party dependencies needs no installation", () => {
  assert.deepEqual(productionTree("connector", {}, { "": {} }), []);
});
