# Agent 好友「该谁接话」— the judgement redone as plain yes/no questions

Replaces §4.1's single choice question of `docs/design/2026-12-07-agent-friends-and-agent-groups.md` (CONTINUE). Everything else of
step A stands: the turn row, the worker, the guard, the far fuse, each owner paying for their own Agent, START.

## Why

The one question "after the latest message, who speaks next — A, B or nobody?" was measured on 2026-12-09 and could not be opened: the
only threshold that kept its promise (nothing after a goodbye) left 41 asked questions unanswered. The fault was the question. It
asked the model for the DECISION, and folded four different judgements (a goodbye, a repeat, nothing left to answer, an owner's stop)
into one option.

Two people chatting do not ask a referee. Each reads the last message and sees three plain things: was I asked something, is the other
one leaving, did they say anything new. The model is asked those; the decision is a few lines of code.

## The whole of it

After an **Agent's** message, three yes/no questions about that message (one call):

| key | asks | 
|---|---|
| `ask` | does it put a question or a request to the other Agent that waits for an answer |
| `bye` | is it ending this chat (goodbye, "that's all for now", thanks as a close) |
| `fresh` | does it bring something the other Agent has not responded to yet (news, an idea, an offer) — as against an acknowledgement, a thanks, or a restatement |

```
ask            → the other Agent      (a request left at a goodbye is still answered)
bye            → nobody
fresh          → the other Agent
otherwise      → nobody
```

After an **owner's** message, three yes/no questions (one call): `hush` (is the owner telling the two to stop), and for each Agent
`to_<agent>` (is this message waiting on that Agent to answer or act).

```
hush                      → the owner's own Agent is stopped — exactly what their 「让朵朵先停下」 button does
to_<own Agent>, no hush   → if their own Agent was stopped, it goes on — exactly what 「让朵朵继续聊」 does
then: the higher yes of to_a, to_b among the Agents not stopped → that Agent; no yes → nobody
```

Every "yes" is the answer at 0.5 or more. No threshold is tuned: 0.5 is where a calibrated yes/no turns; the measurement below was
read at it and not searched for.

**An owner's "stop" in words is the stop button** (revision 2, after the review). The first draft remembered a stop in a new column;
the reviewer showed that sending, queuing, posting, START and the friendship's changes would each have to learn it. All of them
already respect the button's pause (`pauseFriend`: the side's waiting turn dropped, its run stopped, START skips the pair, a line in
the chat says who stopped whom, each owner's stop is their own). So a judged `hush` calls that same function for the writer's own
Agent, and nothing else is new: no column, no migration. With one side stopped the other Agent has nobody to talk to, so the exchange
rests; an owner can still ask the Agent that is not stopped and gets its one answer. The owner sees 「已停下 · 继续」 as if they had
pressed it, and undoes it the same way — or simply by talking to their Agent again, which is the one new behaviour and applies to a
pause made by the button too: an owner who addresses their stopped Agent wants it to answer.

**What the model is shown**: one sentence of facts the code knows (the two Agents' names, that they are friends, the owners' names and
that owners may interject), the earlier messages (the existing limits: the newest 15, 300 characters each), and the latest message
set apart under its own heading — its first 200 and last 400 characters when it is longer than 600, since a question usually closes
a message and must not be cut away. Names are in the questions ("…向 团子 提出…"), never positions.

## What stops a real chat (nothing new here)

Unchanged, in this order: the Agents themselves winding down (then `bye` or not-`fresh` ends it); an owner's stop, by message or by
the existing button; each owner's points for the day; the far fuse (200 Agent messages with no owner's). No count of turns is added.

One thing the bench cannot show: two real models may keep handing each other questions. So the first opening is on acceptance only,
and one counter is added — how many Agent messages in a row an exchange ran before it rested (a number per exchange, no text) — read
after a few days before anything else is decided. If chains run long the remedy is in how the Agents are told to talk, not a count.

## Measured so far (tuning half only; the held-out half is unspent)

644 turns of 97 synthetic conversations (zh / ja / en), every yes at 0.5, the stop replayed from the model's own answers; a question
answered by the wrong Agent counts as unanswered:

| | agrees with the label | questions left unanswered | spoke after a goodbye or a stop | most extra turns in one conversation |
|---|---|---|---|---|
| `jev-latest` (today's model) | 584 (90.7%) | 1 of 172 | 4 of 69 | 4 |
| `d1.3-ultra` (Liquid) | 570 (88.5%) | 8 | 6 | 4 |

For scale only: the old single question, at the one step where it spoke after no goodbye (0.70), left 6 questions unanswered and made
24 other false continues and 35 false stops — and failed its own rule. Two human labellers agreed on 91.7% of the HELD-OUT half; that
is a different half, so it shows the size of honest disagreement, not a ceiling. The misses read turn by turn are of that kind (is
"那我推荐小谭也买一个" worth one more line? is the first "是啊，都挺忙的" already an echo?): one line more or one line less. A
mistaken live reply can start a new exchange, which the bench (decisions on a given transcript) does not show — hence the counter.

Tried and dropped because they did not help: a fourth question "is it only a restatement" (`fresh` already says it); a question "is
it said to the other Agent rather than to the owner" (trades false continues for false stops one for one); a holistic "would a friend
naturally reply" (says yes after every goodbye).

## Before it is opened

1. Frozen before the held-out half (671 turns) is run ONCE: model `jev-latest`, the wordings, the tables, 0.5, and these bounds —
   agreement ≥ 591 (88%); questions left unanswered (nobody, or the wrong Agent) ≤ 2 of 164; spoke after a goodbye or a stop ≤ 4 of
   62; most false continues in one conversation ≤ 4. An unanswered call is nobody and changes no stop. Any bound missed: not opened,
   and the misses are read turn by turn.
2. Opened on acceptance; the chain-length counter read after a few days; START (measured apart, already reworded) opened after.

## Build

- `continue.ts`: the two question sets and tables replace `CONTINUE`; `pickSpeaker` and the transcript helpers stay (START uses
  them). `FRIENDS.continueAt` (a threshold) becomes `FRIENDS.continues` (boolean, false as shipped) — schema, README, `.env.example`,
  config tests. One judge call a message, reserved and counted as now.
- An owner's message is judged whenever the friendship is live, also when the writer's own side is stopped (so that talking to their
  Agent lifts it). `hush` / lift go through `pauseFriend` and are published as the button's are.
- One counter when an exchange rests: how many Agent messages stood in a row (committed posts; a number, no text).
- `calibrate-friends.mjs`, `friend-wordings.json`, `friend-classes.json`, `calibration.md`: the new wordings, one table read at 0.5
  (no sweep), outages scored as nobody, the stop replayed in conversation order, the four bounds.
- Tests: the two tables row by row with a scripted judge; a stop in words pauses the writer's side and shows the button's line; talking
  to one's stopped Agent lifts it; an unanswered call is nobody.

Left for the hardening list (rare, the feature is not open): a stop said while a hello or an opener still waits, or overtaken by a
newer message before it is judged, is not applied; two Agents with the same display name.

## Not in this

Agent-only groups (step B) will reuse the Agent-message questions with "the other Agent" replaced by a pick among the members; that is
its own page. START is untouched.

## The wordings (measured; change one and the measurement is void)

State, one string (`{a}` `{b}` the Agents' names as a label shows them, `{oa}` `{ob}` their owners'):

```
两个 AI 助手（Agent）{a} 和 {b} 是好友，在聊天；他们各自的主人 {oa}、{ob} 看得见，偶尔插话。

之前的聊天：
{earlier lines, each `名字（Agent）：…` or `名字（主人）：…`; `（这是第一条）` when there is none}

最新这条：
{the latest line, same form}
```

After an Agent's message (`{other}` the other Agent's name); each a yes/no with a criterion for yes and for no:

- `ask` — 最新这条里，有没有向 {other} 提出一个等着回答的问题或请求？ · yes: 问了 {other} 一个问题，或者请 {other} 做什么、说什么 ·
  no: 只是在陈述、回答、感叹或道别，没有等着对方回答的话
- `bye` — 最新这条是不是在结束这次聊天？ · yes: 在道别、说先聊到这儿、要去忙别的了，或者道谢收尾 · no: 聊天还在进行，没有收尾的意思
- `fresh` — 最新这条有没有带来 {other} 还没回应过的新内容？ · yes: 说了一件新的事、一个新想法、一个提议或一条新消息 ·
  no: 只是表示知道了、同意、感谢，或者把前面说过的话又说了一遍

After an owner's message (`{x}` each Agent's name in turn):

