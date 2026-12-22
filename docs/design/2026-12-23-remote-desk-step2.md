# Step 2: what the owner types on the phone is done on their computer

Status: **design, revision 2, 2026-12-23**, after an independent review (8 findings, all true in the code, answered below). For the owner: [the same in pictures](2026-12-23-remote-desk-step2.html). It continues [the simple form](2026-12-12-dsh-remote-desk-simple.md), whose rulings stand.

**In short.** For DeepSeek Harness (DSH) the text half is built and merged: switch, queue, stop, recording. What keeps it from being useful away from the desk: nothing rings when the work is done, and the line under a message does not say what is going on. Slices 1 and 2 fix those two, on parts that already exist. Answering 小D's permission questions from the phone comes third and starts with half a day of probing.

## What the owner lives through

1. **Asking while away.** On the phone, to 小D: 「把桌面上租房合同的日期改成 1 月 1 日」. Under it: 「小D 正在电脑上处理　[停止]」. The phone rings once when it is over, well or badly.
2. **小D needs a yes.** *Slice 2:* the phone rings and the line says 「小D 在电脑上等你点头」. *Only if the probe succeeds (slice 3):* the same question on the phone, with [允许这一次] [不允许].
3. **The computer is asleep or drops out.** Asleep: 「等电脑上线　[撤回]」, done when it is back within 12 hours. Dropped out in the middle: 「电脑断开了，连上后会接着报」; 小D works on for up to 10 minutes, then stops: 「电脑中途断开了，不确定做完没有　[看看对话]」. Haiyo cannot wake a computer, and the switch says so.

## What DSH really gives at a permission question

Read in the installed app's own code, 0.3.0-rc.4. **Not run.**

- **Answering is a documented way in** (`dsh-user-approval/README.md`): a listener of `approval/request` returns allowed-once or rejected, or passes the question on. There is no other grant.
- **The request holds** the tool's name, a call id and a reason: one sentence with the permission wanted and why, **in the Agent's own words**. No arguments. DSH's own dialog shows that sentence, plus the command if the tool has one, and nothing else.
- **So our card shows exactly what DSH's dialog shows.** Never "which file, which dates": revision 1 drew a card nobody can build. For a program, which is what the owner's usual preset runs, there is no command either, only the reason.
- **DSH's dialog cannot be taken back** once it is open. So for a turn started from the phone we do not open it: the question goes to Haiyo, and the same card is on the plugin's page on the computer. Every other turn stays DSH's.
- **Waiting has an end DSH sets.** A question from inside a running program counts against that program's time, 2 minutes by default and 10 at most. Then: 「没等到你点头，这一步没做」, and 小D goes on or says so. Other questions wait until answered.

**Several questions at once:** the plugin holds them all and hands Haiyo one at a time, oldest first, each with an id of its own. An answer names that id; the first one stored wins, and the card says 「已告诉小D」 until the computer's next report no longer lists it. A stopped or finished turn has none left to list. One slot on the job is enough, and no question is lost.

## Slices

| | What | Size |
|---|---|---|
| **1. It rings** | Site and web only. First walk today's path live in the owner's DSH: I found no record that this was done. Then **one ring per job, not per message**: one function claims a `rang` mark on each job that ended done, failed, uncertain or expired, and is called after those endings and by the sweep that already runs (`external/hub.ts:904`). So a failed turn, which stores no message, rings, and a long answer stored as two messages rings once. Separately, the answer to a phone line counts as unread: the row gains `remote`, carried through `messages/read.ts:494` and `messages/model.ts:700` to the web's `data/model.js:386` | ≤1 day |
| **2. The line tells the truth** | With a plugin update. The desk read returns the job under way and whether the computer is online, whatever is on screen; so 「等电脑上线」, 「排在后面」, 「正在电脑上处理」, 「在电脑上等你点头」 and 「电脑断开了」 are five different lines. The waiting (for a yes, or for an answer to a question) comes from DSH's session state, `pendingInput`, which the plugin already reads to stop a line. The time without contact becomes **the desk's own number** (45 seconds until begun, then 10 minutes), used by the site and by the plugin's recovery after a restart (`desk-runner.ts:104`); the shared `leaseSeconds` stays for ordinary replies. On reconnect the plugin also wakes its **recording queue** (`desk-queue.ts`), which today may sleep 5 more minutes over a finished answer | ≤2 days |
| **3. A yes from the phone** | **Probe first, half a day, harmless actions, in the owner's DSH:** our listener is asked before the dialog opens; yes and no each take effect; two at once; stop while one waits; what a question from inside a program does. If the first two hold, build the card. If not, slice 2's line is the final answer and nothing more is built | after the probe |
| **4. Claude Code, text; 5. its card** | Half a day of probing first (below) | after the probe |

