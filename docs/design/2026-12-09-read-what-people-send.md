# Files, step 1: an Agent reads what people actually send (2026-12-09) — REVISION 2

Design only; no code changes here. Research: `docs/research/2026-12-09-model-file-support.md` (R §…). Attack answered: `.superpowers/sdd/2026-11-22-polish/filesdesign-attack-codex.md`; §11 lists every item. Code read at `1d1cf7f6`; paths are under `app/service/src/` unless they start with `app/` or `docs/`.

"Unverified" means I could not check it here (no network, no installs, nothing run). I reopened the code behind every MUST CHANGE of the attack except these, which I cite from the attack without reopening: `errands/ask.ts:990`, `messages/read.ts`, `agents/runtime/worker.ts`, `app/web/src/data/viewmodel.js`, and every vendor price or advisory.

## 0. What revision 2 is

Revision 1 added checks to a parser running inside the service. Revision 2 changes the shape so that the failures cannot be written:

1. **A parse is a separate operating-system process** with a hard memory limit and a kill deadline, one file per process. A crash costs the reply that one file (§4).
2. **Every bound is counted before the allocation it limits**, in streaming readers of our own; no library is handed an archive (§5).
3. **One wait budget covers the whole reply**, not each file (§2).
4. **One parse per file** across processes: a claim row with a lease; only the claim's holder can publish (§3).
5. **The reading comes back in the statement that authorises the blob.** No function takes an attachment id (§3, §7).
6. **One contract** — `representationOf` — used by the context, `read_file` and the MCP read; the external ledger keeps the representation offered, not just an id (§1, §7).
7. **Errands never extract**: their loaders never hold the one thing a reading can be asked with (§7).
8. **Only what the sender sees on the page reaches the model** (§6).
9. **The two money changes of revision 1 are withdrawn** (PDFs by pages; shrinking every large picture): neither estimate is a ceiling. Native PDFs and pictures under 5 MB are sent and counted exactly as today (§8).

Unchanged from revision 1: extraction is lazy (at the first authorised read, kept beside the blob); no old binary Office formats; no HEIC; no OCR; no pictures inside documents.

## 1. The one contract

Today three places turn a file into something a model reads, each with its own rules — they are not the same, as revision 1 claimed:

| Reader | Takes | Allowance (unchanged by this design) |
|---|---|---|
| The context, `show()` (`agents/context.ts:1410-1443`) | image bytes, PDF bytes, or text | 10 images, 5 MiB an image, 10 MiB a PDF, 100,000 characters a file, 200,000 a call, 20 MiB a call (`agents/runtime/context.ts:17-39`), and the token room |
| `read_file` (`agents/tools/file.ts:99-109`) | **text only** — every inline image and PDF is refused at `:102` before a byte is read | pages of `TOOLS.resultMaxWeight` (3000, `config.ts:523`), up to character 1,000,000 (`file.ts:23`), 4 calls a reply (`config.ts:521`) |
| MCP `read_attachment` (`mcp/server.ts:320-390`) | a base64 image, a PDF resource, or text | the run's ledger: images, 100,000 characters a file, 200,000 and 20 MiB a run (`:335-352`, `:373-390`) |

**The contract, stated once.** A new pure function, the only place that decides what a file is to a reader:

```
representationOf(found: Downloadable, takes: { image: boolean; pdf: boolean; text: boolean })
  → { kind: "image" | "pdf" | "text"; mime; blobKey; size; from: "stored" | "reading"; complete: boolean; note?: "first_frame" }
  | { need: "reading" }            // none stored yet: ask for one (§2)
  | { none: CoverageReason }       // cannot be read, and why
```

