# Dead-code audit

**Repository revision** `c908ee844ec91982bf1b8eabd7fd6d5fb5a864d1`

The audit began at `39fc9a72`. HEAD advanced during inspection. The intervening commit changed only `app/service/src/admin/commands.ts` and `app/service/src/admin/mail.ts`. I verified that all five requested directories remained unchanged.

| Area | Tracked files inspected or inventoried | Test/spec files |
|---|---:|---:|
| `app/web` | 542 | 232 |
| `app/admin` | 54 | 14 |
| `app/shared` | 7 | 0 |
| `app/connector` | 57 | 16 |
| `app/dsh-plugin` | 36 | 7 |
| **Total** | **696** | **269** |

The five excluded vendor files are outside these counts.

I used tracked-file enumeration, repository-wide reference searches, JavaScript/JSX syntax-tree analysis, TypeScript import and export analysis, PostCSS selector analysis, an in-memory unused-variable and unreachable-code lint pass, and the installed TypeScript compiler.

No files were edited, no packages were installed, no database tests were run, and no excluded files or directories were read.

## Reading the findings

Paths below are relative to `app/`. `service/` references provide supporting evidence only.

- **CERTAIN** — the tracked source establishes the stated absence of use or unreachable condition.
- **LIKELY** — strong static evidence, with some possibility of runtime or external use.
- **UNSURE** — a candidate that requires evidence outside this checkout.

For exports, I distinguish **dead implementation**, **used only by tests**, and **unused export**. An unused export can still have a live implementation inside its own module.

---

## 1. Files nothing imports or runs

### 1.1 Whole-file candidates and standalone scripts

| Path | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `web/e2e/accept/person-runner.mjs` | Standalone acceptance scenario runner, approximately 993 lines | No importer, package script, CI invocation or separate tracked documentation referring to the filename. Playwright discovers only `.spec.mjs`. Its header references a scenario brief and expects an external scenarios JSON file. Neither was found in the permitted tracked inventory. | UNSURE | Manual acceptance workflow, external scenario files and screenshots. No normal test discovery. |
| `web/e2e/chat-compact.mjs` | Standalone browser demonstration runner | No importer, package script or CI invocation. Explicit standalone command in its own header. It starts its own Vite server. | UNSURE | The two companion files below and any manually collected compact-chat screenshots. |
| `web/e2e/chat-compact.html` | Dedicated demonstration page | Only referenced by `chat-compact.mjs:15,29`. Absent from the application entry graph. | UNSURE | `chat-compact.mjs` and `chat-compact.jsx`. |
| `web/e2e/chat-compact.jsx` | Dedicated demonstration React entry point | Only loaded by `chat-compact.html:11`. No application or discovered-test importer. | UNSURE | Entire compact-chat demonstration. |
| `admin/scripts/notices.mjs` | Manually executed third-party notice generator | No package script, CI invocation or external tracked reference to this particular generator. Its own header documents execution and `THIRD-PARTY-NOTICES.md` is present. | UNSURE | Regeneration of `admin/THIRD-PARTY-NOTICES.md`. Retain unless the release process has another generator. |
| `connector/testing/codex-live.ts` | Manual real-product verification controller | No discovered-test importer or package command. Its header explicitly documents manual execution. | UNSURE | Manual Codex acceptance, including key-mode experiments. |
| `connector/testing/codex-tee.mjs` | Process-recording helper for the manual controller | Only launched by `testing/codex-live.ts:120`. | UNSURE | Same manual verification workflow. |

**No production source file in the requested areas was conclusively orphaned.** Several files with no ordinary static importer have actual execution roots.

### 1.2 Apparent orphans with verified consumers

| Path | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `web/src/ui/markdownWorker.js` | Worker entry point | `ui/markdownClient.js:41` constructs a worker using `new URL(...)`. | CERTAIN | Live Markdown rendering. |
| `web/src/AppShell.jsx`, `auth/ConnectPage.jsx`, `legal/LegalPage.jsx`, `ui/Markdown.jsx` | Lazy-loaded modules | Dynamic imports in `App.jsx:9`, `AuthRoot.jsx:13,15`, `AgentText.jsx:36`. | CERTAIN | Live application chunks. |
| `web/src/legal/texts/*.md` | Nine legal documents | `legal/LegalPage.jsx:14` loads `./texts/*.md` through `import.meta.glob`. | CERTAIN | Terms, privacy and contact pages. |
| `web/src/assets/model-brands/*.svg` | 35 model-brand assets | Every SVG filename has a tracked reference. `ModelBrand.jsx` imports them and `brandPaths.js:10` additionally glob-loads their source. | CERTAIN | Model marks, picker, logo checks. |
| `web/public/theme.js` | Pre-render theme selection | Loaded directly by `web/index.html:12`. | CERTAIN | Initial page theme. |
| `web/public/assets/agent-family-mark-v2.png` | Public brand image | `index.html:13`, `ModelSelect.jsx:34`, `primitives.jsx:42`. | CERTAIN | Favicon, selector and app branding. |
| `web/tests/album-pairs.generated.json` | Generated fixture | Imported by `album-pairs.test.js:4`. | CERTAIN | Album compatibility tests. |
| `web/tests/__snapshots__/album-render.test.jsx.snap` | Recorded view snapshots | Two stored snapshot entries match the two calls in `album-render.test.jsx:56,71`. | CERTAIN | Album compatibility assertions. |
| `web/e2e/fixtures/media/*` | Four media fixtures | `chat-media.spec.mjs:14,32–34,90` explicitly loads all four. | CERTAIN | Media browser tests. |
| `web/scripts/check-logos.mjs` | Logo checker | Documented in the web README and imported by `lab-logo.test.jsx` and `model-brands.test.jsx`. | CERTAIN | Logo checks and tests. |
| `connector/testing/e11.ts` | Integration-test connector | Imported outside the area by `service/tests/external-e11.test.ts:8`. | CERTAIN | Service integration tests. |
| `connector/tests/contracts.check.ts` | Compile-time contract assertions | Included explicitly by `connector/tsconfig.contracts.json`. | CERTAIN | Cross-package protocol type checking. |
| `connector/tests/fixtures/*` | Three executable test fixtures | Referenced by fixture launchers and connector tests. | CERTAIN | Product-launch and self-entry tests. |
| `dsh-plugin/src/host.ts`, `worker.ts`, `client/index.ts` | Three plugin entry points | Explicit build inputs in `dsh-plugin/build.mjs:32–35`. | CERTAIN | All plugin bundles. |
| `dsh-plugin/locale/*.json`, `icon.svg`, `cordis.patch.yml` | Host-discovered resources | Explicitly declared in `package.json` exports, files or DSH bundle manifest. | CERTAIN | Installed plugin resources. |
| `shared/address-cases.json` | Test-only shared fixture | `web/tests/mentions.test.jsx:664` and `service/tests/mentions-stored.test.ts:522`. | CERTAIN | Cross-package mention-address contract tests. |
| `shared/admin-copy.*`, `display-fences.*`, `official-endpoints.json`, `vendor-terms.json` | Shared source, declarations and data | Admin, web and service consumers found, including `service/src/recipient-terms.ts:20,34` and `service/src/messages/read.ts:1`. | CERTAIN | Live shared contracts and data. |

### 1.3 Excluded vendor directory

Only import sites outside the vendor directory were examined.

| Vendor file | Importer | Verdict |
|---|---|---|
| `web/src/vendor/hoshizora-design/ai-image-loader.mjs` | `ui/AiImageLoader.jsx:27` | Imported |
| `web/src/vendor/hoshizora-design/ai-model-selector.mjs` | `ui/AiModelSelector.jsx:14` | Imported |
| `web/src/vendor/hoshizora-design/ai-typing-indicator.mjs` | `ui/AiTypingIndicator.jsx:15` | Imported |
| `web/src/vendor/hoshizora-design/README.md` | None | Documentation |
| `web/src/vendor/hoshizora-design/licenses/Baby-UI-Apache-2.0.txt` | None | License |

No unimported executable vendor file was found.

---

## 2. Exports, functions, types and constants without production consumers

### 2.1 Dead implementations and unused re-exports

These are the strongest implementation-level findings.

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `dsh-plugin/src/state.ts:85–92` | `readWhole()` | Zero tracked callers, including tests. `desk-queue.ts:116`, `desk-runner.ts:145` and `desk-store.ts:53` use `readKept()` instead. `StateFile` has its own reader. | CERTAIN | Function and preceding comment only. Keep filesystem imports used elsewhere. |
| `dsh-plugin/src/protocol.ts:70–75` | `ToWorker` union | No import or type reference outside its declaration. Worker and supervisor message boundaries do not consume this type. | CERTAIN | Type declaration and its comment. No runtime or migration impact. |
| `web/src/state/question.js:75–76` | `answerable()` | Zero callers. The composer uses `composerQuestion()` and `questionStatusIn()` directly at lines 60–72. Other repository hits for “answerable” are prose. | CERTAIN | Two lines. Preserve the underlying question-status functions. |
| `web/src/shell/bridge.js:378–379` | `peekOpen()` | Zero callers in source or tests. Pending opens are consumed through `takeOpen()` immediately below. | CERTAIN | Two lines. Preserve `pendingOpen` and its consumers. |
| `web/src/data/errandCopy.js:108` | `notesCountText()` | No named consumer. `ErrandCard.jsx:605` uses `notesChipText()` directly. Exercised indirectly by the copy-enumeration test. | CERTAIN | Helper and generic copy-test enumeration. |
| `web/src/data/errandCopy.js:136–137` | `extensionLead()` | No named consumer anywhere. Only reached by `Object.values(copy)` in `errand-copy.test.js:17–26`. | CERTAIN | Helper, comment and generic copy checks. |
| `web/src/data/errandCopy.js:183–184` | `underReplyNotes()` | No named consumer. The live under-reply note UI has separate copy in `pages/UsedNotes.jsx`. Generic enumeration test only. | CERTAIN | Helper, comment and copy checks. |
| `web/src/data/errandCopy.js:107` | `vaultCountText()` | Used only by tests. Explicit assertion at `errand-copy.test.js:143`. The rendered chip uses `vaultChipText()` in `ErrandCard.jsx:604`. | CERTAIN | Helper and dedicated assertion. |
| `admin/src/kit/copy.js:174` | `audienceLabel()` | Its only external reference is the import in `screens/Models.jsx:4`, which only re-exports it at line 401. No consumer of that re-export or direct test use. | CERTAIN | Definition, import and re-export. Preserve `AUDIENCES`. |
| `admin/src/screens/Models.jsx:401` | `audienceLabel` re-export | No module imports this name from `Models.jsx`. | CERTAIN | Same three-location chain as above. |
| `web/src/pages/AgentChatBits.jsx:44` | `loadMarkdown` re-export | No consumer through this module. Tests import it directly from `ui/AgentText.jsx`. | CERTAIN | Remove only this re-export member. |
| `web/src/data/actions.js:1945` | `retryFile: retrySend` | Zero `retryFile` consumers in source or tests. `Messages.jsx:578` uses `retrySend` directly. | CERTAIN | Alias only. |
| `web/src/data/actions.js:353–370,1942` | Direct `sendFile()` action | No production caller. `useSendFiles.js:37` stages files, and `Composer.jsx:410` calls `sendStaged`. Only `uploads.test.js` uses this action. The similarly named E2E helper is independent. | CERTAIN | Function, action property and `uploads.test.js:31–275`. Shared retry and upload infrastructure remains live. |
| `web/src/data/viewmodel.js:1939` | Projected `lastActivity` property | Only occurrence in the inspected source and tests. The preceding `at` property already carries formatted activity time. | LIKELY | Conversation view shape. Retain the `activity` calculation. |
| `web/src/data/viewmodel.js:1940` | Permanently empty `cutoffs: {}` | No production reader. `viewmodel.test.js:63` asserts it and `render.test.jsx:25,36` supplies it in fixtures. | CERTAIN | Projection, view-model assertion and fixture literals. |
| `web/src/state/social.js:146` | `friendChatOf().theirOwnerId` | No reader of the returned property anywhere in the inspected areas. | LIKELY | One projected field. |
| `web/src/state/social.js:148` | `friendChatOf().pausedTheirs` | No reader. Live controls consume `pausedMine` and the friendship state. | LIKELY | One projected field. Retain the paused list. |
| `connector/src/products/claude.ts:255` | Local `kill` binding in `execute()` | Compiler diagnostic TS6133. `execute()` never reads it. Separate bindings at lines 236 and 344 have live callers. | CERTAIN | One local declaration. Preserve actual termination logic. |

### 2.2 Unused icon exports

All entries below are re-exported from `lucide-react` through `web/src/icons.js`. Named-import analysis found zero consumers for these particular exports, including tests. No namespace consumer of the icon module was found.

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `web/src/icons.js:3–4` | `ArrowLeft`, `ArrowLeftRight` | Zero named consumers. | CERTAIN | Two export-list entries. |
| `web/src/icons.js:7` | `Ban` | Zero consumers. | CERTAIN | Export-list entry. |
| `web/src/icons.js:14,18,20` | `Circle`, `CircleX`, `Clock` | Zero consumers through the icon module. | CERTAIN | Three export-list entries. |
| `web/src/icons.js:32–33` | `FlaskConical`, `Folder` | Zero consumers. | CERTAIN | Two export-list entries. |
| `web/src/icons.js:39–40,43` | `Laptop`, `Layers`, `LogOut` | Zero consumers. | CERTAIN | Three export-list entries. |
| `web/src/icons.js:47,58,62,71` | `Monitor`, `Share2`, `Target`, `Zap` | Zero consumers. | CERTAIN | Four export-list entries. |

**Total: 15 unused icon exports.** The `lucide-react` dependency remains heavily used.

### 2.3 Implementations used only by tests

