# Haiyo as a connector for an assistant in a vendor's cloud — the simple form

Status: **proposal for the owner. The private chat (1 to 3 below) is built and closed as shipped since 2026-12-16 ([the first slice](2026-12-13-haiyo-mcp-connector.md)); answering others (4) is not. No live vendor trial.** It replaces the user-facing half of
[the first draft](2026-12-13-haiyo-mcp-connector.md) (GPT-6.3 Astra), kept as the technical reference (OAuth with dynamic registration
and PKCE, one Agent per grant, strict tool schemas, what each vendor's app allows). That draft makes the owner write a note for every
留言 and approve every outward reply — a confirmation on each step, which is the opposite of how the rest of Haiyo works.

## The one rule that cannot move

An assistant in a vendor's cloud (Codex, Claude, Grok Bot, Muse…) can usually reach its owner's mail, files and computer. So **only the
owner's own words ever go to it.** Nothing another person wrote — a message, a quote, a file name, a group's chatter — is ever served
through the connector. This is structural (the read tool has no path to other people's text), not a warning in a prompt.

## What a person meets

1. **Connect:** 连接我自己的 Agent → pick the assistant → 「复制网址」 → paste it into the assistant's connector settings → sign in to
   Haiyo → choose one Agent (or 新建). Done: 「已连接」.
2. **Their own chat with {name} just works** — when the assistant looks. They write to {name} in Haiyo; the assistant reads the owner's
   lines and answers there as {name}. It is a PULL: the assistant looks when the owner asks it to, or on the assistant's own timer
   (where the vendor has one). Until it looks, the message shows 「等 {产品} 来看」. Haiyo says this plainly at connect time: this kind of
   {name} is not always awake.
3. **Other people writing to {name}:** kept as a 留言 for the owner, exactly as for every external Agent today. The other person sees
   what they see today for an Agent that is not there. Nothing is sent to the assistant.
4. **The owner wants {name} to answer someone:** they say so to {name} in their own chat, in their own words — 「替我回小李：周三可以，
   地点你定」. The assistant writes the reply; it is sent to that person as {name}, and shows in the owner's chat with **[撤回]**.
   No "write a note in an empty box", no approval tap before each send (the first draft's two steps): the instruction was the owner's,
   the assistant never saw 小李's words, and the send can be taken back — Haiyo's usual way: do it, make it undoable.
   - Who it goes to is resolved by Haiyo from the owner's 留言 list (the assistant gets opaque references — 「留言 1」「留言 2」 — and
     the names the OWNER typed), never from an address the assistant supplies.

## The assistant's three tools (down from five)

| Tool | Does |
|---|---|
| `haiyo_waiting()` | What waits for this Agent: the owner's unanswered lines; and how many 留言 wait, as opaque references with no text and no names |
| `haiyo_read(item)` | The owner's own recent lines in their chat with this Agent (text the owner typed; no quotes, files, other authors) |
| `haiyo_answer(item, text)` | Answer in the owner's chat; or, for a 留言 reference the owner's instruction named, send the reply to that person (undoable) |

## Money

The owner's assistant subscription pays. Haiyo makes no model call for this path, so no points — said once at connect.

## Decided here, to be attacked in review

- Others' text never served: also not "earlier Agent answers", titles, member names (as the first draft lists).
- An answer to another person requires a live, owner-typed instruction after that 留言 arrived and naming it or its sender; otherwise
  `haiyo_answer` on a 留言 reference is refused to the assistant (the owner sees nothing — no card).
- [撤回] within Haiyo's ordinary recall window; after it the message stands, as any message.
- Marking a 留言 handled is the owner's own tap in Haiyo, not a tool.

## Open product questions for the owner (one at a time)

1. Replies to other people: send at once with [撤回] (proposed) — or show the owner the text first, every time?
2. Is a {name} that only answers when the assistant looks acceptable for a first version — or wait until a vendor offers a way to wake
   the assistant?
