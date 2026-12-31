# Finding things in a chat: pictures, files, links, by day, by person (2026-12-31)

The owner asked for it ("接着做", after "微信和 QQ 还能按图片、文件、日期和人来找"). Today 搜索本会话 finds words only. Reviewed once before building (12 findings, all taken in here).

## What the mature ones do
- WeChat, 查找聊天内容 (cs.help.wechat.com 11917907846799): with an empty box it offers 群成员 (groups only), 日期, 图片及视频, 文件, 链接, …; the
  calendar lets you press only days with messages; pictures lie in a grid by month; a file list is by time; a picked picture has "go to it in the chat".
- Telegram, WhatsApp: the same kinds, a calendar that jumps to the day, "from this member"; words and these narrow each other.

## What the person sees
搜索本会话 opens as today: the box. Under it one row of presses: **成员** (groups only) · **日期** · **图片** · **文件** · **链接**. Nothing pressed, nothing typed:
the chat stays there, as today.
- **图片**: a grid, newest first, under a line for each month (本月, 2026年11月). A press opens the picture in the viewer over the grid, the others one step away in the
  order of the chat; the viewer has 「在聊天中查看」, which goes to its message.
- **文件**: the file cards the chat itself draws (they open, play and save as there), newest first, each under who and when, with 「在聊天中查看」.
- **链接**: one row a message: who, when, the address written in it. A press goes to the message. One of the three at a time; pressed again, it is off.
- **成员**: the people and Agents in the group now, me too, with a box to find a name when there are many. The one picked stands on the press by name with an ×;
  alone it gives everything they said, newest first, in today's rows.
- **日期**: a small calendar, one month; only days with messages can be pressed, today is marked, ‹ › stop at the first month and at this one. A press closes it
  and goes to that day's first message, as a hit does ("正在查看较早的消息", 回到最新消息).
- Words, a member and one of the three narrow each other. The end of the list in sight fetches the next ones by itself; how far back it has looked is said as today.
- A picked thing puts the search aside, and 搜索本会话 brings it back as it was (as today). Back closes the search, not the chat.

## How
1. **One search, three more conditions.** `GET /api/conversations/:id/search` takes `kind` (`picture` | `file` | `link`) and `from` (a principal's id) beside `q`; at least one
   of the three, else 400. They join what a message must be to be found (`Range.may` in search.ts), so the walk, its turns, its time, "how far back", visibility and
   the 30 a minute stay one thing.
   - Never found, whatever is asked: a system notice, a message recalled or removed, one that says nothing at all (no words, no file, no card).
   - `picture`: a message with an inline file; `file`: with one that is not inline (sound and video too: they are files here). By `attachmentsSql`'s rule, so an Agent's
     drawn picture and written file count, a file an operator took out does not.
   - `link`: a web address is written in it, by `addressesIn` (messages/links.ts). The answer has `links: {[seq]: address}`, the first one of each hit as it is written.
   - A single forward counts for the three, a record (合并转发) does not: what is in it is not lying in this chat (words still find it).
   - `from`: `m.sender_id`. A forward is its forwarder's.
   - Words are opened only when `q` or `link` needs them.
   - Not in the search over all chats, and not in an Agent's search tool: nobody asked.
2. **Days.** `GET /api/conversations/:id/days?month=2026-12` → `{days: [{day: "2026-12-03", seq}], first: "2026-08" | null}`: for each day of the month, on the reader's clock
   (`X-Time-Zone`), the first message a search could find there — a day with notices only is not one to go to; `first`: the month of their first such message. The bounds of
   the days are worked out in Node (`midnightAfter`), one look a day into `messages_by_time`, `first` by number. Under the lists' limit (120 a minute), not the search's.
   The jump is `jumpToMessage(seq)`: nothing new.
3. **Small pictures.** `GET /api/pictures/:id/small` beside `/original`: whoever may see the picture gets it at most 320 px long, WebP, made by `reencodeImage` when asked, never
   stored. `private, no-cache` and an ETag of the attachment's id: the browser asks each time, access is looked up each time, and one that has it gets 304 before a byte is
   read. Two are made at once on the whole site, by turns between people as the searches' batches are (one rule, taken out of walk.ts for both). One that cannot be made
   small is an error, and its tile a plain one with an icon: the big picture never stands in the grid.
4. **Page.** One `active = searching && (words || filter)` where ChatView asks today whether words are shown; one key of words + filter where the hook compares words.
   - The hits go through the chat's own view of a message (`toView` hands it out) and through the same removal as held messages, so a recall, an operator's removal and a
     file taken out leave the list at once, and grid, viewer and file cards draw what the chat draws.
   - Going on is a rule on the state, looked at again after every answer: the end in sight, more there, not asking, no error. After an error only 重试 asks. What counts as
     found is what is drawn.
   - The viewer over the grid keeps the picture's id, not its place: gone from the list, it closes.
   - New: the row of presses, the grid, the calendar, the member chooser. All else is there: `ChatHitRow`, `SentFile`, `LayerViewerProvider`, `viewerImages`, `Modal`,
     `useBackEntry`, `useJumpTo`.

## Limits, on purpose
Nothing is stored, so nothing new lies anywhere and nothing needs a migration. No date range, no "documents only", no search by what is in a picture, no kinds in the
search over all chats: later, if missed. Videos stand under 文件. Someone who left a group cannot be picked (as in WeChat); their messages are found by words.

## How it is proven
Service: each kind and `from`, alone and together with words, against a chat holding every sort of message (album of both sorts, an Agent's reply with a picture, one with a file, a single forward, a
record, a recalled one, a removed one, one from before joining, a removed file, a tap, a notice); not a member: 404; the walk over more than a batch; a day at midnight in two zones and over a clock change;
a day of notices only; small pictures: who may, after a recall, 304, what cannot be decoded, the turns. Page: each press and their combinations, the end in sight, an error at the end, back to where
it was, Back, a recall under the open viewer, keyboard, 320 px. Live: both test accounts in the ordinary test group.
