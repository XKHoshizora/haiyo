// Small PDFs written here by hand, for the drawing test (tests/pdf-document.test.js) and the browser's (e2e/file-viewer.spec.mjs).
import { Buffer } from "node:buffer";

/** A PDF file of `objects` (1 is the catalogue; each a string, or `[dictionary, bytes]` for a stream), with its table of offsets; `trailer`: more of its last dictionary. */
function pdfOf(objects, trailer = "") {
  let out = Buffer.from("%PDF-1.4\n", "latin1");
  const add = (data) => (out = Buffer.concat([out, typeof data === "string" ? Buffer.from(data, "latin1") : data]));
  const offsets = objects.map((object, i) => {
    const at = out.length;
    add(`${i + 1} 0 obj\n`);
    if (typeof object === "string") add(object);
    else {
      const bytes = Buffer.from(object[1]);
      add(`<< ${object[0]} /Length ${bytes.length} >>\nstream\n`);
      add(bytes);
      add("\nendstream");
    }
    add("\nendobj\n");
    return at;
  });
  const table = out.length;
  add(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}`);
  add(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${trailer} >>\nstartxref\n${table}\n%%EOF\n`);
  return out;
}

const page = (contents, resources, box = "0 0 200 200") => `<< /Type /Page /Parent 2 0 R /MediaBox [${box}] /Contents ${contents} 0 R /Resources << ${resources} >> >>`;
const FONT = "/Font << /F1 7 0 R >>";

/** Two pages: a square one black in its middle, and a wide one black in its left half; a word in a standard font on each. */
export const twoPagePdf = () =>
  pdfOf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    page(5, FONT),
    page(6, FONT, "0 0 400 200"),
    ["", Buffer.from("0 0 0 rg 60 60 80 80 re f BT /F1 24 Tf 20 160 Td (Page one) Tj ET")],
    ["", Buffer.from("0 0 0 rg 0 0 200 200 re f BT /F1 24 Tf 220 160 Td (Page two) Tj ET")],
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]);

/** Two pages, the first of them damaged: its dictionary breaks off. The second is a wide one, black in its left half. */
export const firstPageBrokenPdf = () =>
  pdfOf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    "<< /Type /Page /MediaBox [",
    page(5, "", "0 0 400 200"),
    ["", Buffer.from("0 0 0 rg 0 0 200 200 re f")],
  ]);

/** One page that asks for a password (the keys here fit none, so the empty one fails as it does for a payslip or a bank statement). */
export const lockedPdf = () =>
  pdfOf(
    [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      page(4, ""),
      ["", Buffer.from("0 0 0 rg 60 60 80 80 re f")],
      `<< /Filter /Standard /V 1 /R 2 /P -4 /O <${"5a".repeat(32)}> /U <${"a5".repeat(32)}> >>`,
    ],
    ` /Encrypt 5 0 R /ID [<${"00".repeat(16)}> <${"00".repeat(16)}>]`,
  );
/** What starts like a PDF and is none. */
export const brokenPdf = () => Buffer.from("%PDF-1.4\n%%EOF\n");

/**
 * One page that is a scanned picture, as a fax or an office scanner stores one: 8 by 8 black dots in CCITT group 4 (JBIG2 and this one share
 * pdf.js's decoder), over the middle of the page. Black there says that the decoder ran.
 */
export const scannedPdf = () =>
  pdfOf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    page(4, "/XObject << /Im0 5 0 R >>"),
    ["", Buffer.from("q 160 0 0 160 20 20 cm /Im0 Do Q")],
    [
      "/Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /CCITTFaxDecode /DecodeParms << /K -1 /Columns 8 /Rows 8 >>",
      Buffer.from([0x26, 0xa2, 0xff, 0xfe]),
    ],
  ]);
