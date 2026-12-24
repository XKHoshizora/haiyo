import { z } from "zod";
import { modelLevels } from "./levels.ts";

/**
 * What only the catalogue says of a model, each there only as `true` (absent: no, or not said — never guessed from a
 * name's wording): `reportedTools` (its replies can call tools: the catalogue's `tools`), `audioIn` / `videoIn` (takes
 * audio, video), `imageOut` / `videoOut` / `audioOut` (answers with images, video, audio), `alwaysThinks` (its lab gives no way to
 * stop it thinking: 不思考 is no level of it, models/resolve.ts `sendableLevels`).
 *
 * `reportedTools` is not called `tools` because a saved model stores a `tools` of its own (providers/store.ts: its
 * owner's choice, a failure found, a success found), and the two must stay apart on every wire — like `reportedLevels`
 * beside `reasoningLevels`. The others are never stored and never accepted from a client, so nothing can be
 * confused with them and they keep their plain names.
 */
export const ABILITY_KEYS = ["reportedTools", "audioIn", "videoIn", "imageOut", "videoOut", "audioOut", "alwaysThinks"] as const;
export type Abilities = { [K in (typeof ABILITY_KEYS)[number]]?: true };

/** The abilities among `from`'s keys (a `ModelHints`'), and nothing else of it. */
export function abilitiesOf(from: Abilities): Abilities {
  const out: Abilities = {};
  for (const key of ABILITY_KEYS) if (from[key] === true) out[key] = true;
  return out;
}

export const mediaAbilities = {
  audioIn: z.literal(true).optional(),
  videoIn: z.literal(true).optional(),
  imageOut: z.literal(true).optional(),
  videoOut: z.literal(true).optional(),
  audioOut: z.literal(true).optional(),
};

export const catalogEntry = z.strictObject({
  id: z.string().min(1),
  lab: z.string(),
  name: z.string().min(1),
  vision: z.boolean(),
  pdf: z.boolean(),
  reasoning: z.boolean(),
  chat: z.boolean(),
  contextTokens: z.number().int().positive().optional(),
  reasoningLevels: modelLevels.optional(),
  alwaysThinks: z.literal(true).optional(),
  tools: z.literal(true).optional(),
  ...mediaAbilities,
  cost: z.strictObject({ input: z.number().min(0), output: z.number().min(0) }).optional(),
  costUpTo: z.number().int().positive().optional(),
  costPartial: z.literal(true).optional(),
});
export type CatalogEntry = z.infer<typeof catalogEntry>;

/** A trie of the catalogue's ids, one character a step: finds the longest id a name starts with in one pass over the name. */
interface Node {
  next: Map<string, Node>;
  entry?: CatalogEntry;
}
/** Puts `entry` at `id` unless something is there already (the first entry of an id two labs share wins). */
function index(root: Node, id: string, entry: CatalogEntry): void {
  let node = root;
  for (const ch of id) {
    let child = node.next.get(ch);
    if (!child) node.next.set(ch, (child = { next: new Map() }));
    node = child;
  }
  node.entry ??= entry;
}
/** The entry at exactly `id`, or none. */
function at(root: Node, id: string): CatalogEntry | undefined {
  let node: Node | undefined = root;
  for (const ch of id) if (!(node = node.next.get(ch))) return undefined;
  return node.entry;
}
/** The entry of the longest id `name` starts with, followed by its end or `-`. */
function longestPrefix(root: Node, name: string): CatalogEntry | undefined {
  let node: Node | undefined = root;
  let best: CatalogEntry | undefined;
  for (let i = 0; node; i++) {
    if (node.entry && (i === name.length || name[i] === "-")) best = node.entry;
    if (i === name.length) break;
    node = node.next.get(name[i]!);
  }
  return best;
}

/** A trailing date (`-20251101`, `-2025-11-01`): one fixed-width test at the end. */
const DATE_SUFFIX = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;
/** A name without a trailing `-latest`, then without a trailing date. */
export const undated = (name: string): string => (name.endsWith("-latest") ? name.slice(0, -"-latest".length) : name).replace(DATE_SUFFIX, "");

/** What a snapshot entry says of the abilities (its `tools` is `reportedTools` from here on). */
type EntryAbilities = Pick<CatalogEntry, "id" | "tools" | "audioIn" | "videoIn" | "imageOut" | "videoOut" | "audioOut" | "alwaysThinks">;
const entryAbilities = (e: EntryAbilities): Abilities => abilitiesOf({ ...e, ...(e.tools === true ? { reportedTools: true as const } : {}) });

/**
 * Each id's abilities. An id two labs list (the snapshot keeps both entries) has an ability only when every entry of it
 * says so: which lab's model a provider serves under that id is not known, so only what holds for all is answered.
 */
export function mergedAbilities(entries: readonly EntryAbilities[]): Map<string, Abilities> {
  const out = new Map<string, Abilities>();
  for (const entry of entries) {
    const mine = entryAbilities(entry);
    const held = out.get(entry.id);
    out.set(entry.id, held === undefined ? mine : abilitiesOf(Object.fromEntries(ABILITY_KEYS.filter((key) => held[key] === true && mine[key] === true).map((key) => [key, true as const]))));
  }
  return out;
}

/** Build apart from the live catalogue. An alias must never take a real id's place, even when the alias sorts first. */
export function indexHints(entries: readonly CatalogEntry[]) {
  const root: Node = { next: new Map() };
  for (const entry of entries) index(root, entry.id, entry);
  for (const entry of entries) index(root, undated(entry.id), entry);
  return {
    at: (id: string) => at(root, id),
    longestPrefix: (name: string) => longestPrefix(root, name),
    abilities: mergedAbilities(entries),
  };
}
