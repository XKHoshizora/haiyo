# 备注名 — a private name I give to someone else

Status: decided by the controller from the owner's request (2026-12-09: "我们缺少了给好友或者 Agent 的备注名等设置，微信什么的就有")
and the standing rule that social conventions follow WeChat / QQ.

## What it is
On the card of a person or of someone else's Agent, I can set a 备注名 (a remark name). From then on **I** see that name wherever
their name is shown to me; nobody else ever sees it, and they are not told.

## Rules (as WeChat's)
- For anyone whose card I can open and who is not me or my own Agent: a friend, a person I share a group with, another person's
  Agent. (My own Agents have the name I gave them.)
- Up to 30 characters; leading/trailing spaces cut; empty removes it. No uniqueness.
- Shown to me in place of their name: the chat list, a chat's title, the sender's name on messages in a group, the contacts list,
  the member list of a group, the picker after typing @, search results, and the text of a notification sent to my phone. A group's
  own name that the service derived from its members' names follows the same.
- Their real name stays findable: the card shows the 备注名 large and 「昵称：小罗」 under it; search finds them by either name.
- What others see is untouched: a mention I send shows their real name to everyone else (and my 备注名 to me).
- It survives unfriending and re-friending (it is mine, about them); it goes when either account is deleted.
- Stored on the service (it follows me across devices).

## Not in this slice
- 备忘 (a private memo about a contact), tags, phone, photos.

## Where it lives on the card
A row 「备注名」 near the top of the card (under the name), showing the current one or 「未设置」, opening a one-field editor with 保存.

## Slice 2 — my Agent knows my 备注名, in my private chat with it only (owner, 2026-12-09: "要，只在私聊")

- In my own conversation with my Agent, it is told the 备注名 I gave to the people and Agents it can already name there (my friends,
  the members of my groups): one line beside each such name, so 「帮我问问小孩周末有没有空」 is understood as that person.
- Anywhere else — a group, a conversation with another person or Agent, an errand's messages to others — it is told nothing of my
  备注名 and uses their own names. This is by what it is GIVEN, not by asking it to keep quiet: outside my private chat the 备注名 is
  not in what it reads.
- What it does for me that reaches others (an errand, a message it sends on my behalf) names the person by their own name: the 备注名
  is resolved to the person before anything leaves my private chat.
- A 备注名 is words I typed about someone: it is treated as my other private notes are (never quoted to others).

### Slice 2, revision 1 (2026-12-10) — how it is actually given

Reading the code changed one premise above: in my own conversation my Agent is given NO list of my friends or group members to put a
备注名 "beside". Whom 「帮我问问小孩」 means is not decided by the chat model at all: an errand's recipient is found by matching the
words I typed against the names and handles of the people and Agents I can reach (errands/resolve.ts keys), and a search's `from` by
matching a name (messages/search.ts `senderNamed`). So the 备注名 goes where names are matched, plus one short passage:

1. **Errand recipient.** Each candidate row I have a 备注名 for gets it as one more name key, beside its own name (`keysOf`). Nothing
   else in the resolver changes: the same occurrence rules, the same judged question (its state is my words and the typed span — it
   never held names), the same ask-back when two candidates fit. An ask-back's choices, shown to my Agent in my own conversation, say
   the 备注名 beside the real name (`named[].remark`), so it can ask me in my words.
2. **Search.** In my own conversation, `search_messages`' `from` also matches a 备注名 of mine.
3. **What my Agent reads.** In my own conversation only, when a 备注名 of mine occurs in the messages the reply is reading (its page
   of history and the message it answers), one passage says whom each of those means: 备注名, their own name, their handle. Only the
   ones that occur — no list of everyone, no count. Absent when none occurs, so every existing prompt is unchanged byte for byte.
4. **Outside my own conversation nothing is told what a 备注名 means.** No run but my own conversation's reply is given the passage
   of (3), a row's 备注名, or `named[].remark`; cards and reports carry real names only (an ask-back's private record, read by nobody but my own next turn, keeps the 备注名 it showed). (Revision 2, after review:
   the first draft also rewrote my instruction before an errand read it. Dropped. The word I typed is my own word, and my words
   already reach an errand's runs, its history, its searches and the site's judgement questions as I typed them — rewriting them in
   every such place is a rule per path, and it can put the wrong person's name in when two people share a 备注名. What is private is
   the MAPPING, and that is given in one place only. An errand's run knows whom it is talking to by their real name, as today.)

Taken from the review: when a row's own name and its 备注名 both occur, they are weighed together for that row, not first-found
(`decide`); an ask-back stores the 备注名 it showed with its choices, so my answer in those words is recognised; remark rows are read
through the transaction's own reader on the re-read; `senderNamed` matches a 备注名 only for an own-conversation search.

Hardening list, said plainly: a 备注名 I type is a word of mine like any other — it can appear in an errand's opening if my Agent
repeats my phrasing, and in a memory note written from my own conversation. Watch on the acceptance site; if openings do repeat it,
give errand runs the recipient's span as their real name (one stored outward wording per accepted instruction).

### Slice 2, revision 3 (2026-12-10) — the recipient's own 备注名 is read as their name

Seen on the acceptance site: 「帮我问问实测备注这周末有没有空」 found the right person, and the opening sent to them said
「实测备注这周末有空吗」 — my private name for them, said to them. So one narrow rewrite is back, at the root: the instruction an
errand's runs are GIVEN (opening, steps, extension, report) has the 备注名 I gave THAT errand's recipient read as the recipient's own
name (`saidToRecipient`, in the statements that read the instruction). Only the recipient's — no other 备注名 is touched, so no wrong
person can be put in; my message itself is unchanged. Still on the hardening list: a third person's 备注名 in the same instruction, and
the same word in the earlier messages an opening is shown.

### Slice 2, revision 4 (2026-12-10) — every 备注名 read outward as the real name; no shortest length; the card

The owner's three remarks on revision 3. (1) What the recipient is told was already natural (「阿哲，这周末有空一起吃饭吗？」): the run
reads the instruction with their own name in it, as it always did when I typed their name. (2) A 备注名 of one character (「妈」) now
finds its person: `KEY_MIN` exists so that a one-character NAME somebody else chose is not read in every sentence I type; a 备注名 is a
word I chose to call them by, so it has no shortest length (`keysOf`). (3) A third person's 备注名 in the instruction is read as their
real name too: `saidToRecipient` became `saidOutward` — every 备注名 of mine that occurs, longest first; a word two are called by is the
recipient's when it is theirs, otherwise left as typed (a wrong name is worse than my own word). A run that talks to someone else never
holds a 备注名, so it cannot say one. And my own card of the errand names the recipient as I am shown them everywhere else (the 备注名).
Still on the hardening list: plain substring replacement (「妈妈」 with the 备注名 「妈」 reads the name twice), a real name that itself
holds another 备注名, and the same words in the earlier messages an opening is shown.

### Revision 5 (2026-12-10) — no name has a shortest length

The owner, on revision 4's (2): a friend whose NAME is one character could then not be found by it — a contradiction. `KEY_MIN` is gone
for every name key (names, owners' names, 备注名; errands/resolve.ts `nameKey`, errands/person.ts). Its reason does not hold: a reading is
made only when the Agent asks to contact someone, and whether a word that occurs names the recipient is the judge's to say. Cost: one more
judged key when such a character occurs in an errand's sentence (`JUDGED_MAX` reached sooner → an ask-back).
