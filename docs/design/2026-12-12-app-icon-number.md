# The number on the app icon — the simple form

Status: design, to be reviewed before code. Replaces the lane `g63/badge-final` (17 commits, sent back twice: account handoff,
revoked members, in-flight keys, trailing corrections, restored deadlines). That lane tried to make the icon exact at every instant.
This one accepts that the icon is a hint: right whenever a push arrives and whenever the app is opened, and corrected soon after a read
elsewhere. Nothing else.

## What a person sees

- The icon shows how many things wait for them: unread messages in 聊天 plus what waits in 通讯录 — the same two numbers the web's tabs show.
- Read something on the web: within about a minute the phone's icon follows.
- Open the app: the icon is exact at once (the app sets it from sync; the app's side, not this document's).

## Three parts

1. **One total.** `sync/unread.ts unreadTotal(q, me, config)`: one statement, the same rules as the web's selectors (not counted: desk
   messages, acknowledgements, whispers, plain notices, a group I only watch, a deleted Agent's chat). Sync answers with `unreadTotal`;
   push reads the same function. Taken from the lane's first three sync commits, which both reviews passed; its `readLoweredSql` and
   deadline queries are NOT taken.

2. **On every alert.** `push/notify.ts payloadOf`, where the payload is decided at send time and after `stillTheirs`: the total is read
   for that account and written as `aps.badge`. A failure to read it sends the alert without a badge (never delays or drops an alert).
   One aggregate per push; pushes go only to phones not in front, after commit, outside any transaction.

3. **After a read elsewhere.** The read route (after its commit) tells the notifier `badgeMayHaveChanged(principalId, sessionId)`.
   Per person, in memory: one timer, 5 s after the first call (later calls join it); when it fires, the total is read once and each of
   the person's phones that is not the reading session's, is still theirs (`stillTheirs`, at send) and was last sent a different
   number gets one silent push `{aps: {badge: n, "content-available": 1}}` — priority 5, expiry 0 (never stored by APNs), no alert,
   no conversation id, no name. Then no other for that person for 60 s (a call in that window fires at its end, once).
   - Bounds: at most one silent push per phone per minute; at most 10 000 pending timers (past that, calls are dropped — the next
     alert or the next open corrects the icon); nothing is persisted (a restart forgets pending corrections — same remedy).
   - "Last sent number" is a map phone id → number, written by parts 2 and 3, capped with the timers' map, forgotten on restart.

## What this deliberately does not do

- No correction when a request is withdrawn or decided, a member is removed, a block changes the count: the next alert or open corrects it.
- No sender metadata (handle, avatar version) in the payload: not needed for a number; a separate question.
- No recall of bytes APNs already accepted. A phone that changes account between our send and its delivery can show the previous
  account's NUMBER (never a name or text: the silent push has none; alerts are as before this change). The app clears the icon on
  sign-out and sets it from sync on sign-in.
- No per-device state in the database, no migration, no new route.

## Privacy and logs

A silent push carries a number only. `aps.badge` on an alert adds a number to what that alert already says under the person's own
preview choice (at 「只提示有新消息」 the number still shows: it is a count, as the system setting for badges governs). Counters only in
logs (`badge_sent`, `badge_skipped_same`, `badge_dropped_cap`); never an id or a number per person.

## Tests

- `unread-total.test.ts` (from the lane): the total against both web tab numbers, every excluded kind.
- Alert payloads carry `aps.badge`; a failing count sends the alert without it; 4 KB still holds.
- A read on another session: one silent push after the debounce, none to the reading session's phone, none when the number is
  unchanged, at most one a minute, none to a phone that changed account; fake timers, no wall clock.
