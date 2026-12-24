import { describe, expect, it } from "vitest";
import { KNOWN_GOOD_TEXT, knownGoodDocx, readingLauncher, startReading } from "../src/attachments/reading/gate.ts";
import { childScript, runChild } from "../src/attachments/reading/launch.ts";
import { docx, esc, pptx, shape, xlsx, zip } from "./fixtures/reading/make.ts";

/**
 * The three formats (design 2026-12-09 §5, T4), through the real child: the exact text of one honest file per format; a fixture
 * with a unique canary in every place §5 says is not read yields none of them; pages read one after another join into the whole
 * text, and only the last says the text ended.
 */

/** The office job through the real child (not under the OS limit, as tests run). */
async function read(file: Buffer, from = 0, chars = 1_000_000, raw = false): Promise<{ ok: boolean; end?: boolean; code?: string; text: string }> {
  const got = await runChild({ limited: false, script: childScript() }, { kind: "office", from, chars, ...(raw ? { raw: true as const } : {}) }, file, new AbortController().signal);
  if (got.how !== "answered") throw new Error(`the child ${got.how}`);
  return { ok: got.header.ok as boolean, end: got.header.end as boolean | undefined, code: got.header.code as string | undefined, text: got.body.toString("utf8") };
}
/** The whole text, read in pages of at most `size` characters, each page asked for as read_file asks (from, from + size). */
async function paged(file: Buffer, size: number): Promise<{ text: string; ends: boolean[] }> {
  let text = "";
  const ends: boolean[] = [];
  for (let from = 0; ; ) {
    const page = await read(file, from, from + size);
    expect(page.ok).toBe(true);
    text += page.text;
    ends.push(page.end!);
    if (page.end) return { text, ends };
    expect([...page.text].length).toBe(size);
    from += size;
  }
}
const CANARY = /CANARY/;
const run = (t: string, props = "") => `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ""}<w:t xml:space="preserve">${esc(t)}</w:t></w:r>`;
const para = (...runs: string[]) => `<w:p>${runs.join("")}</w:p>`;
const cell = (...paras: string[]) => `<w:tc><w:tcPr><w:tcW w:w="100"/></w:tcPr>${paras.join("")}</w:tc>`;

