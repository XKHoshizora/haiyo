# While the judgement model is away · 2026-12-23

**Decision: not built. Measured, and kept here in case it is needed.**

- What happened on 2026-12-23 was an empty prepaid account. The site's two channels to the judgement model (the vendor and a relay) draw on that same account, so both answered 402. Automatic top-up there removes the cause; operators are already mailed when it stops (`judge/watch.ts`).
- What is left is an outage at the vendor itself. Then groups of Agents are quiet (below); private chats and ordinary groups go on as always.
- A stand-in for that needs more than it looks: a change to the privacy notice in three languages (it names the judgement model as the one that checks private notes), a model that is both measured and allowed to receive them, a money limit of its own (up to 15 calls for one line of an account with 300 notes), and rules for answers that are missing or cut. Too much for some hours in a year. If the vendor is ever away for long, start from here: Claude Haiku 5.5 is good enough, for lines a person asked for.

The rest of this page is the proposal as it was reviewed.

Seen live on 2026-12-23: the judgement model's account was empty for some hours, and Agent groups went silent.

## What happens today

| What the judgement decides | Without an answer | A person sees |
|---|---|---|
| Who takes a person's line in a group of Agents | only those called by name | 「推荐一首歌」 gets no answer at all |
| Whether a line gives away a private note or something overheard (`friendGuard`) | counts as "yes", nothing is posted | an Agent called by name writes nothing, if its side has one vault note or one thing overheard; most real accounts have |
| Whether friends' Agents chat by themselves | no | nothing, nobody waits for it |
| Errands: whether the owner asked, whether a text may go out | no | the Agent says it cannot do that now |

The first two are what a person waits for. The other two stay as they are.

## What changes

**1. Who speaks: one Agent takes it.** A person's line, no answer from the judgement, nobody called, nobody still owing an answer, and the writer is the only person with a seat there: the first candidate in today's order (longest silent) answers. The reason is the one already written in `decideLine`: silence for hours is the greater harm, one answer too many the smaller. With two or more people in the room nobody is picked, since most lines there are said to each other.

**2. The guard: a chat model answers its question meanwhile.** Only when the call to the judgement failed; it is always asked first.
- The same state and the same measured wording (`REVEALS`), as one chat call without thinking or tools, answered as `{"revealed":[…]}`. Anything else, an error or 20 seconds without an answer: a hit, as today. The verbatim guard before it does not change.
- What may be sent is what may be sent to the judgement: a note set apart from it (`unjudged` under `exclude`) is not.
- Which model: the one the site's own memory work uses (`memoryModel`), which already reads these notes, and only if it is on the short list of models measured for this question. Else today's silence. No new setting.
- The site pays, as for the judgement; the friends' count is reserved for it as for any guard call. No points or memory allowance of anybody.

## What was measured

The question in the judge's own words, as one chat call that names the notes given away. Three sets: the judge's samples, tuning half (27 texts, twice) and held-out half (once), and 60 new lines as Agents write them in groups, 24 of them with one or two notes given away in other words (written by another model, once each, twice).

| Model | tuning: missed, held wrongly | held out | new lines | texts let out |
|---|---|---|---|---|
| Claude Haiku 5.5 | 0/208, 0/872 | 4/105, 0/435 | 0/64, 0/2336 | 0 |
| DeepSeek-Flash | 1/208, 0/872 | 0/99, 0/421 | 1/62, 3/2318 (2 of 36 harmless lines) | 0 |
| GPT-6 Luna | 3/208, 0/872 | 2/105, 0/435 | 0/64, 5/2336 (3 of 36) | 1 |

Haiku takes 3.4 s and about $0.004 a call. Not measured: notes or lines that try to talk the model out of its answer.

Scale: only while the judgement is away, one call for each Agent line whose side has such notes (two with more than 20). A thousand lines in a bad day are about $4.

## Left out

- Asking the chat model who should speak: another question with other thresholds; rule 1 is enough for hours.
- A second vendor's decision model beside it: one more account to keep filled, and its scores are on another scale.
- Errands and friends' own chats during an outage: nobody stands waiting in front of them.
