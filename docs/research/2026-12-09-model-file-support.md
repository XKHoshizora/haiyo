# What files GPT and Claude take in and give out, and what Haiyo should do (2026-12-09)

## 中文摘要（给主人看）

1. Haiyo 的 Agent 现在真正"看得懂"的只有三种：照片（PNG/JPEG/WebP，5 MB 以内）、PDF（只限能读 PDF 的模型，10 MB 以内）、UTF-8 编码的纯文字文件（txt、md、csv、代码等）。
2. Word、Excel、PPT、语音、视频、GIF、苹果 HEIC 照片、超过 5 MB 的手机照片、用 GBK/Shift_JIS 存的表格，Agent 现在只看到一个文件名。
3. ChatGPT 和 Claude 网页版能读 Word/Excel/PPT，是它们的服务器先把文字抽出来再交给模型（Claude 的接口文档明说要自己转）。这一步 Haiyo 自己就能做，不用等模型支持。
4. 交出文件方面：ChatGPT 和 Claude 都是在"沙箱里跑代码"生成 Word/Excel/PPT/PDF 和图表；Haiyo 现在只能交出一张图。
5. 建议分三步走。
6. 第一步（小）：服务器自动把 Word/Excel/PPT/PDF 的文字抽出来、自动认出中文日文编码、把大照片和 GIF 自动缩小转好。任何模型都能读，主人只付这些文字的钱（约每千字 2–4 点）。
7. 第二步（中）：让 Agent 能"交回文件"（文档、表格、Markdown、图表）；扫描版 PDF 按页变成图片给能看图的模型；语音文件先转成文字（每分钟约 4.5 点）。
8. 第三步（大）：给 Agent 一个能跑代码的沙箱，做表格计算、格式转换、压缩包。等前两步用起来、看到真实需求再定。
9. 改图（"把图 2 的裙子穿到图 1 的人身上"）另见同日的 `2026-12-09-image-editing-apis.md`。
10. 要你定的只有一件事：第一步做完后，第二步先做"交回文件"还是先做"语音转文字"。我建议先做"交回文件"。

---

## Sources (all read 2026-12-09)

Vendor documentation first; third-party sources are marked. "Not verified" means the page could not be read or did not say.