describe("Word", () => {
  const honest = docx(
    para(run("第一段：你好，"), run(" world")) +
      para("<w:r><w:t>A</w:t><w:tab/><w:t>B</w:t><w:br/><w:t>C</w:t></w:r>") +
      "<w:p/>" +
      `<w:tbl><w:tblPr/><w:tr>${cell(para(run("名称")))}${cell(para(run("数量")))}</w:tr><w:tr>${cell(para(run("苹果")), para(run("红的")))}${cell(para(run("3")))}</w:tr><w:tr>${cell("<w:p/>")}${cell(para(run("空")))}</w:tr></w:tbl>` +
      para(`<w:ins w:id="1" w:author="x">${run("插入的字")}</w:ins>`, `<w:hyperlink r:id="rId9">${run("链接")}</w:hyperlink>`) +
      para('<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>', run("7"), '<w:r><w:fldChar w:fldCharType="end"/></w:r>') +
      para(run("看得见", '<w:vanish w:val="0"/>'), '<w:pPr><w:rPr><w:vanish/></w:rPr></w:pPr>') +
      "<w:sectPr/>",
  );

  it("paragraphs and table rows as lines; a cell's paragraphs joined by a space; tracked insertions and field results kept", async () => {
    expect(await read(honest)).toEqual({
      ok: true,
      end: true,
      code: undefined,
      text: "第一段：你好， world\nA\tB\nC\n\n名称\t数量\n苹果 红的\t3\n\t空\n插入的字链接\n7\n看得见\n",
    });
  });

  it("no canary: tracked deletions and moves, comments, hidden text, field codes, headers, footers, properties, embedded files, alt text, the fallback copy", async () => {
    const body =
      para(run("可见一"), `<w:del w:id="2" w:author="x"><w:r><w:delText>CANARY_DELETED</w:delText></w:r></w:del>`, `<w:moveFrom w:id="3" w:author="x">${run("CANARY_MOVED_AWAY")}</w:moveFrom>`) +
      para('<w:commentRangeStart w:id="0"/>', run("可见二"), '<w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r>') +
      para(run("CANARY_HIDDEN_TEXT", "<w:vanish/>"), run("CANARY_HIDDEN_TOO", '<w:b/><w:vanish w:val="true"/>'), run("可见三")) +
      para('<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>=CANARY_FIELD_CODE()</w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>', run("42"), '<w:r><w:fldChar w:fldCharType="end"/></w:r>') +
      para(
        '<w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:docPr id="1" name="CANARY_PICTURE_NAME" descr="CANARY_ALT_TEXT"/></wp:inline></w:drawing></w:r>',
      ) +
      para(
        `<w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><w:txbxContent>${para(run("文本框"))}</w:txbxContent></w:drawing></mc:Choice><mc:Fallback><w:pict><w:txbxContent>${para(run("CANARY_FALLBACK_COPY"))}</w:txbxContent></w:pict></mc:Fallback></mc:AlternateContent></w:r>`,
      ) +
      '<w:sectPr><w:headerReference w:type="default" r:id="rId1"/></w:sectPr>';
    const file = docx(body, [
      { name: "word/comments.xml", data: `<w:comments><w:comment w:id="0">${para(run("CANARY_COMMENT"))}</w:comment></w:comments>` },
      { name: "word/header1.xml", data: `<w:hdr>${para(run("CANARY_HEADER"))}</w:hdr>` },
      { name: "word/footer1.xml", data: `<w:ftr>${para(run("CANARY_FOOTER"))}</w:ftr>` },
      { name: "word/footnotes.xml", data: `<w:footnotes><w:footnote w:id="1">${para(run("CANARY_FOOTNOTE"))}</w:footnote></w:footnotes>` },
      { name: "docProps/core.xml", data: "<cp:coreProperties><dc:title>CANARY_TITLE</dc:title><dc:creator>CANARY_AUTHOR</dc:creator></cp:coreProperties>" },
      { name: "word/embeddings/oleObject1.bin", data: "CANARY_EMBEDDED", method: "store" },
    ]);
    const got = await read(file);
    expect(got.ok).toBe(true);
    expect(got.text).not.toMatch(CANARY);
    expect(got.text).toBe("可见一\n可见二\n可见三\n42\n\n文本框\n\n");
  });

  it("B2: no canary in a row or a cell deleted as a tracked change, a hidden row, or text hidden by a style (paragraph, character, based-on, default, table, document defaults)", async () => {
    const row = (...cells: string[]) => `<w:tr>${cells.join("")}</w:tr>`;
    const style = (type: string, id: string, inner: string, extra = "") => `<w:style w:type="${type}" w:styleId="${id}"${extra}>${inner}</w:style>`;
    const styles =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
      style("paragraph", "Normal", "<w:name w:val=\"Normal\"/>", ' w:default="1"') +
      style("paragraph", "Secret", "<w:rPr><w:vanish/></w:rPr>") +
      style("paragraph", "SecretChild", '<w:basedOn w:val="Secret"/>') +
      style("paragraph", "ShownChild", '<w:basedOn w:val="Secret"/><w:rPr><w:vanish w:val="0"/></w:rPr>') +
      style("character", "SecretChar", "<w:rPr><w:b/><w:vanish/></w:rPr>") +
      style("table", "SecretTable", "<w:rPr><w:vanish/></w:rPr>") +
      "</w:styles>";
    const pStyled = (id: string, ...runs: string[]) => `<w:p><w:pPr><w:pStyle w:val="${id}"/></w:pPr>${runs.join("")}</w:p>`;
    const body =
      `<w:tbl><w:tblPr/>` +
      row(cell(para(run("留下的行")))) +
      row('<w:trPr><w:del w:id="5" w:author="x" w:date="2026-12-01T00:00:00Z"/></w:trPr>', cell(para(run("CANARY_DELETED_ROW"))), cell(para(run("CANARY_DELETED_ROW_TOO")))) +
      row("<w:trPr><w:hidden/></w:trPr>", cell(para(run("CANARY_HIDDEN_ROW")))) +
      row(cell(para(run("左"))), `<w:tc><w:tcPr><w:cellDel w:id="6" w:author="x"/></w:tcPr>${para(run("CANARY_DELETED_CELL"))}</w:tc>`) +
      "</w:tbl>" +
      pStyled("Secret", run("CANARY_PARAGRAPH_STYLE")) +
      pStyled("SecretChild", run("CANARY_BASED_ON")) +
      pStyled("Secret", run("直接显示", '<w:vanish w:val="0"/>')) +
      pStyled("ShownChild", run("子样式显示")) +
      para(run("CANARY_CHARACTER_STYLE", '<w:rStyle w:val="SecretChar"/>'), run("可见")) +
      `<w:tbl><w:tblPr><w:tblStyle w:val="SecretTable"/></w:tblPr>${row(cell(para(run("CANARY_TABLE_STYLE"))))}</w:tbl>`;
    const rels =
      '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>';
    const got = await read(docx(body, [{ name: "word/_rels/document.xml.rels", data: rels }, { name: "word/styles.xml", data: styles }]));
    expect(got.ok).toBe(true);
    expect(got.text).not.toMatch(CANARY);
    expect(got.text).toBe("留下的行\n左\t\n\n\n直接显示\n子样式显示\n可见\n\n");

    // The default paragraph style, and the document's defaults, hide what has no style of its own.
    const hiddenBy = (inner: string) =>
      `<?xml version="1.0" encoding="UTF-8"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${inner}</w:styles>`;
    for (const s of [style("paragraph", "Normal", "<w:rPr><w:vanish/></w:rPr>", ' w:default="1"'), "<w:docDefaults><w:rPrDefault><w:rPr><w:vanish/></w:rPr></w:rPrDefault></w:docDefaults>"]) {
      const quiet = await read(docx(para(run("CANARY_DEFAULT")), [{ name: "word/styles.xml", data: hiddenBy(s) }]));
      expect([quiet.ok, quiet.text]).toEqual([true, "\n"]);
    }
  });
});

