# Step 2, the simple form: talk to {name} from the phone, the computer does the work

Status: **proposal for the owner, not reviewed, not built.** It replaces the user-facing half of
[the first draft](2026-12-13-dsh-remote-desk.md) (GPT-6.3 Astra), which is kept as the reference for what DeepSeek Harness can and
cannot do (its source citations stand) but adds too many rules a person would have to learn: two send buttons, six-digit pairing with
keys, refusal cards for quotes and files, a 60-second approval window, "no offline". Direction (owner, 2026-12-12): like Claude Code's
remote session control — ONE conversation; the computer is where {name} works; the web and the phone are windows on it.

## What a person meets — three things and one fact, nothing else

1. **One switch, on the computer.** In the plugin, beside 「在这里和 {name} 聊天」: 「让手机和网页也能让 {name} 在这台电脑上干活」.
   Off until they turn it on (handing one's computer to remote use is a real personal choice — the one place a switch is right).
   Turning it off stops everything at once.

2. **They just send.** In their own chat with {name}, on the web or the phone, there is ONE send button, as today. While the switch is
   on, what the owner types there runs in the computer's session — files and tools included — and the answer comes back into the same
   chat, marked 「在 DeepSeek Harness」 as step 1 marks it. No second button, no "which mode".
   - Computer off or asleep: the message waits, exactly as a message to an external Agent waits today, with one quiet line under it
     「等电脑上线」 and a way to take it back. (The first draft refused to queue. An owner who sent it meant it; they can withdraw it.)
   - Quotes, forwards and files go as what they are today for an external Agent's ordinary chat: {name} answers WITHOUT the
     computer's tools for that message. Nothing is refused, no card asks the person to choose.

3. **Any screen signed in to their account can do this — no extra step for a new phone** (owner's ruling 2026-12-12: 「登录就可以
   指挥」, as Claude Code's remote control and every chat app's own sign-in work). Sign out, change the password, or turn the switch
   off on the computer: it stops at once.
   - What this means, said plainly: whoever can sign in to the account can make {name} work on the computer while the switch is on.
     The account's own protection (保持登录, sign-out on a password change) and the switch on the computer are the remedies; the
     approval card (4) still stands between a command and anything DeepSeek Harness itself would ask about.

4. **When DeepSeek Harness would ask on the computer, the same question shows in the chat as a card** — second version, after
   assistant-ui's approval card (https://www.assistant-ui.com/elements/approval-card; the owner's reference, 2026-12-12). One card,
   four parts, top to bottom:
   - **Header:** an icon tile, a title that names the ACTION in plain words (「运行命令」「修改文件」「删除 12 个文件」), and one line under
     it that says who and where (「{name} 想在你的电脑上运行一条命令」).
   - **What exactly:** the command in a monospace panel when there is one (whole; a long one folds with 「展开」, and can only be
     allowed once it has been unfolded), and/or label–value rows (位置, 大小, 文件数…). An action is never dressed up as a command.
   - **Buttons, while it waits:** [拒绝] · [这次对话都允许] · [允许这一次] (the primary). 「这次对话都允许」 covers the same kind of action
     until this conversation's topic changes — never "always", never across conversations — so a long task does not ask ten times (kept by the owner's ruling, 2026-12-12).
   - **A dangerous action** (deleting, overwriting, sending out, full access): the tile and the primary button turn red, the buttons
     are named for the act itself ([不删除] · [删除这些文件]), and there is no 「这次对话都允许」.
   - **After the answer the buttons become one line, a receipt, and the card stays in the conversation:** 「已允许 · 正在运行」 →
     「已允许 · 已完成」; 「已拒绝」; 「没等到确认，这一步没做」. The command panel stays on an allowed card (what was done), and goes from a
     refused one.
   It can be answered on any signed-in screen or on the computer itself as always — the first answer wins, the others turn into the
   receipt. The phone gets one notification 「{name} 在等你确认」 (no detail in it). Unanswered after ten minutes (a number to tune by
   use): the third receipt, and {name} is told so and goes on or finishes — the conversation never hangs. [停止] is always there; what
   was already done is not undone, and the line says so.

That is the whole surface. Everything below is how, and is ours to change without the person noticing.

## How (decisions, to be attacked in review)

- **Who may command = the owner, signed in.** Every desk send, answer and stop is an ordinary first-party request checked as today
  (`requirePrincipal`, the owner of that `agent_conversations` row, the account eligible). No device list, no per-session flag, no key
  in the browser. The first draft's per-device P-256 signatures and my earlier "one tap on a device already in" are both dropped by
  the owner's ruling; recorded as a hardening option if the product grows up (device keys or a confirm step).
