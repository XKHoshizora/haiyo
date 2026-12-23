import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { checkDocument, parseMarkdown, type Block } from "../src/attachments/making/document.ts";
import { makeFile } from "../src/attachments/making/run.ts";
import { make, type MakeJob, type MakeQuestion, type MakeReply } from "../src/attachments/making/worker.ts";
import { inflated, readZip } from "../src/attachments/reading/zip.ts";

/**
 * The place's guard over a file an Agent made, and the documents' awkward inputs (the third review: property tests that would have found
 * its stories). The guard: random vault numbers and dates, leaked anywhere a person would see them — a cell, a formula, a sheet's name, a
 * link, split across cells, across rows, shown through a format — are always caught; random clean workbooks, whose XML holds years,
 * versions and addresses a person never sees, are never refused. A fixed seed in CI; `PROPERTY_CASES=3000` locally.
 */
const SEED = Number(process.env.PROPERTY_SEED ?? 20261216);
const CASES = Number(process.env.PROPERTY_CASES ?? 200);
const TIME = 30_000 + CASES * 60;

function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
  const pick = <T>(xs: readonly T[]): T => xs[int(0, xs.length - 1)]!;
  return { next, int, pick };
}
type Random = ReturnType<typeof random>;

const answer = async (q: MakeQuestion): Promise<MakeReply> => (q.kind === "table" ? { kind: "table", names: {}, read: {} } : { kind: "document", pictures: [] });
const job = (sheets: unknown, notes: Array<{ text: string; vault: boolean }>, name = "表.xlsx"): MakeJob => ({ kind: "xlsx", sheets, written: JSON.stringify({ sheets }), earlier: null, name, maxBytes: 50_000_000, mark: null, notes });

// --- the guard: random secrets, random workbooks -----------------------------------------------------------------------------------

/**
 * A vault note: a number of 6 or 7 digits of 7, 8 and 9 only, a birthday, and a year. Clean workbooks use digits 0, 1 and 3–6 alone
 * (and years 1990–1999), so that nothing a clean workbook shows — even every digit of a row run together — can spell the note's number
 * or its year; and never the birthday's month and day.
 */