It reads nothing but `found` (which carries the reading's row, §3) and, for a file of unknown type, the first 4,096 bytes the reader has already probed (`PROBE_BYTES`, `agents/context.ts:76`, `:353-356`). Its rule, in order:

1. A **stored** form the reader takes and today's code accepts: an image in `MODEL_IMAGE_MIMES` of at most 5 MiB; a PDF of at most 10 MiB for a reader that takes PDFs; bytes that pass `fileText`. → `from: "stored"`, exactly today's bytes.
2. Else a **reading** of this file at the current extractor version: `ready` → `from: "reading"`; `failed` → `none(reason)`; absent → `need`.
3. Else `none`, with today's reason.

Each reader calls it with what it takes, then applies **its own allowance to whatever came back** — the existing size, count, byte and room checks run on the representation's `kind`, `mime` and `size`, not on the original's:

| Reader | `takes` | What changes |
|---|---|---|
| Context | `{ image: resolved.vision, pdf: resolved.pdf, text: true }` | A PDF refused natively for **any** reason (`no_pdf`, `pdf_size`, `call_bytes`, `budget` — revision 1 forgot the last two, `context.ts:1421-1424`) is asked again with `pdf: false` and gets its text. A picture skipped for `no_vision` is still skipped before any lookup (`context.ts:1133`). |
| `read_file` | `{ image: false, pdf: false, text: true }` | A PDF or an Office file pages its text. A picture is still `CANNOT_READ`. |
| MCP | the kind the ledger says was offered (§7) | Serves that kind and MIME or refuses; never another. |

A file that reads today takes branch 1 and never reaches a reading: same bytes to the model.

## 2. Where and when: at the first authorised read, inside one wait for the whole reply

**Decided (as revision 1): extract when an Agent first needs the file; keep the result; reuse it.** Extracting at upload would parse every file people send each other for nothing and still not guarantee a warm first reply.

**The bound on the first reply.** `buildContext` reads files one after another in two passes (`agents/context.ts:1447-1449`: `for … await show`, `plan.keepOlder()`, `for … await show`), and each blob read has its own 15 s (`BLOB_READ_TIMEOUT_MS`, `:78`). Revision 1's "15 s per file" therefore bounded nothing: ten documents could wait 150 s, past the run's 120 s (`AGENT_RUN_TIMEOUT_MS`, `config.ts:1266`; `agents/port-impl.ts:2435-2446`), and the reply would end `BUSY`.

The plan:

- `buildContext` makes **one** `ReadingWait` at its top: a deadline 15 s from then (`READING_WAIT_MS` = `BLOB_READ_TIMEOUT_MS` — a reply waits for all its extractions what it already waits for one blob). Both passes share it.
- Where `show()` gets `need`, it calls `readings.want(found, wait)`. That starts the extraction (§3) and waits for it **at most what is left of the wait**. The wait covers the queue, the source blob's read, the parse and the publication.
- When the wait is spent, `want` returns at once and **starts nothing more for this reply**; the file is omitted with the new reason `reading_pending`. A parse already under way is not cancelled by the waiter leaving: it finishes within its own deadline and the next turn has it.
- So a build costs at most what it costs today plus 15 s, whatever number of files. The queue of a process holds at most one job per waiting caller, so its length is bounded by the runs in flight (`AGENT_MAX_RUNS_IN_FLIGHT`, `config.ts:1283`) plus the MCP requests the per-token rate limit lets in (`mcp/server.ts:186-198`).
- A tool call (`read_file`, MCP `read_attachment`) has one 15 s deadline for its whole call — the wait and the blob read together; the MCP handler already waits that long for a blob (`mcp/server.ts:343`). On expiry it answers a fixed, retryable sentence, `READING_PENDING` (「这个文件还在读，过一会儿再读。」), and the ledger counts the call as answered, nothing spent.
- Three outcomes stay distinct: the parser refused (`failed`, kept, §3); the wait ran out (`reading_pending`, nothing recorded); the blob store failed, the caller aborted, or the service is closing (today's `read_failed` / `BlobStoreDown` / abort, and the claim is released, §3).

## 3. The record: claimed, published by its claimant only, gone with the file

**Table** `attachment_readings` (next free migration; 121 if `120_picture_whisper.sql` is still the newest):

| Column | |
|---|---|
| `attachment_id` | primary key; references `attachments` **on delete cascade**. One reading per file: a document's text, or a picture's copy for models |
| `source_key` | the `attachments.blob_key` it was made from |
| `version` | the extractor's number |
| `state` | `claimed` \| `ready` \| `failed` |
| `claim`, `lease_until`, `attempts` | who is parsing, until when, how many tries at this version |
| `kind`, `mime`, `key` (unique), `size`, `chars`, `complete`, `note` | the result (`ready`) |
| `reason` | a fixed code (`failed`) |

Nothing of the file's content is in the row: where a cut text stopped is said in the text itself (§6).

**Read only through the authorisation.** `findDownloadable` (`attachments/store.ts:83-106`) gains one flag, `withReading`, built as `withOriginal` was (`store.ts:89-92`, `:104`): the same statement left-joins `attachment_readings r on r.attachment_id = a.id and r.source_key = a.blob_key and r.version = $current` and returns the row in `found.reading`. So:

- the reading is selected **by the join inside the statement that decided visibility** — the same snapshot, the same row. There is no second lookup to get wrong, and a wrong-version or wrong-source reading is not returned at all;
- `Downloadable` gains `id` (set by `findDownloadable` from the id it was asked — `where a.id = $2`) and is branded so that only `store.ts` can make one;
- `attachments/readings.ts` exports **no function that takes an attachment id or a blob key**. `want(found, wait)` and `representationOf(found, takes)` are the whole surface. A caller holding A's descriptor cannot name B's reading; a denied or unoffered request has no descriptor, so it starts no work and learns nothing about whether a reading exists;
- **no statement is added** to a warm read: the three Agent readers pass `withReading`, and their one lookup becomes one lookup with a join. A reply with no file issues none (`errands-b-quiet.test.ts` scenarios are untouched);
- after any wait (a cold read), the reader runs its `findDownloadable` **again**, with its own scope, and serves from that answer. A file that left the reader's view during the wait is not served.

**One parse per file.** `want` does, in this order:

1. **Take the process's slot** (one child at a time, §4) — before any byte is read.
2. **Claim**, one statement: insert the row `claimed` with a fresh `claim` token and `lease_until = now() + 45 s` (three 15 s steps: read the source, parse, write the result), copying `blob_key` from `attachments` where the row is still a sent file; on conflict take the row over **only if** it is an expired claim, an older version, or a `failed` row with `reason = 'timeout'` and `attempts < 2`. No row returned: someone else holds it — wait by re-running the authorised lookup once a second until the wait ends. Within a process, waiters for the same file share one promise.
3. Stream the source to the child (§4); get a result or a code.
4. **Publish**: `holdBlob(key)`, `put`, then one transaction: `update … set state = 'ready', … where attachment_id = $1 and claim = $2 and state = 'claimed'` with `releaseBlob` (the bracket of `attachments/pending.ts:4-14`). Zero rows updated — the lease was lost, or **the file was erased meanwhile and the row is gone** — rolls back; the blob stays held and the sweep deletes it. An erased file cannot be resurrected: publication updates, never inserts.

What is recorded, so that a transient failure never wins over a later success:

| Outcome | Row |
|---|---|
| Text or picture made | `ready` |
| The parser refused, a bound was hit, the child crashed or was killed for memory | `failed` with its code — deterministic for these bytes and this version; not parsed again until `version` rises |
| The child was killed at its deadline | `failed`, `reason = 'timeout'`; claimable once more (`attempts < 2`), then final. A slow machine gets a second try; a poison file costs 30 s in all, not 15 s every turn |
| Blob store error, caller's abort with no other waiter, service closing | the claim is deleted (`where claim = $2 and state = 'claimed'`). Nothing is remembered. If the process dies first, the lease expires |

Every write is conditional on the claim token, so a late failure cannot overwrite another process's `ready`, and a `ready` row of the current version is never claimable.

**Deletion with the file, the account, the sweep — by a trigger, not by each path remembering.** The attack is right that revision 1's path could not work: `retire` deletes only unsent rows (`store.ts:205`, `:235`), while a reading belongs to a *sent* file (`findDownloadable` joins the message, `store.ts:94`); nothing in the code deletes a sent attachment today; and a cascade removes the row but not the blob.

- A trigger on `attachment_readings`, after delete and after update of `key`: `insert into pending_blobs (key) values (old.key) on conflict do nothing`. Whatever removes or replaces the row — the cascade from `attachments`, `person.erase` (designed in `docs/design/2026-12-07-admin-foundation.md:170`, not yet built), the erasure list re-applied after a restore (`migrations/118_admin_disable.sql:26-29`), a new version's claim, the eviction below — holds the old key **in the same transaction**, and `sweepPendingBlobs` deletes the blob.
- `sweepPendingBlobs`' "still referenced" test (`attachments/pending.ts:90-95`) gains `attachment_readings.key`; the unique index on `key` serves it.
- The contract for whoever builds erasure: *delete the attachment rows*. Nothing else is needed; T1 tests it by deleting a sent row directly.
- The Down migration holds every reading's key in its own SQL before dropping the table, as 094 does (`migrations/094_image_originals.sql:23-27`).
- **Eviction.** Readings are outside the uploader's quota (`usedBytes` sums uploads only, `store.ts:31-37`), and a 1 KB spreadsheet can yield 4 MB of text. So the store of readings has one service-wide cap, `READING_STORE_MAX_BYTES` (default: one person's attachment quota — the `quotaBytes` of `insertAttachment`, `store.ts:47`); the existing sweeper (`attachments/sweeper.ts`) deletes the oldest `ready` rows over it. An evicted reading is made again when next asked. Disk is bounded by the cap; parsing by one child at a time.

## 4. Isolation: one child process per file

**Decided: a child process, not a worker thread, and streaming parsers inside it — both.** A worker's `resourceLimits` cover the V8 heap only; inflated buffers, pdf.js's typed arrays and libvips' memory are outside it, and an out-of-memory there ends the whole service. Streaming parsers with byte budgets (§5) are necessary but not sufficient: pdf.js and libvips are other people's code whose next allocation we cannot count. So the budgets keep honest files cheap, and the process boundary is what holds when a budget is wrong.

| | |
|---|---|
| What runs | `process.execPath` on `attachments/reading/child.js`, spawned by `node:child_process` (the service uses none today; the connector does, `app/connector/src/proc.ts`). One file, then it exits. No pool: a process that has parsed a hostile file never touches the next person's |
| What it is given | The file's bytes on stdin, counted by the parent as they stream from the blob store and cut at the bound (§5) — the parent never holds the file. An **empty environment** (no database address, no keys, no blob store), an empty working directory, no arguments but the job's kind. Node's permission model denying file writes, child processes and workers (flag names unverified, E5) |
| What comes back | stdout: one header line of fixed fields (`ok`, `kind`, `mime`, `chars`, `complete`, `note`, or `code`), then the payload. The parent stops reading and kills at 4 MB of text (`FILE_READ_MAX_CHARS` × `UTF8_MAX_BYTES_PER_CHAR`) or 5 MiB of picture (`IMAGE_MAX_BYTES`). **stderr is discarded** (`stdio: 'ignore'`), so a library's warning that quotes the document goes nowhere |
| The parent trusts none of it | A text must pass `fileText` (strict UTF-8, no NUL) before it is stored; a picture must sniff as WebP with dimensions inside the rule (§8). A `code` outside the fixed list becomes `unreadable` |
| Time | `SIGKILL` 15 s after spawn (`BLOB_READ_TIMEOUT_MS`), and the parent waits for `exit` before freeing the slot |
| Memory, hard | The operating system's limit on the child, set by the shell that starts it (`sh -c 'ulimit … && exec node …'`; `sh` is in the image, `app/deploy/Dockerfile:46`). Target: 100 MiB of working memory — five copies of 20 MiB, what one reply's attachments are already budgeted (`agents/runtime/context.ts:35-39`) — plus Node's own baseline. Which limit (`-v` address space or `-d` data) and the exact figure are set by E5, because V8 reserves address space it never touches (unverified). `--max-old-space-size` is set too, as the earlier, cleaner failure |
| How many | One at a time per service process. The service's memory grows by exactly one child's limit, a fixed number the deploy notes state. This is added to, not taken from, the replies' budget (the attack's point about `runtime/context.ts:35-37`; its comment's "8 ×" is also stale: the default is 16, `config.ts:1283`) |
| The gate | At start, the service spawns the child with a test job that allocates twice the limit in `ArrayBuffer`s and requires that it die. **If it does not** (a kernel that refuses the limit; Windows, where development runs), **extraction is off** and every file is named as today. Development and tests may opt in with `READING_UNBOUNDED=1`, which `NODE_ENV=production` refuses |

**What a crash costs the reply.** That file, and at most what was left of the reply's 15 s. The child's exit code or signal becomes `failed` / `unreadable` in the row; the file is named with its reason; every other file and the reply itself go on. The service process loses nothing: it held no byte of the file and no parser state. No later reply pays again for the same bytes at the same version.

**Nothing of the file in logs.** Only the header's fixed codes and numbers cross the boundary besides the payload, and the payload goes to the blob store only. The parent logs `{ attachmentId, code, ms }`. (Revision 1 cited `agents/context.ts:1389` as a content-free example; it logs `{ err, attachmentId }` — that is the blob store's error, an existing line, not part of this path.) The promise covers the service's rows, logs and traces; a model may of course quote a file in its reply.

