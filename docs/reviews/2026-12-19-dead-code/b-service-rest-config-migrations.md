# Stale and abandoned code audit

**Audited revision:** `c908ee844ec91982bf1b8eabd7fd6d5fb5a864d1`  
**Repository:** `E:\Agent-Family\.claude\worktrees\agent-family-review-8a6084`

The checkout advanced from `39fc9a72` during the audit. I rechecked the affected admin files and tests against the new revision. The final scoped Git diff was empty.

All work was read-only. No installation, database connection, database-dependent test, migration execution, or prohibited file access was performed.

## Scope and evidence

| Area | Coverage |
|---|---:|
| Assigned `src` files | 215 |
| Migration files | 155 |
| Scripts | 16 |
| Calibration files | 108 |
| Service README and package manifest | 2 |
| Deployment files | 3 |
| **Total assigned files** | **499** |
| Service test source files cross-referenced | 722 |
| Distinct environment keys checked | 86 |

I used the tracked-file inventory, TypeScript syntax trees, static and dynamic import references, re-export relationships, production call sites, SQL references, documentation references, and compiler diagnostics.

The final TypeScript unused-code check returned **18 diagnostics within the assigned source area**, correcting my preliminary count of 19. A separate script check identified another five unused bindings.

### Reading the tables

- Paths are relative to `app/service/` unless prefixed with `app/deploy/`.
- **CERTAIN** means the stated unused relationship or contradiction is directly established in the tracked code.
- **LIKELY** means evidence strongly indicates abandonment, with a remaining lifecycle or external-use question.
- **UNSURE** means the code or data has a plausible historical, operational, or future purpose that prevents a safe deletion verdict.
- A declaration whose implementation is used locally may have an unnecessary **export**. Only the export is considered removable in that case.
- Tests alone are explicitly distinguished from production consumers.

---

# 1. Files nothing imports or runs

## 1.1 Calibration files without a current automated consumer

| Path | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `calibration/group-talk.jsonl` | 240-row group conversation judgement dataset | No current script or test names the file. `scripts/calibrate-agent-groups.ts:8–19` embeds its own conversations. The previous measurement references this dataset in `docs/design/2026-12-15-agents-talk-in-a-group.md:69`. | LIKELY | Historical measurement and reproducibility |
| `calibration/hollow-spoken.jsonl` | Earlier 75-row hollow-response dataset | `calibrate-hollow.mjs:12` defaults to `hollow-cards.jsonl`. Every row in the older dataset lacks the `owner` field required by the alternate-file validator at lines 15–17. README:5330 explicitly identifies it as the earlier measurement. | LIKELY | README:5330–5333 and historical measurement |
| `calibration/style-lasting.jsonl` | 32-row judgement dataset | Neither `calibrate-manners.mjs` nor `check-samples.mjs` registers it. The tracked manners acceptance record still mentions it. | LIKELY | `manners-2026-12-18.md` and historical evidence |
| `calibration/pick-replies.jsonl` | 297-row response-choice dataset | No tracked code or documentation names the file. Its rows do satisfy the current `calibrate-hollow.mjs:14–18,31–35` alternate `--question pick --file` interface. | UNSURE | Manually invoked calibration runs |
| `calibration/errand-experiment-1.json` | 254-line earlier experiment configuration | No production or documentation reference to its filename. Calibration tests reference it, and `calibrate-errands.mjs` accepts an arbitrary experiment file. | UNSURE | Calibration tests and manual experiments |
| `calibration/second/keys.mjs` | One-off inspection of the structural keys in the friends datasets | No importer or package command. Its own header describes the preliminary labelling step. `blind.mjs` and `compare.mjs` do not invoke it. | UNSURE | Repeating the original blind-labelling preparation |

## 1.2 Apparent orphan files checked and excluded

These have identifiable consumers and should stay out of a deletion batch.

| Path | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `src/attachments/reading/child.ts` | Subprocess entry point | Constructed by `reading/launch.ts:64–70`, outside ordinary import reachability. | CERTAIN — live | File extraction |
| `src/attachments/making/worker.ts` | Worker-thread entry point | `making/run.ts:30–34` constructs the worker path. Worker line 191 executes `make`. | CERTAIN — live | Generated files |
| `src/attachments/making/pdfkit.d.ts` | Ambient declaration | Declares `pdfkit` at line 5. Included through the TypeScript project. | CERTAIN — live | PDF compilation |
| `src/providers/model-catalog.README.md` | Generated catalogue documentation | `scripts/update-model-catalog.mjs:85` generates the document. | CERTAIN — live | Catalogue update and tests |
| `scripts/update-model-catalog.d.mts` | Type declarations for the JavaScript script | Matches the `.mjs` module consumed by TypeScript tests. | CERTAIN — live | Catalogue tests |
| `calibration/errand-*.jsonl.classes.txt` | Six class-description files | `calibrate-errands.mjs:819` constructs the path from `spec.file`. | CERTAIN — live | Calibration validation |
| `calibration/long-chats/*` | 12 fixtures | `check-samples.mjs:318–319,698` enumerates the directory. | CERTAIN — live | Offline sample validation |
| `calibration/office-tables/*` | 30 fixtures | `calibrate-office.mjs:42,63–75` and `check-samples.mjs:275–276,698` enumerate the directory. | CERTAIN — live | Office calibration |
| `calibration/second/blind-map.json`, `*-labels.jsonl` | Blind-labelling records | `compare.mjs:17,63–64,77–78` reads them. | CERTAIN — live | Agreement calculations |
| `scripts/memory-stats.mjs`, `scripts/memory-spend.mjs` | Standalone operator scripts | README:9600 and `docs/acceptance/.../spend-baseline.md` document direct invocation. | CERTAIN — live | Operational reporting |

**No completely orphaned executable source module was found.** The service and CLI entry points, attachment subprocess, attachment worker, and their reachable imports account for the executable modules in scope.

---

# 2. Unused exports, functions, types and constants

## 2.1 Complete declarations with no production or test consumer

These are the strongest deletion candidates.

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `src/site-models.ts:65–73` | `siteModelRef()` and its audit identifier documentation | Zero importers, zero calls and zero test references. `createHash` at line 1 is used only here. Current site commands use their own connection targets or null. | CERTAIN | Function, comment, crypto import and header wording at line 10 |
| `src/accounts/erase.ts:636–640` | `isErased()` | Zero references outside its declaration, including tests. The actual erasure paths issue their own SQL at lines 434,449,590,613,629. | CERTAIN | Function and `Queryable` import at line 12 |
| `src/messages/read.ts:1153–1156` | `onRead(app, fn)` wrapper | Zero imports and zero test uses. `sync/hub.ts:212` subscribes directly through `reads.onRead`. The same-named interface method remains live. | CERTAIN | Wrapper and `FastifyInstance` import |
| `src/site-trials.ts:306–307` | `knownVendor()` | No importer or caller. Actual vendor checks use `siteVendor()` and `OTHER_VENDOR` at lines 145–148. | CERTAIN | Declaration, comment and `siteVendors` import |
| `src/attachments/making/decimal.ts:63` | `isZero()` | No import, call or test reference. | CERTAIN | Declaration only |
| `src/attachments/making/decimal.ts:64` | `equal()` | No import from this decimal module. Same-name occurrences elsewhere are unrelated. | CERTAIN | Declaration only |
| `src/images/settings.ts:97–98` | `ImagesOf` | No importer or test reference. `Config` is imported solely for this alias. | CERTAIN | Alias, comment and `Config` import |
| `src/messages/model.ts:329–330` | `CoverageState` | No type consumer anywhere outside the declaration. Coverage schemas maintain their own literal values. | CERTAIN | Alias and comment |
| `src/messages/model.ts:356` | `AlbumCoverage` | No type consumer. `albumCoverageSchema` remains live through `attachmentCoverageSchema` at line 363. | CERTAIN | Alias only |
| `src/providers/interfaces.ts:16–17` | `ProtocolSet` | No importer, internal reference or test reference. The separately named runtime `protocolSet()` remains used. | CERTAIN | Alias and comment |

## 2.2 Implementations used only by tests

The following have no production call site, including calls from their own defining module.

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `src/conversations/system.ts:474–554` | `ExternalProcessorEvent` and `discloseProcessor()` | The 54-line function is called only by `tests/external/wire.test.ts`. No service path imports it. The event interface is used solely by this function. | CERTAIN | External wire tests, `exactTs`, `lockConversation`, `Db` imports, processor-change documentation and `external_agents.processor_at` |
| `src/metering/pool.ts:273–292` | `split()` | Only `tests/money-pool.test.ts` imports it. No production invocation. | CERTAIN | Money-pool mathematical invariant tests |
| `src/conversations/system.ts:153–165` | `externalLines()` | Only `tests/external/wire.test.ts` imports it. Actual notice rendering uses the disclosure logic at lines 179–213 and 239 onward. | CERTAIN | External wire tests |
| `src/metering/pool.ts:142–152` | `round()` | Only `tests/money-pool.test.ts` imports it. Production uses `extendRound()` at line 162. | CERTAIN | Round and extension tests |
| `src/accounts/erase.ts:556–558` | `readErasureList()` | Used only by `tests/account-erasure.test.ts`. The production reapplication path uses its own fuller representation. | CERTAIN | Erasure-list tests |
| `src/admin/health.ts:192–194` | `forgetHealthCheck()` | Used only by `tests/site-health.test.ts`. | CERTAIN | Health-check test isolation |
| `src/auth/invites.ts:44–47` | `createInvite()` convenience wrapper | Imported by test files and test helpers only. The comment claims demo usage, but `demo.ts` contains no reference. | CERTAIN | 13 test import relationships, test account creation |
| `src/conversations/events.ts:79–81` | `onMessages(app, fn)` wrapper | Six test consumers. Production subscribes directly at `app.ts:1049`, `push/notify.ts:1184`, `sync/hub.ts:206`. | CERTAIN | Conversations, choices, messages, polls and social tests |
| `src/conversations/events.ts:84–86` | `onMembershipChanged(app, fn)` wrapper | Only conversations and social tests. Production accesses the underlying event bus directly. | CERTAIN | Two test files |
| `src/push/alert.ts:141–144` | `messageAlert()` wrapper | Six distinct test files consume it. Production uses the richer alert path. References in `push/notify.ts` are comments. | CERTAIN | Push-detail, remarks, polls, choices, image-reader and contact-remark tests |
| `src/limits.ts:41–43` | `resetClientIpWarning()` | Used only by `tests/client-ip.test.ts`. | CERTAIN | Warning-state reset in tests |
| `src/attachments/reading/launch.ts:135–137,148` | `childrenStarted()` and its instrumentation counter | Only tests read the counter. Production increments it but has no reader. | CERTAIN | Five test files covering extraction boundaries |
| `src/attachments/reading/launch.ts:245–246` | `callsWaiting()` | Only `tests/tools-file.test.ts` imports it. The underlying queue is live. | CERTAIN | Queue tests |
| `src/config.ts:655` | `DEFAULT_IMAGES` | Only `tests/image-config.test.ts` imports it. The environment parser constructs its own default at line 1548. | CERTAIN | Image configuration tests |
| `src/site-trials.ts:119` | `clearTrials()` | Used only by `tests/admin-site.test.ts` and `tests/site-vendors.test.ts`. | CERTAIN | Trial-store test isolation |
| `src/social/routes.ts:37–39` | `onSocialChanged()` wrapper | Only `tests/social.test.ts` imports it. Production subscribes through the social event bus. | CERTAIN | Social tests |
| `src/sync/hub.ts:222–225` | `beating` getter | Only `tests/harness.test.ts:71,75` reads the property. | CERTAIN | Harness heartbeat assertions |
| `src/sync/hub.ts:227–230` | Realtime hub `idle()` | The method explicitly identifies itself as a test helper. Consumers are `tests/helpers/harness.ts:195` and individual tests. Production `idle()` calls concern different objects. | CERTAIN | Test harness and asynchronous delivery tests |

`discloseProcessor()` deserves separate treatment. Its lack of production wiring could represent an unfinished feature. Deleting its test would also remove evidence of the intended behavior.

## 2.3 Compiler-confirmed unused bindings

The read-only compiler check used the installed TypeScript 7.0.2 compiler.

