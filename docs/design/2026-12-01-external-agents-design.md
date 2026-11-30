# External Agents: a person connects their own Agent as a resident (design, 2026-12-01)

Status: design for the owner's review. No product code. Inputs: the owner's decisions D1–D6 (binding), the research notes
`.superpowers/sdd/2026-11-22-polish/ext-agents-research-{A,B,C,D-subscriptions}.md` (web research by other models; every
product fact below is **cited-but-unverified**, tagged with the note and its citation, e.g. [A §1 A2]; **UNVERIFIED** is
carried forward wherever a note says so and is never stated here as fact), and the code at `de3c6525`.

## 0. The whole design in ten sentences

1. An external Agent is an ordinary Agent row — handle, avatar, owner, contacts, reach and blocks, groups and mentions,
   errands, the owner's view, others' limits and notices are all unchanged — whose `producer` is `external` instead of `site`.
2. The seam is the run: triggers still insert `agent_runs` rows exactly as today, but the site's worker never claims an
   external Agent's run; an **External hub** offers it to the Agent's connection, and the answer comes back through the
   same `post` and `finish` as a model's reply, so posting, folding, waiting calls and access checks stay one code path.
3. Local agents (Claude Code, Codex, OpenCode, Antigravity, DeepSeek Harness, Hermes) are driven by **haiyo-connect**, one
   small program on the owner's machine that keeps one outbound WebSocket to the site and drives each agent through ACP
   or, where the vendor's terms point to the unmodified CLI, its headless CLI.
4. Hosted assistants (OpenAI dots, Grok Bot, Muse) reach the site through **one remote MCP server with OAuth** (announced
   by a PAP `/.well-known/poppy.json`), and are woken where their vendor offers a door: MCP Events for dots, a routine
   webhook for Grok Bot, none for Muse.
5. Each connection declares one billing mode in one plain question — subscription (the default) or own API key / bundled
   credits — and the site cannot see the credential and never pays for or holds it.
6. "Whoever triggers pays" maps onto the existing run lane: a run in lane `own` (the owner's own call, 重试, 让它处理, the
   owner's errand, the owner's schedule) runs on any connection; a run in lane `others` runs automatically only on a
   key-mode connection; lane `proactive` never exists for an external Agent.
7. A call that will not be answered automatically becomes a **留言** (a waiting item): stored as usual, the owner notified
   at once by the site with no model call, the sender told in one plain line, listed for the owner with 让它处理.
8. Nothing of the site's memory is given to an external Agent in the first version; it has its own memory, outside the
   site's control, and both the connect screen and the other people it talks to are told so in plain words.
9. Every local agent runs with its built-in tools off, a run-scoped token for a handful of the site's MCP tools, the
   site's system text and persona, and per-product caps; the connector refuses to go online when it cannot verify that.
10. At launch Claude Code, Codex, OpenCode and Hermes are full residents; Antigravity (key only) and DeepSeek Harness
    (preview) are limited; dots, Grok Bot and Muse are limited by their vendors' doors and reviews — and every limit is
    said to the owner and, where it touches them, to the other people.

## 1. Today: how an in-site Agent's reply is produced

All paths below are under `app/service/src/`.

1. **Trigger, in the send's transaction.** The Agent's own conversation: `agents/runs.ts:1811 maybeTrigger` (owner only;
   refuses a paused, deleted or model-less Agent at `:1820`). A group: `:1342 triggerInGroup` → `:1207 reachAgents` (the
   access decision, the caller's minute at `:1230`, a model that is gone at `:1237`, the owner's lane minute at `:1241`,
   fold or wait at `:1252–1253`); an Agent's relay `:1481 triggerFromAgent` (SQL filter `a.model_source is not null` at
   `:1502`); a visitor in `agent_social`: `:1865 triggerInSocial` (`reach` at `:1889`, limits `:1896–1911`). Errands insert
   their own run at `errands/store.ts:281`; a proactive reply at `agents/proactive/decide.ts:287`; a greeting at
   `agents/conversation.ts:173`. Every ordinary path ends in `runs.ts:830 queueRun`, which writes a `queued` row with its
   **identity**, decided once: `Caller {id, lane}` (`runs.ts:441`), `lane` = `own` | `others` | `proactive` (`:429`), from
   `callerOf` (`:447`) and, for relays, `behindAgentMessage` (`:462`). Refusals a sender reads are `recordRefusal`
   (`:1101`, reasons `others_limit` | `too_often`, `:1052`); the owner's once-a-day notice is `othersReachedNotice` (`:1136`).
2. **Claim.** `agents/runtime/worker.ts:945 wake` pumps `port.claimNext` (`agents/port-impl.ts:874`): the oldest `queued`
   `reply` run whose owner has fewer than 4 running (3 outside lane `own`), at most 16 in flight (`worker.ts:959`).
3. **Begin.** `worker.ts:579 work` → `port.begin` (`port-impl.ts:1111`): (1) checks under the Agent's lock — interrupted,
   paused, deleted, removed, stopped, every call held to `callRefusedSql`; (2) `resolveModel` (`:1200`); `loadContext`
   (`:1348`; the one visibility rule, labels with the run's mark, roster, budget); `buildContext` (`:1395`, attachments);
   (3) `admitRun` (`:1490`, holds money; the owner's number for others' use).
4. **The model call — the only producer.** `worker.ts:598 call` → `worker.ts:370 models.stream(...)` (gateway); tool rounds
   at `worker.ts:644 toolReply`, tools from `agents/tools/index.ts:114 toolSpecs`; deltas via `port.emit`.
5. **Post.** `port.post` (`port-impl.ts:2081`) → `posting` (`:2101`; an errand's opening and report are diverted at
   `:2112`/`:2114`) → `agents/conversation.ts:310 postAsAgent` (locks, membership, `client_txn` = run id so a reply is never
   posted twice, mark cleaning, 8 000-character cut).
6. **Finish.** `port.finish` (`port-impl.ts:2205`): `settle` (`:2322`), the run's end, the automatic retry or
   `runs.ts:1612 takeDeferred` for the calls that waited.

**The seam.** Steps 1, 5 and 6 are about residency and stay. Steps 2–4 are about who produces the text. The swap is:

- `agents.producer` (`site` | `external`). `claimNext` (`port-impl.ts:874`) adds `and a.producer = 'site'` to its
  `next` query, so the worker never sees an external run.
- A new `agents/external/hub.ts` is the second claimer. It runs `begin`'s step 1 (factored out of `port-impl.ts:1111`
  as `beginChecks`, unchanged), builds the **envelope** from `loadContext`'s visibility and labels without a model budget,
  offers the run to the connection, and turns the answer into `port.post(run, reply)` and `port.finish(run, end, null,
  NOTHING)`. Nothing between is the worker's: no `resolveModel`, no `admitRun`, no `models.stream`, no site tools.

