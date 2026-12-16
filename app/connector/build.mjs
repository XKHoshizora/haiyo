/**
 * Builds THE ONE FILE the site hands out (docs/design/2026-12-16-external-agents-last-slices.md slice 1): `haiyo-connect.mjs`, the program
 * and everything it imports, with the repository's bundler (rolldown, from app/web — nothing installed for this package), not minified:
 * whoever runs it can read it. Only Node's own modules stay imports; anything else fails the build.
 * Run by the web app's `npm run build`, into its `dist/`: `node build.mjs <folder>`.
 */
import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const NODE = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
const { version } = JSON.parse(readFileSync(here("./package.json"), "utf8"));

/** Bundles `input` (the program) into `file`; throws when the result would need anything beside it. How many bytes it is. */
export async function buildProgram({ file, input = here("./bin/haiyo-connect.mjs") }) {
  const { build } = await import(new URL("../web/node_modules/rolldown/dist/index.mjs", import.meta.url).href);
  const { output } = await build({
    input,
    platform: "node",
    external: (id) => NODE.has(id),
    tsconfig: false,
    // Old enough for any Node to read the file: one too old to run it says so itself (bin/node-check.mjs).
    transform: { target: "es2022" },
    // (Our own notes beside the code stay with the code; what is handed out is the program.)
    output: { file, format: "esm", codeSplitting: false, minify: false, comments: false, banner: `// haiyo-connect ${version}` },
    logLevel: "warn",
  });
  const beside = output.flatMap((c) => (c.type === "chunk" ? [...c.imports, ...c.dynamicImports.filter((id) => id !== c.fileName)] : [c.fileName])).filter((id) => !NODE.has(id));
  if (output.length !== 1 || beside.length > 0) throw new Error(`haiyo-connect: the one file would need ${beside.join(", ") || "another file"} beside it`);
  return Buffer.byteLength(output[0].code);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const folder = process.argv[2];
  if (folder === undefined) {
    console.error("usage: node build.mjs <folder>");
    process.exit(2);
  }
  console.log(`haiyo-connect.mjs: ${await buildProgram({ file: join(resolve(folder), "haiyo-connect.mjs") })} bytes`);
}