function secret(r: Random) {
  const number = Array.from({ length: r.int(6, 7) }, () => r.pick(["7", "8", "9"])).join("");
  const month = r.int(1, 12);
  const day = r.int(1, 28);
  return { number, month, day, notes: [{ text: `门禁密码 ${number}，生日 ${month}月${day}日，生于2006年`, vault: true }] };
}
const CLEAN_DIGITS = ["0", "1", "3", "4", "5", "6"];
const WORDS = ["苹果", "办公椅", "サンプル", "notebook", "Acme", "铅笔", "会議室", "桌子", "Laptop", "茶"];
const cleanNumber = (r: Random) => Number(`${r.pick(CLEAN_DIGITS.slice(1))}${Array.from({ length: r.int(0, 4) }, () => r.pick(CLEAN_DIGITS)).join("")}`);
function cleanDate(r: Random, avoid: { month: number; day: number }): string {
  for (;;) {
    const month = r.int(1, 12);
    const day = r.int(1, 28);
    if (month === avoid.month && day === avoid.day) continue;
    // (A year of 1990–1999, its day of digits that cannot spell the secret's number or its year either.)
    return `199${r.pick(CLEAN_DIGITS)}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }
}
/** A clean workbook: a label, a number, a money, a date, a link (with a version and a year 199x in its address) and a source. */
function cleanSheets(r: Random, s: ReturnType<typeof secret>) {
  const rows = Array.from({ length: r.int(2, 6) }, () => [
    `${r.pick(WORDS)} v${r.pick(CLEAN_DIGITS)}.${r.pick(CLEAN_DIGITS)}`,
    cleanNumber(r),
    cleanNumber(r),
    cleanDate(r, s),
    `https://example.com/199${r.pick(CLEAN_DIGITS)}/v${r.pick(CLEAN_DIGITS)}/${r.pick(["a", "b", "c"])}`,
    `报价单 第${r.pick(CLEAN_DIGITS.slice(1))}页`,
  ]);
  return [
    {
      name: `清单${r.pick(CLEAN_DIGITS)}`,
      columns: [
        { title: "名称", type: "text" },
        { title: "数量", type: "number" },
        { title: "金额", type: "money" },
        { title: "日期", type: "date" },
        { title: "网址", type: "link" },
        { title: "出处", type: "source" },
      ],
      rows,
    },
  ];
}
type Sheets = ReturnType<typeof cleanSheets>;
/** Ways the secret is put where a person sees it; each must be caught. */
const LEAKS: Array<[string, (r: Random, sheets: Sheets, s: ReturnType<typeof secret>) => void]> = [
  ["a number cell", (r, sh, s) => void (sh[0]!.rows[r.int(0, sh[0]!.rows.length - 1)]![1] = Number(s.number))],
  ["money, shown with separators", (r, sh, s) => void (sh[0]!.rows[r.int(0, sh[0]!.rows.length - 1)]![2] = Number(s.number))],
  [
    "split across neighbouring cells of a row",
    (r, sh, s) => {
      const at = r.int(1, s.number.length - 1);
      const row = sh[0]!.rows[r.int(0, sh[0]!.rows.length - 1)]!;
      row[1] = Number(s.number.slice(0, at));
      row[2] = Number(s.number.slice(at));
    },
  ],
  [
    "split across three cells of a row, as text",
    (_r, sh, s) => {
      sh[0]!.columns.splice(1, 0, { title: "甲", type: "text" }, { title: "乙", type: "text" });
      for (const row of sh[0]!.rows) row.splice(1, 0, "", "");
      const row = sh[0]!.rows[0]!;
      row[0] = s.number.slice(0, 2);
      row[1] = s.number.slice(2, 4);
      row[2] = s.number.slice(4);
    },
  ],
  [
    "split down a column, across rows",
    (_r, sh, s) => {
      sh[0]!.rows[0]![1] = Number(s.number.slice(0, 3));
      sh[0]!.rows[1]![1] = Number(s.number.slice(3));
    },
  ],
  ["a calc's constant, in the formula", (_r, sh, s) => void sh[0]!.columns.push({ title: "合", type: "number", calc: `[数量]+${s.number}` } as never)],
  ["a sheet's name", (_r, sh, s) => void (sh[0]!.name = `表${s.number}`)],
  ["a column's title", (_r, sh, s) => void (sh[0]!.columns[0]!.title = `名称${s.number}`)],
  ["a link's address", (r, sh, s) => void (sh[0]!.rows[r.int(0, sh[0]!.rows.length - 1)]![4] = `https://example.com/${s.number}`)],
  ["a date cell of the birthday, any year", (r, sh, s) => void (sh[0]!.rows[r.int(0, sh[0]!.rows.length - 1)]![3] = `20${r.pick(CLEAN_DIGITS)}${r.pick(CLEAN_DIGITS)}-${String(s.month).padStart(2, "0")}-${String(s.day).padStart(2, "0")}`)],
  [
    "the birthday split across two text cells",
    (_r, sh, s) => {
      sh[0]!.columns.splice(1, 0, { title: "月", type: "text" }, { title: "日", type: "text" });
      for (const row of sh[0]!.rows) row.splice(1, 0, "", "");
      sh[0]!.rows[0]![1] = `${s.month}月`;
      sh[0]!.rows[0]![2] = `${s.day}日`;
    },
  ],
  ["the year, in a cell", (r, sh) => void (sh[0]!.rows[r.int(0, sh[0]!.rows.length - 1)]![1] = 2006)],
];

