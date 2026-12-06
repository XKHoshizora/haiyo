# A person card has one life (2026-12-08) — design, to be attacked before any code

Replaces the `done` ⇄ `open` flip of tasks R / R2 / R3 (`etp-whole-review-fable.md`: B1–B3, H1–H8 — one root). Binding beside
`2026-12-04-errand-to-person.md` Revision 2; where they differ this page wins. Names: A owner, X A's Agent, P the friend, S the P–X
conversation. No new number: the fuse is `ERRANDS.turnsPerSide`, the lifetime `ERRANDS.lifetimeHours`.

## 1. The representation
A person errand's states are `drafting → holding → open → ended`. **Never `done`** (no settling, no listening, no reopening).
`open` runs from the opening's post to the ONE real close. While open, and only then: P's tagged reply is admitted, A may write in S,
A's 结束 and P's 不回答 work, a supplement can be staged. A real close is `endErrand`, always; after it nothing is admitted, ever.

| real close | `end_reason` / cause / side | A's line | owed to A |
|---|---|---|---|
| A's 结束 | `cancelled`, by A | `ended_self` | final iff news |
| P's 不回答 (any moment, also after X had reported) | `declined` / `declined` / target | `declined_by_person` when P never replied, else `ended_other` (「{P} 结束了」 — never 「没有回答」 after an answer) | final iff news |
| unreachable: unfriend, block, bar, P gone | `unavailable` / `unreachable` / target | `unreachable` | final iff news |
| X paused / deleted / disabled, a switch, a lost run | as today (`endOrHalt`, the sweep) | as today | final iff news |
| privacy (guard, `reveals`, judge spent) | `private` · `unavailable`/`judge` | `private` · `privacy_spent` | final iff news |
| the lifetime | `expired` (+ cause `no_reply` when P never replied) | `no_reply`, or **none** when P replied (the card reads 已办完; H3) | final iff news |
| the turns' fuse (either side's `*_fuse` at the cap) | `expired`, `errands.fuse = 'turns'` | `fuse_turns` | final iff news |

"news" = `personNews` as it is (a tagged message of P's newer than the greatest endpoint of X's reports): R1c stays, one rule.
The fuse and the lifetime reuse `expired` and the existing `fuse` column: **no schema change**.

## 2. "X settled" is not stored (correction to decision 2)
I looked for what a mark would decide and found nothing that needs one. The report run's prompt reads the tagged thread and its kind
(`PERSON_REPORT_TASK`), never `consulting` or `provisional`; X's own words to P are written before the route is known. So the route's
outcome lives for one post only and decides one thing: **whether A is owed a report now**.
- At X's post on a person thread (`engine.ts postTurn`): the fuse first (→ real close). Else, route `done` / `circles` / `owner` (or
  `consults`) **and** `personNews` → `owe(initiator, 'interim', keep)`. Route `reply` (X asked P something back) → nothing: P's words
  reach A with the next report or the final. Then nothing is queued for P; P's next reply gets X's step like any reply.
- `consulting`, `provisional`, `unsure_run`, `*_consults` are **not written and not read** for a person errand: `CONSULTS_SETTLE` and the
  grace do not apply (they settle; a person card does not settle). Removed from both wires and from the web's reader (H7).

## 3. Obligations (B1)
On an OPEN person card only these can be owed, all on the initiator's side, none with a fixed endpoint (so migration 084's guard is
never reached by a close): `step`, `extension`, `interim`. On an ENDED one: at most one `final`, fixed at the `end_seq` the close froze —
exactly milestone 2's shape, which the guard and `ADMITTED_BY_OBLIGATION` already serve. `late` is never owed for a person.
- A close runs in every state: `endErrand` deletes the unfixed rows, freezes `end_seq` once, halts the runs (an interim in flight is
  cancelled: it wrote no report, so its words are still news and the final carries them), then `closeOpenedErrand` owes the final iff news.
- An interim is X's run (lane `own`, A pays) and already counts on X's fuse (`addReport`: `initiator_fuse + 1`). So every run of X's on an
  open card — step, supplement, interim — is counted, and after the close there is one final: **X's runs per card ≤ the fuse + 1 for every
  payer**, a provider key included (B3).
- Belt, stated as an invariant with a test rather than a tolerance: `endErrand`'s delete names what it may delete (`upto_seq is null`);
  a fixed obligation on a live errand is a bug the test suite asserts cannot be made.
