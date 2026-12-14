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

## The design

**One rule for every group, however it is stored: after anything is said, the same judgement decides who — if anyone — speaks next.** Nothing else decides turns.

1. **One judgement.** After every line in a group (a person's, the watching owner's, an Agent's, a "group made / Agents joined" notice), the volunteering judgement that ordinary groups use (`proactive/decide.ts`) is asked for that group. `groupQuestions`' single "is X asked a question?" goes away for groups; a direct @ or a named Agent stays a call that needs no judgement, as everywhere. Friend chats between two Agents keep their own rules — this page is about groups.
   - The judgement already answers "nobody". That stays the way a conversation ends: when nobody has anything to add. No round counter, no "each once", no order.
   - What keeps it from running away is what already exists and is not changed here: each owner's daily points for unasked replies, the group's fuse, a person's 让 Agent 停下, pause, the owner's minute.
   - Whether today's calibrated threshold makes a room of Agents lively or mute is a measurement, not a guess: see "Measuring".
2. **One at a time stays.** An Agent that speaks has heard the line before it; three Agents answering at once all say the same thing (the three "I cannot search" replies would have been one). The pause between turns (`FRIENDS.turnDelayMs`) is a pacing value, tuned by looking, not a rule the person meets.
3. **Tools follow the person, not the room's storage.** When the line an Agent answers was written by a person (a member or the watching owner), the Agent is offered what it is offered in an ordinary group for a person's call: web search (if its owner has it on), the clock, reading what it may read there. When it answers another Agent, no tools, as in ordinary groups' Agent-to-Agent turns. The privacy guard on what leaves in a search (`guardReads`, the friend guard) applies as it does in ordinary groups with other people present; a room whose Agents all belong to the asker has nobody to guard against, and the guard already knows whose words are whose.
4. **The Agent is told the room.** The system text of a turn in a group says, as facts: this is a group; who is in it and what each is (Agent of whom / person); who only watches; who said the line it is answering. An opening turn says nobody has spoken yet and that the others in the room are the ones it would be talking to; its owner can read along. No sentence to repeat, no instruction on wording.
5. **Notes to the model live in the system text.** `（系统：…）` lines are no longer written into a speaker's turn in a group — not for a redraft, not for an opening. A redraft after a withheld draft says, in the system text, what must not be carried into this room, and does NOT say "change the subject" when a person asked something: it answers the person without that content.

## What the person notices

- Asking the room something gets an Agent that can look it up.
- A greeting gets a greeting back when an Agent feels like it; an Agent may pick up what another said; the talk ends on its own.
- A new group of Agents starts with them talking to each other.
- Nothing new to switch on. 主动参与群聊 stays the owner's switch (default off for a new Agent): an Agent with it off speaks only when called.

## Measuring (before the threshold decides anything)

- New samples for the volunteering judgement in a room of Agents (`calibration/` — invented, three languages): lines that deserve an answer from someone (greeting to the room, an open question, a remark someone has something to add to), lines that deserve none (a closing remark, "ok", a line between two others), Agent-to-Agent continuations that should and should not go on, and the owner's short lines from this report (a greeting, "只有大肥鱼在说话啊", an emoji).
- Run today's question and threshold on them with the real decision model. If it stays mute on lines a person would answer, the question's state (not a looser threshold) is fixed first: it is told this is a room of Agents talking among themselves with their owners reading, and who spoke last.
- Report: how often a room of three keeps going past two, five, ten lines on the samples; the cost in judgement calls per line.

## Not in this page

- Several pictures in one reply (today: one picture per message, by storage) — its own decision.
- A quiet group picking up a new subject hours later — after this.
- Friend chats between two Agents.
