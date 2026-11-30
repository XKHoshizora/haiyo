# Several attachments in one message — design (2026-12-01)

The owner's request (2026-12-01): a person stages several files (image, PDF, spreadsheet…) as chips above the text box,
types 「这些都是什么文件？」 and sends everything together; an Agent addressed by it answers **once**, about all of them.
Design only; no product code. Paths are relative to `app/service/src` (service) or `app/web/src` (web) unless given in full.

## 1. Today, as the code has it

### 1.1 Corrections to the brief

| Brief said | The code says |
|---|---|
| A message carries at most one file | True of the message body (`body.attachment`, messages/model.ts:93-120) and of the send (`attachmentId`, messages/routes.ts:32). **But the table already allows many:** `attachments.message_id` (migrations/002_core.sql:126) has no unique constraint; `linkAttachment` (attachments/store.ts:120) links rows one by one. The join table already exists. |
| The web sends a file the moment it is picked | True: `useSendFiles` (pages/useSendFiles.js:41) makes **one message per file** via `actions.sendFile` (data/actions.js:284), which shows it as unsent with progress, uploads it (at most 3 at once, `MAX_UPLOADS`, actions.js:75) and posts it right after. No caller ever passes a caption, though `sendFile` takes one (`text`), and so does the service. Paste takes **only images and videos** (Composer.jsx:324); a pasted PDF is ignored. |
| An Agent's reply is triggered per stored message | The trigger runs once per message (`maybeTrigger`, agents/runs.ts:1811, called from messages/routes.ts:87). But a burst already **partly merges**: a message folds into the Agent's queued reply if no worker has claimed it yet (`foldInto`, runs.ts:990). Otherwise it waits in `deferred_calls`, and those waiting messages are answered together as one reply when the current reply ends. At most `DEFERRED_PER_PAIR` = 8 may wait (runs.ts:909); one more is refused as `too_often`. So 10 files picked at once usually get 2 replies, which race and depend on timing, and the last files can be refused. |
| 10 images a call (newest), PDF ≤ 10 MB | True (`IMAGES_PER_CALL`, `PDF_MAX_BYTES`, agents/runtime/context.ts:25-27). Further limits: an image must be PNG/JPEG/WebP and at most 5 MiB (:16-18); text files ≤ 100 000 characters each and 200 000 per call (:29-31). **The binding limit is `CALL_ATTACHMENT_MAX_BYTES` = 20 MiB per call (:38):** four 5 MiB photos, or two 10 MB PDFs, fill it. |
| Native share paths | **None in this repo**: no `share_target`, no `navigator.share` (docs/reviews/2026-11-24-web-quality-and-device-audit.md row `pwa/os-content-sharing`: "Does not meet"). Input is the picker, paste and drag-drop only. |
| Deletion/recall of a message | **Does not exist** (no route or SQL deletes or recalls a message). Nothing to change; see §6 for whoever adds it later. |
| Push text | A push never carries message text (push/notify.ts:12, fixed `PUSH_BODY`). |

### 1.2 Tables
- `messages(kind in text|file|system, body jsonb, client_txn, unique(conversation_id, sender_id, client_txn))` (002_core.sql:103-114). A file message has `kind='file'`, `body.attachment = {id,name,size,inline,mime?}` frozen at send, and an optional caption in `body.text`.
- `attachments(id, conversation_id, uploader_id, blob_key unique, name, size, mime, inline, message_id null until sent, created_at)` (002_core.sql:117-130, 005, 006). Search indexes `((body->'attachment')->>'name')` with trigram (007_search.sql:8).

