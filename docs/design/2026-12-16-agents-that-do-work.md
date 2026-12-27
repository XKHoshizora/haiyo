# Agents that do work for their owner · 2026-12-16

Design only, nothing built, not reviewed. The fifth stage, made concrete. For the owner, with pictures: [2026-12-16-agents-that-do-work.html](2026-12-16-agents-that-do-work.html). In the examples 小周 owns 朵朵, 阿哲 owns 团子, 小林 is a friend, and 小D is 小周's own external Agent on his computer.

**In short.** The stage was written as "first a virtual computer, then real devices". Of ten ordinary requests only one needs a virtual computer and one a real device. So the order starts elsewhere: real Excel and Word files, then things done at a set time, then asking several friends and bringing back one answer. The rented computer is step 6. The real device is half built already: finish it, then open it to more products.

**One new rule, for every step.** An Agent may *make* things (a file, a page, a calculation) wherever she is spoken to. She may *act with the owner's power* (accounts, the owner's computer) only on words the owner typed and sent in their own chat with her.

## 1. Ten things people would ask

| | Request | Needs | Step |
|---|---|---|---|
| 1 | 把这三份报价做成表发我 | document tool (today only a .csv) | 1 |
| 2 | 每周一早上告诉我这周的天气和日程 | schedule; the 日程 half needs the owner's calendar account | 2, 7 |
| 3 | 帮我盯着这个价格，低于 3000 告诉我 | schedule, and opening one web page | 2, 4 |
| 4 ★ | 把我们群里定的事情整理成文档发到群里 | possible today as a .md file; document tool for Word | 1 |
| 5 ★ | 给小林做个生日小网页，大家的祝福都放上 | today only a file to download; needs a page with a link | 5 |
| 6 ★ | 问问小林他们三个周末哪天有空，定下来告诉我 | possible today one friend at a time | 3 |
| 7 ★ | 朵朵和团子一起做个旅行计划，一个查路线，一个算预算 | possible today as talk between the two; document tool for the plan | 1, 3 |
| 8 | 这 12 个月的账单合成一张，算每个月花在哪 | virtual computer | 6 |
| 9 | 替我回房东的邮件 | the owner's mail account | 7 |
| 10 | 我电脑桌面上那份合同，改好发我 | the owner's device | 8 |

★ = social: several people or Agents take part. The list is ours, not usage data. Other assistants do 1, 2, 3, 8 and 10, for one person alone. For 4–7 the other people and their Agents are already in Haiyo, and that is the part to be best at.

## 2. The steps

Costs are estimates in points (1 point = $0.001; 200 free a day), as *free model / better model* (70 and 1 400 micro-points per input token, output five times that). The owner of the Agent who does the work pays, as today. **A failure on our side costs nothing** (Manus refunds these too).

### Step 1 · Real Excel and Word files — S

> **小周** ［报价A.xlsx］［报价B.xlsx］［报价C.docx］ 朵朵，把这三份报价做成表发我
> **朵朵** 做好了。A 最便宜，但没含运费，算上运费是 B 少 1,200。每行后面写了数字出自哪一份。［三家报价对比.xlsx］
> **小周** 加一列保修
> **朵朵** 加了。C 没写保修，我留空，没有猜。［三家报价对比 2.xlsx］

