# Opening a file inside the app — step 2 of 2

Owner, 2026-12-22: 「两种都做」, 「做方式二」, and 「同意引入」 (pdf.js, for PDFs). Step 1 (the opening of a file under its card) is
live. This page: a tap on a file's card opens the file in a full-screen view, as WeChat and WhatsApp do, without leaving the chat.

Rewritten after its design review (Codex, `.work/reviews/rev-viewer-design.md`, 11 findings). Its first draft read a file in parts on
scroll; the review showed what that needs — a paging contract across code points and half lines, a third class in the reader's queue,
an end-to-end deadline, old encodings that cannot be paged at all — and the draft was growing rules. This version shows **one part**:
the file's first 16,000 characters, which is the whole of an ordinary quote, plan or list, and says so when a file goes on.

## What a person sees

- A file that can be opened: tapping its card (anywhere but 下载) opens the view. Any other file keeps today's card, whose tap downloads.
- The view covers the screen: a bar with ←, the file's name and 下载; under it the content, scrolling. Back and Esc close it.
  - **Workbook**: one tab a sheet, the sheet as a table with the file's own row numbers; the first row is a row like the others.
  - **Text file**: its lines; a line that holds tabs is drawn as a row of cells.
  - **Word file** (since 2026-12-25; until then its lines, as a text file's): its headings, lists with their numbers as Word shows them, bold,
    italics, tables, links and line breaks, drawn as a Markdown file is. A merged cell stands in its first place and the others are empty; a
    table of one column is a frame round its paragraphs; a table inside a cell is lines of it, `|` between its cells; a link with more than 200
    characters of words is those words; a text box stands before the paragraph it hangs on; footnotes and endnotes are
    `[1]` where they are called and stand after the text; a sign of a symbol font nobody else has is `[符号]`. One that cannot be read so
    (a broken numbering part, say, or a table with most of the document in one row), or that holds more than the page can draw (a table of
    more than 600 cells), is shown as its lines.
  - **Markdown file** (.md; since 2026-12-23): drawn as an Agent's text is, by the same code. Its links are their words and their hosts and
    open nothing, as in a PDF. The opening under its card is without its marks.
  - **A Word file an Agent made here** (since 2026-12-25): drawn the same way, from the Markdown it was written from, which is kept beside it.
  - **.csv, .tsv** (since 2026-12-23): its rows and cells as a table. One that is not written as a table is its lines.
  - **Slides**: 第 1 页, 第 2 页 … each with its text.
  - **PDF**: its pages as they look, one under another.
- A Word, slides or text file longer than the part shown ends with one line: 「后面还有内容，下载后查看完整文件。」 beside 下载. A workbook
  says it between its tabs and its rows, since what is missing may be whole sheets: 「只显示了前一部分，后面的行和工作表下载后查看。」
- A file that holds pictures or charts says so before its first line (2026-12-23): 「图片和图表在这里不显示，下载后查看。」
- When it cannot be shown now (the reader is busy or slow, the file is gone, the browser is too old for a PDF): one plain line —
  「现在打不开，稍后再试，或者下载后查看。」 — beside 下载. When it never will be (damaged, too big, no document at all):
  「这个文件在这里打不开，下载后查看。」; with a password: 「这个文件设了密码，下载后打开。」
- Not shown, and said nowhere in the app: fonts and colours, a Word file's headers, footers and comments, merged cells of Excel and slides. (A percentage
  appeared as its number, 0.15; since 2026-12-23 every number appears as its sheet shows it.)

## Which files open

A PDF (by its stored type), a file of a kind the reader reads (by its name: text and code, .docx, .xlsx, .pptx — `ui/fileKind.js`
`isReadable`), or one with a preview, whatever its name. Until 2026-12-23 the preview alone decided, so every text file an Agent wrote and
every file sent while the reader was busy only downloaded. A web page (.html) without a preview downloads: its words are its code.

## How

1. **One route**: `GET /api/attachment-text/:id` → `{ kind: "xlsx" | "docx" | "pptx" | "text" | "markdown", text, end, pictures? }` — a path no download
   address can collide with. Who may call it is who may download the file (`findDownloadable`, the same statement, checked again if the
   call waited). It calls step 1's `readPage` once: `from` 0, `chars` `VIEW_CHARS` = 16,000 (code points; under the child's output cap
   for any script). No `from` parameter: there is no second part. (Since 2026-12-25 `?view=markdown` asks for a Word file as
   Markdown, which the child writes, `reading/docx-view.ts`. Without it the answer is what it was before, for a page that was open over the
   change and for one that cannot draw the Markdown. What `read_file` gives an Agent is the lines, as before.)
