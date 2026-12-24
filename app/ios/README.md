# Haiyo for iOS (the shell)

A thin native shell: one full-screen `WKWebView` on the live https site, plus what the web cannot do on its own —
push (APNs), the icon badge, downloads to the share sheet, a cannot-connect screen, universal links, the permission
strings, and the window's shape the page cannot see (the iPhone Duo's fold, the iPad window controls). Swift and Apple
frameworks only; no packages. iPhone (portrait) and iPad (every orientation, resizable windows); iOS 26 and later, the
fold from iOS 27.1.

Design and the reasons behind it: `docs/design/2026-11-24-store-app-draft.md` (sections 1 and 2).

## Build and test

Xcode 27.2 (Xcode 27.1 or later: the fold API, `UIView.ReservedRegion`, is in the iOS 27.1 SDK and later). Simulator
builds need no Apple account.

```bash
cd app/ios
xcodebuild test -project Haiyo.xcodeproj -scheme Haiyo \
  -destination 'platform=iOS Simulator,name=iPhone 18 Pro' \
  -derivedDataPath ~/Desktop/Haiyo/cache/ios-derived
```

The unit tests run inside the Debug app (which does not load the site while tests run):

- `OriginGateTests`, `BridgeHandlingTests`, `BridgeInWebViewTests` — only the main frame of the shell's own origin
  may use the bridge; sub-frames, other origins, look-alike hosts (trailing dot, another port) and a main frame that
  navigated away get `forbidden` and cause nothing. An answer that comes after the page changed (a new document, or
  the origin left) is refused when it is delivered. `BridgeInWebViewTests` checks this with real WebKit frames
  (pages loaded from strings, no network).
- `NavigationPolicyTests`, `ResponsePolicyTests` — which URL goes where, and which responses are shown, downloaded
  or replaced by the cannot-connect screen (below).
- `BridgeMessageTests` — validation of every message and the event scripts.
- `ShellLogTests` — the logging rule (below).
- `LifecycleRulesTests` — when a downloaded file is removed (`ShareCleanup`); the bound on reloads after a
  content-process crash.
- `PageLayoutTests`, `LayoutStateTests` — the fold and the corners as the page receives them, when the window
  controls keep a page down, and when `haiyo:layout` goes out; the samples are what UIKit reported on the iPhone Duo
  and iPad simulators.
- `ShellConfigTests`, `LinksAndFailuresTests` — the build configuration's host and channel, Info.plist keys, paths,
  universal links, notification payloads, load failures, download file names.
- `AppearanceTests` — the app follows the phone's light or dark appearance, the launch colour has both, and the
  status bar follows the page's own colour (below).
- `IconNumberTests`, and in `NotificationIdentityTests` the rewritten notification — a push in front leaves the icon
  to the page; the notification service extension keeps `aps.badge` exactly (below, "The icon's number").
- `PhotoSaveTests` — `photo.save`: the only addresses the shell fetches, the name and type rules, the cookies sent,
  and whole saves against a stub server and a fake Photos (redirect never followed, failed or cut-off downloads,
  wrong type, no permission, `busy`, the private copy removed); below, "Saving a picture to Photos".

## Configurations: which site

The site is set by the build configuration and nowhere else: `HAIYO_HOST` is one line in `Config/Acceptance.xcconfig`
or `Config/Store.xcconfig`; it becomes the Info.plist key `HaiyoHost` and the associated domain; `ShellConfig` reads it;
the origin is always `https://<host>`. The version and the build number are one line each in `Config/Shared.xcconfig`
(raise `CURRENT_PROJECT_VERSION` for every upload).

| Configuration | Settings file | `HAIYO_CHANNEL` | Usual APNs (`env`) | Used for |
|---|---|---|---|---|
| Debug | `Acceptance.xcconfig` (`test.haiyo.org`) | acceptance | sandbox | Xcode runs, unit tests |
| Acceptance | `Acceptance.xcconfig` (`test.haiyo.org`) | acceptance | production | internal TestFlight builds of the acceptance site |
| Store | `Store.xcconfig` (host empty) | store | production | the App Store build; the scheme's Archive builds this one |

The "Check origin" build phase checks the host with the same pattern as `ShellConfig.hostPattern` (keep them
identical) and prints the host it builds for.

