# Stale and abandoned code audit — outside `app/`

**Scope:** 688 eligible tracked files outside `app/`, including 493 documentation and evidence files, 53 spike files, 40 scripts, both GitHub workflows, the legacy root application and its deployment files.

**Revision:** The checkout advanced from `39fc9a72` to `c908ee844ec91982bf1b8eabd7fd6d5fb5a864d1` during inspection. All four changed files were inside `app/service/`. I checked those changes for new references. The audited area remained unchanged.

**Method:** Git tracked-file inventory, Git blob identity and size comparison, `rg`, static syntax-tree analysis of 125 JavaScript/TypeScript source files, import and re-export tracing, test references, configuration readers, and comparison against current application sources. No files edited, packages installed, tests executed or databases accessed.

### Certainty

- **CERTAIN** — Direct static evidence establishes the particular finding.
- **LIKELY** — Strong evidence, with a possible manual, external or configuration-dependent use.
- **UNSURE** — A specific discrepancy exists, but the available evidence cannot establish abandonment.

For exported symbols, certainty concerns **the export or identified usage**, not necessarily the underlying implementation.

### Path abbreviations

| Abbreviation | Path |
|---|---|
| `BENCH/` | `scripts/dev/bench/` |
| `LIVE/` | `scripts/dev/live/` |
| `SPIKE/` | `spikes/base-gate/` |
| `UI/` | `spikes/base-gate/ui-live/src/` |
| `DESIGN/` | `docs/design/` |
| `SERVICE/` | `app/service/src/` |

## 1. Files nothing imports or runs

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `SPIKE/core/results.json` | Generated test output committed beside its generator, 6,534 bytes | Identical Git blob to `SPIKE/results/c-core-results.json`. `core/gate-test.mjs:294` writes the former. The README at line 115 references the latter. No reader of the generated copy found. | CERTAIN | Generated output only. Preserve the referenced evidence copy. |
| `BENCH/picture-ask-variants-4.json` | Redundant benchmark input, 603 bytes | Its only variant is structurally identical to the second variant in `picture-ask-variants-3.json:7–11`. Zero filename references elsewhere. | LIKELY | Manual `--variants` invocations selecting that single candidate. |
| `BENCH/picture-ask-variants-2.json` | Standalone experimental input, 1,476 bytes | Zero tracked references to its filename. The default benchmark and test load `picture-ask-variants.json`. Arbitrary input paths remain supported at `picture-ask.mjs:29–42`. | UNSURE | Reproduction of the required-field experiments. |
| `BENCH/picture-ask-variants-3.json` | Standalone experimental input, 1,246 bytes | Zero tracked filename references. Its turn-back experiment is described in `DESIGN/2026-12-09-pictures-see-pictures.md:112–135`. | UNSURE | Historical benchmark reproduction, including the variant duplicated in file 4. |
| `public/fonts/fonts.css:1` | Empty stylesheet containing only a comment | No font declarations or CSS rules. Its sole runtime reference is `src/styles.css:1`. `DESIGN.md:179` explicitly acknowledges the absence of fonts. | CERTAIN | Remove its stylesheet import together with the file. Documentation explicitly references it. |
| `SPIKE/ui-live/` | Incomplete standalone prototype, 35 files, 5,557,868 bytes | **24 unresolved static imports across 20 files** target `src/data/identities.js` and `src/data/seed.js`. Neither file is tracked. Root `.gitignore:11` ignores `data/`. Both the mock and live application paths import these modules. | CERTAIN — incomplete checkout | Prototype source, two backend adapters, assets, local package and lockfile. Historical reproduction instructions in `SPIKE/README.md:55–60,82–88`. |
| `SPIKE/ui-live/package.json:8` | Build step for an absent preparation script | `scripts/prepare-sites-build.mjs` does not exist anywhere in that package. | CERTAIN | Prototype build command. |
| `SPIKE/ui-live/package.json:10–11` | Test commands for an absent test directory | Neither `tests/sites-worker.test.mjs` nor any `tests/*.test.mjs` exists in the prototype. | CERTAIN | Prototype package scripts only. |
| `.work-ref/provider-model-defaults.md:29` | Standalone investigation record with an unavailable reproduction command | Zero references to the document filename. Its prescribed `../../.work-ref/audit-levels.mjs` is absent from tracked files. The document explicitly identifies its historical commit. | CERTAIN — missing reproduction dependency | Historical investigation record. Its underlying measurements cannot be reproduced using that command from the tracked checkout. |

### Prototype assets

These three large assets belong exclusively to the incomplete spike application within the audited area. They have real source references.

| Path | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `SPIKE/ui-live/public/assets/cafe.png` | 2,719,615-byte simulated attachment | `UI/pages/Composer.jsx:98` supplies its URL when simulating an image message. No current application reference found. | LIKELY — obsolete outside prototype | Prototype image simulation. |
| `SPIKE/ui-live/public/assets/identities.png` | 1,797,737-byte avatar atlas | `UI/ui/primitives.jsx:8` loads it. No current production asset using this file found. | LIKELY — obsolete outside prototype | Prototype avatar rendering. |
| `SPIKE/ui-live/public/assets/agent-family-mark-v2.png` | 676,552-byte duplicated brand asset | Identical Git blob to `app/web/public/assets/agent-family-mark-v2.png`. Prototype `index.html` and `UI/ui/primitives.jsx:36` still reference their local copy. | CERTAIN — duplicate content | Prototype branding and favicon. Preserve the current application's copy. |

### Unreferenced standalone HTML documents

These documents have zero tracked references to their filenames. Each can be opened directly, so the reference count alone is insufficient evidence for deletion.

| Path | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `docs/brand/logo-color-tool.html` | 908,284-byte standalone logo tool | Zero filename references, outside all application build entries. | UNSURE | Manual brand work. |
| `docs/acceptance/brand/link-rows.html` | 50,368-byte presentation | Zero filename references. | UNSURE | Historical brand acceptance. |
| `docs/acceptance/brand/mail-preview.html` | 12,761-byte email preview | Zero filename references. | UNSURE | Historical email presentation. |
| `DESIGN/2026-12-07-interaction-maps.html` | Standalone interaction diagram | Zero filename references. | UNSURE | Design review material. |
| `DESIGN/2026-12-13-chat-compact-motion.html` | Standalone motion demonstration | Zero filename references. | UNSURE | Design review material. |
| `DESIGN/2026-12-16-message-rows.html` | Standalone message-row prototype | Zero filename references. | UNSURE | Design review material. |
| `DESIGN/2026-12-18-display-cards.html` | Standalone card prototype | Zero filename references. | UNSURE | Design review material. |

### Important exclusion — legacy root application

The following portions are explicitly retired from active product development by `README.md:7,47`, but still have executable entry points.

| Path | Evidence of continued use | Removal impact |
|---|---|---|
| `server/`, `shared/`, `src/`, `index.html` | Root `package.json:8–14`, `tsup.config.ts:3–9`, `Dockerfile:7,22`. | Entire legacy application. |
| `scripts/{setup,backup,restore,reset-password}.ts` | Root package scripts at lines 15–18 and 21–24. | Legacy administrative operations and production bundles. |
| `deploy/element/`, `deploy/synapse/`, `.railway/` | Deployment Dockerfiles, configuration and `deploy/README.md`. | Legacy Matrix deployment. |
| `Start-Agent-Family.cmd`, `Start-Agent-Family.ps1`, `Stop-Agent-Family.ps1` | Direct launch scripts. The start script records the PID consumed by the stop script. | Manual Windows operation. |
| `tests/`, `playwright.config.ts`, `vitest.config.ts` | `.github/workflows/ci.yml:264–278` explicitly builds and tests the root project. | Legacy CI and regression coverage. |

I would classify the entire subsystem as **retired but still wired**, with insufficient evidence for safe wholesale deletion. Whether it still has an external deployment was outside this audit.

## 2. Exported symbols without external production users