### 1.3 Upload and send flow
1. `POST /api/conversations/:id/attachments`, multipart, exactly one part `file` (attachments/routes.ts:337-370). Limits: 60 per hour per principal (`UPLOADS_PER_HOUR`, :20); 3 at once (`MAX_CONCURRENT_UPLOADS`, attachments/slots.ts:4); `ATTACHMENT_MAX_BYTES`, 1 GiB by default (config.ts:1040); quota 20 GiB per uploader, counting sent and unsent files (:1042; store.ts:47-59). The type is decided from the first bytes (routes.ts:102). Answer `201 {id,name,size,inline}`.
2. `POST /api/conversations/:id/messages {clientTxn, text?, attachmentId?, replyToSeq?, mentions?}` (messages/routes.ts:28-42). In the send transaction (messages/send.ts:44-95), in order: locks, a repeated `clientTxn` (returns the stored message with `duplicate:true`), `assertCanSend`, the quote's visibility, `claimAttachment` (the sender's own unsent row in this conversation, `for update`), mentions, `insertMessage(kind='file')`, `linkAttachment`. Any bad id gives 400 `invalid_request`, the same answer for every cause.
3. In the same transaction the reply trigger runs (routes.ts:85-91), the message is published and the proactive scheduler is told (routes.ts:92-101).
4. Unsent uploads are swept after 60 minutes (`DEFAULT_UNSENT_AFTER_MINUTES`, attachments/sweeper.ts:7; store.ts:140-171).
5. Download: `GET|HEAD /api/attachments/:id[/:name]` (routes.ts:392-425). Access is decided per attachment through its message's visibility (`findDownloadable`, store.ts:78-97).

### 1.4 Every reader of a file message (the risk list) — 71 readers

Service (S1-S36):

| # | Where | What it reads |
|---|---|---|
| S1 | messages/model.ts:93-120 | `AttachmentRef`, `MessageBody.attachment` |
| S2 | messages/model.ts:260, 269-272 | wire `attachment`; quote `kind`, `attachmentName` |
| S3 | messages/routes.ts:28-42 | send schema: `attachmentId`, the refinement that needs text or a file |
| S4 | messages/send.ts:13-26, 63, 78-93 | `SendInput.attachmentId`, claim, `kind`, link |
| S5 | messages/read.ts:280-283 | `toWire`: `body.attachment` → wire |
| S6 | messages/read.ts:293-295 | quote preview: `attachmentName` |
| S7 | messages/read.ts:454 | found/cites visibility: `kind in ('text','file')` |
| S8 | messages/search.ts:30-34 (`matchOn`) | matches the text or `body->'attachment'->>'name'` |
| S9 | messages/search.ts:146-147, 206 (`searchRows`) | `SearchRow.attachment` for the Agent's tools |
| S10 | migrations/007_search.sql:8 | trigram index on the one name |
| S11 | attachments/store.ts:103-126 | `claimAttachment`, `linkAttachment` (one id) |
| S12 | attachments/store.ts:78-97 | `findDownloadable` (per attachment, through `message_id`) |
| S13 | attachments/store.ts:140-171; sweeper.ts | orphan sweep (`message_id is null`) |
| S14 | attachments/routes.ts:20, 293 | upload rate |
| S15 | agents/context.ts:429, 577 | `loadPage` reads `body->'attachment'` |
| S16 | agents/context.ts:614-627, 650 | quoted message's attachment as a label |
| S17 | agents/context.ts:655 | `ContextEntry.attachment` built |
| S18 | agents/context.ts:701-703 | `hasMark` reads the attachment's name |
| S19 | agents/context.ts:849 | `refs.plant` of the attachment's name |
| S20 | agents/context.ts:869-874 | records of the attachments the plan may show |
| S21 | agents/context.ts:1078-1110 (`buildContext.show`) | image/PDF/text decisions per attachment |
| S22 | agents/runtime/context.ts:47-102 | `ContextAttachment`, `ContextEntry.attachment`, `attachmentLabel` |
| S23 | agents/runtime/context.ts:186-191 (`minimalTokens`) | the label's weight |
| S24 | agents/runtime/context.ts:321, 341, 351 | plan constructor, `keepPinned`, `keepNewest` |
| S25 | agents/runtime/context.ts:391-428 | `attachments()`, `room`, `offer` (per entry, one slot) |
| S26 | agents/runtime/context.ts:462-465 (`build`) | text part, then the attachment part |
| S27 | agents/port-impl.ts:1367, 1680, 1793 | builds entries with `attachment: null` |
| S28 | agents/summary/store.ts:72, 86-105 | `body->'attachment'` for the rolling summary |
| S29 | agents/summary/job.ts:241, 248 | weight and line label from one attachment |
| S30 | agents/proactive/candidates.ts:212-226 | transcript line `[文件] text‖name` |
| S31 | agents/tools/search.ts:285-325 | result `file:{ref,name}`, `refs.file` |
| S32 | agents/tools/own-words.ts:94 | skips rows with an attachment |
| S33 | whispers/store.ts:235, 255, 263, 282 | `attachment_name` |
| S34 | agents/tools/elsewhere.ts:227 | the name when there is no text |
| S35 | config.ts:1039-1046, 1356 | per-file size, quota |
| S36 | service README.md:684, 3099-3102, 3179-3210 | route docs |

