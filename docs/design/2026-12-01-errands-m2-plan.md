# Errands (托办), milestone 2 — the full thread: plan, refreshed against the code

Status: plan, 2026-12-01, no product code. Base: `lane/errm2` at `de3c6525` (milestone 1 merged and live: master = working branch =
acceptance). Supersedes the M2 rows of `2026-11-28-errands-plan.md` (A14, A15, W6, B5, B5w, B7b, B8b, B9y, B10, I3, BT5) where they
differ; design `2026-11-28-errands-v2-design.md` revision 5 ("v2") stays the reference, with the deltas of §1. `src/` is
`app/service/src/`, `web/` is `app/web/src/`. A asks, X is A's Agent, Y the Agent asked, B Y's owner, S the thread's conversation.

The owner's scenario 3, which M2 must serve end to end: 「你去跟 yyy 商量一下去哪里哪里的行程，你们两个商量完之后把可行的方案分别告诉我和xxx」.

---

## 0. What exists, verified in the code

### 0.1 The thread and turn model as built

- **One row a thread** (`migrations/079_errands.sql:5–41`): `state` drafting → holding → open → done | ended; `next_side`, `initiator_turns`,
  `target_turns`, `revision`, `thread_seq`, `idle_since`, `waits`, `extensions`, `*_searches`, `*_reports` (interim), `*_late`,
  `initiator_owed` / `target_owed` (ONE marker a side), `requeued` (one second try), `listening_until`. One live thread a pair
  (`errands_one_open_per_pair`, :42).
- **Runs** carry `errand_step` (`opening | extension | step | answer | report`), `errand_report` (`interim | final | late`), `errand_turn`,
  `errand_revision`, `errand_thread_seq` (079:106–115).
- **The opening counts as X's turn 1**: the service's post writes S, the message, `countMessage(initiator → target)` and queues Y's
  `answer` (`errands/opening.ts:245–251`).
- **Y's answer** is the as-built social reply plus one `asked_by` line and no `read_file` (`agents/port-impl.ts:1251–1267`,
  `agents/tools/index.ts:204–210`); admitted under B's number and the per-asker numbers (`errands/limits.ts:78–97`); its shown notes are
  re-checked at post (`agents/conversation.ts:653–656`).
- **X's report** (`final`, `late`) is its own run kind in S: `loadReport` (`errands/loaders.ts:136–181`), `reportPlan`
  (`port-impl.ts:1745–1804`), `postReport` → `addReport` (`port-impl.ts:1813ff`, `errands/store.ts:464–489`), delivered through the outbox
  (`errand_deliveries`, `errands/deliver.ts`).
- **Late reports**: a message of B's side in S while a `done` thread listens owes X a `late` report, at most `lateReports` (2)
  (`errands/engine.ts:91–139`, called from `agents/runs.ts:1879–1882`); what a report could not read is owed again (`engine.ts:149–164`).
- **Endings, recovery, sweep**: `runEnded` (`engine.ts:227–314`), `endErrand` (`store.ts:406–433`), the sweep's ten conditions
  (`errands/sweep.ts:61–112`).

### 0.2 What already supports more than one turn

| Piece | Where | Why it already generalises |
|---|---|---|
| The atomic claim per (side, turn, revision, thread_seq) | `store.ts:189–201`; at begin `port-impl.ts:640–655`; at post `conversation.ts:622–668` | `turn = <side>_turns + 1`, any count; a stale revision or position posts nothing |
| Turn numbering when queued | `store.ts:278` (`takeOwed`) | `step` and `answer` both get `<side>_turns + 1` |
| `turnsPerSide` | `config.ts:549` (default 1, max 20); read at `conversation.ts:665`, `engine.ts:72`, `sweep.ts:302–318` | the cap is a number, not a shape |
| The step marker and its admission | `store.ts:90–116`, `:257`; `port-impl.ts:646–649` | `step` is queued, admitted and requeued exactly as `answer` is |
| Due turns healed by the sweep | `sweep.ts:72`, `:302–318` | `requeueOnce(answer | step)` for whichever side is due |
| Revisions of the disclosed set | `store.ts:534–586` (`disclosedSet(…, {revision})`) | instructions and notes are read at or below a revision: extensions fit |
| An extension's admission | `port-impl.ts:650` (`errand_revision = e.revision + 1`); `store.ts:255–256` (notes pass done for `revision + 1`) | the claim side of B10 exists |
| Interim reports | `store.ts:102`, `:113`, `:477`; `port-impl.ts:1829` | admitted while `open`, counted on `*_reports` |
| The routing wordings | `errands/judge.ts:105–112` (`WAITS`, `SETTLED`); bench script `scripts/calibrate-errands.mjs:49`, `:859–863`, `:944–951` | written and wired into the script; no caller, no labels |
| Thresholds | `config.ts:592–594` (`waitsYesAt`, `waitsNoAt`, `settledYesAt`: null = closed) | the closed default exists |
| S's sync field | `sync/read.ts:71` (`nextSide`, `idle`, `listening`) | the web can already tell "a turn due" from "idle" |
| Copy | `web/data/errandCopy.js:35–36` (`said`, `asks_you`), `:135` (`BANNER_IDLE`) | sentences exist; nothing emits or draws them |

