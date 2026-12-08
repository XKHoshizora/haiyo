# The connector's identity, post-quantum: one hybrid suite, nothing classical stored

2026-12-09 · **revision 2**, after the independent attack (`.superpowers/sdd/2026-11-22-polish/pq-identity-attack-opus.md`, 14 findings, all accepted) · design only, no code changed · for the builder of `haiyo-connect` 2.0.0 and its site side.
Owner's decision (2026-12-08): post-quantum before release. Transport (TLS 1.3, X25519MLKEM768) and stored secrets (AES-256-GCM, HMAC-SHA-256) are already fine. The identity key is the one asymmetric key of ours that this changes; the other, the APNs provider token (ES256, `app/service/src/push/apns.ts:267-269`), is Apple's mandate, authenticates us to Apple only, and cannot move.

**Depends on `lane/exthard`** (prompted pairing code, a constant-path status `POST` with the code in its body, a per-address limit on socket upgrades, frame order and budget). The build starts after it is in master. It was merged into this review branch at `0fc9477b` while this revision was written; every file:line below is checked against that commit, which is identical to `lane/exthard` for every file cited.

**Measured vs. not.** Sizes, the SPKI prefix and timings are the attack's measurements on this Windows machine (table below); the Ed25519 seed import was checked on Node 26.10 for this revision. **Still unverified: the minimum Node 24.x** (no 24.x is installed here; 24.6.0 / 24.7.0 are the candidates from release notes) — task B3 measures it before anything that names a version. Timings are not from the production CPU; with ≈ 0.5 ms against a 1 ms gate and one verify per socket, that is not worth a separate run.

| Measured | Node 26.10.0 / OpenSSL 3.5.8 | Node 25.2.1 / OpenSSL 3.5.4 |
|---|---|---|
| `generateKeyPairSync("ml-dsa-65")` | yes | yes |
| ML-DSA-65 public key / SPKI / signature | 1952 / 1974 / 3309 B | same |
| ML-DSA-65 SPKI prefix (22 B) | `308207b2300b0609608648016503040312038207a100` | same; raw 1952 B + prefix imports |
| seed-only PKCS#8 (RFC 9881 prefix) imports, same public key | yes | yes |
| Ed25519 seed-only PKCS#8 (RFC 8410 prefix) imports, deterministic | yes (this revision) | not run; it is the 48-byte form Node already exports today (`key.ts:47`) and imports at every start (`key.ts:58`) |
| default PKCS#8 **export** of an ML-DSA key | 54 B (seed only) | **4098 B (seed + expanded)** |
| `raw-public` / `raw-seed` export | yes | no |
| JWK whose `pub` does not match `priv` | rejected | **accepted** |
| ML-DSA signing hedged by default; `context` option honoured | yes; yes | yes; yes |
| short / long signature → `false`, no throw | yes | yes |
| hybrid public key 1984 B / signature 3373 B, base64 | 2648 / 4500 chars | same |
| Ed25519 verify (import / cached key) | 0.19 / 0.16 ms | 0.18 / 0.15 ms |
| ML-DSA-65 verify (import / cached / garbage signature) | 0.28 / 0.22 / 0.012 ms | 0.32 / 0.32 / 0.017 ms |
| ML-DSA-65 sign / keygen / seed import / public-key import | 1.22 / 0.29 / 0.27 / 0.03 ms | 1.42 / 0.43 / 0.42 / 0.03 ms |

A full hybrid verify, both imports included, is ≈ 0.45–0.5 ms.

## 1. Today (what changes) — at `0fc9477b`

