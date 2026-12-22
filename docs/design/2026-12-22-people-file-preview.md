# A preview under the files people send — step 1 of 2

Owner, 2026-12-22: 「两种都做」 — (1) the opening of a file shown under its card in the chat, as under a file an Agent made; (2) later, a
tap on the card opens the whole file inside the app. This page is step 1. Step 2 gets its own page.

## What a person sees

Somebody sends 报价.xlsx, 方案.docx, 路演.pptx or 笔记.txt. Under the file's card, with no tap:

- a workbook: the first sheet's first row as the titles and the next 5 rows, at most 6 columns — the table an Agent's workbook shows today;
- a Word file, slides, a text file: its first line as the title and the next 3 lines — the block an Agent's document shows today.

A PDF, a file the reader cannot read (encrypted, damaged, too big, an old .doc/.xls), and any file while the reader is busy or off: the
card alone, as today. No message, no spinner, no retry: a preview is a convenience and its absence says nothing.

## How (the simplest thing that reuses what exists)

1. **When**: in the upload request, after the bytes are stored and before the attachment row is inserted (`attachments/routes.ts` `acceptUpload`; see the changes below).
   The file is not in any message yet, so the preview is in the row before anybody can be shown the message: no later push, no
   "attachment changed" event, no job table. The upload answer waits for it at most `PREVIEW_WAIT_MS` (2 s); past that the upload
   answers and the preview is dropped (the child is stopped by the request's own abort signal).
2. **With what**: the sandboxed reading child, the only parser of people's files (design 2026-12-09), through `extract` — the same call
   `read_file` makes — asking for the first `PREVIEW_CHARS` (8,000) characters. UTF-8 text is read in-process by `fileText`, as `read_file`
   does. Nothing new parses a person's file.
3. **Without starving Agents**: the child runs one at a time per process and `read_file` queues behind it (4 waiting, then BUSY). A preview
   never queues: `takeSlotNow()` gives the slot only if it is free with nobody waiting; otherwise no preview. An Agent's `read_file`
   arriving while a preview runs stops the preview and takes its place.
4. **From text to a preview** (`attachments/reading/preview.ts`, pure, no I/O): the reader's text is `## <sheet>` then one line a row
   (row number, tab, cells by tab, `\t` `\n` `\\` escaped) for a workbook; lines for a document; `## 第 N 页` then lines for slides.
   - workbook → `{ columns, rows }` from the first sheet's first non-empty row and the next 5, cut to 6 columns and 40 characters a cell
     (the constants of `making/table.ts`, imported, not copied). `rowCount` and `columnCount` are given only when the reader reached the
     end of the file within the page and the workbook has one sheet; otherwise they are left out (they become optional in the wire schema and the web
     draws its 「共 N 行」 line only when they are there).
   - document, slides, text → `{ title, lines }`: the first non-empty line (a `## 第 N 页` line is skipped) and the next 3 non-empty lines,
     each cut to 60 characters (`making/document.ts`' constants). No `pages`.
   - nothing usable (no rows, no lines) → no preview.
5. **Stored** in `attachments.preview` (column of migration 160) by the row's own INSERT; `made` stays null (a row with `made` is an Agent's file to
   `read_file`). No migration.
6. **Served**: `messages/read.ts` `toWireForReaders` asks `previewsOf` for file messages' attachments too and puts `preview` on
   `attachment` and `attachments[]` (the album's compatibility first file kept the same as `attachments[0]`). `wireAttachmentSchema`
   already allows it.
7. **Drawn**: web `attachmentView` carries the preview (through the existing `tablePreviewOf` / `documentPreviewOf`, which drop a shape
   the service does not send); `SentFile` draws it for album files and Agent files alike, and the single-file branch of `Body` draws it
   under `FileCard`. Video, audio, pictures and SVG are untouched.

## Changed after the design review (Codex, `.work/reviews/rev-preview-design.md`: 8 findings, all taken; none added a rule, a table or an event)

- **Before the row, not after it** (findings 1, 2): the preview is made after the bytes are stored and BEFORE `insertAttachment`, outside
  its transaction, and goes into that one INSERT. No second UPDATE, no late write, and a preview that fails cannot reach the cleanup that
  deletes a stored file: the whole step is wrapped so that any error or the deadline means "no preview" and nothing else.
- **One deadline** (2): one `AbortController`, 2 s, covers reading the bytes back and the child; when it fires both stop.
- **Counts are optional in every layer** (3): the stored shape check (`making/store.ts` `isPreview`), the TypeScript type, the wire schema
  and the web's `tablePreviewOf`. A person's workbook never carries counts (simpler than "only when the end was reached").
- **The child says what it read** (4): its header gains `kind: "docx" | "xlsx" | "pptx" | "text"`; the parent builds a table only for
  `xlsx`. The upload's stored mime is not used to choose.
- **An Agent's read comes first** (5): a running preview is disposable. `takeSlot` (the Agents' path), finding the slot held by a
  preview, aborts it and takes the slot as if it were free; the queue of 4 is the Agents' alone, as today.
- **The table's width is the widest of the rows kept** (6), the title row padded with empty titles (a merged heading in A1 over a table
  in A2:F6 no longer cuts every row to one cell). Values are shown as the reader gives them: since 2026-12-23 as the sheet
  shows them (15%, 12,000.00), before that as the file stores them (0.15, 12000).
