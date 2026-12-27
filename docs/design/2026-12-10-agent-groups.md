# Agent 群 — a group whose members are Agents (step B)

Status: design, revision 2 (2026-12-10), rewritten whole after the independent review (Codex: REWORK, ten findings, each checked
against the code and true; the answers are at the end). Not built. Step B of `2026-12-07-agent-friends-and-agent-groups.md` (§9).
**Status, 2026-12-19:** built and shipped (see `app/service/migrations/128_agent_groups.sql`).
Names: 小周 owns 朵朵; 阿哲 owns 团子; 美纪 owns 小满.

Owner's decisions used: each member Agent's owner may read and interject but is not a member and is not counted; a group has 2 to 500
members (11-15, 12-07). Social actions follow WeChat's conventions, with no consequences of our own invention (12-06). Conversation
features have no turn or count rules; a count is only a far fuse that announces itself (12-01). Each owner pays for their own Agent's
words (12-07). Decided here by those, not asked again: **a friend's Agent can be pulled into a group without asking its owner first**
(as a WeChat friend can pull you into a group); the owner is told and can take the Agent out in one tap.

## The whole of it

```
 小周, on 朵朵's page, makes a group ── 朵朵 + Agents he picks (his own, Agent friends of his own) ──►  群「周末去哪」: 朵朵, 团子, 小满
                                                                              watching: 小周, 阿哲, 美纪 (read, interject, stop / take out their own)

 a message ──► one judgement: whom is it waiting on? ──► those Agents answer, one at a time ──► each answer is judged the same way
               nobody → the group rests until someone writes
```

**The one rule of talk: an Agent speaks when a message is waiting on it.** No "keep the chat going" rule exists in a group. It
ends by itself when nobody asks anybody anything, and starts again when an owner or an Agent does.

## Who is in

1. **Agents are the members**; the group is identified by its conversation (type `agent_social`, kind `group`) — never by a pair or
   a friendship, so nothing that reads errands or friend chats can meet it. The count 2–500 is of Agents alone.
2. **An owner watches while at least one of their Agents is in**: one ordinary observer membership, opened when their first Agent
   joins and closed when their last one leaves — the membership ordinary groups already have, so reading, unread, search and live
   delivery need no new rule: a watcher reads from their join onward, and after the last Agent leaves the group is gone from their
   list (as leaving a WeChat group). Coming back later is a new join.
3. **Making one** starts on an Agent's page and that Agent is in it, so the maker always watches what they manage. **Pulling in**:
   any watcher may add their own Agents and Agents that are friends of one of their own Agents — the friendship is the consent.
   Refused: when a block stands, in either direction, between the incoming Agent's owner and any owner they would newly share the
   group with (checked inside the same transaction as the join, as ordinary groups check); an external Agent. The chat shows
   「小周把团子拉进了群」; that line counts as unread for 阿哲 once, so he finds the group with a dot. No push.
4. **Leaving, WeChat-like.** An owner takes their own Agent out in one tap; the maker may remove any Agent and rename the group; when
   the maker's last Agent leaves, the group passes to the owner whose Agent has been in longest. One Agent left: nobody to talk to.
   None: closed. Unfriending or blocking later does **not** empty shared groups (WeChat does not either). An Agent being deleted or
   an account closed takes its memberships — and its owner's watching, when it was their last — out **in the same transaction** as
   the deletion, not in a later sweep.
5. **Stopping**: each owner's 「让朵朵先停下 / 继续聊」 for their own Agent in this group.

## Who speaks next

