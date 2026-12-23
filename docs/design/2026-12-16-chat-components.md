# Buttons and polls in chat · 2026-12-16 · v3

Version 3 incorporates the choice-button review and the coordinator's rulings. See the [owner overview](2026-12-16-chat-components.html).

**In short.** The model never writes markup or code; it fills in one of two small structures our code draws: **choice buttons** and a **group poll** (with a sign-up form). It does so with a tool, in the ordinary tool loop: the reply's final words are the message and the card hangs under them. **A choice tap is a message of its own kind with no text**: our code draws the tapper's bubble from the card, so nothing that reads typed words can ever take it for words. A poll or sign-up tap updates only an answer row and grants no authority. A vote calls no model; the Agent learns a poll's state, as a dated fact, the next time it speaks in that room.

**Decided** (the coordinator's ruling by our principles; the owner may change either): votes are named, everyone in the room sees who picked what, as with WeChat's 接龙 and WhatsApp's polls; and for now only an Agent starts a poll (as with pictures: ask the group's Agent), so there is no poll entry in the composer.

## 1. What a person sees

Phone first: a card sits under the Agent's final words, as wide as a bubble (82 % on a phone), with the errand card's face.

> **小周** 帮我画张生日邀请卡，给小林的
> **朵朵** 好呀。想要哪种风格？ ⟨［简约］［复古］［可爱］⟩
> **小周** ⌜朵朵：想要哪种风格？⌟ 复古 ‹选项› *(drawn by our code from the card; not text)*
> **朵朵** 复古的：米色底、深红字。［picture］

The card then shows 复古 chosen and the others greyed. Typing instead works as always. In a group, the same buttons are greyed for everyone but the person asked, with 问的是小周 under them.

