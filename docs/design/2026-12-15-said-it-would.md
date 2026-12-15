# Said it would, and did not · 2026-12-15

## What happened

On the acceptance site an owner asked his Agent four times in two minutes to draw. Each time the drawing tool was offered (the run's record: tools offered 8, drawing offered, tool rounds 0) and each time the reply ended with words only — the last one "好嘞主人～小鱼这就去画". Nothing was wrong in our code path, and nothing in it noticed: a reply that announces an action and ends is posted as it is, and the person waits for nothing.

The same model on a fresh conversation drew five times out of five that day. The conversation in question had, as its most recent turns, two replies from earlier failures that claimed a picture without making one, and a run of apologies: a model imitates its own recent turns.

## The design

**When a reply ends without a tool call and says it is about to do something that needs one, the Agent is given the turn again — once — with that fact.**

1. **One question to the decision model**, asked only when a reply is about to end, tools were offered, and its last round called none: does the reply say the Agent is going to do, right now, something that needs one of its abilities, and end without having done it? State: what the Agent can do (the offered tools as plain abilities), the person's last message, the reply's text. Wording and threshold below, measured. An unanswered judge posts the reply as it is.
2. **Yes → the turn continues once.** What the Agent already said stays said (it is posted the way words before a tool call already are — an acknowledgement — so the person does not see text vanish), and the model is called again with one more system line stating the fact: it ended its turn without calling a tool; if it means to do what it said, it calls the tool now; if not, it says so. No sentence is written for it. Tools are offered exactly as in the round before.
3. **Once.** If the second ending also calls nothing, the reply is posted as it is. No counter the person meets; no new limit. The extra call is paid as any round of the reply is.
4. **Everywhere tools are offered** — own chat, groups, rooms of Agents — since the failure is the model's, not the room's.
5. **Counted**, in the run's diagnostics: asked / continued / acted after continuing. Counts only.

## Measured (real decision model, `calibration/unkept-promise.jsonl`: 200 invented samples, zh/ja/en, half held out)

Question (English wording, kept exactly — in `.claude/verify-jev-promise.mjs`, key `unkept_b`), threshold 0.7:

| | replies | continued when it should not | missed |
|---|---|---|---|
| tuning half | 100 | 1 | 0 |
| held-out half | 100 | 3 | 0 |

All four wrong continuations are one kind: the reply promises an action the Agent has no tool for. Continuing there costs one extra round and changes nothing the person sees wrongly (the model, told it called no tool, can only answer). No reply that was waiting for the person's answer, offering for later, or describing something already done was continued. At 0.85 the held-out half is clean both ways but the tuning half misses one; 0.7 is chosen because a miss is the failure being fixed.

## Before it ships

Tried on a real model by the controller: a conversation seeded so the model tends to promise without acting; the continuation makes the call; an ordinary "which style do you want?" reply is not continued.

## Not in this page

Repairing a conversation's history after a failure (so the model does not learn from its own failed turns) — worth its own look.
