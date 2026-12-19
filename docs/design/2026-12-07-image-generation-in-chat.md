# Pictures in chat — design, revision 2 (2026-12-07)

Status: version 1 cut down after an independent review (`.superpowers/sdd/2026-11-22-polish/image-design-attack-codex.md`, verdict REDESIGN) and
the controller's rulings. No code yet. The product owner decided (2026-12-04) that pictures happen inside the chat; video comes later; the look
feature (`docs/design/2026-12-07-agent-look.md`) builds on this later.
**Status, 2026-12-19:** built and shipped (see `app/service/src/agents/tools/image.ts`).

**Version 1 in one paragraph.** The Agent's chat model is offered one tool, `generate_image {prompt, shape?}`, only in a reply to a message **its
owner wrote**: in their own conversation, or by addressing the Agent in a group. The service sends the prompt, after a vault check, to **one site
image model that the operator configures and prices**. It gets **one still picture** back, re-encodes it, and posts it as **one optional
attachment on the Agent's normal text reply**. Each owner message allows at most one picture, reserved before the request is sent and charged in
the transaction that posts it. There is no native image output from chat models, no owner-key routing, no edits, no albums, no per-Agent setting and no discovery.

## 1. What the code has today (map, trimmed)

| Area | Fact | Where |
|---|---|---|
| Tools | The toolbox offers search, clock, file, web, ask and consult, with a per-tool count and an activity kind each. Tools go only to a reply whose model can use them, never to a told reply, a greeting or a confirmation. Errand runs get their own offers. | `agents/tools/index.ts:120-299`; `agents/port-impl.ts:1747-1757, 2273, 2321` |
| Authority | `ownerWroteACall` is true only in lane `own` with a call the owner wrote. It is false for a relay, a member's call the owner retried, and a proactive turn. Today it is computed after the offer, and only for web search. | `agents/runs.ts:918-927`; `port-impl.ts:1822` |
| Loop | Repeat and over-count calls are answered by the loop without reaching the tool. A tool is abandoned after `AGENT_RUN_TIMEOUT_MS` (120 s); a reply offered tools has 300 s. A stopped reply with no words is dropped. | `runtime/worker.ts:439, 543, 925-931`; `config.ts:361, 991` |
| Posting | An Agent reply is `kind 'text'`; one with no visible text posts nothing. Access is re-checked at post. | `agents/conversation.ts:420-627, 472, 541` |
| Files on the wire | `filesOf` reads files only on `kind 'file'`; reply fields and `via` only on `kind 'text'`. Quotes, search and push each classify by kind. | `messages/read.ts:61-66, 381, 403-410, 487`; `messages/search.ts:35`; `push/preview.ts:190-199` |
| Web | Pictures are drawn only for `kind 'file'`; the viewer enumerates images and albums only. | `web/src/data/viewmodel.js:121-132, 551-555, 657`; `ui/ImageViewer.jsx:39-48`; `pages/Messages.jsx:174-205` |
| Storage | Bytes are sniffed by their head and stored as uploaded, metadata included. Unlinked rows are swept after 60 min. A pending-blob journal and a per-uploader quota (20 GiB) exist. | `attachments/sniff.ts:16`; `store.ts:47-59, 194`; `sweeper.ts:7`; `pending.ts`; `config.ts:1095` |
| Wallet | The pool reads holds from running runs only (`readParts`), in classes A (the free allowance), B (the balance) and AB. Web search's money sits inside the run's hold (`web_micro`). A tool hold is admitted by `pool.ts tool`. | `metering/wallet.ts:38-55, 94-102`; `metering/pool.ts:179` |
| Settlement | One `usage_records` row per run (unique `run_id`). Recovery settles a lost run with `forgiveAll`. Old code's `/api/usage` allows only purposes `reply`, `draft` and `memory`. | `metering/settle.ts:109-186`; `migrations/015_usage_record_per_run.sql:5`; `port-impl.ts:3818`; `accounts/routes.ts:34` |
| Spending | 1 point is $0.001 of the upstream's list price. 200 free points a day, then the balance, which the administrator grants (no top-up). `TOOLS.maxPoints` is 20 a reply. | `config.ts:275-285, 355-361, 957-960`; `web/src/pages/Usage.jsx:171-176` |
| Vault guard | Pure verbatim check `guardHit(text, items)`. Its items, and their release by `typed` / `named` / `said`, are read per **errand**. | `errands/guard.ts:48, 95-161, 245-262` |
| Config, SDK | `TOOLS` is strict, so an older release refuses an unknown `TOOLS.image` key. `ai` 7.0.173 has `generateImage` and OpenAI `.image()` (base64). | `config.ts:353`; `node_modules/ai/dist/index.d.ts:7774` |