```powershell
node app/service/node_modules/typescript/bin/tsc `
  --noEmit --noUnusedLocals --noUnusedParameters `
  --allowUnreachableCode false -p app/service
```

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `src/providers/store.ts:2` | `z` | TS6133. No local use. | CERTAIN | Import statement |
| `src/providers/store.ts:4` | `PROTOCOLS` | TS6133. `Protocol` remains used. | CERTAIN | Import specifier |
| `src/providers/store.ts:8` | `userText` | TS6133. Schema handling moved to `model-list.ts`. | CERTAIN | Import statement |
| `src/providers/store.ts:10` | `modelLevels` | TS6133. The separate re-export at line 55 does not consume this import. | CERTAIN | Import statement |
| `src/providers/store.ts:14–15` | `CONTEXT_TOKENS`, `modelName` | Two TS6133 diagnostics. Separate forwarding exports exist. | CERTAIN | Import specifiers |
| `src/providers/store.ts:18` | `protocolEnum` | TS6133. | CERTAIN | Import specifier |
| `src/providers/store.ts:24–25` | `toolsOf`, `unlistedOf` | Two TS6133 diagnostics. Separate forwarding exports exist. | CERTAIN | Import specifiers |
| `src/providers/store.ts:29` | `ListingRead` | TS6133. Separate forwarding export exists at line 68. | CERTAIN | Type import specifier |
| `src/providers/store.ts:44` | `ListedEntry` | TS6133. | CERTAIN | Type import specifier |
| `src/admin/reads/people.ts:8` | `principalDisabledSql` | TS6133. Its other occurrence at line 78 is a comment. | CERTAIN | Import specifier |
| `src/messages/read.ts:9` | `externalOfSql` | TS6133. | CERTAIN | Import specifier |
| `src/site-trials.ts:3` | `resolveModel` | TS6133. | CERTAIN | Import specifier |
| `src/social/reports.ts:4` | `Db` | TS6196. `Queryable` and `Tx` remain used. | CERTAIN | Type import specifier |
| `src/attachments/making/table.ts:344` | `TEXTUAL` set | TS6133. No code reads this set. Line 693 directly checks the corresponding three column types. | CERTAIN | One constant declaration |
| `src/attachments/making/document.ts:250` | `whole` callback parameter | TS6133. Only the captured number is read. | CERTAIN | Callback's first positional argument must remain accounted for |
| `src/attachments/making/xlsx.ts:145` | `col` callback parameter | TS6133. Only the column index is read. | CERTAIN | Callback's positional arguments |

### Script diagnostics

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `scripts/calibrate-errands.mjs:832` | `checkBench` parameter `classes` | TS6133. The body never reads it. | CERTAIN | Calls at 1237,1348,2204,2435,2863,3067 |
| `scripts/calibrate-memory.mjs:502` | `ownerNotesPassage` parameter `timeZone` | TS6133. Lines 503–510 consume only note text. | CERTAIN | Call at 2322 |
| `scripts/calibrate-memory.mjs:2557` | JSON replacer parameter `k` | TS6133. Only `v` is inspected. | CERTAIN | Positional callback argument |
| `scripts/calibrate-office.mjs:352` | `scoreSet` parameter `S` | TS6133. No scoring logic reads it. | CERTAIN | Caller at line 324 and exported function signature |
| `scripts/update-model-catalog.mjs:16` | Imported `ABILITIES` | TS6133. The independent forwarding export at line 18 remains available. | CERTAIN | Import specifier |

## 2.4 Unused forwarding exports

These names are forwarded from another module. Their original definitions may still have production consumers.

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `src/admin/commands.ts:33` | `Command`, `CommandContext`, `CommandResult` | No imports through this forwarding module. | CERTAIN | Forwarding export only |
| `src/attachments/making/table.ts:68` | `DIGITS_MAX` | No importer through `table.ts`. The decimal constant is used throughout the table implementation. | CERTAIN | Forwarding export only |
| `src/attachments/routes.ts:27` | `FILE_NAME_MAX_CHARS` | No external importer through the route module. | CERTAIN | Export specifier |
| `src/providers/interfaces.ts:14` | `Protocol` | No consumer of this forwarded type. Its source type remains used. | CERTAIN | Type forwarding statement |
| `src/providers/store.ts:55` | `ModelLevel` | No consumer through `store.ts`. | CERTAIN | Type export specifier |
| `src/providers/store.ts:62,66–67,70` | `parseModels`, `EndpointRow`, `LearnedOn`, `ModelPatch` | No imports through these forwarding exports. Internal references and original definitions remain live. | CERTAIN | Four export-list entries |
| `src/site-keys.ts:8` | `isConnectionSlot`, `SITE_KEY_SLOT_MAX` | No consumer through this module. The former is used internally at line 272. | CERTAIN | Two export specifiers |
| `src/social/blocks.ts:13` | `areFriends`, `blockBetween` | No imports through `blocks.ts`. The underlying relations module remains live. | CERTAIN | Two export specifiers |
| `src/sync/read.ts:124` | `SyncPrincipal` | No consumer through this re-export. Internal type use remains at line 133. | CERTAIN | One forwarding statement |
| `scripts/update-model-catalog.mjs:18` | `API_URL`, `GUARD`, `LEVELS`, `MODELS_URL`, `levelsOf` | No external named consumer through the script. Some are needed locally by the catalogue updater. | CERTAIN | Matching declarations in `update-model-catalog.d.mts:3` |

### Forwarding exports used only by tests

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `src/admin/commands.ts:32–33` | `CommandRefused`, `REASON_CATEGORIES`, `Registry` | Only `admin-commands` and `admin-person-disable` tests consume the forwarded names. | CERTAIN | Those test imports |
| `src/attachments/routes.ts:27` | `sanitizeFileName` | Only `attachments.test.ts` imports it here. | CERTAIN | Attachment tests |
| `src/messages/polls.ts:13` | `pollInput` | Only `polls.test.ts` imports the forwarded binding. | CERTAIN | Poll tests |
| `src/metering/prices.ts:38` | `estimateTokens` | Six test files import it here. | CERTAIN | Context, memory, metering and token tests |
| `src/providers/hints.ts:6` | `ABILITY_KEYS`, `mergedAbilities` | Only `provider-hints.test.ts` consumes these forwarding exports. | CERTAIN | Provider hint tests |
| `src/providers/interfaces.ts:13` | `rootUrl` | Only `provider-interfaces.test.ts` imports it here. | CERTAIN | Provider interface tests |
| `src/push/notify.ts:179` | `countsForPush` | Only agent-group and push-notify tests. | CERTAIN | Two test files |
| `src/site-keys.ts:8` | `chatModelSlot` | Only `site-keys.test.ts` imports it here. | CERTAIN | Site-key tests |
| `src/social/blocks.ts:13` | `canDirectSend` | Only `social.test.ts` imports it here. | CERTAIN | Social tests |
| `scripts/update-model-catalog.mjs:18` | `ABILITIES`, `DNS_NAME`, `guardCatalog`, `guardProviders`, `reduceCatalog`, `reduceProviders` | Only catalogue tests consume the script's forwarding exports. | CERTAIN | Both catalogue test suites and `.d.mts` declarations |

## 2.5 Complete inventory of locally used declarations with no external production consumer

These declarations have internal uses. Deleting their bodies would break live code.

For this table, paths are relative to `src/`, with the `.ts` suffix omitted.

- The **What** column lists exports with zero external production or test consumers.
- The **Evidence** column lists additional exports whose only external consumers are tests. `—` means none.
- The evidence for every row is the named-import, type-import, re-export and dynamic-reference scan.
- `E` means only the export modifier or export-list entry is unnecessary.
- `T` means test imports would also be affected.

This accounts for another **581 declarations**, including 197 with test-only external consumers.

