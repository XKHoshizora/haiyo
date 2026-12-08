# External Agents: the wiring (2026-12-08, revision 2 after the attack round)

Binding parent: `2026-12-01-external-agents-design.md` (revision 4, "the design"). **State** on `lane/extagents` (tip `e70490e7`,
caught up with the review branch): S1–S4, S6–S8, the hub/socket/sweep (S2), the run-token fence and MCP handler (M1's run-token
part), the renderer and session digest (S5) and the web W1–W2 are built and tested. **Not built:** the hub's `render` / `runToken`
adapters (marked "Not landed", `hub.ts:65-68`), S5's earlier page for `read_more` (`ReadMore`, type only), S7's `askFromRun`, every
pairing / creation / test / disconnect route the web card calls, pairing in the stub client, a real connector. **Not switched on:** no
code sets `config.external` or calls `setExternalWire`; `app.ts` registers only the 留言 routes.
**Scope of this pass: the LOCAL family, one product: Claude Code on a subscription.** Hosted (M2–M5, W3, E7–E9) and the other five
local products are hidden in the web (W1) until their own passes.

## 1. Decisions

| Item | Decision | Why |
|---|---|---|
| **EI-1** envelope, albums | The planner is the one author: where turns are made (`agents/runtime/context.ts` `ContextPlan`, fed by `agents/context.ts`) every entry is stamped `{seq, fileKeys[] in shown order, lead, notShown}`; `view.ts` renders history **and `asked`** from the stamps, never from position or the loaded entry. An album is ONE turn, its files as refs in order; a file the plan did not show is the plan's "not shown" note. `ReadMore` (the earlier page) is built here on the same `renderTurns`. | Parity by reuse (ruling A); a second derivation is how albums broke it. |
| **EI-2** session epoch | **Deferred until a product resumes vendor sessions** (none does in v1, see §3). When one does: the epoch digest also takes notes revision, memory switches, persona revision and profile; `run.offer` carries `session {epoch, resume}`; a non-null `history` always starts a NEW vendor session. | Safe to defer: with no persisted vendor session there is nothing stale to resume. |
| **EI-3** `owner_words` | A field of the plan (`projection`), stored with the run's ledger; the renderer, **`read_more` and `read_attachment`** all obey it. | The owner's own choice (§4.5) must hold for the run's tools too, not only the envelope. |
| **EI-4** | The fallback settlement's second failure logs `{code, runId}` only. | Hard logging rule. |
| **EI-5** | Already fenced (`hub.ts:277-297`); add the missing test only. | — |
| **EI-6** | Errand delivery by saved names goes through the one formatter (`wire.test.ts:372` passes). | Ruling I. |
| **EI-7** | The public card carries 「外接 · {产品}」: `principals/search.ts` + `principals/store.ts`, `externalCardColumn("a")` spliced at query time (`wire.test.ts:573` passes). | Ruling I. |
| **EI-8** | The web's `retryRun` sends `agentId`. | 重试 on an external social run 404s today. |
| **EI-9** | The 留言 receipt is pushed on answer (the external post's caller, `port-impl.ts`) and on expiry (`waiting.ts sweepWaiting`). | The caller sees 已回复 / 已过期 without reloading. |
| **EI-10** | `agent_runs.processor` (migration **106**), written at acceptance; `messages/read.ts`'s `via` reads the run's. | A run says who processed IT. |
| **EI-11** milestone-2 errands | An external Agent is a party by the same loaders; its step is planned with `planRun(profile)` and offered by the hub. `agent_lost` never requeues (turn stays owed, owner sees 重试); the owner's interjection reaches the hub as `run.cancel {interjection}` (`runs.ts` interjection → `hub.cancel`; `sweep.ts CancelRun` gains the reason) and the step is re-planned; a late report keeps the errand's identity; `askFromRun` (the MCP `ask_agent`) is built here. **In v1 Claude Code is `owner_only` (below), which takes no incoming errands** — the asker's card says so as for any Agent that cannot be asked; it can still be its owner's initiator. *(2026-12-07: it is `full` now — row "Form". On a subscription another owner's errand still finds it unavailable: no standing, `errands/ask.ts`, unchanged. Its owner's own Agents' errands now reach it: each turn the owner's act, `owner_errand`, its answer planned by the social arm and `agent_lost` left owed for 重试, as built here. It still starts none, `EXTERNAL_MAY_ASK` (§8): of §8's "no external Agent is a party to any errand in v1" the initiator half still holds, and #18's remaining kinds, an opening and a report, are an initiator's — still unreachable.)* `tests/external/authority-runs.test.ts` (pinned to milestone 1 at the catch-up) is re-pointed. | Parity; nothing new for people to learn. |
| **EI-12** pictures, look | `generate_image` is not offered (design: the site's tools are not in v1). The look works as for any Agent (the site's small vision call under the owner's allowance, ruling F; the description is system text). `profile.ts` keeps `vision: false` for Claude Code: pictures reach it by name, in order. 帮我起草 stays hidden as W1 built it — X0 checks it against ruling F (if it is the persona aid F restored, it is shown). | Images for Claude Code need their own experiment (stream-json images were never run). |
| **F1** | At 45 s idle the socket is `terminate()`d and the hub detaches in the same tick. | The design's number. |
| **F2** | After `stampDeadlines` the offer's fence `update` also requires `deadline_at > clock_timestamp()` (a never-stamped overdue row is stamped in the past and must not be offered); `hub.start()` is awaited before listen. | The existing `offerQueued` predicate lets a NULL deadline through. |
| **Form** | Claude Code, subscription: **`owner_only`** (E1 showed tools unreachable and instruction files unloaded on launch; restart beside a privileged personal session and "widening the personal configuration changes nothing" were not run). Key mode: not offered in v1. Forms come from a site-side constant `FORMS` beside `profile.ts` keyed (product, billing), never from what a connector reports. An **E1 addendum** (restart beside a personal session; a widened personal config; the stdio shim of §3) earns `full` later — it does not gate this pass. **Changed 2026-12-07: `full`.** The addendum ran and passed (`.superpowers/sdd/2026-11-22-polish/ext-exp-E1b-claude.md`): the connector's own launch, shim included, nine fresh launches (each a restart: ruling W1) beside the owner's privileged personal session with a widened configuration planted above every run — only the site's tools and server, no memory path, skill, plugin or hook of the owner's. macOS was not run; the per-launch `init` assertion guards it. And the owner decided that before external Agents open any member may @ it and others may reach it directly. On a subscription that is still §2.3: others' calls are 留言 the owner releases (让它处理 / 全部让它处理, `owner_release`), the sender told 「{Agent} 暂时不能自动回复，已告诉 {主人}。」; automatic answers to others need a key, which stays not offered. Agents made before move with it (migration **110**). | Design §4.5's table, applied honestly. |
| **Ruling W1 (departs from design §4.5's isolated config dir)** | Claude Code runs with the owner's config dir (an isolated one is not logged in — E1) **and `--no-session-persistence` on every launch**: nothing of a Haiyo run is written to `~/.claude/projects`, nothing appears in the owner's `--resume` list, there is no resume. The connector declares `capabilities.sessions = false`; the hub always renders full `history`. | E1 Q4c: a persisted session resumed without the flags regains every tool with another person's words in it — outside anything the connector can check. Costs tokens on the owner's plan; revisit with `CLAUDE_CODE_OAUTH_TOKEN` + isolated dir after its own experiment. |
| **Switch** | Variable `EXTERNAL {"enabled": false}`. The seam, wire, hub and sweep are **on whenever `enabled` or any `external_agents` row exists** (one boot query, guarded by the table's existence); `enabled: false` only refuses new pairings, new external Agents and sockets (runs then end by their stored outcomes, the mark and company line stay). Byte-for-byte today's statements only for a database with no external rows and the variable unset. After the live check the default becomes on. | An off-switch that drops disclosure or strands queued runs is worse than none. |
| **Test turn** | A new ask kind `owner_test` (migration **107**): queued by `POST /api/external/agents/:id/test`, offered like an owner's run, its answer never posted (status only). | Design §2.3; `hub.offer` refuses a run with no asks and migration 100 has no such kind. |
| **断开 / re-pair / delete / second machine** | `hub.revoke(connectionId)` (close 4401, `run.cancel {revoked}` for its running runs). 断开 on an Agent detaches that Agent and cancels its runs; the connection is revoked when it serves no other Agent. Pairing an Agent again (same or another machine) replaces its connection: the old one is revoked, the old connector exits saying it was replaced. Deleting an Agent = 断开 first. `ready` lists only live, unpaused Agents. | Today the generation rises but the socket stays attached and the vendor keeps running. |

**Owner question: none.** Needed from the owner later: a yes before `haiyo-connect` is run on his machine for the live check, and a
yes before the npm name is published (C5, before the public trial — not this pass).

## 2. The wiring (service)

- **`agents/external/wire.ts` (new): `buildExternal(deps) → {seam, hub, stop} | null`.** Seam = `createWaitingSeam(standingSql, …)`;
  construct the hub; then `setExternalWire({online: (id) => hub.online(id), …})`. `stop()` awaits the sweep and offers in flight,
  closes sockets (1001) and calls `setExternalWire(null)`; registered `onClose` so it runs before the db's.
- **Hub adapters (in `hub.ts`):** `render(t, plan, {standing, asks, offerId, attempt}) → Rendered` (`project` with the run tools'
  passage → `renderEnvelope`); `{ok:false}` ends the run with its code (never sent as an envelope); the run token is issued after
  rendering with the served refs and inline spend (`issueRunToken`); `recordSession` is NOT called (no sessions in v1).
- **`app.ts`:** at build — `buildExternal`, `registerExternalRoutes(app, {seam})`, `registerPairingRoutes(app, {hub})`,
  `registerRunMcp(app, {readMore, ask: askFromRun, profile})` with 60 calls a minute per token (design §5.1),
  `registerConnectorSocket`. `@fastify/websocket`'s `maxPayload` becomes 1 MiB and `/api/ws` enforces its own 4 KiB in its handler
  (1009 as today); the upgrade hook admits `CONNECTOR_WS_PATH`. In `onReady`, after `recoverRuns` and the ledger: `await hub.start()`.
- **Pairing (`agents/external/pairing.ts`, new).** Owner side, signed in: `POST /api/external/pairings {agentId?}` → code (8 chars,
  10 min, single use, stored with the owner AND the session); `GET …/:code`; `POST …/:code/confirm {check, contextChoice?}` — binds only
  if `check` equals the stored claim's, in one statement, same session; `POST /api/external/agents` (through `createAgent`: tier limit
  and handle check; connection owned by the caller and not revoked; `web_search`, `proactive`, `whisper_elsewhere` false; form from
  `FORMS`); `POST|GET …/agents/:id/test[/:runId]`; `POST /api/agents/:id/external/disconnect`. Connector side, no session, per-IP
  rate limit: `POST /api/connector/pair {code, publicKey, machine, os, products}` → `{check}` — **the first claim is final; a second
  claim voids the code for both sides**; `POST /api/connector/pair/:code/status {nonce, sig}` → `{state, connectionId?, generation?}`,
  answered only to the claimed key. `check` = the first four bytes of `HMAC-SHA256(key = code, raw public key)` read as a big-endian number, its last six decimal
  digits, zero-padded (`contracts.ts pairingCheck`, fixed vectors in `tests/external/contracts.test.ts`; revised at X0 — "first 6
  decimal digits" of a MAC was not a definition). Migration 107 adds
  `session_id`, `claimed_os`, `claimed_products`, `agent_id`, `connection_id` to `external_pairings`, and `owner_test`.
- **The sweep** (unchanged, boot + every 30 s): offers past 60 s, leases past 45 s (`agent_lost`), runs past their stored deadline
  with their stored outcome, then re-offers to each live socket.
- **Migrations:** 106 (H1), 107 (P1), 108 (a connection's failed self-check). The review branch's 094 and 097 lie under 100 and are
  applied on acceptance; `DOWN_REMOVES["100_…"]` names 097 as its neighbour. 098–099 are no longer reserved: Agent friends take
  109–110 when that lane merges.

## 3. The connector: `haiyo-connect` for Claude Code

- **Where:** `app/connector/` (TypeScript, no native dependency): `protocol/` (pairing, key, socket, fences, local cancel), `cli/claude.ts`,
  `products/claude.ts`, `mcp-shim.ts`, `bin`. `app/connector-stub` stays the test double and gains pairing (P1).
- **The launch, the same block on EVERY run (there is no resume):** env `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, scrubbed otherwise;
  `claude -p --model <explicit> --tools "" --permission-mode dontAsk --permission-prompts none --restricted --strict-mcp-config
  --mcp-config <file naming only the local stdio shim> --allowedTools <each site tool by name> --setting-sources ""
  --disable-slash-commands --no-session-persistence --system-prompt-file <file> --output-format stream-json`; the message on **stdin**
  (never argv); **never `--safe-mode`** (it drops the MCP server and hangs — E1 q5a). cwd: a fresh directory per run under a short root
  the connector makes, outside any git work tree, its path naming no person. Kill = the whole process tree (`taskkill /T` on Windows)
  on timeout, `run.cancel`, `run.stale`, or a lost lease. Output capped at the design's 8 000 characters.
- **The `init` assertion, every launch:** read `system/init`; unless `tools` are exactly the site's tools, `mcp_servers` exactly the
  shim and no `memory_paths` → kill, report `self_check_failed`, the Agent shows 不能回复 with the reason; nothing is sent to the model.
- **The MCP shim:** a local stdio server that forwards to `/api/mcp/run` with the run token held in memory (E1's tested shape; the
  token is never in a file).
- **For the owner — three steps on the computer side, the card's own steps unchanged** (product, billing question §8.2, logs,
  notices §8.3 stay): (1) 「连接 Agent」→ Claude Code → a code; (2) run the one line the page shows, name the machine; (3) the same
  6 digits on both screens → 确认; the card runs the test turn and says 可回复. The line for the live check runs the built `bin` from
  the checkout; `npx haiyo-connect@<pinned>` replaces it at C5. No `service install` in v1: the Agent is online while that window runs.
- **Never:** start the vendor before `run.accepted`; accept a permission prompt; read the login; write under the owner's home beyond
  its key (keychain, else a 0600 file); reuse or persist a vendor session; update or let update anything of the vendor's.

## 4. Tasks (test-first)

| # | Task (owner) | Files | Check |
|---|---|---|---|
| **X0** contracts first *(controller)* | the pairing wire + `check` function; `run.offer` fields (`envelope`, `mcp`, no `session`); hub adapter signatures and `hub.revoke/cancel`; migration numbers; `FORMS`; 帮我起草 vs ruling F | `agents/external/contracts.ts` (types + the check function), `profile.ts` | compiles; one unit test of `check` with fixed vectors used by P1 and C1 |
| **X1** *(controller)* — **done** `e38b00d3`, `abd915c2` | EI-1, EI-3 (the tools) | `agents/runtime/context.ts` (`PlanStamp`, `build().stamps`), `agents/context.ts` (`BuiltContext.stamps`), `view.ts` (reads the stamps; `ProjectedEntry.files`, `Projection.texts`), `tokens.ts` (`RunLedger.projection`), `mcp/server.ts` | parity fixtures incl. an album (unit + real database), a not-shown file, `asked` on an album shown and not shown; under `owner_words` `read_attachment` serves only a file of the owner's own message and `read_more` pages in nothing outside the own conversation |
| **X1b** *(controller)* — **done** | `ReadMore` (the earlier page) | `agents/external/earlier.ts` (`earlierPage`: the planner's own loader — `loadContext` with `upTo` = `before − 1`, the run's place and mark, no summary, no system text — written as the envelope's history is), `port-impl.ts` (`DbAgentPort.readMore(profile?)`: one method, what X2 hands `registerRunMcp`), `view.ts` (`byName` exported), `mcp/server.ts` (an empty page is `NOTHING_EARLIER`) | `tests/external/read-more.test.ts`: a page begins exactly as the envelope of that window does and keeps the Agent's own replies at its end; a group's labels are the envelope's, nothing at or before the line or from `before` on; a long history pages whole places, `next` where the page began, everything once. **Every file by its name, never content or a ref** (the token serves only what the envelope offered); the page's room is the group's (`AGENT_GROUP_CONTEXT_TOKENS`) in every place. Under `owner_words` outside the owner's own conversation: still nothing (`server.ts`'s guard, unchanged) |
| **H1** *(after X0)* | hub adapters, `revoke`, `cancel {interjection}`, F1, F2, EI-4, EI-5 test, EI-10 + migration 106, `ready` filter | `hub.ts`, `socket.ts`, `sweep.ts`, `messages/read.ts`, migration 106 | both `it.fails` of `external-e11.test.ts` pass; a `Rendered` failure ends the run; a revoked connection's socket closes and its run is cancelled |
| **X2** *(controller, after X1 + H1)* — **done** | `wire.ts`, `app.ts`, `EXTERNAL`, the boot rule, `/api/models.external`, `maxPayload`, MCP rate limit, shutdown | `wire.ts`, `app.ts`, `config.ts`, `sync/ws.ts`, models route | no external rows + unset: the suite unchanged on a database with 100–107; a 5 KB frame passes on the connector socket and is refused on `/api/ws`; stub: offer with envelope and token, answer posted once; restart mid-run → stored outcome; rows + `enabled:false`: marks stay, queued runs end |
| **P1** ∥ *(after X0)* | pairing, creation, test turn, disconnect; migration 107; pairing in the stub | `pairing.ts`, migration 107, `app/connector-stub` | wrong session, expired, reused, second claim, changed claim, wrong `check`: all refused alike; `status` only to the claimed key; test turn answered and not posted |
| **D1** ∥ *(port-impl part after X1)* | EI-6, EI-7, EI-9 | `errands/deliver.ts`, `principals/search.ts`, `principals/store.ts`, `port-impl.ts` (external post's caller), `waiting.ts` | the two `it.fails` of `wire.test.ts` pass; receipt pushes |
| **E1** ∥ *(after H1)* | EI-11, `askFromRun` | `errands/engine.ts`, `errands/ask.ts`, `runs.ts` (interjection → hub), `tests/external/authority-runs.test.ts` | external X answers a step; `agent_lost` leaves it owed + 重试; interjection cancels and re-plans; `owner_only` refuses incoming with the card's line |
| **W1** ∥ | EI-8; the entry gated by `external`; only Claude Code listed; 定时处理 hidden; the one-line command; `confirm` sends `check` | `data/actions.js`, `ConnectAgent.jsx`, `Agents.jsx` | unit + `connect.spec.mjs` against the real routes with the stub |
| **C1** ∥ *(after X0)* | `app/connector/**` | — | a fake `claude` asserts the exact argv, env, stdin and cwd of §3 on every launch; the `init` assertion kills on an extra tool, an extra server, a memory path; tree kill on cancel; the E11 scenarios against it (`external-e11.test.ts` takes the client as a parameter — that edit is C1's) |
| **L** *(controller)* | merge, whole-branch review, one fix round, deploy with `EXTERNAL` on | — | below |

**Live acceptance (test.haiyo.org; the owner's Windows machine, with his yes):** pair by the three steps; the own conversation
answers; a group where another test account @s it → a 留言 the owner reads (仅主人: no 让它处理; since 2026-12-07, `full`: the owner's
让它处理 has it answered in the group), and the asker is told as the
design says; an album sent by the owner arrives as one turn, files named in order; close the lid mid-run → 不在线, the run ends
`agent_lost` with 重试, nothing posted twice; close the connector window → the owner's next message says 「你的电脑现在不在线…」;
断开 → socket closed, the vendor process gone, 未连接; throughout: a canary file in the owner's home and his CLAUDE.md never read,
no new file under `~/.claude/projects` (E1's probes through the real path). Then E11 on macOS through Haiyo-macOS.

## 5. Review focus — what would hurt a person

1. **Another person's words in front of tools on the owner's computer:** one flag or the env var missing on a launch; a persisted
   session the owner later resumes. Gates: the fixed launch block, the `init` assertion on the real binary, no persistence.
2. **Answering twice or as the wrong run:** reconnect, lost `accepted`, two sockets of one key, 断开 mid-run.
3. **Being given more than an in-site Agent would be:** albums, not-shown files, `owner_words` through the tools.
4. **Silence:** asleep, window closed, restart mid-run, the switch turned off — every run ends in its stored outcome with a line
   people can read, never a spinner.
5. **Pairing to the wrong machine or account:** a seen code claimed by someone else, a claim changed between look and 确认, a confirm
   from another session.

## 6. Attack round (2026-12-08)

Codex was out of quota; the attack was run by an independent Opus reviewer through CanalAPI
(`.superpowers/sdd/2026-11-22-polish/extagents-wiring-attack-opus.md`, 40 findings). Spot-checked in the code by the controller's
fork: 1 (`hub.ts:146`, `:175`), 2 (`wire.test.ts:573`), 3 (`askFromRun` in comments only), 13 (`sync/ws.ts` `maxPayload` 4096),
22 (`external_pairings` columns), 23 (migration 100's kinds), 32 (`profile.ts` `vision: false`) — all as reported.
**Accepted into this revision:** 1–10, 12–40 (F2 corrected; EI-7's files; the not-built list; the form stated as `owner_only`; ruling
W1 with `--no-session-persistence`; `owner_words` binding the tools; the frame cap; adapter shapes and order; the off-switch
redefined; the wire reset on stop; the whole pairing protocol; `owner_test`; `hub.revoke`; the exact launch block, `init` assertion,
stdio shim; album acceptance reworded; the contracts-first row and the file overlaps; packaging moved out of this pass).
**Accepted by deferring:** 6 and the rest of EI-2 (no product resumes in v1). **Not accepted as written:** 11 — whether 帮我起草
is ruling F's persona aid was not verified by either side; X0 settles it. **After X0 / X1 (2026-12-08):** 帮我起草 is `agents/persona.ts draftPersona`, a call of the Agent's own model — not ruling F's
persona aid (`memory/persona-aid.ts`); it stays hidden for an external Agent (finding 11 settled). `ReadMore` was built in X1b (`DbAgentPort.readMore`): the window is read by the planner's own loader; a page shows every
file by its name and offers no new ref. Planning never narrows a plan to `owner_words` yet
(`PlanView.ownerWordsOnly` is set by nobody): no v1 Agent can be `unconfined` (`FORMS`), so no Agent has a `context_choice`; the
renderer still refuses an un-narrowed plan under it, and the tools obey the ledger. The variable is `EXTERNAL`, the config field
`externalSwitch` (`config.external` is the seam's name already).
**Still unverified (for L):** whether two processes ever
overlap on acceptance during a deploy (`online` is per process); Claude Code beyond E1's report (the shim over HTTP, restart beside
a personal session) — the E1 addendum.


## 7. As built at X2 (2026-12-07)

- **The decision is taken once, at build** (`wire.ts externalWanted`): wired while `EXTERNAL.enabled`, or while something external is
  LIVE — an external Agent not deleted, or a connection not revoked. Deleted Agents and revoked connections do not count (nothing of
  theirs can run): a site whose last external Agent was deleted, with the switch off, is the site without the feature. Not wired: no
  seam, no wire, no hub, and none of the pairing, socket and run-tool routes — the app's own 404. (The owner's three 留言 routes are
  served either way, as before the wiring: an in-site Agent has none.)
- **A queued run is offered at once** (`ExternalHub.wake`, called where the in-site worker is woken and after a test turn is queued).
  §2 named only `ready` and the 30 s sweep: an owner's message to a connected Agent would have waited up to 30 s.
- **Off with something live:** wired; a connector socket is closed 1013 before `hello` (the client keeps its key and retries), new codes,
  claims, 确认 and Agents are refused by pairing.ts — so the Agents read 不在线 and their queued runs end by their stored outcomes.
- **The test turn** is planned with one informing turn (`TEST_TURN`, asked as an errand's instruction is), ends `done` without a post
  (`postExternal`), takes no fold (`pairsOf`), and its 重试 answers 409 `nothing_to_retry` (its row stands for no message).
- **The frame limit:** the plugin's `maxPayload` is the connector's 1 MiB only on a wired app; `/api/ws` then enforces its own 4 KiB in
  its handler (1009). An app that is not wired is byte for byte as before.
- **Shutdown:** `external.stop()` — the hub's timer, sockets closed 1001, the passes under way awaited — registered after the port is
  made, so it runs before the database's close.

## 8. After the wiring review (2026-12-07, the controller's half of the one fix wave)

Codex's review of `8507d704..3baad2c5` (`extagents-wiring-review-codex.md`). What changed in the decisions above:

- **Switch (#1).** Wired while `EXTERNAL.enabled` or any external Agent exists — **deleted ones too** — or a connection is not revoked.
  What a deleted Agent said keeps its company line and receipts (they are read through the wire). This is the page's "any external row";
  §7's "only live rows" is withdrawn.
- **`asked` (#15).** Written from the plan's stamps alone. An asked entry the plan left out (no room even for an album's lead and
  caption) refuses the envelope `asked_unseen`; it is never rebuilt from its row. Open: such a run's 重试 meets the same plan — to
  revisit with an explicit "left out" stamp if it is ever seen.
- **`read_more` and errands (#16).** An errand's run gets no earlier page: its token's `historyAfter` is the last message it covers.
- **留言 in the owner's envelope (#19, design §2.6).** `renderRun` appends `waitingPassage` to the system part of an owner's own run
  (not an errand's, not the connection check): whole groups, newest first, into the tokens the plan's history left of its budget.
- **停止 (#24).** `stopExternalRun`: the run ends `stopped` under the end's locks, the product is told `run.cancel {stopped}` (a new
  `CancelReason`), and `postExternal` is fenced on `stop_asked`.
- **EI-11 / #17 — NOT IN THIS PASS: an external Agent starts no errand.** E1 built the errand rows, `agent_lost` → 重试 and the
  interjection's cancel, but X's own STEP (and extension) cannot be planned from a profile: `stepPlan`, `stepSnapshot`, `stepChecks`
  and the route are a site model's (the toolbox's `consult_owner`, the snapshot's basis, the post's guard). Its external counterpart is
  a design of its own. Until it exists `EXTERNAL_MAY_ASK = false` (profile.ts): `may_ask` is stored false at admission, `ask_agent` is
  neither listed nor named. `app.ts` hands the endpoint the errands' own ask (`askOfExternalRun`) so nothing else is missing when the
  gate lifts. With `owner_only` taking no incoming errand, no external Agent is a party to any errand in v1 — so #18's remaining
  kinds (a lost opening or report still queued again once) are unreachable and are settled with the step design: a lost external
  attempt of any kind stays owed for its owner's 重试.