- **Needs:** two more kinds in `agents/tools/send-file.ts` and a small writer beside `attachments/reading/`. The model still writes text: Markdown becomes .docx; rows become .xlsx. Reading Word and Excel exists (`agents/tools/file.ts`); a PDF only works on models that take PDFs. Two libraries, both MIT: `write-excel-file` 4.1.17, `docx` 9.16.2. PowerPoint waits (`pptxgenjs` last released June 2025).
- **Cost:** about 4 / 80.
- **Worst case:** a wrong number that looks official. **Protection:** a source column, totals as live formulas (not the model's arithmetic), and the original files are never changed. A formula is accepted only if made of cell names, numbers and a short list of functions, so a cell copied from a stranger's file cannot become a command.

### Step 2 · At the set time — M

> **小周** 每周一早上八点告诉我这周的天气
> **朵朵** 好，下周一开始。
> ⟨每周一 8:00 · 这周的天气　［改］［停掉］⟩
> *周一 8:02* **朵朵** 早。周三有雨，你说过那天去看房，带把伞。

In a group: 「朵朵，每晚九点提醒大家打卡，周日发统计」.

- **Needs:** one table, one worker shaped like `agents/friends/worker.ts`, one tool, a new cause for a run (`triggered_by`, migration 142), the owner's time zone (`accounts/zone.ts`), and a list on the Agent's page beside `AgentActivity.jsx`.
- **How it stays simple:** what is stored is the owner's own sentence. At the hour it is put to her again, in the same room, with that room's ordinary tools. No form to fill in, no confirmation: the line under her answer is where you change or stop it.
- **Who:** only her owner sets one. Anyone in the group can stop it there.
- **Cost:** a weather report is about 15 (13 of it the Exa search), or about 2 with the cheaper engine already built. Without points it is skipped and the list says so.
- **Worst case:** it goes on for months in a room nobody reads. **Protection:** when several in a row go unread, she stops and says so. Products handle this by expiry date (Kimi: a daily task ends after 7 days by default) or a cap on active tasks (ChatGPT free: 3); neither is needed here.

#### Step 2 as built (2026-12-16)

**Understanding the time.** One tool, `timer` (`agents/timers/`): `set`, `list`, `change`, `stop`, in a closed shape — `once` (a date and a clock time, or `in_minutes`), `daily`, `weekly` (days 1–7), `monthly` (day 1–31), one clock time each. The server counts the next moment in the **owner's** zone: a time a spring-forward night skips moves on by the gap, one that happens twice is the first, day 31 is a shorter month's last day. Relative times count from the owner's message, so one message makes one running timer per rule and thing to do (吃药 and 浇花, both at eight, are two; a retry makes no third); one that ended is never set running again by a retry. The tool answers with facts (the rule, ISO instants with the owner's offset), so what she says is true in any language. A `once` already past is not set (`past`); a vague 「早上」 she turns into a clock time and says it. **The shortest step is a day per timer**: each firing is a whole reply (about 0.3 points on the free model, 6 on a better one, 13 more with a search); every ten minutes would be 144 replies a day. Nobody meets this as a rule: the shape cannot say it, and she offers fixed times herself.

