// Writes src/providers/model-catalog.json, the reduced snapshot of the models.dev catalogue that `modelHints`
// (src/providers/hints.ts) looks model names up in, src/providers/provider-catalog.json (the catalogue's providers by
// their API host, with their model ids: `catalogueModels`, src/providers/catalogue.ts), and their README (source, date,
// licence, entry count). Run by hand,
// `npm run catalog:update`: it downloads https://models.dev/models.json and https://models.dev/api.json, parses them
// as JSON (nothing in them is ever run) and keeps only what the snapshot needs. `npm run catalog:update -- <models.json>
// <api.json>` reads saved copies instead. The same reduction runs in the service (src/providers/catalog-refresh.ts).
//
// Two flags, for the daily update (.github/workflows/catalog-update.yml): `--guard` refuses (exit 1, nothing written) a
// snapshot that, against the one on disk, shrank by more than 20 %, lost more than 5 % of the ids that had abilities,
// lost more than 20 % of one ability, or flipped one ability on more than 20 % of the models both have (`guardCatalog`),
// and a provider list that lost more than 20 % of its providers or model ids (`guardProviders`); `--summary=<file>` writes what changed against the one on disk (`catalogSummary`: models added,
// removed, abilities changed) to that file, for the commit message.
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { ABILITIES, API_URL, GUARD, MAX_DOWNLOAD_BYTES, MODELS_URL, abilitiesOf, guardCatalog, guardProviders, isObject, keyOf, reduceCatalog, reduceProviders } from "../src/providers/catalog-reduction.ts";

export { ABILITIES, DNS_NAME, guardCatalog, guardProviders, reduceCatalog, reduceProviders } from "../src/providers/catalog-reduction.ts";

/** How often a download is tried, and how long is waited between tries. */
const DOWNLOAD = { tries: 3, waitMs: 5_000 };
/** How many names of each kind a summary lists (`catalogSummary`). */
const SUMMARY_NAMES = 20;

const sorted = (list) => list.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/**
 * What an update changed, by `lab/id`, each list sorted: the models `next` has and `prev` had not, those it lost, and
 * those in both whose abilities (`ABILITIES`) differ. A name, a context, the levels or `chat` are no ability.
 */
export function diffCatalog(prev, next) {
  const was = new Map(prev.map((e) => [keyOf(e), e]));
  const is = new Map(next.map((e) => [keyOf(e), e]));
  return {
    added: sorted([...is.keys()].filter((k) => !was.has(k))),
    removed: sorted([...was.keys()].filter((k) => !is.has(k))),
    changed: sorted([...is.keys()].filter((k) => was.has(k) && abilitiesOf(was.get(k)) !== abilitiesOf(is.get(k)))),
  };
}

/** A summary's line: the count, then at most `SUMMARY_NAMES` names and how many more. */
const named = (title, keys) =>
  `${title} (${keys.length}): ${keys.length === 0 ? "none" : keys.slice(0, SUMMARY_NAMES).join(", ")}${keys.length > SUMMARY_NAMES ? `, and ${keys.length - SUMMARY_NAMES} more` : ""}`;

/** What an update's commit message says below its first line: the counts, what `diffCatalog` found, and how many models have each kept ability. */
export function catalogSummary(prev, next) {
  const diff = diffCatalog(prev, next);
  const count = (a) => next.filter((e) => e[a] === true).length;
  return [
    `Models: ${prev.length} -> ${next.length}`,
    named("Added", diff.added),
    named("Removed", diff.removed),
    named("Abilities changed", diff.changed),
    `With tools: ${count("tools")}; audio in: ${count("audioIn")}; video in: ${count("videoIn")}; image out: ${count("imageOut")}; video out: ${count("videoOut")}; audio out: ${count("audioOut")}`,
  ].join("\n");
}

/** The snapshot as written: one entry per line, so that an update reads as a diff of models (or of providers). */
export const formatCatalog = (entries) => `[\n${entries.map((e) => `  ${JSON.stringify(e)}`).join(",\n")}\n]\n`;

const LICENCE = `MIT License

Copyright (c) 2025 models.dev

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

/** The snapshot's README: where it came from, when, under what licence, how many entries (and providers). */
export function catalogReadme({ fetched, count, providers }) {
  return `# model-catalog.json

