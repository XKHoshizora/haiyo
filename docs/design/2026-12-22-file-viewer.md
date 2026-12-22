# Opening a file inside the app — step 2 of 2

Owner, 2026-12-22: 「两种都做」, then 「做方式二」. Step 1 (the opening of a file under its card) is live. This page: a tap on a file's card
opens the whole file in a full-screen view, as WeChat and WhatsApp do, without leaving the chat.

## What a person sees

- A file's card that can be opened looks as today plus nothing: tapping the card (anywhere but its 下载 button) opens the view. A file that
  cannot be opened (an archive, an unknown type) keeps today's card, whose tap downloads.
- The view covers the screen: a bar with ← (and the system Back), the file's name and 下载; under it the content, scrolling.
  - **Workbook**: one tab a sheet; the sheet as a table, the first row as it is (no guessing of titles), row numbers as the file has them.
  - **Word file, text file**: its lines; a table inside a Word file as a table.
  - **Slides**: 第 1 页, 第 2 页 … each with its text.
  - **PDF**: its pages as they look, one under another (see "PDF" below — needs the owner's yes to one new package).
- A long file comes in parts: the first part at once, the next when the person nears the end. No page numbers to press, no "load more".
- What is not shown, said once in the design and nowhere in the app: fonts, colours, merged cells, pictures and charts of Word, Excel and
  slides. The person who needs them presses 下载.
- When the file cannot be read now (the reader is busy, the file is gone): one plain line in the view — 「现在打不开，稍后再试，或者下载后查看。」
  with the 下载 button beside it. No spinner that never ends: the view waits at most as long as the reader's own deadline.

## Which files open

A file opens when the app already knows it can be read: it has a preview (step 1 made one, or an Agent made the file), or it is a PDF.
Nothing new decides this; no list of extensions on the web.

## How

1. **One read route**: `GET /api/attachments/:id/text?from=<chars>` → `{ kind: "xlsx" | "docx" | "pptx" | "text", text, end }`. Who may
   call it is who may download the file (`findDownloadable`, the same statement). It calls step 1's `readPage` — the code `read_file` and
   the preview already share — with the Agents' way of taking the reader (`takeSlot`: it waits its turn behind at most four, re-checks
   the right to read after waiting). A person who opened a file is waiting for it, so it queues like an Agent's read and, like one,
   stops a preview that is running. Page size: `VIEW_CHARS` = 20,000 characters (under the child's output cap for any script).
   Refusals are the route's ordinary JSON errors with the codes `readPage` already has (`busy`, `too_big`, `damaged`, `encrypted`, `old`,
   `missing`, `timeout`); the web shows the one line above for all of them.
   Rate: the read budget every other GET has (120 a minute); nothing new.
2. **No second parser, no new format on the wire**: the text is the reader's own (`## sheet`, row number, tab-separated cells with
   `\t \n \\` escaped; lines; `## 第 N 页`). The web turns it into what it draws with one small pure module
   (`app/web/src/data/fileText.js`): the same rules `reading/preview.ts` uses on the service, written once more in JavaScript because the
   web cannot import the service — its tests use the same sample texts as the service's, kept in one JSON fixture both read.
3. **The view** (`app/web/src/ui/FileViewer.jsx`): a layer like the picture viewer's — `useLayer` for focus, Esc and the inert page, a
   history entry so that Back closes it (`state/appHistory.js`, the picture viewer's functions generalised by one parameter, not copied).
   Content is React text nodes and table cells: nothing from a file is ever set as HTML. The next part is asked when the last rows scroll
   near (an `IntersectionObserver` on a marker), one request at a time.
4. **The card** (`ui/FileCard.jsx`): given `onOpen`, its body is a button that opens the view and its 下载 stays a download link; without
   it the card is today's one link. `SentFile` passes `onOpen` when the item has a preview or is a PDF.
5. **Agent-made files** need nothing special: they are real .xlsx, .docx and .pdf files with a row and a preview, read by the same route.

## PDF (the owner's decision: one new package, web only)

Nothing in the service reads a PDF, and a browser cannot be relied on to show one inside the page: phones' browsers and the iOS shell
have no built-in viewer for an embedded PDF, the attachment route answers `attachment` with a sandbox policy on purpose, and the page's
own policy forbids `<object>`. So a PDF is drawn by the app itself, with **pdf.js** (`pdfjs-dist`, Mozilla, Apache-2.0 — the renderer
Firefox ships):

- fetched from our own origin only when a PDF is first opened (a separate chunk of about 0.4 MB plus its worker of about 1 MB, and the
  character maps for Chinese and Japanese PDFs, each fetched only if a file needs it); a person who never opens a PDF downloads none of it;
- it draws each page on a canvas from the bytes the existing download route serves (range requests, so a long PDF starts quickly);
- text selection and links inside the PDF are left off: a link in somebody's PDF must not be able to move the app (the iOS shell review's
  R3-3), and it keeps the first version small;
- script execution in PDFs is off (`isEvalSupported: false`, no scripting sandbox loaded); the worker is our own file, so the page's
  policy needs no new origin, only `worker-src 'self'` if it is not already allowed.

Without the package: a PDF's card keeps downloading, as today, and step 2 covers Word, Excel, slides and text only.

## What it costs

A view of a Word, Excel, slides or old-encoding text file starts one reading child per part (as an Agent's `read_file` page does); a
UTF-8 text none. No model call, no judge call, no points. A PDF costs the reader's device, not the service: the bytes are the download's.

## Not in step 2

Editing; search inside a file; original formatting of Office files; pictures inside Word, Excel and slides; the old .doc/.xls/.ppt;
archives; a view of a file while it is still uploading; opening a file from the search results or a notification (the card in the
chat is the one door).

## Tests

- route: the same people as the download; `from` pages join up to the whole text; each refusal's code; a preview running is stopped by a view;
  a removed message's file is 404.
- `fileText.js` against the shared fixture: workbook (sheets, escapes, ragged rows, a row number gap), document with a table, slides, text.
- viewer: opens from a card with a preview and from a PDF's card, not from an archive's; Back and Esc close it and focus returns to the
  card; the next part is asked once near the end and never twice at once; a refusal shows the one line and the 下载 button; nothing is
  rendered as HTML (a cell holding `<img onerror>` is text).
- card: with `onOpen` the body opens and 下载 downloads; without it, today's link, byte for byte.
- PDF (if approved): the chunk is not in the main bundle; a two-page fixture draws two canvases; a broken PDF shows the one line.