### 2.1 Entire declarations with no runtime consumer

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `shared/family.ts:380–403` | `FAMILY_ROUTES` | Zero references outside its declaration, including tests. Actual routes are independently registered at `server/family-routes.ts:115–225`. | CERTAIN | Constant only. No migration or route-handler dependency. |
| `LIVE/ext-errands-lib.mjs:306–307` | `offersOf` | Zero callers or imports. Current scenario code uses `launchesOf` at lines 603, 658, 678, 699 and 730 of the runner. | CERTAIN | Helper and its description. |
| `BENCH/picture-ask-build.mjs:140` | `DATA` | Zero imports or dynamic destructuring references. The benchmark imports only `buildRequest`, `numberOf` and `requestBody` at line 52. | CERTAIN | Exported object only. Its constituent IDs remain live. |
| `BENCH/picture-ask-build.mjs:40` | `SHIPPED.toolName` | Test consumers read `SHIPPED.spec` and `SHIPPED.drawRules`. No `SHIPPED.toolName` access found. | CERTAIN | One object property. |
| `server/budget.ts:105–117` | `reserveCall` | Used only by tests through `server/orchestrator.ts:90` and `tests/core.test.ts:871`. Production uses `reserveRunBudget` at `orchestrator.ts:150`. | CERTAIN | Re-export and the specific budget assertion. Preserve the live budget implementation and remaining test. |
| `server/orchestrator.ts:91–97` | `selectedAgents` | Used only by `tests/core.test.ts:764–768`. Production calls `planExecution` directly at line 123. | CERTAIN | Exact-mention test coverage at `tests/core.test.ts:759–769`. |
| `server/unified-auth.ts:382–385` | `unifiedAuthPaths` | Used only by `tests/unified-auth.test.ts:364`. Runtime uses `unifiedAuthRoute` at `server/app.ts:233,331`. | CERTAIN | Discovery metadata assertion. The route allowlist remains live. |
| `LIVE/picture-scenarios-lib.mjs:166` | `decodePng` | Used only by `picture-scenarios.test.mjs:91,101,113`. No live runner import. | CERTAIN | Synthetic-image validation tests. |
| `LIVE/picture-scenarios-lib.mjs:246` | `dominantColour` | Used only by `picture-scenarios.test.mjs:101`. | CERTAIN | Generated-picture differentiation test. |

The last two are intentional test utilities. Their export usage is test-only, but their tests still validate live fixture-generation behavior.

### 2.2 Exported declarations used only inside their own module

For every row below, the static import graph found **zero other tracked module consumers for the listed export**. The underlying declaration has internal uses and should be retained if only the unused export is being removed.

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `scripts/backup-lib.ts:34,51` | `BackupLimits`, `isAllowedMatrixPath` | Internal restore signature and validation at 197, 218, 268. | CERTAIN | Export modifiers only. |
| `scripts/notices-service.mjs:17` | `servicePackages` | Internally used to construct service notices and licenses. Generator imports the other two functions. | CERTAIN | Export only. |
| `BENCH/picture-ask-lib.mjs:16,52` | `CASES`, `DEFAULT_N` | Consumed by the local case selector and argument parser. | CERTAIN | Exports only. |
| `BENCH/picture-foreign.mjs:42` | `stateOf` | Used by its own request builder at line 45. This file is itself a CLI. | CERTAIN | Export only. |
| `LIVE/connector-tap.mjs:35` | `record` | Called internally at 42 and 63. Wrapper imports `noteFrame`, not `record`. | CERTAIN | Export only. |
| `LIVE/ext-errands-lib.mjs:22,117,160,177` | `POINTS_PER_USD`, `CONNECTOR_LINES`, `pointsOf`, `scanCanaries` | Local arithmetic, connector-line recognition and observation processing. | CERTAIN | Exports only. |
| `LIVE/picture-scenarios-lib.mjs:49,105,142,145` | `DEFAULTS`, `withDependencies`, `PNG_SIGNATURE`, `encodePng` | Used locally by scenario selection and picture generation. | CERTAIN | Exports only. |
| `scripts/dev/test-slots.mjs:35` | `machineSlots` | Local slot allocation uses it. No external importer. | CERTAIN | Export only. |
| `server/app.ts:103,143` | `sessionFor`, `roomAccess` | Internal request and room handlers. | CERTAIN | Exports only. |
| `server/db.ts:273` | `runFrom` | Used by `.map(runFrom)` at line 304. | CERTAIN | Export only. |
| `server/family-routes.ts:42` | `FamilyRouteDeps` | Internal registration function parameter type. | CERTAIN | Type export only. |
| `server/family-store.ts:287` | `isWorkspaceMember` | Local membership checks. | CERTAIN | Export only. |
| `server/projects.ts:33` | `fileChangeSchema` | Consumed by its own proposal validation. | CERTAIN | Export only. |
| `server/providers.ts:9,33,50` | `ProviderKind`, `ensureDefaultProvider`, `familyFor` | Internal provider declarations and model-list creation. | CERTAIN | Exports only. |
| `server/social-store.ts:42` | `blocked` | Local relationship checks. Other files' similarly named variables are unrelated. | CERTAIN | Export only. |
| `server/unified-auth.ts:23–26` | `UNIFIED_LOGIN_PAGE`, `OIDC_PROVIDER_SCOPES`, `MATRIX_LOCALPART_CLAIM` | Only local auth configuration reads them. | CERTAIN | Exports only. |
| `server/unified-auth.ts:44,178` | `MatrixAccountLookup`, `hashClientSecret` | Internal settings and registration code. | CERTAIN | Exports only. |
| `server/unified-auth.ts:356,363` | `UnifiedAuthRoute`, `UNIFIED_AUTH_ROUTES` | Internal allowlist and route matcher. | CERTAIN | Exports only. |
| `shared/family.ts:37,131,148,184` | `FamilyCapabilities`, `FamilyFriendshipStatus`, `FamilyGroupKind`, `FamilyGroupActions` | Referenced through other types declared in the same file. | CERTAIN | Type exports only. |
| `shared/types.ts:12` | `DiscussionTurn` | Used by another local type. | CERTAIN | Type export only. |
| `UI/live/LiveStore.jsx:33` | `LiveStoreProvider` | Instantiated only inside the same file. | CERTAIN | Export only. |
| `UI/state/selectors.js:270` | `TASK_LIVE` | Internal task selectors. | CERTAIN | Export only. |
| `UI/ui/primitives.jsx:10,40` | `cellStyle`, `GroupAvatar` | Used by local avatar rendering. | CERTAIN | Exports only. |

### 2.3 Exports whose only external consumers are tests

These declarations also perform live work internally. Their **external visibility** is test-only.

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `scripts/backup-lib.ts:28` | `BACKUP_LIMITS` | Used only by tests outside its file, `tests/backup.test.ts:8,255`. | CERTAIN | Backup limit tests. |
| `BENCH/picture-ask-build.mjs:40` | `SHIPPED` | Used only by `picture-ask.test.mjs:29,179–183,222–237`. | CERTAIN | Shipped-spec comparisons. |
| `BENCH/picture-ask-lib.mjs:47,120,154,225,293` | `CASE_IDS`, `isOneSentence`, `applyEdit`, `looksLikeQuestion`, `cell` | Only `picture-ask.test.mjs` imports these names externally. | CERTAIN | Bench unit tests. |
| `LIVE/ext-errands-lib.mjs:7,18,20,24,271` | `SCENARIOS`, `REPLY_MS`, `END_SLACK_MS`, `DEFAULTS`, `combine` | Only `ext-errands.test.mjs` imports these names externally. | CERTAIN | Verdict, deadline and CLI tests. |
| `LIVE/picture-scenarios-lib.mjs:19,41,127,208,235,285` | `SCENARIOS`, `SCENARIO_IDS`, `crc32`, `PICTURES`, `PICTURE_SIZE`, `looksLikeQuestion` | Only `picture-scenarios.test.mjs` imports these externally. | CERTAIN | Scenario and PNG tests. |
| `scripts/dev/test-databases.mjs:11` and `.d.mts:2` | `assertTestDatabaseName` | Consumers are `test-databases.test.mjs` and `app/service/tests/helpers/env.ts:3,16,28`. | CERTAIN | Service test database safeguards. **Retain this test infrastructure.** |
| `scripts/dev/test-slots.mjs:79,91,99` | `slotState`, `reclaim`, `confirm` | Only `test-slots.test.mjs` imports these externally. | CERTAIN | Slot-allocation tests. |
| `server/chat-agents.ts:82,313,328,363` | `ownerCanRun`, `reserveChatCall`, `eligibleAgentMessage`, `publishAgentReply` | External consumers limited to `tests/social.test.ts`. | CERTAIN | Legacy social tests. |
| `server/context.ts:6` | `CONTEXT_LIMIT` | External consumers limited to `tests/core.test.ts`, `tests/free-discussion.test.ts`. | CERTAIN | Context-budget tests. |
| `server/matrix-account.ts:52` | `registrationMac` | Externally consumed only in `tests/matrix-account.test.ts`. | CERTAIN | Matrix registration tests. |
| `server/projects.ts:6` | `safeProjectPath` | Externally consumed only in `tests/core.test.ts`. | CERTAIN | Project-path tests. |
| `server/providers.ts:10` | `validateEndpoint` | Externally consumed only in `tests/core.test.ts`. | CERTAIN | Provider validation tests. |
| `server/unified-auth.ts:31,48,133,453` | `UnifiedAuthSettings`, `UnifiedAuthConfigError`, `matrixIdentityClaims`, `isAllowedRedirect` | External imports limited to `tests/unified-auth.test.ts`. | CERTAIN | Unified-auth tests. |

