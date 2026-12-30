# Notifications in a browser (computers and Android)

**What a person gets.** Somebody writes while Haiyo is not in front of me: my computer or Android phone shows who wrote and what, as the
iOS app does. A click opens that chat. While Haiyo is in front of me nothing pops up. It works with every Haiyo tab closed, as long as the
browser itself runs.

**What it is not.** No sound of our own, no per-chat choice (免打扰 is that already), no list of notifications in the app, no email.

## How mature products do it

- WhatsApp Web: a bar above the chat list, "Turn on desktop notifications"; the browser's own question comes after the click
  (faq.whatsapp.com/655426345948308). Never a question on page load: web.dev calls that the worst practice; Firefox and Safari refuse it.
- A push must show something: Safari takes the permission away otherwise (developer.apple.com, "Sending web push notifications in web apps
  and browsers"), Firefox and Chrome have budgets.

## The one idea

**Who is told, and in which words, is already decided** (`push/notify.ts`: seats, 免打扰, mentions, blocks, read meanwhile, 通知里显示什么,
recall). A browser is one more *phone* in `push_devices`. Only two things differ for it: how we ask whether it is in front, and who carries
the push.

```
message stored → notify.ts chooses the devices and makes the words (unchanged)
      phone (env sandbox/production)              browser (env web)
      its socket answers a ping? → nothing        a page of this session says "I am in front"? → nothing
      else APNs                                   else Web Push → the service worker shows it
```

The question to a page is answered by its script (`document.hasFocus()` and visible), not by the network layer as `probe` is: a hidden or
frozen tab must not count as "in front". (An earlier version let an open page show the words itself. The design review showed that this second way in
was behind most of its faults; it is gone. What goes with it: where a browser cannot reach its push service, there are no notifications, and
the page says so.)

## Service

1. **Migration 192**: `push_devices` takes `env = 'web'`: `token` is then the subscription's address (https, ≤ 2000 bytes); `p256dh` and
   `auth`, exactly for `web`. One row per session and per token, gone with the session: all as it is. The two columns join `words/plan.ts`.
2. **`push/web.ts`**, no new dependency (Node's crypto; tried on real Chrome and Edge, 0.4 s): RFC 8291 encryption (tested with the RFC's
   own example), RFC 8292 signature with `sub` = the site's origin, `aud` = the address's origin, `exp` 12 h ahead, one signature per
   origin reused for hours. The key pair is derived from `AUTH_SECRET` (HKDF, its own `info`): nothing to set up or keep; if that secret changes, a page's next
   visit sees another key and subscribes again. `TTL` a day, `Urgency: high`, `Topic` = HMAC(device row, chat) cut to 32 base64url characters, so a
   browser that was off gets the latest of a chat. The sender remembers the latest push of each topic that was taken or not answered: an older one is not tried again over
   it, and a recall's line has the topic only while the recalled message is that latest, so that it takes the place of words still waiting there and of nothing else.
3. **Answers**: 201 and every 2xx sent; 404 and 410 dead (the row goes, as a dead token's); 401 and 403 our configuration (said once, the
   row stays); 429, 5xx and the network retried on APNs' delays with the payload made afresh; anything else refused, never "dead". No redirect; a timeout.
4. **Where it may post**: `https`, default port, no credentials, host `fcm.googleapis.com`, `jmt17.google.com` (Chrome's test channels), `*.push.services.mozilla.com`,
   `*.notify.windows.com` or `*.push.apple.com`; any other is refused at registration (400) and again before sending.
5. **In the notifier** each device goes to its own sender (`web` or `apns`), chosen by `env` in one place. `deps.apns` stays what it is, so the
   start lines, the admin reads and the list of recipients say the same of Apple as before. Devices whose sender is not there (no APNs pair) are left out when the targets
   are read, uncounted, as today. For `web`: `inFront` instead of `probe`, then the same steps (`stillWanted`, `present`, quiet windows, `noteBanner`); no reading of the badge
   number; never a badge-only push.
6. **The words** for a browser are read from the payload `notify.ts` makes for APNs (`aps.alert`, `path` before `c`, `thread-id`, `from.avatar`) and
   become `{tag, title, body, path, seq?, quiet?, icon?}`: `tag` the thread, else (removed from a group) random; `quiet` for a recall's line. No payload
   carries a `seq`: it travels beside it, from the target's `pushSeq`, a recall's line with its message's. So `p256dh`, `auth` and `seq` go into the
   device's columns, `noteBanner`'s copy and `send`. Every kind works without being touched; a test converts every one.
7. **Socket**: the hub asks the session's open sockets `{type: "front", ref}`; a page answers `{type: "front", ref, front: true|false}` (the
   second and last inbound message). One `true` ends it; all `false`, all closed or 3 s: not in front. A page too old to know the question does not
   answer and is pushed. A recall asks too, and sends no line where Haiyo is in front, or where a page says no but the message was
   read: there the page closes the notification itself. Unread in the background the line goes, since it may stand for an earlier unread message as well. The hub's wait ends with the sockets, and `stop` closes both senders.
8. **Routes**: the public key in `GET /api/site`; `POST /api/push/web {endpoint, keys}` (one that changes nothing leaves the row as it is, so that
   what is on its way still finds it); the existing `DELETE /api/push/devices/current`.
9. The list of who receives data (`site-recipients.ts`) and the privacy text in three languages name the browsers' push services, and that what
   they carry is encrypted so that they cannot read it.

## Page

1. **`public/sw.js`**, plain and small: no `fetch` handler, no cache, so it can never serve an old page; `skipWaiting`, `clients.claim`.
   **A push always ends in `showNotification`**, one notification a chat (what it replaces is closed first: `tag` alone does not replace in every browser), pushes taken one
   after another:
   - a message older than the one shown for its chat, or the same again: the shown one is shown again, silent;
   - a recall's line: in the place of its own message (the same `seq`), silent; if another is shown for that chat, that one again, silent; if none is, the line, silent;
   - everything else, and always what has no `seq`: shown, and it rings; silent when a window of ours is focused.

   No `renotify`. A click focuses an open Haiyo window and opens the chat in it, else opens a new one.
2. **`src/shell/webPush.js`**, what stands in this browser: `unsupported` (the iOS app, old browsers, no https) / `ask` / `blocked` / `on` / `off` /
   `failed`. Allowed before: registers silently after each sign-in and each time the connection comes back (where `GET /api/site` is read), which heals an address or a key that changed, also in a tab open for
   weeks. A `subscribe()` with no answer in 20 s is `failed`. `requestPermission()` is the first
   thing the click does, with the key already here.
3. **One person's words never reach the next on the same browser**: a sign-out unregisters, unsubscribes and closes what is shown. A session
   that ended otherwise closes what is shown, and a page that finds nobody signed in, or somebody else than it last registered for, unsubscribes and closes what
   is shown before anything else. Whom it last registered for is kept in the browser's storage; unknown counts as somebody else.
4. **The bar** above the chat list, only at `ask`, with at least one chat, until closed once in this browser: 「有新消息时提醒我」 [打开] [×].
   After the click it stays until `on`; at `failed` or `blocked` it says so, in the words of 5, with [×].
5. **设置 → 通知**, now in browsers too: 「新消息提醒」 [打开]/[关闭] (this browser's), then the existing 「通知里显示什么」 while on. `blocked`:
   「浏览器拦住了提醒。点地址栏旁边的图标，把「通知」改成「允许」。」 `failed`: 「这个浏览器现在收不到提醒。」 [重试]
6. **Reading clears**: a notification with a `seq` is closed when this person's read mark in that chat has reached it (read here, or elsewhere while the page is
   open) or its message was recalled and Haiyo is in front; one without, when the person opens what it points to. Not "nothing unread": a 留言, an accepted request or being put into a group never counts as unread.
7. The answer to the socket's question is given in `src/api/socket.js`, beside `pong`, before anything can hold it up.

## What is left out on purpose

- A chat read elsewhere while every page is closed leaves its notification: closing it would need a silent push.
- `silent` takes away the sound; the banner can still slide in. In the seconds after a deploy, while the page reconnects, that can happen in front of a person.
- A browser that could reach its push service and later cannot: the service answers "taken", never "delivered", so neither side can tell.
- `pushsubscriptionchange`: healed at the next visit.
- iPhone and iPad browsers: the app is the way there.

## Proof

RFC 8291's example; a fake push service (201, 404, 410, 403, 429, 5xx, slow, redirect); every kind converted; in front → none; hidden → pushed;
frozen → pushed after 3 s; read in between → none; an address outside the list refused; another account on the same browser; the worker's rule for each order of messages, repeats
and recalls. On the test site with real Chrome and Edge: hidden, closed, in front, click, recall, sign-out. Firefox and Safari: said to be untested until somebody has tried them.
