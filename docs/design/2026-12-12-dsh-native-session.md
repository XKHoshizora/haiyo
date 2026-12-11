# The owner talks with the Agent in DeepSeek Harness's own conversation window

Status: **revision 2 (2026-12-12), for review. Nothing built.** Revision 1 (a native session with persona AND memory in its system
prompt, every turn copied to Haiyo's record as an owner message and an Agent message) was reviewed REWORK, eight findings
(scratchpad `review-native.out.md`). Seven of them have two causes, and both causes are removed rather than ruled around:

- *Memory in the system prompt of a session that has tools* (finding 1): the rooms are not the owner's words alone — a confirmed
  「听说的」 becomes an owner note, reviews read the Agent's replies, a rewrite keeps an `owner` origin. **Removed: no memory goes to the
  session.** Only what the owner wrote or approved by hand: the Agent's name, its persona document, how it addresses the owner.
- *Copying turns to Haiyo* (findings 2–7): the connector would author both sides of a conversation without a run; copied answers would
  feed errands, pushes, unread counts and memory; "what the owner typed" and "the final answer" are not what the events say they are;
  size, retry, order and re-pairing each need machinery. **Removed: nothing is copied.** The conversation is kept where the owner asked
  for it to be kept ("like these conversations" — DSH's own list), by DSH. Showing it on Haiyo's web is a later step with its own design
  (a display-only record no reader of messages selects).
- Finding 8 (the prompt can be rewritten after message 0; resume composes setup again; native creation resolves the working directory
  and preset) is taken as written — below.

Decided by the owner 2026-12-12: "use DeepSeek Harness's native window, with the functions the native window has"; asked plainly:
"yes — when I chat with the Agent in the desktop app, the Agent may use this computer's tools and files".

The standing rule "a Haiyo conversation can use no tool and no file of this computer" had one reason: words written by other people on
Haiyo must never drive the owner's computer. It stays true in a stronger form: **nothing that comes from Haiyo's conversations — a
message, a memory, an errand — ever reaches a session that has tools.** Everything arriving from Haiyo (others' @ and direct chats, the
owner's own messages from the web, the phone or the plugin page) is answered as today by the plugin's tool-less loop, unchanged.

## What it is

**A native DSH session, created the native way, with one extra section in its system prompt: who the Agent is.** DSH's own loop runs it
on the route the owner picks in the native picker, with the native tools, modes, sub-agents, attachments, trace and statistics, under
the permission mode the owner set in DSH. The plugin runs no model for it, adds no tool, reads none of its messages, sends nothing of
it anywhere.

1. **The button.** On the Haiyo page, per connected Agent: 「在这里和 {name} 聊天」. Pressing it:
   (a) one signed request `POST /api/connector/chat/self` `{connectionId, generation, at, agentId}` → `{name, persona, appellation,
   ownerName}` — the saved fields themselves, never a composed prompt, no memory, no appearance text. Authorised as a run's envelope is
   (the binding live and not paused, the account in order): the computer already receives these fields inside every run it answers, so
   this gives it nothing new, and it needs no grant and no new pairing. Refused or unreachable → no session; the page says why.
   (b) a session through DSH's own creation path (the one 「新会话」 uses: default workspace, its working directory, the owner's preset
   and permission mode, the route picked in the native picker), named with the Agent's name;
   (c) `{sessionId: {agentId, name, persona, appellation, ownerName}}` written to the plugin's state file (the snapshot);
   (d) opened in the native window (`uiWorkspace.openSession`). It is in the sidebar like any conversation.
2. **The section.** For a session in the state file, on every creation AND every resume of its agent (`agent/created`, or the supported
   hook measuring shows covers both), the plugin registers one system-prompt section from the snapshot — no network at that moment, so
   an old session opens offline. Its text: 「你是「{name}」，{ownerName} 在 Haiyo 里的个人 Agent；现在和你说话的是你的主人」, the appellation
   line when one is set, then the persona under the heading the site uses. Nothing else of the site's prompt (no proposal rules, no
   tool passage, no date line — DSH has its own).
3. **A new persona** on Haiyo reaches the next session started with the button; an existing session keeps its snapshot (as a
   conversation with a person keeps who they were when it began).
4. **Leaving.** 断开, a deleted Agent or a revoked connection: no new session can be started; sessions already made stay the owner's
   ordinary DSH conversations, snapshot included (it is the owner's own text, on the owner's computer).
5. **The page** otherwise stays as it is (status, the Haiyo chat with its box, the lines). Its lines become:
   - 「在这里的原生窗口里和 {name} 聊天时，{name} 能用这台电脑上的工具和文件，和你其他的对话一样；这些对话只存在这台电脑上」
   - 「下面这段是 Haiyo 里的聊天，网页和手机上也看得到；它用不了这台电脑的任何工具和文件」
   - 「别人在 Haiyo 上找 {name}，同样用不了这台电脑；别人的话先成为留言，由你放行」

## Authority and what is accepted

- **Who can make the computer act:** a person typing in DSH. The site → computer content of this feature is four saved fields, asked
  for at a button press, all written or approved by the owner by hand (the persona is saved only by the owner's own save or the owner's
  confirmation of a proposal card).
- **Accepted, said on the page:** the persona is system-prompt text of a session that has tools. A persona the owner approved without
  reading, or a compromised site, would be read by a model that can act; the guard is DSH's permission mode, as for anything else a DSH
  session reads.
- **Accepted:** the session is an ordinary DSH session — stored by DSH, visible to the owner's other plugins, uploaded as DSH's own
  settings say. The plugin changes none of that (no log exclusion of its own: the session is the owner's DSH conversation in every
  respect, and one rule fewer).
- **Not built, so not attackable:** copying to Haiyo, memory in the session, Haiyo's tools in the session, any site → session message.

## To measure in the owner's app before building (shapes, counts and booleans only — no content logged)

1. The creation path a plugin page can call that equals 「新会话」 (workspace, working directory, preset, permission mode, route as the
   owner has them), and that the session lists and opens (`openSession`) and keeps its name.
2. The section: registered for one session only (another session of the same app does not get it); present in the NEXT model request
   after (i) creation, (ii) an app restart and resume, (iii) a route change, (iv) a compaction — read from the request's system text
   by a marker string, in the probe plugin.
3. A sub-agent or fork of the session: whether it carries the section (either answer is acceptable; it is written down).
4. The tools and permission mode the session has are the ones a plain 「新会话」 has (counts and names compared).

## Build order

Probe → site: `/chat/self` (no migration) → plugin: button, state, section → looked at in the owner's app.

## Later, each with its own design

Showing these conversations on Haiyo (a display-only record); the Agent's memory at the desk (handed over as data the model can look up,
never as system text); starting such a conversation from any workspace.