## 5. Bounds, each applied before the allocation it limits

No library is given an archive or a document tree. The zip container, the XML tokens and the three Office walks are our own streaming code inside the child; inflation is Node's own `zlib.createInflateRaw` with a fixed `chunkSize`, which hands out at most that many bytes at a time under back-pressure.

| What is bounded | Where it is counted | Number | From |
|---|---|---|---|
| Stored size of an Office file, a PDF or a picture | On `found.size`, **before the blob is opened** (as `context.ts:1414`, `:1422` do) | 20 MiB | `CALL_ATTACHMENT_MAX_BYTES` (`runtime/context.ts:39`) |
| Bytes of a text in another encoding | The parent streams only this prefix, whatever the file's size (1 GiB uploads exist, `config.ts:1367`) | 4 MB | `FILE_READ_MAX_CHARS` × `UTF8_MAX_BYTES_PER_CHAR`, the arithmetic of `file.ts:105-106` |
| A file of unknown type | Decided from the 4,096 bytes the reader has already probed: `PK` → Office job; the OLE signature → `old_office`, **nothing parsed**; anything else → the encoding job's 4 MB | 4,096 bytes | `PROBE_BYTES` |
| Zip entries | Read from the end-of-directory record **before** the directory is walked; Zip64, encryption, a method other than stored/deflate, two entries with one needed name: refused | 65,536 | `JPEG_MARKERS_MAX` (`attachments/strip.ts:261`), the same reasoning |
| Which entries are opened | Only the parts a format names, reached through `_rels` **targets that are internal and of the expected type**; an external target, an embedded file, a nested archive is never opened | — | by construction |
| Inflated bytes, declared | The sum of the needed entries' declared sizes, **before any is inflated** | 100 MiB | 5 × `CALL_ATTACHMENT_MAX_BYTES`. This is a bound on work, not on memory: no inflated chunk is kept |
| Inflated bytes, actual | Counted per 64 KiB chunk as it leaves the inflater; the parse stops the moment the running total passes the declared size or the 100 MiB | as above | declared sizes can lie |
| One XML token (a tag with its attributes) | Counted while it accumulates; text between tags is passed on in pieces, never accumulated whole | 65,536 bytes | one inflate chunk: a tag that does not end inside a chunk's worth of bytes is not Office's |
| XML depth | A counter, at each open tag | 256 | **new**; Office files are a few tens deep. The one number with no existing limit behind it |
| XML entities | The tokenizer knows the five predefined and numeric references; `<!DOCTYPE` or `<!ENTITY` anywhere fails the file | — | by construction |
| Shared strings of a workbook (the one table that must be kept) | Before each string is appended: entries and kept bytes | 1,000,000 entries; 20 MiB | `FILE_READ_MAX_CHARS` (a text of that many characters cannot show more non-empty strings); `CALL_ATTACHMENT_MAX_BYTES`. A string past either is not kept; a cell that points at it shows `[未读出]` and the reading is marked cut |
| Sparse sheets | Nothing is written for an empty row, an empty cell or a gap (§6): a cell at `XFD1048576` costs one cell | — | by construction |
| **Emitted characters** | Before each write to the output | 1,000,000 | `FILE_READ_MAX_CHARS`: what `read_file` can ever reach |
| Work that emits nothing | Every row, slide and PDF page writes its own heading or number, so the emitted-character bound also bounds rows, slides and pages; whatever is left (a million empty rows, a page tree that fans out) meets the 100 MiB, the memory limit or the 15 s | — | by construction, then §4 |
| PDF | Pages are opened one at a time and released; text only — no rendering, no fonts, images or character maps fetched, script evaluation off; annotations, form fields, embedded files and metadata are never asked for (option names unverified, E5) | 20 MiB in | pdf.js's own allocations are bounded only by §4 — said plainly |
| Pictures | Pixels read from the header before decoding; one frame; one libvips thread, its cache off | 40 MP | `REENCODE_MAX_INPUT_PIXELS` (`attachments/reencode.ts:22`). Whether 40 MP decodes inside the child's limit is E3; if not, this job's number drops |

