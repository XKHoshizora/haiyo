# How products say which picture is which — primary picture or all equal? (2026-12-09)

## 中文摘要（给主人看）

1. 一句话答案：在聊天类产品里，几张图对"人"来说没有主次。ChatGPT、Gemini、豆包/即梦、千问、Grok、Meta AI 都是几张图一起发，再用一句话说清分工，比如"图1的人穿上图2的裙子"。
2. 专业工具才分"格子"：Midjourney 有"图片提示""风格参考""万物参考"几个不同的拖放区；Adobe Firefly 有"构图参考""风格参考"；可灵、即梦视频有"首帧/尾帧"格子；Photoshop 是"先框选一块，再放一张参考图"。
3. 但画图引擎"私下"大多偏心一张：OpenAI 的圈选和蒙版只对第一张图有效；FLUX 文档明说"把底图放第一张"，输出比例也跟第一张；Midjourney、Grok 按第一张定比例；阿里千问和万相反过来，按最后一张定比例。所以"顺序没意义"对人成立，对引擎不成立。
4. 人们指图最常见的三种办法：①一句话里说编号（"图1、图2""第一张"），几乎所有厂家的官方示例都这么写；②直接在图上点、刷、画圈（ChatGPT 的"评论"点选、Gemini 的"选择"、Canva 刷子、Meta 画圈、豆包画布"点中哪里只改哪里"、Seedream 用彩色框标位置）；③专业工具的分类格子。聊天里不说是哪张时，默认就是最新那张。
5. 其次：给图起名再用 @ 叫它（Runway、可灵、即梦"主体库"、ChatGPT 存过的参考照片）；豆包画布还能把一张生成好的图"引用"回输入框。
6. 各自的坑：编号——人数的是"我这条消息里的第二张"，系统数的是整段对话或请求里的位置，一发相册、隔天再发、引用旧消息就对不上，而且编号大多是人看不见的。圈选——多数引擎只认第一张图上的圈，圈在别的图上只是图里的一道红线。格子——普通人分不清"风格参考"和"主体参考"。"最新那张"——中间插进别的图就指错。
7. 对 Haiyo 草稿的判断："对话里的编号当标签、请求只说标签、不靠顺序、没有主图"，和主流聊天产品、以及 Google、Anthropic、OpenAI、FLUX、阿里官方的写法一致，方向对。
8. 要改的第一点：发给引擎时，按发送顺序重新编成"图1、图2…"（各家文档都按位置编号），由网站机械替换，不让模型写"第一张是图2"这种绕口令；并按引擎的偏好有意排顺序（OpenAI、FLUX、Grok 把要改的那张放第一，千问/万相把它放最后）。对主人仍然没有主图。
9. 第二点：主人说的"图2/第二张"是按他自己那条消息数的，要按那条消息解读，不能直接当成对话编号。
10. 第三点：把主人最自然的指法接进来——长按"引用"某一张图（相册里也能只引用一张）、点开一张图再说话、在图上画圈（像微信发图前的涂鸦）、说"这张/刚才那张"——全部翻译成同一套标签。
11. 最像微信的做法：引用那张图加一句话；要指局部就画个圈再发（原图和画了圈的图一起交给引擎，Google 文档里就有"图2是图1画了红框"的写法）；做完后在结果卡上列出用了哪几张图的小缩略图，不事先确认。

---

## Mechanism codes used below

| Code | Mechanism |
|---|---|
| 1 ORDER | Order words in the prompt: "the first image", "第二张" |
| 2 LABEL | An explicit label or @-mention inside the prompt: "图1", "Image 2", "@bryan", "[@Element]" |
| 3 SLOT | A typed slot or role chosen in the UI or a parameter: style / composition / character / start frame / base image |
| 4 SELECT | Selection on the picture: click, brush, lasso, circle, box, mask, markup |
| 5 LAST | Implicit "the last generated (or the open) picture" is the base of the next turn |
| 6 BASE | A base/primary picture distinct from references — noted as **UI** (a visible concept), **API** (a parameter) or **behaviour** (e.g. first image decides size or gets the mask) |

## Comparison table

