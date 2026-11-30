# External Agents: a person connects their own Agent as a resident (design, revision 3, 2026-12-01)

> 「一款软件，首先是要能用，这样才有用户，如果为了隐私，功能做得束手束脚，甚至一塌糊涂，导致没有用户来用，那我们做这么多隐私设计是为了谁？」
> — the owner, 2026-12-01 (binding on this design)

Status: revision 3, for the owner's review. No product code. It replaces revision 2 (`d34d17db`). The owner rejected the
conservative rulings behind revision 2 — on the group minimum 「这不行，我就只问一句"你怎么看"，那岂不是不能按预计的执行了？」
「我觉得不妥」; on the vault question for external recipients 「会不会导致用户不方便？」; on single-use hosted grants
「对真正好用的功能有没有影响？」 — and proposed 「可以充分利用 DSH 的插件机制来做原生的适配吧？」. Rulings **N1–N6** replace R2, R3
and R4; everything else of revision 2 (D1–D6, O1–O3, R1, R5–R10) stands. Inputs: the attack of round 1
(`.superpowers/sdd/2026-11-22-polish/ext-agents-design-attack-codex.md`), the research notes
`ext-agents-research-{A,B,C,D-subscriptions}.md` (every product fact is **cited-but-unverified**, tagged e.g. [B §5 H8];
**UNVERIFIED** is carried wherever a note says so), and the code at `de3c6525`. Paths are under `app/service/src/` unless
said otherwise.

