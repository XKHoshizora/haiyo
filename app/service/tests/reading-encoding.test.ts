import { describe, expect, it } from "vitest";
import { CHILD_DEADLINE_MS, CHILD_MEMORY_BYTES, childScript, runChild } from "../src/attachments/reading/launch.ts";
import { Emitter, ReadError, Stop } from "../src/attachments/reading/scan.ts";
import { ENCODING_MARGIN, readText, SCORE_BYTES } from "../src/attachments/reading/text.ts";
import { encode } from "./fixtures/reading/make.ts";

/**
 * Text in GB18030/GBK, Big5, Shift_JIS or EUC-KR (design 2026-12-09 §5, T5): chardet scores the prefix, only its first choice is
 * taken and only when the whole prefix decodes strictly in it and reads as text, and another of the four that also decodes within
 * `ENCODING_MARGIN` of it is refused, never guessed. The margin is tuned on corpus A and scored on corpus B (their sentences written
 * for these tests): on B a decode is right or refused — a wrong accepted decode fails.
 */

type Label = "gb18030" | "big5" | "shift_jis" | "euc-kr";
/** [tuning, scoring] per encoding. */
const CORPORA: Record<Label, [string, string]> = {
  gb18030: [
    "今天天气很好，我们一起去公园散步吧。会议改到明天下午三点，请大家准时参加。这份报告需要在周五之前提交给经理。我们的产品已经在多个城市上线，用户反馈非常积极。请把最新的数据整理成表格，方便大家查看。",
    "春节期间，很多人会回家和家人团聚。这个问题我们下周再讨论，先把方案写清楚。图书馆周末开放时间延长到晚上九点。新来的同事对项目还不熟悉，需要多一些帮助。如果有任何疑问，可以随时联系我。",
  ],
  big5: [
    "今天天氣很好，我們一起去公園散步吧。會議改到明天下午三點，請大家準時參加。這份報告需要在週五之前提交給經理。我們的產品已經在多個城市上線，使用者的回饋非常積極。",
    "春節期間，很多人會回家和家人團聚。這個問題我們下週再討論，先把方案寫清楚。圖書館週末開放時間延長到晚上九點。新來的同事對專案還不熟悉，需要多一些幫助。",
  ],
  shift_jis: [
    "今日はとても良い天気ですね。会議は明日の午後三時に変更になりました。この報告書は金曜日までに提出してください。新しい製品は多くの都市で発売され、お客様の反応はとても良いです。",
    "週末は家族と一緒に公園へ出かけました。図書館の開館時間が夜九時まで延長されます。何か質問があれば、いつでも連絡してください。新しい同僚はまだプロジェクトに慣れていません。",
  ],
  "euc-kr": [
    "오늘은 날씨가 정말 좋네요. 회의는 내일 오후 세 시로 변경되었습니다. 이 보고서는 금요일까지 제출해 주세요. 새로운 제품은 여러 도시에서 출시되었고 반응이 매우 좋습니다.",
    "주말에는 가족과 함께 공원에 다녀왔습니다. 도서관 개방 시간이 밤 아홉 시까지 연장됩니다. 궁금한 점이 있으면 언제든지 연락해 주세요. 새 동료는 아직 프로젝트에 익숙하지 않습니다.",
  ],
};
const LABELS = Object.keys(CORPORA) as Label[];
/** `chars` characters of `text`, repeated as needed. */
const sized = (text: string, chars: number) => text.repeat(Math.ceil(chars / text.length)).slice(0, chars);

/** What the text job gives for `bytes` (in-process; the whole text unless a page is asked): the text, or why not. */
function decode(bytes: Uint8Array, complete = true, from = 0, chars = Number.MAX_SAFE_INTEGER): { text: string; end: boolean } | string {
  const out = new Emitter(from, chars);
  try {
    readText(bytes, complete, out);
  } catch (err) {
    if (err instanceof ReadError) return err.code;
    if (!(err instanceof Stop)) throw err;
    return { text: out.page, end: false };
  }
  return { text: out.page, end: complete };
}
/** The text job through the real child. */
async function child(bytes: Uint8Array, complete = true, from = 0, chars = 9001) {
  const t0 = Date.now();
  const got = await runChild({ limited: false, script: childScript() }, { kind: "text", from, chars, complete }, bytes, new AbortController().signal);
  if (got.how !== "answered") throw new Error(`the child ${got.how}`);
  return { header: got.header, text: got.body.toString("utf8"), ms: Date.now() - t0 };
}

