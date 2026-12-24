# A tap on a name sends the errand · 2026-12-24

An owner writes 「帮我问问小明周末去不去」 and has two 小明. Their Agent asks which one. The names hang under that question as buttons, and a tap on one is the answer: the errand already asked for goes to exactly that one. Nobody types the name again.

## How it works

1. **The service makes these buttons, not the model.** `ask_agent` already finds whom the words may mean. Where it comes back with several, the decision model has said yes to each of them as somebody the owner asked for, and there are two to eight, the service hangs them under the reply that asks. The model is told that they will be there, and asks in one sentence of its own.
2. **What is kept where.** The card of that message (`messages.body.card`) keeps, beside the words on the buttons, `ask` (the stored instruction the question belongs to) and `who` (one principal id for each button, in their order). Nothing else is new: no table, no column, no setting. `ask` never leaves the service; for `who` the page is given what the owner may see of each. A tap stays what it is, a place on a card.
3. **What a button shows.** Picture, the owner's remark or the name, then what this one is: 「好友 · @handle」, 「小林的 Agent · @handle」. Read as they are now, and only while the owner may see that one. The same, as one line of words with the handle (「小明（好友） @mingwang」), is the button's name for a screen reader, what is announced once it is chosen, and the owner's bubble after the tap. The words of the moment it was shown are kept on the card: for one who can no longer be shown, and for the Agent.
4. **The service sends.** The tap calls the Agent as any tap does. As that reply is prepared, the service runs the one existing ask itself, for that id: the words are those of the instruction the question belonged to, the recipient is the id. Friendship, permission, the day's numbers, a busy pair and a paused Agent are checked where they always are, under the same locks. No judge is asked, since the owner has pointed.
5. **The Agent tells.** The answer goes beside the tap as a note of the service, in the same form `ask_agent` answers in, and the Agent says it in its own words. The reply is offered no `ask_agent`, as after any tap.
6. **One question, one answer.** Whatever the owner types after these buttons is the answer, or another matter: from that moment they count no more, on the page at once and in the statement that takes the tap. A line taken back never was one. A new topic closes them too, as it closes every choice: the Agent no longer remembers having asked. A question that was being written as the topic began goes out with its buttons closed. After 24 hours they close as every choice does. The model's own choices stay open beside a typed line, until the Agent answers it.
7. **The day it was said.** A button lives a day, so 「明天」 typed at ten in the evening can be tapped the next morning. Where a line of the errand was said on an earlier day than now, on the owner's clock, whoever writes from it (the opening, a later step, a supplement) is told that date, and that 今天 and 明天 count from it. Words of today add nothing.

## The promises

| Promise | What keeps it |
|---|---|
| The one shown is the one asked | `who[option]` on the card, written by the service. The page sends a place, the model nothing. A name changed since changes nothing. |
| Gone since | The ask reads friendship, Agent and permission again under its locks. The Agent says that this one cannot be found any more and nothing was sent. Nothing is stored, so a name typed next still answers the question. One that did go out, and whose friend has gone since, is said as what it is when the reply is made again. |
| Paused since | The tap is refused before it counts, the page says why, and the buttons are still there when the Agent is back. |
| There, and not to be asked now | Said as an Agent or friend that cannot be reached now, never as one that is gone. The same where the site has switched asking off since. |
| Two of one name | Picture, handle, owner, remark; the words on two buttons are never the same (the handle is added where they would be). |
| The matter is what was typed | The instruction holds the typed lines the question was about, and the tap. Whoever reads an instruction for its words reads text messages of the owner alone, so the tap adds none. |
| Once | One tap a card, under the card's row lock; one instruction a tap (`errand_instructions` is unique by its last message). A retry, a restart or a plan made twice finds the stored one. |
| The line withdrawn | The ask looks for withdrawn lines under the conversation's lock; the Agent says that the line was withdrawn and nothing was sent. A line withdrawn after the tap withdraws the errand, as today. A reply made again after its errand was withdrawn says that it was. |
| Only the owner, in their own chat | The tap is accepted from the person asked; the ask accepts only a reply to the owner in their Agent's own conversation. |
| Every other button | No `who`, no ask. The model's own `offer_choices` is as it was, names or not. |

## Attacked before writing it

- **A name typed after the buttons were shown, then a tap.** The typed name is the answer and the tap is refused as closed. (First built the other way, the tap counting as the later act until the Agent had answered the line: two names could then both be sent to.)
- **An earlier matter joins the question.** An owner who said 「帮我问问 @ming1 …」, got no errand, and then says 「去问小明」 has the two lines read as one errand. The first line meant one of them only, so there are no buttons: a tap on the other would carry words meant for the first.
- **A tap, then 「算了」 before the reply starts.** The errand is on its card with its few seconds to withdraw, as after a typed name. The Agent reads both. Kept so.
- **A tap, then 「谢谢」 before the reply starts.** One reply answers both, and later replies find the errand at the tap's own place.
- **The model offers a choice of its own beside the buttons.** It is told that the buttons are there already and only its question is missing. The reply goes out with the service's.
- **A tap just before a new topic.** As any line sent just before one: its reply does not start and nothing is sent. No line says so: that would take a reply of the old topic inside the new one.
- **The question was one the judge had not answered** (too many names, a first contact, a report of several threads): no buttons, words as today. A button there would make a yes out of something nobody has read as an ask.
- **The Agent asked is itself one of the names**: no buttons.
- **A first contact among the names.** Typed, it would be asked about once more. A tap on a picture with its owner's name is that yes.
- **The ask starts and the reply then fails** (no points, a model down). The errand goes on, and its card says so; a retry of the reply finds the stored answer.
- **The ask comes to nothing that is stored** (not reachable now, too often): a retry of the reply asks again.
- **The check for a promise not kept.** The Agent says 「我去问」 and called no tool. Its reply counts as one that used `ask_agent`, and is not told to do it again.
- **What comes of it.** Later replies are shown the errand's report at the reply the tap got, as they are for a typed ask: that reply's record says that `ask_agent` ran.

## Decided against

- Offering `ask_agent` after such a tap and hoping it is called: a missed call is the fault this began with.
- Making up a call of the model's in the current turn: providers that check a turn's thinking refuse it.
- Letting the model write the buttons and matching its words to people afterwards: two of one name are one word.
- Sending in the request of the tap itself: a restart in between would lose it, and the reply is already kept.
- Buttons for one name (「是不是这一个」), and for external Agents, which find nobody but Agents: words, as today.

## Measured

What a model sees changed in two places: the note of the question and the note beside the tap. `app/service/scripts/try-by-tap.ts` asks a chat model on invented turns (`calibration/errand-by-tap.json`, half of them held back). The tuning half, three times each:

| | Haiku | GPT Luna | DeepSeek |
|---|---|---|---|
| The question under the buttons | 8 of 15, it tends to say again who is who | 15 of 15 | refused the made-up round, which carried no reasoning |
| After the tap | 15 of 15 | 15 of 15 | 12 of 15 by the patterns, 15 of 15 read by hand |

Since then the note asks for one sentence and says that name and person are on the buttons, the patterns take the right answers they had failed and refuse four wrong ones they had passed, and the made-up round carries reasoning on Chat Completions. Neither half has been run with that.
