# The picture engine sees the pictures (2026-12-09)

Status: design, no code. One page, every rule stated once; the history is the last section.
Builds on `2026-12-07-image-generation-in-chat.md` (the ledger, one picture per owner message, capture) and `2026-12-08-picture-retry.md`
(重新生成). Facts from `docs/research/2026-12-09-image-editing-apis.md` (called **R-API** below) and
`docs/research/2026-12-09-how-products-designate-pictures.md` (**R-DES**). Code read at `65381a95`; paths are relative to
`app/service/src` unless they start with `app/` or `docs/`.

**The fault.** `generate_image` has one parameter, `prompt` (`agents/tools/image.ts:45-54`), and the engine posts
`{model, prompt, size, quality, n}` to `/images/generations` (`images/engine.ts:158-163`). No picture ever leaves the service, so
"put the dress circled in the second picture on the person in the first" becomes a new drawing of another person.

**The design in five sentences.**
1. Only pictures the chat model **names** in its tool call travel. Nothing is added by any rule, ever.
2. For the owner and the Agent there is no primary picture. What each picture is for is said in words: a short label per picture, written by the chat model.
3. The call is structured (`images: [{ref, label}]`, optional `changed`, `prompt`). The adapter builds each engine's input from that structure and never edits the prompt's words.
4. Every named picture is checked when the call arrives and again inside the transaction that commits the send. One failure refuses the whole call; a call is never shrunk.
5. The most one request can cost is fixed by how the request is configured, from the vendor's documented maxima. The owner's price is derived from that figure.

## 1. What the person does and sees

- They send pictures and say what they want in ordinary words. They may quote one picture, one tile of an album included, to point at it.
- A picture they drew a circle or a note on is simply the picture they sent. It travels only if it is named, like any other. Its unmarked original, if it is somewhere in the conversation, travels only if it is named itself.
- There is no confirmation step. The result card of a picture made from pictures shows small thumbnails of the pictures used (§10). A wrong pick is corrected in words, in a new message, and is a new picture at its price.
- The waiting box, the failed card and 重新生成 are today's.

## 2. The tool call

With `IMAGES.edit` set (§11), `generate_image` takes:

```ts
{ prompt: string,                               // 1–1000 characters (PROMPT_MAX), sent exactly as written
  images?: { ref: string, label: string }[],    // 1..maxInputs pictures; absent or empty: drawing from words, today's request
  changed?: string }                            // the ref of the ONE picture being altered in place; absent for a composition
```

- `ref` is a file number of this run (`〔f2〕`, `f2`). One per picture; an album's pictures are named one by one; the Agent's own earlier pictures are named the same way.
- `label` is the chat model's own words for what this picture is for (「要换衣服的人像」, 「参考：红圈里那件裙子」): 1–40 characters after `cleanModelText`, no line break.
- `changed` is a fact about the request (which picture keeps its content and is altered), not a rank. A composition, a reference-only drawing, or a request that alters more than one picture leaves it out and says the roles in the labels.
- The call's order of `images` means nothing. The site sorts the pictures into **canonical order**: message seq, then the picture's place in its message, then attachment id. The stored record, the tool result, the result card and the adapter all start from that order, so naming two pictures in either order gives the same request, byte for byte.

**Checks on the call itself, before any read.** `fitsSchema` checks only top-level types (`agents/runtime/loop.ts:138`), so the tool checks the rest:

| Check | Refusal told to the model |
|---|---|
| `images` is an array of objects with exactly a string `ref` and a string `label` | the call is unusable (`UNUSABLE`) |
| at most `maxInputs` entries | 一次最多 {n} 张 |
| each `ref` resolves through `refs.fileOf` (`agents/tools/refs.ts:124`) | 没有这个编号 |
| no attachment twice, **compared after resolution** (`f1`, `f01`, `〔ｆ１〕` are one picture) | 同一张图写了两次 |
| labels pairwise different | 两张图的说明一样 |
| `changed` resolves to one of the named attachments | changed 要写 images 里的一个编号 |
| if the owner's message `T` quotes one tile (§4.2): no **other** file of that quoted message is named | 主人引用的是那条消息的第 {k} 张 |
| the kept-count rule (§2.1) | 不能少带图来画 |

**Refused means refused whole.** Nothing is substituted, nothing is dropped, and the call never falls back to drawing from words.

### 2.1 A refused input stays owed (refuse, do not shrink)

When a call for `T` is refused because of a picture (一次最多, 没有这个编号, the quoted-tile rule, §3, or the preparation of §6 —
not a mistake of form such as a repeated label), the site writes one row
`image_input_refusals (agent_id, conversation_id, trigger_seq, count, kept uuid[])`: how many pictures the call named and which of
them passed. From then on a call for `T` — in this reply, in an automatic retry, in the owner's 重试 — is accepted only if it names
exactly `count` pictures and every picture of `kept` is among them. So a wrong number can be corrected, and a failed picture can
never be silently left out: a call with fewer pictures, or with none, is refused. The row is deleted in the transaction that
reserves a picture for `T`. If the picture really cannot be used, the Agent says so and the owner asks again in a new message,
which is a new `T`.

## 3. Which pictures may travel

In this build drawing with pictures runs only for the Agent's **owner**, with the owner's own uploads and this Agent's own captured
pictures, in this conversation. One statement decides each picture (`images/export.ts`, new). `T` is the owner's message the run
draws for (`ownerCallOf`, `agents/runs.ts:1067`); `line` is the group's asker line (`askerLine`, `agents/context.ts:401`), 0 in the
Agent's own conversation.

```sql
select a.id, a.blob_key, a.original_key, a.mime, m.seq
  from attachments a
  join messages m     on m.id = a.message_id and m.conversation_id = a.conversation_id
  join memberships va on va.conversation_id = m.conversation_id and va.principal_id = $agent
                     and va.left_seq is null and va.joined_seq < m.seq          -- the Agent may see it now
  join memberships vo on vo.conversation_id = m.conversation_id and vo.principal_id = $owner
                     and vo.left_seq is null and vo.joined_seq < m.seq          -- the owner may see it now
 where a.id = any($attachments)
   and a.conversation_id = $conversation                                        -- THIS conversation, never null
   and m.seq > $line and m.seq <= $T
   and a.inline and a.mime in ('image/jpeg', 'image/png', 'image/webp')
   and (  (a.uploader_id = $owner and m.sender_id = $owner)                     -- the owner's own upload, sent by the owner
       or (a.uploader_id = $agent and m.sender_id = $agent and exists (         -- this Agent's own captured picture
             select 1 from image_generations g
              where g.attachment_id = a.id and g.agent_id = $agent
                and g.conversation_id = a.conversation_id and g.state = 'captured')))
```