describe("the four encodings", () => {
  it("each is read, through the real child, as the text it is", async () => {
    for (const label of LABELS) {
      const text = sized(CORPORA[label][1], 400);
      const got = await child(encode(text, label));
      expect([label, got.header.ok, got.header.end, got.text]).toEqual([label, true, true, text]);
    }
  }, 60_000);

  it("tuned on corpus A: every right decode beats the best wrong one that also decodes by more than the margin, 16 characters up to 4 MB", () => {
    expect(ENCODING_MARGIN).toBe(10);
    for (const label of LABELS) {
      for (const chars of [16, 40, 100, 400, 2_000_000]) {
        const text = sized(CORPORA[label][0], chars);
        const bytes = encode(text, label);
        if (bytes.length > 4_000_000) continue;
        expect([label, chars, decode(bytes)]).toEqual([label, chars, { text, end: true }]);
      }
    }
  }, 60_000);

  it("scored on corpus B, at every length: right or refused, never a wrong text; from 16 characters, right", () => {
    for (const label of LABELS) {
      for (const chars of [1, 2, 3, 4, 6, 8, 12, 16, 24, 40, 100, 400, 1_500_000]) {
        const text = sized(CORPORA[label][1], chars);
        const got = decode(encode(text, label));
        if (typeof got === "string") {
          expect([label, chars, got]).toEqual([label, chars, "encoding"]);
          expect(chars).toBeLessThan(16);
        } else expect([label, chars, got.text]).toEqual([label, chars, text]);
      }
    }
  }, 60_000);

  it("a damaged file is refused even when the decoder would assign the bytes private-use characters", () => {
    for (const label of ["gb18030", "shift_jis", "euc-kr"] as const) {
      const bytes = Buffer.from(encode(sized(CORPORA[label][1], 400), label));
      bytes[100] = 0xff;
      bytes[101] = 0xff;
      expect([label, decode(bytes)]).toEqual([label, "encoding"]);
    }
    const big5 = Buffer.from(encode(sized(CORPORA.big5[1], 400), "big5"));
    big5[100] = 0xff;
    big5[101] = 0xff;
    expect(decode(big5)).toBe("encoding");
  });

  it("a Big5 lead can be split at the cut but a bad trail or a lead at the end of the file is damage", () => {
    const text = sized(CORPORA.big5[1], 400);
    const prefix = encode(text, "big5");
    const cut = Buffer.concat([prefix, Buffer.from([0xa4])]);
    expect(decode(cut, false)).toEqual({ text, end: false });
    expect(decode(cut)).toBe("encoding");
    for (const trail of [0x3f, 0x7f, 0x80, 0xa0, 0xff]) {
      expect(decode(Buffer.concat([cut, Buffer.from([trail])]), false)).toBe("encoding");
    }
  });

  it("large and repetitive: 4 MB of two GBK sentences over and over is read (chardet scores a 4 KiB sample: over the whole prefix a wrong encoding's score grows to within the margin)", () => {
    const text = sized("春节期间，很多人会回家和家人团聚。这个问题我们下周再讨论，先把方案写清楚。", 2_000_000);
    expect(decode(encode(text, "gb18030"))).toEqual({ text, end: true });
    // An ASCII start longer than the sample does not hide what follows it.
    const head = "x".repeat(SCORE_BYTES * 3);
    const tail = sized(CORPORA.gb18030[1], 300);
    expect(decode(Buffer.concat([Buffer.from(head), encode(tail, "gb18030")]))).toEqual({ text: head + tail, end: true });
  }, 60_000);

  it("a short input valid under two encodings is refused, never guessed", () => {
    // 你好 in GBK is also two Big5 characters, two Korean ones, and katakana with a kanji in Shift_JIS.
    const bytes = encode("你好", "gb18030");
    for (const label of LABELS) expect(() => new TextDecoder(label, { fatal: true }).decode(bytes)).not.toThrow();
    expect(decode(bytes)).toBe("encoding");
  });
});

describe("the prefix", () => {
  it("a long ASCII start, then GBK: the same characters at the same positions as the start has as UTF-8", async () => {
    const head = "Report 2026. ".repeat(4000); // 52,000 ASCII characters, read as UTF-8 by read_file itself
    const tail = sized(CORPORA.gb18030[1], 300);
    const bytes = Buffer.concat([Buffer.from(head, "utf8"), encode(tail, "gb18030")]);
    const whole = [...(head + tail)];
    for (const from of [0, 51_990, 52_000, 52_100]) {
      const got = await child(bytes, true, from, from + 120);
      expect([from, got.header.ok, got.text]).toEqual([from, true, whole.slice(from, from + 120).join("")]);
    }
  }, 60_000);

  it("a prefix cut inside a character drops only that character; the text has not ended", () => {
    const text = sized(CORPORA.gb18030[0], 1000);
    const bytes = encode(text, "gb18030");
    expect(decode(bytes.subarray(0, 2 * 700 + 1), false)).toEqual({ text: text.slice(0, 700), end: false });
    // A broken character anywhere but at the cut: not this encoding.
    const broken = Buffer.from(bytes);
    broken[100] = 0xff;
    broken[101] = 0xff;
    expect(decode(broken, true)).toBe("encoding");
  });

  it("4 MB of GBK: one character split at the cut, read within the deadline and the memory limit", async () => {
    const bytes = encode(sized(CORPORA.gb18030[1], 2_000_001), "gb18030").subarray(0, 4_000_001);
    const got = await child(bytes, false, 1_000_000 - 9001, 1_000_000);
    expect([got.header.ok, got.header.end, [...got.text].length]).toEqual([true, false, 9001]);
    expect(got.ms).toBeLessThan(CHILD_DEADLINE_MS);
    expect((got.header.rss as number) * 1024).toBeLessThan(CHILD_MEMORY_BYTES);
  }, 60_000);
});

describe("not text", () => {
  it("a binary file is not a readable document; UTF-16, or bytes no encoding here takes, are an encoding not recognised", async () => {
    const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0xc4, 0xe3, 0xba, 0xc3]);
    expect((await child(binary)).header).toMatchObject({ ok: false, code: "not_document" });
    expect(decode(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("你好，世界".repeat(20), "utf16le")]))).toBe("encoding");
    expect(decode(Buffer.from(Array.from({ length: 4000 }, (_, k) => 0x80 + ((k * 37) % 0x7f))))).toBe("encoding");
  });
});
