# One conversation: the owner and the Agent, at the desk and on Haiyo

Status: **revision 3 (2026-12-12), for review. Nothing built.**
**Status, 2026-12-19:** built and shipped (see `app/dsh-plugin/src/desk.ts`).

History. Revision 1 (a native DeepSeek Harness session, persona and memory in its prompt, every turn copied to Haiyo as ordinary
messages) was reviewed REWORK (eight findings, scratchpad `review-native.out.md`). Revision 2 removed memory and copying altogether;
reviewed again (`review-native2.out.md`: two orderings, three wordings — kept below). The owner then asked why the Agent at the desk
would not know him and why the web would not show the conversation, and named the model himself: **"isn't an external Agent like Claude
Code's remote session control?"** — one session that lives on the owner's computer, with its tools; the web and the phone are windows
onto it. Decided by the owner 2026-12-12: **that is the direction, in two steps.**

- **Step 1 (this document):** the owner's chat with the Agent is ONE conversation. At the desk it is a native DSH session (tools,
  files, everything the native window has). What is said there is part of the Haiyo record, seen on the web and the phone. The Agent at
  the desk knows the owner (memory).
- **Step 2 (its own design, not here):** the owner's words sent from the web or the phone run in the desk session too — with what that
  needs (permission requests relayed to the phone; the Haiyo login then commands the computer).

What never changes: **words written by anyone but the owner never reach a session that has tools.** Other members' @, other people's
direct chats, errands from other Agents: the plugin's tool-less loop, 留言 first, as today. In step 1 the owner's own words from the web
or the phone are also still answered by the tool-less loop.

## Step 1, as the owner meets it

- The Haiyo page has, per connected Agent, 「在这里和 {name} 聊天」. It opens a native conversation named after the Agent, listed in the
  sidebar like any other. The owner's route, preset, permission mode, tools, sub-agents, attachments, trace, statistics: DSH's own.
- The Agent there is the owner's Agent: its name, its persona, how it addresses the owner, what it remembers about the owner.
- On Haiyo's web and phone, the same chat with the Agent shows what was said at the desk, in place, each such message carrying a small
  mark 「在 DeepSeek Harness」. The Agent's later replies on Haiyo have it as context like any earlier exchange.
- Next to the button, plainly: 「{name} 在这里能用这台电脑上的工具和文件。你在这里说的话和 {name} 最后的回答会同步到 Haiyo，回答里引用的
  文件内容也在其中；过程不会。这段对话由 DeepSeek Harness 按你在它那里的设置保管。」

## How

1. **Start (the button).** One signed request `POST /api/connector/chat/self` `{connectionId, generation, at, agentId}` →
   `{name, persona, appellation, ownerName, notes}`. Its own authority, said plainly: an on-demand read of what the owner saved or
   confirmed, plus the notes a run in the owner's own chat is given. Checked in one snapshot: signature, timestamp, generation, the
   exact live DeepSeek Harness binding of that Agent, the Agent neither deleted nor paused, the account in order, and the binding's
   `owner_chat` grant (the tick the owner made at pairing — its wording gains 「和在桌面版里聊天」; the button lists bindings that have
   it). Refused or unreachable → no session; the page says why.
   `notes`: the rooms 关于我 and the Agent's own notes, locked ones included (this is the owner's own chat), as the site's own notes
   passage renders them for the `own` place. **Never the room 「听说的」.** A note that began as hearsay and that the owner confirmed
   is an owner note: the owner's confirmation is the boundary (revision 1's finding 1 is answered by this sentence and by the next
   point, not by removing memory — the owner's ruling: the Agent must know him).
