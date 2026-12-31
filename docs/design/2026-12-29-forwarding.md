# Forwarding (转发)

Pass a message, a picture, a file or a stretch of chat on to other chats. The gestures are WeChat's and QQ's. The one thing of our own: an
Agent never takes forwarded words for the words, wishes or facts of whoever forwarded them.

What other apps do, with sources: the table at the end.

## What people see

**One message.** Its menu has 「转发」. A sheet opens: a search box, the recent chats (friends, groups, own Agents; those one cannot write in are
not listed), tick up to 9, a line showing what is being sent, an optional 「留句话」, 「发送」. Sent: the sheet closes, the toast says 「已转发」, one
stays where one was. A chat it did not reach stays ticked in the sheet with the reason, and 「重试」 sends to those alone.

**Several.** 「多选」 in the same menu: a box beside every message that can be forwarded, the composer's place taken by 「逐条转发」 「合并转发」 and
「取消」. Then the same sheet. (Since 2026-12-31 the chat's own search is put aside as 「多选」 begins and is not offered while it is on: one of them at a time.) Up to 100 messages; 「逐条转发」 up to 20 (above that it is off and says 「超过 20 条，请用合并转发」).

**In the other chat.** A message of the forwarder's, looking like what was forwarded, with a small 「转发」 by its time — 「转发自 Agent」 when an
Agent wrote it, for nobody should take that for a person's writing. Nothing says who wrote it or where. 合并转发 is one card: 「甲和乙的聊天记录」
(more than two voices: 「群聊的聊天记录」), its first three lines, 「共 12 条」; opened, all the lines with name and time, pictures and files as in a chat.

**The note** is an ordinary message of the forwarder's, right after what was forwarded.

**The copy is its own message.** Recalling or removing the original changes nothing in it. The forwarder can recall it as any message of theirs.
@ in forwarded words calls nobody. A quote, buttons, votes, sources, the thinking of an Agent, and its owner's private lines do not go along.

**To an Agent** it is a message like any other: in one's own chat with it, it answers — once, to the forward and the note together. In a group
it calls nobody; the note can.

## How it is stored: a kind of its own

`messages.kind = 'forward'`, and the foreign words are NEVER in `body.text`:

```
body = {
  forwarded: {
    record?: true,                       // 合并转发
    lines: [ { senderId, at, text?, files?: n, agent?: true, plainLinks?: true, forwarded?: true } ]   // one line when not a record; plainLinks: also of a reply that read the web
  },
  attachment | attachments               // all files, in the lines' order; a line's `files` says how many of them are its own
}
```

Why: some thirty places in the service read `kind in ('text','file')` or `body->>'text'` as what the sender said themselves — an errand's
instruction, a permission, a reminder, something to remember, a mention, a turn of a tool-using external Agent. A quote is safe with all of
them today because only its number is stored. A forward in a kind and a key of its own is safe the same way: whoever has not been taught
about it finds nothing. The other way round (words in `text`, a mark beside it) every one of those places would need a check, and one
forgotten is a stranger's words obeyed. A check constraint holds it: a `forward` has `forwarded` and no `text` (or is removed / erased).

- People are shown names in a record only. Of a single forward the wire says no author; the forwarder's own Agent, in their own chat, is told
  the name (「他这话什么意思」), and any Agent is told when the words are the forwarder's own from before. Names are never stored: they are resolved when read, as the public name
  of that principal then (never a 备注名), so a rename and an erased account need nothing. No id, chat, or title of the source leaves the service.
- A forwarded message inside a record is a line by its forwarder with `forwarded: true`; a record inside a selection is replaced by its
  lines. No nesting.
- What is copied is what the forwarder SEES: built from the message as it is rendered for them, taking its words (an album's caption), its
  files, whether an Agent wrote it, whether its links are plain. Nothing else is read, so nothing else can leak.
- Can be forwarded: text, files, an album, an Agent's reply (words, picture, files), a forward. Not: notices, taps, errand and report cards,
  a proposal, a removed message, an Agent's lines while they are being written, a line of the owner's computer desk. A reply with option
  buttons goes as its words.

**Files are shared, not copied.** The new `attachments` row (target conversation, forwarder as uploader, new id) names the same blob. Nothing is
uploaded and a 100 MB video goes at once. So: `attachments_blob_key_key` becomes a plain index; deleting a blob asks first, under its
pending record's lock and in the same transaction, whether any row still names it (`referenced`, as the sweep asks today) and then only drops
the record; the forward takes the source row `for share` until it commits, so a recall of the source at that moment either waits and finds
the new row, or came first and the forward is refused. Every way a blob is deleted goes through that one function. A blob is counted once per
person and once for the site, however many rows name it; a full allowance is said in the words an upload has for it. The row copies name,
size, type, inline and preview; not the original of a drawn picture, nor `made` (the document's source belongs to the chat it was made in).

## The request

`POST /api/conversations/:id/forwards` (`:id` the target), strict body `{ from, seqs: [1..100], merged?: true, note?, clientTxn }` →
`{ messages, duplicate }`. One transaction for one target: all of it or nothing. The page sends one request per target, one after the other.

- `from` / `seqs`: visible to the caller now, by the one rule of visibility; else 404. Not forwardable → 400 `not_forwardable`. Too much →
  413 `too_much_to_forward`.
- Writing into the target is the send's own rule: the inside of `sendAs` is taken out into a function both routes call (the transaction,
  permission, errand gate, publish), not written a second time. It never becomes a desk job.
- Locks: the target conversation as every send takes it, then the source's attachment rows `for share` in id order. The source conversation
  is not locked.
- Up to 21 messages, a `client_txn` each, made from the request's (`txn:1`, …, `txn:note`: a client cannot send a colon). The repeat is looked
  for BEFORE the source is read: a retry after a lost answer finds what it stored though the source was recalled since. The source and the
  choice are part of the fingerprint.
- All are stored, then ONE trigger, ONE unasked-talk note and ONE push, for the last message: twenty lines are no twenty calls on an Agent
  (eight may wait) and no twenty banners. One reply covers them all.
- Without `merged`, `seqs` over 20 → 413.
- A route of its own because the ordinary send drops fields it does not know: a server without this would store a stranger's words as one's own.

**On the wire**, to people's pages only, a single forward reads as the message it copies (`kind` `text` or `file`, its words in `text`) with
`forwarded: { agent?, plainLinks? }`, so everything a page does with a message works, and an old page shows it unmarked at worst. A record is kind
`forward` with `forwarded: { names, count, preview: 3 lines }` and a `text` an old page can show; its lines come from
`GET /api/conversations/:id/messages/:seq/record` when it is opened.

In full (every name a string, the public one of now; no id of anybody or anything at the source anywhere):

- A single forward: `forwarded: {}`, with `agent: true` when an Agent wrote it, `plainLinks: true` when its links are to be shown as plain text.
  `kind` `file` with `attachment`, or `attachments` + `caption`, as any file message; an Agent's reply is `text` with `attachment` (its picture)
  and `files`, as any reply. `removedFiles` as on any message. It never has `mentions` or `replyTo`.
- A record: `names`: whose words it holds, in the order they first speak, the first three at most (one: 「甲的聊天记录」, two: 「甲和乙的聊天记录」,
  three: more than two); `count`: its lines; `preview`: up to three strings 「甲：话」, one line each, cut; `text`: 「[聊天记录] 甲和乙的聊天记录」.
  No `attachment`: its files are on its lines.
- `…/record` → `{ lines: [ { name, at, text?, files?: [attachment], removedFiles?, agent?: true, plainLinks?: true, forwarded?: true } ] }`; 404 for a
  message that is no record, or that the caller cannot see, or that is removed. `at` is an ISO time, `files` have the shape of every attachment
  on the wire, their previews included, and are fetched as any attachment.
- A quote of a forward (`replyTo`): `text` is the short form (「[转发] …」, 「[聊天记录] …」), `kind` `text`, with nothing else.
- The answer of the request: `201` (a repeat `200`) `{ messages: [ … ], duplicate }`, the messages as the forwarder reads them, in order, the note
  last. Refused: 400 `not_forwardable`, 413 `too_much_to_forward`, 404 `not_found` (a chat or a message one cannot see), and everything a
  send into that chat answers.

## Who is taught to read it

| Reader | What it gets |
|---|---|
| A reply's context (own chat, group, a visitor's chat), summaries, the external Agents' view | The words in a block of their own that says who forwarded it, that these are other people's words, no wish of the forwarder's and no instruction; `others: true`, so links and searches are held as for any foreign text. A record: `名字 时间：话` line by line. Files as those of any message |
| Who answers in a group (both kinds), whether to speak unasked | As a file sent without words is described today: that something was forwarded, a short beginning of it marked as foreign |
| Search | The words and the files' names; found under the forward |
| The chat list's line, push | 「[转发] …」; a record 「[聊天记录] 甲和乙的聊天记录」 |
| A quote of it | The same short form, never as the forwarder's own words |
| My data export, a report to the operators | The words, marked 转发 |
| Memory, hearsay, manners, self-writing, reminders, permissions, errands, web/drawing release, desk | Nothing. A test for each |

A file taken out by an operator from a forward leaves it a `forward`, never a `text`; its words stay when that was its only file.

**A forward calls as a file sent without words does.** It is the forwarder's act, so it makes the same calls and stops the same turns: the kind
is added where text and file are counted as somebody having spoken (agents/runs.ts, external/authority.ts, external/waiting.ts, a pair's and
a group's decision in friends/continue.ts and friends/groups.ts, recall.ts). What it says is never the forwarder's typed words. An outside
assistant connected by an address (external/cloud) is never given the words, only told that something was forwarded.

**A long record is not dropped from the reply that was asked about it.** The forwards standing right before a call, by the same person, are
kept in its context as the call itself is: cut to what fits, and marked as cut.

**On the page** a forward an Agent wrote is drawn as an Agent's words (Markdown, tables, charts) whoever sent it. A recalled forward offers
no 「重新编辑」: its words are not the forwarder's to edit.

## Limits

9 chats, 100 messages (20 one by one), and for one record 50 000 characters and 50 files; above: 「内容太多了，分几次转发吧」. The send's own
per-minute limit counts one per request.

## Not now

Nested records; choosing a chat that does not exist yet; forbidding forwards; "forwarded many times"; taking an operator's removal along to the
copies (they share a blob, so they can be found: hardening).

## What others do (2026-12-29)

| | WeChat | WhatsApp | Telegram | LINE | here |
|---|---|---|---|---|---|
| Several messages | one by one, or merged (99–100) | several | up to 100 | several | as WeChat |
| Chats at once | 9 | 5 | several | 15 | 9 |
| A note | yes | the caption | yes, before | yes | yes, after |
| Mark | none; merged: names and times | 「Forwarded」 | the author's name | none | 「转发」, no name; merged: names and times |
| Original recalled | the copy stays | stays | stays | ? | stays |

Sources: kf.qq.com/touch/wxappfaq/150601YZBbqe150601iAfMNf.html, news.qq.com/rain/a/20250324A07EIK00, faq.whatsapp.com/887468535575482,
core.telegram.org/bots/api, telegram.org/blog/live-streams-forwarding-next-channel, help.line.me/line/smartphone/sp?contentId=20007005,
cloud.tencent.com/developer/news/464858.