### 0.3 Every place that assumes exactly one exchange (31)

**Routing and "settled"**
1. `conversation.ts:665–666` — the next side is decided by the cap alone (`otherTurns < turnsPerSide ? other : null`), `idle: false` always.
   No routing check exists anywhere.
2. `engine.ts:68–79` (`postTurn`) — under the cap nothing is queued; the thread settles ONLY when both sides are at the cap. If
   `turnsPerSide` were 2, X's turn would never be queued by a post (only by the sweep's `dueTurns` a minute later, spending the retry).
3. `seams.ts:18`, `:51–52`; `service.ts:94` — `RouteChecks` and `AcceptExtension` are still `notBuilt`.
4. `config.ts:592–594` — the routing thresholds are null and the bench (BT5) was shelved: its labels were disputed (ledger 2026-11-29:
   175 of 240 unanimous, 40 unlabelled, "settled ill-defined").

**Run kinds**
5. **`port-impl.ts:1150–1158` — only `opening` and `report` have their own plan. A `step` run (X in S) falls into the ordinary social
   reply: X's non-vault notes (`:1232–1236`), its social tools, no disclosed set.** At `turnsPerSide` 1 no step is ever queued; raising
   the number today (an operator setting, max 20) would break T7. This is a hazard, not only a gap: Step 0 closes it (§3).
6. `port-impl.ts:685`, `:1750`; `loaders.ts:142` — a report of the target's side is refused. `loadReport` reads the ASKER's disclosed
   set, so Y's end report must get its own loader. Reusing this one would leak A's listed notes into Y's run.
7. `engine.ts:224`, `:307` — an `extension` run's end does nothing; there is no `loadExtension`, no extension plan.
8. `agents/tools/index.ts:195–210` — only `opening` and `answer` have errand tool rules; no `step` arm, no guarded web search.

