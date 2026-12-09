import { NOTHING, ReadError, relationships, scanPart, type Emitter } from "./scan.ts";
import type { Zip } from "./zip.ts";

/**
 * A PowerPoint deck (.pptx) in the reading child (design 2026-12-09 §5): the slides in the order `ppt/presentation.xml` lists them;
 * notes, comments, masters and layouts are never opened. Every slide is counted whole first (scan.ts), then read.
 */

/** The part that makes a zip a deck. */
export const PPTX_MAIN = "ppt/presentation.xml";

/** The slides' parts, in deck order. */
async function deck(zip: Zip): Promise<string[]> {
  const ids: string[] = [];
  let listing = false;
  await scanPart(zip, PPTX_MAIN, {
    open(name, attrs) {
      if (name === "sldIdLst") listing = true;
      else if (name === "sldId" && listing) {
        const id = attrs.prefixed("id");
        if (id !== undefined) ids.push(id);
      }
    },
    close(name) {
      if (name === "sldIdLst") listing = false;
    },
    text() {},
  });
  const rels = await relationships(zip, PPTX_MAIN);
  return ids.map((id) => {
    const rel = rels.get(id);
    if (rel === undefined || rel.type !== "slide") throw new ReadError("damaged", "a slide without its part");
    return rel.part;
  });
}

export async function readPptx(zip: Zip, _out: Emitter): Promise<void> {
  const slides = await deck(zip);
  for (const part of slides) await scanPart(zip, part, NOTHING);
}