Read and checked, but they look only at `kind`, the text, ids or counts — **no change** (§6 gives the reason): agents/tools/file.ts:75-87, tools/refs.ts:110-125, errands/loaders.ts:92, 147, memory/review.ts:158-161, memory/reviewer.ts:260, 365, 457, memory/hearsay.ts:151-190, 353, memory/catchup.ts:89, memory/dream.ts:347, agents/runs.ts:628, 1811, agents/conversation.ts:469, agents/port-impl.ts:1331, tools/web/tool.ts:119, sync/read.ts:164 (unread), push/notify.ts:90, auth/accounts.ts:42, metering/prices.ts:11-22, models/gateway.ts (part types) — 17 files.

Web (W1-W18):

| # | Where | What it reads |
|---|---|---|
| W1 | api/routes.js:97, 274-285 | `sendMessage` doc, `uploadAttachment` |
| W2 | data/actions.js:66, 75, 125-143 (`deliver`) | `body.attachmentId` |
| W3 | data/actions.js:181-335 | upload queue, `sendFile`, `cancelUpload`, `retrySend`, `deliverFile` |
| W4 | data/model.js:84, 172, 853-931 | pending entry: `attachment`, `file`, `upload` |
| W5 | data/viewmodel.js:80-81, 491-495 | `attachmentView`, `kindOf` (image/file) |
| W6 | data/viewmodel.js:543-570, 627-630 | `messageView`: text = the file's name, `caption`, `src` |
| W7 | data/viewmodel.js:60-75 (`quoteView`), 730-738 | quote `attachmentName` |
| W8 | data/viewmodel.js:709-745, 748-752 | `pendingView`, `sameContent` (by one id) |
| W9 | data/viewmodel.js:1162-1175 | `searchHitView` |
| W10 | state/selectors.js:115-116 | list preview `[图片]`/`[文件]` |
| W11 | pages/Messages.jsx:41, 51-59, 80-107, 134-139, 310-324 | quote, `Caption`, `ImageBody`, `Body`, failed/cancel |
| W12 | ui/MediaBody.jsx:48-94 | video/audio/file card |
| W13 | ui/ImageViewer.jsx:39, 243-269 | image list: one picture per message |
| W14 | pages/messageActions.js:62; ui/BubbleMenu.jsx:13 | 下载; menu targets |
| W15 | pages/Composer.jsx:319-348, 335, 389 | pickers, paste, reply chip, the send button |
| W16 | pages/useSendFiles.js:11-45; pages/ChatView.jsx:278-296, 534-551 | send per file, drop, image hint |
| W17 | ui/markdownRules.js:107, 139 | class allowlist |
| W18 | web/e2e/support/app.mjs:113-117; e2e group-and-attachments.spec.mjs:43-50, mobile.spec.mjs:182, chat-media.spec.mjs:105-109 | helpers send on pick |

**71 readers in all:** 36 in the service that change (S1-S36), 17 in the service that are checked and do not change (the list above), and 18 in the web (W1-W18).

## 2. Data model and migration

### 2.1 Options

| | A: array in `body` + the existing table | B: new join table `message_attachments(message_id, position, attachment_id)` | C: a group of single-file messages (`group_id`) |
|---|---|---|---|
| Storage | `body.attachments[]` frozen at send, ordered; rows linked by the existing `attachments.message_id` | the order in a table; the body has no copy | as today, plus a group key |
| Readers | one helper; every SQL reader stays a single-row read | every body reader (S15, S28, S30, S33, S8/S10) gains a join or subquery | every reader must regroup; quotes, unread, search, triggers and the context all see N messages |
| One reply | one message, one trigger: free | free | needs a new "wait for the group" rule in the trigger, racing `foldInto` and `deferred_calls` |
| Migration | none for rows; one search index | a new table, backfill or a dual-read | a column, plus a trigger redesign |

