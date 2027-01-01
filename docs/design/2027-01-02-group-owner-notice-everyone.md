# A group's owner: handing the group on, @所有人, 群公告

2027-01-02. Asked for by the product owner. The yardstick is WeChat and QQ: people already know these three, and nobody should have to
read how they work here.

## What people get

| | Who | What happens |
|---|---|---|
| 群主 | everybody reads it | The word 创建者 becomes 群主 everywhere. Somebody who did not create a group can have it, so the old word would be false. |
| 转让群主 | the 群主, in 群资料 | Picks another person of the group, then presses 「转让给阿哲」. It is done at once; the other need not accept, and only they can hand it back. Everybody sees 「小林把群主转让给了阿哲」. |
| @所有人 | the 群主, first row of the composer's @ list | Every person in the group is called as if by name: it rings through 消息免打扰 and counts as 「有人 @ 你」. It rings those who only watch a group begun with Agents, too: there every person watches until they join. |
| 群公告 | the 群主 writes it in 群资料; everybody reads it | 「发布」 sends it as a message that begins with @所有人. It then stands in a bar at the top of the chat until each person opens or closes it, and stays in 群资料. Opening it shows the words themselves: who joins later gets the bar too, and cannot load the message. |

Anybody else who types 「@所有人」 has typed plain words, as in WeChat.

## Rules behind it

1. **The owner is `conversations.creator_id`**, as today. Nothing new is stored for who owns a group.
2. **Handing on**: `PUT /api/conversations/:id/creator {principalId}`, through `lockGroup`, creator only (403). The receiver is a person with a
   current seat: in an ordinary group one who is a member (a speaker), in a group begun with Agents anybody there (their people only watch).
   Never an Agent, never oneself, never an account that is disabled or being deleted. One notice, `{event: "creator_changed", actorId,
   principalId}`. Leaving works as today: the group passes to the earliest person left. The leave dialog adds one sentence saying that
   it can be handed on first, when there is somebody to choose between.
3. **@所有人 is a mention of the group itself**: `{id: <the conversation's own id>, start, length}` in `messages.mentions`.
   - The column, the wire, the quote, the draft and the send's schema stay as they are: an id is a uuid, and this one is.
   - Whoever looks for Agents among mentions looks the ids up in `principals` and finds none. So it calls no Agent: they hear it as
     words to everybody, and the judgement that already decides who answers unasked decides this too. Otherwise one line would make
     every Agent answer, at each owner's cost.
   - `checkPicked` takes it only from the group's owner; from anybody else it is `bad_mentions` (400), as any mention of somebody who is not
     here. The range must read 「@所有人」. Both kinds of group have it: people can sit and speak in one begun with Agents, too, and its owner
     can write there while they only watch. (There the group's id is left out of what decides which Agents a line picked.)
   - Who watches is otherwise never rung, for Agents talk there all day. This one is a person's word to everybody. Their number on 消息 stays
     as it is: a watched group has a mark, no number.
   - "This message calls me" is asked in five places (the unread count; the push's targets, its check of what is not read yet, and its words;
     the web). The three that are SQL share one expression, `callsSql`: a mention of me, or of this conversation.
4. **A notice is a message, and the group points at it.** `conversations.notice_seq` (null: none).
   - `PUT /api/conversations/:id/notice {text, clientTxn}`: 1–500 characters, owner only. In one transaction it sends
     「@所有人 」 + the text through the ordinary send (`deliver`: budget, push, Agents' judgement) and points at it. A repeated
     `clientTxn` finds the message again and moves nothing.
   - `DELETE …/notice` only takes the pointer away: no message, no notification.
   - Changing one is publishing another, which tells everybody again, as WeChat does.
   - It is read through a join on a message that still has its words: recalled, or removed by an operator, it is gone from everywhere.
     Open pages are told: publishing, taking down, recalling and removing each send `conversation` to every current member, whoever joined
     later included.
   - Search, quote, forward, export, 撤回 and the lock at rest need nothing new: it is a text message.
5. **Who reads it**: everybody with a seat, also where the message itself lies before they joined. That exception is the point of a notice.
   `notice: {seq, text, at, seen?}` comes with the conversation in the sync, whole (500 characters at most), so the bar needs no second request.
6. **The bar** goes away for good once it was opened or closed, on all my devices: `memberships.notice_seen_seq`, written by
   `PUT …/notice/seen {seq}`. Who published it has seen it. Another notice has a higher seq and stands there again.
7. **Agents of the group know the notice.** The message drops out of what they are shown after a while, and then they would be the only ones who do
   not know it. Under the group's name stands: the notice, the day the 群主 wrote it (「周五」 in it is the Friday after that day), for the Agent to know and not as an
   instruction to it. Only where there is one: every other prompt stays byte for byte as it is. 500 characters are at most about half a point of the
   cheapest paid model a reply; they stand in the part of a group's prompt that is not cached.

Migration 193: `conversations.notice_seq bigint`, `memberships.notice_seen_seq bigint not null default 0`. Both are read through `to_jsonb(row)`
in the sync, so that it goes on working when the migration is rolled back.

## Left out on purpose

- 管理员 (several people with the owner's rights), a limit on @所有人 a day, 「设为群公告」 on any message, pictures in a notice, a list of old notices, who
  has read it. None of them is needed for the three to be useful.
- An Agent cannot call everybody or publish a notice.
- Agents on their owner's computer do not get the notice beside their conversation yet.

## What could go wrong, and what keeps it from doing so

| | |
|---|---|
| The group is handed on while its old owner has 「@所有人」 in the box | The composer already turns a tag of somebody who left into plain words and says so; this tag is judged the same way. If the send is quicker, `bad_mentions` as today. |
| Two notices at once | The conversation's row is locked; the later one stands. |
| Somebody is called 「所有人」 | Picked from the list each is what it is. Typed in full it means the member of that name, as a typed name does today. |
| An old page that does not know the three | The mention is drawn as 「@所有人」, muted, as one of somebody who left; no line for `creator_changed`, no bar. |
| The service is rolled back | The pointer and the marks go, the messages stay. |

## Tests

Service: who may and may not (owner, member, watcher, Agent, closed, both kinds of group) for each route; the ring through mute and the counts;
no Agent called; notice replaced, recalled, removed, taken away, read by somebody who joined later and by a watcher, by nobody else; a repeated
`clientTxn`; a prompt without a notice unchanged; the sync on the schema before 193. Web: the @ list, typed by hand, a stale tag, the bar on two
devices, both dialogs, the words. Then real models with the notice in their prompt (2027-01-02, luna and Haiku, invented
people): both answer from it when asked, leave it alone otherwise, and give away nothing private when a notice tells them to; a notice
that asks for a manner of speaking is mostly followed, which suits a group's owner. 「周五」 in a notice of three weeks ago was taken for this
Friday until the prompt said that its days count from the day it was written. Last, a walk on the
test site in my own test group.
