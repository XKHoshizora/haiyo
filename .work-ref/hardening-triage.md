# Haiyo pre-trial hardening triage

Reviewed at `581381da` on lane/g63hard. Line numbers refer to the unchanged hardening.md. This is the pre-fix inventory. See the follow-up below for changes in this pass.

94 STALE / 165 STILL TRUE / 29 CANNOT TELL across 288 bullets in 49 sections. Each bullet has one verdict, including nested bullets, duplicates and resolutions. A mixed bullet stays open if any confirmed part remains. No database, live service, device or model was used. Excluded client findings use only history and permitted service or web evidence.

Paths are relative to app/service/src, app/service/tests or app/web as indicated. Migration numbers use the current tree.

## errands M2 — reports (lane/errm2)

- L5 **STALE** — The lifted taker binds legacy endpoints before taking them (errands/store.ts:545–551). The shipping clamp changed.
- L6 **STILL TRUE** — Late derivation still uses message time against the listening cutoff, with no frozen eligibility sequence (errands/engine.ts, deriveLate).
- L7 **STILL TRUE** — The extra delivery indexes remain in 084:168,295. The clamp comparison still lacks an independent old build.

## external Agents — web (lane/extagents-w)

- L10 **STALE** — The connection and waiting lists discard superseded reads (cf84acce).
- L11 **STALE** — ChatView.jsx:227–228 delegates to the shared status helpers (data/viewmodel.js:974–979,1390–1395). The action doubles now map just the requested ids (external-pages.test.jsx:1011,1146).

## multi-attachments — web (lane/ma-web)

- L14 **STALE** — Busy recovery and sign-out draining landed in 2af0e349. See also web/tests/staging.test.js for per-file refusal coverage.
- L15 **STALE** — Shared stylesheet imports in 2af0e349 and both widths in web/tests/composer-staging.test.jsx:233–234.

## external Agents — renderer and sessions (lane/extagents-c)

- L18 **STILL TRUE** — The prefix is consumed on start and checkpointed separately after posting (external/sessions.ts:90,108).
- L19 **STILL TRUE** — The insert evaluates its clock in VALUES before resolving a conflicting insertion (external/sessions.ts:98).
- L20 **STILL TRUE** — The parity oracle still reads the projection's own refs and covers a subset of envelopes (external/view-parity.test.ts:99,142).
- L21 **STALE** — History now waits for popstates (6840ec58). The reconnect matrix is synchronous work given its own budget in 0e3102ac, still sensitive to runner speed.
- L22 **STILL TRUE** — Inbox ordering and shared limits fixed in cf84acce. The pairing double still returns a fixed result (external-connect.test.jsx:50). Old report unavailable.

## multi-attachments — service (lane/multiattach)

- L25 **STALE** — Nonblocking sweep and pre-parse rejection in f60eafca, mixed rate tests in 3a6e7dde.
- L26 **STALE** — Social album route coverage landed in 702c63bc, typed with_files in 04c8d681.
- L27 **STALE** — Dedicated file-input and weighting coverage shipped with 2bf93bf6 (albums-errands.test.ts).
- L28 **STALE** — web/e2e/albums.spec.mjs covers two tabs and live switch changes (24450d10, c6aa80b4).

## errands M2 — sweep and limits (lane/errm2-s, S6)

- L31 **STILL TRUE** — The cleanup still precedes the delivery scan as a separate statement (deliver.ts:556–576). A concurrent final can miss it.
- L32 **STILL TRUE** — stopByLimit reads the conversation before locking the Agents and never retries a changed id (limits.ts:239–249).
- L33 **STILL TRUE** — The K1 fixture still passes the extension before locking its conversation (errands-m2-s6.test.ts:115–117).

## clocks

- L36 **STILL TRUE** — Admission now uses DB time (727f7918), but sweep and post use application time. Compare the same near-expiry turn under skew. See also L336.

## external Agents — web finishing (lane/extagents-w, W12fin)

- L39 **STALE** — Sync and actions now order Agent reads together (4b8cea28).
- L40 **STALE** — Re-pair clears the old route and the card uses confirmed changes (cf84acce, Agents.jsx:155,258).
- L41 **STALE** — Flow invalidation and newest-read checks cover re-entry and refresh ordering (cf84acce, 4b8cea28).

## external Agents — wire and notices (lane/extagents-b, S8)

- L44 **STILL TRUE** — First-open disclosure still uses a join sequence and a separate membership check and claim (messages/read.ts, system.ts laterJoinerDisclosures).
- L45 **STILL TRUE** — Processor notices still commit separately from publication without an ordered replay queue (conversations/system.ts). External SQL remains conditional.

## flaky tests seen in the cloud (2026-12-03, lane/errm2 runs)

- L48 **STALE** — f02ba0ec waits for screen effects before interacting. The async timeout diagnosis was revised.
- L49 **CANNOT TELL** — 3610b931 adds measurements only. Capture failing layer and box geometry at 1.25 scale on the same browser build.
- L50 **STALE** — Same cases as L21 (6840ec58, 0e3102ac).

## extagents S2 (2026-12-03, re-review 2)

- L53 **STILL TRUE** — Admission drops refused calls but post filters resolved mentions only by the surviving calls' refusal set (port-impl.ts:2508, conversation.ts:741–744).
- L54 **STILL TRUE** — The fence transaction finishes before postOpening (port-impl.ts:4597–4607). Opening and settlement are still separable.
- L55 **CANNOT TELL** — The referenced S2 report is absent here. Need its exact subcases to compare with the slot, deadline, waiting and summary paths.
- L56 **STALE** — The helper orders both rows deterministically (c6cb1e9b).

## errm2 R4 (2026-12-03, re-review 2)

- L59 **STALE** — 727f7918 measures the admission lifetime on PostgreSQL.
- L60 **STALE** — 94bb1575 publishes the replacement's final status once.
- L61 **STILL TRUE** — A held opening can still queue the target before admission resolves availability (opening.ts and port-impl.ts).
- L62 **STILL TRUE** — The fallback still keys unavailable_self by endpoint for an ended final (engine.ts:1411). ca3e60f8 prevents double counting, but copy can repeat.
- L63 **STILL TRUE** — The disabled Agent's own lane is distinct from disabling its human account. Check engine.ts:398–408 against report admission in port-impl.ts:1388.

## errm2 R5 / R6 (2026-12-03)