### 2.4 Unused re-exports and imports

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `server/family-routes.ts:233–234` | Re-exports `setFamilyCancelHook`, `FamilyError` | Zero consumers through this module. Their underlying declarations and local imports remain used. | CERTAIN | Two re-export entries. |
| `server/family-routes.ts:230–232` | Re-exports `familyRoomAccess`, `assertFamilyRunAllowed`, `familyRoomPolicy` | Only `tests/family.test.ts:17–20` imports them here. Runtime modules import directly from `family-store.ts`. | CERTAIN | Family test imports. |
| `server/orchestrator.ts:90` | `reserveCall` re-export | Only `tests/core.test.ts:195,871` consumes it. | CERTAIN | Test-only administrative budget wrapper. |
| `UI/icons.js:3–4,6,11,16–19,23,27,29,44,46–47,51` | 15 unused icon re-exports | Zero importers for `ArrowLeft`, `ArrowLeftRight`, `Ban`, `ChevronRight`, `CircleX`, `Clock`, `Copy`, `Download`, `Folder`, `Layers`, `LogOut`, `Sparkles`, `Target`, `User`, `Zap`. | CERTAIN | Icon barrel entries only. |
| `UI/icons.js:9` | `ChevronDown` | Sole importer is `UI/pages/ChatView.jsx:30`, where the binding is never referenced. | CERTAIN | Barrel entry and unused import. |
| `server/app.ts:18,63` | `FastifyReply`, `resumeQueuedLineEvents` | Each occurs only in its import in this module. `server/index.ts:3,8` performs the actual resume operation. | CERTAIN | Two import specifiers. |
| `src/App.tsx:23` | `Globe` | No identifier use after import. | CERTAIN | Import only. |
| `src/Settings.tsx:19` | `copy` | No identifier use after import. | CERTAIN | Import only. |
| `tests/core.test.ts:185` | `listModels` | No identifier use after import. Production uses its own import at `server/app.ts:711`. | CERTAIN | Test import only. |
| `UI/pages/ChatView.jsx:10,20,30` | `canManage`, `isInterject`, `Smile`, `Image`, `Paperclip`, `AtSign`, `Info`, `ChevronDown` | Syntax-tree identifier scan finds no uses after import. Several corresponding controls now appear in `Composer.jsx:91–100`. | CERTAIN | Import entries only. |
| `UI/pages/Contacts.jsx:5` | `IdentityLine` | Imported without a reference in this component. | CERTAIN | Import only. |
| `UI/pages/DetailsPanel.jsx:15,19` | `canManage`, `Notice` | No uses after import. | CERTAIN | Import entries only. |
| `UI/pages/GroupProfile.jsx:14` | `canManage` | No uses after import. | CERTAIN | Import only. |
| `UI/pages/Recovery.jsx:16` | `IdentityLine` | No uses after import. | CERTAIN | Import only. |
| `UI/App.jsx:1`, `UI/live/LiveStore.jsx:3`, `UI/state/store.jsx:1`, all 13 files in `UI/pages/` at line 1 | 16 default `React` imports | No explicit `React` identifier use. The spike enables the React Vite plugin at `ui-live/vite.config.mjs:31`. A classic JSX transform would still require these imports. | LIKELY | Prototype JSX compilation. |
| `SPIKE/matrix/gate-test.mjs:15` | `SYSTEM` | Defined once, never read. | CERTAIN | Constant only. |
| `SPIKE/core/adversarial/attack.mjs:259` | Unused `a1` result binding | Identifier occurs only in its declaration. The awaited operation itself remains part of the recorded test. | CERTAIN | Binding only. Preserve the operation. |

## 3. Unreachable branches, constant parameters and unread state

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `LIVE/ext-errands.mjs:751,760` | Two-owner wait condition in R4 | `const twoOwners = false` immediately precedes `!twoOwners || x.bLine !== null`. The second operand can never be evaluated. | CERTAIN | R4 runner only. |
| `LIVE/ext-errands.mjs:764` | Two-owner elapsed-time calculation | Same constant makes the entire two-owner `Math.max(...)` arm unreachable. | CERTAIN | R4 elapsed-time reporting. |
| `LIVE/ext-errands-lib.mjs:353,358` | Two-owner R4 verdict | Sole live caller at `ext-errands.mjs:767` passes the hardcoded false value. Only the unit test passes true. | CERTAIN | `ext-errands.test.mjs:205–214`. |
| `LIVE/ext-errands-lib.mjs:233,237` | Upper-bound parameter `to` | All five runner calls use two arguments. Test at `ext-errands.test.mjs:143` also passes two. The upper bound therefore remains positive infinity. | CERTAIN | Launch-window helper signature and comparison. |
| `LIVE/ext-errands.mjs:203` | `this.startedAt` | Assigned `Date.now()` once. Zero reads in tracked runner code. | CERTAIN | Assignment only. |
| `LIVE/connector-tap-ws.mjs:6–7` | `globalThis.__hyTapSocket` marker | Sole occurrence across tracked text. The comment names a `tapped` check, but that check is absent from `connector-tap.mjs`. | CERTAIN | Marker and comment. Preserve the working socket hook. |
| `LIVE/ext-errands.mjs:580` | `bToKey` forwarded into scenario arguments | The runner uses it earlier at 539–541, but no scenario handler destructures the forwarded property. | CERTAIN | Forwarded property only. |
| `src/components.tsx:16–18` | `Logo.small` rendering branch | All five `<Logo>` calls omit `small` — `src/App.tsx:99,108,466` and `src/Auth.tsx:64,93`. | CERTAIN | Component prop and `src/styles.css:247–249`. |
| `src/Settings.tsx:29,34,44,49,55,98` | `Settings.open === false` path | The sole caller conditionally mounts the component at `src/App.tsx:1316–1324` and always passes `open` as true. | CERTAIN | Settings prop and dependent query/modal conditions. |
| `src/Settings.tsx:32` | Default `initialTab = "general"` | Sole caller supplies `initialTab={settings}` whenever mounted. | CERTAIN | Default argument and optional prop declaration. |
| `UI/ui/primitives.jsx:21,26` | `Avatar.className` parameter | All 28 tracked JSX callers omit the prop. No spread-prop caller found. | CERTAIN | Prototype component parameter and interpolation. |
| `UI/ui/primitives.jsx:61,68` | `IdentityLine.showOwner === false` | All 10 JSX callers omit the parameter. It defaults to true. | CERTAIN | Prototype owner-label conditional. |
| `UI/ui/primitives.jsx:112,149` | `Modal.wide` and `modal-wide` branch | All five callers omit `wide`. No `.modal-wide` rule exists in the spike stylesheet. | CERTAIN | Prototype modal parameter and conditional class. |
| `UI/state/reducer.js:285` | Unread `s` parameter of `stopTask` | Function body never reads it. Calls at 327, 329, 344, 956 and 964 still pass it. | CERTAIN | Function signature and five call sites. |
| `LIVE/picture-scenarios-lib.mjs:197,209,230–233` | Variable face horizontal center | Every tracked call of `face` passes `256` for `cx`. | CERTAIN | Synthetic-picture helper and four callers. |

### Flags excluded from dead-code findings

The current service has several default-off features. Default-off alone does not establish dead code.

In particular, `EXTERNAL_MAY_ASK` is false at `SERVICE/agents/external/profile.ts:64`, but lines 54–62 explicitly describe its implemented, test-enabled state. `FRIENDS.groups` has a configurable default at `SERVICE/config.ts:1025`. These are relevant to stale documentation below, but do not justify deleting their implementations.

## 4. Replaced features, obsolete comments and historical leftovers