| Path | What — no external consumer | Evidence — used only by tests externally | Certainty | Removing it touches |
|---|---|---|---|---|
| `accounts/erase` | ErasureAct, ErasureEntry, EraseDeps | ERASURE_PLAN, ERASED_NAME, planStatements, eraseAccount, scrubReceiptValue, ERASURE_LIST_KEY, recordErasure | CERTAIN | E/T |
| `accounts/others-routes` | StoppedPerson, StoppedRow | stoppedShape, stoppedOf | CERTAIN | E/T |
| `accounts/store` | LedgerReason, LedgerAudit | — | CERTAIN | E |
| `accounts/zone` | — | TIME_ZONE_HEADER | CERTAIN | T |
| `admin/alerts` | MODEL_FAILURES | — | CERTAIN | E |
| `admin/audit` | BrowserFamily, SecurityEvent, Reconciliation, findingsOf, Checkpoint, checkpointMail | AuditInput, auditHash, browserFamily, sweepSecurityLog, checkpointClosedDays | CERTAIN | E/T |
| `admin/auth` | OPERATOR_SCHEMA, OperatorAuthOptions, OperatorBetterAuth | — | CERTAIN | E |
| `admin/ceilings` | CeilingToday | — | CERTAIN | E |
| `admin/cli-client` | CLI_USER_AGENT, Ask, RemoteCommand, RemoteReceipt | — | CERTAIN | E |
| `admin/commands` | DispatchEnv, DispatchMeta, DispatchOutcome | COMMANDS, dispatch | CERTAIN | E/T |
| `admin/commands/reports` | MaterialKind, MATERIAL_GRANT_SECONDS | — | CERTAIN | E |
| `admin/commands/site` | PRICE_SHARE, MAX_WINDOW | — | CERTAIN | E |
| `admin/copy` | operationShort | — | CERTAIN | E |
| `admin/files` | — | ADMIN_CSP | CERTAIN | T |
| `admin/health` | WAIT_REPLY_MINUTES, WAIT_MAIL_MINUTES, NEAR_LIMIT, FAILED_SHARE, FAILED_MIN, DISK_FREE_MIN | SiteHealth, troubles, healthMail, readHealth | CERTAIN | E/T |
| `admin/mail` | REPORTS_PATH | mailTime | CERTAIN | E/T |
| `admin/operations` | Binding, Bound | — | CERTAIN | E |
| `admin/operators` | RefusedCode | — | CERTAIN | E |
| `admin/permissions` | — | PERMISSIONS | CERTAIN | T |
| `admin/reads/people` | FoundPerson, PersonSummary, LedgerRow, UsageDay, AuditTabRow | USAGE_DAYS | CERTAIN | E/T |
| `admin/reads/routes` | — | ADMIN_READS_AT_ONCE | CERTAIN | T |
| `admin/registry` | Danger, AuditFieldKind | — | CERTAIN | E |
| `admin/routes` | — | ADMIN_AUTH_ENDPOINTS | CERTAIN | T |
| `admin/sessions` | BACKGROUND_HEADER | — | CERTAIN | E |
| `app-links` | APP_LINKS_PATH, appLinksFile | — | CERTAIN | E |
| `app` | — | RouteEntry, BuildOptions, changeSweep, webEngineOf, imageEditEngineOf, imageEngineOf, GLOBAL_PER_ADDRESS_PER_MINUTE, redactQuery, redactUrl | CERTAIN | T |
| `attachments/blob` | BlobCall | fsBlobStore, s3BlobStore | CERTAIN | E/T |
| `attachments/making/delimited` | — | formulaLike | CERTAIN | T |
| `attachments/making/document` | DocumentOutcome, TABLE_COLUMNS_MAX, PREVIEW_LINES | inline, parseMarkdown | CERTAIN | E/T |
| `attachments/making/docx` | PICTURE_MAX_WIDTH, PICTURE_MAX_HEIGHT | — | CERTAIN | E |
| `attachments/making/pdf` | FONTS_DIR, Pick, PdfOutcome | — | CERTAIN | E |
| `attachments/making/run` | MAKE_HEAP_MB, MAKE_DEADLINE_MS, MakeOutcome, workerScript | MAKING_WAITING_MAX | CERTAIN | E/T |
| `attachments/making/store` | isMade, isPreview | — | CERTAIN | E |
| `attachments/making/table` | DECIMALS_DEFAULT, Column, Cell, Sheet, PROBLEMS_SHOWN, Check, charCount, key, SOURCE, Written, isWritten, DATE_MIN, DATE_MAX, SERIAL_MIN, SERIAL_MAX, said, Expr, parseCalc, refsOf, formulaOf, FileNumber, CheckOutcome, excelDigits, roundHalfAway, SHOWN_DECIMALS_MAX, formatOf, excelShown, PREVIEW_ROWS, PREVIEW_COLUMNS, PREVIEW_CELL_MAX | CELL_MAX_CHARS, readNumber, readDate, dateSerial, totalWord, sheetName | CERTAIN | E/T |
| `attachments/making/worker` | MakeWork | make | CERTAIN | E/T |
| `attachments/making/xlsx` | WCell, WSheet, formatCode | Workbook, displayWidth, escapeUnderscores, xlsxParts, zipOf | CERTAIN | E/T |
| `attachments/pending` | PENDING_BLOB_GRACE_MS | — | CERTAIN | E |
| `attachments/reading/gate` | — | KNOWN_GOOD_TEXT, knownGoodDocx, ReadingStart, notStarted | CERTAIN | T |
| `attachments/reading/launch` | CHILD_HEAP_MB, CHILD_CPU_SECONDS, CHILD_OUTPUT_MAX_BYTES, readablePaths, Extracted | CHILD_DEADLINE_MS, WAITING_MAX, CHILD_PACKAGES, LIMIT_LINE, childCommand, childOptions, Slot | CERTAIN | E/T |
| `attachments/reading/scan` | Relationship | XML_MAX_DEPTH, XML_MAX_TAG, XmlScanner | CERTAIN | E/T |
| `attachments/reading/text` | — | SCORE_BYTES, ENCODING_MARGIN | CERTAIN | T |
| `attachments/reading/xlsx` | SHEETS_MAX_ROWS, SHEETS_MAX_CELLS | — | CERTAIN | E |
| `attachments/reading/zip` | ZIP_CHUNK, ZipEntry | ZIP_MAX_ENTRIES, ZIP_MAX_INFLATED | CERTAIN | E/T |
| `attachments/reencode` | ReencodeFormat, ReencodeRefusal, Reencoded | REENCODE_MAX_INPUT_PIXELS | CERTAIN | E/T |
| `attachments/routes` | UPLOADS_PER_HOUR, FILE_FIELD, UploadDeadlines, ORIGINAL_NAME | parseRange, contentDisposition | CERTAIN | E/T |
| `attachments/slots` | — | MAX_CONCURRENT_UPLOADS | CERTAIN | T |
| `attachments/store` | NewAttachment, EXPIRY_TOMBSTONE_DAYS, SweepLog | — | CERTAIN | E |
| `attachments/strip` | Piece, StripPlan | Unreadable, orientationOf, planStrip, applyPlan | CERTAIN | E/T |
| `attachments/sweeper` | SweepLogger, Sweeper | INITIAL_SWEEP_DELAY_MS, SweepCounts | CERTAIN | E/T |
| `auth/auth` | SessionEndedListener, SIGN_IN_FAILURES | AUTH_BASE_PATH, switchablePool, SIGN_IN_LOCK_MS, AUTH_ENDPOINTS | CERTAIN | E/T |
| `auth/invites` | MadeInvite, PENDING_PER_USE_LEFT, PENDING_SLACK, PendingInvite, InviteListing, RevokeResult | hashInviteCode | CERTAIN | E/T |
| `auth/mail-copy` | MailCopy | — | CERTAIN | E |
| `auth/mail-html` | MailLayout | escapeHtml, safeHref | CERTAIN | E/T |
| `auth/mail-sender` | DEFAULT_POLL_MS, MailSettings, idempotencyKey, MailDay | BACKOFF_SECONDS, REFUSED_PAUSE_MS | CERTAIN | E/T |
| `auth/mailer` | MAIL_SWEEP_BATCH, MAIL_SWEEP_BATCHES | MailKind, MAIL_KEEP_DAYS | CERTAIN | E/T |
| `auth/register` | registerBody | — | CERTAIN | E |
| `config` | TrustProxy, ThinkingLevel, LookConfig, ImageEditConfig, ImageModelConfig, WebEngineName, ExternalSwitch, HoldsConfig, AllowanceConfig, WhispersConfig, SocialConfig, OthersConfig, ErrandsConfig, AgentsConfig, LegalConfig, MemoryConfig, AdminConfig, DRAFT_SOCKET_MARGIN_MS, MIN_DRAFT_DEADLINE_MS | DEFAULT_REASONING_ALLOWANCE | CERTAIN | E/T |
| `conversations/events` | MessagesListener, MembershipListener | — | CERTAIN | E |
| `conversations/store` | VisibleReader, findDirect, MemberView | — | CERTAIN | E |
| `conversations/system` | FRIEND_SHARE_RESETS, LaterJoinerDisclosure, ExternalProcessorEvent | processorOf, companyLine | CERTAIN | E/T |
| `db` | tx, DEFAULT_STATEMENT_TIMEOUT_MS | — | CERTAIN | E |
| `demo` | DEMO_DEFAULTS, DemoInput, DemoResult | — | CERTAIN | E |
| `errors` | ErrorCode | ATTACHMENT_STATES | CERTAIN | E/T |
| `images/engine` | OpenAiImagesOptions, OPENAI_INPUT_MAX_BYTES | — | CERTAIN | E |
| `images/gemini` | GeminiImagesOptions | GEMINI_REQUEST_MAX_BYTES | CERTAIN | E/T |
| `images/pipeline` | LONG_SIDE, PictureLog, Drawn, PROGRESS_CEILING, PROGRESS_STEP | PICTURE_NAME, STORE_AFTER_ABORT_MS, PROGRESS_EVERY_MS | CERTAIN | E/T |
| `images/records` | PictureState, pictureKey, takeImageFuse, Reserved, PictureLog | markDispatched, PictureNotStored, openCount | CERTAIN | E/T |
| `legal` | Acceptance | — | CERTAIN | E |
| `limits` | FailureLock | limitKeyOf | CERTAIN | E/T |
| `log-errors` | SerializedError, safeMessage | — | CERTAIN | E |
| `mcp/server` | MCP_VERSIONS, BAD_BEFORE, TOO_LARGE | READ_MORE, READ_ATTACHMENT, NOTHING_EARLIER, FILE_LIMIT, ALLOWANCE_SPENT, RunMcpDeps | CERTAIN | E/T |
| `messages/card-label` | cardLabel | — | CERTAIN | E |
| `messages/lookups` | LOOKUP_KINDS, Lookups, FOUND_MAX, QUERIES_MAX, QUERY_MAX_WEIGHT, isMessageRef, WEB_URL_MAX, queryOf | webTitleOf | CERTAIN | E/T |
| `messages/model` | MessageKind, coverageItemSchema, PROPOSAL_STATUSES, wireAlbumSchema | storedFilesProblem, albumHint, COVERAGE_REASONS, WireAlbum | CERTAIN | E/T |
| `messages/polls` | — | pollDeadline | CERTAIN | T |
| `messages/principals` | externalProductSql, ProfileReader | AGENT_PROFILE_COLUMNS | CERTAIN | E/T |
| `messages/read` | QUOTE_MAX_CHARS, MessagePage, ReadResult, ReadListener | coverageOf, EXTERNAL_VIA_OUTER, EXTERNAL_VIA_INNER, EXTERNAL_RECEIPT_COLUMN, LATER_JOINER_DISCLOSE_COLUMN | CERTAIN | E/T |
| `messages/removed` | HEARD_REMOVED | — | CERTAIN | E |
| `messages/routes` | SendBy, SendDone, SendOperation | — | CERTAIN | E |
| `messages/search` | containsPattern, SearchOptions, ConversationSearchPage, senderNamed, SearchCursor, GlobalSearchPage | matchOn, SearchRowsOptions, encodeSearchCursor | CERTAIN | E/T |
| `messages/send` | SendGate, sendFingerprint | — | CERTAIN | E |
| `metering/admit` | readMemoryHold, SourceCols | Admission | CERTAIN | E/T |
| `metering/others` | chainCountSql, LAUNCH_BUDGET_SHARE_DIVISOR, FriendUse, PersonUse | friendShareOf, friendUseToday | CERTAIN | E/T |
| `metering/owner-call` | OwnerCallDeps, OwnerCallSpec, OwnerCallOutcome | — | CERTAIN | E |
| `metering/pool` | promisedLoad, sharesPot, Started, classOver, ExcessRule, Settlement | SHARE_WHOLE, somethingLeft, alone | CERTAIN | E/T |
| `metering/prices` | — | PDF_TOKENS_PER_KB | CERTAIN | T |
| `metering/reminders` | Reminder, REMINDER_METRIC, reminderBody, NO_AGENT_METRIC | — | CERTAIN | E |
| `metering/settle` | — | Outcome, SettleLog | CERTAIN | T |
| `metering/tokens` | MIN_SAMPLES, MIN_RATIO, MAX_RATIO, SAMPLE_WEIGHT, MIN_LEARNED_ESTIMATE, LEARN_LOCK_WAIT_MS, RatioLog | — | CERTAIN | E |
| `metering/wallet` | — | PoolRow | CERTAIN | T |
| `net-tuning` | — | CONNECT_ATTEMPT_TIMEOUT_MS | CERTAIN | T |
| `principals/avatar-upload` | SNIFF_BYTES, AVATAR_UPLOADS_PER_MINUTE | — | CERTAIN | E |
| `principals/avatar` | escapeXml | — | CERTAIN | E |
| `principals/search` | CircleVia, CircleEntry, ExactMatch, CIRCLE_MAX, personAgentsMax | — | CERTAIN | E |
| `principals/store` | HANDLE_CHANGE_DAYS | — | CERTAIN | E |
| `prompt` | — | KeyState, readKeys | CERTAIN | T |
| `providers/catalog-refresh` | — | refreshCatalog | CERTAIN | T |
| `providers/crypto` | KeyRow | — | CERTAIN | E |
| `providers/discovery` | MAX_LISTED_NAMES | — | CERTAIN | E |
| `providers/guard` | GuardOptions, providerUnavailable | isPublicAddress, Resolve, KEEPALIVE_IDLE_MS | CERTAIN | E/T |
| `providers/hints` | NameHints, ModelHints | inferModelHints | CERTAIN | E/T |
| `providers/host-suffix` | — | MIN_SUFFIX_LABELS | CERTAIN | T |
| `providers/interfaces` | ProviderEndpoint, RouteUnavailable, ModelRoute | — | CERTAIN | E |
| `providers/listing-reads` | ReadGroup, ReadTarget, ReadOptions, readAddress | — | CERTAIN | E |
| `providers/listing-siblings` | — | MAX_SIBLING_REQUESTS | CERTAIN | T |
| `providers/probe` | ListingOptions, DetectResult, MAX_LISTING_ENTRIES, probeModel | DETECT_DEADLINE_MS, MAX_OWNED_BY_CHARS | CERTAIN | E/T |
| `providers/routes` | MAX_LISTED_MODELS | CHAT_TEST | CERTAIN | E/T |
| `providers/store` | MAX_PROVIDERS, OverrideInput, Destination, RouteChange, RouteState | NewProvider, ProviderPatch, readListing | CERTAIN | E/T |
| `providers/upstream-detail` | — | DETAIL_CHARS, KEY_PIECE, holdsKeyPiece | CERTAIN | T |
| `push/alert` | SENDER_BODY, PUSH_FROM_CHARS, PUSH_FROM_BYTES, AlertRequest | looksLikeProduct, shownName, shownTitle | CERTAIN | E/T |
| `push/apns` | APNS_ORIGINS, TOKEN_LIFETIME_MS, TOKEN_MIN_AGE_MS, ApnsOutcome, ApnsLastAnswer, ApnsAnswers | CONFIGURATION_PAUSE_MS, ApnsNotification, ApnsOptions | CERTAIN | E/T |
| `push/avatar-link` | AVATAR_LINK_INFO, AVATAR_LINK_MIN_SECONDS, PUSH_AVATAR_MAX_SIDE, AVATAR_LINK_PER_MINUTE, PushPictures | AVATAR_LINK_PATH, PUSH_AVATAR_MAX_BYTES, signAvatarLink, avatarLinkExpiry, avatarLink, pushPictures | CERTAIN | E/T |
| `push/detail` | — | DEFAULT_NOTIFICATION_DETAIL | CERTAIN | T |
| `push/notify` | STOP_WAIT_MS, badgePayload, requestPushPayload, WaitingRequest | PUSH_BODY, REQUEST_PUSH_BODY, REQUESTS_COLLAPSE_ID, REQUEST_QUIET_MS, PRESENCE_PROBE_MS, BADGE_DEBOUNCE_MS, BADGE_QUIET_MS, BADGE_TIMERS_MAX, BADGE_COUNTS_MAX, pushPayload, Identity, namedPayload, PushStats, NotifierDeps | CERTAIN | E/T |
| `push/preview` | PREVIEW_SOURCE_CHARS, PUSH_TEXT_CHARS, PROPOSAL_ONLY, PICTURE_LABEL, LineInput, seenLength, PUSH_TEXT_BYTES | drawnText, previewOfMarkdown, albumLabel | CERTAIN | E/T |
| `schemas` | AGENT_NAME_MAX, REMARK_MAX | — | CERTAIN | E |
| `session` | Principal | — | CERTAIN | E |
| `site-config` | Audience, entrySchema, Dropped | AUDIENCES | CERTAIN | E/T |
| `site-key-test` | KeyTestOutcome, KEY_TEST_DEADLINE_MS, resendKeyTest | — | CERTAIN | E |
| `site-keys` | SiteKeyPurpose, LAST4_MIN_LENGTH, SiteKeySource, SiteKeyState, SiteKeysDeps | HOLD_MS, isServiceSecret, last4Of | CERTAIN | E/T |
| `site-models` | isPrice, BIGINT_MAX, HoldShape | — | CERTAIN | E |
| `site-numbers` | DailyName, SiteNumberKind, TYPED_TWICE_FACTOR, readSiteNumbers, REPUBLISH_DELAYS_MS | parseSiteNumbers | CERTAIN | E/T |
| `site-store` | NewConnection, DeploymentRoute, routeOf, movedIn | — | CERTAIN | E |
| `site-trials` | TRIAL_MS, TRIAL_CALL_MS, ModelTried, TrialKind, TrialRefusal | — | CERTAIN | E |
| `site-vendors` | SiteVendor, KEY_PREFIXES | vendorsOf | CERTAIN | E/T |
| `social/agent-contacts` | ContactPolicy, ContactState, EndReason, AgentGrants, GrantsEnded, PolicyChange, AddOutcome, AgentContactRow, MineRow, WaitingRow | ContactBasis, GrantScope | CERTAIN | E/T |
| `social/content-reports` | ContentTarget, reportContent | — | CERTAIN | E |
| `social/friend-chat` | FriendChat | — | CERTAIN | E |
| `social/friends` | REQUEST_TTL_HOURS, RequestStatus, FriendRequestRow, Decision, RequestEntry, SocialView | — | CERTAIN | E |
| `social/friendship-routes` | publishFriendChange | — | CERTAIN | E |
| `social/friendships` | FriendEnd, FriendLive, FriendAdd, FriendsEnded, FriendCard, FriendEntry, FriendRequestEntry, FriendsView | — | CERTAIN | E |
| `social/reports` | ReportLine | disableAgentIn | CERTAIN | E/T |
| `sync/hub` | MAX_SOCKETS_PER_PRINCIPAL, HEARTBEAT_MS, MAX_BUFFERED_BYTES, Connection, HubDeps | PushEvent | CERTAIN | E/T |
| `sync/read` | SyncConfig, SYNC_MESSAGES_PER_CONVERSATION, CATCHUP_MAX_MESSAGES, SyncSocial, SyncConversation, SyncView, CatchUp | — | CERTAIN | E |
| `sync/routes` | — | conversationEntrySchema | CERTAIN | T |
| `sync/tickets` | TICKET_TTL_MS | — | CERTAIN | E |
| `sync/ws` | — | MAX_FRAME_BYTES | CERTAIN | T |