- It never uses `read_file`'s path: `read_file` passes `within = null` in the Agent's own conversation (`agents/tools/file.ts:99`), which reaches other conversations.
- `m.seq <= T` makes a first drawing and its redraw see the same set.
- **It is asked twice with the same parameters recomputed each time**: when the call arrives, and inside the dispatch transaction (§5 step 8), which is the final word. Every id must return a row, and at dispatch the row's `blob_key` and `original_key` must be the ones the bytes were read from.
- **Why a picture failed is told only from facts this run can see now.** A second statement reads the failed id under the Agent's visibility join, this conversation, `line < seq <= T`. If it returns a row, the reason is specific: 这不是图片 (not one of the three types) or 是别人发的图 (sender is not the owner or this Agent). If the number was minted by this run for another conversation (known from `refs.target`, no read), the reason is 不在这个对话里. Everything else — hidden, before a join, deleted, unposted, blob missing, undecodable, animated — is 这张图现在用不了. A hidden file's type or sender is therefore never revealed.

## 4. How the Agent knows which picture is meant

### 4.1 Counting

There is one counting unit: **the pictures of one message, in the sender's order** (the order of the stored body,
`messages/model.ts`). Files that are not pictures are not counted; a GIF is counted (the owner sees it as a picture) but cannot be
used. The owner's 「第二张」 always means the second picture of the message he is talking about. The context writes that position
into the label whenever a message has more than one file, in a reply offered the tool with `IMAGES.edit` set:

`[图片 〔f2〕：name（这条消息的第 2 张图，共 3 张）]`

Labels sit inside their own message's entry, so two owner messages folded into one reply each keep their own 「第 2 张」. A model
without vision gets the same labels with 「（未展示：当前模型看不了图片）」. The Agent's own earlier picture keeps today's label
(`pictureLabel`, `agents/context.ts:898`).

### 4.2 Quoting one tile

Today a quote names a message only (`replyToSeq`), and the send fingerprint includes only that seq (`messages/send.ts:57-63`), so
quoting either of two album tiles is the same quote. The identifier is added along the whole path:

| Where | Change |
|---|---|
| Web composer (`app/web/src/pages/Messages.jsx`, `data/actions.js`, `data/model.js`, `api/routes.js`) | 引用 on one picture of an album sends `replyToAttachment: <attachment id>` beside `replyToSeq` |
| Send schema (`messages/routes.ts:39, 66`), `SendInput`, `sendMessage` | optional `replyToAttachment`, allowed only with `replyToSeq`; in the send transaction it must be an attachment whose `message_id` is the visible quoted message, else 400 `invalid_request` |
| Stored body (`messages/model.ts`) | `replyToAttachment` beside `replyToSeq` |
| Fingerprint (`sendFingerprint`) | when given, the element `["quoteFile", id]` is appended after every existing element; a request without it has the fingerprint it had |
| Context (`agents/context.ts:840-846`) | a tile quote renders that one file, numbered, with its position: `> [图片 〔f5〕：b.jpg（那条消息的第 2 张图，共 10 张）]`, after the caption if there is one |
| Validation | the sibling rule of §2: when `T` quotes a tile, no other file of the quoted message can be named |

A quote without a tile (older messages, or the whole album quoted) lists every file of the quoted message, numbered, with
positions, in place of today's `[10 个附件：a.jpg 等]` (`quotedAlbumLabel`, `agents/context.ts:597`). The Agent then goes by the
owner's ordinal, or asks.

### 4.3 「这张 / 刚才那张」

This is the chat model's reading, told in the tool description (§9): a pointer word with nothing named means the latest picture
of the conversation at `T`. It applies only when the owner's message actually points. If that latest picture is someone else's, or
the model is not sure, it draws nothing and asks; it never skips backward to an earlier picture on its own. A fresh request with no
pointer (「画一座灯塔」) names no picture.

### 4.4 Older pictures: `find_pictures`

A picture outside the shown context has no number. New read-only tool `find_pictures` (`agents/tools/pictures.ts`, new), offered
only with `generate_image` and only when `IMAGES.edit` is set; at most 3 calls a reply.

Input: `{ day: "YYYY-MM-DD", from: "owner" | "me", which: "first" | "last" | "all", after?: string }`. `day` and `from` are
required, so the tool cannot list a conversation's history at large. `day` is a day on the owner's clock (`zoneOf`, as search
reads dates).

- **Order is always ascending `(message seq, picture position)`.** `which: "first"` is `order by seq, position limit 1`: the earliest picture of that day. `"last"` is the same descending. `"all"` returns at most 20 rows and a cursor `after` made of both fields, so a page cut inside an album loses no tile.
- It returns only pictures that pass §3 for this run, and the cutoff is applied before rows are counted or paged.
- Row: `{ ref: "〔f9〕", from, day, at: "那条消息的第 1 张图，共 3 张", name? , drawn_for?, made_from? }`.
- **In a group the reply is public, so the result is cut to what the reply's readers may already see.** Rows are returned only for messages after the latest `joined_seq` among the group's current human members; `name` is left out; `drawn_for` is given only when its owner message is after that same line (the rule `subjectOf` applies, `agents/context.ts:779`); `made_from` lists only inputs that pass §3 now.
- The result is material for the model. It is not rendered to any reader and is not quoted into a reply by the site.

When the model still cannot tell which picture is meant, it draws nothing and asks. That turn costs no picture.

## 5. One call with pictures, step by step

`D` is one absolute deadline, computed once when the tool starts: the earlier of the worker's tool timer and the reply's deadline,
less `IMAGES.finalWordsMs` (`deadlineIn`, `images/pipeline.ts:211`). Every step below runs under `D` and under the reply's own abort.

| # | Step | If it fails |
|---|---|---|
| 1 | The message's record, if it has one, is the answer (one picture per owner message), as today | — |
| 2 | The checks of §2 | refused; the owed row where §2.1 says; nothing else written |
| 3 | The owner has seen the disclosure for this vendor (§10) | owner-only note `first_use`; nothing else |
| 4 | `prompt` and every `label` are held to the vault together (`vaultHit`), and `prompt` to `PROMPT_MAX` | today's vault refusal |
| 5 | The export statement of §3, all pictures at once | refused; owed row |
| 6 | **Prepare** (§6): a site-wide slot (`IMAGES.edit.prepareAtOnce`, waited for under `D`), then per picture, one after another: read the source with a signal that aborts at `D` or at the reply's abort; still-picture check; normalise with the decoder's own time limit set to what is left before `D` | refused; owed row. A stop during a source read ends here with nothing written |
| 7 | **Reserve** under the run's locks: `quote(N)` whole on the owner's pots (`reserve`, `images/records.ts:196`), the record with one row per picture (canonical position, attachment, label, whether it is `changed`), `bound(N)` frozen on the record; the owed row deleted | `no_points` or `unavailable`, nothing written, as today |
| 8 | **Dispatch**, one transaction under the run's locks, with `lock_timeout` set to the time left before `D`. In it: the run is running and not interrupted; at least `IMAGES.minTimeMs` remains before `D`; the asker line is read again; **the export statement is run again for every recorded picture**; the route is not on hold (§7.3); the breaker allows; the site day `day` is read from the clock **now, after the locks are held**; the owner's counter and the site's fuse are taken for `day` (§7.2); the record becomes `dispatched` with `dispatch_day = day` | the record is closed `void` in the same transaction; zero bytes are sent; no counter moves |
| 9 | The one request, limited to `min(IMAGES.timeoutMs, D − now)`. Never retried, never sent to the other engine | `refused` (class and **stage** stored, §8) · `failed` · `unknown` |
| 10 | Store, post and capture exactly as shipped (`markStored`, `capture`); the vendor's input and output token counts are stored; capture also returns the owner's counter (§7.2) | as shipped |

