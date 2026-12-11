/**
 * Builds the plugin's three shipped files with the repository's bundler (rolldown, from app/web — nothing installed for this package):
 *   dist/index.mjs  — the Host half (the DSH Host's main thread): ESM for Node 20, only Node's own modules left as imports;
 *   dist/worker.mjs — the worker thread (the connector's protocol bundled in): the same;
 *   dist/client.js  — the page: one CJS factory handed to `window.__ModuleLoader__.load`, React taken from the host's module table.
 * Then checks that each bundle imports nothing else.  Run: `node build.mjs`.
 */
import { builtinModules } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const { build } = await import(new URL("../web/node_modules/rolldown/dist/index.mjs", import.meta.url).href);
const manifest = JSON.parse(readFileSync(here("./package.json"), "utf8"));

/** The host's module table (DSH's client seed table): the page may require these and nothing else. */
const HOST_MODULES = ["react", "react/jsx-runtime", "react-dom", "react-dom/client"];
const NODE = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
const isNode = (id) => NODE.has(id);

const node = (input, file) => ({
  input: here(input),
  platform: "node",
  external: isNode,
  tsconfig: false,
  transform: { target: "node20" },
  output: { file: here(file), format: "esm", codeSplitting: false },
  logLevel: "warn",
});

const results = await build([
  node("./src/host.ts", "./dist/index.mjs"),
  node("./src/worker.ts", "./dist/worker.mjs"),
  {
    input: here("./src/client/index.ts"),
    platform: "browser",
    external: (id) => HOST_MODULES.includes(id),
    tsconfig: false,
    transform: { target: "es2022" },
    output: {
      file: here("./dist/client.js"),
      format: "cjs",
      codeSplitting: false,
      banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(manifest.name)}, factory: (require) => {`,
      intro: "var module = { exports: {} }; var exports = module.exports;",
      footer: "return module.exports; } });",
    },
    logLevel: "warn",
  },
]);

/** Every import a bundle kept, and whether each is allowed. */
let bad = 0;
for (const [i, out] of results.entries()) {
  const allowed = i < 2 ? isNode : (id) => HOST_MODULES.includes(id);
  for (const chunk of out.output) {
    if (chunk.type !== "chunk") continue;
    const kept = [...chunk.imports, ...chunk.dynamicImports];
    const wrong = kept.filter((id) => !allowed(id));
    console.log(`${chunk.fileName}: ${chunk.code.length} bytes; imports ${kept.length === 0 ? "none" : kept.join(", ")}`);
    if (wrong.length > 0) {
      bad += wrong.length;
      console.error(`  not allowed: ${wrong.join(", ")}`);
    }
  }
}
if (bad > 0) process.exit(1);