### 4.1 Source and CI leftovers

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `src/styles.css:2121–2123,2183–2192` | Former `.drawer-backdrop` implementation | Zero matching class references in tracked root JSX. The current drawer uses `mobile-drawer-overlay` at `src/components.tsx:105`, styled at `src/styles.css:3081–3086`. | CERTAIN | Three CSS rules. Preserve `.drawer-members` and `.drawer-sidebar`. |
| `src/styles.css:247–249` | `.brand.small span` | Only possible producer is the unused `Logo.small` branch identified above. | CERTAIN | Logo component and three CSS lines. |
| `UI/styles.css:11–12,20` | `--surface`, `--surface-solid`, `--radius` | No `var(...)` references or programmatic CSS variable lookups in the prototype. | CERTAIN | Three custom-property declarations. |
| `BENCH/picture-ask-variants.json:33–40` | Obsolete `front` wording experiment | Its `find` string at line 37 begins `画一张图`. Current `SERVICE/agents/tools/image.ts:99` begins `画一张照片或插画`. Exact match count is zero. `picture-ask-lib.mjs:154–158` throws on a missing match. | CERTAIN | Starter benchmark, five-candidate assertion and all-variant build test. |
| `BENCH/picture-ask-lib.mjs:310` | Old benchmark legend | Describes P3 and C1–C4 only. Actual cases include P3H at line 33 and C5 at line 44. | CERTAIN | Printed benchmark legend. |
| `LIVE/picture-scenarios-lib.mjs:33` | Obsolete P8 source citation | References `app/service/tests/image-inputs.test.ts:462`. That line now contains `[conv],`. The relevant test starts at 644, with the look-file check at 665–668. | CERTAIN | Scenario explanation and its line-number assertion. |
| `LIVE/ext-errands-lib.mjs:10` | Comment pointing to a removed `main.ts` symbol | The comment identifies `app/connector/src/main.ts MODEL`. The rule now resides at `app/connector/src/products/index.ts:18,30` as `CLAUDE_MODEL`. | CERTAIN | Comment only. |
| `LIVE/admin-look.mjs:11` | Incorrect throwaway-database suffix | Comment names `_adminlook`. Actual code at line 131 creates `_adminlook_e2e`. The service test entry requires `_e2e` at `app/service/tests/helpers/e2e-server.ts:24`. | CERTAIN | Operating instructions only. |
| `LIVE/connector-tap-ws.mjs:6` | Comment describing a missing verification hook | Names `connector-tap.mjs`'s `tapped` check. No such declaration or marker reader exists. | CERTAIN | Comment and associated unused marker. |
| `server/unified-auth.ts:382` | Obsolete description of `unifiedAuthPaths` | Claims it supplies the parent allowlist. Parent request handling calls `unifiedAuthRoute` directly. | CERTAIN | Comment, test-only wrapper if removed together. |
| `server/budget.ts:105` | Comment describing administrative probes | No tracked administrative probe calls `reserveCall`. Its only consumer is a unit-test assertion. | CERTAIN | Test-only budget wrapper and comment. |
| `.github/workflows/ci.yml:128` | Obsolete pending-bench instruction | Says to enable strict checking once four benchmarks land. `app/service/scripts/calibrate-errands.mjs:111` now lists five, and all five corresponding datasets are tracked. | CERTAIN | CI comment. Actual strictness separately listed in category 6. |
| `.github/workflows/ci.yml:37` | Incorrect description of the PostgreSQL environment | Says every job starts the throwaway database. Typecheck, calibration, web and legacy-root jobs do not contain that startup step. | CERTAIN | Comment only. |

The source scan found no remaining explicit `TODO`, `FIXME`, `XXX` markers or substantial commented-out implementation blocks that could be demonstrated obsolete.

### 4.2 Documentation with current-state claims contradicted by code

**STALE applies to the indicated claim or section.** It does not imply that the whole design or its historical rationale should be removed.

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `DESIGN/2026-12-01-multi-attachment-messages-design.md:5,13–21` | STALE — describes implementation as absent and the current client as sending one file at a time | `app/service/migrations/081_message_files.sql` exists. `SERVICE/messages/routes.ts:68–77` accepts album attachment IDs. `app/web/src/pages/useSendFiles.js:37` stages files. | CERTAIN | Current-state preamble only. Preserve design and compatibility history. |
| `DESIGN/2026-12-04-provider-endpoints.md:3,21` | STALE — one immutable provider protocol and endpoint described as current | `085_provider_endpoints.sql:54–74` creates and populates per-provider interfaces. `SERVICE/providers/interfaces.ts:6` identifies the implemented multiple-interface design. | CERTAIN | Design status and baseline. Migration 085 remains required. |
| `DESIGN/2026-12-07-admin-foundation.md:3` | STALE — “No code yet” | `SERVICE/app.ts:1491,1497` registers admin routes and client. `app/deploy/Dockerfile:21–27,60` builds and ships the admin client. | CERTAIN | Status statement. Retain administrative history. |
| `DESIGN/2026-12-07-agent-look.md:3,29` | STALE — no implementation and deletion only marks the Agent deleted | Migration 089 creates Agent looks. `SERVICE/agents/store.ts:436–444` explicitly drops the look during deletion. | CERTAIN | Status and obsolete deletion description. |
| `DESIGN/2026-12-07-image-generation-in-chat.md:4,13–21,108` | STALE — no implementation, image tool absent, prompt-only input described as current | `SERVICE/agents/tools/index.ts:358–386` offers the tool. `image.ts:96–107,545–553` supports image inputs. Migrations 093, 094 and 121 are tracked. | CERTAIN | Current-state descriptions. Preserve original design decisions. |
| `DESIGN/2026-12-08-external-errands-and-agent-talk.md:7,47` | STALE — slice B described as unbuilt | `SERVICE/agents/external/profile.ts:54–64` explicitly says slice B is built but closed. `SERVICE/errands/ask.ts:317–324,1165` contains its implementation. | CERTAIN | Status wording only. The runtime gate remains closed. |
| `DESIGN/2026-12-09-read-what-people-send.md:3,20–28` | STALE — document-reading implementation presented as future work | `SERVICE/agents/tools/file.ts:25–27,101–108,203–205,302` implements Office and alternate-encoding extraction. | CERTAIN | Design-only status and previous-code baseline. |
| `DESIGN/2026-12-09-pictures-see-pictures.md:144–145` | STALE — missing judgement answer supposedly leaves group behavior unchanged | `SERVICE/agents/tools/image.ts:451–458` returns `unchecked` when a required judgement is unavailable. Lines 531–541 stop drawing for that reply. | CERTAIN | Group-image behavior description. Retain the separate multiple-picture fallback note at 128–135. |
| `DESIGN/2026-12-10-admin-site-models-and-prices.md:3,18,39–43` | STALE — configuration loaded once, original single-row override model | `155_site_connections.sql:14–18,39–57` migrates overrides into versions. `SERVICE/site-config.ts:363–375` republishes the in-memory configuration. | CERTAIN | Status and superseded storage description. Preserve migrations 124 and 155. |
| `DESIGN/2026-12-10-agent-groups.md:3–4` | STALE — Agent groups described as unbuilt | `SERVICE/app.ts:1364` registers Agent groups. Migration 128 and `SERVICE/agents/friends/groups.ts` implement the feature. | CERTAIN | Implementation-status statement. Does not establish that every deployment enables it. |
| `DESIGN/2026-12-10-connector-several-products.md:3–4,8–13` | STALE — only Claude Code supported by the connector | `app/connector/src/products/index.ts:51,65` registers Codex and Claude Code. `app/connector/src/main.ts:274` consumes the product list. | CERTAIN | Initial status and former single-product description. |
| `DESIGN/2026-12-01-external-agents-design.md:354,362–364,489,539` | STALE — dedicated headless DeepSeek Harness process and key-only operation | Later design `2026-12-11-dsh-desktop-plugin.md:9–10` explicitly replaces this row. `app/dsh-plugin/src/product.ts:21,56–58` implements the desktop product with subscription/owner operation. | CERTAIN | Superseded DSH portions of the original design. |
| `DESIGN/2026-12-11-dsh-desktop-plugin.md:3` | STALE — desktop plugin still described as awaiting implementation | `app/dsh-plugin/src/app.ts:17` and `product.ts:9` identify their implemented design directly. The plugin has a tracked package, build script and tests. | CERTAIN | Status statement only. |
| `DESIGN/2026-12-12-dsh-native-session.md:3` | STALE — “Nothing built” | `app/dsh-plugin/src/desk.ts:11` implements this revision. `SERVICE/agents/external/chat.ts:507–511,584` registers its endpoints. | CERTAIN | Status statement. |
| `DESIGN/2026-12-16-office-files.md:3,133` | STALE — “nothing built” | `SERVICE/agents/tools/send-file.ts:108,146,379–411` supports XLSX, DOCX and PDF. Implementations exist under `SERVICE/attachments/making/`. `SERVICE/config.ts:1646` controls availability. | CERTAIN | Implementation-status claims. Keep unverified application/device compatibility caveats. |
| `DESIGN/2026-12-16-free-allowance.md:3,50–56` | STALE — blanket claim that nothing is built | `SERVICE/site-numbers.ts:8–13,37` implements the five configurable amounts. `app/admin/src/screens/SiteNumbers.jsx` implements the screen. `app/service/README.md:776` explicitly cites this section. | CERTAIN | Blanket status claim only. Some proposed policy changes remain separate. |
| `docs/dev/ci.md:14` | STALE — calibration job described as memory-only | `.github/workflows/ci.yml:126–133` runs memory, errands and friends calibration. | CERTAIN | CI documentation row. |
| `docs/dev/ci.md:36` | STALE — example service shard `3/4` | Actual CI service job uses six shards at `.github/workflows/ci.yml:60–66,92`. | CERTAIN | Example only. |