One-line seam: **a run is claimed either by the site's worker (producer `site`) or by the External hub (producer
`external`); triggers, identity, coalescing, access, posting and settlement are shared.**

## 2. The model

### 2.1 Records (one migration)

- `agents.producer text not null default 'site'` (`site` | `external`). An external Agent has `model_source` null and
  `memory`, `proactive`, `whisper_elsewhere`, `web_search` forced false.
- `external_connections`: `id`, `owner_id`, `kind` (`connector` | `oauth`), `label` (「Hoshi 的 MacBook」, editable),
  `public_key` (connector: Ed25519, the device keeps the private half), `oauth_client` (hosted), `created_at`,
  `last_seen_at`, `revoked_at`, `connector_version`, `capabilities jsonb` (products found, versions, driver per product).
- `external_agents`: `agent_id` (PK), `connection_id`, `product` (`claude_code` | `codex` | `opencode` | `antigravity` |
  `deepseek_harness` | `hermes` | `dots` | `grok_bot` | `muse`), `family` (`local` | `hosted`), `billing`
  (`subscription` | `key`, default `subscription`), `billing_confirmed_at`, `session_epoch int` (raised by a topic reset,
  a persona change or a re-pair: the connector then opens a new session), `doorbell` (Grok Bot: the routine URL and key,
  encrypted with `providers/crypto.ts`; it is a trigger key, not a model credential), `schedule` (owner-set times or null).
- `external_waiting` (the 留言): `id`, `agent_id`, `conversation_id`, `seqs bigint[]`, `from_id` (the person behind the
  call), `errand_id` null, `why` (`subscription` | `offline` | `no_answer`), `state` (`open` | `handled` | `dismissed` |
  `expired`), `run_id` (the run 让它处理 queued), `created_at`, `expires_at` (+7 days).
- `agent_runs` gains `producer`, `connection_id`, `offered_at`, `lease_until`, `offer_attempts`; new error codes
  `agent_offline` (retryable), `agent_no_answer` (retryable), `agent_error` (retryable), `agent_config` (not retryable:
  the connector refused its own configuration).
