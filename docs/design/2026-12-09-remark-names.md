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
