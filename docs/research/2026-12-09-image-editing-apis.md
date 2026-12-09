# Image editing in chat — the facts a design needs (2026-12-09)

## 中文摘要（给主人看）

1. 现在 Haiyo 画图只把一句文字描述发给画图服务，从来不发图片。所以"把图 2 圈出来的裙子穿到图 1 的人身上"只能照描述重新画一个人，这就是"多轮改图不好用"的根本原因。
2. OpenAI 现在的图片模型（gpt-image-2.6-sunburst，就是我们在用的）有专门的"改图"接口：一次最多带 16 张图，第一张是被改的那张；人物细节默认按高保真处理，不需要也不能再设"保真度"参数。
3. 改图也按 token 收费：除了画出来的图，带进去的每张图也要付钱（每 100 万 token 8 美元）。每张输入图算多少 token，官方页面没写，要先在验收站实测再定价。
4. 改图接口"不记事"：每次都要把要用的图重新发过去。所以 Haiyo 要自己记住"上一张""图 1""图 2"是哪个文件。好在 Haiyo 已经保存了每张图的原图。
5. Google 的 Nano Banana 系列说最多 14 张参考图、最多 4–5 个人物保持一致，1K 一张约 0.034 美元；字节 Seedream、阿里 Qwen、FLUX 也能多图改图，但接口各不相同，有的默认加"AI 生成"水印，结果链接只保留 24 小时（FLUX 只有 10 分钟）。
6. 中转站对改图接口支持不一：老的上传格式（multipart）有的不转发，有的不认"保真度"参数直接报错，大图容易超时。动手前要先用我们自己的中转站实测。
7. 隐私：主人的照片会发给画图服务。OpenAI 接口不拿去训练，但会保存最多 30 天用于防滥用；Google 付费版不训练、免费版会。设置里"画图描述会发给 OpenAI"要改成"描述和你选的图片会发给 OpenAI"。
8. 文末列了要定的设计问题：哪些图可以拿来改（自己上传的、Agent 之前画的、群里别人发的）、Agent 怎么指代它们、怎么收费、照片里的人要不要同意。

---

## Sources (all read 2026-12-09)