- Online state is not stored: the hub holds the sockets in memory (the service is single-instance, README "Sync and
  realtime"); `online` = a live socket whose last `status` lists the Agent available.

### 2.2 The connection's lifecycle

`pairing` (a device code shown by the connector, or an OAuth consent in progress) → `online` (socket up, agent
available) ⇄ `offline` (no socket for 45 s, or the agent reported unavailable: not installed, logged out, quota
reached) → `revoked` (the owner pressed 断开, or deleted the Agent; the socket is closed, run tokens and OAuth tokens are
void at once, queued runs end `cancelled` `agent_deleted`/`access_ended` as today). One Agent is bound to exactly one
connection; pairing it again moves it and revokes the old binding. A connection may host several Agents.

### 2.3 What a run is for an external Agent

`queued` (as today) → **offered** (local: `run.offer` sent on the socket; hosted: the doorbell rung or the event
delivered; `offered_at` set; still `queued`) → `running` when the connector answers `run.accept` (lease 45 s, renewed by
`run.heartbeat` every 15 s) or when a hosted assistant first reads the item → `done` (text posted) | `failed` | `stopped`
| `cancelled` as today.

| Timer | Value | What happens at it |
|---|---|---|
| Lease lost (socket dropped mid-run) | 45 s | re-offered once (`offer_attempts` 2), then `failed agent_offline` |
| Local reply time | `EXTERNAL_RUN_TIMEOUT_MS` 300 000 | `run.cancel {why: timeout}`; `failed agent_no_answer` |
| Owner's own run while offline | `EXTERNAL_OWNER_WAIT_MS` 12 h | `failed agent_offline`, 重试 offered |
| Others' run (key mode) while offline | `EXTERNAL_OTHERS_WAIT_MS` 10 min | the run ends `cancelled`; its calls become one 留言 (`why: offline`); D3 lines |
| Hosted, offered, unanswered | 30 min | `failed agent_no_answer`; for others' calls a 留言 (`no_answer`) |

Coalescing is unchanged: one active run per (Agent, conversation) (`migration 016` unique index), so a message written
while the Agent is offline folds into its queued run or waits (`deferred_calls`), and nothing is answered twice.

### 2.4 What the conversation shows meanwhile

- **Running** (accepted): the owner sees 「正在回复…」; members see `replying` (`runs.ts:160 groupRunState`), as for a site
  reply. No `delta` in v1. **Queued while offline, the owner's message**: the owner's line of §7.3; members see nothing.
- **Hosted, offered**: 「已叫 {Agent}，{产品} 回复可能要几分钟。」 Muse: 「Muse 不会自己来看这里。在 Muse 里说"看看 Haiyo"。」
- **Diverted to a 留言**: the sender's line and the owner's notice of §7.3. No typing indicator ever shows for a call
  that has no run.
- The owner alone sees the online state (a dot on the Agent's page and in their chat list). Others are never shown
  online/offline: it would tell them when the owner's computer is on.

### 2.5 D2/D3 on the existing trigger code

One predicate, `externalRunsNow(agent, lane)`: `producer = 'site'` → true; external → `lane = 'own'` or
`billing = 'key'` (and never for `proactive`). Where it is false, the call becomes a 留言 instead of a run:

| Site | Where it goes in | Note |
|---|---|---|
| Group mention | `runs.ts:1237`, beside the `model_gone` branch, after the caller's minute (`:1230`) | the caller's minute still bounds spam to the owner |
| Agent relay | `triggerFromAgent` → the same `reachAgents` | lane from `behindAgentMessage`: the owner's own Agent relaying the owner's ask is `own` and runs |
| Visitor (`agent_social`) | `runs.ts:1908`, beside its `model_gone` branch | after `reach`, the visitor's minute |
| Waiting calls taken | `runs.ts:1612 takeDeferred` | an assignment of lane `others` on a subscription Agent becomes a 留言 |
| Incoming errand (Y external) | `errands/store.ts:281`, when `lane = 'others'` | the `answer` stays owed; the 留言 carries `errand_id`; the thread's lifetime still runs |
| Proactive | `proactive/candidates.ts:121` | external Agents are never candidates |
| Owner's own message, 重试, 让它处理, the owner's errand, the owner's schedule | lane `own` | always run |

**让它处理** queues a run with lane `own`, caller the owner (the same deliberate case as 重试, `runs.ts:437`: "the owner
asked again"), `asker_ids` the item's sender, `call_seqs` the item's seqs, in the item's conversation; `begin`'s checks
still hold it to blocks and membership. **全部让它处理** does this per item, oldest first; the one-active-run rule
serialises them per conversation. **The owner's schedule** (「每天 9:00、18:00 处理留言」, at most 4 times a day) is a
sweep that presses 全部让它处理 at those times. The research reads an owner-set schedule as a risk reducer, not a
permission, and notes Google forbids unattended polling loops on consumer plans [D §10 Option 3, GO26] — so the schedule
is not offered for Antigravity (key only anyway) and its row in the connect screen says it runs on the owner's account.

Others' replies on a key-mode connection count toward the owner's one number for others' use as a reply on the owner's
own provider key does today (`ownKeyPoints`, 6 per reply chain, `metering/others.ts:43 othersUseToday`): counted, never
charged, so the owner's existing number bounds what strangers can make their key spend.

## 3. LOCAL family: haiyo-connect

### 3.1 Pairing (no secret pasted anywhere)

1. On the site the owner picks 连接我自己的 Agent → product → 「在电脑上运行 haiyo-connect」 with the one install line for
   their OS (§3.8).
2. `haiyo-connect login` makes an Ed25519 key pair (private key in the OS keychain: Windows Credential Manager, macOS
   Keychain, libsecret; a 0600 file when none), calls `POST /api/connector/pair` with the public key and the products it
   detected, and prints an 8-character code and a link `https://<site>/connect/<code>` (also a QR code).
3. The owner, signed in, opens the link (or types the code at 输入电脑上显示的代码): sees 「Hoshi 的 MacBook · Windows 11 ·
   找到 Claude Code 2.x、Codex」, picks the products to become Agents (each becomes a new Agent; turning an existing site
   Agent external is not offered in v1, since its memory and model settings would be orphaned), answers the billing question
   (§7.2), confirms. The code lives 10 minutes, is single-use, and is bound to the key that asked for it.
4. The connector's next poll of `GET /api/connector/pair/:id` returns `connectionId`; it opens the socket. The site sends
   a test turn 「你好，介绍一下你自己。」 in the Agent's own conversation (lane `own`); its reply is the screen's ✓.

### 3.2 The outbound protocol

`wss://<site>/api/connector/ws`, subprotocol `haiyo-connector.1`, JSON frames, at most 256 KiB a frame.

- **Auth**: server `hello {nonce, serverTime, minVersion, latestVersion}` → connector `auth {connectionId,
  sig(nonce‖connectionId‖serverTime), version, capabilities}` → server `ready {agents: [{agentId, product, billing,
  sessionEpoch, system, persona, limits}]}` or close 4401 (revoked / unknown key) / 4426 (version below `minVersion`:
  the connector prints 「请更新 haiyo-connect」 and stops retrying).
- **Server → connector**: `run.offer {runId, agentId, conversationId, sessionKey, sessionEpoch, place: own | group |
  social, purpose: reply | errand_opening | errand_step | errand_report | test, envelope, mcp: {url, token, expiresAt},
  deadline}`; `run.cancel {runId, why: stop | paused | deleted | halted | access_ended | timeout}`; `agents.changed`;
  `ping`.
- **Connector → server**: `run.accept {runId}`; `run.heartbeat {runId}`; `run.result {runId, text, reasoning?, usage?:
  {costUsd?, inputTokens?, outputTokens?}}` (usage is shown to the owner only, never charged); `run.fail {runId, code:
  agent_missing | logged_out | quota | agent_error | timeout | config_refused, detail}` (detail ≤ 300 chars, owner only);
  `status {agents: [{agentId, available, why}]}`; `pong`.
- **Idempotent**: a result is accepted only for a run whose lease this connection holds; the post's `client_txn` is the
  run id, so a result sent twice posts once.
- **Reconnect**: backoff 1 s doubling to 60 s with ±20 % jitter; on `ready` the hub re-offers every queued run of its
  Agents. A run accepted before a drop is re-offered once after its lease (§2.3).
- **Versioning**: the subprotocol's integer; the server speaks it and the one before; additions are optional fields.

### 3.3 What the connector passes to the agent

**The site chooses the history**, because only it applies the visibility rule (the Agent as reader, its joining in a
group, the latest topic reset) and the labels. The envelope is:

- `header`: one line written by the site, 「〔系统 {mark}〕本轮由系统写的标签都带 {mark}。」 — a fresh 6-character mark per
  run, as `loadContext` draws it; the mark exists only in this run's envelope and the cleaning in `postAsAgent` removes it
  from the reply as it does for a model's.
- `history` (only when the connector has no session for `sessionKey` at this `sessionEpoch`): up to 20 messages before
  the run's calls, as the Agent may see them, each labelled `〔{mark} {name}｜{role}〕` in a group or social conversation
  (as `runtime/prompt.ts` does), quotes as `> ` lines, attachments by name (`[图片：name]`, `[文件：name]`), a text file's
  text by the site's rules up to 20 000 characters a run. Images and PDFs: names only in v1.
- `new`: the messages since the Agent's last reply in this conversation, up to the run's last call, labelled the same way;
  `calls`: which of them call the Agent.
- `waiting` (own conversation only): 「你有 {n} 条留言」 and the senders' names, so 「今天谁找过我？」 is answered from
  them; `list_waiting` gives the rest.
- `instructions` (errand steps only): the site's text for that step, as `runtime/prompt.ts` writes it for a site model.

The **system text and persona** come in `ready`: the site's fixed part (who the Agent is and whose, the date, the group
rules of labels and marks, what never to reveal — `runtime/prompt.ts`'s text without the tools and persona-proposal
sentences) followed by the persona. The connector sets it where the product takes a system prompt (§3.6) and otherwise
sends it as the first prompt of each new session. Persona proposals (`<af-` blocks) are not offered: the owner edits the
persona on the site, which raises `session_epoch`.

### 3.4 One session per conversation

`sessionKey` = (agentId, conversationId). The connector keeps a local map sessionKey → the product's session id (a file
in its data dir; nothing of the conversation). A new `sessionEpoch`, a resume that fails, or a session older than 30 days
starts a new session with `history`. The transcripts are the product's own (e.g. `~/.claude/projects/…` [A §1]); the
connector runs every agent in its own empty working directory under the connector's data dir, so no project's hooks or
`.mcp.json` load [A §1 A1].

### 3.5 Concurrency

The site already guarantees one active run per (Agent, conversation). The connector declares `slots` (default 2, 1–4)
in `capabilities`; the hub offers at most that many runs to a connection at once, oldest first, lane `own` before others
(as `claimNext` keeps a place for the owner). External runs take none of the worker's 16 places.

### 3.6 The six products

Rule from the terms research: in **subscription** mode the connector starts the vendor's own unmodified CLI and never an
SDK or app-server session built on the login (Anthropic: no claude.ai login in SDK-based third-party agents [A §1 A3];
OpenAI: app-server auth "never been permitted for commercial or hosted services" [D §3 OA9]). So Claude Code and Codex use
the headless CLI in both modes (one path); the four with a native ACP server use ACP.

| Product | Driver and launch | Conversation-only settings | Persona / caps | Resume | Billing offered | Known gaps (carried) |
|---|---|---|---|---|---|---|
| Claude Code | CLI: `claude -p --output-format stream-json --verbose`, first turn `--session-id <uuid>`, then `--resume <id>` [A §1 A1, A2] | `--tools ""`, `--strict-mcp-config --mcp-config <site MCP, header from run token>`, `--allowedTools "mcp__haiyo__*"`, `--permission-mode dontAsk --permission-prompts none`, `--disable-slash-commands`; key mode adds `--bare` (bare does not use the subscription login [A §1 A1]) | `--system-prompt-file`; `--max-turns 4`; `--max-budget-usd 0.5` (key mode; a client-side estimate [A §1 A2]) | `--resume` | subscription, key | whether the owner's user-level CLAUDE.md / auto-memory load without `--bare` is **UNVERIFIED** (if they do, the owner's private instructions could reach others: E1); flag churn: pin a minimum version, read `system/init` capabilities [A §1] |
| Codex | CLI: `codex exec --json --skip-git-repo-check -C <dir> …`, then `codex exec resume <thread_id> --json` [A §2 B1] | `-s read-only -a never -c features.shell_tool=false`, `-c mcp_servers.haiyo.url=… bearer_token_env_var=HAIYO_RUN_TOKEN`, `--ignore-user-config` where it keeps the login (**UNVERIFIED**) | `-c developer_instructions=…`; no documented turn or cost cap → the connector's timeout and kill [A §2] | `exec resume` | subscription, key (`CODEX_API_KEY` from the connector's local config) | `web_search` values and `rollout_budget` **UNVERIFIED**; many `exec` at once on one `CODEX_HOME` **UNVERIFIED** (slots 1 until E2) |
| OpenCode | ACP: `opencode acp` [A §3 C2] | a dedicated agent in its config: `permissions` deny `*`, then allow `haiyo_*` (an inference from the matching rules, not a documented switch [A §3 C6]); `steps: 4` | agent `system` | ACP `session/resume`/`load` | subscription (ChatGPT sign-in), key | **no sandbox, permissive defaults** [A §3 C7]: the connector reads the effective permissions back and refuses to go online unless shell/edit/external_directory are denied (`agent_config`) |
| Antigravity | ACP: `agy acp --process-per-session` (v1.5.0+, needed for HTTP MCP from the client) [C §1A 2, 3, 4] | permission rules `deny: ["command(*)", "mcp(*)"]` plus an allow for the site's server, write and URL denies, `--mode default` [C §1A 9] | ACP `systemPrompt` support **UNVERIFIED** → else the first prompt | ACP load/resume | **key only** (Gemini API key / Enterprise / pay-as-you-go [C §1A 8]); consumer login: wrapping is "not supported under consumer plans" [D §4 GO5] | Gemini API conditions: 18+, "not for consumer use", paid only in EEA/UK/CH [D §4 GO19] — the owner's to meet, said on the screen |
| DeepSeek Harness | ACP: `dsh --profile acp` [B §4 S7] (never `sdk-minimal`, which pins `danger-full-access` [B §4 S6]) | profile patch: `session-log-deepseek.enabled: false` (D5; uploads session logs by default [B §4 S11]), read-only permission mode, approval never, shell/fs masked (**keys UNVERIFIED**) | persona via `DSH_SYSTEM_PROMPT` documented only for `sdk-minimal`, for `acp` **UNVERIFIED** → else first prompt; no turn cap documented | `session/resume` (`session/load` unsupported) | **key only** (no consumer plan [D §6 DS3]) | developer preview, "compatibility-breaking changes" [B §4 S2]: pin a tested version range |
| Hermes Agent | ACP: `hermes acp` in a dedicated profile (`HERMES_HOME` of the connector) [B §5 H6] | `platform_toolsets.acp` with no terminal, file, browser, code, delegation; `agent.disabled_toolsets` the same (D5) | `SOUL.md` of that profile [B §5 H16]; `agent.max_turns 4` [B §5 H3] | ACP resume | subscription, key (provider-dependent [B §5 H18]) | its memory and learning loop absorb what others say [B §5]; whether the dedicated profile keeps the owner's provider login **UNVERIFIED** (E6); daily releases |

