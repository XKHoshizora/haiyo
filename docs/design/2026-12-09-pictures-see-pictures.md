# The picture engine sees the pictures (2026-12-09)

Status: design, no code. Builds on `2026-12-07-image-generation-in-chat.md` (the ledger, one picture per owner message, capture) and
`2026-12-08-picture-retry.md` (重新生成); facts from `docs/research/2026-12-09-image-editing-apis.md`. Code read at `77339fa8`.

**The fault.** `generate_image` has one parameter, `prompt` (`agents/tools/image.ts:45-54`); the engine posts `{model, prompt, size, quality, n}`
to `/images/generations` (`images/engine.ts:146-162`). No picture ever leaves the service, so "put the dress circled in picture 2 on the person
in picture 1" is a new drawing from a description: another person. No wording of the prompt can mend it.

**The model in one paragraph.** The picture engine is a collaborator. For each drawing the site hands it a **picture context** — the pictures
the owner just gave, the picture the owner pointed at, its own latest version here and the originals that version was made from — each with a
line saying what it is, plus the Agent's brief. The site builds that context by rule; the chat model can only add to it. The chat model never
has to see a picture.

## 1. Which pictures are handed over

**Decision: (c), the rule is the floor and the chat model's naming only adds.** (a) alone repeats the fault whenever the model forgets to
name a picture. (b) alone cannot reach "the second version" or "that photo from before". The floor holds exactly what the owner pointed at
plus what the vendor already has, so the rule itself discloses nothing the owner did not put forward.

| # | In the context | Chosen by | Role (told to the engine) |
|---|---|---|---|
| F1 | Every picture in the owner message(s) this reply answers (the run's owner-written calls), in the sender's order | rule | 主人这次发来的第 n 张 |
| F2 | The pictures of the message the owner quoted (`replyToSeq`), if they are the owner's or this Agent's | rule | 主人引用的图 |
| F3 | This Agent's latest picture in this conversation, and the owner pictures it was made from (its record's inputs that are not versions) | rule; dropped when the call says `new_picture: true` | 你上一版画的 / 上一版用过的原图 |
| N | Any other picture the run was shown a file number for (`images: ["f2", …]`), if it is the owner's upload or this Agent's picture | the chat model | 主人提到的更早的图 |

- **Order:** F1, F2, F3 (version, then originals), N; duplicates once. F1 comes first so that the owner's "图 1、图 2" are the engine's first
  and second pictures. The site writes the role line before each picture; the Agent's prompt follows.
- **"Edit the last one".** A quoted Agent picture takes F3's place: quoting a version is how the owner says which one. Otherwise the last one
  is this Agent's newest **captured** picture with a message seq below the triggering message `T`, after the latest new topic
  (`stayOf(...).topic`). "Below `T`", never "now", so a first drawing and its redraw resolve the same. A failed attempt has no picture and is
  never a version. An older version reached by words ("回到第二张") is named by the model from its label `[图片 〔f3〕：按主人的话「…」画的]`.
- **Why the originals ride along.** An edit of an edit drifts; the person's own photo beside the latest version anchors the face. Only the
  latest version is carried, never the intermediate ones, so the context grows only when the owner adds a picture.
- **Why an older upload of the owner is not in the floor.** A screenshot sent yesterday for another question must not go to an image vendor
  because today's message says "画一只猫". It goes only when the owner's words point at it and the model names it. Missing that costs one
  wrong picture; the opposite mistake is a disclosure that cannot be undone.
- **A chat model without vision** changes nothing. F1–F3 need no judgement. N and `new_picture` are read from the owner's words and from
  labels that every tool-offered reply already has (`[图片 f2：name]`, `runtime/context.ts:117`), omitted image or not. Tests pin it (§7).
- **Resolution and access.** A name goes through `refs.fileOf`; every picture, floor or named, through `findDownloadable` with the Agent as
  reader and `read_file`'s own `within` (`tools/file.ts:99`), then the §4 eligibility check (uploader is the owner, or this Agent with a
  captured record). No access rule of its own.
- **How many: no number of ours.** The limit is the engine's own `maxInputs` (OpenAI 16, Gemini 14) and, if E1 finds one, the relay's body
  limit. Money bounds the rest: every input is priced (§3) and the whole quote must fit the owner's pots. Over the limit, F3's originals go
  first (oldest first), then N, and the result says which were not handed. If F1 + F2 alone pass it, nothing is reserved and the model is
  told the limit, so the Agent asks which pictures to use. A picture the owner just gave is never dropped silently.

## 2. The engine interface

