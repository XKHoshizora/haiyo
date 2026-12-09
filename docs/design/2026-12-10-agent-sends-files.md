# An Agent can hand over a file (simple version: text files)

Status: decided (owner, 2026-12-10: "做简单版"). Word / Excel / PowerPoint are a later slice (each needs its own writer).

## What it is
Asked for something that is better as a file than as a wall of chat — a table, a document, a page, a script — the Agent writes it
and its reply carries the file as an ordinary attachment: the same file card people's files have, downloadable, readable by
`read_file` later (so 「把刚才那个表格再加一列」 works).

## How
- One new tool, `send_file {name, content}`: `name` with an extension from a short list of text kinds (md, txt, csv, tsv, json,
  html, xml, yaml, svg-as-text, and common code extensions); `content` is the file's text, written whole.
- The file is stored as an attachment and rides on the Agent's reply, exactly as a drawn picture does (the run keeps it and its post
  carries it). Several files in one reply are an album, as people's are.
- The tool's answer tells the Agent the file is attached to this reply and where it shows, so it says a short line about it instead
  of pasting the content again.
- Offered wherever the Agent replies with tools. What may go into a file is what may go into its words there: the same checks its
  reply's text passes in that place (vault notes in a group, an errand's guard) apply to the file's content — a file is not a way
  around them.

## No limits of its own (owner, 2026-12-10: "又开始限制了吗？")
The first draft gave a file a size cap and a reply a count of files. Both are removed: neither protected anything that is not
already bounded.
- How long a file can be is how much the model can write in one reply — its own output limit, already there, already paid for as
  output tokens.
- How many files a reply carries is what a message can carry (an album, the same number as for people).
- What it costs the owner is the reply's tokens, under the one number that bounds everything: the day's points. Files it makes
  count toward the owner's storage as the Agent's pictures do.

## Safety
- Stored and served as every uploaded file is: HTML, SVG and the like are downloads, never rendered on the site's origin.
- The name is cleaned as an uploaded file's name is (no path, no control or bidi characters); the extension decides nothing about
  how it is served.
- Nothing of the content is logged.

## Not in this slice
- Office files (docx, xlsx, pptx), PDFs, zip archives, images other than through `generate_image`.
- Editing a file in place (the Agent reads the old one and sends a new one).

## Slice 2 — diagrams and drawings show as pictures (owner, 2026-12-10: "最好还能显示 Mermaid / SVG 这些")

- A fenced `mermaid` block in a message is shown as the diagram it describes; a fenced `svg` block, and an `.svg` file attachment,
  as the drawing. Under each: 「看代码」 to switch to the source, and the usual copy. While a reply is still streaming, the block
  stays code and becomes the picture when the block is complete; a block that does not parse stays code with one quiet line
  「这段图没画出来」 — never an error box, never a broken layout.
- Safety is by construction, not by cleaning: the result is always shown through an `<img>` whose source is a blob of SVG — a
  picture cannot run script, load anything from the network, or reach the page (the same reason uploaded SVG is never rendered
  inline). Mermaid runs with its strict security level and its output goes through the same `<img>`; nothing it produces is ever
  put into the page as markup.
- Mermaid is one new library in the web client (MIT), loaded only when a message first needs it, so pages without diagrams do not
  pay for it. It follows the light/dark theme.
- Tapping the picture opens it in the existing picture viewer (zoom, save).
- People's messages get the same treatment as Agents' (it is how the message is shown, not who wrote it).
