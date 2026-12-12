# One conversation, from the web and phone into DeepSeek Harness

Status **step 2, for review**. Step 1 is built. Its [third review and measurements](2026-12-12-dsh-native-session.md) stand
except where changed here. The DSH citations below are source readings relative to the shipped `@deepseek-ai/`, 0.2.2-rc.5.

## As the owner meets it

1. On the computer, beside 「在这里和 {name} 聊天」, **「让网页和手机接着聊」**, off even for an existing pairing.
   Show the actual conversation, working folder and permissions here. 「{name} 能用这台电脑上的文件和工具，有些操作不用再问你。
   费用走你的 DeepSeek Harness。你的话和最后的回答会同步到 Haiyo，回答可能引用文件。需要你确认时，相关操作也会显示在你连上的设备上。」
   Connect a phone or browser once by matching the two screens below. Here too, remove a device or 「停止远程操作」.
2. In that same own chat on a linked screen the send button now says **「发到电脑」** with the computer and the topic in view.
   Tap to choose 「只聊天」 for this message. A draft remembers where it was going, including across a retry. Never upgrade a draft,
   an older client or the DSH plugin page's ordinary chat box. A quote, forward, file, picked mention or errand chip offers
   「这条消息只能聊天，不能操作电脑」 [只聊天] [返回编辑]. Bare text includes what the owner types or deliberately pastes.
3. **No offline command queue.** 「电脑没连上，消息还没发」 [再试一次] [只聊天，等电脑上线后回复]. Keep the draft.
   Ordinary chat needs the computer too (`external/sweep.ts:26-36`, up to 12 h queued). A delayed command risks changed files.
   If the POST's outcome is unknown, retry the identical signed request or [查看进度] by id. No fallback until proved unsent.
4. One remote turn at a time here. While busy keep the next draft editable with [停止] [只聊天]. Show 「正在送到电脑」,
   then 「{name} 正在电脑上处理」 on claim. No token stream. Status beside the line, never Agent speech.
   「已停止，已完成的操作不会撤销」 [查看对话]. 「没能开始，原文已保留」 [返回编辑]. 「没能完成」 [查看进度].

## Which words, which session

- **A separate send all the way to the Host.** The ordinary send can trigger a run (`messages/routes.ts:153-187`).
  Even the owner's own `run.offer` can carry others' 留言 (`external/hub.ts:135-146`, `external/waiting.ts:1213-1224`).
  An `owner_message`, `own` lane, bill, release, schedule, retry or stored sender proves nothing about this send.
  No path from a run, envelope, `/chat/send`, recorded row, summary, search, test, group, visitor DM or errand to native input.
  Leave 留言 and all today's runs on their own path. “Only chat” means **no computer tools**. `product.ts:86-119` can call
  Haiyo's offered tools. Its one slot and `sessions:false` (`app.ts:24-25`) stay as they are. The native turn is independent,
  on the session's DSH route and preset, paid by the owner, no site model, hold, MCP token or fallback.
- **One workspace, one target per topic.** Bind the local switch to (configured HTTPS origin, connectionId, generation,
  agentId), called B below, and the workspace shown at enable. Topic = last `topic_reset` seq (0 initially).
  Only the locally remembered, private root created by `Desk.start` for B that opened this topic may resume. At enable show
  that session, or explicitly create and open a new one. Missing, shared, forked, delegated, wrong folder or wrong binding →
  「请在电脑上重新选择对话」 [只聊天]. Resolve by saved id, check the restored section. The site cannot pick a session or path.
- Keep the opener with the first receipt. For pre-upgrade sessions use the reset immediately preceding the first part's
  first seq. A new desktop session starts a topic on first recording. Resume an older session and its turns still append in
  arrival order without taking control back. Show the controlling topic locally. Bind a draft to B, grant and topic.
  Never advertise ready while a new local topic or an older recording awaits sync. On change offer [发到新话题] [返回编辑].
