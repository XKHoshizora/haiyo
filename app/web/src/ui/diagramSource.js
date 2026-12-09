// What a picture made from source is, before anything shows it (ui/DiagramBlock.jsx shows it): which fences are pictures, how big a
// source may be, where the closed diagram fences of a person's text are, and an SVG text as a picture's file — the text itself with
// its namespace declared, and its own size read from its root tag. Plain functions on text: nothing here parses the SVG into the page
// or cleans it. What keeps it harmless is how it is shown: only ever through an <img> of a blob (the browser's rules for a picture:
// no script, nothing fetched, nothing of the page reached).

/** The languages of a fence that is drawn: a Mermaid diagram, an SVG drawing. */
export const DIAGRAM_KINDS = Object.freeze(["mermaid", "svg"]);
/** The most an SVG may be (its UTF-8 bytes), as a fence or as a file: a larger one stays code, or a file card. */
export const SVG_MAX_BYTES = 512 * 1024;
/** The longest Mermaid source drawn, in characters: Mermaid's work cannot be interrupted once it runs, so it is bounded by size. */
export const MERMAID_MAX_CHARS = 10000;

const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";

/** "mermaid", "svg" or null: what a code block's classes (`language-…`, the Markdown tree's) say it is. */
export function diagramKind(classNames) {
  if (!Array.isArray(classNames)) return null;
  for (const name of classNames) {
    if (typeof name !== "string" || !name.startsWith("language-")) continue;
    const language = name.slice("language-".length).toLowerCase();
    if (DIAGRAM_KINDS.includes(language)) return language;
  }
  return null;
}

/** Whether a file is an SVG by its name (the service serves one as an opaque download, whatever it holds: the name is all there is). */
export const isSvgName = (name) => typeof name === "string" && /\.svg$/i.test(name);

/** Whether a text is within SVG_MAX_BYTES once encoded (counted only when its length leaves it in doubt). */
function withinSvgCap(text) {
  if (text.length * 3 <= SVG_MAX_BYTES) return true;
  if (text.length > SVG_MAX_BYTES) return false;
  return new TextEncoder().encode(text).length <= SVG_MAX_BYTES;
}

// ───────── the root tag

const SPACE = /\s/;

/** Where a run of `<?…?>`, `<!--…-->` and `<!DOCTYPE…>` (and white space) that may come before the root ends, from `i`; -1 when one never ends. */
function skipProlog(text, i) {
  for (;;) {
    while (i < text.length && SPACE.test(text[i])) i += 1;
    if (text.startsWith("<?", i)) {
      const end = text.indexOf("?>", i + 2);
      if (end === -1) return -1;
      i = end + 2;
    } else if (text.startsWith("<!--", i)) {
      const end = text.indexOf("-->", i + 4);
      if (end === -1) return -1;
      i = end + 3;
    } else if (text.startsWith("<!DOCTYPE", i) || text.startsWith("<!doctype", i)) {
      // (An internal subset in brackets may hold a `>` of its own.)
      const bracket = text.indexOf("[", i);
      const close = text.indexOf(">", i);
      if (close === -1) return -1;
      if (bracket !== -1 && bracket < close) {
        const end = text.indexOf("]", bracket);
        const after = end === -1 ? -1 : text.indexOf(">", end);
        if (after === -1) return -1;
        i = after + 1;
      } else {
        i = close + 1;
      }
    } else {
      return i;
    }
  }
}

/**
 * The document's root start tag, when it is `<svg …>`: `{ nameEnd, attrs }` — where its name ends (where a declaration can go) and its
 * attributes by name, as written. Null when the text does not start (after a prolog, comments and a doctype) with an `<svg` element,
 * or its start tag never ends: then it is not an SVG document. One pass over the tag.
 */
