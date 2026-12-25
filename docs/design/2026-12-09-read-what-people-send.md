# Files, first slice: `read_file` reads Word, Excel, PowerPoint and old-encoding text (2026-12-09) — REVISION 3

Design only. Research: `docs/research/2026-12-09-model-file-support.md` (R). Rejections: `.superpowers/sdd/2026-11-22-polish/filesdesign-attack-codex.md` (A1), `filesdesign-attack2-codex.md` (A2). Code read at `115e0263`; paths are under `app/service/src/` unless they start with `app/` or `docs/`. "Unverified" = not checked here (nothing run or installed).
**Status, 2026-12-19:** built and shipped (see `app/service/src/agents/tools/file.ts`).

## 0. What revision 3 is

Every open finding of A2 lives in something revision 2 added: one contract for three readers, a stored reading with claims, converted pictures. Revision 3 has none of them.

**In:** `.docx`, `.xlsx`, `.pptx`, and text files in GBK/GB18030, Big5, Shift_JIS or EUC-KR — **only through `read_file`, when the Agent asks for that file**.

**The negative rules, each said once:**

1. **The context passes do not extract.** `show()` (`agents/context.ts:1428-1449`) is not touched: such a file appears as today (its number, name and label). No estimate, price, limit or wording of an existing kind changes — pictures, GIF, HEIC and PDF included.
2. **External Agents do not get it.** `mcp/server.ts` `read_attachment` is not touched.
3. **Errands do not get it.** No errand loader calls it, and the errand answer already has no `read_file` (`agents/tools/index.ts:312`).
4. **Nothing is stored.** No table, migration, blob, claim, trigger, or in-memory copy between calls. Every call extracts again, and the process that did it is gone before the tool answers — so nothing can outlive an authorisation, a deletion, an erasure or a failure.

## 1. The call

`readFile` (`agents/tools/file.ts:89`) keeps its order. New steps are marked **new**.

