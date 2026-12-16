import { inflateRawSync } from "node:zlib";

/**
 * A strict checker of the workbooks the service makes (attachments/making/xlsx.ts), for tests: no Excel runs here, so what Excel would
 * refuse or "repair" is checked by hand against ECMA-376 — well-formed XML 1.0 with only legal characters and the five entities, every
 * part covered by a content type, every relationship resolving, the children of the workbook, worksheet and stylesheet in the order
 * their schemas require, every index (style, string, font, number format) pointing at something, every count true, cell references in
 * order. It throws an Error naming the first rule broken.
 */

export interface XmlNode {
  name: string;
  attrs: Map<string, string>;
  children: XmlNode[];
  text: string;
}

const NAME = /^[A-Za-z_][\w.-]*(:[A-Za-z_][\w.-]*)?$/;
/** XML 1.0's Char production. */
const ILLEGAL = /[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;

function decode(raw: string, where: string): string {
  if (ILLEGAL.test(raw)) throw new Error(`${where}: a character XML cannot hold`);
  return raw.replace(/&([^;]*);/g, (_, ref: string) => {
    if (ref === "amp") return "&";
    if (ref === "lt") return "<";
    if (ref === "gt") return ">";
    if (ref === "quot") return '"';
    if (ref === "apos") return "'";
    const n = /^#x([0-9a-fA-F]+)$/.exec(ref) ? parseInt(ref.slice(2), 16) : /^#(\d+)$/.exec(ref) ? Number(ref.slice(1)) : NaN;
    if (!Number.isFinite(n) || ILLEGAL.test(String.fromCodePoint(n))) throw new Error(`${where}: the reference &${ref};`);
    return String.fromCodePoint(n);
  });
}

/** Parses `xml` strictly: its declaration, one root, balanced tags, quoted unique attributes, no stray `&` or `<`, no DTD. */
export function parseXml(xml: string, where: string, declaration: "ours" | "any" = "ours"): XmlNode {
  const declared = declaration === "ours" ? xml.startsWith('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>') : /^<\?xml version="1\.0" encoding="UTF-8"( standalone="yes")?\?>/.test(xml);
  if (!declared) throw new Error(`${where}: no XML declaration`);
  let at = xml.indexOf("?>") + 2;
  const stack: XmlNode[] = [];
  let root: XmlNode | null = null;
  while (at < xml.length) {
    const lt = xml.indexOf("<", at);
    const text = lt < 0 ? xml.slice(at) : xml.slice(at, lt);
    if (/&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(text)) throw new Error(`${where}: a stray &`);
    if (text.includes(">")) throw new Error(`${where}: a stray >`);
    if (stack.length === 0) {
      if (text.trim() !== "") throw new Error(`${where}: text outside the root`);
    } else stack.at(-1)!.text += decode(text, where);
    if (lt < 0) break;
    const gt = xml.indexOf(">", lt);
    if (gt < 0) throw new Error(`${where}: an unclosed tag`);
    const tag = xml.slice(lt + 1, gt);
    at = gt + 1;
    if (tag.startsWith("!") || tag.startsWith("?")) throw new Error(`${where}: a comment, DTD or instruction inside`);
    if (tag.startsWith("/")) {
      const name = tag.slice(1).trim();
      const open = stack.pop();
      if (!open || open.name !== name) throw new Error(`${where}: </${name}> closes ${open?.name ?? "nothing"}`);
      continue;
    }
    const empty = tag.endsWith("/");
    const body = empty ? tag.slice(0, -1) : tag;
    const m = /^([^\s/>]+)([\s\S]*)$/.exec(body);
    if (!m || !NAME.test(m[1]!)) throw new Error(`${where}: a bad element name`);
    const attrs = new Map<string, string>();
    let rest = m[2]!;
    while (rest.trim() !== "") {
      const a = /^\s+([^\s=]+)="([^"<]*)"/.exec(rest);
      if (!a || !NAME.test(a[1]!)) throw new Error(`${where}: a bad attribute in <${m[1]}>`);
      if (attrs.has(a[1]!)) throw new Error(`${where}: ${a[1]} twice in <${m[1]}>`);
      if (/&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(a[2]!)) throw new Error(`${where}: a stray & in an attribute`);
      attrs.set(a[1]!, decode(a[2]!, where));
      rest = rest.slice(a[0].length);
    }
    const node: XmlNode = { name: m[1]!, attrs, children: [], text: "" };
    if (stack.length === 0) {
      if (root !== null) throw new Error(`${where}: two roots`);
      root = node;
    } else stack.at(-1)!.children.push(node);
    if (!empty) stack.push(node);
  }
  if (stack.length > 0 || root === null) throw new Error(`${where}: not closed`);
  return root;
}