These implementations have no production consumer. Some are intentional testing interfaces.

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `web/src/api/routes.js:29` | `verifyEmail` | Only `api.test.js:27` calls it. Production verification follows the service-generated link. | CERTAIN | Wrapper and API route assertion. Preserve the service endpoint. |
| `web/src/api/routes.js:78` | `getFriendRequest` | Only `api.test.js:40`. Production uses social synchronization and request mutations. | CERTAIN | Wrapper and assertion. |
| `web/src/api/routes.js:100` | `listMembers` | Only `api.test.js:50`. No route namespace or injected API caller uses it. | CERTAIN | Wrapper and assertion. |
| `web/src/api/serverClock.js:30` | `resetServerClock` | Used only by `server-clock` and errand tests. | CERTAIN | Test isolation. |
| `web/src/data/drafts.js:11` | `draftKeys` | Only `auth-app.test.jsx:787` and `providers.test.jsx:1939–1960`. | CERTAIN | Tests inspecting draft cleanup. |
| `web/src/data/errandHint.js:44` | `forgetErrandHintMemory` | Only errand-card and person-errand test suites. | CERTAIN | Test isolation. |
| `web/src/data/memoryWeight.js:16` | `weightOf` | Used only by `memory-pages.test.jsx:46,51` and `memory-weight.test.js:40–42`. Live code uses `weight` and `storedWeight`. | CERTAIN | Fixture calculation and one dedicated unit test. |
| `web/src/shell/bridge.js:442–455` | `stopShell` | Explicitly documented as test-only. Shell, avatar and picture test consumers found. | CERTAIN | Shell event-listener cleanup between tests. |
| `web/src/ui/composerKeyboard.js:77–85` | `resetComposerKeyboard` | Only keyboard-related tests. | CERTAIN | Keyboard test isolation. |
| `web/src/ui/fileKind.js:4` | `FILE_KINDS` | `file-kind.test.js:57,64` enumerates and asserts it. Production classification uses the MIME and extension tables. | CERTAIN | Vocabulary assertions. |
| `web/src/ui/kbdFlags.js:165–171` | `resetKbdFlags` | Only frame and keyboard tests. | CERTAIN | Test isolation. |
| `web/src/ui/markdownClient.js:306` | `setMarkdownClient` | Only Markdown test helpers and chunk tests inject clients through it. | CERTAIN | Worker substitution in tests. |
| `web/src/ui/markdownView.jsx:34–39` | `setFrameClock` | Only Markdown tests and global test setup. | CERTAIN | Deterministic frame scheduling. |
| `web/src/ui/mermaidRender.js:129–139` | `setMermaidImport` | Only diagram unit and application tests. | CERTAIN | Fake Mermaid loading and failure tests. |
| `web/src/ui/reveal.js:316` | `setRevealFrames` | Only test setup, agent-chat and stream-reveal tests. | CERTAIN | Deterministic reveal timing. |
| `connector/src/cli/codex.ts:71` | `CODEX_OWN_TOOLS` | Only `codex-launch.test.ts:411,457` reads this assembled list. Production uses `CODEX_FUNCTIONS` and its own checks. | CERTAIN | Two test references. |

The reset and injection functions above are live testing infrastructure. Their classification alone does not establish that deleting them is safe.

### 2.4 Unused export declarations — web

The following is the extended export inventory. The implementation is used inside its module unless otherwise identified above.

Evidence notation:

- **L** — local implementation use, zero outside runtime consumers.
- **T** — outside consumers are tests only.
- **R** — unused or test-only re-export.

For these rows, removal means removing the public export declaration. Deleting the function or constant itself would affect live behavior where marked L.

| Path | What, with declaration lines | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `web/src/App.jsx` | `loadShell:9` | L | CERTAIN | Export only |
| `web/src/AppShell.jsx` | `OPENING_WAIT_MS:132` | L | CERTAIN | Export only |
| `web/src/api/http.js` | `ApiError:4` | T | CERTAIN | API, auth and fixture tests |
| `web/src/api/http.js` | `ACCOUNT_HEADER:74`, `TIME_ZONE_HEADER:98`, `browserZone:101` | L | CERTAIN | Exports only |
| `web/src/api/routes.js` | `attachmentUploadUrl:455`, `myAvatarUploadUrl:474` | T | CERTAIN | URL assertions. Retain internal upload callers. |
| `web/src/api/socket.js` | `PING_MS:4`, `CLOSE_STALE:6`, `CONNECT_MS:8` | T | CERTAIN | Socket tests, README mentions `CONNECT_MS` |
| `web/src/api/socket.js` | `SocketClosedError:18` | L | CERTAIN | Export only |
| `web/src/auth/ConnectPage.jsx` | `CONNECT_PAGE_COPY:15` | T | CERTAIN | External-cloud tests |
| `web/src/auth/errors.js` | `FALLBACK_MESSAGE:26`, `signInLockedText:39`, `VERIFY_FALLBACK:70` | T | CERTAIN | Auth tests |
| `web/src/auth/errors.js` | `VERIFY_NO_MAIL:73` | L | CERTAIN | Export only |
| `web/src/auth/router.js` | `VERIFY_ERRORS:6`, `RETURN_KEY:99` | L, T respectively | CERTAIN | Auth app tests for the latter |
| `web/src/auth/screens.jsx` | `AI_DISCLOSURE:143`, `NO_MAIL:164` | L | CERTAIN | Exports only |
| `web/src/data/actions.js` | `SEARCH_PAGE:96`, `JUMP_WINDOW:98`, `JUMP_AFTER:100`, `MAX_UPLOADS:103`, `WHISPER_PAGE:115`, `WHISPER_PAGES:116`, `DECLINE_UNDO_MS:120` | L | CERTAIN | Exports only |
| `web/src/data/actions.js` | `MAX_FILE_BYTES:94`, `STAGE_MAX:105`, `BUSY_RETRY_MS:107`, `BUSY_RETRIES:108`, `WHISPER_RETRY_MS:118` | T | CERTAIN | Staging, upload and whisper tests |
| `web/src/data/errandCopy.js` | `LINE_OTHER:88`, `HEADER_MINE_M2:172`, `PERSON_WHOSE:190`, `timeLeft:201`, `PERSON_DONE:216`, `personEndedOther:218` | L and generic T through `Object.values(copy)` | CERTAIN | Errand copy tests |
| `web/src/data/errorTexts.js` | `MODEL_REFUSED_OWN:233`, `noQuotaText:361` | T | CERTAIN | Error-text tests |
| `web/src/data/friendCopy.js` | `ownerAgentText:26`, `lastTalkedText:36`, `spentTodayText:46` | L and generic T at `agent-friends.test.jsx:603` | CERTAIN | Copy enumeration |
| `web/src/data/memoryPhrases.js` | `RECORD:5`, `TIDY:10`, `HEARSAY:11`, `DREAM:12`, `pickIndex:19` | T | CERTAIN | Memory-phrase tests |
| `web/src/data/mentions.js` | `ADDRESS_PATTERN:22`, `inAddress:54`, `editOf:131`, `retag:162` | T | CERTAIN | Mention contract tests and README reference |
| `web/src/data/model.js` | `SYNC_WINDOW:71`, `staleErrandCopy:294`, `questionMemory:496`, `lookRevisionOf:642`, `newNotesOf:1780`, `memoryModelOf:1783`, `memoryLanguageOf:1791` | L | CERTAIN | Exports only |
| `web/src/data/model.js` | `STREAM_CHARS:2208` | T | CERTAIN | Agent-model tests and README |
| `web/src/data/othersCopy.js` | `OTHERS_STATES:20` | Only external import at `Agents.jsx:8` is unread. Internal use at line 36. | CERTAIN | Export and unused import |
| `web/src/data/personErrand.js` | `ERRAND_CLOSED:17`, `questionOf:44` | L, T respectively | CERTAIN | Person-errand wire tests |
| `web/src/data/prefs.js` | `REPLY_POINTS_KEY:5`, `showReplyPoints:35` | T | CERTAIN | Usage and agent-chat tests |
| `web/src/data/store.jsx` | `emptyState:16` | T and standalone chat demonstration | CERTAIN | Render harnesses and `chat-compact.jsx` |
| `web/src/data/sync.js` | `BACKOFF_MIN_MS:61`, `BACKOFF_MAX_MS:62`, `STABLE_MS:64`, `CATCHUP_MAX_POSITIONS:66`, `CLOSE_SESSION_ENDED:68`, `CLOSE_REPLACED:70`, `REPLACED_DELAY_MS:72`, `REPLACED_JITTER_MS:73` | L | CERTAIN | Exports only |
| `web/src/data/sync.js` | `RUN_FETCHES:75`, `RUN_RETRY_MS:77`, `backoffDelay:92` | T | CERTAIN | Sync tests |
| `web/src/data/uploadErrors.js` | `FILE_LIMIT_TEXT:5` | L | CERTAIN | Export only |
| `web/src/data/viewmodel.js` | `formatMessageAt:40`, `formatMessageTitle:69`, `rowMessage:92`, `PICTURE_LABEL:105`, `noticeText:321`, `displayPoints:508`, `balancePoints:523`, `pictureNoteLine:612`, `webAddress:698`, `coverageLine:850` | T | CERTAIN | Render, view-model, picture, errand and album tests |
| `web/src/data/viewmodel.js` | `REMOVED_TEXT:883`, `EXTERNAL_PRODUCTS:1358` | L | CERTAIN | Exports only |
| `web/src/data/viewmodel.js` | `runActive:1099`, `whisperText:1160`, `externalView:1453`, `ownLookView:1634` | T | CERTAIN | External, whisper and look tests |
| `web/src/legal/legalText.js` | `inlineParts:17` | L | CERTAIN | Export only |

#### Page components and helpers

| Path under `web/src/pages/` | What, with declaration lines | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `AgentCard.jsx` | `whyNotAgent:33`, `blockedAgent:43`, `AgentFace:121` | L | CERTAIN | Exports only |
| `AgentChatBits.jsx` | `StreamingAgentText:44` | R, T | CERTAIN | `markdown.test.jsx`. Actual component remains live. |
| `AgentChatBits.jsx` | `STREAM_CUT_NOTE:50`, `pictureStageLine:113`, `usePictureWait:202` | L | CERTAIN | Exports only |
| `AgentChatBits.jsx` | `activityLine:95`, `thinkingLine:122`, `useThinkingSeconds:130`, `thoughtFor:148`, `greetingFailedNext:552` | T | CERTAIN | Agent-chat, gist, errand and agent-page tests |
| `AgentContactRows.jsx` | `askText:28` | L | CERTAIN | Export only |
| `AgentForm.jsx` | `REPLY_MODES:25`, `MEMORY_HELPER:38`, `MEMORY_SWITCHES:39`, `MEMORY_DEFAULTS:48`, `MEMORY_KEYS:49`, `OTHERS_LEVEL_LABEL:166`, `PROACTIVE_LEVEL_LABEL:167`, `missingText:189`, `laterLine:195`, `createdNote:202`, `CARD_TITLES:221`, `CARD_SUMMARIES:251` | L | CERTAIN | Exports only |
| `AgentForm.jsx` | `BAR_FOCUS_GAP:218` | T | CERTAIN | Agent-page tests |
| `AgentFriends.jsx` | `friendErrorText:185` | L | CERTAIN | Export only |
| `AgentOthers.jsx` | `shareLinkFor:21` | L | CERTAIN | Export only |
| `AgentOthers.jsx` | `policyQuestion:24`, `POLICY_OPTIONS:25` | T | CERTAIN | Others-tab and social tests |
| `Agents.jsx` | `CONNECTION_ROUTES:118`, `ConnectionCard:177`, `WAITING_ROUTES:378`, `WaitingList:427` | L | CERTAIN | Exports only |
| `Agents.jsx` | `ModelGoneTag:56`, `CONNECTION_COPY:123` | T | CERTAIN | Agent-page and external-page tests |
| `AppearanceSetting.jsx` | `APPEARANCE_QUESTION:5`, `APPEARANCE_OPTIONS:6` | L | CERTAIN | Exports only |
| `AvatarEditor.jsx` | `PICK_AGAIN:12`, `PICK_GRACE_MS:12` | R, T | CERTAIN | Avatar-editor-shell tests. Definitions remain live in `usePhotoPicker.js`. |
| `ChatView.jsx` | `READ_DELAY_MS:64`, `groupPictureStepsAside:180` | T | CERTAIN | Search and group layout tests |
| `Composer.jsx` | `TEXT_LIMIT:35`, `MENTIONS_FULL_TEXT:39` | L | CERTAIN | Exports only |
| `ConnectAgent.jsx` | `NODE_DOWNLOAD:56` | L | CERTAIN | Export only |
| `ConnectAgent.jsx` | `CONNECT_COMMAND:62`, `CONNECT_RESTART_COMMAND:64`, `CONNECT_KEY_COMMAND:70`, `offeredFrom:110`, `CLOUD_STEPS:367`, `CLOUD_COPY:382`, `cloudFrom:397` | T | CERTAIN | External-connect, external-cloud and external-pages tests |
| `Contacts.jsx` | `addressBookEmpty:57` | L | CERTAIN | Export only |
| `Desk.jsx` | `resendTxn:97` | L | CERTAIN | Export only |
| `ErrandReceivedCard.jsx` | `receivedState:47` | L | CERTAIN | Export only |
| `GroupModals.jsx` | `successorOf:276` | L | CERTAIN | Export only |
| `LearnedStrip.jsx` | `learnedTitle:17`, `learnedWeek:18`, `learnedScope:20`, `HOW:21`, `undoLabel:23`, `MANNERS_TITLE:52`, `noticedTitle:53`, `saidLine:55` | L | CERTAIN | Exports only |
| `LookEditor.jsx` | `LOOK_COPY:16`, `lookWriting:174`, `lookJobLine:180` | L | CERTAIN | Exports only |
| `LookEditor.jsx` | `FIRST_LOOK_CHECKS:119` | T | CERTAIN | First-look tests |
| `LookPicture.jsx` | `lookButtonLabel:15`, `LookPicture:33`, `LookViewer:55` | L | CERTAIN | Exports only |
| `LookReport.jsx` | `LOOK_REPORTED:12`, `LookReport:18` | L | CERTAIN | Exports only |
| `MemoryRoom.jsx` | `vaultScope:22`, `StaleLine:118` | L | CERTAIN | Exports only |
| `Messages.jsx` | `PICTURE_SOURCES_LABEL:263`, `STALE_MENTION_TEXT:365`, `REVISE_WAITS_TEXT:367`, `DESK_MARK:372`, `PICTURE_REDRAWN:425`, `isPairChat:508` | L | CERTAIN | Exports only |
| `ModelPicker.jsx` | `PRIVACY_TEXT:58`, `modelName:86`, `agentLevels:102`, `SITE_GROUP_LABEL:230`, `KEPT_NOTE:261` | L | CERTAIN | Exports only |
| `ModelPicker.jsx` | `modelChoices:138` | T | CERTAIN | Model-mark and picker tests |
| `ModelSelect.jsx` | `SELECTOR_LABELS:15`, `SHEET_QUERY:29` | L | CERTAIN | Exports only |
| `OthersUse.jsx` | `sinceText:122` | T | CERTAIN | Others-use tests |
| `Providers.jsx` | `storedBaseUrl:50`, `rootAddress:92`, `derivedAddress:104`, `suggestedAddresses:123` | T | CERTAIN | Provider and official-endpoint tests |
| `RemarkRow.jsx` | `remarkable:17` | L | CERTAIN | Export only |
| `ReportModal.jsx` | `REPORT_REASONS:14`, `ATTACH_LINE:22` | L | CERTAIN | Exports only |
| `SearchHits.jsx` | `excerpt:11`, `Highlight:23` | T | CERTAIN | Search tests |
| `Settings.jsx` | `NOTIFICATION_QUESTION:71`, `NOTIFICATION_OPTIONS:72`, `DELETE_LINES:305` | L | CERTAIN | Exports only |
| `ShownNotes.jsx` | `shownNotesLine:18`, `shownNotesScope:20`, `NEVER_AGAIN:21`, `CHANGED_SINCE:22`, `SEE_IN_MEMORY:24`, `memoryDisclosure:26`, `DISCLOSURE_LINK:27` | L | CERTAIN | Exports only |
| `SocialCards.jsx` | `personaFactQuestion:12` | T | CERTAIN | Social-card tests |
| `Timers.jsx` | `ruleText:27`, `TimerLine:149` | L | CERTAIN | Exports only |
| `UsedNotes.jsx` | `usedLine:14`, `EDIT:15`, `FORGET:16`, `FORGET_SURE:17`, `FORGOTTEN:18` | L | CERTAIN | Exports only |
| `WebSources.jsx` | `SOURCES_FIRST:16` | L | CERTAIN | Export only |
| `Whisper.jsx` | `WHISPER_DONE:21`, `ONLY_YOU:23`, `foldedLine:25`, `TELL_FAILED:27`, `HIT_FOLD_AT:29`, `openedWhisper:55` | L | CERTAIN | Exports only |
| `agentProfile.js` | `INTRO_MAX:8`, `FIELD_MAX:10` | T | CERTAIN | External-connect tests |
| `messageActions.js` | `plainText:9`, `copiedText:11`, `lookSetText:66`, `lookFromMessageAgent:73`, `canReport:148` | T | CERTAIN | Bubble-menu, remark, look, choice and report tests |
| `useMessageSearch.js` | `SEARCH_DEBOUNCE_MS:4` | L | CERTAIN | Export only |