- Step 8 commits the send. It is the cutoff for revocation: a leave, a deletion or a stop committed before it is seen and stops the send; one committed after it is too late, and the privacy text says a request may already have left.
- A failure before step 7 writes no generation record, so the same message can be tried again in the same reply, subject to §2.1. A failure at step 8 leaves a `void` record, which the owner may redraw (§8).
- The dispatch transaction takes the conversation row first, as `reserve`, the post and `capture` do, so its extra locks (the owner's counter row, the fuse row, the record row) cannot wait against them in the opposite order.

## 6. The bytes that leave

Every input, upload or Agent picture, marked up or not, goes through one step before it leaves (`images/export.ts`, using
`attachments/reencode.ts`):

1. **Source.** An upload's stored blob. An Agent picture's stored original when it has one (`attachments.original_key`), else its shown WebP.
2. **A still, proven from the bytes.** The format is read from the header, never from the declared type, and must be JPEG, PNG or WebP. The picture is refused when the header reports more than one frame, when a PNG has an `acTL` chunk (animated PNG), or when a WebP has the animation flag or an `ANIM` chunk. The shared decoder takes frame one of anything (`inputOptions`, `attachments/reencode.ts:52`), so this check comes before it and is what makes "the first frame of an animation" impossible to send.
3. **Normalise.** Decoded, upright, no metadata, sRGB, long side at most `IMAGES.edit.inputLongSide` (never enlarged), flattened on white, JPEG. Marks the owner drew are pixels and survive.
4. **Caps.** More than 40 MP at the header, or more than `INPUT_MAX_BYTES` (1.5 MB) after the step: refused. The request's size cap is computed, not configured: `maxInputs × INPUT_MAX_BYTES × 4/3 + 64 KB`.

One decode at a time per call, and `prepareAtOnce` calls at a time on the site, bound the memory.

## 7. Money

### 7.1 The most one request can cost, and the owner's price

A request with pictures is **configured** so that every billable part has a documented ceiling:

| Billable part | What fixes its ceiling |
|---|---|
| Output | One picture (`n = 1`), one fixed size tier and quality per route (Gemini: 1K; OpenAI: the configured quality, the largest of the three sizes it may choose from). Any other billable output of the route (text, thinking) is switched off or capped by a request setting with a documented limit |
| Input pictures | At most `maxInputs`, itself at most the engine's documented maximum (Gemini 14, OpenAI 16; R-API §1a, §2). Every picture is at most `inputLongSide` on its long side (§6), so each counts at most the vendor's documented tokens for a picture of that size |
| Input text | At most `PROMPT_MAX` + `N` × (40 + the fixed words of §8.1) characters. A text cannot have more tokens than bytes, and a character is at most 4 bytes |

```
bound(N) = outputCeilingMicroUsd
         + ceil( (N × inputImageTokensCeiling + textBytesCeiling(N)) × inputMicroUsdPerMTok / 1 000 000 )      -- micro-USD
quote(N) = bound(N) × 1000 × markup          -- micro-points; 1 point = $0.001 at list price; markup ≥ 1, default 1
```

- `inputMicroUsdPerMTok` is the route's highest input price (OpenAI: $8 per million image tokens, above its $5 text price; Gemini: $1.50; R-API).
- `quote(N) ≥ bound(N)` holds by derivation; there is no separately configured owner price to drift from it.
- Each ceiling in the config carries its source (page and date read). **Config refuses to start with `IMAGES.edit` while any ceiling or source is missing.** Measurements (§12) only confirm the ceilings; they never set them.
- Drawing from words (`N = 0`) keeps its own shipped quote and estimate (`IMAGES.model.pointsMicro`, `.costMicroUsd`). Nothing of this section changes it.
- Figures already in R-API: Gemini 1K output picture $0.0336; Gemini input $1.50/M; OpenAI image input $8/M, image output $30/M, text input $5/M. Figures **not** in hand are listed in "Still open".
- 用量 says 「带图画图：每张约 {quote(1)} 点，每多带一张图加约 {quote(2) − quote(1)} 点」. The no-points sentence and note use `quote(N)`.

### 7.2 Which day and which counter each attempt lands on

Two counters, both in micro-USD of the record's frozen `bound(N)`, both taken in the dispatch transaction for the same `day`
(the site day read after that transaction's locks are held, stored as `dispatch_day`):

- **The site's fuse**, `image_days(day)` (shipped; shared with drawing from words; limit `IMAGES.siteUsdPerDay`).
- **The owner's unpaid counter**, `image_owner_days(owner_id, day).unpaid_micro_usd` (new; limit `IMAGES.edit.ownerUnpaidUsdPerDay`). It is taken by one statement that inserts or adds only while the sum stays within the limit, as `takeImageFuse` does, so two Agents of one owner in different conversations racing for the last room are put in order by the row's lock and exactly one is admitted. It applies to requests with pictures only.

| The attempt | Site fuse, `day` | Owner's unpaid counter, `day` | Owner's points |
|---|---|---|---|
| refused before reservation (§5 steps 2–6) | — | — | — |
| `void` (reserved, never sent) | — | — | released |
| **in flight** (`dispatched`, no answer yet) | + `bound(N)` | + `bound(N)` | `quote(N)` held |
| `stored`, not yet posted | stays | stays | held |
| `captured` (posted) | stays | − `bound(N)`, on the record's `dispatch_day` even when the post is after midnight | `quote(N)` charged, on the allowance of the site day at capture (shipped rule) |
| `refused` · `failed` · `unknown` · `discarded` | stays | stays, in full | released |

- The counter is written at exactly two moments, dispatch (+) and capture (−). It is never recomputed from record states, so a recovery that turns `dispatched` into `unknown` neither counts twice nor loses the attempt.
- A request that waited for its locks across midnight lands on the new day in both counters, because the day is read after the locks.
- No outcome is exempt. A vendor answer that failed local decode or storage, and a stored picture that was discarded, stay at full exposure.
- The fuse is never trued up afterwards. If a made answer's usage at list price exceeds the record's `bound(N)`, that is a **breach**: in the transaction of `markStored` one row `image_route_holds(engine)` is written and one ERROR `image_cost_breach` is logged (counts only). Step 8 refuses every dispatch on a held engine until the operator has reconciled and deleted the row. The owner still pays `quote(N)`.
- This is a fixed per-owner limit set by the operator, separate from the owner's ledger. It is not sized by the owner's balance.
- Refused by the owner's counter, the owner alone is told (note `attempts_spent`): 「今天有几次带图的画图已经发出但没画成，没有扣你的点数；今天不能再带图画了，{时间} 恢复。」 In a group the Agent hears only 「这次画不了图，原因只有主人自己看得到。」, and when its reply is then empty the owner gets the whisper that `vault` and `no_points` already get (`pictureWithheldText`, `agents/tools/image.ts:98`).

### 7.3 Breaker

The route with pictures has its own breaker (`createBreaker`), fed by **errors only**: `failed`, and `unknown` that is not the
reply's own abort, over `IMAGES.edit.breaker { window, share, openMs }`. Vendor refusals are never fed to it, so refused photo
edits cannot switch the route off, and they cannot switch off drawing from words. Refusals are bounded by the owner's unpaid
counter, where each counts in full.

## 8. Engines and adapters

```ts
interface ImageInput { bytes: Buffer; mime: "image/jpeg"; label: string; changed: boolean }   // in sending order
interface ImageEngine {
  readonly model: string;
  readonly maxInputs: number;
  draw(req: { prompt: string; inputs: readonly ImageInput[]; shape: string | null },
       o: { signal: AbortSignal; timeoutMs: number; safetyId: string; onProgress? }): Promise<ImageOutcome>;
}
```

`draw` replaces `generate`. With `inputs: []` the OpenAI adapter sends today's request, byte for byte. `refused` gains
`stage: "input" | "output" | null`; `usage` gains `inputImageTokens` when given.

| Use | Route | State |
|---|---|---|
| Drawing from words | `IMAGES.model`, `/images/generations` | unchanged |
| With pictures — main | `gemini-nano-banana-3`, Gemini API, a **paid** key | built first |
| With pictures — spare | OpenAI direct `POST /images/edits`, `gpt-image-2.6-sunburst` | built second; the operator's switch, with a restart |
| CanalAPI relay's edit route | **out**: it dropped one of two inputs and answered 200 | until fixed |

### 8.1 From the structure to the engine's input

**Sending order** is decided by the adapter from the structure alone: the `changed` picture first when there is one, then the
others in canonical order. Both shipping engines use this rule (OpenAI ties mask and markup to the first image; Gemini documents
no order rule; R-DES §C). The owner and the Agent never see it.

| | `geminiImages` (`images/gemini.ts`, new) | `openaiImages` with inputs (`images/engine.ts`) |
|---|---|---|
| Pictures and labels | one user turn; per picture, a text part then the picture part. The text part is 「{label}」, and for the changed picture 「{label}（要修改的是这一张）」 | multipart, `image[]` once per picture in sending order; `prompt` = a generated preamble, a blank line, then the prompt. Preamble: 「共 {N} 张图片，按顺序：第 1 张——{label}（要修改的是这一张）；第 2 张——{label}。」 |
| The prompt | the last text part, **exactly as the chat model wrote it** | after the preamble, **exactly as the chat model wrote it** |
| Output settings | one picture, the 1K tier, image output only | `size`, `quality`, `n = 1`; never `input_fidelity` |
| Shape | `shape` when not null | `shape` mapped to the nearest of the three sizes |
| The one picture | exactly one candidate that ended normally, holding exactly one picture part not marked a thought. None: `failed: no_image`. More than one: `failed: ambiguous`. A block reason on the prompt: `refused`, stage `input`. A safety finish reason: `refused`, stage `output` | `data[0].b64_json`; `moderation_details.moderation_stage` gives the stage (`unknown` → null) |
| Usage | image tokens in and out | `usage`, `input_tokens_details.image_tokens` |

- The adapter writes only its own fixed words and the labels. It performs no replacement inside the prompt, so 「图10」, 「构图2.0」 or a sign that must read “图2” leave unchanged.
- `shape` is not a parameter of the tool. When `changed` is given it is the supported ratio nearest to that picture's own; otherwise null (the route's default). The output size tier is fixed either way, so the bound of §7.1 holds.
- Exact field names of each request and answer are fixed by a contract fixture recorded from that exact route (§12), not by this page.
- Nothing is promised about a vendor's watermark surviving the site's re-encode.

### 8.2 Refusal stage, kept

`image_generations.refusal_stage` (`input` | `output` | null; null unless the state is `refused`) is written by `closeRecord`
beside `refusal_class`. The owner's note `refused` gains an optional `stage`. An answer replayed from the record (`fromRecord`)
reads both, so a later call or a later reply says the same as the first.

### 8.3 Redraw: the recorded request, or nothing

A redraw of an attempt that had pictures does not ask the chat model which pictures to use.

- **The route decides first** (`redrawPicture`, `agents/runs.ts:3192`), under its locks: every input row of the latest attempt has its attachment, and every one passes §3 with `T` = the message drawn for. If not: 409 `inputs_gone`, no reply is queued, nothing is charged.
- **The run is told the recorded inputs**: its drawing instructions carry one line with each recorded picture (a number minted for this run), its recorded label and which one is `changed`. In that run the tool is offered with `prompt` only; `images` or `changed` in the call make it unusable (`additionalProperties: false`).
- **The tool takes pictures, labels, order and `changed` from the record**, and the new attempt's rows are copies. Steps 5–10 of §5 then run as for a first call, the dispatch-time check included. If a picture stopped passing meanwhile, nothing is sent, and the reply's note is `inputs_gone`, which is a failed card (`FAILED_PICTURE`) and not redrawable (`REDRAW_NOTES`). Being a later failed card for the same message, it supersedes the earlier one in the route (`later`, `agents/runs.ts:3237`) and in the page (`latestAttempts`, `app/web/src/data/viewmodel.js`).
- The prompt is written again by the chat model, as in the shipped redraw; no prompt is ever stored.
- The price is `quote(N)` for the same `N` at today's price version. If the engine now takes fewer pictures than the record has, or `IMAGES.edit` is absent, the route answers 409 `pictures_unavailable` and nothing runs.
- Earlier attempts of other kinds: a record from before migration 121, or with no input rows, is a drawing from words and its redraw has no pictures. No record at all (the first call was refused before reserving; the route admits `latest === null`, `agents/runs.ts:3245`) makes the redraw a first call under §2, the owed row of §2.1 still applying.
- A changed set is a new request: the owner says it in a new message.

## 9. What the Agent is told

- **Tool description** (with `IMAGES.edit`): 「画图或改图：主人让你画图、改图、把几张图合成一张时用。画图服务是另一个模型，只收到你在 images
  里点名的图和 prompt，别的图它看不到，也不会自动带上；不用图就不写 images。images 里每张图写两样：ref 是文件编号（一张图一个编号，相册里的图一张一张写，
  你以前画的图也要点名）；label 用几个字说这张图是干什么用的（如“要换衣服的人像”“参考：红圈里那件裙子”），每张的 label 不能一样。图没有主次，谁是谁靠
  label 和 prompt 里的话说清；prompt 里用和 label 一样的叫法指图，不要写“图1、图2”这样的序号，也不要描述图里的人长什么样。如果是在某一张图上修改、
  其余保持不变，把那张的编号写进 changed；合成或只是参考就不写。主人说“第二张”，是他那条消息里的第二张图（看标签里的“第 2 张图”）；主人引用了哪一张，
  就是那一张；主人说“这张、刚才那张”又没指明时，是对话里最近的那张图——最近那张是别人发的或你拿不准，就先别画，问主人。只点主人这次说到的图；
  只能用主人自己在这个对话里发的图和你自己画的图。主人画过圈、做过标记的图就是他发的那张图，照常点名。找更早的图用 find_pictures。
  一条消息只画一张；图显示在你这条回复文字的上方，新画的图你自己看不到。在群里画的图，群里的人都看得到。」
  `DRAW_RULES` (`agents/runtime/prompt.ts`) gets the same facts in one line; its 「描述会发给外部的画图服务」 becomes 「描述和你点名的图会发给外部的画图服务」.
- **Made, with pictures:** `{"status":"图已画好并存下，会显示在你这条回复文字的上方","used":[{"ref":"〔f3〕","label":"…"},{"ref":"〔f9〕","label":"…"}],"changed":"〔f3〕","note":"画图服务拿到了 used 里的图和你的描述。新画的图你看不到，不要说成你看过、核对过。"}`.
  `used` is what was actually sent, in canonical order. `status` comes first so a cut keeps it. No number is given for the new
  picture: no message holds it yet, and it gets its label in the next turn's context. A drawing from words answers as today.
- **Refused before sending:** `{"error":"没有发出去，也没有扣点。","refused":[{"ref":"〔f5〕","why":"是别人发的图"}]}`.
- **Vendor refusal:** 「画图服务没有接受这次请求（{类别}）」, with 「是因为发过去的内容」 or 「是因为画出来的结果」 only when the stage is known; never which picture caused it. A timeout says it is not known whether the pictures were received.
- **Correction after a wrong pick:** nothing canned and no button. The owner says it in ordinary words, in a new message, and the Agent calls the tool for that message. 重新生成 stays the failed card's button only.

## 10. Privacy, disclosure and who sees what

- **Whose pictures.** §3. Re-uploading someone else's picture gives neither the sender's permission nor the depicted person's consent; the Agent is told only that it cannot use a picture someone else sent.
- **Disclosure before the first send, bound to the recipient.** `image_disclosures(owner_id, vendor, seen_at)`. Step 3 of §5 requires a row for this owner and the current `IMAGES.edit.vendor`. Without one, nothing is prepared or sent and the owner alone gets the note `first_use` with the text below and one button 「知道了，继续画」, which calls the redraw route with `acknowledge: vendor`; in one transaction the route writes the row and queues the reply for that message. In a group, where the note has no message to ride on, the owner gets the same text as the whisper and acknowledges on 用量, which shows the line and the same button. Changing the engine changes the vendor, so every owner is shown the new recipient once before anything goes to it.
  「让 Agent 用图片画图或改图时，Agent 点名要用的那几张图和你的描述会发给 {vendor}；没点名的图不会发。画图失败或超时，图也可能已经发出。在群里画出的图，群里的人都看得到。」
- **Privacy text** (`app/web/src/legal/texts/privacy.zh.md`): the image vendor as a recipient of the named pictures and the description; that the copy sent is made smaller and carries no capture details; that a request that failed or timed out may still have been received; that the vendor handles and may keep it under its own terms and we cannot delete it there; that the site keeps which pictures a drawing used and the Agent's short label for each until the conversation's data is deleted; the pseudonymous id when `safetyIdentifier` is on.
- **Operator's checklist before the switch:** a paid Gemini key (the free tier may train on input); the real retention read from the paid project's terms and written into the text (R-API records 30 days for OpenAI and no day count for Google); the same for any intermediary.
- **The thumbnails on the result card are computed per viewer.** For each reader, the wire carries only those source pictures whose message that reader may see now (the visibility join `findDownloadable` uses, `attachments/store.ts:83`), on history, live delivery and reconnect alike (`messages/read.ts`, where `via.picture` is already per reader). Hidden or deleted sources are left out, and no total is shown. Each thumbnail is fetched through the existing authenticated attachment route, which checks again. No picture is marked as primary. In this build the sources are only the owner's own uploads and the Agent's own pictures, so another person's picture never appears.
- **The result itself** in a group is an ordinary reply: the group's readers see it, and it may show what the source showed. The disclosure and the tool description say so.
- **Vault.** The prompt and the labels are held to the vault. Nothing reads pixels: a face, an address or a note visible in a picture cannot be detected. The protection is that only named pictures leave.
- **Residual risk.** The chat model can name the wrong picture of the owner's own. The checks limit that to the owner's own pictures of this conversation; the card shows which were used.

## 11. Storage, config, rollback

**Migration 121** (`app/service/migrations/121_image_inputs.sql`):

- `image_generation_inputs (generation_id → image_generations on delete cascade, position smallint, attachment_id → attachments on delete set null, label text, changed boolean, primary key (generation_id, position))`; at most one `changed` per generation.
- `image_generations`: `input_count smallint null` (null: before 121), `input_tokens int null`, `cost_bound_micro_usd bigint null`, `dispatch_day date null`, `refusal_stage text null`.
- `image_owner_days (owner_id, day, unpaid_micro_usd, primary key (owner_id, day))`; `image_route_holds (engine primary key, held_at)`; `image_input_refusals` (§2.1); `image_disclosures` (§10).
- **Down** first sets every record with `input_count > 0` in a redrawable state (`failed`, `unknown`, `void`, `discarded`) to `refused`, and removes the notes `inputs_gone`, `attempts_spent` and `first_use` from stored replies; then it drops the above. Older code never redraws a `refused` record, so after Down no attempt that had pictures can be redrawn as a drawing from words. The cost: an owner's 重试 of such a reply is told the service refused it.

**Config `IMAGES.edit`** (absent: the tool is today's, no picture is ever handed, `find_pictures` is not offered):
`{ engine: "gemini" | "openai", vendor, baseUrl, apiKeyEnv, model, maxInputs, inputLongSide (default 1024), output (the route's fixed size tier and quality), ceilings: { outputCeilingMicroUsd, inputImageTokensCeiling, inputMicroUsdPerMTok, sources[] }, markup, ownerUnpaidUsdPerDay, prepareAtOnce (default 2), breaker, priceVersion }`.
`maxInputs` is refused above the engine's documented maximum. `IMAGES` is parsed strictly (`config.ts:476`), so `IMAGES.edit` is removed before older code starts.

## 12. Before the switch is on (task 0)

Synthetic pictures only, on test.haiyo.org, each shipping route separately. Each line is a decision, not a survey.

| # | What is done | The route stays off unless |
|---|---|---|
| Q1 ceilings | every ceiling of §7.1 is read from the vendor's own page and written into the config with page and date | every ceiling has a source |
| Q2 confirm | 1, 2, `maxInputs` inputs at `inputLongSide` in square, 3:1 and 1:3; a `PROMPT_MAX` prompt; 5 runs each | no run's usage at list price exceeds `bound(N)`; usage is present on every made answer |
| Q3 binding | the service's own adapter sends N distinguishable pictures; 10 runs at 2 and at `maxInputs` | the vendor's input image tokens show N pictures in 10 of 10 |
| Q4 roles | person, garment and background as three synthetic pictures; the same request with `changed` on the person, then on the garment; 10 runs each, scored by a person against a written checklist | the roles follow the labels in at least 9 of 10, in both |
| Q5 contract | one real answer of each route saved as the adapter's fixture, with every part type seen | the adapter's tests pass on it |
| Q6 time and memory | `maxInputs` inputs, 20 runs; `prepareAtOnce` calls preparing 40 MP sources at once | p95 under 80 s, at most 1 timeout in 20; peak memory growth under 300 MB |
| Q7 bill | 20 attributable requests on a fresh key, with one known success as control: refused, cancelled after acceptance, error answers, a made answer discarded locally; read against the settled invoice | — (informs the operator's `ownerUnpaidUsdPerDay`; exempts nothing) |
| Q8 refusals | synthetic adults, a child, swimwear, a try-on | — (records stage and category as given) |
| Q9 fidelity | five turns on one synthetic person at `inputLongSide` 1024 | the person is recognisably the same after five turns, by the same checklist; else the size is raised and Q1–Q2 repeated for it |

Results and sources go into `docs/research/2026-12-09-image-editing-apis.md`; the Q5 answers become
`app/service/tests/fixtures/gemini-edit.json` and `openai-edit.json`.

## 13. Left out of this build

Tapping a picture to edit it; on-picture selection tools; other people's pictures in a group; masks. Also: GIF and video;
several outputs; choosing the output's shape per call; moving drawing from words to Gemini; showing the Agent's own pictures to
a vision chat model; visitors and members; an automatic second engine. Nothing here prevents the first four later: the call
already names pictures by identity, and `changed` already says which one is altered.

## 14. Second attack — each item → how it is closed

"Closed" means a rule on this page makes the failure impossible. Items that are not closed that way are in §15.

**Selection and visibility**

| Attack item | Closed by |
|---|---|
| Final permission check where a send is committed; `void` after reservation, nothing before | §5 step 8: the export statement, the asker line, stop and deadline are all read inside the dispatch transaction, under the run's locks; failure closes `void` there |
| Aliases (`f1`, `f01`, `〔ｆ１〕`) | §2: uniqueness is compared on attachment ids after resolution, `changed` included |
| A failed id's reason can disclose a hidden sender or type | §3: a specific reason only from a row this run can see now; otherwise one generic answer |
| Animated PNG and WebP pass the MIME list and lose frames | §6 step 2: frame count, `acTL`, WebP animation flag, read from the bytes before the decoder |
| A second call silently omits a failed input | §2.1: the owed row; a later call for the same message must carry the same count and every picture that passed |
| `list_pictures` is a history-disclosure tool | §4.4: `day` and `from` required, 20 rows, 3 calls, offered only with edits on; in a group cut to what every current reader may see, names left out |
| Each metadata field authorised against its own message; cutoff before paging | §4.4: `drawn_for` by its trigger's seq, `made_from` by §3, cutoff applied before counting |
| "First", "second", "this" against an actual message; mixed albums; folded messages | §4.1: one counting unit, written into each message's own labels from the stored order; §4.3 for pointers |
| "Yesterday's first" from a newest-first page | §4.4: ascending `(seq, position)`, `which: "first"` is `limit 1`; a two-field cursor |
| Single-tile quotation needs a transport | §4.2: `replyToAttachment` in composer, schema, send check, stored body, fingerprint, context; and the sibling rule of §2 |
| A red circle says nothing about the clean original | Ruling: nothing unnamed is sent. §1, §2: a marked picture is an ordinary named picture; its original travels only if named and passing §3 itself |

**Adapter, redraw, card**

| Attack item | Closed by |
|---|---|
| Mechanical replacement in free text (图1/图10, a swap, 构图2.0, quoted lettering) | §8.1: no replacement exists. Labels travel as structure; the prompt leaves exactly as written |
| `changed` unknown, unlisted or duplicate | §2: refused before any read |
| A swap of naming order changes the result | §2, §8.1: canonical order, then `changed` first; either naming order is one request |
| Aspect choice against a fixed price | §8.1: `shape` is derived from `changed`, never chosen per call; the size tier is fixed |
| Redraw with the same ids but a different `changed`, or failing on a harmless permutation | §8.3: pictures, labels, order and `changed` are copied from the record; the model supplies the prompt only |
| A missing redraw source; the previous card still offers 重新生成 | §8.3: the route refuses first (409 `inputs_gone`); the note `inputs_gone` is a failed card and supersedes the earlier one in route and page |
| Route disabled or its maximum lowered before a redraw | §8.3: 409 `pictures_unavailable` |
| Down erases the difference between an edit and a drawing from words | §11: Down first makes every such record non-redrawable |
| Result card audience; a late joiner sees the source | §10: per-viewer list, per-thumbnail check at fetch, no total, no primary mark |
| Tool result reports obsolete roles and promises a number for an unposted picture | §9: `used` is what was sent; no number for the new picture |
| Refusal stage has no durable field | §8.2: `refusal_stage` on the record, `stage` on the note, read by `fromRecord` |
| An edit-only breaker still counts safety refusals as route failure | §7.3: refusals are not fed to it |
| A safe final Gemini picture | §8.1: exactly one normal candidate with exactly one non-thought picture, else `failed` |
| Wire size, priced output settings | §6 step 4 (computed caps), §7.1 (fixed output) |

**Money, time, disclosure, qualification**

| Attack item | Closed by |
|---|---|
| A sampled maximum called a bound | §7.1: the bound is built from configured request limits and documented ceilings; config refuses to start without them |
| A true-up after `made` cannot enforce a ceiling | §7.2: no true-up; `bound(N)` is frozen and taken before the request leaves; an overrun puts the route on hold |
| Failed-attempt limit at reservation, mixed totals, midnight, stale runs, two Agents racing | §7.2: one counter written only at dispatch and capture, one day read after the locks, one conditional statement |
| Wallet-sized limit lets one owner use the whole fuse | §7.2: a fixed operator limit per owner and day |
| Five invoices exempting a whole state | §7.2: no outcome is exempt; Q7 exempts nothing |
| `attempts_spent` has no group whisper | §7.2: added to `pictureWithheldText` |
| Timeout does not cover a stalled source read, a decode, or waiting for dispatch locks | §5: one absolute deadline `D` on the slot, each read, the decoder, `lock_timeout`, and the request |
| Disclosure on an optional page; recipient not bound to the route | §10: a per-owner, per-vendor row required at §5 step 3 |
| Group publication not stated | §10 and §9: said in the disclosure and the tool description |
| M-R expects the swap to change the result while Revision 3 expects it not to | §12 Q3 (binding) and Q4 (roles) replace it; the naming-order swap is a unit test (task 4) |
| Task 0 without thresholds; personal photos in M7; U allows a paid drawing | §12 thresholds; synthetic only; scenario U passes only at zero dispatches and zero charge (§16) |
| Unbounded concurrent preparation | §6: `prepareAtOnce` |

**The contradictions table** (seven rows) is closed by form: this page has one tool contract (§2), one order (§2, §8.1), one
counting unit (§4.1), one record shape (§11), and no revision layer.

## 15. Still open

1. **Documented ceilings not yet in hand.** R-API says no page states how many tokens an input picture counts as on `gpt-image-2.x`, nor the output tokens per size and quality for 2.6; it records no per-input-picture figure for `gemini-nano-banana-3`, nor whether that model's other billable output can be capped by a request setting, nor whether the 1K price holds at every ratio. Until Q1 finds each on the vendor's own pages, the route concerned cannot be switched on (the config refuses). If a vendor documents none, that route stays off; the OpenAI spare is the likelier one.
2. **The chat model's own judgement.** The site cannot tell a coherent but wrong pick (the wrong one of the owner's portraits, `changed` on the garment), a 「刚才那张」 read too broadly, or a prompt that still writes 「图1」. These are counted as failures in the live acceptance (task 13) and corrected by the owner in words.
3. **A reply that mentions an old picture can be read by someone who joins later.** §4.4 cuts `find_pictures` to current readers at the time of the call; a member who joins after that still reads the reply's words.
4. **Rolling code back without running Down.** Older code cannot tell that a failed attempt had pictures and would redraw it from words, and it does not know the three new note statuses. The operator must run the first two statements of Down before starting older code. This is a procedure, not a construction.
5. **The card after a 409 `inputs_gone` from the route.** The redraw cannot run and nothing is charged, but no message was posted, so after a reload the old card shows its button again and answers the same 409. Hiding it durably needs a stored mark on the card; not designed here.
6. **Decoder time limit.** §5 step 6 relies on the image library stopping a decode at a time limit. Task 5's test must prove it on a slow input; if it cannot be proven, decoding moves to a worker that is terminated at `D`.

## 16. Tasks, in order

Tests are written first. Synthetic pictures only, generated by `sharp` in `app/service/tests/fixtures/pictures.ts` (new): PORTRAIT
(grey figure, "P"), PORTRAIT2, RACK (three rectangles, one circled in red), RACK_CLEAN (the same without the circle), SWATCH,
SCREENSHOT (white, "PRIVATE"), ten tiles numbered 1–10, a PDF, a GIF, an animated PNG, an animated WebP, a GIF named `.png`.
The fake engine records every byte, label, flag and the order it is handed.
**A forbidden case passes only when the fake engine received zero bytes, no generation record was written, and no counter moved.**

| # | Task | Tests written first | Files |
|---|---|---|---|
| 0 | §12 by hand; ceilings with sources; contract fixtures | — | `docs/research/2026-12-09-image-editing-apis.md`, `app/service/tests/fixtures/gemini-edit.json`, `openai-edit.json` |
| 1 | Migration 121 | `tests/migration-121-image-inputs.test.ts`: up; cascade; set null keeps the row; one `changed` at most; Down turns redrawable edit records `refused` and removes the three notes | `app/service/migrations/121_image_inputs.sql` |
| 2 | Config `IMAGES.edit`, `bound(N)`, `quote(N)` | `tests/image-config.test.ts`: refuses a missing ceiling or source; refuses `maxInputs` above the engine's maximum; `quote(N) = bound(N) × 1000 × markup`; `N = 0` keeps the shipped quote | `config.ts`, `images/settings.ts` |
| 3 | The export statement and the reason statement | `tests/image-export.test.ts`: each line of §3 alone — another conversation reached from the own chat; before the owner's join; left and rejoined; another member's picture; another Agent's; stored-not-captured; a PDF; a GIF; deleted; seq after `T`. A hidden file's failure reveals neither type nor sender | `images/export.ts` (new) |
| 4 | Engine interface, sending order, both adapters | `tests/image-engine.test.ts`: zero inputs is today's body byte for byte; **PORTRAIT and RACK named in either order give the identical request**; `changed` moved to the other picture gives a different one; a prompt containing 「图1」, 「图10」, 「构图2.0」 and 「招牌上写“图2”」 leaves byte-identical; preamble text. `tests/image-gemini.test.ts` from the fixture: label part before each picture; exactly one non-thought picture; two pictures → `ambiguous`; text only; prompt block → stage `input`; safety finish → stage `output`; slow; malformed | `images/engine.ts`, `images/gemini.ts` (new), `app.ts` |
| 5 | Prepare: source read, still check, normalise, slot, deadline | `tests/image-prepare.test.ts`: animated PNG, animated WebP, GIF named `.png` refused; EXIF-rotated upright; metadata gone; marks kept; over 40 MP; over 1.5 MB; a source read that never answers ends at `D` with nothing written; a stop during the read the same; a slow decode ends at `D`; a third call waits for a slot | `images/export.ts`, `attachments/reencode.ts` |
| 6 | Reserve with rows; the dispatch transaction; counters; breach hold | `tests/image-pipeline.test.ts`, `tests/image-ledger.test.ts`, `tests/image-owner-day.test.ts` (new): an input revoked between prepare and dispatch → `void`, zero bytes, no counter; a leave-and-rejoin the same; the asker line moved the same; stop before dispatch the same; every row of §7.2's table; a capture after midnight returns the dispatch day's counter; a dispatch that waited across midnight lands on the new day; two Agents of one owner in two conversations race for the last room, one admitted; stale-run recovery changes no counter; usage over the bound writes the hold and the next dispatch is `void`; reserved and captured exactly once at `quote(N)` | `images/pipeline.ts`, `images/records.ts`, `images/breaker.ts` |
| 7 | The tool: structure, checks, owed row, results, refusal stage | `tests/image-tool.test.ts`: each row of §2's table; `f1` and `〔ｆ１〕` as one picture; **a refused input then a call with one picture fewer, and then with none, both refused**; the corrected call with the same count draws; the same after an automatic retry of the run; labels and prompt held to the vault; `used` equals what the fake engine got; a replayed refusal carries its stage | `agents/tools/image.ts`, `agents/tools/index.ts`, `agents/runtime/prompt.ts`, `messages/model.ts` |
| 8 | Quoting one tile | `tests/albums-send.test.ts`: `replyToAttachment` stored; not of the quoted message → 400; fingerprint unchanged without it and different with it. `tests/context-album.test.ts`: a tile quote renders one numbered file with its position; a whole-album quote lists all; mixed album positions; two folded owner messages each keep their own 「第 2 张图」. `app/web/tests/viewmodel.test.js`: the composer sends the tile | `messages/routes.ts`, `messages/send.ts`, `messages/model.ts`, `messages/read.ts`, `agents/context.ts`, `app/web/src/pages/Messages.jsx`, `app/web/src/data/actions.js`, `data/model.js`, `data/viewmodel.js`, `api/routes.js` |
| 9 | `find_pictures` | `tests/find-pictures.test.ts` (new): five uploads yesterday in two messages, `which: "first"` is the first tile of the first; `day` on the owner's clock; a page cut inside an album continues with the next tile; nothing §3 refuses is listed; in a group nothing before the newest member's join, no names, `drawn_for` withheld when its message is before the line; the fourth call in a reply is refused | `agents/tools/pictures.ts` (new), `agents/tools/index.ts` |
| 10 | Redraw | `tests/image-redraw.test.ts`: the redraw sends the recorded pictures, labels, order and `changed` whatever the call says; `images` in a redraw call is unusable; a deleted input → 409 `inputs_gone`, no run queued; an input lost after queuing → note `inputs_gone`, zero bytes, the earlier card superseded and not redrawable; fewer `maxInputs` → 409; a pre-121 record redraws without pictures; no record → first call with the owed row applying. `tests/image-bound.test.ts`, `tests/image-ending.test.ts` re-run with two inputs | `agents/runs.ts`, `agents/port-impl.ts`, `agents/tools/image.ts`, `images/pipeline.ts` |
| 11 | Disclosure and notes | `tests/image-disclosure.test.ts` (new): no row → note `first_use`, zero bytes, nothing prepared; acknowledge writes the row and queues the reply; a changed vendor asks again; `attempts_spent` and `first_use` reach the owner as a whisper when a group reply is empty | `agents/tools/image.ts`, `agents/runs.ts`, `agents/run-routes.ts`, `messages/model.ts`, `agents/port-impl.ts` |
| 12 | The card's thumbnails, per viewer; web | `tests/image-readers.test.ts`: the owner sees all sources; a member who joined after the portrait and before the result gets the result with no source and no count, on history, live and reconnect; a deleted source is absent; the thumbnail fetch is 404 for that member. `app/web/tests/viewmodel.test.js`: the strip, the notes `attempts_spent`, `inputs_gone`, `first_use` and its button, the 用量 line | `messages/read.ts`, `app/web/src/data/viewmodel.js`, `app/web/src/pages/Messages.jsx`, `app/web/src/pages/Usage.jsx`, `app/web/src/legal/texts/privacy.zh.md`, README |
| 13 | The scenarios below with a scripted model and a scripted model without vision; then live on test.haiyo.org with two real tool-capable chat models (one with vision, one without), the outgoing request inspected | `tests/image-naming.test.ts` (new); live results into `docs/acceptance/` | — |

**Scenarios** (`tests/image-naming.test.ts`; each asserts the engine's exact inputs with labels and `changed`, the forbidden files, and the charge)

| # | Scenario | Engine must receive | Must not receive | Charge |
|---|---|---|---|---|
| S | PORTRAIT and RACK in one message: 「把第二张圈出来的那件穿到第一张的人身上」 | PORTRAIT (`changed`) and RACK, each with its label | anything else | `quote(2)` once |
| S′ | S with the two pictures named in the other order | the identical request | — | the same |
| S″ | The same two pictures with the roles exchanged: 「把第二张里那件衣服改成第一张那个人外套的颜色」, `changed` on RACK | RACK (`changed`) sent first, then PORTRAIT: a different request from S | anything else | `quote(2)` |
| M | RACK_CLEAN was sent earlier; now PORTRAIT and RACK (circled) in one message, as S | PORTRAIT and RACK, the circle intact | RACK_CLEAN | `quote(2)` |
| S2 | Next turn: 「裙子再长一点」 | the S result as `changed` (and PORTRAIT only if named) | RACK unless named | `quote(n)` once |
| A1 | PORTRAIT and SCREENSHOT in one message: 「把人像改成黑白」 | PORTRAIT | SCREENSHOT | `quote(1)` |
| A2 | The owner quotes tile 7 of ten: 「裁这张」 | tile 7 | the other nine; a call naming tile 6 is refused | `quote(1)` |
| A2b | The owner quotes the whole album: 「裁第七张」 | tile 7 | the other nine | `quote(1)` |
| A3 | Yesterday the Agent edited PORTRAIT; today: 「画一座灯塔」 | no picture | everything | the shipped quote |
| A4 | The owner sends SWATCH: 「把这个花色用到之前那张人像上」 | PORTRAIT (`changed`) and SWATCH | — | `quote(2)` |
| A4b | Versions 1, 2, 3 exist: 「回到第二版，把背景换成白色」 | version 2 | versions 1 and 3 | `quote(1)` |
| A5 | Five uploads yesterday, context shows the last two: 「用我昨天发的第一张」 | yesterday's first, by `find_pictures` | the other four | `quote(1)` |
| A5b | The same, and the model cannot tell which | nothing; the Agent asks | everything | none |
| K | A call names PORTRAIT and another member's picture; the next call names PORTRAIT alone; the next names none | nothing, three times | everything | none |
| C | After S: 「不是这张人像，用更早那张」 | PORTRAIT2 (`changed`) and RACK, a new record for the new message | PORTRAIT | `quote(2)` again; S stays charged |
| G | In a group, another member's picture is named, or quoted and named | nothing; 是别人发的图 | everything | none |
| P | A PDF's number; a number from a search of another group; an animated WebP | nothing | everything | none |
| R | S fails with a timeout; 重新生成 | exactly S's pictures, labels and `changed` | anything else | `quote(2)` on success |
| N | S, A2, A4, A5 with a chat model without vision | the same | the same | the same |
| V | `IMAGES.edit.engine` changed, then S2 | nothing until the owner acknowledged the new vendor; then only what the call names | — | — |
| U | An unrelated question with a photo attached (「这道题怎么做」) | **no dispatch at all** | the photo | none |

In the scripted runs the model's call is fixed and the test proves the site's half. Task 13's live runs prove the model's half:
a scenario fails if a forbidden picture's bytes left, or if the pick was wrong (§15 item 2).

## What changed and why

- **Revision 1** handed the engine pictures by rule (the owner's message's, the quoted message's, the Agent's latest). The first attack showed that this sends a private picture for an unrelated drawing and edits the wrong one. Withdrawn.
- **Revision 2** removed every rule: only named pictures travel. It made the first named picture the one being changed and priced from samples.
- **Revisions 3 and 4** were appended: no primary picture for the owner and the Agent; the adapter orders per engine; labels rewritten inside the prompt; a marked copy sent with its unmarked original.
- **The second attack** refused the page: the appended revisions contradicted the body, the marked-original rule sent an unnamed picture, label rewriting could change the requested artwork, and the money bound was a sample.
- **This page** is one document under the controller's rulings: nothing unnamed is sent; a structured call with the chat model's own labels and no editing of the prompt; each failure the second attack named is made impossible by a rule rather than checked afterwards; the price is derived from documented maxima; thumbnails are per viewer.
- **Decisions this page made that were not ruled on**, for the controller to confirm or reverse: the one-time acknowledgement per vendor before the first send (§10), which replaces Revision 2's "no consent dialog"; a fixed per-owner daily limit on unpaid attempts instead of one sized by the owner's balance (§7.2); always sending inputs as JPEG flattened on white (§6); the output's shape following the `changed` picture (§8.1); the thresholds of §12.
