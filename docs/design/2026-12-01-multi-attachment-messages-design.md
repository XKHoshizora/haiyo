# Several attachments in one message — design, revision 2 (2026-12-01)

The owner's request (2026-12-01): a person stages several files (image, PDF, spreadsheet…) as chips above the text box,
types 「这些都是什么文件？」 and sends everything together; an Agent addressed by it answers **once**, about all of them.
Design only; no product code. Paths are relative to `app/service/src` (service) or `app/web/src` (web) unless given in full.
Revision 2 answers the independent attack on revision 1 (`36b63005`, verdict "unsound as written"); §12 maps each finding to its change.

**The owner's decisions (binding).** (a) Every picked file waits as a chip until 发送 is pressed, a single file with no words
too (「等我按发送，万一我还想追加呢？」). (b) When an Agent looked at only some of the files, the asker is told in a quiet line
under the reply — no silent truncation. (c) Uploads an hour: 60 → 200.

## 1. Today, as the code has it

| Topic | The code says |
|---|---|
| One file a message | `body.attachment` (messages/model.ts:93-120), send field `attachmentId` (messages/routes.ts:32). The table allows many: `attachments.message_id` (migrations/002_core.sql:126) is not unique; `linkAttachment` (attachments/store.ts:120) links one row and refuses a linked one. |
| The send schema | `z.object` (routes.ts:28): an unknown key such as `attachmentIds` is **stripped, not refused**. With visible text the message is stored without its files. |
| An unknown API route | 404 `{error:"not_found"}` (errors.ts:83) — the same answer as a conversation that is gone. |
| Who learns `/api/site` | Only the signed-out pages (auth/screens.jsx:161-172). A signed-in tab never asks. Every (re)connect of the sync layer refetches `/api/sync` (data/sync.js:208-221); a service restart closes every socket. |
| The web's send | `useSendFiles` (pages/useSendFiles.js:41) sends **one message per file at pick**; `deliver` (data/actions.js:125-143) posts `attachmentId`. |
| Lost answers | The wire has no `clientTxn` (model.ts:252). A pending entry is matched to a pushed message only while `sending` (`sameContent`, viewmodel.js:748, 999); after a timeout it is `failed` beside the stored one. A retry with the same key returns the stored message, **whatever the retry carries** (send.ts:53-61). |
| Error details | `apiErrorOf` (api/http.js:182) and `errorOf` (actions.js:98) keep a fixed list of fields; any new detail (e.g. ids) is dropped. |
| Drafts | `setDraft` (data/model.js:1006) writes the whole draft as text (+mentions); `resetKeepingDrafts` (:1016) keeps drafts and pending entries over a sign-out of the same account; `refillComposer` (:929) refuses file entries. |
| Drops | A zero-byte untyped dropped item is taken for a folder when the browser cannot tell (useSendFiles.js:17). The service accepts a 0-byte file. |
| The trigger | One `maybeTrigger` per stored message (agents/runs.ts:1811). A queued, unclaimed, same-caller reply absorbs it (`foldInto`, :990); a busy Agent makes it wait in `deferred_calls`, at most `DEFERRED_PER_PAIR` = 8 (:909, refusal `too_often` :1010). |
| Model limits | runtime/context.ts:16-38: images PNG/JPEG/WebP ≤ 5 MiB, ≤ 10 a call; PDF ≤ 10 MiB; text 100 000 chars a file, 200 000 a call; 20 MiB of attachments a call. Each is checked on its own (`offer`, :415-428; `show`, context.ts:1078-1106), and an attachment that does not fit is skipped and the next tried. Groups: 12 000 tokens of history (`AGENT_GROUP_CONTEXT_TOKENS`, config.ts:968) against 1 500 per image. Two failed blob reads before any success abort the build (`BlobStoreDown`, context.ts:1070). |
| Model layout | In a group the speaker's label is the start of `entry.text` (`labelledEntry`, context.ts:695); the attachment part follows the text (runtime/context.ts:464-465); an image part carries **no** name or number (:177-178). |
| Metering | A reply with tools resends the whole call each round; each round is estimated with images at `IMAGE_TOKENS` and PDFs at `pdfTokens` (metering/prices.ts:11-22) and settled as the sum of rounds (runtime/worker.ts:179-205). |
| Uploads | `POST /api/conversations/:id/attachments` (attachments/routes.ts:337-370): 60 an hour, counted when the request arrives, before the per-person slot (3 at once, process-wide, `slots.ts`) — two tabs share the 3; the 4th gets the same plain 429 as the hourly limit. A row exists only once its bytes are stored (`insertAttachment`, store.ts:47). Quota 20 GiB of rows, sent or not (:31). Unsent rows swept after 60 min (sweeper.ts:7). |
| Migrations | All pending ones run in **one transaction** (migrate.ts:7-23): no `create index concurrently`. |
| Errand instructions | Only `kind='text'` messages are read (errands/ask.ts:366); a file's caption is not an instruction today. Reports read captions marked `caption` (errands/loaders.ts:147, runtime/prompt.ts:389-409). |
| Citations | A file citation stores only its message (`Cite`, messages/lookups.ts:89; refs.ts:118). |
| Replies, downloads | 回复 is offered for `text` and `image` only (Messages.jsx:357, messageActions.js:52). A file's `msg.text` is its name (viewmodel.js:549); 下载 saves under it (messageActions.js:62). |
| Share target, recall | None (no `share_target`; no route deletes a message). |

