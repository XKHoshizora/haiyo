# External Agents: a person connects their own Agent as a resident (design, revision 2, 2026-12-01)

Status: revision 2, for the owner's review. No product code. It replaces revision 1 (`d21af94d`) after attack round 1
(`.superpowers/sdd/2026-11-22-polish/ext-agents-design-attack-codex.md`: 8 Critical, 4 Important, every one checked
against the code and accepted, §12). Inputs: the owner's decisions D1–D6 and O1–O3 (2026-12-01), the controller's rulings
R1–R10, the research notes `ext-agents-research-{A,B,C,D-subscriptions}.md` (web research by other models: every product
fact below is **cited-but-unverified**, tagged e.g. [A §1 A2]; **UNVERIFIED** is carried wherever a note says so), and the
code at `de3c6525`. Paths are under `app/service/src/` unless said otherwise.

## 0. The whole design in ten sentences

1. An external Agent is an ordinary Agent row (handle, avatar, owner, contacts, reach and blocks, groups, errands, the
   owner's view, limits, notices unchanged) whose `producer` is `external`: the site's worker never claims its runs; an
   **External hub** offers them to the Agent's connection and posts the answer through the same `post` and `finish`.
2. Every external run carries a recorded **authority** — who authorised it, by which act, for exactly which message
   sequences — kept apart from its caller and askers, which still decide access, limits and relays (R1).
3. On a subscription only the owner's acts authorise a run; anything else becomes a **留言**: stored, the owner told at once
   by the site with no model call, the sender given one neutral receipt, listed for the owner with 让它处理 (D2/D3, O3).
4. What an external Agent is given is one **projection**, the same for the connector's envelope and the hosted MCP reads:
   a direct conversation's two sides since it joined; in a group only the message that addresses it (with what its
   sender quoted or attached) and its own earlier replies; never anything of the site's memory, by any path (R2, R3).
5. Local agents (Claude Code, Codex, OpenCode, Antigravity, DeepSeek Harness, Hermes) run under **haiyo-connect**, paired
   by a code the signed-in owner gets from the site, holding one outbound WebSocket with per-offer identifiers, binding
   generations and leases checked atomically on every frame (R5).
6. The connector sets every safe setting itself on every launch and resume — isolated home, empty working directory,
   the product's restriction flags, permission prompts rejected; the owner configures nothing (O2, R6).
7. Where a protection cannot be confirmed for a product, it connects in a plainly labelled **reduced form**, never refused:
   **仅主人** (it is given only its owner's words) when commands, files or the owner's private instructions are not provably
   out of reach; **告知** (every participant told where their words go) when upload or long memory is not provably off (O2).
8. Hosted assistants (dots, Grok Bot, Muse) launch as **预览**: one MCP server with OAuth, every query as the Agent
   principal, read and post only through single-use grants of an authorised run, woken where their vendor has a door (O1, R4).
9. External work counts against the owner's shared limits (others'-use number, per-asker shares, minutes) under the same
   owner lock; the site pays no model call for an external Agent except the errands' small judges, its own safeguards (R7, R8).
10. The six local products launch **full** (possibly in a reduced form, said per product in §9); every conversation an
    external Agent is in shows 「外接 · {产品}」 and the company that processes what is said to it before anyone writes.

## 1. Today: how an in-site Agent's reply is produced, and the seam

1. **Trigger, in the send's transaction.** Own conversation: `agents/runs.ts:1811 maybeTrigger` (owner only; refuses a
   paused, deleted or model-less Agent at `:1820`). Group: `:1342 triggerInGroup` → `:1207 reachAgents` (access; the
   caller's minute `:1230`; model gone `:1237`; the owner's lane minute `:1241`; fold or wait `:1252–1253`); relay `:1481
   triggerFromAgent` (`a.model_source is not null`, `:1502`); a visitor in `agent_social`: `:1865 triggerInSocial`. Errands
   insert their own runs (`takeOwed`, the insert at `errands/store.ts:279–301`); proactive `agents/proactive/decide.ts:287`; greeting
   `agents/conversation.ts:173`. Ordinary paths end in `runs.ts:830 queueRun` with the run's **identity**, decided once:
   `Caller {id, lane}` (`:441`), lane `own | others | proactive` (`:429`), `callerOf` (`:447`), `behindAgentMessage` (`:462`).
2. **Claim.** `agents/runtime/worker.ts:945 wake` → `agents/port-impl.ts:874 claimNext`.
3. **Begin.** `port-impl.ts:1111 begin`: checks under the Agent's lock; `resolveModel`; `loadContext` (`:1348`);
   `buildContext` (`:1395`); `admitRun` (`:1490`, `metering/admit.ts:234`); it leaves `RunFlags` that `posting` reads.
4. **Model call.** `worker.ts:598 call` → `:370 models.stream`; tool rounds `:644`; holds raised by `port.extend` (`:1948`).
5. **Post.** `port-impl.ts:2081 post` → `:2101 posting` (an opening → `postOpening` `:2112`, a report → `postReport`
   `:2114`) → `agents/conversation.ts:310 postAsAgent` (`client_txn` = run id; marks cleaned; 8 000 characters).
6. **Finish.** `port-impl.ts:2205 finish` → `settle` (`:2322`), retry or `runs.ts:1612 takeDeferred`.

**The seam.** Steps 1, 5, 6 are residency and stay; steps 2–4 produce the text. `claimNext` adds `and a.producer =
'site'`; `agents/external/hub.ts` is the second claimer. It runs `begin`'s checks (factored out as `beginChecks`), builds
the **projection** (§3) instead of `loadContext`, admits by `admitExternal` (§2.7), writes the same `RunFlags` `posting`
needs (§7), offers the run, and turns the answer into `port.post` and `port.finish`. One line: **a run is claimed by the
site's worker (producer `site`) or by the External hub (producer `external`); triggers, identity, coalescing, access,
posting and settlement are shared — and an external run additionally carries its authority.**

## 2. The model

### 2.1 Records (migration `081_external_agents.sql`)

- `agents.producer text not null default 'site'`. External: `model_source` null; `memory`, `proactive`,
  `whisper_elsewhere`, `web_search`, `shared_notes` forced false and not settable.
- `external_connections`: `id`, `owner_id`, `kind` (`connector` | `oauth`), `label`, `machine` (name, OS, as confirmed),
  `public_key` (Ed25519), `generation int` (raised by re-pair and 断开), `oauth_client`, `created_at`, `last_seen_at`,
  `revoked_at`, `connector_version`, `capabilities jsonb`.
