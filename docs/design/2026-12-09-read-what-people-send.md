# Files, step 1: an Agent reads what people actually send (2026-12-09)

Design only; no code changes here. Research: `docs/research/2026-12-09-model-file-support.md` (cited as R §…). Code read at `77339fa8`; paths are under `app/service/src/` unless they start with `app/` or `docs/`. "Unverified" means I could not check it in this worktree (no network, no installs, and running `node` was not permitted).

## 0. The idea in five sentences

1. Today three places turn a file into something a model reads, and all three do the same thing: `readPrefix` of the blob, then `fileText` (UTF-8 only) — the context's `show()` (`agents/context.ts:1400-1445`), the `read_file` tool (`agents/tools/file.ts:100-109`) and the external Agents' `read_attachment` (`mcp/server.ts:335-355`).
2. Step 1 adds one thing beside the blob, a **reading**: either the file's text as a UTF-8 blob (Word, Excel, PowerPoint, PDF, text in another encoding) or a small picture for the model (big photo, GIF).
3. The three places ask one new function for the reading **only at the points where they refuse today** (`image_size`, `image_format`, `no_pdf`, `pdf_size`, `not_text`, `CANNOT_READ`) and then go on with the code they already have — a text reading is UTF-8, so `readPrefix` + `fileText`, the per-file and per-call limits, the mark removal, paging and crediting all work unchanged.
4. A file that reads today is read exactly as today: same bytes to the model, same database statements.
5. External Agents get parity for free in the envelope, because the external view renders the plan's own parts (`agents/external/view.ts:249` maps a text content to kind `text`); only `read_attachment`'s own branch (`mcp/server.ts:335-355`) must call the same function.

## 1. Where and when: lazily, at the first read, then kept

**Decided: extract when an Agent first needs the file; store the result once beside the blob; reuse it for every later turn, every `read_file` page and every Agent.**

| Question | At upload | At first read (chosen) |
|---|---|---|
| Cost when nobody ever asks | Every Word/PDF/photo sent between people is parsed for nothing | Nothing |
| The upload path | The handler (`attachments/routes.ts:305-347`) would wait on a parser, or need a job queue the service does not have | Untouched |
| 1 GiB uploads (`config.ts:1367`) | The upload must decide what to do with a 1 GiB file | Same bound either way (§3), checked on the stored size before a byte is read, as `show()` checks sizes today (`agents/context.ts:1414`, `:1422`) |
| First reply | No wait | Waits for the parse once, at most 15 s (§3) |
| Failure | Must not fail the upload, so needs a "failed" record anyway | The same record |
| A better parser later | Every stored file re-done | Only files asked for again (a version number on the record) |

The first-reply wait is the one real cost, and it is bounded and paid once per file. `show()` already runs with no transaction open and is built for slow reads (`agents/context.ts:1356-1367`).

**The record.** A new table `attachment_readings` (next free migration; the newest is `migrations/120_picture_whisper.sql`):
`attachment_id` (primary key, references `attachments` with `on delete cascade`), `version` (the extractor's number), `state` (`ready` | `failed`), `kind` (`text` | `image`), `key`, `size`, `mime`, `chars`, `pages` (PDF only), `reason` (a failure's code, §3), `created_at`.
A table of its own, not columns as the picture's original has (`attachments/store.ts:67`, migration 094): `findDownloadable`'s statement (`store.ts:91-99`) and every attachment statement stay as they are, so replies that touch no such file make the statements they make today (§4, pins).

**Deletion with the file.** One path deletes an attachment row: `retire` (`store.ts:214-254`), which holds the blob keys, deletes the row, then deletes the files. It gains the reading's key beside `original_key` (`store.ts:241-242`); the row goes by the cascade. `sweepPendingBlobs`' "still referenced" test (`attachments/pending.ts:90-95`) gains `attachment_readings.key`. The reading's blob is written the way `withoutMetadata` writes one: hold the key, put, release in the transaction that inserts the row (`attachments/strip.ts:571-578`). The Down migration holds every reading's key first, as 094's does (`migrate.ts:91`).

**Two runs at once.** In-process: one promise per attachment id. Across processes: `insert … on conflict (attachment_id) do nothing`; the loser discards its blob. A `failed` row is kept, so a file that cannot be parsed is not parsed again every turn; a newer `version` retries it.

