import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { makeFile } from "../src/attachments/making/run.ts";
import { pdfLocked, pdfPages } from "../src/attachments/pdf-pages.ts";

/** A PDF's pages, told from its bytes (attachments/pdf-pages.ts): by its page tree, else by its page objects, plain or packed in a stream; what cannot be told; and whether it is locked. */

const pdf = (...parts: Array<string | Buffer>): Buffer => Buffer.concat([Buffer.from("%PDF-1.7\n"), ...parts.map((p) => (typeof p === "string" ? Buffer.from(p, "latin1") : p)), Buffer.from("\n%%EOF\n")]);
const page = (n: number): string => `${n} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>\nendobj\n`;
const TREE = "2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n";
/** An object stream of `objects`, as writers since PDF 1.5 pack them; `dictionary`: what else it says of itself. */
const packed = (objects: string, dictionary = "/Filter /FlateDecode", data = deflateSync(Buffer.from(objects, "latin1"))): Buffer =>
  Buffer.concat([Buffer.from(`9 0 obj\n<< /Type /ObjStm /N 2 /First 10 ${dictionary} /Length ${data.length} >>\nstream\r\n`, "latin1"), data, Buffer.from("\r\nendstream\nendobj\n")]);
const TWO = "3 0 4 60 << /Type /Page /Parent 2 0 R >> << /Type/Page/Parent 2 0 R >>";
const PACKED_TREE = "2 0 << /Kids [3 0 R 4 0 R] /Resources << /Font << /F1 5 0 R >> >> /Count 2 /Type /Pages >>";

