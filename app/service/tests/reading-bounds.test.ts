import { describe, expect, it } from "vitest";
import { CHILD_DEADLINE_MS, CHILD_MEMORY_BYTES, childScript, runChild } from "../src/attachments/reading/launch.ts";
import { Emitter, ReadError, Stop, XML_MAX_DEPTH, XML_MAX_TAG, XmlScanner, type XmlEvents } from "../src/attachments/reading/scan.ts";
import { readXlsx } from "../src/attachments/reading/xlsx.ts";
import { inflated, readZip, ZIP_MAX_ENTRIES, ZIP_MAX_INFLATED } from "../src/attachments/reading/zip.ts";
import { deflatedFill, docx, docxBomb, doctypeBomb, documentXml, manyEntries, pptxDeep, xlsx, xlsxRows, xlsxSharedStrings, zip } from "./fixtures/reading/make.ts";

/**
 * Every bound of design 2026-12-09 §4 counted before what it limits (T3), and a bomb per format through the real child: each is
 * refused with its plain reason, the child is gone well within its deadline, and its peak memory stays under the limit it would
 * run under in production. (The limit itself is not in force on the machine these run on: see reading-launch.test.ts.)
 */

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    if (err instanceof ReadError) return err.code;
    throw err;
  }
  return "none";
};
const codeOfAsync = async (fn: () => Promise<unknown>): Promise<string> => {
  try {
    await fn();
  } catch (err) {
    if (err instanceof ReadError) return err.code;
    throw err;
  }
  return "none";
};

/** The office job through the real child, not under the OS limit (as tests run): its header, text, time and peak memory. */
async function office(file: Buffer, from = 0, chars = 9001) {
  const t0 = Date.now();
  const got = await runChild({ limited: false, script: childScript() }, { kind: "office", from, chars }, file, new AbortController().signal);
  const ms = Date.now() - t0;
  if (got.how !== "answered") return { how: got.how, ms, header: {} as Record<string, unknown>, text: "" };
  return { how: got.how, ms, header: got.header, text: got.body.toString("utf8") };
}
/** Refused with `code`, gone in far less than the deadline, its peak memory under the production limit. */
function refused(r: Awaited<ReturnType<typeof office>>, code: string) {
  expect([r.how, r.header.ok, r.header.code]).toEqual(["answered", false, code]);
  expect(r.ms).toBeLessThan(CHILD_DEADLINE_MS);
  expect(typeof r.header.rss).toBe("number");
  expect((r.header.rss as number) * 1024).toBeLessThan(CHILD_MEMORY_BYTES);
}

describe("the zip, counted from its directory before anything is inflated", () => {
  it("more than 10,000 entries: too big, from the end record, before the directory is walked", () => {
    expect(ZIP_MAX_ENTRIES).toBe(10_000);
    // The end record claims 20,000; the directory holds one entry — the claim alone refuses it.
    expect(codeOf(() => readZip(zip([{ name: "word/document.xml", data: "<x/>" }], { entriesClaimed: 20_000 })))).toBe("too_big");
    expect(codeOf(() => readZip(manyEntries(10_000)))).toBe("none");
    expect(codeOf(() => readZip(manyEntries(10_001)))).toBe("too_big");
  });

  it("Zip64, encryption, a method other than stored or deflate, a duplicate name, a broken directory: damaged", () => {
    const part = { name: "word/document.xml", data: documentXml("<w:p/>") };
    expect(codeOf(() => readZip(zip([part], { zip64: true })))).toBe("damaged");
    expect(codeOf(() => readZip(zip([{ ...part, encrypted: true }])))).toBe("damaged");
    expect(codeOf(() => readZip(zip([{ ...part, method: 12 }])))).toBe("damaged");
    expect(codeOf(() => readZip(zip([part, part])))).toBe("damaged");
    expect(codeOf(() => readZip(Buffer.from("PK\u0003\u0004 not really a zip")))).toBe("damaged");
    const cut = zip([part]);
    expect(codeOf(() => readZip(cut.subarray(0, cut.length - 30)))).toBe("damaged");
    expect(codeOf(() => readZip(zip([part, { ...part, name: "word/styles.xml", method: "store" }])))).toBe("none");
  });

  it("more than 100 MiB declared over all entries: too big, before anything is inflated", () => {
    expect(ZIP_MAX_INFLATED).toBe(100 * MiB);
    const half = (name: string) => ({ name, data: "", declaredSize: 50 * MiB, raw: Buffer.from([3, 0]) });
    expect(codeOf(() => readZip(zip([half("a.xml"), half("b.xml")])))).toBe("none");
    expect(codeOf(() => readZip(zip([half("a.xml"), half("b.xml"), { name: "c.xml", data: "x" }])))).toBe("too_big");
  });

  it("an entry that inflates past its declared size stops at the first excess, without being held", async () => {
    const raw = await deflatedFill("", 64 * MiB, "");
    const z = readZip(zip([{ name: "word/document.xml", data: "", raw, declaredSize: 1024 }]));
    let seen = 0;
    const code = await codeOfAsync(async () => {
      for await (const chunk of inflated(z, z.entries.get("word/document.xml")!)) seen += chunk.length;
    });
    expect(code).toBe("damaged");
    expect(seen).toBeLessThanOrEqual(1024);
    // Honest: every byte, in chunks of at most 64 KiB.
    const honest = readZip(zip([{ name: "a.xml", data: "x".repeat(300_000) }, { name: "b.xml", data: "y".repeat(100_000), method: "store" }]));
    for (const name of ["a.xml", "b.xml"]) {
      const sizes: number[] = [];
      for await (const chunk of inflated(honest, honest.entries.get(name)!)) sizes.push(chunk.length);
      expect(sizes.reduce((a, b) => a + b, 0)).toBe(name === "a.xml" ? 300_000 : 100_000);
      expect(Math.max(...sizes)).toBeLessThanOrEqual(64 * 1024);
    }
  });
});