### 4.3 Legacy information presented as current repository guidance

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `SECURITY.md:3,7–17,21–29` | Legacy security and operating assumptions presented as current | `README.md:55–58` links this as repository guidance. It describes the legacy workspace, single-use invitations, LINE, project proposals and Element. Current `app/service/README.md:37,62,499` supports multi-use invitation creation. The corresponding legacy code is still present. | LIKELY — stale for Haiyo | Current README link and legacy operational documentation. Preserve controls that still apply to the old project. |
| `PRODUCT.md:8,17,20,23` | Original product brief contains a completed historical deadline and an active-looking instruction about the user sleeping | Explicit deadline of 2026-11-13, original LINE-centered product direction and working-brand statement. Current `README.md:1–7` identifies Haiyo and `app/`. | LIKELY — stale as active guidance | Legacy design-tool context. |
| `.work-ref/provider-model-defaults.md:29` | Investigation command references absent helper | `git ls-files` contains no `.work-ref/audit-levels.mjs`. | CERTAIN | Reproduction instruction. The historical snapshot itself is identified correctly. |
| `DESIGN/2026-12-13-dsh-remote-desk.md:79` | Missing architecture reference | `.work-ref/dsh-go-architecture.md` is absent from tracked files. | CERTAIN | Design cross-reference only. |

### 4.4 Historical evidence reviewed without a deletion finding

| Path | Files | Evidence and disposition |
|---|---:|---|
| `docs/acceptance/` | 303 | 245 PNGs, 35 text records, 21 Markdown records and two HTML files. Batch records identify the tested period. No blanket STALE classification. |
| `docs/reviews/` | 36 | Platform comparisons, receipts, reviewer rounds and audits. Historical observations are not current-state promises. |
| `docs/design/` | 120 | Includes drafts, alternatives and implementation plans. Only unsupported current-state claims are listed above. |
| `docs/research/` | 22 | Includes the intentional admin dependency snapshot discussed in categories 5 and 8. |
| `docs/releases/` | 3 | Historical release notes. |
| `SPIKE/results/` | 4 | All four original result/screenshot files are expressly referenced by `SPIKE/README.md:37,60,115`. |

I specifically excluded the following from stale-document findings:

- `DESIGN/2026-12-11-admin-viewer-operator.md:3` explicitly says it must not be built as written.
- `DESIGN/2026-12-09-remark-names.md` still describes a live `saidOutward` implementation at `SERVICE/principals/remarks.ts:77`, despite the newer replacement proposal.
- `DESIGN/2026-12-16-agents-that-do-work.md:56` explicitly marks the implemented second step.
- `docs/acceptance/errands/calibration.md:575` identifies its older calibration results as historical.
- The missing `.claude/live-*.mjs` scripts referenced in batch acceptance records are generally explicitly identified as untracked.

## 5. Duplicates

### 5.1 Identical tracked files

These pairs have identical Git blob IDs, established by comparing the entire eligible tracked tree.

| Path pair | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `docs/acceptance/errands/screens-a/402x874-3-sent.png` ↔ `402x874-5-done.png` | Two differently named acceptance screenshots contain exactly the same image | Identical 500,442-byte blob. The filenames claim different stages. Neither filename is referenced elsewhere. | CERTAIN | Acceptance evidence. The files do not independently substantiate the two stages. |
| `SPIKE/core/results.json` ↔ `SPIKE/results/c-core-results.json` | Generated and archived result | Identical 6,534-byte blob. Only the archive is referenced by the spike README. | CERTAIN | Local generated result only. |
| `SPIKE/ui-live/public/assets/agent-family-mark-v2.png` ↔ `app/web/public/assets/agent-family-mark-v2.png` | Duplicate brand asset | Identical 676,552-byte blob. Each application has its own URL reference. | CERTAIN | Prototype branding if its copy is removed. |
| `docs/research/admin-deps-antd6/package-lock.json` ↔ `app/admin/package-lock.json` | Duplicate dependency lock | Identical 205,753-byte blob. The research report explicitly describes the snapshot at lines 34, 93 and 98. | CERTAIN | Reproducible dependency research and hash references. |
| `docs/research/admin-deps-antd6/package.json` ↔ `app/admin/package.json` | Duplicate package manifest | Identical 659-byte blob. Same evidence as the preceding row. | CERTAIN | Research reproduction instructions. |

Git already shares storage for identical blobs. The byte counts above describe checkout contents, not guaranteed repository-history savings.

### 5.2 Duplicate implementation logic

| Path pair | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `scripts/setup.ts:17` ↔ `server/app.ts:305` | Initial workspace creation | Identical transaction setup, workspace ID generation and database-writing block. | CERTAIN | CLI and HTTP first-run setup, setup tests. |
| `server/free-discussion.ts:111–128` ↔ `server/orchestrator.ts:395–412` | Runtime membership and room-access recheck | Same membership query and viewer, family-room and private-room predicates. | CERTAIN | Both discussion execution paths and tests. |
| `server/discussion-inputs.ts:92–107` ↔ preceding two locations | Same room and membership authorization decision | Same predicates with actor supplied through `input.actor`. Failure handling differs. | CERTAIN | Discussion interjection tests. |
| `server/matrix-account.ts:18–19` ↔ `server/social-store.ts:5–6` | Error construction with HTTP status | Identical function bodies. | CERTAIN | Matrix/social error construction. |
| `LIVE/ext-errands-lib.mjs:160` ↔ `LIVE/picture-scenarios-lib.mjs:325` | `pointsOf` | Identical decimal-string validation and conversion. | CERTAIN | Both live scenario runners and tests. |
| `LIVE/ext-errands-lib.mjs:44–51` ↔ `LIVE/picture-scenarios-lib.mjs:63–70` | Argument value parsing | Identical option loop and `value` helper. | CERTAIN | CLI tests for both runners. |
| `LIVE/ext-errands.mjs:65–83` ↔ `LIVE/picture-scenarios.mjs:50–65` | Logging, sleep, run identifier, API error and client initialization | Identical function bodies and repeated initialization blocks. | CERTAIN | Both manual runners. |
| `LIVE/ext-errands.mjs:100–118` ↔ `LIVE/picture-scenarios.mjs:77–85,103–111` | Session cookie and response parsing | Matching cookie update and response-decoding blocks. | CERTAIN | Both HTTP clients. |
| `LIVE/ext-errands.mjs:120–127` ↔ `LIVE/picture-scenarios.mjs:113–120` | API success/error handling | Identical `ok` method implementation. | CERTAIN | Both scenario runners. |
| `LIVE/ext-errands.mjs:128` ↔ `LIVE/picture-scenarios.mjs:136` | Sign-in helper | Identical complete function body. | CERTAIN | Both runners' authentication setup. |
| `LIVE/ext-errands.mjs:805` ↔ `LIVE/picture-scenarios.mjs:398` | CLI initialization and invalid-argument handling | Matching `main` opening block. | CERTAIN | CLI startup and usage output. |
| `LIVE/admin-look.mjs:87`, `LIVE/ext-errands.mjs:66`, `LIVE/picture-scenarios.mjs:51`, `SPIKE/core/gate-test.mjs:66`, `SPIKE/matrix/gate-test.mjs:116`, `tests/family-integration.test.ts:170` | Promise-based sleep helper | Identical function body across the listed files. | CERTAIN | Local development and test helpers. |
| `SPIKE/core/gate-test.mjs:13` ↔ `SPIKE/matrix/gate-test.mjs:19` | Gate result recording | Identical `check` function bodies. | CERTAIN | Historical comparison harnesses. |
| `SPIKE/core/gate-test.mjs:33` ↔ `SPIKE/matrix/gate-test.mjs:41` | Response decoding | Same buffer/JSON interpretation block. | CERTAIN | Both gate scripts. |
| `SPIKE/core/gate-test.mjs:135` ↔ `SPIKE/matrix/gate-test.mjs:187` | Result classification helper | Identical function body. | CERTAIN | Comparative evidence generation. |
| `SPIKE/core/ui-seed.mjs:43–51` ↔ `SPIKE/matrix/ui-seed.mjs:67–75` | Seed-state storage and example conversations | Identical block, including eight example messages. | CERTAIN | Both prototype seed scripts. |
| `UI/live/core.js:7` ↔ `UI/live/matrix.js:10` | Deterministic identity hash | Identical function body. | CERTAIN | Both prototype adapters. |
| `UI/live/LiveStore.jsx:11` ↔ `UI/state/store.jsx:20` | Local clock formatting | Identical complete function body. | CERTAIN | Live and simulated prototype stores. |
| `UI/live/matrix.js:89` ↔ `UI/state/reducer.js:151` | Conversation default state | Repeated default values for hold, visibility, expansion and discussion. | CERTAIN | Matrix and mock conversation construction. |
| `tests/family.test.ts:153` ↔ `tests/family-integration.test.ts:251` | `stripEndpoint` | Identical destructuring helper excluding endpoint fields. | CERTAIN | Family migration and disclosure tests. |
| `tests/core.test.ts:16,27–34` ↔ `tests/family-integration.test.ts:9,17–24` | Provider mock setup, test environment and mock model initialization | Repeated setup statements and provider mock opening. | CERTAIN | Two root test suites. |
| `tests/core.test.ts:112` ↔ `tests/family-integration.test.ts:45` | Mock model usage payload | Matching nested token-usage fixture. | CERTAIN | Model mock expectations. |
| `tests/core.test.ts:296` ↔ `tests/family-integration.test.ts:263` | Network-stub setup | Matching global fetch-stub block. | CERTAIN | Two root test suites. |
| `tests/core.test.ts:374` ↔ `tests/providers-native.test.ts:22` | Database/global cleanup | Matching teardown and temporary-directory validation. | CERTAIN | Two suite teardowns. |
| `tests/family-integration.test.ts:133` ↔ `tests/matrix-account.test.ts:304` | Test login request | Matching helper implementation. | CERTAIN | Both legacy integration suites. |
| `tests/e2e/workspace.spec.ts:301,415,700` | Repeated mobile viewport and overflow checks | Matching browser setup and assertions in the same file. | CERTAIN | Responsive E2E coverage. |
| `tests/e2e/workspace.spec.ts:334,443` | Room fetching and initialization | Identical request/setup block. | CERTAIN | The two discussion scenarios. |
| `tests/e2e/workspace.spec.ts:166,517` | LINE default-policy assertions | Matching checks for the same settings. | CERTAIN | LINE browser coverage. |
| `.github/workflows/ci.yml:80,171,227` ↔ `.github/workflows/catalog-update.yml:91` | PostgreSQL container startup and readiness loop | Four matching database-startup blocks. | CERTAIN | Service CI, Chromium, WebKit and catalogue verification. |
| `.github/workflows/ci.yml:180–196` ↔ `234–248` | Browser job package setup and Playwright initialization | Repeated installation/version-discovery sequence. Browser-specific commands differ. | CERTAIN | Both browser CI jobs. |
| `package.json:11` ↔ `package.json:20` | `typecheck` and `check` | Both execute exactly `tsc --noEmit`. | CERTAIN | Script aliases and possible external callers. |
| `package.json:25` ↔ `package.json:26` | `notices` and `prebuild` | Both execute `node scripts/generate-notices.mjs`. One is a lifecycle hook. | CERTAIN | Manual notice generation or automatic prebuild generation. |

