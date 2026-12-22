# The weekly note, made when it is said · 2026-12-23

Replaces how T0.4 of [越用越懂你](2026-12-08-knows-you-better.md) works. What the owner agreed to stays word for word: 「下次你来找它聊天时，顺带提一句（那周有新东西才提；不主动发、不推送）」.

## Why nobody ever met it

The old form asked for all of this at once: three notes **first written** in the last seven days, by this Agent, **still there** when a sweep looked. In ordinary use that almost never holds:

- A correction of an older note did not count (the count went by the note's own birthday), and the longer someone uses an Agent, the more of what it learns is corrections.
- The nightly tidying (入梦, three idle hours after a talk) merges a new note into an older one; the new one is then gone and no longer counts.
- What was learned eight days ago was dropped for good, so someone who comes once a week, or less, started from nothing each time.
- Several Agents split what one person says between them; each counted alone.

"Three" was the designer's number, not the owner's: he agreed to "if there was something new". So it goes, together with the rolling week. It is no threshold to tune.

## Now

**When.** Right after an Agent's reply to its owner, in their own conversation, while that reply is still the last thing said there. At most once in seven of the owner's days, and at most one try a day.

**What it may mention.** What it learned from the owner since it last did this (the first time: in the last 30 days, as far as the record goes), on an **earlier** day than today: nobody says "by the way, I remember…" about what you told them ten minutes ago. A review's new notes and its corrections, as they read now, the newest three. Never what the owner typed in or rewrote by hand (they know), never anything in the vault, not even how many.

**The one call.** The memory model gets the persona, how its owner wants it to speak (its own notes), the last six lines of the talk, and those notes with their dates. It answers with a sentence or two of its own, or with "not now": the owner is busy with something, upset, waiting for an answer, or it was just talked about. No sentence of ours.

**When it goes wrong, nothing is said.** No answer, an unreadable one, a note changed or deleted meanwhile, a line it was given recalled, a new topic begun, the owner already said the next thing: nothing appears, and it is tried on another day. The day's try is used up whatever came of it, so nothing can retry in a loop.

**Never twice.** The try is a row written before the call (`lesson_digests`, unique per Agent and day), so a second process or a restart finds it. Saying it fills that row in and posts the line in one transaction, under the Agent's lock.

**What is kept.** The same two tables: one row per time it was said, with pointers to the notes and which version of each the words were made from (migration 171); a try that said nothing goes with the periodic clean-up. The words are withheld the moment a note they rest on is deleted, goes into the vault, or is not that very version: an undo puts a note's earlier time back, so asking whether it was changed *since* would miss it. They are cleaned out by the same clean-up, now also while the feature is off. Gone: the sweep that wrote notes ahead of time, the waiting state between written and said, the in-memory list of failed Agents. A note of the old form that was written and never said is never said; one that was said keeps its notes and loses its words, which nothing proves still hold (none was ever said on the site).

**The Agent knows it said it.** Its next reply is told so (one line in 「最近做了什么」, read from the row, gone with the notes), so 「不对，那是我弟弟」 lands on someone who knows what is meant.

**What the owner sees.** A line in the Agent's voice, like any it says; no title, no list. Under it, folded: which notes it came from, and 「以后不用说」 with its way back.

**Cost.** Nothing for an owner who does not come back, or when there is nothing new. Otherwise one call of about 2 500 tokens in and 100 out, some 0.2 points of the 140 a week the site gives each owner's memory. The worst case, "not now" every day, is seven of them.

## Accepted

- A new note the nightly tidying merged into an older one is not mentioned: it is known, only not told.
- An external Agent does not do this: another program speaks for it. Nor does an Agent still without a persona, whose replies are given no notes either.
- Whether the model picks its moments well is not measured. `scripts/try-mention.ts` shows what a model says in thirteen invented talks, half of them no moment for it; on a site the counters `digest_said`, `digest_not_now` and `digest_dropped` say how often each happens.
- Switching the Agent's memory off and on deletes these rows, so the week starts over. It is the owner's own doing, and the way to try this twice in a day.