## 2. Data model

**Choice: an array in the body, the existing table for the links** (rev. 1's option A; B — a join table — only moves the
order into a table; C — a group of single messages — breaks the trigger, quotes, unread and captions, which are per message).

- **One attachment:** exactly today's body `{text?, replyToSeq?, attachment}` and kind `file`, byte for byte, written only by
  today's route (§4.1).
- **Two to ten:** `{text?, replyToSeq?, attachments:[{id,name,size,inline,mime?},…]}`, in the sender's order, **no**
  `attachment` key, kind `file`. Called an **album** below. No backfill.
- Helpers in messages/model.ts, the only way any reader reaches files: `attachmentsOf(body)` (TS) and `attachmentsSql(m)`
  (`case when m.body ? 'attachments' then m.body->'attachments' when m.body ? 'attachment' then jsonb_build_array(m.body->'attachment') else '[]' end`).
- **Migration `081_message_files.sql`** (ordinary, runs inside the deploy's one transaction):
  - `message_file_names(body jsonb) returns text immutable`: the names joined by `\x1f` (never in a name: `sanitizeFileName`
    strips every `Cc`, attachments/routes.ts:65); a trigram GIN index on it, created **without** `concurrently`. The build
    takes a write lock on `messages` for its duration; measure on a copy of production before deploying.
  - 007's index **stays** (a rollback's search uses its expression); a later release drops it.
  - `agent_runs.attachment_coverage jsonb null` (§6.4).
  - Down: drops the column, the index and the function; `DOWN_REMOVES` (migrate.ts:31) says the coverage lines are lost.

## 3. Rollout: readers first, writers behind a switch

**Step 0 — readers (ship and deploy first).** Every reader that tells a file message by the singular field learns the
album shape, service and web (§8, rows marked 0). Nothing can write an album yet, so step 0 changes nothing that exists:
tests compare, for every old row shape, the wire, search results, tool outputs, the model's parts, summary and proactive
lines and the web's rendering before and after (§10). It also carries the switch `ATTACHMENTS_PER_MESSAGE` (config.ts,
default **1**) and `GET /api/site` `attachmentsPerMessage` (1 or 10), and the web reads it on every sync connect.
**The owner's-words search filters by kind:** `searchRows` gains `textOnly` (`and m.kind = 'text'`), `search_own_words`
sets it and also skips any row whose kind is not `text` — so a caption is never returned as the owner's words by the step-0
worker or any later one. A worker older than step 0 cannot be made safe; hence the rule below.

**Step 1 — writers.** The album route (§4.2), the composer (§5), errands' and citations' changes. Deployed with the switch at 1.

**Switch on.** Once every instance runs step 1, the operator sets `ATTACHMENTS_PER_MESSAGE=10` and restarts. The restart
closes every socket; every signed-in tab reconnects and re-reads `/api/site` (the step-0 web asks on each connect, first and
reconnect). A tab also re-reads it on any refusal of the album route. Until it has an answer it assumes 1.