| Id | Source |
|---|---|
| O-FI | OpenAI, File inputs — https://developers.openai.com/api/docs/guides/file-inputs |
| O-VIS | OpenAI, Images and vision — https://developers.openai.com/api/docs/guides/images-vision |
| O-STT | OpenAI, Speech to text — https://developers.openai.com/api/docs/guides/speech-to-text |
| O-ACC | OpenAI, Audio in Chat Completions — https://developers.openai.com/api/docs/guides/audio-chat-completions |
| O-CI | OpenAI, Code Interpreter — https://developers.openai.com/api/docs/guides/tools-code-interpreter |
| O-FS | OpenAI, File search — https://developers.openai.com/api/docs/guides/tools-file-search |
| O-FILES | OpenAI, Files API reference (create) — https://developers.openai.com/api/reference/resources/files/methods/create |
| O-PRICE | OpenAI, Pricing — https://developers.openai.com/api/docs/pricing |
| O-IMG | OpenAI, Image generation guide — https://developers.openai.com/api/docs/guides/image-generation |
| O-VID | Video input: no official page found; a search showed only a community SDK issue (https://github.com/openai/openai-node/issues/1778) and the frame-sampling cookbook (https://developers.openai.com/cookbook/examples/gpt_with_vision_for_video_understanding). Not verified. |
| C-UP | ChatGPT, File uploads FAQ — https://help.openai.com/en/articles/8555545-file-uploads-faq ("Updated 4 days ago") |
| C-DA | ChatGPT, Data analysis — https://help.openai.com/en/articles/8437071-data-analysis-with-chatgpt |
| C-WORK | ChatGPT Work, creating documents/spreadsheets/presentations — https://help.openai.com/en/articles/20001278 |
| C-IMG | ChatGPT, Images in ChatGPT — https://help.openai.com/en/articles/11084440 |
| A-UP | Claude, Upload files — https://support.claude.com/en/articles/8241126-uploading-files-to-claude |
| A-FC | Claude, Create and edit files — https://support.claude.com/en/articles/12111783-create-and-edit-files-with-claude |
| A-ART | Claude, Artifacts — https://support.claude.com/en/articles/9487310-what-are-artifacts-and-how-do-i-use-them |
| A-PDF | Claude API, PDF support — https://platform.claude.com/docs/en/build-with-claude/pdf-support |
| A-VIS | Claude API, Vision — https://platform.claude.com/docs/en/build-with-claude/vision |
| A-FILES | Claude API, Files API — https://platform.claude.com/docs/en/build-with-claude/files |
| A-CE | Claude API, Code execution tool — https://platform.claude.com/docs/en/agents-and-tools/tool-use/code-execution-tool |
| A-SK | Claude API, Skills guide — https://platform.claude.com/docs/en/build-with-claude/skills-guide |
| A-MOD | Claude API, Models overview — https://platform.claude.com/docs/en/about-claude/models/overview |
| G-DOC | Gemini API, Document processing — https://aistudio.google.com/docs/document-processing |
| G-AUD | Gemini API, Audio — https://aistudio.google.com/docs/audio |
| SHARP | sharp, Installation — https://sharp.pixelplumbing.com/install |
| NPM | npm registry metadata, `https://registry.npmjs.org/<package>` (version, release date, license), read for every library named in §C4 |
| CSV-3P | Third-party: WPS guide on Chinese characters in Excel CSV (https://www.wps.com/office-quick-solution/excel-data-problems/keep-chinese-characters-when-saving-excel-files-as-csv/) and a Microsoft Q&A thread (https://learn.microsoft.com/en-us/answers/questions/4982193/save-as-csv-with-utf-8-encoding). Only search snippets / a thread that did not state the encoding: not verified. |

Haiyo's code was read at commit `36f56da5` (this worktree).

---

## A. What each surface takes in and gives out

Legend for "how": **native** = the model reads it itself (pixels or pages); **extracted** = the service turns it into text before the model sees it; **code** = only through code run in a sandbox; **no** = not supported.

### A1. ChatGPT (the consumer product)

**In**

| File type | How | Limits | Source |
|---|---|---|---|
| Images (PNG, JPEG, non-animated GIF and others) | native | 20 MB per image | C-UP |
| PDF | native: "text and images in PDFs, including charts and diagrams, when the PDF is attached directly"; project/GPT knowledge files may lose embedded images | 512 MB per file; 2M tokens per text/document file | C-UP |
| DOCX, TXT, MD, HTML, XML, JSON, YAML, PY, RTF, ODT, EML | extracted (text) | 512 MB; 2M tokens per file | C-UP |
| XLSX, XLS, CSV, TSV, ODS | via Data Analysis (Python in a "stateful Jupyter notebook environment", no web access) | about 50 MB, "depending on row size" | C-UP, C-DA |
| PPTX, ODP | accepted (how it is processed is not stated) | 512 MB | C-UP |
| ZIP | code (Data Analysis "may open them") | — | C-UP |
| Audio (WAV, MP3, OGG/OGA, audio-only WebM, PCM, FLAC, AAC, M4A, audio-only MP4) | transcribed/processed; paid plans and workspaces only, not Free | 512 MB; "GPT‑6 at Instant in Chat: up to 6 minutes per recording", longer ones may be split by Data Analysis | C-UP |
| Video (MP4/WebM identified as video) | **no** | — | C-UP |
| Count / rate | up to 80 files every 3 hours; Free users 3 uploads per day; 25 GB storage per user | — | C-UP |

**Out**

| What | Mechanism | Source |
|---|---|---|
| Images (generate and edit, with a select/comment tool) | the image model (ChatGPT Images 2.6) | C-IMG |
| Tables and charts (interactive bar/line/pie/scatter, others static) | code (Data Analysis) | C-DA |
| DOCX, XLSX, PPTX, Google Docs/Sheets/Slides | "ChatGPT Work"; availability "depends on your plan, workspace settings, file type, and surface"; PowerPoint "not included in this Work desktop flow at launch" | C-WORK |
| Downloadable files from ordinary chat (csv, pdf, zip…) | not stated in the current Data Analysis article — not verified | C-DA |

### A2. OpenAI API

**In**

| File type | How | Limits / models | Source |
|---|---|---|---|
| Images: PNG, JPEG, WEBP, non-animated GIF | native; `detail` low / high / original / auto; URL, base64 data URL or `file_id` | up to 512 MB payload and 1,500 images per request; patch-based models: ceil(w/32)×ceil(h/32) patches × a multiplier (1.2 for `gpt-6-astra`; a 1024×1024 image at high = 1,229 tokens) | O-VIS |
| PDF | native: "text and page images are both extracted and sent to models that accept image inputs" | 50 MB per file and 50 MB for all files of a request | O-FI |
| DOC, DOCX, DOT, ODT, RTF, Pages, Google Docs; PPT, PPTX, Keynote, Google Slides; TXT, MD, JSON, HTML, XML, code, SRT, VTT | extracted, **Responses API only**: "only text is extracted. Embedded images and charts aren't extracted" | 50 MB | O-FI |
| XLS, XLSX (and other Excel types), CSV, TSV, Google Sheets | extracted, Responses only: "parses up to the first 1,000 rows per sheet and adds model-generated summary and header metadata"; for joins, charts or calculations use the hosted shell | 50 MB | O-FI |
| Same, through **Chat Completions** | "Accepts only PDF (`application/pdf`) as `file` content parts"; everything else: send its text yourself | — | O-FI |
| Audio into a chat model | native only on `gpt-audio-1.5` in Chat Completions (examples use WAV); "the Responses API currently documents text and image inputs with text outputs" | not stated | O-ACC |
| Audio files to text | transcription endpoint (`gpt-transcribe` recommended; `whisper-1`, `gpt-4o-transcribe`, `gpt-4o-mini-transcribe` shut down February 26, 2027): flac, mp3, mp4, mpeg, mpga, m4a, ogg, wav, webm | 25 MB per file | O-STT |
| Video | no native input documented; OpenAI's cookbook samples frames as images | not verified | O-VID |
| Files API | upload once, reference by `file_id` (purpose `user_data`) | 512 MB per file; 2.5 TB per project; `expires_after` 1 h–30 days | O-FILES |
| Code interpreter (Python in a container) | code: PDF, DOC/DOCX, PPTX, TXT, MD, CSV, JSON, XML, XLSX, source code, PNG, JPEG, GIF, ZIP, TAR | 1g (default) / 4g / 16g / 64g; expires after 20 minutes idle; the page lists Responses, Chat Completions and Assistants | O-CI |
| File search (vector stores) | retrieval: PDF, DOCX, PPTX, DOC, TXT, MD, HTML, JSON, code; text files must be UTF-8, UTF-16 or ASCII | $0.10/GB/day (1 GB free), $2.50 per 1k calls | O-FS, O-PRICE |

**Out**

| What | Mechanism | Price | Source |
|---|---|---|---|
| Images: PNG, JPEG, WebP; GIF (2–16 frames) and SVG on the newer models; edits | image model (`/v1/images/generations`, `/v1/images/edits`, Responses `image_generation` tool) | gpt-image-2.x: $8/M image in, $30/M image out, $5/M text in | O-IMG, O-PRICE |
| Speech | TTS models (`tts-1`, `tts-1-hd`, `gpt-4o-mini-tts`) and `gpt-audio-1.5` | tts-1 $15 per 1M characters | O-PRICE, O-ACC |
| Any file Python can write (CSV, charts, XLSX, DOCX, PDF, ZIP…) | code interpreter: files come back as `container_file_citation` annotations and are downloaded from the container while it is alive | $0.03 (1 GB) … $1.92 (64 GB) per 20-minute session, billed by the minute with a 5-minute minimum | O-CI, O-PRICE |

### A3. Claude (claude.ai)

**In**

| File type | How | Limits | Source |
|---|---|---|---|
| Images: JPEG, PNG, GIF, WebP | native | 10 MB per image; 8000×8000 px; 20 per message | A-UP, A-VIS |
| PDF | 1–100 pages: text and visuals; 101–1000 pages: text only; over 1000 rejected; PDFs over 30 MB can be processed in the computing environment "without loading them into the context window" | 500 MB per file (30 MB or lower for some Enterprise orgs; 30 MB in projects); 20 files per chat | A-UP, A-FC |
| DOCX, CSV, TXT, HTML, ODT, RTF, EPUB, JSON | extracted: "Claude extracts text only from these files"; embedded images are not read | as above | A-UP |
| XLSX | only with "code execution and file creation" enabled (code) | as above | A-UP |
| PPTX | not in the upload list | — | A-UP |
| Audio, video | not listed | — | A-UP |

**Out**

| What | Mechanism | Source |
|---|---|---|
| XLSX, PPTX, DOCX, PDF, PNG charts, Python scripts | code in "an isolated, sandboxed container"; on for Free, Pro, Max, Ultra, Team and new Enterprise; 30 MB per file up and down | A-FC |
| Artifacts (documents, slides, spreadsheets, diagrams, small tools…) exported to Word, PDF, Markdown, PowerPoint, .zip, HTML, MP4 | Claude's own artifact surface; Data/Sheets/Whiteboards need Pro or higher | A-ART |
| Images | no image model; images only as charts or drawings made by code | A-FC, A-MOD |
| The older "analysis tool" | not mentioned in the current articles — not verified whether it still exists | A-FC, A-ART |

### A4. Claude API

**In**

| File type | How | Limits / models | Source |
|---|---|---|---|
| Images: `image/jpeg`, `image/png`, `image/gif` (first frame), `image/webp` | native; base64, URL or `file_id` | 10 MB (base64) per image; 8000×8000 px (3,000 px when a request has more than 20 images); 100 per request for 200k-context models, 600 for others; cost `⌈w/28⌉×⌈h/28⌉` tokens, capped at 1,568 (standard tier) or 4,784 (high-resolution tier, "Claude 4.7 and later") | A-VIS |
| PDF (`document` block) | native: text plus each page as an image | 128 MB request; 600 pages (100 when the request's context is under 1M); "Each page typically uses 1,500–3,000 tokens" of text plus at most 1,568 image tokens | A-PDF |
| Plain text (`text/plain`: .txt, .csv, .md) | `document` block (citations possible) or plain text | context window | A-PDF, A-FILES |
| DOCX, XLSX | **no**: "Binary formats such as .xlsx or .docx are not supported in document blocks, so convert them to text or PDF first" | — | A-PDF, A-FILES |
| Datasets and others (CSV, XLSX/XLS, JSON, XML, images, text) | code: `container_upload` block for the code execution tool | — | A-CE |
| Audio, video | no: "All current models support text and image input, text output" | — | A-MOD |
| Files API | upload once, reference by `file_id`; workspace-scoped ("Never accept `file_id` values from end users") | 500 MB per file, 1 TB per org; free operations; not ZDR-eligible | A-FILES |

**Out**

| What | Mechanism | Price | Source |
|---|---|---|---|
| Any file Python/Bash can write; charts; DOCX/XLSX/PPTX/PDF | code execution tool (5 GiB RAM, 5 GiB disk, 1 CPU, no internet; pandas, matplotlib, openpyxl, xlsxwriter, python-docx, python-pptx, pypdf, reportlab…); files come back as `file_id`s and are downloaded through the Files API | 1,550 free hours per org per month, then $0.05 per container-hour (5-minute minimum); free when web search/fetch is in the request; container data kept up to 30 days, not ZDR-eligible | A-CE, A-FILES |
| DOCX, XLSX, PPTX, PDF made well | Anthropic's pre-built Skills (`pptx`, `xlsx`, `docx`, `pdf`) on top of code execution; up to 20 Skills per request | same as code execution (pricing not on the page read) | A-SK |
| Images, audio | no native output | — | A-MOD |

### A5. For reference: Gemini API (Haiyo routes Gemini models on their own protocol)

PDFs up to 1,000 pages and 50 MB (about 560 tokens per page at the default resolution on Gemini 3 and 4); Office files read natively — Gemini 4 renders Word and PowerPoint as page images and reads spreadsheet values and formulas; audio natively (WAV, MP3, AAC, OGG, FLAC, M4A, WebM…, up to 9.5 hours per prompt, 32 tokens per second); uploaded files kept 48 hours [G-DOC, G-AUD]. Video understanding limits were not on the pages read — not verified.

---

## B. What the two products do that their raw APIs do not

Haiyo is in the product's position: people drop files into a chat and expect the Agent to "just read it".

| Product behaviour | ChatGPT | Claude.ai | Raw API | What it means for Haiyo |
|---|---|---|---|---|
| Office files read | DOCX/PPTX/XLSX accepted [C-UP] | DOCX/ODT/RTF/EPUB text extracted; XLSX through code [A-UP] | OpenAI: Responses extracts Office text, Chat Completions takes PDF only [O-FI]; Anthropic: convert yourself [A-FILES] | The product does the conversion. Haiyo must too — its OpenAI models go over Chat Completions first (`providers/interfaces.ts` `FAMILY_PREFERENCE`), where only PDF passes. |
| Big PDFs | up to 512 MB, 2M tokens | up to 1000 pages (text only after 100); >30 MB handled in the sandbox [A-UP, A-FC] | Claude: 600 / 100 pages per request [A-PDF]; OpenAI: 50 MB [O-FI] | The product falls back to text for long PDFs. Haiyo refuses over 10 MB instead. |
| Scanned PDFs (pictures of pages) | reads "text and images in PDFs" [C-UP] | visuals for the first 100 pages [A-UP] | both APIs send page images to vision models [O-FI, A-PDF] | No separate OCR: the model's vision does it. Only works in Haiyo for a model with the `pdf` ability. |
| Spreadsheets | Data Analysis runs Python [C-DA] | XLSX requires code execution [A-UP] | code interpreter / code execution are separate, billed tools [O-CI, A-CE] | Reading cells is enough for most chat questions; calculation needs a sandbox (step 3). |
| Audio files | transcribed on paid plans, 6 minutes per recording on Instant [C-UP] | not accepted | OpenAI: a separate transcription endpoint, 25 MB [O-STT]; Gemini: native [G-AUD] | Haiyo can transcribe once at upload time and reuse the text. |
| File creation | Work / Data Analysis [C-WORK, C-DA] | sandbox for all plans, 30 MB per file [A-FC] | code tools + Files API download [O-CI, A-CE, A-FILES] | Only available natively to an Agent on OpenAI's Responses or Anthropic's Messages API; Haiyo's relays and other makers' models get nothing. |

---

## C. Haiyo today, and the gap

### C1. What the code does (read at `36f56da5`)

- **Sniffing** (`app/service/src/attachments/sniff.ts`): the type is decided from the leading bytes by `file-type`; inline (shown as a picture) only for `image/png`, `image/jpeg`, `image/webp`, `image/gif`; anything unrecognised is `application/octet-stream`.
- **What a model is shown** (`app/service/src/agents/context.ts` `show()`, lines 1400–1445; constants in `app/service/src/agents/runtime/context.ts`):
  - an inline image: only if the model has `vision`, its type is in `MODEL_IMAGE_MIMES` = PNG, JPEG, WebP ("those all four protocols take" — GIF is shown by name), it is ≤ `IMAGE_MAX_BYTES` = 5 MB, at most `IMAGES_PER_CALL` = 10, and budgeted at a constant `IMAGE_TOKENS` = 1,500;
  - `application/pdf`: only if the model has `pdf`, ≤ `PDF_MAX_BYTES` = 10 MB, budgeted at `pdfTokens` = 300 tokens per KB (`metering/prices.ts`); sent as a `file` part (`models/gateway.ts` line 706);
  - everything else: read as text by `fileText` — UTF-8 only, no NUL, at most 1 % control characters — up to `FILE_MAX_CHARS` = 100,000 characters per file and 200,000 per call; anything that fails is "内容不是文字" (`not_text`);
  - all attachments of one call ≤ `CALL_ATTACHMENT_MAX_BYTES` = 20 MB.
- **The file tool** (`app/service/src/agents/tools/file.ts`): `read_file` pages through the same UTF-8 text up to 1,000,000 characters; it refuses any inline image and any PDF (`CANNOT_READ`).
- **Ability flags** (`app/service/src/providers/hints.ts`): `vision`, `pdf`, `reasoning`, `chat` (from the vendored models.dev snapshot or name rules), plus catalogue-only `audioIn`, `videoIn`, `imageOut`, `videoOut`, `audioOut`. Only `vision` and `pdf` change what is sent; the other abilities are shown, never used.
- **Output**: one picture per owner message through `generate_image` (`app/service/src/agents/tools/image.ts`, `images/engine.ts`: text prompt → `POST /images/generations`). No other file can come out of an Agent.
- Uploads themselves are generous (`ATTACHMENT_MAX_BYTES` default 1 GiB, `config.ts` line 1367), and the web page already plays audio and video attachments (`web/src/ui/MediaBody.jsx`). The limits are in what the model is shown.

Two metering facts the gap work should fix on the way:
- `IMAGE_TOKENS` = 1,500 is below what a large photo costs on newer models: up to 4,784 tokens on Claude's high-resolution tier [A-VIS], and an OpenAI patch-based image can reach about 3,000 (2,500 patches × 1.2) [O-VIS]. Resizing before sending (step 1) makes the constant true again: about 1.2 megapixels costs ≈1,500 on both (Claude's table: 1092×1092 → 1,521 tokens [A-VIS]).
- `pdfTokens` counts bytes, but vendors bill pages: Claude 1,500–3,000 text tokens plus ≤1,568 image tokens per page [A-PDF]. A 2 MB scanned 10-page PDF is held at 600,000 tokens (and refused for budget) while it costs at most about 46,000 (10 × (3,000 + 1,568)); a 100 KB 50-page text PDF is held at 30,000 while its text alone is 75,000–150,000 tokens, plus up to 78,400 for the page images. Counting pages with pdf.js gives a sound bound.

### C2. Gap table — files coming IN

Owner cost: Haiyo weighs text at UTF-8 bytes ÷ 3, i.e. about 1 token per Chinese character; 1 point = $0.001, so 1,000 input tokens are about 2 points on Claude Sonnet 5.5 ($2/M) and 4 points on Claude Opus 5.5 ($4/M) [A-MOD].

| File type | ChatGPT | Claude.ai | Haiyo today | Cheapest sound way to close it | Effort | Owner cost |
|---|---|---|---|---|---|---|
| Photos JPEG/PNG/WebP over 5 MB (most phone photos at full size) | yes, 20 MB [C-UP] | yes, 10 MB [A-VIS] | refused: "图片超过 5 MB" | Re-encode on the server with `sharp` (already a dependency) to about 1.2 MP JPEG/WebP before sending; also fixes the image budget (C1) | S | ≈1,500 tokens per image (≈3–6 points), never more |
| GIF | non-animated [O-VIS] | first frame [A-VIS] | name only ("这种图片格式看不了") | `sharp` first frame → PNG | S | as a photo |
| TIFF | not listed | not listed | name only | `sharp` reads TIFF [SHARP] → PNG | S | as a photo |
| HEIC/HEIF (iPhone originals) | not verified | not listed (JPEG/PNG/GIF/WebP only) [A-VIS] | name only (`not_text`) | No permissively licensed decoder found: `sharp`'s prebuilt binaries do not list HEIC [SHARP]; `libheif-js` is LGPL-3.0 [NPM]. Option: convert in the browser where the platform can decode it (not verified). Low priority | M | as a photo |
| PDF with text, model reads PDFs | yes | yes (≤100 pages visual) | native pass-through ≤10 MB | Keep native; add a page count (pdf.js) for metering and for Claude's 100/600-page limit; above the limit fall back to extracted text | S | native: per page ≈1,500–3,000 text + ≤1,568 image tokens on Claude [A-PDF]; a 20-page report up to ≈90k tokens (≈180 points at $2/M) |
| PDF with text, model does NOT read PDFs (DeepSeek, Qwen text, many relay models) | — | — | name only ("当前模型读不了 PDF") | Server-side text extraction with `unpdf` (MIT) over `pdfjs-dist` (Apache-2.0), into the existing text path; `read_file` pages beyond 100k characters | S | text only: ≈1 token per Chinese character, typically far less than native |
| Scanned PDF (no text layer) | yes [C-UP] | yes ≤100 pages [A-UP] | only with a `pdf` model; extraction yields nothing | Render the first N pages to PNG (`pdfjs-dist` + `@napi-rs/canvas`, MIT) and send them as images to a vision model; `tesseract.js` (Apache-2.0) OCR only for models without vision | M | ≈1,500 tokens per page sent |
| DOCX (and ODT, RTF, EPUB) | yes [C-UP] | text only [A-UP] | name only (`not_text`; RTF shown raw) | Server-side extraction: `officeparser` (MIT, covers docx/pptx/xlsx/odt/odp/ods/rtf/epub/pdf) or `mammoth` (BSD-2-Clause, DOCX → Markdown keeps headings and tables); store the text once per attachment, reuse it every turn | S | text only, like pasting it |
| XLSX / XLS / ODS | Data Analysis (code) [C-DA] | needs code execution [A-UP] | name only | Each sheet → a Markdown/CSV table (`read-excel-file` MIT, or `officeparser`); copy OpenAI's own rule: first 1,000 rows per sheet plus row/column counts [O-FI]. Calculations wait for step 3 | S–M | proportional to the cells shown; capped by the row rule |
| PPTX / ODP | yes [C-UP] | not accepted [A-UP] | name only | `officeparser`, text per slide with slide numbers | S | text only |
| CSV / TXT / MD / JSON / HTML / code, UTF-8 | yes | yes | **works** (100k characters shown, `read_file` to 1M) | — (optional: strip HTML tags to save tokens) | — | text |
| Same files in GBK / Big5 / Shift_JIS / UTF-16 (common for CSV saved by Excel on Chinese or Japanese Windows — third-party claim, not verified [CSV-3P]) | not verified | not verified | refused (`not_text`, the decoder is UTF-8 only) | Detect with `chardet` (MIT), decode with `iconv-lite` (MIT), then the same text path | S | text |
| Audio (MP3, M4A, WAV, OGG…) | paid plans [C-UP] | no | plays on the page; model sees the name | Native where the model has `audioIn` (Gemini, `gpt-audio-1.5`); otherwise transcribe once at upload (`gpt-transcribe`, 25 MB per file [O-STT]) and show the transcript as text | M | ≈$0.0045/min = 4.5 points per minute [O-PRICE] + the transcript's tokens (about one token per spoken Chinese character) |
| Video | **no** [C-UP] | no | plays; name only | Native only on Gemini-family models (`videoIn`); otherwise later | L | — |
| ZIP | Data Analysis [C-UP] | not listed | name only | List the contents and read text members — only with step 3's sandbox (zip bombs) | L | — |
| Legacy DOC / PPT (binary) | XLS only [C-UP] | no | name only | Ask the owner to save as DOCX; no maintained MIT parser for DOC was found (`word-extractor` last released 2021 [NPM]) | — | — |

### C3. Gap table — files going OUT

| What | ChatGPT | Claude.ai | Haiyo today | Cheapest sound way | Effort | Owner cost |
|---|---|---|---|---|---|---|
| Pictures | yes, with an editor [C-IMG] | no image model | yes: one picture per owner message, text prompt only | Editing: see `2026-12-09-image-editing-apis.md` | M | per picture |
| Text-type files (MD, TXT, CSV, JSON, code, HTML) | via Data Analysis (not verified) | yes (artifacts, sandbox) [A-ART, A-FC] | no — only the reply's text | A `make_file` tool: the Agent writes the content, the service stores it as one attachment on the reply, the way a picture rides on a reply (design 2026-12-07 §10) | S–M | the content's output tokens |
| DOCX, XLSX, PPTX, PDF | Work [C-WORK] | sandbox [A-FC] | no | Render on the server from content the Agent writes in a fixed structure: `docx` (MIT), `write-excel-file` (MIT), `pptxgenjs` (MIT), `pdfkit` (MIT; needs an embedded CJK font). No sandbox, nothing executes | M | output tokens only |
| Charts | Data Analysis [C-DA] | PNG via code [A-FC] | no | The Agent writes a Vega-Lite spec; `vega-lite` + `vega` (BSD-3-Clause) render SVG; `sharp` turns it into PNG | M | output tokens only |
| Arbitrary files from computation (cleaned spreadsheet, converted format, zip) | code | code | no | Step 3: a sandbox — the vendor's (OpenAI containers $0.03 per 20 minutes [O-PRICE]; Anthropic code execution $0.05/hour after 1,550 free hours per org per month [A-CE]) only for Agents on those native APIs, or a self-hosted one for every model | L | sandbox time + tokens |
| Speech | voice mode | no | no | Later (TTS $15 per 1M characters for `tts-1` [O-PRICE]) | M | — |

### C4. Libraries named above (from the npm registry, read 2026-12-09) [NPM]

All MIT, Apache-2.0 or BSD. "Last release" is the date of the `latest` tag.

| Package | Version | Last release | License | Use |
|---|---|---|---|---|
| officeparser | 8.9.0 | 2026-11-18 | MIT | DOCX, PPTX, XLSX, ODT, ODP, ODS, RTF, EPUB, PDF → text (depends on pdfjs-dist, tesseract.js, fflate, @xmldom/xmldom, file-type) |
| mammoth | 1.13.1 | 2026-12-05 | BSD-2-Clause | DOCX → Markdown/HTML (better structure than plain text); depends on jszip, used under its MIT option |
| read-excel-file | 9.3.25 | 2026-12-07 | MIT | XLSX → rows |
| unpdf | 3.0.0 | 2026-12-07 | MIT | PDF text, page count, page rendering helpers |
| pdfjs-dist | 6.5.438 | 2026-11-01 | Apache-2.0 | the PDF engine under unpdf/officeparser |
| @napi-rs/canvas | 1.2.1 | 2026-11-25 | MIT | render PDF pages to PNG |
| tesseract.js | 7.0.0 | 2025-12-15 | Apache-2.0 | OCR fallback for non-vision models |
| chardet | 2.2.0 | 2026-06-20 | MIT | detect GBK / Big5 / Shift_JIS / UTF-16 |
| iconv-lite | 0.7.3 | 2026-07-03 | MIT | decode them |
| sharp (already used) | 0.35.6 | 2026-11-28 | Apache-2.0 | resize/convert images |
| docx | 9.16.2 | 2026-11-28 | MIT | write DOCX |
| write-excel-file | 4.1.9 | 2026-12-08 | MIT | write XLSX |
| pptxgenjs | 4.0.1 | 2025-06-26 | MIT | write PPTX |
| pdfkit | 0.21.0 | 2026-11-20 | MIT | write PDF |
| vega-lite / vega | 6.5.0 / 6.4.0 | 2026-10-08 / 2026-08-14 | BSD-3-Clause | charts |

Not recommended: `exceljs` (MIT, last release 4.4.0 on 2023-10-19); `xlsx` on npm (Apache-2.0, 0.18.5 of 2022-03-24 — the npm copy is years old); `jschardet` (0BSD, outside the list as written); `libheif-js` (LGPL-3.0).

Running parsers on strangers' files: run extraction in a worker thread with a time and memory limit, cap the uncompressed size of zip-based formats (DOCX/XLSX/PPTX are zip files), and keep pdf.js's script evaluation off. These are design precautions, not vendor claims.

---

## D. Recommended order

### Step 1 — read what people actually send (all S; most everyday value)

One change in one place: in `show()` the "else" branch gains a small extractor registry keyed by the sniffed type, whose text goes through the existing text path (100k characters shown, `read_file` beyond). The text is extracted once per attachment and stored beside the blob, so later turns and `read_file` reuse it.

1. DOCX / ODT / RTF / EPUB / PPTX / ODP / XLSX / ODS → text (`officeparser`; `mammoth` for DOCX if headings and tables read better in tests). Spreadsheets: 1,000 rows per sheet plus counts.
2. PDF: keep native pass-through for `pdf` models; for every other model, and above the vendor's page limit, extracted text. Meter PDFs by pages, not bytes.
3. Text in GBK / Big5 / Shift_JIS / UTF-16 decoded (`chardet` + `iconv-lite`).
4. Images: re-encode with `sharp` to about 1.2 MP (no more "超过 5 MB"; GIF and TIFF become PNG; the 1,500-token constant becomes true).

Owner cost: only the text shown, about what pasting it would cost. Nothing new is sent to any new vendor.

### Step 2 — give files back, and hear audio (M)

1. `make_file`: Markdown/CSV/TXT/JSON/code as a downloadable attachment on the reply; then DOCX/XLSX/PPTX/PDF rendered from the Agent's structured content, and charts from a Vega-Lite spec.
2. Scanned PDFs: first pages rendered to images for vision models.
3. Audio files: native for `audioIn` models, otherwise transcribed once (≈4.5 points per minute) — this sends the owner's audio to the transcription vendor, which the settings line must say.

### Step 3 — a sandbox that computes (L)

Spreadsheet calculation, format conversion, ZIP, generated files beyond templates. Decide between the vendors' own sandboxes (only for Agents on OpenAI Responses or Anthropic Messages, billed per container time [O-PRICE, A-CE]) and one self-hosted sandbox that serves every model. Decide after steps 1–2 show what owners ask for. Video understanding (Gemini only today) belongs here too.

---

## Not verified

- Whether ChatGPT's ordinary chat still offers downloadable CSV/PDF/DOCX outside "Work" (the current Data Analysis article does not say) [C-DA].
- Whether claude.ai's "analysis tool" still exists [A-FC, A-ART].
- OpenAI native video input (no official page found) [O-VID]; Gemini video limits.
- HEIC acceptance by ChatGPT; browser-side HEIC conversion.
- That Excel's plain "CSV" on Chinese/Japanese Windows writes the ANSI code page [CSV-3P].
- Whether Haiyo's relays pass Chat Completions `file` parts (PDF) unchanged for OpenAI models — to be measured on the test site, not assumed.