## 6. What each file becomes, and what the model never sees

**Decided by the bytes**, as everywhere else. Word/Excel/PowerPoint are told apart by the parts the zip names (`word/document.xml`, `xl/workbook.xml`, `ppt/presentation.xml`), never by the stored `mime` or the name.

Corrections to revision 1's "today": a file that is neither an inline picture nor a PDF is tried as UTF-8 today (`context.ts:1428-1443`), so an SVG, XML or RTF already reaches the model as its source text — unchanged. Binary Office files fail that test and are named `not_text`; there is no Office-specific refusal today. And "the person keeps the file exactly as sent" is too broad: an uploaded picture may already have had its metadata removed. What is true: **the stored bytes and the download are untouched by this design**.

| What is sent | Today | Step 1 |
|---|---|---|
| .docx | `not_text` | Text: paragraphs as lines; headings `#` by level; list items `- `; a table row per line, cells joined by ` \| `; footnotes and endnotes at the end; `[图片]` where a picture stood |
| .xlsx | `not_text` | Text, see "Spreadsheets" |
| .pptx | `not_text` | Per shown slide, in the deck's order: `## 第 N 页`, then the shapes' text in document order; tables as in Word |
| .doc / .xls / .ppt | `not_text` | **Not read**: `old_office`, decided from the signature without a parse |
| PDF, reader takes PDFs and it fits | native | Native, **exactly as today** (§8) |
| PDF otherwise (`no_pdf`, `pdf_size`, `call_bytes`, `budget`; always for `read_file`) | named | Its text, `## 第 N 页` per page. A page with no text says `（这一页没有可读的文字）`; a PDF with none on any page: `scanned_pdf` |
| UTF-8 text, code, csv, json | text | Unchanged; no reading is ever made |
| The same in GB18030 / Big5 / Shift_JIS / UTF-16 | `not_text` | Converted once, stored as a reading; see "Encodings" |
| PNG / JPEG / WebP up to 5 MiB | sent as stored | Unchanged, byte for byte (§8) |
| PNG / JPEG / WebP over 5 MiB | `image_size` | A WebP copy within the picture rule (§8): upright, no metadata |
| GIF | `image_format` | **First frame only**, as a WebP copy; the model's label says `（动图，只看了第一帧）` (`note: "first_frame"`), also when coverage counts it as shown |
| HEIC / HEIF | `not_text` | **Step 1 does not read HEIC.** Reason `image_format` with what to do. The Windows sharp manifest shows `heif` with `aom` only; what the deployed Linux binary decodes is E3 |
| TIFF, AVIF | named | Unchanged |

**What a sender would be surprised to see reach the model.** The rule: **the saved, visible document, and nothing else.** It is applied in the child while it walks the file, so nothing else is ever written to the cache, for any reader. There is no broader mode in step 1.

