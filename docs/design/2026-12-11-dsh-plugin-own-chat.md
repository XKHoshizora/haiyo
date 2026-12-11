# The Haiyo page in DeepSeek Harness shows and writes the owner's own chat with the Agent

Status: **revision 2 (2026-12-11), to be built.** Owner's decision (2026-12-11): the page shows the conversation and takes input —
only the owner's own one-to-one chat with this Agent — and the record stays (it is Haiyo's own conversation, the same one the web
and the phone show; nothing is added to the app's workspace list). Adds to `2026-12-11-dsh-desktop-plugin.md` (built, walked live).

Revision 1 put three new frames and a push on the connector's socket; its review (REWORK, 8 BLOCKs) found most of them in what a
second live transport drags in: revocation tied to a socket's life, the run frames' budget shared with scrolling, a raw event
stream to filter, replay holes after a reconnect. **Revision 2 has no socket frames and no push**: the page asks, the site answers.

## What the owner gets

Under the page's status line: his chat with the Agent — earlier messages (more on scrolling up), new ones within a few seconds, a
box to type in (Enter sends). What he types is his message in Haiyo exactly as from the web; the Agent's answer is a run like any
other. Tomorrow the whole chat is there, because the page reads Haiyo's record each time.

## How

1. **The grant is one boolean on the Agent's binding** — `external_agents.owner_chat`, default false — set only by the owner on
   the web, by a request that says so, for a product whose route is `plugin`:
   - a new Agent: the card's last step before creation shows the line 「允许在 DeepSeek Harness 的 Haiyo 页面里查看和发送你和 {name}
     的单聊」 (a ticked box he can untick); creation carries `ownerChat` as shown.
   - pairing an existing Agent again: the same line on 确认; the new binding takes what that 确认 carried — never the old value.
   Rows that exist, a request that omits it, and every other product: false. (Review 2.)
2. **Two signed requests, no socket** (`POST /api/connector/chat/read`, `/send`): the body names the connection and its
   generation and a timestamp (±60 s), sent as one string `payload` with `sig`, the pairing key's signature of
   `haiyo-connector-chat\n<path>\n<payload>` — the pairing status call's scheme. **Each request passes one check, fresh, in the site**: the connection is live at that generation, the signature
   holds, the Agent is bound to this connection now, `owner_chat` is true, and the conversation is
   `agent_conversations.conversation_id` of that Agent and the connection's owner (one per Agent by the schema, made with the
   Agent; missing → refused). 断开, delete or pairing again changes a row that check reads, so the next request is refused —
   nothing to close. (Review 3.)
   - `read {agentId?, after?, before?}` → `{agents: [{agentId, name}], messages, older, latest}`. `agents`: this connection's
     granted bindings — how the page learns which chat is its own, also for an Agent made after the plugin connected or paused
     (review 7); with none, the page says 「重新配对后可以在这里聊天」. With `agentId`: at most 30 rows — `before` for older pages,
     `after` for what is new since the page's newest (`latest` is the cursor); the page polls `after` every 3 s while it is
     open and at once after a send, so a sleep, a lost answer or a restart leaves no hole (review 8).
   - `send {agentId, clientTxn, text}` → `{seq}` or `{refused: why}`.
3. **One projection** for every row the page ever gets (review 6): of that conversation, under the owner's current visibility,
   only ordinary messages spoken by the owner or the Agent — `seq`, who (owner | agent), the display text, the time, attachments
   by name. System notices, reasoning, memory cards, receipts and errand reports are not rows of it (they stay on the web).
4. **A send is the web's send** (review 4): the HTTP route's operation — account eligibility and current terms, the validated
   normalised text, the owner's send budget on the same limiter instance, store + trigger in one transaction, publish after — is
   extracted and called by both; the sender is the binding's owner; `clientTxn` makes a repeat return the first `seq` and start
   no second run. Reads spend the owner's list budget. Nothing of it touches the socket's frame budget (review 5).
5. **In the plugin**: the worker signs and makes the two requests for the page; nothing is stored on the computer (a draft lives
   in the page's memory). The page: agent picker only when the connection has more than one granted Agent, the list, the box.

## What the owner is told (review 1)

The grant reads and writes that one conversation and nothing else of his account. What a **run** carries is unchanged and not part
of this grant: an answer his DeepSeek Harness makes is given what any run of this Agent is given — the conversation, his 留言
summary, attachments the Agent may read — wherever he typed. The pairing line says the first; the page's existing three lines
cover the second. The key file on the computer, copied by another program run as him, can now also read and write that one
conversation until he disconnects on the web — said in the README.

## Not in this

Groups, 留言, other conversations; sending files or pictures from the page; edit / recall; unread badges in the app; live push
(a few seconds' poll instead); the command-line connector.

## Build order

1. Site: migration (the column), the shared send operation, the two routes with the one check and the projection; tests: another
   connection's Agent, another owner, grant false, a stale generation, a bad or old signature, a system notice in the
   conversation (absent), a repeated `clientTxn` (one message, one run), the send budget shared with the web.
2. Web: the line on creation and on 确认 for a plugin product. 3. Plugin: the two calls, the page. 4. Live walk in the owner's app.