```ts
interface ImageInput { bytes: Buffer; mime: "image/jpeg" | "image/png" | "image/webp"; role: "given" | "quoted" | "version" | "original" | "named"; label: string }
interface ImageEngine {
  readonly model: string;
  readonly limits: { maxInputs: number; inputLongSide: number; inputMaxBytes: number };
  draw(req: { prompt: string; inputs: readonly ImageInput[] }, o: { signal; timeoutMs; safetyId; onProgress? }): Promise<ImageOutcome>;
}
```

One method replaces `generate`; `inputs: []` is today's drawing. `IMAGES.model.engine: "openai" | "gemini"` (default `"openai"`) picks the
implementation at start. No user, Agent or model ever chooses. The four outcome kinds and "one request, never retried" stay. `refused` gains
`stage: "input" | "output" | "unknown"`; `usage` gains `inputImageTokens` when the vendor gives it.

| | `openaiImages` | `geminiImages` (new) |
|---|---|---|
| Request | no inputs: `/images/generations` as today. With inputs: `POST {baseUrl}/images/edits`, JSON `images: [{image_url: "data:…;base64,…"}]`, role lines put before the prompt. Never `input_fidelity` (2.x rejects it). Multipart only if E1 shows the relay needs it | `POST {baseUrl}/models/{model}:generateContent`, one user turn: for each picture a text part (its role line) and an `inlineData` part, then the prompt; `responseModalities: ["TEXT","IMAGE"]` — the controller's probe of 2026-12-09 |
| State | none: everything re-sent each time | none: earlier versions go in the same user turn, not as model turns, so nothing depends on vendor-side ids or signatures |
| Answer | `data[0].b64_json` (PNG), `usage` | the first `inlineData` part (JPEG), `usageMetadata`. A block reason or a safety finish reason is `refused`; an answer of text only is `failed: no_image` |
| Progress | none reported (measured 2026-12-08) | none reported |

- **What bytes are sent.** An owner upload is stored as uploaded, metadata included (`attachments/sniff.ts`), so it always goes through
  `reencodeImage` first: upright, **all metadata removed**, long side at most `limits.inputLongSide`, JPEG (PNG when it has alpha). An Agent
  picture goes as its **stored original** (`attachments.original_key`: the vendor's own file, nothing of the user's in it), unchanged when its
  type and size fit, so a version loses nothing between turns. The shown WebP is the fallback when no original was kept.
- **`inputLongSide` starts at 2048** for both engines: the output is about 1K, and relays fail above about 1.5 MB a picture (research §6).
  E2 measures tokens at 1024 and 2048 and settles it.
- **Inputs are prepared before anything is reserved**, so the count that is priced is the count that is sent. An F1/F2 picture that cannot be
  read or decoded ends the call with nothing reserved, and the model is told which one. An F3/N picture that cannot be read is left out and
  listed.
- **Time.** OpenAI documents up to 2 minutes; Gemini answered in about 10 s. `IMAGES.timeoutMs` goes from 100 s to 180 s, and a picture call's
  worker timer becomes `IMAGES.timeoutMs + finalWordsMs` instead of `AGENT_RUN_TIMEOUT_MS` (`runtime/worker.ts:443`; the pipeline's `timeLeft`
  reads the same number). The reply's 300 s and `minTimeMs` stay. Retune from E's p95.
- **`onProgress` stays in the interface**, uncalled by both; the waiting box runs as today.

## 3. Money

**What it costs the site** (1 point = $0.001 list):

| Engine | The picture | Each input picture | With 2 inputs | At the engine's limit |
|---|---|---|---|---|
| Gemini `gemini-nano-banana-3` (measured: 1 120 tokens in, 1 120 out) | $0.0336 = 33.6 points | 1 120 × $1.50/M = 1.68 points | 37.0 points | 14 inputs: 57.1 points |
| OpenAI `gpt-image-2.6-sunburst` | today's measured cost (the 25-point price) | `t` × $8/M = 8 points per 1 000 input tokens; **`t` is not published** | 25 + 16·`t`/1000 | unknown until E2 |

- **Charged per input picture:** `quote(N) = pointsMicro + N × inputPointsMicro`, N = the pictures actually handed. The site's rule is that
  a point is the upstream's list price, and the cost is linear in N. A flat price would either overcharge every plain drawing or lose money
  on OpenAI, where one input may cost a third of the picture.
- **The shipped rule holds unchanged.** The quote is fixed when the record is reserved, reserved whole, and capture charges exactly
  `reserved_micro` in the post's transaction (`records.ts capture`, `image_generations_charge`). No path charges twice or stores a free picture.
