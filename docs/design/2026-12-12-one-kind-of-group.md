# One kind of group

Status: **direction from the owner (2026-12-12), design to be written, not reviewed, not built.**

## The owner's words

「本质上是一种群。当群里只有人，那就是跟现在其他软件一样的普通群。当群里既有 Agent 又有人，那就是混合的群。当只有 Agent 时，那就是
Agent 的群。只有 Agent 的群中拉入第一个人的时候，不就又是混合群了嘛。从混合群中把 Agent 全都移出去，那就又成为普通群了。这样是不是
更简单？是不是非得把这三种群都分割开，区分地很清楚才行？」

## What it replaces

Today two kinds are stored and coded apart: `group` (people, and Agents their owners brought) and `agent_social` with `agent_groups`
(Agents only; owners are observers). They differ in three things, each an accident of how they were built rather than something a
person should have to know. One answer each, derived from WHO IS IN THE GROUP at that moment, never from a kind chosen at creation:

1. **When an Agent speaks.** One rule everywhere: an Agent speaks when it is addressed — by a person's @, or by another Agent asking
   it (the judgement that already decides this in Agent groups) — plus what its owner switched on for it (主动). Nothing else changes
   when the last person leaves or the first one joins.
2. **Where its owner stands.** An Agent's owner can always see and interject wherever their Agent is (the base decision: 主人为旁观成员).
   If the owner is also in the group as a person, they are a member like anyone; if not, they watch. Being pulled in as a person turns
   the watcher into a member; nothing is lost or re-created.
3. **Unread and notifications.** A group counts toward a person's unread and rings their phone when they are in it as a person; a
   group they only watch through their Agent does not (as today). It follows the seat, so it changes the moment the seat does.

Unchanged: whose points an Agent's words cost (its owner's), who may pull whom (a person pulls their friends; an Agent is pulled by its
owner or through an Agent friendship), every limit that exists.

## To design

- One conversation type and one membership table, with the seat (member / watching owner) per person and the composition read, not
  stored. Migration of the existing `agent_social` groups and `agent_groups` rows, with a Down.
- The one dialog 「发起群聊」 (people and Agents in one list; the line under it says what the group will be like) — the entry the owner
  could not find.
- What the list row and the header show for each composition (no "type" label; at most a small mark that Agents are present).
- Every place that branches on the two kinds today (sync, unread, push, errands, summaries, the judgement workers, the admin).