- 「开始新话题」 on Haiyo resets immediately. With no opener for that reset, create once on the next signed desk send.
  Follow `desk.ts:179-231`, pin the workspace instead of defaulting to the first (`desk.ts:335-347`), check B on `/chat/self`
  before creation. Keep the step-1 section including owner-confirmed notes, never 听说的. Save the returned id and topic
  before submission. Its first receipt consumes that reset. Topic 0 gets a reset on the first receipt.
  No history import. 「只聊天」 stays in the record without entering the native prompt. Desk sends share actual native history.

## Who can command this computer

1. On enable the Host mints a random grant id for B. [添加设备] opens one two-minute challenge on the computer. On the
   other screen [连接这台设备] makes a non-exportable Web Crypto P-256 signing key in this profile's IndexedDB. Both show
   the same six digits (first 32 bits big-endian mod 1,000,000, padded) of SHA-256 over a fresh 32-byte challenge and
   the public point. One candidate per challenge. Only [数字相同，连接] on DSH saves the public key against B and grant,
   via local `POST /api/haiyo/desk-access {agentId,op,deviceId?,challenge?,requestId?}` (enable/add/confirm/remove/off/stop,
   exact owner route, `dsh-client-connection/src/rpc.ts:152-165`). Site mirrors confirmed keys. Key loss needs a fresh
   link. Off retires the grant. Neither push nor a site setting can enable access.
2. Each send, decision and stop is an explicit gesture, signed over its exact fields below. The site requires its usual
   first-party session and origin checks (`requirePrincipal`), fresh account eligibility and the owner of this specific
   `agent_conversations` row, including reads and repeats. No admin, connector, service caller or other member may act.
   Verify the signature at both site and Host. A stolen login elsewhere can read the record, change profile data and request
   a link, but cannot directly prompt or approve. A stolen **linked** browser can do both and extract files in answers.
   This is why one local comparison per device is worth asking for.
3. The paired key signs **toward** Haiyo (`external/socket.ts:41-54,276-322`, `contracts.ts:115-120`). It cannot certify a web
   sender. TLS authenticates the configured site. The site attests whose chat this is. The device signature binds the action.
   Trust the served client, DSH and step-1 profile data. Profile edits can influence a future section. Neither keystrokes
   nor a clean client can be proved. Malicious code served to a linked browser can sign. No control operation sets a model,
   prompt section, permission or tool arguments, invokes arbitrary RPC, lists sessions or reads files.
4. Check local consent, live Agent identity, section and effective permission at submission, before the step and on each tool
   dispatch. Require a base of read-only or workspace-write with `ask`. Anything else → 「请在电脑上调整权限」 [只聊天].
   Never change settings. Full access can skip prompts (`dsh-permission-presets/src/index.ts:183-190,343-373`). Resolve actual
   mode and roots (`dsh-sandbox-policy/src/index.ts:196-219`), show extra writable roots locally. DSH decides what needs
   permission. A wider grant lasts one call. Tools may read private files. Plugins must be trusted.
5. Off, unlink, issuing login expiry, workspace/permission change, pause, disable, loss of grant, deletion or re-pair
   withdraw affected cards and request a stop. Check on every exchange, including the issuing session's continued validity,
   and before using delayed responses. Re-pair never inherits permission. One Agent can go while the socket stays up
   (`external/hub.ts:790-828`). Local off is immediate. Site revocation acts on receipt, otherwise at lease loss.

## The wire and the one outstanding send

Reuse the ideas in `.work-ref/dsh-go-architecture.md` §2.3. Stable ids and full snapshots suffice for one job.

1. Signed-in `GET /api/conversations/:id/desk` → `{rev,now,binding,grant,topic,ready,challenge?,devices,job?,readNonce}`.
   Refresh on open, return, push and after a tap. Poll a visible chat every 15 s, every 2 s while a job is active. No cache.
   Signed-in `POST` there → that view, with `cards[]` only on a linked, signed read. Replace from one snapshot.
   Increase rev on change. Drop older revs and superseded accounts. A gap costs nothing because each read is complete.