Later, each on its own: **「发我」** (a file from the computer into the chat) and **Codex**.

- **「发我」** can reuse storage, limits and previews of ordinary attachments. Three things are missing: a tool in the native session that names the file (unproven in the owner's preset), a signed upload for the computer (today's needs a signed-in person, `attachments/routes.ts:450`), and a way for the owner to delete it (`messages/recall.ts:12` covers only a person's own messages, and never desk ones).
- **Codex:** its [app-server](https://learn.chatgpt.com/docs/app-server.md) can do all of it, but OpenAI writes that its sign-in "has never been permitted for commercial or hosted services". Ask them in writing first.

**Claude Code** is more than another runner. The desk is closed to it in four places (`external/desk.ts:38,56`, `external/chat.ts:91`, `external/pairing.ts:393,524`, `ChatView.jsx:287`), and the connector's relay only forwards a reply's tools to the site, so a permission tool on the computer is new. The way: `claude -p --resume <id>` with the owner's own login and settings, in the folder where they started `haiyo-connect --work`; closing that window is the off switch. It asks through a [tool we name](https://code.claude.com/docs/en/cli-reference) (`--permission-prompt-tool`), which does get the arguments. An empty answer is never tried a second time here (`products/product.ts:109` does so for replies): work with tools must not run twice.

## Where the danger is, and what stops it

| Danger | What stops it |
|---|---|
| Somebody else's words reach a session with tools | No path: only `queueDesk` (`external/desk.ts:86`) makes a job, from what the owner typed in their own chat. Others' words keep the launch without tools |
| A page or file 小D reads gives orders | DSH's own permission questions. Its setting is shown as a fact, never changed by us |
| A yes to something misunderstood | The card is no more than DSH's own dialog, marks the reason as 小D's words, and allows once. 「这次对话都允许」, kept by the owner's ruling, waits for the probe: programs are never alike, so "the same again" may never match |
| The account is taken over | Signing in is enough (owner's ruling). The switch is off by default and only on the computer; signing out stops that sign-in's jobs; a password reset by email ends every sign-in (`auth/auth.ts:287`) |
| A folder with hostile settings (Claude Code) | `claude -p` [runs a folder's hooks even if it was never trusted](https://code.claude.com/docs/en/headless), so `--work` asks once per folder |

## What the established products do

[Claude Code](https://code.claude.com/docs/en/remote-control), [Codex](https://learn.chatgpt.com/docs/remote-connections.md) and [GitHub Copilot](https://docs.github.com/en/copilot/concepts/agents/copilot-cli/about-remote-control) all send approvals to the phone; the first two also ring at the end. All need the computer awake and online. In Copilot the first answer wins, wherever it is given. [VS Code tunnels](https://code.visualstudio.com/docs/remote/tunnels), like Copilot, ask for the same account on both ends and nothing more, as we do; Codex pairs each phone.

**Left out:** a live view of the work, steering in the middle, keeping the computer awake (whether a plugin may is unknown), files to the computer, choosing folder or model from the phone, joining a terminal that is already open.

## Not confirmed

- **DSH:** everything in the section on its questions is read, not run. `pendingInput` was seen in the owner's app at 0.2.2, not since.
- **Claude Code:** resuming a signed-in session and the permission tool were not run here; the docs give the tool's answer format, not its arguments. Two programs on one session [can lose messages from its history](https://code.claude.com/docs/en/sessions). `claude -p` [still draws on the plan's limits](https://support.claude.com/en/articles/15036540) (page of 2026-10-30).
- **Codex:** read in its documentation only.

## For the owner: one question

Claude Code and Codex can already be driven from a phone in their makers' own apps. For DSH I found only community projects. **Should Haiyo do it for Claude Code too (slices 4 and 5)?** Recommended: yes, after DSH, because then every Agent on the computer is reached in one place, as a contact like any other. Slices 1 to 3 do not depend on the answer.
