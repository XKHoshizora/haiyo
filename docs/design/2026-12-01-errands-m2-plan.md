# Errands (托办), milestone 2 — the full thread: plan, revision 3 (the version that is built)

Status: plan, revision 3, 2026-12-01, no product code. Base: `lane/errm2` at `cad95b7f` (revision 2), code at `de3c6525` (milestone 1
merged and live). Revision 3 folds in the second attack (`.superpowers/sdd/2026-11-22-polish/errands-m2-plan-attack2-codex.md`, verdict
"READY TO BUILD: yes after these changes"), each point verified against the code first (§7.2), under the controller's rulings 1–6 of
round 2. There is no further attack round: where two fixes were possible the simpler one is taken and the reason given. Revision 2
folded in round 1 (§7.1). It supersedes the M2 rows of `2026-11-28-errands-plan.md` where they differ; design
`2026-11-28-errands-v2-design.md` revision 5 ("v2") stays the reference, with the deltas of §1. `src/` is `app/service/src/`, `web/` is
`app/web/src/`. A asks, X is A's Agent, Y the Agent asked, B Y's owner, S the thread's conversation.

The owner's scenario 3, which M2 must serve end to end: 「你去跟 yyy 商量一下去哪里哪里的行程，你们两个商量完之后把可行的方案分别告诉我和xxx」.

## Owner decisions of 2026-12-01 (binding)

- **O1. No count caps as product rules** (「这里又涉及到了轮数的上限问题了，没有不设限制，也能智能开始和停止的方法吗？」; 「为什么是4轮，是否足够？」).
  A thread **ends by judgement**: settled, nothing more to say, or going in circles. The owners' daily points bound the spending. The
  turn count survives only as a **far fuse**, 20 a side and 72 hours, which ordinary use never meets; when it trips both cards say so
  and each Agent still reports where things stand. Every finished thread's counts are logged so the fuse and the judgement can be tuned.
- **O2. Judgements that start and stop a conversation are on from the start** (「一开始就开吧」, extended by the controller to routing).
  When the judge is unsure, unavailable or spent, routing uses **bounded continuation** (D2), then an ending with provisional reports.
  A thread never parks waiting for a human and never ends on punctuation. The bench tunes a live judgement; it does not gate it.
  The privacy checks (the guard, `reveals`, the vault checks) are **not** covered by O2: when they cannot run they stay closed, with a
  visible reason.
- **O3. Usable first.** No finding is answered by giving X or Y less of *the thread itself* than its owner can see.

**The controller's decisions (round 1, R10):** an extension is no "turn" (it counts only toward the fuse); 结束 by either owner
authorises one final report per owner and nothing later; B's half of the others' points is an admission threshold, never a cut
mid-answer; A's ordinary reply after X's interim question becomes an instruction only when the existing intent/continuation judgement
reads it as the answer (the card shows it as the `said` line).

**The controller's rulings of round 2 (binding; how each is met is in §7.2):** 1 publish before first use, the clamp lifted by I3
alone; 2 End freezes S's endpoint, one final per owner, paged, and no fabricated text when it cannot be paid (「让 {Agent} 总结一下」);
3 stop-the-instance deploy, a Down that refuses precisely, recovery tests in every state, the opening's lock order as the oracle; 4 the
routing outcomes, their confidence, the grace and the consultation counts, what resets them; 5 both owners' spending, corrected;
6 one task for line codes and both renderers, one writer of `config.ts`, the flip in one commit.

---

## 0. What exists, verified in the code (at `de3c6525`)

### 0.1 The thread as built
- **One row a thread** (`migrations/079_errands.sql:5–41`): `state` drafting → holding → open → done | ended; `next_side`,
  `*_turns smallint`, `revision`, `thread_seq bigint`, `idle_since`, `waits`, `extensions`, `*_searches` (never written), `*_reports`,
  `*_late`, ONE marker a side (`initiator_owed` / `target_owed`, ranked, `store.ts:90`), `requeued`, `listening_until`. One live
  thread a pair (:42). `errand_deliveries.n` is `smallint` (:89).
- **Runs** carry `errand_step` (`opening | extension | step | answer | report`), `errand_report`, `errand_turn smallint`,
  `errand_revision` and `errand_thread_seq bigint` (079:106–115).
- **Queueing** (`store.ts:250–309`, `takeOwed`): the run's `covers_seq` is S's `max(seq)` when it is queued (:280), and the side's
  marker is cleared in the same statement block (:302). An owed `final` is admitted only in `open | done` (:103).
- **The opening's post and its lock order** (`errands/opening.ts:111–118`, the documented order, exercised at :142–192):
  1 the pair advisory locks of (A, B) and (X, Y) → 2 S's row → 3 X's and Y's `agents` rows in id order → 4 cross-owner: Y's
  `agent_contacts` rows for X and A, by subject id → 5 the errand's row → 6 `memory-room:owner:<A>` → `memory-room:self:<X>` →
  `memory-hearsay:<X>` → then the clock → the recheck (`guardState`, `basisHash`, `guardHit`) → the writes → commit. `lockForPost`
  (:74), `acceptedPrefix` (:433), `basisHash` (:449) and `lockMemoryOf` (:471) are private to `opening.ts`; `guardState` (`guard.ts:95`)
  and `guardHit` (`guard.ts:245`) are already exported from `guard.ts`. B's `received` delivery exists only once the opening commits
  (:252). **结束** takes S → Agents → errand (`opening.ts:325–328`), the same order as the claim at post.
- **Y's answer** is the social reply plus `asked_by`, admitted under B's numbers (`errands/limits.ts:80–97`); its shown notes are
  re-checked at post (`agents/conversation.ts:653`).
- **The claim** (`store.ts:189–201`) is atomic per (side, turn, revision, thread_seq); `next` is decided by the cap alone
  (`conversation.ts:665`); the begin-time claim is one statement (`port-impl.ts:639–655`).
- **X's reports**: `loadReport` (`loaders.ts:136–181`) reads A's disclosed set and the thread since the side's previous report, oldest
  first, **stopping at `maxWeight`** and leaving the rest for a next report (:163–178). A target report is refused (:142). The end point
  is guessed from the latest report run (:104). An empty range ends `NOTHING_NEW` (`port-impl.ts:1762`).
- **The disclosed set** (`store.ts:534–586`) includes revision 0's raw instruction (`ask.ts:287`).
- **A's card lists only notes at the errand's revision or below** (`deliver.ts:613`): a note staged at R + 1 is invisible on the card.
  The **vault card's notes carry `{kind, id, text, answer}` and no version** (`deliver.ts:679`).
- **Endings** (`store.ts:406–433`): markers cleared, queued runs cancelled, running runs marked `interrupted` with `status` still
  `running` (:424), A alone gets a line.
- **Sweep** (`sweep.ts`): notes passes recovered only for `drafting` (:216); owed markers queued when the Agent's slot is free
  (:228–250); expiry ends `open` threads as `expired` (:279–288); due turns only for a non-null `next_side` and `*_turns <
  turnsPerSide` read straight from the config (:294–307).