- To verify in task 2, not assumed: an interim's recorded endpoint is what its run covered (`addReport` is called without `uptoSeq` at
  `port-impl.ts:2845`); `personNews` depends on it. If it is not, the interim passes `covers_seq`.

**What counts on P's fuse (proposal, no new number):** today each message of P's counts one, so three short lines are three and a chatty
friend closes the card by typing. Count P's side once per step it owes — i.e. where `personSend` owes a NEW step, not where it only moves a
queued step's `covers_seq`. The cap is unchanged; a burst is one act, as X's answer to it is one.

## 4. Supplements (B2, H4)
Life: `staged` (with the ask) → `passed` (notes pass) → **held** (X's checked text on A's card, the preview window, 撤回 / 立即发送) →
`posted` | withdrawn (row deleted, as today). The card is `open` through all of it — nothing else can be true any more, so:
- X's step never drops one (there is no settling; `postTurn` deletes no `extension`). A step that posts while one is unposted leaves it.
- At ANY real close an unposted supplement (staged, passed or held) is removed as 撤回 removes it (row, staged instruction unrevisioned,
  its notes, its retry mark) in the close's transaction, and A is told by one line beside the ending's: new code `supplement_unsent`
  (「给 {P} 的补充还没发出去，这次已结束。」; `errand_deliveries.code` is free text — no migration; `LineCode`, the web's copy and the three-list
  test gain it). Nothing can resurface.
- The ask tool: `extended` when staged now. An unposted one already standing: `held` ONLY when it is on a card (`held_text` set, or the
  opening `holding`); while it is still being prepared (`staged` / `passed` not yet held, or the opening `drafting`) the answer keeps the
  state `held` with reason `preparing` and its own note — "being prepared, not on the card yet; say it again once it shows" — never "it is
  on the card above". The reopen branch of `askPerson` is deleted, so `held` can no longer be answered for a card that is not open.
- The sweep: `mustAct` says its intent — a person errand is never a "due turn" or "nobody's turn" case (`and not <person>`); its only
  sweeps are the lifetime, the fuse, a lost step of X's (`next_side = 'initiator'`), dead and staged extensions, due holds.

## 5. One card per pair (decision 5 — agreed, with one consequence said)
"One answerable card" is now migration 086's index and nothing else: one live person errand per (A, P). A fresh named ask while it is open
is a supplement (same Agent) or `busy` (another Agent of A's), as before R3; R3's supersede-close has nothing left to close and is deleted.
Consequence the owner should know: for the card's lifetime every ask to that friend joins one thread — one lifetime (a supplement at hour
71 leaves an hour), one fuse. I do NOT propose a new-card rule: the card shows the time left, 结束 is always there, and an ask after 结束
is a new card. If acceptance shows owners expect a fresh three days per question, the rule to add later is "the lifetime counts from the
last posted question" (needs a column; its own page).