describe("Excel", () => {
  it("a quoted empty fourth section hides shared, inline and stored text just like an empty fourth section", async () => {
    const file = xlsx({
      shared: ["CANARY"],
      xfs: [0, 164],
      formats: { 164: '0;-0;0;""' },
      sheets: [
        {
          name: "1",
          xml:
            '<sheetData><row><c t="s" s="1"><v>0</v></c><c t="inlineStr" s="1"><is><t>CANARY</t></is></c>' +
            '<c t="str" s="1"><v>CANARY</v></c></row><row><c><v>5</v></c></row></sheetData>',
        },
      ],
    });
    const got = await read(file);
    expect(got.ok).toBe(true);
    expect(got.text.includes("CANARY")).toBe(false);
    expect(got.text.includes("2\t5\n")).toBe(true);
  });

  it("a numeric condition can hide a value on either side of a visible one", async () => {
    const file = xlsx({
      xfs: [0, 164, 165],
      formats: { 164: '[Red][>=17]"";0', 165: '[<0]0;[=0]"";0' },
      sheets: [
        {
          name: "1",
          xml:
            '<sheetData><row><c s="1"><v>17</v></c><c s="1"><v>16</v></c><c s="2"><v>0</v></c>' +
            '<c s="2"><v>-9</v></c><c s="2"><v>9</v></c></row></sheetData>',
        },
      ],
    });
    const got = await read(file);
    expect(got.ok).toBe(true);
    expect(got.text.includes("1\t\t16\t\t-9\t9\n")).toBe(true);
  });

  it("a cell inherits a blank column or formatted row unless the cell has its own style, even style zero", async () => {
    const file = xlsx({
      xfs: [0, 164],
      formats: { 164: ";;;" },
      sheets: [
        {
          name: "1",
          xml:
            '<cols><col min="1" max="2" style="1"/></cols><sheetData>' +
            '<row><c><v>17</v></c><c s="0"><v>4</v></c><c><v>6</v></c></row>' +
            '<row s="1" customFormat="1"><c s="0"><v>8</v></c><c r="C2"><v>17</v></c></row>' +
            '<row s="1" customFormat="0"><c r="C3"><v>3</v></c></row></sheetData>',
        },
      ],
    });
    const got = await read(file);
    expect(got.ok).toBe(true);
    expect(got.text.includes("1\t\t4\t6\n2\t8\n3\t\t\t3\n")).toBe(true);
  });

  const shared = ["名称", "数量", "日期", "备注", "苹果", "多行\n文本\t带\\"];
  const honest = xlsx({
    shared,
    // 0: General; 1: a date (14); 2: date and time (22); 3: a custom date; 4: a time (21).
    xfs: [0, 14, 22, 164, 21],
    formats: { 164: 'yyyy"年"m"月"d"日"' },
    sheets: [
      {
        name: "销售",
        xml:
          "<sheetData>" +
          '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c></row>' +
          '<row r="2"><c r="A2" t="s"><v>4</v></c><c r="B2"><v>3</v></c><c r="C2" s="1"><v>46000</v></c><c r="D2" t="s"><v>5</v></c></row>' +
          '<row r="4"><c r="A4" t="inlineStr"><is><t>内联</t></is></c><c r="C4" t="b"><v>1</v></c><c r="D4" t="e"><v>#DIV/0!</v></c></row>' +
          '<row r="5"><c r="B5"><f>SUM(B2:B4)</f><v>3</v></c><c r="C5" s="2"><v>46000.5</v></c><c r="D5" s="3"><v>45657</v></c><c r="E5" s="4"><v>0.75</v></c></row>' +
          '<row r="6"><c r="A6"/></row>' +
          '<row r="7"><c r="B7" t="str"><f>A1&amp;"!"</f><v>名称!</v></c><c r="C7"><v>0.1</v></c></row>' +
          "</sheetData>",
      },
      { name: "空表", xml: "<sheetData/>" },
    ],
  });

  it("## and the name per visible sheet; one line per non-empty row: its number, then the cells by tabs (escaped), numbers as shown, dates in ISO form", async () => {
    expect(await read(honest)).toEqual({
      ok: true,
      end: true,
      code: undefined,
      text:
        "## 销售\n" +
        "1\t名称\t数量\t日期\t备注\n" +
        "2\t苹果\t3\t2025-12-09\t多行\\n文本\\t带\\\\\n" +
        "4\t内联\t\tTRUE\t#DIV/0!\n" +
        "5\t\t3\t2025-12-09T12:00:00\t2024-12-31\t18:00:00\n" +
        "7\t\t名称!\t0.1\n" +
        "## 空表\n",
    });
  });

  it("a price list as Excel saves one — 17 digits in the file, a format on every cell — says what the sheet shows", async () => {
    const file = xlsx({
      shared: ["品名", "单价", "折扣", "数量", "金额", "报价日", "耳机", "数据线", "合计", "未税"],
      // 0 General; 1 text (49); 2 0.00 (2); 3 a percent (9); 4 #,##0 (3); 5 the ¥ accounting format; 6 a day (14); 7 0.0%.
      xfs: [0, 49, 2, 9, 3, 44, 14, 165],
      formats: { 44: '_ "¥"* #,##0.00_ ;_ "¥"* \\-#,##0.00_ ;_ "¥"* "-"??_ ;_ @_ ', 165: "0.0%" },
      sheets: [
        {
          name: "报价",
          xml:
            '<cols><col min="2" max="2" width="11" style="2" customWidth="1"/></cols><sheetData>' +
            '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c><c r="E1" t="s"><v>4</v></c><c r="F1" t="s"><v>5</v></c></row>' +
            '<row r="2"><c r="A2" s="1" t="s"><v>6</v></c><c r="B2" s="2"><v>19.989999999999998</v></c><c r="C2" s="3"><v>0.14999999999999999</v></c><c r="D2" s="4"><v>1200</v></c><c r="E2" s="5"><f>B2*(1-C2)*D2</f><v>20389.799999999999</v></c><c r="F2" s="6"><v>46379</v></c></row>' +
            '<row r="3"><c r="A3" s="1" t="s"><v>7</v></c><c r="B3"><v>4.0999999999999996</v></c><c r="C3" s="7"><v>6.5000000000000002E-2</v></c><c r="D3"><v>30</v></c><c r="E3" s="5"><v>0</v></c><c r="F3" s="6"><v>46380</v></c></row>' +
            '<row r="4"><c r="A4" t="s"><v>8</v></c><c r="B4" s="0"><v>1.1000000000000001</v></c><c r="E4" s="5"><f>SUM(E2:E3)</f><v>-20389.799999999999</v></c><c r="F4" t="s"><v>9</v></c></row>' +
            "</sheetData>",
        },
      ],
    });
    expect((await read(file)).text).toBe(
      "## 报价\n" +
        "1\t品名\t单价\t折扣\t数量\t金额\t报价日\n" +
        "2\t耳机\t19.99\t15%\t1,200\t¥20,389.80\t2026-12-23\n" +
        // (B3 has no style of its own: its column's.)
        "3\t数据线\t4.10\t6.5%\t30\t¥-\t2026-12-24\n" +
        "4\t合计\t1.1\t\t\t¥-20,389.80\t未税\n",
    );
  });

  it("the 1904 date system", async () => {
    const file = xlsx({ xfs: [0, 14], date1904: true, sheets: [{ name: "S", xml: '<sheetData><row r="1"><c r="A1" s="1"><v>44000</v></c></row></sheetData>' }] });
    expect((await read(file)).text).toBe("## S\n1\t2024-06-19\n");
  });

  it("no canary: hidden and very hidden sheets (not even their names), hidden rows and columns, formulas, values the format shows blank, phonetic guides, comments, names, properties", async () => {
    const file = xlsx({
      shared: ["可见", "CANARY_BLANK_TEXT", "漢字"],
      sharedXml: undefined,
      xfs: [0, 164, 165],
      formats: { 164: ";;;", 165: '0;-0;;"x"' },
      sheets: [
        { name: "CANARY_HIDDEN_SHEET_NAME", state: "hidden", xml: '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>CANARY_HIDDEN_SHEET</t></is></c></row></sheetData>' },
        {
          name: "表一",
          xml:
            '<cols><col min="3" max="4" width="0" hidden="1"/></cols><sheetData>' +
            '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>CANARY_HIDDEN_COLUMN</t></is></c><c r="E1" t="inlineStr"><is><t>E 列</t></is></c></row>' +
            '<row r="2" hidden="1"><c r="A2" t="inlineStr"><is><t>CANARY_HIDDEN_ROW</t></is></c></row>' +
            '<row r="3"><c r="A3"><f>CANARY_FORMULA(1)</f><v>2</v></c><c r="B3" t="s" s="1"><v>1</v></c><c r="E3" s="1"><v>987654321</v></c></row>' +
            '<row r="4"><c r="A4" s="2"><v>0</v></c><c r="B4" s="2"><v>5</v></c><c r="E4" t="inlineStr"><is><t>漢字</t><rPh sb="0" eb="2"><t>CANARY_PHONETIC</t></rPh></is></c></row>' +
            "</sheetData>",
        },
        { name: "CANARY_VERY_HIDDEN_NAME", state: "veryHidden", xml: '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>CANARY_VERY_HIDDEN</t></is></c></row></sheetData>' },
      ],
      extra: [
        { name: "xl/comments1.xml", data: '<comments><commentList><comment ref="A1"><text><t>CANARY_COMMENT</t></text></comment></commentList></comments>' },
        { name: "docProps/core.xml", data: "<cp:coreProperties><dc:title>CANARY_TITLE</dc:title></cp:coreProperties>" },
      ],
    });
    const got = await read(file);
    expect(got.ok).toBe(true);
    expect(got.text).not.toMatch(CANARY);
    expect(got.text).not.toContain("987654321");
    expect(got.text).toBe("## 表一\n1\t可见\t\tE 列\n3\t2\n4\t\t5\t漢字\n");
  });

  it("for our own code (`raw`): the number the file holds beside what a cell shows, a formula without its value, merges with the columns that are seen, how much is hidden; a person's text cannot be any of them, and nobody else is given it", async () => {
    const file = xlsx({
      shared: ["项目", "\\=5", "a\\?"],
      xfs: [0, 164, 14],
      formats: { 164: '0.0,"千"' },
      sheets: [
        {
          name: "账",
          xml:
            '<cols><col min="2" max="2" width="0" hidden="1"/></cols><sheetData>' +
            '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>7</v></c><c r="C1" t="s"><v>1</v></c><c r="D1" t="s"><v>2</v></c></row>' +
            '<row r="2"><c r="A2"><v>12</v></c><c r="C2" s="1"><v>12345</v></c><c r="D2"><v>0.30000000000000004</v></c><c r="E2" s="2"><v>46266</v></c></row>' +
            '<row r="3" hidden="1"><c r="A3"><v>1</v></c></row><row r="4" hidden="1"/>' +
            '<row r="5"><c r="A5"><f>SUM(A2:A3)</f></c><c r="C5"><f>A2</f><v>12</v></c></row>' +
            '</sheetData><mergeCells count="3"><mergeCell ref="C2:C5"/><mergeCell ref="A1:C1"/><mergeCell ref="B2:B5"/></mergeCells>',
        },
      ],
    });
    expect((await read(file, 0, 1_000_000, true)).text).toBe("## 账\n1\t项目\t\\\\=5\ta\\\\?\n2\t12\t12.3千\\=12345\t0.3\\=0.30000000000000004\t2026-09-01\\=46266\n5\t\\+\\?\t12\n\\m\t2\t2\t5\t2\n\\m\t1\t1\t1\t2\n\\h\t1\t1\n");
    expect((await read(file)).text).toBe("## 账\n1\t项目\t\\\\=5\ta\\\\?\n2\t12\t12.3千\t0.3\t2026-09-01\n5\t\t12\n");
    expect(await read(docx(para(run("一"))), 0, 1_000_000, true)).toMatchObject({ ok: false, code: "not_document" });
  });

  it("for our own code: a formula that adds up, or averages, other rows of its own column is said; one of other cells, or of another sheet, is not", async () => {
    const f = (ref: string, formula: string, more = "") => `<c r="${ref}"><f${more}>${formula}</f><v>1</v></c>`;
    const file = xlsx({
      sheets: [
        {
          name: "账",
          xml:
            `<sheetData><row r="1">${f("A1", "SUM(A2:A9)")}${f("B1", "SUM($B$2:$B$4,B6:B8)")}${f("C1", "average(C2:C9)")}${f("D1", "SUBTOTAL(109,表1[支出])")}${f("E1", "SUBTOTAL(101,E2:E9)")}</row>` +
            `<row r="2">${f("A2", "SUM(B2:D2)")}${f("B2", "SUM(C3:C9)")}${f("C2", "SUM(C$2:C2)")}${f("D2", "SUM('1月'!D3:D9)")}${f("E2", "SUM(E3:E9)/2")}</row>` +
            `<row r="9">${f("A9", "SUM(A3:A8)", ' t="shared" ref="A9:B9" si="0"')}<c r="B9"><f t="shared" si="0"/><v>1</v></c><c r="C9"><f t="shared" si="4"/><v>1</v></c></row></sheetData>`,
        },
      ],
    });
    expect((await read(file, 0, 1_000_000, true)).text).toBe("## 账\n1\t1\\+\t1\\+\t1\\~\t1\\+\t1\\~\n2\t1\t1\t1\t1\t1\n9\t1\\+\t1\\+\t1\n");
    expect((await read(file)).text).toBe("## 账\n1\t1\t1\t1\t1\t1\n2\t1\t1\t1\t1\t1\n9\t1\t1\t1\n");
  });

  it("for our own code: an empty saved value is a missing one for a number, an empty text for a formula that gives a text", async () => {
    const file = xlsx({
      sheets: [{ name: "账", xml: '<sheetData><row r="1"><c r="A1"><f>B1*2</f><v></v></c><c r="B1" t="str"><f>IF(C1="","",C1)</f><v></v></c><c r="C1"><f>SUM(C2:C2)</f><v>5</v></c></row><row r="2"><c r="C2"><v>5</v></c></row></sheetData>' }],
    });
    expect((await read(file, 0, 1_000_000, true)).text).toBe("## 账\n1\t\\?\t\\=\t5\\+\n2\t\t\t5\n");
    expect((await read(file)).text).toBe("## 账\n1\t\t\t5\n2\t\t\t5\n");
  });

  it("the shared strings' phonetic guides are not read either", async () => {
    const file = xlsx({
      sharedXml: '<sst><si><t>東京</t><rPh sb="0" eb="2"><t>CANARY_PHONETIC</t></rPh></si><si><r><t>富</t></r><r><rPr/><t>士</t></r></si></sst>',
      sheets: [{ name: "S", xml: '<sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row></sheetData>' }],
    });
    expect((await read(file)).text).toBe("## S\n1\t東京\t富士\n");
  });
});