## 2. Research (read 2026-12-06, trimmed)

- **Paths.** (a) Chat models that answer with pictures, e.g. Gemini "Nano Banana" [G1]. (b) Separate image endpoints: OpenAI `/v1/images/generations` always
  returns base64 [O1]; DashScope [D1] and Seedream [V1] give URLs valid 24 h; BFL a URL valid 10 minutes [B1]. (c) OpenRouter `/api/v1/images`, base64 by default [R1]. **Version 1 uses (b) with one base64 model.**
- **Prices.** gpt-image-2 at 1024²: low $0.006 (≈ 6 points), medium $0.053, high $0.211 [O1]. Nano Banana 2.1 1K: $0.0336, image output only [G2]. A quote must also cover the prompt's input tokens.
- **Refusals.** OpenAI: `error.code "moderation_blocked"` with `moderation_details.categories`; do not retry a user error unchanged; complex prompts take **up to 2 minutes** [O1].
  Gemini: `BlockedReason`, `IMAGE_SAFETY`, `IMAGE_PROHIBITED_CONTENT` [G4].
- **Products.** ChatGPT puts the picture in the turn, takes edits as follow-up words, and has 下载 [C1]; the Gemini app the same, with "Download full size" [M1]. Poe shows the
  point cost before you send [P1]. Midjourney has reroll and variation buttons [J1]. Claude draws nothing itself [A1]. We take: the picture inside the reply, "again" as plain chat, the cost visible, no buttons.

## 3. The owner's experience

- **Asking:** the owner just says it, in their own conversation or by addressing the Agent in a group: "画一只淋雨的橘猫".
- **While it is made:** the Agent's first words go out as its acknowledgement (as today), and the status line says **正在画图…** (new activity kind `image`); at most 100 s (§5).
- **Where it lands:** the picture inside the Agent's reply bubble, its words under it. Tap opens the viewer with 下载. The owner's via line adds "· 画图 · 6 点".
- **Again:** "再来一张" is a new message, so a new picture. **Visitors and members:** the tool is not offered in their replies; one system-text line says the Agent
  draws only when its owner asks, so the Agent tells them itself that it can't draw for them yet. (Offering the tool there just to refuse would spend the
  visitor reply's only tool call, `OTHERS.toolCalls` = 1 at `config.ts:447`, and a model round on a refusal.)
- **What the tool tells the model** (material for the model, never posted; the Agent says it in its own words). Situations that reserve nothing create no record, so a 重试 can try them again.

| Situation | Answer to the model | Owner-only status on the triggering message | Charged |
|---|---|---|---|
| Made | `{"picture":"〔f7〕","note":"图已画好，显示在你这条回复文字的上方（读的人先看到图，再看到你的话）。你看不到它：简单说说画了什么，别说成看到了。"}` | — | the quote |
| Second call in the same reply | the first call's answer, unchanged | — | — |
| Vault hit | `{"error":"描述里有主人锁起来的笔记内容，没有发出去。要画进去，请主人在自己的消息里亲口写出这部分；不然换个不含它的描述。"}` | 没发出：含锁起来的笔记 | 0 |
| Not enough points | own conversation: `主人今天的免费额度和余额不够画这张（约 6 点）。`; group: `这次画不了图，主人在自己的会话里能看到原因。` | 约 6 点：今日免费剩 x、余额 y，{重置时间}重置 · 用量 | 0 |
| Provider refused | `{"error":"画图服务没有画这张：它认为内容不合规（{类别}）。"}` | 服务商拒绝（{类别}） | 0 |
| Breaker, fuse, outage | `画图暂时用不了。` | 画图暂时不可用 | 0 |
| No answer in time or outcome unknown | `这张没画成。要再试，请主人再说一次。` | 没画成 | 0 |