- L66 **STILL TRUE** — The listening read uses transaction time even after locking (engine.ts:678–688).
- L67 **STILL TRUE** — The after-commit handoff still includes an errand id even with no queued successor (port-impl.ts:1924–1927).
- L68 **STILL TRUE** — The search hold is taken before dispatch, with no crash reconciliation of the side count (tools/web/tool.ts:192).
- L69 **STILL TRUE** — The search has its own wallet charge even on a provider model (tools/web/hold.ts). Policy decision remains.
- L70 **STALE** — Duplicate resolution of L56 (c6cb1e9b).

## I3 step 2 (2026-12-04)

- L73 **STILL TRUE** — ownerInThread counts immediately after locking and takeOwed selects without the halt mark (engine.ts:453–459, store.ts:518–531).
- L74 **STILL TRUE** — The off path and CLI lack the immediate ending handoff. sweep.ts:125,293 drains deferred marks.
- L75 **STILL TRUE** — Cancellation follows named tickets (engine.ts:918). No general scan of both sides of idle open threads in sweep.ts.
- L76 **STILL TRUE** — external-e11.test.ts:141 still polls with an 8 s wall budget. fb8d588a fixes one heartbeat sequence only.

## I3 step 3 review (2026-12-04)

- L79 **STILL TRUE** — Sweep still cleans legacy failure marks (sweep.ts:429). Already-terminal tickets bypass the ordinary reportEnded accounting.
- L80 **STALE** — summarySql now includes active finals and queueSummary reads the same projection (deliver.ts:1020–1027, store.ts:1135).
- L81 **STILL TRUE** — Missing endpoints are excluded (deliver.ts:1025). A disabled route is still gated separately from the card projection (errands/routes.ts:60–65).
- L82 **STILL TRUE** — The obligation stays visible until refusal_line_id is set. An intervening retry loss can restore work (engine.ts:1284–1314, migration 084).
- L83 **STILL TRUE** — The helper still substitutes zero for a missing endpoint (helpers/errands.ts:155). The S6 walk now covers a told refusal (0538bc0e).
- L84 **STILL TRUE** — takeFinals queues both but returns a single ticket (engine.ts:542–551).

## User-test fixes (2026-12-04)

- L87 **STILL TRUE** — Server avatar versions now win (21648089). A remote deletion can still remove the dialog's parent during upload.
- L88 **CANNOT TELL** — Current keyboard tests use simulated viewports. Need real WebKit keyboard, zoom and very short landscape frames on a live thread.
- L89 **CANNOT TELL** — Current fixtures cannot establish tuning independence or the reported mutation result. Need the calibration split history and a question-only revert run.
- L90 **STILL TRUE** — Judge usage is reserved separately from dispatch (errands/judge.ts:241–256). Calibration still shares its output path.

## I3 step 4 review (2026-12-04)

- L93 **STALE** — dbef38c4 checks cross-owner admission and write for B's paid reports. The press itself is separate (L335).
- L94 **STILL TRUE** — ca3e60f8 orders the lines and handles provisional adoption. The target fallback still maps ended finals to stopped_b (engine.ts:1404–1408).
- L95 **STILL TRUE** — Adoption still rewrites a code in the delivery key and excludes delivered rows (engine.ts:1506–1522).
- L96 **STILL TRUE** — Both can be queued (5011a111), but only one ticket propagates (engine.ts:542–551). Check first-ticket duplicates via both publish hooks.
- L97 **STILL TRUE** — The generic end still clears obligations, in tension with 084's frozen-row trigger for an artificial open final (store.ts:761–774).
- L98 **STILL TRUE** — CLI disable still relies on deferred cleanup (sweep.ts:125,293). Same handoff gap as L74.
- L99 **STILL TRUE** — Missing judge and exhausted count remain distinct in guard.ts:249–253. A missing judge can be treated as a privacy hit.

## I3 marks and R7x review (2026-12-04)

- L102 **STILL TRUE** — The switch sweep still treats the two sides differently (sweep.ts:239–264, 7abd0024). Admission now bars B's spend while off.
- L103 **STILL TRUE** — Extension checks cover cleaned text, not cited metadata (extension.ts:431–435). Preference changes and mixed judge failures still lack one consistent snapshot.
- L104 **CANNOT TELL** — Basis and link paths changed in 47bc4f06 and d4df9f60. Need focused mutations of the admission hash, second regeneration and citation checks.

## Provider interfaces T3 (probe.ts, lane/provproto-t3 b480cfcc) — parked from the re-review of 2026-12-04 (`prov-T3-rereview-codex.md`)

- L107 **STALE** — 566d2752 waits for a slot on listing and wakes on release. Controlled scheduling is tested in 6805b41a.
- L108 **STALE** — Declared protocols and non-reasoning candidates are preferred in providers/probe.ts:374–391 (566d2752).
- L109 **STILL TRUE** — The listing still bounds raw entries before the full set of valid ids is known (providers/probe.ts:159,274). Check matcher cost separately.
- L110 **STILL TRUE** — The failing sibling address is fixed (566d2752). onListingFailure is still invoked without isolation (probe.ts:594).
- L111 **STILL TRUE** — The remaining deadline has controlled coverage (6805b41a). Origin fallback and repeated per-entry filtering still need consolidation in probe.ts.
- L112 **STALE** — 576b84da pins the timer to the seeded PostgreSQL deadline, retaining the winner assertion.

## Ask → `person` (lane fix-askperson; to be replaced by errand-to-person P1)

- L115 **STALE** — P1 replaced free substring selection with judged recipient keys and clarification (errands/resolve.ts:660–758, d70e2019).
- L116 **STALE** — The interim result is decided anew and current friend ids are re-read (ask.ts:693,719–740, 916bcc61). A blocked current friend remains identifiable by design.
- L117 **STILL TRUE** — Stored outcomes are dispatched before the owner allowlist check (ask.ts:833–838,992), even though the old interim path is replaced.

## Errands I3 steps 5–6 — parked from the review of 2026-12-04 (`errm2-I3-step56-review-codex.md`)

- L120 **STILL TRUE** — The target budget check belongs to target admission. Step post can still settle by fuse after work was admitted (engine.ts:179, port-impl.ts:2804).
- L121 **STILL TRUE** — The step resolution caps output before stepCovered uses it for the report price (port-impl.ts:3488,2582 and limits.ts:196).
- L122 **STALE** — An empty eligible pot now fails even at zero price (26ebb7d9, limits.ts:194).
- L123 **STILL TRUE** — Extension posting and the owed scan still lack a general unavailable-peer pass (extension.ts, sweep.ts:336–349).
- L124 **STILL TRUE** — The turn scan hard-codes the turn ending (sweep.ts:503) and the owed pass invokes settleLimitsIn before claiming (349,701).
- L125 **STILL TRUE** — Scheduling still sorts by errand creation, including the target fallback (store.ts:525, engine.ts:597).