**What is stored.** Text: at most `FILE_READ_MAX_CHARS` = 1,000,000 characters (`agents/tools/file.ts:23`), the most `read_file` can ever reach, so at most 4 MB (`UTF8_MAX_BYTES_PER_CHAR`, `agents/runtime/context.ts:41`). Extraction stops there and the existing cut mark and `FROM_TOO_FAR` sentence (`file.ts:32`) say the rest. Not counted in the uploader's quota (they did not upload it; it is bounded per file).

**Out of scope:** pictures inside documents. A Word picture, a slide's image, a chart, a scanned page are not read. The text says so where one stood (`[图片]`), so the Agent does not pretend.

## 2. Per type

Each row starts where today's code refuses. "Bound" is the stored size above which nothing is parsed.

| What is sent | Today | Step 1 | Bound |
|---|---|---|---|
| **.docx** | `not_text` (`context.ts:1438`) | Text: paragraphs as lines; headings as `#` by outline level; list items `- `; tables one row per line, cells joined by ` \| `; footnotes at the end; tracked deletions left out, insertions kept; headers, footers and comments left out; `[图片]` where a picture stood | 20 MiB |
| **.xlsx** | `not_text` | Text, see "Spreadsheets" below | 20 MiB |
| **.pptx** | `not_text` | Per slide in the deck's order (`presentation.xml`, not file names): `## 第 N 页`, the shapes' text in document order, tables as in Word, then `备注：` and the speaker notes | 20 MiB |
| **.doc / .xls / .ppt** (old binary) | `not_text` | **Not read.** R §C2 found no maintained permissively-licensed parser (`word-extractor` last released 2021; the npm `xlsx` is from 2022). One line tells the person to save as the new format (§6) | — |
| **PDF, model cannot take PDFs** | `no_pdf` (`context.ts:1421`) | Its text, per page: `## 第 N 页` then the page's text | 20 MiB |
| **PDF, model takes PDFs** | Native if ≤ 10 MiB and the budget holds 300 tokens per KB (`context.ts:1422-1424`) | Native as today, **metered by pages** (§4). Where native is refused — over 10 MiB (`pdf_size`), over the budget, over the call's bytes — its text instead of its name | 20 MiB for text |
| **PDF with no text layer** (a scan) | as above | Native on a PDF model still works. As text: nothing to give; reason `scanned_pdf` (§6). OCR is step 2 | — |
| **csv / txt / md / json / code in UTF-8** | Works | Unchanged, not even looked up | none (prefix read) |
| **Same in GBK / Big5 / Shift_JIS / UTF-16** | `not_text` | Detected, converted to UTF-8, stored as a text reading; see "Encodings" | none: only the first 4 MB is read (1,000,000 characters × 4 bytes, the arithmetic of `file.ts:105-106`) |
| **PNG / JPEG / WebP within the pixel rule** | Sent as stored | Unchanged, byte for byte | — |
| **PNG / JPEG / WebP over the pixel rule, or over 5 MB** | Over 5 MB: `image_size` (`context.ts:1414`). Under: sent whole and under-counted (§4) | A WebP copy shrunk to the pixel rule (§4), made by `reencodeImage` (`attachments/reencode.ts:54`): upright, no metadata, alpha kept | 20 MiB and 40 MP (`REENCODE_MAX_INPUT_PIXELS`, `reencode.ts:22`) |
| **GIF** | `image_format` (`context.ts:1412`; `MODEL_IMAGE_MIMES` has no GIF, `runtime/context.ts:19`) | **First frame only**, as a WebP copy — `reencodeImage` already decodes GIF and reads one frame (`reencode.ts:28`, `:52`). Not all frames: one GIF could cost many pictures, and both vendors take one frame or none (R §A2, §A4) | as a photo |
| **HEIC / HEIF** | `not_text` (not an inline type, `attachments/sniff.ts:3`) | **Not read on the server.** The installed sharp binary (`app/service/node_modules/@img/sharp-win32-x64/versions.json`) bundles `heif` 1.23.7 with `aom` only — the AV1 codec, so AVIF, and no HEVC decoder, which HEIC needs. R §C2 agrees and found the only decoder to be LGPL. Reason `image_format`, with what to do (§6). Runtime confirmation is experiment E3 | — |
| **TIFF, AVIF, SVG** | name only | Unchanged. `reencode.ts:6-7` refuses them on purpose (fewer decoders face strangers' bytes); nobody asked for them | — |

**What decides the type:** the bytes, as everywhere else (`sniff.ts:11-13`). Word/Excel/PowerPoint are told apart by what the zip holds (`word/document.xml`, `xl/workbook.xml`, `ppt/presentation.xml`), not by the stored `mime` and never by the name: the upload sniffs only the first bytes (`routes.ts:107-110`, `:129`), and a docx written by another program may be stored as plain `application/zip` (unverified which programs; E2). A zip that is none of the three is not opened further.

**Spreadsheets.** One text for the workbook:

```
（从 Excel 表格里读出的文字。共 3 张工作表：销售 1200 行 × 6 列；成本 40 行 × 4 列；说明（隐藏）3 行 × 1 列。图表和图片没有读。）
## 工作表「销售」
	A	B	C
1	月份	数量	金额
2	2026-01	310	15500 {=B2*50}
```

- One line per row that has anything in it, starting with its row number; cells separated by a tab, in column order; trailing empty cells dropped; a line break inside a cell becomes a space. Row and column are the sheet's own, so the Agent can say "第 37 行 C 列".
- A cell shows the value Excel last saved. A cell with a formula shows the value, then the formula in braces. Nothing is calculated (step 3).
- Dates are written as dates (`2026-01-31`), by the cell's number format; a number stays the number as stored.
- A merged area's value appears once, in its top-left cell. Hidden sheets are included and marked.
- **Size bound: none of its own.** Rows are written sheet after sheet until the text reaches the 1,000,000 characters `read_file` can reach; the Agent pages through it by the tool's page (`TOOLS.resultMaxWeight`, `file.ts:104-105`; default 3000, `config.ts:523`). OpenAI's "first 1,000 rows per sheet" (R §C2) is not copied. The first line lists every sheet with its size, so a workbook cut short is known to be cut, and where.

**Encodings.** Only when the bytes fail `fileText` (not valid UTF-8, or NULs — `runtime/context.ts:385-403`):

1. A byte-order mark decides: UTF-16 LE or BE.
2. Else `chardet` scores the prefix. A candidate is accepted only if it is one of GB18030 (which covers GBK), Big5, Shift_JIS, UTF-16 LE/BE; the whole prefix decodes strictly (no invalid sequence); and the result passes `fileText`'s own tests (no NUL, at most 1 % control characters).
3. **Not confident** — no accepted candidate, or two accepted candidates too close to tell apart: the file is **not** guessed. Reason `encoding`, and the person is told to save as UTF-8 (§6). Garbled text that the Agent then answers from is worse than a clear refusal. The closeness margin is set in E4 as the smallest that gives no wrong decoding on the corpus; no number is invented here.
4. Decoding uses Node's own `TextDecoder` with `fatal: true` (Node ≥ 24, `app/service/package.json:7`; official builds carry full ICU — unverified here, E4). If it lacks one of the four, `iconv-lite` is added for that job.

## 3. Safety

These parsers read bytes from strangers. The bounds are existing numbers.

| Threat | Bound | From |
|---|---|---|
| A file too big to hold | Office, PDF and pictures: stored size ≤ 20 MiB, else not opened | `CALL_ATTACHMENT_MAX_BYTES` (`runtime/context.ts:39`): what a call may hold of attachments today |
| Zip bomb | The archive is read as a stream; only the entries a format needs are inflated (by name); inflated bytes are counted as they come and the parse stops at 100 MiB; entries are counted and the parse stops at 65,536; a nested archive is never opened | 100 MiB = the "about five copies" of 20 MiB one reply already budgets (`runtime/context.ts:35-37`); 65,536 = `JPEG_MARKERS_MAX` (`strip.ts:261`), the same reasoning |
| XML entity expansion | Our reader does not implement entities beyond the five predefined and numeric references; a `<!DOCTYPE` anywhere fails the file. Office never writes one | by construction |
| Huge sheets, deep nesting | The XML is read as a stream of tokens, never as a tree; output stops at 1,000,000 characters; element depth over 256 fails the file | `FILE_READ_MAX_CHARS`; depth is the one new number (Office files are a few tens deep) |
| Time | 15 s per file, then the worker is terminated | `BLOB_READ_TIMEOUT_MS` (`agents/context.ts:78`): how long a reply already waits for one file |
| Memory | One parse at a time in the whole process, in a worker thread with a heap limit. The heap limit does not count buffers (unverified, E5), which is why inflated bytes are counted by us | — |
| Too many pixels | 40 MP, read from the header before decoding | `reencode.ts:22`, `:72` |
| PDF scripts | pdf.js with script evaluation off, no fonts or images fetched, no network (R §C4 note) | — |

**Off the request path.** No HTTP handler parses anything; upload is untouched. Parsing runs in a `node:worker_threads` worker (the service has none today) started from a run's context build or tool call. The worker gets the bytes and returns the text or a code. A crash, a timeout or a refused bound kills only the worker.

**What a refused or failed parse shows.** The person keeps the file: it is stored and downloadable exactly as sent, whatever the parser thought. The Agent sees the name with the reason (`NOT_SHOWN`, `runtime/context.ts:130-144`); the asker sees the one quiet line under the reply (`app/web/src/data/viewmodel.js:693-707`). Wording in §6. A reply that gives up waiting shows today's `read_failed` ("暂时读不出来"); the parse finishes or fails on its own and the next turn has it.

**Nothing of the file in errors or logs.** Failures are codes, as `ReencodeRefused` and `Unreadable` are (`reencode.ts:17-18`, `strip.ts:34`). A parser's own exception text can quote the document, so it is dropped in the worker; the log line carries the attachment id and the code (as `context.ts:1389` does).

**The libraries' record** (R §C4 gives release dates only; it lists **no CVE data** for any package — unverified, E1 runs the advisory check before anything is installed):

| Package | Last release (R §C4) | Open CVEs |
|---|---|---|
| chardet 2.2.0 | 2026-06-20 | unverified |
| unpdf 3.0.0 | 2026-12-07 | unverified |
| pdf.js (under unpdf; `pdfjs-dist` 6.5.438) | 2026-11-01 | unverified |
| sharp 0.35.6 (already used) | 2026-11-28 | unverified |
| fflate (in the repo at `^0.8.3`, `package.json:51`) | not in the research | unverified |

## 4. Money

**No new price.** The owner pays for the text the model reads, through the weights that exist: a file's text is planned at `estimateTokens` like any text, at most `FILE_MAX_CHARS` = 100,000 characters per file and 200,000 per call in the context (`runtime/context.ts:30-32`), and a `read_file` page at the tool's result weight. Parsing costs the owner nothing. Nothing is sent to any new vendor.

**Fix 1 — PDFs by pages, not bytes.** `pdfTokens(bytes)` = 300 per KB (`metering/prices.ts:13`, `:22-24`) becomes `pdfPageTokens(pages)` = pages × 4,568 — Claude's stated most per page, 3,000 text + 1,568 image (R §C1). Other protocols' per-page cost is measured in E6 before the number is fixed. The page count comes from the same parse and sits on the reading (`pages`). Unknown page count (damaged, password): not sent natively. The vendors' page limits need no constant: 100 pages × 4,568 is already past a 200k context.

What changes for an owner:
- **Scans and picture-heavy PDFs start working.** Today a 2 MB, 10-page scan is held at 600,000 tokens and refused; it becomes 45,680. Today no PDF over about 600 KB can ever fit a 200k-token model (200,000 ÷ 300 per KB).
- **Dense text PDFs stop being under-held.** A 100 KB, 50-page PDF is held at 30,000 while it costs 75,000–228,400 (R §C1). Settlement charges at most what was held (`agents/runtime/port.ts:26-27`), so today the gap is not charged to anyone and the context can overflow. After the fix the hold is a real bound; if it does not fit, the PDF's text is shown instead, which costs about what pasting it would.
- The price per token does not change.

**Fix 2 — the picture constant made true, not raised.** `IMAGE_TOKENS` stays 1,500 (`prices.ts:11`). A big photo costs up to 4,784 on Claude's high-resolution tier and about 3,000 on OpenAI's patch models (R §C1), so today's count is low. Rule: a picture goes to a model as stored only if `⌈w/28⌉ × ⌈h/28⌉ ≤ IMAGE_TOKENS` (Claude's formula, R §A4); otherwise the shrunk copy does, scaled to the largest size that satisfies it (a 1170×2532 screenshot becomes 724×1568 = 1,456). OpenAI's formula (32-pixel patches × 1.2, R §A2) is then lower. R §C1's "1092×1092 → 1,521" shows why the rule is the formula and not a megapixel figure. Gemini's picture cost is unverified (E6).