- `external_pairings`: `code` (8 characters), `owner_id`, `created_at`, `expires_at` (+10 min), `claimed_key`,
  `claimed_machine`, `confirmed_at` — single use, made only by a signed-in owner (§4.1).
- `external_agents`: `agent_id` PK, `connection_id`, `product`, `family` (`local` | `hosted`), `billing` (`subscription` |
  `key`), `form` (`full` | `owner_only` | `disclosed` | `owner_only_disclosed`) with `form_why jsonb` (each unconfirmed
  protection, from the self-check), `processor` (the company line, §3.4), `doorbell` (Grok: routine URL and key, encrypted
  with `providers/crypto.ts`), `schedule`.
- `external_sessions`: (`agent_id`, `conversation_id`) PK, `epoch int` — raised by every narrowing of the projection (§3.3).
- `agent_runs` gains: `producer`; **authority**: `authority` (`owner_message` | `owner_errand` | `owner_release` |
  `owner_retry` | `owner_schedule` | `owner_interjection` | `key_standing` | `test`), `authorised_by`, `authorised_seqs
  bigint[]`, `release_id`; **delivery**: `offer_id uuid`, `attempt int`, `generation int`, `offered_at`, `accepted_at`,
  `lease_until`, `deadline_at`. New errors: `agent_offline`, `agent_no_answer`, `agent_lost` (accepted, outcome unknown),
  `agent_error`, `agent_config` (not retryable).
- `external_waiting` (the 留言, §2.6) and `external_grants` (hosted, §5.1).
- Online state is not stored: the hub holds sockets in memory (single instance, README "Sync and realtime"); every timer
  is a stored deadline read by a sweep, never a socket's life (§2.4).

### 2.2 The connection's lifecycle

`pairing` (§4.1, or OAuth consent) → `online` ⇄ `offline` (no socket for 45 s, or the agent reported unavailable) →
`revoked` (断开, delete, or a re-pair: `generation` raised, sockets closed, run tokens and grants void, running runs
cancelled and their children killed, late results rejected). One Agent is bound to exactly one connection and one live
generation; a connection may host several Agents; a second socket with the same key closes the first (4409).

### 2.3 Authorisation (R1)

The run's lane and caller are what the trigger made them (they still decide blocks, access, limits and relays). Its
**authority** is recorded beside them and is what lets it run on a subscription and what it may be given:

| Act | `authority`, `authorised_by` | Exactly the sequences |
|---|---|---|
| (a) The owner's own message or mention | `owner_message`, owner | that message, and what the owner quoted or attached in it |
| (b) The owner starts an errand | `owner_errand`, owner | the opening (and its redraft) from the owner's instruction messages; at errands M1 the **one final report** (thread S's opening and answer). Interim and late reports, and any later message in a listening thread, are not authorised: on a subscription → 留言 |
| (c) 让它处理 on listed items | `owner_release`, owner, `release_id` | exactly those items at the revision shown; anything racing in stays waiting |
| (d) 重试 of a failed reply | `owner_retry`, owner | that reply's authorised sequences |
| (e) An owner-set schedule | `owner_schedule`, owner | the items waiting at that tick (the schedule is shown as the owner's standing authorisation when set) |
| Inverse: the owner's interjection replaces their own Agent's queued errand answer (`runs.ts:1926 interjection` → `:1966 requeueOnce`) | `owner_interjection`, that owner | the replaced run's sequences and the owner's message |
| Others' call on a key-mode connection | `key_standing`, owner (the declared key) | the run's `call_seqs` |

Rules. (1) On a subscription a run exists only with an `owner_*` authority; on a key, `key_standing` also runs, under
§2.7's limits. (2) An external run with any authority but `owner_message` is not foldable: a call racing in waits
(`deferred_calls`) and, taken by `takeDeferred`, becomes a run only if it carries its own authority, else a 留言. (3) A run
the owner authorised keeps the original caller: so 让它处理 on B's group call queues lane `others`, caller B, askers B —
`begin`'s blocks and access hold it to B, and a relay its reply makes is B's (`behindAgentMessage`), never promoted to
the owner's own lane (R7). (4) Today's in-site `retryRun` turns a 重试 into lane `own` (`runs.ts:2224`); for an external
run it keeps the failed run's caller and lane and records `owner_retry` instead. (5) Errands: `takeOwed` (`errands/store.ts
:279`) records the authority per marker; X's late report (`errands/engine.ts:109–120`, owed by B's message, queued lane
`own`) is recorded for an external X with caller B, lane `others`, no authority — a key runs it under the others' number,
a subscription makes it a 留言. (6) The test turn at connect is `test`, owner.

### 2.4 A run's life and its deadlines

`queued` → **offered** (`offer_id` fresh, `attempt` +1, `generation` current, `offered_at`; still `queued`) → **running**
at `run.accept` (lease 45 s, renewed by `run.heartbeat` every 15 s) or, hosted, at the first grant read → `done` |
`failed` | `stopped` | `cancelled`. All deadlines are columns; `agents/external/sweep.ts` reads them every 30 s:

| Deadline | Value | At it |
|---|---|---|
| Offered, not accepted | 60 s | re-offered with a new `offer_id` (nothing was spent) |
| Accepted, lease lost | 45 s | `failed agent_lost`; **never repeated automatically**: the owner sees 重试 (an accepted attempt may have spent) |
| Local reply time | `EXTERNAL_RUN_TIMEOUT_MS` 300 000 | `run.cancel {timeout}`, child killed; `failed agent_no_answer` |
| The owner's run while offline | 12 h | `failed agent_offline`, 重试 offered |
| A key-mode others' run while offline | 10 min | `cancelled`; its calls become one 留言 (same receipt) |
| Hosted, granted, unanswered | 30 min | `failed agent_no_answer`; an owner-authorised run offers 重试 |
| 留言 | 7 days | `expired`; the sender told plainly (§8.3) |

A reconnect offers only rows still `queued` with a future deadline; an ended row is never re-offered.

### 2.5 What the conversation shows meanwhile (neutral)

- Members see `replying` only once a run is **running** (accepted or first read); a queued or offered external run shows
  them nothing (`runs.ts:160 groupRunState` takes the producer). Their own call that became a 留言 shows one neutral
  receipt under it, the same whatever the reason (subscription, offline, unanswered, owner-only form) (§8.3). Nobody but
  the owner ever sees online state, billing mode or the device.
- The owner sees the true state privately: 「等你的电脑上线」, 「已交给 {产品}，可能要几分钟」, the Muse hint, failures with 重试.

### 2.6 留言: a transactional lifecycle (D3, R9)

- **Not a refusal.** No `call_refusals` row (that would take the call out for good, `runs.ts:1101–1127`). The 留言 is an
  `external_waiting` row: `id`, `agent_id`, `conversation_id`, `sender_id` (the person behind the call), `seqs`,
  `revision` (+1 at each append), `errand_id`, `state` (`open` | `claimed` | `handled` | `dismissed` | `expired`),
  `run_id`, `notified_at`, `created_at`, `expires_at`. One open row per (Agent, conversation, sender); a new call appends.
- **Made in the send's transaction** at each diversion site (§7), **before** the others' number and lane minute are read
  (a 留言 costs nothing and is never refused for an exhausted allowance, R7), after access and the caller's minute.
  `calledLastMinute` (`runs.ts:399`) also counts 留言 appends, so the sender's minute bounds them.
- **The owner's notice is stored** in the same transaction (a system line in the Agent's own conversation and a
  `notifications` row); the push is sent after commit. Folding: one push per (sender, Agent) per 10 min; at most 6 pushes
  per Agent per hour, then one folded 「{n} 人给 你的 {Agent} 留了言」; the list holds all.
- **Bounds.** An item gives the Agent its newest 20 calls (the rest stay readable in the conversation, the row says
  「还有 {n} 条」); at most 200 open items per Agent (beyond, the oldest expires early with the expiry line).
- **Claimed once.** 让它处理 posts `{itemId, revision}`; under the item's row lock, `open` at that revision → one run
  (`owner_release`, the item's seqs frozen), state `claimed`; any other revision → 409 and the list refetches. A call
  arriving after the claim opens a new item. The run posted → `handled`; the run failed → `open` again with 重试 on it.
- **Errands.** An item for an incoming errand carries `errand_id` and expires with the errand (`errands/sweep.ts:228`).
- **"今天谁找过我？"**: the owner's own envelope carries the count and senders' names (§3.2); the hosted `list_waiting` the
  count only.

### 2.7 Limits and the site's model calls (R7, R8)

- **Admission.** `agents/external/admit.ts admitExternal` runs in the hub before an offer, under the owner's account lock
  (`lockAccount`), as `admitRun` does: lane `others` with `key_standing` → `othersAdmissible` (`metering/others.ts:67`) and
  the errands hook (`askerAdmissible`, per-asker shares and daily numbers); then `source = 'external'`, `admitted_at`.
  Refused → the calls are recorded `others_limit` exactly as for an in-site Agent.
- **Counting.** `othersUseToday` (`metering/others.ts:43`) counts a chain admitted with `source in ('provider',
  'external')` at `OWN_KEY_NOMINAL_MICRO` (6 points) for a **key** connection (an attempt chain: the call and its retries,
  as for in-site Agents); `othersByPerson` the same. Owner-authorised runs on a subscription are not counted (§11 Q2).
  The number bounds chains, not the vendor's dollars: the dollar cap is the product's (`--max-budget-usd` where it exists).
- **Relays.** A relay from an external reply is the run's caller's (§2.3 rule 3), so it meets the others' number.
- **No site model call.** Gated at enqueue **and** at execution for `producer = 'external'`: proactive selection
  (`proactive/candidates.ts:121`, `proactive/listeners.ts:69`), rolling summaries (`summary/job.ts:290, :390`), memory
  review and dreams (`memory/pipeline.ts:81`, `memory/reviewer.ts`, `memory/dream.ts:296`), the persona aid
  (`memory/persona-aid.ts`). **Kept:** the errands' small judges — intent (`errands/ask.ts:657`), typed/named
  (`errands/notes.ts`), reveals (`errands/guard.ts:119, :336`) — the site's own safeguards, counted under the owner's
  existing judge numbers (`judgePerOwnerDay`) exactly as for an in-site Agent.

## 3. What an external Agent is given (R2, R3)

### 3.1 The projection

`agents/external/view.ts` is the one reader for the envelope (§4.3) and every hosted read (§5.1). It reads as the Agent
principal (`VISIBLE_JOIN`, `context.ts`), and only inside the run's authorised sequences:

- **A direct conversation** (the Agent's own with its owner; `agent_social` with one visitor; an errand thread S, whose
  sides are X with A and Y with B): the messages of its two sides since the Agent joined it and since the latest topic
  reset, up to the run's last authorised sequence.
- **A group**: only the authorised message(s) that address it, what their sender quoted (a quoted message visible to the
  Agent) or attached to that message, and the Agent's own earlier replies there since it joined. No bystanders' messages,
  no other Agents' messages, no earlier history, no text of any file not attached to the addressing message. ("Group
  context for external Agents" is a later, owner-decided extension.)
- **Never, on any read** (R3): note zones, `shownNotes` (`messages/read.ts:208`), whispers and tells, rolling summaries,
  replayed tool material, errand cards, vault cards, report rows and anything derived from notes, `via`, refusals,
  receipts, other people's 留言 text.
- **Sizes**: at most 20 messages of history, 20 000 characters of attached text files, images and PDFs by name only;
  the whole envelope ≤ 192 KiB (frame 256 KiB).

### 3.2 Errands and the vault (R3)

- **To an external recipient Y**: the vault rule (`errands/notes.ts:232 vaultRule`) never releases a vault note as `named`
  — every such note goes to the asking owner's vault card as `related` (都不说 / 都说), and the card names the company that
  will receive it (「{Y} 是外接的 {产品}，说出的内容会交给 {公司}」). The opening is built from the owner's own words and
  ordinary released notes only, as for any recipient; the card that shows the opening whole shows 「外接 · {产品}」.
- **An external initiator X**: its memory is off, so `disclosedSet` (`errands/store.ts:575`) lists none of its notes; A's
  `typed` words are A's own message. The guard still runs on what X wrote (§2.7).
- Not given to an external Agent in errands: the disclosed set, notes, the instructions' note material; X's report run is
  given thread S's projection and A's instruction messages only.

### 3.3 Sessions and narrowing

A direct conversation keeps one product session per (Agent, conversation, `external_sessions.epoch`). The epoch rises on
every narrowing: topic reset, a message of the session deleted or retracted, the Agent leaving and rejoining, a persona
change, re-pair. A new epoch starts a fresh session given the projection's history. **In a group every run starts a fresh
session** (its visible set is per addressing message, so a resumed session would always know more).

### 3.4 The mark and the company line

Every conversation an external Agent is in shows, above the composer before the first send and to each person when they
first open it after joining, 「外接 · {产品}」 and one line: 「你在这里说的话会交给 {公司} 处理和保存，Haiyo 删不掉那边的记录。」
`{公司}` is `external_agents.processor`: the vendor for hosted products and key-only products; for local products the
provider the self-check reads where the product reports it (Anthropic, OpenAI, DeepSeek, Google, or the provider
configured in OpenCode or Hermes); where it cannot be read, 「{产品} 和它所用的模型服务商（Haiyo 无法确认是哪家）」. A 告知 form
adds its sentence to the same line (§4.5). The Agent card adds 「由 {主人} 自己的 {产品} 回复」.

## 4. LOCAL family: haiyo-connect

### 4.1 Pairing (R5)

1. The signed-in owner picks 连接我自己的 Agent → product; the site shows the install line (§4.7) and a **pairing code**
   (8 characters, 10 minutes, single use, bound to the owner's session).
2. On the intended machine the owner runs `haiyo-connect pair <code>`: the connector makes its Ed25519 key pair (private
   half in the OS keychain; a 0600 file when none), sends the public key, the machine's name and OS, and the products it
   found.
3. The site page, which waits on the code, asks 「把「Hoshi-MacBook · macOS 15 · Claude Code 2.x、Codex」连接到你的账号？」;
   only the owner's 确认 binds it (a new `generation`). A link or code from anyone else binds nothing: the code exists only
   in the owner's session.
4. The connector's next poll returns `connectionId`; it opens the socket; the self-check (§4.5) runs; the test turn.

### 4.2 The protocol

`wss://<site>/api/connector/ws`, subprotocol `haiyo-connector.1`, JSON frames ≤ 256 KiB.

- **Auth**: `hello {nonce, serverTime, minVersion, latestVersion}` → `auth {connectionId, generation,
  sig(nonce‖connectionId‖generation‖serverTime), version, capabilities}` → `ready {agents: [{agentId, product, billing,
  form, system, persona, limits}]}`, or close 4401 (revoked, unknown key, stale generation) / 4409 (replaced) / 4426 (old).
- **Server → connector**: `run.offer {offerId, runId, attempt, generation, agentId, conversationId, sessionKey, epoch,
  place, purpose: reply | errand_opening | errand_report | test, envelope, mcp: {url, token}, deadline}`; `run.cancel
  {offerId, why}`; `agents.changed`; `ping`.
- **Connector → server**: `run.accept {offerId}`, `run.heartbeat {offerId}`, `run.result {offerId, text, usage?}`
  (usage shown to the owner only), `run.fail {offerId, code, detail ≤ 300}`, `status`, `pong`.
- **Atomic checks**: every frame and every MCP call is accepted only by one statement that matches Agent, run, `offer_id`,
  `attempt`, `generation`, lease or deadline, and the connection not revoked (`update … where … returning`); anything else
  is dropped and, for a result, answered `run.stale` so the connector discards it. `client_txn` = run id: a result posts
  once. The MCP run token is bound to the `offer_id` and dies with it.
- **Reconnect**: backoff 1 s doubling to 60 s, ±20 % jitter; `ready` re-offers what §2.4 allows. **Versioning**: the
  integer; the server speaks it and the previous one; additions are optional fields.

### 4.3 The envelope

`header` (「〔系统 {mark}〕…」, a fresh mark per run, cleaned from the reply by `postAsAgent`), `history` (only on a fresh
session: the projection, labelled `〔{mark} {name}｜{role}〕`, quotes as `> `, attachments by name), `new` (the authorised
sequences), `waiting` (own conversation only: 「你有 {n} 条留言」 and senders' names — not their text), `instructions`
(errand runs: the site's step text). System text and persona come in `ready` (the site's fixed part from
`runtime/prompt.ts` without tool and proposal sentences, then the persona); `<af-` blocks in a reply are never parsed.

### 4.4 Concurrency and the MCP tools of a local run

The connector declares `slots` (1–4, default 2; Codex 1 until E2); the hub offers at most that many, owner-authorised
first. External runs take none of the worker's 16 places. The run token opens two tools: `read_more` (the projection's
earlier part, 30 at a time — nothing the projection excludes) and `ask_agent` (own conversation, errands on, once per run,
the service function the site tool uses, `agents/tools/ask.ts:65`). No tool posts.

### 4.5 Conversation only: what the connector enforces, what rests on the product (R6, O2)

**The connector enforces itself, every launch and every resume:** a per-connection isolated home or config directory
where the product honours one, an empty working directory, a scrubbed environment (only the product's own variables and
key; no cloud, Git or shell tokens), the product's restriction flags re-passed on resume, automatic rejection of every
permission prompt (ACP `session/request_permission` → reject [C §2.1 50]; a CLI that asks anything is killed), a kill on
timeout, output capped at 8 000 characters. **The self-check** (each start and each version change): binary and version,
the login present (never read), the restriction read back where the product can show it, the provider for §3.4.

**Reduced forms** (`external_agents.form`, said on the owner's page and in §3.4's line, re-checked on each self-check):
- **仅主人** — when command execution, file reads or the owner's own instruction files and memories are not provably out of
  reach: the Agent is given only its owner's own words (own conversation, the owner's mentions, the owner's errands as
  initiator only); others' calls are 留言 the owner reads, with no 让它处理; it takes no incoming errands. Copy: 「暂时只回复
  主人：还没能确认它碰不到你电脑上的文件和命令。」