- **The invariant stays, structurally:** only a row the owner typed in their OWN chat is ever handed to
  the native session — a separate handout (`desk` job), never a run, an envelope, a 留言, a group, a visitor or an errand. Words by anyone
  else cannot reach a tool-enabled session because no path carries them there.
- **One job at a time per binding**; a second message sent meanwhile waits behind it in order (it is a chat: people send two lines).
  The first draft's "keep the draft, [停止] [只聊天]" becomes ordinary queueing.
- **Recording is step 1's recorder**, unchanged: typed text once, the final answer of a completed turn, receipts by turn.
- **Approvals:** the Host's `approval/request` handler as the first draft found it (one promise per invocation; native UI and the card
  answer the same promise). Card states are assistant-ui's: `request` → `running` → `done`, or `denied` (ours adds `lapsed`). 「这次对话都
  允许」 maps to DSH's own session-scoped grant if the measured API has one; if it has not, the Host remembers the (tool, scope) pair for
  this topic and answers the next matching ask itself — still only for non-dangerous kinds, still shown as a receipt card. The card carries tool, scope and the full action text from the frozen arguments; if the action cannot be
  shown whole (too long, a secret detected), the card says 「细节只能在电脑上看」 and can only be answered there — not auto-rejected.
- **Topic:** the session opened by step 1's button is the one that works. 「开始新话题」 on Haiyo opens a new native session on the next
  send. No history import.
- **Not in this step:** attachments into the native session, steering mid-turn, token streaming, a file browser, changing DSH settings.

## Still to measure in the owner's app (from the first draft, unchanged)

Resume after an app restart; `sessionController.prompt` by request id (once only); the approval handler's order and the native UI not
left waiting; removal of a queued input on stop. Nothing is enabled before these pass.

## Open product questions for the owner (one at a time)

1. Offline: wait and deliver (proposed) — or tell them and keep the draft?
2. Unanswered approval: ten minutes then 拒绝 (proposed) — or wait until answered?
3. ~~New device step~~ — decided 2026-12-12: none; signed in is enough.

## First review (Codex 6.2, REWORK) — rulings

The surface stands (one switch, one button, waiting, no pairing, the card). What changes:

1. **The invariant, said truthfully.** Not "nobody else's words can ever be in the session" — an owner can paste anyone's words, and a
   tool can read any file. What we guarantee structurally: **only text the owner typed and sent themselves, in their own chat, is ever
   handed to the native session as a command.** Nothing a run, an envelope, a 留言 (released or not), a retry, an errand, a group or
   the plugin's ordinary chat carries can become one, because none of those paths leads to the desk handout.
2. **The route is chosen once, at send, from the message's structure, and stored on it.** Plain typed text → desk. A quote, forward,
   file, picked mention or errand chip → ordinary chat (no computer tools), decided BEFORE anything is rendered or flattened. A retry
   keeps its route.
3. **A message works in the conversation it was sent in.** At send it freezes: text, request id, the sign-in that sent it, the pairing's
   generation, the switch's epoch and the topic. If any of those changed by the time the computer takes it (topic reset, re-paired,
   switch turned off and on), it is not run somewhere else: under the message 「没发出：话题已经换了」 [重新发送]. Same for a second message
   waiting behind a first.
4. **Waiting has an end.** A desk message waits as long as an ordinary message to an external Agent does today (12 hours), then
   「没发出：电脑一直没上线」 [重新发送]. Status lines beside the message, never Agent speech.