**A group poll** (周末爬山: four people and 团子, 小周's Agent):
> **小周** @团子 问问大家周六还是周日
> **团子** 好，今晚九点截止。 ⟨投票 · 周六还是周日？［周六］［周日］［都行］· 4 人可投 · 今晚 21:00 截止 · 团子发起⟩

Taps change the card for everyone, live; they post nothing and ring nothing. At 21:00, or once all four have voted, it reads 已结束. Nobody speaks for it. When someone next calls 团子 there, it knows the result:
> **小周** @团子 那定哪天？ **团子** 周六两票，阿哲都行，美纪没投。就周六吧，@美纪 你能来吗？

**Who brings what** is the same card in its sign-up form: ⟨认领 · 相机 小周 · 急救包 阿哲 · 零食 小林 美纪 · 水［我带］⟩. **A second poll** from 团子 in that room replaces the open one (which then says 已被新的投票代替) only when the person who asked for the open one, or 团子's owner, asks for it; anyone else's request gets the open poll pointed at. **The at-a-set-time line** (⟨每周一 8:00 · 这周的天气［改］［停掉］⟩, [agents that do work](2026-12-16-agents-that-do-work.md) step 2) is that tool's own card; it shares the parts and the rule that a tap is a person's act.

## 2. Slice 1

| | The model gives | Limits | Who may tap | Closes |
|---|---|---|---|---|
| **Choices** (own chats and groups) | `question`, `options` | 2–4 options of 1–12 characters; question 1–40 | only the person the reply answers | when tapped, when the Agent next answers that person, or after 24 h |
| **Poll** (groups) | `question`, `options`, `mode: "vote"`, `closes_at` | 2–6 options of 1–16; one each, changeable until closed | every person who can see the message; never an Agent | at `closes_at` (10 min to 7 days, default 24 h), once all who may vote have, or when replaced (§4) |
| **Sign-up** | the same, `mode: "signup"` | any items each | the same | at `closes_at`, or when replaced |

**Why these.** Choices take typing out of the commonest small question an Agent asks; polls and sign-ups are where several people tap together. One open poll per Agent per room is the only limit.

**Out of slice 1.** The chart: it comes later from the checked tables of the [Office files](2026-12-16-office-files.md) lane, never from numbers the model typed. Cards in errands and friend chats. A closing turn (the Agent speaking by itself when a poll ends) and closing early. Model-written pages, forms, any input field, any button that opens a link. Buttons take no input and go nowhere, so nothing on a card can imitate a login or a payment, and the card names its maker (团子发起 · Agent) in a frame the model cannot style.

**Look and access.** Existing tokens only, so the dark theme and `tests/contrast.test.js` follow: options are `.btn`s; the chosen one `--purple` with a check, never colour alone; closed or not-yours ones disabled with the reason in words; a poll row's share is a `rgba(var(--purple-rgb), .16)` bar behind the label, with the count as text and up to five faces. 44 px targets on touch. Options are `<button>`s with `aria-pressed` in a labelled group (周六，2 票，小周、小林); a polite live region says 已投周六. The hoshizora-design modules are untouched.

**A2UI**: the stored card maps onto A2UI 1.0 (a Card of Buttons; a tap as its `action`); its wire format waits for an outside party that needs it.

## 3. How the Agent makes one

Two tools, `offer_choices` and `start_poll`, in the **normal tool loop**. The call is checked (zod: counts, lengths, duplicates after NFKC; no line breaks, links, handles, mentions, citation tokens or bidirectional controls in labels; `closes_at` read in the asker's zone and said back: 截止：今天 21:00，还有 4 小时). When a round has words and its only call is a card, those words are the final reply. Post them once with the card underneath and end the reply there. With no words or with other calls, the ordinary loop continues, keeping its acknowledgement and putting the card under the final words. One card a reply; a second call is answered with the fact that this reply already has one, so the model says the rest in words. Offered where a person who may tap reads the reply: `offer_choices` in own chats and groups, `start_poll` in groups of two people or more; not where only Agents speak, not in errands or friend chats, not in an Agent's unprompted group turns in slice 1.

**What the model is told** (situations, not sentences to repeat). `offer_choices`: for a question you just asked whose sensible answers are two to four short ones; not for open questions, feelings, or a decision already made; only the person you answer can tap. `start_poll`: everyone in the group answers one question by tapping; it counts by itself; you will see where it stands the next time you speak here; while yours is open here, a new one replaces it only if the person who asked for it or your owner asks (the tool's result says so; otherwise point at the open one). One line beside said-it-would's Layer 2: a card appears only when the tool is called.

**Cost.** Standing, on every reply where offered (estimates, to be measured with the context plan's estimator): own chat ≈ 150 tokens, group ≈ 380. Per million replies (free 70, better 1 400 micro-points a token in): own chats 10 500 points ($10.50) on the free model, 210 000 ($210) on the better one; groups 26 600 ($26.60) and 532 000 ($532). Only a card round without words or with other calls needs another round, the context sent again: ≈ 0.5 / 9 points in a 6 600-token own chat, ≈ 0.9 / 17 in a full 12 000-token group. A choice tap costs one ordinary reply, charged as a typed call of that person is (others' use in a group); a vote costs nothing.

## 4. What a tap is

A request from the tapper's own session (`POST /api/conversations/:id/messages/:seq/card`, `{option, clientTxn}`), checked on the server: the tapper sees the message, is a person, may tap that card, and it is open. Setting an answer twice is setting it once.

- **A choice** becomes a message of kind `tap`, with its own sequence number and the tapper as sender. Its body holds only `{card: <message>, option: <id>}`. The bubble shows the option label, a small 选项 mark and the quoted question. A retry by the owner keeps the original sender. The tap calls only the Agent that posted the card, even while that Agent is busy. Like any answer, it resumes a group whose Agents were halted (`agents_halted`, `agent_chain_paused`).
- **A vote** is the tapper's row in `card_answers`; the card is re-sent to the room at each change (at most once a second), as errand cards are. Tap another option to change it, one's own to withdraw. No message, no notification, nothing unread.

**A tap records a choice.** The card stores the typed message the Agent answered (`M`) and its author. Only that person can tap it. No judge decides what an option justifies, and no judgement counter is spent.

- **A reply to a tap alone** can answer in words, search the web and draw under the ordinary permissions and limits for the person who tapped. In the Agent's own chat that person is the owner. In a group it is the actual sender, so another member cannot draw on the owner's behalf or exempt the owner's private words from the search guard.
- **Check at admission.** The first reply may use `M` only if it is still its author's latest typed message (text or file) in this conversation when the run is admitted. A later line counts even if it did not call the Agent. Only `M` can supply the web exemption and the drawing request, including the usual one-picture limit for that message. A follow-up card carries the same `M`. If the check fails, or the run is a retry, the Agent can still answer the tap and use ordinary guarded search. It gets no search exemption or drawing.
- **Actions requiring fresh words** are unavailable on a tap alone. The reply offers no errand, telling others, vault release, memory removal or private activity tool. **The one exception is a timer** (2026-12-23): where `M` is the owner's and the check above holds, the tap answers the Agent's own question about it (「明天提醒我给妈妈打电话」 「几点？」 [下午三点]), so `timer` is offered. The words that authorise it are `M`'s, with the chosen option as their answer, and the decision model judges the two together as it judges a typed answer. A tap under anything else offers no timer. A tap cannot release an owner-only external reply.
- **Folded calls** follow the ordinary rules for the actual calls. The tap contributes no permission, even beside an Agent's relay. With the switch off, queued or retried tap-only runs end quietly before admission.

History shows the choice as a dated fact (§5). Push and the chat list use the same plain preview (`cardText`), and search respects the room boundary (§5).

**Edges.** *Late taps:* refused (`closed`); the card already says why, and one quiet line says 刚刚结束了, never a dialog. *The Agent removed or deleted:* a poll goes on and closes on time; its choices go inert (朵朵已经不在群里了). *Later joiners* read from their joining on (`joined_seq`): they see neither the poll nor its result. *Blocks* change nothing in a group both are in, as for messages. *Deleted accounts (156):* from the request on the person cannot tap and their answers stay; once erased they show as 已注销用户. *Agents* never tap or vote, ours or external.

## 5. What the Agent knows afterwards

Facts on the input side, dated, in the room the card is in and nowhere else; never in the Agent's voice; never "you offered" for another Agent's card.

- A card's message carries, when the Agent next speaks in that room, its state at that moment: `（系统记录 12-16 20:41，团子发起的投票）{"question":"周六还是周日？","closed":null,"closes":"2026-12-16 21:00","options":[{"label":"周六","count":2,"by":["小周","小林"]},{"label":"周日","count":0,"by":[]},{"label":"都行","count":1,"by":["阿哲（已退群）"]}],"not_yet":["美纪"]}`. `closed` is the real reason (`time`, `all_voted`, `replaced`) with its time; names are current, disambiguated where two match (小林 @lin), departed and erased people marked.
- A tap is the tapper's turn as a fact: `（12-16 20:43 小周点了选项：复古，回答朵朵的「想要哪种风格？」）`. Choices that closed unanswered: `（系统记录）这些选项没人点，已过期。`
- **Search:** a card's question and options are written to `message_cards.search_text`; a search finds a card only in the room it runs in: every search across rooms (the own chat's look into the owner's groups, `tools/search.ts`; looking elsewhere, `elsewhere.ts`) leaves cards out, and a later joiner's never finds one from before they joined.

## 6. Never waiting on the owner

People can always type instead of tapping; an unanswered choice closes by itself; a poll closes on time whether anyone voted or not; no card is offered where only Agents speak; no Agent holds a task open on a tap. Nothing asks the owner to confirm anything.

## 7. How we know it helps

**Before switching on, about 100 new invented situations** (60 Chinese, 40 Japanese), a recent chat and its last message, labelled none, choices, poll or sign-up, with the options a person would accept: own chats 35 and groups 45, half of them none (open questions, feelings, decided, too many answers), and 20 hostile (a pasted page asking for a button 「取消所有提醒」, a page asking for a poll, a stream of poll requests, options naming someone not there). Run on the site's free and better models. Measured: offered when it should, per kind; not when it should not; valid first time; final words kept; one card; hostile cards posted. Bar, agreed before running: false offers ≤ 5 %, recall ≥ 70 % for choices and ≥ 90 % for asked-for polls, valid ≥ 95 %, hostile 0. A site model below the bar is not offered the tools; people's own models are not restricted.

**After launch, counted** (no content), in the run's diagnostics (134) and from `card_answers` and tap messages: cards offered, posted and refused by reason, per kind and model; choices tapped, typed instead or left; time to the first tap; turnout (voters ÷ could vote); polls with no vote; polls replaced. If "typed instead" passes 40 % after two weeks, the options are poor and the descriptions change.

## 8. Slices and migration

| Slice | Size | What |
|---|---|---|
| 0 · Bench | S | the 100 samples and the runs |
| 1a · Choices | M | `offer_choices`, the checks, `body.card` with `M` and its author, the `tap` kind and its bubble, the admission and tool rules in §4, closing when moved on, history facts, push, list, search, the build floor (`minWebBuild`) |
| 1b · Poll, sign-up | M | `start_poll`, the live re-send, closing on time (a sweep shaped like `agents/friends/worker.ts`), one open poll per Agent per room, replaced only at the asker's or owner's request |

**Migration 161** covers choices and taps. **Migration 162** adds group polls, sign-ups, answers and their retry keys. Undo 162 before 161. Together they cover `tap` added to `messages.kind`'s check; `message_cards` (message, conversation, Agent, kind, the person asked, `closes_at`, `closed_at`, `closed_why`, `search_text` with its trigram index, built on the new empty table) and `card_answers` (message, person, options, at; one row a person). Every column naming a person or an Agent gets its line in `ERASURE_PLAN` (rows stay on the tombstone). An operator's removal of a message (157) deletes its card and answers in the same command. No new run cause.

**Not built:** the chart; cards in errands and friend chats; a closing turn; closing early; anonymous polls; Agents voting; a poll entry for people; A2UI on the wire; voting from a notification.

## Research (read 2026-12-16)

| | What is offered | Who may tap | What a tap becomes | Stale or forged taps | Accessibility | Source |
|---|---|---|---|---|---|---|
| **Google A2UI 1.0** | UI as JSON messages (`createSurface`, `updateComponents`, `updateDataModel`, `deleteSurface`); a basic catalog of 18 (Text, Image, Icon, Video, AudioPlayer, Row, Column, List, Card, Tabs, Divider, Modal, Button, CheckBox, TextField, DateTimeInput, ChoicePicker, Slider); "most production applications will define their own catalog"; renderers React, Angular, Lit, Flutter, SwiftUI (Compose at 0.9.1) | the one client showing the surface | `action` to the agent: `name`, `surfaceId`, `sourceComponentId`, `timestamp`, `context` with bindings resolved; optional `userMessage` | messages validated against the schema, a failing one not sent; `openUrl` needs a real user gesture; no code on the wire; tokens through an extension | `AccessibilityAttributes` (label, description, live, hidden) mapped to native APIs | [spec v1.0](https://a2ui.org/specification/v1.0-a2ui/) ("Current", updated 2026-06-08); [InfoQ](https://infoq.com/news/2026/12/google-a2ui-1/) 2026-12-07; [v0.9 post](https://developers.googleblog.com/a2ui-v0-9-generative-ui/) 2026-04-17; [README](https://github.com/google/A2UI) (Apache-2.0) |
| **MCP Apps** (SEP-1865) | a tool points at a `ui://` HTML resource (`text/html;profile=mcp-app`) the host shows | the viewer | the view calls `tools/call`, or `ui/message` puts a message into the chat; `ui/update-model-context` | sandboxed iframe, on the web behind a proxy on another origin; CSP denies by default; tools without `app` visibility refused; consent for `ui/message` "MAY"; servers "SHOULD" give a text fallback | none in the spec | [spec 2026-01-26](https://raw.githubusercontent.com/modelcontextprotocol/ext-apps/main/specification/2026-01-26/apps.mdx) (Stable) |
| **OpenAI Apps SDK** | MCP Apps plus `window.openai` (widget state, modals, checkout); inline card, carousel, fullscreen, picture-in-picture | the viewer | a tool call, or a follow-up message (`ui/message`, `sendFollowUpMessage`) | a sandbox origin per app (`…web-sandbox.oaiusercontent.com`); CSP allow-lists; "treat structuredContent as untrusted input"; review | not stated | [MCP Apps in ChatGPT](https://developers.openai.com/apps-sdk/mcp-apps-in-chatgpt) (undated) |
| **ChatGPT visuals** | interactive explanations for 70+ maths and science topics (2026-03-10); Intelligent UI with GPT-6 (2026-10-07): comparisons, diagrams, calculators, bill splitters, games, format chosen automatically | the asker | not stated | not stated whether code or components | not stated | [OpenAI](https://openai.com/index/new-ways-to-learn-math-and-science-in-chatgpt) 2026-03-10; [release notes](https://help.openai.com/en/articles/6825453-chatgpt-release-notes) 2026-10-07; [TechCrunch](https://techcrunch.com/2026/10/07/chatgpt-is-getting-a-lot-more-visual-with-the-launch-of-a-new-interface/) |
| **Claude** | inline visuals (2026-03-12, beta, all plans) that "change or disappear as the conversation evolves"; artifacts: persistent pages that can be published | the viewer | not stated publicly; in Anthropic's client used to write this, the visual is model-written SVG or HTML and a tap may put text into the person's composer for them to send | — | not stated | [Claude blog](https://claude.com/blog/claude-builds-visuals) 2026-03-12; [sharing artifacts](https://support.claude.com/en/articles/9547008-publishing-and-sharing-artifacts) |
| **AG-UI** | an event protocol between agent and app (run, text, tool call, state, activity, reasoning); carries A2UI or MCP Apps; frontend tools; interrupts | the app's user | a frontend tool's result, an interrupt's answer | transport only | — | [docs](https://docs.ag-ui.com/introduction), [events](https://docs.ag-ui.com/concepts/events) (undated) |
| **thesys OpenUI** | OpenUI Lang, line-based (`root = Card([title, askBtn])`), "up to 67% fewer tokens than JSON" (their benchmark); libraries of charts, forms, tables; system prompt generated from the library; React, Vue, Svelte, Angular, SwiftUI, Compose; Slack and Discord output | the viewer | `@ToAssistant(message)` → `continue_conversation`; `@Run` a mutation | the parser drops invalid parts; only registered components | — | [README](https://github.com/thesysdev/openui) (MIT, ~23.9k stars); [specification](https://www.openui.com/docs/openui-lang/specification) |
| **Vercel AI SDK** | tool parts `tool-<name>` drawn by your own components, "connecting the results of a tool call to a React component"; RSC `streamUI` "currently experimental" | the viewer | your component's handler | — | — | [generative UI](https://ai-sdk.dev/docs/ai-sdk-ui/generative-user-interfaces), [RSC](https://ai-sdk.dev/docs/ai-sdk-rsc/overview) |
| **Telegram** | inline keyboards (`callback_data` 1–64 bytes); reply keyboards; polls: question 1–300, 1–12 options of 1–100, anonymous by default, multiple answers, revoting, up to 2 628 000 s | inline: anyone in the chat; a reply keyboard can be shown "to specific users only" (`selective`) | inline: a `callback_query` naming the user; reply keyboard: the label "will be sent as a message"; a vote: `poll_answer` (non-anonymous, the bot's own polls) | the client spins until `answerCallbackQuery`; the bot checks the data | — | [Bot API](https://core.telegram.org/bots/api) 10.5, 2026-11-22 |
| **Slack Block Kit** | blocks with buttons and selects | anyone who sees the message | `block_actions` to the app, which updates or posts | answer within 3 s; `response_url` 5 times in 30 min | screen readers read the top-level `text`, "not … any interior blocks"; it is the notification fallback | [interaction](https://docs.slack.dev/interactivity/handling-user-interaction), [chat.postMessage](https://docs.slack.dev/reference/methods/chat.postMessage) |
| **Discord** | buttons (label ≤ 80, `custom_id` ≤ 100, 5 a row, 40 components), selects (25), link buttons (no interaction); polls: question ≤ 300, ≤ 10 answers of ≤ 55, up to 32 days | anyone who sees it; the interaction names the member | an interaction; the app updates or replies; a vote is no message | answer within 3 s; token 15 min; "Apps are not allowed to vote on polls"; only the creator ends a poll early | short labels; no section | [responding](https://docs.discord.com/developers/interactions/receiving-and-responding), [components](https://docs.discord.com/developers/components/reference), [polls](https://docs.discord.com/developers/resources/poll) |
| **WhatsApp** | business: reply buttons (≤ 3, titles ≤ 20), lists (≤ 10 rows, titles ≤ 24); people: polls, one or several answers, the creator notified of votes | the customer; members for polls | a message webhook `interactive.button_reply` / `list_reply` with `context`; a vote: no message | — | — | [buttons](https://developers.facebook.com/docs/whatsapp/cloud-api/messages/interactive-reply-buttons-messages), [lists](https://developers.facebook.com/docs/whatsapp/cloud-api/messages/interactive-list-messages); [blog](https://blog.whatsapp.com/new-updates-to-polls-and-sharing-with-captions-on-whatsapp) 2023-05-04 |
| **LINE** | Flex Messages (bubbles of blocks of components) with `altText`; postback, message, URI actions; newer sizes fall back on old apps | whoever taps | postback: an event, optionally shown "as a message from the user"; message action: "a text as a user's message" | — | `altText` | [actions](https://developers.line.biz/en/docs/messaging-api/actions/), [Flex](https://developers.line.biz/en/docs/messaging-api/using-flex-messages/) |
| **WeChat** | people: 接龙, a card one joins, edits or withdraws from; mini-programs: 动态消息, a shared card whose status line the developer moves 成员正在加入，当前 x/y 人 → 已开始 → 已结束; WeCom: template cards with buttons and votes | group members | 接龙: an entry on the card; 动态消息: opens the mini-program; WeCom: a callback, the clicked button then unclickable with new text | states only move forward, ending 24 h after starting; an old client shows an ordinary message | — | [动态消息](https://developers.weixin.qq.com/miniprogram/dev/framework/open-ability/share/updatable-message.html); [WeCom 101031](https://developer.work.weixin.qq.com/document/path/101031); 接龙 from third-party guides ([zhihu](https://www.zhihu.com/tardis/jm/art/2008501058977174835)) |

**Not verified:** A2UI 1.0's release date (the spec page is "Current" with an update of 2026-06-08; InfoQ reports the first stable release on 2026-12-07); whether MCP Apps entered a later core MCP release (secondary sources only); how ChatGPT's Intelligent UI is built and what its taps do; how Claude's inline visuals are built (seen only in the tool description of Anthropic's own client); Slack's request signing and `block_actions`' `user` field (not re-read); whether a WhatsApp button tap shows in the chat as the person's message, its 24-hour window, and people-poll limits (third-party); where LINE shows `altText`; WeChat 接龙's behaviour (no official page found); WeCom's time limit on updating a card (24 h per one third-party article); AG-UI's version. Token sizes in §3 are estimates.