describe("the counting scanner", () => {
  /** Every event of `xml` fed in pieces of `step` characters, as one list. */
  const events = (xml: string, step = xml.length): string[] => {
    const out: string[] = [];
    const ev: XmlEvents = {
      open: (name, attrs, empty) => out.push(`<${name}${attrs.get("v") !== undefined ? ` v=${attrs.get("v")}` : ""}${empty ? "/" : ""}>`),
      close: (name) => out.push(`</${name}>`),
      text: (s) => (out.length > 0 && out.at(-1)!.startsWith("#") ? (out[out.length - 1] += s) : out.push(`#${s}`)),
    };
    const s = new XmlScanner(ev);
    for (let k = 0; k < xml.length; k += step) s.feed(xml.slice(k, k + step));
    s.end();
    return out;
  };

  it("gives local names, attributes, text with its entities, CDATA; skips comments and instructions — whatever the pieces it is fed in", () => {
    const xml = '﻿<?xml version="1.0"?><w:a v="1&amp;2"><!-- a > b --><w:b/>x &lt;&#x4E2D;&#25991;&gt; y<![CDATA[<raw> & ]]]]><?pi ?></w:a>';
    const whole = events(xml);
    expect(whole).toEqual(["<a v=1&2>", "<b/>", "</b>", "#x <中文> y<raw> & ]]", "</a>"]);
    for (let step = 1; step <= 12; step++) expect(events(xml, step)).toEqual(whole);
  });

  it("depth over 256, a tag over 64 KiB, a DOCTYPE or ENTITY, an unknown entity, a close that does not match, an unclosed end: damaged", () => {
    expect([XML_MAX_DEPTH, XML_MAX_TAG]).toEqual([256, 64 * 1024]);
    const nest = (n: number) => "<a>".repeat(n) + "</a>".repeat(n);
    expect(codeOf(() => events(nest(256)))).toBe("none");
    expect(codeOf(() => events(nest(257)))).toBe("damaged");
    expect(codeOf(() => events(`<a v="${"x".repeat(64 * 1024 - 10)}"/>`))).toBe("none");
    expect(codeOf(() => events(`<a v="${"x".repeat(64 * 1024)}"/>`))).toBe("damaged");
    expect(codeOf(() => events(`<a v="${"x".repeat(200 * 1024)}`, 4096))).toBe("damaged");
    expect(codeOf(() => events('<!DOCTYPE a [<!ENTITY b "c">]><a>&b;</a>'))).toBe("damaged");
    expect(codeOf(() => events('<a><!ENTITY b "c"></a>'))).toBe("damaged");
    expect(codeOf(() => events("<a>&nbsp;</a>"))).toBe("damaged");
    expect(codeOf(() => events("<a>&#0;</a>"))).toBe("damaged");
    expect(codeOf(() => events("<a><b></a></b>"))).toBe("damaged");
    expect(codeOf(() => events("<a><b>"))).toBe("damaged");
    expect(codeOf(() => events("<a><!-- open"))).toBe("damaged");
  });
});