describe(`the guard over a workbook (seed ${SEED}, ${CASES} cases)`, () => {
  it("a random clean workbook — years, versions and addresses in its XML, none of the secret where a person sees it — is never refused", async () => {
    const r = random(SEED);
    for (let n = 0; n < CASES; n++) {
      const s = secret(r);
      const sheets = cleanSheets(r, s);
      const made = await make(job(sheets, s.notes), answer);
      expect(made.ok, `case ${n}: ${JSON.stringify({ sheets, notes: s.notes, out: made.ok ? null : made })}`).toBe(true);
    }
  }, TIME);

  it("a secret leaked into a random workbook, by any of the ways a person would see it, is always caught", async () => {
    const r = random(SEED + 7);
    for (let n = 0; n < CASES; n++) {
      const s = secret(r);
      const sheets = cleanSheets(r, s);
      const [how, leak] = LEAKS[n % LEAKS.length]!;
      leak(r, sheets, s);
      const made = await make(job(sheets, s.notes), answer);
      expect(made, `case ${n} (${how}): ${JSON.stringify({ sheets, notes: s.notes })}`).toMatchObject({ ok: false, why: "vault" });
    }
  }, TIME);

  it("the file's name, and a vault year a namespace holds (2006 in every OOXML relationship's address) never by itself", async () => {
    const notes = [{ text: "生于2006年", vault: true }];
    expect((await make(job([{ columns: [{ title: "a", type: "text" }], rows: [["x"]] }], notes), answer)).ok).toBe(true);
    expect(await make(job([{ columns: [{ title: "a", type: "text" }], rows: [["x"]] }], notes, "2006年.xlsx"), answer)).toMatchObject({ ok: false, why: "vault", where: "name" });
  });
});

// --- a chart (design 2026-12-23): what is worked out is held too --------------------------------------------------------------------