1. The file number, `from`, and the authorisation (`findDownloadable` with the caller's scope, `file.ts:99-101`) — unchanged, before any byte is read. Inline pictures and PDFs are refused as today (`file.ts:102`).
2. Today's UTF-8 read (`file.ts:104-108`) — unchanged. **A file that reads as UTF-8 today never starts a child.**
3. **New**, only where today's code answers `CANNOT_READ` at `file.ts:109`: the bytes already probed decide.
   - starts `PK\x03\x04` and `found.size` ≤ 20 MiB (`CALL_ATTACHMENT_MAX_BYTES`, `runtime/context.ts:39`) → an Office job; larger → *too big*, the blob is not opened again;
   - starts with the OLE signature (`.doc/.xls/.ppt`) → *old Office format*; nothing is parsed;
   - anything else → a text job on the first 4 MB only (`FILE_READ_MAX_CHARS` × `UTF8_MAX_BYTES_PER_CHAR`, the arithmetic of `file.ts:105-106`), whatever the file's size.
4. **New:** take the one child slot (§3). A call that waited repeats step 1's statement first: a caller who lost access meanwhile gets `FILE_NOT_SEEN` and no child.
5. **New:** the child gets the job (`kind`, `from`, `chars` = `from + 3 × resultMaxWeight + 1`, as `file.ts:105`) and the bytes on stdin. It answers one header line (`ok`, `end` = the text really ended, or `code`) and **only the characters `[from, chars)`**, about 36 KB at most, and stops extracting there.
6. The existing page fitting, mark removal, `plant` and credit (`file.ts:118-140`) run on that text. `total` is credited only when the header says `end`; a text stopped by a bound credits `total: null` and carries a note that the rest was not read.

Which format it is follows the parts the zip names (`word/document.xml`, `xl/workbook.xml`, `ppt/presentation.xml`), never the stored type or the name. A zip with none of them: *not a readable document*.

**Paging without a store.** `from` counts characters of the extracted text. The same bytes and code give the same text, so pages line up; a deploy between two pages may shift them.

**The tool's wording.** Both descriptions (`file.ts:39-63`) say that Word, Excel and PPT files can be read, stay equal in bytes, and the pin in `app/service/tests/coverage-record.test.ts:626-634` is updated on purpose. Only this tells the model it may ask (the context label still says "not text"); whether models ask is observed after release, not promised.

## 2. What it costs, honestly

Existing limits bound everything below: a reply makes at most **4** `read_file` calls (`config.ts:521`) in at most 8 tool rounds (`:518`); a reply caused by someone other than the owner makes **1** tool call in all (`:610`); a page is at most **3,000** weight of JSON (`:523`) — about 9,000 ASCII characters or 3,000 Chinese ones.

So one call costs at most 15 s of one core and one reply at most 60 core-seconds; memory beside the service is one child's limit (§3), as one child runs at a time.

The repeated work: page *k* re-extracts everything before it. Reading a whole 1,000,000-character ASCII workbook takes at least 112 pages (28 replies) and extracts about 56 million characters in all where a cache would extract 1 million — roughly **56 times** the parsing; Chinese text needs about 334 pages. A workbook also reads its whole shared-strings table on every call, even for page 1. What the owner pays the model is unchanged: each page is input again in every later call of the reply (A1).

**When a cache becomes worth adding:** when a week of logs (one line per child) shows that extractions of an attachment already extracted that day take more than half of all child seconds **and** the median extraction is over 2 s. Below that, a cache's rules cost more than the CPU they save.

## 3. Containment — decided

**What the child is.** A fresh `node` process per call, started by the service through `sh`:

```
sh -c 'ulimit -v <KiB> && ulimit -t 20 && ulimit -f 0 && exec "$0" "$@"' \
  <process.execPath> --max-old-space-size=256 --permission --allow-fs-read=<dist>,<node_modules> \
  <absolute path>/dist/attachments/reading/child.js
```

| | |
|---|---|
| OS limit | `RLIMIT_AS` (`ulimit -v`): a ceiling on address space, therefore on resident memory too. Target 1 GiB; T1 fixes the figure (the smallest at which the known-good job passes 100 times, plus 256 MiB). `-t 20` is CPU seconds; `-f 0` forbids writing files. `--max-old-space-size` is only the earlier, cleaner failure: buffers live outside the V8 heap (A1) |
| Environment | `env: {}` — no database address, keys or blob store. Working directory `/`. stdin = the file, stdout = header + page, **stderr ignored**, so a parser's warning that quotes the document goes nowhere |
| Network | No OS isolation: the image gives the unprivileged `node` user none (unverified). What holds: the child's code opens no socket and holds no credential or address, and its parsers are JavaScript reading data. Node's permission flags deny child processes, workers, native addons and file reads outside the two paths (on Node 24: unverified, T1), but Node calls them no boundary against hostile code and they do not cover the network. A parser bug that runs attacker code could reach the network, without secrets. Accepted for this slice |
| Time | `SIGKILL` 15 s after spawn (the figure of `BLOB_READ_TIMEOUT_MS`, `agents/context.ts:78`) or when the tool call's signal aborts. The slot is freed on `exit` |
| How many | **One at a time** per service process; at most 4 calls wait, and a call that finds 4 waiting is answered *busy* at once. Worst case for one call: 5 × 15 s = 75 s |
| Parent trusts nothing | Output is cut at 64 KB from byte zero; the text must pass `fileText` (`runtime/context.ts:385`); an unknown `code` becomes *could not be read*. Logged: `{attachmentId, code, ms}` only. No pool: no process sees two files |

**The start-up check, and failing closed.** At start the service runs three steps with the real launcher; the feature is on only if all three pass:

1. a known-good job (a tiny built-in .docx) returns its expected text — **the child starts** and its modules load under the limit;
2. the child reports its limit from `/proc/self/limits` and it equals what was asked — **the limit is in force**;
3. only then, a job allocating the limit plus 128 MiB in two halves (since 2026-12-25; in 64 MiB steps before, which left what remained to answer with to chance) must be refused — bounded by the limit step 2 just verified, so the check cannot exhaust the container.

Step 1 failing is "the child failed to start"; step 2 or 3, "the limit does not work". Each is logged as such and leaves the feature **off**: `read_file` answers these files as today. Windows (where development runs) and macOS have no such limit: off there. Tests may opt in with `READING_UNBOUNDED=1`, which `NODE_ENV=production` refuses.

**The production container, from the repository.** `app/deploy/Dockerfile`: `node:24-slim` (`:26`), `NODE_ENV=production` (`:27`), production dependencies from the **service** lock (`:32-33`), the build in `/app/service/dist` (`:34`), `USER node` (`:40`), started through `sh -c` (`:46`) — so `sh` exists and the child is `/app/service/dist/attachments/reading/child.js`. Unverified until T1: that this `sh` honours `ulimit -v` and Node 24 starts under 1 GiB. **Not in the repository:** how this image is deployed and its container's memory — `.railway/railway.ts:14` builds the *root* `Dockerfile`, a different program (`Dockerfile:22`), one replica, no memory setting. T1 records the real figure; a container that cannot spare the child's limit keeps the feature off.

## 4. Bounds, each counted before the allocation it limits

The child counts first, with code of ours that builds nothing; a library gets a file only after it passed.

| Bound | Number | Counted |
|---|---|---|
| Stored size (Office); bytes of a text file | 20 MiB; 4 MB prefix | by the parent (§1 step 3) |
| Zip entries | 10,000 | from the end-of-directory record, before the directory is walked. Zip64, encryption, a method other than stored/deflate, a duplicate name: refused |
| Inflated bytes, declared | 100 MiB over all entries | from the directory, before anything is inflated |
| Inflated bytes, actual | each entry ≤ its declared size | streamed through `node:zlib` in 64 KiB chunks, counted and discarded; stops at the first excess |
| XML depth; one tag | 256; 64 KiB | by a counting scanner over that same stream. `<!DOCTYPE` or `<!ENTITY` anywhere: refused |
| Rows; cells of a workbook | 200,000; 2,000,000 | by the same scanner, before the library sees the sheet |
| Emitted characters | 1,000,000 (`FILE_READ_MAX_CHARS`) | before each write |

So every entry is inflated twice (time unverified, T3). A library's own structures for a file that passed are bounded by §3 alone. A workbook over the row or cell bound is refused whole: honest files that large exist and are turned away in this slice.

## 5. What is extracted: visible content only

**Said once: tracked deletions, comments, hidden sheets, hidden rows and columns, hidden slides, speaker notes, formulas, and values a cell's format displays as blank are NOT extracted. The model gets what the sender sees on the saved page, nothing else.** Nor are document properties, headers and footers, embedded files or pictures. The first page notes that only visible text was read, whether or not anything was left out.

- **Word:** paragraphs and table rows as lines; tracked insertions count as visible.
- **Excel:** `## <sheet name>` per visible sheet, then one line per non-empty visible row: its row number, then cells separated by tabs (a tab, line break or backslash inside a cell written `\t`, `\n`, `\\`). Values as last saved, numbers as the sheet shows them (2026-12-23: `19.99`, not the stored `19.989999999999998`; `12,000.00`, `15%`; `attachments/reading/number-format.ts`); dates in ISO form. Our scanner reads sheet visibility from `xl/workbook.xml`; a hidden sheet is never asked of the library, named or counted.
- **PowerPoint:** `## 第 N 页` per shown slide in deck order, then its text. Notes, comments, masters and layouts are never opened.
- **Old encodings:** `chardet` scores the 4 MB prefix; a candidate counts only if it is GB18030/GBK, Big5, Shift_JIS or EUC-KR, the whole prefix decodes with `TextDecoder(…, {fatal: true})` (dropping only a character split at the cut), and the result passes `fileText`. No candidate, or two that both decode and score within T5's margin: refused, never guessed. The decision uses the same prefix whatever `from` is, so every page gets the same decoding. A file that starts in ASCII is read by today's path until a page meets other bytes; the child's text has the same characters at the same positions.

**The gate per format:** T4's fixture for each format holds a unique canary string in every hidden place above. A format whose output contains any canary does not ship and stays refused as today.

## 6. What the model is told when it fails

The tool answers `{ error }` with one plain fact; the model tells the person in its own words. No fixed sentence for the person, nothing added to the person-facing reason lists or the page. The facts: *too big to read* · *took too long to read* · *damaged or password-protected* · *old Office format; a .docx/.xlsx/.pptx copy can be read* · *encoding not recognised; a UTF-8 copy can be read* · *not a readable document* · *busy, try again* · *could not be read right now* (a failure of ours: the child's start, a shutdown, the blob store). The last two say nothing about the file; nothing is stored, so the next call tries again and a failure of ours cannot mark a good file unreadable (A2).

**The reply's time: no new deadline.** A tool call is abandoned at `AGENT_RUN_TIMEOUT_MS`, 120 s (`config.ts:1266`; `agents/runtime/worker.ts:459`), and a reply's tool rounds end at `TOOLS.runTimeoutMs`, 300 s (`config.ts:524`; `worker.ts:784`, `:460`). One call's 75 s worst case is inside the first; four of them meet the second, which ends the reply as it does today.

## 7. Libraries

Versions, licences and dates from R §C4; native code and scripts from A1's reading of the tagged manifests. All go in the **service** lock, the one the image installs.

| Format | Package | Licence | Last release | Native code | Install scripts |
|---|---|---|---|---|---|
| .docx | `mammoth` 1.13.1 (`extractRawText`) | BSD-2-Clause | 2026-12-05 | none (JS; uses `jszip`, `@xmldom/xmldom`) | none for a consumer (a `prepare` build only) |
| .xlsx | `read-excel-file` 9.3.25 | MIT | 2026-12-07 | none (JS; Node's own zlib through `unzipper-esm`, SAX) | **unverified** |
| .pptx | none taken: R's only candidate, `officeparser` 8.9.0 (MIT, 2026-11-18), brings pdf.js and OCR with a `postinstall` and WASM (A1). Instead ~100 lines of ours over `@xmldom/xmldom`, already in mammoth's tree | MIT (**unverified**, not in R) | **unverified** | none | **unverified** |
| Old encodings | `chardet` 2.2.0 to detect; Node's `TextDecoder` to decode (`iconv-lite` not taken: it substitutes instead of failing) | MIT | 2026-06-20 | none | none for a consumer |

Unverified for all: transitive licences, advisories on the resolved versions (T2); whether mammoth and read-excel-file leave out every hidden item and give dates and saved values as §5 needs (T4).

## 8. Tasks, in order — each writes its tests first

Test files are under `app/service/tests/`.

**T1 — the child and its start-up check.** Tests `reading-launch.test.ts`: the three steps pass under the limit; a wrong script path reports "failed to start", not "limit works"; no limit → off; `READING_UNBOUNDED` refused in production; the child's environment is empty; kill at 15 s and on abort; with one running and 4 waiting, the next call is *busy*. Code `attachments/reading/launch.ts`, `gate.ts`, `child.ts`. Run in the image of `app/deploy/Dockerfile`; record `ulimit -v`, the permission flags, the `RLIMIT_AS` figure, the container's memory.

**T2 — the lock, before any install.** On a proposed `app/service/package-lock.json`: resolved versions, install hooks, transitive licences, native or WASM parts, advisories. A failure stops that format only.

**T3 — counting, and a bomb per format.** Tests `reading-bounds.test.ts`, fixtures generated by `fixtures/reading/make.ts` (no binaries checked in): a .docx whose `document.xml` declares 1 KiB and inflates to 1 GiB, and one declaring 1 GiB honestly; an .xlsx with a million empty rows; a .pptx slide nested 100,000 deep; also 20,000 entries, a `<!DOCTYPE>` entity expansion, a 30 MiB shared-strings table, a 1 GiB text file (4 MB read). Each asserts the plain reason, the child gone within 15 s, peak memory under the limit, no library called. Code `attachments/reading/zip.ts`, `scan.ts`.

**T4 — the three formats and their canaries.** Tests `reading-office.test.ts`: exact expected text for one honest file per format; the canary fixture (§5) yields no canary; pages 1..n joined equal the whole text; a cut text credits `total: null`. Code `attachments/reading/docx.ts`, `xlsx.ts`, `pptx.ts`.

**T5 — encodings.** Tests `reading-encoding.test.ts`: each of the four; short inputs valid under two are refused; a long ASCII header then GBK keeps its positions; a character split at 4 MB; a binary file is *not a readable document*. The margin is tuned on one corpus and scored on another; a wrong accepted decode is a failure. Code `attachments/reading/text.ts`.

**T6 — into `read_file`, and the negative rules.** `tools-file.test.ts` (each fact of §6; a UTF-8 file starts no child; access lost while waiting → `FILE_NOT_SEEN`, no child); `social-tools.test.ts` (scope unchanged for the new kinds); `coverage-record.test.ts` (the wording pin); `errands-b-quiet.test.ts`, `albums-errands.test.ts` (no child for an errand); `external/run-token.test.ts` (`read_attachment` on a .docx answers as today); a context test that a .docx is labelled as today with no child. A fixture's canary appears in no log line and no row. Code `agents/tools/file.ts` only.

**T7 — survival, in the image.** With T3's bombs in a loop: `/api/health` and an unrelated reply finish inside their own limits; the service's memory returns to baseline.

## 9. Left for later slices

- PDF text for models without PDF input.
- Pictures: large photos, GIF, HEIC.
- The context showing extracted text without being asked.
- External Agents (`read_attachment`) and errands.
- A cache, under §2's condition.