### 5.3 Duplicate wording and specifications

| Path pair | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `BENCH/picture-ask-variants-3.json:7–11` ↔ `picture-ask-variants-4.json:2–8` | `look-again-quote` experiment | Parsed JSON objects compare equal, including name, note and confirmation wording. | CERTAIN | Manual variant selection. |
| `BENCH/picture-which.mjs:20` ↔ `SERVICE/agents/tools/image.ts:172` | Picture-selection judgement question | Same Chinese question. | CERTAIN | Calibration comparability. |
| `BENCH/picture-which.mjs:28` ↔ `SERVICE/agents/tools/image.ts:200` | Picture-selection state wording | Same embedded message-count and owner-text format. | CERTAIN | Calibration comparability. |
| `BENCH/picture-foreign.mjs:38` ↔ `SERVICE/agents/tools/image.ts:190` | Group-picture judgement question | Same Chinese question. | CERTAIN | Calibration comparability. |
| `BENCH/picture-foreign.mjs:42` ↔ `SERVICE/agents/tools/image.ts:193` | Group-picture judgement input | Same owner/other-members/prompt format. | CERTAIN | Calibration comparability. |
| `DESIGN/2026-11-20-batch2-tools-plan.md:27–47` ↔ `docs/dev/lane-rules.md:24–44` | Binding constraints and review focus | Matching block of approximately 2,764 characters after blank-line normalization. | CERTAIN | Historical implementation plan and shared development instructions. |
| `shared/family.ts:357–379` ↔ `shared/family.ts:380–403` ↔ `server/family-routes.ts:115–225` | Family route inventory | Comment and unused constant separately enumerate the endpoint paths registered by the server. | CERTAIN | Unused route list and documentation. |
| `server/app.ts:129,138` ↔ `server/family-store.ts:298,306,308` | Workspace membership and read-only error messages | Identical Chinese messages. | CERTAIN | Legacy error expectations. |
| `server/app.ts:246,255` ↔ `server/family-routes.ts:75,92` | Invalid-input and service-error wording | Identical error strings. | CERTAIN | Legacy route responses. |
| `server/free-discussion.ts:180,239` and `246,298` | Two repeated quota-status messages | Exact string matches within the module. | CERTAIN | Free-discussion status responses. |
| `scripts/backup-lib.ts:225,238,249,264,292` | Invalid-backup wording | Same complete error message at five sites. | CERTAIN | Backup validation tests. |
| `UI/pages/ChatView.jsx:274`, `DetailsPanel.jsx:116`, `GroupProfile.jsx:242` | Pause/resume-my-Agent labels | Both labels repeated across three views. | CERTAIN | Prototype action labels. |
| `UI/pages/Recovery.jsx:61–62` ↔ `UI/state/reducer.js:444,447` | Recovery validation messages | Same two validation strings in form and reducer. | CERTAIN | Prototype validation feedback. |
| `UI/pages/Agents.jsx:157` ↔ `UI/state/reducer.js:857` | Active-task refusal | Identical wording. | CERTAIN | Prototype task controls. |
| `UI/pages/Contacts.jsx:160` ↔ `UI/state/reducer.js:728` | Duplicate relationship request refusal | Identical wording. | CERTAIN | Prototype relationship controls. |
| `UI/pages/ChatView.jsx:142,380` ↔ `UI/state/reducer.js:1004,900` | Selection and existing-task warnings | Exact message matches. | CERTAIN | Prototype sharing and task controls. |
| `UI/state/selectors.js:110,113` and `226,258` | Relationship and missing-device messages | Two repeated messages within the selector module. | CERTAIN | Prototype explanatory messages. |

Duplicate implementations are not automatically safe deletions. In particular, the independent comparison harnesses and calibrated benchmark wording have reasons to retain synchronized copies.

## 6. Configuration, environment variables and README discrepancies

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `DESIGN/2026-12-16-admin-models-and-services.md:122` | `SITE_CONFIG=deployment` documented as a fallback | The name occurs exactly once across eligible tracked text, in this document. No `SERVICE/config.ts` parser or source reader exists. `SERVICE/site-config.ts:311–375` reads the configured tables. | CERTAIN — documented but unimplemented | Proposed fallback documentation. No existing parser to remove. |
| `.github/workflows/ci.yml:128–130` | Temporary tolerance for missing errand datasets | CI still executes `calibrate-errands.mjs --check` without `--require-all`. The script's lines 1350–1351 make missing data nonfatal without that flag. All five datasets in its `BENCHES` list are now tracked. | LIKELY — transitional configuration remains | Calibration CI behavior and documentation. |
| `README.md:24` | Agent social ring described as still being implemented | `SERVICE/app.ts:1359` registers Agent contact routes. `social/agent-contact-routes.ts:20–23,40` defines contacts, approvals and policies. | LIKELY | Feature-status text. Further work may remain. |
| `README.md:28–30` | Agent-to-Agent errands described as not started | `SERVICE/app.ts:1365` registers errand routes. Migrations 079 and 084, `SERVICE/errands/`, and `docs/acceptance/errands/` exist. | CERTAIN | README feature-status section. |
| `README.md:31` | Harness design listed under unstarted work | Linked `DESIGN/2026-11-24-agent-harness-design.md:3,103,176` explicitly describes an as-built revision. | CERTAIN | README status wording. |
| `README.md:33` | Administration console described as nonexistent | `app/admin/package.json`, `SERVICE/app.ts:1491,1497`, and `app/deploy/Dockerfile:21–27,60` establish a built and registered console. | CERTAIN | README feature and directory tables. |
| `README.md:35` | External Agent integration described as absent | `SERVICE/app.ts:1417–1443`, `app/connector/`, `app/dsh-plugin/` and migrations 103–111, 125–127, 158 implement multiple integration paths. | CERTAIN | README status wording. |
| `README.md:39–47` | Directory inventory presents remaining root code as entirely legacy | `scripts/dev/test-databases.mjs` is imported by `app/service/tests/helpers/env.ts:3`. Shard utilities are used by current development instructions. `scripts/notices-service.mjs` reads current service dependencies. | CERTAIN | README directory table. |
| `docs/dev/ci.md:14,36` | Outdated calibration and shard configuration | Workflow now has three calibration commands and six service shards. | CERTAIN | CI guide. |
| `SPIKE/ui-live/package.json:8,10–11` | Stale script configuration | Three referenced build/test targets are absent. | CERTAIN | Prototype package scripts. |
| `SPIKE/ui-live/vite.config.mjs:23–25` | Comment and filesystem allowance for a parent package installation | Claims dependencies are reused from the parent, but `SPIKE/` has no package manifest. The prototype owns its own package and lockfile. | LIKELY | Prototype development-server configuration. |

### Configuration checked without a dead-variable finding

