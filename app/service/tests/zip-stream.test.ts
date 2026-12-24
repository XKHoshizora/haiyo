import { randomBytes } from "node:crypto";
import { crc32 } from "node:zlib";
import { describe, expect, it } from "vitest";
import { dosTime, zipOf, zipStream, type DosTime } from "../src/attachments/making/zip.ts";
import { inflated, readZip } from "../src/attachments/reading/zip.ts";
import { unzip } from "./helpers/ooxml.ts";

/** The zip that is made while it is sent (src/attachments/making/zip.ts `zipStream`), read back by two readers: the service's own and the tests'. */

const AT: DosTime = dosTime({ y: 2026, m: 12, d: 24, h: 21, mi: 7 });

async function* of(...parts: string[]): AsyncGenerator<string> {
  yield* parts;
}
async function* files(list: Array<[string, AsyncIterable<string>]>): AsyncGenerator<{ name: string; text: AsyncIterable<string> }> {
  for (const [name, text] of list) yield { name, text };
}
async function whole(zip: AsyncIterable<Buffer>): Promise<Buffer> {
  const out: Buffer[] = [];
  for await (const b of zip) out.push(b);
  return Buffer.concat(out);
}

describe("a zip made while it is sent", () => {
  it("holds every file as it was written: names in any script, none, a little and many pieces of text", async () => {
    // Words of many pieces that do not pack to nothing, with signs of two and four units across the pieces' ends.
    const long = Array.from({ length: 400 }, (_, i) => `${i} 你好、こんにちは 👩‍👩‍👧 ${randomBytes(700).toString("base64")}\n`);
    const bytes = await whole(zipStream(files([["打开我.html", of("<p>あ</p>")], ["空.txt", of()], ["聊天/001.html", of(...long)], ["data.json", of("{", "", "}")]]), AT));

    const read = unzip(bytes);
    expect([...read.keys()]).toEqual(["打开我.html", "空.txt", "聊天/001.html", "data.json"]);
    expect(read.get("打开我.html")!.toString()).toBe("<p>あ</p>");
    expect(read.get("空.txt")!.length).toBe(0);
    expect(read.get("聊天/001.html")!.toString()).toBe(long.join(""));
    expect(read.get("data.json")!.toString()).toBe("{}");

    // The service's own reader, which refuses a zip that is not as it says.
    const zip = readZip(bytes);
    for (const [name, data] of read) {
      const out: Buffer[] = [];
      for await (const b of inflated(zip, zip.entries.get(name)!)) out.push(b);
      expect(Buffer.concat(out).equals(data)).toBe(true);
    }
  });

  it("says each file's check sum, sizes and date behind its data as in the directory", async () => {
    const text = "一二三".repeat(50_000);
    const bytes = await whole(zipStream(files([["a", of(text)]]), AT));
    const at = bytes.readUInt32LE(bytes.length - 22 + 16);
    const [crc, packed, size] = [16, 20, 24].map((k) => bytes.readUInt32LE(at + k));
    expect([crc, size]).toEqual([crc32(Buffer.from(text)), Buffer.byteLength(text)]);
    const after = 30 + 1 + packed!;
    expect([0, 4, 8, 12].map((k) => bytes.readUInt32LE(after + k))).toEqual([0x08074b50, crc, packed, size]);
    expect(bytes.readUInt16LE(6)).toBe(0x0808);
    // 2026-12-24 21:07
    expect([bytes.readUInt16LE(at + 14), bytes.readUInt16LE(at + 12)]).toEqual([(46 << 9) | (12 << 5) | 24, (21 << 11) | (7 << 5)]);
  });

  it("asks for a file's text only when what came before it was taken, and ends what it reads when it is left", async () => {
    const asked: string[] = [];
    let ended = false;
    async function* text(name: string): AsyncGenerator<string> {
      try {
        for (let i = 0; ; i++) {
          asked.push(`${name}${i}`);
          yield "x".repeat(70_000);
        }
      } finally {
        ended = true;
      }
    }
    const zip = zipStream(files([["a", text("a")], ["b", text("b")]]), AT);
    await zip.next(); // a's header
    expect(asked).toEqual([]);
    await zip.next();
    expect(asked).toEqual(["a0"]);
    await zip.next();
    expect(asked).toEqual(["a0", "a1"]);
    await zip.return(undefined);
    expect(ended).toBe(true);
    expect(asked).toEqual(["a0", "a1"]);
  });

  it("breaks off without a directory when its text does", async () => {
    async function* broken(): AsyncGenerator<string> {
      yield "x".repeat(70_000);
      throw new Error("gone");
    }
    const out: Buffer[] = [];
    await expect(
      (async () => {
        for await (const b of zipStream(files([["a", broken()]]), AT)) out.push(b);
      })(),
    ).rejects.toThrow("gone");
    expect(() => readZip(Buffer.concat(out))).toThrow();
  });

  it("a workbook's zip is what it was: its sizes before its data, its date the first a zip knows", () => {
    const bytes = zipOf([{ name: "a", data: Buffer.from("hello") }]);
    expect(unzip(bytes).get("a")!.toString()).toBe("hello");
    expect([bytes.readUInt16LE(6), bytes.readUInt16LE(10), bytes.readUInt16LE(12), bytes.readUInt32LE(22)]).toEqual([0x0800, 0, 33, 5]);
  });
});