5. **「这次对话都允许」:** DeepSeek Harness has no grant of that scope (per the first draft's citations). The Host remembers the exact
   (tool, target scope) the owner allowed for this topic and answers the next EXACT match with allowed-once itself, showing the receipt
   card; anything not an exact match asks. Never for dangerous kinds.
6. **What DeepSeek Harness is set to, shown at the switch as a fact, not enforced as a rule** (owner's ruling 2026-12-12: 「照常，只提示」): beside the switch, in plain words, 「现在有些操作会先问你」 or 「现在 {name} 不问就能做任何事」 as the app is set. The first
   draft refused to work in the second mode; we show it and let the owner decide in DeepSeek Harness itself. Cost if wrong: with full
   access on and the switch on, whoever is signed in can do anything on the computer without a card.
7. **Kept from the first draft, invisible to the person:** authority rechecked when the computer takes a message; the Host stops by
   itself when it loses contact (a lease); a decision is bound to the exact frozen arguments shown on the card; command details are
   purged after settlement; an attempt handed out and not confirmed is 「不确定电脑有没有做」 [查看对话], never silently resent.

## Build order (each slice measured in the owner's app first)

1. **Target and queue** — resume the same session after an app restart; a separate, withdrawable first-in-first-out with one active
   job; sleep, topic reset, sign-out, switch off.
2. **Submission and stop** — submit once by request id; competing native input; stop removes a queued input or cancels only its own turn.
3. **Recording** — crash across turn end; one owner line, one topic boundary; receipts linked to the job.
4. **Approvals** — the returning handler, one resolver for the computer and the phone; parallel and nested calls; lapse; 这次对话都允许.

## Measured in the owner's app (2026-12-12, DeepSeek Harness 0.2.2-rc.5, probe RUN7 / RUN8, shapes only)

Slice 1 and the first half of slice 2 — all as the design needs:

- **After an app restart** the remembered session is not live and `sessions.get` does not know it, but
  `sessionController.resolveAgent(sessionId)` brings it back (`agent/created`, source `resume`); the section added again on that event
  is in the next model request (marker present, literal braces kept). Three restarts, three resumes.
- **One request id sent twice** (`prompt({requestId, sessionId, mode: "queue", content}, signal)`, both answered `{accepted}`): the
  second splice REPLACES the first (`agent/inbox/spliced` with `removedCount`); one `user/message` (source `user`, with `rpcId`), one
  turn, one model request. Submission by request id is once — at least until the input is claimed.
- **A second line queued behind a running first** shows in `sessionController.state({sessionId}, signal)` as
  `queue: [{id, placement, rpcId, content}]` (also `cursor`, `active`, `running`, `pendingInput`).
- **Taking it back:** `sessionController.updateQueue({sessionId, itemId, action: {kind: "remove"}}, signal)` → `{accepted}`, queue 1 → 0,
  a splice with an `outcome`; only the first line ran (one user message, one turn; no turn for the removed one). The item is found by
  `id` (the queue item's), not by request id — the Host must read the queue and match its `rpcId` to our request id first.
- Both `state` and `updateQueue` REQUIRE the signal argument (without it: a TypeError on `throwIfAborted`).
- The probe session runs on the owner's default route (seen: provider `m78`); nothing about the model is ours to set.

Not measured yet: resume while a turn is in flight at the restart; competing native input typed in the window while ours is queued;
stop (`cancel`) of a claimed turn; everything about approvals (slice 4).

## Second review of the built slices (Codex 6.2, REWORK) — simplifications (controller's rulings, 2026-12-13)

The service half stands (findings 2, 3, 7, 8, 9, 10 closed). The plugin's runner grew a theory of "whose turn is it" that two rounds
did not make right. It is replaced by plainer rules:

- **Stop is stop.** Ours still queued → remove our item. Ours claimed or running → cancel that session's current turn, whatever else
  is in it (the owner pressed stop on their own conversation). No "exclusive turn", no "mixed work continues" state or copy.
- **Recording is step 1's, untouched.** A turn is recorded as step 1 records it (everything the owner typed in it, natively or
  through us, and the final answer). A receipt carries our request id when the turn contains our `rpcId`; nothing is dropped.
- **Recovery has three outcomes.** After a restart, for a persisted attempt: our item is in the queue → carry on; a `user/message`
  with our `rpcId` is in that session's events after the saved offset → it was claimed, follow that turn; neither → report
  `uncertain`, clear the attempt, go on taking the next. Never resubmit, never block later sends.
- **One lane per binding, owned.** Re-pairing or opening by hand tears the old lane down completely (timers cleared) before the new
  one exists; a timer acts only on the lane instance that set it.
- **The switch carries a counter.** Each enable/disable from the plugin has a locally increasing number; the service keeps the
  greatest and ignores older ones, so a delayed enable cannot land after an off.
- **Opening the native window changes nothing on the site.** As in step 1: the topic resets with the first RECORDED turn of a new
  session, not at opening. The plugin remembers, per binding, the session to use (the one last opened by the button or made by the
  runner); a phone send goes there; none remembered → one is made. The site never chooses a session.
- **Only a send that says it is fresh may become a desk job** (the web sets it on a first send; an old tab, a retry, anything
  unmarked goes the ordinary way).
- **Resend is one per ended job** (it names the job; a second tap on another screen answers with the first's result).
- A session recorded before this feature simply gets no special treatment: the next phone send makes a new session. Accepted.