A type appearing in an exported function's signature can remain useful to TypeScript inference even when nobody imports its name explicitly. The inventory establishes named-consumer absence, not automatic permission to delete those types.

## 2.6 Script exports

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `scripts/calibrate-choices.mjs:33,79,149,205,293` | `samples`, `buildRequest`, `runItem`, `bars`, `main` | Used internally by the CLI. External consumers limited to `tests/calibrate-choices.test.ts`, which dynamically imports the script. | CERTAIN | Export declarations and calibration tests |
| `scripts/calibrate-group-follow.ts:91` | `calibrate` | Local CLI use and `tests/calibrate-group-follow.test.ts` only. | CERTAIN | Export and its test |
| `scripts/calibrate-hollow.mjs:30` | `main` | Local CLI use and dynamic import in `tests/calibrate-hollow.test.ts:8`. | CERTAIN | Export and its test |
| `scripts/calibrate-memory.mjs:2572` | `checkPersona`, `driftProblems`, `loadSamples`, `personaCompareTasks`, `personaState`, `personaTasks`, `runPersonaCompare`, `PERSONA_FACT_INSTRUCTIONS`, `PERSONA_FACT_INSTRUCTIONS_2026_11_28`, `SAMPLE_FILE`, `CAL` | External usage confined to `tests/persona-bench.test.ts:56–57` and its subsequent calls. | CERTAIN | Single export list and persona benchmark tests |
| `scripts/calibrate-office.mjs:45,51,63,157,339,352,457` | `BAR`, `checkSet`, `readSets`, `buildRequest`, `sameCell`, `scoreSet`, `summary` | Local script implementations remain used. No tracked production importer. Office tests invoke the script as a process. | CERTAIN | Export modifiers, any external manual import |
| `scripts/update-model-catalog.mjs:31,46,59,85` | `diffCatalog`, `catalogSummary`, `formatCatalog`, `catalogReadme` | Local updater use and catalogue tests only. | CERTAIN | Script exports, `.d.mts` declarations and tests |

---

# 3. Unreachable branches and permanently fixed parameters

## 3.1 Closed switches and unreachable behavior

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `src/mcp/server.ts:135,152,394–416` | Successful external `ask_agent` offering and execution | `agents/external/profile.ts:64` defines `EXTERNAL_MAY_ASK = false`. Admission at `agents/port-impl.ts:4175` combines that constant with eligibility. Only a test override lifts it. `app.ts:1436–1438` confirms no normal run receives the offer. | CERTAIN for newly admitted production runs | External run-token tests, MCP tool declarations, external admission, `agent_runs.may_ask` handling |
| `src/mcp/server.ts:338–345` | Successful image and PDF attachment return | Every one of the 11 products in `agents/external/profile.ts:34–45` has both `vision` and `pdf` false. Line 337 returns before reaching this code. Tests inject a different profile at `external/run-token.test.ts:352–353,387–388`. | CERTAIN | MCP media tests, image/PDF limits, content blocks and ledger accounting |
| `src/social/friendships.ts:189–204` | Allowing friendship creation with an external Agent | `EXTERNAL_FRIEND_CHAT` is permanently false at `agents/external/profile.ts:83`. Line 204 always refuses an external participant. | CERTAIN | External friendship contract and agent-friends tests. The refusal itself is live. |
| `src/metering/settle.ts:37–41,271` and `src/metering/pool.ts:196–198` | Alternative policy forgiving a paid excess in other people's lanes | `OTHERS_NEVER_BELOW_ZERO = false` is the sole production argument to `excessRule`. The `true` policy is exercised in `money-pool.test.ts:246,377`. README:9345 still describes the product decision as unresolved. | CERTAIN | Financial-policy tests and wallet design documentation |
| `src/conversations/system.ts:491–554` | Posting company-change disclosures after processor changes | Only the external wire test invokes the writer. No runtime self-check invokes it. | CERTAIN | External processor notices, associated timestamp and tests |

The first four are unreachable alternatives with explicit feature or product decisions behind them. Their deletion risk is higher than the unused-binding findings.

## 3.2 Parameters with fixed production values

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `src/messages/lookups.ts:213–224` | `citesOf` custom `keep` predicate | Sole production call at `messages/read.ts:737` passes `undefined`. Default always returns true. The album test also omits it. No caller exercises rejection. | CERTAIN | Function signature, production call and album tests |
| `src/metering/others.ts:264–275` | Per-friendship filter in `friendUseToday` | Both production calls at 283 and 314 omit `friendshipId`. All inspected tests omit it. The SQL's `$5` is therefore always null. | CERTAIN | SQL parameters and agent-friends accounting tests |
| `src/site-store.ts:95–107` | `official` argument and conditional property | The only production call at line 174 supplies exactly two arguments. The `official` property branch cannot execute through this helper. | CERTAIN | Route-copy helper and takeover tests |
| `src/accounts/store.ts:171–180` | Optional audit argument to `applyLedger` | CLI, image settlement and token settlement call it without `audit`. Tests also omit it. Administrative manual entries use `applyManualLedger` at line 190. | CERTAIN | Wrapper signature and ledger tests. Underlying audit handling remains live. |
| `src/social/agent-contacts.ts:377,410` | Explicit `built` override to `interruptOthersRuns` | Only production call is `social/reports.ts:99`, with two arguments. Both direct test calls also omit the override. | CERTAIN | Disable-agent path and errand interruption tests |
| `src/attachments/making/pdf.ts:215,259` | Bold variant of `fitting` | Single call passes `false`. No other reference to this local function. | CERTAIN | PDF fitting calculation |
| `src/schemas.ts:115` | Nonzero minimum for `messageText` | The only calls are `messages/routes.ts:43,69`, both passing `0, MESSAGE_TEXT_MAX`. | CERTAIN | Message request schemas |
| `src/social/reach.ts:105–110` | Group alternative of the `reach()` wrapper | All eight identified production calls pass `"social"`. Group checks use the separate `reachSql()` path. | CERTAIN for production | Reachability callers and direct group tests. Shared SQL implementation remains live. |
| `scripts/calibrate-memory.mjs:690–699` | Explicit-language alternative in `joinNotes` | The only script call at 2151 passes `null`. The `lang === "ja"` and `lang.startsWith("zh")` paths cannot run in this script. | CERTAIN | Memory merge calibration |
| `src/attachments/making/document.ts:218–220` | Custom cleaning callback to `checkDocument` | The worker at `worker.ts:131` omits the argument, so production uses the identity function. | LIKELY | Document tests and the helper signature. Other cleaning functions remain live. |

## 3.3 SQL helper parameters always passed the same alias

These have no alternate value in the tracked production call sites.

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `src/messages/model.ts:289` | `attachmentsSql(m)` | All 18 production calls pass `"m"`. | CERTAIN | 18 query construction sites across the service |
| `src/messages/principals.ts:66` | `externalCardColumn(agentAlias)` | All three calls pass `"a"`. | CERTAIN | Profile and card queries |
| `src/messages/search.ts:224` | `senderNamed(sp, m, …)` | The single call passes `"sp"` and `"m"`. | CERTAIN | Search SQL |
| `src/metering/admit.ts:151` | `olderMarkSql` aliases | Both calls use `"o"` and `"q"`. | CERTAIN | Admission SQL |
| `src/metering/others.ts:49` | `countsNominalSql(r)` | All nine calls use `"r"`. | CERTAIN | Usage and budget queries |
| `src/principals/store.ts:206` | `agentSeenSql(p)` | All four calls use `"p"`. | CERTAIN | Principal queries |
| `src/providers/store.ts:89` | `endpointsOf(row)` | Sole call uses `"p"`. | CERTAIN | Provider listing query |

I excluded clock injection, timeout injection, test transport injection and similar intentional test controls from the deletion ranking.

---

# 4. Replaced features, compatibility remnants and abandoned schema

## 4.1 Database tables and columns with no current application use

I inspected all 155 migration files, accounting for subsequent `DROP` operations, current SQL, generated SQL fragments, schema-managed authentication tables, and erasure-plan references.

Historical migration files themselves remain inputs to `src/migrate.ts`. The findings concern the resulting schema. Removing an existing database object would require a subsequent migration and appropriate rollback coverage.

### Strongest findings

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `migrations/011_runs.sql:12` | `agent_runs.pending_seq` | No production SQL reader or writer. Migration 078 clears it. README:918–925 explicitly says nothing reads or writes it any more. | CERTAIN | Migration 078, `deferred-calls-migration.test.ts`, rollback documentation |
| `migrations/020_others_budget.sql:9` | `agents.others_budget_micro` | Zero current production references. README:894–897 explicitly confirms retirement. | CERTAIN | Migrations 020,074,077, others and ring1a migration tests |
| `migrations/027_proactive_settings.sql:9` | `agents.proactive_budget_micro` | Zero current production references. Same explicit retirement statement. | CERTAIN | Migration defaults, others and ring1a migration tests |
| `migrations/073_others_columns_and_social_skeleton.sql:6` | `accounts.others_answers` | No current application read or write. README:895 identifies it as retired. | CERTAIN | 073/077 migration history and tests |
| `migrations/073_others_columns_and_social_skeleton.sql:9` | `agents.others_answers` | No current application read or write. README:894–895 confirms retirement. | CERTAIN | Others migration and rollback tests |
| `migrations/076_others_reasoning.sql:17–20` | `agent_runs.owner_call_seqs` | Migration comment explicitly says nothing reads or writes it. README:923–925 agrees. The sole application reference is an erasure-plan metadata entry at `accounts/erase.ts:210`. | CERTAIN | Erasure plan, ring1a and deferred-call migration tests |
| `migrations/056_summary_speakers.sql:8` | `conversation_summaries.speakers` | Migration 059:8 explicitly identifies it as unused. Current summary SQL does not reference that column. | CERTAIN | Summary migration tests and historical rows |
| `migrations/057_whisper_revision.sql:7` | Stored `whispers.revision` | Migration 058:6–7 says the revision is computed at read time. Current whisper storage SQL has no reference to this column. | CERTAIN | Whisper migration tests and rollback compatibility |
| `migrations/073_others_columns_and_social_skeleton.sql:43` | `agent_runs.withheld_notes` | `agents/port-impl.ts:3374` explicitly states that it is never written. The sole production SQL occurrence clears it during erasure at `accounts/erase.ts:370`. | CERTAIN | Erasure SQL, `agents-co-members.test.ts`, migration rollback |
| `migrations/022_refused_agent_calls.sql:6–12` | `refused_agent_calls` table | Current refusal flow uses migration 077's `call_refusals`. No normal producer or reader of the old table. `agents-group-trigger.test.ts:841–842` explicitly says it stopped being written. Erasure metadata still references it. | CERTAIN as retired feature storage | Migration 023 FK, `accounts/erase.ts:189`, trigger tests, erasure schema coverage |
| `migrations/124_site_settings.sql`, key `site_model_overrides` | Superseded configuration row | Migration 155:18–19,57 copies the old overrides into `site_versions` and explicitly leaves the source unread. Current settings access uses `site_numbers`. | CERTAIN | Migration 155 rollback, 124 tests and historical overrides. Keep the `site_settings` table itself. |

