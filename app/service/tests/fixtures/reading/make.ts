import { createDeflateRaw, crc32, deflateRawSync } from "node:zlib";

/**
 * Files for the reading tests (design 2026-12-09 §8: no binary is checked in), all made here in code: zips with whatever a
 * directory may lie about, the three Office formats from a few lines of XML, the bombs of T3, and text in the four legacy encodings
 * (an encoder built from Node's own decoder, so no package is needed).
 */

const utf8 = (s: string): Buffer => Buffer.from(s, "utf8");

export interface Part {
  name: string;
  data: string | Uint8Array;
  /** Default deflate. Or a method number of its own (12: bzip2), written as is. */
  method?: "store" | "deflate" | number;
  /** What the directory says the part inflates to; default the truth. */
  declaredSize?: number;
  /** Already deflated bytes to write as the part's data (with `declaredSize`): a bomb. */
  raw?: Uint8Array;
  encrypted?: boolean;
}

/** A zip of `parts`. `entriesClaimed` overrides the end record's counts; `zip64` writes the Zip64 marks. */
export function zip(parts: Part[], opts: { entriesClaimed?: number; zip64?: boolean } = {}): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const p of parts) {
    const plain = typeof p.data === "string" ? utf8(p.data) : Buffer.from(p.data);
    const method = p.method === "store" ? 0 : p.method === undefined || p.method === "deflate" ? 8 : p.method;
    const body = p.raw ? Buffer.from(p.raw) : method === 8 ? deflateRawSync(plain) : plain;
    const size = p.declaredSize ?? plain.length;
    const name = utf8(p.name);
    const flags = 0x0800 | (p.encrypted ? 1 : 0);
    const crc = crc32(plain);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(opts.zip64 ? 0xffffffff : body.length, 18);
    local.writeUInt32LE(opts.zip64 ? 0xffffffff : Math.min(size, 0xffffffff), 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(opts.zip64 ? 0xffffffff : body.length, 20);
    central.writeUInt32LE(opts.zip64 ? 0xffffffff : Math.min(size, 0xffffffff), 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    locals.push(local, body);
    centrals.push(central);
    offset += local.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  const count = opts.entriesClaimed ?? parts.length;
  end.writeUInt16LE(Math.min(count, 0xffff), 8);
  end.writeUInt16LE(Math.min(count, 0xffff), 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

// --- the three formats ------------------------------------------------------------------------------------------------

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"';
const X = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const P = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main"';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const decl = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

export const documentXml = (body: string): string => `${decl}<w:document ${W}><w:body>${body}</w:body></w:document>`;

/** A .docx whose body is `body` (WordprocessingML), with `extra` parts beside it. */
export function docx(body: string, extra: Part[] = []): Buffer {
  return zip([{ name: "[Content_Types].xml", data: '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>' }, { name: "word/document.xml", data: documentXml(body) }, ...extra]);
}

export interface SheetSpec {
  name: string;
  state?: "hidden" | "veryHidden";
  /** What goes inside <worksheet> (cols, sheetData). */
  xml: string;
}
/** A .xlsx of `sheets`, in order, with a shared-strings table and the styles' `cellXfs` (each a numFmtId) and custom formats. */
export function xlsx(opts: { sheets: SheetSpec[]; shared?: string[]; sharedXml?: string; xfs?: number[]; formats?: Record<number, string>; date1904?: boolean; extra?: Part[] }): Buffer {
  const sheets = opts.sheets
    .map((s, k) => `<sheet name="${esc(s.name)}" sheetId="${k + 1}"${s.state ? ` state="${s.state}"` : ""} r:id="rId${k + 1}"/>`)
    .join("");
  const workbook = `${decl}<workbook ${X}>${opts.date1904 ? '<workbookPr date1904="1"/>' : ""}<sheets>${sheets}</sheets></workbook>`;
  const n = opts.sheets.length;
  const rels =
    `${decl}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    opts.sheets.map((_, k) => `<Relationship Id="rId${k + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${k + 1}.xml"/>`).join("") +
    `<Relationship Id="rId${n + 1}" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/>` +
    `<Relationship Id="rId${n + 2}" Type="${REL}/styles" Target="styles.xml"/>` +
    "</Relationships>";
  const shared = opts.sharedXml ?? `${decl}<sst ${X} count="${(opts.shared ?? []).length}">${(opts.shared ?? []).map((s) => `<si><t xml:space="preserve">${esc(s)}</t></si>`).join("")}</sst>`;
  const formats = Object.entries(opts.formats ?? {});
  const styles =
    `${decl}<styleSheet ${X}>` +
    (formats.length ? `<numFmts count="${formats.length}">${formats.map(([id, code]) => `<numFmt numFmtId="${id}" formatCode="${esc(code)}"/>`).join("")}</numFmts>` : "") +
    `<cellXfs count="${(opts.xfs ?? [0]).length}">${(opts.xfs ?? [0]).map((id) => `<xf numFmtId="${id}" fontId="0" fillId="0" borderId="0"/>`).join("")}</cellXfs></styleSheet>`;
  return zip([
    { name: "[Content_Types].xml", data: '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>' },
    { name: "xl/workbook.xml", data: workbook },
    { name: "xl/_rels/workbook.xml.rels", data: rels },
    { name: "xl/sharedStrings.xml", data: shared },
    { name: "xl/styles.xml", data: styles },
    ...opts.sheets.map((s, k) => ({ name: `xl/worksheets/sheet${k + 1}.xml`, data: `${decl}<worksheet ${X}>${s.xml}</worksheet>` })),
    ...(opts.extra ?? []),
  ]);
}

export interface SlideSpec {
  /** What goes inside <p:spTree>. */
  shapes: string;
  hidden?: boolean;
}
/** A shape with `paragraphs` (each a run's text), optionally hidden. */
export const shape = (paragraphs: string[], hidden = false, id = 2): string =>
  `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="Text ${id}"${hidden ? ' hidden="1"' : ""}/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/>` +
  paragraphs.map((t) => `<a:p><a:r><a:rPr lang="zh-CN"/><a:t>${esc(t)}</a:t></a:r></a:p>`).join("") +
  "</p:txBody></p:sp>";
/** A .pptx of `slides`, in deck order (the parts are named in reverse, so the order comes from the presentation, not the names). */
export function pptx(slides: Array<SlideSpec | string>, extra: Part[] = []): Buffer {
  const specs = slides.map((s) => (typeof s === "string" ? { shapes: s } : s));
  const n = specs.length;
  const partOf = (k: number) => `slide${n - k}.xml`;
  const presentation = `${decl}<p:presentation ${P}><p:sldIdLst>${specs.map((_, k) => `<p:sldId id="${256 + k}" r:id="rId${k + 2}"/>`).join("")}</p:sldIdLst></p:presentation>`;
  const rels =
    `${decl}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="${REL}/slideMaster" Target="slideMasters/slideMaster1.xml"/>` +
    specs.map((_, k) => `<Relationship Id="rId${k + 2}" Type="${REL}/slide" Target="slides/${partOf(k)}"/>`).join("") +
    "</Relationships>";
  return zip([
    { name: "[Content_Types].xml", data: '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>' },
    { name: "ppt/presentation.xml", data: presentation },
    { name: "ppt/_rels/presentation.xml.rels", data: rels },
    ...specs.map((s, k) => ({ name: `ppt/slides/${partOf(k)}`, data: `${decl}<p:sld ${P}${s.hidden ? ' show="0"' : ""}><p:cSld><p:spTree>${s.shapes}</p:spTree></p:cSld></p:sld>` })),
    ...extra,
  ]);
}

export function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * An old Office container (compound file) whose first directory sector — the one after the 512-byte header — names `streams` after
 * its root entry (each a stream), then `pad` bytes: what an encrypted modern Office file looks like (`EncryptionInfo`,
 * `EncryptedPackage`) to a reader of its directory, and only that.
 */
export function oleFile(streams: string[], pad = 600): Buffer {
  const header = Buffer.alloc(512);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(header);
  header.writeUInt16LE(9, 0x1e); // 512-byte sectors
  const entry = (name: string, type: number) => {
    const e = Buffer.alloc(128);
    const n = Buffer.from(`${name}\0`, "utf16le");
    n.copy(e);
    e.writeUInt16LE(n.length, 64);
    e[66] = type;
    return e;
  };
  const dir = Buffer.concat([entry("Root Entry", 5), ...streams.map((s) => entry(s, 2))]);
  return Buffer.concat([header, dir, Buffer.alloc(512 - (dir.length % 512)), Buffer.alloc(pad, 1)]);
}

// --- bombs (T3) -------------------------------------------------------------------------------------------------------

const MiB = 1024 * 1024;

/** `head`, then `size` spaces, then `tail`, deflated as one stream without ever holding the spaces whole. */
export async function deflatedFill(head: string, size: number, tail: string): Promise<Buffer> {
  const d = createDeflateRaw({ level: 1 });
  const out: Buffer[] = [];
  d.on("data", (c: Buffer) => out.push(c));
  const done = new Promise<void>((resolve, reject) => {
    d.on("end", resolve);
    d.on("error", reject);
  });
  const block = Buffer.alloc(MiB, 0x20);
  d.write(utf8(head));
  for (let left = size; left > 0; left -= MiB) {
    if (!d.write(left >= MiB ? block : block.subarray(0, left))) await new Promise((r) => d.once("drain", r));
  }
  d.end(utf8(tail));
  await done;
  return Buffer.concat(out);
}

/** A .docx whose document.xml declares `declared` bytes and inflates to about `actual`. */
export async function docxBomb(declared: number, actual: number): Promise<Buffer> {
  const raw = await deflatedFill(`${decl}<w:document ${W}><w:body><w:p><w:r><w:t>`, actual, "</w:t></w:r></w:p></w:body></w:document>");
  return zip([{ name: "word/document.xml", data: "", raw, declaredSize: declared }]);
}

/** An .xlsx whose one visible sheet has `rows` empty rows (and `cellsPerRow` empty cells in each). */
export function xlsxRows(rows: number, cellsPerRow = 0): Buffer {
  const cells = "<c/>".repeat(cellsPerRow);
  const parts: string[] = [];
  for (let r = 1; r <= rows; r++) parts.push(`<row r="${r}">${cells}</row>`);
  return xlsx({ sheets: [{ name: "大表", xml: `<sheetData>${parts.join("")}</sheetData>` }] });
}

/** A .pptx whose one slide nests `depth` groups. */
export function pptxDeep(depth: number): Buffer {
  return pptx([`${"<p:grpSp>".repeat(depth)}${"</p:grpSp>".repeat(depth)}`]);
}

/** A .docx with `count` parts beside its document. */
export function manyEntries(count: number): Buffer {
  const parts: Part[] = [{ name: "word/document.xml", data: documentXml("<w:p/>") }];
  for (let k = 1; k < count; k++) parts.push({ name: `word/media/e${k}.bin`, data: "", method: "store" });
  return zip(parts);
}

/** The classic entity expansion, in a document.xml. */
export function doctypeBomb(): Buffer {
  const entities = ['<!ENTITY a "aaaaaaaaaa">', ...Array.from({ length: 9 }, (_, k) => `<!ENTITY ${String.fromCharCode(98 + k)} "${`&${String.fromCharCode(97 + k)};`.repeat(10)}">`)].join("");
  return zip([{ name: "word/document.xml", data: `${decl}<!DOCTYPE w:document [${entities}]><w:document ${W}><w:body><w:p><w:r><w:t>&j;</w:t></w:r></w:p></w:body></w:document>` }]);
}

/** An .xlsx whose shared-strings table is about `bytes` long (strings of 24 characters), the sheet using the first and the last. */
export function xlsxSharedStrings(bytes: number): { file: Buffer; count: number } {
  const one = (k: number) => `<si><t>s${String(k).padStart(23, "0")}</t></si>`;
  const count = Math.ceil(bytes / one(0).length);
  const parts: string[] = [];
  for (let k = 0; k < count; k++) parts.push(one(k));
  const sharedXml = `${decl}<sst ${X} count="${count}">${parts.join("")}</sst>`;
  const file = xlsx({ sheets: [{ name: "S", xml: `<sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>${count - 1}</v></c></row></sheetData>` }], sharedXml });
  return { file, count };
}

// --- legacy encodings (T5) ----------------------------------------------------------------------------------------------

const encoders = new Map<string, Map<string, Buffer>>();
/** Text in `label` (gb18030, big5, shift_jis, euc-kr): each character's bytes found by decoding every one- and two-byte sequence. */
export function encode(text: string, label: "gb18030" | "big5" | "shift_jis" | "euc-kr"): Buffer {
  let table = encoders.get(label);
  if (!table) {
    table = new Map();
    const dec = new TextDecoder(label, { fatal: true });
    for (let b = 0; b < 0x80; b++) table.set(String.fromCharCode(b), Buffer.from([b]));
    // Big5's own rows first: Hong Kong's additions below 0xA1 repeat some of its characters.
    const leads = Array.from({ length: 0xfe - 0x80 }, (_, k) => 0x81 + k);
    if (label === "big5") leads.sort((a, b) => Number(a < 0xa1) - Number(b < 0xa1) || a - b);
    for (const lead of leads) {
      for (let trail = 0x40; trail <= 0xfe; trail++) {
        const bytes = Buffer.from([lead, trail]);
        try {
          const ch = dec.decode(bytes);
          if (ch.length >= 1 && !table.has(ch) && !ch.includes("�")) table.set(ch, bytes);
        } catch {
          /* not a character there */
        }
      }
    }
    if (label === "shift_jis") for (let b = 0xa1; b <= 0xdf; b++) table.set(new TextDecoder(label).decode(Buffer.from([b])), Buffer.from([b]));
    encoders.set(label, table);
  }
  const out: Buffer[] = [];
  for (const ch of text) {
    const bytes = table.get(ch);
    if (!bytes) throw new Error(`encode: ${JSON.stringify(ch)} has no ${label} form here`);
    out.push(bytes);
  }
  return Buffer.concat(out);
}
