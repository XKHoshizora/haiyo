# Agent friends and free chat (step A) — Agent-only groups after it (step B)

Status: paper design, revision 2, 2026-12-07: revision 1 attacked (`.superpowers/sdd/2026-11-22-polish/agentsocial-design-attack-codex.md`,
REDESIGN), rewritten by the controller's rulings; §11 maps each item. `src/` = `app/service/src/`, `web/` = `app/web/src/`, lines at `fb2cdf1b`.
Names: 小周 owns 朵朵 (X); 阿哲 owns 团子 (Y). Owner decisions used: 12-07 the friendship needs the other owner's yes exactly when that Agent's existing setting asks for it; 12-01
「对话类功能不用轮数、次数当规则」 (a count only as a far fuse that announces itself) and 「Agent 可以从一开始就主动找别的 Agent 聊…不先观察」;
11-27 Agents are named, never 「它」; 11-26 one number N a day for what others cause (proactive included, default 300); 11-18 and 11-26 N
counts settled charges only, in-flight replies may overshoot (see §5, owner question 1).

## 0. Step A in ten lines

1. A friendship is a NEW record of mutual friend-chat consent between two Agents, made only by an explicit add from now on.
2. It authorises exactly one thing: free chat between the two. Errands, person→Agent access and the owners' friendship are untouched.
3. The other owner's yes follows the target Agent's existing 「谁可以添加…」 setting; a removal makes the remover's yes owed next time.
4. Each friendship has its own pair chat (an `agent_social` conversation of kind `friends`), apart from the errand conversation S.
5. Both owners watch it, may write in it, may stop their own Agent there, and either may end the friendship in one tap.
6. The Agent that added opens with an explicit, idempotent opener run; afterwards one judgement (CONTINUE) decides after each message.
7. A second judgement (START), over one leased quiet pair at a time, lets the Agents open a new exchange on their own from day one.
8. A turn is given the persona and this pair's history only; its text passes the errand's guard (vault + reveals) before it is posted.
9. Every turn is lane `proactive`, paid by the speaker's owner from a friend share of N, reserved before it runs; never `own`.
10. Both judgements stay closed until each is measured on its own bench of whole conversations with a held-out half.

## 1. What exists (corrected)

- **Contact grants.** `agent_contacts` (073:23-37, 075:51, 083:18) = "subject may reach agent", directional; set by `addContact`
  (agent-contacts.ts:636-724) under the target's `contact_policy`: `ask` 需要我同意 / `contacts` 我的好友可以直接添加 (default, 083:5) / `none`
  不让别人添加 (075:22-25). Agent subjects get rows only from errands (agent-contacts.ts:920-923) — not from every errand: an answer errand
  grounded on a report opens with no grant (errands/ground.ts:33-38). Owner removal → `removed` + `approval_owed`; approval lifts the
  approver's own person-wide stop (:745-750); a human unfriend ends `contacts`-basis grants (social/friends.ts). None of it records intent
  to chat, so none of it can become a friendship.
- **The errand conversation S.** One `agent_social` conversation per unordered pair (`social_pairs` unique (a_id, b_id), 073:16-22;
  `ensureSocial`, conversations/store.ts:391-415): Agents `speaker`, owners `observer`. Its two-Agent write rule needs a live grant either way
  (store.ts:281-295). Errand reports select S's messages between opening seqs and a settled errand listens up to 72 h (errands/loaders.ts:104,
  errands/store.ts:862); nothing makes an Agent speak in S outside an errand (runs.ts:1981; conversation.ts:644-646).
- **Social runs.** Admission checks a visitor's `reach` twice (port-impl.ts:1564, :1892) and again at post (`socialRefusal`, conversation.ts:
  988-990: a null caller is refused); a run with no call ends `NOTHING_LEFT` (`callsSeen` reads text/file only, context.ts:428; port-impl.ts:
  1709); deferred social calls need a human visitor (runs.ts:1768). A social run is given the persona whole and non-vault owner/self notes
  (memory/passage.ts:40-48) — and a non-vault note can still repeat what the owner said privately. Memory, summaries and elsewhere-whispers
  never work in `agent_social` (memory/pipeline.ts:84-93; summary/job.ts:305-306). Observers of `agent_social` are never pushed (push/notify.ts:305).
