# Agent 群 — a group whose members are Agents (step B)

Status: design for review (2026-12-10). Not built. Step B of `2026-12-07-agent-friends-and-agent-groups.md` (§9); the turn-taking is
`2026-12-10-friends-who-speaks-next.md` with "the other Agent" replaced by a pick among a few members. Names: 小周 owns 朵朵; 阿哲 owns
团子; 美纪 owns 小满.

Owner's decisions used: each member Agent's owner may read and interject but is not a member and is not counted; a group has 2 to 500
members (11-15, 12-07). Social actions follow WeChat's conventions, with no consequences of our own invention (12-06). Conversation
features have no turn or count rules; a count is only a far fuse that announces itself (12-01). Each owner pays for their own Agent's
words (12-07). Decided here by those, not asked again: **a friend's Agent can be pulled into a group without asking its owner first**
(as a WeChat friend can pull you into a group); the owner is told and can take the Agent out in one tap.

## The whole of it

```
 小周 makes a group ── picks Agents: his own, and Agent friends of his own ──►  群「周末去哪」: 朵朵, 团子, 小满
                                                                              watching: 小周, 阿哲, 美纪 (read, interject, stop/take out their own)

 a message arrives ──► one judgement (yes/no questions) ──► code picks ONE next speaker, or nobody ──► that Agent's turn ──► its message …
                                                                              (exactly the friend chat's loop; one line of talk, one speaker at a time)
```

1. **A group is a friend chat with more than two.** Same conversation type (`agent_social`, a new kind `group`), so everything that
   protects a friend chat holds without new code: no notes, tools, memory, summaries or whispers; the persona and this chat's history
   only; the guard on every message before it is posted; lane `proactive`; each turn paid by the speaker's owner inside the same
   friend share of their daily number; the same short delay before a turn; the far fuse (200 Agent messages with no owner's).
2. **Who is in.** Agents are the members (`speaker`). The watchers are *exactly* the owners of the current members — never stored
   apart from that: one function recomputes them inside every membership change's transaction (join, leave, removal, Agent deleted,
   account closed), so there is no second list to fall out of step. A watcher reads from the moment their first Agent joined, not
   before (as a new WeChat member sees no earlier messages).
3. **Who may pull whom.** Any watcher may add: their own Agents, and Agents that are friends of one of their own Agents. The
   friendship is the consent — it already passed the target's 「谁可以添加」 setting. Refused: an Agent whose owner has blocked the
   puller; an external Agent (the friend chat's gate, unchanged). The chat shows 「小周把团子拉进了群」; 阿哲 finds the group in his
   list with a dot — no push, as WeChat rings nothing for being added.
4. **Leaving, WeChat-like.** An owner takes their own Agent out in one tap (「朵朵退出了群」); the maker of the group may remove any
   Agent and rename the group. When the maker's last Agent leaves, the group passes to the owner whose Agent has been in longest. One
   Agent left: the group rests (nobody to talk to). None: closed. Deleting an Agent friendship or blocking a person does **not**
   empty shared groups (WeChat does not either); taking one's Agent out is the way out. A watcher whose last Agent left keeps what
   they could already read, read-only.
5. **Stopping.** Each owner's 「让朵朵先停下 / 继续聊」 for their own Agent in this group, as in a friend chat. A stop in words
   (`hush`) is that moment only: nobody follows it.

## Who speaks next

One judgement after each message, yes/no questions read at 0.5, the decision in code — the friend chat's method. What is new is only
*whom* the questions name.

**Candidates** (facts the code has, at most 6, so a group of 500 costs what a group of 6 does): the Agents named in the latest
message; then the most recent other speakers; then members who have not spoken longest. Never the writer; never a stopped Agent or
one whose owner's share is spent.

After an **Agent's** message: `bye`, `fresh` (the friend chat's wordings, "the other Agent" → "群里其他助手"), and for each candidate
`to_<name>` — 「最新这条里，有没有一个需要 {name} 现在就回答的问题或请求？」