2. **The reader's turn**: a view takes the slot the way a preview does (`takePreviewSlot`: it waits behind previews and other views,
   never behind an Agent's read, and an Agent's read arriving stops it). An Agent's `read_file` keeps all of its capacity; a preview
   and a view are equals. A view that is stopped or finds an Agent reading answers `busy`, and the person sees the one line.
   (Changed 2026-12-23: such a view waits behind the Agent instead, within its one deadline; what an Agent finds is unchanged.)
3. **One deadline**: one `AbortController`, `VIEW_WAIT_MS` = 10 s, covers waiting for the slot, both reads of the bytes and the child;
   it also fires when the client goes away. Refusals are the route's ordinary JSON errors with `readPage`'s codes; the web shows the
   one line for every one of them.
4. **No second parser on the service** (a Word file's Markdown and its lines come of one walk through the document, `reading/docx.ts` `walk`), **one small one on the web**: `app/web/src/data/fileText.js` turns the reader's text into what is
   drawn (`## <sheet>` then a row number, a tab, cells by tab with `\t \n \\` undone; lines; `## 第 N 页` for slides only). When `end`
   is false the last line is dropped (it may be half a line), as step 1 does. Its tests and `reading/preview.ts`'s read the same sample
   texts from one JSON fixture.
5. **The view** (`app/web/src/ui/FileViewer.jsx`): an ordinary layer (`useLayer` with its own history entry: Back, Esc, focus and the
   inert page are the layer's; the picture viewer's history key is not touched). Content is React text and table cells: nothing from a
   file is set as HTML. Closing it aborts its request.
6. **The card**: `FileCard` given `onOpen` has a body that opens and a 下载 that downloads; without it, today's one link. `SentFile`
   passes `onOpen` for a file that opens (above), and `MediaBody` hands it on to the card it falls back to (a single file sent
   alone goes through it).

## PDF

Drawn by the app with **pdf.js** (`pdfjs-dist` 6.5.438, Mozilla, Apache-2.0; installed with its one optional companion `@napi-rs/canvas`,
which is for Node and never reaches a browser):

- loaded from our own origin only when a PDF is first opened (a chunk of about 0.47 MB and its worker of about 1.27 MB before
  compression; the character maps and standard fonts only when a file needs them). Not in the main bundle.
- it reads the bytes from the existing download route (same origin, ranges), draws each page on a canvas, and draws only the pages
  near the screen, releasing the others (a phone's memory). A page whose width changes (the phone turned) is drawn again for it.
- no text layer, no link layer, no scripting: a link in somebody's PDF cannot move the app (the iOS shell review's R3-3).
- the page's policy forbids WebAssembly: pdf.js runs with its JavaScript decoders (the option that turns wasm off; the worker checks a
  scanned-image PDF fixture draws).
- **an older browser** (pdf.js 6 needs what Safari 17.4 brought; the app still supports 16.4) or any failure to load: the one
  line beside 下载. Nothing is polyfilled.
- a single page that cannot be drawn says so in its own place, the others stay (2026-12-23; it used to take the whole file away).

## What it costs

A view of a Word, Excel, slides or old-encoding text file starts one reading child (as one page of an Agent's `read_file`); a UTF-8
text none. No model call, no judge call, no points. A PDF costs the reader's device; the bytes are the download's.

## Not in step 2

The rest of a long Office or text file (下载); editing; search inside a file; original formatting; pictures inside Office files; old
.doc/.xls/.ppt; archives; a file still uploading; opening from search results or a notification; Quick Look in the iOS shell (a
native change, later if wanted).

## Tests

- route: the same people as the download and 404 for the others, for an unsent upload and for a removed message's file; a PDF and a
  picture are refused; `end` false for a long file and the text is at most 16,000 code points; each refusal's code; a view waits behind
  a preview and is stopped by an Agent's read; the deadline and a client that left stop the child.
- `fileText.js` against the shared fixture: workbook (sheets, escapes, ragged rows, a gap in row numbers), document with a table,
  slides, text, an unfinished part.
- viewer: opens from a card with a preview (album, Agent's file, single file through `MediaBody`) and from a PDF's card, not from an
  archive's; Back and Esc close it and focus returns to the card; the unfinished-file line; the cannot-open line with 下载; a cell
  holding `<img onerror>` is text; closing aborts the request.
- card: with `onOpen` the body opens and 下载 downloads; without it today's link, unchanged.
- PDF: the chunk is not in the main bundle (build output); a two-page fixture draws; a failing load shows the one line.