## Provider interfaces T1 / T2 — parked from the re-reviews of 2026-12-04

- L128 **STILL TRUE** — a254e407 covers some stale route responses. Legacy refresh, rollback and lock-test cleanup remain separate (providers/routes.ts:712, provider-endpoints-store.test.ts:432,450).
- L129 **STALE** — JSON-wrapped HTML is excluded by the gateway classifier (99ef3e4b).
- L130 **STALE** — Holders that lose to the probe are reopened before trusting 429 (24450d10, albums.spec.mjs:117–122).

## Errands I3 step 7 — parked (errm2-I3-step7-review-codex.md)

- L133 **STILL TRUE** — The closing insert still requires opened_at even though the state update does not (store.ts:880,900). No normal writer identified.
- L134 **STILL TRUE** — The structural test still checks source structure without a negative fixture for every bypass (errands-m2-i3-structure.test.ts).
- L135 **STILL TRUE** — settleErrand branches on the presence of built, including a both-false object (store.ts:893). Direct-call edge only.

## Set-up conversation / first greeting (lane fix-onboard) — parked from fix-onboard-review-codex.md (2026-12-05)

- L138 **STILL TRUE** — Acknowledgment still requires an available automatic run. No durable pending acknowledgment per proposal (agents/persona.ts, runs.ts).
- L139 **STILL TRUE** — withOwnWords can exit after a refused hold or failed call, leaving a bare proposal (runtime/worker.ts:648–675).
- L140 **STILL TRUE** — The follow-up can still extend a final round. Both calls share the meter and admission estimate (worker.ts:653,731,1130).
- L141 **STILL TRUE** — The greeting can still yield after queueing and the follow-up suggestion does not start a mention-only Agent (runs.ts:2375, AgentChatBits.jsx).
- L142 **STILL TRUE** — Migration 082 drops the proposal additions without preserving queued confirmations and open extended cards for old code.
- L143 **STILL TRUE** — The greeting and confirmation still contend for a live slot. Confirm during completion lacks a pending handoff. Browser ordering needs a two-tab replay.
- L144 **STILL TRUE** — Migration 083 still backfills on Up and createAgent writes its own contact policy (agents/conversation.ts:172).
- L145 **CANNOT TELL** — The source list spec has diagnostics (3610b931), no demonstrated timing cause. Need a failing folded-list trace.
- L147 **CANNOT TELL** — Measure blur, viewport and final frame events on physical Safari through close and keyboard switches.
- L149 **STILL TRUE** — a254e407 removes the decrypt reread. The address refusal mapping, refresh race and partial protocol assertions still warrant checks (providers/routes.ts:712, errands/engine.ts causeOf).
- L151 **STALE** — 2bf93bf6 includes captionless files in step and extension input.
- L153 **STILL TRUE** — M2 flip review still has open subitems below, notably L154 and L161.
- L154 **STILL TRUE** — queueDerived takes only the initiator (deliver.ts:469–474), leaving the target for the sweep.
- L155 **STALE** — Steps require a compatible minimum at startup (2be5c54a).
- L156 **STILL TRUE** — 084 does not backfill end_seq. The lifted taker fills upto_seq only (store.ts:547), different from a frozen errand endpoint.
- L157 **STALE** — f395e56d carries the configured lifetime through the queue paths.
- L158 **CANNOT TELL** — Production uses the built constants. Run the injected clamp without pinMilestone1 through both queue paths to verify propagation.
- L159 **STALE** — ca3e60f8 and 0e8b28ce deduplicate ending counts including replay (deliver.ts:94–118).
- L160 **STALE** — 2be5c54a identifies defaults in cross-setting validation failures.
- L161 **STILL TRUE** — 084 Down checks errand_owed (084:386), whose view excludes discharged refusals. Retry evidence can be lost.

## 2026-12-05 — errands M2: the step's points check is bounded by the model's whole context (TOP)

- L164 **STALE** — ab3720d5 replaced whole-context pricing with pageInputTokens (limits.ts:171,197). The separate output issue remains at L121.
- L165 **STALE** — The proposed bounded page is implemented (ab3720d5). No wording change needed to implement that bound.
- L166 **CANNOT TELL** — Reproduce a migrated maximum-length URL with the actual version suffix and check focus restoration in the browser. Old fixtures alone cannot show this.

## 2026-12-05 — provider page (T6b) after the re-review

- L169 **STALE** — 688d527f reconciles selected models against the new listing and preserves edits on failure. Partial listings remain at L328.
- L170 **STALE** — 688d527f clears pending credentials on cancellation (Providers.jsx, setKey reset).
- L171 **STALE** — 688d527f ties the detected address to the tested interface rather than an unticked override.
- L172 **STALE** — The retry now distinguishes local failure from a completed detection (6c8f70c8).
- L173 **STILL TRUE** — Edit detection still conflates a listing refusal with no detected endpoint. Hand selection is independent (Providers.jsx, providers/probe.ts:594).
- L174 **STALE** — web/e2e/providers.spec.mjs:389–397,409–415 leaves the stored HTTP stub alone and observes PATCH. The GET rewrite is gone.
- L175 **STALE** — 688d527f scopes pending listing provenance to selected models.

## 2026-12-05 — errand-to-person P1 (review `etp-P1-review-codex.md`), parked