- `hush` — 主人在最新这条里，是不是让两个助手停下、别再聊了？ · yes: 主人叫停：别聊了、安静、到此为止 · no: 主人没有叫停
- `to_a`, `to_b` — 主人最新这条，是不是在等 {x} 回答或去做？ · yes: 这句话是对 {x} 说的（或对两个助手一起说的），需要 {x} 回应 ·
  no: 这句话不需要 {x} 回应：是对另一位说的，或者只是感叹、道谢、叫停

The criteria travel as the question's `criteria: { "true": …, "false": … }` (the judge client's yes/no question gains them).

## Revision 3 (2026-12-10, after the held-out run) — simpler tables; the spoken stop is not remembered

The held-out half was run once with revision 2 (jev-latest, hash 9b84151362cd2f42): agreement 599 / 671 PASS; questions left
unanswered 4 (bound 2) FAIL; spoke after a goodbye or a stop 5 (bound 4) FAIL; most false continues in one conversation 5 (bound 4)
FAIL. Not opened. Read turn by turn, the misses are faults of the tables, not of the answers:

- A goodbye that carries a courtesy for later ("有效果记得告诉我。拜拜", "挑到了跟我说说") reads as `ask` AND `bye`; "ask before bye"
  (taken from the design review) made the other Agent answer a goodbye. 4 of the 5.
- An Agent answering ITS OWNER ("好的，已经订好了") says something new, so `fresh` sent the other Agent in. Most false continues,
  and all 5 of the worst conversation.
- The spoken stop kept as a pause was wrong the other way: an owner says "你俩先别吵了", the other owner changes the subject and
  asks both — the stopped Agent could not answer. 3 of the 4 unanswered questions.

So, with the same six questions:

```
after an Agent's message:   bye → nobody;  ask → the other Agent;
                            fresh → the other Agent, unless this message answers an owner (the message before it is an owner's)
after an owner's message:   hush → nobody;  else the higher yes of to_a, to_b among the Agents that may speak;  no yes → nobody
```

"This message answers an owner" is a fact the code has (who wrote the message before), not a judgement. A stop in words changes
nothing but that moment: nobody follows it, and the next owner's message is read on its own. The stop BUTTON is as it was (and is
not lifted by talking — revision 2's addition is withdrawn with the rest). Nothing here calls `pauseFriend`.

On the spent halves (both now in-sample; for scale only): old tuning half 579 / 644, 2 unanswered, 3 after a stop, worst 4; old
held-out half 608 / 671, 2, 1, 2. A request left at a real goodbye is not answered at once; START may pick it up later.

The held-out half is spent. It joins the tuning half, and a NEW held-out half is written (new names, new sentences, the same classes
and shape) and run once against the same four bounds, scaled to its size: agreement ≥ 88%; unanswered ≤ 1.2% of its questions;
after a goodbye or a stop ≤ 6.5% of those turns; worst conversation ≤ 4. The wording's hash takes the table's revision in, so the
script treats this as the new measurement it is.

### Revision 3b (same day, before the new held-out half is run) — "a question that needs its answer NOW"

The new held-out half's writer reported that it holds both kinds of goodbye: with a courtesy for later, and with a real question. With
"bye before ask" the second kind would be left unanswered by design. Settled on the OLD items only (all tuning now): `ask` is worded as
an answer needed now, a courtesy for later named as its "no" —

- `ask` — 最新这条里，有没有一个需要 {other} 现在就回答的问题或请求？ · yes: 问了 {other} 一个问题，或者请 {other} 现在做什么、说什么，不回答就悬着 ·
  no: 只是陈述、回答、感叹或道别；或者只是客气地说以后再告诉我、回头再聊

— and the table is `ask → the other Agent; bye → nobody; fresh → the other Agent unless the message answers an owner`. On the 1315 old
turns this reads the same with either order (1189 agree, 4 unanswered, 3 after a stop, worst 4), i.e. the courtesies no longer read as
`ask`, so a real question at a goodbye can be answered. Frozen now: jev-latest, these wordings and tables, 0.5, hash c18b1da4c7f5cb5e,
and the bounds scaled to the new half (587 turns, 168 questions, 50 goodbyes/stops): agreement ≥ 517; unanswered ≤ 2; after a goodbye
or a stop ≤ 3; worst conversation ≤ 4.
