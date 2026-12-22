# Changed messages reach every copy · 2026-12-16 · v2

This is a design only; nothing is built yet. Version 2 follows the review (`.work/reviews/changes.out.md`, verdict: rework). It drops version 1's change table: what a page holds is checked against what it should show now. The page this answers is one that was offline when a message was removed, and still shows the message, or a search window holding it, until it reloads.

**In short.** On reconnect, the page asks for each stretch of messages it holds, with a short fingerprint of its copies. The service works out the same fingerprint over what that reader may see in that stretch now, and sends the stretch again only if the two differ. While connected, the page gets one `changed` push carrying only the places of messages that reader may see. It then asks for those messages the same way. A page that holds too much starts over as on a first load. Nothing new is stored, so no migration is needed.

## 1. Today

- A message is pushed once. Only a few are pushed again, each to one reader: a reply's cost line, a refused call, a 留言 receipt, memory notices and errand cards.
- On reconnect, catch-up fetches what follows each conversation's position. `/api/sync` re-sends each conversation's newest 30 messages, and these replace the copies held. Older pages, search windows (`state.windows`) and search hit lists are never read again.
- 撤回 and editing do not exist yet. lane/c-trial2's operator removal (157) pushes `removed` to every connected member, including later joiners who cannot see the message. A page that is offline at that moment never learns of it.
- The web keeps nothing across a reload. The iOS shell reconnects on every resume.

## 2. Design

**The fingerprint.**
- Every message the service sends carries `h`: the first 12 bytes of a SHA-256 over the message exactly as it is sent to this reader, written as 16 characters.
- One function adds `h` at the end of `toWireForReaders`. Pushes, pages, sync, catch-up and single fetches therefore agree.
- The page stores `h` as it was received; its own changes to a copy, such as an optimistic status or a stripped field, never touch it.
- A stretch's fingerprint is the first 12 bytes of a SHA-256 over `seq:h` lines for the messages the page holds in that stretch, in order.
- It is built only from what this reader was sent. It contains nothing of messages from before they joined, and nothing of other people's private parts (cost lines, refused calls, receipts).
- The reader could compute it themselves, so it reveals nothing.

