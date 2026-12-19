# What is free each day · 2026-12-16

Design only, nothing built. For the owner: [2026-12-16-free-allowance.html](2026-12-16-free-allowance.html). Prices: the repository's (1 point = $0.001; the free model 70 / 350 micro-points a token in / out, `docs/acceptance/batch2a/rulings.md`). Sizes: measured by rendering the prompt texts with the service's own functions. **How much people use a day is assumed: there is no real usage to read yet.**
**Status, 2026-12-19:** built and shipped (see `app/service/src/site-numbers.ts`).

## 1. What a person gets

**The amount is not mainly too small; two things make it shrink.**

1. *A chat costs more the longer two have known each other.* In an Agent's own chat the model is shown everything its window holds (`agents/context.ts`: "limited by the model's context alone"; groups stop at 12 000 tokens). The fixed part (system text with 28 notes, tools) is ~3 400 tokens, an exchange ~290 (40 asked, 250 answered). So one reply costs **0.4 points in a new chat and 3.9 after ~175 exchanges, when a 64 000 window is full** (12.4 after ~600 at 200 000): a day of 200 points is ~125 replies at first and ~50 a week or two later.
2. *The search price is out of date.* 13 points = $7 per 1 000 searches + $1 per 1 000 pages × 6. [Exa's page](https://exa.ai/pricing.md) now puts up to 10 results in the base price, with only AI summaries and further results on top: **$0.007, 7 points** (`lite`: 4). Settlement already lowers a charge to what Exa reports, so people may be paying 7 while reading 13; one real call's `costDollars` settles it.

**So: (a)** on the site's free model, an own chat shows word for word at most what a group does (12 000 tokens), older talk as the gist that already exists; Poe does this by default to make points last. That is about the last 40 exchanges; an ordinary reply then costs at most ~1.2 points (files, pictures and thinking come on top, as today). With one's own key or a paid model nothing changes: who pays, chooses. **(b)** Search 7 points. **(c)** **300 points a day.**

| One day | today, first day | today, after ~175 exchanges | proposed, for good |
|---|---|---|---|
| **Ordinary:** 30 chats (3 with a look-up, 1 with a picture), 20 turns of the Agent's social life, 10 answers to other people | 111 of 200 | **220 of 200** | **111 of 300** |
| **Full:** 80 chats (8 look-ups, 2 pictures), 40 turns, 25 answers | 311 | 556 | 265 |

(Picture 25 points as given to me: its price is only in the deployment. A social turn 0.85, `config.ts`. An answer to others 0.8.)

**One purse.** A second one for pictures and searches is a second number to understand, and "40 left but you cannot draw" contradicts the ruling that whatever is left can be spent. The last spend may overshoot, as now. The real cure for a silent Agent at the end of the day is a free model that costs the site nothing (§3).

**Others may use half of the owner's day** (150; today's default of 300 is more than the whole day of 200, so it protects nobody). Still one number the owner can change. The nominal charge for an owner's own key goes from 6 to 3, so those owners see no change.

**What the page says.** `今天还剩 212 点` with a bar; `大约还能聊 180 句，或查 22 次，或画 7 张`; `明天 09:00 恢复到 300 点`; `别人用你的 Agent，最多用掉其中一半`. Used up: `今天的免费额度用完了，明天 09:00 恢复。想现在继续，可以接上自己的模型 ›`. One next step, as OpenCode and Cline do.

## 2. Mass sign-ups

Today, opened up, 2 000 scripted accounts cost 2 000 × (200 + 20 for memory) = $440 the same day. **Guard the door, not the house: nobody who is already in ever notices.**