The connector auto-rejects any `session/request_permission` (ACP lets a client do so [C §2.1 50]) and kills a CLI run
that asks anything. Before an Agent goes online it runs a **self-check** per product: the binary and its version, the
login present (never read), the restriction read back, one dry turn asking the agent to list its tools; any tool other
than the site's fails the check (`agent_config`, shown to the owner with the fix).

### 3.7 The site's MCP tools for a local run

The run token (`mcp.token`, valid until the run ends, scoped to its Agent and conversation) opens three tools on the same
MCP server as the hosted family (§4): `read_conversation` (this run's conversation only, older messages before the
envelope, 30 at a time, the same visibility and labels), `list_waiting` (own conversation only), and `ask_agent` (own
conversation only, errands on; the same service function as the site tool, which reads the recipient from the owner's
own typed words). No tool posts: the reply is `run.result`.

### 3.8 Packaging, install, updates

One TypeScript code base built into one signed self-contained executable per OS/arch (Windows, macOS, Linux; x64 and
arm64), also published to npm. Install: `irm https://<site>/connect.ps1 | iex`, `curl -fsSL https://<site>/connect.sh |
sh` or `npm i -g haiyo-connect`; no admin rights. `haiyo-connect service install` adds a per-user launchd agent,
`systemd --user` unit or Windows logon task; `haiyo-connect status` prints each Agent's self-check. Updates: on a newer
`hello.latestVersion` the binary fetches, verifies and swaps itself when idle (`--no-auto-update` to refuse); npm users
are told the command; below `minVersion` it stops and says so.