| Id | Source |
|---|---|
| O-IMG | OpenAI, Image generation guide — https://developers.openai.com/api/docs/guides/image-generation (143k characters, read in two passes) |
| O-EDIT | OpenAI, API reference, Create image edit — https://developers.openai.com/api/reference/resources/images/methods/edit |
| O-M26 | OpenAI, model page `gpt-image-2.6-sunburst` — https://developers.openai.com/api/docs/models/gpt-image-2.6-sunburst |
| O-M2 | OpenAI, model page `gpt-image-2` — https://developers.openai.com/api/docs/models/gpt-image-2 |
| O-TOOL | OpenAI, Responses `image_generation` tool — https://developers.openai.com/api/docs/guides/tools-image-generation |
| O-PRICE | OpenAI, Pricing — https://developers.openai.com/api/docs/pricing |
| O-DATA | OpenAI, Data controls (your data) — https://developers.openai.com/api/docs/guides/your-data |
| O-POL | OpenAI, Usage policies (effective November 20, 2026) — https://openai.com/policies/usage-policies/ |
| O-SC | OpenAI, ChatGPT Images 2.5 system card (September 8, 2026) — https://deploymentsafety.openai.com/chatgpt-images-2-5 |
| C-IMG | ChatGPT help, Images in ChatGPT — https://help.openai.com/en/articles/11084440 |
| G-IMG | Gemini API, Image generation — https://aistudio.google.com/docs/image-generation (328k characters, read in four passes) |
| G-PRICE | Gemini API, Pricing — https://aistudio.google.com/docs/pricing |
| G-OAI | Gemini API, OpenAI compatibility — https://aistudio.google.com/docs/openai |
| G-TERMS | Gemini API Additional Terms (effective March 23, 2026) — https://aistudio.google.com/docs/terms |
| G-PUP | Google Generative AI Prohibited Use Policy (updated December 17, 2024) — https://policies.google.com/terms/generative-ai/use-policy |
| G-APP | Gemini Apps help, create and edit images — https://support.google.com/gemini/answer/14286560 |
| Q-EDIT | Alibaba Model Studio, Qwen image edit API — https://www.alibabacloud.com/help/en/model-studio/qwen-image-edit-api |
| Q-3P | Alibaba Model Studio, qwen-image-3.0-pro — https://www.alibabacloud.com/help/en/model-studio/qwen-image-3-0-pro |
| SD | Volcengine Ark, 图片生成 API — https://docs.volcengine.com/docs/82379/1541523 (page "Last updated" not shown; the BytePlus English page https://docs.byteplus.com/en/docs/ModelArk/image-generation-api rendered no body) |
| SD-3P | Third-party price report for Seedream 5.5 (https://help.apiyi.com/?p=37694) — seen only as a search snippet: not verified |
| BFL-K | Black Forest Labs, Kontext image editing — https://docs.bfl.ai/kontext/kontext_image_editing |
| BFL-P | Black Forest Labs, Pricing — https://bfl.ai/pricing |
| MM | MiniMax, image generation (image-to-image) — https://platform.minimax.io/docs/api-reference/image-generation-i2i |
| MM-P | MiniMax, Pricing — https://platform.minimax.io/docs/guides/pricing |
| IF-55 | ifanr, 实测 Seedream5.5 (2026-11-09) — https://www.ifanr.com/1688447 (media test, not vendor) |
| IF-DB | ifanr, 实测豆包一键修图 (2025-08-04) — https://www.ifanr.com/1630567 (media test) |
| R-APIYI | APIYI (a reseller relay), gpt-image-2 image edit — https://docs.apiyi.com/api-capabilities/gpt-image-2/image-edit |
| R-1API | one-api PR #1369 "support openai images edits api" — https://github.com/songquanpeng/one-api/pull/1369 |
| R-LL | LiteLLM, Image edits — https://docs.litellm.ai/docs/image_edits |
| R-OR | OpenRouter, Image generation — https://openrouter.ai/docs/features/multimodal/image-generation |

Haiyo's code read at `36f56da5`: `app/service/src/images/engine.ts`, `app/service/src/agents/tools/image.ts`, `app/service/src/config.ts` (lines 476–510), `docs/design/2026-12-07-image-generation-in-chat.md`.

---

## 0. Why multi-turn adjustment works badly today

- The tool takes one field, `prompt` (≤1,000 characters), and its description tells the model "你自己看不到它" (`agents/tools/image.ts` lines 45–54).
- The engine sends exactly `{"model","prompt","size","quality","n":1}` to `POST {baseUrl}/images/generations` (`images/engine.ts` lines 133–162). No image ever leaves the service.
- An earlier picture returns in later turns only as a text label, `[图片 〔f3〕：画「…」]`, whose subject is the first 30 characters of the owner's message (design 2026-12-07 §11).
- So "change her dress to red" is a fresh drawing from a new description: the person, pose and background are re-invented each time. Nothing in the prompt can fix that; only sending the picture can.
- Useful already: the vendor's own file is kept beside the WebP (`attachments.original_key`, design 2026-12-07 "Original, kept for download"), so an earlier picture can be sent back at full quality; and the file-number machinery (`refs.fileOf` + `findDownloadable`, as `read_file` uses it) already decides which files an Agent may see in a given place.
- Edits were deferred on purpose: "Edits and reference pictures: the right to send someone's photo to a vendor (attack 10)" (design 2026-12-07 §15).

---

## 1. OpenAI

### 1a. `POST /v1/images/edits` (the Image API)

| Item | Fact | Source |
|---|---|---|
| Models | default `gpt-image-2.6-sunburst`; also `gpt-image-2.6-flare`, `gpt-image-2.5-sunburst`/`-flare` (+ `2026-09-08` snapshots), `gpt-image-2`, `gpt-image-1.5`, `gpt-image-1-mini`, `chatgpt-image-latest`; `gpt-image-1` "was shut down on October 23, 2026". Sunburst is the choice "where editing precision matters most", Flare for fast iteration | O-EDIT, O-IMG |
| Body | The reference documents `application/json` with `images: [{image_url} or {file_id}]`; `image_url` is an https URL or a base64 data URL, `maxLength` 20,971,520 characters (≈15 MB of picture after base64). Its examples, and the guide's, also use `multipart/form-data` with repeated `image[]` fields | O-EDIT, O-IMG |
| How many images | 1 to 16 (`minItems` 1, `maxItems` 16) | O-EDIT |
| Prompt | 1–32,000 characters | O-EDIT |
| Mask | `mask: {file_id | image_url}`; applies to the first image; "Masking with GPT Image is entirely prompt-based" — the model may not follow the mask's exact shape; edit image and mask same format and size, under 50 MB, mask with an alpha channel | O-EDIT, O-IMG |
| Markup | `markup`: a transparent PNG drawn over the first image (same dimensions), to point at areas — "Supported on GPT Image 2.5"; ≤16,777,216 pixels, ≤50 MB; not combinable with `mask`; no extra fee | O-EDIT, O-IMG |
| Keeping a face/person (`input_fidelity`) | `"high"`/`"low"` only on `gpt-image-1.5` (`gpt-image-1-mini`: `"low"`); "For `gpt-image-2`, omit it. The API doesn't allow changing it because the model processes every image input at high fidelity automatically" — so every input image costs more input tokens. No page read makes an explicit identity-preservation claim for the 2.x models; ChatGPT says Images 2.6 "does a better job of keeping details consistent from one edit to the next" | O-EDIT, O-IMG, C-IMG |
| Sizes | 1024×1024, 1536×1024, 1024×1536, `auto` (default); custom on 2.x: multiples of 16, ratio 1:3–3:1, max 3840×2160, above 2560×1440 "experimental" | O-EDIT, O-IMG |
| Output | `png` (default), `webp`, `jpeg`, `gif` (2–16 frames, preview access), `svg` (n = 1); `n` 1–10; `background` transparent/opaque/auto; `quality` low/medium/high/auto plus `xhigh`/`max` (the reference says those two are only on the 2.5 models; the guide lists them for 2.6 too — the pages disagree) | O-EDIT, O-IMG |
| `complexity` | low/medium/high (default high): planning effort, separate from quality, "no separate fee"; higher can "introduce unwanted changes" | O-EDIT, O-IMG |
| Streaming | `stream`, `partial_images` 0–3; each partial image adds 100 image output tokens | O-EDIT, O-IMG |
| Moderation | `moderation` auto (default) / low; a refusal is `error.code = "moderation_blocked"` with `moderation_details.moderation_stage` = `input`, `output` or `unknown` — so an uploaded photo can be refused at the input stage; do not auto-retry user errors | O-IMG |
| `safety_identifier` | ≤128 characters, a stable end-user id | O-EDIT |
| Latency | "Complex prompts may take up to 2 minutes" | O-IMG |
| Access | "Some GPT Image models require API Organization Verification" | O-IMG |
| Price | Per 1M tokens for gpt-image-2.6 (and 2.5, 2): text in $5, image in $8, cached image in $2, image out $30. Cached input pricing applies only to the Responses tool, "not to `/v1/images/edits`". The page lists historical per-image prices for `gpt-image-2` (low 1024×1024 $0.006 = 272 output tokens; medium $0.053; high $0.211) but not for 2.6, and does not say how many tokens an input image counts as | O-PRICE, O-IMG |

**Cost of an edit vs a generation.** An edit pays what a generation pays (prompt text + output image tokens) **plus every input image at $8 per million image-input tokens** (8 points per 1,000 such tokens). Because 2.x reads every input at high fidelity and no page gives the count, the quote must come from measurement: the vendor's answer carries `usage.input_tokens` and `input_tokens_details` (the engine already reads `usage`, `images/engine.ts` lines 219–224), so ten test edits on test.haiyo.org with one and with two input pictures give the number.

### 1b. The Responses API `image_generation` tool

- A chat model (the page lists e.g. `gpt-5.5`, `gpt-6.2-astra`) calls the tool; the image model is set in the tool (`gpt-image-2.5-sunburst` "for precise editing", or `-flare`). Input images by file id or base64; `action` = `auto` (default), `generate`, or `edit` ("Forcing `edit` with no image in context returns an error"); `partial_images` 1–3; the chat model revises the prompt (`revised_prompt`) [O-TOOL, O-IMG].
- Multi-turn: "You can iteratively edit images by referencing previous response or image IDs" — `previous_response_id`, or an `image_generation_call` id as an `item_reference` [O-TOOL, O-IMG].
- `gpt-image-2.6-sunburst` and `gpt-image-2` are **not supported on `v1/responses`** (model pages list Responses as "Not supported") [O-M26, O-M2].
- For Haiyo this path does not fit: it works only when the Agent's own chat model is an OpenAI model on the Responses protocol, it keeps the conversation's state at OpenAI, and it bypasses the one priced site image model (design 2026-12-07: "no native image output from chat models"). The stateless `/v1/images/edits` with explicit pictures matches how Haiyo already owns history and money.

---

## 2. Google Gemini ("Nano Banana")

| Item | Fact | Source |
|---|---|---|
| Models | Nano Banana 3 `gemini-nano-banana-3` (latest), Nano Banana 2.1 `gemini-nano-banana-2.1`, Nano Banana 2 `gemini-3.1-flash-image`, Nano Banana 2 Lite `gemini-3.1-flash-lite-image` ("Not optimized for multiple reference inputs or multi-turn sequential editing"), Nano Banana Pro `gemini-3-pro-image`, Nano Banana `gemini-2.5-flash-image` (legacy, shut down March 15, 2027) | G-IMG, G-PRICE |
| Inputs | up to 14 reference images; "Up to 4 images of characters to maintain character consistency" on Nano Banana 3 / 2.1 / 3.1 Flash, "Up to 5" on Gemini 3 Pro Image; objects up to 10 (6 on Pro); `gemini-2.5-flash-image` "works best with up to 3 images" | G-IMG |
| Multi-turn | "iterate conversationally by passing `previous_interaction_id`" (Interactions API); 2.1 is noted for "multi-turn consistency" | G-IMG |
| Output | 1K / 2K / 4K (8K on Nano Banana 3); SynthID watermark on every image; complex outputs "can take several minutes", client timeout ≥300 s advised | G-IMG |
| API shape | `POST https://generativelanguage.googleapis.com/v1beta/interactions` with `response_modalities` text+image; base64 images with MIME types. OpenAI-compatible layer: `images.generate` only for `gemini-2.5-flash-image` and `gemini-3-pro-image-preview`; image editing is not mentioned there; unlisted parameters are silently ignored | G-IMG, G-OAI |
| Price (paid, standard) | Nano Banana 3 / 2.1: input $1.50/M, image output $30/M, **$0.0336 per 1K image**, $0.0504 at 2K, $0.113 at 4K; 3.1 Flash Image $0.067 at 1K; 3 Pro Image $0.134 at 1K/2K, input ≈$0.0011 per image | G-PRICE |
| Rules | users "must have rights to uploaded images and must follow the Prohibited Use Policy"; search grounding "doesn't support using real-world images of people from web search" | G-IMG |

---

## 3. Other vendors

| Model (vendor) | Inputs | Identity preservation claim | Price | API shape | Source |
|---|---|---|---|---|---|
| `gpt-image-2.6-sunburst` (OpenAI) | 1–16 images, mask/markup on the first | none explicit; all inputs at high fidelity | $8/M image in, $30/M image out, $5/M text in | `/v1/images/edits`, JSON or multipart, base64 out | §1 |
| Nano Banana 3 / 2.1 (Google) | ≤14 refs, ≤4 characters | "character consistency" with ≤4 character images | $0.0336 per 1K image + $1.50/M input | Interactions API; OpenAI-compat edit not documented | §2 |
| `qwen-image-2.0-pro` / `qwen-image-2.0` (Alibaba) | 1–3 images; JPG/PNG/BMP/TIFF/WEBP/GIF (first frame); ≤10 MB; 384–3072 px recommended | none stated; its example ("a girl from Image 1 wearing a dress from Image 2 in the pose from Image 3") implies subject reference | not on the page read; `qwen-image-3.0-pro` (inputs image+text, editing not stated): $0.04 per 1K output, $0.003 per input image (Singapore) | DashScope `…/api/v1/services/aigc/multimodal-generation/generation`, **not OpenAI-compatible**; single-turn only; result URLs "Valid for 24 hours" | Q-EDIT, Q-3P |
| Seedream 5.5 / 5.0-pro / 5.0-flash / 4.0 (ByteDance, Volcengine Ark) | up to 10 refs (4.0: 14); jpeg/png/webp/bmp/tiff/gif/heic/heif, ≤30 MB, ≤6000×6000 | not on the official page; a media test says Seedream 5.5 holds "调整 100 轮也不崩坏" with non-edited areas kept "像素级" | ¥0.13 (≤2.61 MP) / ¥0.23 output + ¥0.05 per input image — third-party report, **not verified** | `POST https://ark.cn-beijing.volces.com/api/v3/images/generations` (OpenAI-like path, `image` field for references); `url` (expires in 24 h) or `b64_json`; **`watermark` defaults to true: an "AI 生成" mark bottom-right** | SD, IF-55, SD-3P |
| FLUX.2 [pro]/[max]/[flex]/[klein]; FLUX.1 Kontext [pro] (Black Forest Labs) | FLUX.2 up to 10 refs; Kontext one `input_image` ≤20 MB / 20 MP | Kontext: keeps characters consistent "across multiple sequential edits" (one example) | FLUX.2 [pro] $0.03 first MP + $0.015 per extra MP + $0.015 per reference MP ([max] $0.07/$0.03/$0.03) | async: POST, then poll a `polling_url`; result is a signed URL that **expires after 10 minutes**; no OpenAI-compatible route stated | BFL-K, BFL-P |
| `image-01` / `image-01-live` (MiniMax) | `subject_reference` of type `character` (a portrait), JPG/PNG <10 MB | not explicit; it draws a **new** image of the character — no mask, no local edit | $0.0035 per image (legacy); newer MiniMax-H3-Image ≈$0.022 per 1K image | `POST https://api.minimax.io/v1/image_generation`; URLs valid 24 h or base64 | MM, MM-P |

Reading of the table: only OpenAI's route has the same shape as Haiyo's current engine (`/images/…`, base64 back, one synchronous request). Every other vendor needs its own adapter (async polling, URLs to fetch within 10 minutes–24 hours, visible watermarks by default).

---

## 4. How the products present multi-turn editing

| Product | What the person does | Source |
|---|---|---|
| ChatGPT | Opens an image (made in the chat or uploaded) in an editor; on the web picks **Comment**, clicks a spot and describes the change ("Edits may extend beyond the area you select"); on mobile selects a spot or brushes over something to remove; can leave several comments before sending; **Resize** changes the aspect ratio; or simply keeps describing changes in the conversation. Saved reference photos can be called into a new chat by typing **@** and the photo's name (needs memory on; not in Temporary Chat) | C-IMG |
| Gemini app | Upload one or several photos and describe; on a generated image: **Describe, Restyle, Select** ("pick an object or person", "click and hold any spot"), **Resize, Erase** (brush), with undo/redo. Editing is limited to users 18 or over. A recorded face-and-voice avatar lets a person's likeness be included by others who are given it | G-APP |
| 豆包 | Upload a photo and say what to change in one sentence (no brush mentioned in the test) | IF-DB |

What a person therefore expects (synthesis, not a vendor claim):
1. "它 / 这张 / 上一张" means the newest picture in the conversation; "图 1、图 2" means the pictures in the order they appear.
2. The person stays the same person (face, body, clothes not mentioned) unless asked otherwise.
3. What was not mentioned stays as it was (background, pose, framing).
4. They can point at a spot, and are tolerant if the change spills over a little.
5. They can go back to an earlier version and branch from it.

---

## 5. Privacy and policy (Haiyo must say the owner's photos go to the vendor)

| Vendor | Training on API data | Retention | Real people / faces | Source |
|---|---|---|---|---|
| OpenAI | "data sent to the OpenAI API is not used to train or improve OpenAI models" unless you opt in | abuse-monitoring logs "for up to 30 days"; `/v1/images/generations` and `/v1/images/edits`: 30 days, no application state; both ZDR-eligible "with limitations" (2.6 Sunburst/Flare support ZDR on both). Image inputs are scanned for CSAM and, if flagged, "retained for manual review" even under ZDR | Usage policy bars "use of someone's likeness, including their photorealistic image or voice" without consent in ways that could confuse authenticity, "non-consensual intimate content", and anything that endangers anyone under 18. The Images 2.5 system card: inputs pass a safety monitor before generation; outputs carry C2PA metadata and SynthID | O-DATA, O-POL, O-SC |
| Google (Gemini API) | Paid: "Google doesn't use your prompts" to improve products; Unpaid: used to improve products, human reviewers "may read, annotate, and process" input and output; "Do not submit sensitive, confidential, or personal information to the Unpaid Services" | Paid: logged "for a limited period of time" for policy enforcement (no day count stated) | Prohibited Use Policy: impersonation "without explicit disclosure, in order to deceive", non-consensual intimate imagery, personal data or biometrics "without legally-required consent". API users must be 18+; apps serving the EEA, Switzerland or the UK must use Paid Services | G-TERMS, G-PRICE, G-PUP |
| Alibaba (Qwen) | not stated on the page read | task data incl. image URLs kept 24 hours, then purged | not stated | Q-EDIT |
| ByteDance (Seedream) | not verified | result URL valid 24 h | visible "AI 生成" watermark by default | SD |
| Black Forest Labs, MiniMax | not verified | signed URL 10 min (BFL); 24 h (MiniMax) | not verified | BFL-K, MM |

Consequences for the disclosure line: today's settings line says 「画图描述会发给 OpenAI」 (design 2026-12-07 §7). With edits it must say that the **pictures the owner chose** go too, to which vendor, that the vendor keeps them up to 30 days for abuse checks and does not train on them (OpenAI, paid API). A free-tier Gemini key would change the training answer.

---

## 6. Relays and gateways

| Relay | `/images/edits` | Notes | Source |
|---|---|---|---|
| one-api (upstream) | the PR adding it was **closed without merging** (2025-09-16) | "this endpoint takes form data rather than JSON, so the request handling had to be different" | R-1API |
| APIYI (a reseller) | yes, `multipart/form-data`, `image[]` up to 16, ≤50 MB each, mask on the first | "不支持 input_fidelity，传入会报 400"; recommends compressing to ≤1.5 MB because big requests fail "在网关或超时层"; billed by tokens | R-APIYI |
| LiteLLM proxy | yes, multipart, multiple images, masks; OpenAI, Gemini, Vertex, OpenRouter, BFL, Stability… (since v1.71.1) | its parameter table still says inputs must be "square PNG files under 4MB" (old DALL·E wording) | R-LL |
| OpenRouter | no `/images/edits`; edits go through `POST /api/v1/images` with `input_references` (URLs or base64) | base64 by default, `url` valid 24 h | R-OR |
| new-api, Haiyo's own relay | not verified | must be measured | — |

What breaks, from the above: (a) multipart is not forwarded by relays built for JSON; (b) unknown or legacy parameters (`input_fidelity`) are rejected with 400; (c) large bodies fail at a gateway's size or time limit — and base64 in JSON adds a third to every picture; (d) streaming may not pass. Haiyo's engine is JSON-only, follows no redirect, makes one request and stops at `IMAGES.timeoutMs` = 100 s (`config.ts` line 500), while edits "may take up to 2 minutes" [O-IMG] — more edits than generations will end `unknown`. Practical defaults: downscale every input to about 1.5 MB / ≤2048 px before sending; try the JSON `images` form first (the documented body), fall back to multipart only if the relay needs it; never send `input_fidelity` to a 2.x model.

---

## 7. Design questions a builder must answer

1. **Which pictures may be sent.** (a) The owner's own uploads in this conversation; (b) the Agent's earlier pictures (send the kept original); (c) pictures **other people** posted in a group — their photo, possibly their face, sent to a vendor at the owner's request; (d) nothing from other conversations. Is (c) allowed, allowed only for the sender's own pictures, or never?
2. **How the chat model names them.** Reuse the file numbers already in labels (`[图片 f2：…]`, `〔f3〕`), resolved by `refs.fileOf` + `findDownloadable` exactly as `read_file` does, so the model cannot reach a picture the Agent may not see. Add `images: ["f1","f2"]` to `generate_image`, first = the one being changed. Default when the owner says "它/上一张": the newest picture.
3. **Must the chat model see the pictures?** To pick "the dress in picture 2" it helps to look (≈1,500 tokens per picture per turn on vision models, file 2026-12-09-model-file-support §C1); a model without vision can only go by labels and order. Today the Agent is told it cannot see its own picture.
4. **Pointing at an area.** Free text only (as 豆包), a tap/brush in the viewer that becomes OpenAI's `markup` or `mask` (first image only; prompt-based, imprecise), or the owner draws a circle and sends it as a picture? Note: a circle drawn on picture 2 is just pixels of picture 2; OpenAI's markup and mask act only on the first picture.
5. **Money.** An edit costs the generation plus its input pictures; measure the input tokens before quoting (§1a). Does the quote shown say "约 N 点（含 2 张参考图）"? Is the one-picture-per-owner-message rule kept (an edit is a new owner message, so it fits)?
6. **Consent and disclosure.** The settings line and the first edit say the chosen pictures go to the vendor (§5). Is a photo of another real person treated differently from a photo of the owner? What does the Agent say when the vendor refuses at the input stage (`moderation_stage: input`)?
7. **Versions.** The record of an edit should name its source pictures, so "go back to the second one" is just another edit from that version.
8. **Vault.** The vault check reads the text prompt only; text inside a picture is not checked. Accept, or add a check?
9. **Relay and timeouts.** Measure the site relay with one and with several pictures (JSON and multipart; 1.5 MB and 5 MB) before choosing the request form; decide whether edits get a longer time limit than 100 s — the worker abandons a tool at 120 s (`AGENT_RUN_TIMEOUT_MS`, design 2026-12-07 §5), so a longer limit means changing that timer too.
10. **Second vendor.** Only if OpenAI's identity keeping proves weak in tests: Gemini (≤4 characters claimed, $0.0336 per 1K image) needs its own adapter and a paid key (§2, §5).

## Not verified

- Input-image token counts for `gpt-image-2.x` edits (no page states them).
- Whether `xhigh`/`max` quality works on 2.6 (reference and guide disagree).
- Seedream prices (third-party only), Qwen 2.0 edit prices, training use by Alibaba, ByteDance, BFL, MiniMax.
- Whether new-api or Haiyo's relay forward `/images/edits`.
- Whether GPT image models reliably follow a circle drawn inside a reference picture.