**On reconnect.**
1. With the catch-up request, the page sends `checks`: one entry per stretch held beyond the newest 30 (which this same reconnect's `/api/sync` re-sends anyway). Each entry is `{conversationId, from, to, fp}`.
2. Stretches are runs of at most 50 consecutive held messages, covering older pages and every search window.
3. On the catch-up's snapshot, the service takes the messages of `from`–`to` that this reader may see now (the visibility rule, current membership only). It renders them as the page route does and works out the same fingerprint.
4. If the fingerprints match, it sends nothing. If they differ, it sends that stretch again, and the page replaces `from`–`to` with it.
5. A stretch the reader cannot see comes back empty, whatever it holds.

Because only held stretches are checked, a change elsewhere costs nothing and cannot make the check repeat. A mismatched stretch is replaced once and matches on the next check.

**After a long absence: a bounded reset.** A page holding more than 2,000 messages beyond the newest 30s does not check them. Like a first load, it lets them go:
- every conversation keeps its newest 30;
- search windows close;
- the pages on screen reload (`GET …/messages?before=`).

This follows Telegram's `…TooLong` reset. New messages that were missed keep today's catch-up.

**While connected.**
- Whatever changes a message that is already out calls `announceChanged(conversationId, seqs)` after its commit, through `conversations.publish`.
- The hub queues it behind the conversation's message pushes. At delivery it sends `{type: "changed", conversationId, seqs}` to each connected current member, listing only the places that member may see now. A later joiner gets no place from before their stay.
- The page waits 200 ms to collect places, then sends the same `checks` for them as one-message stretches: the ones it holds, plus held messages that quote one of them. It gets back only copies that differ.
- An errand that waits for its push to complete (`pushNoticeAgain`'s promise) now waits for this push.
- `pushNoticeAgain`, `pushRefused` and `removed` go. The cost line's re-push stays.

Callers of `announceChanged`:
- 撤回 and editing, once built;
- `message.hide`, together with the memory notices it rewrites;
- wherever an errand card's version is raised (`bumpVersion`; withdrawal uses it without `markCardPush`);
- memory notices changing status, and their sweep;
- turning memory off when that deletes digests, for its `learned_week` notices;
- erasure rewriting another owner's errand names;
- persona proposals;
- poll and choice cards, once built (at most one push a second);
- refused calls and receipts, to their one reader;
- anything that deletes a message's file.

A caller that is missed leaves pages stale only until their next reconnect, never longer.

**A late answer never puts back an old copy.**
- Each page counts the `changed` pushes it has received per conversation.
- Every request that loads messages of a conversation notes that count when it starts: older pages, newer pages, windows, single fetches, checks, catch-up and sync.
- A copy never replaces one brought by a request that started later.
- When an answer arrives, any message in it that a push named after the request started is checked again at once.
- An older page that left before a removal and lands after it is therefore corrected within one round trip. The answer is not dropped, so a busy poll cannot starve it.

**Search results.** A hit list is asked again, not checked. An open search re-runs:
- on reconnect;
- on `gone` for a conversation among its hits;
- when a `changed` push names one of its hits.

Its existing ticket drops older answers. A removed message's words are gone from the service's search.

**Quotes.** A quote is part of the quoting message as its reader sees it, so it is inside that message's `h`.
- B, who joined at 50 and sees message 60 quoting message 10 from before B joined, is sent `{seq: 10, visible: false}`.
- Removing 10 changes nothing B is sent, so B's fingerprint stays the same. B gets no push for 10.
- A reader who could see 10 gets a push naming it, and re-checks the messages they hold that quote it.

**iOS shell and push previews.** The shell needs no change, because each resume is a reconnect and runs the check. Lock-screen previews do need something, because with `full` detail a banner shows the words.
- On 撤回 and removal, the service sends one more push with that message's collapse id (`message:<hash of id>`).
- The phone shows it in place of the first: no sound, no sender, no words, 一条消息已撤回 or 一条消息已被移除, and the current icon number.
- The phones are chosen inside the change's transaction, before the words and mentions go. They are those of people who could see the message, chose `full`, and were not silenced by mute (mentions as they were).
- Whether they have read it since does not matter, since reading elsewhere does not clear the phone. Someone who never got the first notification sees one quiet line instead.
- *Built 2026-12-23 for 撤回, chosen more simply:* the notifier remembers for three minutes which phones each banner went to, and sends the line to exactly those, at every preview choice. So nobody gets a line for a banner they never had, and no mute, mention or visibility is read again. A removal by an operator comes later than that and still leaves the banner.

## 3. Cost per reconnect

- **Each message on the wire:** 16 more characters (`h`), about 3 % of a typical message.
- **A typical page:** 50 conversations, plus three older pages in the one being read. That is 150 messages in 3 stretches.
  - The request adds about 300 bytes.
  - The service renders 150 messages in one batch, a few tens of milliseconds.
  - The answer is usually empty, or about 25 KB per stretch that changed.
- **At the cap:** 2,000 messages in 40 stretches.
  - The request is about 4 KB.
  - The service renders 2,000 messages, roughly what `/api/sync` already renders for 70 conversations on every reconnect.
- **While connected:** one small push per online member per change. Each holder makes one check. A poll in a busy group (one change a second at most, 200 members online) means up to 200 small checks a second.
- **Storage and writes:** none.

## 4. Migration

None. The web change ships with a raised `minWebBuild`. An old page ignores `changed`, sends no checks and reloads at its next reconnect. After a restore from backup, fingerprints simply mismatch and stretches are sent again.

## 5. Tests

**Service (real database)**
1. A holds 1–30 and a search window at 9,971–10,000. 501 messages in between change. A's check returns nothing, and asks nothing again.
2. A holds an older page and the window. Message 9,980 is removed while A is offline. Only the stretch holding it comes back, with 9,980 as `removed`. The next check returns nothing.
3. B joined at 50 and holds 60, which quotes 10. Removing 10 leaves B's fingerprint for 60 unchanged and sends B no push. A stretch below 50 comes back empty.
4. C's call is refused. C's stretch mismatches. D's, over the same message, does not.
5. `h` of the same message is equal through push, page, sync, catch-up and single fetch, and through two renders in a row.
6. Changes no caller announced (memory turned off, an erasure renaming an errand's owner, a missed cost line) are put right by the next reconnect.
7. After a restore, the mismatching stretches are sent again and then match.
8. Each listed caller sends `changed`. Six tabs each get it, and a non-member gets nothing.
9. Previews: removing a muted mention sends the replacement. So does removing a message already read on another device. A later joiner's phone gets nothing.

**Web (unit)**
10. An older page that started before a removal push and arrives after it does not keep the old copy, and the message is checked again.
11. A copy never replaces one from a later-started request.
12. Over 2,000 held, the page resets to the newest 30 and reloads what is on screen.
13. Search hits re-run on `changed`, `gone` and reconnect.

**Browser (402 px)**
14. A scrolls back, opens a search hit and goes to the background (`haiyo:pause`). An operator removes B's message. When A comes back, the list, the window and the hit read 已被管理员移除 without a reload.

## 6. Not built

- 撤回 and editing themselves: their time limit, the line they show, and whether a recalled message counts as unread.
- Copies that are already elsewhere: a model's context, an external computer, mail, screenshots, and notifications already read.
- Pushing a card's new rendering instead of its places in big groups.
- Dropping `/api/sync`'s re-send of the newest 30.
- Sharing between tabs.

## Research (read 2026-12-16)

| | A change to a message a client holds | After a long absence | Source |
|---|---|---|---|
| **Matrix** | A redaction is its own timeline event via `/sync`. The client "SHOULD change the affected event in the same way a server does". | `limited` timeline: "only the most recent message events". The client fills the gap with `/rooms/{roomId}/messages`. | [Client-Server API v1.19](https://spec.matrix.org/latest/client-server-api/) |
| **Slack** | `message_changed` carries the whole new message, which replaces the one with the same `ts`. `message_deleted` names `deleted_ts`. | The client boots from a gateway payload. Catching up is not described. | [message_changed](https://docs.slack.dev/reference/events/message/message_changed), [message_deleted](https://docs.slack.dev/reference/events/message/message_deleted); [Real-time Messaging](https://slack.engineering/real-time-messaging/) 2023-04-11 |
| **Discord** | `MESSAGE_UPDATE` and `MESSAGE_DELETE` (`id`, `channel_id`). | Resume replays missed events. If it fails, the client starts a new session from Ready, with no replay. | [Gateway](https://docs.discord.com/developers/events/gateway), [Gateway Events](https://docs.discord.com/developers/events/gateway-events) |
| **Telegram** | Edits and deletions take `pts` numbers like new messages. A gap is filled with `getDifference`. | `differenceTooLong`: reset from the latest state. Cached history is checked with a `hash` of what is held, and the answer can be `*NotModified`. | [updates](https://core.telegram.org/api/updates), [offsets/hash](https://core.telegram.org/api/offsets), [channelDifferenceTooLong](https://core.telegram.org/constructor/updates.channelDifferenceTooLong) |
| **WhatsApp** | Delete for Everyone within two days. | Undelivered messages are kept "for up to 30 days". | [Help](https://faq.whatsapp.com/1370476507114859) (excerpt only); [Privacy Policy](https://www.whatsapp.com/legal/privacy-policy) |
| **WeChat** | 撤回 within 2 minutes. The other side sees 对方撤回了一条消息. | Not found. | No official page; [新华](https://app.xinhuanet.com/news/article.html?articleId=20260808fe668b95289643788750766174f0037a) 2026-08-08 |
| **Signal** | Delete for everyone within 24 hours, "a best effort … on all devices". Quoted replies are not deleted. | Not stated. | [Support](https://support.signal.org/hc/en-us/articles/360050426432-Delete-for-everyone) |
| **APNs** | A push with the same `apns-collapse-id` (at most 64 bytes) is shown in place of the earlier one. | — | [Apple](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns); push/apns.ts |

**Why fingerprints.** Every product above sends changes down the client's stream and resets when it falls too far behind. Telegram also lets the client check cached history by a hash. A record of changes is something every writer has to remember to update. It answers for messages nobody holds and needs care with commit order and restores. Comparing what a reader holds with what that reader may see now needs none of that.

**Not verified:**
- Whether Discord's client refetches after a new session.
- What Telegram clients do with their cache after `…TooLong`.
- The WhatsApp help page itself (refused fetchers).
- WeChat's rules (no official page found).
- Whether Matrix redactions in a gap the client never fills reach it.
- How Slack's client catches up.
- Apple's page text (body not served).
- The render times above are estimates.
