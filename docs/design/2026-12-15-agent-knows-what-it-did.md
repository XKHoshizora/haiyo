# An Agent knows what it has done · 2026-12-15

First of three steps of "an Agent's memory of itself" (the owner, 2026-12-13: an Agent treated as a person should know who it is, what it has said and what it has done). Order agreed: **what it did** (this page) → **how it sees itself** (a text the Agent may edit; the persona stays the owner's and wins) → **what it said**.

## Why this one first

On the acceptance site another owner's Agent came to talk to the owner's Agent; the Agent decided to ask its owner first. A minute later the owner asked it "did you just look for me?" — it searched its chat history, found nothing and said no. It did not know something it had done one minute before.

Today an Agent knows: its persona, its look, the date, style notes its owner confirmed, the summary of the chat it is in, and the last few tool calls of its own chat. Everything it did elsewhere — an errand it ran or received, a talk with a friend's Agent, a group it was pulled into, a picture it drew for someone, a note it kept — is in the database and invisible to it. Its chat search reads message text only, never those records, and (on purpose) never other rooms' words.

## The design

**Nothing new is written. The Agent is given a way to read the record of its own doings — facts, not words — and a few lines of it are always in view.**

1. **One read-only tool, `my_activity`.** Input: optionally a kind and a time range; output: a short list of things this Agent did, newest first, each one line of facts:
   - errands: it went to X's Agent for its owner / X's Agent came to it — when, state (open, waiting for the owner, over), whether it reported, and the thread it can point its owner to;
   - talks with friends' Agents and groups of Agents it spoke in — with whom, when, how many lines of its own (no text);
   - groups: joined, left, was pulled in or removed — by whom, when;
   - pictures it drew and files it wrote — for whom, where, when, the subject label it already stores;
   - what it kept or changed in memory — when, which room (the note's text only in its owner's own chat);
   - replies it gave unasked (proactive), where and when.
   Each line comes from a table that already holds it (`errands`, `errand_reports`, `agent_runs`, `image_generations`, memberships and their notices, `agent_notes`…): one query per kind, no model call, no new storage, nothing to drift.
2. **A few lines always in view.** The system text of a turn carries "recently" — at most the handful of doings since the Agent last spoke in THIS room that this room may know (see 3), each one line. So "did you just look for me?" needs no tool call. Budgeted like the other passages; empty when there is nothing.
3. **Who may hear what — decided before reading, not by asking the model.** The same event is described differently by audience, and the query takes the audience as a parameter:
   - its owner's own chat: everything above;
   - a room with other people or other owners' Agents: only what happened IN that room, plus doings whose other party is present (to X's Agent: "you and I talked on Tuesday"), never the existence of errands, friends or notes that belong to its owner and third parties;
   - an errand thread: only that errand.
   No text of anyone's messages is ever in a line: names, kinds, times, states, counts, labels the product already shows that audience.
4. **Words stay where they are.** "What it said" (step three) is not this page: the tool does not quote. In its owner's own chat a line may carry the link/ids that let the existing guarded readers (errand reports already delivered to the owner, the summary) supply words.
5. **The owner can see the same list.** The Agent's page gets a plain 「最近做了什么」 list fed by the same queries (owner audience). Progress becomes visible, and what the Agent can claim about itself is checkable by its owner.

## What the person notices

- Ask the Agent what it has been up to, or whether it did something: it knows, and can say when and with whom.
- It no longer denies an errand or a talk it just had.
- Nothing to switch on. No new limit.

## Cost and risk

- Tool: one indexed query per kind, only when called. "Recently": one small query per turn — measured before it ships on every turn; if it costs, it is computed when a doing happens (a per-Agent `last_doings` row), not per turn.
- The risk is the audience rule (3). It is the one thing the review must attack, and it gets tests per audience per kind: a third party's name must never appear in a line read in a room that party is not in.

## Open for the owner

Only one, and it can wait for step two: what to call the text an Agent writes about itself. Nothing in this page needs a decision.

## Not in this page

Step two (the Agent's own text about itself), step three (recalling its own words across rooms), and any summarising of activity by a model.

## Revised after review (Codex 6.2, REVISE, 9 items) — made smaller, not longer

The review's audience findings (a fact true between X and Y told in a room that also holds Z; an errand named before it was posted; rooms that share one storage type) all come from one sentence of point 3: "plus doings whose other party is present". It is dropped. **Step one is for the owner and the Agent's own chat with its owner, and nowhere else:**

- In the owner's own chat (and on the Agent's page): everything in point 1.
- In every other room: nothing new. What happened in that room is already in its history; what happened elsewhere is not told there. Telling X's Agent "we talked on Tuesday" belongs to step three and needs its own audience work.

This removes the audience table and the dispatch by run type: the tool and the "recently" lines exist only for a run in the Agent's own conversation answering its owner.

Taken from the review as facts for the implementer:
- Errands: an incoming one counts only once its opening was POSTED (the receiving side's card), never from the draft; "it wanted to ask me" is read from the `asks_you` delivery and its consultation, queued vs delivered by `message_id`.
- Talk in other rooms is counted from posted final messages joined to their runs (not from queued runs, not acknowledgements); "unasked" from the recorded cause.
- Pictures and files: the fact and where, without the stored subject (it holds the request's words); files by the posted attachments' visible names.
- Memory: from applied `memory_changes` (actor, room, operation), text from the surviving note under current settings; manual entries by the owner are not the Agent's doings; older than the retention of that table is simply not listed.
- "Recently" goes at the END of the request, fixed for the run, so the reusable prefix is untouched; the errands-off path makes no new statement (its fingerprints stay).
- The tool has a recognised metadata-only replay, so a reply that used it keeps its other tool traces, and rows it showed are not re-fed later.

Build order: errands and consultations (the case that started this) → talks and unasked replies → groups joined/left → pictures and files → memory changes. Measure on the way: is "did you just look for me?" answered right without a tool call; statements per turn; cached input tokens.
