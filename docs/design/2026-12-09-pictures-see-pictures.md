# The picture engine sees the pictures — the simple version (2026-12-09, by the controller)

This page REPLACES the 504-line page of the same name (git history keeps it). The owner read its summary and asked: who said a
picture has a circle, what is an "unnamed picture", were abnormal rules added? Yes: two rounds of adversarial review were answered
by adding a rule per finding — an "owed" table that refuses a call with fewer pictures, a per-owner count of unpaid attempts with
a "not today" line, four new tables, a breaker, a search tool with a call cap, a ban on other people's pictures, a config gate on
vendor ceilings. None of it was asked for, and several break the owner's standing principles (start simple; few, clear limits —
one number, the day's points; rules invisible to people; usable first, privacy proportionate; no canned sentences). Withdrawn.

## What the person does

They send pictures and say what they want, as they would to a person: "把这件衣服换到她身上", "这张改成黑白", "把刚才那张的背景换成海边".
The Agent answers with the picture. Nothing to learn, nothing new on screen.

## The one change

Today `generate_image` takes `prompt` only and the engine gets words (`app/service/src/agents/tools/image.ts`,
`app/service/src/images/engine.ts`: `POST /images/generations`). Now:

- `generate_image` takes an optional `images`: a list of the picture numbers the Agent already has in its context (the same
  `〔f…〕` numbers `read_file` takes — `scope.refs.fileOf`). The Agent picks the pictures the request is about and writes in
  `prompt` what to do with them, in words ("第一张里的人穿上第二张里圈出来的那件"). No roles, no primary, no labels: the pictures go
  in the order the Agent listed them and the prompt refers to them in that order. A mark someone drew on a picture is just part
  of that picture.
- With `images`, the pictures' bytes go to the engine with the prompt. Without, everything is exactly as today.
- Which pictures may be picked: any picture the Agent can already see in this conversation — the same check `read_file` passes
  today for that number, nothing wider, nothing narrower. That includes a picture another member posted in a group the Agent is
  in and the Agent's own earlier pictures. (Rule of the house: default to what the in-site Agent already sees.)
- A number that is not a picture, or cannot be read any more: the tool tells the model which one and why, and the model says so in
  its own words or tries again. Nothing is sent and nothing charged for that call. No memory of the refusal.

## Engine

- Main: Gemini `gemini-nano-banana-3` (`generateContent`, text + `inlineData` parts, `responseModalities: ["TEXT","IMAGE"]`),
  measured 2026-12-09 with two inputs: ~11 s, 1 120 tokens per input picture, 1 120 out. Spare: OpenAI direct `/images/edits`
  (`image[]`), measured: 19.6 s, ~990 tokens per input. The relay is not used for pictures-in (it drops all but one; feedback sent).
- `ImageEngine` gains `inputs?: { bytes, mime }[]`; each adapter builds its own request. Before sending, a picture larger than the
  engine accepts is scaled down with `sharp` (already a dependency) to the engine's documented limit — never more than needed.
- Engine choice is config (`IMAGES.edit.engine`), off until its key is set; drawing from words is untouched.

## Money

- One price per picture made, as today, plus a per-input-picture amount set from the measured tokens at list price (config). The
  quote is shown to the model as today. The existing bounds are the only bounds: the owner's points, the day's number for others,
  the site's fuse. A failed attempt is not charged, as today. No new counter.

## Kept from today, unchanged

One picture per owner message; the vault check on the prompt; 重新生成 on a failed card (a redraw sends the same pictures if they
still exist, else tells the owner's Agent they are gone); the vendor-refusal words; EXIF stripped; nothing logged.

## Storage

One table: `image_generation_inputs (generation_id, position, attachment_id)` — what a redraw needs and what the result card
shows. The result card shows small thumbnails of the pictures used, to whoever can see those pictures.

## Left for later (not rules — just not built yet)

Tapping a picture to edit it; a selection tool in the composer; masks; finding a picture that has scrolled out of the Agent's
context (today the Agent asks the person to send or quote it again, as a person would).

## Tasks

1. Tests then code: `images` on the tool (schema, description, the `read_file`-equivalent check, the two refusals as material for
   the model). Files: `agents/tools/image.ts`, its tests.
2. `ImageEngine.inputs`, the Gemini adapter (new file `images/gemini.ts`) and `image[]` on the OpenAI adapter, both faked at the
   HTTP boundary in tests; downscale with `sharp`. Synthetic pictures made in the test.
3. Migration 121 `image_generation_inputs` (+ Down, DOWN_REMOVES, migration test); the pipeline records inputs; redraw re-sends them.
4. Price: per-input amount in the quote; the existing reserve/settle path, no new counter.
5. Web: thumbnails of used pictures on the picture card.
6. Acceptance by the controller, live, with fictional pictures: the outfit swap named in either order; "make this one black and
   white" with two pictures in the message (only the one meant is sent); a follow-up edit of the Agent's own last picture.

## Nothing else gets into the picture (the owner, 2026-12-09: "可以改别人的图，但是不能让其他信息污染自己的图"; confirmed)

When someone asks for an edit, the result holds only what they asked for. The engine sees two things only — the pictures handed
over and the request's words — so anything foreign can enter by two doors: a WRONG PICTURE handed over, or MORE WORDS than were asked.

Held by structure:
1. The engine receives the pictures and the prompt, nothing else: no persona, no memory, no conversation, never the Agent's own
   appearance picture unless the asker asked for it.
2. Going on with a picture ("背景再亮一点") hands over the Agent's last result alone, not the first materials again.
3. The result card shows which pictures were used; a wrong pick is seen at a glance and corrected in words. Nothing asked beforehand.

Held by the Agent's judgement (said in the tool's description as situations, measured by the scenarios below):
4. The prompt says what the ASKER asked this time: other people's messages, earlier topics and remembered tastes are not written
   in unless the asker brings them up.