What changes for an owner:
- Phone photos over 5 MB and GIFs are seen instead of refused.
- Every picture costs what it is counted at; the count per picture is the same 1,500.
- Large pictures reach the model with less fine detail than today (small print in a big screenshot may blur). This is the price of an honest constant; a per-model "full detail" choice is left out.

**Pins.**
- `app/service/tests/errands-b-quiet.test.ts` pins the statement counts and shapes of replies with no files (`:106-115`, `:126`, `:416`). This design adds **no statement** to a reply that has no file, and none for a file that reads today: the reading is looked up only where today's code refuses, and `findDownloadable` is not touched. The file must pass unchanged — that is the check, not a number to re-measure.
- A native PDF on a PDF model is the one existing path that gains a lookup (its page count). The quiet scenarios send no file.
- `tests/metering.test.ts:109-110`, `:130-135` pin `PDF_TOKENS_PER_KB` and `pdfTokens`: rewritten for pages. `IMAGE_TOKENS` pins (`metering.test.ts:109`, `tokens.test.ts:149`) hold.
- `fileSpec` and `albumFileSpec` must stay the same number of UTF-8 bytes as each other (`file.ts:54-57`; `coverage-record.test.ts`). Their sentence "图片和 PDF 读不了" (`file.ts:42`, `:62`) becomes false and both are reworded to equal length (T7).

