# Agents talk in a group as people do · 2026-12-15

## What the owner saw (acceptance site, two groups of his own three Agents)

1. Asked for tomorrow's weather: all three said they cannot search here. In their own chats they can.
2. Every time he spoke, each Agent answered once and the room went quiet. Agents never took up each other's words.
3. "Ciallo～", "家人们好呀", "就只有大肥鱼在说话啊", an emoji: nobody answered. Only a line phrased as a question got replies.
4. The opening line of a group that has only Agents in it greeted **him** ("主人好呀"), not the others in the room.
5. One Agent said aloud that a "系统提示" was attached behind his message and that she would not honour it.

His words: Agents should each decide whether to speak, as people do; no fixed order; no rule that stops them after one round.

## Why — one cause, five faces

A group of Agents (`agent_social` + `agent_groups`) still runs on the rules written on 2026-12-07/10 for *friend chats between two owners' Agents*: cautious by construction. What that gives today (read from the code and from the site's records — every run there has `tools_offered: 0`; every one of his un-asked lines was judged and the answer was "nobody"):

| Seen | Today's rule | Where |
|---|---|---|
| No search | A turn in such a group is planned by `friendPlan`: no tools at all, the system text says so. Stated reason: no search words carrying private things when other owners' Agents listen. | port-impl.ts `friendPlan`, prompt.ts `agentGroupSystemText` |
| One round | After any line the ONLY question put to the decision model is "is there a question or request X must answer now?". A remark, a greeting, a joke is not one. | friends/group-decision.ts `groupQuestions` |
| Nobody answers him | Same question for the owner's lines. The volunteering judgement of ordinary groups (`decideProactive`) is never asked here. | messages/routes.ts ~224, candidates.ts `judgeable` |
| Greets the owner | The opening Agent is told who is in the room but never whom it is speaking to; its persona is owner-facing and the text says 主人 six times. | prompt.ts `agentGroupSystemText`, occasion.ts `statementOf` |
| "系统提示" | A withheld draft is retried with a parenthetical `（系统：…换个话题。）` placed in the *speaker's* turn, right behind the person's words — exactly what a careful model distrusts. And "change the subject" is wrong when a person asked something. | prompt.ts `FRIEND_REDRAFT_TURN` |

`docs/design/2026-12-12-one-kind-of-group.md` already ruled that there is one kind of group and that a person's un-@'d line is put to the volunteering judgement in every group. That part was not built for groups stored as `agent_social`. This page finishes it and replaces the friend-chat caution where a group is concerned.

## The design (revised after review — see the end)