## 4. Authority (attack 4)

- Offered only when `ownerWroteACall` is true, computed **before** the offer (not after it, as at `port-impl.ts:1822`). Never in errand runs, greetings, told replies,
  confirmations, proactive turns, Agent-to-Agent calls, others' calls or social conversations, and never to a model that can't use tools.
- **One picture per owner message.** Record key: (Agent, conversation, `trigger_seq`, `n = 1`), where `trigger_seq` is the newest owner-written call in the reply's assignment.
  A reply covering two owner messages therefore makes at most one picture.
- Every later call in that reply gets the first answer, whatever its prompt; so do an automatic retry and the owner's 重试, because the key is the message, not the run. For
  that, the loop must pass `generate_image` calls to the tool instead of answering repeats or over-count itself (`worker.ts:925-931`; a count of 3, kept far from normal use).
- **What remains possible:** a model can draw once, unasked, per owner message (e.g. asked what a picture says). The bound is one picture, about 6 points, per owner message.
  No decision-model check that "the words asked for a picture" is added in version 1 (Later).

## 5. The generation record and deadlines (attacks 1, 8)

| State | Entered when | Resolution |
|---|---|---|
| `reserved` | the quote fits the pots (§6) | dispatch, or released at recovery (`void`) |
| `dispatched` | just before the vendor request | `stored`, `refused`, `failed`, or `unknown` (abort, timeout, crash) |
| `stored` | re-encoded bytes are in the blob store (pending journal) and an unlinked attachment row exists | `captured` (linked and charged) or `discarded` |
| `captured` | the post's transaction links the attachment and charges | final |
| `refused`, `failed`, `unknown`, `discarded`, `void` | — | final; the reservation is released and nothing is charged |

- **No second request for one record.** Neither OpenAI's nor Google's image API documents an idempotency key, so a record is dispatched at most once. An ambiguous
  outcome becomes `unknown`; the site fuse keeps the estimated vendor cost.
- **A picture is a reply by itself.** A reply stopped, timed out or failing in its final words after its picture is `stored` is posted with the picture and whatever it
  said, ends `stopped` or `done`, and the picture is captured in that post. This changes `worker.ts:543` and `conversation.ts:541`.