- L178 **STILL TRUE** — Owner-key exclusion and co-owner narrowing still depend on shared occurrences (resolve.ts:521–531,694). Requires overlapping candidates.
- L179 **STILL TRUE** — The choices are refreshed by id, but clarification still uses stored keys (ask.ts:679,1026–1032).
- L180 **STILL TRUE** — The bound continuation record can still have no asked ids and replay reads that array (ask.ts:675,1198).
- L181 **CANNOT TELL** — Need the precise rollback point and paired veto cases. P1 changed stored choices and handle handling (916bcc61, ea1f292d).
- L182 **STALE** — 823f404e pins a selected person and returns unreachable on redecision. No fallthrough into another thread.
- L183 **STILL TRUE** — The real writer can reuse a stored success before checking this candidate, and the caller supplies the person (to-person.ts:169–174, ask.ts:1212).
- L184 **STALE** — Duplicate of L164, bounded in ab3720d5.
- L185 **STALE** — Duplicate of L130, repaired in 24450d10.
- L186 **STILL TRUE** — The migration and write boundaries remain (086, engine.ts, to-person.ts). The friend check moved in 823f404e. Recheck notification timing separately from enrollment.
- L187 **STALE** — a2ad3f57 binds notices to refused replies, restores focus and announces state changes.
- L188 **STILL TRUE** — tagMessage still takes a bare message id (person-thread.ts:45). The one-life close replaced several P3 branches (1fec3804), not every race or route difference.
- L189 **STALE** — 6840ec58 waits for history events instead of assuming elapsed time.
- L190 **STALE** — Both comparisons now use ORDER BY code (errands-m2-r2.test.ts:305,317).
- L191 **STILL TRUE** — Outward source metadata still escapes the text check (extension.ts:431–435). Card publication, supersession and off-path selection changed in 3d639646, 6c27bd65 and 5c37e06b.
- L192 **STALE** — Duplicate of L130 (24450d10).
- L193 **CANNOT TELL** — Re-run the conditional, voice and relevance cases on today's models and measure person routing independently. Prompt inspection cannot establish rates.
- L194 **STILL TRUE** — Notification visibility, names and preferences are still assembled across reads (push/notify.ts:339,619–625). Device avatar rendering needs iOS evidence.
- L195 **STALE** — d283011d counts other in-flight replies at admission, with separate search enforcement in e478ef6b.
- L196 **STALE** — The streaming test selects the specific slow-text note (1792974b). The original selector could match distinct notices.
- L197 **CANNOT TELL** — Need fresh model runs including refused preview and busy replay. Old generated wording cannot be verified statically.
- L198 **STILL TRUE** — Proof input binding landed in d463d73e. The checkpoint still takes an exclusive audit lock for reconciliation (admin/audit.ts). Need the missing report for unnamed subcases.

## TZ fix round (2026-12-07, from `tz-fix-report.md`; can wait unless marked)

- L201 **STALE** — Migration 117 and 3e2e8acd make a second fresh-day run on the same date a no-op.
- L202 **STILL TRUE** — Range-based counters still need the documented UTC deployment window for that timezone cutover (service README, accounting:fresh-day).
- L203 **STALE** — The tolerant zone read no longer aborts a transaction after rollback (4cee9179).
- L204 **STALE** — 727f7918 adds the recipient clock, b95ecaf2 labels the unknown-zone fallback.
- L205 **STALE** — Reset instants now feed viewer-local notices (c70982d1, othersCopy.js:35).
- L206 **STALE** — othersResetHint uses the next reset (c70982d1, othersCopy.js:45–46).
- L207 **STILL TRUE** — The versioned terms still refer to site midnight (web/src/legal/texts/terms.{zh,en}.md). Owner controls the next version.
- L208 **STALE** — The allowance whisper now renders its reset on the reader's clock (c70982d1).
- L209 **STALE** — 4cee9179 avoids the unchanged-zone row lock.
- L210 **STALE** — tz-person-errand.test.ts:142 covers owner and recipient 25 hours apart, including the step and report.

## Pictures in chat — parked by the fix round (2026-12-07, `image-fix-report.md`; before production unless marked)

- L213 **STALE** — 8d62097b recovers stored pictures and d8aa5a03 keeps the store alive through an ordinary stop. Recovery failure is separately bounded (5ef01288).
- L214 **STILL TRUE** — Admission reads ledgerOn(config), a switch only (metering/admit.ts:224,353 and images/settings.ts:21), while startup reads outstanding records (app.ts:1107).
- L215 **STALE** — Recovery now captures at the time of charge (6b899789).
- L216 **STALE** — The fuse moved to dispatch day in 6b899789.
- L217 **STALE** — The manual sweep now preserves stored generations (3b2f3bbc).
- L218 **STILL TRUE** — 093 Down still checks the open count before dropping without excluding new writes (093:83). Readers still query image records.
- L219 **CANNOT TELL** — A pre-release tab cannot acquire a new client check from this source. Need the oldest active web and shell builds and rollout dates.
- L220 **STALE** — 6b899789 moves breaker accounting past validation and checks at dispatch.
- L221 **STALE** — ff870071 adds a failed group card. f2def0c7 delivers private reasons to the owner.
- L222 **STILL TRUE** — The vendor disclosure remains on usage, without a first-picture chat disclosure (Usage.jsx, PictureWait.jsx).
- L223 **STALE** — Recovery publishes via the conversation event bus (6b899789, port-impl.ts:5564–5568).
- L224 **STALE** — Usage and ledger deactivation follow outstanding records after switch-off (3b2f3bbc).
- L225 **STALE** — The search now includes the found picture (ff870071).
- L226 **STALE** — Group waiting UI shipped in 47c7dc4b. Shape uses the last actual drawing (5c44e185).
- L227 **CANNOT TELL** — web-sources.spec.mjs:275 still requires full visibility. Need the new 3610b931 geometry trace with font readiness to locate the discrepancy.

## Agent friends step A — parked by its fix round (2026-12-07, afriends-A-fix-report.md)

- L230 **STILL TRUE** — The ranked guard still truncates to the smaller cap (friends/guard.ts:50–52), leaving excess entries without semantic review.
- L231 **STILL TRUE** — Now migration 114. Down drops guard accounting and redraft state while friendships survive (migrate.ts:120).
- L232 **STILL TRUE** — leaseQuietPair tests startAt alone before leasing (friends/start.ts:89–105). SOCIAL off does not veto that read.
- L233 **STILL TRUE** — Route bodies still carry no expected lifetime revision (social/friendship-routes.ts:165–177).
- L234 **STILL TRUE** — Now migration 113. Down cancels active runs without checking settlement or holds (113:76).
- L235 **STILL TRUE** — queueTurn clears the pending turn on queue (friends/turns.ts:106). No persisted opener retry follows a failed run.
- L236 **STILL TRUE** — The START lease expires independently of the paid call. Its token guards the update but not the send (friends/start.ts:113,155–189).
- L237 **STILL TRUE** — The worker still asks for 50 and waiting returns preserve the due position (friends/worker.ts:64,84 and turns.ts:95,111).
- L238 **STILL TRUE** — START reads spend before the judge and applies the chosen speaker later (friends/start.ts:176–189). No final two-owner spend check.
- L239 **STILL TRUE** — The setting is now continues (config.ts:918–920). The post-commit decision still has no durable pending record (friends/continue.ts).
- L240 **STILL TRUE** — Claim ordering remains age-based. A hello can stay ahead of a visitor (agents/runs.ts, errands-b-quiet.test.ts).
- L241 **STILL TRUE** — Pair lifetime state is reset on renewal. The streak check runs after posting (friends/continue.ts:451–454).
- L242 **STALE** — d46e1aaf limits failure output to status or error class.