#### State, shell and UI

| Path under `web/src/` | What, with declaration lines | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `shell/bridge.js` | `HANDLED_EVENTS:14`, `TIMEOUT_MS:23`, `appPathOf:323`, `loader:373` | T | CERTAIN | Shell tests |
| `shell/bridge.js` | `ShellError:26`, `pageHrefOf:350` | L | CERTAIN | Exports only |
| `shell/push.js` | `UNBIND_MS:16`, `BADGE_MS:18`, `counters:27`, `ABANDON_MS:46` | T | CERTAIN | Shell-push tests |
| `staleBuild.js:4`, `staleChunk.js:2` | Both `RELOAD_GUARD_MS` exports | T | CERTAIN | Corresponding reload tests |
| `state/appHistory.js` | `forgetSections:251`, `goUp:290` | T | CERTAIN | App-history tests |
| `state/location.js` | `PAGE_KEYS:6`, `SETTINGS_PAGES:26` | T | CERTAIN | History and social tests |
| `state/location.js:10` | `TRANSIENT_KEYS` | L | CERTAIN | Export only |
| `state/nameOrder.js` | `collationLanguage:8`, `collationLocale:16`, `indexLetter:39`, `groupMemberOrder:67` | T | CERTAIN | Name-order tests |
| `state/nameOrder.js:23` | `nameCollator` | L | CERTAIN | Export only |
| `state/pageTitle.js:7` | `SECTION_NAMES` | L | CERTAIN | Export only |
| `state/question.js:16` | `personThread` | L | CERTAIN | Export only |
| `state/selectors.js` | `AGENT_DELETED_TEXT:95`, `albumLabel:147` | L | CERTAIN | Exports only |
| `state/social.js` | `socialOwners:101`, `errandOfConv:173`, `errandHeaderText:179` | L | CERTAIN | Exports only |
| `ui/AgentText.jsx:25` | `STREAM_EVERY_MS` | T | CERTAIN | Markdown-stream tests |
| `ui/BubbleMenu.jsx` | `HOLD_MS:10`, `SLOP:11`, `placeMenu:42`, `BubbleMenu:78` | T | CERTAIN | Bubble-menu and album tests |
| `ui/BubbleMenu.jsx:64` | `menuLimits` | L | CERTAIN | Export only |
| `ui/ChunkBoundary.jsx:7` | `isChunkLoadError` | L | CERTAIN | Export only |
| `ui/CodeBlock.jsx:9` | `useCopy` | L | CERTAIN | Export only |
| `ui/DiagramBlock.jsx:28` | `DIAGRAM_FAILED` | T | CERTAIN | Diagram tests |
| `ui/FileCard.jsx:38` | `FileName` | T | CERTAIN | File-card tests |
| `ui/ImageViewer.jsx:45` | `viewerImages` | T | CERTAIN | Picture-reply tests |
| `ui/MediaBody.jsx:25` | `playableKind` | T | CERTAIN | Media-player tests |
| `ui/ModelMarks.jsx:35` | `REPORTED` re-export | R, T | CERTAIN | Model-mark tests. Retain `data/reported.js`. |
| `ui/ModelMarks.jsx` | `ABILITIES:37`, `shownAbilities:50` | T, L respectively | CERTAIN | Model-mark tests for the former |
| `ui/abovePlacement.js` | `PICKER_GAP:8`, `aboveRoom:11` | T | CERTAIN | Placement tests |
| `ui/avatarCrop.js` | `MAX_PICK_BYTES:28`, `MAX_PICK_PIXELS:33`, `coverScale:58`, `scaleOf:59`, `orientationMatrix:192`, `DECODE_SHORT_SIDE:366`, `MAX_WORK_PIXELS:369` | T | CERTAIN | Avatar-crop tests |
| `ui/avatarImage.js:24` | `AvatarProblem` | L | CERTAIN | Export only. Preserve the mock module's interface. |
| `ui/brandPaths.js` | `silhouetteOf:18`, `BRAND_PATHS:36`, `pathOfIcon:50` | T | CERTAIN | Brand and model-selector tests |
| `ui/composerKeyboard.js` | `TAP_SLOP_PX:29`, `TAP_MAX_MS:31`, `LIFT_DEADLINE_MS:33`, `LIFT_FALLBACK_MS:41`, `CLOSING_MAX_MS:208`, `PAN_SETTLE_MS:210`, `PUT_BACKS_PER_HEIGHT:212` | T | CERTAIN | Keyboard tests |
| `ui/composerKeyboard.js` | `PRESS_CLICK_MS:35`, `PUT_BACKS_MAX:214` | L | CERTAIN | Exports only |
| `ui/diagramSource.js` | `DIAGRAM_KINDS:8`, `svgSize:121` | L | CERTAIN | Exports only. Shared diagram vocabulary remains live. |
| `ui/diagramSource.js` | `svgRoot:78`, `DIAGRAM_BOX:187` | T | CERTAIN | Diagram tests |
| `ui/imageZoom.js` | `MIN_SCALE:4`, `MAX_SCALE:5`, `clampScale:18` | T | CERTAIN | Image-zoom tests |
| `ui/kbdDebug.js:23` | `readout` | Its only outside import in `kbd-debug.test.js:5` is unused. | CERTAIN | Export and unused test import |
| `ui/kbdFlags.js` | `PLAIN_MIN_BUILD:17`, `isIphoneSafari:42` | L | CERTAIN | Exports only |
| `ui/kbdFlags.js` | `NOT_SAFARI_MARKERS:25`, `buildOf:31`, `keyboardMode:51`, `kbdDebug:155` | T | CERTAIN | Keyboard-flag tests |
| `ui/markdownClient.js` | `DEADLINE_MS:19`, `STARTUP_MS:21`, `RETRY_MS:25`, `CACHE_ENTRIES:26`, `CACHE_CHARS:29`, `createMarkdownClient:47` | T | CERTAIN | Worker, timeout and cache tests |
| `ui/markdownClient.js:27` | `CACHE_ELEMENTS` | L | CERTAIN | Export only |
| `ui/markdownLimits.js` | `MAX_LINE:11`, `MAX_PIPE_LINES:13`, `MAX_PIPES:15`, `MAX_FENCES:17`, `MAX_ANGLES:19`, `MAX_DOUBLE_DOLLARS:21`, `MAX_DEPTH:23`, `MAX_INLINE_WORK:29` | L | CERTAIN | Exports only |
| `ui/markdownPipeline.js` | `LIMITS:45`, `highlighter:290`, `treeSize:513` | T | CERTAIN | Markdown hostile-input and client tests |
| `ui/markdownPreview.js` | `PREVIEW_SOURCE_CHARS:8`, `PREVIEW_CHARS:9` | T | CERTAIN | Preview tests |
| `ui/markdownRules.js` | `LINK_TEXT_MAX:31`, `KATEX_STYLE:83`, `POSITIONS:90`, `UNSAFE_STYLE:92`, `STYLE_VALUE:94` | L | CERTAIN | Exports only |
| `ui/markdownView.jsx` | `VIEW_ELEMENTS:11`, `NEAR_MARGIN:13`, `FRAME_ELEMENTS:20`, `createView:95` | L | CERTAIN | Exports only |
| `ui/mermaidRender.js` | `MERMAID_TIMEOUT_MS:33`, `MERMAID_MAX_EDGES:35` | L | CERTAIN | Exports only |
| `ui/mermaidRender.js` | `diagramTheme:44`, `mermaidConfig:90`, `MERMAID_FAILED:111`, `fetchesWhileDrawing:180` | T | CERTAIN | Contrast and diagram tests |
| `ui/modelBrands.js` | `BRANDS:8`, `providerBrandOf:81`, `BRAND_HOSTS:93`, `brandOfAddress:146` | T | CERTAIN | Model-brand tests and README references |
| `ui/pictureTiming.js` | `SITE_PICTURE:12`, `PICTURE_WATCHED_MS:31` | T | CERTAIN | Picture-wait tests |
| `ui/plainShell.js` | `PLAIN_SETTLE_MS:16`, `plainPadding:28` | T | CERTAIN | Keyboard-flag tests |
| `ui/pointer.js` | `PHONE_QUERY:7`, `COARSE_QUERY:8` | T | CERTAIN | Touch and responsive tests |
| `ui/primitives.jsx:46` | `GroupAvatar` | T | CERTAIN | Primitive-avatar tests |
| `ui/reveal.js` | `REVEAL_RATE_MIN_MS:26`, `REVEAL_CUSHION_DECAY_MS:32`, `REVEAL_STALL_FACTOR:34`, `REVEAL_STALL_MIN_MS:35`, `REVEAL_PULL_MS:44`, `REVEAL_EXCESS_MS:47`, `REVEAL_FRAME_MS:55`, `REVEAL_MAX_FRAME_MS:56` | L | CERTAIN | Exports only |
| `ui/reveal.js` | `REVEAL_CUSHION_MIN_MS:28`, `REVEAL_CUSHION_MAX_MS:30`, `REVEAL_BACKLOG_MAX:46`, `REVEAL_MAX_LAG_MS:49`, `REVEAL_TOKEN_MAX:58`, `revealStart:71`, `endReveal:90`, `nextReveal:106`, `setRevealGraphemes:219`, `revealBoundary:291` | T | CERTAIN | Stream-reveal and agent-chat tests |
| `ui/slowTexts.jsx:10` | `SLOW_TEXTS_KEPT` | T | CERTAIN | Markdown hostile-input tests |
| `ui/theme.js` | `THEME_CHOICES:15`, `SYSTEM_DARK:17`, `writeChoice:34` | L | CERTAIN | Exports only |
| `ui/theme.js` | `THEME_KEY:13`, `THEME_COLOR:19`, `readChoice:24`, `resolveTheme:45`, `applyTheme:48`, `createTheme:72`, `themeState:127` | T, plus manual demo for `applyTheme` | CERTAIN | Theme, diagram and demonstration consumers |
| `ui/thumbSize.js:7` | `THUMB` | T | CERTAIN | Thumbnail tests |
| `ui/timeLines.js:7` | `PAUSE_MS` | T | CERTAIN | Timeline tests |
| `ui/visualViewport.js` | `boxFor:11`, `frameFor:33`, `layerStyleFor:42`, `LIFT_TOP:81`, `LIFT_BOTTOM:86` | T | CERTAIN | Viewport and auth-layer tests |

### 2.5 Unused export declarations — admin, connector and plugin

