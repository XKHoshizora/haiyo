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