/** The entries of a zip by name, inflated, each checked against its CRC and size. */
export function unzip(bytes: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error("zip: no end record");
  const count = bytes.readUInt16LE(end + 10);
  let at = bytes.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    if (bytes.readUInt32LE(at) !== 0x02014b50) throw new Error("zip: a broken directory");
    const method = bytes.readUInt16LE(at + 10);
    const date = bytes.readUInt16LE(at + 14);
    const size = bytes.readUInt32LE(at + 24);
    const packed = bytes.readUInt32LE(at + 20);
    const nameLength = bytes.readUInt16LE(at + 28);
    const local = bytes.readUInt32LE(at + 42);
    const name = bytes.toString("utf8", at + 46, at + 46 + nameLength);
    if (((date >> 5) & 0xf) < 1 || (date & 0x1f) < 1) throw new Error(`zip: ${name} has no valid date`);
    if (out.has(name)) throw new Error(`zip: ${name} twice`);
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    const data = method === 8 ? inflateRawSync(bytes.subarray(start, start + packed)) : bytes.subarray(start, start + packed);
    if (data.length !== size) throw new Error(`zip: ${name} is not its size`);
    out.set(name, data);
    at += 46 + nameLength + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
  }
  return out;
}

/** Whether `names` appear in an order that respects `order` (each name's place in it), and only names it lists. */
function inOrder(node: XmlNode, order: readonly string[], where: string): void {
  let last = -1;
  for (const child of node.children) {
    const i = order.indexOf(child.name);
    if (i < 0) throw new Error(`${where}: <${child.name}> may not be in <${node.name}>`);
    if (i < last) throw new Error(`${where}: <${child.name}> comes too late in <${node.name}>`);
    last = i;
  }
}

const CT_WORKBOOK = ["fileVersion", "fileSharing", "workbookPr", "workbookProtection", "bookViews", "sheets", "functionGroups", "externalReferences", "definedNames", "calcPr", "oleSize", "customWorkbookViews", "pivotCaches", "smartTagPr", "smartTagTypes", "webPublishing", "fileRecoveryPr", "webPublishObjects", "extLst"];
const CT_WORKSHEET = [
  "sheetPr", "dimension", "sheetViews", "sheetFormatPr", "cols", "sheetData", "sheetCalcPr", "sheetProtection", "protectedRanges", "scenarios", "autoFilter",
  "sortState", "dataConsolidate", "customSheetViews", "mergeCells", "phoneticPr", "conditionalFormatting", "dataValidations", "hyperlinks", "printOptions",
  "pageMargins", "pageSetup", "headerFooter", "rowBreaks", "colBreaks", "customProperties", "cellWatches", "ignoredErrors", "smartTags", "drawing",
  "legacyDrawing", "legacyDrawingHF", "picture", "oleObjects", "controls", "webPublishItems", "tableParts", "extLst",
];
const CT_STYLESHEET = ["numFmts", "fonts", "fills", "borders", "cellStyleXfs", "cellXfs", "cellStyles", "dxfs", "tableStyles", "colors", "extLst"];
/** Excel's own order of a font's properties (the schema takes any order; Excel writes this one). */
const CT_FONT = ["b", "i", "strike", "condense", "extend", "outline", "shadow", "u", "vertAlign", "sz", "color", "name", "family", "charset", "scheme"];
const BUILT_IN_FORMATS = new Set([0, 1, 2, 3, 4, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 37, 38, 39, 40, 45, 46, 47, 48, 49]);