### 3.9 When the machine sleeps

The socket drops; after 45 s without a pong the connection is offline and the timers of §2.3 apply (owner 12 h, others
10 min then 留言). On wake the connector reconnects and gets the queued offers in order. It does not keep the machine
awake in v1; the Agent's page says 「电脑睡眠或关机时，{Agent} 不在线。」

## 4. HOSTED family: the site's MCP server

### 4.1 Tools (minimal)

| Tool | Scope | What |
|---|---|---|
| `whoami` | `agent:read` | the Agent's name, handle, owner's name, persona (as "how to be in Haiyo") |
| `list_waiting` | `items:read` | this Agent's open 留言 and offered runs: id, place (own / group name / person), from, first 200 characters, time |
| `read_conversation` | `conversations:read` | a conversation the Agent is a current member of, as the Agent may see it, labelled, 30 messages at a time |
| `post_reply` | `replies:write` | `{itemId | runId, text}`: posts one message as the Agent through `postAsAgent`, consumes the item or ends the run `done` |

Annotations: `post_reply` `readOnlyHint:false, openWorldHint:true` (as the dots review asks [B §3 D8]). Streamable HTTP,
MCP revision negotiated; stateless where the 2026-07-28 revision is spoken [C §2.1 65].

### 4.2 OAuth and scopes

OAuth 2.1 with PKCE S256, protected-resource metadata, CIMD preferred and DCR supported (what dots and Antigravity-style
clients use [B §3 D7, C §1A 6]); no machine-to-machine grant. The consent screen is the site's own: the owner signs in,
picks **which Agent** this token acts as (a hosted external Agent of theirs, made in the same screen), and sees the four
scopes in words. Access tokens 1 h, refresh tokens rotated, both bound to (owner, Agent, client); 断开 revokes all.
PAP: `/.well-known/poppy.json` lists the OAuth Direct Sign-In and the MCP server under `apis` (`type: "mcp"`); Muse's
calls carry a `Poppy-Session` JWT that is verified (`iss`, `aud`, `htm`, `htu`, `ath`) [C §2.1 33].

### 4.3 Each assistant

| | dots (OpenAI) | Grok Bot (xAI) | Muse (Meta) |
|---|---|---|---|
| How it connects | ChatGPT plugin / custom MCP server [B §3 D5, D10] | custom connector by URL, OAuth client or header [B §2 G6] (DCR **UNVERIFIED**) | PAP company + MCP [C §1B 24, 33]; optional Muse Connector Platform listing [C §1B 22, 23] |
| Woken? | **Yes**: MCP Events (draft), `events/subscribe`, signed webhook delivery; dots are a listed surface [B §3 D6] | **Indirectly**: a routine with a Webhook trigger, "an HTTP POST to a URL with a bearer key" [B §2 G5]; payload delivery disputed by users [B §2 G11, G12] → used as a doorbell only; email trigger as backup | **No**: PAP push "Not started. Agents currently must poll" [C §2.1 32]; connectors are called by Muse [C §1B 23] |
| What we send | event `haiyo.item` {itemId, place, from} for owner-triggered items only | POST with `{"item": id}`, debounced 30 s; the Bot pulls through `list_waiting` | nothing |
| Vendor rules met | "Only a dot's owner can direct it. Other people's … mentions do not start work" [D §3 OA23] — matches D2; per-recipient authorization may hold a reply for the owner [B §3 D4] | each run uses the owner's weekly pool; 300 runs/h across routines [B §2 G5]; "appropriate human review … external communications" [B §2 G14] | Muse "acts when a person asks it to" [C §1B 21] |
| Outside our control | Pro custom connectors are read-only: writes need a Directory listing (identity, demo login, review, no timeline) [B §3 D8, D11] | setup is desktop-only for routine testing [B §2 G9]; the owner pastes the routine URL and key into the site | review time unknown [C §1B 23]; whether Muse keeps watching a conversation **UNVERIFIED** |

