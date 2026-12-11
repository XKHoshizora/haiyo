# The Haiyo page in DeepSeek Harness shows and writes the owner's own chat with the Agent

Status: design for review (2026-12-11). Not built. Adds to `2026-12-11-dsh-desktop-plugin.md` (revision 2, built and walked live).
Owner's decision (2026-12-11): the page should show the conversation and take input — the narrow form: **only the owner's own
one-to-one chat with this Agent** — and "the record must stay, like the conversations in the app's sidebar".

## What the owner gets

On the 「Haiyo」 page, under the status line: the chat with the Agent — earlier messages (scroll up for more), new ones as they
arrive, a box to type in. What he types is his message in Haiyo, exactly as if typed on the web or the phone; the Agent's answer is
made by his DeepSeek Harness as any run. Close the app, open it tomorrow: the whole chat is there, because **the record is
Haiyo's** — the same conversation he sees on the web and the phone, never a second copy that could differ.

Not a session of the app: nothing is added to the app's own workspace list (a DSH session is what revision 1's review rejected —
resumable with the app's tools, readable by the reference plugin). The page is where the chat lives in the app; the sidebar's
「Haiyo」 entry opens it.

## How (the smallest thing that does it)

1. **The right is given at pairing, by the owner, on the web, in words.** The pairing card's 确认 step, for a product that connects
   by plugin, says one line more: 「同时允许在 DeepSeek Harness 的 Haiyo 页面里查看和发送你和这个 Agent 的单聊」. 确认 records it on the
   connection (`external_connections.owner_chat = true`). No second login, no token of the owner's on the computer. A connection
   paired before this has it false: its page shows no chat and says 「重新配对后可以在这里聊天」.
2. **It travels on the connector's socket, already authenticated by the pairing key** — three frames, nothing else new:
   - `chat.read {agentId, before?}` → `chat.page {messages, more}`: at most 30 messages of **the owner's own conversation with that
     Agent** (the `own` place), newest last; text, sender (owner | agent), time, and attachments by name only.
   - `chat.send {agentId, clientTxn, text}` → `chat.sent {seq}` | `chat.refused {why}`: posted through the site's one message path
     as the owner — so the run it starts is the owner's own act, the same standing as the web.
   - `chat.new {agentId, message}`: pushed to the socket when a message lands in that conversation.
3. **The fence, on the site, per frame**: the socket's connection has `owner_chat`; `agentId` is an Agent bound to this connection;
   the conversation is that Agent's `own` conversation with the connection's owner — looked up by the site, never named by the
   plugin. Nothing else is reachable: no group, no 留言, no other Agent, no contact list, no settings. Text only, at most the web's
   message length; the site's ordinary send limits apply. 断开 on the web, deleting the Agent or pairing again ends it at once (the
   socket is closed 4401 as today).
4. **In the plugin**: the worker relays the three frames between the socket and the page; it stores no message (the page asks the
   site each time it opens; an unsent draft lives in the page's memory only). The page: a plain message list and a text box,
   Enter to send, the Agent called by its name (the site sends the Agent's name with `chat.page` — the one name the plugin learns).

## What it costs, said plainly

The pairing key on the computer now also reads and writes **that one conversation** as the owner. A program run as the same
Windows user that copies the key file can do the same until the owner disconnects on the web. Everything else of his account
stays out of its reach. The plugin's README and the pairing line say so.

## Not in this

Groups, 留言, other conversations; sending files or pictures from the page (shown by name); message edit / recall; unread badges
in the app's sidebar; the command-line connector (no page).

## Build order

1. Site: the column, the 确认 line, the three frames with the fence and its tests (another connection's Agent, another owner's
   conversation, `owner_chat` false, a group id — all refused). 2. Plugin: relay + page. 3. Live walk in the owner's app on the
   acceptance site: pair anew, read history, send, see the answer arrive, restart the app and see the record.
