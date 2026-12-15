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

## Revised 2026-12-15 (after research and review) — three layers, and the check moves AFTER the post

The owner asked whether this was the best design. It was the safety net only, designed before looking at how others do it. Research (sources in `.work/reboot-save/agy-stop.out.json`): no mature harness ships a semantic "announced but did not call" detector by default; coding harnesses force a tool every turn (unfit for chat, where most turns need none), Claude Code lets a second model block a stop with a reason (the same shape as this net), SWE-agent drops corrected mistakes from history, Manus warns that models copy repeated patterns in their context, and Anthropic's own guidance names "intent-only stops" and advises checking claims against tool results. Evidence that a model commits to its own earlier mistaken turns in context is published (arXiv 2305.13534, 2505.06120). So, in order of expected benefit:

**Layer 1 — the history is true.** A past reply of the Agent that said it would do something and did not (this net judged it so and no tool call followed), or that claimed a result its record contradicts, is never shown to the model as a clean precedent: the model-facing history carries the fact next to it, on the input side (that reply ended without the action it announced). Marked when it happens (a flag on the message, set by this net); nothing is rewritten in what people read.

**Layer 2 — said once, as a fact, where the tools are described.** The tools passage of the system text states that words do not act: a picture, a search or a file exists only when the tool was called in that reply. A fact, not an order in capitals (over-strong wording makes models over-call).

**Layer 3 — the net, moved after the post.** The review showed the first build made EVERY ordinary reply wait for the judge before it was posted (4–8 s at default timeouts), and that holding words back as an acknowledgement lost citations, stalled rooms of Agents and tangled with Stop. Changed:
- The reply is posted exactly as today, at once. Nothing waits.
- Then, for a reply that ended without a tool call where tools were offered, the judge is asked — on the POSTED text (so every guard has already run), never for errand steps, greetings or summaries, never when the owner stopped it, the points are gone, or the reply was already a repair (the copied-label regeneration and this share one repair per reply).
- Yes → the Agent gets one follow-up turn in the same conversation, started by the system the way a retry or an opening is, with the fact stated on the input side (its last reply announced an action and ended without calling a tool: call it now, or say that it will not). Its result is an ordinary new message. If that turn also calls nothing, layer 1 marks the announcing reply and nothing more happens.
- A follow-up turn is never itself checked. Required judgements (privacy guards) keep priority over this optional one when calls are short; affordability is checked before asking.
- In a room of Agents the follow-up is the same Agent finishing its own turn: it is not a new line for the turn-keeper until it posts.

What the person sees: the Agent says "这就去画", and a moment later its picture arrives as the next message — the way a person who said "wait, I'll send it" then sends it.

## Revised 2026-12-16 — how many questions this asks (the owner: "judged on every message, the number explodes with people")

What others do (the research above): no mature product asks a second model about every reply by default. Consumer chat relies on the model and its instructions; coding harnesses force a tool call each turn; the one comparable mechanism (a stop hook answered by a model) is opt-in. So layer 3 is more than the norm and has to earn its place by being small and bounded.

What it costs: one question on a short state (the person's last message, the reply, the abilities) — a few hundred input tokens; the decision model is priced per input token at $0.042 per million (docs.typesafe.ai/models, read 2026-12-16; output free). About $0.00002 a question, i.e. roughly $2 per 100 000 replies — a small fraction of a percent of what the reply itself costs. Money is not the constraint.

What was wrong: the question was counted in the friends' judge bucket (a share of the site's daily limit, 8 000 a day by default, and 1 500 an owner). Asked of every reply, it would have used that bucket up on a busy day, and Agents' chats with each other — which NEED their judgements — would have stopped for the rest of the day. Changed:
- **An optional question may only use the first half of each daily allowance** (the owner's, the friends' share, the site's total). When its half is gone it is simply not asked for the rest of the day; nothing a person sees changes, and what is needed always has the other half (`friends/judge.ts`, `OPTIONAL_PART`).
- **Asked only of a reply that called no tool at all.** That is what was measured (every sample's `tools_used_in_this_reply` was empty); a reply that did act and then ended in words is a different question nobody has measured, so it is not asked.
- Still: never before the post, one second at most, unanswered = nothing happens.

To decide whether it stays on by default: each run's record says whether it was asked, followed up and acted (`diagnostics.promise`). After real use, read the share of asked replies that were followed up; if it is tiny for the site's own models, the default can become `observe` and the net kept for the models that need it.
