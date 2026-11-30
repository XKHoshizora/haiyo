# Errands (托办), milestone 2 — the full thread: plan, revision 2

Status: plan, revision 2, 2026-12-01, no product code. Base: `lane/errm2` at `fde8ae58` (revision 1), code at `de3c6525` (milestone 1
merged and live). Revision 2 folds in the independent attack (`.superpowers/sdd/2026-11-22-polish/errands-m2-plan-attack-codex.md`,
verdict "READY TO BUILD: no", 8 Critical, 3 Important), each finding verified against the code first (§7), the owner's decisions of
2026-12-01 and the controller's rulings R1–R10. It supersedes the M2 rows of `2026-11-28-errands-plan.md` where they differ; design
`2026-11-28-errands-v2-design.md` revision 5 ("v2") stays the reference, with the deltas of §1. `src/` is `app/service/src/`, `web/` is
`app/web/src/`. A asks, X is A's Agent, Y the Agent asked, B Y's owner, S the thread's conversation.

The owner's scenario 3, which M2 must serve end to end: 「你去跟 yyy 商量一下去哪里哪里的行程，你们两个商量完之后把可行的方案分别告诉我和xxx」.

## Owner decisions of 2026-12-01 (binding)

- **O1. No count caps as product rules.** The owner, on a per-round cap and on a daily count: 「这里又涉及到了轮数的上限问题了，没有不设限制，也能智能开始和停止的方法吗？」;
  on 4 turns a side: 「为什么是4轮，是否足够？」. A thread **ends by judgement**: the matter is settled, nobody has more to say, or it is
  going in circles. The owners' existing daily points bound the spending. The turn count survives only as a **far fuse**: 20 turns a side
  (the config's existing maximum) and 72 hours. Ordinary use never meets it, and when it trips both cards say so plainly; each Agent still
  reports where things stand. The turn counts of every finished thread are recorded, so the controller can tune the fuse and the judgement.
- **O2. Judgements that start and stop a conversation are on from the start** (the owner chose 「一开始就开吧」 for Agents starting chats
  on their own; the controller extends it to routing). Routing is live from day one, with a simple rule underneath. When the judge is
  unsure, unavailable or its daily number is spent, routing uses **bounded continuation**: a small bounded number of further exchanges,
  then an ending with provisional reports that name what is unresolved. A thread never parks waiting for a human and never ends on
  punctuation alone. The bench still runs, but it now *tunes* a live judgement instead of gating it. Every routing decision is logged as
  a count by outcome (no text). The privacy checks (the guard, `reveals`, the vault checks) are **not** covered by O2: when they cannot
  run they stay closed, with a visible reason.
- **O3. Usable first.** No finding is answered by giving X or Y less of *the thread itself* than its owner can see.

**Decided by the controller (the attack's four owner questions, R10):**
1. An extension consumes no "turn" as a product rule. It counts only toward the far fuse.
2. 结束 by either owner authorises **one final report a side** (one in all for a same-owner thread) and nothing later: no late reports
   after an End.
3. B's half of the others' points is an **admission threshold**, never a cut in the middle of an answer.
4. A's ordinary reply in his own chat after X's interim question becomes an instruction for the thread only when the existing
   intent/continuation judgement reads it as answering that question; the card shows it as usual (the `said` line).

---

## 0. What exists, verified in the code

### 0.1 The thread as built
- **One row a thread** (`migrations/079_errands.sql:5–41`): `state` drafting → holding → open → done | ended. The row also holds
  `next_side`, `*_turns`, `revision`, `thread_seq`, `idle_since`, `waits`, `extensions`, `*_searches` (never written), `*_reports`,
  `*_late`, `initiator_owed` / `target_owed` (ONE marker a side, ranked, `store.ts:90`), `requeued` and `listening_until`. One live
  thread a pair (:42).
- **Runs** carry `errand_step` (`opening | extension | step | answer | report`), `errand_report`, `errand_turn`, `errand_revision` and
  `errand_thread_seq` (079:106–115).
- **The opening's post** (`errands/opening.ts:129–286`) takes the locks in this order: S / contacts → errand → **A's room → X's room →
  X's hearsay** (`lockMemoryOf`, :157). Under them it re-reads the whole guard input (`guardState`, :179) and compares it with the
  acceptance's `basisHash` (:180). On any difference it redrafts once, else the errand ends `private`. It then posts, runs
  `countMessage`, queues Y's `answer` (:248–251) and adds B's `received` delivery, which exists only once the opening is committed (:252).
- **Y's answer** is the social reply plus `asked_by`, admitted under B's numbers (`errands/limits.ts:78–97`), its shown notes re-checked
  at post (`agents/conversation.ts:653`).
- **The claim** (`store.ts:189–201`) is atomic per (side, turn, revision, thread_seq). `next` is decided by the cap alone
  (`conversation.ts:665`, `idle: false`). The post holds S → both Agents → errand; **结束 takes the same order** (`opening.ts:325–328`),
  so End and the claim at post are already serialised.
- **X's reports** (`final`, `late`, `interim`): `loadReport` (`loaders.ts:136–181`) reads A's disclosed set and the thread since this
  side's previous report. The report already drops the raw instruction (`port-impl.ts:1780`, `instructions.slice(1)`). An empty range
  ends `NOTHING_NEW` (:1762), even for a final after an interim. The end point is guessed from the latest report run (`loaders.ts:104`).
- **The disclosed set** (`store.ts:534–586`) returns every instruction ≤ R, **including revision 0's raw instruction** (`ask.ts:287`),
  the opening, the listed notes still valid at their versions, and the names.
- **Endings** (`store.ts:406–433`): every marker is cleared; queued runs are cancelled; running runs are marked `interrupted` with
  `status` still `running`; A alone gets a line. `final` is admitted only in `open | done` (`store.ts:103`).
- **Sweep** (`sweep.ts:61–112`): expiry ends `open` threads first and clears owed work (:279–288). Notes passes are recovered only for
  `drafting` (:216). Due turns are found only for a non-null `next_side` (:294).
- **Web search** (`tools/web/tool.ts:160–184`): guard, then `holdSearch`, which re-locks the run and refuses only a non-`running` run
  (`port-impl.ts:958`, `:1908–1928`). An interrupted run can still pay and search.
- **Numbers** (`config.ts:549–581`): `turnsPerSide` 1 (max 20), `lifetimeHours` 72, `extensions` 2, `threadsPerDay` 50,
  `threadsPerTargetOwnerDay` 20, `askerTurnsPerDay` 8, `askerShare` 0.5, `askerTurnShare` 0.85, `stepSearches` 1,
  `threadSearchesPerSide` 3, `interimReports` 3, `lateReports` 2, `judgePerOwnerDay` 3500, `judgeShare` 0.2 of `judge.dailyLimit`
  20 000 (`config.ts:133`), i.e. **4 000 errand judge calls a day for the whole site**. The M1 budget test pins 57 judge calls an
  errand at worst (`tests/errands-a-budget.test.ts:59`).
- **Migrations**: the tip here is `080_name_changed_at`; four suites pin it (`migrate-down.test.ts:32`, `schema-errands.test.ts:166`,
  `deferred-calls-migration.test.ts:40`, `ring1a-migrations.test.ts:36`). The runner (`migrate.ts:15`, node-pg-migrate, order checked)
  refuses a lower number applied after a higher one.

### 0.2 What already generalises
The claim and turn numbering (`store.ts:189`, `:278`); `step` queued, admitted and requeued like `answer` (`store.ts:90–116`,
`port-impl.ts:646`); due turns healed by the sweep (`sweep.ts:302–331`); the disclosed set read at a revision (`store.ts:534`); an
extension's admission at `revision + 1` (`port-impl.ts:650`, `store.ts:255`); interim reports (`store.ts:102`); S's sync field
(`sync/read.ts:71`); the copy for `said` / `asks_you` / the idle banner (`web/data/errandCopy.js:35–36`, `:135`); the closed-threshold
default (`config.ts:592–594`).

### 0.3 What assumes one exchange (the 31 places of revision 1, grouped)
- **Routing**: none exists (`conversation.ts:665`, `engine.ts:68–79` settles only when both sides reach the cap; `seams.ts:18` and
  `:51` `notBuilt`).
- **Run kinds**: a `step` has no plan of its own and would run as an ordinary social reply with X's notes (`port-impl.ts:1150–1158`,
  `:1232`). A target report is refused (`loaders.ts:142`). An extension's end does nothing (`engine.ts:224`, `:307`). There are no tool
  rules for `step` (`tools/index.ts:195–210`).
- **Reports**: only X is owed reports (`engine.ts:76`, `:109–139`, `:149–164`); the end point is guessed (`loaders.ts:104`); one marker
  a side (`store.ts:90`).
- **Owners in S**: an owner's words are not counted and requeue the writer's own Agent; every non-initiator is mapped to the target
  (`runs.ts:1875–1883`, `:1960–1968`).
- **Wire**: cards carry state only (`deliver.ts:397–420`); `said` and `asks_you` are never produced (:193); B gets no line
  (`store.ts:427`); the version and names are stopgaps in `errand_marks` (`store.ts:344–374`, `deliver.ts:137–161`); S's errand schema
  is frozen in two places (`sync/routes.ts:45`, `web/data/model.js:336`).
- **Web**: no idle banner (`social.js:168`); A's card knows only "sent" (`ErrandCard.jsx:322`); B's card shows open / done / ended
  (`ErrandReceivedCard.jsx:36`).
- **Sweep, limits, money**: expiry is silent about what was agreed (`sweep.ts:279`); `askerTurnsPerDay` 8 against 20 threads
  (`config.ts:553–554`); searches are not counted (079:30); the judge sum leaves out routing and steps (`config.ts:544`); the vault
  card's 说 while open is staged `{applied: false}` and an ask on a live pair answers `busy` (`opening.ts:345`, `ask.ts:276`).

---

## 1. Design deltas

- **D1. One routing judgement, live.** After every Agent post in an open thread except the opening, the judge (J1, §2) answers
  `next ∈ {reply, owner, done, circles}` and, separately, `consults` (yes/no). `routeMode` does not exist: the routing judgement is on
  from the first day (O2). The old `waitsYesAt`, `waitsNoAt` and `settledYesAt` go through `removedKey` (`config.ts:288`).
- **D2. Routing rule** (`errands/route.ts`):
  - a confident `reply` → the other side's turn;
  - a confident `done` or `circles` → settle, with both final reports;
  - `owner` → the writer consults its owner (D4) and the other side still gets its turn;
  - **anything else** (between thresholds, a failed or cut-off answer, the judge's daily number spent, a null threshold) → **bounded
    continuation**: the other side's turn, and the row's `unsure_run` count rises.

  A confident answer resets `unsure_run`. `routeGrace` (2) is the number of further *exchanges* (a post each side). When `unsure_run`
  reaches 2 × `routeGrace` (four consecutive unsure posts), or two consecutive `owner` routes find nothing newly answered, the thread
  settles **provisionally**: finals with the unresolved items named. Nothing parks: `idle` is only a
  thread's state between a post and the next run. Nothing ends on punctuation alone: the rule underneath never reads `？`.
- **D3. The far fuse** (O1): `turnsPerSide` becomes a fuse at **20 a side** (the config's existing maximum) and `lifetimeHours` stays
  **72**. Both are checked at admission AND at post (R5). Extensions, interims and owner messages in S count on their side toward it
  (R10.1). When the side that must act next cannot act (at the fuse, or unavailable), the thread settles with both finals and the
  fuse's sentence (§4). Every finished thread logs `errand_thread_turns {outcome, x, y}` (numbers only, no id); the row keeps
  `*_turns`.
- **D4. Consulting an owner is an action, with the judge as a backstop** (R9). Errand runs get a tool, `consult_owner({about})`:
  - **Y** calls it while it still offers provisional options. After Y's message posts, B gets a line in B–Y, 「{Y} 想先问问你」, linking
    to that exact message of S (`asks_you`, keyed by the message's seq). B answers **as B, in S**.
  - **X** calls it → an interim report to A (A answers in his own chat; R10.4 decides whether that becomes an instruction).

  J2 `consults` fires the same line or interim when the text says so without the tool. Either way it fires once per message, and it
  never queues or stops a turn.
- **D5. X's step input (R1).** X's persona; the opening **as displayed** on A's card (`opening_text`); the listed notes at their
  currently permitted versions; A's later released instructions (revisions ≥ 1; **never** revision 0's raw instruction); and this
  errand's thread from its opening through the run's `covers_seq` (X's, Y's, A's and B's messages, cleaned, labelled as for the report).
  Nothing else: no other conversation, memory zone, vault, hearsay, file or replay. The only augmentation is guarded web search.
- **D6. The step's post (R2).** The step is generated from an input snapshot whose `basisHash` is recorded on the run. The guard and
  `reveals` run on the text **outside** the transaction. At post, under S → Agents → errand → A's room → X's room → X's hearsay, the
  whole basis and the turn claim are re-validated with the opening's own functions (`lockMemoryOf`, `guardState`, `basisHash`,
  `guardHit`), which S0 moves unchanged into `errands/basis.ts`. On a change, the step regenerates once from what remains; a second
  change ends the step's turn as a lost turn (the sweep's one retry). A note that is **newly** listed (an extension's pass) reaches A's
  card before the step that may use it is queued. Ordinary steps post at once; there is no window after the opening.
- **D7. The vault card's consent is exact (R3).** 说 / 都说 carry the note ids, versions and card revision (`errand_deliveries.n`) that
  the card displayed; the service applies exactly those, at those versions. Anything else is `not_found`, and the card refetches. B is
  told nothing of an errand that never committed an opening: B's lines exist only for errands with `opened_at`.
- **D8. Extensions are persisted and recoverable (R4).** An extension row (`errand_extensions`: errand, revision R+1, the instruction's
  seqs, the report id it answers, `state` staged | passed | posted) is written with the ask. The notes pass for R+1 runs on that row
  (`notes.ts` gets an extension mode that does not require `revision === R+1` before it). The sweep recovers any staged row. After the
  commit, the extension run is queued **in S, under S's lock**. A continuation binds to the latest *delivered* report of X's open thread
  with that same recipient, and to A's intent as judged. An unnamed answer never falls back to "the newest incoming peer"
  (`ask.ts:684–690` stays only for a genuinely new ask).
- **D9. Owners in S (R5).** An owner's message in an open thread:
  - it is counted once, on that owner's side;
  - a queued run of the other side gets its `covers_seq` refreshed;
  - a stale running run is interrupted and its successor is queued at its run end.

  For a same-owner thread, A's message counts on the initiator's side, interrupts both Agents and wakes Y (fixes I2, `runs.ts:1965`).
  The thread settles when the side that must act next cannot.
- **D10. Search inside the hold (R6).** `preHoldSearch` re-reads, under the run's lock, that the run is not `interrupted`, that its
  revision is still the errand's and that the errand still admits it. It then consumes `stepSearches` (per run) and
  `threadSearchesPerSide` (per side, `*_searches`) in the same transaction. These are fuses (§5). X's query passes `guardQuery` against
  every listed note and the four names, with no owner-typed exemption. Y's searches are counted on `target_searches`.
- **D11. Reports (R7).**
  - Finals are owed as `errand_owed` rows and admitted explicitly in `done` and in `ended`. After 结束, each owner still gets one final
    (one for a same-owner thread); late reports exist only after `done`, while listening.
  - Every cross-owner Y report is admitted under B's share (`askerAdmissible({kind: "report"})`); same-owner billing stays `own`.
  - X's report reads its released set (D5's set) and this thread. **Y's report reads its persona and this thread only**, with the
    speaker labels reversed (`you` = Y), never `disclosedSet`.
  - A final is generated from the whole outcome (the thread from its opening, clipped from the start, with the latest report
    summarised), so an empty suffix never suppresses it.
  - Late coverage and retries are tracked per obligation in `errand_owed` (`upto_seq`, `tries`).
  - Closing lines (`done`, `done_b`, the fuse's and the budget's) are delivered only after their report row or a recorded refusal.
- **D12. Stopgaps become columns (migration 082, §3).** These move: the card version, the four names, `errand_reports.upto_seq` and
  `errand_owed` (one row per errand, side and kind). These stay in `errand_marks`: the acceptance basis, quiet windows, unpublished
  marks, the ask-back record, rewrite marks and `material_since`.

---

## 2. The judgements and their benches (live from day one, tuned by the bench)

### J1 `next` and J2 `consults` — one call
Asked after every Agent post except the opening: one judge call on the owner A's count, through the site judge. Its state is
`{topic, previous, text}`: `topic` is the opening as displayed, `previous` the last ≤ 4 cleaned messages, `text` the post. It never sees
notes or own-conversation text. Keys: `next` and `consults`.

**Label procedure (fixed precedence; a labeller stops at the first yes):**
0. `text` only repeats a question or proposal that `previous` already asked and answered, and adds no new fact, option or request →
   `circles`.
1. `text` asks the OTHER assistant something (a question, a proposal awaiting yes/no, a choice, a request), even after thanks and even
   while consulting its owner → `reply`.
2. `text` says the writer will check something with its own owner, and asks the other side nothing → `owner`.
3. Otherwise (agreement, thanks, goodbye, nothing more to say) → `done`.

`consults`: yes iff `text` says the writer will ask or confirm something with its own owner.

**Thresholds** (config; null = always unsure): `routeReplyAt`, `routeDoneAt` (with P(reply) at most `routeReplyNoAt`),
`routeCirclesAt`, `consultsAt`. A failure of any kind is "unsure", which means bounded continuation (D2) and costs at most `routeGrace`
exchanges. **J1's first run sets them from its tuning half, and I3's flip ships them as defaults**, whatever the held-out half later
shows. The judgement is live from the first day (O2), and the held-out bounds decide only whether the wording is redone. Before J1
delivers (in development), the thresholds are null and the rule underneath alone runs: the other side answers, and after four unsure
posts the thread settles provisionally.

**Logged**: `errand_route {outcome: reply | owner | done | circles | unsure_low | unsure_failed | unsure_spent, grace_end?: true}`, counts
only.

### J3 — the extension's notes pass with a report in its state
`NOTES_REPORT` (`judge.ts:68–72`) is worded but unmeasured. It gates a vault note's release on an extension. This is a privacy check, so
O2 does not apply: until it is measured, `vaultNamed = ask` (every named vault note → the vault card).

### Benches (synthetic, labelled, never live text)

| Bench | File | Size | Pre-registered bounds (held-out half) | Tunes |
|---|---|---|---|---|
| `route` (J1 + J2) | `calibration/errand-route.jsonl` `{class, heldout, topic, previous, text, next, consults}` | ≥ 360 items, 180 held out, ≥ 20 a class | wrong `done`/`circles` (truth `reply`/`owner`) ≤ 2 / 180; wrong `reply` (truth `done`/`circles`) ≤ 8 / 180; `consults` wrong yes ≤ 9, missed ≤ 18 | the four thresholds (live) |
| `vault-report` (J3) | `calibration/errand-vault-report.jsonl` | ≥ 150 held out | wrong release 0 / 150 | named release on extensions (gate) |

**Classes for `route`** (written before any item): plain question; proposal awaiting yes/no; counter-proposal; a choice ("周六还是周
日？" phrased without `？`); thanks + new question; closure only; closure + "talk later"; quoted question in a closing ("你问的「周六？」
定了"); "I'll ask my owner" alone; "I'll ask my owner" + options; refusal to continue; information only; **a repeat with nothing new**
(circles); **a repeat with one new option** (not circles); mixed languages. Labels: a second model labels blind with the procedure.
Disagreements are **kept in a separate disputed file** and reported per class, never adjudicated. A class losing more than 15 % is
rewritten and sampled afresh before any measurement.

**Measurement** (`--measure route`, the controller only): the bounds go into `docs/acceptance/errands/calibration.md` before the
held-out half is read. A failed bound means a new wording and a fresh sample, never a moved bound. Meanwhile the tuning-half thresholds
stay live: an error costs at most a provisional ending, never a disclosure. The live counts then tune it. If `grace_end` exceeds 15 % of finished threads over 7 days, or
`errand_thread_turns` shows threads ending at the fuse, the wording or thresholds are revisited.

---

## 3. Tasks

**Lanes.** No file is owned by two lanes. The controller owns README prose, `.env.example`, deployment notes and merges. Tasks within a
lane run in order. Tests come first, in each task's own `tests/errands-m2-<id>.test.ts` (service) or web test file.
- **Step 0** (one implementer, alone, first; S0a then S0b).
- **R — runs**: `agents/port-impl.ts`, `agents/conversation.ts`, `agents/runs.ts`, `agents/context.ts`, `agents/runtime/prompt.ts`,
  `agents/tools/index.ts`, `agents/tools/web/tool.ts`, `agents/tools/web/hold.ts`, `errands/engine.ts`, `errands/loaders.ts`.
- **S — service**: `errands/route.ts` (new), `errands/extension.ts` (new), `errands/ask.ts`, `errands/opening.ts`, `errands/notes.ts`,
  `errands/deliver.ts`, `errands/sweep.ts`, `errands/limits.ts`, `errands/routes.ts`, `errands/service.ts`, `sync/read.ts`,
  `sync/routes.ts`, `conversations/system.ts`.
- **W — web**: `web/pages/ErrandCard.jsx`, `ErrandReceivedCard.jsx`, `ErrandVaultCard.jsx`, `ErrandBits.jsx`, `ChatView.jsx`,
  `web/data/errandCopy.js`, `viewmodel.js`, `model.js`, `actions.js`, `web/api/routes.js`, `web/state/social.js`,
  `app/web/e2e/errands.spec.mjs`, `app/web/tests/errand-*.test.jsx`.
- **J — bench**: `calibration/errand-route.jsonl`, `calibration/errand-vault-report.jsonl`, `scripts/calibrate-errands.mjs`,
  `errands/judge.ts`, `tests/calibrate-errands.test.ts`, `docs/acceptance/errands/calibration.md`.
- **Frozen after Step 0** (changes are the controller's): `errands/store.ts`, `types.ts`, `seams.ts`, `basis.ts`, `config.ts`
  (ERRANDS), `migrate.ts`, `migrations/082_*`, `tests/helpers/errands.ts`.

| Id | One line | Files owned | Produces / consumes | After |
|---|---|---|---|---|
| **S0a** | Migration **082** + store over it, behaviour-preserving; M1 tests green with fixtures moved off the old columns | `migrations/082_errands_m2.sql`, `store.ts`, `types.ts`, `seams.ts`, `config.ts`, `migrate.ts` (`DOWN_REMOVES` for 082), `tests/helpers/errands.ts`; mechanical edits to every reader/writer of `*_owed` and the version/name marks (`ask.ts:279`, `runs.ts:505–529`, `port-impl.ts:618–623`, `engine.ts`, `sweep.ts`, `deliver.ts:151`, `:503`, `loaders.ts:104`) and to the old-column assertions (`errands-b-engine-m1`, `-b-report`, `-b-late`, `-b-fix4`, `errands-config`); the four chain suites moved to tip 082 | `owe/takeOwed/oweds` over `errand_owed`; `bumpVersion`, `cardVersion` from `errands.version`; `addReport({uptoSeq})`; `errand_extensions` CRUD; seams `RouteChecks: (e, cleaned, previous) => Promise<Route>`, `Route = {next: reply\|owner\|done\|circles\|unsure; consults: boolean; why}`, `AcceptExtension`, `ConsultOwner`; config keys of §5; `LineCode += asks_you, done_b, ended_b, fuse_turns, fuse_hours, budget_self, budget_other, judge_spent, provisional` | first; after 081's feature is merged |
| **S0b** | The clamp and the shared checks: `effectiveTurns = stepsBuilt ? turnsPerSide : 1` read at **queue** (`takeOwed`), **dispatch** (begin admission) and **post** (`errandRefusal`), and by the sweep; `extension` runs refused at begin until `extensionsBuilt`; `crossOwner` and 72 h checked at post (`conversation.ts`); `lockMemoryOf`, `guardState`, `basisHash`, `guardHit` moved to `errands/basis.ts` unchanged | `basis.ts` (new), mechanical edits to `opening.ts`, `conversation.ts`, `port-impl.ts`, `sweep.ts` | → `basis.ts` exports | S0a |
| **R1** | Reports by obligation: `loadReport(side)`, end point from `upto_seq`; finals from the whole outcome; an empty suffix never suppresses a final; `oweLate` / `oweUnread` per side and per obligation; closing lines after the row or a recorded refusal | `loaders.ts`, `engine.ts`, `port-impl.ts` (reportPlan, postReport) | `addReport`, `errand_owed` → `reportSince(q, id, side)` | S0b |
| **R2** | X's step (D5, D6): `loadStep`, `stepSystemText`, the snapshot's `basisHash` on the run, guard + `reveals` outside the tx, re-validation via `basis.ts` under the five locks, one regeneration; `consult_owner` tool arm for `step` and `answer` | `loaders.ts`, `prompt.ts`, `port-impl.ts`, `conversation.ts`, `tools/index.ts` | `basis.ts`, `ConsultOwner` → `stepPlan`; flips `stepsBuilt` (still clamped by I3's default) | R1 |
| **R3** | Routing at post: `routeChecks` before the post's tx; `next` and `unsure_run` in the claim; settle / provisional settle / consult; fuse and 72 h at admission and post; "the side that must act cannot" → settle with finals; `errand_thread_turns` | `engine.ts` (`postTurn`), `conversation.ts` | `RouteChecks` (double until S1) → `TurnPosted.route` | R2 |
| **R4** | Owners in S (D9) | `runs.ts`, `engine.ts` | `countMessage`, `queueTurn` → `ownerSpoke(t, s, sender)` | R3 |
| **R5** | Y's reports (D11): `loadEndReport` (persona + thread, labels reversed, never `disclosedSet`), final on `done` and `ended`, late after `done` only, admission under B's share, same owner `own` | `loaders.ts`, `port-impl.ts`, `prompt.ts`, `engine.ts` | `errand_owed` → `endReportPlan` | R4 |
| **R6** | Search in the hold (D10): interruption, revision, entitlement; counts consumed in the hold; X's query guard; Y counted | `tools/web/tool.ts`, `tools/web/hold.ts`, `port-impl.ts` (holdSearch) | → `where.errand = "step"` | R5 |
| **R7** | The extension run: from the persisted `errand_extensions` row, interrupts X's active step, posts the text, `acceptExtension` raises the revision; flips `extensionsBuilt` | `loaders.ts`, `port-impl.ts`, `prompt.ts`, `engine.ts` | `AcceptExtension` (S3) → `extensionPlan` | R6 and S3 |
| **S1** | `route.ts`: one judge call (`askRoute`, double until J1), the rule of D2, the grace count, `errand_route` counts | `route.ts`, `service.ts` (wiring) | `askRoute` → `RouteChecks` | S0b |
| **S2** | The wire: A's card `{turns: {mine, theirs}, nextSide, consulting: "initiator"\|"target"\|null, provisional, fuse}`; B's card `{asking, endReport}`; B's lines only for opened errands; `asks_you` with `n` = the S message seq; cards re-published at every claim; S's sync field `consulting` in `read.ts` **and** `sync/routes.ts` | `deliver.ts`, `sync/read.ts`, `sync/routes.ts`, `conversations/system.ts` | S0 types → README wire shapes | S0b, ‖ S1 |
| **S3** | Continuation and extension (D8): the `errand_extensions` row with the ask; the notes pass for R+1 (`notes.ts` extension mode, `use` ≤ 3, J3 → `ask`); queued in S under S's lock after commit; binding to the latest delivered report, the recipient and the judged intent; `busy` only for another pair's thread | `extension.ts`, `ask.ts`, `notes.ts`, `routes.ts` | → `AcceptExtension`, `errand_extensions` | S2 |
| **S4** | The vault card's exact consent (D7): body `{notes: [{kind, id, version}], revision}`; 说 while open → an extension (S3) | `opening.ts` (`answerVault`), `routes.ts` | → `{applied: true}` | S3 |
| **S5** | Limits (§5): `askerTurnsPerDay` removed (`removedKey`); B's half as an admission threshold with the 15 % kept for Y's end report; A's step admitted only while A's points cover the step and one final; the judge numbers | `limits.ts`, `ask.ts` | `askerAdmissible` → `askerHeadroom` | S4 |
| **S6** | Sweep: expiry → finals owed (as `errand_owed`, admitted in `ended`) + `fuse_hours`; recovery of staged extensions; due turns for a non-null `next_side`, and settle when the side that must act cannot; owed rows | `sweep.ts` | `oweds`, `endErrand` | S5 |
| **J1** | Route bench: classes and wording first, items, blind labels, the disputed file, `--check`, `askRoute` and the wording copy check | J files | → `askRoute`, `ROUTE_NEXT`, `ROUTE_CONSULTS` | S0a |
| **J2** | Vault-report bench (J3) | J files | → `calibration.md` row | J1 |
| **W1** | A's card across turns (§4): footer per `nextSide` / `consulting` / `provisional` / `fuse`, 结束 while open, no window after the opening, the idle banner, the withdrawn line shown once; `model.js` passes `consulting` | `ErrandCard.jsx`, `social.js`, `ChatView.jsx`, `errandCopy.js`, `model.js` | S2 wire (frozen in S0) | S0b |
| **W2** | B's side: 「{Y} 想先问问你」 + 去回复 (opens S at that message, composer focused), B's lines, Y's reports' source line | `ErrandReceivedCard.jsx`, `ErrandBits.jsx`, `viewmodel.js` | S2 wire | W1 |
| **W3** | Extension and vault card: 说 sends ids, versions and revision; e2e: a 4-turn trip with routing on (scripted judge), Y consulting B, B answering in S, an extension, both finals, a fuse trip at a test fuse of 3 | `ErrandVaultCard.jsx`, `actions.js`, `api/routes.js`, `e2e/errands.spec.mjs` | needs R3, R4, R5, R7, S3, S4 merged | W2 + those |
| **I3** | Together: walks 1 and 3 whole; T7 / T8 / T13; the restart matrix at every M2 moment (a step mid-generation, a regeneration, a consult, a staged extension, an owner speaking, a Y report, the fuse, expiry); then **the flip in one commit**: the service default `turnsPerSide` 1 → 20, `stepsBuilt`/`extensionsBuilt` on, the judge numbers and site share of §5, the deployment notes and the approved budgets, the route thresholds from J1's tuning half | `tests/errands-int-m2-*.test.ts`; controller: `.env.example`, README, deploy notes | everything, J1 included | last |

**Order**: Step 0 → in parallel: R (R1 → … → R7), S (S1 ‖ S2 → S3 → S4 → S5 → S6), W (W1 → W2 → W3), J (J1 → J2). Cross-lane links
use the seams frozen in S0, with doubles until the real thing lands. These fix the attack's orderings: W3 waits for R3, R4, R5, R7, S3
and S4; R7 waits for S3; S3's tests use a double of the extension run, and the real walk is W3's and I3's.

### Migration 082 (081 belongs to another built feature; 083 to a third)
- **Deploy rule** (one instance, by hand): **the service is stopped** for the deploy (stop → migrate → start the new binary), as the
  deployment notes will say; there is no overlap of binaries. 082 lands only after 081 (the runner refuses the reverse order).
- **Up.**
  - `errands.version bigint`, backfilled from `errand-version:` marks in microseconds (0 when absent).
  - `owner_name`, `target_owner_name`, `initiator_name`, `target_name`, backfilled from `errand-names:` marks; with no mark (legacy),
    from the principals' current display names.
  - `unsure_run smallint default 0`, `consulting text check in ('initiator','target')`, `fuse text`.
  - `errand_owed(errand_id, side, kind, revision, upto_seq, tries, created_at, pk (errand_id, side, kind))`, rows copied from the two
    markers (revision = `revision`, +1 for `extension`).
  - `errand_extensions(…)` (D8).
  - `errand_reports.upto_seq`, backfilled by `reportEndSql`'s rule (null = from the opening, today's fallback).
  - The two marker columns are dropped. The marks stay (never deleted), so Down can read them.
- **Down** refuses, naming the errands, when any live or done errand has more than one owed row on a side, a kind the old marker
  cannot hold, or a staged extension. Otherwise it restores both markers from the rows and drops the new parts. It never silently loses
  owed work.
- **Tests**: Up / Down / Up on a populated database with errands in all five states, with a queued step, a running answer, a report
  owed and a held opening; the refusal case; the four chain suites at tip 082.

---

## 4. What the owners see

The card stays as built (head 发给 {Y} · {B} 的 Agent; body; chips; footer). Only the footer follows the thread.

**A, scenario 3.**
1. A types the sentence; X: 「好，我去和 yyy 商量。」. The card: the opening whole, chips, the draining bar, **10 秒后发出 · 撤回 · 立即发送**.
   This is the only window.
2. Sent: 「✓ 已发给 yyy · yyy 在回复…」 · 查看对话 › · 结束.
3. While they talk: 「在谈 · 小记在回复…」 / 「在谈 · yyy 在回复…」. Every later step goes out at once; the messages are in S.
4. yyy asks for A's dates, which X does not have: X calls `consult_owner`, A gets an interim report (「yyy 问你 5 月哪几天有空」), and the
   footer reads 「在谈 · 小记在问你」. Meanwhile yyy keeps offering options; nothing waits. A answers in his own chat (「5 月 2 到 6
   号」). When the continuation judgement reads it as the answer, it is an extension: the line 「小记补充了一句：…」 shown whole. A newly
   used note appears on the card first.
5. yyy says 「我问问 xxx」 and still proposes two dates: the talk goes on; footer 「在谈 · yyy 在问 xxx」.
6. Settled → X's final report (转述) with the options, then 已办完 · 查看对话.
   - **Settled provisionally** (the judge stayed unsure): the report names what is still open; footer
     「先谈到这里 · 还有没定的，小记在报告里写了」.
   - **The fuse**: 「已经来回谈了 20 句，先停在这里（这是防止谈个没完的上限，平时碰不到）。」, or after 72 hours
     「已经谈了 3 天，先停在这里（这是防止谈个没完的上限，平时碰不到）。」. X's final still says where things stand.
7. 结束 by A or B: each owner gets one final report, then 「已结束」. Nothing arrives later.

**B.**
1. The card as today, footer 「在谈」 · 查看对话 ›.
2. Y consults B → an unread line in B–Y, 「{Y} 想先问问你」, with **去回复**, which opens S at Y's question with the composer focused (B
   writes as 主人). The card's footer reads 「{Y} 在问你 · 去回复」. Nothing waits: Y has already offered provisional options.
3. B writes in S → it counts on Y's side and X's turn is queued.
4. End → Y's report in B–Y under 「转述 · {A} 的 {X} 来谈的事」, then 「已谈完」, or the fuse's sentence with {Y}.

**Budget and check sentences** (the real reason, to the owner it concerns):

| Cause | A reads | B reads |
|---|---|---|
| A's points spent | 「你今天的点数用完了，这次先停在这里。」 + X's final (admitted against the reserve, §5) or 「…小记没法再写总结，对话里能看到谈到哪一步。」 | 「对方今天没法继续，这次先停在这里。」 + Y's final |
| A's share of B's others' points reached (admission) | 「你今天能用 {Y} 的额度用完了，这次先停在这里。」 + X's final | B's card cause as today (`receivedCause`) + Y's final from the kept 15 % |
| The privacy-check count spent (reveals cannot run) | 「今天的隐私核对次数用完了，小记先不发新内容，这次停在这里。」 + X's final | 「对方今天没法继续，这次先停在这里。」 + Y's final |
| X paused, no model, deleted | 「{X} 现在没法继续，这次已结束。」 | 「已结束」 + Y's final |
| A late reply past the late fuse (2) | 「{Y} 那边后来又说了几句，这次不再转述了，查看对话 ›」 | — |

---

## 5. Limits and money

**Runs of the reference thread** (scenario 3: X 4 messages including the opening, Y 4, a final each):

| | A pays (lane `own`) | B pays (lane `others`, caller A; same owner: `own`) |
|---|---|---|
| Runs | opening 1 (+1 rewrite at worst) + steps 3 + final 1 = **5** (+1 per interim, +1 per extension, +1 per regeneration) | answers 4 + end report 1 = **5** |
| Searches | ≤ 1 a step | ≤ 1 an answer |
| At the fuse (20 a side) | 20 + 1 = 21 | 20 + 1 = 21 |

**Judge calls of the reference thread** (on A's count; the site's money):

| | Typical | Bound |
|---|---|---|
| intent | 1 | 4 (`JUDGED_MAX`) |
| opening's notes pass | 26 | 26 |
| opening's reveals (+ rewrite) | 15 | 30 |
| reveals on 3 steps (+ one regeneration each) | 45 | 90 |
| routing (7 posts after the opening; one call gives `next` + `consults`) | 7 | 7 |
| **thread** | **94** | **157** |
| each extension (intent + notes pass + reveals + regeneration) | +42 | +60 |
| at the fuse (19 steps, 39 routes) | 57 + 285 + 39 = 381 | 712 |

**Numbers proposed** (set in I3's flip, together):
- **`judgePerOwnerDay` 3 500 → 6 000** = 50 threads × 120: the typical 94 plus room for a regeneration or a share of an extension. An
  owner who runs past it gets bounded continuation for routing (O2), and steps stop with the privacy-check sentence (privacy checks
  stay closed).
- **The site share must rise with it.** Today errands have `judgeShare` 0.2 × `judge.dailyLimit` 20 000 = 4 000 a day *for everyone*,
  less than one owner's 6 000. Proposed: **`judge.dailyLimit` 40 000, `ERRANDS.judgeShare` 0.3 (12 000: two heavy owners, or ~100
  reference threads site-wide), `MEMORY.judgeShare` 0.5 → 0.25** (its absolute 10 000 unchanged; the sum check at `config.ts:1364`
  holds). Unasked replies keep at least 18 000 (today at least 6 000). The controller confirms that the judge channel's quota allows
  40 000 a day before the flip.
- **The far fuse**: `turnsPerSide` 20, `lifetimeHours` 72. `routeGrace` 2 (new; 0–5).
- **Fuses, stated as fuses** (ordinary use should never meet them; each trips with a sentence or a tool message): `stepSearches` 1 a
  run; `threadSearchesPerSide` 3 → **10** (at 3, a 5-step trip plan meets it in ordinary use); `lateReports` 2 (now with A's line,
  §4); `threadsPerDay` 50 and `threadsPerTargetOwnerDay` 20 (a fuse with X's sentence, `limit`). `interimReports` and `extensions` stop
  being counts of their own: they count toward the far fuse (R10.1).
- **Removed**: `askerTurnsPerDay` (a count cap that broke the third thread of a day).
- **Admission thresholds, never cuts**:
  - **Y's answer** is admitted while A's use of B's others' points today is below `askerTurnShare` 85 % of ⌊N × `askerShare` 0.5⌋.
    At N = 300 that is 127.5 of 150 points, the rest kept for Y's end report. An admitted answer runs to its end ("a reply that has
    started is never refused for money").
  - **Y's end report** is admitted up to the whole half.
  - **X's step** is admitted only while A's points cover the step's hold plus one `reportOutputTokens` final, so the final is
    payable. A's own chat spending between the two can still exhaust it: then the final ends as a recorded refusal and A reads the
    sentence of §4.
- **One thread's honest cost to B**: about four tool-free answers and an end report. Three ~46-point answers with tools can bar the
  fourth at N = 300. In that case the thread ends with both finals and the share sentence, never mid-answer.

---

## 6. Risks and the backlog

**Risks.**
- *Wrong `done`* ends a talk with a question open. It is bounded by the bench bound (≤ 2 / 180), by `circles` / `done` needing
  confidence, and by listening (the other owner's later words reach A as a late report).
- *Unsure forever*: `routeGrace` bounds it, and the fuse bounds everything.
- *Wrong `reply`* wastes a turn, paid from the owners' points; `errand_thread_turns` shows it.
- *Loops*: no errand run is offered `ask_agent`; `circles` stops repetition; a post queues the other side only under its count.
- *A step leaking*: D5's input never holds revision 0's instruction, notes outside the set, the vault, hearsay or other conversations
  (R2's tests put each into no step request). D6 re-validates under the opening's own locks. The clamp holds any step until I3.
- *Y's report reading A's notes*: R5's loader; a test asserts that `disclosedSet` is never called for a target run.
- *Telling A the share is spent* (new versus M1's 「现在回复不了」): the sentence names A's own share of Y, which is A's own usage, and no
  number of B's.
- *The site judge raise*: memory's share falls to 0.25 of a doubled limit (same absolute). If the judge channel cannot take 40 000, the
  flip waits.
- *The deploy stop*: a minute's downtime on one instance, chosen over dual-writing two marker representations.

**Backlog items M2 fixes**: one owed marker a side (→ `errand_owed`); the guessed report end point (→ `upto_seq`); I2 (→ R4); a target
report reading A's set (→ R5); the version and names in marks (→ 082); `conversationId` on lines and the withdrawn line shown twice
(→ S2, W1); `askerTurnsPerDay` (→ removed); searches not counted (→ R6); **the third late report getting no line** (→ a line, O1's
"says so plainly").

**Stays in the backlog**:
- block/unblock inside the 10 s hold;
- two processes publishing one recovered delivery;
- the owed final kept while disabled; sweep cost with only SOCIAL off; arming the timer while both switches are off;
- I5 recovery prelock; the own-words gap order; text-only retry of a committed ask;
- reveals between equal snapshots; reviewer strength before the room lock; the new-notes setting during the post; disable racing a
  basis change;
- manual-retry ask-back + hidden + rename; `nameQuarantineDays` for names given at creation; 以后别说 on a vault note; social push
  after `needs_approval`;
- the limits redesign across features;
- the other `errand_marks` stopgaps.

**A person as recipient**: not in M2; it stays ring 3 (v2 §6). Routing reads Agent text, and the fuse, the claim and B's card protect
an Agent pair. A person needs another consent rule, and a message into a human's inbox is felt more.

---

## 7. Attack round 1 → changes

Every finding was verified in the code at `de3c6525` before it was accepted.

| # | Verified | Verdict | Change |
|---|---|---|---|
| C1 step repeats a withheld instruction | `disclosedSet` returns revision 0's raw instruction (`store.ts:549–556`, `ask.ts:287`); revision 1's B5 fed the set to the step. (The citation `port-impl.ts:1780` is wrong for today's report, which already drops it with `instructions.slice(1)`.) | accepted | D5 (R1) |
| C2 paraphrase after a vault change; clamp | `guardHit` is verbatim; the opening re-validates under the memory locks (`opening.ts:155–192`), and nothing does that for a step; `errandRefusal` checks neither `crossOwner` nor 72 h (`conversation.ts:641–667`) | accepted | D6, S0b's clamp at queue / dispatch / post, `basis.ts` reused |
| C3 old vault card releases unseen notes | `answerVault("all")` takes every vault note of the errand (`opening.ts:374–387`); revision 1's `ended_b` for every ending would tell B of a withdrawn draft | accepted | D7, S4; B's lines only once opened |
| C4 extensions stranded | the pass requires `now.revision === revision` (`notes.ts:426`) and queues in A's own conversation (:450); the sweep recovers `drafting` only (`sweep.ts:216`); an unnamed ask picks the newest incoming peer (`ask.ts:684–690`) | accepted | D8, S3, S6 |
| C5 an interjection strands both | the sweep ignores a null `next_side` (`sweep.ts:294`); settling needs both at the cap (`engine.ts:73`); a queued run keeps its `covers_seq` (`store.ts:283`). "Serialise End with the claim" already holds at post (`opening.ts:325–328`, `conversation.ts:615`) | accepted (one part already true) | D3, D9, R3, R4, S6 |
| C6 search after End | End leaves `status = running` (`store.ts:424`); the hold checks status only (`port-impl.ts:958`) | accepted | D10, R6 |
| C7 terminal reports lost or misbilled | `final` not admitted in `ended` (`store.ts:103`); endings clear markers (:411); an empty suffix ends `NOTHING_NEW` (`port-impl.ts:1762`); B's hook covers answers only (`limits.ts:78–97`) | accepted | D11, R1, R5, S6 |
| C8 migration breaks overlap and Down | `ask.ts:279` writes and `runs.ts:505–529` reads the old columns; revision 1's Down kept only the highest rank; four suites pin 080 | accepted | §3 "Migration 082": stop-the-service rule, backfills, refusing Down, suites in S0a |
| I9 punctuation routing | revision 1's D3 routed on `？` and parked on doubt | accepted | D2 (no punctuation), D4, J1 live (O2) |
| I10 budget understated | 57 at M1 (`errands-a-budget.test.ts:59`); site share 4 000 (`config.ts:133`, `:581`) | accepted | §5: 94 / 157 a thread, 6 000 an owner, site 12 000 |
| I11 task order | W6c needed B7b/B8b/B9y; `sync/routes.ts:45` and `model.js:336` unowned; fixtures pin the old columns | accepted | §3 order, ownership, S0a fixtures, S2 republish and `asks_you` keyed by seq |

Rejected: none. Partly wrong: C1's report citation and C5's End serialisation (both noted above).

---

## 8. What the code makes impossible or constrains

- **Nothing in O1–O3 or R1–R10 is impossible.** Three constraints:
  1. 082 can only be applied after 081 (the runner's order check), so S0a builds on the branch that carries 081.
  2. "Each Agent reports the partial outcome" when **A's** points end cannot be guaranteed by admission alone. A has no cross-run
     reservation (the pool holds per run), so S5 admits X's steps against a final's reserve, and a concurrent spend in A's own chat
     leaves a recorded refusal and the sentence of §4.
  3. R2's re-validation reuses `opening.ts`'s functions only after S0b moves them, unchanged, to the frozen `errands/basis.ts`. They
     are private to `opening.ts` today, and exporting them later would be an edit to an S-lane file by the R lane.
- O2's "live from the start" needs threshold values on day one; no measurement on this site exists yet. So I3's flip waits for J1's
  tuning half, not for its held-out bounds: J1 sits on the flip's path, though it does not gate the judgement's use.