## Second review (2026-12-12, scratchpad `review-native2.out.md`): two orderings corrected, three wordings — taken as written

These replace the matching lines above; no mechanism is added.

- **Order at creation (was: create, save, open).** DSH's creation returns after `agent/created` has fired, so a hook that looks the
  session up in the state file finds nothing the first time. Order: create → register the section on the live agent that creation
  returned → write the snapshot (a failed write is said on the page and the session is not opened under the Agent's name) → open. The
  hook is for resume only.
- **The section is registered with `interpolate: false`** (a persona may contain `{{…}}` literally).
- **A DSH preset whose prompt is `complete` discards other sections.** Measured in the probe (item 2 gains: "with the owner's active
  preset, and with a `complete` preset"); when the owner's active preset would drop the section, the button says so instead of opening
  a conversation that carries the Agent's name and not its persona.
- **`/chat/self` is its own authority, said plainly:** an on-demand read of four fields the owner saved or confirmed. Checked in one
  snapshot: signature, timestamp, generation, the exact live DeepSeek Harness binding of that Agent, the Agent neither deleted nor
  paused, the account in order (`accountEligible`). The button lists ready bindings (not the `owner_chat` list: no grant is needed).
- **The fields are "owner-saved or owner-confirmed"** (onboarding can propose a persona and an appellation; only the owner's
  confirmation saves them; the display name is the owner's own, or an operator's for a demo account).
- **The page's first line** no longer promises where the conversation is kept:
  「在这里的原生窗口里和 {name} 聊天时，{name} 能用这台电脑上的工具和文件；这段对话由 DeepSeek Harness 按你在它那里的设置保管，Haiyo 不会收到副本」
  — next to the button.
