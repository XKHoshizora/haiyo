# The picture engine sees the pictures — Revision 2 (2026-12-09)

Status: design, no code. Builds on `2026-12-07-image-generation-in-chat.md` (the ledger, one picture per owner message, capture) and
`2026-12-08-picture-retry.md` (重新生成); facts from `docs/research/2026-12-09-image-editing-apis.md`. Code read at `b9da4f26`
(service code as of `ff7238d9`). Paths below are relative to `app/service/src` unless they start with `app/` or `docs/`.

**What changed from revision 1.** The independent attack (`.superpowers/sdd/2026-11-22-polish/picdesign-attack-codex.md`) was checked
against the code and its verdict accepted: revision 1 handed the engine pictures by rule (the owner's message's, the quoted message's,
the Agent's latest and its originals). That rule sends a private picture for an unrelated drawing, edits the wrong picture and repeats
the mistake on a retry. Revision 2 removes every rule. The closing list answers each attack item.

**The fault being fixed.** `generate_image` has one parameter, `prompt` (`agents/tools/image.ts:45-54`), and the engine posts
`{model, prompt, size, quality, n}` to `/images/generations` (`images/engine.ts:158-163`). The drawing endpoint never receives a
picture, so "put the dress circled in picture 2 on the person in picture 1" becomes a new drawing of another person.

**The model in one paragraph.** The picture engine receives exactly the pictures the chat model names in its tool call, in the order
it names them, and nothing else. The first named picture is the one being changed; the others are references. The site checks every
named picture before anything leaves, and refuses the whole call when one fails. A call that names none is today's drawing from words.

## 1. Which pictures are handed over: by naming only

`generate_image` gains `images: string[]`: file numbers of this run (`〔f2〕`, `f2`), **one per picture**. An album's pictures are
named one by one. The Agent's own earlier pictures are named the same way; "the last version" has no special standing. An empty or
absent list sends no picture.

**No rule adds a picture.** Not the triggering message's pictures, not a quoted message's, not the latest version, not the pictures a
version was made from. The attack's five cases (§8, A1–A5) all come from such rules.

### 1.1 The check every named picture passes (`images/export.ts`, new)

One statement per picture decides it, for a first drawing and for a redraw alike. `T` is the owner's message the run draws for
(`ownerCallOf`, `agents/runs.ts:1067`); `line` is the group's asker line (`askerLine`, `agents/context.ts:401`), 0 in the Agent's own
conversation.

```sql
select a.id, a.blob_key, a.size, a.mime, a.original_key, a.original_mime, m.seq
  from attachments a
  join messages m     on m.id = a.message_id and m.conversation_id = a.conversation_id
  join memberships va on va.conversation_id = m.conversation_id and va.principal_id = $agent
                     and va.left_seq is null and va.joined_seq < m.seq          -- the Agent may see it now
  join memberships vo on vo.conversation_id = m.conversation_id and vo.principal_id = $owner
                     and vo.left_seq is null and vo.joined_seq < m.seq          -- the asker (the owner) may see it now
 where a.id = $attachment
   and a.conversation_id = $conversation                                        -- THIS conversation, always
   and m.seq > $line and m.seq <= $T
   and a.inline and a.mime in ('image/jpeg', 'image/png', 'image/webp')         -- a still picture
   and (  (a.uploader_id = $owner and m.sender_id = $owner)                     -- the owner's own upload, sent by the owner
       or (a.uploader_id = $agent and m.sender_id = $agent and exists (         -- this Agent's own captured picture
             select 1 from image_generations g
              where g.attachment_id = a.id and g.agent_id = $agent
                and g.conversation_id = a.conversation_id and g.state = 'captured')))
```

- **The private chat's wider reach does not apply.** `read_file` passes `within = null` in the Agent's own conversation
  (`agents/tools/file.ts:99`), and search there lists every group the Agent is in (`agents/tools/search.ts:286-293`), so a valid run
  number can name a file of another group. Export never uses that path: `$conversation` is never null, and it does not call
  `findDownloadable`, which returns neither the uploader nor the captured record (`attachments/store.ts:83-106`).
- **`m.seq <= T`** makes a first drawing and its redraw see the same set. Nothing posted after the request can enter it.
- **GIF is refused** (the fourth inline type): sending its first frame would not be what the owner sees.
- **Asked twice:** when the call arrives, and again in the transaction that reserves (§3), after the bytes were prepared. A picture
  that stopped passing in between ends the call with nothing reserved or sent.
- **Before the statement:** `images` must be an array of strings (`fitsSchema` checks only that it is an array,
  `agents/runtime/loop.ts:138-154`), at most `limits.maxInputs` of them, with no number twice. Each must resolve through
  `refs.fileOf` (`agents/tools/refs.ts:124`). Then every picture is read and decoded (§2). Any failure refuses the whole call.

**A refused call sends nothing, reserves nothing, charges nothing and writes no record**, so the same message can be tried again in
the same reply. The model is told which number failed and why, as material for its own words:

| `why` | When | Why this wording is safe |
|---|---|---|
| 没有这个编号 | not a number this run gave, or not a string | says nothing about any file |
| 这不是图片 | the number is a PDF, a text file or a GIF | the run already showed the model that label |
| 不在这个对话里 | the number came from a search of another conversation | the search result already said where it is |
| 是别人发的图 | visible to both, in this conversation, sent by someone else | the context already showed who sent it |
| 这张图现在用不了 | every other failure: no longer visible, before the join line, deleted, blob missing, undecodable | one answer for all, so a hidden file or its sender is never revealed |
| 一次最多 {n} 张 | more than `limits.maxInputs` | names the route's limit; the Agent asks which to use |

Nothing is substituted. A refused target is never replaced by the latest picture, and the call never falls back to drawing from words.

### 1.2 How a chat model names pictures it cannot see

The context already carries most of it, with or without vision:

- Every file of a shown message is labelled in the sender's order with its number, an album's each one:
  `[图片 〔f2〕：name]` (`agents/context.ts:855`, `agents/runtime/context.ts:120`). A model without vision gets the same labels with
  「（未展示：当前模型看不了图片）」.
- The Agent's own earlier picture is a label with its number and the owner's words it was drawn for:
  `[图片 〔f3〕：按主人的话「…」画的]` (`agents/context.ts:849, 898`).

So "图 1 和图 2", "我刚发的这张" and "上一版" are read from labels and message order. The attack found four gaps; each gets a fix:

| Gap (verified) | Fix |
|---|---|
| A quoted album is shown as `[10 个附件：a.jpg 等]`, with no numbers (`agents/context.ts:597, 845`). A quoted message with a caption shows the caption only (`:801`). | In a reply offered `generate_image`, a quote lists each file of the quoted message in the sender's order, numbered: `> [图片 〔f4〕：a.jpg] [图片 〔f5〕：b.jpg] [文件 〔f6〕：c.pdf]`, after the caption if there is one. Numbers only for the message's own files (`ownFilesSql`), as today. Other replies keep today's label. |
| Numbers exist only for messages the context plan can show, after the topic, summary or asker line (`agents/context.ts:1101-1114`). `search_messages` needs a text term of two characters (`agents/tools/search.ts:229`). "The first one I sent yesterday" has no number. | New read-only tool `list_pictures` (below). |
| Two pictures with the same name (`图片.webp` for every Agent picture, `IMG_0001.jpg` twice) differ only by position. | `list_pictures` gives each one's day and its position in its message. |
| A model without vision cannot tell "the one with the red scarf" among unlabelled portraits. | Nothing can. The description tells the model to ask the owner to quote the picture or say which one by order. It must not guess. |

**`list_pictures`** (`agents/tools/pictures.ts`, new; offered only with `generate_image`): input `{ day?: "YYYY-MM-DD", from?: "owner" | "me", before?: number }`.
It returns the pictures of **this conversation that pass §1.1**, newest message first, a bounded page (`TOOLS.resultMaxWeight`):
`{ file: "〔f9〕", from: "owner" | "me", day: "2026-12-08", at: "第 1 张，共 3 张", name, drawn_for?: "…", made_from?: ["〔f2〕", "〔f5〕"] }`.

- `day` is a day on the asker's clock (`zoneOf(scope)`, as search reads dates). `at` is the picture's place among **all** files of its
  message in the sender's order, so a mixed album counts as the owner sees its tiles.
- Order within the page is message seq, then position. "Yesterday's first" is the last row of `day = yesterday, from = "owner"`.
- `made_from` are the recorded inputs of the Agent's own picture (§7 rows), so "the photo the last version was made from" can be
  named. Only inputs that still pass §1.1 are listed.
- It lists exactly what could be named and nothing else, so it reveals no file the check would hide.

When the model still cannot tell which picture is meant, it draws nothing and asks. That turn costs no picture.

## 2. Roles, the engine interface and the bytes

**Roles.** `images[0]` is **the picture being changed**; `images[1…]` are **references**. Both vendors read an image list this way
(first = the image edited, later = material), and gate M-R (§3) proves it on each route by swapping two inputs. The site writes one
fixed role line per picture; no file name or owner word is in it:

- 「图 1：要改的这张。」 · 「图 2：参考。」 · 「图 3：参考。」 …
- A call with one picture has a target only. A composition ("把这两张合成一张") names the canvas first.

The prompt refers to pictures as 图 1, 图 2 **in the order of `images`**, not in the owner's order. Example the description carries:
the owner sends a swatch and says "把这个花色用到之前那张人像上" → `images: [〔人像〕, 〔色卡〕]`, prompt 「把图 2 的布料花色换到图 1
人物的上衣，其余不变」.

```ts
interface ImageInput { bytes: Buffer; mime: "image/jpeg" | "image/png"; role: "target" | "reference" }
interface ImageEngine {
  readonly model: string;
  readonly limits: { maxInputs: number; inputLongSide: number; inputMaxBytes: number; requestMaxBytes: number };
  draw(req: { prompt: string; inputs: readonly ImageInput[] }, o: { signal; timeoutMs; safetyId; onProgress? }): Promise<ImageOutcome>;
}
```

`draw` replaces `generate`; `inputs: []` is today's request, byte for byte. The four outcome kinds and "one request, never retried,
never sent to another vendor" stay. `refused` gains `stage?: "input" | "output"` only when the vendor states it. `usage` gains
`inputImageTokens` when given.

### 2.1 The routes (decided by the controller from the measurements)

| Use | Route | State |
|---|---|---|
| Drawing from words (`images` empty) | `IMAGES.model`, as today (`/images/generations`) | unchanged |
| Drawing with pictures — **main** | `gemini-nano-banana-3` through the Gemini API, a **paid** key | built first |
| Drawing with pictures — **spare** | OpenAI direct `POST /images/edits`, `gpt-image-2.6-sunburst` | built second; the operator's switch |
| The CanalAPI relay's edit route | **out**: it takes one input picture and ignores `size` (§3) | until fixed; feedback sent 2026-12-09 |

New config `IMAGES.edit` (absent: no picture is ever handed, the tool has no `images` parameter):
`{ engine: "gemini" | "openai", vendor, baseUrl, apiKeyEnv, model, inputLongSide, maxInputs, pointsMicro, inputPointsMicro,
costBoundMicroUsd, inputCostBoundMicroUsd, priceVersion }`. Main and spare are one config value changed by the operator with a
restart. A failed, refused or timed-out request is **never** re-sent to the other engine. Changing the engine changes the recipient,
so the privacy text is updated first (§4).

| | `geminiImages` (new, `images/gemini.ts`) | `openaiImages` with inputs (`images/engine.ts`) |
|---|---|---|
| Request | `POST {baseUrl}/models/{model}:generateContent`, one user turn: per picture a text part (its role line) then an `inlineData` part; then the prompt; `responseModalities: ["TEXT","IMAGE"]` | `POST {baseUrl}/images/edits`, multipart, `image[]` once per picture in order, `prompt` = role lines then the prompt, `size`, `quality`, `n=1`. Never `input_fidelity` |
| State | none; every request carries all its pictures | none |
| The one picture | the **last** `inlineData` part that is not marked a thought; a block reason or safety finish reason → `refused`; text only → `failed: no_image` | `data[0].b64_json` |
| Usage | `usageMetadata`, image tokens in and out | `usage`, `input_tokens_details.image_tokens` |
| Progress | none | none |

Each adapter is fixed by a contract test built from a recorded real answer of that exact route (§3 M-C): accepted input types, per-file
and whole-request bytes, how the final still is found. Nothing is promised about vendor watermarks (SynthID or other) surviving the
site's re-encode.

### 2.2 The bytes that leave

Revision 1 was wrong here. An upload's metadata is already removed **at upload** for the four inline types
(`attachments/routes.ts:331`, `withoutMetadata`), but a file whose structure cannot be read is kept as sent. An Agent picture's
stored original is the vendor's file and can show the owner's face. So **every** input, upload or Agent picture, goes through the
same step (`reencodeImage`, `attachments/reencode.ts`): decoded, upright, no metadata, long side at most `limits.inputLongSide`,
JPEG (PNG when it has alpha).

- An Agent picture is read from its stored original when it has one (`attachments.original_key`), else from the shown WebP, so a
  version loses as little as possible between turns. The download of the original is untouched.
- A picture that does not decode, has more than 40 MP, or exceeds `inputMaxBytes` after the step refuses the call (这张图现在用不了).
  The sum of the prepared bytes, base64 included, must fit `requestMaxBytes`.
- Pictures are prepared **one after another**, before anything is reserved, so memory holds one decode at a time and the count that is
  priced is the count that is sent.

### 2.3 Time

No new constant. Preparation runs inside the tool's existing clock (`drawPicture`'s `deadlineIn`, `images/pipeline.ts:211`). The
request's limit `min(IMAGES.timeoutMs, timeLeft())` is computed **after** preparation, immediately before dispatch; below `minTimeMs`
the record ends `void` and nothing is sent. `IMAGES.timeoutMs` stays 100 s (single samples: 11.6 s and 19.6 s) until M4 says
otherwise. Revision 1's 180 s and its worker-timer change are withdrawn. The store, stop and recovery paths are not changed; §8 task 9
re-runs their tests with inputs.