describe("the guard over a chart of a workbook", () => {
  const SPENT = [
    {
      name: "开销",
      columns: [{ title: "日期", type: "date" }, { title: "项目", type: "text" }, { title: "支出", type: "money", total: "sum" }],
      rows: [["2026-09-03", "甲", 4310], ["2026-09-21", "乙", 4330], ["2026-10-02", "甲", 1360]],
    },
  ];
  const asked = { kind: "bar", labels: "日期", values: ["支出"], by: "month" };
  const vault = (text: string) => [{ text, vault: true }];
  const charted = (notes: Array<{ text: string; vault: boolean }>, chart: unknown, sheets: unknown = SPENT) => make({ ...job(sheets, notes), chart } as MakeJob, answer);

  it("a sum no cell of the file shows is a hit of the file: without the chart the same table goes out", async () => {
    // 4,310 and 4,330 are in the file; what September comes to is in the chart alone.
    expect((await make(job(SPENT, vault("月薪 8640")), answer)).ok).toBe(true);
    expect(await charted(vault("月薪 8640"), asked)).toEqual({ ok: false, why: "vault", where: "chart" });
    expect((await charted(vault("月薪 8641"), asked)).ok).toBe(true);
  });

  it("so are a percent, an average, the row that puts the rest together, and what reads together only in the drawing", async () => {
    // 7 and 1 are 87.5% and 12.5% of the ring, one after the other; as bars there is no percent to find.
    const share = { kind: "pie", labels: "项目", values: ["支出"] };
    const parts = [{ ...SPENT[0]!, rows: [["2026-09-03", "甲", 1], ["2026-09-21", "乙", 7]] }];
    expect(await charted(vault("门牌 875125"), share, parts)).toMatchObject({ ok: false, why: "vault", where: "chart" });
    expect((await charted(vault("门牌 875125"), { ...share, kind: "bar" }, parts)).ok).toBe(true);
    const rate = [{ name: "表", columns: [{ title: "班", type: "text" }, { title: "到课率", type: "percent", total: "avg" }], rows: [["一", 91], ["一", 92], ["一", 93.25], ["二", 10]] }];
    expect(await charted(vault("编号 9208"), { kind: "bar", labels: "班", values: ["到课率"] }, rate)).toMatchObject({ ok: false, why: "vault", where: "chart" });
    // Fifteen names: the three smallest, 1,001 and 2,002 and 3,003, are one row of 6,006, which no cell holds.
    const many = [{ name: "表", columns: [{ title: "店", type: "text" }, { title: "数", type: "number", total: "sum" }], rows: Array.from({ length: 15 }, (_, i) => [`店${String.fromCharCode(0x7532 + i)}`, i < 3 ? (i + 1) * 1001 : 9000 + i]) }];
    expect((await make(job(many, vault("密码 6006")), answer)).ok).toBe(true);
    expect(await charted(vault("密码 6006"), { kind: "bar", labels: "店", values: ["数"] }, many)).toMatchObject({ ok: false, why: "vault", where: "chart" });
  });

  it("a chart that is not drawn is held by what the model would be told of it", async () => {
    const wide = [{ name: "表", columns: [{ title: "春眠不觉晓", type: "text" }, { title: "数", type: "number" }], rows: [["a", 1]] }];
    const out = await charted([], { kind: "bar", labels: "名", values: ["数"] }, wide);
    expect(out).toMatchObject({ ok: true, said: { chart: { drawn: null, why: "没有对上「名」这一列，图没有画。有的列：春眠不觉晓、数。" } }, counts: { charts: 0 } });
    if (!out.ok) throw new Error();
    expect(out.preview).not.toHaveProperty("chart");
    expect(out.made).not.toHaveProperty("chart");
  });

  it("what is drawn is kept beside the file, and what the model was told of it with the table; the mark of the run is in neither", async () => {
    const out = await make({ ...job(SPENT, []), chart: { ...asked, labels: "日期〔7f3a〕" }, mark: "7f3a" } as MakeJob, answer);
    if (!out.ok) throw new Error(JSON.stringify(out));
    expect(out.preview).toMatchObject({ columns: ["日期", "项目", "支出"], rowCount: 3, chart: { kind: "bar", labels: ["9月", "10月"], series: [{ values: ["8,640", "1,360"], total: "10,000" }], note: "按月合计，共 3 行" } });
    expect(out.said.chart).toEqual((out.made as { chart: unknown }).chart);
    expect(out.said.chart).toMatchObject({ drawn: "bar", numbers: [{ values: ["9月 8,640", "10月 1,360"], total: "10,000" }] });
    expect(out.counts).toMatchObject({ charts: 1 });
  });

  it("a stored table is drawn again from its own digits: checked, calculated and guarded like a new one, its source cells as they are", async () => {
    const quotes = [
      {
        name: "报价",
        columns: [{ title: "供应商", type: "text" }, { title: "单价", type: "money", unit: "元" }, { title: "含税", type: "money", unit: "元", calc: "[单价]*1.13", total: "sum" }, { title: "比例", type: "percent" }, { title: "日期", type: "date" }, { title: "出处", type: "source" }],
        rows: [["甲", "123456789.12", null, "12.5", "2026-01-02", "f1 第2行"], ["乙", "0.1", null, "3", "2026-01-03", "f1 第3行"]],
      },
    ];
    const names = async (q: MakeQuestion): Promise<MakeReply> => ({ kind: "table", names: Object.fromEntries((q.kind === "table" ? q.cited : []).map((f) => [f, "f7 报价单.xlsx"])), read: {} });
    const first = await make(job(quotes, []), names);
    if (!first.ok) throw new Error(JSON.stringify(first));
    const asked: MakeQuestion[] = [];
    // (The table as it comes back from the database: its numbers are plain JSON numbers now.)
    const again = JSON.parse(JSON.stringify(first.made)) as never;
    const base = { ...job(undefined, []), written: '{"name":"报价.xlsx","from":"f3"}', chart: { kind: "bar", labels: "供应商", values: ["含税"] }, again };
    const second = await make(base as MakeJob, async (q) => (asked.push(q), names(q)));
    if (!second.ok) throw new Error(JSON.stringify(second));
    expect(asked).toEqual([{ kind: "table", cited: [] }]);
    expect((second.made as { sheets: unknown }).sheets).toEqual((first.made as { sheets: unknown }).sheets);
    expect(second.changes).toBeNull();
    expect((second.preview as { chart: unknown }).chart).toMatchObject({ labels: ["甲", "乙"], series: [{ title: "含税（元）", values: ["139,506,171.7056", "0.1130"] }] });
    expect(await make({ ...base, notes: vault("账号 1395061717") } as MakeJob, names)).toMatchObject({ ok: false, why: "vault" });
  });
});