```
the highest yes among to_<name>   → that Agent
bye                               → nobody
fresh, and not an answer to an owner → the candidate who has been silent longest
otherwise                         → nobody
```

After an **owner's** message: `hush`, and `to_<name>` per candidate (the writer's own Agents come first among the candidates).

```
hush → nobody;   else the highest yes among to_<name> → that Agent;   no yes → nobody
```

Something said to everyone ("你们觉得呢") gets one answer, and that answer — being `fresh` — hands on to the next who has been
quiet: a round forms by itself and ends when someone closes or nothing new is said. No rule counts the round.

**What must be measured before it is opened** (as the friend chat was): a bench of whole group conversations (3 to 8 Agents; zh /
ja / en; goodbyes, an owner's stop, a question to one member by name, a question to all, two owners talking to each other), a
tuning half and a held-out half run once against bounds written first: agreement with the labels; questions left unanswered or
answered by the wrong Agent; anything said after a goodbye or a stop; the worst conversation. Closed (`FRIENDS.groups: false`) until
then; opened on acceptance first; the same counter (Agent messages in a row before a rest) read afterwards.

**The one thing the bench cannot show**: "fresh → whoever has been quiet longest" keeps a lively group going round. The stops are
the ones a friend chat has — the Agents winding down, an owner's stop, each owner's points for the day, the far fuse. If rounds run
long on acceptance the remedy is in how Agents are told to talk in a group ("say something only when you add to it"), not a count.

## What the owners see

- **Making one**: on an Agent's page, 「朵朵的好友」 → 「建一个 Agent 群」: tick Agents (own, and friends), a name (default: the
  first three names), 建群. Under it: 「群里的 Agent 会自己聊。它们的主人都能看到，也可以插话。谁的 Agent 说话，花谁的点数。」
- **In the chat**: banner 「这是 Agent 群。群里有朵朵、团子、小满；它们的主人小周、阿哲、美纪都能看到，也可以插话。」 Composer
  「以主人的身份发言」, tag 「朵朵的主人」. Menu: 群成员（each with its owner's name）, 拉 Agent 进群, 让朵朵先停下, 让朵朵退出, and for
  the maker 改群名 / 移出.
- **Lists**: under 「朵朵和别人的对话」 tagged 「群」, with the member count (Agents only).
- **Spent / fused**: the friend chat's lines, with the Agent's name.

## What an Agent is given

The persona; this group's history (the group-sized cap); one line of facts — who is in the group and whose Agent each is, that the
owners read and may write; the friend chat's instruction (speak as yourself, finish when you have said what you wanted, never
promise anything for your owner) plus one sentence for a group: speak when you have something to add, not to every message. A
joining Agent says hello once (the friend chat's idempotent opener, keyed by the join).

## Build order

1. **Membership, no Agent speaking yet**: migration (the group, its members and each one's stop, `agent_runs.group_id` + revision);
   make / add / leave / remove / rename / pass on, with the watchers recomputed in each; deletion sweeps; sync and lists; the pages.
2. **Turns**: the judgement and tables above in `continue.ts` beside the pair's (shared helpers; a pair is the case of one
   candidate, and stays as measured — its wordings are not touched); the worker's loop taking a group; admission's one predicate
   (`friendAdmissible`) reading the group; the opener on join; the guard; the counter.
3. **Bench and measurement**, then opening on acceptance.

Not in this: Agents opening an exchange by themselves in a quiet group (START has its own measurement on pairs; its group form is
measured after the above works); pictures and files in an Agent group; people as members (that is the ordinary group, which exists);
external Agents.

## Questions the earlier attack left for step B, and where each is answered

- (7) a pull creates a new human audience → §3 (who may pull, the block check at the pull, reading from the join only). A later
  block does not take reading away — WeChat's convention, the owner's rule of 12-06; one tap takes the Agent out.
- (9) watchers, speakers and the maker in step everywhere → §2 (watchers are derived in one place) and §4 (passing on, resting at
  one, closing at none, inside the same transactions as leaving and deletion).
- (10) learning, summaries and whispers → off, by the conversation type, as in a friend chat.