## 5. Who may read

Exactly today's rules; no file becomes readable that was not.

- A reading is fetched **only by an attachment id that `findDownloadable` has just returned** for this reader and this scope: the context's lookup of a file of that message (`agents/context.ts:1136`); `read_file`'s scope — a group's files after the asker's line and up to what the run had heard, a social conversation's own, the own conversation's anything-not-social (`file.ts:96-101`); `read_attachment`'s re-check and its owner-words narrowing (`mcp/server.ts:326-329`). The new function takes the `Downloadable` and the id; it has no access rule of its own.
- No route serves a reading. People download the file they sent.
- `read_file` on a picture is still refused (`file.ts:102`); on a PDF it now pages its text.
- The reading is deleted with the file (§1). Nothing of it is logged (§3). It is never used for search, summaries or memory in this step.
- The run's mark is taken out of extracted text as it is out of any file's text (`context.ts:1442`, `file.ts:118`), and typed numbers are planted the same way (`file.ts:133-134`).

## 6. What the person sees

Nothing to learn: they send the file and ask. When the Agent could not read one, the existing single line under the reply says why (`viewmodel.js:724-725`: one line per reply, never one per file). New and changed reasons — the service's list (`messages/model.ts:276-291`), the model's label (`runtime/context.ts:130-144`) and the page's phrase (`viewmodel.js:693-707`) each gain the same keys:

| Reason | The person's line | When |
|---|---|---|
| `old_office` | 旧版 Office 文件读不了，请另存为 .docx / .xlsx / .pptx 再发 | .doc / .xls / .ppt |
| `scanned_pdf` | PDF 是扫描件，没有可读的文字；换一个能读 PDF 的模型，或者发清楚的照片 | a PDF with no text, as text |
| `encoding` | 文字编码认不出来，请另存为 UTF-8 再发 | not confident (§2) |
| `doc_size` | 文件超过 20 MB，读不了内容 | over the bound |
| `image_pixels` | 图片像素太多，请缩小或截图再发 | over 40 MP |
| `unreadable` | 文件打不开（可能已损坏或加了密码） | damaged, password, a refused bound, a timeout |
| `image_format` (reworded) | 图片格式看不了，请转成 JPG 或截图再发 | HEIC and the rest |

`image_size` and `no_pdf` stop appearing for files that have text or can be shrunk. An older open page that does not know a new key still counts the file as not read and shows the number without the phrase (`viewmodel.js:717-719`).

## 7. Dependencies

One library per job; four jobs.

| Job | Package | Version | License | Why this one |
|---|---|---|---|---|
| Open a zip as a stream, counting as it inflates | `fflate` | `^0.8.3` — the version already in the repo (`package.json:51`); the research names it only as a dependency of `officeparser`, with no version | MIT | Already here; streaming, so the bomb bound is ours |
| Guess a text's encoding | `chardet` | 2.2.0 | MIT | R §C4; `jschardet` is 0BSD, outside the approval |
| PDF text and page count | `unpdf` | 3.0.0 | MIT (pdf.js underneath is Apache-2.0) | R §C4; one parse gives both |
| Shrink and convert pictures | `sharp` | 0.35.6, already a dependency (`app/service/package.json:62`) | Apache-2.0 | Already here |