2. Strict POST `{binding,grant,deviceId,op,...fields,sig}` with `link{challenge,publicKey}`, `read{readNonce,requestId?}`
   (short, one-use nonce for this login), `send{topic,requestId,text,startBy}`, `answer{requestId,eventId,cardHash,choice}`
   or `stop{requestId}`. Optional id looks up that send. Sign UTF-8 JSON arrays in this order, excluding sig, absent → null,
   prefixed by `haiyo-desk-1` and origin. Verify binding `[connectionId,generation,agentId,conversationId]` against owner
   and B. P-256/SHA-256, raw point and signature in base64url. DeviceId is the point's SHA-256. Sign the exact text
   after validation (web's visible 8,000-character rule). Refuse any change. No reference lookup or rendering.
3. `send` freezes the owner, issuing login, B, grant, topic, device, text, signature and deadline on a **pending line**,
   visible on every owner screen. Keep its fresh clientTxn UUID as **requestId** to DSH and across reloads. Use a
   separate desk table, never in the normal outbox. Under the conversation → Agent → binding/connection → job locks,
   check membership, send rights, exact live `deepseek_harness` on both rows, `owner_chat`, account, pause and deletion as in
   `external/chat.ts:98-164,349-367`. Recheck on delivery and control. Clock after locks. Same id and signed fields return
   the existing state before fresh admission checks, changed content conflicts. Unique id, one active job per B, shared
   send limit once. Require a fresh idle report (<30 s) for this topic and pin the socket. Race lost → keep draft. No run.
4. The DSH worker advertises `auth.capabilities.remoteDesk:1`, site echoes support on `ready` after the product check.
   Otherwise step 1. On send, link, answer, stop or loss of authority the current hub socket gets **`desk.wake{agentId,socketSeq}`**
   after commit. A hint only. No inbound socket frames to spend run credits (`socket.ts:214-230`). The worker handles keys
   and wire checks. Only its current generation may call the Host's dedicated handler, separate from page and model RPCs.
5. On ready, wake, local change and each 15 s beat, coalesced, one in flight per B, **`POST /api/connector/chat/desk`**
   signed like `/chat/turn` (`app/dsh-plugin/src/chat.ts:51-59,223-239`, exact key, Ed25519, no redirects).
   `{connectionId,generation,at,agentId,socketSeq,n,grant,challenge?,devices,topic,session?,ready,job?,cards[],settled[]}`
   → `{n,rev,now,binding,topic,opener?,candidate?,job?,deliver?,answers[],stop?,leaseUntil}`. Session asserts a local id,
   opener identifies a receipt to match. `devices` lists approved key ids. Candidate, deliver, answers and stop carry the
   signed actions. Job is `{requestId,phase,reason?,seqs?,pendingText?}` (text only for owner display). Site moves waiting →
   handed. Host reports claimed → recording or failure. Only receipts say recorded. Terminal states never restart.
   Check current hub socket and persisted `socket_seq` under lock, increasing n per Agent per socket, 60 s signature window.
   Drop stale responses, even across worker restarts. Clear ready on reconnect. Resnapshot outstanding cards, decisions and
   stop for the same job before renewal. Bound and rate-limit shapes. Log only events, codes and counts. Catch all callbacks.
6. Under those locks, if still ready on the same socket and topic, commit **handed once** before returning `deliver`.
   Match n, socket, grant, signature and local target. Never hand out again even after a lost response. Use UTC ms except
   existing ISO fields. Signed startBy ≤ 30 s from send. Check at both ends against site time, again just before prompt
   and first claim. Never extend. Stop, disconnect or expiry before handout → unsent. Then retain Stop until seen.
   A sweep closes unclaimed and lost jobs even with no clients. An unconfirmed handout is uncertain, never “unsent”.
   The site may always withdraw authority. A missing job or a wake never authorises execution.

## From handout to a receipt

1. Serialize per B on the Host. Resolve or create as above, recheck authority, idle and empty inbox. Before calling, save
   B, grant, topic, requestId, action and text digests, session id, starting event offset and attempt flag. No prompt on failure.
   Use atomic replacement with flush (`state.ts:73-83` alone promises whole-file replacement). Restore before ready, fail
   closed on unreadable state. Listen first (`host.ts:240-245`). Retain spent ids for the grant. Never resubmit an attempt.
2. `sessionController.prompt({requestId,sessionId,mode:'queue',content:[{type:'text',text}]}, signal)` once. In
   `dsh-api-session-controller/src/index.ts:461-492` the implementation checks a second argument on entry. Verify the mounted
   call shape. Never an empty retry or steer. `dsh-api-session-controller/src/commands.ts:321-412` recognises even removed
   inputs by rpcId in this session's splices and messages, excluding inherited entries. Acceptance doesn't mean execution.
3. `turn/start` precedes `agent/inbox/claimed`. Match live root, user source, no principal and rpcId to its actual turn.
   One next-turn item can join next-step input (`dsh-agent-loop/src/agent.ts:289-317,332-367`,
   `dsh-agent-loop/src/inbox.ts:102-113`). If native input wins remove only our pending occurrence. At `agent/pre-step`
   reject stale, edited or re-steered remote input or a first claim with another human line. Check text and authority
   through admission. Reject foreign principals. Require proven owner-only history. Never cancel or approve another turn.
   Discarded or blocked can mean no user event (`dsh-agent/src/runtime-types.ts:318-351`). End the pending line even then.
4. **The only recorder is step 1.** Match `user/message` too. Its typed text once in `said`, local steering words in order,
   no expansions. Take only the final text of an uninterrupted, completed turn (`desk.ts:254-310`). At end require
   `sessions.flush(session)` true (`dsh-session/src/index.ts:1410-1439`). Reserve FIFO order at turn end before awaiting
   flush. Persist in `DeskQueue` before retiring the attempt. Recover from that session's events after the saved offset,
   merging by turn. Retry write failures visibly. Keep step-1 backoff and binding rules (`desk-queue.ts:8-28`).
5. **`/api/connector/chat/turn`** adds optional `remote:{requestId,topic,last,end}` on every continuation (last boolean,
   end completed/stopped/failed). Include in the 256 KB sizing, deterministic splits and hash with both raw texts. Extend
   migration 127's receipts in a new migration. Bind each handed request to just one B and `sessionId/turn`, and conversely.
   Check the first input against the signed text on Host. Site checks authority and `(B,turn,more)` hash. Refuse gaps,
   changed end or parts past last. Return prior seqs on identical retry (`external/chat.ts:349-377`).
   No second charge. Insert normal `desk` rows and link seqs to the job atomically. Replace the pending line on part zero,
   reconcile either arrival order by requestId in owner sync. Finish on last. Late receipts can settle uncertain without
   restarting work. A revoked binding never uploads to a successor.
6. A pending line floats after the record. The record follows site commit order, including ordinary sends, topic resets and
   late continuations. No reordering or backdating. An already handed turn can finish across a reset. Append to the current
   record without resetting again or redirecting the next send. Publish and wake memory as today. Keep 「在 DeepSeek Harness」,
   ordinary later context, memory evidence, both errand exclusions and `search_own_words` exclusion. No unread increment,
   cursor advance or message push. Only the decision alert below. Clear staged text on recording, failure or timeout,
   keep the id, digest, result and seqs. Return unstarted text to the sending draft.
7. **Stop** targets requestId only. On the Host invalidate it first, withdraw decisions and remove a still queued message by
   its matched inbox item id (`updateQueue`, action `remove`). If already claimed, check the same live turn synchronously
   and call `sessionController.cancel({sessionId})`. Recheck if removal lost the race. A late stop cannot hit the next turn.
   `dsh-api-session-controller/src/commands.ts:483-539` keeps the inbox. Show 「正在停止」 until the end. A completion that
   won is recorded. Never promise rollback. Without confirmation say 「还没确认是否停止」 [查看进度].
8. Each exchange renews for 45 s, with a 30 s Host silence cutoff and 300 s total from handout, like the connector's
   watchdog and reply time. Stop on withdrawal or expiry. Check absolute and elapsed time on wake, dispatch, decision and
   timers. On restart gate stale inbox items before any driver resumes. Reconnect can observe the same attempt only.
   Release the site slot as uncertain on timeout. Require local reconciliation and idle before ready. Ordinary chat remains.
   A retained splice proves admission. A repaired turn can mean interruption (`dsh-agent-loop/src/index.ts:796-810`).
   No proof → 「电脑可能已经做过，请先查看」 [查看记录]. Exactly once for a logical send and recorded parts, at most one
   automatic native submission. Tool effects cannot be guaranteed exactly once. Appends can be lost before flush
   (`dsh-session-persistence/src/index.ts:124-142`).

## One question on three screens

- Prepend a returning `approval/request` handler on the Host (`host.ts:266-278`'s void wrapper cannot do this). Outside
  remote work call `next()`. Block subagent tools at pre-execute so a child cannot wait on its own UI. For the
  matching turn return **one** promise per invocation. Racing `next()` would leave the desktop
  UI waiting (`dsh-api-remotes/src/index.ts:60-78`, `dsh-client-ui-approval/src/client/index.ts:38-72`). In DSH show
  the native trace and a plugin card with countdown, [打开 Haiyo 确认] and local Stop. No competing panel. The plugin page
  has no Haiyo login. Only the owner's signed-in linked clients may answer.
- Mint a random eventId per promise. DSH owns the audit id (`dsh-user-approval/src/index.ts:242-260,293-331`). The request
  has no id or arguments, callId and signal are optional (`dsh-user-approval/src/types.ts:62-92`). Pending gateway events
  give only event and Agent id (`dsh-api-gateway/src/index.ts:338-344`). Never reconstruct an answer from them.
- Each card is `{requestId,eventId,tool,scope,detail,expiresAt,cardHash}`. SHA-256 of the preceding fields in order. Match
  the same live Agent, turn, unique open callId and tool to `tools/pre-execute`'s frozen arguments. Pass through normal
  policy. Clear at result or turn end (`dsh-tools/src/contracts.ts:175-202,213-225`, `dsh-tools/src/pipeline.ts:191-215,457-465`).
  For PTC match the inner call separately (`dsh-tool-executor-ptc/src/ptc.ts:357-370,518-530,586-597`). For an escalation
  show the exact target from arguments, including 「本次操作将获得完全访问权限」 for full access. Never infer from prose
  (`dsh-sandbox/src/escalation.ts:64-66,233-246`).
- Show {name}, tool, permission and action. Only tested schemas. Show the whole command or program and working directory,
  or the file operation and full target, including every consequential option. Show plain text with control characters visible.
  At most 4 KiB. No argument bag, file body, results or model rationale. Missing scope, credential fields, inline secrets
  detected, ambiguous or incomplete → keep local and reject. 「操作细节只能在电脑上看，这次已拒绝」 [只聊天].
  Never grant on a clipped preview. Keep details in memory only. Purge at settlement or expiry. Commands can reveal secrets.
- After the first committed card id, one best-effort generic push per event to the owner's eligible phones, respecting settings,
  presence and mute. Recheck pending first. 「电脑上有操作等你确认」 with only the chat pointer `c` (`push/notify.ts:128-131`).
  Tap opens a fresh view, never grants. No previews, notification actions, message rows, notes or analytics from a card.
- [仅允许这一次] or [拒绝] (`allowed-once` or `rejected`), never “always”. First valid unexpired choice under the job lock.
  A repeat gets its state. Reject stale or conflicting taps. Show submitting until the Host checks device, event, digest, grant,
  turn, signal and time, consumes the resolver once and returns `allowed-once` or `rejected`. Report `settled[{eventId,outcome}]`
  until the exchange succeeds. Keep closed ids through the job so no snapshot reopens a card. Close all copies.
- **60 s from ask or remaining turn time, whichever is less**. Host timer rejects without network. Abort wins as
  `cancelled`. Disposal closes all promises. No renewal on reconnect. After silence reject further asks this turn so DSH
  can finish without waiting again. Separate `user-questions/request`, including approval intent, fails with `NO_PROVIDER`
  on this turn (`dsh-user-questions/src/index.ts:322-352`). No invented answer.

## Measure in the owner's app before enabling

Use a probe plugin and harmless fixtures. Log only event kinds, counts and booleans. Withhold unverified capabilities.

1. Check owner-only linking, signal and prompt signature. Repeat one requestId before and after resume. Count splices,
   claims, user lines, model requests and ends. Compare rpcId and principal in memory. Check the section on resume and compaction.
2. Race native input, edit, steer, remove, maintenance and Stop before and after claim. Check rejection before model
   dispatch, preservation of the next local turn, fork/child exclusion and the actual policy and roots on this computer.
3. Native and PTC root and nested calls, parallel asks, missing id, reject, abort, no answer and policy `never`. Check
   listener order, exact argument joins, scope, one audit outcome, one or zero executions and no orphan desktop prompt.
4. Close the window, lock the phone, drop the worker, replace the socket, sleep past each deadline. Check lease loss,
   stale decisions, two competing screens, push tap, disabled notifications and no second prompt or delayed grant.
5. Kill before and after handout, claim, checkpoint, end, queue write and receipt. Check what survives, event continuity,
   repaired tails, one set of seqs, topic boundaries, cancelled inbox on restart and the uncertain case with no evidence.

## Build order

Test first in each slice. **1** Probe, then ship local resume of the current desk session and recorder recovery.
**2** Link a device and ship a read-only live desk status in the own chat, including offline and topic changes.
**3** Ship the whole text path with one-shot grants, receipts, Stop and expiry, rejecting any interactive ask immediately
with a visible reason. **4** Enable decision cards and push together after the paired-device and real-app checks.
Include a refused-message matrix and duplicate, expiry, revoke and crash races. Document and inventory each route when wired.

No remote attachments, steering, offline work, children, terminal, file browser, trace, history import or DSH settings.

## What I would attack in this design

1. **A web key in a compromised page.** Non-exportable still permits signing. Accepted. Trust in Haiyo's delivered client
   remains. Make the local off switch immediate. A linked device plus one approval can do lasting damage.
2. **A perfectly genuine owner send carrying a stranger's instructions.** A forwarded row has no way in. A deliberate
   paste, a confirmed note or a file DSH reads still can. DSH's permissions are the boundary, never a prompt warning.
3. **One click approves a different operation.** Two asks can even share a call id. Bind to the exact live invocation and
   immutable displayed action. Without an unambiguous match, no grant. Test inner PTC calls on the owner's actual preset.
4. **Stop lands while the computer sleeps.** Revocation cannot recall a dispatched command. Expire locally, remove pending
   input, fence the next turn and tell the truth until the machine reports. An independent process may still finish.
5. **The computer worked but Haiyo sees a hole.** Losing the sole handout can also mean nothing ran. Prefer a visible
   unknown to repeating a paid or destructive action. Reconcile from the log and receipts, never from matching text.

## 给主人的话

先在电脑上选好和 {name} 的对话，再核对两边的数字，连上手机或网页。以后点「发到电脑」，{name} 就接着做，
能用这台电脑的工具和文件，费用走你的 DeepSeek Harness。选「只聊天」就不用电脑工具。电脑离线时，操作不会排队。

需要确认时，连上的设备可以收到提醒。看清后可以只允许这一次，最多等一分钟，没回答就拒绝。随时可以叫停，已经做过的事不会撤销。
换话题会另开一段，聊天记录还在一起。

```
[Web / Phone] <----> [Haiyo] <----> [DSH on your PC]
```
