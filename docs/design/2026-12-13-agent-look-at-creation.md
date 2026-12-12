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
message number, so reserve zero for this one picture (migration 128, greeting only, attempt one). Real numbers start at one.
The owner may leave while the server works. The page shows the Agent already created, drawing or uploading, then the picture
and a way into chat. It reads the owner's Agent route immediately, then every two seconds while drawing. A lost read
offers a check, never another drawing. With neither choice the form opens chat as before.

## Creating in conversation

An empty persona starts the usual interview. Only confirming the first card (persona version zero to one) leaves a pending
offer, only with pictures and no prior look. A later proposal, a profile edit and clearing a look cannot start it again.
Give the confirmation reply the fact that the Agent has no picture and the price, and ask for one question in the newly
confirmed voice. No example sentence. The confirmation has no drawing tool. If no confirmation reply could be queued,
the next ordinary reply to the owner in this conversation can carry the offer. Record its actual posted sequence number
in the same transaction. The one row per Agent survives reconnects. No timer, no follow-up. Show the price beside the question.

Only the very next owner text in that conversation can answer the offer. Silence runs nothing. A topic change, an older
quote, another message, a retry, a redraw, a changed price or any intervening look gives no authority to set one.
For this turn alone generate_image requires as_look. The Agent sets it true for explicit agreement to making and setting
the portrait, false for a separate picture request. This keeps the decision in its own language and uses the usual ledger.
Before spending, read the posted offer and check the pairing. The site judge must also find agreement from both messages
(at least 0.8, a conservative choice yet to be calibrated). An error gives no permission. Without a judge only a short
affirmative in Chinese, Japanese or English qualifies. This can miss a yes with details. No second invitation or charge.
A refusal changes the subject naturally. The offer is spent even if the owner never responds.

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
is still in chat and paid for. Point to 设为形象 there. None undoes creation. To change one's mind later, draw again
and choose 设为形象, or replace or remove in 编辑.

## Three objections

1. Could an unrelated picture go public? Only the priced request or the single paired, affirmative turn can bind its
   own run. No file references in a portrait, no setting from a group, a later drawing or the model's prose.
2. What if the process dies after charging? The posted picture is the receipt. Recovery copies that same picture,
   never calls the vendor again. A late copy cannot undo an owner's edit.
3. What if a model ignores the instruction? Never impersonate the Agent or pretend a picture succeeded. The page has
   a failure path and chat and 编辑 still work. Real-model checks should include a refusal and a change of subject.

No new generator, image reference, gallery, avatar change, switch, new price or promise of visual consistency.