**An acceptance build can never become the App Store build:**
1. The scheme's Archive uses Store, which does not build until the production host is set.
2. Archiving Acceptance fails unless `HAIYO_ACCEPTANCE_UPLOAD=1` is given on purpose.
3. Acceptance archives are uploaded with `ExportOptions-acceptance.plist` (`testFlightInternalTestingOnly`): App Store
   Connect will not let such a build go to external testers or into an App Store version.
4. Before any submission: `plutil -extract HaiyoHost raw <archive>/Products/Applications/Haiyo.app/Info.plist` must
   print the production host, and `HaiyoChannel` must be `store`.

**2026-11-25: the owner decided that the first App Store version supports iPad.** The app stays universal, and Store
archives are made with `HAIYO_IPAD_RELEASE=1`; the guard below stays, so that each archive states it on purpose.

The app is universal (`TARGETED_DEVICE_FAMILY = 1,2`), and iPad on the App Store is one way. Archiving Store therefore
also fails while it includes iPad, unless `HAIYO_IPAD_RELEASE=1` is given on purpose, once the owner has decided to ship
iPad (or set `TARGETED_DEVICE_FAMILY = 1` in `Config/Store.xcconfig`). Give `HAIYO_IPAD_RELEASE=1` on the
`xcodebuild archive` command line only, never in an xcconfig: written there it stays on for every later archive without
anyone deciding again. Like the acceptance guard, it checks archives (`ACTION=install`, from Xcode's Product → Archive
and from `xcodebuild archive`); a build made with `xcodebuild build` and packaged by hand is not checked.

## Navigation

| URL | Asked for | Goes to |
|---|---|---|
| the shell's own origin | main frame | loads in place |
| a file of the site (`/api/…`: attachment, original image) | new window, or a tapped link in the main frame | a sheet with its own web view, same cookies, no bridge |
| a page of the app (`/chat/…`, an invite) | new window (`target=_blank`, `window.open`); in the sheet, a tapped link or a redirect of the sheet's own load (the sign-in page) | the main view (`haiyo:open`, or a load) — never a second copy of the app in the sheet; anything else in the sheet (a refresh, script, a frame) is refused |
| another `http(s)` site | anything | the in-app Safari view (`SFSafariViewController`) |
| `<a download>`, `Content-Disposition: attachment`, types WebKit cannot show | — | `WKDownload` to a temporary folder, then the share sheet (on iPad a popover in the middle of the view, no arrow); the folder is removed once the sheet is gone for good and no activity still uses the file — whichever comes last, no timer — and at launch |
| `mailto:`, `tel:`, `sms:` | a link activation (not a load, redirect or form) | the system |
| anything else (`javascript:`, `file:`, other schemes) | — | refused |

What is a file: an `https://<host>/api/…` path as written. `/%61pi/x` is not a file but an app page, so the main view
loads it and shows what the service answers (a JSON 404); the back swipe returns.

The sheet's rule leans on the service: it shows only images inline (PNG, JPEG, WebP, GIF), and every other type is an
attachment (a download), so no file in the sheet has links or script. What the shell itself guarantees for a document
in the sheet: a link activation in it opens an app page in the main view; refreshes, `location` changes, forms and
`window.open` without one are refused. A script's `element.click()` is reported as a link activation too, so the real
dependency is that the service never shows a scriptable type (HTML, SVG) inline. Also, should an inline type with
links appear (PDF): a tapped link to another file whose load is then redirected to the sign-in page (the session ended
while the sheet was open) is refused, and the sheet stays as it was.

What the `mailto:`/`tel:`/`sms:` rule rests on: WebKit reports a script's `element.click()` as a link activation too
(measured: both `linkActivated`; a tap carries `buttonNumber` 1, a script click 0). iOS has no public user-gesture flag
for navigations, and gating on `buttonNumber` would very likely also refuse VoiceOver and keyboard activation (not
measurable in the Simulator), so the shell does not. What holds instead: only the site's own scripts run (CSP
`script-src 'self'`); `tel:` asks before calling, `mailto:`/`sms:` open a draft the person sends; loads, redirects and
forms never reach the system.

A long-pressed link gets WebKit's menu without its preview (the preview loads the link in a separate web view without
the session, and committing it opens Safari past the rules above); 打开 is then a click on the link and follows the
table like a tap. The page's own long-press menus (an image's 保存图片) are the page's.

