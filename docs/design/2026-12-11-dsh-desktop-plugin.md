# Haiyo for DeepSeek Harness — a plugin with a page, inside the desktop app

Status: **revision 2 (2026-12-11), to be built.** Revision 1 (a run = one fresh DSH session in a tool-less mode) was reviewed
REWORK: a DSH session is reachable by things a mode cannot shut out — the reference plugin reads other sessions into a user
message, other plugins add tools on `agent/created`, the GUI and the scheduler can steer a live Agent, the session is kept and can
be resumed or forked, the title provider makes a second model request on another route. Each could have been answered with a rule;
all five have one cause, so the cause is removed: **there is no session.**
**Status, 2026-12-19:** built and shipped (see `app/dsh-plugin/src/app.ts`).

Replaces §4.6's DeepSeek Harness row of `2026-12-01-external-agents-design.md` by the owner's decision of 2026-12-11 (DSH's users
live in the desktop app and install plugins from its market). Marks: **M** measured in the owner's real app (DSH Desktop
0.2.2-rc.5), **R** read in DSH's sources.

## The whole of it

```
 Haiyo (site)  ◄── the connector's own protocol, outbound ──►  the plugin (in DSH Desktop)
                                                                 │ a run is accepted
                                                                 ▼
                                    the plugin itself asks the model, through DSH's model service, on the owner's route:
                                    our system text · the conversation as one message · the site's two tools, nothing else
                                                                 │ the answer
 posted as the Agent  ◄──────────────── run.result ─────────────┘        nothing is left in the app
```

1. **A run is a model call the plugin makes itself** — `ctx.llm.stream({provider, model, system, messages, tools})`, DSH's one
   supported way for a plugin to call a model (**R**; what its title generator uses). No session, no Agent, no mode, no workspace:
   so no tool of the app can be offered (the request carries exactly the tools we list), nothing shows in the sidebar, nothing is
   stored, resumed, forked, titled or uploaded as a session log (**R**: the upload needs a session id; we send none).
   **M** (2026-12-11, route m78/MiniMax-M4): a 5 923-character system text reached the model; our one tool was offered, called and
   its answer read; 3.5 s; the app's session count unchanged.
2. **The loop** (ours, ~100 lines): system = the envelope's system text; one user message = the connector's `composeMessage`; tools
   = the offer's tool names, their schemas read from the site's run endpoint (`tools/list`). On `tool-calls`: each call is sent to
   the site's run endpoint with the run's token (only ever to the paired site's origin), its text result fed back; at most 6
   rounds; the run's one reply deadline (the site's 300 s) and the site's cancel abort the call. The final text is the answer
   (cut at 8 000 characters, said). An empty answer: the same call once more with the connector's reminder line, then
   `empty_answer` — the connector's rule, its code reused.
3. **To the site the plugin is a connector whose one product is `deepseek_harness`**: the connector's own pairing, key, socket and
   run frames (`app/connector/src/protocol`), bundled into the package — one implementation, not two. Site change: the product's
   `FORMS` row and the words on the connect card.
4. **Who it answers.** It spends the owner's own DSH set-up (whichever route he picked: his DeepSeek login, or a provider he
   configured), and DSH's terms forbid lending the service (**R**). So: the standing of a personal subscription (owner's ruling,
   2026-12-01) — only the owner's own acts make it run, anyone else's message is a 留言 he releases with one tap. On the wire that
   is `billing: subscription`, read here as "the owner's own DeepSeek Harness"; no key of his ever passes through Haiyo, so there
   is no second payer to confuse (review 9: ruled, not built around). No spend bound of ours.
5. **Staying harmless inside his app** (one uncaught fault in a plugin's callback ends the whole app, **R**): the protocol client,
   the key store and the tool calls run in **a worker thread** of the plugin's own; a fault there ends the worker, which is
   started again with a back-off, never the app; the key store's blocking helpers block only the worker. The main thread holds
   only the model call and the page's calls, every one caught. The package pins the DSH version it was measured on.
6. **The key** is the connector's (Ed25519, owner-only file), in a folder of the plugin's own under the DSH home — not the
   command-line connector's store. Any program run as the owner, another plugin included, could read it; that is true of every
   connector and is said in the README, not papered over (review 6).
7. **What leaves the computer**: to the site, the answer and the run's bookkeeping; to the chosen route, the run's text. Other
   plugins the owner installed can observe model calls in his app (**M**: three listen) — one plain line on the page.

## The page (「Haiyo」 in the sidebar)

- **Not connected**: 「连接 Haiyo」 → the code from Haiyo's web card → six digits to compare → connected.
- **Connected**: 在线 / 离线; the route in use with a picker over the owner's routes (default: the app's current default when he
  connected); answers today (a count); 「打开 Haiyo」 (the Agent, its 留言 and removing it live there — the plugin holds no owner
  login, so it shows no names, no message text and no waiting count: review's page note); three plain lines —
  「Haiyo 的对话用不了这台电脑上的任何工具和文件」 · 「只有你自己找它，它才回答；别人的话先成为留言，由你放行」 ·
  「回答由你在这里选的模型线路生成；你装的其他插件能看到这些调用」; 「在这台电脑上断开」 (forgets the key here; the Agent shows
  offline in Haiyo until connected again).

## Rulings on the review (2026-12-11)

1–5 (session reachable five ways): removed at the root, above. 6 (key readable by same-user code): accepted, own folder, said.
7 (faults and blocking helpers): the worker. 8 (the `FORMS` row would also cover a future ACP connector): the row is this
plugin's; an ACP form, if ever built, takes a product id of its own — nothing built now. 9 (payer): ruled in §4. Page: adopted.

## Build order

1. The package `app/dsh-plugin` (Host half, worker, page), built with the repository's bundler; unit tests of the loop against a
   stand-in model and a stand-in site. 2. In the owner's app against a local site: pair, a test turn, the owner's chat, another
   member's @ → 留言 → release. 3. The `FORMS` row and the card's words; the same walk on the acceptance site. 4. Its own
   repository, README (中 / EN), the market listing — the owner's to publish.

## Not in this

Images and PDFs to the model (shown by name, as for any model without them); answering others automatically; a conversation view
inside DSH; the headless and ACP forms; Hermes; a Mac or Linux run.
