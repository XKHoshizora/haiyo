# Step 2, the simple form: talk to {name} from the phone, the computer does the work

Status: **proposal for the owner, not reviewed, not built.** It replaces the user-facing half of
[the first draft](2026-12-13-dsh-remote-desk.md) (GPT-6.3 Astra), which is kept as the reference for what DeepSeek Harness can and
cannot do (its source citations stand) but adds too many rules a person would have to learn: two send buttons, six-digit pairing with
keys, refusal cards for quotes and files, a 60-second approval window, "no offline". Direction (owner, 2026-12-12): like Claude Code's
remote session control — ONE conversation; the computer is where {name} works; the web and the phone are windows on it.

## What a person meets — four things, nothing else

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

3. **A new phone or browser is let in with one tap — on a screen that is already in.** The browser the plugin was paired in is in from
   the start. Any other signed-in screen shows, the first time, 「在已经连上的设备上点一下同意」; the computer (the plugin page) and every
   screen already in show 「{device} 想让 {name} 在这台电脑上干活」 [同意] [不是我]. No digits to compare, no need to be at the computer if a
   phone is already in. Sign out, change the password, or remove a device in the list: it is out at once.
   - What this protects: a stolen password alone cannot command the computer — the thief's new sign-in is not "in".
   - What it does not: someone holding an unlocked device that is already in. Same as every product of this kind; the switch on the
     computer is the remedy.

4. **When DeepSeek Harness would ask on the computer, the same question shows in the chat.** A card under {name}'s turn: what {name}
   wants to do (the command or the file, in full), [允许这一次] [拒绝]. It can be answered on any screen that is in, or on the computer
   itself as always — the first answer wins, the others close. The phone gets one notification 「{name} 在等你确认」 (no detail in it).
   Unanswered after ten minutes (a number to tune by use): treated as 拒绝, and {name} is told so and goes on or finishes — the
   conversation never hangs. [停止] is always there; what was already done is not undone, and the line says so.

That is the whole surface. Everything below is how, and is ours to change without the person noticing.

## How (decisions, to be attacked in review)

- **Who may command = a flag on the sign-in session**, not a key in the browser. `desk_sessions(session_id, binding)`: written when a
  screen already in (or the plugin page, over the Host's local route) taps 同意. Every desk send, answer and stop is an ordinary
  first-party request checked as today (`requirePrincipal`, the owner of that `agent_conversations` row) plus "this session is in".
  The Host trusts the site for this as it already trusts it for chat. The first draft's per-device P-256 signatures defend against a
  compromised site as well; we accept that risk for now and write it down (hardening: device keys, if the product grows up).
- **The invariant stays, structurally:** only a row the owner typed in their OWN chat, sent from a session that is in, is ever handed to
  the native session — a separate handout (`desk` job), never a run, an envelope, a 留言, a group, a visitor or an errand. Words by anyone
  else cannot reach a tool-enabled session because no path carries them there.
- **One job at a time per binding**; a second message sent meanwhile waits behind it in order (it is a chat: people send two lines).
  The first draft's "keep the draft, [停止] [只聊天]" becomes ordinary queueing.
- **Recording is step 1's recorder**, unchanged: typed text once, the final answer of a completed turn, receipts by turn.
- **Approvals:** the Host's `approval/request` handler as the first draft found it (one promise per invocation; native UI and the card
  answer the same promise). The card carries tool, scope and the full action text from the frozen arguments; if the action cannot be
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
3. New device: one tap on a screen already in (proposed) — or no step at all (any signed-in screen may command)?