- **告知** — when upload of logs to the vendor or the product's own long memory is not provably off: it works; §3.4's line
  adds 「它会把对话交给 {公司}」 or 「它会把对话记进自己的记忆，可能用在别的对话里」.

| Product | Launch [research] | Connector enforces | Rests on the product | Reduced form if not confirmed |
|---|---|---|---|---|
| Claude Code | CLI `claude -p --output-format stream-json --verbose`, `--session-id` then `--resume` [A §1 A1, A2] | `--tools ""`, `--strict-mcp-config --mcp-config <site, token header>`, `--allowedTools "mcp__haiyo__*"`, `--permission-mode dontAsk --permission-prompts none`, `--disable-slash-commands`, `--system-prompt-file`, `--max-turns 4`; key: `--bare`, `--max-budget-usd 0.5` | that the tool flags hold; on a subscription (no `--bare`) whether user-level CLAUDE.md, auto-memory, hooks and plugins load in an isolated config dir and whether the login survives it (**UNVERIFIED**, E1) | 仅主人 on a subscription until E1 shows them out; key: full |
| Codex | CLI `codex exec --json --skip-git-repo-check -C <dir>`, `exec resume` [A §2 B1] | `-s read-only -a never -c features.shell_tool=false`, MCP bearer by env, `developer_instructions`, isolated `CODEX_HOME` [A §2 B8], timeout and kill (no turn cap [A §2]) | whether anything reads files with shell off; whether an isolated `CODEX_HOME` / `--ignore-user-config` keeps the login (**UNVERIFIED**); parallel `exec` (**UNVERIFIED**) | 仅主人 until E2 shows no file read |
| OpenCode | ACP `opencode acp` [A §3 C2] | a dedicated agent: `permissions` deny `*` then allow `haiyo_*` (an inference, not a documented switch [A §3 C6]), `steps: 4`, MCP `oauth: false` | everything: shell is not sandboxed and defaults are permissive [A §3 C7, C6]; plugins and other readers | 仅主人 until E3's injection attempts fail; 告知 names the configured provider |
| Antigravity | ACP `agy acp --process-per-session` [C §1A 2–4] | deny `command(*)`, `mcp(*)` with the site's allowed, write and URL denies [C §1A 9] | no verified file-read denial; `systemPrompt` (**UNVERIFIED**) | 仅主人 until E4 shows file reads denied |
| DeepSeek Harness | ACP `dsh --profile acp` [B §4 S7], never `sdk-minimal` [B §4 S6] | `session-log-deepseek.enabled: false` [B §4 S11], read-only mode, approval never, shell/fs masks (keys **UNVERIFIED**), `DSH_HOME` isolated [B §4 S5] | that the masks and the log switch take effect | 告知 (DeepSeek) unless E5's network watch shows no upload; 仅主人 unless the masks hold |
| Hermes Agent | ACP `hermes acp` in the connector's `HERMES_HOME` [B §5 H6] | `platform_toolsets.acp` and `agent.disabled_toolsets` without terminal, file, browser, code, delegation; `SOUL.md`; `agent.max_turns 4` [B §5 H3, H16] | its memory and learning loop keep what others say [B §5]; whether the profile keeps the login (**UNVERIFIED**) | 告知 (memory) unless E6 finds it off; 仅主人 unless toolsets hold |

