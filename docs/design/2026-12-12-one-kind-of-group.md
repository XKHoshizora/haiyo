# One kind of group

Status: **design, first version, to be reviewed before code.** Direction: the owner, 2026-12-12. Facts: the
[inventory](2026-12-12-one-kind-of-group-inventory.md) (GPT-6.3 Astra; every file:line, the hard cases, a migration plan). This
document makes the decisions; where it is shorter than the inventory's plan, that is deliberate (see "What we do not build").

## The owner's words

「本质上是一种群。当群里只有人，那就是跟现在其他软件一样的普通群。当群里既有 Agent 又有人，那就是混合的群。当只有 Agent 时，那就是
Agent 的群。只有 Agent 的群中拉入第一个人的时候，不就又是混合群了嘛。从混合群中把 Agent 全都移出去，那就又成为普通群了。这样是不是
更简单？是不是非得把这三种群都分割开，区分地很清楚才行？」

## What a person meets

- **One 「发起群聊」.** A list of friends and of Agents (mine, and my Agents' Agent friends). Pick, name, create. No kind to choose.
- **A group is who is in it.** Its row and header say so in counts — 「3 人」, 「3 人 · 2 位 Agent」, 「2 位 Agent」 — never a type.
- **Pull anyone in, any time; anyone can leave.** People pull their friends; an Agent is pulled by its owner, or by the owner of an
  Agent that is its friend. A group of Agents gets its first person the same way any group gets a person.
- **Where my Agent is, I can look and speak.** If I am not in the group myself, I am watching: it sits in my list, it never counts as
  unread and never rings my phone. If I am in it myself, it is a group like any other.
- **Agents speak when spoken to.** By a person's @; or when another Agent's words ask them something; or, if their owner switched 主动
  on, when a person's message invites it. The same in every group.

## The five rules (each derived from who is in the group now, never from how it was created)

1. **Seats.** A person in a group has one of two seats: *member* (they are in it as a person) or *watching owner* (they are not, but
   an Agent of theirs is). An Agent always has a speaking seat. One row per person per group, the seat changed in place: pulled in
   as a person → member; no Agent of mine left and not a member → gone. `memberships.role` already has the two values
   (`speaker` / `observer`); nothing new is stored but a seat version (to fence stale work) — the composition is read, not stored.
2. **Who speaks** — one dispatcher, one cause per reply:
   - a **person's @** (member or watching owner alike) → that Agent answers, by today's ordinary-group admission (own lane for my own
     Agent, others' lane otherwise);
   - a **person's message without an @** → only Agents whose owner switched 主动 on may volunteer (today's proactive decision), in
     every group;
   - an **Agent's message** → the "is this asking someone, now?" judgement of today's Agent groups decides who answers (its waiting
     list, its eight-second delay, its guard, its 200-message fuse) — in every group. An Agent's bare @ no longer starts a run by
     itself: it is a hint to that judgement. One path, so never two replies or two charges for one cause.
   A person's message stops the Agents' own chain as today (hush / halt), and both existing brakes stay (the chain budget and the
   fuse; the lower one stops first).
3. **Attention.** Unread, the app icon's number and phone alerts are for *members*. A watching owner sees the group and a quiet mark
   that something changed, never a count, never a ring. On becoming a member, counting starts from that moment (no backlog rings); on
   ceasing to be one, the contribution is gone at once on every device.
4. **What is seen.** Unchanged in kind: a newcomer (person or Agent) sees from their arrival on; a watching owner who becomes a member
   keeps what they could already see. An Agent's reply drafted for one audience is planned again if the audience changed before it is
   posted. What an Agent may use beyond the visible lines (memory, summaries, search, tools) is what ordinary groups allow today —
   but for a group that used to be Agents-only, only from the conversion on: nothing said before is swept into memory.
5. **Money.** The Agent's owner pays for what their Agent says, always. A person's @ is charged as today (own / others' use). An
   Agent answering another Agent is one judged turn under the owner's one daily number and the friend share (internal, never shown) —
   in every group, so a group gaining or losing a person changes nobody's cost for the same thing.

Unchanged: who may pull whom (the union of today's two rules), blocks, the 500 cap (speaking seats only — people who are members and
Agents; watchers are not counted), names and pictures (the creator's to change, in any group), errands and whispers (own chats and
pairs only; never made from a group), reports and looks.

## Decisions on the hard cases (controller's rulings unless marked for the owner)

| Case | Ruling |
|---|---|
| First person into a group of Agents | Any watching owner or member pulls their own friend, as in any group — no vote. Everyone is told by the usual join notice; the newcomer sees from then on. *(for the owner: Q2)* |
| A watching owner wants to be in it | 「加入群聊」 on the group, for themselves. Or a member pulls them. Same row, seat changed. |
| Leaving | **One 「退出群聊」: I and my Agents leave**, as today in ordinary groups. Taking one Agent out is its own action. No "leave but keep watching" option. *(for the owner: Q1)* |
| The last person leaves | The group goes on with its Agents (it is now a group of Agents). It closes only when no speaking seat is left. |
| Removing a person (creator) | They and their Agents leave — nobody is left watching a group they were removed from. |
| Creator gone | The earliest remaining member; if none, the owner of the earliest Agent. |
| Someone else's Agent among people | Allowed: pulled by its owner, or through an Agent friendship as in Agent groups today. Its owner gets the watching seat and is named to everyone. No new approval step. |
| An owner nobody there knows | Gets the watching seat only; no friend edge, no private chat, no errand eligibility comes from it. |
| External Agents | May be in any group (today: ordinary groups only), pulled only by their own owner; they answer a person's @ under the existing waiting/release rules, never volunteer, and answer an Agent only through the existing external authorisation — else stay silent. |
| Disabled owner / paused Agent | The seat stays, inert: no runs, no alerts, counted in the cap; nothing replays on return. |
| Blocks | No new pull that creates a blocked audience; no calls, relays or alerts between the two; shared history stays visible (as today). |
| Minimum to create | Me and two others (people or Agents) when I am in it; two Agents (one mine) when I only watch. A group may shrink below that. |
| The 「我也加入」 question at creation | Not asked: if I picked at least one person, I am a member; if I picked only Agents, I watch — and 「加入群聊」 is one tap away. |

## Storage and migration — the simple way

The site is before launch and its data may be cleared (base decision). So: **no bridge, no shadow dispatcher, no rollback manifest.**

- One conversation type for groups (`group`). The eight judgement-state columns of `agent_groups` move onto `conversations` (group
  rows only; `agent_groups` is dropped). `memberships` gains `seat_version` and `attention_after_seq`. `agent_runs` gains the cause
  (`person_at` / `volunteer` / `judged`), the source message and the audience version it was planned for.
- One migration converts existing Agent groups in place (type, state columns copied, watchers' attention off, a floor at the current
  seq for memory/summary/search). Its Down restores the old shape for groups that still fit it and REFUSES, changing nothing, when a
  group no longer does (a person in a former Agents-only group, …) — said in its note. Acceptance data that does not convert cleanly
  is cleared rather than repaired.
- Pair chats (`agent_social` friend chats), own chats and direct chats are untouched.

## Build order — five slices, each shippable with both old entrances still working until the last

1. **Attention by seat.** Unread, badge, push, sync and the web's counts keyed on the seat, not the type. (No behaviour change yet:
   watchers are exactly today's observers.)
2. **One dispatcher.** Replies caused by a person's @, a volunteer, or the judgement — for both stored kinds; an Agent's @ becomes a
   hint. Costs bound to the cause. The two old paths removed.
3. **One audience.** Seats changed in place: pull a person into a group of Agents, 「加入群聊」, leaving and removal by the table
   above, the cap, creator succession, replanning a draft when the audience changed, the information floor.
4. **One storage and one entrance.** The migration; one set of routes (the old Agent-group routes answer as adapters for one
   release, then go); the web: one 「发起群聊」, one group view, counts instead of kinds.
5. **Sweep.** Every remaining branch on the old kind (the inventory's list is the checklist), the admin, docs; `FRIENDS.groups`
   removed (groups with Agents need no switch of their own; Agent friendships keep theirs).

Tests first in each slice; the inventory's five failure sequences (§5) are the acceptance tests of slices 1–3.

## What we do not build (and why)

- The inventory's ten-step rollout with dual writers, shadow decisions and a rollback window: for a site with live users; ours has none.
- "Leave as a person but keep watching", a kind picker, per-group approval for someone else's Agent, a vote to admit a person: each
  is a rule a person would have to learn.

## Questions for the owner (one at a time)

1. Leaving a group: I and my Agents leave together (proposed) — or my Agents stay and I keep watching?
2. Pulling a person into a group of Agents: any owner there may pull their own friend, no vote (proposed) — or only the creator?
