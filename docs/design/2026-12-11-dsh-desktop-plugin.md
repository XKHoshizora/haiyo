# Haiyo for DeepSeek Harness — a plugin with a page, inside the desktop app

Status: design for review (2026-12-11). Not built. Replaces §4.6's DeepSeek Harness row of `2026-12-01-external-agents-design.md`
("a dedicated headless DSH, never the instance the owner uses") by the owner's decision of 2026-12-11: DSH's users live in the desktop
app and install plugins from its market, so Haiyo comes to them as a plugin with a page, in an open-source repository of its own.
Facts are from `ext-research-dsh-desktop-plugin.md` (sources read) and from the probe run in the owner's real desktop app on
2026-12-11 (DSH Desktop 0.2.2-rc.5; ledger); each is marked **M** (measured there), **I** (measured in the isolated home) or **R**
(read, not run).

## Why the old ruling is replaced, and what keeps its reason

The ruling kept other people's words out of the owner's own instance because there a session has every tool by default (**M**: a
plain session is offered 32 tools and a 6 314-character system prompt). The reason stands; the means change:

- a Haiyo session is created under **Haiyo's own mode** — 0 tools, the system prompt only ours (**M**: 0 tools, 32 characters, with
  the owner's six global tools and four other plugins present);
- it cannot be reopened from the app: once its run ends it is in neither the sidebar nor the search (**M**), so the fall-back of a
  reopened session to the standard mode has no door; and reopened by the app's own path it keeps the Haiyo mode anyway (**I**);
- its log is not uploaded to DeepSeek (**M**: exclusion registered and matching; **I**: the upload field absent, present in a control).

What cannot be had, and is said plainly instead: plugins the owner installed can listen to every session's events, Haiyo's included
(**M**: three of his do). The owner agreed (2026-12-11) to one plain line on the plugin's page; people talking to the Agent see the
existing 「外接 · DeepSeek Harness」 mark and nothing new.

## The whole of it

```
 Haiyo (site)  ◄──── the connector's own protocol, outbound from the owner's computer ────►  the plugin, inside DSH Desktop
                                                                                              │ a run arrives
                                                                                              ▼
                                                    one fresh session in Haiyo's mode: no tools but the site's two, our system text
                                                                                              │ the model's one answer
                                                                                              ▼
 the answer is posted as the Agent  ◄──────────────────────── run.result ─────────────────────┘      the session ends, unseen
```

1. **One package, `haiyo-dsh`**, two halves as DSH plugins are (**R**): the Host half (Node, in the Desktop Host process) does all
   the work; the page half (React, in the app's window) only shows and asks. Open source, its own repository; the protocol client
   is the connector's own code (`app/connector/src/protocol`), built into the package — one implementation of pairing, signing, the
   socket and the run frames, not two.
2. **To the site the plugin is a connector whose one product is `deepseek_harness`**: the same pairing (a code from the web card,
   six digits compared, 确认), the same per-connection key, the product bound to the connection at pairing
   (`2026-12-10-connector-several-products.md`). Nothing new on the site but the product's `FORMS` row and its name on the card.
3. **A run = one fresh session, then gone.** The offer's envelope already carries the conversation, so nothing is resumed and no
   session is kept alive between runs (the connector's model for Codex). The session is created with Haiyo's mode recorded, in a
   workspace folder of the plugin's own, on the route the owner chose on the page (§The page) — never "whatever is default now".
4. **Haiyo's mode** (a preset the package declares; **M**/**I**): a complete persona whose text is one variable — filled per run
   with the envelope's system text at the session's own scope (**I**: a session-scope variable overrides the mode's); an empty
   allow-list for every inherited tool, a guard that denies every call, and approvals answered "rejected" for its own sessions.
   The site's two tools (`read_more`, `read_attachment`) are registered **on the session**, not in the mode — the mode's empty
   allow-list hides the mode's own tools (**I**), while tools of the session's own scope are exempt (**R**; to be measured, §Open) —
   and the guard lets exactly those two names through.
5. **Who it answers.** It runs on the owner's own DeepSeek Harness set-up — his login or his key, his balance — and DSH's terms
   forbid lending the service (**R**). So it has the standing of a personal subscription, which the owner ruled on 2026-12-01: only
   the owner's own acts make it run; anyone else's message becomes a 留言 he releases with one tap. No spend bound of ours is
   needed for that, and none is built. (Answering others by itself would need a price table and a cap of our own — not in this.)
6. **Staying harmless inside his app.** One fault in a plugin's callback takes the whole app down (**R**), so: every listener,
   timer and promise of ours is caught (the probe's discipline — nine failure kinds in isolation and the real run: the host alive,
   nothing unhandled, **M**/**I**); the socket's reconnect backs off; a run has one deadline after which its session is cancelled
   and disposed; the package pins the DSH versions it was measured on and is skipped on another (**R**) until it is measured there.
7. **What leaves the computer**: to the site, the answer and the run's bookkeeping (as the connector); to the model route, the
   run's text — plus a short context block DSH adds itself with the workspace path, which holds the Windows user name (**M**: 172
   characters); the plugin's workspace is therefore a neutral folder under the DSH home, and the page says which route is used.

## The page (「Haiyo」 in the sidebar, beside 「QQ 机器人」)

- **Not connected**: one button 「连接 Haiyo」 → a field for the code shown on Haiyo's web card → the six digits to compare →
  「已连接」. (The same three steps as the connector's window, drawn instead of typed.)
- **Connected**: the Agent's name and face; 在线 / 离线; today: how many answers, how many 留言 are waiting for him (a link that
  opens Haiyo — the conversations live there, the plugin shows no message text); the route in use, with a picker over the routes he
  has configured (chosen once at connecting, changed only here); the three plain lines —
  「Haiyo 的对话用不了这台电脑上的任何工具」 · 「只有你自己找{name}，{name}才回答；别人的话先成为留言」 ·
  「这些对话和你在 DeepSeek Harness 里的其他对话一样，你装的其他插件也能看到」; 「断开连接」.
- The mode shows in the app's 模式 list (**M**: no way to hide it): named 「Haiyo（{name}专用）」, described 「由 Haiyo 插件使用，
  没有任何工具。请不要选它来聊天。」 A person who picks it gets a chat with no tools and our empty persona — harmless.

## What is measured next (the page half's probe, in the owner's app, before the build)

A tool registered on the session is offered under the mode's empty allow-list and passes the guard; a system text of real size
(several thousand characters) through the variable; whether a finished session can be deleted from the store (else they stay,
unseen — said in the page's 「清理」 if so); the page's slots and the host↔page calls on this version; the socket across
close-to-tray, sleep and an update of the plugin; our approval answer against the QQ plugin's; the login route's billing.

## Build order

1. The page-half probe (above), read by the controller; the design is corrected by what it shows.
2. The Host half against the site's protocol with a stand-in model, then the real one in the owner's app: pairing, a test turn, the
   owner's chat, another member's @ → 留言 → release — the walk Codex passed on 2026-12-11.
3. The page. 4. The site's `FORMS` row (`deepseek_harness: { subscription: "full" }` once step 2's walk and the checklist pass).
5. The repository, the README in Chinese and English, the market's listing request — the owner's to publish.

## Not in this

Answering others automatically; a conversation view inside DSH; the headless and ACP forms (kept in `lane/extacp` as a fallback,
not opened); Hermes; a Mac or Linux run.