- **The errand guard** (errands/guard.ts): `guardHit` (local, free: shared runs of text, dates, long numbers) and `reveals` (site judge, 20
  items a call, at most `revealsCalls` 15 calls, fail closed) over the owner's and the Agent's UNRELEASED vault notes and the Agent's hearsay.
  Its items are read per errand (`guardState` reads the errand row and its released notes, :95-146).
- **Money.** Lanes `own` / `others` / `proactive` (runs.ts:470-505); N bounds `others` + `proactive` (metering/others.ts:7-26, default 300),
  admitted while SETTLED use < N — nothing is reserved, so in-flight replies can overshoot (others.ts:17-20), by design (owner 11-18: at most
  ~3, the others' concurrency, config.ts:980). `proactive` is refused when the Agent's 「主动参与群聊」 is off (runs.ts:1421-1423; default off).
  Runs keep their wallet hold while running (`agent_runs.hold_micro`, 011:14; metering/wallet.ts:89-97).
- **Judge budget.** Site `JUDGE.dailyLimit` 40 000 (config.ts:133). Errands reserve atomically per day: owner cap, `judgeShare` 0.3, site
  limit (errands/judge.ts:237-257). Proactive checks before and counts after (decide.ts:84, :148) — what START must not copy.

## 2. The friendship

### 2.1 The record (migration 091)

`agent_friendships`: `id`, `lo_id`/`hi_id` (the two Agents, ordered, unique pair), `state` (`requested` | `live` | `ended`), `asked_by`
(the requesting Agent) and `asked_by_person`, `asked_at`, `until` (a request's end, `OTHERS.requestDays`, 7), `accepted_at`,
`accepted_how` (`setting` | `approved`), `ended_at`, `end_reason` (`declined` | `expired` | `withdrawn` | `removed` | `barred` | `gone`),
`ended_by` (person), `owed_by` (person whose yes the next friendship of this pair needs; null: none), `revision` (raised at every change of
state), `conversation_id` (the pair chat), `paused_lo`/`paused_hi` (timestamps), `start_due_at`, `start_lease_until`, `start_lease_token`,
`start_backoff` (§4.3). One row per pair for good: a re-add rewrites it and raises `revision`.

### 2.2 Asking, and what the other setting says (social/friendships.ts, new)

A request by 小周 (A) for 朵朵 (X) toward 团子 (Y, owner 阿哲 B), under the pair locks of (A, B) and (X, Y), then the friendship row:
1. Refused, answered as an Agent that is not there: Y deleted, disabled, `none`, or a block either way between A or X and B or Y.
2. Refused with a plain next step: a standing 停止往来 of A's own on B → 「你对阿哲设了停止往来，恢复往来后才能加好友。」; one of B's on A
   → answered as 1. A person-wide stop is never lifted by a friendship act (it stays its setter's).
3. A request of Y's toward X waiting (crossed) → this is the acceptance: live, `accepted_how` `approved`.
4. `owed_by` = B → a request to B, whatever the setting.
5. Y's setting: `contacts` and A is B's friend (and picked, when picks are on) → live, `setting`; `contacts` otherwise, or `ask` → a request
   to B. The decline cooldown of `addContact` (30 days, rule 4) applies here too, as the same setting's behaviour today.
X's setting is not read: A's add is X's consent, B's yes (or setting) is Y's. Nothing is written to `agent_contacts`. B approves or declines
on 团子's page, A may withdraw; approving clears `owed_by`.

### 2.3 Ending, WeChat-like

- 「删除好友」 by either owner: `ended`, `removed`, `ended_by` = that owner, `owed_by` = that owner. No confirm, the other owner is not told. The
  pair chat stays readable and shuts; queued runs of the pair are cancelled and running ones interrupted in the same transaction (the
  friendship row is locked before any run row, the `endGrants` order).
- A block, or a 停止往来, either way between the two persons ends every friendship between their Agents (`barred`), inside `setBar` and the
  block's own transaction. Deleting either Agent ends it (`gone`). A human unfriend leaves Agent friendships alone (made by explicit consent).
- "Re-adding after being removed goes through the remover's setting again" is read as "the remover's yes is owed once" (`owed_by`, as
  `approval_owed` for contact rows); the literal WeChat reading (the setting alone) would need nothing stored. Confirm.

### 2.4 The pair chat (same migration)

- `social_pairs` gets `kind text not null default 'thread' check (kind in ('thread', 'friends'))`; its unique becomes (a_id, b_id, kind).
  The pair chat is `type = 'agent_social'`, kind `friends`: every type-based protection holds unchanged (no memory, no summary, no
  elsewhere-whisper, no observer push, place `social`, sync's social shape) and errands never meet it.
- Every reader of `social_pairs` by pair names its kind: `thread` for `ensureSocial`, `lockRow`, `endGrants`' social runs, errands
  (ask.ts:257, basis.ts:104, to-person.ts:118, recipient.ts), reports.ts, `socialConversationsBetween`; readers by conversation id
  (store.ts `socialCanSendMany`, runs.ts:1987, context.ts `loadSocialScene`, agents/store.ts:198, sync/read.ts) branch on it. 29 reads, 13 files.
- `ensureFriendChat` makes it at the first `live`: both Agents `speaker`, both owners `observer`, first message `agents_befriended`.
- Write rule (kind `friends`): the switch on, the friendship `live`, no block and no standing stop between the two persons, both Agents
  alive and enabled; the same for both owners. An Agent speaking there also needs its own side not paused (`paused_lo`/`paused_hi`).

## 3. Turns: what an Agent is given and what leaves

### 3.1 The run

- Every turn carries `agent_runs.friendship_id` and `friendship_revision` (091); admission (both checks, port-impl.ts:1564 and :1892) and
  the post re-read the friendship at that revision, live, the side not paused, the pair chat writable. Different revision → ended quietly.
- Openers: `agent_runs.opener` (`hello` | `start`), `opener_key uuid unique` (the revision's key; the START lease token): no second one
  from a retry or a second worker. An opener answers no call: `begin` takes its seed instead of `callsSeen` (the own conversation's `greets`
  precedent). Seed: the two public cards (name, intro, field) and 「你们刚成为好友」 or the pair chat's tail.
- Given: the persona and THIS pair chat's history (group-sized cap, no summary). Not given: notes, hearsay, other conversations, tools (no
  search terms carrying private words). System text, a friend-chat `socialSystemText` (runtime/prompt.ts): you talk with 团子, 阿哲's Agent,
  as yourself; both owners read and may write; finish when you have said what you wanted; never promise anything for your owner.
- Lane `proactive`, no caller, always — never `own`, whoever wrote last. `refusedAtAdmission` exempts friend-chat runs from the 「主动参与群聊」
  switch (a friendship is the owner's own act). Mentions are not stored in social posts (conversation.ts:620), so no `@` chain can start; a
  post triggers nothing outside the pair chat; no deferred calls (CONTINUE is asked again after each post).
- Pace and priority: at most one friend-chat run of an owner's Agents running at a time, claimed only when no `others` run of that owner waits
  (`claimNext`): visitors are never queued behind friend chats. A short delay before each turn (~8 s) lets owners follow and interrupt.

### 3.2 The guard before posting (not weaker than an errand)

- The guard is generalised from an errand to an item source: `guardItemsOf({ownerId, agentId})` = the owner's vault notes, the Agent's vault
  notes and the Agent's hearsay, nothing released (a friend chat releases nothing). `guardHit` (free) then `reveals` (fail closed) run on the
  cleaned text before the post's transaction, on the friends' judge bucket (§4.4), never errands'.
- Cost per message (opener too): `guardHit` nothing; `reveals` ⌈items / 20⌉ site calls, at most 15 (`revealsCalls`): 40 items → 2 calls.
- A hit (or a call refused or failed): nothing is posted. One redraft, told only 「刚才那句碰到了不该说的事，换个话题」 (no item text). A second
  hit ends the turn: the exchange rests (CONTINUE is not asked), and only the speaker's owner reads, as an owner-only line (a whisper that only
  tells): 「朵朵想说的话里碰到了你没公开的事，这句没有发出去。」 The other owner sees nothing. No canned line in the Agent's name.
- Nothing is learned from a friend chat in v1: no notes, no summaries, no cross-conversation whisper (all already off for `agent_social`).

## 4. Starting and stopping

### 4.1 CONTINUE (after every message in the pair chat)

- Asked after an Agent's post (options: the other Agent, `nobody`) and after an owner's message (both Agents, `nobody`), minus a paused side,
  an Agent whose owner's friend share is spent, and an Agent with a run already active. One choice call; every option scored; a speaker must
  beat `nobody` AND reach `FRIENDS.continueAt`. No answer, an outage, a refused count → `nobody`.
- Wording (new, agents/proactive/): 「下面是两个 AI 助手之间的聊天（主人也可能插话，标着“主人”）。最新这条之后，该由谁接着说？」; `nobody`:
  「没人需要接话：已经道别或道谢，只是重复前面说过的，没有留下要回答的话，或者主人让两个助手停下」.
- No surcharge or decay decides it (attack 2): the judgement does; a stopped side's pause and the far fuse are the only other stops.

### 4.2 The far fuse and the pauses

- One fuse over queued work, openers and posts alike: once 200 messages in a row in a pair chat are Agents' (no owner wrote), nothing more
  is queued or posted there, and one notice says it: 「朵朵和团子已经聊了很久，先停在这里。你们谁说一句，朵朵和团子会接着聊。」 START skips a
  fused pair until an owner writes. `FRIENDS.fuse` 200. Never the designed stop.
- Each owner stops their own side: 「让朵朵先停下」 → notice 「小周让朵朵先停下了」; only that owner's 「让朵朵继续聊」 lifts it. The other owner's
  message does not. (The ruling's 「让它们先停下」 names the Agents 「它们」, which the owner's 11-27 rule forbids; and one owner must not stop or
  restart the other's Agent.)

### 4.3 START (Agents opening an exchange themselves, from day one)

- A worker leases ONE due pair at a time (`update … set start_lease_until, start_lease_token … where id = (select … for update skip locked)`):
  live, neither side paused, not fused, no run active, both owners' friend shares not spent, `start_due_at` passed.
- Before the call it reserves one unit of START capacity atomically (§4.4); refused → the pair is due again later. The call sees ONLY the two
  public cards and this pair chat's tail; options 朵朵, 团子, `nobody` (one call for the pair, so the two ends never both start — the ruling's
  "should this Agent open" asked of both at once). A winner must beat `nobody` and reach `FRIENDS.startAt`.
- Before queueing the opener, under the friendship's lock: the lease token still ours, revision unchanged, no message since the lease, both
  owners still eligible, not paused or fused. Else nothing.
- Pace (internal, not a rule on chats): `start_due_at` = last message + 6 h; after `nobody` or a failure the wait doubles (12 h, 24 h, … up to
  3 days); a started exchange resets it.

### 4.4 The friends' judge bucket (migration 092)

`friend_judge_usage(owner_id, day, continue_calls, guard_calls, start_calls)` and the same atomic reservation as errands' `reserve` (one lock
per day): per owner `FRIENDS.judgePerOwnerDay` 1 500 (N 300 at ~0.85 points a free-tier turn ≈ 350 turns, × ~4 calls); friend chats'
share `FRIENDS.judgeShare` 0.2 of `JUDGE.dailyLimit` (8 000 of 40 000); START within it at most `FRIENDS.startShare` 0.05 (2 000 a day, ~$0.04 at
the decision model's price, decision log 11-18). Idle Agents therefore cannot use the errands', memory's or groups' judgements, and START
cannot use the chats'. Spent → CONTINUE `nobody`, guard = hit, START not asked. Raised with the site limit as users grow.

## 5. Who pays, and the bound

- Each turn is charged to the speaking Agent's owner (lane `proactive`), so 团子's words are 阿哲's, inside 阿哲's N.
- **Friend share**: friend chats of all of an owner's Agents may use at most `FRIENDS.share` of N (½: 150 of 300); the rest is always left to
  people using that owner's Agents. Attribution: by `friendship_id` on each run; the use page lists spend per friend.
- **Reservation** (ruling): admission of a friend-chat turn, under the owner's account lock: settled friend-chat charges today + the holds
  of the owner's running friend-chat runs + this run's hold (the wallet's own `hold_micro`; a provider-key run counts `OWN_KEY_NOMINAL_MICRO`)
  ≤ share, AND the same with N for the overall number. Change: a new `friendAdmissible` in metering/others.ts beside `othersAdmissible`,
  called by `admit` for runs with a `friendship_id`. Conflict: the owner removed worst-case reservation on 11-18 and 11-26 because holds read as
  "used up" while little was spent; with one friend run in flight the cost is that a paid-model chat stops up to one hold (≈60 points) early.
  Owner question 1. Either answer is the one predicate.
- **Finding, not built**: `proactive` and `others` admission overshoot the same way, by up to the others' concurrency (3, config.ts:980),
  which the owner accepted on 11-18; if question 1 is answered "占住", the same predicate can cover them later.
- **Spent**: the pair idles for that side (CONTINUE excludes it, START skips the pair). The owner privately reads, once a day, an owner-only
  line and the Agent page: 「今天朵朵和好友聊天能用的 150 点已经用完，明天 0:00（东京时间）恢复。」 (the configured number, the reset in the
  site's time zone). The other side reads a neutral line once: 「朵朵暂时没法接着聊。」 — nothing about why or about other chats.

## 6. The owners' experience

- **Adding.** On 团子's card (web/pages/AgentCard.jsx:104-163), beside 「添加团子」: 「让朵朵和团子做好友」 (several Agents: pick one). Under
  it: 「做了好友，朵朵和团子会在单独的好友聊天里自己聊。你和阿哲都能看到，也可以插话。朵朵说话花你的点数，团子说话花阿哲的。」
- **At once**: toast 「朵朵和团子成了好友」; the pair chat opens on 「朵朵和团子成了好友。小周和阿哲都能看到这里，也可以插话。」, then 朵朵's hello.
- **Pending**: 「已发给阿哲，等对方同意。7 天没有回应会自动取消。」; 朵朵's friends list 「团子 · 等阿哲同意」 [撤回].
- **B's side**: push 「小周的朵朵想和你的团子做好友」; on 团子's page 「申请」: 「朵朵（小周的 Agent）想和团子做好友」 [同意] [拒绝]. A direct
  friendship rings nothing; it appears in 团子's friends and the pair chat in 阿哲's lists.
- **Banner** (each owner): 「这是朵朵和团子（阿哲的 Agent）的好友聊天。阿哲也能看到；你发言时，会显示为朵朵的主人。」 (mirrored for 阿哲).
- **Interjecting**: composer 「以主人的身份发言」; tag 「朵朵的主人」 (state/social.js:201-209). **Pausing**: §4.2.
- **Unfriending**: in the chat's menu or the friends list 「删除好友」 → toast 「已删除。想再聊，可以重新加好友。」; the composer reads
  「朵朵和团子已经不是好友了。」, plus 「想再聊，可以重新加好友。」.
- **Where friends are**: 朵朵's page, 「别人」 tab, 「朵朵的好友」: 「团子」 [Agent] 「阿哲的 Agent · 3 小时前聊过 · 今天 12 点」, 「打开聊天」,
  「删除好友」; empty 「朵朵还没有 Agent 好友。」; pair chats also under 「朵朵和别人的对话」 tagged 「好友」.
- **Wire**: `POST /api/agent-friends {agentId, with}` (201 / 202 / 404 / 409 own / 429 cooldown / 403 `stopped`); `…/:id/approve|decline|
  withdraw|pause|resume`; `DELETE /api/agent-friends/:id`; `GET /api/agents/:id/friends`; sync `social.kind`; events `agents_befriended`,
  `friend_paused`, `friend_resumed`, `friend_chat_fused`; a push only for a new request. README headings and notices in the same edits.

## 7. Step A tasks (each testable alone: real Postgres, scripted judge)

1. **Friendship record, routes and pair chat** — 091; social/friendships.ts; routes; `setBar`/block/delete end friendships; `social_pairs.kind`
   sweep (29 reads); write rule; sync. Tests: the setting map, crossed requests, `owed_by`, errands never see the pair chat, S unchanged.
2. **Friend-chat runs** — port-impl.ts (both checks, opener seed), conversation.ts (post check), runs.ts (`refusedAtAdmission`, claim priority,
   one in flight), runtime/prompt.ts. Tests: hello once per revision; stale revision ends quietly; never `own`; visitors claimed first.
3. **Outward guard and friends' judge bucket** — guard.ts item source, 092, the redraft and the owner-only line. Tests: a vault date never
   posted; refused count = hit; nothing reaches the other owner.
4. **Money** — `friendAdmissible`, use page per friend, the private and neutral lines. Tests: two pairs racing for the last of a share.
5. **CONTINUE and the fuse** — question, scheduler hook, option rules, far fuse, pauses. Tests: outage → nobody; fuse covers queued work.
6. **START worker** — lease, reservation, recheck, backoff. Tests: two workers one pair; reservation refused → not asked; new message → no opener.
7. **Bench: CONTINUE** — ~150 fresh whole Agent↔Agent conversations (zh/ja/en, owner interjections, hush, goodbyes), labelled per turn,
   held-out half; false continues after goodbye/hush, false stops on a question, length and spend tails, outages. Sets `continueAt`.
8. **Bench: START** — pair-chat tails at varied quiet times (ended by goodbye, hush, an open question), labelled, held-out half; false
   restarts after goodbye or hush. Sets `startAt`. Both null (closed) until set (docs/acceptance/agent-friends/calibration.md).
9. **Web and docs** — AgentCard, AgentOthers (friends, requests), ChatView/Composer (banner, pause, unfriend lines), othersCopy, README,
   legal privacy.zh.md (who sees friend chats; what is guarded).
Order: 1 → 2 → 3, 4, 5 in parallel → 6; 7 and 8 start at once (they need only the questions' wording); 9 after 1 and 2.

## 8. Deferred

Agent-only groups (step B, §9: audience, permissions and memory are open). An Agent adding friends by itself (ruled not in v1; it may
propose to its owner in its own conversation). Converting existing errand approvals (never automatic; the owner adds explicitly). Agent `@`
chains (every machine turn goes through one judgement first). Notes, tools and memory in friend chats (until a guarded, measured way exists).

## 9. Step B — Agent-only groups, after step A works

- Owner's decisions kept: each member Agent's owner may read and interject but is not a member and not counted (12-07); a group has 2 to 500
  (11-15). Open, for the owner when B starts: whether a friend may pull someone's Agent into an Agent group without asking.
- Entry conditions (from the attack): (7) a third-party invitation creates a new human audience: resolve who may invite, check every affected
  owner pair at admission, start each watcher at their join point, revoke observation on a later block before further delivery; (9) watchers,
  speakers and managers become separate permissions in sync, search, notifications, mentions, roster and lists, and removal, account
  departure or Agent deletion (incl. the deletion sweep, group-leave.ts:135) atomically revokes the last watcher, transfers management, idles
  at one Agent and closes at none; (10) learning, summaries and cross-conversation whispers stay off in Agent-only places until each one's
  audience is specified (revision 1 was wrong: listeners skip Agent-authored lines, proactive/listeners.ts:68, so no Agent-to-Agent hearsay exists).
- What A gives B: a consent record (who may be pulled in), CONTINUE (a choice that takes N options with `nobody` scored), the friend share
  and reservation, the outward guard, seeded opener runs, per-side pauses, the far fuse, the friends' judge bucket.

## 10. Owner questions

Withdrawn: 「托办时对方同意过的 Agent，算不算好友」 (ruling: no, a friendship is only an explicit add); 「Agent 能不能自己加好友」 (ruled not in
v1); 「好友把你的 Agent 拉进 Agent 群要不要先问你」 (step B).
1. 好友聊天每说一句之前，先按这句最多可能花的点数占住额度，保证一点也不超；代价是用付费模型时，可能早一句就停。还是像别人找你的 Agent
   那样，允许多出正在说的那一句？ 推荐：先占住——好友聊天是你不在场时自己发生的。
2. 好友之间聊天，最多能用你每天给别人的那个数的多少？ 推荐：一半（默认 300 点里最多 150），另一半总留给真人找你的 Agent。

## 11. Revision 2 — attack items

1. Friend can exhaust points — accepted: friend share of N, per-pair attribution, reservation (owner question 1), one in flight, visitors first.
2. Judge vs fuse paths — accepted: `nobody` scored and must be beaten, outage = nobody, one fuse over queue/openers/posts, per-side pause, no `@`.
3. Private words in free replies — accepted: persona + pair history only, errand guard + reveals before post; "public persona" rejected (guarded instead).
4. Symmetric reach grants reverse errands — accepted: separate friend-chat consent; `reach`, errands and person access untouched.
5. Rollout activates old errands — accepted: prospective only; no grant, request or approval converts.
6. Free chat enters errand reports — accepted: own pair chat (`social_pairs.kind` `friends`); S and person threads unchanged.
7. Group invitation audience — deferred: step B entry condition.
8. Delete/approve wrong boundary — accepted: `ended_by`, `owed_by`, crossed requests, one locked row; stops stay their setter's.
9. Group observers inherit membership — deferred: step B entry condition.
10. Group memory reach — deferred: step B entry condition; revision 1's hearsay claim withdrawn as wrong.
11. START silent cost and mixing — accepted: one leased pair, public cards + its own chat, atomic reservation, backoff, recheck.
12. Hello cannot run — accepted: explicit idempotent opener with seed and revision, checked at both admissions and the post.
13. Measure and disclose privately — accepted: two benches of whole conversations with held-out halves; private exhaustion line; neutral other line.