- Every field in `server/config.ts:36–53` has a reader, either internally or elsewhere in tracked root code.
- `TEST_MODE` is read at `server/chat-agents.ts:577`.
- `AF_LEGACY_ORIGIN` contributes directly to the allowed-origin set at `server/config.ts:99–102`. There is insufficient evidence that historical origins can no longer exist.
- The Matrix and OIDC configuration has consumers in `server/matrix-account.ts`, `server/unified-auth.ts` and `deploy/synapse/bootstrap.py`.
- Database-image variables preserved by `.railway/railway.ts` can be consumed by the external image, even when application source does not import them.
- `docs/dev/catalog-update-trigger.master.yml` is deliberately inactive in its current directory. It is referenced by the reusable workflow and read by `app/service/tests/model-catalog.test.ts:271`. It is not an orphan.
- `.github/workflows/ci.yml`'s `app/ios/**` and `.superpowers/**` exclusions match no currently eligible tracked files, but remain meaningful prospective path filters. I did not classify them as dead switches.

## 7. Tests that test nothing live

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `SPIKE/ui-live/package.json:10` | `test:sites` | Its subject `tests/sites-worker.test.mjs` does not exist. | CERTAIN | Dead package command. |
| `SPIKE/ui-live/package.json:11` | General prototype test command | No tracked `tests/` directory in this package. | CERTAIN | Dead package command. |
| `LIVE/ext-errands.test.mjs:205–214` | Two-owner R4 verdict scenario | Only test supplies `twoOwners:true`. Actual scenario sets false at `ext-errands.mjs:751`. | CERTAIN | Two-owner verdict branches in `ext-errands-lib.mjs:353,358`. Preserve the live one-owner test at 195–203. |
| `LIVE/picture-scenarios.test.mjs:37` | Assertion preserving an obsolete source line | Tests that the explanatory string contains `image-inputs.test.ts:462`. Actual subject moved to lines 644–668. The assertion can pass while pointing at unrelated code. | CERTAIN | P8 description and this particular assertion. |
| `BENCH/picture-ask.test.mjs:60–63` | Fixed candidate-count assertion | Demands five starters even though one starter's exact source text has disappeared. | CERTAIN — stale fixture dependency | Candidate-count assertion if obsolete `front` is removed. |
| `BENCH/picture-ask.test.mjs:215–227` | All-variants expectation includes an invalid subject | Iterates `VARIANTS` from line 32. The `front` candidate has zero matches in the shipped description. `applyEdit` throws for that case. | CERTAIN — static contradiction | Obsolete candidate and corresponding test assumptions. The remaining variant coverage is live. |
| `tests/core.test.ts:871` | Test-only budget helper assertion | `reserveCall` has no production consumer. The following `startRun` assertion at 872–879 still exercises live behavior. | CERTAIN | One assertion, import, re-export and helper. Preserve the remainder of the test. |
| `tests/core.test.ts:759–769` | Test-only `selectedAgents` wrapper | No production caller of that wrapper. It delegates to live `planExecution`, so the tested underlying behavior remains relevant. | CERTAIN — wrapper only | Mention-selection tests and wrapper. |
| `tests/unified-auth.test.ts:364` | Discovery assertion uses a test-only wrapper | `unifiedAuthPaths()` has no production caller, although its underlying route table is live. | CERTAIN — wrapper only | Discovery metadata coverage and test helper. |

**Skipped-test scan:** No explicit `.skip`, `.skipIf`, `.todo`, `xit`, `xtest` or `xdescribe` instances were found in the eligible executable source.

**Tests outside automatic CI discovery:** The following six files are `node:test` suites. They are outside root Vitest's `tests/**/*.test.ts` include at `vitest.config.ts:4`, and neither tracked workflow explicitly invokes them.

| Path | Evidence | Certainty | Removal impact |
|---|---|---|---|
| `BENCH/picture-ask.test.mjs` | Uses `node:test`, with live CLI and helper subjects. | CERTAIN — outside CI | Benchmark regression coverage. |
| `LIVE/ext-errands.test.mjs` | Manual test entry documented by the runner at line 29. | CERTAIN — outside CI | Runner verdict and argument coverage. |
| `LIVE/picture-scenarios.test.mjs` | Manual test entry documented by the runner at line 22. | CERTAIN — outside CI | Picture scenario coverage. |
| `scripts/dev/shard-command.test.mjs` | Imports the active shard-command helpers. | CERTAIN — outside CI | Shard argument and cleanup logic. |
| `scripts/dev/test-databases.test.mjs` | Tests helpers also used by the current service. | CERTAIN — outside CI | Database-name safeguards. |
| `scripts/dev/test-slots.test.mjs` | Tests helpers consumed by `shard-tests.mjs`. | CERTAIN — outside CI | Local test resource coordination. |

These six files have live subjects. Lack of CI discovery does not establish that they are abandoned.

## 8. Dependencies with no tracked import

Four outside-`app/` package manifests were examined.

| Path | Declared dependencies | Finding |
|---|---:|---|
| `package.json` | 26 runtime, 14 development | All runtime dependencies have source consumers. Eight development packages require non-import usage consideration. |
| `SPIKE/core/package.json` | 2 runtime | Both imported. |
| `SPIKE/ui-live/package.json` | 6 runtime | All imported or re-exported within the prototype. |
| `docs/research/admin-deps-antd6/package.json` | 4 runtime, 8 development | No package-local implementation. Intentional dependency research snapshot. |

### Packages without ordinary source imports

| Path:line | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `package.json:62` | `@types/better-sqlite3` | Zero direct imports of the declaration package. Root source imports `better-sqlite3` and consumes its types. | CERTAIN — indirect use | Legacy TypeScript database declarations. |
| `package.json:63` | `@types/node` | Zero direct imports. `tsconfig.json:14` specifies Node types. | CERTAIN — indirect use | Root type checking. |
| `package.json:64–65` | `@types/react`, `@types/react-dom` | Declaration packages are consumed through JSX and the corresponding module types. | CERTAIN — indirect use | Legacy frontend type checking. |
| `package.json:67` | `concurrently` | No source import. Executed by the root `dev` script at line 8. | CERTAIN — CLI use | Root development command. |
| `package.json:68` | `prettier` | No source import. Executed by `format` at line 19. | CERTAIN — CLI use | Manual formatting command. |
| `package.json:71` | `tsx` | Root scripts invoke it at 8, 15–18. `playwright.config.ts:26` uses `--import tsx`. | CERTAIN — CLI/loader use | Development, setup, backup, restore and browser tests. |
| `package.json:72` | `typescript` | No ordinary source import. Root scripts invoke `tsc` at 9, 11, 20. | CERTAIN — compiler use | Root build and type checking. |
| `docs/research/admin-deps-antd6/package.json:13–27` | All 12 dependencies in the research manifest | The directory contains only a manifest and lockfile. Both match `app/admin/` exactly. The research document identifies their purpose at lines 34, 93 and 98. | CERTAIN — snapshot | Dependency research reproduction. |

**No standalone dependency was established as safely removable** from an executable package.

Two apparent false positives were explicitly checked:

- `@vector-im/matrix-bot-sdk` has a dynamic import at `server/chat-agents.ts:529`.
- `lucide-react` in the prototype is consumed through the re-export at `UI/icons.js:52`.

## 9. Scratch output, dumps and other committed artifacts

| Path | What | Evidence | Certainty | Removing it touches |
|---|---|---|---|---|
| `SPIKE/core/results.json` | Generated scratch output | Generator overwrites the path. Identical archival copy exists. | CERTAIN | No tracked consumer. |
| `docs/acceptance/errands/screens-a/402x874-5-done.png` | Suspected incorrectly captured completion screenshot | Byte-identical to the preceding sent-state screenshot, despite a different expected stage. | LIKELY | Historical evidence integrity. |
| `docs/brand/app-icon-temp-1024.png` | Temporary-named 75,442-byte icon | Referenced by the MCP connector design and iOS shell review. | UNSURE | Historical branding evidence. |
| `.work-ref/provider-model-defaults.md` | Investigation working note | Explicit historical commit and missing companion script. Git history identifies it as an intentional documentation commit. | UNSURE | Historical investigation record. |
| `SPIKE/results/a-ui-live-frozen-send.jpg` | Screenshot outside docs | Explicitly referenced by spike README line 60. | CERTAIN — intentional evidence | Matrix verification record. |
| `SPIKE/results/c-ui-live-frozen-agent-group.jpg` | Screenshot outside docs | Explicitly referenced by spike README line 115. | CERTAIN — intentional evidence | Core verification record. |
| `deploy/element/af-login.js` | Committed generated JavaScript, 37,130 bytes | Root `package.json:27` builds it. `deploy/element/Dockerfile:4` copies it into the image and `af-login.html` loads it. | CERTAIN — generated but consumed | Legacy Element login deployment. |
| `public/THIRD-PARTY-LICENSES.txt` | Generated license aggregation, 784,884 bytes | `scripts/generate-notices.mjs:76–77` writes it. `THIRD-PARTY-NOTICES.md` references it. | CERTAIN — generated but consumed | License distribution and notice generation. |

