# A look at creation (形象, 2026-12-13)

The owner's ruling extends the 7 December upload and 10 December 设为形象 designs. One picture, one description.
Two ways to ask for the **first** picture. Nobody gets a new setting.

## Creating from a profile

In Agent 档案, just under 头像, 形象 is optional. 上传形象 uses the edit picker and shrink, previews locally and can be
changed or removed. 创建 Agent sends the file only after creation, through the usual PUT. No points for uploading.
按档案生成 is available with a name, a model and any of persona, intro or field. The button chooses one drawing at
creation, visibly undoable. The final form supplies the profile. An Agent with just a name can start the interview.
Before the press and again with 创建 Agent the owner sees who pays, the site's current approximate points for one
drawing (GET /api/models, never a constant), and that the result becomes the picture others can see. No press, no request.
A change of model or price clears that choice. A site without pictures or a model without tools offers upload and says why.

The create request carries the chosen quote. It returns the Agent straight away. Only that greeting, in the owner's own
conversation, may use generate_image, words only, once, from the name, persona, intro and field. The Agent writes the visual
prompt. Keep the ordinary greeting in its own voice. No manufactured message from the owner. The greeting has no owner
message number, so reserve zero for this one picture (migration 129, greeting only, attempt one). Real numbers start at one.
The owner may leave while the server works. The page shows the Agent already created, drawing or uploading, then the picture
and a way into chat. It reads the owner's Agent route immediately, then every two seconds while drawing. A lost read
offers a check, never another drawing. With neither choice the form opens chat as before.

## Creating in conversation

An empty persona starts the usual interview. Only confirming the first card (persona version zero to one) leaves a pending
offer, only with pictures, a site judge and no prior look. Without a judge there is no invitation at all: nothing is spent
on a guess. A later proposal, a profile edit and clearing a look cannot start it again.
Give the confirmation reply the fact that the Agent has no picture and the price, and ask for one question in the newly
confirmed voice. No example sentence. The confirmation has no drawing tool. The invitation exists only once a reply
carrying it is POSTED whole and the judge reads its text as asking; then its sequence number is recorded in the same
transaction. A stopped, cut, failed or never-posted reply asked nothing, so the next ordinary reply to the owner may ask.
A reply that was told to ask and did not ends it, unless the owner asked for a picture in that turn: such a reply is told
to draw as asked and not to ask beside it, and a later reply may ask. One invitation ever per Agent. No timer, no follow-up.
Show the price beside the question only while it is open (no message of the owner's since it, no look yet).

The owner's first message after the posted question answers it, whatever the Agent said in between. Silence runs nothing.
Only the reply to that message may draw a portrait: never a retry, the owner's 重试, a redraw, another price, a new
persona or any intervening look. For that reply alone generate_image requires as_look. The Agent sets it true for explicit
agreement to making and setting the portrait, false for a separate picture request. Before spending, the site judge reads
the posted question and what the owner wrote from that first message on, and must find agreement (at least 0.8, to be
calibrated). An error gives no permission. Every later reply is told the invitation is over, so the Agent does not raise
it again; a picture the owner asks for is still drawn as any other, never set as the look. A refusal changes the subject
naturally.

## Money, delivery and recovery

Both paths use the chat picture tool and its vault check, time limit, breaker, site fuse, reservation and single capture.
The owner pays from today's allowance then balance for a posted picture, even with a personal model key. Model replies
cost what they ordinarily cost. Check funds at reservation, when other holds are known. A failed picture costs no picture
points. Description writing stays on the site's budget.
The portrait request names one run. Only its captured drawing can go through the same setLook as upload and 设为形象.
Recover a lost handoff from the ledger. Under the Agent lock, any previous look revision wins, including a removal or
takedown. The same stills, visibility, pushes, writer and editable box follow. Done means picture saved, even if writing fails.

No points → say so and offer upload or drawing in chat later. Drawing unavailable or unsupported → upload in 编辑 or
change models. Other failure or a greeting that never ran → try in chat or upload. A posted picture whose copy failed
is still in chat and paid for. Point to 设为形象 there, unless the owner set or removed a look of their own meanwhile:
then theirs stands and the page says so, with nothing to press. The page asks every two seconds for a few minutes, then
leaves the next check to 重新查看. None undoes creation. To change one's mind later, draw again
and choose 设为形象, or replace or remove in 编辑.

## Three objections

1. Could an unrelated picture go public? Only the priced request or the single paired, affirmative turn can bind its
   own run. No file references in a portrait, no setting from a group, a later drawing or the model's prose.
2. What if the process dies after charging? The posted picture is the receipt. Recovery copies that same picture,
   never calls the vendor again. A late copy cannot undo an owner's edit.
3. What if a model ignores the instruction? Never impersonate the Agent or pretend a picture succeeded. The page has
   a failure path and chat and 编辑 still work. Real-model checks should include a refusal and a change of subject.

No new generator, image reference, gallery, avatar change, switch, new price or promise of visual consistency.
