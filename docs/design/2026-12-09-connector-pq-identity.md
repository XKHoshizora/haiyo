# The connector's identity, post-quantum: a tagged key and a hybrid signature

2026-12-09 · design only, no code changed · for the builder of `haiyo-connect` 2.0.0 and its site side.
Owner's decision (2026-12-08): post-quantum before release. Transport (TLS 1.3, X25519MLKEM768) and stored secrets (AES-256-GCM, HMAC-SHA-256) are already fine; the one asymmetric key of ours is this identity key.

**What was and was not measured for this page.** The code was read (every "today" below cites it). Sizes are FIPS 204's (public key 1952 B, signature 3309 B — the latter measured on this Node before this page). **Timings are estimates**: running Node was not permitted in the session that wrote this, so §9's experiment measures them before any code.

## 1. Today (what changes)

| What | Where | Today |
|---|---|---|
| Key made | `app/connector/src/protocol/key.ts:40`, called at `main.ts:169` | Ed25519, one per pairing |
| Public key as it travels | `key.ts:42`; schema `app/service/src/agents/external/contracts.ts:39-42` | raw 32 B, base64, exactly 44 chars, `max(64)` |
| **Pairing claim** | connector `protocol/pairing.ts:50-56` (sent `main.ts:170`); site `pairing.ts:369-392` | **carries the public key, signs nothing** — the key is bound by the six digits |
| Six digits | `contracts.ts:49-53`, connector `protocol/pairing.ts:15-19` | HMAC-SHA-256(code, raw key), both sides throw unless 32 B |
| **Status check** (signature 1 of 2) | signs `protocol/pairing.ts:61`; verified `pairing.ts:406` | Ed25519 over `haiyo-pair-status\n<code>\n<nonce>` (`contracts.ts:72`); `sig` `max(256)` (`contracts.ts:74`) |
| **Socket auth** (signature 2 of 2) | signs `protocol/client.ts:263`; verified `socket.ts:217` | Ed25519 over `authMessage` (`socket.ts:37`); `sig` `max(256)` (`socket.ts:71`) |
| The one verifier | `socket.ts:43-52` `signedBy` | rejects any key that is not 32 B |
| Stored on the site | `migrations/103_external_agents.sql:81` `public_key text`, `:103` `claimed_key text`; written `pairing.ts:343-344`, `:377-380`; copied `pairing.ts:188-189`; compared `pairing.ts:384` | untyped text, no algorithm column |
| Stored on the computer | `key.ts:46-49` | per site: base64(JSON{site, keys[{connectionId, generation, key = PKCS#8 base64}]}) |

There are **exactly two signatures** and no others: nothing after `ready` is signed (run frames are fenced by `socket_seq`, `socket.ts:126-152`), tokens are HMAC. Also touched: `app/connector-stub/pair.mjs`, `stub.mjs`, `run-e11.mjs` and ~35 service tests that insert `public_key` rows.

## 2. The identity and the signature

One **suite** names everything: `ed25519+ml-dsa-65` (suite ids are lower-case, `+`-joined, fixed order; this is identity format **version 2**, the bare 32-byte key being version 1).

- **Public identity** `{ alg: "ed25519+ml-dsa-65", key: base64(ed25519 raw 32 B ‖ ml-dsa-65 raw 1952 B) }` — 1984 B, **exactly 2648 base64 chars**.
- **Signature** `base64(ed25519 sig 64 B ‖ ml-dsa-65 sig 3309 B)` — 3373 B, **exactly 4500 chars**. Both halves sign **the same bytes**; **both must verify**; there is no "or" anywhere in the verifier.
- **Signed bytes**: `haiyo-id.2\n<alg>\n` + today's message (`authMessage` or `pairingStatusMessage`, unchanged). The suite is inside what is signed, so a half lifted out of a hybrid signature is not a valid signature under any other suite.
- **Six digits**: HMAC-SHA-256(key = code, `<alg>\0` ‖ the 1984 key bytes). The owner's compare therefore covers the suite and both keys; the 32-byte guards (`contracts.ts:51`, connector `pairing.ts:17`) become "the exact length of the suite".
- Fixed lengths per suite mean every shape check is a string-length compare before any decoding or crypto. One table, shared by both sides through `contracts.ts`: `SUITES[alg] = { parts: [{name, pub, sig, spkiPrefix}], rank }`.

## 3. Wire shapes and limits

| Message | New shape | Size | Limit today | Must move? |
|---|---|---|---|---|
| `POST /api/connector/pair` | `{code, alg, publicKey, machine, os, products}` | ≈ 2.8 kB | Fastify's default body limit (none set, `app.ts:551-566`: 1 MiB); `publicKey max(64)` | **schema only**: `publicKey` exactly `SUITES[alg]` length; add a route `bodyLimit` of 8 kB to the two connector routes (tighter, they have no session) |
| `POST …/pair/:code/status` | `{nonce, sig}` | ≈ 4.6 kB, every 3 s for ≤ 10 min (`protocol/pairing.ts:74-76`) ≈ 0.9 MB up per pairing | `sig max(256)` | **schema only**: exactly 4500 |
| socket `auth` | `{type, connectionId, generation, sig, version, capabilities}` (no `alg`: §7) | ≈ 4.7 kB | frame 1 MiB (`socket.ts:29`, `frames.ts:65`, `ws` `maxPayload` `sync/ws.ts:49`); `sig max(256)` | **schema only**: exactly 4500 |
| `hello` | gains `algs: [accepted…]`, `prefer` | +60 B | — | no (the client reads only the fields it knows, `client.ts:258-261`) |

No signature or key travels in a header, a URL or a cookie; **no transport limit moves** — only the three zod bounds.

## 4. Key storage on the computer

**Correction to the brief:** the identity key is *not* in DPAPI on Windows. It is an owner-only file (`key.ts:11-12`, ACL set and read back `key.ts:106-124`); DPAPI holds only the remembered API key (`apikey.ts:14`, `:117`). macOS: login keychain through `security -i` with the secret on a stdin command line (`key.ts:223`); Linux: `secret-tool` on stdin (`key.ts:224`), file fallback (`key.ts:245-256`).

**Store the 32-byte ML-DSA seed, not the expanded key.** An entry becomes `{connectionId, generation, alg, key (Ed25519 PKCS#8, as now), pq (ML-DSA seed, base64, 44 chars)}` — about +80 chars per connection, so a site's whole entry stays under 2 kB for five Agents. The naive alternative (OpenSSL's default PKCS#8 with the 4032-byte expanded key) is ≈ 7.3 kB per connection after the two base64 layers, all connections of a site in one keychain item (`key.ts:23-25`) and one `security -i` line.

| Store | Size limit | With seeds |
|---|---|---|
| Windows file | none | fine |
| Windows DPAPI (if the key ever moves there) | none that matters (arbitrary byte arrays, stdin) | fine |
| macOS keychain | none documented for a generic password; **the line length `security -i` accepts is not known to me** — the real risk for 7 kB+ values | fine (same order of size as today) |
| Linux secret service | none documented; implementations vary | fine |

The key is rebuilt at load from the seed as seed-only PKCS#8 (RFC 9881: DER prefix `3034020100300b06096086480165030403120422 8020` + seed). Whether this Node imports that form is §9's first question; fallbacks in order: JWK `priv` (seed) + `pub`, then full PKCS#8 with the keychain line length measured first. `decode` (`key.ts:51-64`) reads an entry without `alg` as **no key** → the existing "not paired" sentence (`main.ts:158`).

## 5. The site: storage and verification

**Migration 118** (117 is the latest): `external_connections.key_alg text` and `external_pairings.claimed_alg text`, both null exactly when the key is null (extend 103's checks), `check (key_alg in ('ed25519', 'ed25519+ml-dsa-65'))`; existing rows are back-filled `'ed25519'`. `public_key` / `claimed_key` stay `text` (a 2648-char value is TOASTed out of line; one extra fetch per socket auth). `next_public_key`, `next_key_alg` (null) are added now for §6. Every statement that writes or copies the key carries the suite with it: `pairing.ts:188-189` (the revoked copy), `:343-344`, `:377-380`, and the same-claim compare `:384`.

**Order, cheapest first** — `signedBy(alg, key, message, sig)`:
1. zod: `sig` is exactly the suite's length and base64 (string compare). Socket only: version ≥ `minVersion` (already before the lookup, `socket.ts:211`).
2. One indexed lookup (`socket.ts:212-215`; status `pairing.ts:397-403`). No row, no key, wrong generation, or `key_alg` not in the accepted set → refuse, **no crypto done**.
3. Ed25519 verify (est. ≈ 0.1 ms).
4. Only if 3 passed: ML-DSA-65 verify (est. 0.1–0.3 ms including import of the 1952-byte key; no KeyObject cache until the experiment says it matters).

**DoS bound before verification.** Socket: one `auth` per socket (`socket.ts:249-252`), 10 s to send it (`socket.ts:32`), and ML-DSA is reached only by someone holding the connection's Ed25519 private key — so an outsider's cost per socket is one lookup, **the same as today**. Status: 60 a minute per address before the handler (`pairing.ts:85`, `:247`), verification only for a code that exists and is claimed (`pairing.ts:406`). Claim: same 60 a minute; the claim imports both public keys once (so a stored key always imports) and verifies nothing. Unchanged and noted, not fixed here: connector upgrades are outside the per-address ceiling (`app.ts:440`).

## 6. Transition and agility

**Now: a clean cut.** Nothing is installed anywhere, so there is no dual-accept code path at all. The site accepts only `ed25519+ml-dsa-65`; `CONNECTOR_MIN_VERSION` (`socket.ts:168`) and `package.json:3` go to `2.0.0`. An old test connector is closed 4426 before its key is looked at (`socket.ts:211`) and says "too old" (`main.ts:196`) instead of 4401, which would make it delete its key (`main.ts:305-307`). Back-filled `'ed25519'` connections stay as rows, show offline, and are re-paired with the existing 重新连接 path (`pairing.ts:349-356`). **A mixed test fleet needs only**: site first, then connectors; each test computer re-pairs once. Known wart: a 1.x connector *pairing* against the new site gets a schema 400 and prints "code not found" (`protocol/pairing.ts:54`) — acceptable unreleased.

**Afterwards: rotation over the authenticated socket, built now** (slice 2, same release), so a third algorithm never means re-pairing:
- After `ready`, a connector whose suite is not the site's `prefer` (and whose own built-in table ranks `prefer` higher) makes new key material, **persists it as `pending`**, and sends `key.propose {alg, publicKey, sig}` — `sig` made by the **old** identity (all its halves) and the **new** one over `haiyo-id-rotate\n<connectionId>\n<generation>\n<oldAlg>\n<newAlg>\n<sha256 of new key>\n<this socket's hello nonce>`.
- The site verifies both, compare-and-swaps `next_*` (where id, generation and `public_key` still match), answers `key.proposed`. The connector then marks `pending` acknowledged and authenticates with it from the next socket; the site accepts the current key or `next_*` (told apart by an 8-byte key id in `auth`, so still one verification per socket) and promotes `next_*` on its first successful use. A lost ack leaves the connector on the old key, which the site still accepts; re-proposing the same key is answered the same. At no point does the connector hold only a key the site refuses.
- **Add a suite**: ship it in a connector release → site lists it in `algs` → set `prefer` → raise `minVersion`. **Retire one**: after a window, drop it from the accepted set; only connections that never came online in the window re-pair. Because the old *hybrid* signs the rotation, a break of either half alone does not let an attacker rotate someone's key.
- Tested for real with a second suite, `ed25519+ml-dsa-87`, accepted in test configuration only.

## 7. Downgrade resistance (an attacker stripping the PQ half)

1. **The suite comes from the stored row, never from the frame**: `auth` and status carry no `alg`; a 64-byte signature against a hybrid connection fails the length check.
2. Both halves required; the suite is inside the signed bytes and inside the six digits.
3. No Ed25519-only accept path exists in the code after the cut (the accepted set is a constant, not configuration, in production).
4. Rotation only moves up in rank, checked by the site **and** by the connector against its own table — the site's `hello.prefer` cannot talk a connector down.
5. The connector never signs with fewer parts than its stored entry's suite, and never falls back when ML-DSA is unavailable (§8).

## 8. Node versions

To my knowledge `node:crypto` gained ML-DSA in **24.6.0** (JWK for it in 24.7.0), and only when built on OpenSSL ≥ 3.5 — a distribution's Node linked to an older system OpenSSL lacks it at any version. Both packages say only `>=24` (`app/connector/package.json:11`, service `package.json:7`). Decided: `engines` rises to the minimum the experiment confirms (expected `>=24.7.0`), and — because `engines` is advisory — the connector runs a **self-test at start, before it asks or claims anything**: generate, sign, verify with ML-DSA-65. On failure it prints one sentence (this Node is too old for Haiyo's connection; install the current Node 24) and exits 1. No Ed25519-only mode, no pure-JS fallback library (the connector has no dependencies today, `package.json:1-17`). The service runs the same self-test at boot and refuses to enable the external switch without it.

## 9. Tests, and the experiment before coding

**Experiment (half a day, one script, run on Windows, macOS, Linux and the production image):** (a) on Node 24.0, 24.5, 24.6, 24.7 and current: does `generateKeyPairSync("ml-dsa-65")` exist; (b) does the seed-only PKCS#8 import and give the same public key as the generating pair, and does the raw-1952 public key import with a fixed SPKI prefix; (c) time 2 000 × Ed25519 verify, ML-DSA-65 verify with and without key import, ML-DSA sign, keygen — on the production CPU; (d) round-trip a 2 kB and a 40 kB secret through `security -i` and `secret-tool` exactly as `key.ts:223-224` do. Go on if (b) holds and (c) gives a hybrid verify under 1 ms; otherwise take §4's fallback or add a KeyObject cache.

**Tests:** FIPS 204 known-answer vector through the same import path · hybrid verify fails when either half is flipped, swapped, truncated, or replaced by a valid signature of another message/suite · a 64-byte signature against a hybrid row is refused before any crypto (spy on `verify`) · ML-DSA verify is never called when Ed25519 fails · six digits differ when either key or the suite changes, and connector and site agree (`tests/contracts.check.ts`) · claim/status/auth bounds: one char short or long → 400 / 4401 · migration 118 up/down with back-filled rows, and the revoked copy keeps its suite · key store round-trip per platform, legacy entry reads as no key · self-test failure path prints and claims nothing · rotation: happy path, lost ack, replayed propose on another socket (nonce), propose to a lower rank, propose signed by only one old half · e11 end-to-end with the stub updated.

## 10. The five risks most likely to bite

1. **Seed import does not work on some Node/OpenSSL build** → full keys, and then the macOS `security -i` line length becomes a live question. The experiment settles it first.
2. **A Node that has no ML-DSA in the field** (distro builds, version managers pinned to early 24.x): the person meets a refusal at first run. The sentence must say exactly what to install; `engines` alone will not stop `npx`.
3. **A statement that moves the key without its suite** (`pairing.ts:188-189` is the easy one to miss) leaves a row whose key and `key_alg` disagree → permanent 4401 → the connector deletes its key (`main.ts:305-307`). The migration's paired-null check plus a length-per-suite check in the database catches it.
4. **Rotation's two-key window** is the only new state machine; a bug there strands a paired computer. Hence the persisted `pending`, the compare-and-swap, and the second real suite in tests.
5. **Test fallout**: ~35 service test files and three stub scripts build Ed25519 rows by hand; without one shared fixture (`testIdentity()`), the cut is a week of red tests rather than a day.

## Decided here, not asked

- Suite `ed25519+ml-dsa-65`, concatenated fixed-length encodings, both halves over the same bytes, both required.
- The pairing claim stays unsigned (possession is proved by the status signature and every socket); the six digits now cover suite and both keys.
- The suite is read from the site's row; `auth` and status never name one.
- Clean cut, no legacy accept path, no flag; connector and minimum version 2.0.0; subprotocol name `haiyo-connector.1` kept (run frames are unchanged).
- Seeds in the key store; the store's place on each system stays as it is (moving the Windows key into DPAPI is a separate question, not this one).
- Columns `key_alg` / `claimed_alg` / `next_*` in migration 118; keys stay `text`.
- Ed25519 verified first, ML-DSA only after it passes; no key cache until measured.
- Rotation frames built and tested in this release with `ed25519+ml-dsa-87` as the test-only second suite.
- No fallback on a Node without ML-DSA: self-test, one sentence, exit.

No question for the owner.