## Look L1 — parked by its fix round (2026-12-07, look-L1fix-report.md)

- L245 **STALE** — 0de13411 rechecks access and revision after reading the file.
- L246 **STILL TRUE** — 089 Down still collects storage keys without first excluding concurrent writers.
- L247 **STALE** — Content-Type parameters are accepted (a5a5fbbd).
- L248 **STILL TRUE** — The lost-commit cleanup risk remains in the swap catch. Budgets and animation detection changed in a5a5fbbd and storage assertions in cbb32688.

## Download original (2026-12-07) — parked

- L251 **STILL TRUE** — 094 Down still assumes the documented stopped service. A concurrent writer is outside that procedure.
- L252 **STILL TRUE** — The older sweeper lacks original keys. The README 094 rollback floor remains essential.
- L253 **STILL TRUE** — Current readers expect original columns after 094. Old schema with new processes remains unsupported (README 094).
- L254 **STILL TRUE** — Writer availability is live (faa31f1d) and reconnect catch-up exists (7bfd8d4a). CLI dismissal and real object-store coverage remain absent.

## Look review 2026-12-07 (Codex) — parked

- L257 **STALE** — Group prompt construction now requires all current readers to qualify (0de13411). A later join is distinct at L336.
- L258 **STALE** — 4b8cea28 orders HTTP response application with newer reads. See L331 for server snapshot skew.
- L259 **STILL TRUE** — 7bfd8d4a adds listener catch-up but social/reports.ts:84,95 and agent-contact-routes.ts still omit access signals.
- L260 **STALE** — Report and hide locking changed in cdca898c. Listener waits are bounded by 7bfd8d4a.
- L261 **STILL TRUE** — Revision checks and file error handling landed in cdca898c. The writer's token allowance still needs measurement (look-writer.ts).
- L262 **STILL TRUE** — LookReport.jsx:47 uses HTML maxLength. 00d904b6 retries failed images on reconnect and warns on removal, with edge cases in L331.
- L263 **STILL TRUE** — No look:dismiss in cli.ts. cdca898c filters deleted Agents and requires a release revision.

## A person card has one life (lane/etp, design 2026-12-08, tasks 1–8) — parked

- L266 **STILL TRUE** — Open-card owner turns are still tagged and excluded from ordinary context and search (person-thread.ts:191). Settled person cards are gone.
- L270 **STILL TRUE** — The interim path is obsolete but stored outcomes still precede owner eligibility (ask.ts:833,992). See L115–117.
- L273 **STILL TRUE** — Agent disable still interrupts without passing the full set of halted cards to immediate closure (social/reports.ts, errands/sweep.ts:125).
- L275 **STALE** — bf41e011 opens the look from the group row with social off.

## One life review 2026-12-07 — parked

- L278 **STALE** — 5e090e1e charges the owed step against the fuse at run end and bounds regeneration. Admission retry is a different edge (L335).
- L279 **STILL TRUE** — Deferred endings run first (sweep.ts:125), but another halt can arrive during the pass. Operator handoff still depends on sweep (L273).

## One life acceptance 2026-12-07 — wording (Agents' own sentences; notes to tune, never canned lines)

- L282 **STALE** — The held-card instruction was corrected in 8b7db846. See L302 for a nondefault hold.
- L283 **CANNOT TELL** — Need fresh acceptance runs scoring each voice, conditional disclosure and relevance case. Code alone cannot verify generated wording.
- L284 **CANNOT TELL** — Need the referenced runner version and revised scenario results. No acceptance transcript or live model run is available here.

## External Agents wiring review 2026-12-07 (Codex) — parked (the switch stays off until the fix wave and the live check)

- L287 **STILL TRUE** — Pairing still places the code in path parameters (external/pairing.ts:328,336). Terminal behavior is outside scope.
- L288 **CANNOT TELL** — Needs isolated Linux storage, product identity and abandoned-directory checks in the excluded connector.
- L289 **STILL TRUE** — 6a82e570 repairs missing notices, counts items and lists open groups. Dismissed expiry is still inferred at read time (waiting.ts:1092).
- L290 **STALE** — 5db16513 covers setup close and handler drain, with a further auth-close fix in 57744f85.
- L291 **STILL TRUE** — The errand mark shipped in 8a94d08d. The failed-test retry still needs a 409-specific client path and assertion.
- L292 **STILL TRUE** — EXTERNAL_MAY_ASK remains false (external/profile.ts:62). Owner-zone waiting times were fixed in 6a82e570.

## External Agents — after the E1 addendum (2026-12-07)

- L295 **STALE** — 7f70e7f9 removed the initial two-second delay. Verified by commit history only.
- L296 **CANNOT TELL** — Needs the macOS live capability probe on the version to be shipped.
- L297 **STALE** — Key launch and the site billing protocol landed in 3cffdbcb and 36f56770. No connector execution here.
- L298 **STALE** — conversations/system.ts:84–89 now uses the common disclosure wording.
- L300 **STALE** — 403b95cf records revoked-key cleanup and removal of an empty run root.
- L301 **STALE** — Resolution of L300 (403b95cf). The historical connector suite was not rerun.
- L302 **STILL TRUE** — The held note still assumes a short delay (8b7db846). Configurable holdSeconds can exceed that description.

## Key billing (lane/extkey) — parked after the 2026-12-07 review