describe("PowerPoint", () => {
  it("a relationship calling the notes a slide does not make them a slide", async () => {
    const file = zip([
      { name: "[Content_Types].xml", data: "<Types/>" },
      { name: "ppt/presentation.xml", data: '<p:presentation><p:sldIdLst><p:sldId r:id="r1"/></p:sldIdLst></p:presentation>' },
      { name: "ppt/_rels/presentation.xml.rels", data: '<Relationships><Relationship Id="r1" Type="slide" Target="notesSlides/notesSlide1.xml"/></Relationships>' },
      { name: "ppt/notesSlides/notesSlide1.xml", data: `<p:notes><p:cSld><p:spTree>${shape(["CANARY"])}</p:spTree></p:cSld></p:notes>` },
    ]);
    const got = await read(file);
    expect(got.ok).toBe(false);
    expect(got.code).toBe("damaged");
    expect(got.text).toBe("");
  });

  it("each set of alternate shapes gives one reading, even with a choice inside the first choice", async () => {
    const either = (first: string) =>
      `<mc:AlternateContent><mc:Choice Requires="a">${first}</mc:Choice><mc:Choice Requires="b">${shape(["CANARY"])}</mc:Choice><mc:Fallback>${shape(["CANARY"])}</mc:Fallback></mc:AlternateContent>`;
    const one = shape(["1"]);
    const two = shape(["2"]);
    const expected = await read(pptx([one + two]));
    const got = await read(pptx([either(either(one)) + either(two)]));
    expect(got.ok).toBe(true);
    expect(got.text === expected.text).toBe(true);
  });

  it("of a set of alternatives, the first choice whose namespaces are all read is read; with none such, the fallback", async () => {
    // Declared on the set as a writer may: `cx1` is an extension the reader does not read, `p` is PresentationML itself.
    const NS = 'xmlns:cx1="http://schemas.microsoft.com/office/drawing/2015/9/8/chartex" xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main"';
    const set = (choices: Array<[requires: string, text: string]>, fallback: string) =>
      `<mc:AlternateContent ${NS}>${choices.map(([r, t]) => `<mc:Choice Requires="${r}">${shape([t])}</mc:Choice>`).join("")}<mc:Fallback>${shape([fallback])}</mc:Fallback></mc:AlternateContent>`;
    const got = await read(
      pptx([
        // An unread extension first: the next choice, all of whose namespaces are read.
        set([["cx1", "CANARY_UNREAD_CHOICE"], ["p14 p", "第二个选择"], ["p", "CANARY_LATER_CHOICE"]], "CANARY_FALLBACK_COPY"),
        // A choice needing one unread namespace beside a read one is not read: the fallback is.
        set([["p14 cx1", "CANARY_HALF_READ"], ["undeclared", "CANARY_UNDECLARED"]], "替代内容"),
      ]),
    );
    expect(got.ok).toBe(true);
    expect(got.text).not.toMatch(CANARY);
    expect(got.text).toBe("## 第 1 页\n第二个选择\n## 第 2 页\n替代内容\n");
  });

  const table =
    '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="Table"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm/><a:graphic><a:graphicData uri="t"><a:tbl><a:tblGrid/>' +
    '<a:tr h="1"><a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>甲</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>乙</a:t></a:r></a:p><a:p><a:r><a:t>丙</a:t></a:r></a:p></a:txBody></a:tc></a:tr>' +
    "</a:tbl></a:graphicData></a:graphic></p:graphicFrame>";
  const honest = pptx([
    shape(["标题一"]) + shape(["要点 A", "要点 B"], false, 3),
    table,
    '<p:sp><p:nvSpPr><p:cNvPr id="5" name="t"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:txBody><a:p><a:r><a:t>第一行</a:t></a:r><a:br/><a:r><a:t>第二行</a:t></a:r><a:fld id="x" type="slidenum"><a:t>3</a:t></a:fld></a:p></p:txBody></p:sp>',
  ]);

  it("## 第 N 页 per shown slide in deck order, then its text: paragraphs as lines, a table's rows as lines", async () => {
    expect(await read(honest)).toEqual({
      ok: true,
      end: true,
      code: undefined,
      text: "## 第 1 页\n标题一\n要点 A\n要点 B\n## 第 2 页\n甲\t乙 丙\n## 第 3 页\n第一行\n第二行3\n",
    });
  });

  it("no canary: hidden slides (shown slides are numbered without them), hidden shapes, notes, comments, masters, layouts, the fallback copy, properties", async () => {
    const file = pptx(
      [
        shape(["第一张"]) + shape(["CANARY_HIDDEN_SHAPE"], true, 3),
        { shapes: shape(["CANARY_HIDDEN_SLIDE"]), hidden: true },
        `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="7" name="g" hidden="1"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${shape(["CANARY_HIDDEN_GROUP"], false, 8)}</p:grpSp>` +
          `<mc:AlternateContent><mc:Choice Requires="p14">${shape(["第三张"], false, 9)}</mc:Choice><mc:Fallback>${shape(["CANARY_FALLBACK_COPY"], false, 10)}</mc:Fallback></mc:AlternateContent>`,
      ],
      [
        { name: "ppt/notesSlides/notesSlide1.xml", data: `<p:notes><p:cSld><p:spTree>${shape(["CANARY_SPEAKER_NOTES"])}</p:spTree></p:cSld></p:notes>` },
        { name: "ppt/comments/modernComment_1.xml", data: "<p188:cmLst><p188:cm><p188:txBody><a:p><a:r><a:t>CANARY_COMMENT</a:t></a:r></a:p></p188:txBody></p188:cm></p188:cmLst>" },
        { name: "ppt/slideMasters/slideMaster1.xml", data: `<p:sldMaster><p:cSld><p:spTree>${shape(["CANARY_MASTER"])}</p:spTree></p:cSld></p:sldMaster>` },
        { name: "ppt/slideLayouts/slideLayout1.xml", data: `<p:sldLayout><p:cSld><p:spTree>${shape(["CANARY_LAYOUT"])}</p:spTree></p:cSld></p:sldLayout>` },
        { name: "docProps/core.xml", data: "<cp:coreProperties><dc:title>CANARY_TITLE</dc:title></cp:coreProperties>" },
      ],
    );
    const got = await read(file);
    expect(got.ok).toBe(true);
    expect(got.text).not.toMatch(CANARY);
    expect(got.text).toBe("## 第 1 页\n第一张\n## 第 2 页\n第三张\n");
  });
});