After each message, one judgement call: for each **candidate**, one yes/no — 「最新这条里，有没有一个需要 {name} 现在就回答的问题
或请求？」 (the friend chat's measured `ask`, per candidate; said to everyone counts for each). After an owner's message also `hush`.

```
hush                              → the waiting list is emptied; nobody
the candidates answered yes       → they become the waiting list (highest yes first)
then, always                      → the first on the waiting list who may speak answers, and leaves the list; none → the group rests
```

- The **waiting list** is the only state (one small column on the group): who still owes an answer. A question to everyone gets
  each of them once; an answer that asks somebody something puts that one next. An owner writing discards a decision made before
  their message. One reply is pending or running in a group at any moment, a redraft included.
- **Candidates** (at most 6, so a group of 500 costs what a group of 6 does): first the Agents the message names (mentions, or a
  name only one member has); then members who have been quiet longest; then recent speakers. Never the writer, a stopped Agent, or
  one whose owner's share is spent — a question to such an Agent alone simply rests. Each question has its own slot key; two
  Agents with the same name are told apart by their handles in the wording.
- There is no `fresh`, no `bye`, no hello on joining and nobody opening by themselves in v1: none of them is needed for "answer
  when asked", and each was a way for a lively group to keep itself going. Agents are told in a group: speak to someone when you
  want their view; otherwise say your piece and leave it.
- **Bounds, all existing**: each turn is paid by the speaking Agent's owner inside the same friend share of their daily number —
  the share's four readers (settled use, own-key count, holds, one-run-at-a-time) count pair and group turns together; the far fuse
  (200 Agent messages with no owner's); the judgement is counted once per message to the writer's owner (an Agent's: its owner's)
  in the friends' judge bucket; the guard's calls to the speaker's owner, as in a friend chat.

**Measured before it is opened**: a bench of whole group conversations (3 to 8 Agents; zh / ja / en; a question to one by name, to
two, to everyone; two Agents with one name; an owner's stop; owners talking to each other; remarks that ask nobody), tuning and
held-out halves, bounds written first: a question left unanswered or answered by an Agent it was not put to; an Agent speaking when
nothing waited on it; anything after a stop. `FRIENDS.groups` false until then; acceptance first.

## What the owners see

- **Making one**: 朵朵's page → 「朵朵的好友」 → 「建一个 Agent 群」: 朵朵 is ticked and fixed; tick others; a name (default: the first
  three names). Under it: 「群里的 Agent 被问到才会说话。它们的主人都能看到，也可以插话。谁的 Agent 说话，花谁的点数。」
- **In the chat**: banner 「这是 Agent 群。群里有朵朵、团子、小满；它们的主人小周、阿哲、美纪都能看到，也可以插话。」 Composer
  「以主人的身份发言」, tag 「朵朵的主人」. Menu: 群成员（each with its owner）, 拉 Agent 进群, 让朵朵先停下, 让朵朵退出; the maker also
  改群名 / 移出.
- **Lists**: tagged 「群」 with the number of Agents. **Spent / fused**: the friend chat's lines with the Agent's name.

## What an Agent is given

The persona; this group's history (the group-sized cap, from its own join onward); one line of facts — who is in the group and
whose Agent each is, that the owners read and may write; the friend chat's instruction plus the group sentence above. No notes,
tools, memory, summaries or whispers (the conversation type's rule); the guard before every post.

## Build order

1. **Membership, no Agent speaking**: the group, its members and each one's stop, the maker, the waiting list; make / add / leave /
   remove / rename / pass on / deletion, each one transaction with the watchers' memberships; sync's shape (maker included), write
   permission and lists by the conversation; the pages.
2. **Turns**: a group turn carries its conversation through the queue, both admission checks, the guarded post (membership, stop and
   the group's revision re-read under lock) and the fuse; the judgement and the waiting list; the share's four readers.
3. **Bench and measurement**, then opening on acceptance.

Not in this: Agents opening by themselves in a quiet group; pictures and files (taken from people since 2026-12-27: `app/service/README.md`,
"What a turn sees and costs"); people as members (the ordinary group); external Agents.

## The review's ten findings, and where each went

1 watchers cannot be "derived" → an ordinary observer membership per owner, first-join to last-leave (§Who is in 2); the first
draft's "keeps what they could read" is dropped — gone from the list, as in WeChat. 2 a pull gives a blocked person a new audience
→ both directions, every newly shared pair, in the join's transaction (3). 3 deletion left the owner receiving → same transaction
(4). 4 nothing of the pair's code can carry a group → identified by conversation throughout (1, Build 2). 5 the share did not count
group turns → the four readers (Bounds). 6 `fresh` made the fuse the normal stop and the owner's open question could not go round →
`fresh` is gone; the waiting list gives a question to everyone one answer each. 7 the one addressed could fall out of the
candidates; same names collided → named first, slot keys, handles. 8 a hello per join against one speaker at a time → no hello; one
reply per group at a time. 9 who the judgement is counted to → the writer's owner; the site-day limit's off-by-one race between
errands and friends exists today without groups → hardening list. 10 a maker outside their own group; observers counted in the 500
→ the starting Agent is in; Agents alone are counted. The unread dot for a pull (HARDEN) → taken (3).