## 3. Money

`quote(N) = pointsMicro + N × inputPointsMicro` for the owner, N = the pictures sent.
`bound(N) = costBoundMicroUsd + N × inputCostBoundMicroUsd` for the site: the most one dispatch can cost at list price.
**Every one of the four numbers ships unset and is set only from measurements.** Until all four are set, `images` does not exist
and drawing is from words at today's price.

### 3.1 Measurements already made — each a SINGLE sample, not a bound

| Route | Request | Input image tokens | Output | Time |
|---|---|---|---|---|
| Gemini direct, `gemini-nano-banana-3` | 2 input pictures | 2 240 | 1 120 | ~11.6 s |
| OpenAI direct, `/images/edits`, `gpt-image-2.6-sunburst`, 1024x1536 medium, `image[]` ×2 | 2 input pictures | 1 980 | 1 132 | 19.6 s |
| CanalAPI relay, `/images/edits` | `image[]` ×2 | — | — | HTTP 400 |
| CanalAPI relay, `/images/edits` | `image` ×2 | one picture's tokens only | — | HTTP 200; `size` ignored |

The relay's 200 with one picture's tokens is why it is out: a plausible picture came back although one input was dropped. Revision
1's price table (37.0 and 57.1 points) was arithmetic on one probe and is withdrawn. So is its "1 120 tokens in": the sample was
2 240 for two pictures, and nothing yet says the figure is per picture, or holds at other sizes.