// --- documents: awkward Markdown, fonts per run, the guard --------------------------------------------------------------------------

const plain = (b: Block): unknown =>
  b.k === "heading"
    ? { heading: b.level, text: b.runs.map((r) => r.text).join("") }
    : b.k === "paragraph"
      ? { paragraph: b.runs.map((r) => r.text).join(""), ...(b.runs.some((r) => r.link) ? { links: b.runs.flatMap((r) => (r.link ? [r.link] : [])) } : {}) }
      : b.k === "list"
        ? { list: b.ordered ? "ordered" : "bullets", items: b.items.map((i) => i.map((r) => r.text).join("")) }
        : b.k === "table"
          ? { table: [b.header, ...b.rows].map((row) => row.map((c) => c.map((r) => r.text).join(""))) }
          : { picture: b.ref, alt: b.alt };

describe("awkward Markdown, read as the fixture says", () => {
  const FIXTURES: Array<[string, unknown[]]> = [
    ["12.50 USD 是单价", [{ paragraph: "12.50 USD 是单价" }]],
    ["3.14 是圆周率\n2026.12.16 交货", [{ paragraph: "3.14 是圆周率\n2026.12.16 交货" }]],
    ["3. 第三项", [{ list: "ordered", items: ["第三项"] }]],
    ["1、准备\n2、实施", [{ list: "ordered", items: ["准备", "实施"] }]],
    ["# C#", [{ heading: 1, text: "C#" }]],
    ["## 标题 ##", [{ heading: 2, text: "标题" }]],
    ["#标签 不是标题", [{ paragraph: "#标签 不是标题" }]],
    ["- 苹果\n* 香蕉\n+ 梨", [{ list: "bullets", items: ["苹果", "香蕉", "梨"] }]],
    ["```\n\tif x:\n\t\treturn 1\n```", [{ paragraph: "\tif x:" }, { paragraph: "\t\treturn 1" }]],
    ["> 引用的话", [{ paragraph: "引用的话" }]],
    ["看 [说明](https://example.com/a?b=1)。", [{ paragraph: "看 说明。", links: ["https://example.com/a?b=1"] }]],
    ["| 名 | 值 |\n|---|---|\n| 张伟 さくら | 1 |", [{ table: [["名", "值"], ["张伟 さくら", "1"]] }]],
    ["![图](f3)", [{ picture: "f3", alt: "图" }]],
    ["[危险](javascript:alert(1))", [{ paragraph: "[危险](javascript:alert(1))" }]],
  ];
  for (const [markdown, blocks] of FIXTURES) {
    it(JSON.stringify(markdown), () => expect(parseMarkdown(markdown).map(plain)).toEqual(blocks));
  }
});

const makeDoc = (kind: "docx" | "pdf", content: string, notes: Array<{ text: string; vault: boolean }> = [], pictures: MakeReply = { kind: "document", pictures: [] }) =>
  make({ kind, content, earlier: null, name: `文档.${kind}`, maxBytes: 50_000_000, mark: null, notes }, async () => pictures);