**Not taken, and why.**
- `officeparser` 8.9.0: one package for all three Office formats, but it brings `pdfjs-dist` and `tesseract.js` (both Apache-2.0, R §C4) — outside "MIT/BSD only" — and the zip and XML handling would be its, not ours.
- `mammoth` 1.13.1 and `read-excel-file` 9.3.25: they inflate the whole archive in memory behind their own API, so the bomb bound could only be enforced by reading the zip twice; `read-excel-file` gives values without formulas (unverified); neither reads PowerPoint. Instead the three Office formats share **one small reader of our own** over `fflate` (about 400 lines: three element walks and a token reader). **Exit:** if E2 shows our Word text loses structure real files have, `mammoth` goes behind the same gate for .docx only.
- `iconv-lite` 0.7.3: only if E4 shows Node's decoder lacks an encoding.
- `@napi-rs/canvas`, `tesseract.js`, and every writing library: step 2.

## 8. Plan

**Experiments first** (in a scratch directory outside the tree; none ships):

- **E1 licences and advisories.** The full dependency tree of `chardet`, `unpdf`, `fflate`: every licence, `npm audit`, each project's advisories. Decides the owner question below.
- **E2 corpus.** About 30 real files: Word/Excel/PowerPoint written by Office, WPS, LibreOffice, Google and Numbers; Chinese and Japanese; tracked changes; merged cells; dates; a 200,000-row sheet. Record what `sniff` stores for each; compare our Word text with `mammoth`'s by eye.
- **E3 sharp.** In the deployment image: `sharp.format.heif.input`, and decoding a real iPhone HEIC, an AVIF, an animated GIF, a 48 MP JPEG; time and peak memory of shrinking a 20 MiB photo.
- **E4 encodings.** `new TextDecoder(x, { fatal: true })` for gb18030, big5, shift_jis, utf-16le, utf-16be on the deployment's Node; `chardet` on 40 short and long samples (Excel-saved CSV in each code page, with and without Latin headers); pick the margin.
- **E5 bounds.** A zip bomb, a deep-nesting XML, a DOCTYPE entity bomb, a 100 MiB sheet: confirm each stops at its bound; confirm whether a worker's `resourceLimits` count buffers; time a 20 MiB PDF's text against 15 s.
- **E6 real page and picture cost.** On the test site, the reported input tokens of one 10-page text PDF, one 10-page scan and one rule-sized picture on each protocol that takes them (and whether the relays pass a PDF part at all — R "Not verified"). Fixes 4,568 or replaces it.

**Tasks, tests first:**