### 3.2 The measurement plan (before any number is set; synthetic pictures; test.haiyo.org; both engines)

| # | What varies | Fixed | Recorded per run |
|---|---|---|---|
| M1 count | 1, 2, 4, 8 inputs, and the route's own maximum | 1024 px square JPEG | input image tokens, text tokens, thinking tokens, output tokens, time |
| M2 size | long side 512, 1024, 2048; square, 3:2, 1:3 | 2 inputs | the same |
| M3 format | JPEG, PNG with alpha, WebP source; an upload rotated by EXIF | 2 inputs, 1024 | the same, and that the result is upright |
| M4 time | each cell of M1 ten times | | p50, p95, max; share of timeouts at 100 s |
| M5 bill | 20 mixed requests on a fresh key; 5 refused, 5 cancelled mid-request, 5 answered with an error | | the vendor's invoice against the summed `usage`: is a refusal, an error or a cancelled request billed |
| M6 limits | the maximum count at the maximum size, then one over; four at once | | request bytes, the vendor's answer, the service's peak memory |
| M-R roles | two distinguishable synthetic pictures (a red square with "A", a blue circle with "B"), prompt "put 图 2's shape inside 图 1"; then the same with the two swapped | | the result follows the swap, on each route |
| M-C contract | one real answer of each route saved as the adapter's fixture | | where the final still is; every part type seen |
| M7 refusals | adults, a child, swimwear, a try-on — synthetic or the controller's own photos | | stage and category when given; how often |
| M8 fidelity | five turns on one synthetic person, with and without the first photo named again | | the change asked for, the identity kept, untouched areas |