Billing offered: Claude Code, Codex, OpenCode, Hermes — subscription or key; Antigravity — key only (consumer wrapping
"not supported" [D §4 GO5]); DeepSeek Harness — key only [D §6 DS3]. In subscription mode Claude Code and Codex run as
the vendor's unmodified CLI, never an SDK or app-server session on the login [A §1 A3, D §3 OA9]. If the self-check sees
a subscription login on a connection declared key (where the CLI reports it, E1/E2), others' calls become 留言 until the
owner fixes it, and the owner is told 「看起来它在用你的订阅登录」.

### 4.6 When the machine sleeps

The socket drops; §2.4's stored deadlines run regardless. On wake the connector reconnects and gets what is still offered.
The Agent's page: 「电脑睡眠或关机时，{Agent} 不在线。」

### 4.7 Packaging, install, updates

One TypeScript code base built into a signed self-contained executable per OS/arch (Windows, macOS, Linux; x64, arm64),
also on npm. `irm https://<site>/connect.ps1 | iex`, `curl -fsSL https://<site>/connect.sh | sh` or `npm i -g
haiyo-connect`; no admin rights; `haiyo-connect service install` (launchd, `systemd --user`, logon task); self-update
when idle on a newer `latestVersion`, verified; below `minVersion` it stops and says so.

## 5. HOSTED family (预览, O1)

### 5.1 The MCP server, grants, OAuth (R4)

