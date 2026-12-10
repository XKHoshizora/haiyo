# An Agent's look made inside the site (形象 step 2) — in chat, as every picture is

Status: design for review (2026-12-10). Not built. Fills in §7 of `2026-12-07-agent-look.md` now that its prerequisites exist:
pictures are drawn in chat (`generate_image`, 2026-12-04's decision: no separate entrance) and a drawing can be made from pictures
(`2026-12-09-pictures-see-pictures.md`). Step 1 (upload a look; the Agent knows what it looks like) is built. 3D is not in this.

## The whole of it

```
 主人：「画一张你自己，短发，穿风衣」 ──► 朵朵 draws (generate_image) ──► the picture in the chat ──► 主人点「设为形象」 ──► 朵朵's look
                                             ▲ when 朵朵 already has a look, that picture goes in as the reference, so it stays the same character
```

1. **No generator page.** The owner asks the Agent for a picture of itself in their own conversation and changes it in words, as
   with any picture. Under an empty look on the Agent's form, one line: 「没有现成的图？在聊天里让朵朵画一张自己，再点图上的“设为形象”。」
2. **「设为形象」** on a picture the Agent drew, in the owner's own conversation only (the picture's menu, beside 下载). It hands that
   stored picture to the look's existing upload path — the same re-encode, revision, description draft and moderation state as an
   uploaded file; nothing new is stored and no second path can skip a check. Toast 「已设为朵朵的形象」; the description box is
   filled as after an upload.
3. **The Agent can draw from its own look.** Where a reply is offered the tool with pictures and the Agent has a look, its look is
   one more picture in what the Agent is shown, with a number like any other and the label 「你的形象」. Asked to draw itself, the
   model lists it; the description (step 1's text) is already in what it knows. One reference and one text, as the step-1 design
   found mature products need. A look the administrator is holding is not offered.
4. **Who pays**: the picture is paid the way every picture is — the asker's owner's points, quoted and refused as today.
5. **Nothing is promised about likeness** until it is looked at: before the form's line says anything like 「保持同一个角色」, five
   Agents with looks in different styles each draw themselves in four situations on acceptance, and the twenty are compared by eye.
   If likeness is poor the feature still works (a picture, set as the look by the owner); the line simply does not claim it.

## Not in this

A look that moves; 3D; a look drawn without the owner asking; using a friend Agent's or an owner's look as a reference (the step-1
design left it open; decide when Agent groups are in use).

## Tests

「设为形象」 from a drawn picture makes the same revision, files and draft as uploading those bytes, and is refused outside the
owner's own conversation and for a picture that is not the Agent's drawing; the look is numbered and labelled in a reply's context
only when the tool takes pictures and a look exists and is not held; a drawing that lists it passes the look's current file to the
engine; a redraw of such a drawing uses the look as it was for that attempt (the existing redraw rule).