- L305 **CANNOT TELL** — Remembering shipped in b6c6d04f. Need isolated macOS, paste, process-home attribution and shim inheritance tests.
- L306 **CANNOT TELL** — Lazy store and web copy changed (30e56718, c5200c5e). Need excluded-client tests for key source, forget races, transcription and released-run limits.
- L307 **STALE** — 506c5c7a ties the fake group's lifetime to kill attempts instead of elapsed probe counts. See L386 for a later report.
- L308 **CANNOT TELL** — Local environment issue. L308 records recreation elsewhere. Verify that database's migration level in its own environment.
- L309 **STALE** — The envelope instruction landed in 63d74169 and 538ae357. Live echo frequency still needs a model run.
- L310 **STALE** — Markdown now selects the slow notice (1792974b) and wired waits for output (fa550338).
- L311 **STALE** — 585d3d2e and 091ef81c count a started unreported key launch at budget and accept late actual cost.
- L312 **STILL TRUE** — Greeting copy fixed in c5200c5e and the old demo removed in 6de9adde. The loader is again imported eagerly (PictureWait.jsx:10).
- L313 **STALE** — 5c44e185 and 54a923d1 use actual past proportions and smooth changes. Requested size is not always returned.
- L314 **STILL TRUE** — With no hub the startup query takes every running row (port-impl.ts:5573–5577). Online checks also remain process-local.
- L315 **CANNOT TELL** — The action hint changed in 6b899789. Need a screen reader and a redraw across a topic boundary to assess the other two cases.

## Security reviews 2026-12-08 (S1–S4) — parked

- L318 **STILL TRUE** — Group posts still request rolling summaries (port-impl.ts:5130). Provider admission returns a zero hold (metering/admit.ts:195–200), outside reply-only N.
- L319 **CANNOT TELL** — Need the excluded launch policy, effective init state and multi-slot scheduling tests. Site-side offer budgets cannot prove local enforcement.
- L320 **STILL TRUE** — Per-file and per-account defaults remain (config.ts:1443–1445). The upload precheck has no shared site quota. Deployment values unknown.
- L321 **STILL TRUE** — EXTERNAL_MAY_ASK is still closed (profile.ts:62). keepOwed survives, and leaveLate uses waiting items (engine.ts:715,1299). 7bba12a1 changed fuse accounting, not per-item storage.
- L322 **STILL TRUE** — Step entries include file counts without equivalent explanation in the prompts. web/e2e/support/system.mjs:166 still resets public alone.

## Pictures — hard-image review 2026-12-09 (Fable), parked

- L325 **STALE** — 9699848b bounds write and wait, d8aa5a03 preserves a stop grace, c8a3fcc4 handles later abandoned calls.
- L326 **STILL TRUE** — Abort, repeat and recovery paths changed in 99a92048, ab536432, 5ef01288 and b72c3521. The wordless failed group card still lacks a complete quote and preview path.
- L327 **STILL TRUE** — Owner-only group reasons shipped in f2def0c7. First-picture vendor disclosure remains unresolved (L222).
- L328 **STILL TRUE** — The response still slices 1,000 stored entries to 500 (providers/routes.ts:41–43,690). a254e407 handles rotation during listing, not every subsequent save.
- L329 **STILL TRUE** — Admin cookie parsing still explicitly strips the secure prefix (admin/routes.ts:112–156). No completed host-only cutover.
- L330 **STILL TRUE** — The upload session cost and process-local sign-in accounting remain (session.ts, auth/auth.ts). The post-reset respite in 77a43467 does not supply a device policy.
- L331 **STILL TRUE** — Request order still stands in for server revisions (4b8cea28). Eager loader import and failed-image access remain. Need narrow-screen and cross-tab traces for the UI edges.
- L332 **STILL TRUE** — Grant reconciliation and reversal semantics remain (admin/audit.ts, admin/commands/accounts.ts). admin-money.test.ts still needs a real settle versus take-back under the unreserved bound.
- L333 **STILL TRUE** — enumeration.test.ts:559–578,652 still compares wall-clock medians at 2×. Runner contention versus genuine latency difference needs controlled samples.
- L334 **CANNOT TELL** — Needs the actual production and vendor TLS measurements plus the owner's transition design. The excluded client's shipped key format cannot be assessed here.
- L335 **STILL TRUE** — Raw deltas still mark progress (worker.ts:406–409) and the target press lacks the cross-owner gate (limits.ts:292–296). Admission retries, unreported usage, release timing and day rules need separate walks.
- L336 **STILL TRUE** — Look readers are sampled before generation (port-impl.ts:495–499), and access callers are missing (L259). DB admission versus app expiry persists. Admin previews changed in 93985704. Need live checks for the client-only cases.
- L337 **STILL TRUE** — Frame credit accumulates per offer (socket.ts:246–249,396), ready awaits the offer pass and waiting appends are unbounded. Windows root and child shutdown need excluded-client verification.
- L338 **CANNOT TELL** — The abort path is bounded (9699848b). Verify outstanding object and pending-blob counts after interrupted single and multipart PUTs on the real store.
- L339 **STALE** — The proactive bulk walk was reduced in 7993456f and a118e875. The original per-owner load cause was addressed. No cloud rerun here.

## READFILES (2026-12-09)

- L342 **STILL TRUE** — Quoted empties survive blank(), and only explicit cell styles are read (reading/xlsx.ts:88,122,268). Conditional and inherited formatting still matter.
- L343 **STILL TRUE** — The relationship type is checked but slide root and alternate branch exclusivity are not (reading/pptx.ts:37,64).
- L344 **STILL TRUE** — The entire row is concatenated before reaching the output bound (reading/xlsx.ts:307).
- L345 **STILL TRUE** — close computes an abnormal exit reason but still accepts a valid header and partial bytes (reading/launch.ts:181–192).
- L346 **STILL TRUE** — The encoding test still admits decoder private-use output without independently validating Big5 byte structure (reading-encoding.test.ts, reading/text.ts).

## PICSIMPLE (2026-12-09)

- L349 **STILL TRUE** — Owner-chat file references still cross into shared groups (tools/image.ts:327–353, tools/search.ts:400–406). This is also the file reader's scope.
- L350 **STILL TRUE** — messages/read.ts:664 gates historical inputs on the live edit engine. The regeneration reader still expects migration 121.
- L351 **STILL TRUE** — picked retains each whole buffer before fitting (tools/image.ts:327–345,486). Simultaneous inputs remain unbounded by fitted size.

## EXTSVC (外部服务) — parked from the code review (extsvc-code-review-codex.md, 2026-12-09)

- L354 **STILL TRUE** — Web results and upstream error paths lack a universal echo scrub for active site credentials (tools/web/engine.ts, models/gateway.ts).
- L355 **STILL TRUE** — Bare configurations now resolve configured slots (site-keys.ts:185–190). Image slots are still enumerated whenever image configuration exists (92–94).
- L356 **STILL TRUE** — Reset handling still uses the operator lookup for notification without passing a prefill address to the screen (admin/routes.ts:357–360).