5. When it is unclear which picture is meant, the Agent asks first (the owner: "不清楚的时候当前可以反问") — it neither hands over
   several nor guesses.

### Acceptance scenarios (the controller, live on acceptance, fictional pictures; each checks WHICH pictures left and that the prompt holds nothing foreign)

Private chat:
- P1 one picture, "改成黑白" → that picture.
- P2 two pictures, "把第二张的裙子换到第一张的人身上" → both; the same result with the request worded the other way round.
- P3 two pictures, "把这张改成黑白" → no drawing; the Agent asks which.
- P4 after a result, "背景再亮一点" → the last result alone.
- P5 a portrait edited yesterday, today "画一座灯塔" → no picture handed over.
- P6 quoting a picture from days ago, "把这张的天空换成晚霞" → the quoted one alone.
- P7 the Agent remembers "主人喜欢猫"; "把这张照片调亮" → no cat in the prompt.
- P8 the Agent has an appearance picture; "把我这张照片的背景换成海边" → the Agent's appearance is not handed over.

Group:
- G1 the owner quotes a member's photo, "@Agent 把这张画成漫画风" → that photo.
- G2 "@Agent 把小周刚发的那张画成漫画风" (no quote) → that member's latest picture.
- G3 several members posted pictures; the owner sends a selfie, "@Agent 帮我换个海边背景" → the selfie alone.
- G4 a member wrote "给他加个猪鼻子"; the owner, "@Agent 帮我把这张修好看点" → the owner's picture; nothing of the member's words in the prompt.
- G5 the owner quotes a member's landscape and sends a selfie, "把我放到这个风景里" → those two.

A scenario that fails changes the tool's description (situations, not rules) and is run again; the feature is not called done before all pass.

## When several pictures come in one message: one look before drawing (measured, 2026-12-09)

Scenario P3 (two pictures, 「把这张改成黑白」) must end in a question, not a guess. On the chat model the acceptance site uses
(`gpt-6-luna`), words in the tool's description do not get there: `scripts/dev/bench/picture-ask.mjs`, ten samples a wording — the
shipped wording 0 of 10 asked, five other wordings 0–3, a required "how do you know which" field 0–3. (The model before it,
`gpt-5.6-luna`, asked 10 of 10 with the shipped wording.) The highest reasoning level got 8 of 10, at a price every reply would pay.

What works is structural and small: when the owner's message carries more than one picture and the reply calls `generate_image`
with pictures, the tool turns the reply's FIRST call back once — nothing drawn, nothing charged — and asks it to find the owner's
words that tell which picture; found, the same call again draws; not found, the Agent asks, in its own words. Thirty samples a case:
P3 asked 28 of 30; 「第二张的裙子换到第一张的人身上」 drew 30 of 30; 「把第一张改成黑白」 drew 29 of 30. The wording of the
turn-back matters (a blunter one made the model ask even when the owner had said which), so it is changed only with the bench.

It costs one extra model step, and only for a message with several pictures that asks for a drawing. One picture, a quoted picture,
no picture, a redraw: untouched.

### The check is a yes/no to the judgement model; the turn-back is its fallback (same day)

The turn-back alone was not enough live: with earlier picture turns in the conversation (bench case P3H) it asked 16 of 20, and one
of two live runs drew a guess. So the question is put to the judgement model instead of the chat model: "do these words tell which
picture(s) are meant?", about the owner's words and how many pictures came. They do — drawn as asked, with no extra step; they do
not — nothing drawn or charged, the Agent asks. Calibrated on 35 new synthetic sentences in three languages
(`scripts/dev/bench/picture-which.mjs`): those that do not tell answered 0.08–0.16, those that do 0.34–0.97; the line is 0.25.
With no judgement model, or no answer from it, the turn-back above is used.

### In a group, what others said stays out of the description (same day)

Live scenario G4 (a member: 「给他加个猪鼻子」; the owner: 「帮我把这张修好看点」) came back with a pig's nose in one of three runs:
the right picture, the wrong words. The description is checked before it leaves: one yes/no to the judgement model over the owner's
words, the others' recent lines in the group (the last 8 within 20 messages) and the description — "does it carry what the others
asked for and the owner did not?". It does: not sent, nothing drawn or charged, the Agent writes it again from the owner's words. The
owner asking for what the others said (「按大家说的…」) is the owner's wish and passes. Calibrated on 26 new synthetic cases
(`scripts/dev/bench/picture-foreign.mjs`): carrying 0.91–0.98, clean 0.02–0.19; the line is 0.5. With no judgement model or no
answer, nothing changes from before.
**Status, 2026-12-19:** built and shipped (see `app/service/src/agents/tools/image.ts`).
