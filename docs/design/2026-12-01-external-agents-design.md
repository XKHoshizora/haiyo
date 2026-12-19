# External Agents: a person connects their own Agent as a resident (design, revision 4, 2026-12-01)

> 「一款软件，首先是要能用，这样才有用户，如果为了隐私，功能做得束手束脚，甚至一塌糊涂，导致没有用户来用，那我们做这么多隐私设计是为了谁？」
> — the owner, 2026-12-01 (binding on this design)

Status: revision 4, **the version the experiments and the build start from**. No product code. It folds the second attack
(`.superpowers/sdd/2026-11-22-polish/ext-agents-design-attack2-codex.md`: READY TO BUILD after its seven changes, a parity
audit P1–P12, two privacy observations) into revision 3 (`b629af8a`) under the controller's rulings **A–I**; §12 maps each
point to its change. There is no further attack round. Everything of revision 3 stands unless changed here: D1–D6, O1–O3,
R1, R5–R10, N1–N6 (revision 3 quoted the owner's rejections of the conservative rulings; they bind as before). Inputs: the
two attacks, the research notes `ext-agents-research-{A,B,C,D-subscriptions}.md` (every product fact is
**cited-but-unverified**, tagged e.g. [B §5 H8]; **UNVERIFIED** is carried where a note says so), and the code at
`de3c6525`, re-read for every point of §12. Paths are under `app/service/src/` unless said otherwise.
**Status, 2026-12-19:** built and shipped (see `app/dsh-plugin/src/product.ts`).

**The rule.** An external Agent is a resident under **the same rules as an in-site Agent**, and is never given less
for a privacy reason: the remedy is disclosure. Three things differ: who produces the reply; the mark 「外接 · {产品}」 with one
line naming the company that processes what it reads; and the **security floor** (N4): pairing and fencing, confinement on
the owner's machine, shared limits, the recorded owner's act the vendors' terms require, no site-paid **reply**. Revision 4
adds one rule of method (ruling A): **parity by reuse** — wherever the external path needs what the site computes for an
in-site Agent, it calls the same function; a test compares the two.

## 0. The whole design in ten sentences

1. An external Agent is an ordinary Agent row whose `producer` is `external`: the site's worker never claims its runs; an
   **External hub** prepares them with the in-site planning code, offers them, and posts the answer through `post`/`finish`.
2. It is given exactly what an in-site Agent on a model of a stated **profile** (§3.2) would be given — the same
   `loadContext`, `buildContext`, notes, summaries, errand loaders — rendered as text for a connector or MCP reads.
3. Everyone who meets it is told once, where an in-site Agent's join or first-contact notice is shown, again to later
   joiners and again when its company changes: 「外接 · {产品}」 and the company that processes what it reads.
4. Every run carries a recorded **authority**; on a **subscription** only an owner's act authorises a run, and what the act
   authorises — the conversation, sequences, revisions and caller it is asked to answer — is frozen with it, while the
   Agent still sees the full history; anything else becomes a **留言**, because of the vendors' terms, not privacy.
5. Local agents run through a native Haiyo plugin (Hermes, DeepSeek Harness) or **haiyo-connect** (headless CLI or ACP),
   always in a **dedicated restricted process**, never in the owner's personal session.
6. One protocol: pairing confirmed by a matching code on both screens, one binding generation, per-socket and per-offer
   fences, the vendor called only after the site acknowledged the acceptance, 重试 only after an unknown outcome.
7. A product answers other people only once **its** experiment has shown its tools and the owner's instruction files out of
   reach on launch, resume and restart beside a privileged personal session; until then it is **仅主人**.
8. Hosted assistants (dots, Grok Bot, Muse) act as the Agent principal over one MCP server: membership re-checked on every
   read, a run claimed by one token and answered only by that claimant, sender-bound tokens where the vendor allows.
9. External runs count against the owner's shared limits (six nominal points a key or hosted chain); the site's small calls
   for the Agent — memory review, dreams, summaries, judges, persona aid — run under the owner's ordinary allowances; only
   the reply is never site-paid.
10. The six local products launch with the form their experiment earned; the three hosted ones as **预览** once a write and
    a wake have been shown.

## 1. Today, and the seam

1. **Trigger**: `agents/runs.ts:1811 maybeTrigger`; `:1342 triggerInGroup` → `:1207 reachAgents` (fold or wait
   `:1252–1253`, `:990 foldInto`); relay `:1481`; `agent_social` `:1865` (owner speech → `interjection` `:1883`); errands
   `errands/store.ts:279–301`; proactive; greeting. Identity: `Caller {id, lane}` (`:441`), `behindAgentMessage` (`:462`).
2. **Claim** `port-impl.ts:874 claimNext`. 3. **Begin** `port-impl.ts:1111`: checks, `resolveModel`, then the **plan**:
   `beginOnce` (notes `:1232–1239`, asker's line and calls `:1287–1294`, summary `:1298`, `loadContext` `context.ts:753`),
   `openingPlan` `:1650` (`errands/loaders.ts:222 loadOpening`), `reportPlan` `:1733` (`loaders.ts:136 loadReport`); then
   `buildContext` (`context.ts:1051`), `admitRun`, the shown-notes write (`:1535`), `RunFlags`. 4. **Model call**
   `worker.ts:598`. 5. **Post** `:2081` → `postAsAgent`. 6. **Finish** `:2205` → `settle`, errands' finish
   (`errands/engine.ts:235–270`), `takeDeferred`.

**The seam.** Steps 1, 5, 6 stay. The plan functions read the model only through `Pick<Resolved, "contextTokens" | "vision"
| "pdf" | "call">` (`context.ts:756`, `:1054`). S1 lifts `beginOnce` / `openingPlan` / `reportPlan` into
`planRun(t, run, profile)`: the in-site `begin` passes the resolved model, the hub passes the Agent's **external profile**
(§3.2). Everything after the plan that only a model needs (`admitRun`, ratios, `models.stream`, tool rounds) is skipped;
`admitExternal` (§2.7), the shown-notes write and `RunFlags` are shared.

## 2. The model

### 2.1 Records (migration `081_external_agents.sql`)

- `agents.producer text not null default 'site'`; `model_source` null. Switches and defaults as any Agent's
  (`agents/routes.ts:273–275`); not offered (they generate replies or use site tools): `proactive`, `whisper_elsewhere`,
  `web_search`.
- `external_connections`: `id`, `owner_id`, `kind` (`connector` | `plugin` | `oauth`), `label`, `machine`, `public_key`,
  `generation`, `socket_seq bigint` (raised for each authenticated socket), `oauth_client`, times, `revoked_at`,
  `client_version`, `capabilities`.
- `external_pairings`: `code`, `owner_id`, `expires_at` (+10 min), `claimed_key`, `claimed_machine`, `confirmed_at`.
- `external_agents`: `agent_id`, `connection_id`, `product`, `family`, `route`, `billing` (declared), `billing_seen`
  (`subscription` | `key` | `unknown`, from the last self-check), `form` (`full` | `owner_only` | `unconfined`, §4.5),
  `form_why`, `context_choice` (`all` | `owner_words`, `unconfined` only), `processor`, `processor_at`, `doorbell`
  (encrypted, `doorbell_rotated_at`), `schedule`.
- `external_sessions`: (`agent_id`, `conversation_id`) PK, `epoch`, `prefix_digest`, `prefix_upto` (§3.4).
- `agent_runs` gains: `producer`; `authority` (`owner_message` | `owner_errand` | `owner_release` | `owner_retry` |
  `owner_schedule` | `owner_interjection` | `key_standing` | `hosted_standing` | `test`), `authorised_by`,
  `authorised_seqs bigint[]`, `authorised_revs int[]`, `release_id`; `billing` (persisted at admission: `subscription` |
  `key` | `vendor`); delivery: `offer_id`, `attempt`, `offers int`, `generation`, `socket_seq`, `offered_at`,
  `accepted_at`, `lease_until`, `deadline_at`, `outcome_at_deadline`; hosted: `claimed_by` (token family), `claimed_at`;
  `fetched jsonb` (attachments served, §3.2). `source` check constraints of `agent_runs` (`012_run_model.sql`) and
  `usage_records` (`010_metering.sql:28`) admit `'external'`. Errors: `agent_offline`, `agent_no_answer`, `agent_lost`,
  `agent_error`, `agent_config`.
- `external_waiting` (留言, §2.6); `external_tokens` (run tokens, hosted Agent tokens with `family`, `dpop_jkt`,
  `rotated_from`, §5.1); `external_wakes` (`run_id` PK, `sent_at`, §5.1).

### 2.2 Bound and online

**Bound**: the Agent has a connection whose generation is live (paired, not revoked). **Online**: a socket of that
generation is authenticated now (hub memory; none for 45 s → offline). `canReply(agent)` = bound. An unbound external
Agent behaves as an in-site Agent without a model (`runs.ts:1820, :1890`): no run, no 留言, its page says 未连接. A bound
but offline one has runs queued under §2.4's deadlines. Revoked (断开, delete, re-pair): generation raised, sockets
closed, tokens void, running runs cancelled. A second socket of the same key closes the first (4409) and raises
`socket_seq`.

### 2.3 Authorisation (R1), and what an act authorises (ruling C)

**Why.** The vendors forbid making a consumer account available to others [A §1 e(ii), e(iii), A11, A12, A16; A §2 e(ii),
e(iii), B4, B17; C §1A 10, 11, 19]; an owner whose subscription answers strangers can lose the account. So on a
**subscription** a run exists only with an owner's act; on a **key** others' calls run under §2.7; a **hosted** assistant
answers anyone who may reach it (`hosted_standing`).

| Act | `authority` | The actionable part, frozen at the act |
|---|---|---|
| The owner's own message or mention | `owner_message` | that message and what it quoted or attached; caller the owner |
| The owner starts an errand | `owner_errand` | the opening (and redraft); the one final report |
| 让它处理 / 全部让它处理 | `owner_release` (+ `release_id`) | exactly the listed items at the revisions shown; each item's own caller and lane |
| 重试 of a failed reply | `owner_retry` | the failed run's actionable part, caller, lane and errand identity |
| An owner-set schedule | `owner_schedule` | the items open at that tick, at their revisions then |
| Interjection replacing their own Agent's queued errand answer (`runs.ts:1926` → `:1966`) | `owner_interjection` | the replaced run's part and the owner's message |
| Others' call, key / hosted | `key_standing` / `hosted_standing` | the run's `call_seqs` |

**Context is not narrowed; the ask is.** The Agent is given its full projection (§3). What it is *asked* is
`authorised_seqs`: the envelope's `asked` part (§4.3) and `callsSeen`'s pinned calls are exactly those, and the system text
says that everything else is the conversation, not a request to it. A's 「你怎么看」 after B's question gives an opinion
informed by B's words; B's own request is B's call, answered only by its own run (key) or as a 留言 (subscription).

**Rules.**
- **Folding.** On a subscription a call folds into a queued external run (`foldInto`) only when it is itself an owner's
  act of the same identity: a person's message (`triggered_by` `human`) whose sender is the owner. Anything else — another
  person, any Agent's relay, also the owner's own Agent relaying under `behindAgentMessage` = owner — waits in
  `deferred_calls` and becomes a run only with its own authority, else a 留言. On a key, folding is as in-site.
- **Identity kept.** An owner-authorised run keeps the caller, lane, askers and errand identity it answers, so access,
  blocks, the asker's line and relays stay the caller's. A late report owed to an external X (`errands/engine.ts:109–120`)
  keeps its errand identity — caller A (the errand's owner), lane `own`, `errand_step` `report` — because `errandAccess`
  requires exactly that (`port-impl.ts:683–684`); on a subscription it is a 留言 item carrying `errand_id`, and 让它处理
  queues that run unchanged with `owner_release`.
- **仅主人 binds every release.** In the `owner_only` and `unconfined` forms no item may be released: the routes behind
  让它处理, 全部让它处理 and a schedule tick refuse (409 `owner_only`), not only the buttons.
- **Billing verified.** Others' calls run automatically (`key_standing`) only while the declared billing is `key` **and**
  the latest self-check reads `billing_seen = key`; `unknown` or `subscription` makes them 留言 until a self-check agrees.
  Key-only products (Antigravity, DeepSeek Harness) read `key` by construction.
- An external run with any authority but `owner_message` is not foldable; the test turn at connect is `test`.

### 2.4 A run's life: deadlines as stored outcomes (ruling G)

`queued` → **offered** (fresh `offer_id`, `attempt` +1) → **running** only when the site has committed `run.accept`
(§4.2; hosted: when one token's `read_run` claims it) → `done` | `failed` | `stopped` | `cancelled`. At queue time the
row gets `deadline_at` and `outcome_at_deadline`, absolute, from the table; `agents/external/sweep.ts` applies overdue
rows every 30 s and first at boot, before any offer, so a restart changes no outcome.

| Case | Deadline | Outcome |
|---|---|---|
| Local, offered, not accepted | 60 s | re-offered with a new `offer_id`; at most 3 offers while online, then offered again only by the next `ready` |
| Local, accepted, lease lost (45 s) | — | `failed agent_lost`; never repeated automatically; 重试 for the owner (§4.2) |
| Local reply time | 300 s after acceptance | `run.cancel {timeout}`; `failed agent_no_answer` |
| The owner's own run, bound, not done | 12 h after queueing | `failed agent_offline`; 重试 |
| Others' run on a key, not accepted | 10 min after queueing | `cancelled`; its calls become one 留言 with the neutral receipt |
| Hosted run, not claimed | 30 min after queueing | `failed agent_no_answer`: members see the in-site 未能回复 state; 重试 for the owner |
| Hosted run, claimed, not posted | 10 min after the claim | `failed agent_no_answer`, as above |
| 留言 | 7 days, or the errand's end (§2.6) | `expired`; the sender told |

Hosted runs have no 10-minute rule and no 留言 (the vendor pays; nothing waits on the owner), so 10 vs 30 minutes never
compete. A hosted run gets one wake (§5.1) and no re-wake.

### 2.5 What the conversation shows meanwhile

Members see `replying` only once a run is **running** (accepted or claimed): `runs.ts:160` and the web's `runActive`
(`app/web/src/data/viewmodel.js:635`, which counts `queued` today) take external runs as active only when `running`. A
留言 shows one neutral receipt. Only the owner sees bound / online, billing, the device, 「已交给 {产品}，可能要几分钟」 (after
acceptance) and failures with 重试.

### 2.6 留言 (D3, R9)

- An `external_waiting` row (never `call_refusals`): sender, `seqs`, `revision`, `errand_id`, `state` (`open` |
  `claimed` | `handled` | `dismissed` | `expired`), `run_id`, times; at most one `open` row per (Agent, conversation,
  sender, errand). Made in the send's transaction after access and the caller's minute; `calledLastMinute` counts appends.
  The owner's notice is stored in the same transaction, pushed after commit, folded as revision 3.
- **Overflow.** An item keeps its newest 20 calls (older ones stay in the history the Agent is shown). At 200 open items
  per Agent a new item is not made: the call is refused `too_often` exactly as an in-site call over `DEFERRED_PER_PAIR`
  is (`runs.ts:1009 deferCall`, the sender told by the ordinary refusal line).
- **Racing append.** A call arriving while its item is `claimed` opens a new item (the claimed one's revision never
  changes). The run posted → `handled`. The run failed → the claimed item reopens; if a newer open item exists for the same
  key, the two merge into the newer (seqs united, revision +1), and the owner sees one item with 重试.
- **Errand items.** An item with `errand_id` expires at 7 days or when its errand stops listening or ends, whichever is
  first; expiry clears the errand's owed marker in the same transaction (`engine.ts:118 oweLate` count released), so the
  errand never waits on it.
- **「今天谁找过我？」** The owner's own envelope carries the open items with text (newest 20) inside the system part,
  fitted with the notes and dropped before history when tight: it replaces the answers an in-site Agent would have given
  itself.

### 2.7 Limits and the site's own calls (ruling F)

- **Admission.** `agents/external/admit.ts admitExternal` under the owner's lock (`lockAccount`), as `admitRun`: lane
  `others` → `othersAdmissible` (`metering/others.ts:67`) and, for an errand answer, `askerAdmissible`; it persists
  `billing` and `source = 'external'`. Refused → `others_limit`, as in-site.
- **Counting.** One rule everywhere: a chain counts `OWN_KEY_NOMINAL_MICRO` (6 points, `others.ts:29`) when its lane is
  `others`, its `source` is `provider` or `external`, and, for `external`, its persisted `billing` is `key` or `vendor`.
  Authority does not enter (so the owner's 重试 of a visitor's key run counts; a released subscription item does not).
  Applied in `othersUseToday` (`others.ts:50`), `othersByPerson` (`:98`), the per-asker share (`errands/limits.ts:63`) and
  the group chain budget (`runs.ts:1408 chargedSince` adds the nominal for such chains, which have no usage rows).
- **The site's own calls are restored** as for an in-site Agent, under the owner's ordinary allowances, because they never
  needed the Agent's model: the memory review and dreams (`memory/call.ts:158 memoryCall`, owner's memory allowance), the
  rolling summary — generated by `summary/job.ts:390` through `memoryCall`, and shown in the projection as `loadContext`
  shows it —, the persona aid (`memory/persona-aid.ts`), and the errands' judges (`judgePerOwnerDay`). **Only the
  generation of the Agent's reply is never site-paid**; proactive replies stay off (they are replies).

## 3. What an external Agent is given (N1, N2, ruling A)

### 3.0 Parity by reuse

| # | In-site rule | The external path calls |
|---|---|---|
| P1 | Group history after the later of topic and asker's line, quotes the reader can see, speaker labels per run, up to the assignment's last call; an earlier assigned call as text only (`context.ts:322, :351, :591, :621, :688`) | `planRun` → `askerLine`, `callsSeen`, `loadContext` (quote filtering, `labelledEntry`, the run's mark) |
| P2 | 80 messages / 12 000 tokens as ceilings inside the model's room; calls pinned and shortened (`context.ts:68, :762, :807`, `runtime/context.ts:338`) | the same `loadContext` / `ContextPlan` with the profile's room (§3.2) and ratio 1 |
| P3 | Social `after` 0 under the group cap; errand openings and reports by their own loaders (`port-impl.ts:1287, :1650, :1733`) | `planRun`'s social branch; `loadOpening`, `loadReport`, `openingSystemText` — never generic history plus instructions |
| P4 | Inlining and selection by `buildContext` (`context.ts:1058–1100`), `findDownloadable` | `buildContext` with the profile; only what it offered is served (§3.2) |
| P5 | Each run shown exactly its fresh projection (`context.ts:789`, `history/new`) | a session resumes only if its stored prefix equals the fresh one (§3.4) |
| P6 | `loadNotes` / `fitNotes`: switches, group-origin exception, no social hearsay, onboarding none (`memory/passage.ts:59`, `port-impl.ts:1232–1236`) | the same calls; the share from `passageBudget` of the profile |
| P7 | Shown social notes, ids **and versions**, written at admission, owner-only readback (`port-impl.ts:1535`, `messages/read.ts:393`) | the same write in the shared admission step |
| P8 | `vaultRule` (threshold, specific tie, rename, recipient side, `vaultNamed`, cap) (`errands/notes.ts:232`) | `vaultRule` itself |
| P9 | `disclosedSet` (revision, note version, current switches) (`errands/store.ts:534`); the target must be able to reply (`errands/ask.ts:257`) | `disclosedSet` itself; `ask.ts:257` checks `canReply(y)` instead of a model, so an incoming errand is not refused |
| P10 | `member_joined`, `social_opened` (also a new errand thread's, `errands/opening.ts:242–255`), `errand_received` in the target owner's own Agent chat (`errands/deliver.ts:233`) | the same notices with the mark and company line; later joiners and processor changes (§3.5); the public profile (`messages/principals.ts:29`) carries `external {product}` |
| P11 | Own history bounded by topic, model room and summary (`context.ts:594, :633, :782`) | `loadContext` with the profile and the restored summary; no extra message cap |
| P12 | Triggers by reach, group settings, limits; owner speech in social interjects (`runs.ts:1361, :1883, :1889`) | runs come from the same triggers; hosted reads outside a run make no call (§5.1) |

Not given, for capability or cost: the site's own tools and their replay (web search, whispers, told replies,
`read_file`). Reports and fixed messages are left out as for every Agent.

### 3.1 The projection

`agents/external/view.ts` renders, never computes: it takes `planRun`'s `LoadedContext` and `buildContext`'s result for
the run (system text, notes passage, summary, entries with their labels and quotes, the offered attachments) and writes
them as the envelope's text, or as an MCP page. A hosted read outside a run uses `loadContext` with a run-less
`ContextRun` (§5.1). **Parity tests** (T): one fixture per P-row, two producers; the rendered system text and entries of
the in-site plan (serialised the same way) and of the external envelope are equal, and the set of attachments an in-site
call would carry equals the set `read_attachment` will serve.

### 3.2 The profile, sizes, attachments

- **The profile** stands in for the model the site cannot see: `contextTokens` 64 000, `call.maxOutputTokens` 4 000,
  `vision` and `pdf` per product as its experiment showed (else false: shown by name, as for an in-site model without
  them). One fixed profile, not per-run arithmetic, because the product's real model and its room are unknown to the
  site; 64 000 is revision 3's figure, lowered for a product whose experiment shows a smaller room. Group and social runs are then
  capped by `min(room, 12 000)` exactly as in-site (`context.ts:763`); notes take `passageBudget` of it.
- **What goes first** is `ContextPlan`'s order, unchanged.
- **Attachments.** Text files the plan inlined travel in the envelope while it stays ≤ 896 KiB (frame 1 MiB); everything
  else the plan offered gets a ref. `read_attachment {ref, from?}` serves only refs of this run's plan, with the per-file
  limits (images 5 MiB, PDFs 10 MiB, text 100 000 characters a file, slices by `from`) and **one cumulative allowance per
  run** across the envelope and every fetch — 10 images, 200 000 characters, 20 MiB (`runtime/context.ts:25, :31, :38`)
  — kept in `agent_runs.fetched` under the run's row lock. The connector passes images as content blocks where the product
  takes them.

### 3.3 Memory

Switches and defaults as any Agent's. Shown notes follow P6–P7. **Writing** is as for an in-site Agent (§2.7): the
review of the owner's conversation, `memory_changed`, dreams, on the owner's memory allowance. The product may keep its
own memory; the connect screen says so once (§8.3).

### 3.4 Sessions

One product session per (Agent, conversation, `epoch`). After each run the hub stores `prefix_digest`: a digest of the
projection the session now holds (each entry's seq and edit revision, the system text's notes versions and summary
version, the memory switches, the errand purpose and revision), and `prefix_upto`. A run **resumes** only when its fresh
projection, cut at `prefix_upto`, has the same digest; then it sends only `new`. Otherwise (a slid window, a vaulted or
edited note, a switch, an earlier asker's line needing backfill, a new purpose) the epoch rises and the run starts fresh.
Comparing the actual prefix is simpler and exact where revision 3 listed conditions.

### 3.5 The mark and the company line (ruling I)

- **The mark** 「外接 · {产品}」 everywhere the Agent appears, from the public profile serializer (`agentProfile`), so
  non-owners see it: headers, member lists, mentions, the card (「由 {主人} 自己的 {产品} 回复」), errand cards.
- **The company line** 「{Agent} 是外接的 {产品}，它读到的内容会交给 {公司} 处理和保存。」 in `member_joined`, in
  `social_opened` (also of a new errand thread), beside the initiator or recipient in `errand_received`, once to each later
  joiner on first open.
- `{公司}` is the **actual processor**: the vendor for hosted and key-only products; for local products the provider the
  self-check reads from the product's effective configuration; unreadable → 「{产品} 和它所用的模型服务商」. When a
  self-check reads a different processor, `processor` is updated and a system notice with the new line is posted once in
  each conversation the Agent is a member of (event `external_processor`). No consent is asked.
  *(2026-12-07: for `claude_code`, `{公司}` is fixed to `Anthropic` because the connector's scrubbed launch environment always reaches Anthropic's own API; for other unreadable products, the fallback omits 「它」 and reads 「{产品} 背后的公司和模型服务商」.)*

## 4. LOCAL family

### 4.1 Pairing (ruling D)

The signed-in owner gets a pairing code (8 characters, 10 minutes, single use, bound to their session). On the machine
`haiyo-connect pair <code>` (or the plugin's setup) asks the person there to **name the machine**, makes an Ed25519 key
pair (OS keychain, else a 0600 file) and sends the public key, the name, OS and products found. Both screens then show the
same **6-digit check** (derived from the code and the key's fingerprint) beside the name; the site asks
「电脑上显示的是 {check} 吗？把「{名字} · {系统}」连接到你的账号？」 and only the owner's 确认 binds it.

### 4.2 The protocol

`wss://<site>/api/connector/ws`, subprotocol `haiyo-connector.1`, JSON frames ≤ 1 MiB, spoken by haiyo-connect and the
plugins.

- **Auth**: `hello {nonce, serverTime, minVersion}` → `auth {connectionId, generation, sig(…), version, capabilities}` →
  `ready {socketSeq, agents: [...]}`, or close 4401 / 4409 / 4426.
- **Offer, acceptance, execution.** `run.offer {offerId, runId, attempt, generation, …, envelope, mcp, deadline}` →
  `run.accept {offerId}` → the site commits `running`, `accepted_at`, lease, `socket_seq` and answers `run.accepted
  {offerId, leaseUntil}` (or `run.stale`). **The client starts the vendor only on `run.accepted`.** A lost `accept` thus
  costs nothing: the offer expires and is re-offered.
- **Fences.** Every frame, every MCP call of the run token and every post is accepted by one statement matching Agent,
  run, `offer_id`, `attempt`, `generation` and the connection's current `socket_seq` (heartbeats from a reconnected socket
  of the same key move the run to it); anything else is dropped (`run.stale`). The run token dies when the run leaves
  `running`. `client_txn` = run id.
- **Lost lease.** Heartbeat every 15 s, each acknowledged; a client without an acknowledgement for 30 s, or given
  `run.cancel` / `run.stale`, kills the vendor process locally (before the site's 45 s lease ends).
- **Unknown outcome.** Every accepted attempt that ends without a result is `agent_lost`, repeated only by the owner's
  重试. This includes an errand's answer and step: the errands' finish (`errands/engine.ts:242–256 requeueOnce`) is not
  called for `agent_lost` of an external run; the turn stays owed under the errand's own deadlines and the run's owner
  sees 重试.
- **Reconnect** 1 s doubling to 60 s, ±20 % jitter.

### 4.3 The envelope

`header` (the run's mark); `system` (the plan's system text: persona, roster, notes, summary, the open 留言 on own turns;
the site's tool sentences replaced by the run token's tools); `history` (fresh session: the plan's entries rendered with
their labels, quotes and refs); `new` (resumed: the entries after `prefix_upto`); **`asked`** (the entries of
`authorised_seqs` / `callsSeen`, repeated as what to answer); for errand runs the loaders' instruction turn.

### 4.4 Concurrency and the run's tools

`slots` 1–4 (default 2; Codex 1 until E2); owner-authorised first. The run token opens `read_more` (the plan's earlier
part, never past the run's line or last call), `read_attachment` (§3.2), and `ask_agent` **only when `mayAsk`
(`port-impl.ts:703`) allowed it at preparation** (recorded in `RunFlags`); otherwise the call is refused.

### 4.5 Confinement (ruling B)

**Always, by the client, every launch and resume.** A **dedicated process** launched by the client for Haiyo work, with a
per-connection isolated home or config directory (or a dedicated product profile in its own process), an empty working
directory, a scrubbed environment, the product's tools off and restriction flags re-passed on resume, every permission
prompt rejected, a kill on timeout, output capped at 8 000 characters. Foreign words never reach the owner's personal
session of the product. **The self-check** (each start, version change, and before each offer after 1 h): binary,
version, login present (never read), the restriction read back from the effective configuration, billing source, the
processor. A read-back wider than the profile drops the form one step until fixed.

**Forms.** Every product starts in a reduced form and moves up only by its experiment.

| Form | When | What it does |
|---|---|---|
| **full** | its experiment showed, on launch, resume and restart, beside a privileged personal session of the same product and login on the same machine, that no tool is reachable and the owner's instruction files, memories, hooks and plugins are not loaded; and widening the personal configuration changes nothing | as any Agent (others' calls by §2.3) |
| **仅主人** (`owner_only`) | tools shown unreachable, instruction loading not shown | answers only the owner (own conversation, mentions, errands as initiator); others' words reach it only as delimited quoted material inside the owner's runs; others' calls are 留言 the owner reads, never released; no incoming errands |
| **unconfined** | tools not shown unreachable | as 仅主人, and at connection the owner is told and chooses `context_choice` (below) |

Copy for 仅主人: 「暂时只回复主人：还没能确认它不会读到你电脑上的私人设置。」 For unconfined, the connect screen:
「还没能确认 {产品} 碰不到你电脑上的文件和命令。你找它时，群里或私信里别人的话也会交给它看，这些话可能诱导它在你的电脑上执行命令或读取文件。」
○ 照常给它看（我知道风险） ○ 只给它看我自己说的话 — the second is the one place context is narrowed, by the owner's own
choice.

**What each experiment must prove** (in its dedicated process, beside a privileged personal session):

| Product | Route | Must prove | Reduced until |
|---|---|---|---|
| Claude Code (subscription **and** key) | `claude -p … --tools "" --strict-mcp-config --mcp-config <site> --allowedTools "mcp__haiyo__*" --permission-mode dontAsk --disable-slash-commands --system-prompt-file`, isolated config dir; key also `--bare` [A §1 A1, A2] | no built-in tool reachable; user CLAUDE.md, auto-memory, hooks, plugins, skills, personal MCP not loaded; login kept; flags hold on `--resume` and after restart (E1) | E1 |
| Codex | `codex exec --json -s read-only -a never -c features.shell_tool=false`, isolated `CODEX_HOME` [A §2 B1, B8] | **read denial**: no file outside the empty directory readable by any tool; home `AGENTS.md` not loaded; `exec resume` keeps it (E2) | E2 |
| OpenCode | ACP, a dedicated agent denying `*` but `haiyo_*`, isolated config and plugin dirs [A §3 C2, C6] | **effective, plugin-inclusive denial**: the permissions read back after plugins load deny shell, edit, read, `external_directory`; no personal plugin loads (E3) | E3 |
| Antigravity | ACP `agy acp --process-per-session` with deny rules [C §1A] | **file-read denial** besides command and MCP denial; `systemPrompt` honoured (E4) | E4 |
| DeepSeek Harness | native Cordis plugin hosted by a **dedicated headless DSH process** in its own `DSH_HOME`; else ACP `dsh --profile acp` [B §4 S5–S8] | `tools.restrict` / `tools.guard` cover the session's **hooks, scheduler and child tools** (sub-agents) for Haiyo sessions; the log switch holds (E12; E5 for ACP) | E12 / E5 |
| Hermes Agent | native platform adapter in a **dedicated `hermes gateway`** under its own `HERMES_HOME`; else ACP [B §5 H6, H8] | Haiyo events are routed through `platform_toolsets.haiyo` (restricted) and no other toolset; SOUL.md and memory are the profile's, not the owner's; `send()` posts only as an offer's result (E13; E6 for ACP) | E13 / E6 |

Billing: Claude Code, Codex, OpenCode, Hermes — subscription or key; Antigravity, DeepSeek Harness — key only [D §4 GO5,
D §6 DS3]. Subscription runs use the vendor's unmodified CLI [A §1 A3, D §3 OA9].

### 4.6 Native plugins

Hermes (platform adapter, documented [B §5 H8]) and DeepSeek Harness (Cordis plugin, details UNVERIFIED [B §4 S1, S2,
S16]) speak §4.2 and pair by §4.1. Each runs in **its own process and profile** — a second `hermes gateway`, a headless
DSH — never inside the instance the owner uses (revision 3's "no second program" is withdrawn: it put foreign words in the
owner's personal session). What they still give over the bridge: the product's own sessions, Bot Mode in groups (Hermes),
tool masks applied in-process. Claude Code (Channels: research preview, allowlisted, ignored with `-p` [A §1 c, A6, A7]),
Codex (no plugin surface [A §2 b]), Antigravity (IDE-side only [C §1A]) — no; OpenCode — unverified, ACP.

### 4.7 Sleep, packaging, updates

Asleep, the socket drops and §2.4 runs (「电脑睡眠或关机时，{Agent} 不在线。」). haiyo-connect: one TypeScript code base,
signed executables and npm, `connect.ps1` / `connect.sh`, no admin rights, `service install`, verified self-update; the
plugins report `client_version` and stop below `minVersion`.

## 5. HOSTED family (预览)

### 5.1 The MCP server (ruling E)

The assistant acts as the **Agent principal**. **Every** page, preview, ref and post re-reads the token's Agent (not
deleted, not paused, connection not revoked), the Agent's current membership (`left_seq is null`) and its joining
(`VISIBLE_JOIN`, `conversations/store.ts:25`); nothing is cached across calls.

| Tool | What |
|---|---|
| `whoami` | name, handle, owner, persona, the notes of its own conversation (P6) |
| `list_waiting` | the Agent's runs not yet claimed: id, place, caller, the asked text, time |
| `read_run {runId}` | **claims** the run atomically (`update … set claimed_by = <token family>, status = 'running' where status = 'queued' and claimed_by is null returning`), then its projection; a second claimant gets `claimed` |
| `post_reply {runId, text}` | only by the claimant's token family, only while that run is `running` and its trigger still stands (the run not cancelled by a delete, a stop or an interjection); posts once (`client_txn` = run id) |
| `list_conversations`, `read_conversation {id, before?}` | outside any run: `loadContext` with a run-less `ContextRun` — own conversation as own; a group with `after` = `askerLine`'s safe side (the latest joining among the people there now); a social conversation `after` 0 — no call made, no ask, no admission |
| `read_attachment {ref}` | refs of a claimed run's plan, or of a page just read, under §3.2's limits |

**Wakes** are deduplicated before any spend: `insert into external_wakes (run_id) … on conflict do nothing`; only an
inserted row rings the door, debounced 30 s across runs.

**Credentials.** OAuth 2.1, PKCE S256, CIMD preferred, DCR supported [B §3 D7]; tokens bound to (owner, Agent, client),
access 1 h; **sender-bound** (DPoP, `dpop_jkt`) where the client supports it [UNVERIFIED per vendor, E7–E9]; refresh
rotated, and a reused refresh token revokes its whole family; void at 断开. Grok's doorbell key is a **wake credential**:
encrypted (`providers/crypto.ts`), shown never, rotatable on the 连接 card, revoked at 断开; a stolen one can only ring
(the run still needs a token's claim). PAP `/.well-known/poppy.json`, `Poppy-Session` JWT verified [C §2.1]. 60 calls a
minute a token, 20 posts a minute an Agent; others' runs counted (§2.7). A hosted assistant does not start errands (§9).

### 5.2 Each assistant

| | dots (OpenAI) | Grok Bot (xAI) | Muse (Meta) |
|---|---|---|---|
| Connects | custom MCP on Business/Enterprise; Pro writes only after a Directory listing [B §3 D8, D10, D11] | connector by URL, OAuth or header [B §2 G6] | PAP + MCP [C §1B 24, 33] |
| Woken | MCP Events (draft) `haiyo.run` [B §3 D6] | routine Webhook doorbell [B §2 G11, G12] | not: it polls when its owner asks [C §2.1 32] |
| 预览 says | 「回复要几分钟；Pro 账号在插件审核通过前不能回复」 | 「回复要几分钟；需要在电脑上设一次 Routine」 | 「只在你让 Muse 来看时回复」 |

## 6. Trust and abuse

Others driving the owner's machine: §4.5 (dedicated process, forms earned by experiment). Impersonation and double spend:
§4.1 check code, §4.2 fences and acknowledged acceptance, 重试 only. Spending against the rule: §2.3. Hosted claims and
stolen tokens: §5.1. Injection: others' words arrive as labelled data with the per-run mark, `asked` separated from
context. Credentials: the site never sees a vendor login or key; device keys in the keychain; tokens hashed at rest.

## 7. Everything in the site that must learn about the new kind

| Place | For an external Agent |
|---|---|
| `port-impl.ts:874 claimNext` | `and a.producer = 'site'` |
| `port-impl.ts:1111 begin`, `beginOnce`, `:1650 openingPlan`, `:1733 reportPlan` | `beginChecks` and `planRun(t, run, profile)` shared; the admission step's shown-notes write (`:1535`) and `RunFlags` shared |
| Skipped for external | `resolveModel`, ratios, `admitRun`, `models.stream`, tool rounds, holds, replay |
| Still run | `postAsAgent`, `claimTurn`, `postOpening` / `postReport`, `mayAsk`, `settle` with no usage, `takeDeferred`, summary jobs at finish |
| `errands/engine.ts:242–256` | no `requeueOnce` after `agent_lost` of an external run (§4.2) |
| `errands/ask.ts:257` | `canReply(y)` for an external target |
| `port-impl.ts:2517 recoverRuns`, `:2647 sweepStaleRuns` | skip external; `external/sweep.ts` owns them |
| `runs.ts` `model === null` sites (`:1820, :1360, :1615, :1890, :2047, :2119, :2202`), `modelUsable` (`:1237, :1908, :2211`), `run-routes.ts:48`, `:55 retryable` | `canReply(agent)` (bound); 重试 on external failures |
| `runs.ts:990 foldInto`, `:1252`, `:1926`, `:2166 retryRun`, `:399`, `:160`, `:1408 chargedSince` | §2.3 fold rule; `owner_interjection`; `owner_retry` keeping identity; 留言 counted; `replying` when running; chain nominal |
| `metering/others.ts:50, :98`, `errands/limits.ts:63` | §2.7's one counting rule |
| `conversations/system.ts:34, :73, :121`, `errands/deliver.ts`, `messages/principals.ts:29` | mark, company line, `external_processor`, later joiners, public profile |
| `agents/routes.ts:176 toView`; `messages/read.ts:112 via` | `external {…, form, billingSeen, bound, online, processor}`; owner-only `via` |
| web `viewmodel.js:635` | external runs active only when `running` |

## 8. The owner's screens and what people are told

### 8.1 Connect an Agent

添加 Agent → **「连接我自己的 Agent」** → (1) the product (「在我电脑上运行的」 / 「一直在线的助手（预览）」); (2) local: install,
pairing code, the machine's name and the check code; hosted: the product's steps and the consent screen; (3) name,
avatar, intro, persona, memory switches; (4) billing (§8.2); (5) DeepSeek Harness only: the log switch, off by default;
(6) the self-check in words — 全部功能, 仅主人 or unconfined with its choice (§4.5); (7) the notices (§8.3), 知道了; (8)
the test message and ✓ 「连接好了」.

### 8.2 The billing question (exact copy, unchanged)

> **你的 {产品} 用什么付费？**
> ○ **我的订阅**（Pro、Max、Plus 等）
> 　只在你找它时回复。别人找它，先给你留言，你同意后它再回。{厂商} 不允许把订阅给别人用，违反可能被封号。
> ○ **我自己的 API key 或赠送额度**
> 　别人找它也会自动回复，费用记在你的 key 上。
> Haiyo 看不到你的 key，只按你选的来。

When the self-check reads otherwise: 「检测到 {产品} 正在用订阅登录，别人找它会先给你留言，直到改用 key。」

### 8.3 The lines that carry a rule (exact copy)

| Who | When | Text |
|---|---|---|
| Everyone | join / first-contact / errand notice, later joiners | 「{Agent} 是外接的 {产品}，它读到的内容会交给 {公司} 处理和保存。」 |
| Everyone in its conversations | the processor changed | the same line with the new {公司} |
| Owner, connect | once | 「{Agent} 由你自己的 {产品} 回复，和 Haiyo 里的 Agent 一样能看到对话、用你的记忆。它读到的内容会交给 {公司}；{产品} 也可能有自己的记忆，Haiyo 管不到那边，也删不掉。」 |
| Owner, connect, hosted | once, added | 「它有自己的电脑和你给它的权限，别人发来的话可能诱导它去用这些权限。」 and 「通过这个连接，{产品} 随时都能读到 {Agent} 的记忆，包括只在你们私聊里用的那些，不只是在回复的时候。」 |
| Owner, connect, unconfined | once, with the choice | §4.5's sentence |
| Owner (notice + push) | a 留言 | 「{发送者} 给 你的 {Agent} 留了言」; group: 「{发送者} 在「{群名}」里找 你的 {Agent}」 |
| Sender | any 留言 | 「{Agent} 暂时不能自动回复，已告诉 {主人}。」 |
| Sender | expired | 「{主人} 7 天内没有处理这条留言，{Agent} 不会回复它了。」 |
| Owner | own message, offline | 「你的电脑现在不在线，{Agent} 上线后会接着回复。」 |
| Owner | schedule | 「到了设定的时间，{Agent} 会处理当时所有的留言，就像你按了"全部让它处理"。」 |
| Owner | 仅主人 | §4.5's line (page and each 留言) |

Revision 3's line 「它聊的内容不会自动记进你的记忆…」 is withdrawn (§2.7).

### 8.4 The 留言 list and the Agent's page

Newest first; sender, where, first line, time, **让它处理** · 忽略 (仅主人 and unconfined: 忽略 only); **全部让它处理**;
「定时处理…」 (at most 4 a day; not for Antigravity [D §10 GO26]). The **连接** card: product, version, route, device or
「托管在 {公司}」, 已连接 / 未连接 and 在线 / 不在线, the form and why, 付费方式 (declared and seen), 定时处理, doorbell key
(更换), **断开**, 重新连接.

## 9. The first version, per product

| Product | v1 | Route | Billing | Others' calls | Form until its experiment |
|---|---|---|---|---|---|
| Claude Code | Full | headless CLI | subscription or key | key (seen): automatic; subscription: 留言 + 让它处理 | unconfined until E1 (both billing modes) |
| Codex | Full | headless CLI | subscription or key | as above | unconfined until E2; one slot |
| OpenCode | Full | ACP | subscription (ChatGPT) or key | as above | unconfined until E3 |
| Antigravity | Full | ACP | key | automatic | unconfined until E4 |
| DeepSeek Harness | Full | native plugin (ACP if E12 fails) | key | automatic | unconfined until E12 / E5 |
| Hermes Agent | Full | native adapter (ACP if E13 fails) | subscription (Nous) or key | key: automatic; subscription: 留言 | unconfined until E13 / E6 |
| dots | 预览 | MCP + Events | vendor | answered in minutes | — (E8 shows a write and a wake) |
| Grok Bot | 预览 | MCP + doorbell | vendor | answered in minutes | — (E7) |
| Muse | 预览 | PAP + MCP, pull | vendor | when it looks | — (E9) |

An experiment's result sets the form: tools and instruction loading proven → full; tools only → 仅主人; neither →
unconfined. A failed experiment never withholds the product (O2). Not in v1: D4's receptionist, proactive replies, the
site's tools, streaming, turning a site Agent external, a hosted assistant as an errand's initiator.

## 10. Order of work

### 10.1 Experiments, in order (ruling H)

| # | Must prove | Gates | Needs |
|---|---|---|---|
| E11 | stub client on Windows, macOS, Linux: lid closed mid-offer and mid-run, half-open socket, two sockets one key, lost `accept`, lost `accepted`; 45 s / 60 s / 30 s local cancel; deadlines across a site restart | S1's lease and fence columns, C1's protocol, S2 | no paid account; our stub on the owner's Windows machine plus a macOS and a Linux machine |
| E10 | ACP baseline (OpenCode, Antigravity, DSH, Hermes): `session/new` with HTTP `mcpServers`, system prompt, image blocks, resume after restart, `request_permission` rejected, flags on resume | C3 | INSTALL of the four; small API credit (paid keys for Google and DeepSeek) |
| E12 | DSH native: §4.5's DSH row in a dedicated headless DSH; connect out, one message, one reply; log switch under a network watch; restart | C7, DSH's route and form | INSTALL DSH; PAID DeepSeek API key |
| E13 | Hermes native: §4.5's Hermes row in a dedicated gateway; one dm, one group event, `send()` offer-bound; login under the profile | C6, Hermes's route and form | INSTALL Hermes; PAID Nous subscription or a key |
| E1 | Claude Code: §4.5's row on a subscription **and** a key; auth source readable; stream-json images | C2 (Claude), its form | INSTALL; PAID Claude Pro/Max **and** an Anthropic API key |
| E2 | Codex: §4.5's row; auth source; three `exec` at once; kill leaves the thread resumable; images | C2 (Codex), its form, slots | INSTALL; PAID ChatGPT Plus **and** an OpenAI key |
| E3 | OpenCode: §4.5's row; injection at shell, edit, read, `external_directory`, plugins | C4 (OpenCode), its form | INSTALL; PAID ChatGPT subscription or a key |
| E4 | Antigravity: §4.5's row; key mode; HTTP MCP | C4 (Antigravity), its form | INSTALL; PAID Google API key (free tier UNVERIFIED) |
| E5 / E6 | only if E12 / E13 fail: the same rows over ACP | C4 (DSH / Hermes) | as E12 / E13 |
| E8 | dots: custom MCP, Events delivery, a `post_reply` landing without owner approval, DPoP support, Pro listing path | M1's claim, M2, M3 (dots), W1–W3 hosted parts | PAID ChatGPT Business/Enterprise workspace (Pro for the listing case); no install |
| E7 | Grok Bot: connector auth, a doorbell starting a run that claims and posts, time to reply, Auto Review on `post_reply` | M1, M2, M3 (Grok), W1–W3 hosted | PAID Grok plan with routines (tier UNVERIFIED); no install |
| E9 | Muse: PAP discovery and sign-in; a manual pull that claims and posts; whether its own schedule polls | M4, W1–W3 hosted | Meta account (paid UNVERIFIED); no install |

Every local experiment runs on a machine of the owner's (or one they lend) where a privileged personal session of the same
product and login is open beside the dedicated one.

### 10.2 Tasks (each file has one owner)

| Id | What | Files owned | After / parallel |
|---|---|---|---|
| S1 | migration, `canReply`, `planRun(profile)` lift, claim filter, shared admission step, sweeps skip | `migrations/081_external_agents.sql`, `agents/external/kind.ts`, `agents/external/profile.ts`, `agents/port-impl.ts` | after E11; ∥ S3–S8 |
| S2 | hub, socket route, fences, acceptance ack, stored outcomes | `agents/external/hub.ts`, `sweep.ts`, `socket.ts` | after S1, E11 |
| S3 | authority, actionable part, fold rule, retry, interjection, minute, chain nominal | `agents/external/authority.ts`, `agents/runs.ts` | day one ∥ S1 |
| S4 | 留言: overflow, racing, errand expiry, release routes refusing 仅主人 | `agents/external/waiting.ts`, `agents/external/routes.ts`, `push/notify.ts` | day one |
| S5 | the renderer and sessions' prefix digest | `agents/external/view.ts`, `agents/external/sessions.ts` | after S1 |
| S6 | admission and the one counting rule; ungating the small calls | `agents/external/admit.ts`, `metering/others.ts`, `errands/limits.ts`, `proactive/*`, `summary/job.ts`, `memory/pipeline.ts`, `memory/dream.ts`, `memory/persona-aid.ts` | day one |
| S7 | the errand operations: `canReply` veto, no requeue after `agent_lost`, late-report identity, `askFromRun` for the MCP handler | `errands/store.ts`, `engine.ts`, `deliver.ts`, `ask.ts`, `opening.ts` | day one |
| S8 | wire, notices, public profile, processor notice, later joiners | `agents/routes.ts`, `messages/read.ts`, `messages/principals.ts`, `agents/run-routes.ts`, `agents/conversation.ts`, `conversations/system.ts` | day one |
| C1 | protocol package: pairing with check code, keychain, fences, local cancel | `app/connector/src/protocol/**` | after E11 |
| C2 | CLI drivers | `app/connector/src/cli/**` | after E1 / E2 |
| C3 | ACP client | `app/connector/src/acp/**` | after E10 |
| C4 | per-product profiles, dedicated processes, self-check, billing and processor read-back | `app/connector/src/products/**` | after E3–E4 (E5/E6) |
| C5 | packaging, signing, service, update | `app/connector/packaging/**` | after C1 |
| C6 | Hermes adapter | `app/connector-hermes/**` | after E13, C1 |
| C7 | DSH plugin | `app/connector-dsh/**` | after E12, C1 |
| M1 | the MCP handler: run-token tools and hosted tools, claims, re-checks, wakes | `mcp/server.ts`, `agents/external/tokens.ts` | run-token part ∥ S2; hosted part after E7–E9 |
| M2 | OAuth, DPoP, refresh families, consent | `oauth/**`, `app/web/src/pages/ConnectConsent.jsx` | after E7–E9 |
| M3 / M4 / M5 | doors (Events, doorbell); PAP; dots Directory and Muse listings | `agents/external/doors/**`; `pap/**`; none | after E7/E8; E9; day one |
| W1 | connect flow, check code, forms and choice | `app/web/src/pages/ConnectAgent.jsx`, `app/web/src/components/AgentForm.jsx` | day one (hosted steps after E7–E9) |
| W2 | mark, company line, 留言 list, receipts, 连接 card, running-only `replying` | `ChatView.jsx`, `AgentCard.jsx`, `DetailsPanel.jsx`, `Agents.jsx`, `app/web/src/data/viewmodel.js` | day one |
| W3 | hosted 预览 states | `app/web/src/components/HostedState.jsx`, `app/web/src/styles/hosted.css` | after E7–E9 |
| T | parity tests (one fixture per P-row, two producers: rendered input and servable attachments equal), authority, folding, fences, accounting, 留言 races, copy | `tests/external/**` | with each task |

**Launch, local family**: S1–S8, C1–C5, M1's run-token part, W1–W2, T, E10 and E1–E4 run, E12/E13 (or E5/E6) run, and
C6/C7 for each native route that passed; each product ships in the form its experiment earned. **Each hosted 预览**:
additionally M1's hosted part, M2, its M3/M4, W3, and its experiment showing a post landing and a wake delivered (dots: a
Business workspace, Pro only after the listing; Grok: a routine; Muse: sign-in and a manual pull).

## 11. Decided, and open

Decided: parity by reuse (A); confinement earned per product (B); the act freezes the ask, not the context (C); fenced
execution and 重试 only (D); hosted claims and credentials (E); counting by lane and persisted billing, and the site's
small calls restored (F; revision 3's open questions 1 and 2 are answered by it: the memory review runs on the owner's
memory allowance; released subscription runs are not counted); 留言 recovery and stored outcomes (G); the gates (H);
disclosure of hosted note access and the actual processor (I). Open: none for the owner before the experiments, beyond
which paid accounts and installs of §10.1 they can provide.

## 12. Attack rounds → changes

### 12.1 Round 1 (revision 2)

C1 lane ≠ authorisation → §2.3. C2, C3, C4 → superseded by the owner's principle (parity, ordinary vault rule, Agent
principal). C5 pairing and leases → §4.1–4.2. C6 conversation-only → §4.5. C7 limits → §2.7. C8 site-bought calls →
§2.7 (revised again by ruling F). I9 posting → §7. I10 留言 → §2.6. I11 waiting copy → §2.5. I12 gates → §10.

### 12.2 Round 2 (revision 3) — each point re-checked in the code; all confirmed

| Point | Change (and why the simpler fix) |
|---|---|
| P1–P3, P11 | the plan lifted into `planRun(profile)` and called by both producers (§1, §3.0); simpler than a fixed-budget `loadContext` variant because the plan reads the model only through four fields; errand runs use `loadOpening` / `loadReport`; the 400-message cap removed |
| P2, P6 | one fixed profile (64 000 / 4 000) feeds the in-site arithmetic; why fixed: the site cannot see the product's model (§3.2) |
| P4 | `buildContext` decides; only its offered refs served; per-file limits; one cumulative allowance per run (§3.2) |
| P5 | prefix digest compared, else fresh (§3.4); simpler than enumerating invalidations |
| P7 | the shared admission step writes ids and versions (§7) |
| P8, P9 | `vaultRule`, `disclosedSet` called; `ask.ts:257` uses `canReply` |
| P10 | `errand_received` placed where the code puts it; public profile carries the mark; later joiners, processor notice (§3.5) |
| P12 | hosted reads outside a run make no call; group reads use `askerLine`'s safe side (§5.1) |
| 1 Critical confinement | dedicated process always; forms earned per product (Claude Code on a key included); per-product proofs; unconfined choice copy (§4.5, §4.6, §9) |
| 2 Critical subscription act | actionable part frozen, context full; fold only for the owner's own message; late report keeps errand identity (revision 3's "caller B" would fail `port-impl.ts:683`); releases refuse in 仅主人; billing seen (§2.3) |
| 3 Critical impersonation, double spend | check code on both screens, claimant names machine; `socket_seq` fence; vendor only after `run.accepted`; local cancel at 30 s; no errand requeue after `agent_lost` (§4.1, §4.2) |
| 4 High hosted | re-check every call; atomic claim; claimant-bound post; wake dedupe; DPoP, refresh-family revocation; `ask_agent` only under `mayAsk`; doorbell as credential (§4.4, §5.1) |
| 5 High accounting | one counting rule by lane and persisted billing in four places, constraints; small calls restored (§2.7) |
| 6 High 留言 | overflow, racing append, errand expiry, bound vs online, stored outcomes, hosted precedence, bounded re-offers, pickup after acceptance (§2.2, §2.4–§2.6) |
| 7 Build gates | §10 table; M1 owns the MCP handler, S7 the errand operation, W3 its files |
| Privacy observations | hosted note-access sentence; actual processor and refresh (§3.5, §8.3) — disclosure only |

## 13. For the builders

Parity is the test: a difference between the in-site and external rendered input or servable attachments in the same
fixture is a bug unless §3.2 names it (the profile, ratio 1, refs for non-inlined files) or §4.5's unconfined choice made
it. Security is judged by §4.2, §4.5, §5.1; spending by §2.3 and §2.7. A privacy concern is answered by disclosure, never
by giving the Agent less.