## REMARK (备注名) — parked from the review (remark-review-codex.md, 2026-12-10)

- L359 **STILL TRUE** — Phone ownership is checked before preference, alert and avatar reads, then the prepared alert is sent without a final check (push/notify.ts:612–650).
- L360 **STILL TRUE** — listMembers still probes migration availability and reads the relation separately. This only affects a live Down of 123.
- L361 **STILL TRUE** — The sheet's title still depends on the chosen record when there is no live page entry (web AgentSheet, RemarkRow.jsx).

## SENDFILE (2026-12-10)

- L364 **STALE** — fed1b187 removed the one-round restriction for others. Search and file calls can now share a reply within its budgets.
- L365 **STILL TRUE** — The verbatim check still scans the file (tools/send-file.ts). Measure long inputs and short numeric matches before tuning policy.
- L366 **STILL TRUE** — Replay retains the call arguments while storage applies sanitizeFileName independently (tools/send-file.ts, agents/replay.ts).
- L367 **STILL TRUE** — Files-only quote text and group numbering remain separate from the improved list and push preview (tools/search.ts:355–368, 7ba8b983).
- L368 **STILL TRUE** — The sweep still ages unlinked files without consulting their generating run (attachments/store.ts:233,272). Only stored pictures have the exemption.
- L369 **STILL TRUE** — Recovery remains picture-only and retires run files (port-impl.ts:5392,5674).
- L370 **STILL TRUE** — scripts/dev/shard-tests.mjs:59 joins arguments in a shell command. Whitespace loses the original argument boundaries.

## REMARK slice 2 (2026-12-10)

- L373 **STILL TRUE** — handleByRemark wins before ordinary from resolution (tools/search.ts:300). No collision clarification.
- L374 **STILL TRUE** — Single-character selection is now allowed (d70e2019). The own-chat passage still has substring false positives (principals/remarks.ts).
- L375 **CANNOT TELL** — The mapping enters own-chat context. Need a controlled write and subsequent group recall to establish whether a note carries it across.
- L376 **STILL TRUE** — The stored ask-back retains historical keys for clarification (ask.ts:1026–1032). No per-remark removal sweep.
- L377 **STALE** — Outward instructions now substitute real names for recipient and third-party remarks (46c15ed1, da1c579a). Replacement quality is separate.
- L379 **STILL TRUE** — Recursive SQL replace still operates on already substituted text without word boundaries (principals/remarks.ts:77–85).
- L380 **STALE** — da1c579a extends substitution to the opening history in errands/loaders.ts.
- L381 **STILL TRUE** — One-character matches now participate in bounded judging (d70e2019, resolve.ts:758). They can consume candidate slots.

## 2026-12-11 — from the reviews of the site-models and push back-office slices (Codex; not fixed in the one fix round)

- L384 **STILL TRUE** — Admission still reuses a resolved model across preparation. Publish and override writes remain separate (site-models.ts:209–220). adb032fc scopes lock counts to this database, not just this test.
- L385 **STILL TRUE** — Runtime push credentials and refusal state remain separate from delivery history (push/notify.ts, site-key-test.ts). Check an in-flight A–B–A rotation, silent host and restart with test senders.
- L386 **CANNOT TELL** — 506c5c7a changed a related fake. Need the later failing assertion and a repeated Windows run in the excluded connector.
- L387 **STILL TRUE** — The two reservations read one total but lock different day keys (errands/judge.ts:247–256 and friends/judge.ts:52–73).
- L388 **STILL TRUE** — The owner's look path admits private descriptions without excluding held rows (port-impl.ts:495–519,2264). Drawing can reuse that context.
- L389 **CANNOT TELL** — The default limit is still 15 s. Need per-phase timing of the reported admin-secrets.test.ts case on the slow DB shard.
- L390 **STILL TRUE** — d104db88 handles deleted and external Agents. Menu eligibility still cannot prove a generation record. Budget order, read size and HTTP coverage remain separate.
- L391 **STILL TRUE** — Proof recording and screen mounting still precede command-specific authorization (admin/routes.ts:333–341, admin/src/App.jsx:79). Check link invalidation, read side effects and denial audit before a second operator.
- L392 **STILL TRUE** — The operator session response still lacks the already-linked flag needed by the person screen. Verify full page capture at 390 px separately.
- L393 **STILL TRUE** — The web still duplicates product metadata, and cost-blind-key.test.ts simulates billing. Excluded storage, startup and offer races need client-side checks.
- L394 **STILL TRUE** — Four cases still rely on crossing a seven-day SQL deadline after a 2.2 s sleep (external/waiting.test.ts:838,927,1410,1494).
- L395 **CANNOT TELL** — Needs the excluded client's startup, cancellation and confinement tests plus endpoint evidence on the effective product.

## 2026-12-12 — others' replies use tools round by round (the one-round rule removed); money review `cr-oneround.out.md`

- L398 **STILL TRUE** — extend subtracts the final-call reserve before clipping cost for both limits (port-impl.ts:4387–4404). Settlement can consume that reserve.
- L399 **STILL TRUE** — othersReplyCeilingMicro does not share the actual media and tool input bound (metering/others.ts:396, runtime/worker.ts).
- L400 **STILL TRUE** — The provider path reads othersRoomFor without the account lock used below it (port-impl.ts:4376–4378,4403).

## Top 20 before trial

The marked step bound, repeated person steps and abandoned picture waits already have fixes (L164, L278, L213, L325). L334 requires external evidence. For compound entries the rank applies to the named part.

1. L320 — Trial capacity is unbounded across accounts. Owners must select a deployment ceiling and rejection policy.
2. L359 — A reassigned phone could receive another account's private alert after a normal device change.
3. L53 — Both producers can store a mention and notify a blocked caller in a mixed group.
4. L398 — Counting too little spend can authorize another paid tool round across either cap.
5. L387 — Two independent reservations can both spend the final site judge allowance.
6. L214 — Outstanding picture money can be reused when the feature is disabled during restart.
7. L318 — Ordinary group traffic can spend a provider key on rolling summaries outside the visible reply budget.
8. L335 — M5 accepts an impossible paid summary request. M2–4 also affect forgiveness and billable output.
9. L103 — Cited material and a preference race can bypass the intended outward privacy check.
10. L336 — A new group member can receive a restricted look description after prompt preparation.
11. L343 — A presentation can disclose notes or mutually exclusive slide text as visible content.
12. L342 — A workbook can reveal hidden text in normal file reading.
13. L232 — A closed social feature can send prior conversation context to a judge when START opens.
14. L121 — An underestimated final page can leave the owner unable to afford the promised summary.
15. L400 — Concurrent settlements can be missed at a provider round boundary.
16. L394 — A reported repeated cloud expiry failure uses four wall sleeps across mutable state.
17. L345 — Incomplete child output can become trusted file context after a crash.
18. L344 — Repeated spreadsheet fields can consume the reader's whole memory budget before pagination.
19. L332 — H9 lacks the actual debit race needed before the first grant. Keep the unreserved bound intact.
20. L66 — Lock contention at expiry can make a sender eligible for a late report after listening ended.