| Path | What, with declaration lines | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `admin/src/kit/copy.js:79` | `keyPurpose` | L | CERTAIN | Export only |
| `admin/src/kit/points.js:8` | `POINTS` | L | CERTAIN | Export only |
| `admin/src/kit/providers.jsx:14` | `usePrefersDark` | L | CERTAIN | Export only |
| `admin/src/screens/Reports.jsx:26` | `LOOKS_HINT` | L | CERTAIN | Export only |
| `admin/src/screens/Services.jsx:75` | `rowsOf` | T | CERTAIN | Services tests |
| `admin/src/screens/SiteNumbers.jsx` | `numberOf:47`, `typedTwice:56`, `setInput:69`, `backInput:81`, `historyLine:218` | T | CERTAIN | Site-number tests |
| `admin/src/screens/SiteNumbers.jsx:63` | `settledOf` | L | CERTAIN | Export only |
| `admin/src/screens/SiteParts.jsx` | `SITE:15`, `priceOf:48`, `keyVendorOf:51`, `AUDIENCES:498` | L | CERTAIN | Exports only |
| `connector/build.mjs:17` | `buildProgram` | T as an exported API. The build script itself calls it. | CERTAIN | Bundle tests and corresponding `.d.mts` |
| `connector/src/apikey.ts` | `KEPT_WHERE:53`, `HELPER_MS:117`, `runHelper:119` | L | CERTAIN | Exports only |
| `connector/src/apikey.ts` | `ForgetOutcome:21`, `VENDOR_ID_BEFORE_VENDORS:28`, `NO_API_KEYS:60`, `helperEnv:115`, `KeychainApiKeys:131`, `POWERSHELL:178`, `DpapiApiKeys:193`, `apiKeyStore:257` | T, including service test use of `NO_API_KEYS` | CERTAIN | API-key, product and service connector tests |
| `connector/src/cli/claude.ts` | `MAX_TURNS:33`, `budgetArg:39` | L | CERTAIN | Exports only |
| `connector/src/cli/codex.ts` | `FEATURES_OFF:42`, `OWN_NAMESPACE:73`, `toml:90`, `configArgs:110`, `PROBE_PROMPT:155`, `PrintedTool:202`, `DEFERRED_HEAD:270` | L | CERTAIN | Exports only |
| `connector/src/cli/codex.ts` | `CODEX_FUNCTIONS:70`, `EXEC_ONLY:149`, `toolsHold:318`, `namespacesHold:350` | T | CERTAIN | Codex-launch tests |
| `connector/src/main.ts` | `Served:38`, `HeldKey:44`, `KeyFrom:88`, `LEFTOVER_AFTER_MS:441`, `missingProduct:497`, `bounded:507` | L | CERTAIN | Exports only |
| `connector/src/main.ts` | `VERSION:33`, `WindowPlan:49`, `MainIo:56`, `ON_LINE:356`, `keyKeeper:453`, `beginWindow:489`, `connectForReal:522`, `takeKeysAtStart:683` | T | CERTAIN | Bundle, main, products, runroot and service connector tests |
| `connector/src/proc.ts` | `runTool:26`, `KillDeps:44` | T | CERTAIN | Process tests |
| `connector/src/proc.ts:39` | `KILL_SETTLE_MS` | L | CERTAIN | Export only |
| `connector/src/products/claude.ts` | `ClaudeOptions:58`, `payerHolds:115`, `initHolds:120` | L | CERTAIN | Exports only |
| `connector/src/products/claude.ts` | `writeShimConfig:87`, `PROBE_SYSTEM:97`, `PROBE_LINE:98` | T | CERTAIN | MCP shim, Claude initialization and fixture tests |
| `connector/src/products/codex.ts` | `CodexOptions:79`, `homeUsable:120` | L | CERTAIN | Exports only |
| `connector/src/products/index.ts` | `ANTHROPIC:15`, `CLAUDE_CODE:22`, `CODEX:51` | T | CERTAIN | Product and runroot tests |
| `connector/src/products/product.ts` | `LaunchReport:29`, `EMPTY_REMINDER:93` | T | CERTAIN | Compile-time contracts and launch tests |
| `connector/src/products/proof.ts:80` | `settingsSources` | T | CERTAIN | Claude initialization tests |
| `connector/src/protocol/client.ts` | `SUBPROTOCOL:31`, `authMessage:34` | T | CERTAIN | Client and product tests |
| `connector/src/protocol/client.ts` | `CLIENT_TIMES:37`, `Clock:65`, `realClock:70` | Outside consumers include `testing/e11.ts`, a service-test helper. | CERTAIN | E11 helper and service integration tests |
| `connector/src/protocol/client.ts` | `ConnectorKey:76`, `ClientOptions:83` | L | CERTAIN | Exports only |
| `connector/src/protocol/frames.ts` | `Place:14`, `RefEntry:16`, `RenderedTurn:18`, `isId:68` | L | CERTAIN | Exports only |
| `connector/src/protocol/frames.ts:59` | `CancelReason` | T | CERTAIN | Compile-time contract checks |
| `connector/src/protocol/key.ts:227` | `KeychainStore` | T | CERTAIN | Pairing tests |
| `connector/src/protocol/pairing.ts` | `PAIRING_CODE:10`, `CONNECTOR_PAIR_PATH:11`, `CONNECTOR_STATUS_PATH:12`, `ConnectorOs:27`, `pairingStatus:69` | L | CERTAIN | Exports only |
| `connector/src/protocol/pairing.ts` | `pairingStatusMessage:18`, `pairingCheck:21` | T | CERTAIN | Main and pairing tests |
| `connector/src/runroot.ts:30` | `insideGitTree` | L | CERTAIN | Export only |
| `connector/src/secret.ts` | `KeySource:44`, `NOTHING_REMEMBERED:47`, `HiddenInput:74` | L, L, T | CERTAIN | Secret-input tests for `HiddenInput` |
| `dsh-plugin/src/app.ts` | `CAPABILITIES:25`, `VERSION:27` | T | CERTAIN | Application tests |
| `dsh-plugin/src/app.ts` | `Notice:32`, `PairView:34`, `AppDeps:36` | L | CERTAIN | Exports only |
| `dsh-plugin/src/chat-shape.ts` | `REFUSALS:11`, `Outcome:70`, `DESK_REFUSALS:95`, `deskRefusalIn:99`, `SelfAnswer:105`, `DeskOutcome:146` | L | CERTAIN | Exports only |
| `dsh-plugin/src/chat-shape.ts:65` | `refusalIn` | T | CERTAIN | Chat tests |
| `dsh-plugin/src/chat.ts` | `CHAT_READ_PATH:37`, `CHAT_SEND_PATH:38`, `CHAT_SELF_PATH:39`, `CHAT_TURN_PATH:40`, `CHAT_DESK_PATH:41`, `chatMessage:53`, `signedBody:56`, `refusalOf:64`, `readOpOf:85`, `sendOpOf:101` | T | CERTAIN | Chat and desk protocol tests |
| `dsh-plugin/src/chat.ts` | `ChatPath:42`, `CHAT_MS:44`, `deskRefusalOf:72`, `selfOpOf:107`, `TurnOp:112`, `turnOpOf:129`, `ChatOptions:145` | L | CERTAIN | Exports only |
| `dsh-plugin/src/client/conversation.ts` | `mergeRows:55`, `nextCursor:67` | T | CERTAIN | Conversation tests |
| `dsh-plugin/src/desk-queue.ts` | `WaitingTurn:32`, `SENDING:36`, `SendingTimes:37`, `QueueOptions:50` | L | CERTAIN | Exports only |
| `dsh-plugin/src/desk-runner.ts:89` | `DeskHooks` | L | CERTAIN | Export only |
| `dsh-plugin/src/desk-wire.ts:30` | `TurnPart` | L | CERTAIN | Export only |
| `dsh-plugin/src/desk.ts` | `SECTION:31`, `sectionText:51` | T | CERTAIN | Desk tests |
| `dsh-plugin/src/desk.ts` | `StartWhy:34`, `StartAnswer:35`, `DeskCounts:38` | L | CERTAIN | Exports only |
| `dsh-plugin/src/host.ts` | `DEFAULT_SITE:26`, `PAGE_MS:28`, `HostDeps:40`, `registerPage:300`, `pageCall:335` | L | CERTAIN | Exports only |
| `dsh-plugin/src/host.ts` | `HostContext:31`, `createHost:75` | T | CERTAIN | Host tests |
| `dsh-plugin/src/llm.ts:76` | `Routes` | L | CERTAIN | Export only |
| `dsh-plugin/src/product.ts` | `MAX_ROUNDS:19`, `DshOptions:26` | T, L | CERTAIN | Product tests for the former |
| `dsh-plugin/src/protocol.ts:53` | `DESK_NAMES` | L | CERTAIN | Export only |
| `dsh-plugin/src/site.ts:10` | `ToolAnswer` | L | CERTAIN | Export only |
| `dsh-plugin/src/state.ts` | `State:9`, `dayOf:17` | L | CERTAIN | Exports only |
| `dsh-plugin/src/supervisor.ts` | `SUPERVISION:26`, `SupervisorOptions:28` | L | CERTAIN | Exports only |

I excluded framework entry exports such as `name`, `inject` and `apply` from deletion candidates. Their consumers are supplied by the plugin host.

### 2.6 Unconsumed test-helper exports

| Path | What, with declaration lines | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `web/e2e/support/accounts.mjs` | `ACCEPTANCE:14` | L | CERTAIN | Export only |
| `web/e2e/support/albums.mjs` | `asLegacyReader:119` | L | CERTAIN | Export only |
| `web/e2e/support/app.mjs` | `withTags:38` | L | CERTAIN | Export only |
| `web/e2e/support/env.mjs` | `E2E_DIR:8` | L | CERTAIN | Export only |
| `web/e2e/support/judge-stub.mjs` | `JUDGE_PATH:11`, `ERRAND_POINTED:79`, `ERRAND_ANSWERS:86`, `TIMER_MARKS:141`, `judgeAnswers:162` | L | CERTAIN | Exports only |
| `web/e2e/support/model-stub.mjs` | `DEFAULT_REPLY:16`, `DEFAULT_USAGE:18`, `GREETING_REPLY:67`, `OWN_WORDS_REPLY:83`, `userPartsOf:150`, `binaryPartsOf:156` | L | CERTAIN | Exports only |
| `web/e2e/support/shots.mjs` | `shooting:17`, `integShooting:70` | L | CERTAIN | Exports only |
| `web/scripts/check-logos.mjs` | `MAX_BYTES:10` | L | CERTAIN | Export only |
| `web/tests/albums.js` | `isFile:16`, `attachmentsOf:26`, `albumText:42` | L | CERTAIN | Exports only |
| `web/tests/harness.jsx` | `pub:14` | L | CERTAIN | Export only |
| `web/tests/harness.jsx:118` | Re-exports `ANN`, `BO`, `ME`, `ME_ID`, `at`, `principal` | No test imports these names through `harness.jsx`. Original fixture module remains used. | CERTAIN | Re-export statement only |
| `web/tests/model-select-helpers.js:28` | `tabNamed` | L | CERTAIN | Export only |
| `web/tests/theme-colours.js` | `THEME_TOKENS:10`, `mix:27` | L | CERTAIN | Exports only |
| `connector/tests/codex-helpers.ts:6` | `FAKE_CODEX` | L | CERTAIN | Export only |
| `connector/tests/helpers.ts` | `FAKE_CLAUDE:8`, `FakeRecord:33` | L | CERTAIN | Exports only |
| `dsh-plugin/tests/helpers.ts` | `SiteCall:46`, `SiteAnswer:51`, `TOOLS:78`, `defaultAnswer:84` | L | CERTAIN | Exports only |
| `dsh-plugin/tests/mini-react.ts:6` | `HostNode` | L | CERTAIN | Export only |

Mock module exports in `avatar-fake.js` and `hoshizora-fake.js` were excluded because `web/tests/setup.js:63–70` loads them as complete module replacements.

---

## 3. Unreachable branches, permanently disabled switches and fixed parameters

### 3.1 Feature-level findings

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `web/src/pages/Agents.jsx:111–112,120,132,187–188,207,229,278,303–333,361` | Grok doorbell-key management UI and request | The UI requires `hosted && !connectedByUrl(x) && product === "grok"`. Current cloud creation writes `hosted/mcp/subscription/owner_only` in `service/src/agents/external/cloud/oauth.ts:368`. `connectedByUrl()` accepts precisely this route and billing. Ordinary pairing writes `local` at `pairing.ts:521–525`. No service doorbell endpoint was found. | LIKELY | Connection-card UI, copy, request, relevant state, `external-pages.test.jsx:762,802,862–872`. Migration 158 permits historical hosted/vendor rows, so historical reachability remains uncertain. |
| `web/src/data/viewmodel.js:1480–1482` | `doorbell`, `doorbellRotatedAt` projection | Neither appears in the service's owner response at `service/src/agents/routes.ts:295–314`. The UI creates a timestamp locally after its mocked request. No reader of `doorbellRotatedAt` exists. | CERTAIN for timestamp reader absence, LIKELY for whole branch | External-agent projection, `Agents.jsx:320–321`, mocked tests. |
| `web/src/data/viewmodel.js:1479` | Daily `schedule` projection | Service still returns the field, but no web component reads `external.schedule`. `Agents.jsx:114–116` explicitly says scheduled handling is hidden. | CERTAIN | Web projection and schedule fixtures. No service migration required for removing the projection alone. |
| `web/src/pages/Agents.jsx:979` | `state.externalAvailable` branch | `data/actions.js:1865` writes the underlying model field. Neither `toView()` nor `emptyState()` projects it into `state`. The production component consequently takes `actions.externalOn()` at line 979. | CERTAIN | First arm of the conditional. Preserve the store accessor and model field. |
| `web/src/ui/ModelMarks.jsx:42–47,50` | Five disabled capability definitions — `videoIn`, `pdf`, `imageOut`, `videoOut`, `audioOut` | All five have literal `shown: false`. `shownAbilities()` filters them out. Only tests mutate `shown` at `model-marks.test.jsx:218,225,268,272`. | CERTAIN | Five definitions, associated icon imports where exclusive, reserved-vocabulary tests. The catalog fields have other consumers. |
| `connector/src/products/index.ts:38–59`, `main.ts:545`, `products/codex.ts:317–340,365,373–378`, `cli/codex.ts:116,364–367` | Codex API-key launch and owner fallback | Product registration explicitly sets `vendor: null` and `boundsKeyLaunch: false`. Main supplies `null` for a product without a vendor. The source explicitly records that this launch mode is unreachable through the supported connector. | CERTAIN for production connector | Codex launch branches, `testing/codex-live.ts:66,140`, `codex-launch.test.ts:835–902`. Preserve environment scrubbing. The manual harness deliberately retains this experiment. |
| `web/src/data/actions.js:652` | Missing `api.getSite` early return | The production API always supplies `getSite`, defined at `api/routes.js:36`. A partial test API can omit it. | CERTAIN for production | Partial API fixtures and staging tests. |
| `web/src/data/actions.js:1143–1144,2068–2076` | Fallback for absent Agent-friend API functions | All nine literal route names passed to `friendRoute()` are exported by `api/routes.js:320–332`. The comment explicitly identifies older fakes. | CERTAIN for production | Older fake API objects and social tests. |
| `web/src/pages/Agents.jsx:278,280` | Missing-handler checks for disconnect and doorbell | The only production `ConnectionCard` mount at line 946 passes no replacement actions. Its default mapping at lines 118–121 supplies both functions. | CERTAIN for current mounts | Optional injected actions and connection-card tests. |