- **The same byte selection as `read_file`** (7): the whole file for Office (refused over 20 MiB, as `readOther`), the head for text; a
  UTF-8 text is cut to the characters `fileText` returned, without its 「…（已截断）」 mark. The shared part of `readOther` is extracted
  and called by both, not copied.
- **One place draws a preview** (8): `SentFile`; the copy beside the Agent's files in `Body` is removed. `document.ts` exports its
  shortening helper.

## What it costs

One child start per uploaded Office or old-encoding text file (tens of milliseconds for ordinary files; bounded by 2 s, 256 MB heap, the
child's limits as today). No model call, no judge call, no points. Storage: a few hundred bytes of JSON a file.

## What a reader may see

The preview is made from the file and stored on its row: whoever may be shown the message may fetch the file already
(`findDownloadable`), and the preview travels only inside that message's wire. Recall and removal delete the row, and the preview with
it. Unsent uploads are never served. The preview text passed `stripUnsafeText` in the child and is drawn as text by React.
Nothing of it is logged: one counter-style log line (`file_preview`, outcome: made | none | busy | off | slow | failed, kind) and no name or text.

## Not in step 1

- PDFs (nothing in the service reads a PDF's text; step 2 shows them whole).
- Files sent before this ships (no backfill), files an external Agent or the MCP server uploads through other routes, and previews for
  the Agent's context (the Agent reads with `read_file` as before).
- A preview that arrives after the message (reader busy or slow): the card stays without one.
- Development machines where reading is off (Windows, macOS without `READING_UNBOUNDED=1`): no previews there.

## Tests

- `preview.ts`: workbook text → table (escapes, empty leading rows, > 6 columns, long cells, two sheets → no counts, not at end → no counts);
  document, slides, text → title and lines; empty → null.
- upload: an .xlsx and a .docx uploaded on a machine where reading is on get a preview on the row; a PDF, an encrypted file and a busy
  reader get none and the upload still answers 201; a child slower than the wait gives 201 without a preview and leaves no child running.
- wire: a one-file message and an album carry `preview` on the right files for every reader (messages page, sync, live push); the byte-exact
  golden tests of a file without a preview stay as they are; a removed message's file has none.
- `read_file` beside a preview: it waits and reads; a preview never takes the slot while a read waits.
- web: `attachmentView` keeps a valid preview and drops an invalid one; the single file, the album file and the Agent's file draw the same
  component; a table without counts draws no 「共 N 行」 line.
