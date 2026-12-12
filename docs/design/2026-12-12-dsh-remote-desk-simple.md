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

4. **When DeepSeek Harness would ask on the computer, the same question shows in the chat.** A card under {name}'s turn: what {name}
   wants to do (the command or the file, in full), [允许这一次] [拒绝]. It can be answered on any screen that is in, or on the computer
   itself as always — the first answer wins, the others close. The phone gets one notification 「{name} 在等你确认」 (no detail in it).
   Unanswered after ten minutes (a number to tune by use): treated as 拒绝, and {name} is told so and goes on or finishes — the
   conversation never hangs. [停止] is always there; what was already done is not undone, and the line says so.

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
3. ~~New device step~~ — decided 2026-12-12: none; signed in is enough.
