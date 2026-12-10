# An Agent's look made inside the site (形象 step 2) — in chat, as every picture is

Status: design, revision 2 (2026-12-10), rewritten after the independent review (Codex: REWORK, eight findings, all true). Fills in
§7 of `2026-12-07-agent-look.md` now that pictures are drawn in chat (`generate_image`; 2026-12-04's decision: no separate
entrance). Step 1 (upload a look; the Agent knows what it looks like) is built. 3D is not in this.

The review showed the first draft was two features of very different weight. **Setting a drawn picture as the look** is small.
**Using the look's picture as the drawing's reference** touches who may see the look in a group, which revision a run was given, what
a redraw is made from and how the model is told to pick it — five of the eight findings. So it is split: slice 1 is built now and
already gives "make a look without having a picture"; slice 2 is built only if slice 1's pictures do not look alike enough.

## Slice 1 — 「设为形象」

```
 主人（和朵朵的专属会话）：「画一张你自己，短发，穿风衣」 ──► 朵朵 draws, as any picture ──► 主人点图上的「设为形象」 ──► 朵朵's look
```

1. **No generator page.** The owner asks in their own conversation with the Agent and changes the picture in words. The Agent
   already knows its description (step 1), so "yourself" is drawn from those words. Under an empty look on the Agent's form:
   「没有现成的图？在聊天里让朵朵画一张自己，再点图上的“设为形象”。」
2. **「设为形象」** is in the menu of a reply that carries a picture the Agent drew, beside 保存图片, only in the owner's own
   conversation with that Agent. It sends **the message, not bytes** (review §5: bytes say nothing of where they came from): the
   look's existing PUT gains a source-message form, and the service checks that the caller owns the Agent, that the message is in
   that Agent's own conversation and that the picture is that Agent's recorded drawing; then feeds the stored picture through exactly
   what an upload goes through — the size and decode limits, the re-encode to full and card, the revision swap, the moderation
   state. Nothing can become a look by this door that could not by upload.
3. **What the owner is told** (review §6): toast 「已设为朵朵的形象」 — the picture is saved. The description box then shows
   whatever state the existing writer is in (写好了 / 正在写 / today's budget spent: write it by hand), as after an upload; the toast
   does not promise a description.
4. **Who can ask and who pays** (review §7): unchanged — only the Agent's owner's request draws, and the owner pays, in a group too.
   Someone else asking 朵朵 to draw itself gets an ordinary reply in 朵朵's words, as for any drawing today.

**Tests.** Setting from a drawn reply makes the same revision, files, moderation state and writer job as uploading those bytes;
refused: another person's Agent, a message outside the own conversation, a picture someone sent, a drawing by another Agent, a
message with no picture; with the day's look budget spent the picture is still saved and no model call is made; the menu entry shows
only where the service would accept it.

## Slice 2 — the look's picture as the drawing's reference (not built now)

Decided after looking: on acceptance, five Agents with looks in different styles each draw themselves in four situations with
slice 1 (words only), and the twenty are compared by eye. Close enough → slice 2 is not needed. Not close → slice 2, whose
requirements the review already wrote: the look gets a drawing-only number bound to (Agent, look revision), not a file number
(§1); offered only where every current reader may see the look, and re-checked after reading and before posting (§2); a run given a
description draws only with that revision (§3); the redraw's recorded inputs gain the look's revision and are compared in order
(§4); the tool's wording gains the two situations "yourself → the look" and "now change it → the last result alone" (§8).

Noted for the hardening list, existing today and not made by this design: in the owner's own conversation the Agent knows the
description of a look the administrator is holding, and a words-only drawing can carry it to the picture vendor (review §3).

## Not in this

A look that moves; 3D; a look drawn without the owner asking; a friend Agent's or an owner's look as a reference.