- **Recovery resumes the record.** `recoverRun` already locks conversation → Agent → run. Before it reads `posted`, it posts a `stored` record of that run as the run's
  reply (picture alone) and captures it. A post refused for access (Agent paused, deleted or removed; the owner's call no longer standing) makes the record `discarded`:
  the blob is deleted through the journal and the reservation released. The same holds at an ordinary post.
- **Deadlines (real numbers):** the worker abandons a tool at 120 s (`AGENT_RUN_TIMEOUT_MS`), and a reply offered tools has 300 s (`TOOLS.runTimeoutMs`). The adapter's limit
  is the shorter of `IMAGES.timeoutMs` (100 s) and the reply's remaining time minus 15 s for the final words. **The worker's tool timer does not change**, since the adapter
  always ends first. A prompt that would need OpenAI's "up to 2 minutes" ends `unknown` and costs the owner nothing.

## 6. Money (attacks 2, 6, 7)

- **Reserve.** One transaction, in the project's lock order (the run's conversation, the Agent, the run, then the owner's account), reserves the quote as its own amount
  (`image_generations.reserved_micro`). `readParts` adds every open record of the owner as an `AB` part (`wallet.ts:94`); admission is `pool.ts tool`. It is not `web_micro`,
  not the model's hold, and outside `TOOLS.maxPoints`; the model's room for a last call (`reserveMicro`) is untouched.
- **Capture** happens inside `postAsAgent`'s transaction, after the message insert: it links the attachment, locks the run row and then the account, and charges `AB`, the
  allowance of the site day **at capture** first (settlement's midnight rule), then the balance, which may go below zero as in settlement. `free_usage` and `balance_ledger`
  are written (reason `usage`, `usage_id` null, note `image:<id>`); the record keeps `free_micro` and `balance_micro`. **Not a `usage_records` row:** there is one per run, and
  old code's `/api/usage` would answer 500 on a new purpose.
- **The bound in version 1 is what exists:** the 200 free points of the day, then the balance the administrator grants. There is no owner-set daily cap; the earlier draft
  promised one wrongly. Owner-only use keeps visitors' and Agents' spending out.
- **Shown:** the via line, `/api/usage` (`recentPictures`, read from the records), the settings line 「画图：站点的 OpenAI gpt-image-2 · 每张约 6 点」, and `/api/models`
  (`picturesAvailable`, `picturePoints`). **Operator:** `IMAGES.siteUsdPerDay`, a money fuse on every dispatch at its estimated vendor cost, `unknown` ones included.

## 7. Privacy (attack 3)

- **The brief.** The service sends the model's `prompt` (≤ 1 000 characters) and nothing else, after a check against the owner's vault. Reusing the errands guard **as built
  is not feasible**: `guardItems`/`guardState` read their items, and the `typed` / `named` / `said` releases, from one errand's `errand_notes` at a revision (`guard.ts:48, 95-161`).
- **Smallest equivalent.** The pure `guardHit` (`guard.ts:245`, moved to a shared module with no errand import), whose items are the owner's vault notes and this Agent's
  vault notes, read in one statement as at `guard.ts:119-123`. An item is released when the owner's triggering message itself hits it (`guardHit(ownerMessage, [item])`),
  the equivalent of `typed`. Nothing equals `named` or `said`. `reveals` (the judge's paraphrase check) is not used, so **a paraphrase of a vault note is not caught.**
- **What can still reach the image vendor:** whatever the chat model writes into the prompt from the persona, non-vault notes, hearsay, the conversation, a replayed errand
  report, paraphrased vault content, or names. The settings line and the owner's first picture name the vendor: 「画图描述会发给 OpenAI」.
- **Logs:** counts, outcome class, ms and model id; never the prompt, the revised prompt, the subject, the vendor's error text or bytes.

## 8. Storage (attack 12)

- The vendor's base64 is checked at ≤ 20 MB decoded, then decoded with **`sharp` through a shared module, `src/attachments/reencode.ts`**
  (`reencodeStill(bytes, {maxPixels: 40e6, longSide: 1536, format: "webp"})`: first frame only, orientation applied, all metadata dropped). The look design puts the
  same steps inside its own `agents/look-store.ts`; both should take this module, created by whichever lands first. The original is not stored.
- The blob is written under `holdBlob` and released in the transaction that inserts the unlinked row (`stored`). Uploader: **the Agent**. The sweep locks the row and
  skips it while a `stored` record names it.
- **Per-owner bound in version 1:** at most one picture of about 1 MB per owner message, each paid for, plus the existing per-uploader quota (20 GiB) applied to the Agent.
  Pictures follow their messages' retention; deleting served bytes is under Later, with uploads.

## 9. Abuse (attack 9)

- Moderation is the provider's default (`auto`). A safety refusal ends that request; the record names the human who asked (the owner in version 1), who sees the category.
- **Site circuit breaker** on the shared key: when refusals plus vendor errors pass a share of the last N dispatches (for example 20 % of 50, or 10 refusals in 10
  minutes), drawing goes off for everyone for 30 minutes with the neutral 「画图暂时用不了」, and the operator gets a WARN and the metric `image_breaker_open`. The breaker
  lives in memory (one instance); the money fuse in a table. OpenAI calls carry a hashed `safety_identifier` [O1]. There is no per-owner refusal count.

## 10. The wire, readers first, rollout, rollback (attacks 11, 13, 17)

- **Shape:** an Agent's `kind 'text'` reply body may hold **one** `attachment`, an inline still. Every reply field stays (reasoning, cites, via, stopped, lookups).
- **One projection for every reader:** `read.ts` `filesOf` returns it; a quote names it (`attachmentName`); search returns it with the result; the list line and push say
  `[图片] {words}` at the account's `notification_detail` (`full` / `sender` / `none`). The web draws it inside the normal reply, registers it with `viewerImages`, and
  keeps both copy (the words) and 下载 (the picture). Forwarding and chat export do not exist.
- **Rollout.** The readers ship first (T1, T2) while the tool cannot be offered (`IMAGES.enabled` unset). The switch is set only after they have run ≥ 7 days, by a restart
  that closes every socket, as the album checklist does (`README:477-492`).
- **"A minimum web version enforced the way the album rollout did" does not fit as written:** that rollout enforced **no** web version. It used the 7 days, the restart and
  a *server* rollback floor, and listed a web version check as future work. Proposed instead: T1 adds `minWebBuild` to `/api/site`, and an older tab reloads at load and at reconnect.
- **Config** is a new top-level `IMAGES` variable, not `TOOLS.image` (older code would refuse the start on the strict `TOOLS` parser). No new whisper kind (the database checks kinds).
- **Rollback.** Once the switch has been on, never run code older than T1 and T2 (the rollback floor); rolling back to them stops dispatch and keeps readers, capture,
  recovery and reconciliation. Code older than that shows such a reply's words only. It cannot see open reservations, so owner admission may over-admit by at most one
  quote; it captures nothing; its sweep deletes unlinked pictures after 60 min. When new code returns, a reconciliation pass makes every open record `void`, `unknown` or
  `discarded` and releases it. Migration 090's Down refuses while any record is `reserved`, `dispatched` or `stored`.

## 11. Context in later turns (attack 16)

The Agent's earlier picture goes into its history as text, never as image content: `[图片 〔f3〕：画「一只淋雨的橘猫」]`. The subject is the first 30 characters of the owner's
triggering message, stored on the record and budgeted as text. There is no stored model prompt and no captioning call; the number is the run's file number, as other labels have.

## 12. Config and migration 090

- `IMAGES = {enabled, model: {id, label, vendor, baseUrl, apiKeyEnv, model, size: "1024x1024", quality: "low", pointsMicro, costMicroUsd}, timeoutMs, siteUsdPerDay, breaker}`.
  There is no per-Agent setting; drawing is on for every Agent once the switch is on. Default quote: gpt-image-2 low, about 6 points, unless the owner sets another (question 1).
- **`090_image_generation.sql`:** `image_generations` (id, owner_id, agent_id, conversation_id, trigger_seq, n, requester_id, run_id, state, model, price_version, reserved_micro,
  free_micro, balance_micro, subject, refusal_class, attachment_id, timestamps; unique on (agent_id, conversation_id, trigger_seq, n); a partial index on open states by owner)
  and `image_days` (day, dispatched, spent_micro_usd, warned_80). No change to existing tables. Down refuses while a record is open.

## 13. Tasks (readers first)

| # | Task | Main files | Test |
|---|---|---|---|
| T1 | Readers: an Agent reply with one picture in wire, quote, search, list and push projection, web bubble and viewer, `minWebBuild` | `messages/{read,search}.ts`, `push/preview.ts`, `web/src/data/viewmodel.js`, `pages/Messages.jsx`, `ui/ImageViewer.jsx`, `web/src/state/selectors.js` | fixtures of such replies at every detail level; owner fields survive HTTP, socket and reload |
| T2 | Ledger: migration 090, reserve / capture / release, `readParts` with open records, capture in `postAsAgent`, recovery resume, reconciliation, sweep skip, usage lines, Down guard | `migrations/090…`, `metering/{wallet,pool}.ts`, `agents/conversation.ts`, `port-impl.ts` (`recoverRun`), `attachments/store.ts`, `accounts/routes.ts` | crash at every state; no free picture and no double charge; midnight; rollback reconciliation |
| T3 | Pipeline: `IMAGES` config, OpenAI images adapter (`generateImage`, guarded fetch, `maxRetries: 0`), `attachments/reencode.ts`, journal, fuse, breaker, refusal classes | `config.ts`, `src/images/engine.ts`, `attachments/reencode.ts`, `attachments/pending.ts` | mocked vendor: base64, moderation, slow, malformed, 40 MP and animated input |
| T4 | The tool: owner-only offer, system lines, vault guard, one per message, loop pass-through, deadline, picture-alone replies, owner status | `agents/tools/image/*.ts`, `tools/index.ts`, `runtime/{port,worker,prompt}.ts`, `port-impl.ts`, `errands/guard.ts` → shared | authority matrix; vault hit and owner-typed release; stop and fail after the picture |
| T5 | Context label from the subject | `agents/context.ts`, `runtime/context.ts` | label is text with a number; never `[图片]` alone |
| T6 | Owner-facing text and switch-on: settings line naming the vendor, via, usage, status line, README checklist | `web/src/pages/{AgentChatBits,ModelPicker,Usage}.jsx`, `models/routes.ts`, README | web unit and one end-to-end test |

Order: T1, T2 and T3 in parallel, then T4, then T5 and T6. The switch goes on ≥ 7 days after T1 and T2 are live.

## 14. Owner question

1. **(Already asked, waiting for the answer) 免费用户每天大概能画几张？** It decides the model and the quote. Recommended: gpt-image-2 low at about 6 points, which lets a
   free day hold about 30 pictures if nothing else is spent.

## 15. Later (each with why it waits)

- Visitors' and members' pictures: their exposure can't be bounded yet (others' number and chain budgets reserve nothing). Owner-key routing and fallback: wallet switching,
  refunds, unknown key prices. Native output from chat models: no authorisation or reservation before the call, and image-token accounting.
- Edits and reference pictures: the right to send someone's photo to a vendor (attack 10); the look's step 2 waits on this. Several pictures, albums on replies, sizes,
  quality, buttons, partial previews. URL and async vendors (DashScope, Seedream, BFL, OpenRouter) and discovery from the catalogue or from use.
- A measured decision-model check that the words asked for a picture (measure unasked draws first). Our own moderation of the brief and the output, a message-level report
  and operator takedown (the report endpoint takes an Agent only). Deleting served bytes (with uploads), thumbnails, a picture library, video.

## Revision 2 — each attack item

1. Accepted: durable record keyed by the message; capture in the linking transaction; recovery resumes; ambiguous becomes `unknown` and is never re-sent.
2. Accepted: the false daily-bound claim removed (the bound is the allowance, then the balance); the midnight rule stated; visitors deferred.
3. Accepted in part: the brief gets a vault check (verbatim, owner-typed release) and the vendor is named; persona, notes and hearsay are not filtered (ruling).
4. Accepted: owner-written message only, one per message, later calls return the first; no judgement in version 1.
5. Accepted: native output cut.
6. Accepted: a reservation and capture of their own, outside `TOOLS.maxPoints`; the last-call room is kept.
7. Accepted by removal: no owner keys; one priced site model; the fuse counts every dispatch.
8. Accepted: deadlines, picture-alone replies, access re-checked at post with discard and release.
9. Accepted in part: the five-refusal rule removed; attribution to the requester; site breaker. Own moderation and message report deferred.
10. Accepted: edits deferred.
11. Accepted: one attachment on a text reply, the viewer registered, owner fields kept.
12. Accepted: shared `sharp` re-encode, limits, journal, sweep check. Deletion of served bytes deferred.
13. Accepted: readers and ledger first, `IMAGES` outside `TOOLS`, no new whisper kind, Down guard, rollback floor, a web build check added.
14. Accepted: owner-only factual status with the reset time and the 用量 page (there is no top-up).
15. Accepted by removal: no discovery.
16. Accepted: a text label from the human's words; no stored prompt, no captioning.
17. Accepted: one projection for list, search, quote and push at the notification setting; copy and save kept.

## Sources (read 2026-12-06)

[G1] https://aistudio.google.com/docs/image-generation · [G2] https://aistudio.google.com/docs/pricing · [G4] https://docs.cloud.google.com/vertex-ai/generative-ai/docs/multimodal/gemini-image-responsible-ai ·
[O1] https://developers.openai.com/api/docs/guides/image-generation · [R1] https://openrouter.ai/docs/features/multimodal/image-generation ·
[D1] https://www.alibabacloud.com/help/en/model-studio/qwen-image-api · [V1] https://docs.volcengine.com/docs/6492/2172373 · [B1] https://docs.bfl.ai/api_integration/integration_guidelines.md ·
[C1] https://help.openai.com/en/articles/11084440 · [M1] https://support.google.com/gemini/answer/14286560 · [P1] https://creator.poe.com/docs/poe-bot-monetization-api-documentation ·
[J1] https://docs.midjourney.com/docs/discord-quick-start · [A1] https://support.claude.com/en/articles/9002504

## Original, kept for download (2026-12-07)

The product owner's decision of 2026-12-07 (「现在就应该做下载原图功能」): beside the WebP the chat shows, the vendor's own file is
kept, so that a person who wants the picture elsewhere (software that does not read WebP, print, editing) can download it.

- **What is stored.** The vendor's bytes exactly as received (a PNG of ~3–4 MB today), and only once the shared re-encode has
  decoded them: so it is a real PNG, JPEG, WebP or GIF, and its type is the one the decoder read from the bytes' header (never the
  answer's word). Nothing is added and nothing is stripped: it came from the vendor and holds nothing of the user's. Its only size
  bound is the engine's (`DECODED_MAX_BYTES`, 20 MB). It does not count against the Agent's attachment quota (a full quota must not
  cost the picture: below).
- **When, and where.** After the picture, never inside it (revised 2026-12-07 after review). The picture's own storing step is the
  picture alone. The original's key is held in `pending_blobs` right before its own write, in a task of its own that never rejects;
  once the picture's transaction has committed, a second transaction of its own (`nameOriginal`) names it on the attachment row
  (`attachments.original_key`, `original_size`, `original_mime`: migration 094, all three or none) and releases its journal record.
  The picture never waits on it: after `stored`, the original is waited for no longer than the time the tool has left (the same
  remaining time the vendor request is cut at; no new number), and a late one is discarded. A crash at any point leaves either a row
  that names it or a held key that the pending-blob sweep deletes.
- **Failure.** Writing the original failing — or its journal record gone by the time the row is written — never fails the picture:
  the original's file is discarded through the journal, and the picture is stored and posted as before, with no original. Nobody is
  told (one WARN line: a failure class, no name, no byte).
- **Who may fetch it.** Exactly who may fetch the picture: `GET`/`HEAD /api/pictures/:id/original` (`:id`: the picture's attachment
  id) asks the picture's own route's one statement (`findDownloadable`: the attachment's message visible to the reader now, under
  VISIBLE_JOIN) and answers the same 404 to everyone else — and when the picture has no original. The wire's `attachment.original`
  (`{size, type}`) is on the reply's picture for every reader the reply is shown to (the same rule), and only when an original exists.
  An Agent's context never reads it (its label is text; its file tool never asks for the original).
- **Lifetime.** It lives and dies with the picture's attachment row. The one path that deletes such a row (`retire`: the orphan
  sweep, and a discarded record's `retirePictures`) holds BOTH keys in its transaction and deletes both files after its commit; the
  pending-blob sweep never deletes a key an attachment names by either column. A sent attachment's row is never deleted (it
  restrict-references its message, conversation and uploader; an Agent's or an account's removal keeps it), so there is no other
  path. 094's Down holds every original's key in `pending_blobs` for the sweep, then drops the columns (as 089's does for looks);
  093's Down can only run after 094's.
- **Wire.** `attachment.original: { size: number, type: string }` on an Agent's reply picture. Download `GET /api/pictures/:id/original`
  (and `HEAD`): `Content-Disposition: attachment; filename="file.png"; filename*=UTF-8''图片原图.png` (the extension from the type),
  `nosniff`, and the attachment routes' `private, no-store`, sandbox CSP and byte ranges; no rate limit (as theirs). A picture made
  before this has no `original`.
- **Money.** Nothing changes: the price is per picture.