- **Ledger.** The record keeps `input_count` and, for measurement, the vendor's `input_tokens`; its inputs are rows (§7). The via line already
  shows the real points; the no-points sentence and note use `quote(N)`.
- **Redraw carries the same inputs.** A redraw run's tool call copies the failed attempt's input rows (same pictures, order and roles), checks
  each again for access and eligibility, prices the ones that pass, and ignores the new call's `images` and `new_picture`. The prompt is the
  redraw's own, as today.
- **Daily ceiling.** `dispatch` takes `costMicroUsd + N × inputCostMicroUsd` from `image_days`; an `unknown` outcome keeps its estimate.
- **Shown:** 用量 says 「每张约 {x} 点，每带一张图加约 {y} 点」.
- **Before a price is set, measure:** (1) OpenAI input tokens per picture at 1, 2 and 4 inputs, at 1024 and 2048 px — is it linear, does size
  matter; (2) whether the relay's bill equals `usage`; (3) whether Gemini's 1 120 holds at both sizes; (4) p50/p95 time by N; (5) the share
  of `unknown` outcomes, which cost the site and never the owner. Until `inputPointsMicro` and `inputCostMicroUsd` are set, the engine is
  handed no picture and drawing stays as it is today.

## 4. Privacy and consent

- **用量 line** (vendor from `IMAGES.model.vendor`): 「画图时，你的描述和要用到的图片会发给 {vendor}：你这条消息里的图、你引用的图、{Agent}
  在这个对话里上一次画的图和画它用过的图。」
- **Privacy text** (`legal/texts/privacy.zh.md` §"发给 AI 模型服务商"): add the image vendor as a recipient of those pictures; say that capture
  details (place, device, time) are removed and the picture is made smaller before it is sent; that the vendor handles and may keep it under
  its own terms and we cannot delete it there. The operator's checklist adds: a **paid** Gemini key only (the free tier trains on input).
- **No consent dialog.** Pictures already go to chat-model vendors under the same text; the owner's act is sending or quoting the picture.
- **Whose pictures.** In: the owner's own uploads and this Agent's own pictures. Other people's pictures in a group (another Agent's too)
  are the owner's product question:

| Option | The owner sees | The other person sees |
|---|---|---|
| A. Never (recommended) | The Agent says it could not hand over that picture because someone else sent it; sending it themselves works | Nothing of theirs leaves through drawing |
| B. Only when the owner quotes that picture | It works | An edited version of their photo appears in the group; nothing tells them it went to a vendor |
| C. B, with a line under the result naming whose picture was used | It works | They learn after the fact |
| D. The sender is asked first | A wait, and a new flow | A request to approve |

  Recommended **A**: the privacy text stays one true sentence, and the vendors' likeness rules bind whoever submits the photo — re-sending
  makes that the owner, by their own act. B needs no migration later (role `quoted` exists).
- **Guard.** Still guarded: the prompt, by the vault check as today (`vaultHit`). The role lines are the site's fixed words. Removed before
  sending: metadata. **Cannot be guarded:** what a picture shows — a face, a place, text in a photographed page, a vault note visible in a
  screenshot. Nothing reads pixels; the answer is the narrow floor of §1 and the plain sentence above.

## 5. What the Agent is told

- **Description:** 「画图或改图：主人让你画图、改图、把几张图合成一张时用。画图服务是另一个模型，它会直接拿到图片本身：主人这条消息里的图、主人引用的图、
  你在这个对话里上一次画的图和画它用过的原图，这些自动交过去，不用你写。prompt 只写主人要什么（改哪里、保留什么），照主人的叫法指图（图 1、图 2、圈出来的那件）；
  不要描述图里的人和东西长什么样，画图服务自己看得到。还要用对话里更早的图时，把它的文件编号写进 images。主人要一张和之前的图无关的新图时，new_picture 写 true。
  一条消息只画一张；图显示在你这条回复文字的上方，新画的图你自己看不到。」 Parameters: `prompt`, `images?: string[]`, `new_picture?: boolean`.
- **Result, made:** `{"picture":"〔f7〕","handed":[{"file":"〔f2〕","as":"主人这次发来的第 1 张"},…],"not_handed":[{"file":"〔f5〕","why":"别人发的图"}],"note":"图已画好，显示在你这条回复文字的上方。画图服务拿到了 handed 里的图和你的描述；新画的图你看不到，别说成看到了。"}`
  — facts only. `not_handed.why` is one of: 别人发的图 · 现在看不到了 · 读不出来 · 超过了一次能交的张数.
