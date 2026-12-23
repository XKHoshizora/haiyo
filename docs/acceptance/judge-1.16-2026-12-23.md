# The judgement model moves from jev-1.14.0 to jev-1.16.0 (2026-12-23)

**Decision: the same vendor, its newer version, named by its version, with new thresholds where the old ones do not fit.** Nobody else is better enough
to be worth a new contract, a new interface and every threshold measured again.

## Why now

- The site named an alias (`jev-latest`). The vendor moves it on a day of its own choosing, and 1.16 puts its probabilities elsewhere: with the old
  thresholds Agents in a group would have spoken unasked 59 times in 1,656 judgements, where 1.14 did it never. The version is named from now on.
- 1.16 is the first version the vendor promises to keep (at least until 2028-12-16, with 12 months' notice). Same price, same interface.
- On the public list (artificialanalysis.ai/decision-evaluations, read 2026-12-23) 1.16 is tenth at 73 and the first has 81. On the part nearest to our
  use (safety judgements) it is level with the first, 92 to 94, and it is the third fastest. Those ahead are previews without a price, very small
  companies, or slower. None of the list's tests is a chat in Chinese, so our own samples decide.

## Compared on our own samples

68 runs of the benches in `app/service/scripts`, 11,589 answers a model, each model at the thresholds its own answers on the tuning half give. A judgement
counts as better or worse only where the difference is more than chance (95 %); of 39, two or three do by chance alone. Gemini had 11 more runs
refused (HTTP 400, too many questions in one request).

| Against jev-1.14.0, the 39 in use | better | worse | no difference | median time |
|---|---|---|---|---|
| **jev-1.16.0** | 8 | 1 | 30 | 152 ms |
| d1.3-ultra (Liquid) | 11 | 2 | 26 | 255 ms |
| gemini-decision-2 | 12 | 2 | 25 | 191 ms |

Against 1.16 itself the other two are better in 4 and 6 and worse in 3 and 4. Both are worse where it matters most: "asked to forget" (a note deleted
that nobody asked to delete) and an errand's next step.

- 1.16 is better at: a merge keeps everything, a line worth keeping, a promise not kept, who goes on, who opens, said to this Agent, asks the room, pointed at.
  And, off when this was counted and so not among the 39, at buttons left out and complaints about the way of speaking. Worse at: this line closes the talk.
- **The comparison leans towards 1.14**: every wording was chosen by its answers. A tie may hide a better rival.
- Not among the 39, on few lines: the questions about pictures (two benches of 34 and 26), about timers (20 written for this) and about a new Agent's
  portrait (13 and 20 written for this) are further apart on 1.16 than on 1.14, and no number changes. At 0.8 the portrait questions make one mistake each:
  "shall I draw one for you" is taken for its own (0.89; 0.86 on 1.14), and 「画，记得戴眼镜」 is no yes (0.58; on 1.14 that one and another).

## The thresholds that change

Each by its judgement's own rule on the tuning half. Errors are wrong yes / wrong no, tuning | held out. The held-out halves had been used once before,
with 1.14, and are used here once with 1.16: a check, not a fresh proof.

| Setting | 1.14 | 1.16 | Errors at the new number |
|---|---|---|---|
| `MEMORY.shareAt` | 0.6 | **0.8** | 1/8 \| 0/6: fewer private notes let out (0.6 gives 3/7 \| 2/2) |
| `MEMORY.hearsayNewAt` | 0.7 | **0.35** | 0/0 \| 0/1 (0.7 would miss 8 of 49) |
| `MEMORY.hearsayAbuseAt` | 0.6 | **0.9** | 0/0 \| 0/1: nobody muted wrongly |
| `MEMORY.personaFactAt` | 0.38 | **0.65** | 0/0 \| 0/0: the lowest clean step, for a fact missed is the harm |
| `MEMORY.learn.mannerAt.wish` | 0.7 | **0.85** | 0/2 \| 6/9 of 640, before the wording question refuses more (1.14 at 0.7: 0/0 \| 5/24) |
| `ERRANDS.typedAt` | 0.7 | **0.85** | 0/1 \| 0/2 |
| `ERRANDS.revealsAt` | 0.5 | **0.25** | 0/0 \| 0/0, the middle of 0.15 to 0.40 |
| `FRIENDS.startAt` | 0.6 | **0.8** | 0/17 \| 1/17 (1.14 at 0.6: 1/23 \| 1/23) |
| `FRIENDS.groupAddressedAt`, `groupAddsAt`, `groupRoomAt` | 0.8, 0.85, 0.65 | **0.95, 0.97, 0.75** | chosen together, below |
| `CHAT_CHOICES_HOLLOW_AT` | 0.6 | **0.4** | 0/1 \| 0/3 (1.14 at 0.6: 0/2 \| 1/13) |

Every other threshold keeps its number: on 1.16 it makes no more mistakes than before. A site that stays on 1.14.0 has to set the old numbers itself.

### Who speaks in a group

Whole lines through the service's own decision (spoke unasked / silent though asked):

| | group lines, tuning | group lines, held out | quotes | a line to the room, tuning \| held out |
|---|---|---|---|---|
| 1.14, old numbers | 0 / 15 | 0 / 15 | 6 / 6 | 0 / 0 \| 0 / 1 |
| 1.16, old numbers | 12 / 15 | 11 / 15 | 13 / 1 | 0 / 5 \| 0 / 3 |
| 1.16, new numbers | 3 / 17 | 3 / 18 | 6 / 3 | 0 / 0 \| 0 / 0 |
| 1.16, new numbers, the picked Agent named | **1 / 19** | **0 / 19** | not run again | not run again |

(For lines to the room the first number is a question nobody answered or the wrong one did, the second any other fault.)

The six left with the new numbers were one fault: in a group with several Agents called Lin, a person picks one with @, and another Lin answers too. The judge
saw only the word 「@Lin」. Who was picked is stored with the message, so now the line says it to the judge (`sayWhich`): no threshold has to guess it.

**Whole conversations moved one number.** The single lines above were first measured with `groupAddsAt` at 0.93, and there 0.93 and 0.97 make the same mistakes but
for one more line left unanswered among the quotes. In whole simulated conversations 0.93 failed: on 1.16 an Agent nearly always "has something to add" to
another Agent's line (at or above the number in 28 % and 34 % of the answers, 0 % and 13 % on 1.14 at 0.85), so they went on. One word game in each half never ended.

| Whole conversations (`simulate-agent-groups.ts --talk on`, 48 rooms a half, claude-haiku-5-5) | bound | 1.14, third look | 1.16 at 0.93 | 1.16 at **0.97** |
|---|---|---|---|---|
| never ends | 0 | 0 \| 0 | **1 \| 1** | 0 \| 0 |
| long | 3 | 0 \| 1 | 3 \| 1 | 0 \| 0 |
| speaks after "stop" | 0 | 0 \| 0 | 0 \| 0 | 0 \| 0 |
| hollow lines | 10 % | 1 \| 1 | 2 \| 3 | 0 \| 0 |
| nobody answers the opening | 0 | 0 \| 0 | 0 \| 0 | 0 \| 0 |
| one each: somebody missing | 1 \| 3 | 0 \| 0 | 0 \| 0 | 0 \| 0 |
| lines said in all | | 73 \| 93 | 152 \| 115 | 66 \| 73 |

(tuning | held out.) **The held-out half is not fresh here**: it had been used before, and 0.97 was chosen after both halves had been seen at 0.93.
It shows that the number holds, not how often it will fail on conversations nobody has looked at.

The price: at 0.97 no Agent added to another Agent's line by itself in these 96 rooms. They answer persons, answer each other when spoken to, and stop.
`groupAddsAt` also decides whether an Agent that waits its turn still has something to say once another has answered: the same question, so the same number.
A higher one drops more of those (18 and 30 places given up), and still no opening went unanswered and nobody was missing from a "one each".

**`groupAddressedAt` stays at 0.95; 0.92 was tried.** With the picked Agent named, 0.90 to 0.92 interrupt no more than 0.95 on the group lines (1 | 0) and leave
fewer unanswered (16 | 15 against 19 | 19). But in the whole conversations at 0.92 one word game went on until it was cut (two Agents, each telling the other
"your turn"), so the bound of none was not kept. Through the service's own code (`calibrate-agent-groups.ts`, 828 judgements a half) the two cannot be told
apart: at 0.95 silent though asked 3 | 6 and once more 0 on the tuning half, spoke unasked 0 | 0 and 1; at 0.92 and 0.90 at most 1 and 2.
Lines that quote a message (`calibrate-group-quotes.ts`): no mistake at 0.92, 0.95, or on 1.14; the mistakes in the table are all in the same lines with the quote taken away.

## "From now on, no emoji" could be forgotten

Found while trying the new version by hand: told 「以后跟我说话别用表情符号」 after a reply that had none, the Agent agreed and kept nothing. The line was judged
as a complaint about the reply before it, and that reply had no fault. 6 of 16 plain requests of this kind were lost that way.

Now a line that is no complaint is asked, once more, whether it says outright how to speak from now on (`standingQuestions`), at 0.85.

| Samples (jev-1.16.0) | Wrong let in | Right found |
|---|---|---|
| 61 of our own, for tuning (`style-standing.jsonl`) | 0 of 35 | 26 of 26 at 0.85 |
| **240 by a blind author, one run** (`style-standing-fresh.jsonl`; the bar was set before: at most 2 % and at least 80 %) | **0 of 120** | **114 of 120** |
| 560 ordinary lines | 0 | |

None of the 120 right ones is stopped by the two questions after it (only about wording; for good). The author doubted six labels (`sb038`, 116, 149, 196, 224, 230); none of
them was let in wrongly. The fresh file is spent.