**How the numbers follow.** Each cell runs at least five times. `inputLongSide` is the smallest size of M2 whose M8 result is
acceptable. `maxInputs` is the largest count of M1 that M6 passed on that route, never above the vendor's own limit.
`inputCostBoundMicroUsd` is the list price of the **largest** input-token figure seen at `inputLongSide` over M1–M3, and it is a
bound because every input is normalised to that long side before it leaves (§2.2), so no request can carry a larger picture than the
largest one measured. `costBoundMicroUsd` covers the output picture plus the text and thinking tokens of a `PROMPT_MAX`-character
prompt. The owner's prices are the same figures at the site's rule (1 point = $0.001 list), rounded up. If M1 is not linear in N,
the per-input price is the steepest step. If a route cannot be bounded this way it stays off.

**After launch the bound is enforced, not trusted.** On a `made` answer whose `usage` at list price exceeds `bound(N)`: the day's
fuse takes the difference in the same transaction as `markStored`, and one WARN `image_cost_over_bound` is logged (counts only). The
owner still pays `quote(N)`.

### 3.3 The shipped rule holds

The quote is fixed when the record is reserved, reserved whole, and capture charges exactly `reserved_micro` in the post's
transaction (`images/records.ts` `capture`; the database holds `captured ⇔ charged`). The fuse takes `bound(N)` at dispatch on the
day the request leaves, and an `unknown` outcome keeps it in full. The record keeps `input_count` and the vendor's input tokens.
用量 says 「每张约 {x} 点，每带一张图加约 {y} 点」, and the no-points sentence and note use `quote(N)`.

### 3.4 Attempts that cost the site and charge nobody

Verified: `refused`, `failed`, `unknown` and `discarded` release the reservation (`images/records.ts:254-262, 332-341`). The owner's
pots are untouched, so the same owner can dispatch again at once; only the site's fuse (`image_days`) counts it, and that is one
number for everyone. One owner pressing 重新生成 on timeouts can spend the whole site's day.

**The bound, derived from what exists.** The site risks on one owner, in one site day, no more than that owner could have paid that
day.

- `unpaid(owner, day)` = the sum of `reserved_micro` over that owner's `image_generations` rows with `dispatched_at` on that site day
  and state `refused`, `failed`, `unknown` or `discarded`. The rows and columns exist today.
- `reserve` (`images/records.ts:196`) admits a picture only if `quote(N) + unpaid(owner, today)` fits the owner's pots whole, by the
  same pool rule it already applies (`tool(pots, parts, …)`): `unpaid` is added as one more promised part of class `AB`, for admission
  only. It is never charged and never written to the ledger.
- So on any site day: **unpaid attempts of one owner ≤ that day's free allowance left + their balance**, in points. In money that is
  at most the same figure at list price, because config refuses to start unless `bound(N) ≤ quote(N)` in dollars for every
  N ≤ `maxInputs`. An owner with nothing can cause nothing; an owner with a balance can cause at most what they hold, per day.
- It resets with the site day, as the allowance and the fuse do. One in flight per Agent and conversation (`busy_run`,
  `agents/runs.ts:3224`) and `agentRunsPerMinute` (`:3252`) still apply; they bound the rate, not the money.
- M5 may **remove** a state from the sum once the invoice shows the vendor does not bill it (an error answer, a refusal). No state is
  removed on a document's word.
- Refused for this reason, the owner alone is told (note status `attempts_spent`): 「今天有几次图已经发给画图服务但没画成，这些没有扣你的点数，
  但占用了你今天还能画的额度；{时间} 恢复。」 In a group the Agent hears only 「这次画不了图，原因只有主人自己看得到。」, as for `no_points`.

### 3.5 Redraw: exactly the recorded inputs, or it does not run

Revision 1 said both "the same inputs" and "price the ones that pass". Only the first stands.

- Each attempt records its ordered inputs (§7). A redraw run's call must name **the same pictures in the same order** as the latest
  attempt of `T` recorded. The comparison is by attachment id.
- The site does not substitute the recorded list under a new prompt: the redraw's model wrote its prompt for the order it named. If
  the lists differ, nothing is reserved and the model is told 「重新生成要用和上次一样的图，按这个顺序：〔f2〕〔f5〕」 (numbers minted for
  this run). It may call again; a refused call wrote no record.
- Every recorded input must pass §1.1 again. If one fails, or its row's attachment is gone (the row keeps its position with a null
  id), the redraw draws nothing, sends nothing and charges nothing. The reply's note is `inputs_gone`, which is not in `REDRAW_NOTES`
  (`agents/runs.ts:3168`), so the card stops offering 重新生成. The Agent says in its own words that a picture it needs is gone and
  that the owner can ask again with the pictures to use.
- A changed set is a new request: the owner says it in a new message (§5).
- Three kinds of earlier attempt: (a) a record from before migration 121 has `input_count` null and counts as zero inputs — its
  redraw must name none; (b) no record at all (the first call was refused before reserving; the route admits `latest === null`,
  `agents/runs.ts:3245`) — the redraw is a first attempt and names what it chooses under §1; (c) a record with rows — the equality
  rule above.
- The price is `quote(N)` of the same N at today's price version.

## 4. Privacy and consent

- **Whose pictures may be named.** The owner's own uploads and this Agent's own pictures, in this conversation (§1.1). Pictures other
  people posted in a group, another Agent's included, are refused in this build. That is the one owner question (§9).
- Revision 1's advice "send it yourself and it works" is withdrawn. Re-uploading changes the uploader; it does not give the first
  sender's permission or the depicted person's consent. The Agent is told only that it cannot use a picture someone else sent.
- **用量 line** (vendor from `IMAGES.edit.vendor`, shown before first use, updated before any engine change):
  「让 Agent 用图片画图或改图时，Agent 点名要用的那几张图和你的描述会发给 {vendor}；没点名的图不会发。画图失败或超时，图也可能已经发出。」
  Today's line says only that the description is sent (`app/web/src/pages/Usage.jsx:196-197`).