| What | Where | Today |
|---|---|---|
| Start | `app/connector/bin/haiyo-connect.mjs:5` | **statically** imports `../src/main.ts`: on a Node without type stripping the program dies with `ERR_UNKNOWN_FILE_EXTENSION` before any line of ours runs |
| Key made | `app/connector/src/protocol/key.ts:40` `newKey`, called `main.ts:192` | Ed25519, one per pairing |
| Public key as it travels | `key.ts:42` `publicKeyOf`; schema `app/service/src/agents/external/contracts.ts:39-42` | raw 32 B, base64, exactly 44 chars, `max(64)` |
| **Pairing claim** | connector `protocol/pairing.ts:56-62` (sent `main.ts:193`; a refusal re-asks the code, `main.ts:196-198`); site `pairing.ts:367-390` | **carries the public key, signs nothing** — the key is bound by the six digits |
| Six digits | `contracts.ts:49-53`, connector `protocol/pairing.ts:21-25`, stub `app/connector-stub/pair.mjs:26-30` | HMAC-SHA-256(code, raw key); all throw unless 32 B (`contracts.ts:51`, `protocol/pairing.ts:23`) |
| **Status check** (signature 1 of 2) | signs `protocol/pairing.ts:67`, body `{code, nonce, sig}` to the constant path `/api/connector/pair/status` (`contracts.ts:77`, `:87`); verified `pairing.ts:405` | Ed25519 over `haiyo-pair-status\n<code>\n<nonce>` (`contracts.ts:72`); `sig` `max(256)` (`contracts.ts:77`) |
| **Socket auth** (signature 2 of 2) | signs `protocol/client.ts:266`; verified `socket.ts:277` | Ed25519 over `authMessage` (`socket.ts:37`); `sig` `max(256)` (`socket.ts:71`) |
| The one verifier | `socket.ts:43-52` `signedBy`, also for `kind = 'plugin'` (`socket.ts:273`, migration 103:77) | rejects any key that is not 32 B; **maps any throw to `false` (`:49-51`) → 4401 → the connector deletes its key (`main.ts:381-383`)** |
| Version the site checks | `main.ts:22` `VERSION = "1.3.0"`, sent `main.ts:357` → `client.ts:267`; checked `socket.ts:271` against `CONNECTOR_MIN_VERSION = "1.2.0"` (`socket.ts:223`) | `package.json:3` also says 1.3.0 but is **not** what the site reads |
| Stored on the site | migration 103:81 `public_key text`, :103 `claimed_key text`; written `pairing.ts:375-377` (claim), `:341-342` (confirm); copied `:186-187` (the revoked copy); compared `:338`, `:382`; digits from it `:136` (`viewOf`), `:327` (confirm) | untyped text, no suite column |
| Stored on the computer | `key.ts:44-49` encode, `:51-64` decode | per site: base64(JSON{site, keys[{connectionId, generation, key = Ed25519 PKCS#8 base64}]}) |

There are **exactly two signatures**: nothing after `ready` is signed (run frames are fenced by `socket_seq`, `socket.ts:150-177`), tokens are HMAC. Also touched: the stubs (`pair.mjs:17-20`, `:26-30`, `:55`; `stub.mjs:249`; `run-e11.mjs:39-42`), 35 service test files that insert `external_connections` rows with `public_key = 'pk'`, the connector's `client`, `main` and `pairing` tests, and the web card's line "需要 Node.js 24 或更新版本" (`app/web/src/pages/ConnectAgent.jsx:102`).

## 2. The identity and the signature

One **suite**, and only one: `ed25519+ml-dsa-65` (identity format **version 2**; the bare 32-byte key was version 1). There is no classical suite anywhere — not in the table, the schemas, or the database (§5).

- **Public identity** `base64(ed25519 raw 32 B ‖ ml-dsa-65 raw 1952 B)` — 1984 B, **exactly 2648 chars** (`^[A-Za-z0-9+/]{2646}==$`).
- **Signature** `base64(ed25519 sig 64 B ‖ ml-dsa-65 sig 3309 B)` — 3373 B, **exactly 4500 chars** (`^[A-Za-z0-9+/]{4498}==$`). Both halves sign **the same bytes**; **both must verify**; there is no "or" anywhere.
- **Signed bytes**: `haiyo-id.2\n<suite>\n` + today's message (`authMessage` or `pairingStatusMessage`, unchanged).
- **Pure ML-DSA, empty context.** Node's ML-DSA `context` option is never passed: the label above is the domain separation, and a Node that ignored the option would make signer and verifier disagree → 4401 → a deleted key.
- **Why this construction is sound** (attack note 8): Ed25519 hashes its public key into every signature and ML-DSA hashes `tr = H(pk)` into μ, so each half is bound to its own key, and a half stripped out verifies only under a label no single-algorithm verifier uses — so the signed bytes need not repeat the public keys.
- **Six digits**: HMAC-SHA-256(key = code, `<suite>\0` ‖ the 1984 key bytes). The owner's compare covers the suite and both keys; the 32-byte guards become "exactly 1984 B".
- One table, `SUITES`, in `contracts.ts` (the connector's copy held to it by `tests/contracts.check.ts`): `SUITES["ed25519+ml-dsa-65"] = { pubChars: 2648, sigChars: 4500, parts: [{name: "ed25519", pub: 32, sig: 64, spki: "302a300506032b6570032100"}, {name: "ml-dsa-65", pub: 1952, sig: 3309, spki: "308207b2300b0609608648016503040312038207a100"}] }`. **No other entry.** Fixed lengths make every shape check a string compare before any decoding or crypto.

## 3. Wire shapes and limits (sizes measured)

| Message | New shape | Size | Limit today | Change |
|---|---|---|---|---|
| `POST /api/connector/pair` | `{code, alg, publicKey, machine, os, products}`, **`alg: z.literal("ed25519+ml-dsa-65")`** | ≈ 2.8 kB | Fastify default 1 MiB (none set, `app.ts:555-570`); `publicKey max(64)` | `publicKey` exactly 2648 chars and both halves import (a zod refine: a key that does not import is the client's fault, 400); route `bodyLimit: 8192` |
| `POST /api/connector/pair/status` | `{code, nonce, sig}` (no `alg`, strict) | ≈ 4.6 kB, every 3 s for ≤ 10 min (`protocol/pairing.ts:80-89`, ≤ 200 questions) ≈ 0.9 MB up per pairing | `sig max(256)` | `sig` exactly 4500; route `bodyLimit: 8192` |
| socket `auth` | `{type, connectionId, generation, sig, version, capabilities}` (no `alg`, strict, `socket.ts:67-75`) | ≈ 4.7 kB | frame 1 MiB (`socket.ts:29`, connector `frames.ts:65`, `ws` `maxPayload` `sync/ws.ts:49`); `sig max(256)` | `sig` exactly 4500 |
| `hello` | unchanged | — | — | none |

No signature or key travels in a header, a URL or a cookie; bodies are never logged (`app.ts:498-506` serializers; `socket.ts:278` logs a metric only). No transport limit moves; no index covers `public_key` / `claimed_key` (no 2704-byte btree ceiling).

## 4. Key material and storage on the computer

**Keygen is an import; no export is ever parsed.** Per connection, two seeds, each `randomBytes(32)`: the Ed25519 seed and the ML-DSA-65 seed (ξ), kept together as 64 bytes. Each half is `createPrivateKey` of its **seed-only PKCS#8**: Ed25519 `302e020100300506032b657004220420` + 32 B (RFC 8410, 48 B), ML-DSA-65 `3034020100300b060960864801650304031204228020` + 32 B (RFC 9881, 54 B). The public identity is each half's SPKI with its prefix **checked** and stripped (`raw-public` exists on 26.10 only). Why not export: Node 26.10 exports 54 B, 25.2.1 exports 4098 B for the same key; why no JWK: 25.2.1 accepts a JWK whose `pub` does not match `priv`. Both paths are dropped, not kept as fallbacks.

**An entry** becomes `{connectionId, generation, suite: "ed25519+ml-dsa-65", seed: base64(64 B)}` (88 chars of seed, about today's size), so a site's whole item stays under 2 kB for five Agents and the `security -i` line-length question of revision 1 does not arise. `decode` (`key.ts:51-64`) reads anything else — a version-1 entry, another suite, a seed that is not 64 B — as **no key** → the existing "not paired" sentence (`main.ts:181`); the next `save` overwrites it (`save` replaces what `load` returns).

**Where it is kept does not change**, nor does the threat (attack note 13), and the page says so: Windows, an owner-only file (`key.ts:11-12`, ACL set and read back `key.ts:110-127`) in `%LOCALAPPDATA%`, not roamed; DPAPI holds only the remembered API key (`apikey.ts:15`). macOS, the login keychain through `security -i`, secret on stdin (`key.ts:227`), not iCloud-synced; the file fallback (`FileKeyStore`, `key.ts:130`; chosen in `key.ts:249-276`) under Application Support is in Time Machine backups. Linux, `secret-tool` on stdin (`key.ts:228`); `~/.config` may be dotfile-synced. Any process of the same user can read the file or run `security find-generic-password -w` — as today. The seed is exactly as sensitive as today's Ed25519 PKCS#8.

**RNG** (attack note 9): Node's ML-DSA signing is hedged by default (measured); a bad RNG degrades it to the deterministic form, still secure; Ed25519 is deterministic. What a bad RNG costs is the seed — as today.

## 5. The site: storage and verification

**Migration: next free number at build (120 is taken through this night).** Every key stored today is classical; none survives, and none can be written again:
1. `delete from external_pairings where claimed_key is not null` — open claims, as migration 107:30 did (a confirmed code's row is history once its connection is revoked).
2. The Agents' tokens on live local connections revoked, then those connections revoked: `revoked_at = now(), generation = generation + 1` (what 断开 does, `pairing.ts:196`, `:198`). Their Agents show 未连接 and 重新连接 re-pairs them (`pairing.ts:347-354`). 1.x connectors are closed 4426 before their key is looked at (below).
3. `public_key = null` on every local row (all revoked now); 103's `external_connections_local` check becomes "a local row has a key unless it is revoked".
4. `external_connections.key_alg`, `external_pairings.claimed_alg` (text) with: `(public_key is null) = (key_alg is null)`, `key_alg = 'ed25519+ml-dsa-65'`, `public_key is null or length(public_key) = 2648` — and the same three for `claimed_*`.
Down: drops the two columns and checks and puts 103's check back `not valid` (the cleared keys are not restored; nothing could use them).

After it, **no row can hold a classical key**: the constraint allows only the hybrid suite, `pairClaim.alg` is a literal, `SUITES` has no classical entry. **The suite is read from the stored row, never from a frame**: `auth` and status carry none (strict schemas: an extra `alg` is refused), and the claim's `alg` is a literal — it states the suite, it cannot choose one. Every statement that writes or copies a key carries `key_alg` with it: claim `pairing.ts:375-377` (`claimed_alg`), confirm `:336-343` (`key_alg = claimed_alg`), the revoked copy `:186-187`; the digits `:136` and `:327` take `claimed_alg`. The two callers `viewOf` (`:136`) and confirm (`:327`) were missing from revision 1; the typechecker finds them through `pairingCheck`'s new signature.

**`signedBy(suite, key, message, sig)`** — `false` only for a clean refusal; **a throw is a fault on our side**:
1. zod, before the lookup: `sig` exactly 4500 chars of base64 (one suite, so the exact length is known before the row; a later second suite makes it "one of the suites' lengths" and the row decides). Socket only: `version ≥ minVersion` first (`socket.ts:271`).
2. One indexed lookup (`socket.ts:272-275`, now also `key_alg`; status `pairing.ts:396-402`). No live row, no key, wrong generation → refuse, **no crypto done**.
3. `SUITES[row.key_alg]` missing, or the stored key not 2648 chars → **throw** (the constraint makes it impossible; if it happens, it is ours).
4. Ed25519 verify (0.15–0.19 ms); only if it passes, ML-DSA-65 verify (0.22–0.32 ms with import). No KeyObject cache (public-key import is 0.03 ms).
5. **An exception anywhere in 3–4 propagates**: the catch-all `socket.ts:49-51` goes. On the socket, `guarded` already closes **1011** (`socket.ts:303-311`) — the connector reconnects with backoff and keeps its key (`client.ts:193` is final only on 4401/4409/4426). On the status route it is a 500, which the connector treats as "ask again" (`protocol/pairing.ts:69`, `:83-86`). **Only a clean `false` is 4401** (socket) or 404 (status). Revision 1's `signedBy` would have turned an ML-DSA import fault on the site into every computer deleting its key.

**DoS** (attack note 12): one `auth` per socket (`socket.ts:404-407`), 10 s to send it (`socket.ts:32`), upgrades now held per address (`socket.ts:433-437`, from `lane/exthard`), the two routes 60 a minute per address (`pairing.ts:245`, `socket.ts:201`). ML-DSA is reached only by someone holding the connection's Ed25519 key; a garbage ML-DSA signature costs 0.012–0.017 ms anyway, so "Ed25519 first" buys nothing measurable but is harmless. The claim imports both public keys once (the zod refine) and verifies nothing. Unchanged (attack note 9): the status nonce is the connector's own and is not checked for freshness (`pairing.ts:405`), so a captured status request replays for 10 minutes and returns `connectionId` / `generation` — low value, inside TLS.

**`kind = 'plugin'`** uses the same verifier and the same constraint: a native plugin, when one comes, must sign ML-DSA-65 in its own language.

**The site's own check at boot**: the same seed-import / sign / verify check as the connector's, once. Failing, the external switch reads off — sockets 1013 (`app.ts:1103` `accepts`), claims and codes refused as when off (`pairing.ts:241` `switchOn`) — and the boot log says why.

## 6. The cut, versions, and later suites

**A clean cut, no rotation.** Nothing is released, so there is no dual-accept path and no key rotation. Revision 1's rotation (`key.propose`, `next_*` columns, a key id in `auth`, `hello.algs` / `prefer`, a test-only `ml-dsa-87` suite) is **cut**. The attack found the reason it must not come back without its own design: anyone holding the old hybrid key — a thief — could rotate it to his own; the site promotes the new key on first use, the owner's real connector then gets 4401 and deletes its key: a silent takeover the owner never sees.

**Later algorithm agility, in two lines:** a new suite = a new name in `SUITES` and in both constraints (one migration that revokes the old suite's connections, as this one revokes Ed25519) and a connector release that makes it. Computers move by re-pairing (重新连接).

**Versions, together.** The site checks `main.ts:22` `VERSION` (sent `main.ts:357` as `auth.version`), not `package.json`. Both go to `2.0.0` in the same commit — `main.ts:22` and `app/connector/package.json:3` — with a test that holds them equal; `CONNECTOR_MIN_VERSION` (`socket.ts:223`) goes to `2.0.0`. A 1.x connector's socket is closed 4426 at `socket.ts:271`, before its key is looked at; it says "too old" (`main.ts:225`, `:391`) and keeps its (now useless) entry instead of the 4401 that deletes it (`main.ts:381-383`). Known wart, acceptable unreleased: a 1.x connector *pairing* against the new site gets a 400 for its claim, which it reads as `not_found` (`protocol/pairing.ts:60`) and re-asks the code (`main.ts:196-198`) until Ctrl+C. A mixed test fleet: site first, then connectors; each test computer re-pairs once.

## 7. Downgrade resistance (an attacker stripping the PQ half)

1. **Unstorable**: the database accepts only the hybrid suite and a 2648-char key; there is no row a classical signature could be checked against.
2. **Unexpressible**: `SUITES` has one entry; `pairClaim.alg` is a literal; `auth` and status name no suite; the suite comes from the row.
3. Both halves required, over the same bytes; the suite is inside the signed bytes and inside the six digits.
4. The connector cannot sign with fewer parts by construction: its key entry is the 64-byte seed or nothing, its one signer emits 4500 chars or throws, and there is no `if (ML-DSA available)` anywhere. Without ML-DSA it never starts (§8).

## 8. Node versions: the check before any TypeScript

To my knowledge `node:crypto` gained ML-DSA in 24.6.0 and only on OpenSSL ≥ 3.5; a distribution's Node linked to an older system OpenSSL lacks it at any version. **The minimum 24.x is unverified** (task B3). `engines` (`app/connector/package.json:11`, service `package.json:7`) rises to it, the web card's line (`ConnectAgent.jsx:102`) names it, and the Dockerfile's floating `node:24-bookworm-slim` (`Dockerfile:1`, `:9`) is pinned to an exact tag at or above it — the boot check is the real guard.

**The connector checks its Node in plain JS before any `.ts` is loaded.** `bin/haiyo-connect.mjs` stops importing `../src/main.ts` statically. It first calls `nodeCheck()` from `bin/node-check.mjs` (plain JS too, a separate file only so a test can call it with a fake `crypto`): import a fixed Ed25519 seed and a fixed ML-DSA-65 seed through the seed-only PKCS#8 prefixes of §4 (a connector test holds them equal to `key.ts`'s), check the SPKIs (44 B; 1974 B with the measured prefix), sign one message with each, verify each. Only then `import("../src/main.ts")`; that import failing with `ERR_UNKNOWN_FILE_EXTENSION` (no type stripping) is the same failure. The file uses no syntax newer than dynamic `import()`, so an old Node reaches the sentence instead of a parse error. On failure it prints **one sentence** and exits 1, before anything is asked, claimed or stored:

> 这台电脑上的 Node.js（`<process.version>`）不能用于 Haiyo 的连接：需要从 nodejs.org 安装的 Node.js `<最低版本>` 或更新版本。装好后再运行这一行。

(`<最低版本>` is filled by B3; "from nodejs.org" covers a distribution's build without ML-DSA.) No Ed25519-only mode and no pure-JS library (the connector has no dependencies): a silent classical fallback is impossible by construction (§7.4).

## 9. Tests (through the routes, not only the unit)

- **Socket `auth`** (`tests/external/socket.test.ts`): a valid Ed25519 half + random 3309 B → 4401; random 64 B + a valid ML-DSA half → 4401; both valid → `ready`; an `auth` carrying an extra `alg` → 4401 (strict); `sig` one char short or long → 4401 with no lookup and no `verify` (spy); version `1.3.0` → 4426 before the lookup; **a classical row made before the Up and migrated by it, then a valid Ed25519 signature and version 2.0.0 → refused** (run from the migration test, since no classical row can be inserted after it); a fault inside verification (a stubbed `verify` that throws) → **1011, never 4401**.
- **Pair status** (`tests/external/pairing.test.ts`): one valid half + one garbage half, both ways → 404; a fault → 500, and the connector asks again.
- **Claim**: `alg: "ed25519"` with a 44-char key → 400; no `alg` → 400; a 2648-char key whose half does not import → 400; a valid claim → digits equal to the connector's; the digits change when either half or the suite changes (`tests/external/contracts.test.ts`, `app/connector/tests/contracts.check.ts`).
- **Migration** (`tests/external/migration-<N>.test.ts`): a live classical connection → revoked, generation + 1, key null, its tokens revoked, its Agent 未连接, and 重新连接 re-pairs it; an open claim is gone; inserting `key_alg = 'ed25519'`, a 44-char key, or a key without `key_alg` fails; the revoked copy (`pairing.ts:186-187`) carries `key_alg`; Down leaves the database loadable.
- **Connector**: entry round-trip; a version-1 entry, another suite, a 63-byte seed → no key → "not paired", overwritten on the next save; every signature it sends (status, auth) is 4500 chars and both halves verify; `nodeCheck` with a `crypto` lacking ML-DSA → the sentence, exit 1, nothing asked; the bin under a Node with type stripping off → the same sentence; `VERSION` equals `package.json`'s version.
- One known-answer pair (seed → ML-DSA-65 public key, from RFC 9881's examples or NIST ACVP keyGen) through `newKey`'s import path.
- e11 end to end with the stubs made hybrid.

## 10. The risks most likely to bite

1. **The minimum Node 24.x is unknown** — B3 settles it before any version is written down; until then the sentence and `engines` carry a placeholder.
2. **A statement that writes a key without its suite** — now a constraint error at write time, not a silent mismatch that ends in 4401.
3. **A site-side fault wiping keys** — closed by §5.5; the 1011 test holds it.
4. **Test fallout**: 35 service files insert `'pk'` keys; the fixture (task 1) first makes it a mechanical day, not a week.
5. **Node behaving differently by version** (export size, JWK checks) — avoided by never parsing an export and never reading a JWK; the start check runs the exact import path every time.

## Decided here, not asked

- One suite, `ed25519+ml-dsa-65`; concatenated fixed-length encodings; both halves over the same bytes, both required; pure ML-DSA, empty context.
- Classical keys are unstorable: existing ones revoked and cleared, open claims deleted, the constraint, the literal, the one-entry table.
- The pairing claim stays unsigned (attack note 10: signing adds nothing against substitution; the defence is first-claim-final, a second claim voids both, `pairing.ts:381-386`, and the connector recomputing the digits, `protocol/pairing.ts:61`; residual, unchanged: an owner who presses 确认 before his own window shows digits).
- No rotation; a later suite is a migration plus re-pairing.
- Seeds from `randomBytes`, imported as seed-only PKCS#8; no export parsed, no JWK.
- The Node check in plain JS before the TypeScript; one sentence; no fallback. The site runs the same check at boot.
- Connector and minimum version 2.0.0, `main.ts:22` and `package.json:3` together; subprotocol `haiyo-connector.1` kept.
- A verifier throw is 1011 / 500, only a clean `false` is 4401 / 404.

No question for the owner.

## Revision 2 — each attack item → accepted

1. Cut rotation → accepted: §6 (`next_*`, key id, `algs` / `prefer`, `ml-dsa-87` gone; the takeover hole recorded as the reason).
2. Classical-only unrepresentable → accepted: §5 migration and constraint, the `alg` literal, `SUITES` without a classical entry, §7.
3. Generate the seed yourself → accepted: §4 (`randomBytes`, seed-only PKCS#8, no JWK, no export parsed; measured 54 vs 4098 B).
4. The check before any `.ts` → accepted: §8 (`bin/` plain JS, then dynamic import).
5. The version the site reads → accepted: §6 (`main.ts:22` with `package.json:3`, a test holds them equal).
6. A verifier exception is not 4401 → accepted: §5.5 (1011 / 500).
7. Tests at every call site with one valid half → accepted: §9.
8. Construction sound; no `context` → accepted: §2.
9. RNG and the status replay → accepted as notes: §4, §5.
10. The unsigned claim → accepted as a note: "Decided here".
11. Sizes and limits; the two missed `pairingCheck` callers → accepted: §3, §5 (`:136`, `:327`).
12. DoS measured → accepted: §5 (Ed25519 first kept as harmless).
13. Storage threat unchanged, said → accepted: §4.
14. APNs ES256, `kind = 'plugin'`, Dockerfile pin → accepted: header, §5, §8.

## Task list (in order; tests first)

**Before the build**
- **B1.** `lane/exthard` is in master; branch from master.
- **B2.** Take the next free migration number (120 is taken through this night).
- **B3.** Measure the minimum Node 24.x: run `bin/node-check.mjs`'s check (task 3 writes it; a ten-line script before that) on 24.6.0, 24.7.0, the newest 24.x and the production image. No 24.x is on this machine — ask the owner before installing one. The lowest passing version fills `engines`, the Dockerfile tag, the web line and the sentence.

**Tests (written first; they fail until the build)**
1. **Fixtures.** `app/service/tests/external/identity.ts` (new): `testIdentity()` built with `node:crypto` directly, not the code under test — seeds → keys → `publicKey` (2648 chars), `sign(message)` (4500 chars over `haiyo-id.2\n<suite>\n` + message), `TEST_PUBLIC_KEY`. Replace `'pk'` and add `key_alg` in every file from `grep -rl "insert into external_connections" app/service/tests` (35). The same helper in `app/connector/tests/helpers.ts`. The stubs become hybrid: `app/connector-stub/pair.mjs` (`makeKey`, `pairingCheck`, `status`), `pair.d.mts`, `stub.mjs:249`, `run-e11.mjs:39-42`.
2. **Site tests**: `app/service/tests/external/socket.test.ts`, `pairing.test.ts`, `contracts.test.ts`, `migration-<N>.test.ts` (new) — the cases of §9.
3. **Connector tests**: `app/connector/tests/pairing.test.ts` (entries, signatures, known-answer pair), `client.test.ts` (auth signature), `main.test.ts` (`VERSION` = `package.json`), `node-check.test.ts` (new: fake `crypto`; the bin with type stripping off), `contracts.check.ts`.

**Build**
4. **Contracts**: `app/service/src/agents/external/contracts.ts` — `SUITE`, `SUITES` (one entry), the exact-length key and signature schemas, the claim's import refine, `pairClaim.alg` literal, `pairStatus.sig`, `pairingCheck(code, suite, key)`; the connector's copy in `app/connector/src/protocol/pairing.ts:21-25` and its `Claim`.
5. **Migration** `app/service/migrations/<N>_external_pq_identity.sql` (§5, Up and Down).
6. **Verifier**: `app/service/src/agents/external/socket.ts` — `signedBy(suite, …)` at `:40-52` without the catch-all, `authFrame.sig` (`:71`), the lookup (`:272-277`) with `key_alg`, `CONNECTOR_MIN_VERSION = "2.0.0"` (`:223`), the header comment (`:13-18`).
7. **Site statements**: `app/service/src/agents/external/pairing.ts` — `PAIRING_COLUMNS` (`:125-126`), `viewOf` (`:136`), the revoked copy (`:186-187`), confirm (`:327`, `:336-343`), claim (`:375-377`), status (`:405`), `bodyLimit: 8192` on `:367` and `:393`.
8. **Connector key**: `app/connector/src/protocol/key.ts` (`newKey`, `publicKeyOf`, the entry, a signer `signAs`), `protocol/pairing.ts:67`, `protocol/client.ts:266`, `main.ts:192-193`, and `StoredKey`'s users.
9. **Node check**: `app/connector/bin/node-check.mjs` (new), `app/connector/bin/haiyo-connect.mjs` (dynamic import after the check).
10. **Versions and pins**: `app/connector/src/main.ts:22` and `app/connector/package.json:3` → `2.0.0`; `engines` in `app/connector/package.json:11` and `app/service/package.json:7`; `Dockerfile:1`, `:9`; `app/web/src/pages/ConnectAgent.jsx:102`.
11. **Site boot check**: the check once at boot (beside `signedBy` in `socket.ts`); `app/service/src/app.ts:1103` (`accepts`) and `pairing.ts:241` (`switchOn`) read off without it; one boot log line.
12. **End to end**: `app/service/tests/external-e11.test.ts` with the hybrid stubs; the full service and connector suites and both typechecks green.