- **Refused at the input stage:** 「画图服务没有接受交给它的图片（{类别}）。」 Other answers stay as they are. No sentence is canned: the Agent
  says in its own words what it did, and what it says is now true.

## 6. What the person sees

Nothing new. They send pictures and say what they want; they may quote a picture to point at it, as they already can. The waiting box, the
failed card, 重新生成 and the via line's points are today's. The rules never appear.

## 7. Build notes

**Migration 121** `image_generation_inputs (generation_id, position, attachment_id, role; pk (generation_id, position))`, written in the
reserve transaction; `image_generations.input_count`, `.input_tokens`. Down drops them (lineage is lost, nothing else). New `IMAGES` keys:
`model.engine`, `model.inputPointsMicro`, `model.inputCostMicroUsd`. **Rollback:** `IMAGES` is parsed strictly, so the new keys must be
removed before older code starts; older code then draws from text again and charges the flat price.

**Files:** `images/engine.ts` (interface, edits route), `images/gemini.ts` (new), `images/context.ts` (new: the §1 rule, pure over rows),
`images/pipeline.ts` (prepare inputs, `quote(N)`, timer), `images/records.ts` and `settings.ts`, `agents/tools/image.ts`, `runtime/worker.ts`
(the timer), `config.ts`, `models/routes.ts`, `web/src/pages/Usage.jsx`, `legal/texts/privacy.zh.md`, README.

**Tests** (fake engines that record what they were handed; synthetic pictures):
1. **Acceptance — the screenshot.** Two generated photos (a person; a rack with one dress circled) and the owner's sentence. The engine
   receives both, in order, metadata-free, with their role lines. Live on test.haiyo.org: the same person wears the circled dress.
2. **Second turn.** "裙子再长一点": receives the first result's stored original and both photos. Then a new dress photo and "换成这件".
3. **Chat model without vision.** A scripted model shown labels only gets the same engine inputs as in 1 and 2, and names an older upload by
   its label from the owner's words.
4. **Group.** The owner's pictures are handed; another member's quoted or named picture is not, and the result says so; `within` holds.
5. `new_picture` drops F3 only. A quoted version replaces the latest. Over-limit order. An unreadable F1 picture reserves nothing.
6. Money: `quote(N)` reserved and captured exactly once; the fuse takes N; a redraw reuses the rows and re-prices; no-points says `quote(N)`.
7. Each adapter against a mocked vendor: request shape, input-stage refusal, text-only answer, slow, malformed.

**Experiments before coding** (test.haiyo.org, synthetic or the controller's own photos):
- **E1 relay:** `/images/edits` through the site relay with 1, 2 and 8 pictures, JSON then multipart, 1.5 MB and 5 MB each. Does it forward,
  how long, does `usage` come back.
- **E2 price:** §3's measurements on both engines.
- **E3 refusals:** ordinary photos of adults, a child, swimwear and try-on, on both. The refusal's stage and category, and how often — the
  breaker opens at 10 refusals in 10 minutes for everyone.
- **E4 contamination and order:** an unrelated new request with F3 attached; on OpenAI, whether the first picture is always the one edited
  when F1 is a reference and the version comes third.
- **E5 fidelity:** five turns on one person, with and without the original photo riding along.

**The five risks most likely to bite**
1. The relay does not forward edits or times out on large bodies, leaving OpenAI unusable for this; Gemini then needs a paid key and a route
   from the server.
2. An earlier version leaks into a request that meant a new picture when the model does not set `new_picture` (E4).
3. Input-stage refusals on ordinary photos of people open the site breaker and turn drawing off for everyone (E3; retune the breaker).
4. OpenAI's input tokens turn out large, so a multi-picture edit costs several times a drawing, and slow edits end `unknown`: paid by the
   site, charged to nobody.
5. The chat model describes the pictures in its prompt, or misses naming an older upload, so the engine follows words over pixels or gets
   the wrong base.

**Left out:** masks, markup and tapping an area (a circle the owner drew is pixels of that picture and goes as it is); video; other people's
pictures (option A); several outputs, size or aspect choice; showing the Agent's own pictures to a vision chat model; visitors and members.

**Owner questions**
1. 群里别人发的图，你的 Agent 能不能拿去改？ Recommended: 不能——只用你自己发的图和它自己画的图；你把那张图自己再发一遍就可以用。
2. 画图换成 Google 的 Nano Banana 3 吗？它今天实测把两张图的改图做对了、每次约 10 秒，但每张约 34 点（现在 25 点），每带一张图再加约 2 点。
   Recommended: 换；如果 E1、E2 显示现在的 OpenAI 通道改图同样好而且不更贵，就留在 OpenAI。