### Tables and fields present only in schema, tests or dormant features

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `migrations/118_admin_disable.sql:12–22` | Entire `site_switches` table | No non-migration service SQL against this table. The migration inserts its singleton row. Current references are migration warnings and `migration-118-admin-disable.test.ts`. | LIKELY | Migration 118 Down checks, incident-switch documentation and tests |
| `migrations/118_admin_disable.sql:17–20` | `registration_paused`, `site_paid_paused`, `banner`, `updated_at` | No application reader or writer through `site_switches`. The migration describes commands and startup loading that are absent from the tracked implementation. | LIKELY | Same as above |
| `migrations/103_external_agents.sql:183–186` | Entire `external_wakes` table | No service producer or consumer. `external/agents-migration.test.ts:156–157` inserts rows to test uniqueness. | LIKELY | External wake design, migration 103, schema tests and migration warnings |
| `migrations/103_external_agents.sql:132–133,140` | `external_agents.doorbell`, `doorbell_rotated_at` | Zero production identifier references. Both exist in schema and its paired constraint. | LIKELY | External hosted-wake design and check constraint |
| `migrations/103_external_agents.sql:168` | `external_tokens.dpop_jkt` | No tracked application SQL reads or writes the column. | LIKELY | External token schema and planned connector behavior |
| `migrations/091_operators.sql:51,54` | `operator_sessions.proof_operation_id` | No production service SQL reads or sets it. Migration 115 clears it and establishes a second constraint. | LIKELY | Operator session constraints, admin authentication tests and migration 115 |
| `migrations/115_admin_money.sql:10–12` | `operator_sessions.proof_hash` | Zero application reads and writes. References confined to migration logic, migration warnings and tests. | LIKELY | Proof-pair constraint, migration 115 tests and README:1217–1220 |
| `migrations/103_external_agents.sql:130` | `external_agents.processor_at` | Its only identified runtime SQL reader/writer is `discloseProcessor()`, which itself has only a test caller. | LIKELY | External wire tests and company-change disclosure path |

### Fields with no identified explicit reads, but potentially valuable stored history

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `migrations/048_*.sql:31` | `reserved_handles.reserved_at` | Database `default now()`. No production column reference. | UNSURE | Historical handle reservation records |
| `migrations/071_terms_and_demo.sql:10` | `terms_acceptances.accepted_at` | No identified application query consuming this table's acceptance timestamp. Database supplies the value. | UNSURE | Acceptance records and retention requirements |
| `migrations/075_agent_social_access.sql:57` | `social_card_answers.answered_at` | Database timestamp default. Zero explicit production references. | UNSURE | Social decision history |
| `migrations/092_admin_audit.sql:55` | `admin_checkpoints.made_at` | Database timestamp default. No production use of the column name. | UNSURE | Audit evidence and migration tests |
| `migrations/100_external_run_asks.sql:53` | `external_run_asks_left.left_at` | Database timestamp default. Zero production references. | UNSURE | External run history |
| `migrations/105_external_disclosures.sql:8` | `external_member_disclosures.disclosed_at` | Database timestamp default. Zero explicit production references. The parent table is live. | UNSURE | Disclosure history |

I would exclude all six timestamps from an automatic deletion batch. Their default-generated values can remain operationally or historically meaningful without an application query.

### Schema candidates checked and excluded

| Path | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `migrations/003_auth.sql`, `091_operators.sql` | Better Auth fields, including token and two-factor fields | The authentication library owns persistence. Absence of handwritten SQL is insufficient evidence. | CERTAIN — framework-managed | Authentication and operator sessions |
| `migrations/091_operators.sql:50–54` | `operator_sessions.factor_at` | Written by `admin/sessions.ts:38–40` and referenced by database constraints. | CERTAIN — live | Operator session integrity |
| `migrations/079_errands.sql:30–32` | Per-side search, report and late-report counters | `errands/store.ts:955` constructs column names dynamically. | CERTAIN — live | Errand accounting |
| `migrations/103_external_agents.sql:169` | `external_tokens.rotated_from` | Explicitly inserted by `agents/external/cloud/grant.ts:97`. | CERTAIN — live | Token rotation history |
| `migrations/116_admin_ledger.sql` | `admin_ledger_cutover` | Application reads the cutover marker. A one-time migration write is intentional. | CERTAIN — live | Ledger reconciliation |
| `migrations/145_site_effort_refusals.sql` | `site_effort_refusals` | Subsequently dropped by an Up migration. It is already absent from the resulting schema. | CERTAIN | Historical replay only |

## 4.2 Withdrawn and compatibility features in source

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `src/providers/model-list.ts:21–22,79,126–127` | `LearnedOn.efforts` | Comment identifies the previous format. Current code accepts it during parsing and explicitly removes it during the next write. No current business logic reads its value. | LIKELY | Existing provider JSON, provider compatibility and model-resolution tests |
| `src/config.ts:875–885` | `ERRANDS.nameQuarantineDays` compatibility removal | Array/object preprocessing explicitly discards the old setting. No current behavior uses the supplied number. | CERTAIN as retired behavior | Old deployment JSON stops being accepted, `errands-config.test.ts`, README:5957 |
| `src/config.ts:1278–1288` | `MEMORY.reviewMessageChars` compatibility alias | Old key is translated to `reviewMessageWeight` if the new key is absent. No separate current configuration consumer. | UNSURE | Old deployment configuration and `config-agents.test.ts` |
| `src/metering/settle.ts:121–122,185,277 onward` | `settleLegacy()` and rule-zero settlement | New admission writes rule 1. Migration 066 still defaults the field to zero and explicitly supports deployment overlap. Existing rows have not been inspected. | UNSURE | Historical unsettled runs, wallet tests, migration 066 and financial rollback behavior |
| `src/site-models.ts:65–73` | Old audit-target format | New connection commands use connection identifiers or null. No call to `siteModelRef`. | CERTAIN | Listed in §2.1 |
| `src/providers/store.ts:2–44,57–70` | Imports left after separating provider model-list handling | Eleven unused imports remain next to the forwarding exports. Compiler and import graph independently confirm this. | CERTAIN | Listed in §2.3–2.4 |
| `scripts/calibrate-memory.mjs:227 onward` | Frozen prior persona question | Explicitly retained for `--compare`, and exercised by `persona-bench.test.ts`. | CERTAIN — still used | Comparison benchmark. Exclude from deletion. |
| `scripts/calibrate-memory.mjs:442–444` | Historical `OLD_WORDS` regex | The benchmark uses it to establish the content of plain-language samples after production removed the word list. | CERTAIN — still used | Benchmark classification |

## 4.3 Obsolete comments and documentation inside source

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `src/messages/principals.ts:77–83` | Says external Agents cannot exist in production and the wire is off in production | `app.ts:656–663,1156–1166` constructs and binds the external runtime. `agents/external/wire.ts:56–58,98` activates the wire when configured or when rows exist. | CERTAIN | Comment only |
| `src/app.ts:213–215` | Describes the errand milestone switch as awaiting its flip | `errands/built.ts:8,10,16` already defines all three build constants as true. | CERTAIN | Comment only |
| `src/app.ts:377–378` | Says milestone 2 remains clamped and tests lift it | Same three constants are true in the current checkout. | CERTAIN | Comment only |
| `src/config.ts:844–846` | Says `continuesAt` remains closed pending measurement | Line 944 provides a default of `0.95`. `errands/judge.ts:427` consumes it. | CERTAIN | Comment only |
| `src/config.ts:943` | Repeats that continuation is closed pending measurement | Immediately contradicted by line 944. | CERTAIN | Comment only |
| `src/config.ts:873–874` | Describes the memory judgement share as 0.25 | Current schema line 1322 and README:9163–9164 use 0.2. The old number is described in a dated change record. | LIKELY | Historical comment |
| `src/providers/model-list.ts:10` | References `src/site-connections.ts` | No such tracked file exists. The current site implementation uses the site configuration, store and trial modules. | CERTAIN | Comment only |
| `src/auth/invites.ts:44` | Says the demo uses `createInvite` | No occurrence in `demo.ts`. CLI line 300 invokes `seedDemo` directly. All importers of `createInvite` are tests. | CERTAIN | Comment only |
| `src/push/notify.ts:21,96,295` | Names `messageAlert` as the operational alert reader | `messageAlert()` itself is consumed solely by tests. Production uses the richer named-alert path. | CERTAIN | Three explanatory comments |
| `migrations/118_admin_disable.sql:12–14` | Claims commands change `site_switches` and the service loads it at startup | Neither operation appears in current application SQL. | CERTAIN about the current mismatch | Historical migration comment and incident-switch documentation |

No actionable `TODO`, `FIXME`, `XXX`, `@deprecated` declaration or clearly disabled block of formerly executable source was identified by the marker scan in the assigned files.

---

# 5. Duplicate logic and wording

The following pairs were identified using normalized function-body comparison, repeated statement sequences and matching string literals. Shared language keywords, ordinary type declarations and isolated generic return statements were excluded where possible.

