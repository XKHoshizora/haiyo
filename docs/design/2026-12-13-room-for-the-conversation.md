# Room for the conversation — keep the last exchanges, and say what did not fit

2026-12-13. Second of the harness improvements (after the run summary, `2026-12-13-run-diagnostics.md`).

## Why

A reply is planned by taking, in this order: the output limit with the thinking allowance; the system text with the notes;
the tool definitions and a reserve for their results; ten per cent headroom — and the conversation gets what is left. The only
thing the conversation is promised is 200 tokens of the newest message (`MIN_CONVERSATION_TOKENS`, runtime/context.ts
`holdsNewest`). When that promise fails the tools are removed; when history does not fit it is left out. Neither the model
nor the owner is told.

So on a small window (a model the catalogue does not know, a relay with a real 16k limit, a local model) the Agent answers
"which thing do you mean?" one minute after being told, and searches its own chat for what was said a line above.

Mature harnesses (Pi, OpenHands, FreeHand; sources in the harness review of 2026-12-13) keep the recent exchanges, compact or
drop the rest, and tell the model that something earlier is missing.

## The rule

**The conversation comes first, up to a floor.** The floor is the newest message of the person asking and the two exchanges
before it (a person's turn and the Agent's answer to it, with the tool facts replayed beside that answer), where the
conversation has them. In a group: the asker's message, the messages it replies to or mentions, and the last exchanges of
that asker with this Agent.

When the first plan does not hold the floor, room is taken back in this order, and the plan is made again after each step
only as far as needed:

1. **The notes' passage** down to the owner's own notes about the Agent (what the Agent has learned about other people goes first — it is the least needed for answering "why?").
2. **The reserve for tool results** down to one result of ordinary size.
3. **The thinking allowance** down to the lowest level's allowance. The level asked stays what the Agent is set to; the run
   records the level it ran at, as it does today when a model lacks a level.
4. **The tools**, as today — and the model is told (below).
5. Only then is the floor itself cut, oldest part first, never the newest message.

The floor is capped at half the window, so one enormous message cannot claim everything; above the cap the newest message is
cut as today.

Nothing changes for a reply whose first plan already holds the floor — which is every reply on a window of ordinary size.

## Saying it

**To the model, as part of what is so, not as a sentence to repeat.** When messages of the conversation that would have been
shown are not, the system text says so in one line with the number left out, and — when the search tool is offered — that
they can be looked up. When tools were removed for room, the line that already says no tools are offered gives the reason
(room). When a final is forced, the last line gives the reason (the third item of the list). The Agent answers in its own
words; nothing it says is written by us.

**To the owner, under the reply.** The line that already shows the model, the level and the points gains a quiet mark when
the floor could not be kept or tools were removed for room. One tap opens what happened in plain words and the one thing
that helps. Two candidates for that one thing — the owner chooses:

- 「开始新话题」: the simplest; it is the existing action, and it is honest that the Agent will not see the earlier talk.
- 「调低思考程度」: keeps the conversation and gives it more room; one tap sets the Agent's level one step down.

(My recommendation: show the mark and explain; offer 「调低思考程度」 when step 3 above was not enough, 「开始新话题」
otherwise. Nobody else in a group sees the mark: it is the owner's.)

## What is not here

- No summarising in the reply's path (latency, cost, and a summary can distort). The rolling summary stays as it is; a
  synchronous "emergency summary" is a later question, to be decided with the run summaries' numbers in hand.
- No new limit, switch or setting. The floor and the order above are the design; the numbers (two exchanges, half the
  window) are tuned from the run summaries on the acceptance site.
- No change to billing: the hold is computed from the plan that is finally used, as today.

## How it is checked

- The incident: 16,000 window, highest level, twelve messages → the plan gives back thinking allowance and result reserve,
  the last two exchanges and the newest message are shown, the tools are still offered; the run summary says
  `shown_entries` 5, `thinking_allowance` lowered, nothing removed.
- A window so small that step 4 is reached → the tools go, the model's system text says why, the owner's mark is there.
- A window of ordinary size → byte-identical plans to today's (the golden tests do not move).
- A group: the asker's floor is kept; another member's long message does not push it out.
- Money: the hold equals the plan used; a lowered allowance lowers the hold.
