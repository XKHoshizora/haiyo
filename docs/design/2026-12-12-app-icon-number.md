# The number on the app icon — the simple form

Status: design, reviewed once (Codex 6.2, PROCEED WITH CHANGES — taken in below), ready to build. Replaces the lane `g63/badge-final` (17 commits, sent back twice: account handoff,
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

2. **On every alert.** The total is read ONCE per recipient while the alert is being prepared (beside the targets' preparation, after
   commit, outside any transaction and NOT inside `payloadOf`, which runs with an APNs sender slot held and again on every retry) and
   is written as `aps.badge` only if it is there by then; a slow or failed count sends the alert without a badge — the alert never
   waits for it. The badge is in the payload before the 4 KB check.

3. **After a read elsewhere.** The read route (after its commit) tells the notifier `badgeMayHaveChanged(principalId, sessionId)`.
   Per person, in memory: one timer, 5 s after the first call (later calls join it); when it fires, the total is read once and each of
   the person's phones that is not the reading session's and is still theirs (`stillTheirs`, at send) gets one badge-only push
   `{aps: {badge: n}}` — push type `alert`, the usual topic, priority 10 (delivered at once; tuned 2026-12-12 with the waits: 2 s, then 10 s quiet), expiry 0 (never stored by APNs), no alert text, no sound, no
   conversation id, no name. (Not a background push: those omit the badge and Apple throttles them to a few an hour.) A correction is
   skipped when the sender has no free capacity: it never takes an alert's place. Then no other for that person for 60 s (a call in that window fires at its end, once).
   - Bounds: at most one silent push per phone per minute; at most 10 000 pending timers (past that, calls are dropped — the next
     alert or the next open corrects the icon); nothing is persisted (a restart forgets pending corrections — same remedy).
   - No "last sent number" cache: the app itself changes the icon from sync, so the server cannot know what the phone shows.
   - The read route knows the reading session (`requirePrincipal` → `me.sessionId`); it tells the notifier after `markRead` advanced.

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
logs (`badge_sent`, `badge_skipped_busy`, `badge_dropped_cap`); never an id or a number per person.

## Tests

- `unread-total.test.ts` (from the lane): the total against both web tab numbers, every excluded kind.
- Alert payloads carry `aps.badge`; a failing count sends the alert without it; 4 KB still holds.
- A read on another session: one silent push after the debounce, none to the reading session's phone, at most one a minute, none to a phone that changed account; fake timers, no wall clock.

## Found by the review, older than this change, not part of it (hardening list)

- A named alert prepared, then the person's preview choice or their membership changes during avatar preparation: the final check
  (`stillTheirs`) does not re-read preference, membership or blocks.
- A browser whose cookie switches to another account while the first session lives: the shell does not re-register the phone.
- A registration refreshed during a presence probe shares the in-flight key with the old one: both alerts can be dropped.