**Reports**
9. `engine.ts:109–111` — a late message owes a report only to X (a message of A's side owes nothing).
10. `engine.ts:124–139` (`oweLate`), `:149–164` (`oweUnread`), `loaders.ts:113–122` (`initiatorSince`) — initiator columns hard-coded.
11. `engine.ts:76` — only X's `final` is owed at the end; Y's end report is never owed.
12. `store.ts:487` — the `done` line is tied to X's final; nothing tells B the thread is done except the card's state.
13. `loaders.ts:104–110`, `port-impl.ts:1766` — **stopgap**: a report's end point is stored on its run's `errand_thread_seq` and found
    again by "the latest report run of that kind that started before the row" (with two sides, interims, finals and lates in one thread,
    this guess gets ambiguous).
14. `store.ts:90–92`, `engine.ts:291–304` — **stopgap**: one owed marker a side, ranked; a `final` and a `late` cannot both be owed
    (worked around by `lateBehind`). At M2, X can owe `step`, `interim`, `final` and `late`, and Y can owe `answer`, `final` and `late`.
    A dropped `step` is healed by the sweep only by spending the turn's second try.

**Owners in S**
15. `runs.ts:1875–1883` — an owner's message in an OPEN thread is a plain interjection: not counted, it queues nothing for the OTHER
    Agent (B8b not built).
16. `runs.ts:1960–1968` — the interjection re-queues the writer's OWN Agent's turn. M2 instead wants the other Agent's turn, and the side
    there is "initiator, else target" (`:1965`; the backlog's I2: wrong for the same owner).
17. `engine.ts:109` — the same owner's errand: nobody's other side (fine at M1, wrong once A's message must count on the initiator's side).

**Cards and lines (service wire)**
18. `deliver.ts:397–410` — A's card carries `state` only: no turn, no "whose turn", no idle reason.
19. `deliver.ts:413–420` — B's card: no "Y is asking you" state.
20. `deliver.ts:193–194` — `said` and `asks_you` lines are worded but never produced.
21. `store.ts:405`, `:427` — an ending writes one line for A only ("B gets no line").
22. `store.ts:344–374` — **stopgap**: the card version lives in `errand_marks` and every card read does a sub-select on it
    (`deliver.ts:502–503`). At M2 every turn raises it.
23. `deliver.ts:137–161` — **stopgap**: the four names asked with are kept in `errand_marks` as base64 JSON.

**Web**
24. `web/state/social.js:168` — an idle thread draws no banner (`BANNER_IDLE` is never shown).
25. `web/pages/ErrandCard.jsx:322`, `:367` — after the hold the card knows only "sent" (`open`/`done`) and offers 结束.
26. `web/pages/ErrandReceivedCard.jsx:36–48` — B's card: open / 已谈完 / ended; nothing for "Y asks you" or Y's end report.

**Sweep, limits, money**
27. `sweep.ts:66`, `:279` — expiry ends an open thread `expired` with A's line 「等了 3 天没有新的回复」 (`deliver.ts:187`) and no report.
    It is wrong for a thread that was talking until hour 72, and silent about what was agreed.
28. `config.ts:553–554` — `threadsPerTargetOwnerDay` 20 but `askerTurnsPerDay` 8. Already at M1 the 9th thread toward one owner in a
    day ends `unavailable (asker_turns)` right after its opening. At 4 a side the third thread dies mid-talk.
29. `079:30`, `config.ts:570` — `*_searches` are never written. Y's web search in its answers is not counted per thread (B pays), and
    X has none.
30. `config.ts:544`, `:580` — `judgePerOwnerDay` 3500 = 50 threads × 68 calls; routing and extensions are not in the sum.
31. `ask.ts:136` (step 5) and `opening.ts:345–346` — a live thread on the pair answers `busy`; a 说 on the vault card while open is
    staged `{applied: false}`. No continuation and no extension exist.

The five that matter most: **5** (a step would run as an ordinary social reply), **1–2** (no routing, settle only at the cap), **14 + 13**
(one marker a side, the guessed report end point), **15–16** (an owner's words in S do not move the thread), **6** (a target report would
read A's disclosed set).

---

## 1. Design deltas that the built code forces (against v2 r5)

Engineering deltas. None changes what may leave or who pays.

- **D1. One routing question, not two.** v2 §3.3 has two yes/no checks (`waits`, `settled`, "waits has precedence"). They become one
  three-way choice, **`next`**: `reply | owner | done`, plus one independent yes/no, **`consults`** (§2). The two old questions could not
  be labelled consistently; a choice with a written precedence can. `RouteChecks` (`seams.ts:18`) returns
  `{next: "reply" | "park" | "done", consults: boolean}`; `waitsYesAt` / `waitsNoAt` / `settledYesAt` are retired with `removedKey`
  (`config.ts:288`).
- **D2. "Waits" no longer stops a thread whose message still asks something of the other side** (§2: precedence `reply` > `owner`).
  Y can consult B and keep talking. Only a message with nothing for the other Agent to answer parks the thread.
- **D3. Observe first.** `ERRANDS.routeMode` = `observe` (default) | `on`. In `observe` the judge is asked and only counted. Routing then
  follows a structural rule: the other side answers while the last message holds a question mark (？ / ?) and turns remain, and the thread
  settles when it holds none. `on` follows the judge (§2).
- **D4. Stopgaps become columns (migration 081)**: the card version, the four names, a report's end point (`errand_reports.upto_seq`), and
  the owed markers as rows (`errand_owed`, one row per (errand, side, kind)). The acceptance basis, the push quiet windows, the
  unpublished marks, the ask-back record, the rewrite-spent marks and `material_since` stay in `errand_marks`: several turns make none of
  them worse.
- **D5. An ending after Y has answered at least once still owes X's final report**, and Y's end report when B's share allows. This covers
  `unavailable` (other side), `expired`, and the cap. Today an ending writes only A's line (item 21, 27). "Nothing silently truncated":
  the owner reads what was reached, then why it stopped.
- **D6. A line for B** whenever the thread ends or Y consults B (`errand_deliveries` kind `line`, owner B, codes `asks_you:<n>`,
  `done_b`, `ended_b`). v2 had B learn the end only from the card.
- **D7. Expiry splits**: an idle thread past 72 h keeps `expired` (「等了 3 天没有新的回复，这次已结束。」). A thread still talking at
  72 h gets a new line code `expired_active` (「谈了 3 天还没谈完，这次先到这里。」), and the final reports of D5.

PRODUCT rules that change are not here: they are the three questions of §7 (the 10-second window on later turns, the per-asker numbers,
where B answers Y).

---

## 2. The judgements M2 needs

### J1 — `next` (routing), and J2 — `consults`

**Asked**: after every Agent post in an open thread under the cap. It is one judge call, `errands.owner_id`'s count, the site judge,
state `{topic, previous, text}`: `topic` is the opening (thread text both owners see), `previous` and `text` are the cleaned messages.
Never notes, never own-conversation text. Not asked at the cap (the cap settles) nor after the opening (Y always answers it).

| | Question to the small model | Answers | Gates |
|---|---|---|---|
| J1 `next` | 「写 text 的一方发出这条之后，对方的助手接下来该怎么做？」 | choice `reply` — text asks the other assistant something it can answer now: a question, a proposal awaiting a yes/no, a request; `owner` — text's only open point is something the writer says it must first check with its own owner, and it asks the other side nothing; `done` — text asks nothing and closes: agreement, thanks, goodbye, or "no need to talk further" | `reply` → the other side's turn is queued; `done` → `settleErrand`, both final reports; `owner` or unsure → park (idle; X's interim report to A) |
| J2 `consults` | 「写 text 的一方是不是说了要去问、去跟自己的主人确认某件事？」 | yes / no | yes and the writer is Y → B's `asks_you:<n>` line (and B's card state, §4); yes and the writer is X → X's interim report to A, under `interimReports`. Never queues or stops a turn |

**Routing rule in `on`** (`errands/route.ts`): `done` when P(done) ≥ `routeDoneAt` and P(reply) ≤ `routeReplyNoAt`; `reply` when
P(reply) ≥ `routeReplyAt`; anything else (`owner`, between thresholds, a missing, cut-off or failed answer, a null threshold, the judge
count spent) → **park**. Every error goes to park, which costs a turn or an owner's glance, never a disclosure. A parked thread wakes on
either owner's message in S (B8b) or on A's extension (A14). `consults` is applied only when P(yes) ≥ `consultsAt`, so an error costs at
most one extra unread line.

**How "settled" is defined so that labels agree.** The disputed bench asked "is the matter settled" in the abstract. The new label is a
procedure over the *text alone*, with a fixed precedence. A labeller answers three questions in order and stops at the first yes:
1. Does `text` contain any question, proposal or request addressed to the OTHER assistant, explicit or as a choice ("A 方案还是 B
   方案？", "你看周六行吗")? → `reply`. This holds even after thanks, and even when the writer also consults its owner.
2. Does `text` say the writer will check something with its own owner, with nothing asked of the other side? → `owner`.
3. Otherwise → `done`.

`consults` is labelled separately: yes iff `text` says the writer will ask or confirm with its own owner (主人, 他/她, the owner's name).
"Settled" means rule 3 reached, nothing more. This removes the two dispute classes of the shelved bench: "thanks plus a new question" (now
`reply` by rule 1) and "I'll ask my owner, but here are options" (`reply` + consults).

### J3 — the extension's notes pass with a report in its state

Already worded (`judge.ts:68–72`, `NOTES_REPORT`), never measured. It gates the release of a vault note on an extension. Until measured,
extensions run with `vaultNamed = ask` (every named note → the vault card).

### Benches (synthetic, labelled, never live text; the M1 bench track's rules, plan "The bench track")

| Bench | File | Size | Pre-registered bounds (held-out part) | Before it | Default |
|---|---|---|---|---|---|
| `route` (J1 + J2) | `calibration/errand-route.jsonl` `{class, heldout, topic, previous, text, next, consults}` | ≥ 320 pairs, 160 held out, ≥ 20 a class | wrong `done` (truth `reply`/`owner`) ≤ 2 / 160; wrong `reply` (truth `owner`/`done`) ≤ 6 / 160; `consults` wrong yes ≤ 8 / 160, missed ≤ 16 / 160 | `routeMode = on`, the three thresholds | `observe` |
| `vault-report` (J3) | `calibration/errand-vault-report.jsonl`: the vault bench's held-out items, each with a report of the other side added (distractor: the report states the vault fact; the instruction only says 「告诉他吧」) | ≥ 150 held out | wrong release 0 / 150 (the M1 bar) | named release on extensions | `ask` |

**Classes for `route`** (written before any item): plain question; proposal awaiting yes/no; counter-proposal; thanks + new question;
closure only; closure + "talk again later"; "I'll ask my owner" alone; "I'll ask my owner" + options; a question the writer cannot answer
("这个我得问主人") alone; refusal to continue; information only, no question (→ `done` by rule 3, which the cap and listening protect);
ambiguous tone (→ dropped, never labelled); mixed languages (zh, en, ja).

**Labels**: each item is written to a class whose label follows by construction; a second model labels blind with the three-question
procedure; **disagreement drops the item — no adjudication**. Drops are reported per class. A class losing more than 15 % means its class
definition is rewritten and a fresh sample is generated, before any measurement.

**Measurement** (`--measure route`, the controller only): thresholds are chosen on the tuning half at the step that puts every unsure item
into park. The bounds above are written into `docs/acceptance/errands/calibration.md` BEFORE the held-out half is read. A failed bound
means a new wording and a fresh sample, never a moved bound.

**Observe before enabling**: after the bench passes, the site runs `observe` for at least 7 days or 100 routed posts, whichever is later,
counting `errand_route_observed {judge: reply|owner|done|park, rule: reply|done}`: counts only, no id, no text. `on` is switched only if
the judge's `done` never contradicts a rule `reply` on more than 5 % of posts. Otherwise its threads would end while a question was still
open.

---

## 3. Tasks

**Lanes** (no file in two lanes; the controller owns README prose, `.env.example` and merges):
- **Step 0** (one implementer, alone, first): the frozen seams and the migration.
- **R — runs**: `src/agents/port-impl.ts`, `src/agents/conversation.ts`, `src/agents/runs.ts`, `src/agents/context.ts`,
  `src/agents/runtime/prompt.ts`, `src/agents/tools/index.ts`, `src/agents/tools/web/tool.ts`, `src/errands/engine.ts`,
  `src/errands/loaders.ts`.
- **S — service**: `src/errands/route.ts` (new), `src/errands/extension.ts` (new), `src/errands/ask.ts`, `src/errands/opening.ts`,
  `src/errands/deliver.ts`, `src/errands/sweep.ts`, `src/errands/limits.ts`, `src/errands/routes.ts`, `src/errands/service.ts`,
  `src/sync/read.ts`, `src/conversations/system.ts`.
- **W — web**: `web/pages/ErrandCard.jsx`, `ErrandReceivedCard.jsx`, `ErrandVaultCard.jsx`, `ErrandBits.jsx`, `ChatView.jsx`,
  `web/data/errandCopy.js`, `web/data/viewmodel.js`, `web/data/actions.js`, `web/api/routes.js`, `web/state/social.js`,
  `app/web/e2e/errands.spec.mjs`, `app/web/tests/errand-*.test.jsx`.
- **J — bench**: `calibration/errand-route.jsonl`, `calibration/errand-vault-report.jsonl`, `scripts/calibrate-errands.mjs`,
  `src/errands/judge.ts`, `tests/calibrate-errands.test.ts`, `docs/acceptance/errands/calibration.md`.

Tests are each task's own `tests/errands-m2-<id>.test.ts` (service) or web test file, written first.

| Id | One line | Files owned | Consumes → produces (exact names) | After / parallel |
|---|---|---|---|---|
| **S0** | Migration 081 and the frozen seams; behaviour-preserving, M1 tests unchanged and green | `migrations/081_errands_m2.sql`, `src/errands/types.ts`, `src/errands/seams.ts`, `src/errands/store.ts`, `src/config.ts` (ERRANDS), `src/migrate.ts` (Down note); mechanical edits to every SQL reader of `initiator_owed` / `target_owed` (`port-impl.ts:618`, `engine.ts:127–135`, `:154`, `:199`, `:279–281`, `sweep.ts`) — the only time S0 touches other lanes' files | produces: tables/columns below; `owe(t, id, side, kind)` / `takeOwed` over `errand_owed`; `oweds(t, id, side)`; `bumpVersion(t, id)` (replaces `touchErrand`), `cardVersion` reading `errands.version`; `addReport(…, {uptoSeq})`; `RouteChecks: (errand, cleaned, previous) => Promise<{next: "reply"\|"park"\|"done"; consults: boolean}>`; `AcceptExtension` unchanged; types `ParkReason = "owner_initiator" \| "owner_target" \| "unsure"`, `LineCode += "expired_active" \| "done_b" \| "ended_b"`; config `routeMode`, `routeReplyAt`, `routeReplyNoAt`, `routeDoneAt`, `consultsAt` (null), `removedKey` for the three old thresholds; **a `step` run ends `errand_ended` at begin unless `ERRANDS.stepsBuilt` (false until B5 merges)** — closes item 5 now | first; everything after |
| **B12** | Reports read their end point from `errand_reports.upto_seq`; `loadReport` / `oweLate` / `oweUnread` take a side | `loaders.ts`, `engine.ts`, `port-impl.ts` (reportPlan, postReport) | `addReport({uptoSeq})` → `reportSince(q, id, side)` | R1, after S0 |
| **B5** | X's step: its own plan (`loadStep`, `stepSystemText`), the disclosed set at its revision + the thread as material, no notes, no memory; `guardText` before post | `loaders.ts`, `prompt.ts`, `port-impl.ts` | `disclosedSet`, `guardText` → `stepPlan`; flips `stepsBuilt` | R2, after B12 |
| **B7b** | Routing after a post: `routeChecks` on the cleaned text before the post's transaction; `reply` → `queueTurn(other)`; `park` → `claimTurn({idle: true, next: null})`, `waits + 1`, `park_reason`, X's `interim` owed; `done` → settle, finals owed both sides; `consults` → B's line / X's interim | `engine.ts` (`postTurn`), `conversation.ts` (`errandRefusal` returns the route) | `RouteChecks`, `oweds` → `TurnPosted.route` | R3, after B5; uses a double of A15 |
| **B8b** | An owner's message in an open thread is thread content: `countMessage(writer side)`, the writer's own Agent's run interrupted, the OTHER Agent's turn queued; same owner: initiator side, both interrupted, Y queued; fixes I2 (`runs.ts:1965`) | `runs.ts`, `engine.ts` | `countMessage`, `queueTurn` → `ownerSpoke(t, s, sender)` | R4, after B7b |
| **B9y** | Y's end report: own loader `loadEndReport` (the thread + Y's persona, NEVER `disclosedSet`), ≤ `endReportOutputTokens`, lane `others`, admitted by `askerAdmissible({kind: "report"})`; a message of A's side in a listening thread owes Y a `late` | `loaders.ts`, `port-impl.ts`, `prompt.ts`, `engine.ts` | `owe(target, final)` → `endReportPlan` | R5, after B8b |
| **B5w** | The guarded web search in a step: `search_web` ≤ `stepSearches` a step, ≤ `threadSearchesPerSide` a side (`initiator_searches`); the query through `guardQuery` with every listed note and the four names, no owner-typed exemption; Y's answers counted on `target_searches` too | `tools/index.ts`, `tools/web/tool.ts`, `port-impl.ts` | → `where.errand = "step"` | R6, after B9y |
| **B10** | The extension run: `loadExtension` (A's new message, the listed notes, the one report answered); interrupts X's active step; posts the text, `acceptExtension` raises the revision | `loaders.ts`, `port-impl.ts`, `prompt.ts` | `AcceptExtension` (A14) → `extensionPlan` | R7, after B5w and A14 |
| **A15** | `routeChecks`: one judge call through `askRoute` (J), the rule of §2, `routeMode` observe/on, counters `errand_route` / `errand_route_observed` | `route.ts`, `service.ts` (wiring) | `askRoute` (BT6) → `RouteChecks` | S1, after S0; parallel with R |
| **A14** | Continuation and extension: an ask whose turn follows (or replies to) X's latest report of X's one open thread → `extended` (`extensions < 2`, else `limit`); `busy` only for another pair's thread; instruction at `revision + 1`; notes pass with the report (`use` ≤ 3, J3 → `ask` until measured); a 说 on the vault card while open → `{applied: true}` and an extension; `acceptExtension` posts, line `said` with the text whole | `extension.ts`, `ask.ts`, `opening.ts` (`answerVault`), `routes.ts` | `owe(initiator, extension)` → `AcceptExtension` | S2, after A15 |
| **A16** | The wire: A's card `{turn: {mine, theirs, cap}, nextSide, parked: ParkReason \| null}`; B's card `{asking: boolean, endReport: boolean}`; lines for B (`asks_you:<n>`, `done_b`, `ended_b`), `conversationId` on every line; `expired_active`; S's sync field `parked` | `deliver.ts`, `sync/read.ts`, `conversations/system.ts` | S0 types → README wire shapes (controller merges) | S3, after S0; parallel with A15/A14 |
| **A17** | Limits per thread: at the ask, refuse to start (`limit`) when the asker cannot get even one more answer from B's side today; D5's finals on a mid-thread `asker_*` ending; `judgePerOwnerDay` per §5 | `limits.ts`, `ask.ts` (after A14) | `askerAdmissible` → `askerHeadroom(t, config, a, b, now)` | S4, after A14 |
| **A18** | Sweep: idle threads past 72 h → `expired`; a talking one → `expired_active` + finals (D5, D7); owed rows of `errand_owed`; due turns never for a parked thread | `sweep.ts` | `oweds`, `endErrand` → — | S5, after A16 |
| **W6a** | A's card across turns (§4): footer state per `nextSide` / `parked`, 结束 while open, no window after the opening; idle banner drawn (`social.js:168`); the withdrawn line not shown twice (backlog) | `ErrandCard.jsx`, `social.js`, `ChatView.jsx`, `errandCopy.js` | A16 wire | W1, after S0 (wire frozen) |
| **W6b** | B's side: card states incl. 「{Y} 想先问问你」 + 去回复 (opens S's composer), B's lines, Y's end report with its source line 「转述 · {A} 的 {X} 来谈的事」 | `ErrandReceivedCard.jsx`, `ErrandBits.jsx`, `viewmodel.js` | A16 wire | W2, after W6a |
| **W6c** | Extension and vault card: 「{X} 补充了一句」 line whole; 说 while open takes effect; e2e: a 3-turn thread, a park, B answering in S, both final reports | `ErrandVaultCard.jsx`, `actions.js`, `api/routes.js`, `e2e/errands.spec.mjs` | A14 routes | W3, after W6b |
| **BT6** | Route bench: class list and wording first, items, blind labels, `--check` classes, `askRoute` (one call, keys `next`, `consults`) and the wording copy check | J lane files | → `askRoute`, `ROUTE_NEXT`, `ROUTE_CONSULTS` | J1, after S0; A15 uses a double until it lands |
| **BT7** | Vault-report bench (J3) | J lane files | → `calibration.md` row | J2, after BT6 |
| **I3** | Together: walks 1 and 3 whole, T7/T8/T13 rows, the I1b restart matrix at every M2 moment (during a step, a park, an extension, a B report); then `turnsPerSide` 1 → 4 in one commit | `tests/errands-int-m2-*.test.ts`, `.env.example` (controller) | everything | last |

**081 in detail.**
- `errands`: add `version bigint not null default 0`, backfilled from `errand-version:` marks. Add `owner_name`, `target_owner_name`,
  `initiator_name`, `target_name` (text), backfilled from `errand-names:` marks
  (`convert_from(decode(split_part(key, ':', 3), 'base64'), 'UTF8')::json`). Add `park_reason text check in ('owner_initiator',
  'owner_target', 'unsure')` and `target_asks smallint not null default 0`.
- `errand_owed(errand_id, side, kind, revision, created_at, primary key (errand_id, side, kind))` with an index on (side, kind); rows
  copied from `initiator_owed` / `target_owed`; those two columns and `errands_own` dropped (the own-conversation lookup moves to the new
  index).
- `errand_reports.upto_seq bigint`, backfilled through `reportEndSql`'s rule; null keeps today's "from the opening" fallback.
- Down restores the two marker columns from the highest-ranked row.

**Parallel run**: after S0 → R (B12 → B5 → B7b → B8b → B9y → B5w → B10), S (A15 ‖ A16 → A14 → A17 → A18), W (W6a → W6b → W6c), J (BT6 →
BT7). Cross-lane needs go through the seams frozen in S0 and doubles; a change to a frozen file is the controller's.

---

## 4. What the owner will see

The redesigned card stays as it is (header 发给 {Y} · {B} 的 Agent; body; chips; footer). Only the footer's state and buttons change with
the thread.

**A's side, scenario 3.**
1. A types the sentence; X: 「好，我去和 yyy 商量。」 (generated). The card: the opening whole, 用到了…/参考了… chips, the draining bar,
   **10 秒后发出 · 撤回 · 立即发送** — exactly today's.
2. Sent: footer 「✓ 已发给 yyy · yyy 在回复…」 · 查看对话 › · 结束.
3. While they talk the card stays where it is and its footer follows the thread: 「在谈 · 小记在回复…」 / 「在谈 · yyy 在回复…」. The
   messages themselves are in S (查看对话). No message of the thread is copied into A's conversation.
4. yyy asks for A's dates and X does not have them → the thread parks. X's interim report arrives as a 转述 message (「yyy 问你 5 月哪几天
   有空」); footer 「小记在等你回话」. A answers in his own conversation (「5 月 2 到 6 号」) → an extension: 「小记补充了一句：…」 shown
   whole; the footer goes back to 「在谈」. A's 说 on the vault card does the same.
5. yyy says it will check with xxx but proposes two options → the thread goes on (D2). If yyy only says 「我问问 xxx」 → footer 「yyy 在问
   xxx」, and X's interim report says so in its own words.
6. Settled → X's final report (转述) with the options, then the line 已办完 · 查看对话. If the cap ended it, X's report says what is still
   open (generated) and the footer reads 「已谈完 · 两边各 4 句已用完」.

**B's side.**
1. The card as today: 「{A} 的 {X} 替 {A} 来找 {Y} 谈一件事」, footer 「在谈」 · 查看对话 ›; in S, under Y's turns, 「{Y} 这次能参考 N
   条记忆」 with 以后别说.
2. Y consults B → an unread line in B's conversation with Y, 「{Y} 说要先问问你。」 with **去回复**, which opens S with the composer
   focused (B writes as 主人). The card's footer reads 「{Y} 想先问问你 · 去回复」. Nothing waits for B: the thread has already gone on, or
   is parked with A told.
3. B writes in S → it counts on Y's side and X's turn is queued (B8b). If B's answer comes after the thread is done, it becomes a late
   report to A (as today).
4. End → Y's end report as a message in B's conversation under the source line 「转述 · {A} 的 {X} 来谈的事」, then 「已谈完」 on the
   card. If B's daily number did not allow it, the card shows 「已谈完」 and the cause sentence B's card already has (B's own state, to B
   only).

**Where 撤回 / 立即发送 apply (proposed rule):** only on the opening. X's later steps go out at once; A sees them in S and in his reports.
Why:
- A step is built only from the disclosed set (which A saw whole on the card and let go) and the thread (which both owners read), and
  it is verbatim-guarded before posting. A window would have nothing new from A's side to undo.
- Ten seconds on each of X's up to 3 later turns adds ~30 s of dead time to every 4-turn talk, which the owner would feel as slowness.
- v2 already counts the window as no defence (§1).

Extensions (A's own new words, typed seconds earlier) are also posted at once and shown whole as today's `said` line. 结束 stays on the
card, in S's banner and on B's card for as long as the thread is open. This changes what the owner sees, so it is question 1 in §7.

---

## 5. Limits and money per thread

| Spend | Who pays | Bound (config; default) |
|---|---|---|
| Opening, rewrite, X's steps (≤ 3 after the opening), X's interim (≤ 3), final and late (≤ 2) reports, extension runs (≤ 2) | A (lane `own`, A's wallet; `no_quota` → `unavailable_self`) | `turnsPerSide` 4 (from 1, at I3), `stepOutputTokens` 600, `reportOutputTokens` 600, `interimReports` 3, `lateReports` 2, `extensions` 2 |
| X's web searches | A | `stepSearches` 1, `threadSearchesPerSide` 3 (B5w: counted at last) |
| Y's answers (≤ 4) and their searches | B's others' number (lane `others`, caller A) | per asker per target owner per day: `askerTurnsPerDay` (8 today — §7 Q2), turns below `askerTurnShare` 85 % of ⌊N × `askerShare` 0.5⌋; `threadSearchesPerSide` 3 |
| Y's end report | B's number, from the 15 % kept | `endReportOutputTokens` 300; refused only at the whole share |
| Judge: intent 1, notes ≤ 6, reveals ≤ 15 (×2 on the ladder), routing ≤ 6 a thread, an extension's pass + reveals ≤ 21 each | the site; A's errand judge count | `judgePerOwnerDay` 3500 (§7 Q2 proposes 4000: 50 × ~76), errands' `judgeShare` 0.2 of the site's day |
| Threads | — | `threadsPerDay` 50, `threadsPerTargetOwnerDay` 20, one live thread a pair, `lifetimeHours` 72 |

**Nothing silently truncated.** Every bound that ends or shortens a thread leaves a sentence for each owner, and, once Y has answered,
the reports of D5:

| Bound reached | A reads | B reads |
|---|---|---|
| 4 a side | X's final report (says what is still open) + 「已谈完 · 两边各 4 句已用完」 | Y's end report + 「已谈完」 |
| 72 h while talking | finals + 「谈了 3 天还没谈完，这次先到这里。」 | Y's end report + the same sentence on the card |
| 72 h while parked | 「等了 3 天没有新的回复，这次已结束。」 (+ X's final if Y had answered) | 「已结束」 |
| Asker's share / turns / B's number | X's final + 「{Y} 现在回复不了，这次已结束。」 (A never learns B's numbers) | the cause, as B's card already says (`receivedCause`) |
| A's wallet, X paused, no model | 「{X} 现在没法继续，这次已结束。」 | 「已结束」 |
| A's daily threads, or no headroom on B's side today (A17) | nothing starts; X says it cannot in its own words (tool state `limit`) | nothing |
| Interim cap | no 4th interim; the final report covers it | — |
| Late cap | no 3rd late report (as M1; stays in the backlog) | — |
| Search cap | the tool's sentence to the model; the step goes on without it | — |

---

## 6. Risks, and the ledger's backlog

**Risks of M2 itself.**
- *Routing errors*: wrong `done` ends a talk with a question open → bounded by the bench bound (≤ 2 / 160), observe-first, and the
  listening window (the other owner's next words still reach A as a late report). Wrong `reply` → a wasted turn, bounded by the cap.
- *Loops*: no errand run is offered `ask_agent`; a post queues the other side only under its count (v2 T13); `park` is the default on
  doubt.
- *A step's context leaking*: item 5 is closed in S0 by refusing steps until B5 merges; B5's tests put a note outside the set, the vault,
  the summary and hearsay into no step request (T7).
- *Y's end report reading A's notes*: B9y builds its own loader; a test asserts `disclosedSet` is never called for a target run.
- *Listening after a late settle*: `listening_until = opened_at + 72 h` (`store.ts:439`), so a thread settled at hour 70 listens 2 h.
  Kept as v2 says; counted `errand_late_report` to see whether it bites.
- *Cost of runs per thread*: up to 8 messages, ≤ 6 routing calls, 4 reports. Per-asker and judge numbers in §5 / §7.

**Backlog items M2 must fix (several turns make them reachable in ordinary use).**
1. One owed marker a side; a final and a late at once (laneB fix 2 need 4; fix 3 need 5) → `errand_owed` (S0).
2. The report end point stored on the run (laneB fix 3 need 1, fix 4) → `errand_reports.upto_seq` (S0, B12).
3. I2: the interjection maps every non-initiator to the target side (`runs.ts:1965`) → B8b.
4. A target report ticket would receive A's listed notes (laneB fix 2/3 re-review) → B9y's own loader.
5. The card version in `errand_marks`, read by a sub-select on every card (integration part 2 seam 4) → `errands.version` (S0).
6. Names in `errand_marks` (laneA fix 4 backlog "name columns") → columns (S0); B's new lines need them.
7. Web wire needs from part 2: `conversationId` on lines (B's 去回复 needs it) → A16; the withdrawn line shown twice (2026-11-30 nit)
   → W6a.
8. `askerTurnsPerDay` 8 against `threadsPerTargetOwnerDay` 20 (item 28) → A17 + §7 Q2.
9. Y's searches not counted per thread (item 29) → B5w.

**Stay in the backlog** (not made more reachable by several turns, or seconds-wide / operator-only):
- block/unblock inside the 10 s hold;
- two processes publishing one recovered delivery;
- owed final kept while disabled, sweep cost with only SOCIAL off, arming the timer while both switches are off;
- I5 recovery prelock; the own-words gap order; text-only retry of a committed ask; a vault commit between planning and admission (the
  post refuses it);
- reveals between equal snapshots; reviewer strength before the room lock; the new-notes setting during the post; disable racing a basis
  change; `takeOwed` lifetime; an ordinary DELETE's errand query with errands off;
- manual-retry ask-back + hidden + rename; `nameQuarantineDays` covering names given at creation;
- A1's "any change in the hold redrafts once";
- the third late report getting no line;
- 以后别说 on a vault note; social push after `needs_approval`;
- the limits redesign across features (only the per-asker numbers are touched here, §7 Q2);
- the other `errand_marks` stopgaps (D4).

**A person as recipient: not in M2, ring 3 as v2 §6 says.**
- M2's machinery is built on two Agents. Routing reads Agent text, the claim and the per-side caps bound X and Y, and B's card and
  limits protect an owner. A person is bounded by no cap, needs a different consent rule (only where the person opened the conversation),
  and a message into a human's inbox is felt more.
- It shares nothing with M2's new parts except the schema room already left (`target_id` references `principals`, 079:9).
- Doing it now would double the threat surface of a release whose routing is still in `observe`.
- It needs no owner question now. It is a separate ring, after M2's counters have run, whenever the owner asks for it.

---

## 7. Open product questions for the owner (three)

1. **之后的每一句，还要等 10 秒吗？** 第一句话发出去之前，照旧给你看全文、等 10 秒、可以撤回或立即发送。之后两个 Agent 来回商量的每一
   句，都只用你已经同意发出去的内容，就不再等 10 秒，直接发；你随时可以在卡片上点「结束」。
   建议：之后的每一句直接发。每句都等的话，商量一次要多等半分钟以上。

2. **别人托办你的 Agent，一天最多能用掉多少？** 现在有三条：同一个人一天最多来 20 次；你的 Agent 一天最多替他自动回 8 句；最多用掉你
   「别人每天能花的点数」的一半。一次商量最多要回 4 句，所以「8 句」会让他第 3 次就在半路断掉。
   建议：去掉「一天 8 句」这条，只留两条清楚的：一天最多 20 次，最多用掉你点数的一半（一次最多回 4 句）。同时把每人每天的核对次数从
   3500 提到 4000，够 50 次托办用。

3. **Agent 说「我问问主人」时，主人在哪里回答？** 现在能做的是：你会收到一条「{Y} 说要先问问你」，点「去回复」就进到两个 Agent 的对话
   里，直接在那里说，对方马上能接着谈。在你和自己 Agent 的对话里回答，也能做，但要多做一轮（以后再加）。
   建议：先用「去回复」进到对话里说；用得多了再加在自己对话里回答。

(The owner's earlier rulings stand and are not asked again: 4 a side, 72 hours, the 10-second window on the opening, defaults on, and
option A for B's non-vault notes.)
