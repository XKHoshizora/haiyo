# A person card has one life — Revision 2 (2026-12-08), the page to build from

Replaces the `done` ⇄ `open` flip of tasks R / R2 / R3 (`etp-whole-review-fable.md`). Revision 2 takes in the attack
(`onelife-attack-codex.md`) and the controller's and owner's rulings; it supersedes revision 1 whole. Binding beside
`2026-12-04-errand-to-person.md` Revision 2; where they differ this page wins. A owner, X A's Agent, P the friend, S the P–X conversation.
Paths are under `app/service/src/` unless they begin `web/` (= `app/web/src/`). No new number anywhere: the fuse is
`ERRANDS.turnsPerSide`, the lifetime `ERRANDS.lifetimeHours`.

## 1. The representation — three rules, each ONE function, and nothing else decides
A person errand is `drafting → holding → open → ended`. New code never makes it `done` (no settling, no listening, no reopening);
`settleErrand` THROWS for a person errand, so a path that was missed is loud. A legacy `done` person row (§8) is a closed card.

**R-open — `personOpen(t, e, now)`** (new, `errands/person-close.ts`; `e` is the row under its lock). `"ok"` only when ALL hold: person
errand; `state = 'open'`; no halt mark (`store.ts isHalted`); `now` before `personDeadline(e)`; `ERRANDS.enabled`, `SOCIAL.enabled`,
`ERRANDS.crossOwner`; X not paused / deleted / disabled; `personReach` ok. Else `{ closed: true }`, or — still `open`, not halted, a
reason found — `{ close: How }` (deadline → lifetime, X gone → X's side, switch, reach). EVERY act on a card asks it under the errand's
lock: P's reply, A's word in S, 不回答, A's 结束, a supplement's staging (`askPerson`, the vault 说), its hold, its timer post and
立即发送, 撤回, a run's admission and a run's post. `{ close }` → the caller closes (R-close) when it holds S's row, else answers closed and
closes right after its rollback (`closePersonNow`, today's `endPersonUnreachable` generalised).

**R-close — `closePerson(t, e, how)`** (same file) — THE one real close; the caller holds S's row, X's `agents` row and the errand's
(order: [pairs →] S → X → errand). In this order: (1) an unposted supplement removed (`removeSupplement`, §4) and the line
`supplement_unsent` written; (2) `endErrand(t, id, how.reason, { by, cause, side, line })` — never `built`; changed so its delete is
`delete from errand_owed where errand_id = $1 and upto_seq is null`, `end_seq` frozen as before, and `line: null` writes no line;
(3) `errands.fuse` set when `how.fuse`; (4) final-if-news: `personNews` → `oweFinal(initiator)` (fixed at `end_seq`) and
`engine.ts takeFinals`; (5) the halt mark and the `errand-accepted:` marks deleted, `bumpCard`. Returns what `endErrand` returns, plus
the queued final. A closing line is held until the final or its told refusal by the existing `deliver.ts CLOSING_HELD` — unchanged.
A caller WITHOUT S's row (unfriend, block, bar, pause, delete, disable) calls **`haltPerson(t, id, how)`** = today's
`store.ts endOrHalt` open branch (runs halted, mark `errand-halted:<id>|reason|cause|side`): R-open then bars everything at once, and the
caller's `AfterCommit` → `deferred.ts endDeferred` (the sweep after a crash) takes S → X → errand and calls `closePerson`.
`endDeferred` and `sweep.ts endUnder` call `closePerson` for a person errand. A `drafting` / `holding` card (no S yet) ends by plain `endErrand`.

**R-deadline — `personDeadline(e)`** = `coalesce(person_last_at, opened_at) + lifetimeHours` (owner, 2026-12-08: 72 h from the LAST
update). `errands.person_last_at` is a column (096), written by exactly one function — `person-thread.ts tagMessage` adds
`update errands set person_last_at = now() where id = $2` — so every message of the thread moves it (opening, X's answer, a posted
supplement, P's reply, A's word) and nothing else can. Readers, all through `engine.ts pastLifetime` (changed to read
`e.lastAt ?? e.openedAt`) or the SQL twin `coalesce(e.person_last_at, e.opened_at)`: R-open; `sweep.ts fuseHours` (its query and
re-check); `store.ts fuseBlockedSql`; the wire's `expiresAt` (`deliver.ts:1106`, `sync/read.ts:346`) — the web's time left reads only
`expiresAt`. An Agent errand's `person_last_at` is always null: every shared statement means what it meant (statement pins change by
this one expression; list them in the report). `no_reply` = P never sent a tagged message when the deadline closes the card.

| real close (`how`) | reason / cause / side | A's line | wire `close` (§6) |
|---|---|---|---|
| A's 结束 | `cancelled`, by A | `ended_self` | `ended_self` |
| P's 不回答, P never replied | `declined` / `declined` / target | `declined_by_person` | same |
| P's 不回答, P had replied | `declined` / `declined` / target | `ended_other` | `ended_other` |
| unfriend, block, bar, P gone | `unavailable` / `unreachable` / target | `unreachable` | same |
| X paused / deleted / disabled, a lost step, a switch | `unavailable` (cause as today) / initiator | `unavailable_self` | same |
| guard or `reveals` hit · judge spent | `private` · `unavailable`/`judge` | `private` · `privacy_spent` | same |
| deadline, P never replied | `expired` / `no_reply` / target | `no_reply` | same |
| deadline, P replied | `expired` | none (`line: null`) | `answered` → 已办完 |
| turns' fuse | `expired`, `fuse = 'turns'` | `fuse_turns` | same |
Owed at every close: one `final` iff `personNews`, nothing else. (X deleted is X's own side, `unavailable_self` — not `unreachable`.)

## 2. No mark, no route counters
The route of X's post decides one thing at that post: **an interim is owed iff `personNews` and the route is not a plain `reply`** — i.e.
for `done`, `circles`, `owner`, `consults`, and every `unsure_*` outcome (R2-6: inconclusive goes to A). `consulting`, `provisional`,
`unsure_run`, `*_consults` are not written for a person errand (the claim passes no `counters`: `agents/conversation.ts:974`) and not
read (`engine.ts postTurn`, `sweep.ts limitOf` skip them); off both wires.

## 3. Obligations and reports
- Open card: only `step`, `extension`, `interim`, never with `upto_seq`. `store.ts owe` throws on `final` / `late` for an open person
  errand (its `ADMITS` table would allow them). Ended card: at most one `final`. `late` is never owed for a person by new code.
- **An interim records what its run read.** `port-impl.ts reportPlan` already stores the range's endpoint on the run
  (`errand_thread_seq`, `:2567`); `postReport` (`:2789`) must pass THAT run's value as `addReport({ uptoSeq })` — today `addReport`
  guesses the run by start time (`store.ts:959-963`). `loaders.ts loadReport` gives a first message too heavy cut and counts it covered
  (`:248-252`): for a person interim that case writes nothing (the run ends as "nothing to write"); the words stay news and the final,
  which pages whole, carries them.
- **Freshness (R2-7).** `postReport`, person interim, under its locks: a tagged message of P's with `seq >` the run's
  `errand_thread_seq` → nothing written, run marked `notes_changed`, the interim owed again (`owe(keep)`); when the previous interim run
  of the errand already ended so, this one posts (its endpoint is truthful; the newer words are still news).
- **The final never repeats.** `port-impl.ts pagedReportPlan` (`:2608`): a person final's first page starts after the greatest endpoint
  of the WRITTEN initiator reports (new `loaders.ts writtenSince`: `max(upto_seq)` of `errand_reports`; null → from the opening) — not
  `coveredSince`, which includes `end_seq` and would skip everything — up to the frozen `end_seq`.
- `store.ts addReport`: an interim of a person errand raises `initiator_reports` only, not `initiator_fuse`.

**The fuse (far; ruling).** `initiator_fuse` counts X's POSTS to P after the opening: a step's answer (`claimTurn`) and a posted
supplement (`postExtension`) — not the opening, not A's own words, not an interim. `target_fuse` counts the steps P causes: + 1 only
where P's reply INSERTS the step obligation while no step run of the errand is queued or running. So the opening's post, A's word and
P's reply stop calling `store.ts countMessage` for a person; they call a new `touchPerson(t, id, next)` (`thread_seq + 1`, `next_side`,
`idle_since = null`, `requeued = false`), and P's reply inserts the step itself (`insert … on conflict do nothing returning`), adding
`target_turns + 1, target_fuse + 1` only on that insertion. Either side at the cap → `closePerson(fuse)` in the transaction that reached
it: after X's post (the post stands), or with P's cap-making reply (stored, tagged, 201; it reaches A in the final; X does not answer).
**What bounds what (no run ceiling is promised).** X's posts to P: the fuse. What P can cause: one step per counted reply (plus one
free regeneration when P writes again while X writes), at most one interim per post of X's, one final. What A causes himself —
drafting and withdrawing supplements, 让 X 总结一下 — is bounded by A's own points at each run's admission, A's daily judge count
(`judgePerOwnerDay`), the own-lane per-minute limit on the asking turn (`agents/runs.ts overLaneLimit`) and `limits.ts summaryPress`.