export function svgRoot(text) {
  const start = skipProlog(text, 0);
  if (start === -1 || !text.startsWith("<svg", start)) return null;
  const nameEnd = start + 4;
  if (nameEnd >= text.length || !(SPACE.test(text[nameEnd]) || text[nameEnd] === ">" || text[nameEnd] === "/")) return null;
  const attrs = new Map();
  let i = nameEnd;
  for (;;) {
    while (i < text.length && SPACE.test(text[i])) i += 1;
    if (i >= text.length) return null;
    if (text[i] === ">" || text.startsWith("/>", i)) return { nameEnd, attrs };
    let j = i;
    while (j < text.length && !SPACE.test(text[j]) && text[j] !== "=" && text[j] !== ">" && text[j] !== "/") j += 1;
    if (j === i) return null;
    const name = text.slice(i, j);
    i = j;
    while (i < text.length && SPACE.test(text[i])) i += 1;
    if (text[i] !== "=") {
      attrs.set(name, "");
      continue;
    }
    i += 1;
    while (i < text.length && SPACE.test(text[i])) i += 1;
    const quote = text[i];
    if (quote !== '"' && quote !== "'") return null;
    const end = text.indexOf(quote, i + 1);
    if (end === -1) return null;
    attrs.set(name, text.slice(i + 1, end));
    i = end + 1;
  }
}

/** A length of the root tag in pixels (a number, or a number of `px`); null for anything else (a percentage, another unit). */
function pixels(value) {
  const found = /^\s*(\d*\.?\d+(?:e[-+]?\d+)?)\s*(?:px)?\s*$/i.exec(value ?? "");
  const n = found ? Number(found[1]) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * The picture's own size from its root tag's `width`, `height` and `viewBox`: `{ width, height }`, or null when it does not say one
 * (the browser then gives a picture without a size its default, and the shape is known only once it has loaded).
 */
export function svgSize(attrs) {
  let width = pixels(attrs.get("width"));
  let height = pixels(attrs.get("height"));
  if (width && height) return { width, height };
  const box = (attrs.get("viewBox") ?? "").trim().split(/[\s,]+/).map(Number);
  const [boxWidth, boxHeight] = box.length === 4 ? box.slice(2) : [NaN, NaN];
  if (!(boxWidth > 0 && boxHeight > 0 && Number.isFinite(boxWidth) && Number.isFinite(boxHeight))) return null;
  if (width) height = (width * boxHeight) / boxWidth;
  else if (height) width = (height * boxWidth) / boxHeight;
  else [width, height] = [boxWidth, boxHeight];
  return { width, height };
}

/**
 * An SVG text as the file of a picture: `{ svg, width, height }` (the size null when the SVG does not say one), or null — empty, over
 * SVG_MAX_BYTES, or not an SVG document. The text is kept as it is, except that what comes before its prolog is dropped and the root is
 * given the SVG namespace (and XLink's, when it uses `xlink:`) when it does not declare it: as a file of its own an SVG without them is
 * not drawn at all (written for a web page, it often has none). Whether it parses is the browser's to say: an <img> that cannot draw it
 * fails to load.
 */
export function svgPicture(text) {
  if (typeof text !== "string") return null;
  const source = text.replace(/^\uFEFF/, "").trimStart();
  if (source === "" || !withinSvgCap(source)) return null;
  const root = svgRoot(source);
  if (!root) return null;
  const added = [];
  if (!root.attrs.has("xmlns")) added.push(`xmlns="${SVG_NS}"`);
  if (!root.attrs.has("xmlns:xlink") && source.includes("xlink:")) added.push(`xmlns:xlink="${XLINK_NS}"`);
  const svg = added.length > 0 ? `${source.slice(0, root.nameEnd)} ${added.join(" ")}${source.slice(root.nameEnd)}` : source;
  if (added.length > 0 && !withinSvgCap(svg)) return null;
  const size = svgSize(root.attrs);
  return { svg, width: size?.width ?? null, height: size?.height ?? null };
}

/**
 * Mermaid's SVG (ui/mermaidRender.js) as the file of a picture, or null. Mermaid hands its drawing over as the page's HTML serializer
 * wrote it, which is not always well-formed XML (`&nbsp;`, a `<br>`), and with a width of 100%, which a picture alone has no size for.
 * So it is read by an inert document of its own (a DOMParser's: no script runs there and nothing is fetched; nothing of it ever enters
 * the page), given its size from its viewBox, and written back as XML; then it is a picture like any SVG (`svgPicture`).
 */
export function mermaidPicture(markup) {
  if (typeof markup !== "string" || markup === "" || markup.length > SVG_MAX_BYTES) return null;
  const doc = new DOMParser().parseFromString(markup, "text/html");
  const svg = doc.body.firstElementChild;
  if (!svg || svg.localName !== "svg" || svg.namespaceURI !== SVG_NS) return null;
  const size = svgSize(new Map([...svg.attributes].map((a) => [a.name, a.value])));
  if (size) {
    svg.setAttribute("width", String(Math.ceil(size.width)));
    svg.setAttribute("height", String(Math.ceil(size.height)));
  }
  // (A namespace written as an attribute of an HTML element — a label's, in a <foreignObject> — is a plain attribute to the HTML parser;
  // the XML writer declares every namespace itself, and would write that one a second time.)
  for (const el of svg.querySelectorAll("*")) {
    for (const attr of [...el.attributes]) if (attr.namespaceURI === null && /^xmlns(?::|$)/.test(attr.name)) el.removeAttributeNode(attr);
  }
  return svgPicture(new XMLSerializer().serializeToString(svg));
}

// ───────── the box in the bubble

/**
 * The box a picture is drawn in: at most its own size and DIAGRAM_BOX.maxHeight tall, in its own shape (never cut: a diagram cut is a
 * diagram wrong), narrower only as the bubble is (the stylesheet's `max-width: 100%`). A diagram is read rather than glanced at, so it
 * may be as wide as the text it stands in (a photo's box is 280 wide at most, ui/thumbSize.js). While its size is not known: WAITING_BOX.
 */
export const DIAGRAM_BOX = Object.freeze({ maxHeight: 400, minWidth: 96 });
export const WAITING_BOX = Object.freeze({ width: 280, ratio: "3 / 2" });

/** `{ width (px), ratio (CSS) }` for a picture of `size`, or null when the size is not known. */
export function diagramBox(size) {
  const { width, height } = size ?? {};
  if (!(width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height))) return null;
  const fitted = Math.min(width, (DIAGRAM_BOX.maxHeight * width) / height);
  return { width: Math.round(Math.max(Math.min(width, DIAGRAM_BOX.minWidth), fitted)), ratio: `${width} / ${height}` };
}

