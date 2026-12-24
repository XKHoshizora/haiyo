import { readdirSync, readFileSync } from "node:fs";
import { expect } from "vitest";
import type { Db } from "../../src/db.ts";
import { openPlaces } from "../../src/words/job.ts";
import { locksNewWords } from "../../src/words/lock.ts";
import { ownWordsIn, unknownIn } from "../../src/words/statement.ts";
import { textsOf } from "./sql-texts.ts";

/**
 * Whatever a test made the service write is locked: asked after every test of every file (harness.ts), by the indexes of open rows. So each
 * route, worker and command that any test goes through is held to it, those of next year too, and nobody has to think of it.
 *
 * What a test's own statement holds or makes (`insert into owner_notes … values ($1, 'a note')`, `… 'note ' || i`) is no word of the service's and lies open: the
 * columns such a statement of this file, or of a helper, writes are not asked about. A file that writes open rows on purpose says so
 * (`useApp({ openWords: true })`).
 */
export async function nothingLeftOpen(db: Db): Promise<void> {
  if (!locksNewWords()) return;
  const open = await openPlaces(db);
  if (open.length === 0) return;
  const own = ownPlaces(expect.getState().testPath!);
  const left = open.filter((place) => !own.has(place));
  if (left.length > 0) throw new Error(`words were stored without their lock by the test before this point: ${left.join(", ")} (src/words/door.ts locks what a statement gives as a parameter)`);
}

let known: { file: string; places: Set<string> } | null = null;
function ownPlaces(file: string): Set<string> {
  if (known?.file === file) return known.places;
  const places = new Set<string>();
  const helpers = new URL("./", import.meta.url);
  for (const source of [file, ...readdirSync(helpers).filter((f) => f.endsWith(".ts")).map((f) => new URL(f, helpers))]) {
    for (const { text } of textsOf(readFileSync(source, "utf8"))) {
      if (!/insert\s+into|update/i.test(text)) continue;
      // (What the test puts into its statement with `${…}` stands there too: as a text of its own, or inside one.)
      for (const sql of [text, text.replaceAll(" x_ ", " 'x' ")]) {
        try {
          for (const place of [...ownWordsIn(sql), ...unknownIn(sql)]) places.add(place);
        } catch {
          // (One the door would refuse never ran.)
        }
      }
    }
  }
  known = { file, places };
  return places;
}