**Rollback floor.** Once the switch has been on, never roll back below step 0 (README, Deployment, says so with the reason:
captions in the owner's-words search). Rolling back to step 0 is safe: the album route is gone (404), every reader handles
albums, files stay linked and downloadable.

| Case | What happens |
|---|---|
| Tab from before step 0, after switch-on | Sends one message per file at pick (today's code, still accepted). Receives albums with the compatibility field `attachment` = the first file (§4.4): it shows the **first file and the caption**; the other files are not shown until it reloads. No compatibility field can make that code draw more. The switch is turned on no sooner than **7 days** after step 0 is deployed; the field is sent for **30 days** after switch-on, then removed. The iOS shell loads the site in a WKWebView: a page it keeps is such a tab. |
| Step-0 tab (switch off or on) | Renders albums fully; its composer is today's (one message per file). |
| Step-1 tab, switch off or a server without the route | One chip → today's route. Two or more chips → 发送 is disabled with 「现在一条消息只能带 1 个附件」. If the route answers 404 or 409 `albums_unavailable` anyway (a rollback, a stale answer), the whole draft returns to the composer (text, chips with their uploaded ids, quote, mentions) and the line says 「暂时不能一次发多个附件，内容都还在」; the tab re-reads `/api/site`. |
| Rollback to step 0 with albums stored | §8's step-0 readers show them; the coverage column and the index stay. |

## 4. Wire

### 4.1 One attachment — unchanged
`POST /api/conversations/:id/messages {clientTxn, text?, attachmentId?, replyToSeq?, mentions?}` stays exactly as today and
is the only way to send 0 or 1 file, from every client. Step 1 adds only the frozen-payload check of §4.3.

### 4.2 Two to ten — a separate route
```json
POST /api/conversations/:id/albums
{ "clientTxn": "k3J…", "text": "这些都是什么文件？", "attachmentIds": ["u1","u2","u3"], "replyToSeq": 41,
  "mentions": [{"id":"…","start":0,"length":3}] }
```
- `z.strictObject` (an unknown key is 400, never stripped); `attachmentIds`: **2-10** uuids, no repeats; text optional.
  A server without the route answers 404; with the switch at 1, 409 `albums_unavailable`. Same 120/min send budget.
- In one transaction, under the conversation lock (`lockForWrite`, which also serialises two sends racing for an id):
  repeat check (§4.3); `assertCanSend`; quote; **claim all**:
  `select … from attachments where id = any($1) and conversation_id = $2 and uploader_id = $3 and message_id is null order by id for update`.
  A row exists only once its upload completed, so "completed" is implied. Rows found ≠ ids → **400 `attachment_unavailable`**
  `{ids:[{id, state}]}`, `state` = `sent` (my own upload, already in a message) or `gone` (no unsent upload of mine with this
  id: swept, or never mine — nothing about anyone else's rows is told). Then mentions, `insertMessage(kind 'file')`,
  `linkAttachments` (`update … where id = any($1) and message_id is null`, rowCount ≠ N → 400, rolled back). Any refusal
  rolls the whole transaction back: **all ids are linked or none**; a losing racer stores and links nothing.
- Then, as today, the trigger, the publish and the proactive note (routes.ts:85-101), once.
- The new codes go through every layer: `ErrorCode` (errors.ts), `apiErrorOf` keeps `ids`, `errorOf` passes them on.

### 4.3 Idempotency
- `clientTxn` is minted when 发送 is pressed; the client freezes the payload (caption, ordered ids, quote, picked mentions)
  with it and retries only that payload.
- A repeat key (either route) returns the stored message only when the request matches it: the same text, the same ordered
  ids (none, `[attachmentId]` or `attachmentIds`), the same `replyToSeq`, and every picked mention among the stored ones (the
  stored list adds what the reading at send found typed, so equality would refuse honest retries). Otherwise **409
  `client_txn_reused`** (today's code for an unreadable repeat). Today's web never varies a retry, so nothing it does changes.
- A refused send stored nothing, so its key is free: re-uploaded ids may be sent under it.
- **Lost answer:** the tab retries once, at once, with the same key (→ the stored message, `duplicate:true`). Independently,
  a pending entry, sending **or failed**, is matched to a held message of mine with the same ordered ids: an id is linked to
  one message only, so the match is exact and needs no `clientTxn` on the wire.
- **Automatic re-upload only for a confirmed expiry:** every refused id `gone` **and** its chip uploaded more than
  `uploadKeptMinutes` ago (`/api/site`, the sweep age, 60). Then the kept `File`s are uploaded once more and the album sent
  under the same key. `sent`, or `gone` earlier than that, is shown and never re-uploaded (a racer lost).

### 4.4 Read
- One file: today's `attachment` only. Album: `attachments:[…]` **and**, for the support window, `attachment` = the first
  (schema: deprecated). The step-0 web reads `attachments ?? [attachment]`.
- Quote of an album: `kind:"file"`, `attachmentName` = the first name, `attachmentCount: N` (absent for one).
- A reply's `coverage` (§6.4), to the asker it concerns only. A file citation gains `attachmentId` (§7.1).

| Condition | Answer |
|---|---|
| 1 or 11+ ids, repeats, unknown key | 400 `invalid_request` |
| an id not claimable | 400 `attachment_unavailable {ids:[{id,state}]}` |
| switch at 1 | 409 `albums_unavailable` |
| repeat key, different payload | 409 `client_txn_reused` |
| upload: per-file cap, quota | 413 `too_large`, 413 `too_large {reason:"quota"}` (unchanged) |
| upload: hourly limit / 4th at once | 429 `rate_limited` / 429 `rate_limited {reason:"busy"}` (new detail) |

## 5. The composer

**Staging** lives in `model.staged[convId]` — **not** in `drafts`, so `setDraft` never touches it — as items `{key, name,
size, mime, thumb (object URL, images), status: queued|uploading|done|failed, progress, id?, error?, uploadedAt?}`; the
`File`s sit in the actions layer by key. Each tab stages for itself. Pick (both pickers have `multiple`), paste (any file
now, not only media) and drop all call one `stage(files)`; each item uploads at once (3 at a time per tab).

| Event | What happens |
|---|---|
| Pick / paste / drop | One chip per file, in order. The same file twice = two chips, two uploads. A 0-byte file is staged (the service takes it); a dropped 0-byte untyped item is staged when the browser says it is a file, taken for a folder otherwise (as today). Past 10, the rest are not staged: 「一条消息最多 10 个附件，已忽略 N 个」. Over 1 GiB: a failed chip 「超过 1 GB」. Where sending is blocked: nothing staged, the hold notice. |
| Upload fails | That chip in error colour with its reason (uploadErrors.js) and 重试 / ×; the others go on. A 429 `busy` (another tab holds the slots) is retried by itself after 2 s, up to 5 times; the hourly 429 fails the chip 「上传太频繁，稍后重试」. |
| × on a chip | Removed; an upload in flight is aborted (nothing stored; it still counted in the hour). A finished one is left to the sweep. A late success or failure of a removed chip is ignored. |
| Switch conversation | Chips stay with their conversation and keep uploading; the text draft is saved as today. Coming back shows them as they are. |
| Left / removed from the conversation | Its chips are dropped. |
| Sign-out, or another account | All chips dropped, uploads aborted, `File`s and object URLs released (`resetKeepingDrafts` drops `staged`). Text drafts kept as today. |
| 发送 state | Disabled, with the reason under the button, while: any chip uploading (「附件还在上传（3/5）」), any failed (「有 1 个附件上传失败：重试或移除后再发送」), 2+ chips and the site allows 1, the text too long. Enabled with visible text or ≥ 1 chip, all `done`. Enter does the same; Backspace in an empty box never removes chips. |
| 发送 | The snapshot (text, mentions, quote, ordered ids) becomes a pending message and the composer clears at once: a paste meanwhile starts the next draft. 0 or 1 chip → §4.1; 2-10 → §4.2. |
| Sent | The answer, the push, or the id match of §4.3. |
| Refused: `albums_unavailable`/404, `bad_mentions` | The snapshot returns to the composer when it is empty (chips as `done` with their ids); otherwise the pending stays failed with 编辑, enabled once the composer is empty. |
| Refused: `attachment_unavailable` | §4.3: a confirmed expiry re-uploads once by itself; else failed, 「N 个附件已在另一条消息里发出」 / 「N 个附件已失效」, with 编辑 (returns the rest) and 删除. |
| Other failure | Failed with 重试 (same key, same payload) and 删除. |

- **Accessibility:** the chip row is `<ul aria-label="待发送的附件，共 N 个">`; a chip's name 「图片 photo.jpg，2.1 MB，已上传」 /
  「…，上传中 40%」 / 「…，上传失败：超过 1 GB」; × 「移除 photo.jpg」 (24 px drawn, 44 px target by `::after`); removing focuses
  the next ×, else the box. The live region (Composer.jsx:387) says 「已添加 3 个附件」, failures, 「已发送」.
- Chips: 64 px thumbnails (56 under 400 px), a horizontally scrolling row; the image hint (ChatView.jsx:283-296) shows
  while a staged image waits for a model that cannot see images.

## 6. The Agent side

### 6.1 The promise: one trigger per committed message per addressed Agent
| Condition | Outcome for the album |
|---|---|
| Agent idle | One run for the whole album. |
| A reply of the same caller is queued, unclaimed, nothing waiting | Folded into it (`foldInto`): that one reply answers it with what came before. |
| A reply is under way | One waiting slot (`deferCall`) — not ten as with ten single messages; answered with the next reply. |
| Eight already waiting | The album is refused whole with today's `too_often` line on the sender's message. |
| Two Agents mentioned in a group | Each answers once, as each would a text. |
| A visitor in a social conversation | The owner's limits as for any message (`refusedByOthersLimit`, the minute limits); a supervisor's interjection cancels or interrupts the reply as today. |
| Owner over their own minute | `rate_limited` run, as today. |

### 6.2 What the model is shown
- `ContextEntry` gains `lead` (the group speaker's label, moved out of `text`) and `attachments: ContextAttachment[]`.
- **One attachment: exactly today's parts** (lead+quote+caption text, then the attachment), so no existing prompt changes.
- **An album:** the lead first; then for each attachment, in the sender's order, a text part with its label and number
  (`[图片 f2：a.png]`, `[文件 f3：b.pdf]`, with the reason suffix when not shown) **followed by** its content (image, PDF or
  text); then the quote and the caption. Consecutive speakers in one turn can no longer have files under the wrong name.
- **Reserved first:** `minimalTokens` of an album = lead + caption + every label (names ≤ 255 characters, ≤ 10). When the
  newest message alone is over the budget, the caption is cut from the front as today; the labels are never cut.
- **Offer order:** the current turn's messages newest first, within an album first to last; then older messages likewise.
  Each limit is checked on its own — 10 images, 5 MiB an image, 10 MiB a PDF, 100 000 / 200 000 characters of text, 20 MiB
  a call, and the token budget — and a file that cannot fit is skipped and the next tried (today's loop, kept).
- Worked limits: four 5 MiB images fill 20 MiB; three 2 MiB PDFs fit; ten small images need 15 000 tokens, so a group
  reply (12 000) shows about seven and records the rest as `budget`.
- One sentence in the system text: 「附件后若注明“未展示”，说明你没有看到它的内容，不要猜测。」

### 6.3 What is recorded per attachment
For each attachment of each current-turn album: `shown`, `truncated` (a text cut by `CUT_MARK`) or `omitted`, with the
reason: `budget`, `call_bytes`, `images_max`, `image_size`, `image_format`, `no_vision`, `pdf_size`, `no_pdf`,
`text_budget`, `not_text`, `read_failed`. The model's label suffix and the asker's line come from this one record. Two
failed reads before any success still fail the run (`BlobStoreDown`: the store is down; the run fails and can be retried).

### 6.4 The asker's quiet line
- Stored in `agent_runs.attachment_coverage`: `[{seq, senderId, n, items:[{i, state, reason?}]}]`, only for albums with at
  least one item not `shown`. Written with the run's context build.
- Rendered as `coverage` on the reply message (`postingRun`), **to the reader who sent that album only**, in muted text under
  the reply, like the refusal line (`refused`). One line per album; other askers of the same reply see their own or none.
- Text: 「只看了 {k}/{N} 个附件：{groups}」, or 「{N} 个附件都看了，其中 {t} 个只看了前一部分」 when only truncated; groups are
  「{n} 个{phrase}」 joined by 「，」:

| reason | phrase | reason | phrase |
|---|---|---|---|
| budget | 放不下（这次对话内容太多） | pdf_size | PDF 超过 10 MB |
| call_bytes | 超出一次能看的总量（20 MB） | no_pdf | PDF 当前模型读不了 |
| images_max | 超出一次能看的 10 张图片 | text_budget | 文字超出一次能读的总量 |
| image_size | 图片超过 5 MB | not_text | 内容不是文字，看不了 |
| image_format | 图片格式看不了 | read_failed | 暂时读不出来 |
| no_vision | 图片当前模型看不了 | truncated | 只看了前一部分 |

Example: 「只看了 7/10 个附件：2 个PDF 超过 10 MB，1 个暂时读不出来」.

### 6.5 Metering
No new rule and **no promised saving**. Each round of a reply sends the whole call again, so each round's estimate counts
every shown image at 1 500 tokens and every PDF at `pdfTokens`, and settlement adds the rounds (reported usage, or the
estimate where a round reported none). A reply with three tool rounds over ten images pays for the images three times,
exactly as it would for one image today. Daily totals and others' points count as today (one usage record per reply).

## 7. Other readers

### 7.1 Search, citations, replies, downloads
- **Search** matches `message_file_names(m.body)` or the text. A hit names the **matched** file first: the web lists names
  containing the term first (SearchHits.jsx), then 「等 N 个附件」 and the caption; the Agent's `search` result keeps `file`
  for one file and gives `files:[{ref,name}]` for an album, matched first, at most 3, then `moreFiles: N`.
- **Elsewhere** (agents/tools/elsewhere.ts): the whisper's hit keeps the matched name when the text did not match, and
  `hitOf` shows that name, not the caption.
- **read_file** works per attachment id already (tools/file.ts:75); its instructions (tools/index.ts:126, 203) name
  `files[].ref` beside `file.ref`.
- **Citations:** a file citation stores `attachmentId` beside its message (refs.ts `targets`, lookups.ts `Cite`); the web
  (ui/cites.jsx) opens the album at that file (the viewer for an image, the card scrolled into view for others). Old
  citations, without it, jump to the message as today.
- **Replying to an album is allowed** (and to a one-file message, for the same rule): the quote chip and preview show the
  caption, or 「N 个附件」 when there is none (one file: its name, as today).
- **Downloads** use each file's own name (`save(item.url, item.name)`), never the caption; for one file `msg.text` stays
  its name.

### 7.2 Errands
- A message with attachments is **not an errand instruction** in this version (files cannot travel in an errand). When the
  run's calls hold the owner's file messages and no text message, `ask_agent` answers the new unstored state `with_files`,
  note: 「主人这次的话是和文件一起发的。带着文件的消息现在不能用来托办（文件带不过去）。用你自己的话告诉主人：想让你去找别的
  Agent，就不带文件、单独说一次。」 With a text message among the calls, that text is read as today.
- Reports: a file message in the thread becomes `{from, caption, files: N}` (caption absent when empty — today such a
  message is skipped). `REPORT_DATA` gains: 「files 是随这句话一起发的文件个数（文件本身你看不到）」.
- Memory review reads the caption only (memory/review.ts:158-179): unchanged. The rolling summary's line puts the caption
  first, then the labels in what weight is left, then 「等 N 个附件」 (summary/job.ts `lineText`).

### 7.3 Web rendering (`AlbumBody`, pages/Messages.jsx; styles/album.css)
- Images in a grid at `thumbMaxWidth`: 2 → two columns; 3 → one wide over two; 4 → 2×2; 5-10 → three columns, square cells
  cropped centred, 2 px gaps, the bubble's radius; each cell a button 「图片 i/N：name」 opening the viewer, which swipes
  through the album (one entry per image, id `m{seq}:{i}`). Other files: a list of file cards under the grid. Caption below.
- At 360 and 402 px the grid takes the bubble column (82%), cells ≥ 72 px; on desktop ≤ 480 px.
- List preview: 「[3 张图片]」, 「[3 个文件]」, mixed 「[3 个附件]」, then the caption. One message: one unread, one push
  without content (push/notify.ts:12).

## 8. Every reader and its change (step 0 = before any album can exist; 1 = with the writers)

| # | Where | Step | Change |
|---|---|---|---|
| S1 | messages/model.ts:93-120, 252-279 | 0 | `attachments?`, helpers, constant, wire `attachments`, quote `attachmentCount`, `coverage`, cite `attachmentId` |
| S2 | messages/read.ts:280-283 `toWire` | 0 | album → `attachments` + compatibility `attachment` |
| S3 | messages/read.ts:293-295 quote | 0 | first name + count |
| S4 | messages/read.ts (reply `coverage`) | 0 | the asker's line, §6.4 |
| S5 | messages/search.ts:34 `matchOn` | 0 | `message_file_names` |
| S6 | messages/search.ts:206 `searchRows` | 0 | `attachments` from `attachmentsSql`, `kind`, option `textOnly` |
| S7 | agents/tools/own-words.ts:94 | 0 | `textOnly`, and skip any non-`text` kind (**the disclosure fix**) |
| S8 | agents/tools/search.ts:285-325 | 0 | `files[]`, matched first |
| S9 | agents/tools/elsewhere.ts:170, 227; whispers/store.ts:235-282 | 0 | matched name kept and shown |
| S10 | agents/tools/index.ts:126, 203 | 0 | read_file wording |
| S11 | agents/context.ts:577, 614-655 | 0 | `attachmentsSql`; quoted album label 「[N 个附件：first 等]」 |
| S12 | agents/context.ts:701-703, 849, 869-874 | 0 | mark, numbers, records over every attachment |
| S13 | agents/context.ts:1078-1110 `buildContext` | 0 | `(slot, index)`, the record of §6.3 |
| S14 | agents/runtime/context.ts:47-102, 186-191, 321-465 | 0 | `lead`, array, album layout, reserve, offers |
| S15 | agents/port-impl.ts:1367, 1680, 1793 | 0 | `attachments: []`; store `attachment_coverage` |
| S16 | agents/summary/store.ts:86-105; job.ts:241-252 | 0 | array; caption first in the line |
| S17 | agents/proactive/candidates.ts:212-226 | 0 | `[文件×N] caption‖names` (N=1 line unchanged) |
| S18 | migrations/081; migrate.ts; config.ts; app.ts `/api/site` | 0 | §2, §3 |
| S19 | messages/routes.ts, send.ts | 1 | album route, freeze check |
| S20 | attachments/store.ts:103-126 | 1 | `claimAttachments`, `linkAttachments` (single forms kept for §4.1) |
| S21 | attachments/routes.ts:20, 270 | 1 | 200/h; `reason:"busy"` on the slot's 429 |
| S22 | errors.ts | 0 | codes (unused until step 1) |
| S23 | errands/ask.ts:364-370, 591; agents/tools/ask.ts:34-50 | 1 | `with_files` |
| S24 | errands/loaders.ts:146-179; runtime/prompt.ts:389-409 | 1 | `files: N`, wording |
| S25 | agents/tools/refs.ts:110-120; messages/lookups.ts:89 | 1 | cite `attachmentId` |
| S26 | service README | 0, 1 | wire fields and site field (0); the route, codes, limits (1) |
| — | checked, no change | — | tools/file.ts (per id); `findDownloadable`, sweep (per row); memory review/reviewer/hearsay/catch-up/dream (text and kind); unread (sync/read.ts:164), push, runs.ts trigger, prices, gateway part types |
| W1 | data/viewmodel.js:60-81, 491-570, 1162-1175 | 0 | `attachments` view, kind `album`, quote, search hit |
| W2 | state/selectors.js:115-116 | 0 | list preview |
| W3 | pages/Messages.jsx:51-139, 357; pages/messageActions.js:52-62; ui/BubbleMenu.jsx | 0 | `AlbumBody`, 回复 on file messages, per-item 下载 |
| W4 | ui/MediaBody.jsx, ui/FileCard.jsx, ui/ImageViewer.jsx:243-269 | 0 | per item, album swipe |
| W5 | ui/markdownRules.js:107, 139; styles/album.css | 0 | classes |
| W6 | pages/SearchHits.jsx:86-109 | 0 | matched name first |
| W7 | data/sync.js | 0 | `/api/site` on each connect → `model.site` |
| W8 | data/actions.js, data/model.js, viewmodel.js:709-752, 998 | 1 | staging, uploads per item, album send, freeze, id match on failed entries |
| W9 | api/routes.js, api/http.js:182 | 1 | `sendAlbum`, `ids` detail |
| W10 | pages/Composer.jsx, useSendFiles.js, ChatView.jsx:278-296, 534-551 | 1 | §5 |
| W11 | ui/cites.jsx, pages/ReplyLookups.jsx:138 | 1 | open the cited file |

## 9. Limits

| Limit | Value | Counted when |
|---|---|---|
| attachments a message | 10 | the route's schema; the composer stages no more |
| per file | 1 GiB (`ATTACHMENT_MAX_BYTES`) | while streaming the upload |
| per message total | **none** | — |
| storage | 20 GiB a person | bytes of every row of mine, sent or not, from the upload's end until the row is swept; a removed chip's finished upload counts until the sweep (60 min + the sweep's interval); an aborted upload never counts; linking adds nothing |
| uploads | **200 an hour** (was 60), 3 at once a person | each upload request when it arrives, also one later refused; the 3 are shared by all of a person's tabs |
| sends | 120 a minute | one per message, whatever N |

No per-message byte cap (R11): the bytes arrive through uploads that are each capped, counted and rate-limited; a cap at
send would refuse after the bytes were stored. One message may thus carry up to 10 × 1 GiB, inside the 20 GiB quota.

## 10. Tests

**Step 0 — nothing changes, albums are read (service, real Postgres; albums inserted by SQL fixtures):**
- for each old shape (text, one image, one file, captioned, quoted, report, fixed): the wire, both search routes, the
  `search`/`elsewhere`/`own-words` outputs, the model's parts (`build()` deep-equal), summary and proactive lines, whispers —
  equal to the pre-step-0 results recorded in the test (golden values);
- an album: wire `attachments` + compatibility field, quote count, search by its 2nd name (081 applied on a table holding
  old rows), every file downloadable per slot (named and unnamed URL, GET, HEAD, Range) for a member, 404 for a stranger, a
  member of another conversation, a late joiner, after leave/rejoin, in a social conversation by its scope, each slot with
  distinct names and bytes; `search_own_words` never returns an album's caption (tests/errands-b-own-words.test.ts, run on
  the step-0 code and again on the final code);
- the model: speaker → labels/contents → caption order with two speakers in one turn; reserved labels; skip-and-continue;
  each limit alone; `coverage` records; group budget with ten images; `minimalTokens`;
- `/api/site.attachmentsPerMessage` = 1 by default; migration 081 up and down inside one transaction on a fresh database.
- Web (vitest): `messageView` of old shapes unchanged (snapshots); `AlbumBody` layouts 1-10; preview; quote; search hit;
  viewer list; per-item download names; sync reads `/api/site` on connect and reconnect.

**Step 1:**
- album route: 2/10/11 ids, repeats, unknown key 400, switch off 409; atomic race `[a,b]` vs `[b,c]` — one wins, the other
  stores and links nothing, its refusal names `b` `sent`; swept id → `gone`; freeze: same payload → duplicate, changed text,
  ids, quote or mention → 409; refused key reused with new ids → stored; `attachmentId` route stores today's body (bytes);
- trigger table §6.1, one test a row; settlement over two tool rounds with images counts both;
- `with_files`; a report with `files: N`; a citation opens its file; 200/h (attachments-ratelimit.test.ts); two sessions
  uploading 6 at once → three 429 `busy`, each retried and done.
- Web: every row of the §5 table; `deliver` shapes per chip count and site; id match of a failed entry; the 409/404 refill.
- **e2e** (360×780, 402×874, desktop): pick an image, a PDF and a CSV, type, remove one, send — the album renders without
  horizontal overflow and with 44 px targets; the stub records **binary parts** from the request (its text helper drops
  them) and sees 2 files then the caption; one reply; the quiet line; paste a PDF, drop; a single file → pick, then 发送;
  chips survive a conversation switch; a second tab uploading at the same time.
- Fixtures and helpers to update: service tests/context.test.ts:330, 484, replay.test.ts:315, tokens.test.ts:66,
  tools-refs.test.ts:432; web tests/uploads.test.js:43, image-viewer.test.jsx:13, media-player.test.jsx:19,
  markdown.test.jsx:619 (album classes), attachments.test.jsx:98, 350; e2e support/app.mjs:113-117 (`sendFile` = stage +
  发送), fixes.spec.mjs:17 (bubble selector), support/model-stub.mjs:48, 226.

## 11. Tasks

Steps are deployed in order; a later step may touch a file an earlier one owned. **Within a step no file has two owners.**

| T | Step | Work | Owns | After |
|---|---|---|---|---|
| T0 | 0 | foundation: types, helpers, constant, codes, switch, site field, migration 081 | messages/model.ts, errors.ts, config.ts, app.ts (site route), migrations/081_*, migrate.ts; tests/multiattach-model.test.ts and migration-081.test.ts (new), site.test.ts, migrate-down.test.ts | — |
| T1 ∥ | 0 | service readers: wire, quote, coverage line, search, tools, whispers, README (step 0) | messages/read.ts, messages/search.ts, whispers/store.ts, agents/tools/{search,elsewhere,own-words,index}.ts, service README; tests/multiattach-readers.test.ts, errands-b-own-words.test.ts, tools-refs.test.ts | T0 |
| T2 ∥ | 0 | Agent context, plan, record, summary, proactive | agents/context.ts, agents/runtime/context.ts, agents/port-impl.ts, agents/summary/{store,job}.ts, agents/proactive/candidates.ts; tests/context.test.ts, replay.test.ts, tokens.test.ts, context-album.test.ts | T0 |
| T3 ∥ | 0 | web readers and album rendering; site on connect | data/viewmodel.js, data/sync.js, state/selectors.js, pages/Messages.jsx, pages/messageActions.js, pages/SearchHits.jsx, ui/{MediaBody,FileCard,ImageViewer,BubbleMenu}.jsx, ui/markdownRules.js, styles/album.css (new), styles.css (its import); web tests album-render (new), image-viewer, media-player, markdown | T0 (wire spec) |
| T4 | 0 | **step-0 acceptance**: e2e album rendering from SQL fixtures at the three sizes; full service and web suites; the golden comparisons green | web/e2e/album-render.spec.mjs, web/e2e/support/albums.mjs | T1, T2, T3 |
| | | *deploy step 0; wait ≥ 7 days before switch-on* | | |
| T5 ∥ | 1 | album route, claim/link, freeze, 200/h, busy detail, README (step 1) | messages/routes.ts, messages/send.ts, attachments/store.ts, attachments/routes.ts, service README; tests/albums-send.test.ts, attachments.test.ts, attachments-ratelimit.test.ts | T4 |
| T6 ∥ | 1 | errands `with_files`, report `files`, cite `attachmentId`, trigger/metering tests | errands/ask.ts, errands/loaders.ts, agents/tools/ask.ts, agents/runtime/prompt.ts, agents/tools/refs.ts, messages/lookups.ts; tests/albums-errands.test.ts, albums-trigger.test.ts | T4 |
| T7 ∥ | 1 | web data: staging, uploads, deliver, freeze, id match, error details | data/actions.js, data/model.js, data/viewmodel.js, data/uploadErrors.js, api/routes.js, api/http.js; web tests uploads, staging (new) | T4 |
| T8 | 1 | composer, drop/paste/pick, a11y, cited-file opening | pages/Composer.jsx, pages/useSendFiles.js, pages/ChatView.jsx, pages/ReplyLookups.jsx, ui/cites.jsx, styles/staging.css (new), styles.css (its import); web tests attachments.test.jsx, composer-staging (new) | T7 |
| T9 | 1 | **step-1 acceptance**: e2e helpers and specs (§10), two tabs; then the switch-on checklist | web/e2e/** except T4's files | T5, T6, T8 |

Parallel: T1 ∥ T2 ∥ T3 after T0; T5 ∥ T6 ∥ T7 after T4; T8 after T7. Final acceptance = T4 **and** T9.

## 12. Attack round 1 → changes

Every finding was checked against the code; all hold, some sub-claims only in part (said in the row).

| # | Finding | Verdict | Change |
|---|---|---|---|
| C1 | Old server strips `attachmentIds`, stores the caption, files lost; signed-in tabs never learn `/api/site` | Holds (routes.ts:28 `z.object`; screens.jsx:161) | §3, §4.1-4.2: one file always the old route; albums on a separate route an old server 404s; the draft comes back whole; switch off by default, on after step 1 everywhere; the site is read on every connect |
| C2 | After rollback, own-words returns album captions | Holds (search.ts:206 → null; own-words.ts:94) | §3 step 0: `textOnly` + kind check, deployed before any album; step 0 is the rollback floor |
| I3 | Lost answers, changed retries acknowledged, error details dropped | Holds (send.ts:53; viewmodel.js:999; http.js:182) | §4.3: frozen payload, 409 on a different one, id match also for failed entries (no `clientTxn` on the wire needed), `ids` through every layer |
| I4 | Re-upload defeats a losing claim; access matrix | Holds. "Claim completed rows": a row only exists once complete (store.ts:47) | §4.2 all-or-none under the conversation lock; `sent`/`gone`; re-upload only for a confirmed expiry; §10 slot-by-slot access tests |
| I5 | Composer transitions lose work | Holds (model.js:1006, 1016, 931; useSendFiles.js:17) | §5 table: staging apart from drafts, sign-out, other tabs, refill of the whole snapshot, paste while sending, late results, pending uploads, 0-byte, duplicates |
| I6 | Quota and rates count different events | Holds; the rate counts each request on arrival, even one refused later | §9 "counted when"; 200/h; `busy` 429 retried; two-tab test |
| I7 | One message ≠ one reply | Holds (runs.ts:990, 1010, 1835, 1875-1913) | §6.1: one trigger per committed message per addressed Agent, each condition stated and tested |
| I8 | Misattribution, labels lost, limits, no coverage | Holds (context.ts:695; runtime/context.ts:177). The limits are already independent in code (offer/show); rev. 1 said so poorly | §6.2-6.4: lead → label+content → caption, reserved labels, per-item record, the asker's line with its wording; N=1 prompts unchanged |
| I9 | Tool rounds resend media; saving unfounded | Holds (worker.ts:179-205) | §6.5: charged per round; the saving removed |
| I10 | Search, citations, replies, downloads | Holds; "wrong download name even for one file" is true of rev. 1's plan (text = caption), not of the code (viewmodel.js:549) | §7.1: matched file first, cite `attachmentId`, replies to albums, downloads by item name, read_file wording |
| I11 | Errands, reports, review, summary | Holds; memory review already reads only the caption — kept | §7.2: `with_files`, `{from, caption, files}`, prompt wording, caption first in the summary |
| I12 | Old clients, concurrent index, ownership, acceptance | Holds (migrate.ts:7; web/tests/attachments.test.jsx shared) | §2 transactional index, 007 kept; §3 support window and what an old tab shows; §11 ownership per step, T4 + T9 acceptance |
| Minor | Fixtures, stub binary parts, CSS test | Holds | §10 list |

## 13. Open questions

1. The quiet line for a **single** file a model could not look at (today only the composer's image hint says it):
   recommendation — keep it to albums now, as the owner's words were about "some of the files".
2. Removing a finished chip leaves its bytes on the quota for up to about an hour. A delete route for one's own unsent
   upload would free it at once; recommendation — not now (20 GiB makes it immaterial).