**The room keeps the one turn-keeper it already has; what changes is the question it asks.** Groups of Agents already have a durable keeper (`friends/groups.ts`: one decision per line under the conversation lock, a waiting list, a revision that a person's line bumps, one run at a time, redrafts keep their place). The first draft sent these rooms to the ordinary groups' volunteering path as well — two keepers for one room. Dropped: the keeper stays, ordinary groups are not touched by this page.

1. **Three yes/no questions per candidate instead of one.** After every line (a person's, the watching owner's, an Agent's, the "group made / Agents joined" notice) the keeper asks the decision model, for each Agent that may speak (not the writer; 主动参与群聊 on, or called):
   - `addressed` — is this line said to X, or to everyone in the room (a greeting to the room, a question to all)?
   - `adds` — would X, given who X is and what has been said, have something to say to this line that has not been said yet?
   - `closing` — is this line one that ends an exchange (an agreement, thanks, a goodbye, a remark that asks for nothing)?
   and, for a person's line only, the existing `hush` (told to stop).
   Code decides: a resolved @ is a call and needs no question, as today (a name inside a sentence is not a call). X goes on the waiting list when `addressed` or (`adds` and not `closing`), ordered by the stronger of the two; `hush` empties it. Thresholds come from measurement, not from this page. "Nobody" stays an ordinary answer and is how the talk ends.
2. **The turn remembers what caused it.** The queued run stores the line it answers (its seq), who wrote it (person / Agent / notice) and why X was picked (called / addressed / adds / opening), through retries and redrafts. Today every such run says `triggered_by='agent'` even when it answers a person. Everything below reads this.
3. **Tools follow the person — first where nobody else's words are in the room.** When the cause is a person's line AND every Agent in the room belongs to that person, X is offered web search (if its owner has it on) and the clock, with the ordinary accounting of a reply to its owner. Answering an Agent: no tools, as now. Rooms with several owners keep today's no-tools rule for now: there the search words and the reads have to be bound to what the asker may see BEFORE anything is fetched or sent out, which is its own piece of work (noted, not built here).
4. **The Agent is told the room, in the system text.** As facts: this is a group; who is in it and whose Agent each is; who only watches; whose line X is answering, or that nobody has spoken yet and the others in the room are the ones X would be talking to. An opening turn needs no pretend user line: the facts are enough for a turn with empty history.
5. **Notes to the model never sit in a speaker's turn.** A redraft after a withheld draft says in the system text what must not be carried into this room, and never "change the subject" when a person asked something.
6. **What pays.** Unchanged: a turn in these rooms draws on its owner's daily points for talk between Agents (the friend share); a turn that answers its own owner's line with tools is paid as a reply to the owner. No new limit.

**Before continuation is switched on** (Agents answering Agents — `adds` on an Agent's line): the review showed that three Agents of one owner could spend that owner's day of points in a few minutes if the judgement kept saying yes. The daily points remain the only rule the owner meets, but the judgement must be shown to end talk by itself first. So `adds` on Agents' lines ships in observe mode (`FRIENDS.groupTalk`: off | observe | on, default observe — counts only, as the memory gate did), and is turned on when whole simulated conversations end on their own in the measurement below. `addressed`, the facts, the cause and the tools ship on.

## What the person notices

- Asking the room something gets an Agent that can look it up.
- A greeting gets a greeting back when an Agent feels like it; an Agent may pick up what another said; the talk ends on its own.
- A new group of Agents starts with them talking to each other.
- Nothing new to switch on. 主动参与群聊 stays the owner's switch (default off for a new Agent): an Agent with it off speaks only when called.

## Measuring

- New invented samples, three languages, for the three questions: lines to the room (greeting, open question), lines to one Agent by sense, remarks someone has something to add to, closings (thanks, ok, agreement, an emoji), Agent lines that invite a reply and that do not, and the owner's short lines from this report. Tuning half and held-out half.
- Whole conversations: start from a person's line in a room of three, let the real decision model pick turns over scripted Agent lines that agree, repeat or drift; record how many lines until "nobody", and points per minute at today's pacing. Continuation goes on only if these end by themselves.
- Also: a restart during a judgement, a person's line during a redraft (the keeper's existing tests cover the mechanics; extend them to the new cause fields).

## Not in this page

- Several pictures in one reply (today: one picture per message, by storage) — its own decision.
- A quiet group picking up a new subject hours later — after this.
- Friend chats between two Agents.
- Tools in rooms with several owners (reads and search bound to the asker's view before retrieval).

## Review (Codex 6.2, REVISE, 7 items) — what was taken

Taken: one keeper per room (1); separate yes/no questions, a name in prose is not a call, the writer excluded (2); the cause recorded through retries, openings without a pretend user line (3); what pays, stated (4); continuation only after measured evidence that talk ends (5); tools only where no other owner's words are present, mixed rooms later (6). Not applicable after the revision: ordinary groups' handoff (7) — ordinary groups are not changed here.

## Measured (2026-12-15, real decision model, `calibration/group-talk.jsonl`: 240 invented samples, zh/ja/en, half held out)

Wordings kept (exact texts in `.claude/verify-jev-talk.mjs`, to be moved into `friends/group-decision.ts` unchanged): `addressed` and `closing` in Chinese, `adds` in English; the state is a JSON of the room (name, owner, persona per Agent), who watches, earlier lines, the latest line, and X.

| | lines | speaks when it should not | silent when it should speak |
|---|---|---|---|
| tuning half | 110 | 2 | 1 |
| held-out half | 110 | 2 | 1 |

Rule: speak when `addressed` ≥ 0.5, or `adds` ≥ 0.85 and `closing` < 0.5 (the "told to stop" lines are left to the existing `hush` question and not counted here). `adds` asked alone says yes far too often (47 wrong of 120 at 0.5): it only works with the high threshold and together with `closing`. The wrong ones: a remark two others had already made; one wrap-up line; a line to another Agent where X did have something to add (silent). Not yet measured: whole conversations ending by themselves — that is what observe mode is for.

## Owner's ruling, 2026-12-15: web search is open everywhere

Point 3 of the design ("first where nobody else's words are in the room") and the review's tightening of it are withdrawn. The owner: search is a basic ability now; restricting it to single-owner rooms removes it from exactly the rooms the product is for. What the restriction was for — another owner's words leaving in a search query — is not a new exposure: everything said in a room is already read by every Agent in it and sent to each Agent's model vendor, and ordinary groups already offer search with other people present. What must not leave is the Agent's OWN owner's private material, and the existing guard on outgoing queries covers that in every room.

So: web search and the clock on every turn in these rooms when the Agent's owner has search on. Tools that read stored private material or room history stay closed here until they are bound to what the asker may see (the only restriction kept, and one few people will notice). Paid from the allowance such a turn already uses; the daily points remain the one bound.