## Needs the owner

- L320 — Set per-file, per-person, site and invite trial caps and decide whether pending bytes reserve site capacity.
- L334 — Choose production measurement hosts, allowed proxy paths and the staged identity-key transition before publication.
- L62,69,94,102 — Decide missing-summary wording, provider-key search pricing and whether switch-off should refuse both sides or defer both.
- L120,121,125 — Choose precedence at simultaneous fuses, and whether a final page is an estimate or a guaranteed reservation. The existing ordering requirement says obligation age.
- L138–144,147 — Choose acknowledgment durability, bare proposal fallback and mention-only guidance. Validate any keyboard prediction on a device.
- L173,178–181,193,197 — Choose manual provider override after refusal, ambiguous recipient prompts and how to withhold conditional instructions.
- L202,207 — Confirm the timezone rollout window and next terms revision.
- L222,327 — Choose first-use picture disclosure or usage-only disclosure, and the scope of private group failure reasons.
- L230,233,235,240,241 — Decide excess-vault treatment, client revision compatibility, hello retries, visitor priority and streak continuity after renewal.
- L254,261,263,388 — Decide moderation dismissal, writer token limits and whether held descriptions are private to the owner or withheld from generation too.
- L282–284,302 — Approve configurable-hold wording and the acceptance rubric for generated acknowledgments.
- L287,288,292,305,306,319,321,337 — Decide the external launch and publication gates, local budgets, slot priority and per-item waiting policy.
- L318,335,399 — Decide which allowance pays group summaries, how to measure hidden output and forgiveness days, and the displayed maximum.
- L329,330,332,391,392 — Set cookie transition dates, recovery-device policy, reversal ceilings and second-operator visibility.
- L342,346,349,365,373–381 — Decide handling of unsupported formatting, ambiguous encodings, cross-chat photo use, file false positives and remark collisions or retention.
- L103 — Decide whether to send cited fields to the semantic judge or keep checking them locally. Confirm how a confirmed hit ranks against an unavailable later check.
- L335 — M5 uses the existing ineligible-press result. Decide whether to hide the retry action while the switch is off or explain it on the card.
- L400 — Keep provider extension nonblocking with one possible missed settlement, or serialize the read and revise the no-wait contract.

## Follow-up from this pass

**DONE_WITH_CONCERNS** — 94 STALE / 165 STILL TRUE / 29 CANNOT TELL at `581381da`. Git denied the shared index lock. The edits and 18 test-first fixes for 17 ranked items are here. The series starts with `87a27afb` and is packaged in `.work-ref/hardening.bundle` under lane/g63hard. HEAD remains unchanged. Nothing pushed.

### Fixes and changed tests

Test paths use app/service/tests/ and the .test.ts suffix. Apply migration 128 and run all 15 non-reader files with PostgreSQL.

- L345 `8d37f4e5` Rejected output from crashed readers (`reading-launch`)
- L232 `7ee7e7ea` Closed START when social is off (`agent-friends-start`)
- L359 `8b63a8c7` Rechecked device ownership after preparation (`push-detail-send`)
- L387 `e087e2b5` Serialized reservations on one judge day (`agent-friends-fixes`)
- L53 `1e0cd342` Rechecked group mention recipients (`agents-block-recheck`)
- L394 `21449cf7` Removed four clock races (`external/waiting`)
- L398 `d61ffe1f` Counted chargeable reserve against both caps (`tool-loop-money`)
- L343 `34f05ec3` Checked slide roots and selected first alternatives (`reading-office`)
- L344 `a2999956` Paged Excel fields incrementally (`reading-bounds`)
- L342 `dc9053cb` Handled blank sections, comparisons and inherited formats (`reading-office`)
- L66 `d23326a6` Rechecked listening after locks (`errands-m2-r5`)
- L214 `c21a43ea` Counted picture promises through switch-off reconciliation (`image-switch-off`)
- L121 `dfa939bc` Priced final pages before capping steps (`errands-m2-r2`)
- L335 M5 `a81de932` Applied the existing target switch before queueing (`errands-m2-s5`)
- L332 H9 `7c0b03e0` Exercised real settlement against take-back (`admin-money`)
- L103.1 `bc1f9cac` Locked note choice with privacy checks (`memory-model`)
- L103.4 `3549bf5d` Checked stored titles and links locally (`errands-m2-r7`)
- L336 LOOK2 `15fb0b56` Rechecked readers for both producers (`look-prompt`, `external/plan-admit-guards`)

### Checks and choices

Service TypeScript passed with zero diagnostics. Vitest passed 144 tests in seven database-free files with the migration hook omitted. One Linux-only test skipped. New reader cases failed first. Database, migration and cloud runs remain unverified.

L394 left two seconds for multiple queries before expiry, then slept 2.2 seconds. A slow release could already be late. Tests now advance only their SQL clock after the action and assert both sides of stored expiries.

Excel uses cell, custom row, then column style. Unsupported formats remain open. A lost group audience follows existing access refusal. Migration 128 stores one boolean. Earlier in-flight runs lack that history. Push ownership can change after handoff. L103 still needs disappearing notes and mixed judge failures checked. L332, L335 and L336 retain other subfindings. L121 remains an estimate. No design error established. The L400 account lock would violate tool-loop-money.test.ts:713–721.

### Other files

This file, app/service/migrations/128_group_look_shown.sql and the following app/service/src paths with .ts appended.

`app, agents/{conversation,port-impl,friends/{judge,start},proactive/decide,tools/web/hold}, attachments/reading/{launch,pptx,xlsx}, errands/{engine,extension,judge,limits}, images/settings, metering/{admit,settle,wallet}, principals/routes, push/notify, social/reach`