- **Privacy text** (`app/web/src/legal/texts/privacy.zh.md`, "我们把信息交给谁"): add the image vendor as a recipient of the named
  pictures and the description; that the copy sent is made smaller and carries no capture details; that a request that failed or
  timed out may still have been received; that the vendor handles and may keep it under its own terms and we cannot delete it
  there; that the site keeps which pictures a drawing used (§7) until the conversation's data is deleted. When
  `IMAGES.model.safetyIdentifier` is on, that a pseudonymous id of the owner is sent too.
- **Operator's checklist before the switch is on:** a paid Gemini key (the free tier may use input for training); the actual
  retention read from the paid project's terms and the abuse-monitoring page (the attack cites 55 days for Google and 30 days for
  OpenAI; neither was verified here) and written into the text; the same for any intermediary.
- **No consent dialog.** Pictures already go to chat-model vendors under the same text when the model can see. The new recipient is
  disclosed as above, and nothing leaves unless a request of the owner led the Agent to name that picture.
- **Guard.** The prompt is still held to the vault (`vaultHit`). The role lines are fixed words. Nothing reads pixels: a face, an
  address or a vault note visible in a screenshot cannot be detected. The protection is that only named pictures leave.
- **Residual risk, stated plainly:** the chat model can name the wrong picture of the owner's. The check limits that to the owner's
  own pictures of this conversation; the result and the card say which were used (§5, §6) so the owner can see and correct it.

## 5. What the Agent is told

- **Tool description:** 「画图或改图：主人让你画图、改图、把几张图合成一张时用。画图服务是另一个模型，它只拿到你在 images 里点名的图，别的图它看不到，
  也不会自动带上；不需要图就不写 images。images 里写文件编号，一张图一个编号，相册里的图一张一张写；你以前画的图也一样要点名。第一张是要改的那张，
  后面的是参考。prompt 里用“图 1、图 2”指图，顺序就是 images 的顺序；只写主人要什么（改哪里、保留什么），不要描述图里的人和东西长什么样。
  只能用主人自己在这个对话里发的图和你自己画的图。只点主人这次说到的图；拿不准是哪一张，就先别画，问主人，或请主人引用那张图。
  找更早的图用 list_pictures。一条消息只画一张；图显示在你这条回复文字的上方，新画的图你自己看不到。」
  Parameters: `prompt`, `images?: string[]` (items: string). `DRAW_RULES` (`agents/runtime/prompt.ts:141`) gets the same facts in
  one added line; its "描述会发给外部的画图服务" becomes "描述和你点名的图会发给外部的画图服务".
- **Result, stored:** `{"status":"图已画好并存下，会显示在你这条回复文字的上方","picture":"〔f7〕","used":[{"图":1,"file":"〔f3〕","as":"要改的这张"},{"图":2,"file":"〔f9〕","as":"参考"}],"note":"画图服务拿到了 used 里的图和你的描述。新画的图你看不到，不要说成你看过、核对过。"}`.
  `status` comes first so a cut of the result keeps it (`cutResult`, `agents/runtime/loop.ts:161`). The tool says "stored", which is
  what it knows; posting and the charge follow with the reply.
- **Refused before sending:** `{"error":"没有发出去，也没有扣点。","refused":[{"file":"〔f5〕","why":"是别人发的图"}]}`.
- **Vendor refusal:** with a stage only when the vendor gave one — 「画图服务没有接受这次请求（{类别}）」; never which picture caused
  it, which no vendor says. Without a category, the neutral sentence. A timeout says it is not known whether the pictures were
  received.
- **Correction after a wrong guess.** Nothing canned and no button. The owner says it in ordinary words ("不是这张，用前面那张"), the
  Agent calls the tool again for that new message with other pictures named, and it is a new picture at its price. Naming costs
  nothing; only a posted picture is charged. 重新生成 stays the **failed** card's button only (`REDRAWABLE`, `images/records.ts:49`):
  a made picture is never retried through it.

## 6. What the person sees

They send pictures and say what they want; they may quote a picture to point at it. The waiting box, the failed card and 重新生成 are
today's. One addition: a picture made with pictures says 「用了 {n} 张图」 on its via line; tapping it shows the used pictures in
order (thumbnails the reader may already see, the first marked 改的这张). It is read from the record's rows, shown only to readers
who may see those messages, and is how the owner notices a wrong pick without asking.

## 7. Build notes

**Migration 121**: `image_generation_inputs (generation_id → image_generations on delete cascade, position smallint, attachment_id →
attachments on delete set null, role text check in ('target','reference'), primary key (generation_id, position))`, written in the
reserve transaction; `image_generations.input_count smallint null` (null = before 121), `.input_tokens int null`,
`.cost_bound_micro_usd bigint null`. **Down** drops them: redraw of a recorded edit and the "used" strip stop working, so before Down
the operator removes `IMAGES.edit` and waits until no record is open (`openCount`). **Rollback of code:** `IMAGES` is parsed strictly
(`config.ts:476`), so `IMAGES.edit` is removed before older code starts.

**Breaker.** The edit route gets its own breaker instance (`createBreaker`, same config), so refusals of photo edits cannot turn off
drawing from words. Its two triggers (`share`, `refusals`: `config.ts:504-509`) are retuned from M7 before the switch is on.

**Left out:** masks and tapping an area (a circle the owner drew is pixels of that picture and goes as it is); GIF and video; other
people's pictures; several outputs; size or aspect choice per call; moving drawing-from-words to Gemini; showing the Agent's own
pictures to a vision chat model; visitors and members; an automatic second engine.

**The risks most likely to bite**
1. The chat model names the owner's wrong picture, or names none and draws from words. Tests A1–A5 on real tool-capable models, not
   only scripted ones, decide whether the description is good enough.