| In the file | Reaches the model? |
|---|---|
| Word: tracked **deletions** and moved-from text | **No** |
| Word: tracked **insertions** and moved-to text | Yes — the final view, as the sender sees it with changes accepted |
| Word, Excel, PowerPoint: **comments**, notes on cells, their authors | **No**; the commented text itself is unaffected |
| Word: hidden text; field instructions (a field's result is kept) | **No** |
| Word: headers and footers | **No** — visible, but repeated on every page; left out as noise, not as a secret |
| Word: footnotes, endnotes, text boxes | Yes |
| Excel: **hidden and very-hidden sheets** | **No — and not named or counted.** The first line never says how many sheets were left out |
| Excel: hidden rows and columns (filtered-out rows are hidden rows) | **No** |
| Excel: **formulas** | **No.** The value Excel last saved is shown. (Revision 1 showed formulas in braces: a formula can name a hidden sheet, another workbook's path, or a pricing rule) |
| Excel: defined names, external links, pivot caches, data connections | Never opened |
| PowerPoint: **speaker notes** | **No** |
| PowerPoint: **hidden slides** | **No**; `第 N 页` counts shown slides only |
| PowerPoint: a shape placed wholly outside the slide; master and layout prompt text | **No** |
| Any: author, company, revision history, document properties | Never opened |
| PDF: annotations and comments, form values, embedded files, metadata | **No** — never asked for |
| PDF: the invisible text layer of a scanned page | **Yes** — it is the page's words, and the reason a scan with OCR reads at all. Text on a switched-off layer cannot be told apart and is also read; said here so nobody assumes otherwise |
| Pictures: EXIF, GPS, other frames of a GIF | **No** |

Every Office reading begins with one fixed sentence, the same whether or not anything was left out, so it discloses nothing: `（只读了文件里显示出来的文字；隐藏的内容、批注、修订和备注没有读。）`

**Spreadsheets.**

```
（从 Excel 表格里读出的文字。只读了显示出来的工作表、行和列；隐藏的内容、批注、公式没有读，图表和图片没有读。工作表：销售、成本。）
## 工作表「销售」
1	月份	数量	金额
2	2026-01	310	15500
37	合计	E:见附表
```

- One line per row that has anything shown, starting with the sheet's own row number; adjacent cells separated by one tab from column A. A cell after empty columns is written with its column letter (`E:`), never with tabs for the gap. Empty rows write nothing.
- A tab, a line break or a backslash inside a cell is written `\t`, `\n`, `\\`: a value cannot pass for another column or row.
- A cell shows the value last saved. A formula cell with no saved value shows `[未计算]` — never empty, never 0. Text cells stay as stored (leading zeros kept).
- Dates by the cell's number format, in the workbook's date system (1900 or 1904, with Excel's serial-60 quirk); a time-only value as a time; a duration format as a duration; a format we cannot reproduce shows the stored number.
- A merged area's value appears once, at its top-left cell.
- The first line names the shown sheets (at most 2,000 characters of names, then `等`); **it gives no sizes** — a sheet's own size attribute is not trusted, and the true size is not known until read.
- No row cap of its own: rows are written until 1,000,000 characters.

**A cut text says so, as data.** `complete` is false when the 1,000,000 characters, the strings budget or the inflation bound stopped the text. The text then ends with a line saying where: `（只读到这里：工作表「销售」第 25013 行。后面的没有读。）`. Each reader passes `complete` into what it already does:

- the context gives `fileText` `complete = false`, so the existing cut mark and the `cut` flag (`context.ts:1440-1443`) follow;
- `read_file`, at the last character of an incomplete reading, answers `next: null` with the note `READING_CUT` (「文件只读出了前面这一部分，后面的读不到。」) and credits `total: null` — today that position would be taken for the end of the file and the whole file credited as read (`file.ts:110-139`);
- MCP gives the same note in place of `FILE_LIMIT`.

**Encodings.** One decision per file, made once, stored:

1. Recognised binary formats (zip, PDF, OLE, pictures) never enter this path.
2. The child gets the first 4 MB. A byte-order mark decides UTF-16. Else `chardet` scores it; a candidate is accepted only if it is GB18030, Big5, Shift_JIS or UTF-16; the whole 4 MB decodes strictly, with a streaming `TextDecoder` (`fatal: true`), dropping only a character split at the cut; and the result passes `fileText`'s tests.
3. No accepted candidate, two too close, or too few non-ASCII bytes to tell: **refused** (`encoding`), never guessed. The margin and the minimum are set in E4.
4. The decision is the reading: every later page and every reader gets the same converted text, so `from` means one thing. A file whose first bytes are ASCII passes today's UTF-8 path until a page reaches the first other byte; the reading made then has the same ASCII characters at the same positions, so earlier pages and `from` values still hold.
5. A decoder that substitutes a replacement character is not strict and is not used.

## 7. Who may read

Exactly today's rules; no file becomes readable that was not.

- A reading reaches a reader **only inside the row `findDownloadable` returns** for that reader and scope (§3): the context's lookup of a file of that message (`agents/context.ts:1128-1137`); `read_file`'s scope (`file.ts:96-101`); `read_attachment`'s re-check and its owner-words narrowing (`mcp/server.ts:326-329`). There is no other way to name one.
- No route serves a reading. People download the file they sent.
- The run's mark is taken out of extracted text as out of any file's text (`context.ts:1442`, `file.ts:118`), and typed numbers are planted the same way.
- A reading is never used for search, summaries or memory in this step.

**Errands: their loaders never extract.** The opening, step, extension and report loaders read a file message as a caption and a count only (`errands/loaders.ts:232`, `:389`, `:447`, `:500`, `:536`, `:618`: `jsonb_array_length`), the errand answer is offered no `read_file` (`agents/tools/index.ts:301-312`), and an errand's external run has no earlier history (`agents/external/hub.ts:167-170`). **Rule: no errand loader calls `findDownloadable`; so an errand's plan holds no `Downloadable`; so it can neither ask for a reading nor be given one — a warm cache changes nothing.** T7 pins it: warm a file in an ordinary conversation, then run each loader and assert no file name beyond today's, no extracted text, no ref, and zero child starts.

**External Agents: the hand-off keeps the representation.** Today the envelope takes `kind` from the planned part but `mime` from the original row (`agents/external/view.ts:249-251`), the token's ledger keeps only `ref → attachmentId` (`hub.ts:166`), and `read_attachment` branches again on the original's MIME and size (`mcp/server.ts:335`). A PDF offered as text would then be refused or served as the PDF; a GIF's WebP copy would be announced as GIF.

- `Offered.mime` and `Offered.kind` come from the representation the plan used.
- The ledger's `offered[ref]` becomes `{ id, kind, mime, version }`.
- `read_attachment` runs its checks as today — the ref was offered, `findDownloadable` in the run's window, `owner_words`, the fence — then calls `representationOf` taking **only the offered kind**, and serves that kind with that MIME, or refuses (`READING_PENDING` if the reading must be made again; `FILE_NOT_SEEN` otherwise). It debits what it actually served, under the ledger's lock, as now (`:373-390`).
- A token issued before this change holds a bare id: it is served by today's rule, unchanged.
- Every external profile has images and PDFs off today (`agents/external/profile.ts:34-44`), so for external Agents step 1 means: Office files and PDFs arrive as text; pictures are still named.

## 8. Money

**No new price, and no change to what is sent or held today.** The owner pays for the text the model reads through the weights that exist: at most 100,000 characters a file and 200,000 a call in the context, a `read_file` page at the tool's result weight. Parsing costs the owner nothing. Nothing goes to a new vendor.

**Withdrawn from step 1.**

- *PDFs counted by pages.* 4,568 tokens a page is Anthropic's typical figure, not a ceiling, and a few measurements cannot make it one. Native PDFs keep today's byte rule (`metering/prices.ts:13`, `:22-24`; `context.ts:1422-1424`) untouched. The known gap stays and is named: a dense PDF is held below what it costs, and a scan above. It needs its own design after E6.
- *Shrinking every large picture so 1,500 is true.* A 1024×1024 picture passes Claude's formula at 1,369 and costs about 1,659 on a model with OpenAI's 1.62 multiplier (attack; vendor figures unverified). One rule cannot make one constant true on every route. Pictures up to 5 MiB are sent as today.

So the claim "a reading is asked for only where today's code refuses" is now true, and `tests/metering.test.ts` is not touched.

**The one picture rule that remains** is for copies we make (over 5 MiB; GIF). The copy is scaled to satisfy **every** formula E6 verifies for a route the site offers — Claude's `⌈w/28⌉ × ⌈h/28⌉ ≤ 1,500` and OpenAI's patch count × the largest multiplier among offered models ≤ 1,500 — and its encoded bytes are checked against the image and call limits like any picture. A route with no verified formula gets the smallest of them. If a route with a larger multiplier is added, the rule tightens and `version` rises.

**What an owner should know** (README "Agents and runs" and the spec, T9):

- Files that were only named are now read, so replies about them cost what reading them costs. GIFs and photos over 5 MiB count 1,500 each; a made copy has less fine detail than the original.
- A cached reading saves the parse, not the tokens: each page read is input again on every later call of the reply.
- *A 300-page PDF as text.* The context shows its first 100,000 characters. Each `read_file` page is about 3,000 tokens; four pages in one reply, each carried into the calls after it, add about 30,000 input tokens (3,000 × (4+3+2+1)) on top of the context.
- *A 50,000-row sheet.* At about 40 characters a row the reading holds roughly the first 25,000 rows. Reading all of it by tool takes at least 112 pages — 28 replies at four calls each. A question about row 49,000 gets the text's own last line: it was not read.
- An owner's own provider bills upstream separately; the site's debit is capped by the hold as today.

## 9. What people and Agents are told

New reasons — the service's list (`messages/model.ts:276-291`), the model's label (`runtime/context.ts:130-144`) and the page's phrase (`viewmodel.js:693-707`) each gain the same keys:

| Reason | The person's line | When |
|---|---|---|
| `old_office` | 旧版 Office 文件读不了，请另存为 .docx / .xlsx / .pptx 再发 | .doc / .xls / .ppt |
| `scanned_pdf` | PDF 是扫描件，没有可读的文字；换一个能读 PDF 的模型，或者发清楚的照片 | no text on any page |
| `encoding` | 文字编码认不出来，请另存为 UTF-8 再发 | §6 |
| `doc_size` | 文件超过 20 MB，读不了内容 | over the bound |
| `image_pixels` | 图片像素太多，请缩小或截图再发 | over the pixel bound |
| `unreadable` | 文件打不开（可能已损坏或加了密码） | damaged, password, a bound, a crash, two timeouts |
| `reading_pending` | 文件还在读，下一次就能看到 | the reply's wait ran out |
| `image_format` (reworded) | 图片格式看不了，请转成 JPG 或截图再发 | HEIC and the rest |

Who sees what, separately (revision 1 promised more than the code gives):

- **The model, in the context:** a single omitted file is its label alone; an album's file carries the reason when there is room (`runtime/context.ts:245-270`).
- **The model, from a tool:** a fixed sentence — `CANNOT_READ`, `READING_PENDING`, `READING_CUT`.
- **An external Agent:** the same sentences from `read_attachment`.
- **The sender of the covered message:** the one quiet line under the reply, absent when everything counts as shown. An older open page that lacks a new key shows the count without the phrase.

## 10. Dependencies

| Job | Decision |
|---|---|
| Zip container, inflation | **No package.** Our own directory reader and `node:zlib`. `fflate` is dropped: it is in the root manifest only (`package.json:51`), not in the service's lock that the image installs (`app/deploy/Dockerfile:19-20`, `:32-33`), and its whole-archive calls are under an advisory (attack; unverified) |
| XML, Office walks | **No package.** A token reader and three walks, in the child. E2 decides whether they read real files well enough; the exit is `mammoth` for .docx **inside the same child and under the same visibility tests** |
| Encoding guess | `chardet` 2.2.0 (MIT), pinned in the **service** lock; decoding by Node's `TextDecoder` (`iconv-lite` only if E4 shows an encoding missing, and only with strict failure) |
| PDF text | `unpdf` 3.0.0 (MIT) with its bundled pdf.js (Apache-2.0) — **waits for the owner's licence answer** (§12). No separate `pdfjs-dist`, no canvas |
| Pictures | `sharp` 0.35.6, already installed. Its Linux libvips is LGPL (attack, from the service lock): the existing approval is recorded apart from this step |
| Not taken | `officeparser` (brings PDF and OCR engines), `tesseract.js`, `@napi-rs/canvas`, `read-excel-file`, `word-extractor`, npm `xlsx`, `jschardet`, `libheif-js` |

E1 runs on the proposed **service** lock: resolved versions, install hooks, transitive licences, bundled native or WASM parts, advisories — before anything is installed.

## 11. Revision 2 — each attack item → accepted / rejected

| # | Attack item | | How it is closed |
|---|---|---|---|
| 1 | The three readers have different contracts | **Accepted** | §1: the table of three, and `representationOf` used by each; allowances stay each reader's own |
| 2 | "Only where refusal happens" cannot implement the design | **Accepted** | The two things that needed selection before admission (pixel rule on small photos, PDF pages) are withdrawn (§8); `budget` and `call_bytes` added for PDFs (§1); `no_vision` still skips before lookup |
| 3 | "Today" overstates MIME handling (SHOULD) | **Accepted** | §6 corrections |
| 4 | Existing limits correctly quoted, but not a parser budget (NOTE) | **Accepted** | §4: the child's memory is added to the service's, not taken from the replies' |
| 5 | Failure explanation has a narrower audience (SHOULD) | **Accepted** | §9, per audience |
| 6 | A worker cannot guarantee a crash kills only it | **Accepted** | §4: a child process per file, OS memory limit, kill deadline, bounded output, empty environment, and a start-up gate that turns extraction off where the limit does not bite |
| 7 | Bound work before allocation | **Accepted** | §5: every row says where it is counted; own streaming readers; relationships internal and expected only; duplicate parts refused; stored size before any fetch; unknown types from the existing 4 KiB probe |
| 8 | 15 s per parse does not bound the first reply | **Accepted** | §2: one `ReadingWait` for both passes of `buildContext`; tools one deadline per call; `reading_pending`; refusal, timeout and outage kept apart |
| 9 | Two writers, one row ≠ one parse | **Accepted** | §3: slot, then claim with a lease, then bytes; publication conditional on the claim; transient failures delete the claim; a new version can take an old row; eviction caps retained bytes |
| 10 | A bare id beside a `Downloadable` is unsafe | **Accepted** | §3: the reading is a join in `findDownloadable`; no function takes an id; a cold read re-runs the scoped lookup after the wait |
| 11 | External parity fails at the hand-off | **Accepted** | §7: representation's kind and MIME in `Offered` and in the ledger; MCP serves the offered kind only; old tokens by today's rule |
| 12 | Errands need an explicit negative rule | **Accepted** | §7, and T7's warm-cache test |
| 13 | The deletion path cannot retire files that get readings | **Accepted** | §3: a trigger holds the key on every delete or replacement; sweep test extended; Down in SQL; contract for `person.erase` and restore |
| 14 | Code-only exceptions do not prove content-free logs | **Accepted** | §4: stderr discarded, fixed header fields only; canary test in T2 |
| 15 | Worked examples for repeated reads | **Accepted** | §8 |
| 16 | 4,568 a page is not a ceiling | **Accepted** — by withdrawing the change | §8. *Rejected in part:* carrying page counts into native delivery is not done in step 1; native PDFs stay on today's byte rule, with the gap named |
| 17 | The picture rule has a counterexample | **Accepted** | §8: no rule imposed on pictures sent today; copies satisfy every verified formula; owners told |
| 18 | T7 cannot pass its pins unchanged | **Accepted** | T7: the 288-byte wording baseline is changed on purpose, the equal-bytes invariant kept; statement checks per scenario |
| 19 | Visible content as the default for Office | **Accepted** | §6, item by item; formulas, notes, hidden sheets and their names out; no broader mode |
| 20 | How a cell becomes a trustworthy answer (SHOULD) | **Accepted** | §6 "Spreadsheets"; exact outputs in T3 |
| 21 | Store truncation as data | **Accepted** | `complete` on the row, the last line in the text, each reader's handling (§6) |
| 22 | A strict decode can still be wrong | **Accepted** | §6 "Encodings": one decision per file, stored; streaming decode; refuse when ambiguous or short; independent corpus in E4 |
| 23 | GIF and HEIC delivery said exactly (SHOULD) | **Accepted** | §6 |
| 24 | A versioned dependency decision; `fflate` | **Accepted** | §10: zip and XML need no package; `fflate` dropped; E1 on the service lock |
| 25 | `unpdf` / pdf.js, `sharp` records | **Accepted** | §10, E1; PDF behind the licence answer |
| 26 | `mammoth` / `read-excel-file` claim unsupported (SHOULD) | **Accepted** | The "must inflate twice" claim is removed; `mammoth` is only an exit, under the same tests |
| 27 | E5 can pass while the service dies; T7 while a warm cache leaks | **Accepted** | T2 measures the service, not the parser; T1/T7 warm first and then deny |

## 12. Plan

**Experiments** (scratch directory outside the tree; none ships). They validate; they do not gate the tasks that do not name them.

- **E1** licences, install hooks and advisories on the proposed service lock (`chardet`, `unpdf`).
- **E2** about 30 real files (Office, WPS, LibreOffice, Google, Numbers; Chinese and Japanese), each with a **private canary** in every place §6 leaves out, compared against output a sender approved.
- **E3** in the deployment image: what sharp decodes (a real HEIC, an AVIF, an animated GIF, a 40 MP JPEG and PNG); peak memory of the picture job.
- **E4** `TextDecoder` for the four encodings on the deployment's Node; `chardet`'s margin tuned on one corpus and scored on another, a wrong *accepted* decode counted as a failure.
- **E5** in the deployment image: which `ulimit` kills an `ArrayBuffer` allocation without stopping Node from starting, and the figure; the permission flags; spawn time; pdf.js's text-only options; a 20 MiB PDF's text against 15 s.
- **E6** reported input tokens of a rule-sized copy on each offered route and detail mode; fixes the picture rule's multiplier.

**Tasks, in order, tests first.** Each ends with `tests/errands-b-quiet.test.ts` green and unchanged.

- **T1 — the record.** `tests/migration-121-attachment-readings.test.ts`, `tests/attachment-readings.test.ts`: the trigger holds the key when a **sent** attachment row is deleted, when the reading is replaced, on Down; the sweep keeps a referenced key and deletes a held one; two independent `Db` handles claim one file — one claim, one publication; an expired lease is taken over; a late failure does not overwrite `ready`; publication after the row was deleted writes nothing and leaves the blob held; eviction over the cap; `findDownloadable(withReading)` returns the reading only for a reader who may see the file, in each of: pre-join, left and rejoined, past `upTo`, own-to-social, another social conversation; no export of `readings.ts` accepts a string id (a type-level test). → `migrations/121_attachment_readings.sql`, `attachments/readings.ts`, `attachments/store.ts` (`Downloadable.id`, `withReading`), `attachments/pending.ts`, `attachments/sweeper.ts`, `config.ts` (`READING_STORE_MAX_BYTES`).
- **T2 — the child and the gate.** `tests/reading-child.test.ts`, fixtures made by `tests/helpers/reading-bombs.ts` (generated, not committed): a job that allocates past the limit dies and the service answers a health request and an unrelated reply meanwhile; a job that never ends is killed at 15 s and reaped; output over 4 MB is cut and killed; a child that prints a canary to stderr and in an unknown `code` leaves it in no log, row or trace; with the gate failing, extraction is off; a rejected 1 GiB binary costs a 4,096-byte read. → `attachments/reading/child.ts`, `attachments/reading/spawn.ts` (slot, stream in, header out, kill, gate), `server.ts` (the gate at start), `app/deploy/README.md` (the memory figure).
- **T3 — containers.** `tests/reading-zip.test.ts`, `tests/reading-xml.test.ts`, each bound of §5 with a file one past it. → `attachments/reading/zip.ts`, `attachments/reading/xml.ts`.
- **T4 — Office text.** `tests/reading-office.test.ts`: exact text for a small docx, xlsx and pptx; every row of §6's visibility table with a canary that must be absent; the spreadsheet cases (sparse cell at `XFD1048576`, merge, 1900 and 1904 dates, serial 60, time-only, duration, leading zeros, a formula with no saved value, a tab inside a cell); a sheet cut at 1,000,000 characters ends with its last line and `complete = false`. → `attachments/reading/docx.ts`, `xlsx.ts`, `pptx.ts`.
- **T5 — encodings.** `tests/reading-encoding.test.ts`: each encoding; an ambiguous short file and a mixed file refused; a long ASCII head then GBK gives the same `from` positions before and after; a character split at 4 MB; a UTF-8 file makes no reading. → `attachments/reading/encoding.ts`.
- **T6 — pictures.** `tests/reading-image.test.ts`: a 4 MB JPEG is sent byte for byte with no reading; a 6 MB photo and a GIF give a WebP inside the rule, upright, no metadata, labelled first frame; the 1024×1024 case is inside every formula; over the pixel bound refused from the header; HEIC named. → `attachments/reading/image.ts`, `attachments/reencode.ts` (a `forModel` beside `reencodeImage`).
- **T7 — the three readers and the hand-off.** `tests/representation.test.ts` (the contract's table, pure); then `tests/context.test.ts`, `tests/context-album.test.ts`, `tests/tools-file.test.ts`, `tests/social-tools.test.ts`, `tests/external/view.test.ts`, `tests/external/view-parity.test.ts`, `tests/external/run-token.test.ts`, `tests/albums-errands.test.ts`: a docx is text in the context, paged by `read_file`, served by `read_attachment`; ten slow files cost one 15 s wait and the rest are `reading_pending`; a cut reading ends `next: null`, `READING_CUT`, `total: null`; **warm the cache with an authorised reader, then** assert nothing reaches a pre-join member, a reader past `heardTo`, the own-conversation tool for a social file, a forged or unoffered MCP ref, an `owner_words` run, and every errand loader (no text, no ref, zero child starts); revoke or erase while two service instances wait — one parse start, no row afterwards, the blob swept; the MCP serves kind and MIME as offered, for inline and envelope-demoted text, a resumed session and an old token. Statement counts before and after for: a UTF-8 file, a small photo, a warm reading, a cold one, a denied file. `tests/coverage-record.test.ts:626-634`, `tests/tool-wording-base.test.ts` and the `multiattach-step0-golden` snapshot: the wording baseline is replaced on purpose (「图片读不了」; both specs equal in bytes at the new count; reservation equal at every ratio). → `attachments/representation.ts`, `agents/context.ts` (`show`, `buildContext`'s `ReadingWait`), `agents/tools/file.ts`, `mcp/server.ts` (`readAttachment`), `agents/external/view.ts` (`Offered`), `agents/external/hub.ts` and `agents/external/tokens.ts` (the ledger's `offered`), `messages/model.ts` and `agents/runtime/context.ts` (reasons).
- **T8 — PDF** (only after the owner's answer). `tests/reading-pdf.test.ts`: text per page; a mixed scan marks its empty pages; a scan gives `scanned_pdf`; a password file `unreadable`; an annotation canary absent; a native PDF on a PDF model is sent and held exactly as before. → `attachments/reading/pdf.ts`.
- **T9 — the page and the words.** `app/web/src/data/viewmodel.js` phrases with their unit test; one e2e beside `app/web/e2e/albums.spec.mjs` (send a docx and ask; send a .doc and read the line); README "Agents and runs", spec 6.5, the owner's notes of §8.

**Acceptance: a bomb per format.** All run in T2's harness against the real child, in the deployment image, with an unrelated reply and a health request in flight; each must end with the stated code, the child gone, the service's peak memory within its budget, and both bystanders answered in time.

| Format | The bomb | Must end as |
|---|---|---|
| .docx | `word/document.xml` of 20 KiB that inflates past 100 MiB; a second whose declared size lies | `unreadable`, stopped at the declared-size check / at the counted byte |
| .xlsx | 2,000,000 shared strings; a sheet whose only cell is `XFD1048576`; a sheet of 5,000,000 empty rows | cut reading with `[未读出]`; one cell read; `unreadable` or cut, inside 15 s |
| .pptx | 65,537 entries; a slide relationship pointing at itself and at an external target | `unreadable`; the target never opened |
| Any OOXML | `<!DOCTYPE` with nested entities; depth 257; one tag of 1 MB | `unreadable`, at the first such token |
| PDF | a page tree that reuses one node for a million pages; a stream that inflates to gigabytes | cut reading or `unreadable`; killed by the limit or the deadline at worst |
| Text | a 1 GiB file of GBK | 4 MB fetched, never more |
| Picture | a PNG whose header says 50,000 × 50,000; a GIF of 100,000 frames | `image_pixels` before decoding; one frame |
| Any | an unknown 1 GiB binary | `not_text` after 4,096 bytes |

**Risks most likely to bite.**

1. **The OS limit and V8.** If no `ulimit` both lets Node start and kills a buffer allocation, the gate keeps extraction off in production until E5 finds one (a container-level limit on a sidecar is the fallback, and a different deployment).
2. **Our own Office reader against real files** — WPS and Google exports, text boxes, odd date formats; and the off-slide rule. E2, and the `mammoth` exit.
3. **A wrong encoding accepted** on a short file. Refusing when short or close; E4's second corpus.
4. **The first reply.** One child at a time means a first turn with several large files shows some as "还在读". Measured in E5; a second child only if measured, and then the memory figure doubles.
5. **The wording change** moves a reservation every request makes. T7 keeps the equal-bytes invariant and names the three pinned files.

**Left out (later steps):** native PDFs counted by pages; a per-route rule for pictures sent today; OCR; pictures inside documents; formulas, notes and comments behind a sender's choice; audio and video; producing files; zip, rar, 7z; .doc / .xls / .ppt; ODT, RTF as documents, EPUB, Pages, Numbers, Keynote; HEIC; TIFF and AVIF; all frames of a GIF; search inside extracted text; extraction at upload.

**One question that is the owner's** (unchanged). The approval of 2026-12-09 says MIT/BSD only. PDF text needs pdf.js, Apache-2.0 (as `sharp`, already installed, is); `unpdf` itself is MIT; E1 may find ISC deep in the tree. **Is Apache-2.0 (and ISC, if found) allowed for these?** Everything except T8 proceeds without the answer; with a "no", PDFs stay as today.
