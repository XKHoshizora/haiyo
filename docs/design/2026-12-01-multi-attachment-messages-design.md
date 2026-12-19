# Several attachments in one message — design, revision 3 (2026-12-01), the version to build

The owner's request (2026-12-01): a person stages several files (image, PDF, spreadsheet…) as chips above the text box,
types 「这些都是什么文件？」 and sends everything together; an Agent addressed by it answers **once**, about all of them.
Design only; no product code. Paths are relative to `app/service/src` (service) or `app/web/src` (web) unless given in full.
**Status, 2026-12-19:** built and shipped (see `app/service/migrations/081_message_files.sql`).
Revision 2 answered the first attack on revision 1 (`36b63005`, "unsound as written"); revision 3 answers the second attack
on revision 2 (`89b49b1d`, "ready to build — yes after these changes") under the controller's rulings A–L. §12 maps both.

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
| Uploads | `POST /api/conversations/:id/attachments` (attachments/routes.ts:337-370): 60 an hour, counted when the request arrives (`uploadLimit`, :362), before the per-person slot (3 at once, process-wide, `slots.ts`; the service is one instance) — two tabs share the 3; the 4th gets the same plain 429 as the hourly limit. A row exists only once its bytes are stored (`insertAttachment`, store.ts:47). Quota 20 GiB of rows, sent or not (:31). Unsent rows swept after 60 min (sweeper.ts:7), every `SWEEP_INTERVAL_MINUTES` (default 15). |
| The sweep | `sweepOrphans` (store.ts:140-171) deletes the **blob, then the row** in one transaction: if the commit fails after the blob is gone, a claimable row points at missing bytes. `pending_blobs` (pending.ts) is the durable "may be unreferenced" record every blob write already uses; `sweepPendingBlobs` deletes what it holds once unreferenced. |
| Who sees a reply's run | `toWireForReaders` (messages/read.ts:365-400) renders every message per reader in one query, for HTTP, sync and the live push; the run behind a reply (`postingRun`, :141, which also matches the `ack:` acknowledgement) is joined **only for the Agent's owner**. Visibility is `visibleJoin` (conversations/store.ts:24): a rejoin moves `joined_seq` past older messages. |
| Too small | `holdsNewest` (runtime/context.ts:199) false → the run ends `failed`, `context_too_small` (port-impl.ts:250), not retryable (runs.ts:46). It passes whenever the budget reaches `MIN_CONVERSATION_TOKENS` (200), cutting the newest text to fit. |
| Migrations | All pending ones run in **one transaction** (migrate.ts:7-23): no `create index concurrently`. |
| Errand instructions | Only `kind='text'` messages are read (errands/ask.ts:366); a file's caption is not an instruction today. Reports read captions marked `caption` (errands/loaders.ts:147, runtime/prompt.ts:389-409); `unreadInThread` (:190-211), which schedules the next report, counts only messages with non-empty text. |
| Citations | A file citation stores only its message (`Cite`, messages/lookups.ts:89; refs.ts:118); the web's adapter keeps `{conversationId, seq}` only (viewmodel.js:380) and `jumpTo` carries those two (useJumpTo.js:25). |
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
  - `messages.client_fingerprint text null` (§4.3; written from step 1, null on every older row).
  - `attachment_expiries (attachment_id uuid primary key, conversation_id uuid, uploader_id uuid, expired_at timestamptz)`:
    the sweep's tombstone of an unsent upload it retired (§4.2), kept 7 days.
  - Down: drops the table, the columns, the index and the function; `DOWN_REMOVES` (migrate.ts:31) says the coverage lines,
    the retry fingerprints and the expiry tombstones are lost.

## 3. Rollout: readers first, writers behind a switch

**Step 0 — readers (ship and deploy first).** Every reader that tells a file message by the singular field learns the
album shape, service and web (§8, rows marked 0). Nothing can write an album yet, so step 0 changes nothing that exists:
tests compare, for every old row shape, the wire, search results, tool outputs, the model's parts, summary and proactive
lines and the web's rendering before and after (§10). It adds `GET /api/site` `attachmentsPerMessage`, which step-0 code
answers with the literal **1** — it has no setting to read, so a rollback to step 0 can never advertise albums it would 404 —
and the web reads it on every sync connect. It also adds the sender's lookup by `clientTxn` (§4.3), so that a step-1 tab
still open after a rollback can find what it sent.
**The owner's-words search filters by kind:** `searchRows` gains `textOnly` (`and m.kind = 'text'`), `search_own_words`
sets it and also skips any row whose kind is not `text` — so a caption is never returned as the owner's words by the step-0
worker or any later one. A worker older than step 0 cannot be made safe; hence the floor below. **Intended change:** the
filter runs in SQL, before the scan's 50 pages of 50 rows (own-words.ts:26-31, 80) that file rows used to fill: with 2 600
matching legacy file captions newer than one genuine text hit, the old scan stopped with `more`; step 0 returns the hit (§10).

**Step 1 — writers.** The switch `ATTACHMENTS_PER_MESSAGE` (config.ts, 1 or 10, default **1**; only step-1 code reads it and
advertises it), the album route (§4.2), the fingerprint and the sweep's tombstone (§4.2-4.3), the composer (§5), errands' and
citations' changes. Deployed with the switch at 1.

**Switch on.** Once every instance runs step 1, the operator sets `ATTACHMENTS_PER_MESSAGE=10` and restarts. The restart
closes every socket; every signed-in tab reconnects and re-reads `/api/site` (the step-0 web asks on each connect, first and
reconnect). A tab also re-reads it on any refusal of the album route. Until it has an answer it assumes 1.