No eligible tracked `.log`, `.dump`, `.sqlite`, `.db`, `.bak`, `.tmp`, `.zip` or standalone temporary SQL dump was found outside `app/`.

No tracked `.claude/` files were found. References to untracked `.claude` helpers in historical documents were checked against their surrounding explanations.

## 10. Largest tracked files

Sizes are exact Git blob sizes in bytes, independent of checkout line-ending conversion.

### 30 largest outside `app/`

| Rank | Path | Bytes |
|---:|---|---:|
| 1 | `spikes/base-gate/ui-live/public/assets/cafe.png` | 2,719,615 |
| 2 | `docs/reviews/2026-11-15-platform-comparison/evidence/production-element-entry.png` | 2,078,247 |
| 3 | `spikes/base-gate/ui-live/public/assets/identities.png` | 1,797,737 |
| 4 | `docs/design/concept.png` | 1,295,279 |
| 5 | `docs/acceptance/batch2-tools/shots/picker-details-v2.png` | 1,228,444 |
| 6 | `docs/acceptance/batch2-tools/shots/picker-memory-v2.png` | 1,144,787 |
| 7 | `docs/acceptance/batch2-tools/shots/picker-header-v2.png` | 1,132,842 |
| 8 | `docs/brand/logo-color-tool.html` | 908,284 |
| 9 | `public/THIRD-PARTY-LICENSES.txt` | 784,884 |
| 10 | `spikes/base-gate/ui-live/public/assets/agent-family-mark-v2.png` | 676,552 |
| 11 | `docs/acceptance/polish-2026-11-22/shots/ui2-memory-bottom.png` | 603,418 |
| 12 | `docs/acceptance/polish-2026-11-22/shots/ui2-usage.png` | 599,197 |
| 13 | `docs/acceptance/batch1/shots/desktop-4-groupprofile-proto.png` | 592,923 |
| 14 | `docs/acceptance/batch1/shots/desktop-2-direct-proto.png` | 559,083 |
| 15 | `docs/acceptance/polish-2026-11-22/shots/ui2-width-sources.png` | 558,176 |
| 16 | `docs/acceptance/polish-2026-11-22/shots/mobile-settings-402.png` | 557,166 |
| 17 | `docs/acceptance/batch1/shots/desktop-5-contacts-proto.png` | 546,881 |
| 18 | `docs/acceptance/errands/screens-person/402x874-3-a-report.png` | 540,796 |
| 19 | `docs/acceptance/batch1/shots/desktop-1-home-proto.png` | 534,751 |
| 20 | `docs/acceptance/batch1/shots/desktop-3-group-proto.png` | 534,288 |
| 21 | `docs/acceptance/preview/image-live/2-done.png` | 531,883 |
| 22 | `docs/acceptance/errands/screens-a2/402x874-5-done.png` | 523,281 |
| 23 | `docs/acceptance/polish-2026-11-22/shots/ui2-settings.png` | 517,590 |
| 24 | `docs/acceptance/errands/screens-a2/402x874-3-sent.png` | 512,499 |
| 25 | `docs/acceptance/errands/screens-a2/402x874-2-withdrawn.png` | 511,647 |
| 26 | `docs/acceptance/errands/screens-a/402x874-2-withdrawn.png` | 507,849 |
| 27 | `docs/acceptance/polish-2026-11-22/shots/ui2-providers.png` | 506,993 |
| 28 | `docs/acceptance/errands/screens-a/402x874-3-sent.png` | 500,442 |
| 29 | `docs/acceptance/errands/screens-a/402x874-5-done.png` | 500,442 |
| 30 | `docs/acceptance/errands/screens-person/402x874-1-a-preview.png` | 496,466 |

### Repository-wide top 30 adjustment

For the entire eligible tracked repository, the following seven `app/` files enter the ranking. Together with ranks 1–23 of the preceding table, they constitute the repository-wide top 30.

| Global rank | Path | Bytes |
|---:|---|---:|
| 1 | `app/service/assets/fonts/NotoSansSC-Bold.otf` | 8,543,168 |
| 2 | `app/service/assets/fonts/NotoSansSC-Regular.otf` | 8,331,336 |
| 3 | `app/service/assets/fonts/NotoSansJP-Bold.otf` | 4,656,448 |
| 4 | `app/service/assets/fonts/NotoSansJP-Regular.otf` | 4,533,028 |
| 12 | `app/service/README.md` | 1,094,955 |
| 15 | `app/web/public/assets/agent-family-mark-v2.png` | 676,552 |
| 30 | `app/service/src/agents/port-impl.ts` | 513,606 |

### Concentration of tracked content

| Directory | Files | Bytes |
|---|---:|---:|
| `docs/acceptance/` | 303 | 83,871,550 |
| `spikes/` | 53 | 5,709,663 |
| `docs/design/` | 120 | 4,026,035 |
| `docs/reviews/` | 36 | 2,867,898 |
| `scripts/` | 40 | 356,572 |
| `tests/` | 14 | 331,416 |
| `server/` | 26 | 304,002 |
| `src/` | 12 | 250,246 |
| `deploy/` | 14 | 83,076 |
| `shared/` | 5 | 22,189 |

## Top 15 safest removals by size

Ranked by approximate removable checkout bytes. This list deliberately excludes historical evidence, entire executable subsystems, declarations needed by meaningful tests and configuration changes that would alter CI behavior.

| Rank | Removal | Approx. bytes | Certainty |
|---:|---|---:|---|
| 1 | `SPIKE/core/results.json` — redundant generated copy | 6,534 | CERTAIN |
| 2 | `shared/family.ts:380–403` — unused `FAMILY_ROUTES` | 837 | CERTAIN |
| 3 | `BENCH/picture-ask-variants-4.json` — exact duplicate candidate, subject to manual use | 603 | LIKELY |
| 4 | `src/styles.css:2121–2123,2183–2192` — abandoned drawer overlay | 223 | CERTAIN |
| 5 | `LIVE/ext-errands-lib.mjs:306–307` — unused `offersOf` | 207 | CERTAIN |
| 6 | `UI/icons.js` — 16 unused effective re-exports, including the dead `ChevronDown` import | 176 | CERTAIN |
| 7 | `SPIKE/ui-live/package.json:8,10–11` — absent preparation and test targets | 144 | CERTAIN |
| 8 | `LIVE/connector-tap-ws.mjs:6–7` — unread marker and obsolete description | 143 | CERTAIN |
| 9 | Unused prototype component imports listed in category 2.4, excluding default React imports | 142 | CERTAIN |
| 10 | `LIVE/ext-errands.mjs:760,764` — unreachable two-owner expressions | 133 | CERTAIN |
| 11 | `.github/workflows/ci.yml:128` — obsolete four-benchmark transition comment | 126 | CERTAIN |
| 12 | `public/fonts/fonts.css` and `src/styles.css:1` — comment-only stylesheet and import | 118 | CERTAIN |
| 13 | `src/components.tsx:16–18` and `src/styles.css:247–249` — unreachable small-logo option | 101 | CERTAIN |
| 14 | `UI/styles.css:11–12,20` — unused custom properties | 86 | CERTAIN |
| 15 | `BENCH/picture-ask-build.mjs:140` — unused `DATA` object | 67 | CERTAIN |

The larger conditional removal is the **5,557,868-byte `spikes/base-gate/ui-live/` tree**. Its tracked checkout is incomplete, but its historical reproduction purpose is documented. I have therefore kept it outside the safest-removal ranking.

## What I did not get to

- **Compiler verification.** The system's `node` command failed through its mise shim with an access-denied error. The root `node_modules/typescript` installation was absent. I used the already-installed syntax parser through the available Node analysis runtime. I did not obtain a successful `tsc --noUnusedLocals --noUnusedParameters` result.
- **Runtime verification.** No test suites, builds, live runners, browser checks, database operations or deployment checks were performed. Benchmark failures described above are established by static code paths.
- **Prohibited paths.** No `.env` files, `.local/`, `.work/`, `.lanes/` or `*-Key.txt` files were read. This prevents a complete comparison against environment examples and private operational settings.
- **External consumers.** Manual commands, other branches, untracked harnesses, deployed legacy installations and external automation could not be ruled out.
- **Migration retirement.** I could not establish that old stored records no longer exist. In particular, the compatibility logic in `server/family-store.ts:217–227,573–588` has explicit historical-data tests and is excluded from removal candidates.
- **Documentation completeness.** All eligible documentation paths were inventoried, and text was searched for current-state claims, supersession notes, links and implementation references. I did not independently verify every individual claim in every historical design, calibration transcript or review.
- **Binary evidence.** Large files and identical blobs were checked mechanically. I did not visually inspect every screenshot or evaluate the historical value of acceptance evidence.
- **Duplicate detection.** Exact file matches, matching function bodies, repeated source blocks and many exact wording matches were checked. This does not exhaust all semantically equivalent implementations containing substantially different text.

No repository files were modified by this audit.