**Choice: A.** The relational link already exists: `attachments.message_id`, and `linkAttachment` refuses a row that is already linked. So B would only move the *order* into a table, while the body already freezes what a reader is shown (for a single file, that is today's model). C is what the brief warns against, and the code shows why: the trigger, the 8-deep defer queue, quotes (`replyToSeq` points at one seq), unread counts and the caption are all per message.

### 2.2 The stored shape, and how old rows read
- **One attachment:** exactly today's body: `{text?, replyToSeq?, attachment:{…}}`. Byte-identical; a rollback reads it.
- **Two or more:** `{text?, replyToSeq?, attachments:[{…},…]}` (2-10, in the sender's order), and **no** `attachment` key. Old code never meets a half-truth: a stale reader sees a file message without a file, not "the first file of ten".
- `kind` stays `'file'`. The check constraint is unchanged. **No backfill**: old rows read through one helper.
  - TS, in messages/model.ts: `attachmentsOf(body): AttachmentRef[]` = `body.attachments ?? (body.attachment ? [body.attachment] : [])`.
  - SQL, also in messages/model.ts: `attachmentsSql(m)` = `case when m.body ? 'attachments' then m.body->'attachments' when m.body ? 'attachment' then jsonb_build_array(m.body->'attachment') else '[]'::jsonb end`.
  - Every reader in §1.4 goes through one of these two; none reads `body.attachment` directly.
- Migration `081_message_file_names.sql`:
  - an `immutable` function `message_file_names(body jsonb) returns text`: the names joined with `\x1f` (never inside a name: `sanitizeFileName` strips every `Cc`, attachments/routes.ts:65);
  - a trigram GIN index on it, created `concurrently` (by hand in production if the runner cannot);
  - the 007 index dropped.
  - Old rows are indexed by the same function, so nothing is backfilled. Down: re-create 007's index, then drop the new one and the function.

### 2.3 During a deploy (the service serves the web, app/service/src/web.ts, so they ship together; the cases are a stale tab and a rollback)

| | Behaviour |
|---|---|
| Old tab → new server | It sends `attachmentId`, which is still accepted (§3), and gets N=1 shapes. Its N≥2 messages arrive with `attachment` = the first (§3.2): it shows one file and the caption until it reloads. |
| New tab → old server (rollback) | `z.object` **strips** an unknown `attachmentIds` (routes.ts:28). With text, the message would be stored *without its files*: silent loss. So the new client sends a batch only when `GET /api/site` says `attachmentsPerMessage ≥ 2` (new field). Without it, the composer stages at most one item, sent with the old `attachmentId`. |
| Old server reading rows written by the new one (rollback) | N=1 rows are unchanged. N≥2 rows render as caption-only: `read.ts:281` finds no `attachment`. Their files stay linked, downloadable and swept correctly (the table is unchanged). After a rollback, the release notes ask to roll forward rather than keep the old version running. |

## 3. Wire

### 3.1 Send
```json
POST /api/conversations/:id/messages
{ "clientTxn": "k3J…", "text": "这些都是什么文件？", "attachmentIds": ["u1","u2","u3"], "replyToSeq": 41,
  "mentions": [{"id":"…","start":0,"length":3}] }
```
- `attachmentIds`: 1 to 10 uuids, no repeats (zod `.max(ATTACHMENTS_PER_MESSAGE)` plus a uniqueness refine). The old `attachmentId` stays and means `[id]`. Both given → 400 `invalid_request`. The refine becomes: some attachment, or visible text.
- The send claims every id in one statement, `where id = any($1) and conversation_id = $2 and uploader_id = $3 and message_id is null order by id for update` (ordered: no deadlock between two sends). If the rows found ≠ ids → **400 `attachment_unavailable` `{ids:[…the missing ones]}`**, nothing stored. Only the sender's *own unsent* uploads can ever be found. "Missing" therefore covers unknown, someone else's, another conversation's, already sent and swept alike, so the answer reveals nothing about other people's ids. The body is frozen in the order of `attachmentIds`, not in the claim's order.
- `kind = 'file'` when there is at least one attachment; then every id is linked (`update … where id = any($1) and message_id is null`; rowCount ≠ N → 400, rolled back).
- **Idempotency:** `clientTxn` is minted when 发送 is pressed and kept for every retry of that message.
  - The repeat check runs first (send.ts:53-61), as today, so a retry after a lost answer returns the stored message, `duplicate:true`, whatever ids it carries.
  - A first send refused with `attachment_unavailable` stored nothing, so the client may re-upload the missing items and send again **under the same `clientTxn`** with the new ids.
  - Uploads have no `clientTxn`. An upload whose answer was lost leaves an orphan row that the sweep deletes after 60 minutes, counted against the quota until then (as today).

### 3.2 Read (`wireMessageSchema`)
- N=1: today's `"attachment": {"id","name","size","inline","mime"?}`, and nothing else. Byte-compatible.
- N≥2: `"attachments": [{…},…]` **and** `"attachment": <attachments[0]>`, the second only for stale tabs (marked deprecated in the schema; dropped one release later). New clients read `attachments ?? [attachment]`.
- Quote of an N≥2 message: `attachmentName` = the first name, plus a new `attachmentCount: N` (absent for 1).

### 3.3 Limits and error codes

| Condition | Answer |
|---|---|
| more than 10 ids, repeats, both fields | 400 `invalid_request` |
| an id not claimable | 400 `attachment_unavailable` `{ids}` (new `ErrorCode`, errors.ts) |
| upload over the per-file cap / quota | 413 `too_large` / 413 `too_large {reason:"quota"}` (unchanged) |
| uploads per hour, or a 4th at once | 429 `rate_limited` (unchanged) |
| sends per minute (120) | 429 (unchanged) |

## 4. The composer

The staged items live in the per-conversation draft, beside its text (`model.drafts[convId]`, data/model.js:87; in memory for the tab's life, forgotten on sign-out, auth/AuthRoot.jsx:7). Uploads go on when the person opens another conversation; coming back shows the chips as they are. Each item is `{key, file (the File), name, size, mime, thumb (an object URL, images only), status, progress, id?, error?, uploadedAt?}`.

| State | Entered by | Shows | Send button |
|---|---|---|---|
| idle | nothing staged, empty text | as today | off |
| staging / uploading | pick (both pickers already have `multiple`), paste (any file kind now, not only media), drop on the chat, all through one `stage(files)` | a chip row above the box, horizontally scrollable: an image thumbnail (64 px; 56 px under 400 px) or the type icon + name + size; a progress ring; × | on when there is visible text or ≥ 1 item `done` |
| item failed | upload error: 413, quota, 429, network, `block` | that chip in error colour with its reason (`uploadErrors.js` texts) and 重试 / ×; the others go on | **off while any item failed** (the reason under the button: 「有 1 个附件上传失败：重试或移除后再发送」). Nothing is dropped silently. |
| staged | every item `done` | chips with a ✓ | on |
| sending | 发送 pressed (also while items are still uploading) | the composer clears at once. A pending message appears (album/list placeholders with per-item progress), posted once its last item is done (a generalisation of today's `markUploading`/`setUploaded`, model.js:853-916) | — |
| sent | the answer, or the push matched by `clientTxn`, or `sameContent` = the same ordered ids | the real message | — |
| send failed | any refusal | the pending message failed, with 重试 (re-uploads failed items only, never one already uploaded; then posts with the same `clientTxn`) and 删除. An `attachment_unavailable` re-uploads those items from the kept `File` **once, automatically**, then retries. A 2nd failure is shown. | — |

- **Fast path (single file, no words):** pick → a chip → press 发送 (or Enter). Two actions instead of today's one. Instant send is dropped because it is exactly what makes "a file + a question" impossible (the owner's reason), and because every product named in the brief previews before sending. This is open question 1.
- **Limits client-side, before any byte:** the 11th and later items are not staged («一条消息最多 10 个附件，已忽略 N 个», said in the hint line and the live region). A file over `MAX_FILE_BYTES` becomes a failed chip (not a toast) so the person sees which one. `block` (cannot send) stages nothing and shows the hold notice, as today.
- **Drop:** the whole chat stays a drop target (ChatView.jsx:534-551); it now *stages* into the composer's draft.
- **Keyboard and screen readers:**
  - The chip row is `<ul aria-label="待发送的附件，共 N 个">`. Each chip's name is 「图片 photo.jpg，2.1 MB，已上传」 / 「…，上传中 40%」 / 「…，上传失败：超过 1 GB」. × is a button 「移除 photo.jpg」 (24 px drawn, 44 px target through `::after`, the errand card's pattern). Removing focuses the next ×, or the text box after the last.
  - Enter sends; Shift+Enter is a new line; Backspace in an empty box does **not** remove chips (too easy to lose a file).
  - The live region (Composer.jsx:387) says 「已添加 3 个附件」, 「photo.jpg 上传失败」, 「已发送」.
- **Text limits** unchanged (8 000 characters as a caption). Mentions work in the caption as in any text (send.ts:85-91 reads `text` whatever the kind). So 「@阿默 这些都是什么文件？」 + files calls 阿默 in a group.
- **The image hint** (ChatView.jsx:283-296: "this Agent's model cannot see images") is shown while a *staged or sending* item is an image.

## 5. The Agent side

- **One run:** one message → one `maybeTrigger` → one reply. Nothing in the trigger changes.
- **What the model is shown** (agents/context.ts + runtime/context.ts):
  - `ContextEntry.attachment` becomes `attachments: ContextAttachment[]`; old one-file rows give `[a]`.
  - A message's parts are its attachments **in the sender's order**, then its text (quote + caption). Placing the files before the question follows the providers' guidance for images and documents. This changes the order for one-file messages too; it is a one-time prompt-shape change, tested.
  - Each attachment carries its own label and number (`[图片 f2：a.png]`, `[文件 f3：b.pdf]`, refs.ts unchanged: a number per attachment id).
- **Plan order:** the plan's slots become `(entry, index)`. Contents are offered for the current turn first (as today), newest message first, and **within one message from the first attachment to the last**, so the person's order decides what fits.
- **Limits when N exceeds them:**
  - Images: at most 10 per call; one message never brings more than 10, and the current turn is offered before older ones.
  - Bytes: 20 MiB in all (images ≤ 5 MiB, PDF ≤ 10 MB, text files 100k/200k characters).
  - What does not fit is shown **by its label**, never silently. For the *current turn's* attachments only, the label carries the reason:
    - `（未展示：本次附件总量已满）`;
    - `（未展示：图片超过 5 MB）`;
    - `（未展示：当前模型看不了图片）`;
    - `（未展示：当前模型读不了 PDF）`;
    - `（未展示：格式不支持）`;
    - a text file cut or not shown: `（可用 read_file 读取）` when the run has the tool.
  - Older messages keep the plain label, which keeps earlier turns stable.
  - The suffix is part of the label: `minimalTokens` counts it from the plan's start (≤ 10 × ~12 tokens), so the budget arithmetic stays exact.
  - The system text gets one sentence: 「附件后若注明“未展示”，说明你没有看到它的内容，不要猜测。」
- **Mark and numbers:** `hasMark` (S18) and `refs.plant` (S19) iterate over every name.
- **The file tool:** per attachment id (tools/file.ts:75-87), so it works for any of the N.
- **Metering:** no new rule. The run's estimate counts each shown image at `IMAGE_TOKENS` (1500) and each PDF at `pdfTokens` (metering/prices.ts:11-22). Admission and settlement are as today, one run = one charge. Today the same 10 files make several runs, so this is cheaper. Worst case added by one message: 10 × 1500 = 15 000 tokens of images, or two 10 MB PDFs.
- **Groups:** the call is the message; a call at or before the topic start is shown "as its text only" (context.ts:577: `case when m.seq > $3`), now for all its attachments. The proactive judge sees one line per message (S30).

## 6. Each reader: its change

| # | Change |
|---|---|
| S1 | `attachments?: AttachmentRef[]` in `MessageBody`; `attachmentsOf`, `attachmentsSql`, `ATTACHMENTS_PER_MESSAGE = 10` |
| S2 | wire `attachments` (2-10) beside the deprecated `attachment`; quote `attachmentCount` |
| S3 | `attachmentIds`, the either/or refine, the refine on visible text |
| S4 | `attachmentIds` in `SendInput`; claim all, body by rule §2.2, link all |
| S5 | §3.2 |
| S6 | first name + `attachmentCount` |
| S7 | no change: a filter on `kind` only |
| S8, S10 | `message_file_names(m.body) ilike …`; migration 081 |
| S9 | `attachments: {id,name}[]` from `attachmentsSql` |
| S11 | `claimAttachments(t, ids, …)` and `linkAttachments`; the old single forms deleted |
| S12, S13 | no change: per attachment row through `message_id` |
| S14 | `UPLOADS_PER_HOUR` 60 → 200 (open question 2) |
| S15-S17 | read `attachmentsSql`; the quoted message's labels: the first name + 「等 N 个」 |
| S18, S19 | iterate over the names |
| S20 | records for every attachment of every entry the plan may keep (same `findDownloadable`, Agent as reader) |
| S21 | `show(slot, index, a)`; records the reason a current-turn attachment was not shown |
| S22-S26 | the array, label suffix, `(slot,index)` offers, attachment parts before the text |
| S27 | `attachments: []` |
| S28, S29 | array; the line label lists up to 3 names then 「等 N 个」 |
| S30 | `[文件×N] text‖names` |
| S31 | `file` for one; `files:[{ref,name}]` for several (tool output only; history replays never store results) |
| S32 | `attachments.length > 0` (an Agent never sends files; kept exact) |
| S33, S34 | `attachment_names` (joined 「、」, first 3 + 等 N 个) |
| S35 | none (per-file cap unchanged; §7) |
| S36 | document the route changes, the new error, `/api/site` field |
| no-change list | file tool and refs: per id. Errands' loader: `kind='file'` means "has a caption", still true. Memory review, reviewer, hearsay, catch-up, dream, unread, push, account deletion check, prices, gateway: they read the text, the kind or counts, never a file, and one message stays one message. |
| W1 | `sendMessage` doc; `getSite` field |
| W2-W4 | pending entries hold `items[]`; staging actions `stage`, `unstage`, `retryItem`; the upload queue per item (3 at once, unchanged); `deliver` sends `attachmentIds` (or `attachmentId` when the server is old, §2.3) |
| W5, W6 | `attachments` view array; kind `image` / `file` for N=1 (unchanged), `album` for N≥2; `text` = the caption |
| W7 | 「[3 个附件]」 / first name + 「等 3 个文件」 |
| W8 | `sameContent` compares ordered id lists |
| W9 | names joined 「、」 · caption |
| W10 | 「[3 张图片]」, 「[3 个文件]」, mixed 「[3 个附件]」; a caption follows: 「[3 个文件] 这些都是什么文件？」 |
| W11 | `AlbumBody`, below |
| W12 | used for each non-image item in the list |
| W13 | one viewer entry per image attachment (`id` `m{seq}:{i}`), so the viewer can swipe through an album |
| W14 | 下载 per item (in the viewer and each file card); the menu target is the album |
| W15, W16 | §4 |
| W17 | new classes `attachment-album`, `album-cell`, `album-more`, `staged-*` |
| W18 | `sendFile` helper: `setInputFiles` then press 发送; new `sendFiles(page, title, files, text)` |

**Album rendering** (`AlbumBody` in pages/Messages.jsx; CSS in the chat stylesheet):
- **Images**, a grid at `thumbMaxWidth` (ui/thumbSize.js): 2 → two columns; 3 → one wide over two; 4 → 2×2; 5-10 → three columns, cells square and cropped from the middle, a 2 px gap, the bubble's radius outside. Each cell is a button 「图片 i/N：name」 that opens the viewer.
- **Videos, audio and other files:** a list of file cards under the grid, in order.
- **Caption:** a bubble under both (the existing `Caption`).
- **Widths:** at 360 and 402 px the grid takes the bubble column (82%) and the cells never go under 72 px; on desktop up to the 480 px thumbnail limit.

## 7. Limits and abuse

| Limit | Value | Where | Refusal in the composer |
|---|---|---|---|
| attachments per message | 10 | service schema, client staging | extra items not staged, with a line |
| per file | `ATTACHMENT_MAX_BYTES` (1 GiB) | upload, client check | failed chip 「超过 1 GB」 |
| per message total | **none** (see below) | — | — |
| quota per person | 20 GiB, sent + unsent | upload | failed chip 「存储空间已满」 |
| uploads | 200/h (was 60), 3 at once | upload | failed chip 「上传太频繁，稍后重试」 + 重试. The client never runs more than 3 at once, so the 429 for a 4th one does not happen in practice |
| sends | 120/min | send | as today |

**No per-message byte cap.** The bytes arrive through separate uploads, each already capped, rate-limited and counted against the quota. A cap at send time would refuse *after* the bytes were stored, wasting them. The model's own limit (20 MiB per call) is enforced where it matters and is told to the model (§5). Abuse by many unsent uploads is bounded by the quota and the 60-minute sweep, as today.

## 8. Tests and order of work

**Unit (service):**
- `attachmentsOf`/`attachmentsSql` on old and new bodies;
- the send schema (1, 10, 11, repeats, both fields, no text with ids);
- `ContextPlan` with N attachments in one entry: order, the 20 MiB cut in the sender's order, image cap across turns, suffix reasons, `minimalTokens` with suffixes;
- labels in summary and proactive lines.

**Integration (service, real Postgres, tests/ pattern):**
- send 3 ids → one `file` message, body order = request order, all three rows linked;
- a duplicate `clientTxn` → stored message;
- another user's id / already sent / swept → 400 `attachment_unavailable` with exactly the ids, nothing stored;
- retry under the same `clientTxn` with fresh ids;
- `attachmentId` still works and stores today's exact body (byte comparison);
- download each attachment as a member, 404 as a stranger and for a late joiner;
- sweep ignores linked rows;
- search finds the message by its 2nd file name (migration 081 on a table holding old rows);
- one Agent run per message with N parts; a group `@` in the caption calls once;
- a 3rd PDF is not shown and its label says so;
- quote of an album;
- `/api/site.attachmentsPerMessage`.

**Web unit (vitest):** staging reducer (add, remove, fail, retry, the 11th ignored, draft kept across conversations), `deliver` body, old-server fallback, `sameContent`, `lastPreview`, quote text, `searchHitView`, viewer image list.

**e2e (Playwright, at 360×780 and 402×874, and desktop):**
- pick an image, a PDF and a CSV; type 「这些都是什么文件？」; remove one; send;
- the album and list render with no horizontal overflow and the 44 px targets;
- the Agent answers **once** (stub model sees 2 attachments + text);
- paste a PDF stages it; a drop stages;
- a refused file (over the client's limit) does not lose the others;
- a single file → pick + Enter;
- leaving and returning keeps the chips.

**Tasks** (∥ = can run at the same time; each owns its files):

| T | Work | Owns | After |
|---|---|---|---|
| T0 | helpers, types, constant, error code, `/api/site` field | messages/model.ts, errors.ts, the site route | — |
| T1 ∥ | send, wire, claim/link, upload rate, README; tests | messages/send.ts, routes.ts, read.ts, attachments/store.ts, attachments/routes.ts, service README | T0 |
| T2 ∥ | search: migration 081, search.ts, whispers, elsewhere, own-words, tools/search.ts | migrations/081_*, messages/search.ts, whispers/store.ts, agents/tools/{search,elsewhere,own-words}.ts | T0 |
| T3 ∥ | Agent context, plan, labels, summary, proactive, port-impl entries | agents/context.ts, agents/runtime/context.ts, agents/summary/*, agents/proactive/candidates.ts, agents/port-impl.ts (3 lines) | T0 |
| T4 ∥ | web data: staging in drafts, uploads per item, deliver, pending, view models, selectors | data/{actions,model,viewmodel}.js, state/selectors.js, api/routes.js | T0 (wire spec only) |
| T5 ∥ | composer: chips, paste/drop/pick staging, a11y | pages/Composer.jsx, useSendFiles.js, ChatView.jsx, the composer CSS | T4 |
| T6 ∥ | album/list rendering, viewer, actions, allowlist | pages/Messages.jsx, ui/MediaBody.jsx, ui/ImageViewer.jsx, messageActions.js, BubbleMenu.jsx, markdownRules.js, the album CSS | T4 |
| T7 | e2e helpers and the new spec; update every `sendFile` caller | web/e2e/** | T1, T3, T5, T6 |

T1, T2, T3 and T4 run in parallel once T0 is in; T5 ∥ T6. The CSS: T5 and T6 edit separate sections. If the chat stylesheet is one file, T6 adds a new `styles/album.css` instead.

## 9. Open questions for the owner

1. **Should a single file with no words still go out the moment it is picked?** Recommendation: **no**. Every file waits as a chip until you press 发送 (or Enter). It costs one tap, and it is what lets you add a question, which is the point of this change. Sending instantly when the box is empty would make the same pick behave two ways.
2. **May people upload more files per hour?** Today the limit is 60 uploads an hour, which is six full messages of 10 files. Recommendation: **raise it to 200 an hour**, keep 3 at once and keep the 20 GB storage quota. The quota and the per-file limit are what stop abuse.
3. **When an Agent could only look at some of the files (too large in total, or its model cannot see images or PDFs), should the person be told under the reply?** The Agent itself is always told, so it will not guess. Recommendation: **yes**, a quiet line under the reply, seen only by the person who asked, e.g. 「这次只看了 6 / 10 个附件（其余太大）」. It would be built like the existing line that says a call was refused.
