# Agent Family web client

React 19 + Vite. Talks to `app/service` over same-origin `/api` (cookie session) and one WebSocket.

## Develop

1. Start the service with `APP_ORIGIN=http://127.0.0.1:5273` (its default `.env` value must match, otherwise every
   POST/PUT/PATCH/DELETE and the WebSocket upgrade are refused with 403): `npm run dev` in `app/service`
   (listens on `127.0.0.1:8787`).
2. `npm install` then `npm run dev` here. Vite serves `http://127.0.0.1:5273` (port is fixed, `strictPort`) and proxies
   `/api`, WebSocket included, to the service with the Host and Origin headers unchanged.

## The socket's connect timeout

A WebSocket that has not opened 15 s after it was made (`src/api/socket.js` `CONNECT_MS`) is given up and tried again with the usual back-off:
an iOS WebSocket can hang in CONNECTING after the app came back. A network whose upgrade always takes longer than 15 s never connects.

## Browsers

The bundle needs **Chrome or Edge 111, Firefox 114, Safari or iOS Safari 16.4** or later: the build's target
(`vite.config.mjs` `build.target`, stated there; Vite 8's own default today). The hard floor comes from the code: the
mention address pattern (`app/shared/mention-addresses.mjs`, `ADDRESS_PATTERN`) and the Markdown worker's GFM autolinks use a
RegExp lookbehind, which Safari and iOS have only from 16.4 (Chrome 62, Firefox 78). In an older browser the main
bundle does not even parse: the page says to update the browser, in place of what it shows while it opens (`index.html` `.opening`; `public/theme.js`). Raising the target is a decision; lowering it needs those patterns
written without lookbehind first.

## Test and build

- `npm test` runs ESLint and vitest (`tests/`).
- `npm run build` writes `dist/` (git-ignored): the client, and `haiyo-connect.mjs` — the connector as one file, bundled from `../connector`
  (`../connector/build.mjs`), which the card 「连接我自己的 Agent」 hands out.
- `npm run e2e` runs the browser end-to-end suite (`e2e/`, Playwright, Chromium; not part of `npm test`). Needs
  Playwright's Chromium once per machine: `npx playwright install chromium`.

## End-to-end suite (`e2e/`)

Each spec creates its own people (one browser context each, random e-mails, handles and passwords), so the specs
run in any order; one worker, because they share one service. Every page is watched for CSP violations, uncaught
errors and the XSS probe (`support/fixtures.mjs`).

**Local mode** (default). Global setup builds this client and the service (`npm run build` in both;
`E2E_SKIP_BUILD=1` reuses the last builds), runs the migrations on the database `af_e2e` (server, role and password of
`TEST_DATABASE_URL`, from the environment or `app/service/.env`, with the name replaced; `E2E_DATABASE` names another,
lower case, ending in `_e2e`, at most 63 bytes, created when it does not exist — with its own `E2E_PORT`, a second run
beside another; unset, nothing changes) and empties every table but
`pgmigrations`. **An existing database of that name is migrated and emptied, whatever it holds**: the suffix is the only
guard, so never point `E2E_DATABASE` at a database you want to keep. The suite then starts the model stub (`support/model-stub.mjs`: a local stand-in for a model service on 127.0.0.1,
speaking OpenAI Chat Completions and Anthropic Messages, streamed, scripted by the specs) and the judgement stub
(`support/judge-stub.mjs`: a local stand-in for the judgement model of proactive replies, answering by fixed rules on the
message judged — 川菜 picks the first Agent, 别插话 asks it to be quiet, anything else picks nobody — and recording what it
was asked), then starts one service on
`http://127.0.0.1:8911` (`E2E_PORT`, bound with `HOST=127.0.0.1`, so it is not reachable from the network) that serves
`dist/` with a random `AUTH_SECRET`, a fixed fake `PROVIDER_KEY_SECRET` and `TEXT_KEYS`, a temporary `BLOB_DIR`, `RATE_LIMIT_SCALE=1000`,
`SWEEP_INTERVAL_MINUTES=0`, `FREE_DAILY_POINTS=1`, two site models (one free, one paid) that are the model stub, and the
judgement stub as its judgement model (`E2E_JUDGE`, so `proactiveAvailable` is true; `PROACTIVE={"debounceMs":300}`). That service
is the test-only entry `app/service/tests/helpers/e2e-server.ts`, run with `tsx` (`NODE_ENV=test`, and only on a
database named `…_e2e`): the production entry (`dist/server.js`) cannot call a plain-http loopback address, by design.
The local helper calls `makeInvite()` for a single-use invite valid for one hour. Mail and points use the service CLI (`inbox:list`, `credits:grant`). The restart spec
stops and starts that process, and the specs script the model stub and read the judgement stub, through a control endpoint
of the runner (127.0.0.1, random port and token). Teardown stops the service and the stubs and deletes the temporary directory; a service left by a
crashed run is stopped by the next run. `E2E_SHOTS=1` also saves the acceptance screenshots
(`docs/acceptance/batch2a/shots/`, 1440×900 and 390×844) of this run's own seeded data. The service log is
`e2e/test-results/service.log`; failures keep traces and screenshots in `e2e/test-results/`, the HTML report is in
`e2e/playwright-report/` (`npx playwright show-report e2e/playwright-report`). All of these are git-ignored. `e2e/browser-notifications.spec.mjs` reaches no push service: the browser's question and the subscription are stood in for, and Chromium's own tools hand the worker its pushes (`NOTIFY_SHOTS=<folder>` saves pictures of the bar and the setting). `e2e/agents-group.spec.mjs` covers an owner's Agent in a group (add, @-call, one whole reply charged to its owner, what other members never receive), Agents calling each other with 让 Agent 停下 and the chain limit, a failed reply, leaving, removal and deletion, then message times, the two-step provider form, a model's 高级 panel and the paced reveal; with `E2E_SHOTS=1` its screenshots go to `docs/acceptance/batch2c/shots/`. Its chain-limit test restarts the service with `AGENT_CHAIN_LIMIT=3` through the runner's control endpoint (`restartService({…})` in `e2e/support/control.mjs`, and `restartService({})` back to the normal configuration; only the local suite can). `e2e/agents-proactive.spec.mjs` covers proactive replies: an owner turns 主动参与群聊 on in the Agent form, a member's message without @ gets the Agent's reply on both pages, the owner's model line under it ends ` · 主动回复` while the member sees no line and receives no word of it, 别插话 brings the `agent_quieted` notice, and chit-chat gets no reply; no other spec turns the switch on, so no other spec's group messages are judged; the judgement stub also answers the memory feature's questions (`agents-memory.spec.mjs`) and, with the Agent social switch on (`social.spec.mjs`, `social-web.spec.mjs`, `find-agent.spec.mjs` — finding someone's Agent: the add dialog's search, a person's Agents, a group's member, the share link `/a/<id>` signed in and signed out through the sign-up), the persona aid's one question per sentence of a persona (a sentence holding `PERSONA_FACT_MARK`, 住在, is a fact: `support/judge-stub.mjs`). `e2e/mentions.spec.mjs` covers mentions picked from the @ list in Chromium: each tag the composer draws lies on its own characters within 1.5 px (one line, wrapped, split across a wrap, after CJK, Latin and emoji, scrolled in a tall box, at 375 px and at device scale factors 1.25 and 1.5), Backspace, a click and a script-placed caret against a tag, the browser's own undo and redo, an IME composition (Chrome's, through the DevTools protocol, so in Chromium only) next to a tag and inside one (also with 发送 tapped before it is committed), what is stored and called when sent and what both browsers show, a person named 「Jarvis Lee」, and a URL with `/@name` in an Agent's reply; with `E2E_SHOTS=1` its screenshots (`mentions-*.png`) go to `docs/acceptance/batch2-tools/shots/`. `e2e/composer.spec.mjs` covers the box itself, on a computer and at 390x844 with a finger: it grows with its words from its least height (64 px, or what its upper edge was dragged to) to its greatest, scrolls inside past that and is back once they are sent, the chat above staying at its end or, read further up, where it was; a press on 发送 leaves the focus in the box, and by keyboard puts it there; a name two members have is asked about before it is sent. `e2e/forwarding.spec.mjs` covers 转发 on a computer and on a phone (one message to two chats with a note, 多选 to one record and that record opened, a chat not reached and 重试, Back out of 多选); it answers the service's `…/forwards` and `…/record` itself, in the wire of docs/design/2026-12-29-forwarding.md. `e2e/search.spec.mjs` covers the search over all chats and 搜索本会话 with its presses: pictures in the viewer and 在聊天中查看, files, links and words together, a day of the calendar and Back, a member, and a phone 320 px wide. `e2e/support/words.mjs` is the local suite's way into its database, through the service's own door and with its key, so that words a spec writes there lie locked and words it reads are opened (app/service/README.md, Words are locked where they lie); it checks the connected database against `E2E_DATABASE`, which defaults to `af_e2e` and must match `^[a-z0-9_]+_e2e$` within 63 characters, and a run ends by asking that no locked column holds open words (`nothingLeftOpen`). `e2e/support/db.mjs` is what the specs do there directly: `backdateMessage(conversationId, seq, days)` moves a message into the past, for what no person can do in the app; `timersDueNow(agentId)` brings an Agent's timers that are on to now, and `e2e/agents-timers.spec.mjs` (an Agent does something at a set time) waits for the service's timers' worker, which looks every second in the local suite: the line under the reply that set one, the reply that comes by itself marked 定时, 停掉, and in a group a member's refused ask and a member's 停掉 reaching the owner, and on the page 「定时任务」 one written, changed and stopped.

**Remote mode.** `E2E_BASE_URL=https://… E2E_INVITE_CMD="…" E2E_INBOX_CMD="… {email}" npm run e2e` starts nothing
and talks to that origin. The invite code is the last line of `E2E_INVITE_CMD`'s output that is a 20-character code;
`E2E_INBOX_CMD` must print what `inbox:list --to <email>` prints, `{email}` being replaced by a generated
`…@example.test` address. For example, `E2E_INBOX_CMD="docker exec af node dist/cli.js inbox:list --to {email}"` reads the test inbox.
Use a noninteractive helper for `E2E_INVITE_CMD` that prints a fresh code for each registration. The service CLI requires a reason
(for example, `node dist/cli.js invite:create --reason test`) and an operator sign-in at `ADMIN_ORIGIN`.
By default, remote mode runs the four tests tagged `@remote`. The `account-and-direct-chat.spec.mjs` and `group-and-attachments.spec.mjs`
files have one each and `image-viewer.spec.mjs` has two. Registration defaults to 10 attempts per minute per client address.
`E2E_REMOTE_ALL=1` selects the whole suite. The restart spec and specs that need the model stub skip themselves.

## Layout

- `src/api/http.js` - `request`, `ApiError`, `setUnauthenticatedHandler`.
- `src/api/routes.js` - one function per service endpoint, plus attachment/avatar URL builders and `socketUrl`.
- `src/api/socket.js` - ticket → WebSocket, ping every 25 s, `onEvent` / `onClose(code, reason)`; answers at once when the service asks whether
  this page is in front of the person (`front`).
- `src/data/model.js` - the client's copy of the service's data as pure functions (seq rule, catch-up, optimistic sends).
- `src/data/sync.js` - first load, push buffering, gap repair, reconnect with backoff (1 s → 30 s), or after a service that said goodbye in
  this page's turn (`returnDelay`; over as soon as the person does something in the page or looks at it again).
- `src/data/actions.js` - async actions (send, retry, read, older history, social and group routes).
- `src/data/viewmodel.js` - model → the prototype's state shape (signed-in user under the alias id `"me"`).
- `src/data/store.jsx` - `createDataLayer()`, store provider and `useStore()` → `{state, dispatch, actions, start, stop, onSignedOut}`.
  Nothing talks to the service until `start()`.
- `src/auth/` - account screens (`screens.jsx`), the session gate (`AuthRoot.jsx`: one `GET /api/me` at start, runs the data layer while
  signed in, stops it on sign-out / 401 / close 4001), the path router (`router.js`), field rules, error-code texts.
- `src/App.jsx` - the sign-in gate and the lazy application (`src/AppShell.jsx`: rail, lists, chat; its own chunk, so the account screens never download it).
- `src/state/` - UI reducer (navigation, toast) and selectors; `src/pages/`, `src/ui/` - the approved prototype UI.
- 外观 and 字号 in the settings are this browser's own (`src/ui/theme.js`, `src/ui/textSize.js`, both on `src/ui/keptChoice.js`); `public/theme.js`
  applies them before the first paint. 字号 sets nothing but the font size of `<html>`, on top of the browser's own. So a size of words in
  the stylesheets is in `rem` (16 px = 1rem), a box that holds words has a `min-height`, and what is counted from a line of words (a number's
  circle, a place above a text) is in `rem` too; faces, icons, spaces and the widths in media queries are in px (`tests/text-size.test.jsx`).
- Notifications in a browser, on a computer or an Android phone (docs/design/2026-12-31-browser-notifications.md; the iOS app's own go through its
  shell, `src/shell/push.js`): `public/sw.js`, the service worker, served as it is written, shows what a push brings and opens the chat of one that is
  clicked — it answers no request and keeps no file, so it can never serve an old page; `src/shell/webPush.js` knows what stands in this browser,
  registers it for one person at a time and lets it go before a sign-out; `src/pages/BrowserNotifications.jsx` is the bar over the chats, the line in
  the settings, and what closes a notification that was read. Firefox and Safari have not been tried yet.
- Finding things in a chat (docs/design/2026-12-31-find-in-chat.md): 搜索本会话 is opened, kept and closed by `src/pages/ChatView.jsx`, and asked by
  `src/pages/useMessageSearch.js`, for which its words and what is pressed are one key: a new key is a new search, typed words wait 300 ms and a press
  does not. `src/pages/FindInChat.jsx` has the presses (成员, 日期, 图片, 文件, 链接), the choice of a member and what was found in the place of the
  messages; `src/pages/ChatCalendar.jsx` is 日期, on the clock the service cuts the days by (`X-Time-Zone`); `src/styles/find.css` is their look. A
  message found is drawn from the chat's own view of it (`found` of a conversation, `src/data/viewmodel.js`), without what was recalled or taken out
  since, so it goes from the list, and a viewer open on it closes, the moment it goes from the chat. The next ones are asked for when the end of the
  list is in sight (`src/pages/SearchHits.jsx` `SearchFooter`) or the viewer comes near the oldest picture found, after an error only by 重试. What is
  opened over the search (群资料, a picture of the chat) goes with Back first, and the search is there after it. The search over all chats has none of
  the presses.
- A file opened inside the app (docs/design/2026-12-22-file-viewer.md): `src/ui/FileViewer.jsx`, a layer over the whole screen. A workbook,
  a Word file, slides and a text are what the service's reader says of them (`GET /api/attachment-text/:id`, drawn from
  `src/data/fileText.js`); a Word file comes as Markdown (`?view=markdown`) and is drawn as an Agent's text is; one whose Markdown cannot be drawn
  here is asked for again without it, and is its lines, or, made by an Agent, that Markdown as a text to read; a PDF is drawn by pdf.js (`src/ui/pdfDocument.js`, a chunk of its own), one canvas a page, only near the
  screen. Its worker, character maps, fonts and JavaScript decoders come from our own origin (`vite.config.mjs` `pdfFiles`:
  `/assets/pdfjs-<version>/`); it runs without WebAssembly, which the page's policy forbids. It is pdf.js's `legacy`
  build, which brings the newest library functions it calls with it; a browser on which it still cannot load or draw is told that the
  file cannot be opened now and can be downloaded.
- Agents' messages (only theirs) as safe Markdown, never parsed on the page's main thread:
  `src/ui/markdownWorker.js` runs the whole pipeline (`src/ui/markdownPipeline.js` `renderToTree`: the raw-text checks of
  `src/ui/markdownLimits.js`, micromark/remark, KaTeX, highlighting, the allow-list of `src/ui/markdownRules.js`, caps of
  600 table cells and 3 000 elements per text) in a module worker; `src/ui/markdownClient.js` sends one text at a time
  and ends the worker when an answer has not come after 250 ms in which the page itself was running (the text is then plain
  with a note, and remembered for the tab by a digest: `src/ui/slowTexts.jsx`); `src/ui/markdownTree.js` checks every tree that comes back; `src/ui/Markdown.jsx` (its
  own chunk, with KaTeX's styles) turns it into React elements. `src/ui/AgentText.jsx` shows the plain text until the
  tree has come; of a reply being written, what comes after the newest tree goes on in that tree's last block (`src/ui/growingEnd.js`), and
  nothing of the tree is drawn again for it; `src/ui/markdownView.jsx` renders only texts near the visible part of a conversation, within 30 000
  elements per conversation, and turns texts rich at most 3 000 elements per animation frame (also when the tree was
  already kept: a conversation opened again). Two things are read otherwise than Markdown has them (`markdownPipeline.js`, so in the viewer of Word
  and Markdown files as well): `**…**` beside Chinese, Japanese or Korean, which put no space around it, is bold also when a mark stands inside it
  (`**注意：**请带伞`); and nothing written is left out or renumbered — an address or a footnote nothing refers to, a table row's cells beyond its
  header, a list that begins at 1 again. No raw HTML, http(s) links only (and an
  e-mail address that is itself the text), images as links, nothing fetched; maths is `$$…$$` only. A link's content is one plain text, always followed by one space and its real host in ASCII brackets
  (`文档 (docs.example)`); bidirectional controls are removed from everything shown. Which addresses written in a text are links is
  the one rule of `../shared/addresses.mjs`, which the service reads as well: with `https://` or without (`example.org/books`,
  `www.example.org`: a real ending, never a file's name, a version, a name in code or an e-mail address). Nobody puts a space between
  Chinese or Japanese and an address, so a full-width mark ends it, and a letter that is not ASCII belongs to it only where a word begins in
  its path or query (`…/wiki/北京`, `?q=北京&x=1`; not `https://example.com看看`); a host written with such letters is no link. In a person's
  message, which is no Markdown, the same rule makes its addresses links (`src/ui/MentionText.jsx`). An e-mail address written out is a link of the
  page alone (`writtenLinks`, `mailOf` there): it begins a letter to exactly the address that is read, with no subject or words, and no other
  text can stand for it; in a reply whose links are held it is text. A reply being written keeps and
  shows its first 20 000 characters
  (`STREAM_CHARS`, `app/shared/stream.mjs`); a page that comes back or is loaded while it is written has them again from the
  service, and keeps its own in sight until then. The chat list's preview of an Agent's message has its Markdown markers taken
  out by `src/ui/markdownPreview.js` (no library).

- Brand marks (`src/assets/model-brands/*.svg`, lobe-icons, MIT: their source and licence are beside them): the app's one
  set, bundled with the page (no mark is fetched from another site), shown before a model's name everywhere — the Agent
  list and page, the line under a reply, the provider pages — by
  `src/ui/ModelBrand.jsx` (`src/ui/LabLogo.jsx` is it under its old name), the brand read from the model's name by
  `src/ui/modelBrands.js` `brandOf`; a colour file as an `<img>`, a single-colour one as a mask in the text's colour, never
  inlined; no brand: a generic chip. The model picker (`src/pages/ModelSelect.jsx`: the owner's selector) is given a colour
  file as its picture (`iconUrl`, the same bundled file) and a single-colour one as its silhouette (`mark`: its path data read
  from the same files by `src/ui/brandPaths.js`, never their markup), which it fills in the text's colour (`ModelBrand.jsx`
  `brandIcon`); the site's source shows the app's own mark; a provider's, the brand whose official API address it calls
  (`modelBrands.js` `BRAND_HOSTS`), else its name's.
  `node scripts/check-logos.mjs` re-checks every file.