describe("the pages of a PDF", () => {
  it("are what the root of its page tree says: a page saved again over the file is the same page", () => {
    expect(pdfPages(pdf("1 0 obj\n<< /Type /Catalog >>\nendobj\n", TREE, page(3), "4 0 obj\n<</Parent 2 0 R/Type/Page>>\nendobj\n"))).toBe(2);
    // A form signed twice: its pages and its tree are in the file three times.
    expect(pdfPages(pdf(TREE, page(3), page(4), "%%EOF\n", TREE, page(3), page(4), "%%EOF\n", TREE, page(3)))).toBe(2);
    expect(pdfPages(pdf(packed(`${PACKED_TREE} ${TWO}`), page(3), packed(TWO)))).toBe(2);
    // The root counts them all, a branch its own; an outline's count and another dictionary's are none.
    const branch = "6 0 obj\n<</Type/Pages/Parent 2 0 R/Count 40/Kids[7 0 R]>>\nendobj\n";
    expect(pdfPages(pdf(branch, "2 0 obj\n<</Count 120/Kids[6 0 R 8 0 R 9 0 R]/Type/Pages>>\nendobj\n", branch, "5 0 obj\n<</Type/Outlines/Count 900>>\nendobj\n", page(3)))).toBe(120);
    // Kept in an object of its own, it is not read as that object's number: the page objects are counted.
    expect(pdfPages(pdf("2 0 obj\n<</Type/Pages/Kids[3 0 R]/Count 77 0 R>>\nendobj\n", page(3)))).toBe(1);
    // A bracket inside a string, and what a stream holds, are no part of a dictionary.
    expect(pdfPages(pdf("5 0 obj\n<</Title(a << b)/Type/Pages/Count 3>>\nendobj\n", "7 0 obj\n<</Length 40>>\nstream\n<</Type/Pages/Count 999>> /Type /Page\nendstream\nendobj\n"))).toBe(3);
  });

  it("are its page objects where there is no tree, however they are spaced", () => {
    expect(pdfPages(pdf(page(3), "4 0 obj\n<</Parent 2 0 R/Type/Page>>\nendobj\n"))).toBe(2);
  });

  it("are found in object streams too, beside the plain ones", () => {
    expect(pdfPages(pdf(packed(TWO)))).toBe(2);
    expect(pdfPages(pdf(page(5), packed(TWO), packed(TWO, "/Filter [/FlateDecode]"), page(6)))).toBe(6);
    // Its type may be the last thing it says.
    const data = deflateSync(Buffer.from(TWO, "latin1"));
    expect(pdfPages(pdf(`9 0 obj\n<</Filter/FlateDecode/First 10/Length ${data.length}/N 2/Type/ObjStm>>stream\n`, data, "\nendstream\nendobj\n"))).toBe(2);
  });

  it("cannot be told when none is found, or when a stream that may hold some does not open", () => {
    expect(pdfPages(pdf("1 0 obj\n<< /Type /Catalog >>\nendobj\n"))).toBeNull();
    expect(pdfPages(new Uint8Array(0))).toBeNull();
    // An encrypted file's: the pages beside it are not all of them.
    expect(pdfPages(pdf(page(3), packed("", "/Filter /FlateDecode", Buffer.from("not what deflate wrote"))))).toBeNull();
    expect(pdfPages(pdf(page(3), packed(TWO, "/Filter /LZWDecode")))).toBeNull();
    expect(pdfPages(pdf(page(3), packed(TWO, "/Filter /FlateDecode /DecodeParms << /Predictor 12 >>")))).toBeNull();
    expect(pdfPages(pdf(page(3), "9 0 obj\n<< /Type /ObjStm /Filter /FlateDecode >>\nstream\n..."))).toBeNull();
  });

  it("gives up a file whose streams unpack to very much, or are very many", () => {
    const bomb = packed("", "/Filter /FlateDecode", deflateSync(Buffer.alloc(17 * 1024 * 1024)));
    expect(bomb.length).toBeLessThan(100_000);
    expect(pdfPages(pdf(page(3), bomb))).toBeNull();
    const started = Date.now();
    expect(pdfPages(pdf(page(3), Buffer.concat(Array.from({ length: 20_000 }, () => packed("x")))))).toBeNull();
    // Headers of streams that never open are passed over once each.
    pdfPages(pdf(page(3), "/Type /ObjStm ".repeat(500_000)));
    pdfPages(pdf(page(3), "/Type /ObjStm stream\n".repeat(400_000), "endstream"));
    pdfPages(pdf(page(3), "<< /Type /ObjStm >> stream\n".repeat(400_000), "endstream"));
    pdfPages(pdf(page(3), "stream\n".repeat(1_000_000)));
    // Nothing but brackets.
    expect(pdfPages(pdf(page(3), "<<>>".repeat(2_500_000)))).toBeNull();
    pdfLocked(pdf("/Encrypt        1234567890        ".repeat(300_000)));
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("a locked file names in its trailer, or in its cross-reference stream, how it is encrypted; the word alone locks nothing", () => {
    expect(pdfLocked(pdf(TREE, page(3), "trailer\n<< /Root 1 0 R /Encrypt 12 0 R >>\n"))).toBe(true);
    expect(pdfLocked(pdf("9 0 obj\n<</Type/XRef/Encrypt 12 0 R/Length 3>>stream\nabc\nendstream\nendobj\n"))).toBe(true);
    expect(pdfLocked(pdf("trailer\n<</Encrypt<</Filter/Standard/V 4>>>>\n"))).toBe(true);
    expect(pdfLocked(pdf(TREE, page(3), "5 0 obj\n<< /EncryptMetadata false /Title (how to /Encrypt a file) >>\nendobj\n"))).toBe(false);
  });

  it("of a file an Agent made are what its maker counted", async () => {
    const content = `# 記録\n\n${Array.from({ length: 60 }, (_, i) => `${i + 1}つ目の段落です。`).join("\n\n")}`;
    const made = await makeFile({ kind: "pdf", content, earlier: null, name: "記録.pdf", maxBytes: 50_000_000, mark: null, notes: [] }, new AbortController().signal, async (q) => (q.kind === "document" ? { kind: "document", pictures: [] } : { kind: "table", names: {}, read: {} }));
    if (!made.ok) throw new Error(JSON.stringify(made));
    expect(made.pages).toBeGreaterThan(1);
    expect(pdfPages(made.bytes)).toBe(made.pages);
  });
});