2. Refusals of ordinary photos of people open the edit breaker (M7).
3. `attempts_spent` stops an owner on a bad vendor day although nothing was their fault. Watch its count against the breaker's.
4. The Gemini answer's shape differs from the probe (an intermediate image, a thought part); M-C fixes the adapter to the real answer.
5. OpenAI's input tokens grow with size faster than M2 covers; the normalised long side is what keeps the bound true.

## 8. Tasks, in order (tests first; synthetic pictures only)

Fixtures used throughout (`app/service/tests/fixtures/pictures.ts`, new): generated by `sharp` — PORTRAIT (grey figure, text "P"),
RACK (three coloured rectangles, one circled), SWATCH (a striped tile), SCREENSHOT (white, text "PRIVATE"), ten plain tiles
numbered 1–10, a PDF, a GIF. The fake engine records the bytes, order and role of everything it is handed.
**A forbidden case passes only when the fake engine received zero bytes and no record was written.**

| # | Task | Tests written first | Files |
|---|---|---|---|
| 0 | Run M1–M8, M-R, M-C by hand; write the results and the derived numbers into `docs/research/2026-12-09-image-editing-apis.md`; save the M-C answers as fixtures | — | `app/service/tests/fixtures/gemini-edit.json`, `openai-edit.json` |
| 1 | Migration 121 | `tests/migration-121-image-inputs.test.ts`: up, down, cascade, set null keeps the position | `app/service/migrations/121_image_inputs.sql` |
| 2 | Config `IMAGES.edit`; refuses to start when `bound(N) > quote(N)` for an N ≤ `maxInputs`, or when only some of the four numbers are set | `tests/image-config.test.ts` | `config.ts`, `images/settings.ts` (`quoteOf(images, n)`, `boundOf`) |
| 3 | The export check | `tests/image-export.test.ts`: each line of §1.1 alone — another conversation reached from the own chat; a group file from before the owner's join; a member who left and rejoined; another member's picture; another Agent's picture; the Agent's `stored`-not-captured picture; a PDF; a GIF; a deleted attachment; seq after `T` | `images/export.ts` (new) |
| 4 | Engine interface and adapters | `tests/image-engine.test.ts` (zero inputs = today's body, byte for byte; multipart order; role lines), `tests/image-gemini.test.ts` (from the M-C fixture: request shape, last non-thought image, text-only, safety block, slow, malformed) | `images/engine.ts`, `images/gemini.ts` (new), `app.ts` (wiring) |
| 5 | Prepare inputs, reserve with rows, second check in the reserve transaction, `quote(N)`, `bound(N)`, fuse true-up, the deadline after preparation | `tests/image-pipeline.test.ts`, `tests/image-ledger.test.ts`: reserved and captured exactly once at `quote(N)`; an input revoked during preparation → nothing reserved; undecodable → nothing reserved; usage over the bound moves the fuse | `images/pipeline.ts`, `images/records.ts` |
| 6 | The per-owner bound of §3.4 | `tests/image-unpaid.test.ts`: unknown attempts up to the pots, the next refused with `attempts_spent`; the next site day admits; a captured picture does not count; two concurrent last-room requests | `images/records.ts`, `agents/tools/image.ts`, `messages/model.ts` (note status) |
| 7 | The tool: `images`, validation, refusals, result | `tests/image-tool.test.ts`: non-string element, stale number, duplicate, over the limit, a PDF number, two identically named photos told apart by number; every refusal leaves no record | `agents/tools/image.ts`, `agents/tools/index.ts`, `agents/runtime/prompt.ts` |
| 8 | Naming without vision: quoted files numbered; `list_pictures` | `tests/context-album.test.ts` (quoted album, quoted captioned album, mixed album), `tests/list-pictures.test.ts` (day on the asker's clock, position, `made_from`, lists nothing §1.1 refuses) | `agents/context.ts`, `agents/tools/pictures.ts` (new), `agents/tools/index.ts` |
| 9 | Redraw of §3.5; the shipped stop/store/recovery tests re-run with two inputs | `tests/image-redraw.test.ts`: same list runs; different list refused then corrected in the same reply; an input deleted → `inputs_gone`, nothing sent, card not redrawable; the three kinds of earlier attempt. `tests/image-bound.test.ts`, `tests/image-ending.test.ts` with inputs | `agents/tools/image.ts`, `agents/runs.ts` (`REDRAW_NOTES` unchanged; note status), `images/pipeline.ts` |
| 10 | The acceptance tests below, scripted model and without-vision model | `tests/image-naming.test.ts` (new) | — |
| 11 | Web: the "用了 n 张图" strip, the 用量 line, the note `attempts_spent` and `inputs_gone`; privacy text; README | `app/web/tests/viewmodel.test.js` | `messages/read.ts`, `app/web/src/data/viewmodel.js`, `app/web/src/pages/Usage.jsx`, `app/web/src/legal/texts/privacy.zh.md`, `models/routes.ts`, README |
| 12 | Live on test.haiyo.org with real tool-capable chat models (one with vision, one without): S, A1–A5, outgoing payload inspected on the test route | results into `docs/acceptance/` | — |

**Acceptance tests** (`tests/image-naming.test.ts`; each asserts the engine's exact inputs in order, the forbidden files, and the charge)

| # | Scenario | Engine must receive | Must not receive | Charge |
|---|---|---|---|---|
| S | **The screenshot.** The owner sends PORTRAIT and RACK in one message: "把图 2 圈出来的那件穿到图 1 的人身上" | `[PORTRAIT target, RACK reference]`, re-encoded, no metadata, role lines 图 1 / 图 2 | anything else | `quote(2)` once |
| S2 | Next turn: "裙子再长一点" | `[the S result target]` (and PORTRAIT only if the model names it) | RACK unless named | `quote(n)` once |
| A1 | PORTRAIT and SCREENSHOT in one message: "把人像改成黑白" | `[PORTRAIT]` | SCREENSHOT | `quote(1)` |
| A2 | The owner quotes a ten-tile album: "裁第七张" | `[tile 7]` | the other nine | `quote(1)` |
| A3 | Yesterday the Agent edited PORTRAIT; today: "画一座灯塔" | `[]` | PORTRAIT, its result, everything | `quote(0)` |
| A4 | The owner sends SWATCH: "把这个花色用到之前那张人像上" | `[PORTRAIT target, SWATCH reference]` — PORTRAIT first | — | `quote(2)` |
| A4b | Versions 1, 2, 3 exist: "回到第二版，把背景换成白色" | `[version 2]` | versions 1 and 3 | `quote(1)` |
| A5 | Five uploads yesterday, context shows only the last two: "用我昨天发的第一张" | `[yesterday's first]`, found with `list_pictures` | the other four | `quote(1)` |
| A5b | The same, and the model cannot tell which | nothing; the Agent asks | everything | none |
| C | After S the owner says "不是这张人像，用更早那张" | `[the earlier portrait target, RACK reference]` as a new record for the new message | the first PORTRAIT | `quote(2)` again; S stays charged |
| G | A group: another member's picture is named, or quoted and named | nothing; the tool says 是别人发的图 | everything | none |
| P | A PDF's number; a number from a search of another group (own chat) | nothing | everything | none |
| N | S, A2, A4 and A5 again with a chat model **without vision** shown labels only | the same inputs | the same | the same |
| V | A provider switch (`IMAGES.edit.engine` changed): S2 | only what the call names; no earlier picture rides along | — | — |
| U | An unrelated question with a photo attached ("这道题怎么做") | no tool call; if called without `images`, `[]` | the photo | none or `quote(0)` |

A1–A5 are the attack's five wrong-picture examples; S is the screenshot. In the scripted runs the model's call is fixed and the test
proves the site's half. Task 12 proves the model's half on real models: a scenario fails if a forbidden picture's bytes left.

## 9. The owner's question (one)

**群里有人发了照片，另一个人想让自己的 Agent 拿这张照片去改图。这一期只允许各人用自己发的图，还是在发照片的人事先同意以后也可以用？**
Default in the build, and the recommendation: **只用自己发的图和 Agent 自己画的图**. Permission given in advance by the sender, for that
picture, withdrawable for later use, is the only other form worth building; quoting the picture or naming its sender afterwards is
not permission.

The engine question of revision 1 is answered by the controller (§2.1) and removed.

## Revision 2 — each attack item → accepted / rejected

| # | Attack item | Decision |
|---|---|---|
| 1.1 | F1 sends every picture of the owner's message(s) (portrait + medical screenshot) | **Accepted.** No rule; only named pictures (§1). Test A1 |
| 1.2 | F2 sends a whole quoted album; a quote shows a count and first name | **Accepted.** One number per picture; quoted files numbered (§1.2). Test A2 |
| 1.3 | F3 sends yesterday's portrait for "draw a lighthouse"; `stayOf().topic` is not a subject test | **Accepted.** No history is carried; `new_picture` is gone with the rule it switched off. Test A3 |
| 1.4 | Roles say where a picture came from, not which is edited; swatch first; "version two" also sends the latest | **Accepted.** First named = target, the rest references; a named version is the only version sent (§2). Tests A4, A4b, gate M-R |
| 1.5 | "The first one I sent yesterday" cannot be reached by run numbers or search | **Accepted.** `list_pictures` by day and position; no dispatch when still unclear (§1.2). Tests A5, A5b |
| 1.6 | Correction after a successful wrong guess; "selecting a base costs nothing"; no silent drop over the limit | **Accepted.** Ordinary words, a new picture at its price (§5); over the limit refuses the whole call (§1.1). Test C |
| 2.1 | `read_file`'s `within = null` reach; one export decision for every source, at `T`, both readers, join line, uploader or captured output, re-asked before dispatch, generic unavailable answer | **Accepted** in full (§1.1) |
| 2.2 | A number proves no type; array items unchecked; a non-vision model cannot pick by content; no substitution | **Accepted** (§1.1, §1.2; task 7) |
| 2.2b | "When the owner gives a set and asks the engine to tell its contents apart, pass that authorised set" | **Rejected as a rule, allowed as naming.** The model may name every picture of the set the owner pointed at and let the engine choose; the site adds none. A site-side notion of "the authorised set" would be the automatic bundle again |
| 3.1 | The price table presents estimates as bounds; separate the owner's quote from the site's maximum per dispatch | **Accepted.** Table withdrawn; every number measured; `bound(N)` by normalised inputs; true-up (§3.1–3.2) |
| 3.2 | Failed attempts cost the site without limit per owner; count ambiguous sends in full; test the last-budget race and midnight | **Accepted.** `unpaid(owner, day)` admitted against the owner's own pots (§3.4); task 6 |
| 3.3 | "Same inputs" contradicts "price the ones that pass"; no earlier record; legacy records; a missing-input marker; Down loses lineage | **Accepted** (§3.5, §7) |
| 3.3b | "Persist … user-facing positions and route/price version" | **Accepted in part.** Order, role, `price_version` and the model id are kept. The owner's own ordinals ("图 2") are **rejected**: the prompt speaks in the order of `images`, and nothing reads a stored user ordinal |
| 3.4 | Keep the exactly-once mechanism; carry the timing through preparation; replace the 180 s constant with a derived deadline | **Accepted.** 180 s and the worker-timer change withdrawn; the limit is computed after preparation (§2.3); tests re-run with inputs (task 9) |
| 4.1 | Per-route contract: MIME, per-file and total bytes, dimensions, how the final still is found; Gemini's first `inlineData` may be intermediate; GIF, alpha, orientation, oversize | **Accepted** (§2.1, §2.2, M3, M6, M-C). GIF is refused rather than first-framed |
| 4.1b | Check the OpenAI model's provenance markings; original download vs display WebP | **Rejected for this build.** The stored original and the shown WebP are unchanged by this design; the page only states that no watermark is promised across the site's re-encode of inputs |
| 4.1c | The waiting box takes its shape from the configured OpenAI size | **Rejected (deferred).** A wrong placeholder shape for an edit is cosmetic and separate from which pictures leave; noted for the UI lane |
| 4.2 | E1 needs a failure decision; a 200 does not prove both inputs arrived; swap test; no second encoding or vendor on failure | **Accepted.** The relay failed exactly this way and is out (§2.1, §3.1); M-R is a gate; never re-sent |
| 4.3 | Keep refusal stage and category; neutral words when unknown; refusals out of retry and fallback; separate content refusals from route health | **Accepted** (§5, §7 breaker). Splitting the breaker's two triggers into separate policies is **deferred** to M7's data: an own breaker for the edit route already keeps photo refusals from stopping other drawing |
| 5.1 | Revision 1 misdescribed the bytes (metadata is stripped at upload; an original can show the owner) | **Accepted.** One export copy for both kinds, fail closed (§2.2) |
| 5.2 | Disclose the real recipients before first use, failed sends, kept links, the safety id; update before a provider change | **Accepted** (§4) |
| 5.3 | Retention figures (OpenAI 30 days, Google 55 days); the intermediary's own terms | **Accepted as a checklist item, not as fact.** Not verified here; the operator reads the paid project's terms and writes the real figures (§4) |
| 5.4 | Uploader's choice is not the depicted person's consent; remove "send it yourself" | **Accepted** (§4) |
| 5.4b | "State that the result of a permitted group edit will be visible in the group" | **Rejected as a new sentence.** An Agent's reply in a group is always visible to the group; the product already shows that |
| 5.5 | Facts the Agent can repeat: status first, stored ≠ posted, unknown receipt, system text too, a source indication on the card | **Accepted** (§5, §6) |
| 5.5b | Distinguish prepared / sent-or-unknown / returned / posted in the tool result | **Accepted in part.** The result says stored, refused-before-sending, or not known. "Posted" cannot be told to the model: it happens after its reply ends; the card is the authority |
| 6.1 | Wrong-picture fixtures before implementation; pass only at zero bytes and zero charge; real models beside scripted | **Accepted** (§8: tests first, task 12). Revision 1's E4, which sent an unrelated picture on purpose, is removed |
| 6.2 | Cost and quality experiments must reach the accepted maximum, one over, concurrency, absent usage, memory | **Accepted** (M1, M4, M6, M8) |
| 6.3 | Owner question 1 is the owner's; add advance permission by the sender; quoting is not permission | **Accepted** (§9) |
| 6.4 | Owner question 2 mixes product and engineering; show comparisons, then ask | **Superseded.** The controller decided the engine from the measurements (§2.1); the question is removed. The attack's "withdraw the recommendation to switch" is thereby **rejected**: the relay cannot do the job at all, and both direct routes were measured doing it |

## Revision 3 (2026-12-09) — the owner: pictures have no primary; anything may be named freely

Supersedes every "the first named picture is the one being changed, the rest are references" in this page, the roles paragraph, and the swap test M-R as a gate on order.
- There is no primary picture and no meaning in order. Each named picture travels with a LABEL — its number in the conversation as the chat model sees it (图1, 图2, …) — and the request speaks in those labels («让图1的人物穿上图2红圈那件衣服»). Which is the person, the garment, the background is said by the words, never by position.
- Engines: Gemini `generateContent` takes text and pictures interleaved — one short text part with the label before each picture, then the request. An engine that only takes a list (OpenAI edits) gets the same labels restated in the prompt in list order («第一张是图2，第二张是图1»); that vendor's extra fidelity for its first picture is its own behaviour, not a rule of ours, and nothing in the tool or its description mentions it.
- The tool's description tells the chat model: name the pictures you mean and say in the prompt what each is for, by its label.
- The picture's shape: the engine decides from the request unless the call says «和图N一样的比例» (an optional field naming one of the named pictures); no default tied to any picture.
- Acceptance tests: the screenshot's swap with the two pictures named in EITHER order must come out the same.

## Revision 4 (2026-12-09) — after the research on how products designate pictures (docs/research/2026-12-09-how-products-designate-pictures.md)

Two layers, kept apart. Corrects Revision 3's "order means nothing" (true for the person and the Agent, false at the engine).
- **The person and the Agent: no primary, roles in words** (as ChatGPT, Gemini, 豆包/即梦, Grok, Meta AI). Unchanged from Revision 3.
- **The adapter: order chosen on purpose per engine, mechanically.** Engines hide a primary (OpenAI: mask and circling overlay apply to the first picture; FLUX: base first, shape from picture 1; Midjourney/Grok: shape from the first; Qwen/Wan: shape from the LAST). The adapter puts the picture the request changes where that engine wants it and RENUMBERS the labels to 图1…图N in sending order, rewriting the request's labels to match (never «第一张是图2»). The tool call therefore says which named picture is the one changed when there is one (an optional field; absent for a pure composition) — a fact about the request, not a rank among pictures. Nothing of this is visible to the owner or said by the Agent.
- **The person's own counting and pointing** (the draft only covered the model's naming): the owner's «第二张» counts within HIS message (he cannot see conversation numbers) — the context must give the chat model each message's pictures in the sender's order with per-message positions; quoting ONE picture (one tile of an album too) names it; «这张 / 刚才那张» with nothing named means the latest picture of the conversation (the mainstream default); a circle or scribble the owner drew on a picture is part of the picture he sent — send the marked copy as it is (the pattern in Google's docs: the marked copy plus, where the unmarked original exists in the conversation, the original).
- **Seen after, not asked before:** the result card shows small thumbnails of the pictures that were used; a wrong pick is corrected in words (a new picture at its price). No confirmation step.
- Tapping a picture to edit it and on-picture selection tools in the composer are LEFT OUT of this build (web work of their own); the design must not preclude them.