**Rollback floor.** Once an album exists, never run code older than step 0 — after a switch-off too: the albums stay, and an
older worker reads the missing singular field as null and gives the caption to `search_own_words` as the owner's words.
Written with that reason in the service README's Deployment section (step 0) and its switch-on checklist (step 1: step 1
deployed → wait → set 10 → restart → the floor holds from now on). This product runs **one instance deployed by hand**; no
deploy controller exists to pin a version, and none is built — the accepted residual is an operator ignoring the written
floor. Rolling back to step 0 is safe: `/api/site` says 1, the album route 404s, every reader handles albums.

| Case | What happens |
|---|---|
| Tab from before step 0, after switch-on | Sends one message per file at pick (today's code, still accepted). Receives albums with the compatibility field `attachment` = the first file and a `text` that ends in the hint 「（共 N 个附件，刷新页面查看全部）」 (§4.4): it shows the **first file, the caption and what to do**. Its 回复 on an image-first album quotes file one; a document-first one offers 下载 only; search for file nine shows file one and the hint — all accepted for such a tab. No field can make that code draw more. The switch is turned on no sooner than **7 days** after step 0 is deployed. The iOS shell loads the site in a WKWebView: a page it keeps (and resumes) is such a tab. |
| Retiring `attachment` | Only by a recorded decision — the 到期清理 list in the controller's ledger — no earlier than **30 days** after switch-on **and** after the web has shipped a version check that makes a stale tab reload. Until then it is sent. After retirement (day 31 at the earliest) an album's wire has no `attachment`; `text` **keeps** the hint, so even a bundle older than the version check shows the caption and 「…刷新页面查看全部」, never an empty bubble. A copy cached before still shows file one. Nothing goes silent. |
| Step-0 tab (switch off or on) | Renders albums fully; its composer is today's (one message per file). |
| Step-1 tab, switch off or a server without the route | One chip → today's route. Two or more chips → 发送 is disabled with 「现在一条消息只能带 1 个附件」. If the route answers 404 or 409 `albums_unavailable` anyway (a rollback, a stale answer), the tab first asks the lookup (§4.3) — a lost earlier attempt may have committed — and, only if nothing was stored, the whole draft returns to the composer (text, chips with their uploaded ids, quote, mentions) and the line says 「暂时不能一次发多个附件，内容都还在」; the tab re-reads `/api/site`. |
| Rollback to step 0 with albums stored | §8's step-0 readers show them; the coverage column and the index stay. |

## 4. Wire

### 4.1 One attachment — unchanged
`POST /api/conversations/:id/messages {clientTxn, text?, attachmentId?, replyToSeq?, mentions?}` stays exactly as today and
is the only way to send 0 or 1 file, from every client. Step 1 adds only the fingerprint of §4.3.

### 4.2 Two to ten — a separate route
```json
POST /api/conversations/:id/albums
{ "clientTxn": "k3J…", "text": "这些都是什么文件？", "attachmentIds": ["u1","u2","u3"], "replyToSeq": 41,
  "mentions": [{"id":"…","start":0,"length":3}] }
```
- `z.strictObject` (an unknown key is 400, never stripped); `attachmentIds`: **2-10** `uuidParam`s (schemas.ts:4 lower-cases
  them), and a refinement refuses a repeat **after** that normalisation — 400 `invalid_request` before any lock is taken; text
  optional. A server without the route answers 404; with the switch at 1, 409 `albums_unavailable`. Same 120/min send budget.
- In one transaction, under the conversation lock (`lockForWrite`, which also serialises two sends racing for an id):
  repeat check (§4.3); `assertCanSend`; quote; **claim all**, rows locked in id order (`… where id = any($1) and
  conversation_id = $2 and uploader_id = $3 and message_id is null order by id for update`), the body then built in the
  **picker's** order. A row exists only once its upload completed. Rows found ≠ ids → **400 `attachment_unavailable`**
  `{ids:[{id, state}]}` per missing id, decided in this order: `sent` (my upload here, already in a message), `expired` (my
  `attachment_expiries` tombstone here), else `not_yours` (unknown, someone else's, another conversation's — one answer, so
  nothing about others' rows is told). Then mentions, `insertMessage(kind 'file')`, `linkAttachments` (rowCount ≠ N → 400).
  Any refusal rolls the whole transaction back: **all ids are linked or none**; a losing racer stores nothing.
- **The sweep, made crash-safe** (`sweepOrphans`): per row, one transaction locks it (`for update skip locked`, so a row a
  send holds is passed over), records its blob in `pending_blobs` (`holdBlob`), writes the `attachment_expiries` tombstone,
  deletes the row, and **commits**; only then is the blob deleted (`discardBlob`). A crash after the commit leaves a held
  blob that `sweepPendingBlobs` deletes after the upload deadline; a crash before it leaves the row and its bytes intact. So a
  claimable row never points at missing bytes. Tombstones older than 7 days are deleted by the same sweep.
- Then, as today, the trigger, the publish and the proactive note (routes.ts:85-101), once.
- The new codes go through every layer: `ErrorCode` (errors.ts), `apiErrorOf` keeps `ids`, `errorOf` passes them on.

### 4.3 Idempotency
- `clientTxn` is minted when 发送 is pressed; the client freezes the payload (caption, ordered ids, quote, picked mentions)
  with it and retries only that payload.
- **The fingerprint** (step 1, both routes): `client_fingerprint` = sha-256 (hex) of the canonical JSON `[text ?? "", ids,
  replyToSeq ?? null, [[id,start,length]…]]` — the text as parsed, the ordered ids (none, `[attachmentId]` or
  `attachmentIds`), the quote and the **picked** mentions as the request gave them (not the stored list, which adds what was
  read as typed). A repeat key returns the stored message only on an equal fingerprint; any difference is **409
  `client_txn_reused`** (today's code for an unreadable repeat). A row without one (older code) keeps today's answer.
- A refused send stored nothing, so its key is free: after `attachment_unavailable` the client freezes a new payload under
  the same key in which **only the `expired` ids** are replaced.
- **The sender's lookup** (step 0): `GET /api/conversations/:id/sent/:clientTxn` → `{message}` (`toWireFor`, to me) or 404
  — only my own message with that `client_txn` that `VISIBLE_JOIN` lets me read now (the send's repeat check, as a read);
  the one-message budget (120/min). The web asks it **before restoring any draft**: after a lost answer (network error,
  timeout, 5xx), before the 404 / `albums_unavailable` refill, and for each failed album entry when the tab loads or signs
  in again (a sign-out cleared history; 30 newer messages hide it from sync). Found → the entry becomes that message; not
  found → the draft returns or 重试 is offered. It replaces rev. 2's id match. `failedEntry` (model.js:173) keeps `error.ids`.
- **Automatic re-upload only for an authoritative expiry:** every refused id `expired`. Then the kept `File`s of those
  chips are uploaded once more and the album sent under the same key. `sent` or `not_yours` is shown and never re-uploaded.

### 4.4 Read
- One file: today's `attachment` and `text` only. Album: `attachments:[…]`, `caption` (the caption alone, maybe empty),
  `text` = caption + 「（共 N 个附件，刷新页面查看全部）」 (the legacy reader's text; mentions lie inside the caption, so their
  ranges hold) and, until retired (§3), `attachment` = the first (schema: deprecated). The step-0 web reads
  `attachments ?? [attachment]` and, for an album, `caption`, never `text`.
- Quote of an album: `kind:"file"`, `text` = the caption, `attachmentName` = the first name, `attachmentCount: N` (absent for one).
- A reply's `coverage` (§6.4), by the projection to its asker only. A file citation's `ref` gains `attachmentId` (§7.1).

| Condition | Answer |
|---|---|
| 1 or 11+ ids, repeats (after lower-casing), unknown key | 400 `invalid_request` |
| an id not claimable | 400 `attachment_unavailable {ids:[{id, state}]}`, state `sent` / `expired` / `not_yours` |
| lookup: no such send of mine I can read | 404 `not_found` |
| switch at 1 | 409 `albums_unavailable` |
| repeat key, different payload | 409 `client_txn_reused` |
| upload: per-file cap, quota | 413 `too_large`, 413 `too_large {reason:"quota"}` (unchanged) |
| upload: hourly limit / 4th at once | 429 `rate_limited` / 429 `rate_limited {reason:"busy"}` (new detail; the slot is now taken **before** the hourly count, so a `busy` refusal is not counted) |

## 5. The composer

**Staging** lives in `model.staged[convId]` — **not** in `drafts`, so `setDraft` never touches it — as `{quote, items}`:
`quote` the seq being replied to (it moves here from the Composer's local `replyTo`, which a switch clears today,
Composer.jsx:140), `items` `{key, name, size, mime, thumb (object URL, images), status: queued|uploading|done|failed,
progress, id?, error?}`; the `File`s sit in the actions layer by key. Each tab stages for itself. Pick (both pickers have `multiple`), paste (any file
now, not only media) and drop all call one `stage(files)`; each item uploads at once (3 at a time per tab).

| Event | What happens |
|---|---|
| Pick / paste / drop | One chip per file, in order. The same file twice = two chips, two uploads. A 0-byte file is staged (the service takes it), a dropped 0-byte untyped one too: `droppedFiles` (useSendFiles.js:11-18) still drops what `webkitGetAsEntry` calls a directory, but its fallback no longer discards 0-byte untyped files. A folder a browser cannot tell apart fails at reading, as its own chip: 「读不出这个文件（是文件夹吗？）」. Past 10, the rest are not staged: 「一条消息最多 10 个附件，已忽略 N 个」. Over 1 GiB: a failed chip 「超过 1 GB」. Where sending is blocked: nothing staged, the hold notice. |
| Upload fails | That chip in error colour with its reason (uploadErrors.js) and 重试 / ×; the others go on. A 429 `busy` (another tab holds the slots) is retried by itself after 2 s, up to 5 times, costing nothing of the hour (§4.4); the hourly 429 fails the chip 「上传太频繁，稍后重试」. |
| × on a chip | Removed; an upload in flight is aborted (nothing stored; it still counted in the hour). A finished one is left to the sweep. A late success or failure of a removed chip is ignored. |
| An upload's answer is lost | The chip fails and 重试 uploads again (a second row). The first row, never sent, is swept: it weighs on the storage quota at most 60 min + one sweep interval (75 min at the default 15), and on the hourly count for the hour it arrived in. |
| Switch conversation | Chips **and the quote** stay with their conversation and keep uploading; the text draft is saved as today. Coming back shows all three as they were. |
| Left / removed from the conversation | Its chips are dropped. |
| Sign-out, or another account | All chips dropped, uploads aborted, `File`s and object URLs released (`resetKeepingDrafts` drops `staged`). Text drafts kept as today. |
| 发送 state | Disabled, with the reason under the button, while: any chip uploading (「附件还在上传（3/5）」), any failed (「有 1 个附件上传失败：重试或移除后再发送」), 2+ chips and the site allows 1, the text too long. Enabled with visible text or ≥ 1 chip, all `done`. Enter does the same; Backspace in an empty box never removes chips. |
| 发送 | The snapshot (text, mentions, quote, ordered ids) becomes a pending message and the composer clears at once: a paste meanwhile starts the next draft. 0 or 1 chip → §4.1; 2-10 → §4.2. |
| Sent | The answer, the push (matched while sending, as today), or the lookup of §4.3. |
| Refused: `albums_unavailable`/404, `bad_mentions` | After the lookup finds nothing: the snapshot returns to the composer when it is empty (chips as `done` with their ids, the quote); otherwise the pending stays failed with 编辑, enabled once the composer is empty. |
| Refused: `attachment_unavailable` | All `expired`: re-uploaded once by itself (§4.3). Else failed, 「N 个附件已在另一条消息里发出」 (`sent`) / 「N 个附件已失效」 (`expired`) / 「N 个附件不可用」 (`not_yours`), with 编辑 (returns the rest) and 删除. |
| Lost answer | The lookup; found → sent; not found → failed with 重试 (same key, same payload) and 删除. |
| Other failure | Failed with 重试 and 删除. |

- **Accessibility:** the chip row is `<ul aria-label="待发送的附件，共 N 个">`; a chip's name 「图片 photo.jpg，2.1 MB，已上传」 /
  「…，上传中 40%」 / 「…，上传失败：超过 1 GB」; × 「移除 photo.jpg」 (24 px drawn, 44 px target by `::after`); removing focuses
  the next ×, else the box. The live region (Composer.jsx:387) says 「已添加 3 个附件」, failures, 「已发送」.
- Chips: 64 px thumbnails (56 under 400 px), a horizontally scrolling row; the image hint (ChatView.jsx:283-296) shows
  while a staged image waits for a model that cannot see images.

## 6. The Agent side

### 6.1 The promise: one trigger per committed message per addressed Agent
The precise promise: **the message commits** (all its files or none, §4.2); then `maybeTrigger` runs once for it, as for a
text, and **each addressed Agent's call is decided on its own**, never touching the message or another Agent's call. A
refused call is told to the sender **per Agent** in the existing shape — `refused: [{agentId, reason}]` on their own copy
(`call_refusals`, messages/model.ts:306), in the send's answer and every later read. No Agent answers an album twice.

| Condition (per addressed Agent) | Outcome for the album |
|---|---|
| Agent idle | One run for the whole album. |
| A reply of the same caller is queued, unclaimed, nothing waiting | Folded into it (`foldInto`): that one reply answers it with what came before. |
| A reply is under way | One waiting slot (`deferCall`) — not ten as with ten single messages; answered with the next reply. |
| Eight already waiting for this Agent (`DEFERRED_PER_PAIR`) | This Agent's call is refused: `refused:[{agentId: this, reason:"too_often"}]` on the sender's album, its line under it. The album stays sent; any other addressed Agent is decided as its own row says. |
| Two Agents mentioned in a group | Each decided and answering once on its own: e.g. one runs, the other, with eight waiting, is refused — the sender sees the one reply and the one refusal line. |
| A visitor in a social conversation | The owner's limits as for any message (`refusedByOthersLimit`, the minute limits); a supervisor's interjection cancels or interrupts the reply as today. |
| Owner over their own minute | `rate_limited` run, as today. |

### 6.2 What the model is shown
- `ContextEntry` gains `lead` (the group speaker's label, moved out of `text`) and `attachments: ContextAttachment[]`.
- **One attachment: exactly today's parts** (lead+quote+caption text, then the attachment), so no existing prompt changes.
- **An album:** the lead first; then for each attachment, in the sender's order, a text part with its label and number
  (`[图片 f2：a.png]`, `[文件 f3：b.pdf]`, with the reason suffix when not shown) **followed by** its content (image, PDF or
  text); then the quote and the caption. Consecutive speakers in one turn can no longer have files under the wrong name.
- **The mandatory part, reserved first:** an album's `minimalTokens` = lead (speaker) + every label with its reference
  (≤ 10 names ≤ 255 characters) + the quote's label + the **whole** caption. When the newest message is an album,
  `holdsNewest` requires all of it (no `MIN_CONVERSATION_TOKENS` shortcut, no caption cut); else the run ends `failed`,
  **`context_too_small`** (port-impl.ts `TOO_SMALL`, not retryable, today's failed-run line) — honest where cut labels would
  make the reply guess. One file or text: today's rule. An older album that does not fit is left out as today, its
  current-turn items recorded `budget`.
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
- **The record** (stored, never sent as is): `agent_runs.attachment_coverage` `[{seq, senderId, n, items:[{i, id, state,
  reason?}]}]`, for every current-turn album. Written with the run's context build, then **finalised in the transaction
  that posts the final reply** (port-impl.ts `posting`, its `db.tx` around `postAsAgent`, `as = "reply"`): each successful
  `read_file` of an item in this run (tools/file.ts records it on the scope, `filesRead`: id → reached the end) is folded
  in — reached the end (`next: null`) → `shown`; any other successful read turns an `omitted` item `truncated`.
- **The projection** (what anyone reads; in `toWireForReaders`, so HTTP, sync and the live push alike): on a reply, for
  reader R, `coverage = [{seq, n, shown, truncated, reasons:{reason: count}}]`, one entry per album of the final record
  with an item not `shown`, only when **all** hold: the run is found by `postingRun` **and** `m.client_txn = run.id::text`
  (the final reply, never the `ack:`); the album's `senderId` is R; the album (`kind='file'`, sender R, that seq) **and**
  the reply are visible to R now (two `visibleJoin`s). Everyone else — the Agent's owner for another's album, a bystander,
  an asker who left or rejoined after the album — gets no `coverage` key. Ids, names and sizes are never sent. Muted text
  under the reply, like the refusal line; one line per album.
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
No new rule and **no promised saving**. Every provider call that carries media is charged for it: each call's estimate
counts every shown image at 1 500 tokens and every PDF at `pdfTokens`, and settlement adds the calls (reported usage, or
the estimate where a call reported none; worker.ts:799-819). **A reply with three tool rounds makes four media-bearing
calls** (three that ask for tools, then the one that answers) and pays for its images four times — exactly as it would for
one image today. Daily totals and others' points count as today (one usage record per reply).

## 7. Other readers

### 7.1 Search, citations, replies, downloads
- **Search** matches `message_file_names(m.body)` or the text. A hit names the **matched** file first: the web lists names
  containing the term first (SearchHits.jsx), then 「等 N 个附件」 and the caption; the Agent's `search` result keeps `file`
  for one file and gives `files:[{ref,name}]` for an album, matched first, at most 3, then `moreFiles: N`.
- **Elsewhere** (agents/tools/elsewhere.ts): the whisper's hit keeps the matched name when the text did not match, and
  `hitOf` shows that name, not the caption.
- **read_file** works per attachment id already (tools/file.ts:75); its instructions (tools/index.ts:126, 203) name
  `files[].ref` beside `file.ref`.
- **Citations:** a file citation stores `attachmentId` beside its message (refs.ts `targets`, lookups.ts `Cite`) and the
  wire's `ref` carries it. The id is kept **end to end**: `citesView` (viewmodel.js:380) passes `attachmentId` through;
  `jumpTo(conversationId, seq, attachmentId?)` (useJumpTo.js) puts it into `nav.focus`; the chat (ui/cites.jsx,
  pages/ReplyLookups.jsx) opens the album at that file (the viewer for an image, the card scrolled into view and highlighted
  for others). An id no longer in the message, or an old citation without one, jumps to the message as today.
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
  message is skipped). `REPORT_DATA` gains: 「files 是随这句话一起发的文件个数（文件本身你看不到）」. `unreadInThread` (the
  next report's scheduler) reads by `loadReport`'s rule: `(nullif(btrim(text),'') is not null or m.kind = 'file')`, and a
  `file` row counts with an empty cleaned text — a captionless album (or file) B sent is something to report.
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
| S1 | messages/model.ts:93-120, 252-279 | 0 | `attachments?`, helpers, constant, wire `attachments` + `caption`, quote `attachmentCount`, `coverage` (projection shape), cite `attachmentId` |
| S2 | messages/read.ts:280-283 `toWire` | 0 | album → `attachments`, `caption`, `text` with the hint, compatibility `attachment` |
| S3 | messages/read.ts:293-295 quote | 0 | caption, first name + count |
| S4 | messages/read.ts:365-400 `toWireForReaders` | 0 | the coverage projection, §6.4 (asker only, both visible, final reply only) |
| S5 | messages/search.ts:34 `matchOn` | 0 | `message_file_names` |
| S6 | messages/search.ts:206 `searchRows` | 0 | `attachments` from `attachmentsSql`, `kind`, option `textOnly` |
| S7 | agents/tools/own-words.ts:80-94 | 0 | `textOnly`, and skip any non-`text` kind (**the disclosure fix**; the page change of §3) |
| S8 | agents/tools/search.ts:285-325 | 0 | `files[]`, matched first |
| S9 | agents/tools/elsewhere.ts:170, 227; whispers/store.ts:235-282 | 0 | matched name kept and shown |
| S10 | agents/tools/index.ts:126, 203 | 0 | read_file wording |
| S11 | agents/context.ts:577, 614-655 | 0 | `attachmentsSql`; quoted album label 「[N 个附件：first 等]」 |
| S12 | agents/context.ts:701-703, 849, 869-874 | 0 | mark, numbers, records over every attachment |
| S13 | agents/context.ts:1078-1110 `buildContext` | 0 | `(slot, index)`, the record of §6.3 |
| S14 | agents/runtime/context.ts:47-102, 186-202, 321-465 | 0 | `lead`, array, album layout, the mandatory part and `holdsNewest` for albums, offers |
| S15 | agents/port-impl.ts:1367, 1680, 1793, 2101-2124 | 0 | `attachments: []`; store the record; finalise it in `posting` |
| S16 | agents/tools/file.ts:74-120; tools/index.ts:43 (`RunScope`) | 0 | `scope.filesRead` (id → reached end) on success |
| S17 | agents/summary/store.ts:86-105; job.ts:241-252 | 0 | array; caption first in the line |
| S18 | agents/proactive/candidates.ts:212-226 | 0 | `[文件×N] caption‖names` (N=1 line unchanged) |
| S19 | migrations/081; migrate.ts; app.ts `/api/site` | 0 | §2; `attachmentsPerMessage: 1` (a literal) |
| S20 | messages/routes.ts | 0 | the sender's lookup `GET …/sent/:clientTxn` |
| S21 | errors.ts | 0 | codes (unused until step 1) |
| S22 | service README | 0 | wire fields, site field, lookup; Deployment: the rollback floor with its reason |
| S23 | config.ts; app.ts `/api/site` | 1 | `ATTACHMENTS_PER_MESSAGE`, advertised |
| S24 | messages/routes.ts, send.ts | 1 | album route, fingerprint |
| S25 | attachments/store.ts:103-171 | 1 | `claimAttachments` (id order), `linkAttachments`, refusal states; crash-safe sweep, tombstones (single forms kept for §4.1) |
| S26 | attachments/routes.ts:20, 270, 359-363 | 1 | 200/h; slot before the hourly count; `reason:"busy"` |
| S27 | errands/ask.ts:364-370, 591; agents/tools/ask.ts:34-50 | 1 | `with_files` |
| S28 | errands/loaders.ts:146-211; runtime/prompt.ts:389-409 | 1 | `files: N`; `unreadInThread` counts file rows |
| S29 | agents/tools/refs.ts:110-120; messages/lookups.ts:89 | 1 | cite `attachmentId` |
| S30 | service README | 1 | the route, codes, limits; the switch-on checklist, floor included |
| — | checked, no change | — | `findDownloadable` (per row); pending.ts (reused as is); memory review/reviewer/hearsay/catch-up/dream (text and kind); unread (sync/read.ts:164), push, runs.ts trigger (per Agent already), prices, gateway part types |
| W1 | data/viewmodel.js:60-81, 491-570, 1162-1175 | 0 | `attachments` view, kind `album`, `caption` over `text`, quote, search hit |
| W2 | state/selectors.js:115-116 | 0 | list preview |
| W3 | pages/Messages.jsx:51-139, 357; pages/messageActions.js:52-62; ui/BubbleMenu.jsx | 0 | `AlbumBody`, 回复 on file messages, per-item 下载 |
| W4 | ui/MediaBody.jsx, ui/FileCard.jsx, ui/ImageViewer.jsx:243-269 | 0 | per item, album swipe |
| W5 | ui/markdownRules.js:107, 139; styles/album.css | 0 | classes |
| W6 | pages/SearchHits.jsx:86-109 | 0 | matched name first |
| W7 | data/sync.js | 0 | `/api/site` on each connect → `model.site` |
| W8 | data/actions.js, data/model.js:173, 1016; viewmodel.js:380, 709-752, 998 | 1 | staging with its quote, uploads per item, album send, freeze, the lookup, `failedEntry` keeps `ids`, `citesView` keeps `attachmentId` |
| W9 | api/routes.js, api/http.js:182 | 1 | `sendAlbum`, `sentByTxn`, `ids` detail |
| W10 | pages/Composer.jsx:133-143, useSendFiles.js:11-18, ChatView.jsx:278-296, 534-551 | 1 | §5 (quote from staging, 0-byte drops) |
| W11 | ui/cites.jsx, pages/ReplyLookups.jsx:138, pages/useJumpTo.js | 1 | `attachmentId` through `jumpTo` and `nav.focus`; open the cited file |

## 9. Limits

| Limit | Value | Counted when |
|---|---|---|
| attachments a message | 10 | the route's schema; the composer stages no more |
| per file | 1 GiB (`ATTACHMENT_MAX_BYTES`) | while streaming the upload |
| per message total | **none** | — |
| storage | 20 GiB a person | bytes of every row of mine, sent or not, from the upload's end until the row is swept; a removed chip's finished upload, or one whose answer was lost, counts until the sweep: at most 60 min + one interval (75 min at the default `SWEEP_INTERVAL_MINUTES` 15); an aborted upload never counts; linking adds nothing |
| uploads | **200 an hour** (was 60), 3 at once a person | each upload request once it holds a slot, also one later refused (too large, quota) — a `busy` refusal is never counted, so its automatic retries cost nothing extra; the 3 are shared by all of a person's tabs |
| sends | 120 a minute | one per message, whatever N |

No per-message byte cap (R11): the bytes arrive through uploads that are each capped, counted and rate-limited; a cap at
send would refuse after the bytes were stored. One message may thus carry up to 10 × 1 GiB, inside the 20 GiB quota.

## 10. Tests

**Step 0 — nothing changes, albums are read (service, real Postgres; albums inserted by SQL fixtures):**
- for each old shape (text, one image, one file, captioned, quoted, report, fixed): the wire, both search routes, the
  `search`/`elsewhere`/`own-words` outputs, the model's parts (`build()` deep-equal), summary and proactive lines, whispers —
  equal to the pre-step-0 results recorded in the test (golden values);
- an album: wire `attachments`, `caption`, `text` = caption + hint (hint alone when captionless), mentions, compatibility
  field, quote caption + count, search by its 2nd name (081 on a table holding old rows), every slot downloadable (named
  and unnamed URL, GET, HEAD, Range) by a member, 404 for a stranger, another conversation's member, a late joiner, after
  leave/rejoin, in a social conversation by its scope; `search_own_words` never returns an album's caption
  (errands-b-own-words.test.ts, on the step-0 code and again on the final code);
- **intended change, own-words:** 2 600 matching legacy file captions newer than one text hit → the hit is returned (was
  `more`); the boundary fixture (errands-b-own-words.test.ts:118, quoted text) is unchanged;
- **coverage projection:** the asker sees the line; the Agent's owner (not the asker), a bystander, an asker who rejoined
  after the album (reply visible, album not), the `ack:` message — no `coverage` — each over HTTP, `/api/sync` and the live
  push; `read_file` of an omitted text item to its end → `shown`, part of it → `truncated`;
- **the lookup:** the sender finds the message by `clientTxn`; another member, the sender after leaving, a wrong key → 404;
- the model: speaker → labels/contents → caption with two speakers in one turn; skip-and-continue; each limit alone; the
  record; ten images in a group; an album's mandatory part over the budget → `context_too_small`, one file → today's cut;
- `/api/site.attachmentsPerMessage` = 1, also with `ATTACHMENTS_PER_MESSAGE=10` set; 081 up and down in one transaction.
- Web (vitest): old shapes' `messageView` unchanged (snapshots); `AlbumBody` 1-10; `caption`, never `text`; preview; quote;
  search hit; viewer list; per-item download names; `/api/site` on connect and reconnect; **intended change:**
  bubble-menu.test.jsx:391-399 — a file's menu becomes 回复, 下载 (was 下载 only).

**Step 1:**
- album route: 2/10/11 ids, unknown key 400, switch off 409; repeats (also differing only in case) → 400 while another
  transaction holds the conversation lock; `[a,b]` ∥ `[b,a]` → no deadlock; picker order kept; `[a,b]` ∥ `[b,c]` → the
  loser stores nothing, `b` `sent`; swept → `expired`; someone else's, unknown, mine elsewhere → `not_yours`;
- fingerprint: same payload → duplicate; text, ids, quote changed or one picked mention dropped → 409; no fingerprint →
  today's answer; the key reused with only expired ids replaced → stored; the `attachmentId` route stores today's body;
- sweep: a crash injected after the commit, before the blob delete → no row, a tombstone, the blob held, later deleted by
  `sweepPendingBlobs`; a failing blob delete → the same; a send racing the sweep never links a row without bytes;
- §6.1, a test a row, through the album route (eight waiting → 201, `refused` names that Agent; two Agents → one run, one
  refusal); three tool rounds with images → four calls charged;
- `with_files`; `files: N`; `unreadInThread` true for a captionless album from B; a citation's `attachmentId`; 200/h; five
  `busy` refusals then 200 uploads → all accepted; two sessions uploading 6 at once → three `busy`, retried, done.
- Web: every row of §5; `deliver` per chip count and site; the lookup before every refill and on load; `failedEntry`
  keeps `ids`; the quote survives a switch; a 0-byte untyped drop staged; `attachmentId` through `citesView` → `nav.focus`.
- **e2e** (360×780, 402×874, desktop): pick an image, a PDF and a CSV, type, remove one, send — the album renders without
  horizontal overflow and with 44 px targets; the stub records **binary parts** from the request (its text helper drops
  them) and sees 2 files then the caption; one reply; the quiet line; paste a PDF, drop; a single file → pick, then 发送;
  chips and the quote survive a conversation switch; a second tab uploading at the same time; a cited file opens.
- Fixtures and helpers to update: service tests/context.test.ts:330, 484, replay.test.ts:315, tokens.test.ts:66,
  tools-refs.test.ts:432; web tests/uploads.test.js:43, image-viewer.test.jsx:13, media-player.test.jsx:19,
  markdown.test.jsx:619 (album classes), attachments.test.jsx:98, 350; e2e support/app.mjs:113-117 (`sendFile` = stage +
  发送), fixes.spec.mjs:17 (bubble selector), support/model-stub.mjs:48, 226.

## 11. Tasks

Steps are deployed in order; a later step may touch a file an earlier one owned. **Within a step no file has two owners.**

| T | Step | Work | Owns | After |
|---|---|---|---|---|
| T0 | 0 | foundation: types, helpers, constant, codes, migration 081 (index, coverage, fingerprint, tombstones), site field = 1 | messages/model.ts, errors.ts, app.ts (site route), migrations/081_*, migrate.ts; tests/multiattach-model.test.ts and migration-081.test.ts (new), site.test.ts, migrate-down.test.ts | — |
| T1 ∥ | 0 | service readers: wire + hint, quote, coverage projection, search, own-words, tools, whispers, the sender's lookup, README (step 0, floor) | messages/read.ts, messages/search.ts, messages/routes.ts, whispers/store.ts, agents/tools/{search,elsewhere,own-words}.ts, service README; tests/multiattach-readers.test.ts, coverage-projection.test.ts and sent-lookup.test.ts (new), errands-b-own-words.test.ts, tools-refs.test.ts | T0 |
| T2 ∥ | 0 | Agent context, plan, mandatory part / `context_too_small`, record and its finalising, file reads and read_file wording, summary, proactive | agents/context.ts, agents/runtime/context.ts, agents/port-impl.ts, agents/tools/{file,index}.ts, agents/summary/{store,job}.ts, agents/proactive/candidates.ts; tests/context.test.ts, replay.test.ts, tokens.test.ts, context-album.test.ts, coverage-record.test.ts (new) | T0 |
| T3 ∥ | 0 | web readers and album rendering (`caption`), 回复 on files, site on connect | data/viewmodel.js, data/sync.js, state/selectors.js, pages/Messages.jsx, pages/messageActions.js, pages/SearchHits.jsx, ui/{MediaBody,FileCard,ImageViewer,BubbleMenu}.jsx, ui/markdownRules.js, styles/album.css (new), styles.css (its import); web tests album-render (new), image-viewer, media-player, markdown, bubble-menu | T0 (wire spec) |
| T4 | 0 | **step-0 acceptance**: e2e album rendering from SQL fixtures at the three sizes, the old-shape hint; full service and web suites; the golden comparisons green | web/e2e/album-render.spec.mjs, web/e2e/support/albums.mjs | T1, T2, T3 |
| | | *deploy step 0; wait ≥ 7 days before switch-on* | | |
| T5 | 1 | switch, album route, fingerprint, claim/link with states, crash-safe sweep, 200/h, slot before count, `busy`, README (step 1, switch-on checklist) | config.ts, app.ts (site route), messages/routes.ts, messages/send.ts, attachments/store.ts, attachments/routes.ts, service README; tests/albums-send.test.ts, attachments.test.ts (its sweep cases), attachments-ratelimit.test.ts, site.test.ts | T4 |
| T6 | 1 | errands `with_files`, report `files`, `unreadInThread`, cite `attachmentId`; trigger and metering tests through the route | errands/ask.ts, errands/loaders.ts, agents/tools/ask.ts, agents/runtime/prompt.ts, agents/tools/refs.ts, messages/lookups.ts; tests/albums-errands.test.ts, albums-trigger.test.ts | T5 |
| T7 ∥ | 1 | web data: staging with quote, uploads, deliver, freeze, the lookup, error details, `failedEntry` ids, `citesView` (viewmodel.js:380) | data/actions.js, data/model.js, data/viewmodel.js, data/uploadErrors.js, api/routes.js, api/http.js; web tests uploads, staging (new), cites-view (new) | T4 |
| T8 | 1 | composer, drop/paste/pick, quote from staging, a11y, cited-file opening through `jumpTo` | pages/Composer.jsx, pages/useSendFiles.js, pages/ChatView.jsx, pages/ReplyLookups.jsx, pages/useJumpTo.js, ui/cites.jsx, styles/staging.css (new), styles.css (its import); web tests attachments.test.jsx, cites.test.js, composer-staging (new) | T7 |
| T9 | 1 | **step-1 acceptance**: e2e helpers and specs (§10), two tabs; then the switch-on checklist (S30) is run | web/e2e/** except T4's files | T6, T8 |

Parallel: T1 ∥ T2 ∥ T3 after T0; after T4, T5 ∥ T7; T6 after T5 (its route-to-trigger tests need the route); T8 after
T7 (T6 ∥ T8). Final acceptance = T4 **and** T9.

## 12. Attack rounds → changes

**Attack round 1 → changes** (on `36b63005`; the full table is in revision 2, `89b49b1d`). Every finding held, some sub-claims only in part.
C1 (old server strips `attachmentIds`) → §3-4.2: one file keeps the old route, albums a separate route, a switch, the site
read on every connect. C2 (captions as own words after rollback) → §3: `textOnly` + kind check in step 0, the floor. I3
→ §4.3; I4 → §4.2; I5 → §5; I6 → §9; I7 → §6.1; I8 → §6.2-6.4; I9 → §6.5; I10 → §7.1; I11 → §7.2; I12 → §2 (transactional
index, 007 kept), §3, §11 (ownership per step, T4 + T9); minor → §10. Round 2 refines several of these, as below.

**Attack round 2 → changes** (on `89b49b1d`): C1 closed; C2, I6, I9 closed with a new problem; the rest open. Every point was checked against the code
and holds; the controller's rulings A–L decide the fixes; where two were possible the simpler is taken, with the reason.

| # | Point (attack §) | Checked | Change |
|---|---|---|---|
| A | Coverage leaks to the owner and to a rejoined asker; `postingRun` also matches the ack (2.5) | Holds: read.ts:386-393 joins the run for the owner only; `visibleJoin` lets a rejoined asker read a later reply but not the album | §6.4: stored record ≠ what is read; a projection in `toWireForReaders` (one place for HTTP, sync, push): sender of the album, both visible, final reply only; `read_file` folded in at the post. §10 tests |
| B | Step 0 may inherit `10` and advertise albums it 404s; no pin (2.1) | Holds | §3: step 0 answers a literal 1, the setting exists only in step 1; floor in README Deployment and the switch-on checklist; one instance, deployed by hand, no controller pin — the residual said |
| C | Subset rule passes a dropped mention; lost history; `failedEntry` drops ids (I3, 2.2) | Holds: send.ts:86-92 stores picked + read; model.js:177, 1018 | §4.3: a fingerprint of the original request stored with the message; the sender's `clientTxn` lookup in step 0, asked before any draft returns. It **replaces** the id match on failed entries — simpler: one exact mechanism, which also works when history is gone |
| D | Repeats, lock order, `gone` too broad, sweep crash window (I4, 2.3) | Holds: store.ts:154-163 deletes the blob before the row's commit | §4.2: repeats refused after lower-casing, before locks; id-order locks, picker-order body; `sent` / `expired` / `not_yours` from a tombstone; the sweep commits retirement + `pending_blobs` record first. `pending_blobs` is reused rather than a new cleanup table: it already is that record, with its sweep. The clock test for expiry is gone |
| E | Quote lost on switch; untyped 0-byte drops discarded (I5) | Holds: Composer.jsx:140; useSendFiles.js:17 | §5: the quote lives in `staged[convId]`; such drops staged, a folder fails as its chip |
| F | `busy` retries count; lost upload answers (I6) | Holds: routes.ts:362 counts before `slot.take` | §4.4, §9: the slot is taken before the count — simpler than exempting retries by token; a lost answer weighs ≤ 75 min on the quota |
| G | Eight waiting refuses one Agent while the album commits (I7) | Holds: runs.ts:1010; the per-Agent `refused` shape exists (model.ts:306) | §6.1: the precise promise; decided and told per Agent |
| H | Labels can exceed the budget; four calls, not three (I8, I9) | Holds: context.ts:199-201 floor at 200; worker.ts:799-819 | §6.2: albums' mandatory part must fit or `context_too_small` (only the newest checked, as today — simpler; older albums recorded `budget`); §6.5 wording |
| I | Citation id dropped by the web (I10) | Holds: viewmodel.js:380, useJumpTo.js:25 | §7.1 end to end; `citesView` assigned to T7, `jumpTo` to T8 |
| J | `unreadInThread` skips captionless albums (I11) | Holds: loaders.ts:200 | §7.2: file rows count, by `loadReport`'s rule |
| K | Old bundles see one file through day 30, then nothing (I12, 2.4) | Holds; no version check exists in the web today | §3, §4.4: `text` carries the hint (kept even after retirement), `caption` for new readers; retirement only by the ledger's 到期清理 decision after a version check ships |
| L | Acceptance order; menu test; own-words pages (2.6) | Holds: bubble-menu.test.jsx:391-399; own-words.ts:26-31, 80 | §11: T6 after T5; §10: both listed as intended changes with their tests |

## 13. Open questions

1. The quiet line for a **single** file a model could not look at — recommendation: albums only now (the owner spoke of "some of the files").
2. A delete route for one's own unsent upload (frees ≤ 75 min of quota at once) — recommendation: not now (20 GiB).