- **At the door:** verified mail (exists); a human check at sign-up only (Turnstile: free plan, unlimited checks; a new outside service); `name+1@` counted as the same mailbox; and **places a day for people without an invitation, 100 to begin with.** Full: `今天的新人名额满了，明天 09:00 再开；有邀请码现在就能进`. An invitation always gets in.
- **First seven days without an invitation: half, 150 points a day; then 300.** With an invitation: 300 at once. (OpenRouter too holds new accounts tighter for a few days and lifts it by itself.) A first evening (40 chats, 3 look-ups, the Agent's picture) is ~80 and an ordinary day 111, so few meet it.
- **A mail to the operator** when a day's spending passes a number (start: $30): how much, how much of it by accounts under a week old, the link to shut the door.
- **The stops that exist today must become warnings.** `TOOLS.web.siteUsdPerDay` (20) ends search for *everybody* at ~860 daily users at the 13-point cost (~1 600 at 7); `IMAGES.siteUsdPerDay` does the same for pictures. Keep them only against our own faults, at ten times the mail's number. `JUDGE.dailyLimit` (40 000, about $1) silences all unprompted talk: raise it tenfold, warn at 80 %.

If a script takes every place: $17 on day one, $119 a day after a week, ~$855 after a month if nobody reacts; hence the mail. *Signals we have:* verified mail, which invitation (`invite_uses`), age, friends and messages, own key. Two farm accounts can befriend each other, and people who only talk to Agents would be punished, so "somebody real" is for the operator's eye, not a rule. *Not now:* phone numbers, device fingerprints, keeping addresses (we deliberately do not), trust scores, waiting-list mails.

## 3. Changing the free model

| | Paid by the site (today) | A vendor's free model | Our own machine |
|---|---|---|---|
| Example | Haiku 5.5 / Luna | **GLM-4.7-Flash on Z.ai**: in, cached and out all free; made for end users too; API content not used for training; processed in Singapore | the same model: its weights are MIT, 30B-A3B |
| Cost | ~1.2 points a reply | 0 | a rented GPU, $0.59–1.09 an hour ($14–26 a day) |
| What differs | – | limits shown only inside the account (**not verified**); text only, so pictures need another model; may end | our own outages and speed |

Not usable for our people: Google's unpaid tier (people may read the content; not for EEA/UK/CH), Groq free (100 requests a day for the whole site), OpenRouter `:free` (1 000 a day at most), Cerebras ($5 once). Never a model that trains on what is said: chats hold other people's words.

**The code needs:** a free entry named for its role (`Haiyo 免费模型`, who makes it and where it runs in its details) whose id stays when the route changes, since Agents store the id; a second model to take over when the first is busy, fails before anything is shown, or cannot see a picture, the site paying the difference; a ceiling of calls at once per model; one line per model on data use, and the privacy text changed *before* the switch; and **a price of 0 must need no points**: today admission refuses any call once the purse is empty (`admit.ts` `classSql`). Then chat never stops and points are only for searches and pictures. Before any switch: persona, tool-use and three-language tests on the acceptance site.

## 4. The back office: a page 「每日额度」

**Revision 2026-12-18.** The owner removed the step-up proof because repeated prompts interrupted work and blocked testing.
Operators enter their password and authenticator code at sign-in. Changes to daily amounts and prices use that session.
Owner permission, checks against the displayed value and day, retyping large changes and audit receipts still apply.

Yes, it can, the way 站点模型 does: one `site_settings` row, deployment values underneath, `siteNumber.set / clear {name, expected, value}`, one lock, password + code, an audit row and a receipt with before → after. The owner's alone (a new permission, `site.numbers`).

| Number | Today | Proposed | Accepts | Takes effect |
|---|---|---|---|---|
| Points a day | `FREE_DAILY_POINTS`: 200 in code, 100 on the acceptance site | 300 | 50–2 000 | next reset |
| …in the first seven days without an invitation | – | 150 | 20–the above | next reset |
| Others' part | `OTHERS.pointsPerDay` 300 | 50 % | 10–100 % | next reset |
| Memory, paid by the site | `MEMORY.freeDailyPoints` 20 | 20 | 0–200 | next reset |
| Places a day without an invitation | `REGISTRATION_MODE` invite / open | 100 (0: invitation only) | 0–5 000 | at once |
| A search: points, cost | `TOOLS.web` 13, $0.013 | 7, $0.007 | 0–100 | next search |
| A picture: points, cost | `IMAGES.model` (deployment) | as it is | 0–500 | next picture |
| Mail me when a day costs | – | $30 | 1–5 000 | at once |

**Typing errors:** amounts change at the next reset, so nobody's today moves and a slip can be undone first; the dialog shows old → new in things ("普通的一天：111 点，够") and dollars at yesterday's use; more than threefold asks for the number again; outside the range is refused; 恢复 restores the deployment's value. The page lists the last changes: who, when, before → after.

**Stays in the deployment:** model routes, keys, windows; `SITE_TIMEZONE` (moves everybody's day); speed limits and calls at once; judgement thresholds (measured) and `JUDGE.dailyLimit` (tied to the vendor's quota); tool rounds. **Work to expect:** `config.freeDailyMicro` is read in 17 source files, two of them in SQL; they need one function "this person's amount on this day". Picture and search prices are fixed at start-up today.

**Order:** real search price (one setting) → history cap, measured first → the page and the amount → mail and fuses → door, first week, human check (before opening up) → the free model.

## 5. What it costs a day

| Daily users | 100 | 1 000 | 10 000 |
|---|---|---|---|
| Today's numbers, new chats → long chats | $6 → 11 | $64 → 112 | $640 → 1 120 |
| **Proposal** | **$8** | **$78** | **$780** |
| Proposal with a free model for chat (plus any machine) | $2 | $23 | $230 |
| Everybody uses everything (320) | $32 | $320 | $3 200 |

*Assumed:* 60 % light (8 chats, a search every third day) 19 points, 30 % ordinary (30 chats, 2 searches, a picture every third day) 78, 10 % use all of it; + 5 for memory; + 8 for the Agents of people who did not come that day. Judgements under 1 %. Vendors' discounts for repeated input (being built, off) are not counted, so real bills should be lower. 200 → 300 costs about $10 a day per 1 000 users: only the heaviest tenth notice.

**Weakest point:** those shares. Measure two weeks on the trial before trusting the last columns. Second: the 12 000-token cap must not make an Agent seem forgetful; compare before turning it on.

## Two decisions for the owner

1. **300 points a day, and half of it in the first week for people who come without an invitation?** Recommended: yes. (Or 300 for everybody at once: simpler, and a script's account costs nearly twice as much.)
2. **When the site opens, 100 places a day for people without an invitation, shown as full when they are gone?** Recommended: yes, raised by you on the new page as it goes well. (Or no limit, only the mail: nobody is ever turned away, and one night can cost hundreds of dollars.)

## Research (read 2026-12-16; raw page or source file, unless marked)

| Who | What is free, unit, reset | Who pays; at the end | Against many accounts | Data |
|---|---|---|---|---|
| [OpenRouter `:free`](https://openrouter.ai/docs/api-reference/limits) | requests: 20 a minute, 50 a day, 1 000 once $10 was bought; UTC day | payer not said; 429, or paid | buying raises it; "additional accounts… will not affect your rate limits"; [terms](https://openrouter.ai/terms) forbid it; some paid models are held tighter for new accounts until a few days after first paying | [own switch](https://openrouter.ai/docs/guides/privacy/logging) for free models that may train |
| [OpenCode Zen](https://opencode.ai/docs/zen/) | named models "for a limited time", two with a daily request limit | makers want feedback; a [panel](https://github.com/sst/opencode/blob/dev/packages/desktop/apps/desktop/src/session/composer/free_limit.rs): subscribe or connect a provider | free only inside its own program | per model: some train, some keep 30 days |
| [Kilo Code](https://kilo.ai/docs/gateway/models-and-providers) | rotating models; without login 200 requests an hour per address | switch model | [per account when signed in, else per address](https://github.com/Kilo-Org/cloud/blob/main/packages/web-shared/src/lib/ai-gateway/free-model-rate-limit.ts), "to stop abuse, not to meter normal use"; Turnstile; the list and its fallback are set in its back office | marks "Data collected" |
| [Cline](https://docs.cline.bot/getting-started/free-models) | rotating promotions, "limited usage quota" | then subscription, credits or own key | account needed; not through its API | may be used to improve models |
| [Cherry Studio](https://github.com/CherryHQ/cherry-studio/blob/main/docs/website/content/pre-basic/providers/cherryai/README.md) | CherryAI: Qwen3-8B, no number promised | SiliconFlow sponsors | signed requests; a [proposal](https://github.com/CherryHQ/cherry-studio/blob/main/.agents/notes/proposed/feature/2026-11-10-amd-free-models.md) requires sign-in, and one AMD key per person | not found |
| [LobeHub](https://lobehub.com/pricing), [Dify](https://dify.ai/pricing) | once: ~50 agent tasks; 200 message credits | the site; plan, or own key (Dify) | one-time amount | not read |
| [LibreChat](https://github.com/danny-avila/LibreChat/blob/main/librechat.example.yaml) | operator sets a start balance and a refill; `reset` mode does not add up | the operator | – | – |
| [Hugging Face](https://huggingface.co/docs/inference-providers/pricing) | free users: none now; PRO $2 a month | buy credits | – | – |
| [Poe](https://help.poe.com/hc/en-us/articles/19944206309524-Poe-FAQs) | points, daily, no carry-over (number not published there) | wait or buy; in groups whoever triggers the answer pays | – | – |
| [ChatGPT](https://help.openai.com/en/articles/9275245-chatgpt-free-tier-faq) | everyday text unlimited with abuse guards; pictures and files limited apart | told when to come back | guards, not described | not on the page |
| Claude, Character.AI | Claude: five-hour window (search excerpt; page 404). Character.AI: refused (403), **not verified** | – | – | – |
| [Pollinations](https://github.com/pollinations/pollinations/blob/main/shared/registry/free-model-limits.ts) | 20 a minute, 2 000 in 24 hours per account | sponsors (assumed); a priced model | needs a positive earned or paid balance | not read |
| [Groq](https://console.groq.com/docs/rate-limits), [Cerebras](https://inference-docs.cerebras.ai/support/rate-limits) | Groq 100 requests a day per organisation; Cerebras $5 once, 30 days, card needed | vendor; 429 | per organisation | [Groq](https://console.groq.com/docs/legal/services-agreement): end users allowed, no training; [Cerebras](https://www.cerebras.ai/terms-of-service): likewise |
| [Google AI Studio](https://aistudio.google.com/docs/terms) | per project; numbers only inside the account | vendor | per project, not per key | unpaid: used to improve products, human reviewers; 18+; paid only for EEA, UK, CH |
| [Z.ai](https://docs.z.ai/guides/overview/pricing) / [Zhipu](https://docs.bigmodel.cn/cn/terms/user-agreement) | GLM-4.7-Flash free; limits inside the account | vendor | misuse of several accounts may close them (Zhipu) | [Z.ai](https://docs.z.ai/legal-agreement/terms-of-use): for end users too, no training on API content. Zhipu: own products allowed, but free services "not for production" needing continuity |

**The pattern:** free models are somebody else's promotion and come and go; products that own the relationship give points or credits a day and offer one's own key as the next step; abuse is met at sign-up and per account, never by one stop for everybody (none of the pages read describes one).