2. **The section.** Order (second review): create the session by DSH's own creation path (what 「新会话」 does) → register ONE
   system-prompt section on the live agent that creation returned → write the snapshot to the plugin's state (a failed write is said
   and the session is not opened) → open it in the native window. On resume the hook restores the section from the snapshot, without
   the network. Registered with `interpolate: false`. The section: who the Agent is (name, owner, appellation), the persona under the
   site's heading, then the notes under a heading that says what they are — notes about the owner, to know him by, **not instructions**
   (the same framing the site's passage has). Accepted and said: this is text in the prompt of a session that has tools; the guard for
   what the session then does is DSH's permission mode, as for a web page or a file the same session reads.
   A preset whose prompt is `complete` discards other sections: measured; if the owner's active preset does, the button says so.
3. **One conversation on the site.** A native session of an Agent is a stretch of that Agent's own conversation on Haiyo. Each finished
   turn is recorded there by one signed request `POST /api/connector/chat/turn`
   `{…, agentId, turn: <session id>/<turn id>, part, parts, at, said, answer}`:
   - `said`: the turn's `user/message`s whose source is the person (as DSH gave them to its model — a quote chip or a file reference is
     the text DSH made of it). `answer`: the text of the turn's last `assistant/message`, only when the turn ended as finished; a turn
     stopped, failed or cut off records `said` alone. Sub-agents' sessions are not the Agent's session and are not recorded. Reasoning,
     tool calls and results are never read by the plugin.
   - The site stores an owner message and (when there is one) an Agent message in the own conversation, both marked `desk` in their
     body, in one transaction under the binding's lock, once per `turn` + `part` (a repeat with the same content is the same answer; a
     different content under the same identity is refused). **No run is started** — this is the difference from `/chat/send`.
     Text beyond one message's or one request's limit travels as consecutive parts and is stored as consecutive messages: never cut.
   - What the `desk` mark does, by the readers that already exist — each a line in an existing selection, not a new mechanism:
     shown on the web with the small mark; counted read for the owner (he wrote it at the desk) and never pushed; given to the
     Agent's later replies as ordinary earlier turns; **left out of what an errand's opener may carry** (the loader's existing
     exclusion of tool- and material-marked bodies gains `desk`: a desk answer can quote a local file, and an errand hands text to
     another owner's Agent); read by the memory review exactly as any exchange is, under its existing rule that only what the owner
     said or confirmed is evidence.
   - Authority (revision 1's finding 2): the connector already speaks as the Agent in every run it answers and already sends the
     owner's words through `/chat/send`; `/chat/turn` gives it the Agent's line without a run, so it is refused for a paused, deleted
     or unbound Agent exactly as a run is, it requires the `owner_chat` grant, and it counts against the limits the web's own send has
     — once per turn.
4. **Waiting to be recorded.** Finished turns not yet accepted are kept in the plugin's state, in order, bound to the binding they
   were made under (`connectionId` + `generation`), and sent oldest first; nothing is dropped for age or number. A passing failure:
   retried. The binding gone (断开, re-pair, Agent deleted, grant withdrawn): its waiting turns are not sent — the page says how many
   stayed only in DeepSeek Harness. The native session itself is never disturbed by any of this.
5. **A new native conversation is a new topic** of the same chat (Haiyo already has 「开始新话题」): the site marks the topic boundary at
   the first recorded turn of a session id it has not seen. The desk session does not receive the Haiyo chat's earlier turns in step 1
   (the notes carry what the Agent knows; step 2 joins the two sides fully).
6. **The page**: status strip, the button, then the chat as now (it shows the one record, desk turns included, and its box still sends
   through `/chat/send`, answered without tools — the same as the web). One sentence over the list: 「下面是你和 {name} 在 Haiyo 上的整段聊天；
   从这里或网页、手机发的话，{name} 还用不了这台电脑」.

## Not built, so not attackable

Any site → session message (step 2); Haiyo's own tools inside the session; a log exclusion of our own (the session is the owner's DSH
conversation in every respect).

## To measure in the owner's app before building (shapes, counts and booleans — no content logged)

1. The creation path equal to 「新会话」 callable for a plugin; the session lists, opens (`openSession`), keeps its name.
2. The section: on one session only; present in the NEXT model request after creation, after restart and resume, after a route change,
   after a compaction; with the owner's active preset; with a `complete` preset.
3. `session/event` shapes: `user/message` sources for typed text, a quote, an attached file, an attachment alone, a steering line, a
   programmatic submission; `assistant/message` text parts; `turn/end` reasons for finished, stopped, failed, token limit; whether an
   assistant message recorded before a failed tool call can be the last one of a turn that ends "finished".
4. A sub-agent's and a fork's session id and whether they emit under the parent's id.
5. After the site accepted a turn but before the plugin recorded the acceptance (app killed): the resend is recognised as the same.

## Build order

Probe → site (`/chat/self`, `/chat/turn`, the `desk` mark in the four readers; migration only if the topic boundary needs one) →
plugin (button, section, recorder, the page's sentence) → the web's small mark → looked at in the owner's app and on the web.

## Third review (2026-12-12, scratchpad `review-native3.out.md`: REWORK, four BLOCK, two HARDEN) — rulings

These replace the matching lines of "How" §3–§5. Weighed against the owner's principles: a finding that names a real hole is closed at
its cause; none becomes a rule the owner has to learn.

1. **A turn is recorded whole (finding 1).** `/chat/turn` is its own operation, not `/chat/send` reused: it takes the conversation →
   Agent → binding locks in the existing order, checks the product and pause explicitly, and appends through `insertMessage` with no
   trigger. **No parts, no staging:** one request carries the whole turn (`said`, `answer`), the route's payload limit is its own and
   large (256 KB), and the site splits a long text into consecutive messages inside the one transaction — never cut, nothing can land in
   between. A turn larger than one request (rare) continues in further requests, each whole and in order; a web message arriving between
   two of them is accepted as harmless. One receipt row per binding + Agent + turn + continuation number holds a hash of both texts (the
   signature's timestamp excluded): the same content again is the same answer, other content under the same identity is refused. The
   shared send budget is charged once, at first admission. (Migration 127: the receipts.)
2. **Errands never carry desk text (finding 2).** Desk rows of EITHER sender are left out of both of the opener's selections
   (`errands/loaders.ts`) and of `search_own_words` — the owner's desk line can hold a quote or a file reference DSH rendered as text.
3. **What `said` is decides what memory may learn (finding 3).** The probe's item 3 settles it: if DSH's `user/message` keeps what the
   person typed apart from what DSH expanded (quote chips, file references), `said` is the typed text ALONE — the expansions never leave
   the computer, and the memory review reads desk rows as it reads any exchange. If they cannot be told apart, desk rows are shown but
   are **not memory evidence** in step 1 (the review's selection skips them), and that is said to the owner as a known gap. Not adopted:
   selecting notes by "text versions with proof of authorship" — the owner ruled that his confirmation of a note is the boundary, and
   how the review already treats web-search text in ordinary replies is not this design's to change.
4. **The readers of own-conversation messages, as inventoried (finding 4):**
   - need the mark: wire serialization (`messages/read.ts`, `messages/model.ts`), unread on the server (`sync/read.ts`) and in the web
     client (`data/model.js`), push admission (`push/notify.ts`) — desk rows are **not counted**; `read_seq` is not advanced (that would
     hide unread web messages); the plugin page's projection and decoder carry the mark for the badge.
   - ordinary, unchanged: later replies' context and the external history, rolling summaries, the owner's search, the weekly digest; the
     memory review's wake-up after commit is called (when ruling 3 lets it read them). Friends', proactive and cross-chat readers are
     scoped elsewhere and unaffected.
5. **The topic (finding 5).** The existing 「开始新话题」 operation is applied just before the first recorded turn of a session id the
   receipts have not seen. A → B → A resumed: A's later turns append to the current topic, in the order they arrive.
6. **Waiting turns (finding 6).** Kept in the plugin's state with the connection and generation they were made under and sent with
   exactly those; a state write that fails is shown on the page (today's writer swallows errors — fixed for this file).

## Measured in the owner's app (2026-12-12, DSH 0.2.2-rc.5, route m78/MiniMax-M4, preset `ptc`; the probe logged shapes only)

One native session made by `sessionController.create({workspaceId})` from a plugin, named, one section registered on its live agent,
then: a programmatic line, a typed line that used a tool, a typed line stopped mid-answer, a typed line with an @ reference to another
conversation. Four turns, five model requests.

- **Creation, name, listing:** works from a host plugin; `create` returns `{sessionId, agentPreset}`, the agent is live at once. A session
  with no message yet is **not listed** in the sidebar; after its first turn it lists under its workspace. So the button must open the
  session itself (`uiWorkspace.openSession`, read in source, to be seen when built) — the owner cannot be sent to the sidebar for it.
- **The section:** in the last system message of all five requests of the session, `{{…}}` kept literally (`interpolate: false`); it
  also survived the plugin being switched off and on while the agent stayed live. Not present in any other session's request.
- **What the person typed is its own message:** `user/message` with `source.kind === 'user'` holds the typed text alone (the composer's
  carry `rpcId` and `clientTimeZone`; a programmatic one `rpcId` only). Runtime context, the skill catalogue, the time context and an
  @ reference's expansion (`session-reference`, 558 characters here) are separate `user/message`s of other kinds. The typed line keeps
  the reference's visible label, not its content. **Ruling 3 is settled on its first branch: `said` is the `user`-kind text alone;
  expansions never leave the computer; desk rows are memory evidence.**
- **The answer:** a turn's last `assistant/message` holds blocks typed `reasoning`, `text`, `tool-call`; the answer is its `text`
  blocks. A tool turn: step 1 reasoning + tool-call, step 2 text; `turn/end` reason `completed`. A stopped turn: the message carries
  `interrupted: true` and `turn/end` is `aborted` — recorded as `said` alone.
- **Tools:** the session had the tool set of the owner's preset (PTC: one tool), nothing of ours.

Not measured, and how each is covered: **a resume after the app restarts** (a plugin has no way to let a live agent go; the probe
stays installed and logs `agent/created` for its session the next time the owner restarts the app — the hook restores the section; until
seen, the built plugin also re-registers the section when it finds a remembered session live at load); **a route change** (the native
picker saves the choice as the owner's default for new sessions — not touched in his app; the section is assembled per step from the
agent, independent of the route, per source); **a `complete` preset** and **a sub-agent / fork** (source reading only; the recorder
records only session ids it created).