describe("pages", () => {
  it("pages read one after another join into the whole text, in each format; only the last says the text ended", async () => {
    // One child per page: kept to a few dozen pages in all.
    const long = Array.from({ length: 12 }, (_, k) => `第 ${k} 段 😀 mixed\u202E text ${"字".repeat(k % 7)}`);
    const files = [
      docx(long.map((t) => para(run(t))).join("")),
      xlsx({ sheets: [{ name: "长", xml: `<sheetData>${long.map((t, k) => `<row r="${k + 1}"><c r="A${k + 1}" t="inlineStr"><is><t>${esc(t)}</t></is></c></row>`).join("")}</sheetData>` }] }),
      pptx(long.slice(0, 6).map((t) => shape([t, t]))),
    ];
    for (const file of files) {
      const whole = await read(file);
      expect(whole.end).toBe(true);
      expect(whole.text).not.toContain("\u202E");
      for (const size of [37, 101]) {
        const { text, ends } = await paged(file, size);
        expect(text).toBe(whole.text);
        expect(ends.slice(0, -1).every((e) => e === false)).toBe(true);
        expect(ends.at(-1)).toBe(true);
      }
    }
  }, 120_000);

  it("a page asked past the text's end is empty and ended; a page that stops exactly at the end is ended", async () => {
    const file = docx(para(run("一二三")));
    expect(await read(file, 10, 20)).toEqual({ ok: true, end: true, code: undefined, text: "" });
    expect(await read(file, 0, 4)).toEqual({ ok: true, end: true, code: undefined, text: "一二三\n" });
    expect(await read(file, 0, 3)).toEqual({ ok: true, end: false, code: undefined, text: "一二三" });
  });

  it("not one of the three, or more than one: not a readable document", async () => {
    expect(await read(zip([{ name: "mimetype", data: "application/epub+zip" }]))).toMatchObject({ ok: false, code: "not_document" });
    const both = zip([
      { name: "word/document.xml", data: "<w:document/>" },
      { name: "xl/workbook.xml", data: "<workbook/>" },
    ]);
    expect(await read(both)).toMatchObject({ ok: false, code: "not_document" });
  });
});

describe("the start-up check's known-good job", () => {
  it("the real child reads it; READING_UNBOUNDED turns reading on (tests only)", async () => {
    expect((await read(knownGoodDocx())).text).toBe(KNOWN_GOOD_TEXT);
    const lines: unknown[] = [];
    const log = { info: (...a: unknown[]) => lines.push(a), warn: (...a: unknown[]) => lines.push(a) } as never;
    expect(await startReading({ env: { READING_UNBOUNDED: "1" }, log })).toBe(true);
    expect(readingLauncher()).toEqual({ limited: false, script: childScript() });
  });
});