Every query runs as the **Agent principal** (never the owner's wider view). Tools:

| Tool | What |
|---|---|
| `whoami` | the Agent's name, handle, owner's name, persona |
| `list_waiting` | the open **grants** (id, place, time) and the number of 留言 — never their text |
| `read_item {grant}` | the run's projection (§3.1); marks the grant read and the run running |
| `post_reply {grant, text}` | posts once through `postAsAgent`, consumes the grant, ends the run `done` |

A **grant** (`external_grants`: `id`, `agent_id`, `run_id`, `seqs`, `expires_at` +30 min, `read_at`, `used_at`) is issued
only for a run with an `owner_*` authority (hosted is subscription always), single use, bound to its sequences, void at
断开. There is no other read and no other post, and no exception for the owner's chat. Notification of the owner is the
site's (§2.6), never the vendor's. OAuth 2.1, PKCE S256, protected-resource metadata, CIMD preferred, DCR supported [B §3
D7, C §1A 6]; the consent screen is the site's (which Agent the token acts as); tokens bound to (owner, Agent, client),
access 1 h, refresh rotated. PAP `/.well-known/poppy.json`; Muse's `Poppy-Session` JWT verified [C §2.1 33]. Rates: 60
calls/min a token, 20 posts/min an Agent.

### 5.2 Each assistant, as 预览

| | dots (OpenAI) | Grok Bot (xAI) | Muse (Meta) |
|---|---|---|---|
| Connects | custom MCP server on Business/Enterprise; Pro writes only after a Directory listing [B §3 D10, D11, D8] | custom connector by URL, OAuth or header [B §2 G6] (DCR **UNVERIFIED**) | PAP + MCP [C §1B 24, 33] |
| Woken | MCP Events (draft): `haiyo.grant {grantId}` [B §3 D6] | a routine Webhook as a doorbell `{grant}` (payload disputed [B §2 G11, G12]), debounced 30 s | no: "agents currently must poll" [C §2.1 32] |
| Stated limit | 「预览：回复要几分钟；Pro 账号在插件审核通过前不能回复」 | 「预览：回复要几分钟；需要在电脑上设一次 Routine」 | 「预览：只在你让 Muse 来看时回复」 |
| Form | 告知: its own computer, browser and memory [B §3 D1] | 告知: shared cloud computer, learns [B §2 G6, G8] | 告知: not fully protected against injection [C §1B 26] |

Others' calls are always 留言; the owner's messages, 让它处理 and the schedule issue grants. "Connected but cannot be
woken" (Muse; a door that failed 3 times) is a product state: grants wait, the owner's page says how to make it look.
The owner's line at 让它处理 for a hosted Agent: 「这些留言会交给你的 {产品}。它有自己的电脑和权限，别人的话可能诱导它做事。」

## 6. Trust and abuse

- **Injection.** Local: tools off, reduced forms, a run token that reads the projection only and posts nothing, labels and
  a per-run mark; on a subscription a stranger's words reach the agent only by an owner's act. Hosted: nothing inside the
  assistant is ours; others' words reach it only through an owner's grant, as labelled data; the vendors' own guards
  (Grok's Auto Review "considers only your own messages" [B §2 G7]; dots' recipient checks [B §3 D3]).
- **Impersonation.** §4.2's atomic checks: a stolen device key speaks only inside offers of its current generation; a
  stolen run token reads one offer's projection until it ends; 断开 and re-pair are immediate.
- **Sizes and rates.** Existing minutes and numbers before the producer; 8 000 characters a reply; 256 KiB a frame.
- **AI disclosure.** The Agent mark the site shows is the disclosure the terms ask for [A §4 A14, B §4 S13, D §4 GO15].

## 7. Everything in the site that must learn about the new kind

| Place | For an external Agent |
|---|---|
| `port-impl.ts:874 claimNext` | `and a.producer = 'site'` |
| `port-impl.ts:1111 begin` | step 1 → `beginChecks`, shared; the hub adds the **second access check after attachment reads**, the read marker, the run mark, the errand revision check; it writes `RunFlags` (place, prepared group flags, errand step) so `posting` (`:2101`) neither throws in a group nor treats an opening/report as an ordinary post |
| Skipped for external | `resolveModel`, token ratios, attachment token plans, `admitRun`, `models.stream`, tool rounds, `port.extend` / `raiseHold`, historical tool replay (`replay.ts`) |
| Still run | `postAsAgent` (`conversation.ts:310`: locks, membership, marks, `client_txn`), the errand thread claim for answers (`claimTurn`), `postOpening` / `postReport`, `ask_agent`'s once-per-run rule (`tools/ask.ts:65`), `settle` with no usage, `takeDeferred` |
| `port-impl.ts:2517 recoverRuns`, `:2647 sweepStaleRuns`, the worker's concurrency counts | skip `producer = 'external'`; the hub's sweep alone owns their deadlines and retries |
| `runs.ts:1820, :1360, :1615, :1890, :2047, :2119, :2202` (`model === null`), `:1237, :1908, :2211` (`modelUsable`), `run-routes.ts:48`, `runs.ts:55 retryable` | `canReply(agent)`: external → connection not revoked; 重试 offered on external failures |
| `runs.ts:1502` | `or a.producer = 'external'` |
| `runs.ts:1237, :1908, :1612`, `errands/store.ts:279` | the authority decision of §2.3 and the 留言 diversion of §2.6, before the others' number |
| `runs.ts:1926 interjection`, `:2166 retryRun`, `:990 foldInto` | `owner_interjection`; `owner_retry` keeping caller and lane; external non-`owner_message` runs not foldable |
| `runs.ts:399 calledLastMinute` | counts 留言 appends |
| `runs.ts:160 groupRunState` | `replying` only when running |
| `metering/others.ts:43, :92`, `agents/external/admit.ts` | §2.7 |
| `proactive/candidates.ts:121`, `proactive/listeners.ts:69`, `summary/job.ts`, `memory/pipeline.ts:81`, `memory/reviewer.ts`, `memory/dream.ts:296`, `memory/persona-aid.ts` | gated at enqueue and execution |
| `errands/notes.ts:232 vaultRule`, `errands/deliver.ts` (cards), `errands/engine.ts:109`, `errands/ask.ts:208, :257` | §3.2; §2.3 rule 5; `canReply` for Y |
| `agents/routes.ts:176 toView` | `producer`, `external {product, family, billing, form, formWhy, processor, online, connection}`; model and memory settings absent |
| `messages/read.ts:112 via`, `:208 shownNotes` | owner-only `via {source: external, product}`; the sender's receipt from `external_waiting` |
| `agents/conversation.ts:134 createAgent`, `:173` greeting | created by the connect flow; no greeting, the test turn |
| `push/notify.ts:375` | the 留言 push, folded |
| `social/reach.ts`, blocks, reports, operator disable | unchanged |
| web: `AgentForm.jsx`, `DetailsPanel.jsx`, `Agents.jsx`, `AgentCard.jsx`, `ChatView.jsx`, `data/viewmodel.js` | connect flow, banner and mark, 留言 list, receipts, the 连接 card; model controls hidden |

## 8. The owner's screens, in words

### 8.1 Connect an Agent

添加 Agent → 「在 Haiyo 里创建」 or **「连接我自己的 Agent」** → (1) the product, in two rows: 「在我电脑上运行的」 and 「一直在线的
助手（预览）」; (2) local: the install line and the pairing code with `haiyo-connect pair <code>`, then the machine to confirm;
hosted: the product's own steps, then the consent screen; (3) name, avatar, intro, persona; (4) the billing question
(local, not for Antigravity or DeepSeek Harness); (5) the result of the self-check in words — 全部功能, or the reduced form
and why; (6) the privacy block (§8.3), one 知道了; (7) the test message 「你好，介绍一下你自己。」 and ✓ 「连接好了」.

### 8.2 The billing question (exact copy)

> **你的 {产品} 用什么付费？**
> ○ **我的订阅**（Pro、Max、Plus 等）
> 　只在你找它时回复。别人找它，先给你留言，你同意后它再回。
> ○ **我自己的 API key 或赠送额度**
> 　别人找它也会自动回复，费用记在你的 key 上。
> Haiyo 看不到你的 key，只按你选的来。选错可能违反 {厂商} 的条款。

Changing it later is on the Agent's page; going to 订阅 turns others' queued replies into 留言.

### 8.3 The lines that carry a rule (exact copy)

| Who | When | Text |
|---|---|---|
| Owner (stored notice + push) | a 留言 is made | 「{发送者} 给 你的 {Agent} 留了言」; group: 「{发送者} 在「{群名}」里找 你的 {Agent}」 |
| Sender (receipt under their message) | any 留言, whatever the reason | 「{Agent} 暂时不能自动回复，已告诉 {主人}。」 |
| Sender | the 留言 expired unhandled | 「{主人} 7 天内没有处理这条留言，{Agent} 不会回复它了。」 |
| Owner | own message, machine offline | 「你的电脑现在不在线，{Agent} 上线后会接着回复。」 |
| Owner | 让它处理 on a hosted Agent | §5.2's line |
| Owner | setting a schedule | 「到了设定的时间，{Agent} 会处理当时所有的留言，就像你按了"全部让它处理"。」 |
| Owner, connect screen | once | 「别人发给 {Agent} 的话，会交给 {公司}，按它的规则保存和处理，也可能进入 {产品} 自己的记忆。Haiyo 删不掉那边的记录。Haiyo 里的记忆不会交给它。」 |
| Everyone in the conversation | before the first send; each person on first open after joining | 「外接 · {产品}」 + §3.4's line |
| Owner | 仅主人 form | §4.5's line, on the Agent's page and at each 留言 |

### 8.4 The 留言 list and the Agent's page

On the Agent's page and as a chip in its own conversation: newest first; each row the sender, where (私聊 / 群名 / 托办),
the first line, the time, **让它处理** · 忽略 (仅主人: 忽略 only); at the top **全部让它处理** (one claim per item, oldest first)
and 「定时处理…」 (at most 4 times a day; not offered for Antigravity [D §10 Option 3, GO26]). The **连接** card: product and
version, device or 「托管在 {公司}」, 在线 / 不在线, the self-check and form, 付费方式, 定时处理, **断开**, 重新连接.

## 9. The first version, per product (O1, O2)

| Product | v1 | Form at launch unless its experiment confirms the protection | What it honestly means |
|---|---|---|---|
| Claude Code | **Full** | subscription: 仅主人 until E1 shows the owner's instruction files and memory not loaded; key: full | owner talks, @, errands; others automatically on a key, as 留言 on a subscription; while the computer is on |
| Codex | **Full** | 仅主人 until E2 shows no file read with shell off | the same; one run at a time until E2 |
| OpenCode | **Full** | 仅主人 until E3's injection attempts fail | the same; the company line names its provider |
| Antigravity | **Full** (key only) | 仅主人 until E4 shows file reads denied | others answered automatically on the owner's Gemini key |
| DeepSeek Harness | **Full** (key only) | 告知 (DeepSeek) until E5 shows no upload; 仅主人 until the masks hold | the same, on the owner's DeepSeek key; a pinned version range |
| Hermes Agent | **Full** | 告知 (memory) unless E6 finds it off; 仅主人 until toolsets hold | the same; others told it remembers |
| dots | **预览** | 告知 | owner-authorised items only, in minutes; Pro needs the listing |
| Grok Bot | **预览** | 告知 | owner-authorised items via the doorbell, in minutes |
| Muse | **预览** | 告知 | answers when its owner asks Muse to look |

Not in v1: D4's receptionist (a memory-zone decision and a second bill; later), group context for external Agents
(owner-decided extension), images and PDFs to the agent, streaming deltas, proactive replies, the site's memory, persona
proposals, turning an existing site Agent external, a hosted assistant as an errand's initiator.

## 10. Order of work

### 10.1 Experiments, each before the tasks its failure would invalidate

A failed experiment changes a product's **form** (§9) or a task's design, never whether the product ships (O2).

| # | Experiment | Before |
|---|---|---|
| E11 | Sleep and leases, with a stub connector on Windows, macOS, Linux: lid closed mid-offer and mid-run, socket half-open, two sockets one key; do 45 s / 60 s / the sweep hold | S2 |
| E10 | ACP baseline (OpenCode, Antigravity, DeepSeek Harness, Hermes): `session/new` with HTTP `mcpServers`, system prompt, `session/resume` after a connector restart, `request_permission` auto-rejected, flags on resume | C3 |
| E1 | Claude Code: the §4.5 flags on a subscription and on a key; an isolated config dir — login kept? CLAUDE.md, auto-memory, hooks, plugins loaded?; a crafted message trying commands and file reads; resume keeps the flags; the CLI's auth source readable | C2 (Claude), its form |
| E2 | Codex: read-only + `shell_tool=false` + isolated `CODEX_HOME` — login kept, any file read?; three `exec` at once; kill leaves the thread resumable; auth source | C2 (Codex), its form, slots |
| E3 | OpenCode: deny-all agent; injection at shell, edit, read, `external_directory`, plugins; permissions read back | C4 (OpenCode), its form |
| E4 | Antigravity: deny rules, key mode, site HTTP MCP, file-read denial, `systemPrompt` | C4 (Antigravity), its form |
| E5 | DeepSeek Harness: log plugin off under a network watch; shell/fs masks; persona for `acp`; `DSH_HOME` | C4 (DeepSeek), its form |
| E6 | Hermes: dedicated `HERMES_HOME` keeps the login?; toolsets off; a memory switch?; what it keeps after a stranger's message | C4 (Hermes), its form |
| E8 | dots: custom MCP on a Business workspace; Events subscribe and delivery; does a `post_reply` wait for the owner's approval; Pro | M3 (dots), W3 |
| E7 | Grok Bot: connector OAuth (DCR?) or header; does the doorbell start a run that calls `list_waiting`; time to reply; Auto Review for `post_reply` | M3 (Grok), W3 |
| E9 | Muse: PAP discovery and Direct Sign-In; no wake; how its owner makes it look | M4, W3 |

### 10.2 Tasks (each file has one owner)

- **S — service.** S1 migration 081, `agents/external/kind.ts` (`canReply`), `port-impl.ts` (claimNext filter,
  `beginChecks`, `prepareExternal` writing `RunFlags`, recovery and stale sweeps skip external). S2 (after E11)
  `agents/external/hub.ts`, `agents/external/sweep.ts`, the connector socket route. S3 `agents/external/authority.ts`
  and `agents/runs.ts` (authority at every trigger, diversion sites, fold rule, retry, interjection, `calledLastMinute`,
  `groupRunState`). S4 `agents/external/waiting.ts`, `agents/external/routes.ts` (留言 list, 让它处理, schedule), `push/notify.ts`.
  S5 `agents/external/view.ts` (the projection) and `agents/context.ts` (exports it needs). S6 `agents/external/admit.ts`,
  `metering/others.ts`, `proactive/candidates.ts`, `proactive/listeners.ts`, `summary/job.ts`, `memory/pipeline.ts`,
  `memory/reviewer.ts`, `memory/dream.ts`, `memory/persona-aid.ts`. S7 errands: `errands/store.ts`, `errands/engine.ts`,
  `errands/notes.ts`, `errands/deliver.ts`, `errands/ask.ts`, and the MCP `ask_agent` handler. S8 wire:
  `agents/routes.ts`, `messages/read.ts`, `agents/run-routes.ts`, `agents/conversation.ts` (connect-flow creation).
- **C — connector (`app/connector/`).** C1 protocol client, pairing, keychain, reconnect, atomic stale handling. C2 (after
  E1/E2) CLI drivers. C3 (after E10) ACP client. C4 (after E3–E6) per-product profiles, isolation, self-check, form report.
  C5 packaging, signing, service install, update.
- **M — MCP and OAuth.** M1 `mcp/server.ts`, `agents/external/grants.ts` (run tokens and grants; the only MCP owner). M2
  `oauth/**` and the consent page `web/src/pages/ConnectConsent.jsx`. M3 (after E7/E8) doors. M4 (after E9) PAP. M5 dots
  Directory submission, Muse listing (start day one).
- **W — web.** W1 `pages/ConnectAgent.jsx`, `AgentForm.jsx` (connect flow, billing, self-check words). W2 `ChatView.jsx`,
  `AgentCard.jsx`, `DetailsPanel.jsx`, `Agents.jsx`, `data/viewmodel.js` (mark and banner, receipts, 留言 list, 连接 card).
  W3 (after E7–E9) the hosted 预览 states.
- **T — trust and copy.** Projection tests (a bystander, a vault note, a whisper, `shownNotes` never in an envelope or MCP
  read), authority tests (each act of §2.3, the racing message, the late report), limits, atomic frames, README routes,
  fuzz rows, the legal paragraph.

**Gates.** S1, S3–S8, W1–W2 need no product fact and start day one; S2 waits for E11. **Launch** (the six local products):
S1–S8, C1–C5, M1, W1–W2, T. **Each hosted 预览**: additionally M2, its M3/M4 and W3.

## 11. Decided, and open

Decided (R10 and the owner's principles): one press of 让它处理 authorises exactly the listed items and the Agent's replies
to them — nothing downstream, nothing future; a schedule is the one standing authorisation and says so when set; the
nominal 6 points buy an attempt chain, as for in-site Agents; a sender whose item expires unread is told so plainly; the
mark names the product (it says where their words go); the billing answer is taken on trust, with a detected login on a
key connection treated as a subscription until fixed; the owner's own run waits 12 hours for a sleeping computer.

Open — only the owner can answer:

1. **An Agent that keeps its own long memory (Hermes, all three hosted).** O2's 告知 form lets it answer others with every
   participant told 「它会把对话记进自己的记忆，可能用在别的对话里」 — one person's words may surface to another. *Recommendation:*
   accept 告知 for v1 (the participants are told before they write; on a subscription only the owner's acts reach it).
2. **Owner-authorised runs on a subscription and the others'-use number.** They cost the site and the key nothing, so this
   design does not count them; counting them would let 让它处理 on strangers' items use up the number that bounds the
   owner's in-site Agents. *Recommendation:* do not count them.

## 12. Attack round 1 → changes

Every finding was checked against the code before a change; none was wrong. Where a remedy differs, the ruling says why.

| # | Finding | Code check | Change |
|---|---|---|---|
| C1 | lane ≠ authorisation | Confirmed: B's message in a listening thread queues X's late report lane `own`, caller A (`errands/engine.ts:109–120` → `store.ts:291–292`); B's interjection re-queues Y's answer as `others` (`runs.ts:1926, :1966`) | §2.3 recorded authority (R1), caller kept; non-foldable; late report → 留言 |
| C2 | group history crosses a boundary | Confirmed: `askerLine` (`agents/context.ts:322`) bounds by joining but shows members' messages; rev 1's `new` carried a stranger's waiting message | §3.1 minimum projection (R2), one reader for envelope and MCP; §3.3 fresh on narrowing; §3.4 mark and company line before first send and on join |
| C3 | a vault note can reach a vendor | Confirmed: `vaultRule` releases `named` vault notes (`errands/notes.ts:225`), the opening is posted into S (`errands/opening.ts:248`); note permission follows X (`errands/store.ts:575`); `shownNotes` owner-only (`messages/read.ts:208`) | §3.2 `named` → vault card naming the company; §3.1 never-list (R3). The attack's "block note-bearing errands" replaced by R3's card |
| C4 | hosted tools bypass approval | Confirmed in rev 1 (§4.1 previews of 200 characters, 10 unsolicited posts an hour) | §5.1 Agent principal, single-use grants, count only, no exception (R4). "Withhold delivery to hosted tools" overruled by O1/O2: 预览 + 告知 |
| C5 | pairing and leases | Confirmed in rev 1 (a connector-made link, re-offer after accept, no generation) | §4.1 owner-started code confirmed with the machine's name; §4.2 generation, `offer_id`, atomic checks; §2.4 `agent_lost` → 重试 only (R5) |
| C6 | conversation-only not enforceable | Confirmed against the research rows | §4.5 connector-enforced vs product table, isolation, reduced forms (R6). "Stay offline" overruled by O2 |
| C7 | external work escapes limits | Confirmed: the nominal counts only `source = 'provider'` with `admitted_at` (`metering/others.ts:48–51`), set only by `admitRun` (`metering/admit.ts:274–287`) | §2.7 `admitExternal` under the owner lock with the errands hook; `source = 'external'` counted; 留言 before the number; relays keep the caller (R7) |
| C8 | the site still buys calls | Confirmed: summaries make a memory call (`summary/job.ts`), the persona aid asks the judge (`memory/persona-aid.ts`) | §2.7 gates at enqueue and execution (R8). "Withhold external errands" overruled: the judges stay, counted as for in-site |
| I9 | posting needs preparation | Confirmed: `posting` reads `RunFlags` from `begin` (`port-impl.ts:2101–2114`); `recoverRuns` `:2517`, `sweepStaleRuns` `:2647` | §7 skipped and kept steps; hub owns external retries |
| I10 | 留言 lifecycle | Confirmed: a refusal takes the call out for good (`runs.ts:1101–1127`); the caller's minute counts runs and deferred calls only (`runs.ts:399–406`) | §2.6 separate store, stored notice, revision claims, bounds (R9) |
| I11 | waiting copy exposes device state | Confirmed: queued shows `replying` (`runs.ts:162`) | §2.5 neutral receipt, `replying` only when running; §2.4 stored deadlines, no resurrection |
| I12 | launch gates | Confirmed in rev 1 §9 | §10 experiments before their tasks, single file owners, S7 in launch, hosted gates per product |

The attack's four product questions are answered in §11 (R10); "who may approve exporting group history" is answered by
R2: nobody in v1.