### 3.2 Fixed React props and test-only branches

I checked component declarations against JSX call sites, including the presence of spread props. Framework-injected fields were excluded where identified.

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `admin/src/screens/SiteParts.jsx:38–41` | `SiteDrawer.open = true` | All five production mounts omit `open`. They conditionally mount the drawer. | CERTAIN | Drawer prop and expression. |
| `admin/src/screens/SiteParts.jsx:94–98` | `OfferModels.preselect = true` | Both mounts at lines 310 and 399 omit it. The `preselect === false` behavior has no caller. | CERTAIN | Initial selection expression and related tests. |
| `admin/src/App.jsx:24` | `fetchImpl` injection | Production entry supplies no replacement. `admin/tests/render.jsx:11` supplies the fake. | CERTAIN | Admin render harness. |
| `web/src/data/store.jsx:256–297` | `initialState` rendering path | `App.jsx:16` always supplies a data layer. Tests and the standalone chat demo supply `initialState`. | CERTAIN for production | Many render tests and standalone demonstration. |
| `web/src/ui/primitives.jsx:22,36` | Avatar online dot | All 48 inspected `<Avatar>` mounts omit `online`. Default is `false`. No direct online-dot caller was found in tests. | CERTAIN | JSX branch and `.avatar-dot` CSS. Other external-agent online status logic remains live. |
| `web/src/ui/primitives.jsx:232` | Variable skeleton row count | Only production mount at `Contacts.jsx:113` uses `<ListSkeleton />`, always six rows. | CERTAIN | Optional parameter only. |
| `web/src/ui/ModelMarks.jsx:74,83,104` | Decorative marks mode | All three production mounts omit `decorative`. No test enables it. | CERTAIN | `aria-hidden` condition and memo comparison. |
| `web/src/pages/ModelPicker.jsx:357,386` | `required = false` alternative | Only production mount at `AgentForm.jsx:876–881` supplies `required` as true. | CERTAIN | Optional behavior and direct component tests. |
| `web/src/ui/AgentText.jsx:297,343,365,384`, `ui/reveal.js:360` | Unpaced streaming text | The only production `StreamingAgentText` mount at `AgentChatBits.jsx:398–401` always supplies `paced`. Tests explicitly render unpaced instances. | CERTAIN for production | Markdown-stream, diagram and Markdown tests. Preserve reduced-motion and immediate-reveal handling. |
| `web/src/pages/AgentForm.jsx:340,830` | `connectRoutes` injection | Both application mounts in `Agents.jsx:980,983` omit it. | CERTAIN | Prop and forwarded argument. |
| `web/src/pages/Agents.jsx:177,946` | `ConnectionCard` alternate `actions`, `connect`, `pollMs` | The sole production mount supplies only `agent`. | CERTAIN | Optional dependency injection. |
| `web/src/pages/Agents.jsx:427,962` | `WaitingList.routes` injection | Sole application mount supplies only `agent`. | CERTAIN | Optional argument. |
| `web/src/pages/ConnectAgent.jsx:673–678` | Custom `offers`, `handedOut`, `cloud`, `pollMs` | No production caller supplies them. Tests inject them in `external-connect.test.jsx:90,193` and `external-cloud.test.jsx:44`. | CERTAIN for production | External-connect and cloud test harnesses. |
| `web/src/pages/AgentCard.jsx:267,305` | `AgentSheet.returnTo` | All five production mounts omit it. | LIKELY | Forwarded modal-focus argument. |
| `web/src/pages/PersonProfile.jsx:118,136` | `PersonProfile.returnTo` | Both direct mounts omit it. | LIKELY | Forwarded modal-focus argument. |
| `web/src/pages/ReportModal.jsx:33,83,100` | `ReportModal.returnTo` | Both application mounts omit it. | LIKELY | Forwarded modal-focus argument. |
| `web/src/pages/LookPicture.jsx:33,43,87,92–93` | Optional `className` on `LookPicture` and `AgentLook` | One and five mounts respectively, all omitting the prop. | CERTAIN | Optional class concatenation. |
| `web/src/pages/RemarkRow.jsx:49–53` | Alternate `RealNameLine.className` | All five mounts use the default `"muted"`. | CERTAIN | Optional class argument. |
| `web/src/ui/AiModelSelector.jsx:44` | Alternate wrapper class | Sole production mount in `ModelSelect.jsx:396` omits `className`. | LIKELY | Wrapper prop only. |
| `web/src/ui/BubbleMenu.jsx:78,296` | Alternate menu label | Only production mount omits `label`, always using `"消息操作"`. | CERTAIN for production | Direct menu tests. |
| `web/src/ui/Select.jsx:32,203` | Optional `labelledBy` | No direct production mount supplies it. The field wrapper injects `id` and validation attributes at `primitives.jsx:276`, but does not inject `labelledBy`. | LIKELY | Optional accessible-label path. |
| `web/src/ui/markdownView.jsx:217–218` | Alternate element budget | The single production mount in `ChatView.jsx:866` uses the default. `markdown-view.test.jsx:54,135,235` exercises smaller budgets. | CERTAIN for production | Markdown budget tests. |

### 3.3 Compatibility code that cannot safely be declared dead

| Path | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `connector/src/products/ids.ts`, `main.ts:337` | Product fallback for previously paired records | Explicitly handles persisted records lacking a product identifier. No database or user-machine inventory was permitted. | UNSURE | Existing connector installations and stored bindings. |
| `connector/src/apikey.ts:28`, `products/index.ts:85` | Pre-vendor key compatibility | Existing local stores can predate vendor-specific records. Tests exercise this path. | UNSURE | Previously stored API keys. |
| `dsh-plugin/src/chat-shape.ts:136` | Older-site turn response without topic | A separately installed plugin can communicate with a different service release. | UNSURE | Cross-version plugin operation. |
| `web/src/data/viewmodel.js:167,1268` | Legacy single-file and quote representations | Existing messages and older wire shapes are explicitly exercised by the album and legacy-quote tests. | UNSURE | Historical messages, search and attachment rendering. |
| `web/src/data/errandCopy.js:215` | Legacy settled person-errand interpretation | Persisted record existence cannot be established statically. | UNSURE | Historical card rendering. |

---

## 4. Replaced features, obsolete comments and other leftovers

### 4.1 Source leftovers

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `web/src/data/actions.js:353–370,1942` | Original immediate-file-send interface retained beside staged sends | Application file selection enters `actions.stage` and submission enters `actions.sendStaged`. Only the old upload unit suite calls `sendFile`. | CERTAIN | Old entry point and its tests. Shared upload slots and retry code still run. |
| `web/src/data/actions.js:2114` | Comment claiming errand routes return 404 and nobody calls them | `ErrandCard.jsx:485,506,555,570` calls them. `service/src/errands/routes.ts:86,98,127,140,151,159` implements them. | CERTAIN | Comment only. |
| `web/src/api/routes.js:353` | Comment describing errands as unbuilt | Same live service routes and UI calls. The feature-switch condition remains relevant. | CERTAIN | Obsolete portion of comment. |
| `web/src/data/errandCopy.js:4` | “Nothing draws these yet” | `ErrandCard.jsx:31,37,604–605` imports and displays the copy. | CERTAIN | Comment only. |
| `web/src/data/viewmodel.js:1469–1470` | Comment claiming the service contract lacks `checkFailed` | `service/src/agents/external/contracts.ts:185–187`, `agents/routes.ts:236,311` define and return it. | CERTAIN | Comment only. Keep `checkFailed`. |
| `web/src/data/store.jsx:29` | Settings-page comment lists only `profile` and `blocks` | `state/location.js:26` has six pages. `Settings.jsx:164–169,687–690` exposes them. | CERTAIN | Comment only. |
| `connector/src/protocol/frames.ts:41–42` | Comment claiming today's hub lacks run-envelope and MCP adapters | `service/src/agents/external/hub.ts:443–455` renders the envelope, creates the token and sends both fields. | CERTAIN | Comment only. Preserve malformed/incomplete-offer handling. |
| `web/src/pages/Agents.jsx:111–116` | Historical implementation commentary mixed with current connection behavior | Doorbell has no implemented service endpoint. Scheduling remains hidden. The current hosted connector follows URL-based connection creation. | LIKELY | Connection UI documentation and potentially the dormant implementation in category 3. |
| `web/src/data/viewmodel.js:1940` | Empty prototype-era `cutoffs` property | Always `{}`, no production reader, pinned by test fixtures. | CERTAIN | Projection and old fixture expectations. |
| `web/src/pages/Agents.jsx:95` | — | No finding assigned at this location. The compatibility redirect described below belongs to `admin/src/App.jsx`. | — | — |
| `admin/src/App.jsx:95` | Previous `/site-models` route retained as redirect | No normal navigation points to it. Menu and current screen use `/models`. Existing bookmarks remain possible. | UNSURE | Historical URLs and external bookmarks. |
| `web/tests/step0-base-golden.test.js:22–123` | Embedded copies of three older production implementations | The file identifies their historical source commit. Current implementations are tested beside them at lines 180–183,194–199,230–231,248–251. | CERTAIN that duplicated historical code exists | Golden regression suite. The comparison is still intentional and live. |
| `web/tests/step0-base-golden.test.js:24–56,66,69–70` | Clipboard and download implementations inside the historical copy | Test line 169 reads only action IDs and labels. Line 191 invokes only the `reply` action. The historical clipboard/save callbacks are never executed. | CERTAIN | Historical fixture callback bodies. Retain the asserted action metadata. |

### 4.2 Compiler and lint-confirmed unused bindings

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `connector/src/products/claude.ts:255` | `const kill = this.o.killTree ?? killTree` | TS6133. The variable has no subsequent read. | CERTAIN | One declaration. |
| `web/src/pages/Agents.jsx:8` | `OTHERS_STATES` import | In-memory lint reports unused binding. The component uses `othersStateOf` and `othersStateText`. | CERTAIN | Import member. |
| `web/src/pages/Messages.jsx:3` | `useContext` import | Zero reads in the module. | CERTAIN | Import member. |
| `web/src/pages/Messages.jsx:8` | `formatSize` import | Zero reads. | CERTAIN | Import member. |
| `web/src/pages/Messages.jsx:27` | `GrowContext` import | Zero reads. Current consumers include `ReplyLookups`, `WebSources` and `useGrowOnSize`. | CERTAIN | Import member. Preserve the context itself. |
| `web/src/pages/Settings.jsx:370` | Destructured `dispatch` | Lint reports the binding is never read. | CERTAIN | Destructuring member. |
| `web/e2e/mentions.spec.mjs:439` | Local `tag` | Constructs a string that is never read. | CERTAIN | One declaration. |
| `web/tests/agent-card-actions.test.jsx:8` | Imported `button` | Zero reads. | CERTAIN | Import member. |
| `web/tests/agent-chat.test.jsx:35` | Imported `pickerSearch` | Zero reads. | CERTAIN | Import member. |
| `web/tests/agents-pages.test.jsx:2474` | Local `answering` mock factory | Never invoked or passed elsewhere. | CERTAIN | One declaration. |
| `web/tests/kbd-debug.test.js:5` | Imported `readout` | The test uses `startKbdDebug` and observes the DOM instead. | CERTAIN | Import member. |
| `web/tests/layers-scroll.test.jsx:10` | Imported `act` | Zero reads. | CERTAIN | Import member. |
| `web/tests/mention-card.test.jsx:10` | Imported `AG1` | Zero reads. | CERTAIN | Import member. |
| `web/tests/providers.test.jsx:1367` | `NO_LIST` helper | This particular scoped binding is unused. Separate copies at lines 1678 and 1762 have consumers. | CERTAIN | One declaration. |
| `web/tests/settings.test.jsx:8,11` | Imported `render`, `NOW` | Both unused. | CERTAIN | Import members. |
| `web/tests/social-chat.test.jsx:73` | `nameLines` helper | No call or other read. | CERTAIN | Helper declaration. |

I excluded intentionally ignored callback parameters and destructuring fields that strip data from the remaining object. For example, removing `firstLook` from the destructuring at `actions.js:1460,1472` would change the resulting object.

### 4.3 TODOs, FIXME markers and commented-out code

| Path | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| All five requested areas | Obsolete TODO/FIXME/XXX markers | No actionable markers found. The TODO hits in `web/tests/legal.test.jsx:89,93` assert that placeholders have already been removed. | CERTAIN | Nothing |
| All five requested areas | Commented-out executable blocks | No substantial abandoned code block was established by the comment-pattern search. | LIKELY | Nothing established |

### 4.4 Web CSS with no matching component

I parsed all eight application stylesheets, covering **1,366 CSS rules and 673 distinct class names**. I compared them with JSX classes, string literals, template-generated class names and known generated markup.