| Product / API | Mechanisms | Primary picture? | Sources |
|---|---|---|---|
| ChatGPT (app) | 4 (Comment: click a spot; mobile Edit: spot, Remove brush), 2 (@ a saved reference photo by name), 5 (keep describing changes; not stated explicitly), 1 (user practice; not in help) | **No** as a concept; the image opened in the editor is the one changed | C-HELP |
| OpenAI `/v1/images/edits` | 1/2 (docs: "image 1", "the second image"), 6 behaviour+API (mask and markup apply to the first image; archived gpt-image-1 doc: first image keeps extra texture) | **Behavioural**: first image | O-EDIT, O-GUIDE, O-PROMPT, O-HIFI |
| OpenAI Responses `image_generation` tool | 5 (`previous_response_id`, `item_reference`), 1 ("edit the first image by adding this element from the second image") | No formal one | O-TOOL |
| Gemini app (Nano Banana) | 4 (Select an object/person, click-and-hold a spot; Erase brush), 1 (words) | No | G-APP |
| Gemini API (Nano Banana) | 1 + 2 ("the first image", "Image 1 is the clean original photo"), 3/6 API (hard mask: `reference_type: base_image` / `mask`, Nano Banana 3 only), 5 (`previous_interaction_id`) | Only for hard-mask edits (API) | G-API, G-UND |
| Claude | — (no image output). Docs tell callers to put a text label `Image 1:` before each image | n/a | A-VIS |
| 豆包 (app, 创作画布) | 4 (点中画面元素，"只改这里"), "引用" a generated picture back into the input, 2 (图1/图2 in words — third-party) | No | DB-SOHU, DB-163, DB-VE |
| 即梦 Jimeng (image) | 2 (图1/图2 in the official guide), 2 (@主体: named saved subjects), 3? (style code; older typed modes not verified) | No | JM-40, JM-BIGO |
| Seedream API (Volcengine) | 2 (图1/图2 in the vendor's examples), 4 (colored boxes drawn in the picture); API `image` list has no roles | No | SD-API, SD-50P |
| 千问 / Qwen-Image-Edit (DashScope) | 2 (图1/图2 = array order, documented) | **Behavioural**: output ratio follows the **last** image | QW-API, QW-PLAT, QW-36KR |
| 万相 Wan image edit (DashScope) | 2 (图1/图2 = array order), 4 (`bbox_list` per image, any image) | **Behavioural**: ratio follows the **last** image | WAN |
| 元宝 (HunyuanImage 3.0-Instruct) | multi-image fusion exists; how pictures are designated **not verified** | not verified | YB |
| Kimi | no multi-image editing found — **not verified** | — | — |
| Meta AI (Muse Image) | 4 (markup: circle, sketch, annotate on the creation), 5 (conversation context), 2 (@ public Instagram accounts — withdrawn after three days) | No | META |
| Grok (app + API) | 4 (magic wand: "edits the region you point at"), 3 (templates: "you supply the inputs"), 1 (API: images "in the order they are sent") | **Behavioural**: ratio follows the first image | GROK-NEWS, GROK-API |
| Midjourney V7 | 3 (Image Prompt, Style Reference `--sref`, Omni Reference `--oref` with weight `--ow`, separate drop zones; Omni = one image) | **UI slots**, no base | MJ-OREF |
| Midjourney V8.x Edit Model | up to 4 attached refs, descriptive words ("this silver knight"), 4 (Editor inpaint) | **Behavioural**: matches the first image's aspect ratio | MJ-EDIT |
| Adobe Firefly | 3 (Composition reference, Style reference, strength slider) | UI slots | AD-FF, AD-STYLE |
| Photoshop Generative Fill | 4 (lasso selection) + 3 (one Reference image) | **UI**: the open document is the base | AD-PS |
| Canva Magic Edit | 4 (Brush or Click), one picture | UI: the selected photo | CANVA |
| Krea | 3 (style references + weight slider) | UI slots | KREA |
| Freepik / Magnific | 3 (style, composition, character, object references) | UI slots | FP |
| Leonardo | 3 (Style / Character / Content reference, strength; init image) | API + UI: init image is the base | LEO |
| Ideogram | 3 (style refs, character ref + mask); 4.6 via a host: "image 1 … the one being edited" | API slots; behavioural base on 4.6 (third-party wording) | IDEO, IDEO-RW |
| Recraft | 3 (style references only, or a saved `style_id`) | n/a (no image-to-image) | RECRAFT |
| FLUX Kontext / FLUX.2 / FLUX 3 | 2 ("image 1" = first entry), 6 behaviour ("Put the base image first"; ratio from image 1), JSON boxes | **Behavioural**: image 1 | BFL-MR, BFL-COMP, BFL-K |
| Runway Gen-4 References | 2 (@tag; untagged refs show as IMG_1, IMG_2), 3 (untagged API ref = style), 4 (sketch over a reference) | No | RW-HELP, RW-API |
| Kling / 可灵 (O1, 3.0) | 2 ([@Image1], [@Element], [@Video]; named elements), 3 (Start & End Frames slots) | Start frame is a slot | KL-O1, KL-3 |
| 即梦 video / Seedance 2.x | 2 (@Image1, @Video 1), 3 (`role`: first_frame / last_frame / reference_image …) | API roles | SDC |
| Pika (Pikascenes) | an unordered set of "ingredient" images | not verified | PIKA |
| Meitu / 醒图 | single-photo retouch; outfit-swap flow **not verified** | not verified | — |
| Stability (Stable Image) | 3 (`init_image` + `style_image`), 4 (`mask`), text selection (`search_prompt`, `select_prompt`) | API: `init_image` is the base | STAB |

Reading of the table: the person-facing "which picture" in chat products is words (1/2) plus pointing (4/5). Typed slots (3) belong to creative tools and video APIs. A hidden base (6, behaviour) sits in most engines, and not always on the same side.

---

## Details

All pages read on **2026-12-09**. Where only a search-result excerpt was seen, the source table says so. Product and model names change fast; nothing here comes from memory.

### A. Chat assistants

**ChatGPT.** The person opens an image (generated or uploaded). On the web they pick **Comment**, click a spot, type the change, "Add comment", and can leave several comments before **Send**. On mobile: **Edit**, choose a spot, describe, checkmark; **Remove** brushes an object away without a prompt. A saved reference photo is called by typing **@** and the first letters of its name (memory on; not in Temporary Chat). The help page warns "Edits may extend beyond the area you select." It does **not** say which image an unqualified follow-up edits, nor how to refer to one of several uploads [C-HELP]. Classification: 4, 2, 5 (implied), 1 (user practice, undocumented). Primary: none as a concept; the open image is the target.

**OpenAI Image API (`/v1/images/edits`).** Up to 16 input images; the reference does not say order matters [O-EDIT]. But: "If you provide multiple input images, the mask will be applied to the first image"; "Markup applies to the first input image. Additional images serve as references" [O-GUIDE]; the reference says markup is "overlaid on the first image" [O-EDIT]. The prompting guide: "Identify each input by number and purpose: subject, style, clothing, or background"; example "Pass the scene photograph as image 1 and the dog photograph as image 2" with "Place the dog from the second image into the setting of image 1" [O-PROMPT]. An archived cookbook for `gpt-image-1` says "only the first one you provide is preserved with extra richness in texture" and "The image containing the face should be provided as the first input", and for several faces advises combining them "into a single composite image" [O-HIFI]. The earlier Haiyo research found that 2.x models process every input at high fidelity and `input_fidelity` must be omitted (file `2026-12-09-image-editing-apis.md` §1a). Classification: 1/2, 6 (behaviour + mask/markup parameter bound to image 1).

**OpenAI Responses `image_generation` tool.** Follow-ups go by `previous_response_id` or an `item_reference` to an earlier `image_generation_call`; the page's tip for combining is to say "edit the first image by adding this element from the second image"; `action` is `auto`/`generate`/`edit` [O-TOOL]. Classification: 5, 1.

**Gemini app.** "Upload multiple images and ask Gemini to create a new image based on your uploaded images." On an image: **Select** ("Pick a specific object or person in the image to edit"; "click and hold any spot"), **Erase** ("Brush over parts…"), **Describe**, **Restyle**, **Resize**, undo/redo. The page does not explain how to point at one of several uploads [G-APP]. Classification: 4, 1. Primary: none.

**Gemini API (Nano Banana family).** Up to 14 reference images; for Nano Banana 3 / 2.1 / 3.1 Flash Image up to 10 object and 4 character images; Gemini 3 Pro Image 6 objects, 5 characters, "Up to 3 images to be used as style references" — the page does not say a style image is marked by a field, so it is by words [G-API]. Examples use order words and labels: "Take the blue floral dress from the first image and let the woman from the second image wear it"; "Using the provided images, place [element from image 2] onto [element from image 1]"; "Image 1 is the clean original photo. Image 2 has a red box around one specific bottle." — a circle drawn on a **copy**, described in words [G-API]. The docs state no rule on order or on text-before-image interleaving for several images; the image-understanding page advises text **before** the image only for single-image prompts [G-API, G-UND]. One typed role exists: **hard mask-based editing** on Nano Banana 3 (`v1beta`) tags inputs with `annotations: [{"type":"image_metadata","reference_type":"base_image"}]` and `"mask"` (PNG, same size) [G-API]. Iteration: "Multi-turn conversation is the recommended way to iterate on images", `previous_interaction_id` [G-API]. Classification: 1, 2, 3/6 (hard mask only), 5.

**Claude.** No image output: "Claude is an image understanding model only … it cannot generate, produce, edit, manipulate, or create images." For several input images the docs say: "introduce each one with a short text label (`Image 1:`, `Image 2:`, and so on) so you can refer to them by name in your prompt and in follow-up turns"; up to 600 images per request [A-VIS]. This is the interleaved-label pattern Haiyo's draft uses for Gemini.

**豆包 (Doubao).** The 创作画布 (canvas, announced 2026-10-09): "点中画面里的某个元素，输入'只改这里'的指令即可"; "已生成的图片还能被'引用'回输入区，作为参考图继续生成新图或视频" [DB-SOHU]; selecting a picture opens a toolbar with "编辑、引用生成、分图层、去背景、消除、扩图、变清晰" [DB-163]. Multi-picture requests in words appear in third-party write-ups ("融合图 1 的颜色，图 2 的构图，图 3 的排版，图 4 的主体") [DB-VE]. Classification: 4, quote-into-input, 2. Primary: none.

**即梦 Jimeng (image, Seedream underneath).** Official product page for 即梦 4.0: up to 10 input images; "明确指出不同图片需参考/编辑的不同元素可提高精准度，例如：将图1中的角色放入图2的背景中，参考图3的风格进行生成"; example "将图1女子和图2男子合进一张画面，参考图3姿势"; order is not stated (page updated 2026-08-24) [JM-40]. A third-party guide (2026-10-11): the input box reads "上传参考图、输入文字或@主体"; 主体 is "你的角色 / 物品参考库", created by uploading and **naming**, then called with "@名称"; "添加风格码后不支持再参考人像"; supported reference kinds vary by model [JM-BIGO]. The older typed modes (主体 / 人物长相 / 风格 / 边缘轮廓 / 景深 / 人物姿势) the brief mentions: **not verified** on a current primary page. Classification: 2 (numbers, @names), 3 (style code).

**Seedream (ByteDance) — vendor blog and API.** Seedream 5.0 Pro (2026-07-08) examples: "请依据图 1 的材质和图 2 的色卡，修改图 3 中的沙发"; "将图 2 到图 6 的人物，参照图 1 站位合影"; and region marking by colored boxes drawn into the picture: "用户以不同颜色边框圈定位置，模型即对应生成指定物品" [SD-50P]. The API's `image` field is a plain list (Seedream 5.x up to 10, 4.0 up to 14); the page states no order rule and no roles [SD-API]. Classification: 2, 4.

**千问 / 通义 (Qwen-Image-Edit, DashScope).** 1–3 images; "多图输入时，按照数组顺序定义图像顺序，输出图像的比例以最后一张为准"; example "使用图一的城市照片作为底图"; one text item only; single turn; no mask [QW-API]. The platform guide's example: "Make the girl from Image 1 wear the black dress from Image 2 and sit in the pose from Image 3" [QW-PLAT]. A hands-on test wrote "让图1中的女孩穿着图2的Cos服装，站在图3的场景里面" [QW-36KR]. The 千问 app's own flow: **not verified**. Classification: 2; behavioural base = the **last** image for size.

**万相 Wan (DashScope image edit).** wan2.7: 0–9 images; wan2.6: 1–4; wan2.5-i2i: 1–3. "多图输入时，按照数组中的顺序定义图像顺序"; example "把图2的涂鸦喷绘在图1的汽车上"; the 1K/2K ratio is "与最后一张输入图像一致". `bbox_list` (wan2.7 only) "框选图中需要编辑的物品或位置": one list per input image, `[]` for an image not to be edited, at most 2 boxes per image [WAN]. This is the only API seen that lets the caller box an area on **any** of the pictures. Classification: 2, 4.

**元宝 (Tencent).** HunyuanImage 3.0-Instruct (2026-01-26) is in 元宝 and can "把多张照片中的人物或元素提取出来合成合照" [YB]; how a user designates pictures: **not verified**.

**Kimi.** No multi-image editing feature found in searches: **not verified**.

**Meta AI (Muse Image, 2026-07-07).** "Seamlessly blending multiple photos"; to change a result, "tap the markup icon on your creation to circle, sketch, or annotate edits right on top of the photo"; "Meta AI remembers the full context of your conversation". @-mentioning public Instagram accounts as references was withdrawn on 2026-07-10: "this feature missed the mark, so it's no longer available" [META]. Classification: 4, 5, (2 withdrawn).

**Grok.** Imagine Image 2.0 (2026-08-07): "Multi-ref editing accepts up to 5 input images"; "The magic wand edits the region you point at and leaves the rest untouched"; templates where "you supply the inputs" [GROK-NEWS]. API: up to five source images; "specify images in the order they are sent"; "By default, the output aspect ratio follows the first input image" [GROK-API]. Classification: 4, 3, 1; behavioural base = first image for size.

### B. Image and video tools

**Midjourney.** V7 web UI has typed drop zones listed as "Image Reference Types": Animate, Edit Model Reference (Attach to prompt), Style Reference, Image Prompt; Omni Reference is its own section, "You can only use one image with Omni Reference", weight `--ow` 1–1,000 (default 100), V7 only [MJ-OREF]. On V8.1/8.2 the **Edit Model** replaces Omni and Character Reference: up to four attached images, instruction prompts that point by description ("make this silver knight ride the horse of fire holding the sword of flowers"), "will automatically try to match the aspect ratio of the first image you upload", and "If certain features or attributes are getting mixed up between your characters, it can be helpful to combine your characters into a single reference image"; inpainting goes through the Editor [MJ-EDIT]. Classification: 3 (V7), descriptive words + 6 behaviour (V8), 4.

**Adobe.** Firefly: Composition section → Reference → upload; "Adjust the Strength slider to control the adherence to the reference image" (updated 2026-06-16) [AD-FF]; Style reference is a separate option (search excerpt) [AD-STYLE]. Photoshop on the web (beta, updated 2025-10-29): Lasso selection → Generative fill → "Select the Reference image icon to upload a reference image" → prompt [AD-PS]. Classification: 3; 4 + 3 with the open document as base (UI).

**Canva Magic Edit.** "Brush, then brush over an object" or "Click, then select any object on the photo", then describe; no reference image [CANVA]. Classification: 4.

**Krea.** Krea 1: "Upload up to 3 reference images to guide the visual style"; "Use the style weight slider to control their influence" [KREA]. Classification: 3.

**Freepik (now Magnific).** The image generator guides generation with typed references — style, character, object, composition — and custom trained characters [FP]. Classification: 3. (The "+ Add" References panel wording was seen only in a search excerpt.)

**Leonardo.** API: Style Reference `preprocessorId` 67, Character Reference 133, Content Reference 100 (SDXL ids), `strengthType` Low→High/Max, Image to Image via `init_image_id` [LEO]. Classification: 3; the init image is a base (API/UI).

**Ideogram.** Generate (v3, legacy endpoint): `style_reference_images`, `character_reference_images` ("currently only supports 1"), and `character_reference_images_mask` [IDEO]. A model host's guide for Ideogram 4.6: "The first entry is image 1, the one being edited, and the rest are image 2 to image 5"; "The order of inputs.referenceImages is the numbering the prompt uses" — the host's own wording, not Ideogram's [IDEO-RW]. Classification: 3; 2 + 6 behaviour on 4.6 (third-party).

**Recraft.** V4 Styles: `style_references` 1–10 or a saved `style_id`, mutually exclusive; image-to-image and inpainting: "No" [RECRAFT]. Classification: 3.

**FLUX (Black Forest Labs).** Kontext [pro] takes one `input_image`; multi-reference is a FLUX.2 feature "up to 10 images" [BFL-K]. The multi-reference guide: "Refer to each image by position. 'Image 1' is the first entry in `images`"; use the same words every time; "Put the base image first"; with `aspect_ratio: "auto"` "the output takes its aspect ratio from image 1"; optional JSON box rows whose tags are zero-based (`<ref_image_0>`), and placement is "a strong hint, not a hard constraint" [BFL-MR]. The compositing guide: "Refer to each input as 'image 1', 'image 2', etc."; "Be explicit about which element comes from which image"; "Use image 1 as the base scene" [BFL-COMP]. Classification: 2, 6 (behaviour, explicitly documented).

**Runway Gen-4 References.** Drag images into the prompting canvas; "up to three active References"; "hover over the image, select tag to save, enter a name"; "use the `@` symbol in your prompt to autocomplete a Reference name"; examples show untagged references named `IMG_1`, `IMG_2` in prompts ("@bryan in IMG_1"); sketch over a reference; tip: cover an existing face with a black box "to prevent confusion between the original and new subjects" [RW-HELP]. API: `referenceImages: [{uri, tag}]`, "referenced in the text prompt using at-mention syntax"; an untagged reference is used "to style the output image" [RW-API]. Classification: 2, 3, 4.

**Kling / 可灵.** O1 guide (2025-12-15): 1–7 reference images or elements; an element is up to 4 images of one subject; prompts use `[@Image1]`, `[@Element]`, `[@Video]`, e.g. "Take [@Image1] as the start frame, take [@Image2] as the end frame"; Start & End Frames have their own upload slots. The page does not say whether numbers follow upload order or how tags are inserted [KL-O1]. Kling 3.0 (2026-06-29) shows named elements ("@kling", "@logo") [KL-3]. Classification: 2, 3.

**即梦 video / Seedance.** Content items carry a `role`: `reference_image`, `reference_video`, `reference_audio`, or `first_frame` / `last_frame`; Seedance 2.5 up to 30 reference images (2.0: 9); prompts write "@Image1", "@Video 1", "(refer to Image 1)"; numbering appears to follow the array order but is not stated [SDC]. Classification: 2, 3.

**Pika (Pikascenes).** Several "ingredient" images combined into one video (1–6 per one host); seen only on hosts, **not verified** on Pika's own page [PIKA].

**Meitu / 醒图.** No primary source on a multi-picture flow was read: **not verified**.

**Stability (Stable Image services).** Style Transfer takes `init_image` and `style_image`; Inpaint takes `mask`; Search and Replace a `search_prompt`; Search and Recolor a `select_prompt` [STAB]. Classification: 3, 4, selection by words.

### C. What the raw APIs say about order and roles (summary)

| API | Max inputs | Order stated? | Base / role | Size from | Area selection |
|---|---|---|---|---|---|
| OpenAI `/images/edits` | 16 | no (but mask/markup → first) | none formal; first is special | `auto` (rule not stated) | `mask` or `markup`, first image only |
| Gemini `generateContent`/Interactions | 14 | no | `reference_type: base_image`/`mask` (hard mask, NB3) | not stated | hard mask on the base image; drawn boxes described in words |
| Seedream (Volcengine) | 10 (4.0: 14) | no | none | not stated | boxes drawn in the picture (blog) |
| Qwen-Image-Edit | 3 | yes, array order | none | **last** image | none |
| Wan image edit | 9 | yes, array order | none | **last** image | `bbox_list` per image |
| FLUX.2 / FLUX 3 | 10 | yes, "image 1 is the first entry" | "Put the base image first" | **image 1** | JSON boxes (hint) |
| xAI Grok | 5 | "in the order they are sent" | none | **first** image | — |
| Stability | 1–2 | n/a | typed fields | — | `mask`, text prompts |
| Ideogram | style: many; character: 1 | 4.6 host: yes | typed fields; 4.6 host: image 1 edited | — | character mask |
| Runway | 3 | n/a (tags) | untagged = style | — | sketch reference |
| Seedance | 9–30 | implied | `role` per item | — | — |

Sources: O-EDIT, O-GUIDE, G-API, SD-API, SD-50P, QW-API, WAN, BFL-MR, GROK-API, STAB, IDEO, IDEO-RW, RW-API, SDC.

---

## Answers

### (a) Is there a primary picture in mainstream products?

- **For the person, in chat products: no.** ChatGPT, Gemini, 豆包/即梦, 千问, Grok and Meta AI let several pictures be attached and the roles said in words. The only "primary" is by action: the picture opened in an editor (ChatGPT, Gemini, Canva, 豆包画布) is the one changed, and a bare follow-up changes the latest result.
- **In creative tools: typed slots, not a primary.** Midjourney V7 (Image Prompt / Style / Omni), Firefly (Composition / Style), Freepik, Leonardo, Ideogram, Recraft, Krea, Stability. A visible **base** exists where there is a canvas: Photoshop (the open document), Leonardo/Stability (init image), video tools (start frame).
- **In engines: usually a hidden primary.** OpenAI binds mask and markup to the first image (and an archived doc gave the first extra fidelity); FLUX says "Put the base image first" and takes the ratio from image 1; Midjourney V8 and Grok take the ratio from the first; Qwen and Wan take it from the **last**. Only Gemini's hard mask names a base by parameter.

### (b) How people designate pictures, ranked by how widespread

1. **Numbers or order in the sentence** ("图1的人穿图2的裙子", "the dress from the first image"). In hands-on write-ups of 豆包, 即梦 and 千问, and in the official examples of OpenAI, Google, Alibaba (Qwen, Wan), ByteDance (Jimeng, Seedream, Seedance), BFL and xAI; Anthropic recommends labels for input images.
2. **Pointing on the picture** — open/tap it, click a spot, brush, lasso, circle, box. ChatGPT, Gemini app, Canva, Photoshop, Midjourney Editor, Meta, Grok, 豆包画布, plus API forms (OpenAI markup/mask, Gemini hard mask, Wan `bbox_list`, Seedream boxes). It points at an **area**, normally on one picture.
3. **Typed slots** — in creative tools and video APIs (Midjourney, Adobe, Freepik, Leonardo, Ideogram, Recraft, Krea, Stability, Kling frames, Seedance roles).
4. **"The latest picture" by default** — universal in multi-turn chat (OpenAI `previous_response_id`, Gemini "multi-turn conversation is the recommended way", Meta "remembers the full context"), though rarely written down.
5. **Names and @-mentions** — Runway tags, Kling elements, 即梦 @主体, ChatGPT @ saved reference photos (Meta's @Instagram was withdrawn).
6. **Quoting a picture back into the input** — 豆包画布 "引用"; WeChat-style 引用 in chat apps.

### (c) What goes wrong

- **Numbers.** Whose count? The person counts within the message or album they are looking at; the API counts the request's array; a chat product may count the whole conversation. Reordering silently changes the meaning ("The order of inputs.referenceImages is the numbering the prompt uses" [IDEO-RW]); BFL mixes one-based "image 1" with zero-based `<ref_image_0>` [BFL-MR]. Neither ChatGPT's nor Gemini's help page mentions any number shown on uploads, so the person's "the second one" is their own count. Models also confuse identities across inputs: a 2026 paper names the problem "disambiguating visual cues" and fixes it with explicit per-image identity markers [ARXIV]; vendors work around it — merge characters into one picture (Midjourney, OpenAI), cover a face with a black box (Runway), use the same words every time (BFL).
- **Pointing.** Most engines take the selection on the first picture only (OpenAI); a circle drawn on another picture is just pixels unless the words explain it (Gemini's own red-box example does exactly that). Selection is a hint: "Edits may extend beyond the area you select" [C-HELP]; mask "may not follow its exact shape" [O-GUIDE]; BFL boxes are "a strong hint, not a hard constraint".
- **Slots.** The person must learn jargon (style vs composition vs character vs content), slots hold few pictures (Omni 1, Ideogram character 1), meanings differ per model (Leonardo ids per base model), and slots exclude each other (即梦: style code disables portrait reference).
- **Latest by default.** Breaks as soon as another picture arrives in between, a group member posts, or the person wants an older version. ChatGPT's help does not even state the rule.
- **@-names.** Need a naming step; names are not visible on the picture; Meta's @-account referencing (other people's public photos) was pulled within three days because it "missed the mark".
- **Hidden primary.** If the product says "order means nothing" but the engine favours the first (or last) picture, results depend on an order nobody chose; size especially.

### (d) What a chat product whose chat model writes the engine request should do — and Haiyo's draft

Haiyo's revision 3: "every named picture carries its number in the conversation as a label, the request speaks in those labels, order means nothing, no primary" (`docs/design/2026-12-09-pictures-see-pictures.md`, Revision 3).

**Supported by mainstream practice** [common practice]:
- Roles said in words, by label, with no primary for the person — that is how every chat assistant works, and how OpenAI ("Identify each input by number and purpose"), Google ("Image 1 is … Image 2 has a red box"), Anthropic ("introduce each one with a short text label"), BFL and Alibaba document prompts.
- A label text part before each picture for engines that take interleaved parts (Gemini) is the Anthropic-documented pattern and Google's examples are compatible with it.
- The swap acceptance test (same result whichever order the two pictures are named in) is the right gate: engines are order-sensitive, so it measures whether labels alone are enough.

**What it misses:**
1. **Two numbering spaces collide** [design correction]. Every vendor that states a rule numbers by **position in the request** (BFL, Qwen, Wan, the Ideogram host; OpenAI and Gemini examples). A request that calls the first picture "图2" ("第一张是图2，第二张是图1") contradicts that convention and invites exactly the identity mix-up the paper and vendors warn about. Keep conversation labels between the owner and the chat model; at the adapter, **renumber mechanically** to 图1…图N in sending order and rewrite the labels in the prompt by string replacement (the labels are unique tokens, so this is deterministic). Interleaved engines also get the positional label before each picture.
2. **Order means nothing to the owner, not to the engine** [design correction]. The adapter should place pictures on purpose: the picture whose framing and unchanged parts are kept goes first for OpenAI (mask/markup, size), FLUX ("base image first", ratio), Grok and Midjourney-like engines (ratio), and last for Qwen/Wan (ratio). The one optional field revision 3 already has («和图N一样的比例») can carry this hint; it stays invisible to the owner and is not a "primary picture" in the product.
3. **The owner cannot see the labels** [design correction]. Mainstream chat assistants show no numbers; people count within the message they are looking at ("第二张" = second tile of that album). The chat model must resolve the owner's ordinals relative to the message he means (the draft's `list_pictures` already returns "第 2 张，共 3 张"), never as conversation-wide numbers. Tools that do use labels show them to the person (Runway's tags and IMG_1, Kling's @Image chips).
4. **The person's own ways of pointing** [common practice]:
   - **Quote a picture** — WeChat's long-press 引用 (since 7.0.9, 2019 [WX-QUOTE]); 豆包画布's 引用 into the input. Allow quoting **one tile** of an album, so "this one" is exact.
   - **Tap/open a picture and type** — ChatGPT, Gemini, Canva, 豆包画布: the opened picture is the one changed.
   - **Circle an area** — ChatGPT Comment, Meta markup, Seedream boxes, WeChat's 涂鸦 before sending ("画圈圈或者标记箭头" [WX-EDIT]). Send the circled copy **and** the clean original as two labelled pictures and say in words "图2 是图1 画了红圈的样子" — Google's documented pattern; use `markup` (OpenAI, first image) or `bbox_list` (Wan, any image) only where the adapter supports it.
   - **"这张 / 刚才那张"** — the newest relevant picture (the owner's latest upload or the Agent's latest result), stated afterwards in the reply.
5. **Show, don't ask** [common practice + Haiyo rule "seamless over confirmation"]. After drawing, the result card lists thumbnails of the pictures used (no "primary" mark), so a wrong pick is visible and redone in one message, instead of a confirmation before drawing.

**Closest to how people already point in WeChat-like chats:** long-press a picture → 引用 → one sentence; or send a few pictures and say "第二张的裙子穿到第一张的人身上", counted within that message; or doodle a circle on the picture before sending. Haiyo should accept all three and turn each into the same labels.

---

## Sources (all read 2026-12-09)

| Id | Source | Kind |
|---|---|---|
| C-HELP | ChatGPT Help, Images in ChatGPT — https://help.openai.com/en/articles/11084440 ("Updated: 7 days ago") | official help |
| O-EDIT | OpenAI API reference, Create image edit — https://developers.openai.com/api/reference/resources/images/methods/edit | official doc |
| O-GUIDE | OpenAI, Image generation guide — https://developers.openai.com/api/docs/guides/image-generation (read in two passes) | official doc |
| O-PROMPT | OpenAI, Image prompting (GPT-Image-2.6 / 2.5 guides) — https://developers.openai.com/api/docs/guides/image-prompting (first 100k of 143k characters) | official doc |
| O-HIFI | OpenAI Cookbook, Generate images with high input fidelity (archived, `gpt-image-1`) — https://developers.openai.com/cookbook/examples/generate_images_with_high_input_fidelity | official, archived |
| O-TOOL | OpenAI, Responses image generation tool — https://developers.openai.com/api/docs/guides/tools-image-generation | official doc |
| G-API | Gemini API, Nano Banana image generation — https://aistudio.google.com/docs/image-generation (328k characters, read in four passes) | official doc |
| G-UND | Gemini API, Image understanding — https://aistudio.google.com/docs/image-understanding | official doc |
| G-APP | Gemini Apps Help, create and edit images — https://support.google.com/gemini/answer/14286560 | official help |
| A-VIS | Claude docs, Vision — https://platform.claude.com/docs/en/build-with-claude/vision | official doc |
| DB-SOHU | 搜狐, 豆包工作上线"创作画布" (2026-10-10) — https://www.sohu.com/a/1085799393_119778 | media |
| DB-163 | 网易, 实测豆包工作无限画布 (2026-10-16) — https://www.163.com/dy/article/L9BQKSFU05568H7Y.html | media test |
| DB-VE | 火山引擎开发者社区, 豆包超能创意2.0 (author 程序员X小鹿, no date) — https://developer.volcengine.com/articles/7536557223271792649 | third-party |
| JM-40 | 火山引擎, 即梦AI-图片生成4.0-产品介绍 (updated 2026-08-24) — https://docs.volcengine.com/docs/jimeng-ai/jimeng-ai-image-generation-40-product-introduction | official doc |
| JM-BIGO | bigolab, 即梦AI怎么用 (2026-10-11) — https://bigolab.com/guides/1605-jimeng-ai-how-to | third-party guide |
| SD-50P | ByteDance Seed, Seedream 5.0 Pro 发布 (2026-07-08) — https://seed.bytedance.com/zh/blog/beyond-generation-it-understands-design-introducing-seedream-5-0-pro (first 100k of 220k characters) | vendor blog |
| SD-API | 火山方舟, 图片生成 API — https://docs.volcengine.com/docs/82379/1541523 (first 100k of 110k characters) | official doc |
| QW-API | 阿里云百炼, 千问图像编辑 API — https://help.aliyun.com/zh/model-studio/qwen-image-edit-api (update date blank) | official doc |
| QW-PLAT | 千问开放平台, 图像编辑 — https://platform.qianwenai.com/docs/developer-guides/image-generation/image-editing (seen as a full search excerpt, not opened) | official doc, excerpt |
| QW-36KR | 36氪, Qwen-Image-2.0实测 (2026-02-12) — https://eu.36kr.com/zh/p/3678894987670280 | media test |
| WAN | 阿里云百炼, 图像编辑-万相2.5至2.7 — https://help.aliyun.com/zh/model-studio/wan-image-edit | official doc |
| YB | 凤凰网/IT之家, 腾讯混元图像3.0图生图模型发布 (2026-01-26) — https://i.ifeng.com/c/8qE792UyhjF | media |
| META | Meta Newsroom, Introducing Muse Image (2026-07-07, updated 07-10) — https://about.fb.com/news/2026/07/introducing-muse-image/ | vendor |
| GROK-NEWS | xAI, Grok Imagine Image 2 (2026-08-07) — https://grok.com/news/grok-imagine-image-2 | vendor |
| GROK-API | xAI docs, Multi-image editing — https://docs.grok.com/developers/model-capabilities/images/multi-image-editing | official doc |
| MJ-OREF | Midjourney docs, Omni Reference — https://docs.midjourney.com/hc/en-us/articles/36285124473997-Omni-Reference | official doc |
| MJ-EDIT | Midjourney docs, Edit Model — https://docs.midjourney.com/hc/en-us/articles/48495453462797-Edit-Model | official doc |
| AD-FF | Adobe Help, Match image composition to reference image (updated 2026-06-16) — https://helpx.adobe.com/firefly/web/work-with-images/generate-images/match-image-composition-to-reference-image.html | official help |
| AD-STYLE | Adobe Help, Reference images for styling — https://helpx.adobe.com/ee/firefly/web/work-with-images/generate-images/reference-images-for-styling.html (search excerpt only) | official help, excerpt |
| AD-PS | Adobe Help, Customize generative AI results with reference images in Photoshop on the web (updated 2025-10-29) — https://helpx.adobe.com/photoshop/web/edit-images/retouch/customize-generative-ai-results-with-reference-images.html | official help |
| CANVA | Canva Help, Using Magic Edit — https://www.canva.com/help/using-magic-edit/ | official help |
| KREA | Krea docs, Krea 1 — https://www.krea.ai/docs/user-guide/features/krea-1 | official doc |
| FP | Magnific (formerly Freepik), How to use the AI Image Generator — https://www.magnific.com/ai/docs/your-first-ai-image (scraped summary; "+ Add" wording from search excerpt of https://www.freepik.com/ai/docs/composition) | official help, partial |
| LEO | Leonardo API, Generate Images Using Image Guidance — https://docs.leonardo.ai/docs/generate-images-using-image-guidance | official doc |
| IDEO | Ideogram API, Generate (v3, legacy) — https://developer.ideogram.ai/api-reference/api-reference/generate-v3 | official doc |
| IDEO-RW | Runware, Ideogram 4.6 reference editing — https://runware.ai/docs/models/ideogram-4-6/guides/reference-editing | third-party host |
| RECRAFT | Recraft API, Recraft V4 Styles — https://www.recraft.ai/docs/api-reference/models/recraft-v4-styles.md | official doc |
| BFL-K | Black Forest Labs, Kontext image editing — https://docs.bfl.ai/kontext/kontext_image_editing | official doc |
| BFL-MR | Black Forest Labs, Prompting: multi-reference editing — https://docs.bfl.ai/guides/prompting_editing_multi_reference | official doc |
| BFL-COMP | Black Forest Labs, Multi-image compositing — https://docs.bfl.ai/guides/usecases_editing_multi_image_compositing | official doc |
| RW-HELP | Runway Help, Creating with Gen-4 Image References — https://help.runwayml.com/hc/en-us/articles/40042718905875 | official help |
| RW-API | Runway API, Getting started — https://docs.dev.runwayml.com/guides/using-the-api/ | official doc |
| KL-O1 | Kling, Video O1 user guide (2025-12-15) — https://kling.ai/quickstart/klingai-video-o1-user-guide | official guide |
| KL-3 | Kling blog, Video 3.0 omni reference workflows (2026-06-29) — https://kling.ai/blog/kling-video-3-omni-reference-workflows-multi-element | vendor blog |
| SDC | BytePlus ModelArk, Seedance 2.5 — https://docs.byteplus.com/docs/en/modelark/seedance-2-5.md (first 100k of 185k characters) | official doc |
| PIKA | RunComfy / ComfyUI listings of Pikascenes — https://www.runcomfy.com/models/pika/pikascenes, https://docs.comfy.org/built-in-nodes/api-node/video/pika/pika-scenes (search excerpts only) | third-party, not verified |
| STAB | AWS Bedrock, Stability AI Image Services — https://docs.aws.amazon.com/bedrock/latest/userguide/stable-image-services.html | official (via AWS) |
| ARXIV | Xu et al., Towards Generalized Multi-Image Editing for Unified Multimodal Models (2026-01-09) — https://arxiv.org/abs/2601.05572v1 | research |
| WX-QUOTE | 少数派 on WeChat 7.0.9 引用 — https://sspai.com/post/58017 (2019; search excerpt only) | media, old |
| WX-EDIT | 爱范儿 on WeChat picture editing (涂鸦 for circling) — https://www.ifanr.com/app/1123119 (search excerpt only; article from about 2018) | media, old |

Haiyo files read: `docs/design/2026-12-09-pictures-see-pictures.md` (§1.2, §2, Revision 3), `docs/research/2026-12-09-image-editing-apis.md`.

## Not verified

- Kimi, 元宝 and the 千问 app: how (or whether) a user designates one of several pictures.
- 即梦's older typed reference modes (主体 / 人物长相 / 风格 / 边缘轮廓 / 景深 / 人物姿势) on a current page; whether 即梦 shows numbers on uploaded thumbnails.
- Whether Kling and Seedance number `@Image1…` by upload order (consistent with examples, not stated).
- Pika's and Meitu/醒图's current multi-picture flows.
- Whether ChatGPT and Gemini app follow-ups default to the latest picture (implied, not stated).
- Whether WeChat today allows quoting a single picture of an album (sources are from 2018–2019).
- Whether gpt-image-2.x still favours the first input beyond mask/markup (the fidelity note is from an archived `gpt-image-1` page).