A failed load of the app's page — no network, an unreachable server, or a server error (5xx) on the main document —
shows the cannot-connect screen (无法连接网络 / 无法连接到 Haiyo, 重试); it retries by itself when the network comes
back. The cover over the page lifts at the latest 3 s after the first commit; if nothing commits within 15 s the
cannot-connect screen takes over. Once the page is up, a dropped network is the page's own business (it reconnects and
says so).

Light and dark: the app follows the phone (no `UIUserInterfaceStyle`), so the page's 外观 › 跟随系统 sees the phone's
appearance through `prefers-color-scheme`. The launch screen, the cover and the cannot-connect screen use
`LaunchBackground`, which has the page's light and dark background colours. The status bar follows the page's own
`<meta name="theme-color">` (`WKWebView.themeColor`, set by the web for the theme in use), so it stays readable when
浅色 or 深色 is chosen against the phone; over the cannot-connect screen, or with no theme colour, it follows the phone.

If iOS kills the page's content process, the shell reloads it only in the foreground (at the next return to the app if
it happened in the background), at most twice a minute; after that the cannot-connect screen.

## Bridge (version 1; later versions only add)

The page calls `window.webkit.messageHandlers.haiyo.postMessage({ name, args })`, which returns a promise:

| `name` | `args` | Reply |
|---|---|---|
| `hello` | `{ events?: ["pause", "resume", "open", "layout"] }` — the events the page handles | `{ bridge: 1, shell, build, os, push, events, calls, layout? }`; `calls` names the calls added after the three of version 1, today `["photo.pick", "photo.save"]`: a page uses one only when it is named (builds 4 and older send no `calls`, builds 5 and 6 name only `photo.pick`); `push` is `granted`, `denied` or `notDetermined` (re-register silently when `granted`): the system's answer when it comes within 0.3 s, otherwise the last answer the shell had (`notDetermined` before the first), the real one at the next `hello` — the reply never waits longer, since the page learns `build` from it (right after a boot the system took 21–32 s to answer); `layout` only when the page listed it: as in `haiyo:layout` below, current at the reply. The events take effect when the answer is delivered, not when it is asked |
| `push.register` | — | asks for notification permission if needed, then `{ token, env }`, `{ denied: true }` or `{ error }`; `env` is the service's word, `sandbox` or `production`, read from the app's own signed profile (`aps-environment`: development → sandbox; a distribution profile, or none as from the App Store → production; the simulator → sandbox), so it is right however the build was signed. Builds up to 0.1.0 (3) said `development` instead of `sandbox` (Debug only). It always answers exactly once: the system's permission prompt has no time limit (the answer waits for the person), then `timeout` if APNs gives no token within 30 s, `busy` with 4 waiting. A page should not give up on it while the prompt may be open |
| `badge.set` | `{ n }`, a whole number 0–99999 | `{ ok }`: `false` when the system refused (no badge permission yet). The icon's number: what the page's two tab numbers add up to ("The icon's number", below) |
| `photo.pick` | `{ maxPixel? }`, a whole number 256–4096 (2048 when absent) | the system photo picker, one photo, pictures only; it closes at the tap (WebKit's own file panel takes a single photo through a second 「已选择1张照片」 page on iOS 27, Safari too). `{ name, type: "image/jpeg", data }`: `data` is base64 of a JPEG turned upright (EXIF orientation applied), its long side at most `maxPixel` (never enlarged), HEIC and the rest converted, with no metadata of the original (no location, date or camera; ImageIO writes only the colour space and size); `name` is the photo's own name with `.jpg`, or `photo.jpg`. `{ cancelled: true }` when the picker is closed without a photo; `{ error: "busy" }` while a picker or anything else is shown over the page; `{ error: "unreadable" }` when the photo cannot be read. No photo-library permission is needed: the app sees only the photo picked. For the avatar editor (owner's request, 2026-12-05); the chat keeps WebKit's panel |
| `photo.save` | `{ url, name, type }`: `url` exactly `https://<host>/api/attachments/<uuid>` or `https://<host>/api/pictures/<uuid>/original` (any other address is `forbidden`, refused before a cookie is read); `name` 1–255 UTF-16 units, not blank, no leading dot, no slash, backslash or control character; `type` one of `image/jpeg`, `image/png`, `image/webp`, `image/gif` | the picture straight into Photos, no share sheet. Exactly one of `{ saved: true }` (Photos has it), `{ denied: true }` (no add permission: refused now or earlier, restricted, or at the write), `{ error: "busy" }` (the same picture is already on its way, or the permission question is open), `{ error: "download" }`, `{ error: "unreadable" }` (not a picture of that type), `{ error: "failed" }`. Below, "Saving a picture to Photos" |

Refused messages reject with `forbidden` (not the shell's own origin, or not the main frame; for `photo.save` also an
address the shell may not fetch), `malformed` or `unknown`.
Every answer is checked again when it is delivered: if the main frame committed another document (or left the
origin) meanwhile, the answer is `forbidden` instead.

Events the shell dispatches on `window` (only to its own origin's page):

- `haiyo:pause` — the app went to the background (`sceneDidEnterBackground`).
- `haiyo:resume` — the app is coming back (`sceneWillEnterForeground`).
- `haiyo:open`, `detail: { path }` — a tapped notification, a universal link, or an app link opened from a message.
  If the page did not list `open` in `hello`, or the event cannot be delivered, the shell loads the URL itself.
- `haiyo:layout`, `detail: { fold, corner }` — only to a page that listed `layout`, when the value changes (after the
  geometry has held still for 0.15 s). CSS px of the layout viewport:
  - `fold`: `null`, or `{ axis: "vertical" | "horizontal", x, y, width, height }` — the iPhone Duo's fold while it is
    partly open, as a band to keep content out of (on the simulator UIKit reports 40 pt at x 456, 20 either side of
    the crease, with fractional edges; the page gets x 455, width 41: whole pixels that cover it); `null` closed and
    fully open. `vertical` is book-style (left and right halves), `horizontal` laptop-style.
  - `corner`: `{ top, leading, trailing }` — room the corners need beyond `env(safe-area-inset-*)`, rounded up: the
    iPad window controls in a window (measured 43 top / 66 leading), the rounded corners otherwise (Duo 16–18, iPad
    6–10). Add it to whatever sits in a corner. `env()` itself is the plain safe area (measured equal on the Duo and on
    iPad).
  - The values describe the unzoomed layout viewport: a pinch zoom does not change them.

  A page that has not listed `layout` gets no events and no `layout` in `hello`. On iPad only, while a window control
  is in a top corner (the vertically corner-adapted safe area reaches 24 pt or more below the plain one: rounded
  corners need up to 18, the controls 43), the shell keeps such a page
  below it (`obscuredContentInsets.top`: measured 53 pt in a window mid-screen on iPadOS 27.2, 75 pt in a window at the
  top of the screen on 27.0, 0 full screen in either orientation) and gives the room back once its `hello` with
  `layout` has been delivered. WebKit places a page that loads in a window below the controls but does not move one
  already shown, so when the inset changes a document resting at the old one is moved to the new one and held there
  for a second (`WebViewHolder.anchored`; measured 2026-12-04: a window shrunk from full screen otherwise kept its
  page under the controls, the page scrolled itself 53 pt to make up for it, the keyboard's reveal pulled it back by
  31–75 pt for 0.1–0.2 s, and after a blur the header sat under the controls). This needs no reserved regions, so it works from iPadOS 26.0; phones are never moved
  (the Duo's rounded corners give a corner extra too). The rule rests on a measured fact: a full-screen iPad reports
  no corner extra at the top, in either orientation (iPad Pro 13-inch, iPad Air 11-inch, iPad mini; `PageLayoutTests`
  keeps it as a case); the 24-pt margin also absorbs fractions. An iPad whose full-screen corner extra reached 24 pt
  would have its unaware page pushed down: check it on the first real iPad, before any iPad build goes beyond internal
  testers. iPadOS 26.x in a window is unmeasured (no 26.x simulator runtime here).

Events are hints, not a guarantee: they are fire-and-forget, a page reloaded in the background never hears `pause`,
and the shell checks the page's origin inside the script. **A page that loads while `document.visibilityState` is
`"hidden"` must not open its socket**; it connects on `visibilitychange` / `resume`. A page restored from the
back/forward cache re-sends `hello` on `pageshow`. A `hello` refused with `forbidden` arrived just as the document
changed; the page sends it again.

The shell appends `HaiyoApp/<version>` to WebKit's own user-agent application name (`Mobile/15E148 HaiyoApp/0.1.0`).
It marks the shell; it is not an authorization. Both web views use WebKit's mobile content mode: left to
`.recommended`, iPad web views browse as desktop Safari with a Macintosh user agent (measured on the iPad mini and iPad
Air 11-inch). In mobile mode the page sees an iPad user agent ending in the mark, `innerWidth` equal to the window's
width in points (756 on the iPad mini, 820 on the iPad Air 11-inch, portrait) and a page scale of 1, so 1 CSS px is
1 pt.

## Keyboard

The web view ends where a docked keyboard begins (UIKit's keyboard layout guide), so the page sees a smaller view:
`innerHeight`, `clientHeight`, `svh`/`lvh` and the visual viewport all shrink together, `visualViewport.offsetTop` and
`scrollY` stay 0, and `env(safe-area-inset-bottom)` is 0 while the keyboard is up (the web view no longer reaches the
home indicator). With no keyboard the web view reaches the bottom edge as before. A floating or split iPad keyboard
leaves the frame alone, and so does a hardware keyboard on iPhone (there is no form bar to make room for).

WebKit's form accessory bar (⌃ ⌄ ✓, a floating capsule since iOS 26) is not shown: native chat apps have none, and it
cost the page 68 pt above every keyboard. WKWebView has no setting for it; the bar is the input accessory view of
WebKit's content view, so `FormAccessoryBar` gives that view a run-time subclass whose `inputAccessoryView` is nil
(the technique of the Capacitor and Cordova keyboard plugins; only the class it builds on is private, found by name,
and if WebKit renames it the bar simply comes back and the shell logs `form-accessory-bar-kept`). The file sheet keeps
the bar. Without it the keyboard closes when the page blurs the field (a tap on the message list does) and through the
keyboard's own controls; measured on the iPhone 18 Pro simulator (iOS 27.2), the page is 546 pt with English
(478 with the bar), 500 with 九宫格 pinyin (432), 538 with kana (470) and 486 with the emoji keyboard (418), and the
composer's bottom sits on the keyboard's top. Not yet checked on iPad, where WebKit may place its form controls in the
keyboard's shortcut bar instead.

Two WebKit behaviours are kept out of the page (`WebViewHolder`, measured 2026-12-04 on iOS 27.2, chat page):

- A WKWebView resized inside the keyboard's animation draws the new layout anchored to the old frame and slides it in,
  so the web view takes each new height at once; the keyboard then slides over a page that is already in place.
- When the view shrinks around a focused field, WebKit scrolls the document to reveal the field against the old,
  taller layout (offset 396), and the new layout clamps it back with an animation (the page drawn 365 pt low, sliding
  to place over 190 ms). For a document that fitted its view the holder puts that scroll back for one second after a
  change of height. A document taller than its view, or one the person zoomed into, keeps WebKit's reveal.

Measured with both (iPhone 18 Pro simulator): opening, closing, a scrolled list, pinyin with typing, and switching
keyboards while open never move the header, never scroll the document, and never trigger the page's own
`visualViewport` code. Before: the page jumped by up to 400 pt for 0.25 s on opening and 0.55 s on closing. A list at
its bottom stays at its bottom (the page keeps it there). Dragging the message list scrolls it; it does not close the
keyboard (WebKit's inner scrollers have no interactive dismissal), so closing on drag would be the page's choice.

## What the web side still has to do (not in this branch)

Requests for the web lanes (`docs/design/2026-11-24-store-app-draft.md`, S5, S6 and S9):

1. `app/web/src/shell.js` — detect the shell (`window.webkit?.messageHandlers?.haiyo` plus the UA mark), call `hello`
   with the events the page handles; `null` in a browser so every caller is a no-op.
2. Push — after sign-in in the shell, `push.register`, then `POST /api/push/devices` (S5); on sign-out
   `DELETE /api/push/devices/current` and `badge.set { n: 0 }`.
3. `data/sync.js` — on `haiyo:pause` close the socket without reconnecting; on `haiyo:resume` connect at once and
   repair the gap; add a connect timeout (an iOS 26 WebSocket can hang in CONNECTING after resume).
4. `haiyo:open` — hand the path to the address-as-truth navigation (`state/location.js`) instead of a reload.
5. Badge — `badge.set { n }` with 聊天's number plus 通讯录's (the service's `unreadTotal`, which `GET /api/sync`
   answers): after every sync answer (launch, resume, reconnect) and whenever either tab number changes, 0 included.
   After a sign-in as another account, from that account's first sync, never the previous account's number. (Sign-out
   already clears it.)
6. Layout — list `layout` in `hello`, start from `hello`'s `layout`, follow `haiyo:layout`: keep content out of `fold`
   (two panes, one each side), and add `corner` to the top-leading controls (audit 2.7.8: `data-fold`, `--fold-*`).
7. Keyboard — size the app by the layout viewport, `height: 100%` (or `100svh`/`100lvh`), not `100dvh`: in WKWebView
   `dvh` follows a resize 35–100 ms late, and until then the composer stays behind the rising keyboard (measured;
   `100%`, `svh` and `lvh` change in the same event as `innerHeight`).

Until then the shell works without them: no events are handled, `open` falls back to loading the URL, and nothing asks
for notification permission.

## Notifications with the sender's avatar

A message's notification shows the sender's avatar, as a messaging app's does (the owner's request, 2026-12-06): the
notification service extension (`NotificationService/`, target `HaiyoNotificationService`, bundle id
`org.haiyo.app.NotificationService`) turns the push into a communication notification (Apple, "Implementing
communication notifications"). Its logic is in `Shared/`, compiled into the app too, so `HaiyoTests` tests it.

The service adds these to a message's push only for the "full" and "sender" settings and only when the person can see
the message at that moment (fields agreed with the service on 2026-12-06); the "none" setting, requests and system
cards carry none of them, and their notifications are as before:

| Field | Value |
|---|---|
| `aps.mutable-content` | `1`, only with `from` |
| `c` | the conversation's uuid (as before) |
| `from` | `{ id, name, avatar? }`: `id` the sender's principal id (1–64 of `A–Z a–z 0–9 _ : -`, never changes); `name` the name the person sees (1–64 characters, the alert's title uses the same); `avatar` a signed `https://<the site>/…` link that needs no cookie, valid at least 48 h (404 once the avatar changes or its owner is deleted), a JPEG or PNG of at most 1 MB; absent when there is no such picture (for now also when the avatar is stored as WebP: the service will convert those) |
| `group` | in a group chat only: `{ name, avatar?, members }`, `name` 1–100 characters, `members` everyone in it now, Agents included (1–100000: under 3 once people have left; still a group) |
| `mention` | `true` when the message @-mentions the person (absent otherwise) |

Anything malformed — another host or `http` for an avatar, a bad id, a blank or multi-line name, a member count that
is not a positive whole number —
means no identity, and the notification shows exactly as the service wrote it (the app's icon). So does a direct
message whose sender has no avatar, a group with neither avatar, a failed fetch, a refused donation, and the
extension's time running out. An avatar is fetched without cookies or cache, no redirect followed, 8 s at most,
`image/*` and at most 1 MB, then redrawn at 256 px as a PNG without the original's metadata, in memory only.

The intent carries the sender (and in a group its name, picture and size: `members − 2` others besides the sender and
the person, at least 1), never the message text: the system's donation keeps who wrote, not what. Donations put the senders' names
and avatars into the phone's own Siri and share-sheet suggestions (on the device only; Settings › Haiyo › Siri turns it
off, deleting the app removes them). In a group the system shows the sender on its own line above the group's name, so
the extension takes the service's 「{name}：」 off the front of the body (exactly that, nothing else). The picture of a
group's notification is the group's own; a group without one would show the app's icon, so the sender's avatar
stands in. The extension
stores nothing and logs only how a push went (`plain`, `communication`, `kept`, `expired`; subsystem
`org.haiyo.app.notification-service`), never a name, a text or a link.

It needs the Communication Notifications entitlement (`com.apple.developer.usernotifications.communication`) and
`INSendMessageIntent` in `NSUserActivityTypes`. Without the entitlement the system drops the style ("messaging
notifications are not allowed", SpringBoard's log), so the simulator build has it too (`Support/Haiyo-Simulator.entitlements`), with `aps-environment` (development):
without it a simulator gets no APNs token (`push.register` answers `registration_failed` at once) and no real push.

Checked on the simulator (2026-12-06): `xcrun simctl push` does not run service extensions (the simulator hands the
request to SpringBoard directly), so the look was checked with a temporary probe build (not committed) that schedules
a local notification made by the same `Shared/` code: a direct message shows the avatar with the app's icon as a small
badge, a group message the sender's name, then the group's name, then the body. The extension itself runs only with a
real APNs push (a device, or a simulator registered with the APNs sandbox), still to be checked.

## The icon's number

Design `docs/design/2026-12-12-app-icon-number.md` (master). The service puts its unread total on every alert
(`aps.badge`, when counted in time) and, about a minute after a read elsewhere, sends one badge-only push
`{"aps":{"badge":n}}`. The page sets the number with `badge.set` (web side, 5 above); the shell adds nothing of its own:

- Not in front, the system applies `aps.badge` itself. Checked on the simulator (2026-12-12, `xcrun simctl push`): an
  alert with `badge: 3` showed its banner and the icon 3; `{"aps":{"badge":1}}` set the icon to 1 with no banner and
  nothing kept in Notification Centre (`simctl` reports that as error 2002, "No content that needs to alert"; the
  badge is applied all the same); `{"aps":{"badge":0}}` cleared it.
- In front, a push shows nothing and leaves the icon as it is (`PushCenter.foregroundPresentation`; checked the same
  day): the page keeps it equal to its two tab numbers, so leaving the app shows the right number.
- The notification service extension keeps `aps.badge` exactly when it turns an alert into a communication
  notification (`CommunicationIntent.rewrite`, tested; `simctl push` does not run the extension).
- Permission: `push.register` asks for `.badge` with `.alert` and `.sound`; a person who declined notifications gets
  no number and no further question.

## Saving a picture to Photos

Design `docs/design/2026-12-13-photo-save-bridge.md` (master); the owner's go-ahead 2026-12-13. The viewer's 保存图片 and
下载原图 (and the message menu's) used to download into the share sheet, where 存储图像 saved without telling the page.
With `photo.save` named in `hello`, the page sends only where the picture is (`PhotoSave`):

- The address is checked byte for byte against the shell's own origin and the two file routes, whatever the page
  checked; anything else is `forbidden` before a cookie is read or a request made.
- Permission: add-only (`NSPhotoLibraryAddUsageDescription`, already there for the share sheet), asked only while
  undetermined; refused or restricted answers `denied` at once, with no dialog of the shell's own.
- The download: the web view's own cookies, read again for each save and filtered for this one address (domain, path,
  Secure, expiry; HttpOnly ones too); a session of its own with no shared cookies, cache or credentials; a redirect is
  never followed; only one whole 200 from that address with the type asked counts; streamed to a file, any size, given
  up after nine minutes (the page waits ten).
- The file goes to Photos unchanged (a GIF keeps its animation, a WebP stays WebP) with the page's name as its
  original name, after ImageIO has read it as a picture of that type. Its private copy is removed after every save
  and at launch. The log has the outcome, the HTTP status and an error's domain/code only.

Checked on the simulator (2026-12-13, iPhone 18 Pro, test.haiyo.org at 32ff789b, a Debug build of this branch): the
first tap asked to add photos (the app's own sentence shown); Don't Allow → 没有相册权限… and a second tap answered at
once with no question; with permission, 保存图片 saved the conversation's picture (a WebP of 171,952 bytes, as served)
and 原图 the PNG original (2,433,675 bytes, labelled 2.3 MB), each with 已保存到相册 and no share sheet; nothing was left
in the app's temporary folder.

## Logging

`ShellLog` is the only logger, and its rule is tested (`ShellLogTests`): nothing private reaches the log at any level —
no file names, no paths or URLs with ids, no query strings, no message text, no error descriptions (only
`domain/code`), no names of other apps. Routes are logged as shapes (`/chat/:id`).

## Still to do before the App Store

- `age.range` (Declared Age Range API, plan §1.6 / §2) is not built. Apple does not name it as a ground for rejection, but
  where the law asks for it an 18+ app must use it too: it has to be there before the app is offered in the United States
  or Brazil (`docs/design/2026-12-16-app-store-readiness.md`, 结论 4). Not needed for internal TestFlight.
- iPad (in the first version, the owner's decision of 2026-11-25): App Store Connect requires at least one 13-inch iPad
  screenshot (2064×2752 or 2048×2732, portrait or landscape; the iPad Pro 13-inch simulator captures 2064×2752), and
  once a version with iPad is on the App Store, later versions cannot drop it
  (`docs/design/2026-11-24-ios-shell-ipad-duo-plan.md`). Before submitting: the web's layout by available space and its
  handling of `layout` (until then iPad windows show the stopgap band), the iPad screenshots taken after that, and the
  real-iPad checks (a full-screen iPad needs less than 24 pt of corner extra at the top; windows on iPadOS 26.x/27.0
  and the current release; Split View, Slide Over, Stage Manager; rotation without reload; share popover; keyboard and
  trackpad; push). The owner also decides in App Store Connect whether the app is offered on Apple silicon Macs and
  Apple Vision Pro (it is unless he opts out; the build settings do not change that). Archive Store with
  `HAIYO_IPAD_RELEASE=1` on the command line ("Configurations").
- App-Bound Domains (`WKAppBoundDomains` = the host, `limitsNavigationsToAppBoundDomains`): not enabled in v0. It
  would make the bridge's origin rule OS-enforced; it also changes how the WebKit tests load other origins, so it gets
  its own measured change.

## Debug-only launch options

Debug builds only (compiled out of Acceptance and Store):

- `-HaiyoDebugUnreachableOnce` — the first load goes through a closed local port, so the cannot-connect screen and
  重试 can be checked in the Simulator (which has no airplane mode); 重试 removes it.
- `-HaiyoDebugProbe` — three links on top of the page (another site in a new window and in place, the app's own page
  in a new window); a recorder for `haiyo:` events (logged on return to the foreground); `hello` and `badge.set`
  posted by the page itself; the user-agent mark checked.
- `-HaiyoDebugC1` — the page asks `push.register` and the shell reloads it before the answer comes: the log must show
  `bridge-reply delivered=no forbidden=yes`.
- `-HaiyoDebugLayout` — logs the window's geometry whenever it changes (`debug-layout-*`: the plain and corner-adapted
  safe areas, fold and occlusion regions, what the page sees as `env()`, its viewport, page scale, pointer media
  queries and whether its user agent says iPad or Macintosh and carries the mark); with
  `-HaiyoDebugProbe` the probe page lists `layout` and every `haiyo:layout` it receives is logged (`debug-layout-event`).
  The probe also logs what WebKit reports for a tapped and a script-clicked `mailto:` (`debug-system-link`).
- `-HaiyoDebugShare` — once the first page is shown, the share sheet with a small text file, as after a download (the
  popover and the file's removal can be checked without signing in).
- The web view is inspectable from Safari's Develop menu; the route shape (`/chat/:id`) and whether WebKit can go
  back are logged through `ShellLog`.

Example: `xcrun simctl launch booted org.haiyo.app -HaiyoDebugUnreachableOnce`.

## Signing and upload

Automatic signing with the owner's team (`Config/Shared.xcconfig`). Internal TestFlight build of the acceptance site
(raise `CURRENT_PROJECT_VERSION` first):

```bash
cd app/ios
xcodebuild archive -project Haiyo.xcodeproj -scheme Haiyo -configuration Acceptance \
  -destination 'generic/platform=iOS' -archivePath ~/Desktop/Haiyo/cache/ios-archives/Haiyo.xcarchive \
  -allowProvisioningUpdates HAIYO_ACCEPTANCE_UPLOAD=1
xcodebuild -exportArchive -archivePath ~/Desktop/Haiyo/cache/ios-archives/Haiyo.xcarchive \
  -exportOptionsPlist ExportOptions-acceptance.plist -exportPath ~/Desktop/Haiyo/cache/ios-archives/export \
  -allowProvisioningUpdates
```

Xcode registers `org.haiyo.app` with Push Notifications, Associated Domains and Communication Notifications from
`Support/Haiyo.entitlements`, and the notification service extension as `org.haiyo.app.NotificationService` (the first
device or archive build after 2026-12-06 does both on the owner's account: with the owner present).
The App Store build is an Archive of the scheme (Store) once the production host is set; check it as in
"Configurations" above before submitting.

## Files

- `Haiyo/` — the app (a synchronized folder: every file in it is part of the target).
- `HaiyoTests/` — unit tests.
- `Shared/` — the notification avatar logic, compiled into the app and into the extension.
- `NotificationService/` — the notification service extension.
- `Support/Info.plist`, `Support/NotificationService-Info.plist`, `Support/Haiyo.entitlements` (device),
  `Support/Haiyo-Simulator.entitlements` (simulator: Communication Notifications and the APNs sandbox only) — read through build settings,
  not copied into the bundle.
- `Haiyo/PrivacyInfo.xcprivacy` — no tracking; the collected data types are the table in
  `docs/design/2026-12-16-app-store-readiness.md`, section 3, which the App Privacy answers follow too; of the APIs that
  need a reason only UserDefaults (CA92.1: `PushStatus` keeps the last notification-permission answer).
- `Haiyo/Assets.xcassets/AppIcon.appiconset/AppIcon-1024.png` — a plain placeholder until the owner picks the icon.