The main concentration is in `web/src/styles.css`.

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `web/src/styles.css:354` | `.spacer` | No JSX class producer. `.grow` shares the rule and is live. | LIKELY | Remove only `.spacer` from selector list. |
| `web/src/styles.css:483` | `.avatar-dot` | Its only JSX producer is gated by the never-supplied `Avatar.online` prop in `primitives.jsx:36`. | LIKELY | Avatar branch and potentially `--online:59`. |
| `web/src/styles.css:556` | `.menu.up` | The app menu at `ChatList.jsx:112` has fixed class `menu`. Upward popovers use `.select-pop.up`. | LIKELY | This compound selector only. |
| `web/src/styles.css:747–750` | `.vis-banner` | No component emits this class. `contrast.test.js:26` still reads its background. | LIKELY | Contrast-test background case and responsive selector at line 1784. |
| `web/src/styles.css:763–768` | `.disc-bar`, `.disc-text`, `.disc-actions` | No component class producer. Remaining occurrences include the Markdown class-exclusion vocabulary. | LIKELY | Six CSS lines and `.disc-bar` at line 1784. |
| `web/src/styles.css:1252` | `.card-title` | No standalone `card-title` class is produced. `form-card-title` is a different class. | LIKELY | One rule. |
| `web/src/styles.css:1301–1304` | `.share-items`, child list rules, `.blocker` | No component emits either root class. | LIKELY | Four rules. |
| `web/src/styles.css:1451` | `.member-rows.compact li` | `member-rows` exists. No component adds `compact` to it. | LIKELY | One compound rule. |
| `web/src/styles.css:1453–1454` | `.device-rows .member-body`, `.device-rows svg` | No `device-rows` producer. | LIKELY | Two rules. |
| `web/src/styles.css:1480–1482` | `.exp-block`, `.exp-candidate`, `.exp-meta` | No class producer. | LIKELY | Three rules. |
| `web/src/styles.css:1483–1492` | `.approvals` and descendants, including `.notice .approvals` and `.modal .approvals` | No `approvals` container is rendered. All descendant selectors depend on that absent container. | LIKELY | Ten lines and responsive rules at 1810–1811. |
| `web/src/styles.css:1493–1494` | `.info-lines` and children | No producer. | LIKELY | Two rules. |
| `web/src/styles.css:1495–1496` | `.exp-new`, `.exp-footer` | No producer. | LIKELY | Two rules. |
| `web/src/styles.css:1498` | `.radio-cards input`, `.device-rows input` | Both parent classes lack producers. Other selectors in the same rule remain live. | LIKELY | Two selector fragments only. |
| `web/src/styles.css:1598–1600,1602` | `.human-input input`, `.human-input input:focus` | No `human-input` producer. `.field` selectors in these rules are live. | LIKELY | Selector fragments only. |
| `web/src/styles.css:1644–1650` | `.radio-cards` and descendants | No rendered class. | LIKELY | Seven lines, plus lines 1498 and 1809. |
| `web/src/styles.css:1651–1656` | `.device-rows`, `.device-static` and descendants | No rendered class. | LIKELY | Six lines, plus lines 1453–1454 and 1498. |
| `web/src/styles.css:1657–1658` | `.order-list li`, `.order-list li span` | No `order-list` producer. | LIKELY | Two rules. |
| `web/src/styles.css:1669` | `.pad` | No JSX class producer. | LIKELY | One rule. |
| `web/src/styles.css:1677` | `.tag-row` | No class producer. | LIKELY | One rule. |
| `web/src/styles.css:1678–1682` | `.screen`, `.screen-human`, `.screen-bar`, `.screen-body`, `.typed` | No corresponding rendered classes. Occurrences of `typed` in keyboard code are unrelated state variables. | LIKELY | Five rules. Preserve `--screen-bar`, which is still consumed elsewhere. |
| `web/src/styles.css:1683–1688` | `.document-address`, `.document-tools`, `.document-preview`, `.document-label` and descendants | No JSX class producers. | LIKELY | Six rules. Preserve `--doc-label`, used by `mermaidRender.js:72`. |
| `web/src/styles.css:1689–1692` | `.human-input` and descendants | No producer. | LIKELY | Four rules and selector fragments at 1598,1602. |
| `web/src/styles.css:1693–1698` | `.steps`, child selectors, `.steps li.done`, `.steps li.current` | No rendered `steps` parent. | LIKELY | Six rules. |
| `web/src/styles.css:1699` | `.task-controls` | No class producer. | LIKELY | One rule. |
| `web/src/styles.css:1784` | Responsive `.vis-banner` and `.disc-bar` fragments | Same absent producers. `.chat > .notice` and `.chat-search` are live. | LIKELY | Two selector fragments. |
| `web/src/styles.css:1809–1811` | Responsive `.radio-cards`, `.approvals`, `.approvals li` | No producers for either parent. | LIKELY | Three complete rules. |

The complete-rule candidates account for approximately **79 physical lines**, plus fragments in shared rules.

Additional CSS evidence:

| Path | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `web/src/ui/markdownRules.js:106–128` | Class-exclusion vocabulary containing obsolete application classes | Includes `approvals`, `device-rows`, `disc-bar`, `exp-*`, `screen-*`, `task-controls` and others above. They are declarations in an exclusion set, not DOM producers. | CERTAIN about reference purpose | Markdown class filtering and `markdown.test.jsx:620–623`. Evaluate separately from CSS removal. |
| `web/src/styles/album.css`, `display-cards.css`, `look.css`, `others.css`, `social.css`, `staging.css`, `timers.css` | Additional stylesheet search | All are imported by `main.jsx:5–12`. No further orphan root class was established after dynamic-class checks. | LIKELY | No additional deletion established. |

I excluded the following initially unmatched classes after finding generation paths:

- `.n2`, `.n3`, `.n4` from the group-avatar template.
- `.tag-*`, `.btn-*`, `.notice-*` from component variants.
- `.others-state-reached` from `OthersUse.jsx:198` and `othersCopy.js:26`.
- File-kind, attachment and model-mark classes generated from runtime values.
- KaTeX, highlight.js, Markdown task-list and footnote classes.
- Classes supplied by the excluded design vendor components.

### 4.5 Routes and pages with no ordinary application link

| Path:line | Route or page | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `web/src/auth/router.js:8,11,165–178` | `/reset-password` | No ordinary internal navigation link. The service constructs the reset link at `service/src/auth/auth.ts:291`. | CERTAIN | Live emailed reset links and auth tests. Retain. |
| `web/src/auth/router.js:13,55–56` | `/connect` | No regular menu link. `service/src/agents/external/cloud/oauth.ts:219,238` redirects browsers here. | CERTAIN | Live external-assistant authorization. Retain. |
| `web/src/state/location.js:80–91` | `/a/<agent-id>` | No ordinary navigation item. `AgentOthers.jsx:21,125` generates and copies the URL. It opens an overlay rather than a separate page. | CERTAIN | Shared links, sign-in return handling and find-agent tests. Retain. |
| `admin/src/App.jsx:58` | `/setup-password` | No menu item. Generated by `service/src/admin/mail.ts:17`. | CERTAIN | Administrator setup links. Retain. |
| `admin/src/App.jsx:85` | `/link-account` | No menu item. Generated by `service/src/admin/mail.ts:98`. | CERTAIN | Account-link emails. Retain. |
| `admin/src/App.jsx:95` | `/site-models` | No tracked UI link or current menu entry. Only redirect to `/models`. | UNSURE | Old bookmarks and outside links. |

No completely unreachable web page was established.

The six settings subpages have explicit navigation at `Settings.jsx:164–169`. Agent creation/editing, group information, guest chat, provider detail and contact detail have programmatic navigation paths. The public legal pages have declared paths and link components.

---

## 5. Duplicated logic and wording

The following pairs are actual repeated operations, data or wording. Some preserve separate testing or platform responsibilities. Certainty refers to the duplication itself.

### 5.1 Production logic

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `web/src/api/socket.js:10–14`, `data/store.jsx:64–68`, `data/sync.js:79–83` | Three copies of `defaultTimers` | Same timer functions and wrappers in all three files. | CERTAIN | Socket, store, sync and fake-timer tests. |
| `web/src/staleBuild.js:33–39`, `staleChunk.js:30–36`, `pages/Whisper.jsx:39`, `ui/slowTexts.jsx:25` | Safe `window.sessionStorage` acquisition | Identical try/read/catch/null function bodies. | CERTAIN | Reload, whisper and slow-text persistence tests. |
| `web/src/staleBuild.js:4,15–30`, `staleChunk.js:2,10–27` | Reload-loop interval and last-reload check | Same 30-second constant and timestamp guard. Different storage keys and failure handling. | CERTAIN | Both stale-page test suites. |
| `web/public/theme.js:20–23`, `web/src/ui/theme.js:50–53` | Theme attribute and class application | Same choice-to-attribute and resolved-class operations. | CERTAIN | Initial theme script and React theme synchronization. |
| `web/src/data/viewmodel.js:22–26,41–45,57–59` | Date validation and date construction | Same timestamp guard and date setup in three formatting functions. | CERTAIN | View-model date tests. |
| `admin/src/kit/format.js:2`, `web/src/data/errorTexts.js:310`, `data/viewmodel.js:18`, `pages/Usage.jsx:15` | Two-digit padding | Identical `String(n).padStart(2, "0")` helpers. | CERTAIN | Admin/web formatting tests. |
| `admin/src/kit/points.js:8`, `admin/src/screens/SiteNumbers.jsx:44` | Decimal points validation | Identical regular expression allowing 1–12 integer digits and 1–6 fraction digits. | CERTAIN | Point entry and site-number tests. |
| `web/src/data/model.js:367`, `data/viewmodel.js:83` | Errand-unread event vocabulary | Identical event sets named `ERRAND_UNREAD` and `ERRAND_NEWS`. | CERTAIN | Message model, preview and errand tests. |
| `web/src/data/viewmodel.js:1106`, `pages/AgentChatBits.jsx:555` | Terminal group-run status set | Same `halted`, `agent_removed` set. | CERTAIN | Group-run and retry display tests. |
| `web/src/pages/messageActions.js:51,142` | Replyable and reportable kinds | Both sets contain exactly `text`, `image`, `file`, `album`. | CERTAIN | Message-action tests. |
| `web/src/pages/Providers.jsx:210`, `pages/agentProfile.js:13` | Unicode character counting | Identical `[...text].length` helper. | CERTAIN | Provider and profile limits. |
| `web/src/ui/composerKeyboard.js:60`, `ui/kbdDebug.js:19` | Editable-element detection | Identical predicate. | CERTAIN | Keyboard behavior and diagnostic tests. |
| `web/src/data/model.js:1940–1945,1956–1961` | Proposal and memory-change status updates | Repeated conversation-existence check and held-message update sequence. | CERTAIN | Proposal and memory-change tests. |
| `web/src/data/viewmodel.js:903–917,1057–1070` | Common projected message fields | Repeated sender, date, title and message metadata construction. | CERTAIN | Message-rendering and projection tests. |
| `web/src/data/viewmodel.js:2100–2104,2119–2123` | Search-result identity and sender projection | Same key, conversation ID, sequence and sender alias mapping. | CERTAIN | Album and ordinary search tests. |
| `web/src/data/actions.js:824–826,842–844` | Failed album/file revision checks | Same token, lookup and confirmation sequence. | CERTAIN | Staging and failed-send tests. |
| `web/src/data/actions.js:949–952,989–992,1082–1085` | History request failure handling | Repeated error conversion, sign-out and stale-result handling. | CERTAIN | Older/newer history and jump tests. |
| `web/src/data/sync.js:847–857,864–874` | Connection invalidation and retry cleanup | Shared sequence inside `halt()` and `pause()`. | CERTAIN | Sync, reconnect and shell lifecycle tests. |
| `web/src/pages/AgentFriends.jsx:338–341`, `AgentOthers.jsx:119–122` | Social action wrapper | Identical async handler body. | CERTAIN | Social action tests. |
| `web/src/pages/AgentContactRows.jsx:121–126`, `AgentFriends.jsx:430–434` | Second social action wrapper | Matching execution and social-error handling. | CERTAIN | Social request and friend-chat tests. |
| `web/src/pages/Agents.jsx:584–588`, `Messages.jsx:452–456` | Opening others-use settings | Identical click handler, including navigation patch. | CERTAIN | Agent list and message notice navigation. |
| `web/src/pages/MemoryRoom.jsx:132–140`, `UsedNotes.jsx:22–30` | Confirm-before-forget controls | Matching confirmation state and button behavior. | CERTAIN | Memory deletion and used-note tests. |
| `web/src/pages/AgentForm.jsx:434–443`, `ui/popover.js:129–137` | Outside-pointer and keyboard listener lifecycle | Matching listener registration and cleanup sequence. | CERTAIN | Form and popover tests. |
| `web/src/pages/LookEditor.jsx:63–67,362–366` | Look preview rendering | Repeated rendering of picture and supplied-look controls. | CERTAIN | Creation and editing tests. |
| `web/src/pages/ErrandCard.jsx:74–77,253–256` | Searching held conversation message lists | Same construction of window/newest message lists and search sequence. | CERTAIN | Errand-card tests. |
| `web/src/pages/AgentContactRows.jsx:131–134,146–149` | Agent-contact row content | Matching avatar and identifying markup. | CERTAIN | Contact-row rendering. |
| `web/src/pages/SearchHits.jsx:95–100,119–123` | Search-result time and preview markup | Matching displayed fields. | CERTAIN | Search rendering tests. |
| `web/src/pages/AgentCard.jsx:292–298`, `PersonProfile.jsx:123–128` | Latest-close-callback tracking | Repeated ref and cleanup behavior. | CERTAIN | Modal and focus-return tests. |
| `web/src/auth/screens.jsx:62–71`, `pages/Messages.jsx:173–181`, `pages/OthersUse.jsx:35–43` | Mounted/alive tracking | Matching ref initialization and effect cleanup. | CERTAIN | Async screen and message tests. |
| `admin/src/screens/PointsDialogs.jsx:25–48,72–95` | Point form initialization, validation and submission scaffolding | Repeated blocks in grant and take-back dialogs. | CERTAIN | Both point operation tests. |
| `admin/src/screens/Models.jsx:20–31`, `Vendors.jsx:16–28` | Site-loading state and reread handling | Same hook calls and loading behavior. | CERTAIN | Model and vendor screen tests. |
| `admin/src/screens/Models.jsx:129–133`, `Vendors.jsx:82–86` | Connection drawer lookup | Same drawer-kind validation and lookup. | CERTAIN | Both screens. |
| `admin/src/screens/Services.jsx:252–260,341–349` | Key operation wording and confirmation | Same source-based verb and confirmation information. | CERTAIN | Service key forms and tests. |
| `admin/src/screens/Services.jsx:280–284,366–370` | Key receipt display | Same consequence and receipt wording. | CERTAIN | Key-entry and file-upload tests. |
| `admin/src/screens/Enrol.jsx:31–37`, `SignIn.jsx:31–37` | Asynchronous form-running wrapper | Matching submission wrapper. | CERTAIN | Admin authentication tests. |
| `connector/src/products/claude.ts:256–264`, `products/codex.ts:306–314` | Run-offer prerequisite checks | Matching envelope/MCP presence, origin and tool checks. | CERTAIN | Both product launch suites. |
| `connector/src/products/claude.ts:134–136`, `products/codex.ts:154–156` | Answer truncation helper | Identical `cut` operation and return shape. | CERTAIN | Claude and Codex answer-limit tests. |
| `connector/src/main.ts:154–159`, `dsh-plugin/src/protocol.ts:102–107` | Site URL normalization | Same URL construction, local-host exception, protocol/path checks and origin result. | CERTAIN | Connector and plugin site-validation tests. |
| `connector/src/cli/codex.ts:204`, `products/codex.ts:160`, `dsh-plugin/src/protocol.ts:85` | Record/object type predicate | Identical non-null object and non-array check. | CERTAIN | Parsing and type narrowing. |
| `connector/src/protocol/key.ts:185–192,238–245` | Save/forget logic in file and keychain stores | Same load, replacement, filtering and unchanged-result handling before storage-specific deletion. | CERTAIN | Both storage implementations and pairing tests. |
| `connector/src/products/claude.ts:566–570`, `products/codex.ts:495–499`, `relay.ts:75–79` | Chunk accumulation and newline splitting | Same buffer append and line extraction operations. | CERTAIN | Stream and relay tests. |
| `web/eslint.config.js:9–20`, `admin/eslint.config.js:9–20` | Linter configuration block | Repeated plugin, language and rule setup. | CERTAIN | Both lint commands. |
| `web/vite.config.mjs:6–17`, `admin/vite.config.mjs:6–20` | Shared build root and browser floor | Same project-root calculation and browser target list. | CERTAIN | Both builds and browser-floor documentation. |