describe("the page's characters", () => {
  it("a repeated shared string reaches the page counter one field at a time, even within a single row", async () => {
    // Measure what the reader hands over, since even building the whole row and then cutting it to size gives the right
    // first page on a small file. A real row can refer to the same large string thousands of times.
    class Measured extends Emitter {
      largest = 0;
      override emit(raw: string): void {
        this.largest = Math.max(this.largest, raw.length);
        super.emit(raw);
      }
    }
    const out = new Measured(0, 16);
    const field = "x".repeat(128);
    const file = xlsx({
      sheets: [{ name: "1", xml: `<sheetData><row r="1">${'<c t="s"><v>0</v></c>'.repeat(64)}</row></sheetData>` }],
      shared: [field],
    });
    await expect(readXlsx(readZip(file), out)).rejects.toBeInstanceOf(Stop);
    expect(out.count).toBe(16);
    expect(out.largest).toBeLessThanOrEqual(field.length + 1);
  });

  it("[from, chars) of the text, counted in code points after what message text may not hold is taken out; one more past chars stops", () => {
    const out = new Emitter(2, 6);
    out.emit("ab");
    out.emit("c\u202Ed😀"); // the bidi override is taken out before counting
    expect(() => out.emit("ef")).toThrow(Stop);
    expect([out.page, out.count]).toEqual(["cd😀e", 6]);
    // Exactly chars: no stop; anything after: stop.
    const exact = new Emitter(0, 3);
    exact.emit("xyz");
    exact.emit("");
    expect(exact.page).toBe("xyz");
    expect(() => exact.emit("\u0001")).not.toThrow(); // a control character is no character of the text
    expect(() => exact.emit("!")).toThrow(Stop);
  });
});

describe("a bomb per format, through the real child", () => {
  it("a .docx whose document.xml declares 1 KiB and inflates to 1 GiB: damaged at the first excess", async () => {
    refused(await office(await docxBomb(1024, GiB)), "damaged");
  }, 120_000);

  it("a .docx that declares 1 GiB honestly: too big, from the directory", async () => {
    refused(await office(await docxBomb(GiB, GiB)), "too_big");
  }, 120_000);

  it("an .xlsx with a million empty rows, and one with two million cells: too big, before the sheet is read", async () => {
    refused(await office(xlsxRows(1_000_000)), "too_big");
    refused(await office(xlsxRows(1001, 2000)), "too_big");
  }, 120_000);

  it("a .pptx slide nested 100,000 deep: damaged", async () => {
    refused(await office(pptxDeep(100_000)), "damaged");
  }, 60_000);

  it("20,000 entries: too big", async () => {
    refused(await office(manyEntries(20_000)), "too_big");
  }, 60_000);

  it("a DOCTYPE entity expansion: damaged", async () => {
    refused(await office(doctypeBomb()), "damaged");
  }, 60_000);

  it("a 30 MiB shared-strings table is read whole, within the deadline and the memory limit", async () => {
    const { file, count } = xlsxSharedStrings(30 * MiB);
    const r = await office(file);
    expect([r.how, r.header.ok]).toEqual(["answered", true]);
    expect(r.text).toBe(`## S\n1\ts${"0".repeat(23)}\ts${String(count - 1).padStart(23, "0")}\n`);
    expect(r.ms).toBeLessThan(CHILD_DEADLINE_MS);
    expect((r.header.rss as number) * 1024).toBeLessThan(CHILD_MEMORY_BYTES);
  }, 120_000);

  it("a zip of none of the three formats is not a readable document; an honest small .docx passes the bounds", async () => {
    const r = await office(zip([{ name: "readme.txt", data: "hello" }]));
    expect([r.header.ok, r.header.code]).toEqual([false, "not_document"]);
    const ok = await office(docx("<w:p><w:r><w:t>你好</w:t></w:r></w:p>"));
    expect([ok.how, ok.header.ok]).toEqual(["answered", true]);
  }, 60_000);
});