A reduced snapshot of the [models.dev](https://models.dev) model catalogue (repository anomalyco/models.dev): what
\`modelHints\` (\`hints.ts\`) knows about a model by its id. Generated by \`npm run catalog:update\`
(\`scripts/update-model-catalog.mjs\`); do not edit it by hand. The service reads it from here and never fetches the
catalogue itself.

- Source: ${MODELS_URL} (the canonical models) and ${API_URL} (each lab's own entry, for its thinking levels; and each provider's API address and model ids, for provider-catalog.json)
- Fetched: ${fetched}
- Licence: MIT (below)
- Entries: ${count}${providers === undefined ? "" : `\n- Providers (provider-catalog.json): ${providers}`}

Each entry: \`id\` (the model id, lower case), \`lab\`, \`name\` (its display name), \`vision\` (takes images), \`pdf\` (takes
PDFs), \`reasoning\`, \`chat\` (takes and answers text, and is not an embedding, reranking, speech, transcription, image,
video or realtime model), \`contextTokens\` (when the catalogue gives one), \`reasoningLevels\` (the lab's \`effort\`
values among \`none\`, \`low\`, \`medium\`, \`high\`, \`xhigh\`, \`max\`, when it has them), \`alwaysThinks\` (only as \`true\`: the lab gives
no way to stop it thinking, so 不思考 is not offered for it and a reply that asked for it runs at its lowest level), and six abilities that are there only as
\`true\` (absent: no, or the catalogue does not say): \`tools\` (the catalogue's \`tool_call\`), \`audioIn\` and \`videoIn\`
(takes audio, video), \`imageOut\`, \`videoOut\` and \`audioOut\` (answers with images, video, audio). And \`cost\`, when the catalogue gives
both halves: the lab's official price, \`{input, output}\` in US dollars per million tokens (what the site's own models' points
follow; never shown for a person's provider), with \`costUpTo\`, the longest prompt in tokens it holds for, when the lab asks more
for a longer one (a site model's window ends there).

An ability is answered only for the model itself (its id, or the id without a \`-latest\` or date suffix), never for a
name that merely starts with an id. This catalogue's \`tools\` reaches a client as \`reportedTools\`, beside the \`tools\` a
saved provider model stores (its owner's choice, a reply that failed for lack of tools, a reply whose tool call ran);
the two are never merged by the service. Whoever draws the mark reads them in this order: stored \`false\` > stored
\`true\` > \`reportedTools\` > unknown (app/service/README.md, "Model providers").

## Daily update

\`.github/workflows/catalog-update.yml\` runs the script once a day (and by hand: Actions > "Model catalogue update" >
Run workflow, once its trigger is on the default branch: docs/dev/ci.md) with \`--guard\`: nothing is written when,
against the previous snapshot, the new one shrank by more than ${GUARD.maxShrink * 100} %, lost more than ${GUARD.maxAbleLost * 100} % of the ids that had abilities, lost
more than ${GUARD.maxAbilityLost * 100} % of one ability, changed one ability on more than ${GUARD.maxAbilityFlipped * 100} % of the models both have, or the provider list lost
more than ${GUARD.maxShrink * 100} % of its providers or model ids. A changed snapshot is committed to the development branch only
after the service type check and the tests that read it pass; the commit message says what was added, removed and
changed.

# provider-catalog.json

From the same api.json: the catalogue's providers that name their API address, what \`catalogueModels\`
(\`catalogue.ts\`) offers a provider whose address has no model list (\`POST /api/providers/:id/models/list\`). Each entry:
\`id\` (the catalogue's provider id), \`hosts\` (the host name of its \`api\` address, lower case) and \`models\` (its model ids
as it names them, sorted).

## Licence of the catalogue data

${LICENCE}`;
}

async function downloadOnce(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000), headers: { accept: "application/json" } });
  if (res.status !== 200) throw new Error(`${url}: HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > MAX_DOWNLOAD_BYTES) throw new Error(`${url}: larger than expected`);
  return text;
}

/** One download, tried `DOWNLOAD.tries` times in all (a network error, a status other than 200): the last failure is thrown. */
async function download(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await downloadOnce(url);
    } catch (err) {
      if (attempt >= DOWNLOAD.tries) throw err;
      console.error(`${err instanceof Error ? err.message : err}; trying again (${attempt + 1}/${DOWNLOAD.tries})`);
      await new Promise((done) => setTimeout(done, DOWNLOAD.waitMs));
    }
  }
}

/** The snapshot on disk as a list; none (empty) when there is no file yet. */
function previousCatalog(file) {
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  return Array.isArray(parsed) ? parsed.filter(isObject) : [];
}

async function main() {
  const args = process.argv.slice(2);
  const flags = args.filter((a) => a.startsWith("--"));
  const unknown = flags.filter((f) => f !== "--guard" && !/^--summary=.+/.test(f));
  if (unknown.length > 0) throw new Error(`unknown option ${unknown[0]} (--guard, --summary=<file>)`);
  const guard = flags.includes("--guard");
  const summaryFile = flags.find((f) => f.startsWith("--summary="))?.slice("--summary=".length);
  const [modelsFile, apiFile] = args.filter((a) => !a.startsWith("--"));
  if (Boolean(modelsFile) !== Boolean(apiFile)) throw new Error("give both saved files (models.json and api.json), or neither");
  const models = JSON.parse(modelsFile ? readFileSync(modelsFile, "utf8") : await download(MODELS_URL));
  const api = JSON.parse(apiFile ? readFileSync(apiFile, "utf8") : await download(API_URL));
  const entries = reduceCatalog(models, api);
  if (entries.length < 100) throw new Error(`only ${entries.length} models: not writing a snapshot that small`);
  const providers = reduceProviders(api);
  if (providers.length < 20) throw new Error(`only ${providers.length} providers with an API address: not writing a snapshot that small`);
  const fetched = (modelsFile ? statSync(modelsFile).mtime : new Date()).toISOString().slice(0, 10);
  const dir = new URL("../src/providers/", import.meta.url);
  const previous = previousCatalog(new URL("model-catalog.json", dir));
  const previousProviders = previousCatalog(new URL("provider-catalog.json", dir));
  if (guard) {
    guardCatalog(previous, entries);
    guardProviders(previousProviders, providers);
  }
  const providersBefore = previousProviders.length;
  const summary = `${catalogSummary(previous, entries)}\nProviders (provider-catalog.json): ${providersBefore} -> ${providers.length}`;
  if (summaryFile) writeFileSync(summaryFile, `${summary}\n`);
  writeFileSync(new URL("model-catalog.json", dir), formatCatalog(entries));
  writeFileSync(new URL("provider-catalog.json", dir), formatCatalog(providers));
  writeFileSync(new URL("model-catalog.README.md", dir), catalogReadme({ fetched, count: entries.length, providers: providers.length }));
  console.log(`model-catalog.json: ${entries.length} models (${entries.filter((e) => e.reasoningLevels).length} with their thinking levels), fetched ${fetched}`);
  console.log(`provider-catalog.json: ${providers.length} providers, ${providers.reduce((n, p) => n + p.models.length, 0)} model ids`);
  console.log(summary);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