## 6. What each side reads
| state | A's card (A–X) and banner (S) | P's card and chip | A watching S |
|---|---|---|---|
| holding | preview, 撤回 / 立即发送 | nothing yet | — |
| open (whatever X's last route was) | 「{P} 还可以回复，{left}内有效。」 + 结束; a held supplement's preview under it | 「{left}内可以回答」, chip, 不回答 (always, also after answering) | may write (tagged) |
| ended: A's 结束 | 「已结束。」 | 「这个问题已经结束」 | read-only |
| ended: 不回答 | 「{P} 没有回答。」 / 「{P} 结束了这次提问。」 | 「这个问题已经结束」 | read-only |
| ended: unreachable | 「联系不上 {P}，这次已结束。」 | 「这个问题已经结束」 | read-only |
| ended: lifetime, P replied | 已办完 (no line) | 「这个问题已经结束」 | read-only |
| ended: lifetime, no reply | 「{P} 还没回复，这次已结束。」 | 「这个问题已经结束」 | read-only |
| ended: turns' fuse | the ordinary `fuse_turns` line | 「这个问题已经结束」 | read-only |
`answered` (the wire's 已办完) = P replied **and** `end_reason = 'expired'` **and** `fuse` is not `turns`. The web tells a person card by a
field that does not depend on reach (`expiresAt` present), never by `target` (H1). One rule decides "open" on every surface:
`state === 'open'` and `expiresAt` ahead — `done` is no longer in it.
H8 (A's tagged word unread by X's ordinary replies) is not changed here: it is N3's choice, parked with a line in `hardening.md`.

## 7. Deleted
Functions (10): `store.ts` `reopenSettled`, `closeSuperseded`, `owePersonLate`; `person-thread.ts` `answerableAfterDone`, `liveTargets`,
`replyTarget`, `closeSettledBeside`, `closeBesideTarget`, `afterSuperseded`, `openToPerson` (→ one line: open and inside the lifetime).
Branches: `lockReply`'s redirect and `PersonSend.superseded` (+ the route's `closeBesideTarget` catch); `declineErrand`'s `endSeq` branch;
`endErrand`'s `settled` option and `endThread`'s `settled`; `askPerson`'s `reopen`; `postToPerson`'s supersede; `settleErrand`'s person
cases (`again`, the `fuse_hours`-only line, `listening_until` for a person); `closeOpenedErrand`'s `final`/`done` person branch;
`engine.ts:252-257`; `settleBy`'s person settle; `personSend`'s `done` paths; the person `consulting` writes and wire fields.
Leftovers of the review: the stale N8 / P5 / mask comments, `PersonOutcome.redecided`, `to-person.ts:159`, web
`personErrandFields.consulting`, the `done` arms of `questionOpen.js`, `personBanner`, `personAnswerable`, `ErrandQuestion.jsx:252`.
The fix-askperson interim (`person.ts` `friendsNamed` …, state `person`) is NOT in this change: it goes with the `toPerson` flag, its own commit.
Tests replaced: `errands-r3-one-target.test.ts` whole (10 tests → 2: supplement while open, `busy`); in `errands-r-person.test.ts` the
R1b group (settled stays answerable, reopen, late report) → "a reply after X's report gets X's step, A gets an interim"; in
`errands-r2-person-card.test.ts` the B group's `done`-inside-lifetime cases; web `errand-person.test.jsx` cases on `done`. R1a, R1c, R2 A,
R2 C, R2 D, R3 B (a card A ended reads ended) keep their tests, re-pointed where a fixture settles.

## 8. Existing rows (the acceptance site's data is kept)
Three legacy shapes: (a) person cards `done` inside their lifetime; (b) reopened ones — `open` with `end_seq` set, possibly a fixed
`final` / `late` owed; (c) `done` ones with an unposted extension. One data-only migration, **096** (Down: no-op, said in README and
`DOWN_REMOVES`): (b) → `done` (`update errands set state = 'done', next_side = null, idle_since = null where target_id = target_owner_id
and state = 'open' and end_seq is not null`). After it the invariant of §3 holds for every row. A legacy `done` person card is simply
closed: the code reads it as today's past-lifetime card (P's reply `errand_closed`, A's card 已办完, P's 「这个问题已经结束」), and what it still
owes (`final`, `late`) runs on the unchanged Agent machinery that admits reports on `done`. (c) is inert (extensions need `open`).
Cost: test cards settled in the last three days stop being answerable at the deploy. No row is deleted.

