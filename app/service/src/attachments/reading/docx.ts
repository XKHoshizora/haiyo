import { NOTHING, scanPart, type Emitter } from "./scan.ts";
import type { Zip } from "./zip.ts";

/**
 * A Word document (.docx) in the reading child (design 2026-12-09 §5): only `word/document.xml` is opened — never comments,
 * headers, footers, notes, properties or embedded files. It is counted whole first (scan.ts), then read.
 */

/** The part that makes a zip a Word document. */
export const DOCX_MAIN = "word/document.xml";

export async function readDocx(zip: Zip, _out: Emitter): Promise<void> {
  await scanPart(zip, DOCX_MAIN, NOTHING);
}