### 5.2 Repeated wording

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `web/src/pages/AgentChatBits.jsx:27`, `Agents.jsx:918` | Full paused-Agent explanation | Identical long user-visible sentence. | CERTAIN | Agent detail and chat copy tests. |
| `web/src/pages/AgentDealings.jsx:100`, `OthersUse.jsx:247` | Explanation of restored dealings | Same full sentence about previous conversations and re-adding the other party. | CERTAIN | Relationship dialogs. |
| `web/src/pages/AgentForm.jsx:864`, `ConnectAgent.jsx:915` | Agent account-name rules | Same 2–24 character explanation. | CERTAIN | Both creation forms. |
| `web/src/pages/Contacts.jsx:250,331` | Blocked-person explanation | Identical name interpolation and restriction description. | CERTAIN | Contact UI. |
| `web/src/pages/Providers.jsx:240,245` | Invalid API address explanation | Identical example and wording. | CERTAIN | Provider validation tests. |
| `web/src/pages/Providers.jsx:957,1704` | Unsaved endpoint/key warning | Identical sentence. | CERTAIN | Provider form tests. |
| `web/src/data/errorTexts.js:83,186,449` | Avatar format rejection | Same PNG/JPEG/WebP wording. | CERTAIN | Avatar errors across three contexts. |
| `web/src/data/errorTexts.js:84,187,450` | Avatar 2 MB limit | Same text. | CERTAIN | Avatar errors. |
| `web/src/data/errorTexts.js:307,630` | Upstream HTTP status suffix | Identical formatted sentence. | CERTAIN | Provider/model errors. |
| `web/src/data/errorTexts.js:30–31,36–38,41–43` | Missing, handled and expired request errors | Repeated request-result wording. | CERTAIN | Social request tests. |
| `web/src/data/errorTexts.js:71,75,82,92` | No longer in group | Same message across group actions. | CERTAIN | Group error tests. |
| `web/src/data/errorTexts.js:117,537` | Whisper already handled | Identical sentence. | CERTAIN | Whisper tests. |
| `web/src/data/errorTexts.js:121,531` and `123,535` | Paused Agent and reply-rate-limit messages | Exact pairs. | CERTAIN | Agent action and reply tests. |
| `web/src/data/errorTexts.js:489,495` and `491,497` | Expired and missing proposal messages | Exact pairs. | CERTAIN | Proposal tests. |
| `web/src/data/errorTexts.js:584,589` and `586,592` | Duplicate provider and changed-domain errors | Same strings under separate actions. Changed-domain copy also appears at `Providers.jsx:141`. | CERTAIN | Provider tests. |
| `web/src/auth/errors.js:16,21–23`, `data/errorTexts.js:11–14` | Too frequent, invalid data, unavailable service and connection errors | Four matching user-visible messages. | CERTAIN | Auth and application error tests. |
| `web/src/auth/validation.js:96`, `data/errorTexts.js:183` | Account-name character rules | Same validation wording. | CERTAIN | Registration and profile tests. |
| `web/src/data/errorTexts.js:134`, `pages/AddFriendModal.jsx:164`, `AgentCard.jsx:34` | Own Agent cannot be added | Same sentence. | CERTAIN | Agent-contact UI. |
| `web/src/data/errorTexts.js:392`, `pages/MemoryRoom.jsx:177` | Memory room full | Same sentence. | CERTAIN | Memory-page tests. |
| `web/src/data/errorTexts.js:139`, `pages/SocialCards.jsx:17` | Expired card | Identical error text. | CERTAIN | Social-card tests. |
| `web/src/ui/markdownClient.js:38`, `ui/slowTexts.jsx:7` | Plain-text fallback explanation | Same sentence stating the reply was too complex. | CERTAIN | Markdown fallback tests. |
| `web/src/pages/ReplyLookups.jsx:149–150`, `useJumpTo.js:29` | Missing-message and failed-navigation messages | Same two sentences. | CERTAIN | Reply lookup and search-jump tests. |
| `web/src/pages/LookEditor.jsx:30`, `ui/avatarImage.js:97` | Unreadable image message | Same sentence. | CERTAIN | Image and look tests. |
| `web/src/pages/ConnectAgent.jsx:161,387` | Copy failure instructions | Same sentence. | CERTAIN | External-connect tests. |
| `web/src/data/errandCopy.js:154–155`, `84–85`, `55,150`, `64,163` | Multiple errand status descriptions | Exact matching sentences for distinct status keys. | CERTAIN | Errand-copy contract tests. Preserve the separately recognized status keys. |
| `connector/src/main.ts:138,140,141,143`, `dsh-plugin/src/client/index.ts:107,102,103,110` | Pairing mismatch, comparison, waiting and cancellation | Same four messages across CLI and plugin UI. | CERTAIN | Pairing and plugin copy tests. |
| `dsh-plugin/src/client/index.ts:117–118` | Connection stopped | Same sentence in adjacent branches. | CERTAIN | Plugin connection messages. |
| `dsh-plugin/src/client/index.ts:153,182,190` | Account action required | Identical message in three result mappings. | CERTAIN | Plugin UI tests. |
| `dsh-plugin/src/client/index.ts:765`, `web/src/pages/Desk.jsx:92` | Permission-status descriptions | Matching unavailable-settings and confirmation-required wording. | CERTAIN | Web and plugin desk UI. |
| `admin/src/kit/copy.js:266–267,276–277` | Invalid input and invalid/expired verification-code messages | Two identical adjacent pairs. | CERTAIN | Admin authentication copy tests. |
| `web/tests/providers.test.jsx:1367,1678,1762` | `NO_LIST` failure-message builder | Same formatted sentence repeated three times. The first declaration is unread. | CERTAIN | Provider tests. |

### 5.3 Substantial duplicated test logic

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `web/tests/errand-person-fix.test.jsx:44–94`, `errand-person.test.jsx:45–96` | Person-errand fixture and API setup | Approximately 50 lines of matching fixture construction and behavior. | CERTAIN | Both person-errand suites. |
| `web/tests/errand-person-r.test.jsx:35–57`, `errand-person.test.jsx:35–59` | `personErrand` fixture | Matching fixture structure and defaults. | CERTAIN | Person-errand regression tests. |
| `web/tests/errand-person-fix.test.jsx:73–83`, `errand-person-r.test.jsx:73–83`, `errand-person.test.jsx:75–85` | `baseApi` | Same fake API builder in three files. | CERTAIN | Three suites. |
| `web/tests/file-reply.test.jsx:24–38`, `picture-reply.test.jsx:32–46` | `openChat` harness | Matching setup and render sequence. | CERTAIN | File and picture reply suites. |
| `web/e2e/agents-group.spec.mjs:249–274`, `support/tools.mjs:50–74` | Capturing request bodies and browser traffic | Matching collection code. | CERTAIN | Group and tools browser tests. |
| `web/tests/app-frame.test.jsx:19–40`, `auth-layer.test.jsx:15–37` | Browser geometry setup | Matching `beforeEach` setup. | CERTAIN | Layout tests. |
| `connector/tests/claude-launch.test.ts:13–33`, `codex-launch.test.ts:33–53` | Platform-specific fake-product setup | Matching platform and helper setup. | CERTAIN | Product-launch tests. |
| `web/tests/composer-keyboard-app.test.jsx:31–47`, `kbd-flags.test.jsx:260–275`, `composer-keyboard.test.jsx:19–31` | Keyboard reset and viewport preparation | Matching setup blocks. | CERTAIN | Keyboard tests. |
| `web/e2e/agents-memory.spec.mjs:102–124`, `agents-proactive.spec.mjs:26–48` | `recordTraffic` | Matching browser traffic capture helper. | CERTAIN | Memory and proactive browser tests. |
| `web/e2e/dark-shots.spec.mjs:251–263`, `errands.spec.mjs:62–78` | Errand scenario preparation | Repeated agent-contact setup operations. | CERTAIN | Screenshots and errand tests. |
| `connector/tests/client.test.ts:47–71`, `products.test.ts:161–184` | Fake socket implementation | Matching message storage, close and delivery behavior. | CERTAIN | Connector client/product tests. |
| `web/tests/mention-card.test.jsx:15–32`, `mentions.test.jsx:19–36` | Shared browser and mention test preparation | Matching lifecycle setup. | CERTAIN | Mention tests. |
| `web/tests/attachments.test.jsx:40–53`, `image-viewer.test.jsx:27–40` | Media environment preparation | Matching browser substitutions. | CERTAIN | Attachment and viewer tests. |
| `web/tests/errand-card.test.jsx:65–70`, `errand-vault-card.test.jsx:36–41`, `social-cards.test.jsx:35–40` | `openChat` | Same three-way chat setup. | CERTAIN | Three card suites. |
| `web/src/pages/messageActions.js:16–47`, `web/tests/step0-base-golden.test.js:26–55` | Clipboard implementation copied into historical fixture | Matching clipboard implementation. The historical copy is never invoked by the test. | CERTAIN | Golden fixture only. |

---

## 6. Configuration, environment variables and obsolete documentation

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `web/README.md:58` | Claims local invites come from `invite:create` CLI | `e2e/support/accounts.mjs:35–45,63` explicitly uses `createInvite()` through a local helper because the admin CLI now requires an operator. | CERTAIN | Local E2E documentation. |
| `web/README.md:69` | Remote example invoking `node dist/cli.js invite:create` without arguments | `service/src/cli.ts:89–116` requires `--reason`, reads admin origin and invokes the authenticated admin command. The documented command cannot satisfy the current CLI. | CERTAIN | Remote setup example and operator instructions. |
| `web/README.md:64` | Claims the direct database helper refuses any database except `af_e2e` | `e2e/support/db.mjs:15` compares with `E2E_DATABASE`. `e2e/support/env.mjs:29–33` accepts configurable `_e2e` names. | CERTAIN | E2E documentation only. |
| `web/README.md:70–71` | Remote test description names only §7.1 and §7.2 | Two additional tests in `image-viewer.spec.mjs:9,69` carry `@remote`. Four remote tests are tagged across three files. | CERTAIN | Remote test documentation. |
| `web/e2e/errand-person.spec.mjs:153` | `E2E_SHOTS` interpreted as an output-directory path | Most other consumers use `E2E_SHOTS === "1"`. This spec interpolates the raw value into a path. With the README's documented setting it attempts to write under `1/`. | CERTAIN | Person-errand screenshot workflow and documentation. |
| `web/e2e/accept/person-runner.mjs:1–10` | External acceptance brief and scenarios | The referenced brief and scenario JSON are absent from the permitted tracked inventory. The script requires externally supplied inputs. | UNSURE | Manual acceptance instructions. |
| `web/src/data/viewmodel.js:1479` | `schedule` parsed but never consumed | Service still produces it at `service/src/agents/routes.ts:295,310`. No web reader found. | CERTAIN | Web view-model field. |
| `web/src/data/viewmodel.js:1482` | `doorbellRotatedAt` parsed but never consumed | Only other reference is the write at `Agents.jsx:321`. | CERTAIN | Dead connection timestamp projection. |
| `web/src/styles.css:59` | `--online` theme token | The only corresponding web CSS use is `.avatar-dot`, whose prop is permanently false in current mounts. | LIKELY | Avatar-dot styling. |
| `web/e2e/support/env.mjs:59–132` | Service environment filtering list | Compared the enumerated names with tracked service source and helper references. No listed name was entirely absent from that source. | CERTAIN for reference search | No removal established. |
| `connector/src/products/index.ts:77–83` | `CODEX_API_KEY` without an enabled Codex key vendor | Deliberately removed from the process environment by `main.ts:683–685`. Its absence from the enabled vendor list is documented. | CERTAIN that it is consumed | Preserve the cleanup behavior. |

No additional definitely unused environment parser was established in the five areas. Web `BASE_URL` and `PROD`, the DSH plugin site setting, and the observed E2E control variables have consumers.

No `.env` file was opened.

---

## 7. Tests that exercise dead behavior, skipped tests and obsolete fixtures