## 5.1 Duplicate implementations

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `src/admin/auth.ts:58` ↔ `src/auth/auth.ts:69` | `nestedSql` | Identical normalized 270-character function bodies. | CERTAIN | Both authentication transaction adapters and their tests |
| `src/admin/routes.ts:92` ↔ `src/auth/auth.ts:417` | `errorCodeOf` | Identical normalized 228-character function bodies. | CERTAIN | Authentication response parsing |
| `src/admin/files.ts:87` ↔ `src/web.ts:92` | `sendPage` | Identical normalized 223-character bodies, including hashed-asset treatment. | CERTAIN | Admin and public static-file tests |
| `src/admin/files.ts:106` ↔ `src/web.ts:123` | SPA fallback handling | Nine consecutive normalized statements match. | CERTAIN | Static URL handling and fallback tests |
| `src/admin/routes.ts:387` ↔ `src/auth/auth.ts:692` | Authentication response forwarding and endpoint checks | Thirteen matching normalized statements. | CERTAIN | Both authentication gateways |
| `src/admin/routes.ts:49` ↔ `src/auth/auth.ts:428` | Storable text validation | Identical Zod validation expression. | CERTAIN | Authentication request validation tests |
| `src/admin/routes.ts:182` ↔ `src/admin/site-routes.ts:75` | Rate-limit scaling | Identical calculation using `Math.max`, rounding and `rateLimitScale`. | CERTAIN | Admin rate-limit tests |
| `src/admin/audit.ts:64` ↔ `src/admin/commands/accounts.ts:206` | `sha256` | Identical hash input, encoding and digest expression. | CERTAIN | Audit and account command identifiers |
| `src/admin/commands/accounts.ts:95` ↔ `:123` | Money-command input and target | Seven consecutive matching normalized lines. | CERTAIN | Grant and adjustment command tests |
| `src/attachments/reading/child.ts:52` ↔ `src/attachments/reading/launch.ts:202` | Error-code extraction | Identical normalized 194-character bodies. | CERTAIN | Parent and isolated child execution |
| `src/attachments/making/xlsx.ts:434` ↔ `src/attachments/reading/xlsx.ts:166` | `oneLine` | Identical backslash, tab and newline escaping. | CERTAIN | Workbook generation and reading tests |
| `src/attachments/making/xlsx.ts:419` ↔ `src/attachments/reading/zip.ts:178` | ZIP end-of-central-directory construction | Six matching statements beginning with a 22-byte buffer. | CERTAIN | Workbook output and synthetic ZIP construction |
| `src/attachments/store.ts:52` ↔ `:313` | Quota locking, size check and upload reservation release | Six matching normalized statements. | CERTAIN | Upload and generated-file storage |
| `src/attachments/making/store.ts:19` ↔ `making/table.ts:404` ↔ `src/images/engine.ts:90` ↔ `scripts/calibrate-office.mjs:46` | `isRecord` | Identical object/non-null/non-array test. | CERTAIN | Four validation paths |
| `src/attachments/making/mark.ts:5` ↔ `src/accounts/erase.ts:478` | Regex escaping | Identical replacement expression. | CERTAIN | Document marking and erasure cleanup |
| `src/config.ts:611` ↔ `:641` | Image-engine address validation | Six matching normalized validation lines. | CERTAIN | Generation and edit-engine configuration |
| `src/conversations/system.ts:179` ↔ `:433` | Name-resolution SQL helper | Identical normalized SQL expression. | CERTAIN | Errand and ordinary system notices |
| `src/images/engine.ts:200` ↔ `src/images/gemini.ts:61` | Request timing and timeout setup | Seven matching statements. | CERTAIN | Both image vendor adapters |
| `src/images/engine.ts:271` ↔ `src/images/gemini.ts:100` | Response parser prefix | Eight matching normalized statements in `read`. | CERTAIN | Image decoding and malformed-response tests |
| `src/metering/pool.ts:41` ↔ `:278` | Accumulation of A, B and AB balances | Eight matching statements. The second copy is inside test-only `split`. | CERTAIN | Pool invariant tests |
| `src/metering/tokens.ts:23,26` ↔ `scripts/calibrate-memory.mjs:539–540` | `weight` and `weightOf` | Identical UTF-8 byte weighting and reduction. | CERTAIN | Memory calibration's production comparison |
| `src/metering/prices.ts:46` ↔ `src/metering/tokens.ts:146` | Nonnegative safe-integer check | Identical predicate. | CERTAIN | Metering validation |
| `src/providers/interfaces.ts:204` ↔ `src/providers/model-list.ts:195` | `originOf` | Identical normalized 146-character function bodies. | CERTAIN | Provider origin and model-list matching |
| `src/providers/interfaces.ts:214` ↔ `src/providers/listing-reads.ts:30` ↔ `src/providers/model-list.ts:230` | `addressKey` | Three identical normalized 126-character implementations. | CERTAIN | Provider matching, model-list and listing tests |
| `src/providers/listing-reads.ts:63` ↔ `src/providers/probe.ts:206` | `notOffered` | Identical provider error classification predicate. | CERTAIN | Discovery and probe tests |
| `src/providers/model-list.ts:84` ↔ `src/providers/routes.ts:80` | Provider model schema prefix | Eight matching schema statements. | CERTAIN | Stored model and HTTP input validation |
| `src/providers/hint-index.ts:35` ↔ `src/providers/hints.ts:59` | Optional capability declarations | Matching five-field schema sequence. | CERTAIN | Provider capability validation |
| `src/social/agent-contact-routes.ts:51` ↔ `src/social/friendship-routes.ts:83` | `requireSocial` | Identical enabled-check and refusal body. | CERTAIN | Social endpoint tests |
| `src/auth/auth.ts:193` ↔ `src/messages/read.ts:1137` ↔ `src/social/events.ts:15` | Listener subscription and unsubscribe | Same set-add and closure-delete implementation. | CERTAIN | Event subscriptions |
| `src/accounts/others-routes.ts` and related account reads | Account and quota data retrieval | Common underlying SQL also appears in CLI and account routes. Specific duplicate SQL pairs are listed below. | LIKELY | Account queries |

## 5.2 Duplicate calibration logic

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `scripts/calibrate-judge.mjs:180` ↔ `calibrate-memory.mjs:1292` | `once` / `onceJudge` | Identical normalized 300-character request bodies. | CERTAIN | Judge and memory measurement |
| `calibrate-errands.mjs:1438` ↔ `calibrate-friends.mjs:584` ↔ `calibrate-judge.mjs:222` ↔ `calibrate-memory.mjs:1353` | Four copies of `pool` | Identical 262-character concurrency implementation, including nested workers. | CERTAIN | All four calibration runners |
| `calibrate-errands.mjs:1456` ↔ `calibrate-memory.mjs:767` | `mulberry32` | Identical seeded random-number generator. | CERTAIN | Reproducible sample ordering |
| `calibrate-errands.mjs:1466` ↔ `calibrate-memory.mjs:778` | `shuffled` | Identical shuffle implementation. | CERTAIN | Deterministic benchmark ordering |
| `calibrate-errands.mjs:520` ↔ `calibrate-friends.mjs:280` | Argument parsing | Fifteen matching normalized statements. | CERTAIN | Both command-line interfaces |
| `calibrate-errands.mjs:522`, `calibrate-friends.mjs:282`, `calibrate-judge.mjs:53`, `calibrate-manners.mjs:94`, `calibrate-memory.mjs:851` | Missing-option-value handling | Identical `next` callback body in five scripts. | CERTAIN | Argument parsing and negative tests |
| `calibrate-errands.mjs:777` ↔ `calibrate-friends.mjs:309` | `langOf` | Identical language classification expression. | CERTAIN | Language distributions |
| `calibrate-errands.mjs:1947` ↔ `calibrate-friends.mjs:717` | `sectionOf` | Identical marker and substring lookup. | CERTAIN | Calibration documentation updates |
| `calibrate-errands.mjs:1978` ↔ `calibrate-friends.mjs:732` | `dataOf` | Identical extraction of embedded JSON comments. | CERTAIN | Calibration result history |
| `calibrate-errands.mjs:1408` ↔ `calibrate-memory.mjs:1286` | `secretFree` | Identical normalized error-cleaning logic. | CERTAIN | Calibration error reporting |
| `calibrate-errands.mjs:598` ↔ `calibrate-friends.mjs:308` | `sameKey` | Identical normalization expression. | CERTAIN | Dataset matching |
| `calibrate-errands.mjs:560` ↔ `calibrate-friends.mjs:305` | `readText` | Identical file-existence and line-ending handling. | CERTAIN | Dataset readers |
| `calibrate-errands.mjs:477` ↔ `calibrate-friends.mjs:137` | `hashOf` | Identical hash expression. | CERTAIN | Benchmark integrity checks |
| `calibrate-errands.mjs:597`, `calibrate-friends.mjs:307`, `calibrate-memory.mjs:902` | `isStr` | Identical nonempty-string predicate. | CERTAIN | Sample validation |
| `calibrate-judge.mjs:238` ↔ `calibrate-memory.mjs:1264` | `f2` | Identical numeric rendering. | CERTAIN | Benchmark output |
| `calibrate-memory.mjs:1809–1810` ↔ `:1972–1973` | False-positive and missed-item counting | Identical threshold filtering bodies. | CERTAIN | Two result-reporting modes |
| `calibrate-memory.mjs:1114` ↔ `:1146` | Merge sample validation | Six consecutive matching statements. | CERTAIN | Merge dataset checks |
| `calibrate-memory.mjs:1665` ↔ `:1964` | Score distribution formatting | Seven matching statements. | CERTAIN | Result presentation |
| `calibrate-errands.mjs:1009` ↔ `:1029` | Language distribution validation | Six matching statements. | CERTAIN | Class and language balance checks |
| `src/cli.ts:576–582` ↔ `scripts/memory-stats.mjs:16–24` | Days validation and statistics output | Same 7-day default, 1–366 bounds, error text, `readStats` and `formatStats` operations. | CERTAIN | Two documented invocation methods |

All shortened calibration paths in this table are under `app/service/scripts/`.

## 5.3 Duplicate SQL and wording

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `src/social/blocks.ts:30` ↔ `src/social/friends.ts:41` | Unordered pair-matching SQL | Identical `least`/`greatest` expression. | CERTAIN | Friendship and block queries |
| `src/conversations/store.ts:442` ↔ `src/social/friendships.ts:118` | Conversation creation SQL | Identical insert statement. | CERTAIN | Direct and friendship conversation creation |
| `src/demo.ts:202` ↔ `src/social/agent-contacts.ts:583,888` | Access-bar deletion | Identical SQL literal. | CERTAIN | Demo and social access changes |
| `src/demo.ts:203` ↔ `src/social/friends.ts:137` | Friendship insertion | Identical insert and conflict handling. | CERTAIN | Demo and ordinary friendship creation |
| `src/social/agent-contacts.ts:841` ↔ `src/social/friendships.ts:234` | Contact-pick lookup | Identical SQL literal. | CERTAIN | Social eligibility checks |
| `src/accounts/routes.ts:96` ↔ `src/cli.ts:260` | Reading tier and balance | Identical SQL literal. | CERTAIN | Account API and CLI |
| `src/conversations/store.ts:431` ↔ `src/social/agent-contacts.ts:736` | Social pair lookup | Identical SQL literal. | CERTAIN | Conversation lookup |
| `src/accounts/routes.ts:95` ↔ `src/db.ts:41` | Read-only repeatable-read transaction statement | Identical SQL. | CERTAIN | Read transaction behavior |
| `src/auth/accounts.ts:9`, `src/auth/mailer.ts:94`, `src/site-models.ts:50` | Advisory lock SQL | Identical statement. The lock inputs differ. | CERTAIN | Three independently used locks |
| `src/conversations/groups.ts:373` ↔ `src/social/agent-groups.ts:194` | Conversation title update | Identical SQL. | CERTAIN | Group and Agent-group title updates |
| `src/metering/admit.ts:304` ↔ `src/metering/settle.ts:157` | Usage-record existence check | Identical query. | CERTAIN | Admission and settlement |
| `src/social/agent-contact-routes.ts:189` ↔ `src/social/blocks.ts:63` | Principal kind lookup | Identical query. | CERTAIN | Social routes |
| `src/attachments/pending.ts:45,61,105` ↔ `src/attachments/store.ts:341` | Pending blob deletion | Same SQL in four locations. | CERTAIN | Upload and recovery lifecycle |
| `src/config.ts:164` ↔ `src/site-config.ts:130` | Zero-price validation message | Identical wording for a model offered without points. | CERTAIN | Deployment and admin validation |
| `src/admin/files.ts:38` ↔ `src/web.ts:50` | Permissions policy | Identical camera, microphone and geolocation restriction literal. | CERTAIN | Both web applications |
| `scripts/calibrate-judge.mjs:407` ↔ `calibrate-memory.mjs:2526` | Missing judge configuration message | Identical Chinese wording. | CERTAIN | CLI error messages |
| `scripts/calibrate-group-follow.ts:87` ↔ `calibrate-group-start.ts:165` | Missing judge configuration message | Identical English wording. | CERTAIN | CLI error messages |

The duplication evidence establishes matching logic. It does not establish that every copy should be removed. Isolated execution contexts, benchmark independence and separate API contracts can justify independent copies.

---

# 6. Configuration, environment variables and stale README content

## 6.1 Confirmed configuration findings

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `src/config.ts:806,913` | **`ERRANDS.interimReports` is parsed without an enforcement reader** | Declared and accepted as an integer from 0 to 20, default 3. Zero production reads outside `config.ts`. `errands/store.ts:955` increments interim report counts. The separately configured `lateReports` is actively checked by `errands/engine.ts:772,859`. | CERTAIN | README:5954, `tests/errands-config.test.ts:52,107`, existing deployment JSON, intended report limits |
| `src/config.ts:1601` | Parsed `RESEND_API_KEY` value is discarded by `loadConfig` | No `e.RESEND_API_KEY` consumption. The actual environment variable is read independently at delivery through `site-keys.ts:68,102,173` and `app.ts:1340`. | CERTAIN for redundant parsing | Schema entry only. The environment variable and runtime lookup are live. |
| `src/config.ts:879–885` | Accepted but discarded `ERRANDS.nameQuarantineDays` | Explicit preprocessing removes it before strict validation. | CERTAIN | Old deployment compatibility and configuration tests |
| `src/config.ts:1279–1288` | Accepted old `MEMORY.reviewMessageChars` | Converted to `reviewMessageWeight`, with the new name taking precedence. | UNSURE | Older deployment configuration |
| `src/config.ts:539–540` | `TOOLS.web.perOwnerPerDay`, `sitePerDay` | `removedKey` explicitly refuses them. They cannot enable the historical limit behavior. | CERTAIN | Configuration error messages and negative tests |
| `src/config.ts:894,947–949` | `ERRANDS.askerTurnsPerDay`, `waitsYesAt`, `waitsNoAt`, `settledYesAt` | Explicit removed-key validators. No runtime mode uses these fields. | CERTAIN | Deployment validation and removed-setting tests |
| `src/config.ts:1039` | `FRIENDS.continueAt` | Explicit removed-key validator. Current continuation is a different judgement. | CERTAIN | Negative configuration tests and operator-facing error text |

The explicit rejection validators are live validation behavior. Their historical features are gone, but the validators themselves are not dead code.

## 6.2 Complete top-level environment-option coverage