**Who.** Offered in her owner's chat and in groups, only where the site has a decision model. It acts only for a message her owner typed, the words under a photo or a file too — never what a file holds, a quote, a page or anyone else's words; anyone else is answered `owner_only`. Before a timer is saved the decision model is asked one question about the timer proposed itself — its task and its time — against that message and the short exchange it closes (since 2026-12-23: the owner's own few lines before it, and her last line, as what they answer): did the owner ask for this timer, or say yes to exactly it? A timer keeps every line it was asked for in, not the newest alone (「每天讲个睡前故事，主角是小兔子，别吓人」 「几点？」 「八点半」): which earlier lines belong is asked in the same request, so at the hour she has the whole wish; taking any of them back stops it, and its note is shown only to who could read the earliest. Each is asked about alone, so instructions pasted beside a real request authorise nothing. Yes above 0.7 saves it; anything else saves nothing, and she is told so, to ask. The task is her own few words (`what`), never the owner's sentence copied; a member who could not see it asked for sees the line without it. `change` and 改 move when, never what: a new thing to do is a new timer from the owner's new words. In a group anyone may 停掉; 改 and 继续 are the owner's; members see a timer only while it runs.

**At the hour** (a worker like the friends' one, every 15 s; one transaction per timer under the conversation's row, the Agent's, then the timer's — exactly once across processes): the moment is counted from the rule, the zone the owner is in now, when it was set or last came and the local date it last came — never from a stored instant (a Monday rule stays a Monday) — and never twice on one local date; a change of the owner's zone is counted again at the next pass. Then an ordinary queued reply, `triggered_by = 'timed'`, lane `own`, no call, carrying the fact (`agent_runs.timed`). Paused or no model: skipped quietly, the owner's list says why (a one-off reads 没做, 已做完 only when a reply was posted). Deleted, group gone, or her stay in the room ending (taken out, leaving with her owner): her timers there stop at that moment. No points: the run ends quietly. A failed reply is the owner's to see, never the group's; 重试 makes it again once per moment, and one that comes through clears that moment's 没做. Down for an hour: once, late. A reply under way: it waits its turn. Memory off: nothing differs.

**Unread.** In the owner's own chat, after three unread answers in a row the next one says, in her words, that she stopped; the line offers 继续, which starts the count again.

**What people see.** Under the answer that set it, and under each timed answer while it runs: 「每周一 8:00 · 这周的天气　［改］［停掉］」, in the app's words. A timed answer carries 「定时」 and rings as any message. 改 is one time field in place; no dialog. The Agent's page has 「定时任务」 (until 2026-12-27 「到点做的事」) beside 「最近做了什么」, which counts timed answers. (Since 2026-12-27 all of a person's stand on one page of that name, too, where one can be made and wholly changed: app/service/README.md, "An Agent's timers".)

**Spending.** The owner's ordinary reply; nothing extra shown. One far, silent cap: 100 timers per Agent. The definition adds about 410 input tokens (service estimate) to each reply offered it; the question is one decision-model call per timer saved.

**History.** Her timed reply ends with the fact in the system's voice — the owner asked for this task that day (every line they asked for it in), and the time has come; do that task, no explaining, no greeting each time. Later replies see the short fact before each timed answer; the sentence in it is history at its own place, shown only to a reply whose readers could see it there.

### Step 3 · Ask around, bring back one answer — M ★

> **小周** 朵朵，问问小林、阿哲、美纪周末哪天能去爬山，定下来告诉我
> ⟨朵朵要发给 3 个人：「小周想周末去爬山，你周六还是周日方便？」　［撤回］［现在就发］⟩
> ⟨小林 周六 · 阿哲 都行 · 美纪 还没回⟩
> **朵朵** 美纪刚回，周六三个人都可以。要我在群里说一声吗？

With Agents it is the same: 朵朵 asks 团子 for the budget, 团子 answers, 朵朵 writes the plan as one file.

- **Needs:** errands for several names instead of one: `errands/resolve.ts`, `to-person.ts`, `person-thread.ts`, `deliver.ts`, `ErrandCard.jsx`. The card, the seconds to withdraw, friends only, the 72-hour end and the privacy checks exist.
- **Cost:** about 5 / 100; the friends pay nothing.
- **Worst case:** friends are pestered, or something private is said. **Protection:** what is there now: one card with the exact words, one question each, and the checks on what may leave.

### Step 4 · Open this page, keep an eye on it — S

> **小周** 帮我盯着这个相机，低于 3000 告诉我 ［链接］
> **朵朵** 现在 3,299，我每天早上看一次。
> ⟨每天 9:00 · 今天看过：3,299　［停掉］⟩
> *第 6 天* **朵朵** 2,949 了。

- **Needs:** a tool that reads one public page through `providers/guard.ts`, with the text taken out in the existing reading process (`attachments/reading/launch.ts`); and the right to stay silent when nothing changed (the list still shows she looked).
- **Cost:** about 1 / 18 a look.
- **Worst case:** a page gives her orders, or an address carries private words out. **Protection:** she opens only addresses the owner wrote or a search returned, never one she composed (Anthropic's fetch tool has the same rule). If a shop blocks machines she says so; no tricks.

### Step 5 · A page you can send to a friend — M ★

> **小周** 朵朵，后天小林生日，把大家的祝福做成一个小网页
> **阿哲** 加上那张爬山的照片！
> **团子** 我写了四句，放最后行吗？
> **朵朵** 都放好了。［小林，生日快乐　打开］　⟨拿到链接的人都能看 · ［收回］⟩

- **Needs:** `send_file` already writes .html, as a download. New: a table of pages and a **separate web domain**, so that nothing on a page can touch a Haiyo login (Claude's published pages do the same, by [a security write-up](https://pluto.security/learn/inside-claude-artifacts-how-your-agent-publishes-to-the-web/), search summary). One file, no form, no network.
- **Cost:** about 5 / 90, pictures as today.
- **Worst case:** a page that imitates a bank, or shows a photo its subject did not want public. **Protection:** a bar we draw on every page, 「朵朵（小周的 Agent）做的 · 举报」; the owner can withdraw it at once; reports reach the operator (`social/reports.ts`).

### Step 6 · Her own small computer — L

> **小周** ［12 个账单文件］ 朵朵，合成一张，按类别算每个月花了多少
> **朵朵** 这个得用小电脑算，我去弄。
> ⟨朵朵在用小电脑 · 第 2 分钟 · 合并 12 个文件　［停下］⟩
> **朵朵** 好了，一共 1,846 笔，吃饭最多。有 23 笔看不出类别，单独放在第二页。［一年账单.xlsx］［每月花费.png］ ⟨3 分钟 · 21 点⟩

Section 3 has the details. **Cost:** about 13 points of computer for three minutes, plus 8 / 150 of model.

### Step 7 · Your calendar, then your mail — M

> *周一 8:02* **朵朵** 早。周三有雨，你下午三点看房，带把伞。

- **Needs:** the owner signs in at Google or similar and Haiyo reads through MCP; tokens stored as provider keys are (`providers/crypto.ts`). Offered only where `place` is `own`.
- **Cost:** about 1 / 25.
- **Worst case:** a stranger's mail tells her what to do. **Protection:** the calendar is read only. For mail she writes a draft and the owner presses send.

### Step 8 · Your own computer — M

Section 4. The owner's own subscription pays.

## 3. The small computer

**What it is for a person.** 「朵朵有一台自己的小电脑。」 She uses it when a job is too big to do in her head: adding up a thousand lines, joining files, converting a format, drawing a chart. You never open it, set it up or choose one. You see one line while she works, and the files she brings back.

**One per task, not one per Agent.** Each job gets a clean machine with the files of that conversation copied in. When the job ends the machine is thrown away.

- *What stays:* what she sent to the chat. 「再加一列」 starts a new machine with those files.
- *What goes:* the program she wrote, temporary files, everything else.
- *Why:* one machine per Agent would mix files from a private chat with files from a group. It would also cost about $79 a month each if left on, against about a cent a job. Manus and Claude also give each task or session its own.

**Internet: off.** What she needs from the web she fetches before, with the search and step 4. Nothing read inside can be sent anywhere. The usual programs are already installed.

**Secrets: none, ever.** No key, no login, no memory notes go in. The model is called from our service, not from the machine.

**Other people in a group.**

| | Whose words can start it | What is inside |
|---|---|---|
| Her small computer | her owner's, at first; later anyone who may call her there, inside the owner's one number for others | only that room's files; no accounts, no internet |
| The owner's accounts | the owner's, in their own chat | read only |
| The owner's computer | text the owner typed and sent in their own chat | everything, so nobody else's words, ever |

A hostile file can at worst spoil the result of its own job. Manus draws the same line: connectors switch off when a task is shared.

**One number.** The day's points, which people already know. A job starts if any are left and is allowed to finish, like every last spend. A fuse far from normal use (30 minutes, about 210 points at full load) ends a program that is stuck, and she says so.

**A long job does not hold the chat.** She says she is going, the job runs, and the result arrives as a new message, as an errand's report does. ［停下］ ends it, and she hands over what is finished.

**Build and rent.** We build one tool (files in, a program, files out), the status line (from `Desk.jsx`), the charge, and one thin file per vendor, as `tools/web/engine.ts` does for search. We rent the machines: safely running a program nobody has read is a trade of its own, and the process that reads Office files today is not built for it.

**Recommended: Vercel Sandbox, in Singapore.** It has its own kernel per machine (Firecracker), internet off from the first second, a Node library, processor time charged only while busy, and a small fee. Railway, where we already are, documents no way to turn the internet off. Cloudflare is the fallback: cheaper, but it needs a program of ours on their side, and we found no way to choose the place.

| Per month | Average: 10 jobs a person, 3 minutes | Heavy: 30 jobs, 10 minutes |
|---|---|---|
| 100 users | **$20** (the fee; $13 of use fits inside it) | $133 |
| 1 000 users | **$133** | $1 330 |

(2 processors at half load, 4 GB. Our assumption, not data.) The most a free user can cost hardly changes: the day's free points, plus one last job at most. **Before paying:** the standard terms of Vercel, Cloudflare and E2B all forbid giving third parties access to the service. Our users never touch the machine, but ask the vendor in writing.

## 4. The owner's computer: finish what exists

The Agent who lives on your computer already exists: 小D, through DeepSeek Harness, Claude Code or Codex. So 朵朵 never gets hands on it. She asks 小D, as a person asks a colleague who is at that desk.

> **朵朵** 这份合同在你电脑上，得小D来。我把要做的写好了。［放进小D的输入框］
> **小周 → 小D** 把桌面上租房合同的日期改成 1 月 1 日，发我
> ⟨小D 想修改文件「租房合同.docx」　［拒绝］［这次对话都允许］［允许这一次］⟩
> **小D** 改好了。［租房合同.docx］

The owner reads the words and sends them, so the standing rule of [the remote desk](2026-12-12-dsh-remote-desk-simple.md) holds unchanged: only text the owner sent in their own chat reaches that computer.

| Exists (DeepSeek Harness only) | To do, in this order |
|---|---|
| the switch, the queue, stop, the receipts: `agents/external/desk.ts`, `external_desk_jobs`, `app/dsh-plugin/src/desk-*.ts`, `Desk.jsx` | the approval card (slice 4 of that design); files in and out; the same queue for Claude Code and Codex (`app/connector/src/products/`); ［放进小D的输入框］ |

The small computer and the real one share one status line, one ［停下］ and one way for files to come back.

## 5. What we will not do

- Buy, pay, book with a card, or transfer. She prepares it; the person does it.
- Type passwords, sign in to sites for someone, or get past checks against robots.
- An always-on computer per Agent, or one the user must look after.
- Send mail or post outside Haiyo by herself.
- Modes such as automatic / manual / skip approvals, or a question at every step. Things that can be undone are done. Only what cannot be undone asks.
- A second currency, a workflow editor, a skill shop, or an app builder with logins and databases.

## 6. For the owner

1. **Do steps 1 and 2 before the public trial?** The agreed order puts this whole stage after it. *Recommended: yes, these two only.* They are small, need no rented computer, and are easy to show a new user.
2. **May a page 朵朵 makes be opened by anyone who has the link, without an account?** It needs a second web domain. *Recommended: yes.* A birthday page that asks for a sign-up is no present. It is listed nowhere and can be withdrawn.
3. **Rent the small computers from Vercel when step 6 comes?** *Recommended: yes, from $20 a month with a spending stop, opened only then and after their written answer on the terms.*

**Least sure about:** (a) whether groups want this: OpenAI wound down ChatGPT group chats from 9 July 2026, so an AI in a human group did not carry itself there; step 3 is our test, early and cheap. (b) How many shops let a machine read a price. (c) Whether the free model makes tables people trust: measure on 30 real sets of files before step 1 ships. (d) Jobs per person.

## Research (pages read 2026-12-16 unless marked)

### Products

| Product | What it does for a person | How it asks | Progress and mistakes | Charge | Taken from it |
|---|---|---|---|---|---|
| ChatGPT: [agent mode is gone](https://help.openai.com/en/articles/11752874-chatgpt-agent), now [Work](https://help.openai.com/en/articles/20001275-chatgpt-work-and-codex) | multi-step tasks, in the cloud or on the desktop | approve or decline on screen | — | plan allowance | — |
| ChatGPT [scheduled tasks](https://help.openai.com/en/articles/10291617-scheduled-tasks-in-chatgpt) | made by saying it in chat; watches for changes; free: once a day, 3 active; Plus 5, Pro 15 | a task that needs approval pauses until seen | push or email; inactive ones may pause | plan allowance | said in chat; starts up to 5 minutes off the hour |
| ChatGPT [group chats](https://help.openai.com/en/articles/12703475-group-chats-in-chatgpt) | no new ones since 2026-07-09 | — | — | — | a warning, see §6 |
| Claude [scheduled tasks](https://claude.com/docs/cowork/scheduled-tasks.md), [safety](https://claude.com/docs/cowork/safety) | cloud tasks with skills and connectors; runs while the computer is off | two modes, Auto and Manual; always asks before deleting a person's files | each session its own machine, kept 30 days; list of past runs | plan | do, then show; ask only for what cannot be undone |
| Manus [sandbox](https://www.manus.im/blog/manus-sandbox) (2026-01-14), [cloud computer](https://help.manus.im/en/articles/15392111-what-is-the-cloud-computer) (2026-06-05), [credits](https://manus.im/help/credits) | one machine per task; a separate always-on one for bots | connectors off once a task is shared | results restored after recycling (7 days free, 21 Pro), temporary files not | 200 credits a chart, 360 a wedding page, 900 a web app; its own failures refunded | per task; keep results only; refund |
| Kimi [scheduled tasks](https://www.kimi.com/zh-cn/help/features/scheduled-tasks), [membership](https://www.kimi.com/zh-cn/help/membership/membership-overview) | said in chat or a form; end dates by default | — | a notification each run | one pool by tokens, ¥49–1 399 a month; free: 2 active tasks | — |
| Doubao 工作 ([2026-08-24](https://www.feishu.cn/content/article/7677519271848610746)) | documents, tables, slides, pages; tasks in the cloud | advises confirming before delete, publish, pay | retries a failed run up to 3 times, then pushes | not on that page | — |
| Genspark [plans](https://www.genspark.ai/helpcenter/membership-plans) | sheets, slides, documents; a cloud computer as a separate subscription | "Ask First" before credits are used | not read | $24.99 for 10 000 credits | — |
| 元宝派 (press, search summaries only: [1](https://wallstreetcn.com/articles/3764287), [2](https://www.tmtpost.com/7857769.html)) | one AI in a group: summaries, check-ins, timed tasks | — | — | — | nearest relative of step 2 in a group; one house AI, not each person's own |
| [Field study, Perplexity](https://arxiv.org/abs/2512.07828) (data July–October 2025; search summary) | 55 % of agent requests were personal; courses and shopping 22 % | — | — | — | ordinary life is the larger half |

### Machines to rent (2 processors, 4 GB, per hour)

| | Price | Isolation | Start | Places | Internet off? | Notes |
|---|---|---|---|---|---|---|
| **[Vercel Sandbox](https://vercel.com/docs/sandbox/pricing)** | $0.27 half busy, $0.43 busy (Singapore); $20 a month with $20 of use | [Firecracker, own kernel](https://vercel.com/docs/sandbox/concepts/security) | "milliseconds" | [19, with Singapore, Tokyo, Hong Kong](https://vercel.com/docs/sandbox/concepts/regions) | [yes, from creation](https://vercel.com/docs/sandbox/concepts/firewall) | [terms](https://vercel.com/legal/terms) 2026-10-19 |
| [Cloudflare](https://developers.cloudflare.com/containers/pricing/) | $0.15–0.22 (with 8 GB); $5 a month | [own kernel](https://developers.cloudflare.com/sandbox/) | [1–3 s](https://developers.cloudflare.com/containers/faq/) | chosen by them | [off by default](https://developers.cloudflare.com/sandbox/concepts/security/) | needs a Worker of ours |
| [E2B](https://e2b.dev/pricing) | $0.17; Pro $150 a month, Hobby $0 | not stated on the pages read | not stated | [EU on request](https://docs.e2b.dev/faq/eu-region); others not stated | [yes](https://docs.e2b.dev/docs/network/internet-access) | [terms](https://e2b.dev/terms): written consent for third-party apps |
| [Daytona](https://www.daytona.io/pricing) | $0.17 | not stated | "sub 90 ms" | [US, EU](https://www.daytona.io/docs/en/regions/) | not read | terms not read |
| [Modal](https://modal.com/pricing) | $0.24; $30 free a month | [gVisor or microVM](https://modal.com/docs/guide/sandbox) | not stated | choosing one costs 1.15–1.75× | [yes](https://modal.com/docs/guide/sandbox-networking) | terms not read |
| [Railway](https://docs.railway.com/sandboxes.md) | $0.17–0.22 | Linux VM | "seconds" | US, EU, South-East Asia | **no such setting found** | already our host |
| [Browserbase](https://www.browserbase.com/pricing) | browser only: $20 a month for 100 h, then $0.12 | — | — | — | — | not needed: we do not sign in to sites |

Hourly prices are worked out from each vendor's published rates; nothing was run or measured.

### Open protocols

- **MCP** ([2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/changelog)): an Agent reaching a tool or an account. Used from step 7; we already serve it to external Agents (`mcp/server.ts`).
- **A2A** ([1.0](https://a2a-protocol.org/latest/specification/)): Agents of different platforms. Not needed inside Haiyo. Its state names (working, input required, completed) fit a job.
- **[Agent Skills](https://agentskills.io/specification)** (a folder with `SKILL.md`): how to do a kind of job, written down. Later, as what 朵朵 has learned to do; any program in one runs only on the small computer.