### 7.1 Tests of removed or unreachable behavior

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `web/tests/uploads.test.js:31–275` | Original `sendFile` suite | All production file selection now uses staged uploads. The suite calls the old action throughout this block. | CERTAIN that the entry point is test-only | Approximately 245 lines. Several checks still cover shared concurrency, cancellation and stale-retry machinery. The `formatSize` suite from line 277 is separate. |
| `web/tests/api.test.js:27` | `verifyEmail` wrapper test | No production wrapper caller. | CERTAIN | One route-table entry. |
| `web/tests/api.test.js:40` | `getFriendRequest` wrapper test | No production wrapper caller. | CERTAIN | One route-table entry. |
| `web/tests/api.test.js:50` | `listMembers` wrapper test | No production wrapper caller. | CERTAIN | One route-table entry. |
| `web/tests/errand-copy.test.js:143` | Obsolete arrow-bearing `vaultCountText` assertion | Rendered card uses `vaultChipText` at `ErrandCard.jsx:604`. | CERTAIN | One assertion and helper. |
| `web/tests/errand-copy.test.js:17–26` | Generic invocation of obsolete copy functions | Iterates every exported function, including `notesCountText`, `extensionLead`, `underReplyNotes`. These have no named UI caller. | CERTAIN | Only the obsolete functions. Keep generic coverage of active copy. |
| `web/tests/memory-weight.test.js:40–42` | Dedicated `weightOf` assertions | The production app never invokes the aggregate helper. Another test uses it to build fake data. | CERTAIN | Three assertions and `memory-pages.test.jsx` fixture calculations. |
| `web/tests/contrast.test.js:26` | Visibility-banner contrast case | Reads `.vis-banner`, which has no rendered component. | LIKELY | One background case and corresponding CSS. |
| `web/tests/viewmodel.test.js:63` | Empty `cutoffs` expectation | Asserts an empty property with no production consumer. | CERTAIN | One expectation and `render.test.jsx:25,36` fixtures. |
| `web/tests/external-pages.test.jsx:862–872` | Grok doorbell mutation test | Creates a fake `PUT …/doorbell` route. No corresponding service endpoint exists. Current hosted Grok creation produces the URL-connected form, which excludes the button. | CERTAIN for missing endpoint | Mocked test and dormant form. |
| `web/tests/external-pages.test.jsx:762–829` | Hosted/vendor fixtures | Explicitly creates hosted MCP Agents billed by `vendor`. Current service writers create local records or hosted subscription records. | LIKELY | Historical hosted/vendor behavior. Database compatibility remains uncertain. |
| `web/tests/external-pages.test.jsx:857,892–900` | Schedule-bearing fixtures | Supply schedule values while the current UI has no schedule reader. | LIKELY | Fixture fields. Preserve any tests asserting that unavailable controls remain hidden. |
| `web/tests/step0-base-golden.test.js:24–56` | Historical clipboard and download code | Only reply callbacks are executed. Copy/save implementations have no executed assertion. | CERTAIN | Approximately 33 lines and their associated unused callback bodies. |
| `web/tests/model-marks.test.jsx:194–225,268–272` | Reserved capabilities and manual activation | Tests mutate feature-table entries that production code never enables. | CERTAIN for production reachability | Reserved-feature contract tests. These are intentional future-facing checks. |
| `connector/tests/codex-launch.test.ts:835–902` | Codex key launch and fallback | Tests directly instantiate a key-enabled product that is unavailable through the registered connector. | CERTAIN for production reachability | Experimental key-mode coverage and manual verification. |
| `web/tests/markdown-stream.test.jsx:50`, `diagrams.test.jsx:375–394,622–630`, `markdown.test.jsx:404` | Unpaced streaming mode | Application always supplies `paced`. Tests omit it. | CERTAIN for production reachability | Tests also exercising live Markdown and diagram functionality. |

### 7.2 Skipped tests

No unconditional `.skip`, `.todo`, `.fixme`, `xit`, `xdescribe` or permanently skipped test block was found.

There are **57 conditional Playwright skip sites**, four platform-dependent connector tests and one build-dependent plugin suite.

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `connector/tests/pairing.test.ts:146` | Windows file-access test | `skip: process.platform !== "win32"` | CERTAIN | Live Windows coverage. |
| `connector/tests/runroot.test.ts:49,97,105` | Windows run-root tests | Same platform condition. | CERTAIN | Live Windows coverage. |
| `dsh-plugin/tests/bundle.test.ts:19` | Entire shipped-bundle suite | Skips if built artifacts are absent. `package.json` test command does not itself build first. | CERTAIN | Bundle acceptance coverage. |
| `web/e2e/album-render.spec.mjs:17`, `ios-shell.spec.mjs:10` | Local-only tests | Explicit `REMOTE` conditional. | CERTAIN | Local database-backed browser coverage. |
| `web/e2e/avatar-shots.spec.mjs:21` | Screenshot-only test | Requires `E2E_SHOTS=1`. | CERTAIN | Manual screenshot collection. |
| `web/e2e/dark-shots.spec.mjs:29` | Dark screenshot suite | Requires `DARK_SHOTS` output directory. | CERTAIN | Manual dark-mode acceptance. |
| `web/e2e/model-selector-shots.spec.mjs:18` | Model-selector screenshot suite | Requires `MODEL_SELECTOR_SHOTS` output directory. | CERTAIN | Manual selector acceptance. |
| `web/e2e/legal.spec.mjs:109` | Local legal-acceptance scenario | `REMOTE` or unavailable local service control. | CERTAIN | Local browser coverage. |

The other 51 conditional sites test `!canControlService`. The flag is defined at `web/e2e/support/control.mjs:5` and can be enabled by local setup at `support/system.mjs:419–421`.

| Path under `web/e2e/` | Skip lines | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `agents-choices.spec.mjs` | 16,38 | Local control requirement | CERTAIN | Choice scenarios |
| `agents-group.spec.mjs` | 36 | Same | CERTAIN | Group scenarios |
| `agents-memory.spec.mjs` | 28 | Same | CERTAIN | Memory scenarios |
| `agents-proactive.spec.mjs` | 14 | Same | CERTAIN | Proactive scenarios |
| `agents-table.spec.mjs` | 21 | Same | CERTAIN | Table scenarios |
| `agents-timers.spec.mjs` | 17 | Same | CERTAIN | Timer scenarios |
| `agents-tools.spec.mjs` | 16 | Same | CERTAIN | Tool scenarios |
| `agents.spec.mjs` | 30 | Same | CERTAIN | Agent scenarios |
| `albums-tabs.spec.mjs` | 34,112 | Same | CERTAIN | Album switch scenarios |
| `albums.spec.mjs` | 202,336,386,618 | Same | CERTAIN | Album scenarios |
| `avatar-adjust.spec.mjs` | 248 | Same | CERTAIN | Avatar scenarios |
| `chat-width.spec.mjs` | 31 | Same | CERTAIN | Width scenarios |
| `connect.spec.mjs` | 16 | Same | CERTAIN | Connector scenarios |
| `dark-shots.spec.mjs` | 43 | Same | CERTAIN | Screenshot scenarios |
| `errand-person.spec.mjs` | 80 | Same | CERTAIN | Person errands |
| `errands.spec.mjs` | 46 | Same | CERTAIN | Errands |
| `find-agent.spec.mjs` | 46,83,121,172,200 | Same | CERTAIN | Social discovery |
| `keyboard.spec.mjs` | 54 | Same | CERTAIN | Keyboard scenarios |
| `legal.spec.mjs` | 81 | Same | CERTAIN | Legal scenarios |
| `look.spec.mjs` | 124,230,309 | Same | CERTAIN | Agent appearance |
| `markdown.spec.mjs` | 16 | Same | CERTAIN | Markdown |
| `mentions.spec.mjs` | 18 | Same | CERTAIN | Mentions |
| `mobile.spec.mjs` | 658,677 | Same | CERTAIN | Mobile |
| `model-selector-shots.spec.mjs` | 50 | Same | CERTAIN | Screenshots |
| `modeltags.spec.mjs` | 20 | Same | CERTAIN | Model marks |
| `others-use.spec.mjs` | 118 | Same | CERTAIN | Usage |
| `providers.spec.mjs` | 24 | Same | CERTAIN | Providers |
| `restart.spec.mjs` | 12 | Same | CERTAIN | Restart behavior |
| `social-web.spec.mjs` | 38,160 | Same | CERTAIN | Social behavior |
| `social.spec.mjs` | 90,243 | Same | CERTAIN | Social behavior |
| `web-sources.spec.mjs` | 23 | Same | CERTAIN | Web sources |
| `webfix.spec.mjs` | 193,208,228,296,347 | Same | CERTAIN | Regression scenarios |
| `whispers.spec.mjs` | 15 | Same | CERTAIN | Whisper scenarios |

These guards have reachable enabling conditions. I found no evidence that the guarded suites should be deleted merely because they skip in remote mode.

---

## 8. Dependencies with no tracked import

### 8.1 Packages without a direct import

| Path | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `web/package.json` | `eslint` | No direct module import. `scripts.lint` invokes its executable, and `test` invokes lint. | CERTAIN | Breaks lint and test commands. |
| `web/package.json` | `jsdom` | No direct module import. Vitest environment annotations select it, for example `tests/agent-chat.test.jsx:1`. | CERTAIN | DOM component tests. |
| `admin/package.json` | `eslint` | No direct module import. `scripts.lint` invokes the executable. | CERTAIN | Breaks lint and test commands. |
| `admin/package.json` | `jsdom` | No direct module import. `vite.config.mjs:26` explicitly selects the jsdom environment. | CERTAIN | Admin component tests. |

### 8.2 Dependency inventory verdict

| Path | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `web/package.json` | Remaining dependencies and development dependencies | Direct imports or executable/configuration consumers found. `mermaid` is dynamically imported at `ui/mermaidRender.js:114` as well as imported by a test. | CERTAIN | No unused dependency established. |
| `admin/package.json` | Remaining dependencies and development dependencies | React, React DOM, Ant Design, React Query, testing-library, Vite, React plugin, lint plugin, globals and Vitest all have consumers. | CERTAIN | No unused dependency established. |
| `connector/package.json` | No dependencies or devDependencies declared | Manifest contains scripts and Node engine requirement. | CERTAIN | Nothing to remove. |
| `dsh-plugin/package.json` | No dependencies or devDependencies declared | Plugin uses build-time dependencies supplied through adjacent workspace tooling and host-provided interfaces. | CERTAIN | Nothing to remove. |
| `shared/` | No package manifest | Tracked inventory contains seven shared data/source/declaration files. | CERTAIN | Nothing to remove. |

**No package dependency qualifies as a safe deletion based on the tracked evidence.**

---

## Top 15 safest removals by size

Ranked by approximate physical source lines within the strongest deletion candidates. Counts exclude surrounding blank lines and unrelated test rewrites. CSS candidates retain their static-analysis uncertainty.

| Rank | Removal | Approx. lines | Certainty | Scope |
|---:|---|---:|---|---|
| 1 | `web/tests/step0-base-golden.test.js:24–56` — never-executed historical clipboard/save implementations | 33 | CERTAIN | Test fixture only. Preserve action metadata. |
| 2 | `web/src/styles.css:1677–1699` — screen, document, human input, steps and task controls | 23 | LIKELY | CSS and related selector fragments |
| 3 | `web/src/styles.css:1480–1496,1810–1811` — experiment, approval and information-list styles | 19 | LIKELY | CSS only |
| 4 | `web/src/styles.css:1644–1658,1453–1454,1809` — radio cards, device rows and order lists | 18 | LIKELY | CSS and selector fragments |
| 5 | `web/src/icons.js` — 15 unused icon exports | 15 | CERTAIN | Export list only |
| 6 | `dsh-plugin/src/state.ts:85–92` — `readWhole` | 8 | CERTAIN | Unused function |
| 7 | `web/src/data/errandCopy.js:107–108,136–137,183–184` — unused and test-only wording helpers | 6 | CERTAIN | Copy test enumeration and one assertion |
| 8 | `dsh-plugin/src/protocol.ts:70–75` — `ToWorker` | 6 | CERTAIN | Unused type |
| 9 | `web/src/styles.css:763–768` — disclosure bar family | 6 | LIKELY | CSS and one responsive selector |
| 10 | `web/src/styles.css:1301–1304` — share list and blocker | 4 | LIKELY | CSS only |
| 11 | `web/src/styles.css:747–750` — visibility banner | 4 | LIKELY | CSS, contrast case and responsive selector |
| 12 | `admin/src/kit/copy.js:174`, `screens/Models.jsx:4,401` — unused `audienceLabel` chain | 3 locations | CERTAIN | Definition, import, re-export |
| 13 | `web/src/pages/Messages.jsx:3,8,27` — three unused imports | 3 entries | CERTAIN | Import lists only |
| 14 | `web/src/state/question.js:75–76` — `answerable` | 2 | CERTAIN | Unused helper |
| 15 | `web/src/shell/bridge.js:378–379` — `peekOpen` | 2 | CERTAIN | Unused helper |

The larger `sendFile` suite, Grok doorbell form, manual acceptance runner and Codex experimental launch branch are deliberately excluded from the safest list. Their removal would affect significant test coverage, persisted-data compatibility or manual acceptance workflows.

## Verification and limits

| Check | Result |
|---|---|
| Connector TypeScript `--noEmit --noUnusedLocals --noUnusedParameters` | One in-scope diagnostic, `products/claude.ts:255` TS6133. |
| DSH plugin TypeScript with the same flags | Passed. |
| Connector contract TypeScript check | Reported unused declarations in adjacent service sources. No additional in-scope diagnostic. |
| JavaScript/JSX syntax and unused-binding analysis | Parsed 534 JavaScript/JSX modules, including tests, configuration and helpers. Findings listed above. |
| JavaScript/JSX unreachable-code lint rules | No additional unconditional unreachable or constant-condition finding established. |
| CSS analysis | All eight stylesheets, 1,366 rules and 673 distinct class names examined. |
| Revision drift | Final HEAD verified. No changes to requested areas between the two revisions. |
| Workspace modification | None. |

### What I did not get to

- Runtime CSS coverage across actual browsers, viewports and every component state. Compound selectors involving generated DOM may have additional unused cases.
- Database inspection to establish whether historical hosted/vendor records, legacy errands or pre-album records still exist.
- External confirmation of whether the standalone acceptance scripts are still used by operators.
- Actual test execution, browser sessions, builds, plugin installation or real-product connector runs.
- Full path-sensitive proof of every branch across every possible service response and persisted state.
- A complete semantic duplicate comparison of every short test assertion and minor fixture fragment. The duplicate inventory covers confirmed production pairs and substantial repeated test blocks.
- Vendor implementation inspection, as requested.

No migration deletion is supported by this audit.