// ───────── a person's text

const OPENING = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const CLOSING = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

/**
 * A person's text in parts, when it holds a closed fence whose language is a diagram's: `[{ start, text }` (plain text, from `start` in
 * the text) `| { start, kind, source }]`, the line break on either side of a fence left out (the picture is a block of its own); null
 * when there is none. A person's message is not Markdown: only these fences are read, by the rule a Markdown fence follows — an opening
 * of three or more backticks or tildes (up to three spaces in), a closing of the same character at least as long, with nothing after
 * it; the opening's indentation is taken off each line inside. A fence still open at the end is text, and so is every other fence
 * (a diagram's opening inside one is its text). One pass over the lines.
 */
export function diagramParts(text) {
  if (typeof text !== "string" || (!text.includes("```") && !text.includes("~~~"))) return null;
  const fences = [];
  let open = null;
  for (let start = 0; start <= text.length; ) {
    const newline = text.indexOf("\n", start);
    const stop = newline === -1 ? text.length : newline;
    const line = text.slice(start, stop).replace(/\r$/, "");
    if (!open) {
      const found = OPENING.exec(line);
      // (A backtick fence's info has no backtick: ```` ```a`b ```` is inline code, not a fence.)
      if (found && !(found[2][0] === "`" && found[3].includes("`"))) {
        const language = found[3].trim().split(/\s+/)[0].toLowerCase();
        const indent = new RegExp(`^ {0,${found[1].length}}`);
        open = { start, fence: found[2], indent, kind: DIAGRAM_KINDS.includes(language) ? language : null, lines: [] };
      }
    } else {
      const closing = CLOSING.exec(line);
      if (closing && closing[1][0] === open.fence[0] && closing[1].length >= open.fence.length) {
        if (open.kind) fences.push({ start: open.start, end: stop, kind: open.kind, source: open.lines.join("\n") });
        open = null;
      } else {
        open.lines.push(line.replace(open.indent, ""));
      }
    }
    start = stop + 1;
  }
  if (fences.length === 0) return null;
  const parts = [];
  let at = 0;
  for (const fence of fences) {
    const before = fence.start > at && text[fence.start - 1] === "\n" ? fence.start - 1 : fence.start;
    if (before > at) parts.push({ start: at, text: text.slice(at, before) });
    parts.push({ start: fence.start, kind: fence.kind, source: fence.source });
    at = text[fence.end] === "\n" ? fence.end + 1 : fence.end;
  }
  if (at < text.length) parts.push({ start: at, text: text.slice(at) });
  return parts;
}