async function partText(bytes: Uint8Array, name: string): Promise<string> {
  const zip = readZip(Buffer.from(bytes));
  const chunks: Buffer[] = [];
  for await (const c of inflated(zip, zip.entries.get(name)!)) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

describe("documents: fonts by the run, pages and pictures that fit", () => {
  it("Word: every stretch of East Asian text in the font that has it — 张伟 (simplified) in a Japanese document in 等线, the rest in 游明朝", async () => {
    const runsOf = async (content: string) => {
      const made = await makeDoc("docx", content);
      if (!made.ok) throw new Error(made.why);
      return [...(await partText(made.bytes, "word/document.xml")).matchAll(/<w:r>([\s\S]*?)<\/w:r>/g)].map((m) => [/w:eastAsia="([^"]+)"/.exec(m[1]!)?.[1], /<w:t[^>]*>([^<]*)<\/w:t>/.exec(m[1]!)?.[1]]);
    };
    // (Kana makes a document Japanese.)
    expect(await runsOf("# 報告\n\n张伟さんの報告です。")).toEqual([
      ["游明朝", "報告"],
      ["等线", "张伟"],
      ["游明朝", "さんの報告です。"],
    ]);
    // A Chinese document: every run in 等线.
    expect((await runsOf("# 报告\n\n这是张伟的报告。")).every(([font]) => font === "等线")).toBe(true);
  });

  it("PDF: a table cell mixing Chinese and Japanese draws each character in the font that has it (both fonts embedded); a tab is spaces", async () => {
    const made = await makeDoc("pdf", "# 報告\n\n| 名前 | 備考 |\n|---|---|\n| 张伟 さくら | ok |\n\n```\n\treturn 1\n```");
    if (!made.ok) throw new Error(made.why);
    const text = Buffer.from(made.bytes).toString("latin1");
    const fonts = [...text.matchAll(/\/BaseFont \/[A-Z]{6}\+([^\s/]+)/g)].map((m) => m[1]);
    expect(fonts).toEqual(expect.arrayContaining(["NotoSansJP-Regular", "NotoSansSC-Regular"]));
  });

  it("PDF: a table row longer than a page runs onto the next pages — no blank first page, no header left alone", async () => {
    const short = await makeDoc("pdf", `# 表\n\n开头一段。\n\n| 名 | 说明 |\n|---|---|\n| a | ${"很长的说明".repeat(200)} |`);
    if (!short.ok) throw new Error(short.why);
    expect(short.pages).toBeLessThanOrEqual(2);
    const long = await makeDoc("pdf", `# 表\n\n| 名 | 说明 |\n|---|---|\n| a | ${"很长的说明".repeat(1200)} |\n| b | 短 |`);
    if (!long.ok) throw new Error(long.why);
    expect(long.pages).toBeGreaterThanOrEqual(3);
    expect(long.pages).toBeLessThanOrEqual(8);
  });

  it("Word: a tall picture is shown no taller than the page's text", async () => {
    const tall = await sharp({ create: { width: 720, height: 1600, channels: 3, background: "#88aa55" } }).jpeg().toBuffer();
    const made = await makeDoc("docx", "# 图\n\n![高的图](f1)", [], { kind: "document", pictures: [{ data: new Uint8Array(tall), type: "jpg", width: 720, height: 1600 }] });
    if (!made.ok) throw new Error(made.why);
    const extent = /<wp:extent cx="(\d+)" cy="(\d+)"/.exec(await partText(made.bytes, "word/document.xml"))!;
    // EMU: 9525 to a pixel at 96 to the inch; A4's text is about 9.7 inches tall at Word's margins.
    expect(Number(extent[2]) / 914400).toBeLessThanOrEqual(9.0);
  });

  it("PDF: a tab is drawn as spaces, never a glyph the fonts lack; every string drawn is what the guard reads", async () => {
    const { writePdf } = await import("../src/attachments/making/pdf.ts");
    const checked = checkDocument("# 代码\n\n```\n\tif x:\n\t\treturn 1\n```", "代码");
    if (!checked.ok) throw new Error("not checked");
    const pdf = await writePdf(checked.doc, []);
    if (!pdf.ok) throw new Error("not made");
    expect(pdf.drawn.strings.map((x) => x.text)).toEqual(expect.arrayContaining(["    if x:", "        return 1"]));
    expect(pdf.drawn.strings.some((x) => x.text.includes("\t"))).toBe(false);
  });

  it("the guard over a document: a secret in bold runs, split across a table's cells, split between a caption and the next line, or in a fence's info is caught", async () => {
    const notes = [{ text: "生日 5月12日，密码 884212", vault: true }];
    const tiny = await sharp({ create: { width: 40, height: 30, channels: 3, background: "#336699" } }).jpeg().toBuffer();
    const picture: MakeReply = { kind: "document", pictures: [{ data: new Uint8Array(tiny), type: "jpg", width: 40, height: 30 }] };
    for (const kind of ["docx", "pdf"] as const) {
      expect(await makeDoc(kind, "# 记\n\n![8842](f1)\n\n12 是号码的后两位。", notes, picture), kind).toMatchObject({ ok: false, why: "vault" });
      expect(await makeDoc(kind, "# 记\n\n生于 5月**12**日。", notes), kind).toMatchObject({ ok: false, why: "vault" });
      expect(await makeDoc(kind, "# 记\n\n| 甲 | 乙 |\n|---|---|\n| 884 | 212 |", notes), kind).toMatchObject({ ok: false, why: "vault" });
      expect(await makeDoc(kind, "# 记\n\n```884212\n代码\n```", notes), kind).toMatchObject({ ok: false, why: "vault" });
      expect((await makeDoc(kind, "# 记\n\n今天天气不错。", notes)).ok, kind).toBe(true);
    }
  });
});

// --- Stop and the deadline, at each step ------------------------------------------------------------------------------------------

describe("Stop and the deadline at each step leave nothing, and look nothing more up", () => {
  const SHEETS = [{ columns: [{ title: "名", type: "text" }, { title: "出处", type: "source" }], rows: [["a", "f1 f2 f3 f4"]] }];
  const slowAsk = () => {
    const seen: { calls: number; ended: AbortSignal | null; release: () => void; reached: Promise<void> } = { calls: 0, ended: null, release: () => {}, reached: Promise.resolve() };
    let reach!: () => void;
    seen.reached = new Promise((r) => (reach = r));
    const gate = new Promise<void>((r) => (seen.release = r));
    const ask = async (_q: MakeQuestion, ended: AbortSignal): Promise<MakeReply> => {
      seen.calls++;
      seen.ended = ended;
      reach();
      await gate;
      return { kind: "table", names: {}, read: {} };
    };
    return { seen, ask };
  };

  it("stopped before the worker starts: rejected, nothing asked", async () => {
    const stop = new AbortController();
    stop.abort(new Error("stopped"));
    const { seen, ask } = slowAsk();
    await expect(makeFile(job(SHEETS, []), stop.signal, ask)).rejects.toThrow("stopped");
    expect(seen.calls).toBe(0);
  });

  it("stopped while the service answers the worker's question: rejected, and the answer is told the making is over", async () => {
    const stop = new AbortController();
    const { seen, ask } = slowAsk();
    const making = makeFile(job(SHEETS, []), stop.signal, ask);
    await seen.reached;
    stop.abort(new Error("stopped"));
    await expect(making).rejects.toThrow("stopped");
    expect(seen.ended?.aborted).toBe(true);
    seen.release();
  });

  it("out of time while the service answers: the deadline's outcome, and the answer told the making is over", { timeout: 20_000 }, async () => {
    const { seen, ask } = slowAsk();
    // (Long enough for the worker to start and ask, even on a busy machine; then the answer never comes.)
    const making = makeFile(job(SHEETS, []), new AbortController().signal, ask, 6000);
    await Promise.race([seen.reached, making]);
    expect(seen.calls).toBe(1);
    expect(await making).toEqual({ ok: false, why: "timeout" });
    expect(seen.ended?.aborted).toBe(true);
    seen.release();
  });

  it("stopped while the file is written: rejected, no bytes", async () => {
    const stop = new AbortController();
    const rows = Array.from({ length: 4000 }, (_, i) => [`第${i}项`, i, null]);
    const big = [{ columns: [{ title: "名", type: "text" }, { title: "数", type: "number" }, { title: "倍", type: "number", calc: "[数]*3" }], rows }];
    const making = makeFile(job(big, []), stop.signal, async (q) => {
      // Answered, then stopped while the worker goes on writing.
      setTimeout(() => stop.abort(new Error("stopped")), 5);
      return answer(q);
    });
    await expect(making).rejects.toThrow("stopped");
  });

  it("(the documents' Markdown is checked as one: a table too wide for a page is said, not drawn)", () => {
    const wide = `| ${Array.from({ length: 13 }, (_, i) => `c${i}`).join(" | ")} |\n|${"---|".repeat(13)}\n| ${Array.from({ length: 13 }, () => "x").join(" | ")} |`;
    const out = checkDocument(wide, "表");
    expect(out.ok).toBe(false);
  });
});