## 4. Supplements
`staged` → `passed` → held (text on A's card, `holdSeconds`, 撤回 / 立即发送) → `posted` | removed. The card is `open` throughout.
- X's step never drops one (nothing settles). **Posting one never drops P's step**: `extension.ts publishExtension`, person branch —
  no delete of the owed step; `errand_owed.revision` of a step owed and `agent_runs.errand_revision` of a QUEUED step run of the errand
  move to R + 1; a RUNNING step run is marked `notes_changed` (its end regenerates it free); `next_side` = `initiator` when a step is
  owed, queued or running, else `target`.
- `removeSupplement(t, e)` (one function, `extension.ts`; used by 撤回 and R-close): the row at R + 1, its owed `extension`, its
  instruction unrevisioned, its notes, its retry mark, `notes_revision` back. 撤回 is bound to the preview shown: `/withdraw` (and a
  supplement's 立即发送) takes the supplement's `holdUntil` as A's card shows it and compares it with the locked
  `errand_extensions.hold_until` at R + 1 — not the card `version`, which a reply of P's or A's word raises while the same preview stands
  (fix round, review #1). Close, timer, 立即发送 and 撤回 lock the same extension row: exactly one wins.
- The ask tool's answer is read from the locked state NOW, also on a replay (`ask.ts:631-637` no longer returns the stored outcome for a
  person): `extended`+`staged` (staged by this turn) · `extended`+`posted` · `extended`+`unsent` (withdrawn, or removed by a close) ·
  `held`+`preview` (another supplement's text is on the card, its hold running) · `held`+`preparing` (another is being prepared). Both
  `held` notes say this turn's words were NOT added and can be said again after the one before is sent or withdrawn. `personAnswered`
  (`ask.ts:1034`) passes the reason through; `agents/tools/ask.ts noteOf` picks the note by (state, reason).

## 5. One card per pair
Migration 086's index is the invariant. A named ask or a reply under a report while the card is open → a supplement (same Agent) or
`busy`; card ended → a new card. R3's supersede-close is deleted. `extension.ts continuationOf` keeps its person arm (open → that card;
ended → new card answering the report).

## 6. What each side reads
`deliver.ts` (A's card) and `sync/read.ts` (S's `errand`) send for a person errand: `targetKind: "person"` (the card too — the web
never reads `target` to tell a person card), `expiresAt` (R-deadline), and `close` from ONE SQL function `personCloseSql(e)`
(`store.ts`): null while open, else the table's last column; a legacy `done` row → `answered`. To P the same field is only
`null | "closed"`. `consulting`, `answered` leave the person wire.
| | A's card and banner | P's card and chip |
|---|---|---|
| open (`state = 'open'`, `expiresAt` ahead — one rule, `web/state/questionOpen.js`, for card, banner, composer) | 「{P} 还可以回复，{left}内有效。」 + 结束; a held supplement's preview | 「{left}内可以回答」, chip, 不回答 (always) |
| `close` set, or `expiresAt` missing / passed | the sentence of `close` (`answered` → 已办完; `ended_other` → 「{P} 结束了这次提问。」; the rest their line's words); nothing to press | 「这个问题已经结束」 |
The web draws the ending from `close`, never by searching loaded lines. After a close A's composer in S follows the ordinary write rule.

## 7. Deleted, and what stays
Deleted: `store.ts reopenSettled, closeSuperseded, owePersonLate, answeredSql`; `person-thread.ts answerableAfterDone, liveTargets,
replyTarget, closeSettledBeside, closeBesideTarget, afterSuperseded, openToPerson, endPersonUnreachable` (→ `closePersonNow`),
`ThreadSent.superseded`, `PersonSend.superseded` and both of their uses in `messages/routes.ts` (`:150-155`, `:162-165`);
`person-reach.ts endUnreachable`'s own ending (→ `haltPerson`); the `settled` option of `endErrand` / `endThread`; `askPerson`'s reopen
(`to-person.ts:160-183`); `postToPerson`'s supersede (`opening.ts:317`, `:332-335`); the person arms of `settleErrand`,
`closeOpenedErrand`, `sweep.ts settleBy`, `engine.ts:252-257`; web `personErrandFields.consulting`, the `done` arms.
STAYS, untouched for Agent errands: `settleErrand`, `settleAtPost`, `closeOpenedErrand`, late derivation, `countMessage`,
`ownerInThread`, `lateMessage`, `redecided`, every prompt constant and shared line text. `errands-b-quiet.test.ts` stays byte-identical
but proves only ordinary chat; Agent-errand parity is the unchanged `errands-m2-*`, `errands-a-*`, `errands-b-*`, `errands-int-*`.
Tests replaced: `errands-r3-one-target.test.ts` (keep "quoting the report" and the two closed-card controls, re-pointed); the R1b
group of `errands-r-person.test.ts`; the `done`-inside-lifetime cases of `errands-r2-person-card.test.ts` and `web errand-person.test.jsx`.

## 8. Migration 096 (README + `DOWN_REMOVES`; deploy with the instance and its workers stopped — say so in the README)
Up, in order, person errands only (`target_id = target_owner_id`):
1. `errands.person_last_at timestamptz`; backfilled with the latest `created_at` of the card's tagged messages.
2. **Reopened legacy cards** (`open`, `end_seq` not null) become legacy-closed: unfixed obligations deleted; their queued step /
   extension / interim runs cancelled (`errand_ended`); `state = 'done'`, `next_side = null`; where a tagged message of P's lies beyond
   the greatest report endpoint, no undischarged `late` stands and no `late` (a refused, discharged one included — the table, not the view:
   fix round, review #2) is fixed at S's last seq already, one fixed `late` inserted at S's last seq — a fixed late is admitted
   on `done` with no listening window (`port-impl.ts:959`; the review's runs wrote such reports).
3. **Every unposted supplement** of a `done` or reopened card: row removed as `removeSupplement` does, one `supplement_unsent` line delivery.
4. **Live counters of ordinary open cards rebased** to this page's counting, so none closes at once: n = X's tagged messages in S
   after the opening, p = 1 when a step is owed, queued or running else 0 → `initiator_turns = initiator_fuse = n`,
   `target_turns = target_fuse = n + p`, a queued step run's `errand_turn = n + 1`; `consulting = null`, `unsure_run`, both
   `*_consults` = 0, `provisional = false`. 5. `version` raised on every row touched.
Legacy `done` cards finish what they owe on the unchanged Agent machinery and are never answerable again (test cards settled in the
last days lose their chip at the deploy; nothing is deleted from S).
Down REFUSES, naming counts only, while any person errand is `open`, or is `done` with `coalesce(person_last_at, opened_at)` inside
720 hours (the configuration's own maximum of `lifetimeHours`): the old code would count the first by its rules and reopen the second.
Otherwise it drops the column. The rebased counters and step 2 / 3 are not reversed (stated).

## 9. Tests — each written first and run RED on today's code (`tests/errands-one-life-*.test.ts`, harness of `errands-int-fix.test.ts`)
Review scenarios: B1 a/b/c; B2 (staged while X's step is queued; held when P's reply gets X's step); B3 (at the cap: closed, P's next
reply `errand_closed`, a burst of P's counted once, ten replies while X is busy counted once, opening and A's words counted nothing);
H1 (unfriend / block / bar after X's report; X deleted and X paused with an idle card and with a held supplement); H2; H3 (deadline
after an answer: no line, `close: answered`); H4 (the sweep leaves an idle open card; X's lost step is requeued once, then closed);
H5 (a close after unreported words → one final from after the last written report); H7 (two `owner` routes: no counter, no settle).
Race assertions, for EVERY close of §1's table (incl. pause, delete, disable, switch, lost run, judge spent): fresh card → zero
finals; unreported words → exactly one final; after route `done` with the interim (i) owed, (ii) running → one final in its place, no
interim written; (iii) written, not yet delivered → it survives, a final only for newer words; a queued and a running step never post
after the close (both commit orders: close-then-post, post-then-close); supplement staged / passed / held → exactly one
`supplement_unsent` unless its post committed first; nothing throws. Deadline: a reply at hour 71 moves `expiresAt`; after the deadline
and before the sweep, a reply, a supplement, 结束, 不回答 and the hold's timer all find the card closed. **The rule for a supplement's
staging (fix round, review #3; this was the open question of the task-6/8 report):** `askPerson` asks `personOpen` under its locks
(pairs → S → X → errand) before it stages anything — due to close (the deadline, P's way, X's side, a switch) → closed in place through
`closePerson` and the turn goes on down the new-card path (a new card to P; a bound turn's answers its report); halted or otherwise
closed → `unavailable`; X disabled by the operator cannot ask, as paused or deleted. Reports: an interim's
`upto_seq` equals its run's endpoint; P corrects while the interim is written → regenerated once; a final after an interim does not
contain the interim's range. Supplement: posted while P's step is owed / queued / running → the step still answers; 撤回 with a stale
version refused. Ask: the five (state, reason) pairs, each also on a replay. Kept from R3: P replying with an old card's id never
revives it. Migration: a fixture of each legacy shape of §8, and Down's two refusals.

## 10. Tasks, in strict order — for a builder who has not read the code
Each task: tests first (red), then code; then the CHECKPOINT: `cd app/service && npx tsc --noEmit && npx vitest run
tests/errands-one-life-*.test.ts tests/errands-p2*.test.ts tests/errands-p3*.test.ts tests/errands-p4*.test.ts tests/errands-p5*.test.ts
tests/errands-int-fix*.test.ts tests/errands-f1*.test.ts tests/errands-b-quiet.test.ts tests/errands-m2-*.test.ts` (person suites may be
edited only where §7 says a test is replaced; an `errands-m2-*`, `errands-a-*` or `errands-b-*` edit other than a statement pin of §1 is
a stop-and-report). ⚠ marks where a mistake is SILENT.
1. **Migration 096 and the deadline.** `migrations/096_person_one_life.sql`, `migrate.ts` (`DOWN_REMOVES`), README; `types.ts`
   (`ErrandRow.lastAt`), `store.ts toErrand`; `person-thread.ts tagMessage`; `engine.ts pastLifetime`; the SQL twin in `store.ts
   fuseBlockedSql`, `sweep.ts fuseHours`, `deliver.ts:1106`, `sync/read.ts:346`. Tests: `…-096.test.ts` (§8 shapes, Down), `…-deadline.test.ts`.
2. **R-close, R-open, the halt.** New `errands/person-close.ts` (`personOpen`, `closePerson`, `haltPerson`, `closePersonNow`);
   `store.ts endErrand` (named delete, `line: null`, drop `settled`), `settleErrand` (throw for a person), `owe` (throw on final/late for
   an open person card), `personCloseSql`; `extension.ts removeSupplement`; `deferred.ts endDeferred` and `sweep.ts endUnder` → person
   → `closePerson`. Shared and must keep Agent behaviour: `endErrand`, `endOrHalt`, `endDeferred`. Tests: `…-close.test.ts` (B1, H5,
   the race assertions with a hand-made card per state). ⚠ `endErrand`'s delete: an Agent errand's live row never has `upto_seq`, so
   the named delete must leave `errands-m2-*` green without edits.
3. **Every caller closes through it.** `opening.ts endThread`, `postToPerson`; `person-thread.ts declineErrand`, `personSend`
   (`admit` → `personOpen`; `{close}` → `lost()` → `closePersonNow`); `person-reach.ts endUnreachable` → `haltPerson` (callers
   `social/friends.ts unfriend`, `social/blocks.ts blockPrincipal`, `social/agent-contacts.ts setBar` / `endGrants` already hand the ids
   to `AfterCommit`); `agents/runs.ts` (`:563` the pause/delete selection: add every live person errand whose initiator is the Agent);
   `social/agent-contacts.ts interruptOthersRuns` (disable: the same); `ground.ts endWayClosed`; `agents/port-impl.ts errandAdmits`.
   Delete §7's R3 functions here. Tests: `…-endings.test.ts` (H1, H2, each close from each caller, deadline-before-sweep).
   ⚠ after `haltPerson` commits nothing may post: `agents/conversation.ts errandRefusal` and `extension.ts` posts must read `personOpen`.
4. **The fuse.** `person-thread.ts touchPerson` + the step's own insert in `personSend.after`; `opening.ts postToPerson` and A's
   word → `touchPerson`; `store.ts addReport`; fuse → `closePerson` at every site that settles today: `engine.ts settleAtPost` and
   `sweep.ts settleBy` dispatch a person errand to it (covers `postTurn`, `runEnded:909, :963`, `port-impl.ts fuseAtAdmission`,
   `errandRefusal`, `fusedThreads`, `settleLimitsIn`, `fuseHours`), and `extension.ts:283-289, :446-457, :591-595` call it directly;
   `sweep.ts mustAct`: `(not <person>) or e.next_side is not distinct from 'initiator'`. Tests: `…-fuse.test.ts` (B3, H3, H4).
   ⚠ MONEY: `target_fuse` rises only on the insertion with no active step run; assert the counters after every act in the test.
5. **Reports.** `engine.ts postTurn` person branch (§2's rule; no counters), `agents/conversation.ts:974`; `port-impl.ts reportPlan`
   (cut first message), `pagedReportPlan:2608`, `postReport` (`uptoSeq`, freshness); `loaders.ts writtenSince`. Shared: `loadReport`,
   `addReport`, `postReport` — every change behind `isPerson`. Tests: `…-reports.test.ts` (H7 and §9's report lines).
   ⚠ A REPORT LOST OR TOLD TWICE: assert `errand_reports.upto_seq` and the final's first seq in every test, not only the texts.
6. **Supplements and the ask.** `extension.ts publishExtension`, `withdrawSupplement` (version), `postHeldSupplement` / `acceptExtension`
   (`personOpen`); `errands/routes.ts` `/withdraw` body; `to-person.ts askPerson` (no reopen; the disposition); `ask.ts personAnswered`,
   the replay at `:631-637`; `agents/tools/ask.ts`. Tests: `…-supplement.test.ts` (B2 and §9's supplement and ask lines).
7. **Wire and web.** `deliver.ts` card, `sync/read.ts`, `sync/routes.ts` schema, `types.ts LineCode` (`supplement_unsent`);
   `web/data/personErrand.js, errandCopy.js`, `web/state/questionOpen.js, social.js, selectors.js`, `web/pages/ErrandCard.jsx,
   ErrandQuestion.jsx, ChatView.jsx`; `web/tests/errand-person.test.jsx`, `errand-copy.test.js`. CHECKPOINT adds `cd app/web && npm run
   lint && npx vitest run`.
8. **Sweep-up.** Remaining deletions of §7, stale comments (the review's leftovers list), the replaced R / R2 / R3 tests, README,
   `hardening.md` (H8; the fix-askperson interim with the flag). Full `npx vitest run` in both packages.
9. **Acceptance walk** on test.haiyo.org after 096: the review's scenarios by hand, then the tester's s04–s11.

## Revision 2 — each attack item → accepted / rejected
1 accepted — 096 reconciles runs and obligations, covers remaining words with a fixed `late`, tells unsent supplements; the reviewer's "late needs a listening window" is wrong for a fixed late (`port-impl.ts:959`).
2 accepted — R-close owns endpoint, line, supplement and final; outside callers halt and close under S through `endDeferred`.
3 accepted as ruled — the run ceiling is withdrawn; §3 says what bounds what.
4 accepted — the interim passes its own run's endpoint; a cut first message writes no interim; `owe` refuses final/late on an open person card. (The reviewer's "`covers_seq` is copied" is not what the row records: `port-impl.ts:2567` stores the endpoint; the defect is `addReport`'s guess.)
5 accepted — freshness at the interim's post, regenerated once; the final starts after the last written report.
6 accepted — P counted on the step's insertion only; opening and A's words count nothing; the cap closes in the transaction that reaches it.
7 accepted — R-open at every act; pause / delete / disable / switch reach idle and held cards; X deleted is X's side, not `unreachable`.
8 accepted — a posted supplement rebases P's step; 撤回 bound to the shown preview.
9 accepted — `settleErrand` throws for a person; lost-step recovery kept; no route counters; every non-`reply` route owes the interim.
10 accepted — the note comes from the locked state, also on a replay.
11 accepted — `close` on both owner surfaces, masked for P; one open rule.
12 accepted — counters rebased; Down refuses while the old code could miscount or reopen.
13 accepted — the matrix is replaced by the race assertions.
14 accepted — deletions narrowed; Agent paths and `redecided` stay; both `superseded` callbacks go; `errands-b-quiet` is not parity.