**The rule of this revision.** An external Agent is a resident under **the same rules as an in-site Agent**. Three things
differ: who produces the reply; a visible mark 「外接 · {产品}」 with one line naming the company that processes what it
reads; and the **security floor** of N4 (pairing, generations, conversation-only on the owner's machine, shared limits, no
site-paid model call, the recorded authorisation the vendors' terms require). Where revision 2 gave less for a privacy
reason, this revision gives parity and tells people instead (§3.0 lists every such place).

## 0. The whole design in ten sentences

1. An external Agent is an ordinary Agent row (handle, avatar, owner, contacts, reach and blocks, groups, errands, memory
   switches, the owner's view, limits, notices unchanged) whose `producer` is `external`: the site's worker never claims its
   runs; an **External hub** offers them to the Agent's connection and posts the answer through the same `post` and `finish`.
2. It is given what an in-site Agent would be given: the same context rules (topic, joining, asker's line, quotes,
   attachments, other Agents' messages), the same notes rules, the same errand rules — one **projection** for the
   connector's envelope and every hosted MCP read, bounded by stated sizes (N1, N2).
3. Everyone who meets it is told once, where an in-site Agent's join or first-contact notice is shown and again to anyone who
   joins later: 「外接 · {产品}」 and the company that processes what it reads; nothing is asked per message.
4. Every external run carries a recorded **authority** beside its caller and askers (R1); on a **subscription** only the
   owner's acts authorise a run and anything else becomes a **留言** — because answering other people on a consumer login
   risks the owner's account under the vendors' terms (D2/D3, N4), not for privacy.
5. Local agents run either through a **native Haiyo plugin** where the product has a plugin mechanism (Hermes Agent's
   platform adapter; DeepSeek Harness on Cordis), or through **haiyo-connect** (headless CLI or ACP) for the others (N5).
6. Both speak one protocol: owner-started pairing confirmed with the machine's name, one binding generation, fresh offer
   ids, late results rejected by one atomic check (R5).
7. On the machine the client enforces **conversation only** (isolated profile, empty directory, tools off, prompts
   rejected), so others cannot run commands or read files and the owner's private instruction files never shape answers
   to others; where unconfirmed, the reduced form **仅主人** (O2).
8. Hosted assistants (dots, Grok Bot, Muse) act as the **Agent principal** through one MCP server: they see what waits for
   the Agent with its text, read the conversations the Agent is in, and reply to anyone who may reach it — posting only
   where an in-site Agent could, one reply per call (N3).
9. External work counts against the owner's shared limits under the same owner lock; the site pays no model call for an
   external Agent except the errands' small judges (R7, R8, N4).
10. The six local products launch **full** (仅主人 where §9 says until its experiment passes); the three hosted ones as
    **预览** because they answer in minutes, not because they are given less.

## 1. Today: how an in-site Agent's reply is produced, and the seam

1. **Trigger** (in the send's transaction): `agents/runs.ts:1811 maybeTrigger` (own; `:1820` refuses paused, deleted,
   model-less); `:1342 triggerInGroup` → `:1207 reachAgents` (access, minutes `:1230, :1241`, model `:1237`, fold or wait
   `:1252–1253`); relay `:1481` (`:1502`); `agent_social` `:1865`; errands `errands/store.ts:279–301`; proactive
   `proactive/decide.ts:287`; greeting `conversation.ts:173`. The run's identity: `Caller {id, lane}` (`runs.ts:441`), lane
   `own | others | proactive` (`:429`), `callerOf` (`:447`), `behindAgentMessage` (`:462`), queued by `:830 queueRun`.
2. **Claim**: `runtime/worker.ts:945 wake` → `port-impl.ts:874 claimNext`. 3. **Begin**: `port-impl.ts:1111` — checks,
   `resolveModel`, notes (`:1232–1239`), group cap and asker's line (`:1287–1294`), `loadContext` (`context.ts:753`),
   `buildContext`, `admitRun` (`metering/admit.ts:234`), `RunFlags`. 4. **Model call**: `worker.ts:598`, tool rounds `:644`.
5. **Post**: `port-impl.ts:2081 post` → `:2101 posting` (`postOpening` `:2112`, `postReport` `:2114`) →
   `conversation.ts:310 postAsAgent` (`client_txn` = run id; 8 000 characters). 6. **Finish**: `:2205` → `settle`
   (`:2322`), retry or `runs.ts:1612 takeDeferred`.

**The seam.** Steps 1, 5, 6 are residency and stay; steps 2–4 produce the text. `claimNext` adds `and a.producer =
'site'`; `agents/external/hub.ts` is the second claimer. It runs `begin`'s checks (`beginChecks`), builds the projection
(§3) from the same readers `begin` uses, admits by `admitExternal` (§2.7), writes the `RunFlags` `posting` needs (§7),
offers the run, and turns the answer into `port.post` and `port.finish`.

## 2. The model

### 2.1 Records (migration `081_external_agents.sql`)

- `agents.producer text not null default 'site'`. External: `model_source` null. **Settable as for any Agent, same
  defaults** (`agents/routes.ts:273–275`): `memory` true, `memory_ask` false, `shared_notes` true. Not offered in v1 (they
  are site-run model work or site tools, §2.7, not privacy): `proactive`, `whisper_elsewhere`, `web_search` false.
- `external_connections`: `id`, `owner_id`, `kind` (`connector` | `plugin` | `oauth`), `label`, `machine` (name, OS, as
  confirmed), `public_key` (Ed25519), `generation int` (raised by re-pair and 断开), `oauth_client`, `created_at`,
  `last_seen_at`, `revoked_at`, `client_version`, `capabilities jsonb`.
- `external_pairings`: `code` (8 characters), `owner_id`, `created_at`, `expires_at` (+10 min), `claimed_key`,
  `claimed_machine`, `confirmed_at` — single use, made only by a signed-in owner (§4.1).
- `external_agents`: `agent_id` PK, `connection_id`, `product`, `family` (`local` | `hosted`), `route` (`plugin` |
  `acp` | `cli` | `mcp`), `billing` (`subscription` | `key` | `vendor`), `form` (`full` | `owner_only`) with `form_why
  jsonb`, `processor` (the company, §3.5), `doorbell` (Grok: routine URL and key, encrypted with `providers/crypto.ts`),
  `schedule`.
- `external_sessions`: (`agent_id`, `conversation_id`) PK, `epoch int`, `line bigint` (the asker's line it began at, §3.4).
- `agent_runs` gains: `producer`; **authority** (`owner_message` | `owner_errand` | `owner_release` | `owner_retry` |
  `owner_schedule` | `owner_interjection` | `key_standing` | `hosted_standing` | `test`), `authorised_by`,
  `authorised_seqs bigint[]`, `release_id`; **delivery**: `offer_id uuid`, `attempt int`, `generation int`, `offered_at`,
  `accepted_at`, `lease_until`, `deadline_at`. New errors: `agent_offline`, `agent_no_answer`, `agent_lost`,
  `agent_error`, `agent_config` (not retryable).
- `external_waiting` (留言, §2.6, local subscriptions only); `external_tokens` (MCP run tokens and hosted Agent tokens, §5.1).
- Online state lives in the hub's memory (single instance); every timer is a stored deadline read by a sweep (§2.4).

### 2.2 The connection's lifecycle

`pairing` (§4.1, or OAuth) → `online` ⇄ `offline` (no socket for 45 s) → `revoked` (断开, delete, re-pair: `generation`
raised, sockets closed, tokens void, running runs cancelled, late results rejected). One Agent, one connection, one live
generation; a second socket with the same key closes the first (4409).

### 2.3 Authorisation (R1, kept by N4)

**Why it exists.** The vendors forbid making a consumer account available to others: Anthropic's Consumer Terms and its
statement that third parties may not "route requests through" plan credentials, with enforcement in Jan–Feb 2026 [A §1
e(ii), e(iii), A11, A12, A16]; OpenAI's "make your account available to anyone else" and the app-server exclusion [A §2
e(ii), e(iii), B4, B17]; Google's suspensions for wrapping a consumer login [C §1A Terms, 10, 11, 19]. An owner whose
subscription answers strangers can lose the account. So on a **subscription** a run exists only with an owner's act; on a
**key** others' calls run under §2.7's limits; a **hosted** assistant's usage is inside the vendor's own client, so it
answers anyone who may reach it (`hosted_standing`, N3).

| Act | `authority` | Exactly the sequences |
|---|---|---|
| The owner's own message or mention | `owner_message` | that message and what it quoted or attached |
| The owner starts an errand | `owner_errand` | the opening (and redraft); the one final report (errands M1). Interim and late reports on a subscription → 留言 |
| 让它处理 on listed 留言 | `owner_release` (+ `release_id`) | exactly those items at the revision shown |
| 重试 of a failed reply | `owner_retry` | that reply's authorised sequences, caller and lane kept |
| An owner-set schedule | `owner_schedule` | the items waiting at that tick |
| The owner's interjection replaces their own Agent's queued errand answer (`runs.ts:1926` → `:1966`) | `owner_interjection` | the replaced run's sequences and the owner's message |
| Others' call, key connection | `key_standing` | the run's `call_seqs` |
| Others' call, hosted assistant | `hosted_standing` | the run's `call_seqs` |

Rules (revision 2's, unchanged): an external run with any authority but `owner_message` is not foldable (a racing call
waits in `deferred_calls`, and becomes a run only with its own authority, else a 留言); an owner-authorised run keeps its
original caller and askers, so its access, blocks, asker's line and relays stay the caller's (`behindAgentMessage`); X's
late report (`errands/engine.ts:109–120`) is recorded for an external X with caller B, lane `others`, no owner authority;
the test turn at connect is `test`.

### 2.4 A run's life and its deadlines

`queued` → **offered** (fresh `offer_id`, `attempt` +1, current `generation`) → **running** at `run.accept` (lease 45 s,
heartbeat every 15 s) or, hosted, at the first read of the run → `done` | `failed` | `stopped` | `cancelled`. Deadlines
are columns; `agents/external/sweep.ts` reads them every 30 s:

| Deadline | Value | At it |
|---|---|---|
| Offered, not accepted | 60 s | re-offered with a new `offer_id` |
| Accepted, lease lost | 45 s | `failed agent_lost`; never repeated automatically; the owner sees 重试 |
| Local reply time | `EXTERNAL_RUN_TIMEOUT_MS` 300 000 | `run.cancel {timeout}`; `failed agent_no_answer` |
| The owner's run while offline | 12 h | `failed agent_offline`, 重试 offered |
| Others' run while offline (key or hosted) | 10 min | `cancelled`; its calls become one 留言 with the same receipt |
| Hosted, waiting, unread | 30 min | `failed agent_no_answer`; 重试 for the owner's |
| 留言 | 7 days | `expired`; the sender told plainly (§8.3) |

### 2.5 What the conversation shows meanwhile

Members see `replying` only once a run is running (`runs.ts:160`); a 留言 shows one neutral receipt whatever the reason.
Only the owner sees online state, billing, the device, 「已交给 {产品}，可能要几分钟」 and failures with 重试.

### 2.6 留言 (D3, R9; local subscriptions, the 仅主人 form, and others' runs that time out offline)

- An `external_waiting` row (never `call_refusals`, `runs.ts:1101–1127`): sender, `seqs`, `revision`, `errand_id`, `state`
  (`open` | `claimed` | `handled` | `dismissed` | `expired`), `run_id`, times; one open row per (Agent, conversation, sender).
- Made in the send's transaction after access and the caller's minute, before the others' number (a 留言 costs nothing);
  `calledLastMinute` (`runs.ts:399`) counts appends. The owner's notice is stored in the same transaction and pushed after
  commit, folded (one push per sender and Agent per 10 min, six per Agent per hour, then 「{n} 人给 你的 {Agent} 留了言」).
- Bounds: an item gives the Agent its newest 20 calls; at most 200 open items per Agent. Claimed once: 让它处理 posts
  `{itemId, revision}`; under the row lock one run (`owner_release`), else 409. Posted → `handled`; failed → `open` with 重试.
- **"今天谁找过我？"** The owner's own envelope carries the open 留言 with their text (newest 20 items): they are messages
  addressed to the owner's Agent, read at the owner's own request (revision 2 gave names only; restored, §3.0).

### 2.7 Limits and the site's model calls (R7, R8; N4)

- **Admission.** `agents/external/admit.ts admitExternal` runs before an offer under the owner's account lock
  (`lockAccount`), as `admitRun` does: lane `others` with `key_standing` or `hosted_standing` → `othersAdmissible`
  (`metering/others.ts:67`) and the errands hook (`askerAdmissible`); then `source = 'external'`, `admitted_at`. Refused →
  `others_limit`, exactly as for an in-site Agent.
- **Counting.** `othersUseToday` (`metering/others.ts:43`) and `othersByPerson` count a chain admitted with `source in
  ('provider', 'external')` at `OWN_KEY_NOMINAL_MICRO` (6 points) for others' runs on a key or a hosted assistant.
  Owner-authorised runs on a subscription are not counted (§11).
- **No site-paid model call** for `producer = 'external'`, gated at enqueue and execution: proactive selection
  (`proactive/candidates.ts:121`, `proactive/listeners.ts:69`), rolling summaries (`summary/job.ts:290, :390`), the persona
  aid (`memory/persona-aid.ts`), and the memory review and dreams **when they would run on the site's memory model**
  (`memory/call.ts:20–24`: an owner whose memory model is their own provider's costs the site nothing, and then they run
  exactly as for an in-site Agent, §3.3). **Kept:** the errands' small judges (`errands/ask.ts:657`, `errands/notes.ts`,
  `errands/guard.ts:119, :336`), counted under `judgePerOwnerDay` as for an in-site Agent.

## 3. What an external Agent is given (N1, N2)

### 3.0 Parity, place by place

Each line: the in-site rule (file:line) → the external Agent now follows it (revision 2's narrower rule in brackets).

| # | In-site rule | External Agent now |
|---|---|---|
| P1 | Group: messages after the later of the topic start and the **asker's line** (`context.ts:322 askerLine`; `:787–789`), every member's and every Agent's, quotes the Agent can see, up to the assignment's last call (`port-impl.ts:1281–1294`) | the same [was: only the addressing message] |
| P2 | Group and social cap: `AGENT_GROUP_CONTEXT_TOKENS` 12 000 (`config.ts:968`) of the latest `GROUP_CONTEXT_MESSAGES` 80 (`context.ts:68`); the calls answered always shown (`context.ts:807–809`) | the same cap |
| P3 | Social (`agent_social`, errand thread S): the whole conversation the Agent can see, `after` 0 (`port-impl.ts:1285–1293`) | the same [was: two sides only] |
| P4 | Attachments the plan can show, looked up with the Agent as reader (`context.ts:869–874`, `findDownloadable`), at most 10 images, 200 000 file characters, 20 MiB (`runtime/context.ts:25, :31, :38`) | the same, by `read_attachment` (§3.2) [was: by name only, 20 000 characters] |
| P5 | Sessions: each in-site run is shown exactly its own context — topic resets and the Agent's stay cut it (`context.ts:765–768`), a deleted message is gone from the next run | a product session is resumed while its line still holds and started fresh only where the in-site context would differ (§3.4) [was: fresh in every group run] |
| P6 | Notes: memory off → none; shared notes off → none about the owner; own conversation → everything; group → not-vault, began-there, that group's hearsay (`memory/store.ts:139–145 notesFor`); social → not-vault, no hearsay (`memory/passage.ts:33–47`) | the same, in the envelope's system part [was: never any note] |
| P7 | A social run records the notes it was shown for its owner (`port-impl.ts:1237–1239`; `messages/read.ts:208 shownNotesOf`) | the same |
| P8 | Errands to Y: the vault rule releases a `named` vault note when the recipient is certain (`errands/notes.ts:218–232 vaultRule`) | the same; the card shows 「外接 · {产品}」 beside Y [was: every vault note to the vault card] |
| P9 | Errands from X: X's notes listed under its memory and shared-notes switches (`errands/store.ts:575`) | the same [was: memory forced off, nothing listed] |
| P10 | Join and first-contact notices: `member_joined` (`conversations/system.ts:34`), `social_opened` (`:73`), `errand_received` (`:121`) | the same notices, with the mark and the company line (§3.5) [was: a gate before the first send] |
| P11 | The owner's own conversation: everything the owner wrote there since the topic | the same, and the open 留言 with text (§2.6) [was: names only] |
| P12 | Hosted: an in-site Agent answers anyone who may reach it (`runs.ts:1207 reachAgents`, `:1865 triggerInSocial`) | dots, Grok Bot, Muse the same (§5) [was: owner-granted items only] |

Not given, for cost or capability, not privacy: the rolling summary and site-model notes (N4); the site's own tools and
their replay (web search, whispers, told replies, `read_file`, run inside `worker.ts:644`). Reports and fixed messages are
left out for every Agent (`context.ts:556`, `:591`).

### 3.1 The projection

`agents/external/view.ts` is the one reader for the envelope (§4.3) and every hosted read (§5.1). It calls the in-site
readers — `askerLine`, `callsSeen`, `loadPage` through an exported `loadContext` variant that takes a fixed budget instead
of a model, `loadNotes` and `fitNotes` — with the Agent as reader (`VISIBLE_JOIN`), and renders their result as text. A
run's projection is what `begin` would have loaded for it; a hosted read outside a run (§5.1) is what a run would load if
its owner called the Agent there now (asker = the owner).

### 3.2 Sizes, and what goes first

- **Group and social**: the in-site cap (P2), measured by the same estimate (`estimateTokens`, ratio 1).
- **The owner's own conversation and errand runs**: 64 000 estimated tokens and 400 messages (an in-site own conversation's
  budget is its model's context; a fixed figure stands in for a model the site cannot see).
- **Notes**: at most 8 000 estimated tokens, cut by `fitNotes` as for in-site.
- **What goes first** is the in-site order (`runtime/context.ts:283–302`): older messages' attachment contents (leaving
  their names), then older messages, oldest first, no gaps; the calls answered and the owner's newest message are kept (the
  newest cut from the front if alone too large); notes beyond their share.
- **Attachments** do not travel in the frame. The envelope lists each with a ref; text files up to 200 000 characters in all
  are inlined while the envelope stays ≤ 896 KiB (frame 1 MiB); images and PDFs, and text past that, are fetched by
  `read_attachment {ref}` (the run token; `findDownloadable` with the Agent as reader; the per-call limits of P4). The
  connector passes images as content blocks where the product takes them (ACP image blocks, Claude stream-json input),
  else by name.

### 3.3 Memory (N2)

- **Switches and defaults** as for any Agent (§2.1). The owner's notes are shown under P6, the vault stays the vault, and a
  social run's shown notes go to the owner (P7).
- **Writing**: the memory review of the owner's own conversation with the Agent, `memory_changed` notices and dreams run as
  for an in-site Agent when the owner's memory model is their own provider; on the site's memory model they do not run for
  this Agent (N4), and its page says 「它聊的内容不会自动记进你的记忆：你的记忆用的是 Haiyo 的模型。」 Notes the owner writes by
  hand, and notes written from the owner's other Agents, are shown to it as usual.
- **Its own memory.** The product may keep its own memory (Hermes, the hosted assistants, Claude Code's auto-memory in its
  isolated config). The site cannot govern it; the connect screen says so once (§8.3). Nothing else changes because of it.

### 3.4 Sessions

One product session per (Agent, conversation, `epoch`), recording the asker's line it began at. A run **resumes** it when
its own line is not later than the session's and nothing the session holds has left the in-site view since: no topic reset,
no message of it deleted or retracted, the Agent has not left and rejoined, no persona change, no re-pair. Otherwise the
epoch rises and the run starts fresh with its projection. This is the in-site rule restated for a product that remembers
(P5): the session never holds what an in-site run would not be shown.

### 3.5 The mark and the company line (N1)

- **The mark** 「外接 · {产品}」 beside the Agent's name everywhere it appears: message headers, member lists, mentions, the
  Agent card (「由 {主人} 自己的 {产品} 回复」), errand cards beside the recipient or initiator.
- **The company line**, one sentence: 「{Agent} 是外接的 {产品}，它读到的内容会交给 {公司} 处理和保存。」 It is added to the
  notice an in-site Agent gets today (P10): the `member_joined` notice when the Agent joins a group, `social_opened` when
  someone first talks with it, `errand_received` in an errand thread; and shown once to each person who joins a group
  later, on their first open (their view starts at their joining, so the original notice is not theirs to see).
- `{公司}` is `external_agents.processor`: the vendor for hosted and key-only products; for local products the provider the
  self-check reads (Anthropic, OpenAI, DeepSeek, Google, or the provider configured in OpenCode or Hermes); unreadable →
  「{产品} 和它所用的模型服务商」. No consent is asked, nothing waits on it.

## 4. LOCAL family

### 4.1 Pairing (R5)

The signed-in owner gets a **pairing code** (8 characters, 10 minutes, single use, bound to their session) beside the
install step; on the machine `haiyo-connect pair <code>` (or the plugin's own setup: `hermes haiyo pair <code>`, the DSH
plugin's setting) makes an Ed25519 key pair (OS keychain, else a 0600 file) and sends the public key, machine name, OS and
products found; the site asks 「把「Hoshi-MacBook · macOS 15 · Claude Code 2.x」连接到你的账号？」 and only the owner's 确认
binds it (a new `generation`). The client's next poll gets `connectionId`, opens the socket, self-checks, runs the test turn.

### 4.2 The protocol

`wss://<site>/api/connector/ws`, subprotocol `haiyo-connector.1`, JSON frames ≤ 1 MiB; spoken alike by haiyo-connect and
by the native plugins.

- **Auth**: `hello {nonce, serverTime, minVersion, latestVersion}` → `auth {connectionId, generation,
  sig(nonce‖connectionId‖generation‖serverTime), version, capabilities}` → `ready {agents: [{agentId, product, billing,
  form, system, persona, limits}]}`, or close 4401 / 4409 / 4426.
- **Frames**: `run.offer {offerId, runId, attempt, generation, agentId, conversationId, sessionKey, epoch, resume, place,
  purpose, envelope, mcp: {url, token}, deadline}`, `run.cancel`, `agents.changed`, `ping`; back `run.accept`,
  `run.heartbeat`, `run.result {offerId, text, usage?}`, `run.fail {offerId, code, detail ≤ 300}`, `status`, `pong`.
- **Atomic checks**: every frame and every MCP call is accepted only by one statement matching Agent, run, `offer_id`,
  `attempt`, `generation`, lease or deadline and a live connection (`update … where … returning`); else dropped, a result
  answered `run.stale`. `client_txn` = run id: a result posts once. The run token is bound to the `offer_id`.
- **Reconnect** 1 s doubling to 60 s, ±20 % jitter; `ready` re-offers what §2.4 allows. **Versioning** by the integer.

### 4.3 The envelope

`header` (a fresh mark per run, cleaned from the reply by `postAsAgent`); `notes` (P6, rendered as in-site); `history` (on a
fresh session: the projection with the in-site labels `〔{mark} {name}｜{role}〕`, quotes, attachment refs); `new` (since the
session's last run, up to the run's last call); `waiting` (own conversation: open 留言 with text); `instructions` (errand
runs: the step text and released notes the in-site opening and report plans give). System text (`runtime/prompt.ts` without
the site's tool sentences) and persona come in `ready`; `<af-` blocks in a reply are never parsed.

### 4.4 Concurrency and the run's MCP tools

The client declares `slots` (1–4, default 2; Codex 1 until E2); owner-authorised first; no worker places taken. The run token
opens: `read_more` (the projection's earlier part, 30 at a time, never past the run's line or last call),
`read_attachment {ref}` (§3.2), and `ask_agent` (own conversation, errands on, once per run, `agents/tools/ask.ts:65`). No
tool posts: the reply is the run's result.

### 4.5 Conversation only (N4, O2): the floor, and what rests on the product

**Enforced by the client, every launch and resume:** a per-connection isolated home or config directory (or, for a native
plugin, a dedicated product profile), an empty working directory, a scrubbed environment (no cloud, Git or shell tokens),
the product's tools off and its restriction flags re-passed on resume, every permission prompt rejected (ACP
`session/request_permission` → reject [C §2.1]; a CLI that asks is killed), a kill on timeout, output capped at 8 000
characters. **The self-check** (each start, each version change): binary and version, the login present (never read), the
restriction read back, the provider for §3.5.

**The one reduced form, 仅主人** — when command execution, file reads, or the owner's own instruction files and memories
loading into answers to others are not provably out of reach: the Agent answers only its owner (own conversation, the
owner's mentions, the owner's errands as initiator); others' calls are 留言 the owner reads, with no 让它处理; it takes no
incoming errands. Copy: 「暂时只回复主人：还没能确认它碰不到你电脑上的文件和命令。」 Revision 2's 告知 form is gone: what it
said is the company line every external Agent carries (§3.5) and the connect screen's memory sentence (§8.3).

| Product | Route v1 | Client enforces | Rests on the product (experiment) | 仅主人 until |
|---|---|---|---|---|
| Claude Code | CLI `claude -p --output-format stream-json --verbose`, `--session-id` then `--resume` [A §1 A1, A2] | `--tools ""`, `--strict-mcp-config --mcp-config <site>`, `--allowedTools "mcp__haiyo__*"`, `--permission-mode dontAsk --permission-prompts none`, `--disable-slash-commands`, `--system-prompt-file`, `--max-turns 4`; key: `--bare`, `--max-budget-usd 0.5` | on a subscription (no `--bare`): whether user CLAUDE.md, auto-memory, hooks, plugins load in an isolated config dir; login kept (**UNVERIFIED**, E1) | subscription: E1; key: full |
| Codex | CLI `codex exec --json --skip-git-repo-check -C <dir>`, `exec resume` [A §2 B1] | `-s read-only -a never -c features.shell_tool=false`, MCP bearer by env, `developer_instructions`, isolated `CODEX_HOME` [A §2 B8], timeout and kill | file reads with shell off; login under an isolated home; parallel `exec` (**UNVERIFIED**, E2) | E2 |
| OpenCode | ACP `opencode acp` [A §3 C2] | a dedicated agent: `permissions` deny `*` then allow `haiyo_*` (an inference [A §3 C6]), `steps: 4`, MCP `oauth: false` | shell unsandboxed, permissive defaults [A §3 C6, C7] (E3) | E3 |
| Antigravity | ACP `agy acp --process-per-session` [C §1A] | deny `command(*)`, `mcp(*)` but the site's, write and URL denies [C §1A] | file-read denial; `systemPrompt` (**UNVERIFIED**, E4) | E4 |
| DeepSeek Harness | **native Cordis plugin** if E12 passes, else ACP `dsh --profile acp` [B §4 S7] (never `sdk-minimal` [B §4 S6]) | dedicated `DSH_HOME` [B §4 S5]; `tools.restrict()` / `tools.guard` masks from inside the plugin [B §4 S8] (keys **UNVERIFIED**); `session-log-deepseek.enabled` set as the owner chose (§8.1) [B §4 S11] | that the masks hold (E12, or E5 for ACP) | E12 / E5 |
| Hermes Agent | **native platform adapter** if E13 passes, else ACP `hermes acp` [B §5 H6, H8] | a dedicated Hermes profile (`HERMES_HOME`) with `platform_toolsets.haiyo` empty but the site's MCP, `agent.disabled_toolsets` terminal, file, browser, code, delegation; `SOUL.md` = persona; `agent.max_turns 4` [B §5 H3, H7, H16] | that the toolsets hold; login under the profile (**UNVERIFIED**, E13 or E6) | E13 / E6 |

Billing: Claude Code, Codex, OpenCode, Hermes — subscription or key; Antigravity — key only [D §4 GO5]; DeepSeek Harness —
key only [D §6 DS3]. Subscription runs use the vendor's unmodified CLI, never an SDK or app-server session on the login
[A §1 A3, D §3 OA9]. A detected subscription login on a connection declared key turns others' calls into 留言 until fixed.

### 4.6 Native plugins first (N5)

| Product | Native plugin possible? | What it gives over the bridge | Route v1 |
|---|---|---|---|
| Claude Code | **No for v1.** Its push mechanism, Channels, is a plugin-delivered MCP extension in research preview: only Anthropic's allowlist or an org's `allowedChannelPlugins`; custom channels need `--dangerously-load-development-channels`, interactive only, ignored with `-p` [A §1 c, A6, A7; C §2.1]; messages dropped after idle (issue mirrors [C §2.2, 77]) | an open session fed by events instead of one process per message | headless CLI; revisit when custom channels run headless or Haiyo is allowlisted |
| Codex | **No.** No plugin or push surface; app-server is experimental and "never permitted" on a login for commercial or hosted services [A §2 b, e(iii), B4]; `codex queue` **UNVERIFIED** [C §2.1, 72] | — | headless CLI |
| OpenCode | **Unverified.** The research documents an embeddable SDK (`events.subscribe`) and an experimental HTTP server, with bridges built on the SDK (kimaki) [A §3 a, b, g; C3, C4, C15], but no plugin that could hold an outbound connection | its own session handling; per-agent permissions the owner could widen later | ACP |
| Antigravity | **No.** Extensions are IDE-side (ACP is one); Remote Control is Google's UI only [C §1A, 3, 7] | — | ACP (key only) |
| DeepSeek Harness | **Yes, details UNVERIFIED.** Built on Cordis, "everything is a plugin" [B §4 S1, S2]; community IM plugins `dsh-reach`, `dsh-im-hub`, `dsh-connect`, `dsh-lark`, `dsh-wechat` seen in search results only [B §4 S16]; its log upload is itself a plugin with a switch [B §4 S11]; tool masks `tools.restrict()` / `tools.guard` [B §4 S8] | DSH's own sessions and scheduler; tool masks applied in-process where they are enforced; tools the owner chooses to allow later (web, a sandboxed folder) set per plugin; it runs inside the DSH the owner keeps open (desktop app or `dsh web`), no second program; the TS protocol client of haiyo-connect reused as a package | **native plugin**, gated by E12; ACP if E12 fails |
| Hermes Agent | **Yes (documented).** Platform-adapter plugin `~/.hermes/plugins/<name>/{plugin.yaml, adapter.py}`, `BasePlatformAdapter` `connect` / `disconnect` / `send`, inbound `handle_message(MessageEvent)` with `chat_type` dm or group, `register_platform`; "No core changes are needed" [B §5 H8]; research B's own recommendation [B §1, §5] | Hermes's own per-chat sessions and Bot Mode in groups [B §5 H7, H17]; `platform_toolsets.haiyo` the owner may widen later; it runs inside `hermes gateway` beside the owner's other platforms (in its own profile, §4.5), no haiyo-connect | **native adapter**, gated by E13; ACP if E13 fails |

A native plugin speaks §4.2's protocol, pairs by §4.1, and meets §4.5's floor itself (the dedicated profile is what keeps
the owner's own Hermes memory, SOUL.md and other platforms out of answers to others). The generic connector stays for
Claude Code, Codex, OpenCode and Antigravity, and as the fallback for the two native routes.

### 4.7 Sleep, packaging, install, updates

Asleep, the socket drops and §2.4's deadlines run; on wake the client reconnects (「电脑睡眠或关机时，{Agent} 不在线。」).
haiyo-connect: one TypeScript code base, signed executables per OS and arch and npm; `connect.ps1` / `connect.sh`; no admin
rights; `service install`; verified self-update. The Hermes adapter installs as a Hermes plugin folder, the DSH plugin as an
npm package in its profile; all report `client_version` and stop below `minVersion`.

## 5. HOSTED family (预览, O1; N3)

### 5.1 The MCP server: the assistant acts as the Agent

Every query runs as the **Agent principal**: it reaches exactly the conversations the Agent is a member of, under the
Agent's visibility (`VISIBLE_JOIN`), never the owner's other chats. Tools:

| Tool | What |
|---|---|
| `whoami` | the Agent's name, handle, owner, persona, the notes it may be shown in its own conversation (P6) |
| `list_waiting` | the Agent's open runs: run id, place, who called, **the calls' text**, time |
| `read_run {runId}` | the run's projection (§3.1); marks the run running |
| `post_reply {runId, text}` | posts once through `postAsAgent` (`client_txn` = run id), ends the run `done` |
| `list_conversations` | the conversations the Agent is in: title, kind, last activity |
| `read_conversation {conversationId, before?}` | the projection as if its owner called the Agent there now (§3.1), 30 at a time |
| `read_attachment {ref}` | as §3.2, with the Agent as reader |

**Posting mirrors the in-site rule**: an in-site Agent posts only by `port.post` for a run (`port-impl.ts:2081`,
`client_txn` = run id), and a run exists only where a trigger made one (`runs.ts:1811, :1342` → `:1207`, `:1481, :1865`,
errands). A hosted assistant posts only by `post_reply` on such a run, once, in its conversation; no approval, no grant.

**Plain security.** OAuth 2.1, PKCE S256, CIMD preferred, DCR supported [B §3 D7, C §1A 6]; the site's consent screen names
the Agent; tokens bound to (owner, Agent, client), access 1 h, refresh rotated, void at 断开; PAP `/.well-known/poppy.json`,
`Poppy-Session` JWT verified [C §2.1]; 60 calls a minute a token, 20 posts a minute an Agent; others' runs counted (§2.7).

### 5.2 Each assistant

| | dots (OpenAI) | Grok Bot (xAI) | Muse (Meta) |
|---|---|---|---|
| Connects | custom MCP server on Business/Enterprise; Pro writes only after a Directory listing [B §3 D10, D11, D8] | custom connector by URL, OAuth or header [B §2 G6] (DCR **UNVERIFIED**) | PAP + MCP [C §1B 24, 33] |
| Woken | MCP Events (draft): `haiyo.run {runId}` [B §3 D6] | a routine Webhook as a doorbell (payload disputed [B §2 G11, G12]), debounced 30 s | no: "agents currently must poll" [C §2.1 32]; it looks when its owner asks it, or on its own schedule |
| Answers | anyone who may reach the Agent, in minutes | anyone who may reach the Agent, in minutes | whatever waits when it looks |
| 预览 says | 「回复要几分钟；Pro 账号在插件审核通过前不能回复」 | 「回复要几分钟；需要在电脑上设一次 Routine」 | 「只在你让 Muse 来看时回复」 |

"Connected but cannot be woken" (Muse; a door that failed 3 times) is a product state: runs wait to their deadline, the
owner's page says how to make it look. The owner is told once at connect what others' words can do inside an assistant
with its own computer and permissions (§8.3).

## 6. Trust and abuse

Others driving the owner's machine: §4.5's floor, 仅主人 where unconfirmed; a run token reads one run and posts nothing.
Impersonation and double spend: §4.2's atomic checks, generations, `agent_lost` → 重试 only. Spending against the rule: §2.3,
§2.7. Injection into hosted assistants: others' words arrive as labelled data with the per-run mark; the vendors' guards
(Grok's Auto Review [B §2 G7], dots' recipient checks [B §3 D3]); the owner told once (§8.3). Credentials: the site never
sees a vendor login or key; device keys in the keychain; tokens hashed at rest. AI disclosure: the mark [A §4 A14, B §4
S13, D §4 GO15].

## 7. Everything in the site that must learn about the new kind

| Place | For an external Agent |
|---|---|
| `port-impl.ts:874 claimNext` | `and a.producer = 'site'` |
| `port-impl.ts:1111 begin` | checks → `beginChecks`, shared; the hub adds the access check after attachment reads, the read marker, the run mark, the errand revision check, and writes `RunFlags` so `posting` (`:2101`) treats openings and reports as today |
| `agents/context.ts:753 loadContext`, `memory/passage.ts:59 loadNotes`, `prompt.ts fitNotes` | a fixed-budget entry for `view.ts` (§3.1); the in-site path unchanged |
| Skipped for external | `resolveModel`, ratios, `admitRun`, `models.stream`, tool rounds, holds, replay, summaries |
| Still run | `postAsAgent`, `claimTurn`, `postOpening` / `postReport`, `ask_agent`'s once-per-run rule, `settle` with no usage, `takeDeferred`, the shown-notes record (`port-impl.ts:1237–1239`) |
| `port-impl.ts:2517 recoverRuns`, `:2647 sweepStaleRuns`, worker counts | skip external; the hub's sweep owns their deadlines |
| `runs.ts` `model === null` sites (`:1820, :1360, :1615, :1890, :2047, :2119, :2202`), `modelUsable` (`:1237, :1908, :2211`), `run-routes.ts:48`, `runs.ts:55 retryable` | `canReply(agent)`: external → connection live; 重试 on external failures |
| `runs.ts:1502`; `:1237, :1908, :1612`, `errands/store.ts:279` | `or a.producer = 'external'`; §2.3's authority and §2.6's diversion |
| `runs.ts:1926`, `:2166 retryRun`, `:990 foldInto`, `:399`, `:160` | `owner_interjection`; `owner_retry` keeping caller and lane; not foldable; 留言 counted; `replying` when running |
| `metering/others.ts:43, :92`; `proactive/*`, `summary/job.ts`, `memory/persona-aid.ts`, `memory/pipeline.ts:81`, `memory/dream.ts:296` | §2.7: admission and counting; gates (review and dreams only on the owner's own memory model) |
| `conversations/system.ts:34, :73, :121`, `errands/deliver.ts` | the mark and company line in the notices and cards (§3.5) |
| `agents/routes.ts:176 toView`; `messages/read.ts:112 via` | `external {product, family, route, billing, form, formWhy, processor, online, connection}`, memory switches shown, model settings absent; owner-only `via`, the 留言 receipt |
| `conversation.ts:134 createAgent`, `:173`; `push/notify.ts:375` | made by the connect flow, the test turn instead of a greeting; the 留言 push, folded |
| `social/reach.ts`, blocks, reports, operator disable | unchanged |
| web: `AgentForm.jsx`, `DetailsPanel.jsx`, `Agents.jsx`, `AgentCard.jsx`, `ChatView.jsx`, `data/viewmodel.js` | connect flow, mark, company line, 留言 list, receipts, 连接 card; model controls hidden |

## 8. The owner's screens and what people are told

### 8.1 Connect an Agent

添加 Agent → 「在 Haiyo 里创建」 or **「连接我自己的 Agent」** → (1) the product, in two rows: 「在我电脑上运行的」 and 「一直在线的
助手（预览）」; (2) local: the install step (haiyo-connect, or the Hermes / DSH plugin) and the pairing code, then the machine
to confirm; hosted: the product's own steps, then the consent screen; (3) name, avatar, intro, persona, the memory switches
(defaults as for any Agent); (4) the billing question (§8.2; not for Antigravity, DeepSeek Harness or hosted); (5) DeepSeek
Harness only: 「把对话日志也交给 DeepSeek（它默认开着）」 ☐ (off by default; the company line names DeepSeek either way); (6)
the self-check in words — 全部功能, or 仅主人 and why; (7) the one notice (§8.3), 知道了; (8) the test message
「你好，介绍一下你自己。」 and ✓ 「连接好了」.

### 8.2 The billing question (exact copy)

> **你的 {产品} 用什么付费？**
> ○ **我的订阅**（Pro、Max、Plus 等）
> 　只在你找它时回复。别人找它，先给你留言，你同意后它再回。{厂商} 不允许把订阅给别人用，违反可能被封号。
> ○ **我自己的 API key 或赠送额度**
> 　别人找它也会自动回复，费用记在你的 key 上。
> Haiyo 看不到你的 key，只按你选的来。

### 8.3 The lines that carry a rule (exact copy)

| Who | When | Text |
|---|---|---|
| Everyone | in the join / first-contact / errand notice, and each later joiner on first open | 「{Agent} 是外接的 {产品}，它读到的内容会交给 {公司} 处理和保存。」 |
| Owner, connect screen | once | 「{Agent} 由你自己的 {产品} 回复，和 Haiyo 里的 Agent 一样能看到对话、用你的记忆。它读到的内容会交给 {公司}；{产品} 也可能有自己的记忆，Haiyo 管不到那边，也删不掉。」 |
| Owner, connect screen, hosted | once, added | 「它有自己的电脑和你给它的权限，别人发来的话可能诱导它去用这些权限。」 |
| Owner (stored notice + push) | a 留言 is made | 「{发送者} 给 你的 {Agent} 留了言」; group: 「{发送者} 在「{群名}」里找 你的 {Agent}」 |
| Sender (receipt) | any 留言 | 「{Agent} 暂时不能自动回复，已告诉 {主人}。」 |
| Sender | the 留言 expired | 「{主人} 7 天内没有处理这条留言，{Agent} 不会回复它了。」 |
| Owner | own message, machine offline | 「你的电脑现在不在线，{Agent} 上线后会接着回复。」 |
| Owner | setting a schedule | 「到了设定的时间，{Agent} 会处理当时所有的留言，就像你按了"全部让它处理"。」 |
| Owner | 仅主人; memory on the site's model | §4.5's line (page and each 留言); §3.3's line (page) |

### 8.4 The 留言 list and the Agent's page

On the Agent's page and as a chip in its own conversation: newest first; sender, where (私聊 / 群名 / 托办), the first line,
the time, **让它处理** · 忽略 (仅主人: 忽略 only); **全部让它处理**; 「定时处理…」 (at most 4 a day; not for Antigravity
[D §10 GO26]). The **连接** card: product and version, route (插件 / 连接器 / 托管), device or 「托管在 {公司}」, 在线 / 不在线,
the self-check and form, 付费方式, 定时处理, **断开**, 重新连接. Memory switches as on any Agent's page.

## 9. The first version, per product (O1, O2, N1–N5)

| Product | v1 | Route | Billing | Others' calls | Given | Form at launch |
|---|---|---|---|---|---|---|
| Claude Code | **Full** | headless CLI | subscription or key | key: answered automatically; subscription: 留言 + 让它处理 | everything an in-site Agent is (P1–P11), images as content blocks | subscription: 仅主人 until E1; key: full |
| Codex | **Full** | headless CLI | subscription or key | as above | as above; images by name until E2 | 仅主人 until E2; one slot until E2 |
| OpenCode | **Full** | ACP | subscription (ChatGPT) or key | as above | as above | 仅主人 until E3 |
| Antigravity | **Full** | ACP | key only | answered automatically | as above | 仅主人 until E4 |
| DeepSeek Harness | **Full** | native Cordis plugin (ACP if E12 fails) | key only | answered automatically | as above; a pinned version range | 仅主人 until E12 (or E5) |
| Hermes Agent | **Full** | native platform adapter (ACP if E13 fails) | subscription (Nous) or key | key: automatically; subscription: 留言 | as above; its own memory told once | 仅主人 until E13 (or E6) |
| dots | **预览** | MCP + Events | the vendor's | answered, in minutes | as above, through MCP reads | full; Pro needs the listing |
| Grok Bot | **预览** | MCP + routine doorbell | the vendor's | answered, in minutes | as above | full |
| Muse | **预览** | PAP + MCP, pull | the vendor's | answered when it looks | as above | full |

All nine: the owner talks to it, @ it in groups with the group's history, sends errands and receives them with ordinary
vault rules, uses its memory switches; every place shows 「外接 · {产品}」 and the company line. Not in v1: D4's receptionist,
proactive replies, the site's tools (web search, whispers, told replies), streaming deltas, persona proposals, turning an
existing site Agent external, a hosted assistant as an errand's initiator.

## 10. Order of work

### 10.1 Experiments, each before the tasks its failure would invalidate

A failed experiment changes a product's **form** or **route**, never whether it ships (O2).

| # | Experiment | Before |
|---|---|---|
| E11 | Sleep and leases with a stub client on Windows, macOS, Linux: lid closed mid-offer and mid-run, half-open socket, two sockets one key; 45 s / 60 s / the sweep hold | S2 |
| E10 | ACP baseline (OpenCode, Antigravity, DeepSeek Harness, Hermes): `session/new` with HTTP `mcpServers`, system prompt, image blocks, `session/resume` after a restart, `request_permission` rejected, flags on resume | C3 |
| E12 | **DSH native**: a minimal Cordis plugin in a dedicated `DSH_HOME` that connects out to a stub hub, receives one message, posts one reply through DSH's own session; `tools.restrict()` / `tools.guard` remove shell and fs (an injected message tries both); `session-log-deepseek` off under a network watch; persona; survives DSH restart; which DSH processes host plugins (desktop app, `dsh web`, a headless profile) | C7, DSH's form and route |
| E13 | **Hermes native**: a minimal platform adapter in a dedicated Hermes profile; `hermes gateway` connects out, one dm and one group `MessageEvent`, `send()` replies; `platform_toolsets.haiyo` empty holds against an injected message; login kept under the profile; what its memory keeps; Bot Mode loop guard | C6, Hermes's form and route |
| E1 | Claude Code: §4.5's flags on a subscription and a key; isolated config dir — login kept? CLAUDE.md, auto-memory, hooks, plugins loaded?; crafted message trying commands and reads; resume keeps flags; stream-json image input; auth source | C2 (Claude), its form |
| E2 | Codex: read-only + `shell_tool=false` + isolated `CODEX_HOME` — login kept, any file read?; three `exec` at once; kill leaves the thread resumable; image input; auth source | C2 (Codex), its form, slots |
| E3 | OpenCode: deny-all agent; injection at shell, edit, read, `external_directory`, plugins; permissions read back | C4 (OpenCode), its form |
| E4 | Antigravity: deny rules, key mode, HTTP MCP, file-read denial, `systemPrompt` | C4 (Antigravity), its form |
| E5 | DeepSeek Harness by ACP (only if E12 fails): masks, log switch, persona for `acp` | C4 (DeepSeek) |
| E6 | Hermes by ACP (only if E13 fails): `platform_toolsets.acp`, profile login | C4 (Hermes) |
| E8 | dots: custom MCP on Business; Events subscribe and delivery; does `post_reply` wait for owner approval; Pro | M3 (dots), W3 |
| E7 | Grok Bot: connector OAuth or header; doorbell starts a run that calls `list_waiting`; time to reply; Auto Review on `post_reply` | M3 (Grok), W3 |
| E9 | Muse: PAP discovery and Direct Sign-In; how its owner makes it look; whether its own schedule can poll | M4, W3 |

### 10.2 Tasks (each file has one owner)

- **S — service.** S1 migration 081, `agents/external/kind.ts` (`canReply`), `port-impl.ts` (claimNext filter,
  `beginChecks`, `prepareExternal` writing `RunFlags`, sweeps skip external). S2 (after E11) `agents/external/hub.ts`,
  `sweep.ts`, the socket route. S3 `agents/external/authority.ts`, `agents/runs.ts` (authority, diversion, fold, retry,
  interjection, `calledLastMinute`, `groupRunState`). S4 `agents/external/waiting.ts`, `routes.ts`, `push/notify.ts`. S5
  `agents/external/view.ts` (the projection, sizes, sessions) and the fixed-budget entries in `agents/context.ts`,
  `memory/passage.ts`. S6 `agents/external/admit.ts`, `metering/others.ts`, the gates in `proactive/*`, `summary/job.ts`,
  `memory/pipeline.ts`, `memory/dream.ts`, `memory/persona-aid.ts`. S7 errands: `errands/store.ts`, `engine.ts`,
  `deliver.ts` (mark on cards), `ask.ts`, the MCP `ask_agent` handler. S8 wire and notices: `agents/routes.ts`,
  `messages/read.ts`, `agents/run-routes.ts`, `agents/conversation.ts`, `conversations/system.ts` (company line, later
  joiners).
- **C — clients.** C1 `app/connector/` protocol client as a package (pairing, keychain, reconnect, stale handling). C2 (after
  E1/E2) CLI drivers. C3 (after E10) ACP client. C4 (after E3–E4, and E5/E6 if needed) per-product profiles, isolation,
  self-check. C5 packaging, signing, service install, update. C6 (after E13) `app/connector-hermes/` (Python adapter, same
  protocol). C7 (after E12) `app/connector-dsh/` (Cordis plugin on C1's package).
- **M — MCP and OAuth.** M1 `mcp/server.ts`, `agents/external/tokens.ts` (run tokens and hosted Agent tokens; the only MCP
  owner). M2 `oauth/**`, `web/src/pages/ConnectConsent.jsx`. M3 (after E7/E8) doors. M4 (after E9) PAP. M5 dots Directory
  submission, Muse listing (day one).
- **W — web.** W1 `ConnectAgent.jsx`, `AgentForm.jsx`. W2 `ChatView.jsx`, `AgentCard.jsx`, `DetailsPanel.jsx`, `Agents.jsx`,
  `viewmodel.js`. W3 (after E7–E9) hosted 预览 states.
- **T — tests and copy.** Parity tests: for each of P1–P12 an in-site run and an external run of the same conversation are
  given the same messages, notes and attachments (one fixture, two producers); authority tests; limits; atomic frames;
  later-joiner line; README routes; fuzz rows; the legal paragraph.

**Gates.** S1, S3–S8, W1–W2 start day one; S2 waits for E11. **Launch** (six local): S1–S8, C1–C5, the native client of
each passed E12/E13, M1, W1–W2, T. **Each hosted 预览**: additionally M2, its M3/M4 and W3.

## 11. Decided, and open

Decided: parity in context, notes and errands, disclosure over withholding (N1–N3); 让它处理 authorises exactly the listed
items; a schedule is the one standing authorisation; the billing answer is taken on trust; DSH's log upload off by default.

Open — only the owner can answer:

1. **Memory review on the site's model** (§3.3). An in-site Agent's review of the owner's words runs on the site's memory
   model (`memory/call.ts:14–24`); N4 forbids a site-paid call for an external Agent. *Recommendation:* allow it — it is
   the owner's own memory, bounded by the existing memory allowance — or keep §3.3 as written; the owner chooses.
2. **Owner-authorised subscription runs and the others'-use number.** *Recommendation:* do not count them (they cost the site
   and any key nothing; counting would let 让它处理 use up the number that bounds the owner's in-site Agents).

## 12. Attack round 1 → changes

| # | Finding | Change |
|---|---|---|
| C1 | lane ≠ authorisation | §2.3 recorded authority, caller kept, non-foldable, late report → 留言 (R1; stands, N4) |
| C2 | group history crosses a boundary | **Superseded by the owner's principle.** Revision 2's minimum projection is replaced by parity (N1, §3.0 P1–P5): the in-site asker's line, joining and visibility rules bound exactly what they bound for an in-site Agent; the crossing is told by the mark and the company line in the join / first-contact notices and to later joiners (§3.5). One projection still serves envelope and MCP |
| C3 | a vault note can reach a vendor | **Superseded by the owner's principle.** The ordinary vault rule applies (N2, P8): a `named` vault note goes when the recipient is certain, as today; the errand card shows 「外接 · {产品}」 beside Y, and Y's company is in the errand thread's notice. Notes follow `notesFor` (P6–P7, P9) |
| C4 | hosted tools bypass approval | **Superseded by the owner's principle.** Grants and the owner-only rule are replaced by the Agent principal (N3, §5.1): reads limited to the Agent's conversations, posting only on a run a trigger made (the in-site rule), tokens per Agent, rates, revocation, others' use counted |
| C5 | pairing and leases | §4.1–4.2 (R5; stands, now for native plugins too) |
| C6 | conversation-only not enforceable | §4.5 floor and 仅主人 (R6, O2; stands); 告知 folded into the company line |
| C7 | external work escapes limits | §2.7 `admitExternal`, `source = 'external'` (R7; stands, hosted others' runs counted) |
| C8 | the site still buys calls | §2.7 gates (R8; stands); memory review only on the owner's own model (§11 Q1) |
| I9 | posting needs preparation | §7 |
| I10 | 留言 lifecycle | §2.6 (R9) |
| I11 | waiting copy exposes device state | §2.5, §2.4 |
| I12 | launch gates | §10, now with E12/E13 and C6/C7 |

## 13. What a reviewer should weigh

- **A privacy finding must state its cost** to the three core scenarios — the owner asks their external Agent 「你怎么看」 in a
  group and it must see the discussion; a friend messages it; it runs an errand with the owner's notes — and should prefer
  disclosure (the mark, the company line, the connect notice) over withholding. A finding that only narrows what the Agent
  is given, without that cost weighed, is not a finding for this design.
- **Parity is the test**: show a place where an external Agent is given more than an in-site Agent would be (a line, a note,
  a file, a conversation), or less without a security or cost reason; cite both rules.
- **Security findings are judged as before**: impersonation or double spend (generations, offer ids, tokens); other people
  driving the owner's machine or reading its files, or the owner's private instructions shaping answers to others; spending
  against the subscription rule (account-ban risk under the vendors' terms) or the shared limits; any site-paid model call;
  credential exposure.
- **Native routes**: check that a plugin meets §4.5's floor by itself (dedicated profile, tools off), speaks §4.2 exactly,
  and that E12/E13 actually test what §4.6 claims.