All 86 distinct environment keys were checked. The table groups keys that share a consumption path.

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `config.ts:1444–1456` | `DATABASE_URL`, `APP_ORIGIN`, `AUTH_SECRET`, `PROVIDER_KEY_SECRET` | Read by database, origin, authentication and provider credential initialization. | CERTAIN — live | Service startup |
| `config.ts:1447–1455` | `ADMIN_ORIGIN`, `ADMIN_AUTH_SECRET` | Consumed through `adminSettings` and the separate admin host/authentication setup. | CERTAIN — live | Admin application |
| `config.ts:1458–1471` | `SITE_MODELS`, `SITE_MODELS_WARN_USD_PER_DAY`, `CATALOG_REFRESH` | Site configuration loading, spend monitoring, catalogue refresh at `app.ts:1500`. | CERTAIN — live | Model availability and monitoring |
| `config.ts:1473–1496` | `FREE_DAILY_POINTS`, `SITE_TIMEZONE`, `AGENT_TIERS` | Accounting, day boundaries and per-tier limits. `agents/store.ts:285` reads the configured tier map. | CERTAIN — live | Account and model limits |
| `config.ts:1498–1506` | `AGENT_MAX_CONCURRENT_RUNS`, `AGENT_MAX_CONCURRENT_OTHERS_RUNS`, `AGENT_RUNS_PER_MINUTE`, `AGENT_OTHERS_RUNS_PER_MINUTE`, `AGENT_CALLER_RUNS_PER_MINUTE` | Admission and rate-limit logic consume all five. | CERTAIN — live | Run admission |
| `config.ts:1511–1518` | `AGENT_RUN_TIMEOUT_MS`, `MODEL_CALL_CEILING_MS` | Reply deadlines and model-call ceilings. | CERTAIN — live | Run timing |
| `config.ts:1520–1526` | `PROVIDER_DEFAULT_CONTEXT_TOKENS`, `PROVIDER_DEFAULT_MAX_OUTPUT_TOKENS`, `REASONING_ALLOWANCE_TOKENS`, `PROVIDER_MAX_CONCURRENT_CALLS` | Model resolution, reasoning allowance calculation and provider call slots. | CERTAIN — live | Provider execution |
| `config.ts:1528–1534` | `AGENT_MAX_RUNS_IN_FLIGHT`, `AGENT_CHAIN_LIMIT`, `AGENT_GROUP_CONTEXT_TOKENS`, `AGENT_TIMERS_POLL_MS` | Worker concurrency, reply chain, group context and timer scheduling. | CERTAIN — live | Runtime workers |
| `config.ts:1536–1542` | `JUDGE`, `LOOK`, `PROACTIVE`, `MEMORY` | Judgement client, look writer, proactive decisions and memory jobs. | CERTAIN — live | Corresponding subsystems |
| `config.ts:1544–1550` | `TOOLS`, `REPLY`, `IMAGES`, `EXTERNAL` | Tool construction, reply handling, image engines and external runtime. | CERTAIN — live | Feature availability |
| `config.ts:1552–1558` | `HOLDS`, `ALLOWANCE`, `WHISPERS`, `SOCIAL` | Admission, balance reminders, whisper expiry and social routing. | CERTAIN — live | Accounting and social behavior |
| `config.ts:1560–1568` | `OTHERS`, `ERRANDS`, `FRIENDS`, `AGENTS`, `LEGAL` | Each configuration object has production consumers. `ERRANDS.interimReports` is the identified unused nested option. | CERTAIN | Social, errands, retries and registration |
| `config.ts:1569–1580` | `BLOB_DIR`, `WEB_DIST`, `ADMIN_DIST`, `PORT`, `HOST` | Storage, web server and admin files. `ADMIN_DIST` is destructured as `root` at `admin/files.ts:68`. | CERTAIN — live | Server and storage startup |
| `config.ts:1580–1590` | `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Five-field check at 2050–2055 and object construction at 2222–2232. | CERTAIN — live | S3 blob store |
| `config.ts:1591–1607` | `REGISTRATION_MODE`, `MAIL_MODE`, `MAIL_FROM`, `MAIL_REPLY_TO`, `MAIL_PER_ADDRESS_HOUR` | Registration, mail settings and sending limits. | CERTAIN — live | Registration and mail |
| `config.ts:1601` | `RESEND_API_KEY` | Live late-bound lookup. Redundant schema parsing described in §6.1. | CERTAIN | Mail fallback key |
| `config.ts:1609–1626` | `CLIENT_IP_HEADER`, `TRUST_PROXY`, `RATE_LIMIT_SCALE` | Address determination, Fastify trust configuration and scaled limits. | CERTAIN — live | HTTP request handling |
| `config.ts:1628–1648` | `ATTACHMENT_MAX_BYTES`, `ATTACHMENT_QUOTA_BYTES`, `ATTACHMENTS_PER_MESSAGE` | Upload limits, quota checks and album route gate at `messages/routes.ts:283`. | CERTAIN — live | Attachments |
| `config.ts:1638–1642` | `CHAT_CHOICES`, `CHAT_CHOICES_HOLLOW`, `CHAT_CHOICES_HOLLOW_AT`, `CHAT_CHOICES_PICK`, `CHAT_CHOICES_PICK_AT` | Reply planning, card routes and `agents/promise.ts:74–75`. | CERTAIN — live | Chat cards and judgement thresholds |
| `config.ts:1646` | `SITE_MODEL_OFFICE` | `agents/port-impl.ts:2879,5164` checks the `"on"` state. | CERTAIN — live | Office generation |
| `config.ts:1650–1662` | `UPLOAD_IDLE_TIMEOUT_MS`, `UPLOAD_TOTAL_TIMEOUT_MS`, `HTTP_CONNECTION_TIMEOUT_MS`, `HTTP_REQUEST_TIMEOUT_MS`, `HTTP_KEEP_ALIVE_TIMEOUT_MS`, `HTTP_BODY_TIMEOUT_MS` | Upload deadlines and server initialization, including cross-validation at 2158–2171. | CERTAIN — live | HTTP lifecycle |
| `config.ts:1664–1674` | `DB_STATEMENT_TIMEOUT_MS`, `DB_ACQUIRE_TIMEOUT_MS`, `SWEEP_INTERVAL_MINUTES`, `SEARCH_STATEMENT_TIMEOUT_MS` | Database options, attachment sweeper and search timeout. | CERTAIN — live | Database and sweeping |
| `config.ts:1678–1684` | `APPLE_TEAM_ID`, `APPLE_BUNDLE_ID`, `APNS_KEY_ID`, `APNS_KEY_P8` | `appleSettings` at 1737–1757, app links and push credentials. | CERTAIN — live | Apple application integration |

## 6.3 Nested configuration and switch reachability

I checked the nested configuration interfaces and schemas against property references, including references in the excluded implementation directories.

| Configuration | Read and activation evidence | Verdict |
|---|---|---|
| `SITE_MODELS[]` | Identity, tier, routing, prices, context, input/output capabilities, reasoning, tools, replacement metadata and audience fields have consumers in site configuration and model resolution. | Live |
| `JUDGE` | Model, channels, channel key names, timeout and daily limit have consumers. The client can be switched on by supplying valid configuration. | Live |
| `LOOK` | Model selection, per-owner/site limits, timeout and output cap are consumed by the look writer. | Live |
| `PROACTIVE` | Follow threshold, debounce, transcript bounds, per-level bases, surcharge controls, quiet thresholds, cap, fuse, hourly limits and judgement share have readers. | Live |
| `TOOLS` | Enabled state, rounds, points, search/file/time limits, result weight and run timeout have readers. | Live |
| `TOOLS.web` | Engine, deployment credentials, base address, model, search mode, prices, concurrency and result limits have readers. `baseUrlProxy` is consumed during validation at `config.ts:544`. | Live |
| `REPLY` | `unkeptPromise`, its threshold and `promptCache` are checked at `agents/port-impl.ts:2718,3414,3587,3705`. | Live |
| `IMAGES` | Generation, editing, pricing, input costs, timing and breaker configuration have readers. A valid engine and price are required for usable generation. | Live |
| `EXTERNAL.enabled` | Activates external runtime. Existing external records also cause runtime installation through `externalWanted`. | Reachable |
| `EXTERNAL.download` | `connectorHandedOut` at `config.ts:602` requires enabled and download. Both the web server and model routes consume it. | Reachable |
| `EXTERNAL.cloud` | Nonempty product selection registers cloud handling at `app.ts:1443`. | Reachable |
| `HOLDS.maxOpenShare` | Consumed by metering admission. | Live |
| `ALLOWANCE.warnAt` | Consumed by metering reminders. | Live |
| `WHISPERS.elsewhereTtlHours` | Consumed by whisper expiry. | Live |
| `SOCIAL.enabled` | Controls social availability and related features. Default false can be overridden. | Reachable |
| `OTHERS` | Points, judgement poll interval, owners per poll, card lifetime, request lifetime and cooldown all have readers. | Live |
| `ERRANDS` | Switches, owner restrictions, turns, durations, daily limits, shares, note controls, search limits, outputs, late reports, routing thresholds, continuation threshold, sweep and judgement controls have readers. | Live except `interimReports` |
| `FRIENDS.groups` | Requires social availability. `social/agent-groups.ts:305` and `agents/friends/worker.ts:104,127` consume it. | Reachable |
| `FRIENDS.groupTalk` | Supports off, observe and on. Current group decision logic checks both active modes. | Reachable |
| `FRIENDS.groupStart` | Supports on when `groupStartAt` is configured. Validation at `config.ts:2145` rejects on without a threshold. | Reachable |
| `FRIENDS.continues` | Consumed at `agents/friends/continue.ts:368`; default true. | Reachable |
| Other `FRIENDS` fields | Decision cutoffs, share, fuse, delays, start timing, lease interval, judgement limits and polling all have readers. | Live |
| `AGENTS.autoRetryDelaysMs` | Consumed by retry execution. | Live |
| `LEGAL.required` | Registration and acceptance enforcement. | Reachable |
| `MEMORY` | Room sizes, review windows, thresholds, capture limits, catch-up, hearsay, dream scheduling, judgement limits, merging, write gates, passage, allowance, changes and summaries have readers. | Live |
| `MEMORY.learn` | Used-note marking, digest, tester list, freshness, manner mode and judgement thresholds have consumers. Disabled defaults can be overridden. | Reachable |
| `CATALOG_REFRESH` | Enables the refresh worker and controls scheduling. | Reachable |
| `CHAT_CHOICES_HOLLOW`, `CHAT_CHOICES_PICK` | Off/observe/on accepted at `config.ts:1424`. Operational checks require card eligibility. | Reachable |
| `ATTACHMENTS_PER_MESSAGE` | Both `1` and `10` are accepted at lines 1634–1637. Album route checks the configured value. | Reachable |

I found no evidence that another parsed boolean switch is permanently incapable of activation through configuration. The hard-coded external feature restrictions are separate from this environment configuration and are covered in §3.

## 6.4 README and deployment discrepancies

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `app/deploy/README.md:61` | Invalid invite creation example | The command omits `--reason`. `src/cli.ts:93` requires that argument. Lines 113–116 also require an operator sign-in through `ADMIN_ORIGIN`. The shown Docker invocation provides no interactive stdin. | CERTAIN | Deployment instructions and operator onboarding |
| `app/deploy/README.md:91` | Documents `ERRANDS.intentAt` as 0.40 | `config.ts:929` sets 0.50. Service README:5984 agrees with the code. | CERTAIN | Deployment configuration reference |
| `app/deploy/README.md:91` | Says remaining errand thresholds are null | `continuesAt` defaults to 0.95 at `config.ts:944`. | CERTAIN | Deployment reference and service configuration documentation |
| `app/deploy/README.md:105–106` | Claims `RESEND_API_KEY` is required at startup | `config.ts:2033–2040` requires `MAIL_FROM` for resend mode. The key may come from the back office. Service README:673 explicitly describes this change. | CERTAIN | Deployment instructions |
| `app/deploy/README.md:105` | Describes refused credentials as ordinary increasing-backoff failures | `auth/mail-sender.ts:115,217–223` treats 401/403 separately. A five-minute probe pause and key-change handling exist. | CERTAIN | Mail incident documentation |
| `app/deploy/README.md:122` | Claims provider context defaults to 16,000 | `config.ts:1519–1520` preserves absence. `models/resolve.ts:222` uses the current catalogue fallback. README:195–198 describes the lower quartile calculation. | CERTAIN | Deployment reference |
| `app/deploy/README.md:79` | Incomplete list of prohibited service environment names for site models | Current `SERVICE_SECRET_VARIABLES` at `config.ts:64` also includes mail, Apple, admin-auth and database-driver credentials. | CERTAIN | Configuration documentation |
| `README.md:153–154` | Incomplete description of service-reserved variable names | The list omits `ADMIN_AUTH_SECRET` and `PGPASSWORD`, both present in `config.ts:64`. | CERTAIN | Service configuration reference |
| `README.md:8905–8907` | Older reserved-variable list for judge channels | Current shared list also contains `APNS_KEY_P8`, `ADMIN_AUTH_SECRET`, `PGPASSWORD`. | CERTAIN | Judgement configuration documentation |
| `README.md:5954` | Promises an independently enforced interim-report cap | `ERRANDS.interimReports` has no production consumer. The adjacent late-report cap is implemented separately. | CERTAIN | Errand behavior documentation and configuration tests |
| `README.md:5984–5991` | Errand threshold list omits `continuesAt` | The setting is present at `config.ts:848,944` and used at `errands/judge.ts:427`. | CERTAIN | Configuration reference |
| `README.md:8972`, `src/config.ts:1235` | References `calibration/used-marks.jsonl` as the activation benchmark | That file is absent from the tracked repository. Only design documentation also mentions it. | CERTAIN as a missing tracked asset | Learned-note acceptance criteria and benchmark provenance |
| `README.md:1217–1220` | Describes the operation-bound factor proof | The migration and tests exist. No current application SQL uses the proof columns. | LIKELY as stale operational description | Admin money migration documentation |
| `README.md:1232 onward` | Describes incident switch storage | The table exists in migration 118 and tests. No current service code loads or modifies it. | LIKELY as stale operational description | Admin incident procedures |

### Documented variables checked outside `config.ts`

| Variable | Evidence | Verdict |
|---|---|---|
| `TEST_DATABASE_URL` | Test harness configuration | Live outside production config |
| `DEMO_PASSWORD` | `src/cli.ts:280–287` | Live CLI setting |
| `NODE_ENV` | CLI migration handling at line 86 and `migrate.ts:259` | Live |
| `JUDGE_URL`, `JUDGE_KEY`, `JUDGE_MODEL` | Standalone calibration scripts | Live script settings |
| `GITHUB_TOKEN` | Catalogue update workflow documentation and workflow | Live CI setting |
| Model and judge key names, including example aliases | Looked up indirectly from configured `apiKeyEnv` values | Dynamic configuration |
| `WEB_SEARCH_API_KEY`, `WEB_SEARCH_DEEPSEEK_API_KEY` | Fixed search engine variables and configuration validation | Live |

I found no additional confirmed instance of a documented operational environment variable that lacks both a parser and a direct or indirect reader.

---

# 7. Tests that exercise nothing live

The assigned area excludes `app/service/tests`. I inspected those files as evidence for source reachability and found the following directly relevant cases.

## 7.1 Skipped or expected-failure tests

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `tests/zz-probe-max.test.ts:1–6` | Throwaway skipped provider-reasoning probe | Its comment explicitly says it is to be deleted. The entire test body is `() => {}` and the test is skipped. | CERTAIN | This six-line file only |
| `tests/external/errands-m2.test.ts:203–208` | Skipped external initiator step scenario | Explicit `it.skip`. Comment says the external initiator step is outside V1. `EXTERNAL_MAY_ASK` remains false. | UNSURE | Deferred external errand acceptance specification |
| `tests/errands-m2-r1.test.ts:2099` | Expected-failure specification | `test.fails` remains attached to a transaction ordering scenario. | UNSURE | Regression specification for excluded errand code |
| `tests/errands-m2-r5.test.ts:1111` | Expected-failure specification | `test.fails` remains attached to final-report behavior. | UNSURE | Regression specification for excluded errand code |
| `tests/reply-history.test.ts:164` | Expected-failure group history specification | `it.fails` remains. The nearby comments describe the outstanding group behavior. | UNSURE | Reply-history regression specification |

The `skipIf` and `runIf` pairs in `tests/reading-launch.test.ts:271,277` are platform-specific tests. The complementary memory-mode cases in `proactive-decide.test.ts:519,526` are also intentional.

## 7.2 Tests whose subjects lack a production caller

| Path | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `tests/external/wire.test.ts` | Direct processor-change and external-line helper tests | Only test caller of `discloseProcessor` and `externalLines`. | CERTAIN | Corresponding assertions and dormant feature specification |
| `tests/money-pool.test.ts` | Standalone `round()` and `split()` tests | Both subjects lack a production caller. | CERTAIN | Mathematical and historical accounting checks |
| `tests/money-pool.test.ts:246,377` | Alternative Q4 forgiveness policy | Tests pass true. Production policy is fixed false. | CERTAIN | Alternative policy coverage |
| `tests/external/run-token.test.ts:352–353,387–388` | Successful external media handling | Tests inject profiles with capabilities absent from all production profiles. | CERTAIN | External MCP media contract |
| `tests/external/run-token.test.ts:218,433–449` | External `ask_agent` success | Tests directly construct an eligible `mayAsk` run. Normal production admission cannot currently create one. | CERTAIN | Future external ask behavior |
| `tests/errands-config.test.ts:52,107` | `interimReports` configuration | Tests confirm defaults and ranges, while no implementation consumes the setting. | CERTAIN | Configuration assertions |
| `tests/migration-118-admin-disable.test.ts:60–67,86–87,105–109` | Incident switches | Tests exercise schema constraints and rollback for a table without application consumers. | CERTAIN | Migration contract |
| `tests/migration-115-admin-money.test.ts:31–55` | Operator proof fields | Exercises migration behavior for fields without current runtime SQL consumers. | CERTAIN | Migration contract |
| `tests/external/agents-migration.test.ts:156–157,184` | `external_wakes` | Tests only insert and check schema uniqueness/existence. | CERTAIN | Migration 103 contract |

A test can remain valuable as a migration contract or future-feature specification even when the implementation has no production consumer. The empty `zz-probe-max` file is the unambiguous deletion candidate in this category.

---

# 8. Dependencies without a tracked importer

## 8.1 Runtime dependencies

All **23 runtime dependencies** have tracked importers.

| Path | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `package.json` | `@ai-sdk/anthropic`, `@ai-sdk/google`, `@ai-sdk/openai`, `ai` | `src/models/gateway.ts` | CERTAIN — live | Model gateway |
| `package.json` | `@aws-sdk/client-s3`, `@aws-sdk/lib-storage` | `src/attachments/blob.ts` | CERTAIN — live | S3 storage |
| `package.json` | `@fastify/multipart` | `src/attachments/routes.ts` | CERTAIN — live | Uploads |
| `package.json` | `@fastify/rate-limit` | `src/app.ts` | CERTAIN — live | Rate limiting |
| `package.json` | `@fastify/static` | `src/admin/files.ts`, `src/web.ts` | CERTAIN — live | Static serving |
| `package.json` | `@fastify/websocket` | `src/sync/hub.ts`, `src/sync/ws.ts` | CERTAIN — live | Realtime transport |
| `package.json` | `better-auth` | `src/admin/auth.ts`, `src/admin/sessions.ts`, `src/auth/auth.ts` | CERTAIN — live | Authentication |
| `package.json` | `chardet` | `src/attachments/reading/text.ts` | CERTAIN — live | Text decoding |
| `package.json` | `docx` | `src/attachments/making/docx.ts` | CERTAIN — live | Document generation |
| `package.json` | `dotenv` | `src/cli.ts`, `src/server.ts` | CERTAIN — live | Startup loading |
| `package.json` | `fastify`, `fastify-type-provider-zod` | Service application and HTTP route modules | CERTAIN — live | HTTP server |
| `package.json` | `file-type` | `src/attachments/sniff.ts` | CERTAIN — live | Attachment identification |
| `package.json` | `node-pg-migrate` | `src/migrate.ts:1` | CERTAIN — live | Migration runner |
| `package.json` | `pdfkit` | `src/attachments/making/pdf.ts` | CERTAIN — live | PDF generation |
| `package.json` | `pg` | Database initialization, administration and scripts | CERTAIN — live | PostgreSQL access |
| `package.json` | `sharp` | `src/attachments/reencode.ts`, `src/images/fit.ts` and other image paths | CERTAIN — live | Image processing |
| `package.json` | `undici` | `src/providers/guard.ts` | CERTAIN — live | Provider HTTP transport |
| `package.json` | `zod` | Configuration and schema modules | CERTAIN — live | Validation |

## 8.2 Development dependencies

| Path | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `package.json` | `@types/node` | `tsconfig.json` explicitly selects Node types. | CERTAIN — live | Type checking |
| `package.json` | `@types/pg` | Supplies types for `pg` consumers. | CERTAIN — live | Database type checking |
| `package.json` | `@types/ws` | Supplies types for WebSocket consumers. | CERTAIN — live | WebSocket type checking |
| `package.json` | `tsx` | Package commands and calibration script registration. | CERTAIN — live | Development and auxiliary scripts |
| `package.json` | `typescript` | Build and typecheck commands use `tsc`. | CERTAIN — live | Compilation |
| `package.json` | `vitest` | Test configuration and test modules. | CERTAIN — live | Test execution |
| `package.json` | `ws` | Imported by WebSocket tests and referenced by the external connector socket implementation. | CERTAIN — live | WebSocket tests and declarations |

**Unused dependency candidates: zero.**

A literal-import-only scan would incorrectly flag the three declaration packages and the TypeScript compiler.

---

# Top 15 safest removals by size

Ranked by approximate removable physical lines, including directly associated comments and imports where applicable. These candidates exclude database changes, historical datasets, unfinished feature implementations, financial behavior and useful test-only helpers.

| Rank | Path | Removal | Approx. lines | Certainty |
|---:|---|---|---:|---|
| 1 | `src/providers/store.ts:2–44` | Eleven unused import bindings | 10 full lines + one specifier | CERTAIN |
| 2 | `src/site-models.ts:1,65–73` | `siteModelRef`, its documentation and sole crypto import | 10 | CERTAIN |
| 3 | `tests/zz-probe-max.test.ts` | Entire explicitly disposable skipped test | 6 | CERTAIN |
| 4 | `src/accounts/erase.ts:636–640` | `isErased` and unused type import | 5 | CERTAIN |
| 5 | `src/messages/read.ts:1153–1156` | `onRead` wrapper and unused type import | 4 | CERTAIN |
| 6 | `src/providers/store.ts:62,66–67,70` | Four unconsumed forwarding exports | 4 | CERTAIN |
| 7 | `src/providers/interfaces.ts:14,16–17` | Forwarded `Protocol` and unused `ProtocolSet` | 3 | CERTAIN |
| 8 | `src/messages/model.ts:329–330,356` | `CoverageState`, `AlbumCoverage` and associated description | 3 | CERTAIN |
| 9 | `src/attachments/making/decimal.ts:63–64` | `isZero`, `equal` | 2 | CERTAIN |
| 10 | `src/images/settings.ts:97–98` | `ImagesOf` and unused type import | 2 | CERTAIN |
| 11 | `src/site-trials.ts:306–307` | `knownVendor` and its sole `siteVendors` import | 2 | CERTAIN |
| 12 | `src/attachments/making/table.ts:344` | `TEXTUAL` | 1 | CERTAIN |
| 13 | `src/attachments/making/table.ts:68` | Unused `DIGITS_MAX` forwarding export | 1 | CERTAIN |
| 14 | `src/sync/read.ts:124` | Unused `SyncPrincipal` forwarding export | 1 | CERTAIN |
| 15 | `src/config.ts:943` | Obsolete continuation-gate comment | 1 | CERTAIN |

Rank 3 is outside the assigned implementation directories and is included because it is a direct, explicitly disposable test artifact associated with the audited provider behavior.

## What I did not get to

- **Database contents.** No verification of historical row populations, active legacy wallet settlements, actual table sizes or whether any operational tooling outside the repository consumes the candidate columns.
- **Live deployment configuration.** No environment files, secrets, deployed environment variables or administrative settings were inspected. Compatibility aliases may still be needed by an existing installation.
- **Runtime coverage.** No Vitest execution, application startup, database migration, model call, calibration measurement or Docker build. Findings are static.
- **Excluded implementation areas.** `agents`, `errands`, `memory`, `models`, `judge` and `whispers` were consulted for references, writers and feature-gate evidence only. Their own dead-code inventories were not undertaken.
- **External consumers.** The export inventory establishes tracked repository usage. It cannot establish whether an independent operator script imports internal modules from outside this checkout.
- **Semantic equivalence of every duplicate.** The duplicate inventory covers matching normalized function bodies, repeated implementation blocks and significant matching literals. Logically equivalent algorithms written in substantially different forms may remain.
- **Complete historical acceptance evidence.** Calibration data with no present consumer may remain necessary for reproducing past decisions. Those files are deliberately separated from the safest removals.

No files were edited or created.