- **Money.** Admission of a reply caused by someone else first asks B's one number N (`metering/admit.ts:178`, `others.ts:67`):
  nothing is reserved against it, so a day may pass N by what the replies in flight cost (`others.ts:18–20`). A chain on the owner's
  own key counts 6 nominal points (`others.ts:29`). `askerAdmissible` (`limits.ts:80–97`): an answer while A's use of B's others'
  points is below 85 % of ⌊N × 0.5⌋, a report below the whole half, and `askerTurnsPerDay` 8 answers (:91). A's free allowance is 200
  points a day (`FREE_DAILY_POINTS`, `config.ts:913`), then the balance.
- **Judge.** `reveals` asks 20 items a call, at most `revealsCalls` 15 calls, and asks nothing when no item is eligible (`guard.ts:309`).
  The intent judgement reserves its calls first and answers `unavailable` when they cannot be reserved (`ask.ts:653–655`).
  `judgePerOwnerDay` 3 500, `ERRANDS.judgeShare` 0.2 of `judge.dailyLimit` 20 000 (`config.ts:133`, `:581`) = 4 000 errand calls a day
  for the whole site; `MEMORY.judgeShare` 0.5 (:805); the two shares together ≤ 1 (:1364). The M1 budget test pins 57 calls an errand
  (`tests/errands-a-budget.test.ts:59–63`: 1 + 26 + 15 + 15; 60 at worst, 68 with two clarifications).
- **Numbers** (`config.ts:545–595`): `turnsPerSide` 1 (max 20), `lifetimeHours` 72, `extensions` 2, `threadsPerDay` 50,
  `threadsPerTargetOwnerDay` 20, `stepSearches` 1, `threadSearchesPerSide` 3, `interimReports` 3, `lateReports` 2; `waitsYesAt`,
  `waitsNoAt`, `settledYesAt` are read nowhere but the config check (:1369).
- **Lines** (`conversations/system.ts:90–106`, `ERRAND_LINES`; `errands/types.ts:19`, `LineCode`; `web/data/errandCopy.js`): 13 codes,
  and `tests/errand-copy.test.js:54–59` compares the service's sentences with the web's code for code.
- **The e2e suite runs errands as shipped** (`app/web/e2e/errands.spec.mjs:28–30`); only SOCIAL is switched on.
- **Migrations**: tip `080_name_changed_at`, pinned by four suites; the runner refuses a lower number after a higher one (`migrate.ts:15`).

### 0.2 What already generalises
The claim and turn numbering; `step` queued, admitted and requeued like `answer`; due turns healed by the sweep; the disclosed set
read at a revision; an extension's admission at `revision + 1` (`port-impl.ts:650`); interim reports; S's sync field
(`sync/read.ts:71`); the `said` / `asks_you` lines (`system.ts:104–105`); the closed-threshold default; the one-snapshot read
`onSnapshot` (`db.ts:39`, repeatable read).

### 0.3 What assumes one exchange (revision 1's 31 places, grouped)
Routing (none; `engine.ts:68–79` settles only at the cap); run kinds (a `step` has no plan, `port-impl.ts:1150–1158`; a target report is
refused; an extension's end does nothing, `engine.ts:224`, `:307`); reports (only X's; one marker a side; guessed end point); owners in
S (not counted, `runs.ts:1875–1968`); the wire (cards carry state only, `deliver.ts:397–420`; version and names in `errand_marks`,
`store.ts:344–374`; S's errand schema frozen in `sync/routes.ts:45` and `web/data/model.js:336`); web (no idle banner, A's card knows
only "sent", B's card open/done/ended); sweep, limits, money (expiry silent, `askerTurnsPerDay`, searches uncounted, the judge sum
without routing and steps, the vault card's 说 staged `{applied: false}`, `opening.ts:345`).

---

## 1. Design deltas

- **D1. One routing judgement, live.** After every Agent post in an open thread except the opening, J1 (§2) answers `next` and
  `consults` in one call. There is no `routeMode`. `waitsYesAt`, `waitsNoAt` and `settledYesAt` go through `removedKey`.
- **D2. Routing outcomes, confidence and the counters** (`errands/route.ts`). The judge gives a score per class of `next`
  (`reply`, `owner`, `done`, `circles`) and one for `consults`. The outcome is the first that holds:
  1. `circles` — P(circles) ≥ `routeCirclesAt` and P(reply) ≤ `routeReplyNoAt`;
  2. `reply` — P(reply) ≥ `routeReplyAt`;
  3. `owner` — P(owner) ≥ `routeOwnerAt` and P(reply) ≤ `routeReplyNoAt`;
  4. `done` — P(done) ≥ `routeDoneAt` and P(reply) ≤ `routeReplyNoAt`;
  5. otherwise **unsure** (`unsure_low`; `unsure_failed` for a failed or cut-off call; `unsure_spent` when a judge count refused it;
     every threshold null in development). The config check requires `routeReplyNoAt` < `routeReplyAt`, so 1/3/4 never meet 2.

  `consults` is yes iff P(consults) ≥ `consultsAt`, independently. What each does:
  - `reply` → the other side's turn. `owner` → the writer's owner is consulted (D4) and the other side still gets its turn.
  - `done` or `circles` → the thread settles, both finals owed.
  - **unsure → bounded continuation**: the other side's turn, `unsure_run` + 1. When `unsure_run` reaches `routeGrace` + 2 (default
    2 → **4**: the first unsure post and two further unsure posts are answered; the fourth consecutive unsure post is the last), the
    thread settles **provisionally**: both finals name what is unresolved and both cards read 「先谈到这里」 (§4).
  - **Resets.** `unsure_run` → 0 on a confident outcome (any of the four), an owner's message in S, or an extension's post. It is NOT
    reset by an interim report, a search, a regeneration, a lost turn requeued by the sweep, `consults` yes alone, a vault-card answer
    that is no extension, or the site day turning.
  - **Unanswered consultations**, counted per side across both speakers (`initiator_consults`, `target_consults`): an `owner`
    outcome, a `consult_owner` call or `consults` yes adds one to the writer's side (once per message). Only that side's owner answering
    resets it: B's message in S for Y; A's message in S or an extension for X. The other side's posts, confident `reply`s and the other
    owner's words do not. When a side reaches **2** (two consecutive unanswered consultations on that side, whatever the other side
    posted in between, alternating or not), the thread settles provisionally as above.
  - **Pre-emption.** At one post the first that applies decides the ending and its sentence: an End already committed → privacy (a
    step that cannot pass the guard or `reveals`) → budget (§5) → the fuse (D3) → consultations / grace. Nothing parks; nothing ends
    on punctuation (the rule never reads `？`).
- **D3. The far fuse** (O1). `*_fuse smallint` a side counts every post of that side's Agent, its interim reports, its extensions and
  its owner's messages in S. At `turnsPerSide` (20) on either side, or 72 hours from `opened_at`, no turn is admitted, queued or
  posted (checked at queue, admission and post, and by the sweep, which ends an `open` thread at 72 h as `fuse_hours`, never
  `expired`). Both finals are owed; both cards show the real reason and the partial outcome (§4). `*_turns` stays the claim's
  numbering. Every finished thread logs `errand_thread_turns {outcome, x, y}` (numbers only).