## 9. Tests (each written first and run red on today's code)
From the review: B1 a/b/c (结束, unfriend, block, a second ask — with X's report still queued); B2 (supplement staged while X's step is
queued; and held when P's reply gets X's step) → posted, never lost, no false `held`; B3 (at the cap: closed, P's reply `errand_closed`,
run count ≤ cap + 1, P's burst counted once); H1 (unfriend / block / bar / X deleted after X's report → `unreachable`, both wires closed;
the card drawn as a person's with `target` null); H2 (不回答 after answering → ended, stays ended); H3 (lifetime close: no fuse sentence);
H4 (the sweep leaves a held supplement and every open person card with nobody's turn); H5 (a close after unreported words → final);
H6 (no second card can exist: the invariant, by the index); H7 (no `consulting` on either wire, two `owner` routes change nothing).
The matrix, table-driven, one assertion set per cell (state after, A's lines, obligations, P's next reply refused, no throw):
7 closes (结束, 不回答, unfriend, block of X, lifetime, fuse, privacy) × 6 states (fresh; answered once; X reported; supplement staged;
supplement held; a report in flight). Plus: migration 096 on a fixture of the three legacy shapes; an Agent errand untouched
(`errands-b-quiet`, statement pins, the five prompt hashes).

## 10. Risks, and the tasks in order
Risks. (1) More interims than today's finals: one per X post that is not a plain question back — each counts on X's fuse, so a long
exchange closes at about half the cap in exchanges; that is the bound working, but watch the acceptance run for cards closing early.
(2) `fuse_turns` becomes reachable by an ordinary long chat; its sentence says 「平时碰不到」 — the web's copy for a person card may need its
own words (web only). (3) The interim's endpoint (§3) and INT's parked finding 12 (an interim written on a superseded reply) now carry
every mid-card report: task 2 measures before building on it. (4) `endOrHalt`'s deferred ending and the outside endings share
`endErrand`: the matrix is what proves no path still deletes blindly. (5) Legacy `done` cards: any reader that asks "open" must not say
`done` — grep-pinned by a test over the person predicates.

Tasks (lane `etp-one-life`; each reviewed as code):
1. **Tests first**: §9's review scenarios and the matrix, red. `tests/errands-one-life-*.test.ts`.
2. **Closes**: `endErrand` (named delete, `end_seq` frozen once, unposted supplement removed + `supplement_unsent`), `closeOpenedErrand`
   (final iff news, nothing else for a person), the interim's endpoint. `store.ts`, `deliver.ts`, `extension.ts` (shared removal with 撤回).
3. **The post and the sweep**: `postTurn` person branch (fuse → close; interim iff news), `errandRefusal` / `acceptExtension` /
   `postHeldSupplement` fuse → close; `settleBy`, `fusedThreads`, `fuseHours`, `mustAct`. `engine.ts`, `conversation.ts`, `sweep.ts`.
4. **P's reply, 不回答, A's word, 结束**: `personSend` (open only; P's fuse once per step), `declineErrand`, `endThread`.
   `person-thread.ts`, `opening.ts`, `messages/routes.ts`.
5. **The ask**: `askPerson` without reopen, `held` vs `preparing`, `continuationOf`'s person arm (open → supplement; ended → new card).
   `to-person.ts`, `ask.ts`, `extension.ts`, `agents/tools/ask.ts`.
6. **Outside endings**: nothing new to find (`open` is the only live state) — delete the `done` blind spots' tests' workarounds, add X
   deleted to the unreachable family where `personReach` does not read it. `person-reach.ts`, `agent-contacts.ts`.
7. **Wire and web**: `answered`, no `consulting`, person card told by `expiresAt`; one open rule; lines' copy. `sync/read.ts`,
   `deliver.ts`, `web: personErrand.js, questionOpen.js, social.js, ErrandCard.jsx, ErrandQuestion.jsx, errandCopy.js`.
8. **Migration 096 + deletions of §7 + README**; the replaced R / R2 / R3 tests; `hardening.md` (H8, the lifetime-per-question note).
9. **Acceptance walk** on test.haiyo.org: the review's scenarios by hand, then the tester's s04–s11 again.

## Controller's ruling added before the attack (2026-12-08)
- **The fuse stays far.** `turnsPerSide` is 20. An interim report does NOT count on X's fuse: only X's POSTS in S (a step's answer, a posted supplement) count, and the friend's side counts once per step it causes (as the page proposes). An interim is owed only at one of X's posts, so X's runs on a card are at most 2 × 20 + 1 whatever the payer — bounded without making an ordinary long exchange hit the fuse at half the cap. The product's rule: a count is only a far, invisible fuse that announces itself; it must not be reachable by ordinary use.
- The page's other corrections to the controller's decisions are accepted (no mark at all; 不回答 after an answer reads as the friend ending the question; `held` with reason `preparing`; the lifetime close after an answer writes no line and the card reads 已办完; H8 parked).
- **The lifetime runs from the card's LAST update, not from its first post** (the owner, 2026-12-08: "refresh the timer at every update"). A card closes after `lifetimeHours` (72) with nothing new on it: every message of the thread — X's question, a posted supplement, X's answer, the friend's reply, the owner's own word in S — moves the end to 72 hours after it. So a supplement at hour 71 gives the friend three more days, and a card dies only of silence (or of the turns' fuse, the far bound on its total length, or a real close by a person). One function answers "when does this card end" (the send-time check, the sweep, the wire's `expiresAt`, the web's time left): it reads the last tagged message's time — say in the implementation whether that is derived (max over the tagged messages, indexed by `errand_reply_of`) or a column kept in the transactions that already write those messages; no new number. The no-reply ending (`no_reply`: the friend never answered) is 72 hours after the last thing X or the owner put on the card.