- **T1 the record.** `tests/migration-121-attachment-readings.test.ts`, `tests/attachment-readings.test.ts` (deleted with the row; held then deleted blob; the pending sweep leaves a referenced one; two writers, one row) → `migrations/121_attachment_readings.sql`, `attachments/readings.ts`, `attachments/store.ts` (`retire`), `attachments/pending.ts`, `migrate.ts` (Down note).
- **T2 the worker and the gate.** `tests/reading-bounds.test.ts` (E5's files: each fails with its code, the worker is gone, nothing logged but id and code) → `attachments/reading/worker.ts`, `attachments/reading/zip.ts`, `attachments/reading/xml.ts`, `attachments/reading/run.ts` (single flight, one at a time, 15 s).
- **T3 Office text.** `tests/reading-office.test.ts` (fixtures from E2; exact text for a small docx, xlsx with formulas, dates and merges, pptx with notes; a sheet cut at 1,000,000 characters still lists every sheet) → `attachments/reading/docx.ts`, `xlsx.ts`, `pptx.ts`.
- **T4 encodings.** `tests/reading-encoding.test.ts` (each code page; the not-confident file is refused, never garbled; UTF-8 files make no lookup) → `attachments/reading/encoding.ts`.
- **T5 pictures.** `tests/reading-image.test.ts` (rule-sized picture sent byte for byte; a 12 MP photo and a GIF give a WebP within the rule, upright, no metadata; 41 MP refused; HEIC named with its reason) → `attachments/reencode.ts` (a `forModel` beside `reencodeImage`), `attachments/reading/image.ts`.
- **T6 PDF** (after the owner's answer). `tests/reading-pdf.test.ts` (text per page; page count; a scan gives `scanned_pdf`; a password file `unreadable`), `tests/metering.test.ts` (pages) → `attachments/reading/pdf.ts`, `metering/prices.ts`, `agents/runtime/context.ts` (`partTokens`, `:236-237`).
- **T7 the three readers use it.** `tests/context.test.ts`, `tests/context-album.test.ts`, `tests/file-tool.test.ts`, `tests/external/view.test.ts` and the MCP server's test: a docx is shown as text in the context, paged by `read_file`, served by `read_attachment`, in each scope of §5; a group file before the asker's line is still not read; in-site and external give the same text. Then `tests/errands-b-quiet.test.ts` and `coverage-record.test.ts` unchanged and green → `agents/context.ts` (`show`), `agents/tools/file.ts` (both specs reworded to equal bytes), `mcp/server.ts` (`readAttachment`), `messages/model.ts` and `agents/runtime/context.ts` (reasons).
- **T8 the page.** `app/web/src/data/viewmodel.js` phrases with their unit test; one e2e beside `app/web/e2e/albums.spec.mjs`: send a docx, ask, the reply quotes it; send a .doc, the line says what to do.
- **T9 words.** README "Agents and runs" (what an Agent reads) and spec 6.5.

**The five risks most likely to bite:**

1. **Our own Office reader misses what real files hold** (WPS and Google exports, text boxes, odd date formats). E2's corpus and the `mammoth` exit.
2. **A wrong encoding guess on a short file** gives fluent nonsense the Agent answers from. The strict three-part test and refusing when close; E4.
3. **Memory.** Buffers are outside a worker's heap limit; pdf.js on a hostile PDF is the least controlled parse. One parse at a time, 20 MiB in, 15 s, kill. If E5 shows the worker cannot be bounded, the parse moves to a child process.
4. **The first reply waits**, and with one parse at a time several big files queue past 15 s and show "暂时读不出来" on a first turn. Measured in E5; a second worker only if measured.
5. **Changed pins and wording**: pages-based metering moves holds for every PDF reply; the two tool descriptions must stay equal in bytes; an older open page lacks the new phrases. T6 and T7 list them.

**Left out (step 2 or later):** OCR of scans and scanned PDFs as page pictures; pictures inside documents; audio; video; producing files; calculating on spreadsheets; zip, rar, 7z; .doc / .xls / .ppt; ODT, RTF, EPUB, Pages, Numbers, Keynote; HEIC on the server; TIFF and AVIF; all frames of a GIF; a "full detail" picture choice; searching inside extracted text; extracting at upload.

**Decided here, not asked:** lazy extraction, kept beside the blob in its own table; the bounds of §3 and where each comes from; one reader of our own for the three Office formats rather than three libraries; no old Office formats; spreadsheets as numbered rows with formulas in braces and no row cap of their own; GIF first frame only; HEIC refused with a line; pictures shrunk to keep 1,500 true rather than raising it; refuse rather than guess an encoding; extracted text outside the uploader's quota; six new reasons and one reworded.

**One question that is the owner's.** The approval of 2026-12-09 says MIT/BSD only. PDF text needs pdf.js, which is Apache-2.0 (as `sharp`, already installed, is); `unpdf` itself is MIT. E1 may also find ISC-licensed packages deep in the tree. **Is Apache-2.0 (and ISC, if E1 finds it) allowed for these?** Everything except T6 proceeds without the answer; with a "no", PDFs stay as they are today and Fix 1 waits, because the page count needs the same parser.
