import { Flow } from "./docx.ts";
import { NOTHING, ReadError, relationships, scanPart, type Emitter } from "./scan.ts";
import type { Zip } from "./zip.ts";

/**
 * A PowerPoint deck (.pptx) in the reading child (design 2026-12-09 §5): the slides in the order `ppt/presentation.xml` lists them;
 * notes, comments, masters and layouts are never opened. Every slide is counted whole first (scan.ts), then read.
 *
 * What is read: `## 第 N 页` per shown slide (numbered among the shown ones: a hidden slide is not counted either), then its text —
 * paragraphs as lines, a table's rows as lines with their cells by tabs. A hidden slide, a hidden shape or group, and all but one of
 * the alternatives of content written more than once (`mc:AlternateContent`: the first `mc:Choice` all of whose `Requires` namespaces
 * the reader reads, `READ_NAMESPACES`; with none such, the `mc:Fallback`) are not read.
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

/** Things on a slide that `cNvPr hidden` can hide, with everything inside them. */
const SHAPES = new Set(["sp", "grpSp", "graphicFrame", "pic", "cxnSp", "contentPart"]);

/** Thrown to leave a hidden slide at its first tag. */
class HiddenSlide extends Error {}

/**
 * The namespaces whose content the reader reads (Markup Compatibility: a `mc:Choice` is taken only when it requires none other):
 * PresentationML, DrawingML and relationships, transitional and strict, and PowerPoint's own 2010 and 2012 extensions of PresentationML,
 * whose choices hold the same shapes and text. Any other (a chart, ink, a 3D model, VML) leaves the set to a later choice or its fallback.
 */
const READ_NAMESPACES = new Set([
  "http://schemas.openxmlformats.org/presentationml/2006/main",
  "http://schemas.openxmlformats.org/drawingml/2006/main",
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
  "http://purl.oclc.org/ooxml/presentationml/main",
  "http://purl.oclc.org/ooxml/drawingml/main",
  "http://purl.oclc.org/ooxml/officeDocument/relationships",
  "http://schemas.microsoft.com/office/powerpoint/2010/main",
  "http://schemas.microsoft.com/office/powerpoint/2012/main",
]);

export async function readPptx(zip: Zip, out: Emitter): Promise<void> {
  const slides = await deck(zip);
  // A relationship and its type are both written by the file. A notes page even has the same shape tree as a slide. Check
  // the root in the counting pass, before a full first page could stop us looking at the rest of the deck.
  for (const part of slides) {
    let root = true;
    await scanPart(zip, part, {
      ...NOTHING,
      open(name) {
        if (root && name !== "sld") throw new ReadError("damaged", "a slide relationship to a different kind of part");
        root = false;
      },
    });
  }

  const flow = new Flow(out);
  let shown = 0;
  for (const part of slides) {
    const stack: string[] = [];
    const shapes: boolean[] = []; // each open shape: hidden?
    const chosen: boolean[] = []; // each open AlternateContent: has one of its choices been taken?
    const scopes: Array<Array<[string, string]>> = []; // the namespace prefixes each open tag declares
    /** Whether every namespace prefix of a choice's `Requires` is declared in scope with a URI the reader reads. */
    const readable = (requires: string | undefined): boolean => {
      const prefixes = (requires ?? "").split(/\s+/).filter((x) => x !== "");
      const uri = (prefix: string): string | undefined => {
        for (let k = scopes.length - 1; k >= 0; k--) for (const [p, u] of scopes[k]!) if (p === prefix) return u;
        return undefined;
      };
      return prefixes.length > 0 && prefixes.every((x) => READ_NAMESPACES.has(uri(x) ?? ""));
    };
    let skipping = -1;
    let inText = false;
    const unseen = () => skipping >= 0 || shapes.includes(true);
    try {
      await scanPart(zip, part, {
        open(name, attrs) {
          stack.push(name);
          scopes.push(attrs.declared());
          if (stack.length === 1) {
            if (["0", "false", "off"].includes(attrs.get("show") ?? "1")) throw new HiddenSlide();
            out.emit(`## 第 ${++shown} 页\n`);
            return;
          }
          if (skipping >= 0) return;
          // The alternatives describe the same space on the slide: one of them is read — the first choice the reader reads all of,
          // else the fallback — never two. A choice can contain alternatives of its own, independent of its siblings and parent.
          if (name === "AlternateContent") chosen.push(false);
          const alternative = (name === "Choice" || name === "Fallback") && stack.at(-2) === "AlternateContent";
          if (alternative && (chosen.at(-1) || (name === "Choice" && !readable(attrs.get("Requires"))))) {
            skipping = stack.length;
            return;
          }
          if (alternative) chosen[chosen.length - 1] = true;
          if (SHAPES.has(name)) shapes.push(false);
          else if (name === "cNvPr" && ["1", "true"].includes(attrs.get("hidden") ?? "") && shapes.length > 0) shapes[shapes.length - 1] = true;
          else if (unseen()) return;
          else if (name === "t") inText = stack[stack.length - 2] === "r" || stack[stack.length - 2] === "fld";
          else if (name === "br") flow.lineBreak();
          else if (name === "tbl") flow.tableStart();
          else if (name === "tr") flow.rowStart();
          else if (name === "tc") flow.cellStart();
        },
        close(name) {
          const depth = stack.length;
          stack.pop();
          scopes.pop();
          if (skipping >= 0) {
            if (depth === skipping) skipping = -1;
            return;
          }
          if (name === "AlternateContent") chosen.pop();
          if (SHAPES.has(name)) {
            shapes.pop();
            return;
          }
          if (unseen()) return;
          if (name === "t") inText = false;
          else if (name === "p") flow.paragraphEnd();
          else if (name === "tr") flow.rowEnd();
          else if (name === "tbl") flow.tableEnd();
        },
        text(s) {
          if (inText && !unseen()) flow.text(s);
        },
      });
    } catch (err) {
      if (!(err instanceof HiddenSlide)) throw err;
    }
  }
}