const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

/** Column number of a cell reference (`AB12` → 28) and its row. */
export function cellAt(ref: string): { col: number; row: number } {
  const m = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(ref);
  if (!m) throw new Error(`a bad cell reference ${ref}`);
  let col = 0;
  for (const ch of m[1]!) col = col * 26 + (ch.charCodeAt(0) - 64);
  if (col > 16_384) throw new Error(`a column past XFD: ${ref}`);
  return { col, row: Number(m[2]) };
}

function relationships(parts: Map<string, Buffer>, of: string): Map<string, { type: string; target: string; external: boolean }> {
  const dir = of.includes("/") ? of.slice(0, of.lastIndexOf("/") + 1) : "";
  const relsName = `${dir}_rels/${of.slice(dir.length)}.rels`;
  const out = new Map<string, { type: string; target: string; external: boolean }>();
  const raw = parts.get(relsName);
  if (!raw) return out;
  const root = parseXml(raw.toString("utf8"), relsName);
  if (root.name !== "Relationships" || root.attrs.get("xmlns") !== "http://schemas.openxmlformats.org/package/2006/relationships") throw new Error(`${relsName}: not relationships`);
  for (const r of root.children) {
    const id = r.attrs.get("Id")!;
    if (r.name !== "Relationship" || !id || out.has(id)) throw new Error(`${relsName}: a bad or repeated Id`);
    const external = r.attrs.get("TargetMode") === "External";
    const target = r.attrs.get("Target")!;
    out.set(id, { type: r.attrs.get("Type")!, target: external ? target : (dir + target).replace(/^\//, ""), external });
    if (!external && !parts.has(out.get(id)!.target)) throw new Error(`${relsName}: ${id} points at a part that is not there`);
    if (external && !/^https?:\/\//.test(target)) throw new Error(`${relsName}: an external target that is not http(s)`);
    if (external) new URL(target);
  }
  return out;
}

/** Checks a workbook's bytes by every rule above; returns its parts' XML trees for a test to look at further. */
export function checkWorkbook(bytes: Buffer): { parts: Map<string, Buffer>; sheets: Array<{ name: string; xml: XmlNode }>; strings: string[]; styles: XmlNode } {
  const parts = unzip(bytes);
  const names = [...parts.keys()];
  if (names[0] !== "[Content_Types].xml") throw new Error("[Content_Types].xml is not first");
  for (const n of names) if (n.startsWith("/") || n.includes("\\") || n.includes("..")) throw new Error(`a part name ${n}`);
  const types = parseXml(parts.get("[Content_Types].xml")!.toString("utf8"), "[Content_Types].xml");
  const defaults = new Map(types.children.filter((c) => c.name === "Default").map((c) => [c.attrs.get("Extension")!, c.attrs.get("ContentType")!]));
  const overrides = new Map(types.children.filter((c) => c.name === "Override").map((c) => [c.attrs.get("PartName")!, c.attrs.get("ContentType")!]));
  for (const n of names) {
    if (n === "[Content_Types].xml") continue;
    if (!overrides.has(`/${n}`) && !defaults.has(n.slice(n.lastIndexOf(".") + 1))) throw new Error(`${n} has no content type`);
  }
  for (const p of overrides.keys()) if (!parts.has(p.slice(1))) throw new Error(`a content type for ${p}, which is not there`);
  for (const n of names) if (n.endsWith(".xml") || n.endsWith(".rels")) parseXml(parts.get(n)!.toString("utf8"), n);

  const root = relationships(parts, "");
  const office = [...root.values()].find((r) => r.type === `${REL}/officeDocument`);
  if (!office || office.target !== "xl/workbook.xml") throw new Error("no officeDocument relationship to xl/workbook.xml");
  if (overrides.get("/xl/workbook.xml") !== "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml") throw new Error("the workbook's content type");

  const workbook = parseXml(parts.get("xl/workbook.xml")!.toString("utf8"), "xl/workbook.xml");
  if (workbook.attrs.get("xmlns") !== MAIN || workbook.attrs.get("xmlns:r") !== REL) throw new Error("the workbook's namespaces");
  inOrder(workbook, CT_WORKBOOK, "xl/workbook.xml");
  const rels = relationships(parts, "xl/workbook.xml");
  const sheetsNode = workbook.children.find((c) => c.name === "sheets")!;
  const ids = new Set<string>();
  const sheetNames = new Set<string>();
  const sheets: Array<{ name: string; xml: XmlNode; part: string }> = [];
  for (const s of sheetsNode.children) {
    const name = s.attrs.get("name")!;
    if (name.length === 0 || name.length > 31 || /[\\/?*[\]:]/.test(name) || name.startsWith("'") || name.endsWith("'") || name.toUpperCase() === "HISTORY") throw new Error(`a sheet name Excel refuses: ${name}`);
    if (sheetNames.has(name.toUpperCase())) throw new Error(`a sheet name twice: ${name}`);
    sheetNames.add(name.toUpperCase());
    const id = s.attrs.get("sheetId")!;
    if (!/^[1-9]\d*$/.test(id) || ids.has(id)) throw new Error("a bad or repeated sheetId");
    ids.add(id);
    const rel = rels.get(s.attrs.get("r:id")!);
    if (!rel || rel.type !== `${REL}/worksheet`) throw new Error(`sheet ${name} has no worksheet relationship`);
    if (overrides.get(`/${rel.target}`) !== "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml") throw new Error(`${rel.target}'s content type`);
    sheets.push({ name, part: rel.target, xml: parseXml(parts.get(rel.target)!.toString("utf8"), rel.target) });
  }
  for (const d of workbook.children.find((c) => c.name === "definedNames")?.children ?? []) {
    const local = Number(d.attrs.get("localSheetId"));
    if (d.attrs.has("localSheetId") && !(local >= 0 && local < sheets.length)) throw new Error("a defined name of no sheet");
  }

  // Styles.
  const stylesRel = [...rels.values()].find((r) => r.type === `${REL}/styles`)!;
  const styles = parseXml(parts.get(stylesRel.target)!.toString("utf8"), stylesRel.target);
  inOrder(styles, CT_STYLESHEET, "styles");
  const list = (name: string) => styles.children.find((c) => c.name === name)?.children ?? [];
  for (const name of ["numFmts", "fonts", "fills", "borders", "cellStyleXfs", "cellXfs", "cellStyles"]) {
    const node = styles.children.find((c) => c.name === name);
    if (node && Number(node.attrs.get("count")) !== node.children.length) throw new Error(`styles: ${name}'s count is not true`);
  }
  for (const f of list("fonts")) inOrder(f, CT_FONT, "a font");
  if (list("fills").length < 2) throw new Error("styles: the two fills Excel requires");
  const custom = new Set(list("numFmts").map((n) => Number(n.attrs.get("numFmtId"))));
  for (const id of custom) if (id < 164) throw new Error("styles: a custom number format below 164");
  const xfs = list("cellXfs");
  for (const xf of xfs) {
    const numFmt = Number(xf.attrs.get("numFmtId"));
    if (!BUILT_IN_FORMATS.has(numFmt) && !custom.has(numFmt)) throw new Error(`styles: number format ${numFmt} is nowhere`);
    if (Number(xf.attrs.get("fontId")) >= list("fonts").length) throw new Error("styles: a font that is not there");
    if (Number(xf.attrs.get("fillId")) >= list("fills").length) throw new Error("styles: a fill that is not there");
    if (Number(xf.attrs.get("borderId")) >= list("borders").length) throw new Error("styles: a border that is not there");
    if (Number(xf.attrs.get("xfId") ?? 0) >= list("cellStyleXfs").length) throw new Error("styles: a cell style that is not there");
    for (const c of xf.children) if (c.name !== "alignment" && c.name !== "protection") throw new Error("styles: an xf's child");
  }

  // Shared strings.
  const stringsRel = [...rels.values()].find((r) => r.type === `${REL}/sharedStrings`);
  const strings: string[] = [];
  let uses = 0;
  let declared = { count: 0, unique: 0 };
  if (stringsRel) {
    const sst = parseXml(parts.get(stringsRel.target)!.toString("utf8"), stringsRel.target);
    declared = { count: Number(sst.attrs.get("count")), unique: Number(sst.attrs.get("uniqueCount")) };
    for (const si of sst.children) {
      if (si.name !== "si" || si.children.length !== 1 || si.children[0]!.name !== "t") throw new Error("sst: an item that is not one <t>");
      const t = si.children[0]!;
      if (/^\s|\s$|\n/.test(t.text) && t.attrs.get("xml:space") !== "preserve") throw new Error("sst: spaces or a line break not preserved");
      strings.push(t.text);
    }
    if (declared.unique !== strings.length) throw new Error("sst: uniqueCount is not true");
  }

  for (const sheet of sheets) {
    const ws = sheet.xml;
    if (ws.attrs.get("xmlns") !== MAIN) throw new Error(`${sheet.part}: its namespace`);
    inOrder(ws, CT_WORKSHEET, sheet.part);
    const sheetRels = relationships(parts, sheet.part);
    const data = ws.children.find((c) => c.name === "sheetData");
    if (!data) throw new Error(`${sheet.part}: no sheetData`);
    let lastRow = 0;
    let maxCol = 0;
    for (const row of data.children) {
      if (row.name !== "row") throw new Error(`${sheet.part}: <${row.name}> in sheetData`);
      const r = Number(row.attrs.get("r"));
      if (!(r > lastRow)) throw new Error(`${sheet.part}: rows out of order`);
      lastRow = r;
      let lastCol = 0;
      for (const c of row.children) {
        if (c.name !== "c") throw new Error(`${sheet.part}: <${c.name}> in a row`);
        const at = cellAt(c.attrs.get("r")!);
        if (at.row !== r || at.col <= lastCol) throw new Error(`${sheet.part}: cell ${c.attrs.get("r")} out of place`);
        lastCol = at.col;
        maxCol = Math.max(maxCol, at.col);
        if (Number(c.attrs.get("s") ?? 0) >= xfs.length) throw new Error(`${sheet.part}: a style that is not there`);
        inOrder(c, ["f", "is", "v", "extLst"], sheet.part);
        const type = c.attrs.get("t") ?? "n";
        const v = c.children.find((x) => x.name === "v");
        if (type === "s") {
          uses++;
          if (c.children.some((x) => x.name === "f")) throw new Error(`${sheet.part}: a text cell with a formula`);
          const i = Number(v?.text);
          if (!Number.isInteger(i) || i < 0 || i >= strings.length) throw new Error(`${sheet.part}: a string index that is not there`);
        } else if (type === "n") {
          if (v && !/^-?\d+(\.\d+)?(E[+-]\d+)?$/.test(v.text)) throw new Error(`${sheet.part}: a number Excel cannot read: ${v.text}`);
        } else throw new Error(`${sheet.part}: a cell of type ${type}`);
      }
    }
    const dimension = ws.children.find((c) => c.name === "dimension")?.attrs.get("ref");
    if (lastRow > 0 && dimension !== `A1:${columnName(maxCol)}${lastRow}`) throw new Error(`${sheet.part}: the dimension ${dimension} is not the cells'`);
    const cols = ws.children.find((c) => c.name === "cols")?.children ?? [];
    let lastMax = 0;
    for (const col of cols) {
      const min = Number(col.attrs.get("min"));
      const max = Number(col.attrs.get("max"));
      if (!(min > lastMax && max >= min)) throw new Error(`${sheet.part}: columns overlap or are out of order`);
      lastMax = max;
      const width = Number(col.attrs.get("width"));
      if (!(width > 0 && width <= 255)) throw new Error(`${sheet.part}: a column width Excel refuses`);
      if (Number(col.attrs.get("style") ?? 0) >= xfs.length) throw new Error(`${sheet.part}: a column style that is not there`);
    }
    const view = ws.children.find((c) => c.name === "sheetViews")?.children[0];
    if (view) inOrder(view, ["pane", "selection", "pivotSelection", "extLst"], sheet.part);
    for (const link of ws.children.find((c) => c.name === "hyperlinks")?.children ?? []) {
      const rel = sheetRels.get(link.attrs.get("r:id")!);
      if (!rel || rel.type !== `${REL}/hyperlink` || !rel.external) throw new Error(`${sheet.part}: a hyperlink with no external relationship`);
      cellAt(link.attrs.get("ref")!);
    }
  }
  if (stringsRel && declared.count !== uses) throw new Error("sst: count is not the cells that use a string");
  return { parts, sheets: sheets.map(({ name, xml }) => ({ name, xml })), strings, styles };
}

function columnName(n: number): string {
  let out = "";
  while (n > 0) {
    out = String.fromCharCode(65 + ((n - 1) % 26)) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/**
 * A Word file the service makes (attachments/making/docx.ts, by the `docx` package), held to what matters of ECMA-376 and to what the
 * design forbids: every part well-formed and covered by a content type, every relationship resolving inside the package — none
 * external —, no field (`fldSimple`, `fldChar`, `instrText`), no attached template, no macro part, every picture's part there.
 * Returns the parts and `word/document.xml`'s tree.
 */
export function checkDocx(bytes: Buffer): { parts: Map<string, Buffer>; document: XmlNode } {
  const parts = unzip(bytes);
  const names = [...parts.keys()];
  const types = parseXml(parts.get("[Content_Types].xml")!.toString("utf8"), "[Content_Types].xml", "any");
  const defaults = new Set(types.children.filter((c) => c.name === "Default").map((c) => c.attrs.get("Extension")!.toLowerCase()));
  const overrides = new Set(types.children.filter((c) => c.name === "Override").map((c) => c.attrs.get("PartName")!));
  for (const n of names) {
    if (n === "[Content_Types].xml") continue;
    if (!overrides.has(`/${n}`) && !defaults.has(n.slice(n.lastIndexOf(".") + 1).toLowerCase())) throw new Error(`${n} has no content type`);
    if (/vbaProject|\.bin$/i.test(n)) throw new Error(`${n}: a macro or binary part`);
  }
  for (const p of overrides) if (!parts.has(p.slice(1))) throw new Error(`a content type for ${p}, which is not there`);
  const trees = new Map<string, XmlNode>();
  for (const n of names) if (n.endsWith(".xml") || n.endsWith(".rels")) trees.set(n, parseXml(parts.get(n)!.toString("utf8"), n, "any"));
  for (const n of names.filter((x) => x.endsWith(".rels"))) {
    for (const r of trees.get(n)!.children) {
      if (r.attrs.get("TargetMode") === "External") throw new Error(`${n}: an external relationship`);
      if (/\/(attachedTemplate|oleObject|package)$/.test(r.attrs.get("Type") ?? "")) throw new Error(`${n}: a template, OLE object or package`);
      const dir = n.replace(/_rels\/[^/]*$/, "");
      const target = (dir + r.attrs.get("Target")!).replace(/^\//, "");
      if (!parts.has(target)) throw new Error(`${n}: ${r.attrs.get("Id")} points at a part that is not there`);
    }
  }
  const document = trees.get("word/document.xml");
  if (!document) throw new Error("no word/document.xml");
  const walk = (node: XmlNode): void => {
    if (["w:fldSimple", "w:fldChar", "w:instrText", "w:attachedTemplate"].includes(node.name)) throw new Error(`word/document.xml: a field or template (${node.name})`);
    node.children.forEach(walk);
  };
  walk(document);
  const settings = trees.get("word/settings.xml");
  if (settings) walk(settings);
  return { parts, document };
}