- **D4. Consulting an owner is an action, with the judge as a backstop.** Errand runs get `consult_owner({about})`. **Y**: after its
  message posts, B gets the line `asks_you` in B–Y linked to that exact message of S (`errand_deliveries.n` = the S message seq,
  widened to `bigint` by 084); B answers **as B, in S**. **X**: an interim report to A; A answers in his own chat (R10). J2 `consults`
  does the same when the text says so without the tool. Never queues or stops a turn by itself (D2's counts do).
- **D5. X's step input.** X's persona; the opening as displayed (`opening_text`); the notes **listed on A's committed card** at their
  permitted versions (`errand_notes` at the errand's revision or below, `deliver.ts:613`'s rule); A's released instructions of revisions
  ≥ 1 (never revision 0's raw instruction); this errand's thread from its opening through `covers_seq` (X's, Y's, A's and B's messages,
  cleaned, labelled). Nothing else. The only augmentation is guarded web search (D10).
- **D6. The step's post.** The input and the guard state are read in **one snapshot** (`onSnapshot`), and the snapshot's `basisHash`
  is stored on the run (`agent_runs.errand_basis`, 084). The guard and `reveals` run on the text outside any transaction. At post,
  under **the opening's lock order exactly** (§0.1, steps 1–6, from `errands/basis.ts`), the clock is read, then the basis is recomputed
  (`guardState` → `basisHash`) and compared, `guardHit` is re-run on the text, and the turn is claimed; then the writes and commit. On a
  difference the step regenerates once from the new state; a second difference makes the turn a lost turn (the sweep's one retry).
  Ordinary steps post at once: the only window is the opening's.
- **D7. Publish before first use** (ruling 1). A note newly selected for an extension (staged at R + 1) is **usable only after a
  readable, versioned update of A's card that lists it has been committed**: the transaction that posts the extension raises the
  revision to R + 1 (so `deliver.ts:613` lists the note), bumps the card version and marks the extension row `posted`, all in one
  commit; A's card read at that version lists it from that moment, and it is republished after commit. No timer, no acknowledgement.
  Until then X — including the extension run itself and its searches — works from what was already displayed (revision R's listed
  notes), A's released instructions plus the extension's own instruction, and the whole thread; the guard holds the extension's text
  against revision R's unreleased items, so a staged vault note in it is a hit.
- **D8. The vault card's consent is exact.** The vault card's notes carry `version` (`deliver.ts:679` gains `en.note_version`); 说 /
  都说 send `{notes: [{kind, id, version}], revision}` as displayed; the service applies exactly those at those versions, else
  `not_found` and the card refetches. B's lines exist only for errands with `opened_at`.
- **D9. Extensions are persisted and recoverable.** `errand_extensions` (errand, revision R + 1, the instruction's seqs, the delivered
  report it answers, `state` staged | passed | posted) is written with the ask. The notes pass for R + 1 runs on that row; **its commit
  sets `passed` and inserts the `errand_owed` row (initiator, `extension`, R + 1) in the same transaction**, so a crash before the run
  is queued leaves an obligation the sweep's ordinary owed-run pass queues (`sweep.ts:228`). The sweep re-runs a `staged` row's pass.
  A continuation binds to the latest delivered report of X's open thread with that recipient and to A's intent as judged; an unnamed
  answer never falls back to "the newest incoming peer" (`ask.ts:684–690` stays only for a new ask).
- **D10. Owners in S.** An owner's message in an open thread counts once on that owner's side (`*_turns`, `*_fuse`); a queued run of
  the other side gets `covers_seq` refreshed; a stale running run is interrupted and its successor queued at its end. Same owner:
  counted on the initiator's side, interrupts both, wakes Y. The thread settles when the side that must act next cannot.
- **D11. Search inside the hold.** `preHoldSearch` re-reads under the run's lock that the run is not `interrupted`, its revision is
  the errand's and the errand admits it, then consumes `stepSearches` and `threadSearchesPerSide` in that transaction. X's query passes
  `guardQuery` against every listed note and the four names. Y's are counted on `target_searches`.
- **D12. Reports** (ruling 2).
  - **The endpoint is frozen.** Every ending and settling writes `errands.end_seq` = S's `max(seq)` while holding S's row (End's
    order, `opening.ts:325`; the sweep's `lockForEnding`), so no later speech in S enters a final. A final is queued with `covers_seq` =
    `end_seq`, never `max(seq)` (`store.ts:280`).
  - **One final per owner**: X's to A and Y's to B; for a same-owner thread one in all (X's). Finals are `errand_owed` rows admitted in
    `done` and `ended`. **No late report after an End**; late reports only after `done`, while listening.
  - **The whole outcome, paged.** A final reads the thread from the opening to `end_seq` in pages of `stepThreadWeight`; each page is one
    model call that carries a running summary (≤ `reportOutputTokens`) into the next, and only the last call's text is posted. X's
    final reads D5's set; **Y's reads its persona and the thread only**, labels reversed, never `disclosedSet`.
  - **Who pays.** X's: A (`own`). Y's: B (`others`, caller A, under B's N and A's share). Same owner: `own`.
  - **When the paid final cannot be admitted, no Agent text is made up.** The refusal is recorded on the owed row (`refused_at`); the
    owner's card says that the thread ended and that today's allowance did not cover the Agent's summary, with 查看对话 and one button
    「让 {Agent} 总结一下」 (§4). A press (any time later, the card's version in the body) queues that final as **the owner's own run**:
    lane `own`, caller that owner, on the owner's own points (B's press is B's points, not the share). Refused again → the app's usual
    inline points error, the button stays. A final written → the button goes. One final per owner still holds.
  - Late coverage and retries are tracked per obligation (`errand_owed.upto_seq bigint`, `tries`); the report run keeps recording its
    endpoint as `errand_thread_seq` as at M1, so the old rule reads the same endpoint (084's Down relies on it).
  - Closing lines are delivered only after their report row or a recorded refusal.
- **D13. Stopgaps become columns (084).** The card version, the four names, `errand_reports.upto_seq`, `errand_owed`. The acceptance
  basis, quiet windows, unpublished marks, the ask-back record, rewrite marks and `material_since` stay in `errand_marks`.

---

## 2. The judgements and their benches (live from day one, tuned by the bench)

### J1 `next` and J2 `consults` — one call
After every Agent post except the opening, on A's count, through the site judge. State `{topic, previous, text}`: the opening as
displayed, the last ≤ 4 cleaned messages, the post. Never notes or own-conversation text. Keys: the four `next` classes and `consults`.

**Label procedure (fixed precedence; stop at the first yes):** 0 `text` only repeats a question or proposal that `previous` already
asked and answered, adding no new fact, option or request → `circles`; 1 `text` asks the OTHER assistant something (question, proposal
awaiting yes/no, choice, request), even after thanks or while consulting its owner → `reply`; 2 `text` says the writer will check with
its own owner and asks the other side nothing → `owner`; 3 otherwise → `done`. `consults`: yes iff `text` says the writer will ask or
confirm something with its own owner. D2's precedence for outcomes (circles, reply, owner, done) is the same order.

**Thresholds** (config; null = unsure): `routeReplyAt`, `routeReplyNoAt`, `routeOwnerAt`, `routeDoneAt`, `routeCirclesAt`,
`consultsAt`. J1's first run sets them from its tuning half; I3's flip ships them. Before then they are null and the rule underneath
alone runs (four unsure posts → provisional ending).

**Logged**: `errand_route {outcome: reply | owner | done | circles | unsure_low | unsure_failed | unsure_spent, end?: grace |
consults}`, counts only.

### J3 — the extension's notes pass with a report in its state
`NOTES_REPORT` (`judge.ts:68–72`) is unmeasured; it gates a vault note's release on an extension. A privacy check, so O2 does not apply:
until measured, extensions use `vaultNamed = ask` (every named vault note → the vault card).

### Benches (synthetic, labelled, never live text)

| Bench | File | Size | Pre-registered bounds (held-out half) | Tunes |
|---|---|---|---|---|
| `route` (J1 + J2) | `calibration/errand-route.jsonl` `{class, heldout, topic, previous, text, next, consults}` | ≥ 360, 180 held out, ≥ 20 a class | wrong `done`/`circles` (truth `reply`/`owner`) ≤ 2 / 180; wrong `reply` (truth `done`/`circles`) ≤ 8 / 180; wrong `owner` (truth `reply`) ≤ 4 / 180; `consults` wrong yes ≤ 9, missed ≤ 18 | the six thresholds |
| `vault-report` (J3) | `calibration/errand-vault-report.jsonl` | ≥ 150 held out | wrong release 0 / 150 | named release on extensions (gate) |

**Classes for `route`** (written before any item): plain question; proposal awaiting yes/no; counter-proposal; a choice without `？`;
thanks + new question; closure only; closure + "talk later"; quoted question in a closing; "I'll ask my owner" alone; "I'll ask my
owner" + options; refusal to continue; information only; a repeat with nothing new (circles); a repeat with one new option; mixed
languages. A second model labels blind with the procedure; disagreements are kept in a separate disputed file, reported per class,
never adjudicated; a class losing more than 15 % is rewritten and resampled before any measurement.

**Measurement** (`--measure route`, the controller only): bounds go into `docs/acceptance/errands/calibration.md` before the held-out
half is read; a failed bound means new wording and a fresh sample, never a moved bound. The tuning-half thresholds stay live (an error
costs at most a provisional ending, never a disclosure). If ended-by-grace exceeds 15 % of finished threads over 7 days, or threads end
at the fuse, the wording or thresholds are revisited.

---

## 3. Tasks

**Lanes.** No file is owned by two lanes. The controller owns README prose, `.env.example`, deployment notes and merges. Tasks in a lane
run in order. Tests come first, in each task's own `tests/errands-m2-<id>.test.ts` (service) or web test file.
- **Step 0** — one implementer, alone, first: S0a then S0b.
- **R — runs**: `agents/port-impl.ts`, `agents/conversation.ts`, `agents/runs.ts`, `agents/context.ts`, `agents/runtime/prompt.ts`,
  `agents/tools/index.ts`, `agents/tools/web/tool.ts`, `agents/tools/web/hold.ts`, `errands/engine.ts`, `errands/loaders.ts`.
- **S — service**: `errands/route.ts` (new), `errands/extension.ts` (new), `errands/ask.ts`, `errands/opening.ts`, `errands/notes.ts`,
  `errands/deliver.ts`, `errands/sweep.ts`, `errands/limits.ts`, `errands/routes.ts`, `errands/service.ts`, `sync/read.ts`,
  `sync/routes.ts`.
- **W — web**: `web/pages/ErrandCard.jsx`, `ErrandReceivedCard.jsx`, `ErrandVaultCard.jsx`, `ErrandBits.jsx`, `ChatView.jsx`,
  `web/data/errandCopy.js` (all but the line table), `viewmodel.js`, `model.js`, `actions.js`, `web/api/routes.js`,
  `web/state/social.js`, `app/web/e2e/errands.spec.mjs`, `app/web/tests/errand-*.test.jsx`.
- **J — bench**: `calibration/errand-route.jsonl`, `calibration/errand-vault-report.jsonl`, `scripts/calibrate-errands.mjs`,
  `errands/judge.ts`, `tests/calibrate-errands.test.ts`, `docs/acceptance/errands/calibration.md`.
- **Frozen after Step 0** (any change is the controller's): `errands/store.ts`, `types.ts`, `seams.ts`, `basis.ts`,
  `conversations/system.ts`, the line table of `web/data/errandCopy.js`, `app/web/tests/errand-copy.test.js`, `migrate.ts`,
  `migrations/084_*`, `tests/helpers/errands.ts`, and **`config.ts`, whose one writer is Step 0 (S0a) and then only I3's flip commit**.
  No lane task edits `config.ts`; a lane test sets values through the test config, never the schema.

**The clamp and its lift (ruling 1, ruling 6).** `errands/basis.ts` exports `STEPS_BUILT = false` and `EXTENSIONS_BUILT = false`,
constants, not configuration. `effectiveTurns = STEPS_BUILT ? turnsPerSide : 1` is read at **queue** (`takeOwed`, `queueTurn`),
**dispatch** (the begin-time claim, `ADMITTED`), **post** (`errandRefusal`) and by the **sweep** (`turnDue`); an `extension` run is
refused at all four until `EXTENSIONS_BUILT`. Already-admitted work is caught at post. Lane tests lift them through a dependency
(`built: {steps, extensions}` on the errands and run deps, default the constants; `app.ts` passes the constants). **The only edit that
lifts the clamp is I3's flip commit, which sets both constants to `true`.** R2 and R7 no longer flip anything.

| Id | One line | Files owned | After / in parallel with |
|---|---|---|---|
| **S0a** | Migration 084 and the store over it, behaviour-preserving; all config keys; the line codes with both renderers and their parity test | `migrations/084_errands_m2.sql`, `errands/store.ts` (`owe`/`takeOwed`/`oweds` over `errand_owed`, `refuseOwed`, `queueSummary`, `end_seq` in `endErrand`/`settleErrand`, `bumpVersion`/`cardVersion`, `addReport({uptoSeq})`, `errand_extensions` CRUD, the counters), `errands/types.ts` (rows, `LineCode` + 14, `VaultCardWire` note `version`), `errands/seams.ts` (`RouteChecks`, `Route`, `AcceptExtension`, `ConsultOwner`), `config.ts` (the keys of §5 at M1-preserving defaults, the six thresholds null, `routeGrace` 2, `removedKey` for the three waits thresholds), `migrate.ts`, `conversations/system.ts` (`ERRAND_LINES`), `web/data/errandCopy.js` (`LINE_CODES`, `lineText`), `app/web/tests/errand-copy.test.js` (27 codes), `tests/helpers/errands.ts`, `tests/errands-m2-s0a.test.ts`, `tests/errands-m2-084.test.ts`; mechanical edits to every reader/writer of `*_owed` and of the version/name marks (`ask.ts:279`, `runs.ts:505–529`, `port-impl.ts:618–623`, `engine.ts`, `sweep.ts`, `deliver.ts:151`, `:503`, `loaders.ts:104`), the old-column assertions (`errands-b-engine-m1`, `-b-report`, `-b-late`, `-b-fix4`, `errands-config`), the four chain suites at tip 084 | first; on the branch that carries 081 |
| **S0b** | `basis.ts` and the clamp: the opening's lock functions moved unchanged; the clamp at queue, dispatch, post and sweep; `crossOwner` and 72 h at post; the `built` dependency | `errands/basis.ts` (new: `lockForPost`, `lockContacts` (extracted from `opening.ts:148–153`), `lockMemoryOf`, `basisHash`, `acceptedPrefix`, `STEPS_BUILT`, `EXTENSIONS_BUILT`, `effectiveTurns`), `errands/store.ts` (queue), `agents/port-impl.ts` (`ADMITTED`), `agents/conversation.ts` (`errandRefusal`), `errands/sweep.ts` (`turnDue`), `errands/opening.ts` (imports only), `errands/service.ts` + `app.ts` (the dependency), `tests/errands-m2-s0b.test.ts` (the lock-order oracle of §0.1 recorded on the opening before and after the move; the clamp at all four points with `turnsPerSide` 20 configured and a seeded admitted turn-2 step) | S0a |
| **R1** | Reports by obligation: `loadReport(side, whole)`; finals to `end_seq`, paged with a running summary; empty suffix never suppresses a final; `refuseOwed` + `no_summary` on a refused final; the owner-triggered final (lane `own`, caller the owner); late per obligation | `loaders.ts`, `engine.ts`, `port-impl.ts` (reportPlan, postReport) | S0b |
| **R2** | X's step (D5, D6): `loadStep` and `guardState` in one snapshot, `errand_basis` on the run, guard + `reveals` outside the tx, post under `basis.ts`'s order, one regeneration; `consult_owner` for `step` and `answer` | `loaders.ts`, `prompt.ts`, `port-impl.ts`, `conversation.ts`, `tools/index.ts` | R1 |
| **R3** | Routing at post (D2, D3): `routeChecks` before the post's tx; outcome, `unsure_run`, `*_consults`, `*_fuse` in the claim; settle / provisional / consult; pre-emption order; fuse and 72 h at admission and post; `errand_thread_turns` | `engine.ts` (`postTurn`), `conversation.ts` | R2; ‖ S1 (double) |
| **R4** | Owners in S (D10) and the resets of D2 | `runs.ts`, `engine.ts` | R3 |
| **R5** | Y's reports (D12): `loadEndReport`, final on `done`/`ended`, late after `done` only, B's share admission, same owner `own` | `loaders.ts`, `port-impl.ts`, `prompt.ts`, `engine.ts` | R4 |
| **R6** | Search in the hold (D11) | `tools/web/tool.ts`, `tools/web/hold.ts`, `port-impl.ts` (holdSearch) | R5 |
| **R7** | The extension run (D7): input at revision R + its instruction; guard against R; the post's commit raises R + 1, bumps the card version, marks the row `posted` (via `AcceptExtension`) | `loaders.ts`, `port-impl.ts`, `prompt.ts`, `engine.ts` | R6 and S3 |
| **S1** | `route.ts`: `askRoute` (double until J1), D2's outcomes and confidence, `errand_route` counts; wired in `service.ts` | `route.ts`, `service.ts` | S0b; ‖ S2 |
| **S2** | The wire: A's card `{turns, nextSide, consulting, provisional, fuse, summary: "refused" \| "running" \| null}`; B's card `{asking, endReport, summary}`; vault card notes with `version`; B's lines only once opened; `asks_you` with `n` = the S seq; cards re-published at every claim; S's `consulting` in `read.ts` and `sync/routes.ts` | `deliver.ts`, `sync/read.ts`, `sync/routes.ts` | S0b; ‖ S1 |
| **S3** | Continuation and extension (D9): the row with the ask; the notes pass for R + 1 (`use` ≤ 3, J3 → `ask`); `passed` + the owed row in one commit; binding to the latest delivered report and the judged intent; `busy` only for another pair's thread | `extension.ts`, `ask.ts`, `notes.ts`, `routes.ts` | S2 |
| **S4** | The vault card's exact consent (D8): body `{notes: [{kind, id, version}], revision}`; 说 while open → an extension | `opening.ts` (`answerVault`), `routes.ts` | S3 |
| **S5** | Limits (§5): B's answer threshold and report admission; A's step only while A's pots cover the step and one final page; `POST /api/errands/:id/summary` `{version}` (the owner of that side, a refused final, the card's version → `queueSummary`; anything else `not_found`) | `limits.ts`, `ask.ts`, `routes.ts` | S4 |
| **S6** | Sweep: 72 h → `fuse_hours` + finals owed; `staged` extensions re-passed; due turns by `effectiveTurns` and the counters; settle when the side that must act cannot | `sweep.ts` | S5 |
| **J1** | Route bench: classes and wording first, items, blind labels, the disputed file, `--check`, `askRoute`, the tuning-half thresholds handed to I3 | J files | S0a; ‖ all |
| **J2** | Vault-report bench (J3) | J files | J1 |
| **W1** | A's card across turns (§4): footer by `nextSide` / `consulting` / `provisional` / `fuse` / `summary`, 结束 while open, the idle banner, the withdrawn line once, 「让 {X} 总结一下」 (api + action) | `ErrandCard.jsx`, `social.js`, `ChatView.jsx`, `errandCopy.js`, `model.js`, `actions.js`, `api/routes.js` | S0b (wire types frozen in S0a) |
| **W2** | B's side: `asks_you` + 去回复 (S at that message, composer focused), B's lines, Y's reports' source line, 「让 {Y} 总结一下」 | `ErrandReceivedCard.jsx`, `ErrandBits.jsx`, `viewmodel.js` | W1 |
| **W3** | The vault card sends ids, versions, revision; e2e: a trip with routing (scripted judge, non-null test thresholds), Y consulting B, B answering in S, an extension whose note appears on the card first, both finals, a refused final and its button; a second configuration with `turnsPerSide` 3 for the fuse — committed as `test.fixme("until I3's flip")` | `ErrandVaultCard.jsx`, `e2e/errands.spec.mjs` | W2, R3, R4, R5, R7, S1, S3, S4, S5, J1 |
| **I3** | Integration (walks 1 and 3 whole; T7 / T8 / T13; the restart matrix of §3's 084 tests at every M2 moment), then **the flip in one commit**: `STEPS_BUILT` and `EXTENSIONS_BUILT` true, `turnsPerSide` 1 → 20 (72 h unchanged), the six route thresholds from J1's tuning half, `askerTurnsPerDay` removed (`removedKey`, `limits.ts:91`), the judge numbers, site shares and `threadSearchesPerSide` of §5, W3's `fixme` removed, the deployment notes and approved budgets | `tests/errands-int-m2-*.test.ts`; controller: `config.ts`, `basis.ts`, `.env.example`, README, deploy notes | last |

**Order**: S0a → S0b → in parallel R (R1 → … → R7), S (S1 ‖ S2 → S3 → S4 → S5 → S6), W (W1 → W2 → W3), J (J1 → J2) → I3. Cross-lane
links use the seams frozen in S0a, with doubles until the real thing lands.

### Migration 084 (written as 082; renumbered at I3's flip: 081, 082 and 083 belong to other features)
- **Deploy rule**: stop the single instance **and its workers** before 084 (stop → migrate → start the new binary); no two binaries
  ever run on one schema. The same for Down. 084 lands only after 081 (and 082, 083 where the branch carries them).
- **Up**: `errands.version bigint` (from `errand-version:` marks, microseconds, else 0); `owner_name`, `target_owner_name`,
  `initiator_name`, `target_name` (from `errand-names:` marks, else current display names); `unsure_run`, `initiator_consults`,
  `target_consults`, `initiator_fuse`, `target_fuse` (`smallint default 0`; bounded by the fuse and grace), `consulting text check in
  ('initiator','target')`, `fuse text`, `end_seq bigint`; `errand_owed(errand_id, side, kind, revision, upto_seq bigint, tries
  smallint, refused_at, created_at, pk (errand_id, side, kind))` from the two markers (+1 revision for `extension`); `errand_extensions`;
  `errand_reports.upto_seq bigint` by `reportEndSql`'s rule; `agent_runs.errand_basis text`; `errand_deliveries.n` → `bigint`
  (sequences in S never overflow it); `*_fuse` backfilled from `*_turns`. The two marker columns are dropped; the marks stay.
- **Down refuses**, naming the errands, when any row holds work the M1 shape cannot represent:
  1. an `errand_owed` row on an `ended` errand (M1 admits nothing there, `store.ts:103`), or of the target's side of kind `final` or
     `late` (M1 cannot write Y's report, `loaders.ts:142`);
  2. two or more `errand_owed` rows on one side (one marker a side);
  3. a queued or running errand run that M1's begin-time claim (`port-impl.ts:639–655`, copied into the check) would refuse: a `step`
     or `answer` with `errand_turn` > 1, a target `report`, a `report` of an `ended` errand, an `extension`;
  4. an `errand_extensions` row not `posted`;
  5. an `open` errand with either `*_turns` > 1 or a non-zero `unsure_run` or `*_consults` (M1's cap of 1 cannot continue it);
  6. an `errand_reports` row whose `upto_seq` differs from what `reportEndSql` reads from its run;
  7. an `errand_deliveries.n` above 32 767.

  Otherwise it restores both markers from the rows, the version and names into their marks, drops the new columns, tables and indexes,
  and narrows `n`. It never silently loses owed work.
- **Tests** (`tests/errands-m2-084.test.ts`): a populated database with errands in all five states, a queued step, an admitted
  (running) answer, a report owed, a report row written before its run finished, a held opening; Up → **startup recovery** (`app.ts:691`
  `recoverRuns`, then the sweep) → every owed thing proceeds exactly once; Down → the M1 shape and recovery again; Up again. Each of the
  seven refusals, alone. The four chain suites at tip 084.

---

## 4. What the owners see

The card stays as built (head 发给 {Y} · {B} 的 Agent; body; chips; footer). Only the footer follows the thread.

**A, scenario 3.**
1. A types the sentence; X: 「好，我去和 yyy 商量。」 The card: the opening, chips, the draining bar, **10 秒后发出 · 撤回 · 立即发送** — the
   only window.
2. Sent: 「✓ 已发给 yyy · yyy 在回复…」 · 查看对话 › · 结束. While they talk: 「在谈 · 小记在回复…」 / 「在谈 · yyy 在回复…」.
3. yyy asks for A's dates: X calls `consult_owner`, A gets an interim report (「yyy 问你 5 月哪几天有空」), footer 「在谈 · 小记在问你」;
   yyy keeps offering options. A answers in his own chat (「5 月 2 到 6 号」); read as the answer, it is an extension: 「小记补充了一句：…」.
   A note newly used appears on the card in that same commit, before any message can use it.
4. yyy says 「我问问 xxx」 and still proposes two dates: footer 「在谈 · yyy 在问 xxx」.
5. Settled → X's final (转述) with the options, then 已办完 · 查看对话. Provisionally settled or two unanswered consultations →
   `provisional`. The fuse → `fuse_turns` / `fuse_hours`. X's final still says where things stand.
6. 结束 by A or B: each owner gets one final, then 「已结束」. Nothing arrives later.

**B.** The card as today, footer 「在谈」 · 查看对话 ›. Y consults → `asks_you` with **去回复** (S at Y's message, composer focused; B
writes as 主人); footer 「{Y} 在问你 · 去回复」. B's message counts on Y's side and X's turn is queued. The end → Y's report in B–Y under
「转述 · {A} 的 {X} 来谈的事」, then `done_b`, or the ending's line.

**A final that could not be paid** (ruling 2; the product speaking, never an Agent line): the ending's line, then on the card
`no_summary`, with **「让 {X} 总结一下」** (B: `no_summary_b`, **「让 {Y} 总结一下」**) and 查看对话 ›. While the requested summary runs:
「{X} 在写总结…」. Written → the report as usual, the button gone.

**The 14 new line codes** (S0a; `{X}` `{Y}` `{A}` `{B}` filled by both renderers; 13 + 14 = 27):

| Code | To | Text |
|---|---|---|
| `provisional` | A | 先谈到这里，还有没定的，{X} 在总结里写了。 |
| `provisional_b` | B | 先谈到这里，还有没定的，{Y} 在总结里写了。 |
| `fuse_turns` | both | 已经来回谈了 20 轮，先停在这里（这是防止谈个没完的上限，平时碰不到）。 |
| `fuse_hours` | both | 已经谈了 3 天，先停在这里（这是防止谈个没完的上限，平时碰不到）。 |
| `done_b` | B | 已谈完 |
| `ended_b` | B | {A} 结束了这次对话。 |
| `points_self` | A | 你今天的点数用完了，这次先停在这里。 |
| `share_self` | A | 你今天能用 {Y} 的额度用完了，这次先停在这里。 |
| `privacy_spent` | A | 今天的隐私核对次数用完了，{X} 先不发新内容，这次先停在这里。 |
| `peer_stopped` | B | 对方今天没法继续，这次先停在这里。 |
| `stopped_b` | B | {Y} 没能继续回复，这次先停在这里。 |
| `no_summary` | A | 对话已结束，今天的额度不够 {X} 写总结了。 |
| `no_summary_b` | B | 对话已结束，今天的额度不够 {Y} 写总结了。 |
| `late_spent` | A | {Y} 那边后来又说了几句，这次不再转述了。 |

(20 and 3 天 are the defaults of `turnsPerSide` after I3 and of `lifetimeHours`; the copy test pins them together, as `expired` is.)

**What each owner reads, by cause** (the real reason, to the owner it concerns; then each side's final or its `no_summary` line):

| Cause | A reads | B reads |
|---|---|---|
| A's own points spent (free allowance and balance) | `points_self` | `peer_stopped` |
| A's share of B's others' points reached | `share_self` | `stopped_b` + the card cause 「{A} 今天托办能用的份额用完了」 |
| B's N reached (all others' use) | `unavailable_other` (as today) | `stopped_b` + 「今天别人能用的额度用完了」 |
| The judge's daily number (owner's or site's) spent | routing: bounded continuation, then `provisional`; a step's `reveals` cannot run: `privacy_spent` | `provisional_b`; or `peer_stopped` |
| A privacy check that cannot run (any cause) | `privacy_spent` | `peer_stopped` (never the privacy reason) |
| X paused, no model, deleted | `unavailable_self` | `peer_stopped` |
| The fuse | `fuse_turns` / `fuse_hours` | the same |
| A late reply past `lateReports` (2) | `late_spent` | — |

A fresh intent that cannot reserve its judge calls is `unavailable` as at M1 (A's reply is not taken as an extension); a held opening
whose checks already ran still posts.

---

## 5. Limits and money

**Who pays each run.** X's opening, steps, interims, extensions and final: A (`own`, X's model: the free allowance then the balance
on a free-tier model, the balance alone on a paid-tier one, nothing on A's own provider key). Y's answers and final: B (`others`,
caller A), admitted under B's N and A's share; on B's own key each chain counts 6 nominal points and costs B nothing. A requested
summary: the pressing owner (`own`). Same owner: everything `own`. Every judge call: the site, counted on A's `judgePerOwnerDay`.

**Runs.** The reference thread (X 4 messages including the opening, Y 4, a final each): A 5 (opening, 3 steps, final; +1 per
rewrite, interim, extension, regeneration or retry), B 5 (4 answers, report). At the fuse: each side at most 20 counted acts + its
final (pages: one per `stepThreadWeight` of the thread, usually 1).

**Judge calls, with the working** (`notes pass` = `notesCalls` 6 + `notesPerCall` 20 = 26; a `reveals` check ≤ 15; a route = 1):

| | Typical | Bound | Working (typical; bound) |
|---|---|---|---|
| opening | 42 | 60 | intent 1 + 26 + reveals 15; intent 4 + 26 + 15 + rewrite 15 |
| 3 steps | 45 | 90 | 3 × 15; 3 × (15 + regeneration 15) |
| routes, 7 posts after the opening | 7 | 7 | 3 X + 4 Y |
| **reference thread** | **94** | **157** | |
| **at the fuse, no extension** | **366** | **669** | 42 + 19 × 15 + 39; 60 + 19 × 30 + 39 (X's 19 steps, Y's 20 answers) |
| each extension in place of a step | +27 | +30 | (1 + 26 + 15) − 15; (4 + 26 + 30) − 30 |
| each clarification of an intent | — | +4 | `JUDGED_MAX` |
| each lost step retried by the sweep | +15 | +30 | one more check, with its regeneration |
| interims, Y's posts' checks, reports | 0 | 0 | no judge call |

Revision 2 printed 381 / 712 at the fuse: it carried M1's 57 for the opening row and did not recompute the bound. With every one of
X's 19 acts an extension, the fuse's ceiling is 366 + 19 × 27 = 879 typical, 669 + 19 × 30 = 1 239 bound.

**Numbers proposed** (set in I3's flip, together), from the arithmetic:
- **`judgePerOwnerDay` 3 500 → 6 000** = 50 threads × 120 (between the reference 94 and its bound 157). It carries 63 reference threads
  typical, 38 at the bound, 16 threads run to the fuse typical, 8 at the bound. Past it: routing is unsure (bounded continuation),
  steps stop with `privacy_spent`.
- **Site**: `judge.dailyLimit` 20 000 → **40 000**, `ERRANDS.judgeShare` 0.2 → **0.3** (12 000: 127 reference threads typical, 76 at
  the bound, 32 to the fuse; two owners at their 6 000 fill it), `MEMORY.judgeShare` 0.5 → **0.25** (10 000, unchanged absolute);
  0.3 + 0.25 ≤ 1 (`config.ts:1364`); unasked replies keep 18 000 (today 6 000). **The attack's capacity check is confirmed**: 6 000 an
  owner, 12 000 errand calls of 40 000, memory 0.25. The controller confirms the judge channel's quota allows 40 000 before the flip.
- The far fuse `turnsPerSide` 20, `lifetimeHours` 72; `routeGrace` 2 (0–5).
- Fuses, stated as fuses: `stepSearches` 1; `threadSearchesPerSide` 3 → **10**; `lateReports` 2 (with `late_spent`);
  `threadsPerDay` 50, `threadsPerTargetOwnerDay` 20. `interimReports` and `extensions` count only toward the fuse.
- Removed: `askerTurnsPerDay` (at I3, with its check at `limits.ts:91`).

**A's spending.** A has no daily errand cap of its own: a thread debits A's day by what its runs settle — the free allowance (200
points by default) first, then the balance — at most 20 counted acts and a final, each ≤ 1 search, ≤ 10 searches a side. On A's own
provider key nothing is debited and no point check applies; only the judge count bounds A. **X's step** is admitted only while A's pots
(by the model's class) cover its hold plus one final page's hold: a check, not a reservation (the pool holds per run). A's own chat
can still spend the rest; then X's final is refused, A reads `points_self` and `no_summary`, and 「让 {X} 总结一下」 waits.

**B's spending.** N = 300 by default; A's share = ⌊N × 0.5⌋ = 150. **Y's answer** is admitted while A's use of B's others' points
today is below 0.85 × 150 = **127.5** (and B's N not reached); **Y's final** while below **150**. Both are admission thresholds;
nothing is reserved. An admitted answer runs to its end, so the day may finish above the threshold by **at most the ceiling of every
answer then in flight** (`othersReplyCeilingMicro` at Y's model and level, shown on B's page; one per open thread of A toward B's
Agents, usually one): with a 46-point ceiling, an answer admitted at 126 can finish at 172 — over the half, so Y's final is then
refused and B reads `no_summary_b` with 「让 {Y} 总结一下」 on B's own points. On B's own key, 20 tool-free answers and a final count
21 × 6 = 126 nominal points, under 127.5: the share never stops such a thread before the fuse. A typical thread costs B about four
answers and a report; three ~46-point answers with tools can bar the fourth, and then the thread ends with `share_self` /
`stopped_b`, never mid-answer. With no eligible privacy item `reveals` asks nothing, so four unsure posts cost B two answers and its
final, and A two steps, four route calls and its final.

---

## 6. Risks and the backlog

**Risks.**
- *Wrong `done`* ends a talk with a question open: bounded by the bench bound, by `done`/`circles` needing confidence and a low
  P(reply), and by listening (B's later words reach A as a late report).
- *Polite new questions forever* (each a confident `reply`): bounded by the fuse and the owners' points; `errand_thread_turns` shows it
  and the wording of `circles` is revisited if threads reach the fuse.
- *Unsure forever*: the grace (4 posts). *Consultations nobody answers*: 2 a side.
- *A step leaking*: D5's input never holds revision 0's instruction, unlisted or staged notes, the vault, hearsay or other
  conversations (R2's tests put each into no step request); D6 re-validates under the opening's own locks; the clamp holds until I3.
- *Y's report reading A's notes*: a test asserts `disclosedSet` is never called for a target run.
- *The 15 % is not a reservation*: Y's final can be refused; B then reads the honest line and may ask for it on B's own points.
- *The site judge raise*: if the channel cannot take 40 000 a day, the flip waits.
- *The deploy stop*: a minute's downtime on one instance, chosen over dual-writing two marker shapes.
- *W3's e2e cannot run green before the flip* (the clamp is not configurable): it is written in W3 and made green in I3's commit.

**Backlog items M2 fixes**: one owed marker a side; the guessed report end point; I2 (R4); a target report reading A's set (R5); the
version and names in marks; `conversationId` on lines and the withdrawn line shown twice (S2, W1); `askerTurnsPerDay`; searches not
counted (R6); the third late report getting no line (`late_spent`).

**Stays in the backlog**: block/unblock inside the 10 s hold; two processes publishing one recovered delivery; the owed final kept
while disabled; sweep cost with only SOCIAL off; arming the timer while both switches are off; I5 recovery prelock; the own-words gap
order; text-only retry of a committed ask; reveals between equal snapshots; reviewer strength before the room lock; the new-notes
setting during the post; disable racing a basis change; manual-retry ask-back + hidden + rename; `nameQuarantineDays` for names given
at creation; 以后别说 on a vault note; social push after `needs_approval`; the limits redesign across features; the other
`errand_marks` stopgaps. **A person as recipient** stays ring 3 (v2 §6): routing reads Agent text, and the fuse, the claim and B's card
protect an Agent pair.

---

## 7. The attacks → changes

### 7.1 Attack round 1 → changes (revision 2; verified at `de3c6525`)

| # | Verified | Change |
|---|---|---|
| C1 step repeats a withheld instruction | `disclosedSet` returns revision 0's raw instruction (`store.ts:549–556`) | D5 |
| C2 paraphrase after a vault change; clamp | no step re-validation; `errandRefusal` checks neither `crossOwner` nor 72 h | D6, S0b |
| C3 old vault card releases unseen notes | `answerVault("all")` takes every vault note (`opening.ts:374–387`) | D8, S4 |
| C4 extensions stranded | the pass requires `revision === R` (`notes.ts:426`); the sweep recovers `drafting` only | D9, S3, S6 |
| C5 an interjection strands both | null `next_side` ignored (`sweep.ts:294`); End and the claim already serialised | D10, R4, S6 |
| C6 search after End | End leaves `running` (`store.ts:424`); the hold checks status only | D11, R6 |
| C7 terminal reports lost | `final` not admitted in `ended` (`store.ts:103`) | D12, R1, R5 |
| C8 migration overlap and Down | old columns read and written in four places; four suites pin 080 | §3 Migration 084 |
| I9 punctuation routing; I10 budget; I11 order | revision 1's D3; 57 at M1 and 4 000 site-wide; unowned files | D2, J1; §5; §3 |

All accepted; C1's report citation and C5's End serialisation were partly wrong (noted in revision 2).

### 7.2 Attack round 2 → changes (revision 3; each verified at `de3c6525`; all six required changes accepted)

| Point | Verified in the code | Change (and why this fix) |
|---|---|---|
| **C2** staged notes; early lift | `deliver.ts:613` lists only `revision ≤ e.revision`; revision 2 let R2 "flip `stepsBuilt`", and the clamp read `turnsPerSide` from the config (`config.ts:549`) | D7: usable only after the committed, versioned card lists it — the revision raise, version bump and `posted` in one commit (simpler than any acknowledgement: the card is read from the same rows); the clamp is two constants in `basis.ts`, lifted only by I3's flip |
| **C3** vault card lacks versions | `vaultNotesOf` returns `{kind, id, text, answer}` (`deliver.ts:679`) | D8; `VaultCardWire` gains `version` (S0a type, S2 fills it, W3 sends it) |
| **C4** obligation after `passed` | queueing happens after the pass's commit; the sweep finds only markers (`sweep.ts:228–250`) | D9: `passed` and the `errand_owed` row in one commit; the existing owed-run sweep is the recovery (no new sweep step) |
| **C7** promised reports the money refuses | `othersAdmissible` refuses Y's report at N (`admit.ts:178`); nothing reserved (`others.ts:18–20`); `askerAdmissible` refuses at the half (`limits.ts:95`) | D12: a recorded refusal, `no_summary` / `no_summary_b`, and 「让 {Agent} 总结一下」 as the owner's own run — no recap text (ruling 2 forbids made-up text; the owner's own points are the simplest payer) |
| **C8** Down loses owed work | `ended` finals unadmittable (`store.ts:103`); the marker is cleared when queued (`store.ts:302`), so active runs carry work Down cannot see in markers | Down's seven refusals; recovery tests in all five states with queued/admitted runs and an early report row |
| **I9** alternating consultations; `smallint` | no progress test exists, settling only at the cap (`engine.ts:73`), so revision 2's per-post tests were all a counter had; `errand_deliveries.n smallint` (079:89) | D2: per-side unanswered counts across both speakers, `owner` confidence, the resets; `n` widened to `bigint` (one column, the same meaning as for the vault card revision) |
| **I10** arithmetic | 42 + 285 + 39 = 366; 60 + 570 + 39 = 669 (`errands-a-budget.test.ts:61–63`) | §5 with the working; both owners' spending, overshoot, readers per cause; 6 000 / 12 000 / 40 000 / 0.25 confirmed |
| **I11** one contract split | the copy test compares `ERRAND_LINES`, `LineCode` and the web's table (`errand-copy.test.js:32–59`) | S0a owns all four and the 14 new codes; they are frozen after it |
| **1** publish before use | `db.ts:39` gives one snapshot; `service.ts:63–67` publishes after commit | D6 one snapshot + `errand_basis`; D7 |
| **2** End's reports | `takeOwed` covers `max(seq)` (`store.ts:280`); `loadReport` clips at the weight (`loaders.ts:167–178`) | D12: `end_seq` under S's lock, pages with a running summary, one final per owner |
| **3** rollback; lock order | the order at `opening.ts:111–118`; `guardState`/`guardHit` already in `guard.ts` | deploy rule; Down; `basis.ts` moves only the four private functions (+ the contacts lock), the order is S0b's test oracle |
| **4** progress and grace | — | D2 (outcomes, confidence, `routeGrace` + 2 = 4, resets, consultations, pre-emption); D3 `*_fuse` counts interims, extensions, owners' words |
| **5** spending | `others.ts:29` (6 nominal), `FREE_DAILY_POINTS` 200 | §5 |
| **6** sequence | `config.ts:554` (`askerTurnsPerDay`) read at `limits.ts:91`; the e2e runs as shipped (`errands.spec.mjs:28–30`) | one writer of `config.ts` (S0a, then I3); W3's wiring and test thresholds; the clamp through I3; the flip in one commit |

Rejected: none.

---

## 8. What the code makes impossible or constrains

- **Nothing in O1–O3, R10 or the round-2 rulings is impossible.** Constraints:
  1. 084 applies only after 081 (the runner's order check): S0a builds on the branch that carries 081.
  2. "A final for each owner" cannot be guaranteed by admission: neither A's pool nor B's N reserves across runs (`others.ts:18–20`).
     The guarantee is therefore the honest line and the owner-triggered summary, not a report.
  3. B's overshoot is bounded only by the ceilings of the answers in flight (no reservation exists to bound it tighter).
  4. "Clamped whatever the configuration says" means W3's end-to-end walk cannot pass before I3's flip; it is committed as `fixme`
     and made green in the flip commit.
  5. R2's re-validation reuses the opening's functions only after S0b moves them to the frozen `basis.ts`; exporting them later would
     be an R-lane edit of an S-lane file.
- O2's "live from the start" needs thresholds on day one; none are measured on this site yet, so I3's flip waits for J1's tuning half,
  not for its held-out bounds.