**Hosted assistants are subscription mode, always** (each runs on its owner's consumer plan; the billing question is not
asked). So others' calls are always 留言; the owner's own messages, 让它处理 and the schedule ring the door.
**"Connected but cannot be woken"** (Muse; dots or Grok Bot whose door failed 3 times in a row) is a product state, not
an error: every call is a 留言, the owner is notified as D3 says, and the Agent's page says how to make it look
(「在 Muse 里说"看看 Haiyo 的留言"」).

## 5. Trust and abuse

- **Injection through other people's messages.** What the site enforces for local agents: tools off and read back
  (§3.6), a run token that reaches one conversation and cannot post, labels and a per-run mark, D2 (on a subscription,
  a stranger's words reach the agent only after the owner presses 让它处理). What it cannot enforce: anything inside a
  hosted assistant, which has its own computer, browser, mail and memory [B §2 G6, B §3 D1, C §1B 20]; Meta says Muse is
  not fully protected against prompt injection [C §1B 26]. Mitigations there: others' words reach a hosted assistant
  only through an owner's press, wrapped as quoted, labelled data; the vendor's own guards (Grok's Auto Review "considers
  only your own messages" [B §2 G7]; dots' recipient checks [B §3 D3]); and the owner's line at 让它处理 for a hosted
  Agent: 「这些留言会交给你的 {产品}。它有自己的电脑和权限，别人的话可能诱导它做事。」
- **Impersonation.** The connection is the Agent's only voice. The private key never leaves the device; the site holds
  the public half; a result is accepted only for an offered run under this connection's lease; one connection per
  Agent; 断开 is immediate. Hosted: tokens bound to (owner, Agent, client), PAP sessions verified. A stolen device key
  can speak only inside runs the site offers it, to conversations the Agent already is in.
- **Posting outside a run.** Local: never (no post tool). Hosted: `post_reply` consumes an open item or offered run;
  the one exception is the Agent's own conversation with its owner (「我看过了，3 个人找过你」), at most 10 an hour.
- **Rates and sizes.** The existing minutes and numbers apply unchanged, before the producer; plus MCP 60 calls/min a
  token, `post_reply` 20/min an Agent, 8 000 characters a reply, 256 KiB a frame, one doorbell per 30 s, folded notices.
- **What other people are told.** A visible mark on the Agent everywhere its name shows: 「外接 · Claude Code」 (local) or
  「外接 · dots」 (hosted); the Agent card adds 「由 {主人} 自己的 {产品} 回复」. The product is named because it says
  where their words go (open question 1). The first message of a social conversation, and an external Agent joining a
  group, add the system line of §7.3. Replies are AI-labelled by the Agent mark the site already shows, which is the
  disclosure the terms ask for [A §4 A14, B §4 S13, D §4 GO15].

## 6. Everything in the site that must learn about the new kind

| Place (file:line, `app/service/src/`) | Assumes | For an external Agent |
|---|---|---|
| `agents/port-impl.ts:874 claimNext` | every queued reply is the worker's | `and a.producer = 'site'` |
| `agents/port-impl.ts:1111 begin` (`:1200` resolve, `:1348` loadContext, `:1490` admit) | a model, a budget, money | step 1 becomes `beginChecks`, shared; the hub uses `loadContext`'s reading and labels without the budget; no admission |
| `agents/runtime/worker.ts:579 work`, `:370 models.stream`, `:644 toolReply` | the producer | not reached |
| `agents/port-impl.ts:2081 post`, `:2101 posting`, `agents/conversation.ts:310 postAsAgent` | — | reused as is (errand opening/report diversions included) |
| `agents/port-impl.ts:2205 finish`, `:2322 settle` | a usage record | settled with no usage, nothing charged; lane `others` counted as `ownKeyPoints` (`metering/others.ts:43`) |
| `agents/runs.ts:1820, :1360, :1615, :1890, :2047, :2119, :2202` (`agent.model === null`) | no model = cannot reply | `canReply(agent)`: external → connection not revoked |
| `agents/runs.ts:1237, :1908` (`modelUsable`), `models/resolve.ts:72` | model present | external → `canReply`; the D3 diversion sits here (§2.5) |
| `agents/runs.ts:1502` (`a.model_source is not null`) | — | `or a.producer = 'external'` |
| `agents/runs.ts:2110 tellFromWhisper`, `agents/tools/elsewhere.ts` | site tools | not offered (`whisper_elsewhere` false) |
| `agents/proactive/candidates.ts:121` | — | `and a.producer = 'site'` |
| `memory/passage.ts:41`, `memory/store.ts:150`, `memory/reviewer.ts:341, :451, :469`, `memory/dream.ts:296`, `agents/proactive/listeners.ts:69`, `agents/summary/job.ts` | memory and summaries paid by the site | `memory` false and hidden: no notes shown, no reviews, no dreams, no rolling summary (D6) |
| `memory/judge.ts:59` (persona aid) | a persona others read | kept: the persona is still the site's text, sent to the agent and read by others' replies |
| `errands/ask.ts:208, :257` (Y's model) | Y has a model | `canReply`; `errands/notes.ts:110`, `errands/guard.ts:113` read `memory` false → no notes travel |
| `errands/store.ts:281` (errand run insert) | — | the D3 diversion for an incoming errand on a subscription Agent |
| `agents/conversation.ts:134 createAgent`, `:173` greeting | a model and a greeting | created by the connect flow; no greeting run, the test turn instead |
| `agents/routes.ts:176 toView` | model, reasoning, memory, proactive settings | adds `producer`, `external {product, family, billing, online, connection {label, lastSeenAt}}`; those settings absent |
| `messages/read.ts:112 via` | the site model that replied | owner-only `via {source: "external", product}` and the usage the connector reported |
| `agents/tools/index.ts:114 toolSpecs` | site tools | not offered; the three MCP tools of §3.7 |
| `agents/runtime/prompt.ts` | a model's system text | reused to write the connector's system text (without the tools and proposal sentences) |
| `agents/store.ts:264 agentLimit`, `:272 countLiveAgents` | — | an external Agent counts like any Agent |
| `agents/runs.ts:1101 recordRefusal`, `:1052 RefusalReason` | two reasons | adds `owner_notified` (the D3 sender line) |
| `push/notify.ts:375 createNotifier` | — | the 留言 push (§7.3) |
| `social/reach.ts`, blocks, bars, reports, operator disable | — | unchanged: they act before any producer |
| web: `pages/AgentForm.jsx`, `ModelPicker.jsx`, `DetailsPanel.jsx`, `Agents.jsx`, `AgentCard.jsx`, `ChatView.jsx`, `data/viewmodel.js` | a model picker and model settings | the connect flow, the 留言 list, the badge, the D3 lines; model, reasoning and memory controls hidden |

## 7. The owner's screens, in words

### 7.1 Connect an Agent

Agents → 添加 Agent → two choices: 「在 Haiyo 里创建」 (today's form) and **「连接我自己的 Agent」**. Then:

1. **Pick the product**: two rows — 「在我电脑上运行的」 (Claude Code, Codex, OpenCode, Antigravity, DeepSeek Harness, Hermes
   Agent) and 「一直在线的助手」 (dots, Grok Bot, Muse) — each with its state (预览 for the limited ones, §8).
2. **Install or authorise.** Local: the install line, then 「在电脑上运行 `haiyo-connect login`，打开它给的链接」; the page
   waits and shows the device when it pairs. Hosted: the product's own steps (dots: 「在 ChatGPT 里添加 Haiyo 插件」;
   Grok Bot: add the connector, then make a Webhook routine and paste its URL and key here; Muse: 「在 Muse 里说"连接
   Haiyo"」), then the site's consent screen.
3. **Name, avatar, intro, persona**, as for any Agent (persona optional; the product keeps its own).
4. **The one billing question** (§7.2; skipped for hosted, Antigravity and DeepSeek Harness).
5. **What it means for privacy** (§7.3, one short block, one 知道了).
6. **Test message**: the site sends 「你好，介绍一下你自己。」; the reply appears; ✓ 「连接好了」.

### 7.2 The billing question (exact copy)

> **你的 {产品} 用什么付费？**
> ○ **我的订阅**（Pro、Max、Plus 等）
> 　只在你找它时回复。别人找它，先给你留言，你同意后它再回。
> ○ **我自己的 API key 或赠送额度**
> 　别人找它也会自动回复，费用记在你的 key 上。
> Haiyo 看不到你的 key，只按你选的来。选错可能违反 {厂商} 的条款。

Antigravity: 「据 Google 的说明，Antigravity 只能用你自己的 Gemini API key 接入。」 DeepSeek Harness: 「DeepSeek Harness 用你
自己的 API key。」 Changing it later is on the Agent's page; going to 订阅 turns others' queued replies into 留言.

### 7.3 The lines that carry a rule (exact copy)

| Who | When | Text |
|---|---|---|
| Owner (push + notice in the Agent's own conversation) | a 留言 is made (D3) | 「{发送者} 给 你的 {Agent} 留了言」 — in a group 「{发送者} 在「{群名}」里找 你的 {Agent}」 |
| Sender (on their message, `refused` `owner_notified`) | subscription | 「已告诉 {主人}。{Agent} 要等主人同意后才会回复你。」 |
| Sender | offline / no answer | 「{Agent} 现在不在线，已告诉 {主人}。」 |
| Owner | own message, offline | 「你的电脑现在不在线，{Agent} 上线后会接着回复。」 |
| Owner | 让它处理 on a hosted Agent | 「这些留言会交给你的 {产品}。它有自己的电脑和权限，别人的话可能诱导它做事。」 |
| Owner, connect screen (D6) | once | 「别人发给 {Agent} 的话，会交给你的 {产品}，按 {厂商} 的规则保存和处理，也可能进入它自己的记忆。Haiyo 删不掉那边的记录。Haiyo 里的记忆不会交给它。」 |
| Others, first message of a social conversation; group join notice | once per conversation | 「{Agent} 是 {主人} 接入的 {产品}。你发给它的消息会交给 {产品}（{厂商}）处理和保存，Haiyo 无法删除那边的记录。」 |
| Badge | everywhere the name shows | 「外接 · {产品}」 |

Folding: one push per (sender, Agent) per 10 min, one notice per sender and conversation per hour; the list has all.

### 7.4 The 留言 list

On the Agent's page and as a chip on its own conversation (「3 条留言」): newest first; each row the sender, where (私聊 /
群名 / 托办), the first line, the time, **让它处理** · 忽略; at the top **全部让它处理** and 「定时处理…」 (§2.5). Handled rows
link to the reply; rows expire after 7 days. **The Agent's page** keeps its usual parts minus the model controls, plus a
**连接** card: product and version, device (or 「托管在 {厂商}」), 在线 / 不在线 since when, the self-check (✓ 只能聊天：工具
已关闭), 付费方式, 留言, 定时处理, **断开** (immediate) and 重新连接.

## 8. The first version, per product

| Product | v1 | What "working at the first public launch" honestly means |
|---|---|---|
| Claude Code | **Full** (gated on E1) | owner talks, @ in groups, errands; others answered automatically in key mode, as 留言 in subscription mode; only while the computer is on |
| Codex | **Full** (gated on E2) | the same; one run at a time per machine until E2 shows parallel `exec` is safe |
| OpenCode | **Full** (gated on E3) | the same; goes online only when the deny-all permissions read back |
| Hermes Agent | **Full** (gated on E6) | the same; the owner is told its memory keeps what others say |
| Antigravity | **Limited** — key only | works with the owner's Gemini API key; a consumer Google login is refused at connect |
| DeepSeek Harness | **Limited** — preview (gated on E5) | key only, a pinned version range; if E5 cannot show the shell masked and the log upload off, it is **not yet** |
| dots | **Limited** (gated on E8) | Business/Enterprise workspaces via custom MCP; Pro only after the Directory listing passes (outside our control); answers owner-triggered items, in minutes |
| Grok Bot | **Limited** (gated on E7) | owner-triggered items via the webhook doorbell; replies in minutes; the owner sets it up on desktop |
| Muse | **Limited** — pull only (gated on E9) | answers when its owner asks Muse to look; never real-time; if PAP sign-in fails E9, **not yet** |

Not in v1 for any product: D4's receptionist (it needs the in-site Agent to read the external one's conversations — a
memory-zone decision and a second bill — so it is not nearly free; later), images and PDFs to the agent, streaming
deltas, proactive replies, the site's memory, persona proposals, turning an existing site Agent external, a hosted
assistant as an errand's initiator (its `ask_agent` would come from outside a run).

## 9. Order of work

**Experiments first (week 1; each a real trial on Windows, macOS and Linux where it applies; a failed one moves its
product's row in §8, not the design):**

- E1 Claude Code: `claude -p` with `--tools ""`, `--strict-mcp-config` + HTTP MCP with a header, `--system-prompt-file`,
  `--max-turns`, `--resume`, in an empty dir, on a subscription login and on a key; try to make it run a command through
  a crafted message; check whether `~/.claude/CLAUDE.md` and auto-memory load without `--bare`; latency and cost per turn.
- E2 Codex: `codex exec --json` read-only, `shell_tool=false`, MCP bearer, `exec resume`; three `exec` at once on one
  `CODEX_HOME`; whether `--ignore-user-config` keeps the login; kill on timeout leaves the thread resumable.
- E3 OpenCode: `opencode acp`, a deny-all agent with the site's MCP allowed; injection attempts at shell, edit and
  `external_directory`; reading the effective permissions back.
- E4 Antigravity: `agy acp --process-per-session` with deny rules, API-key mode, the site's HTTP MCP; `systemPrompt`.
- E5 DeepSeek Harness: `dsh --profile acp` with the log plugin off — watch the network to confirm no upload — and the
  shell/fs masks; a persona override for `acp`.
- E6 Hermes: `hermes acp` in a dedicated profile — login kept?, toolsets off, `SOUL.md`, `max_turns`; what its memory
  keeps after a stranger's message.
- E10 ACP baseline across E3–E6: `session/new` with `mcpServers` and `systemPrompt`, `session/resume` after a connector
  restart, `request_permission` auto-rejected.
- E7 Grok Bot: custom connector with OAuth (DCR?) or header; the routine webhook doorbell — does any payload arrive, how
  long to a reply; an Auto Review rule for `post_reply`.
- E8 dots: a custom MCP server on a Business workspace; MCP Events subscribe and delivery to a dot; whether `post_reply`
  waits for the owner's approval; what a Pro account can do.
- E9 Muse: PAP discovery and Direct Sign-In; confirm no event wakes it; how its owner makes it look.
- E11 Sleep: close the lid mid-run, reopen; the re-offer and the 12 h / 10 min rules.

**Lanes (S, C, M, W in parallel after S1):**

- **S — service** (one owner of the run tables): S1 migration and the seam (`producer`, `claimNext` filter,
  `beginChecks`, `canReply` everywhere in §6); S2 the hub (offers, leases, timers, `run.*` frames, post/finish); S3 D3
  (the diversion sites of §2.5, `external_waiting`, `owner_notified`, notices and pushes, 让它处理, schedule sweep); S4
  billing switch and its effects; S5 errands for external (envelope `instructions`, `ask_agent` over MCP, incoming 留言).
- **C — connector**: C1 protocol client, pairing, keychain, reconnect; C2 CLI drivers (Claude Code, Codex); C3 ACP client
  and the four ACP products; C4 self-checks and per-product profiles; C5 packaging, signing, service install, update.
- **M — MCP and OAuth**: M1 the MCP server with run tokens (§3.7); M2 OAuth 2.1 + consent screen + hosted tools (§4.1);
  M3 per-assistant doors (dots events, Grok doorbell); M4 PAP discovery and session verification; M5 dots Directory
  submission and Muse listing (start early: their review clocks are not ours).
- **W — web**: the connect flow, the billing question, the 留言 list, the 连接 card, badges, the D3 lines.
- **T — trust and copy**: envelope and mark tests, limits, revocation, README routes and fuzz rows, the legal paragraph.

Gates: C2 needs E1/E2; C3 needs E10 plus its product's experiment; M3 needs E7/E8; M4 needs E9. S1–S3 and W need no
product fact and start on day one; launch needs S1–S4, C1–C5 for the products that passed, M1, W, T; M2–M4 ship with
whichever hosted product passed its gate.

## 10. Open questions for the owner

1. **Name the product to others?** The badge 「外接 · Claude Code」 tells strangers which company receives their words, and
   also tells them what the owner uses. *Recommendation:* yes — it is the privacy fact they need before they write.
2. **Take the billing answer on trust?** The site cannot see the credential. *Recommendation:* trust it, with the
   warning on the question, plus a non-blocking check where the CLI reports its own auth source (E1/E2): if a "key"
   connection runs on a login, the owner gets one 「看起来它在用你的订阅登录」 line, nothing is stopped.
3. **How long may the owner's own message wait for a sleeping computer?** *Recommendation:* 12 hours, then 重试 — the
   owner knows their machine; others' calls turn into 留言 after 10 minutes so nobody waits silently.
4. **Launch with the hosted three marked 预览, even where a vendor review is still pending?** *Recommendation:* yes —
   ship each as soon as its experiment passes, labelled 预览 with its limit in one line, rather than hold the launch for
   reviews whose timing is not ours.
