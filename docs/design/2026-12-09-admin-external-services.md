# 外部服务 — the site's keys for outside services, kept in the back office

Status: design for review (2026-12-09). Builds on `2026-12-07-admin-foundation.md` (the dispatcher, audit, operator login).

**Revision 2026-12-18.** The owner removed the step-up proof because repeated prompts interrupted work and blocked testing.
Operators enter their password and authenticator code at sign-in. Commands use that session until it ends.
Setting or clearing a key still requires the owner's permission and leaves an audit record without the key.

## Why

Every key the site uses to call an outside service (the chat models' gateway, the judgement model, the picture engines, web search)
is a deployment variable today. Changing or adding one means opening the hosting provider's console and restarting the service. The
owner asked why (2026-12-09): they should be changed on a page of the back office, take effect at once, and be kept as carefully as
people's own keys are.

How others do it (read 2026-12-09): LiteLLM keeps provider credentials in its database, encrypted with one deployment secret
(`LITELLM_SALT_KEY`), and its admin page adds or rotates them "with no config edits and no proxy restart"
([docs](https://docs.litellm.ai/docs/proxy/model_management)); n8n encrypts every stored credential with one instance key set at
deployment (`N8N_ENCRYPTION_KEY`) that never lives in the database
([docs](https://docs.n8n.io/deploy/host-n8n/configure-n8n/security/rotate-encryption-keys)). Same shape here: one deployment secret
stays outside, everything else moves in.

## The whole of it

```
 back office page 外部服务 ──► command secret.set / secret.clear / secret.test ──► table site_secrets (encrypted)
                                                                                        │
 any code that needs an outside key ──► siteKey(name) ──► the table's value, else the deployment variable of that name
```

1. **One table**, `site_secrets (name primary key, sealed, last4, updated_at, audit_id)`. `sealed` is the key encrypted exactly as a
   person's own provider key is (`providers/crypto.ts`, under `PROVIDER_KEY_SECRET`). `name` is the variable name the configuration
   already uses (`apiKeyEnv`), so nothing else in the configuration changes.
2. **One lookup**, `siteKey(name)`: the table's value when there is one, else the deployment variable of that name — so every key set
   the old way keeps working, and moving a key into the back office is one action with no step where the site has none. Every place
   that reads `env[apiKeyEnv]` today reads through it. Values are decrypted when asked for and held in the process only for a short
   time (the service is one replica, and a write clears the held value in the same process: a change is live for the next call).
3. **Three commands** through the existing dispatcher (permission → transaction → receipt → audit row):
   - `secret.set {name, value}` — stores it. The value is in the request alone: never in the receipt, the audit row, a log line, or
     an error; the audit row says which name, who, when, and the new last four characters.
   - `secret.clear {name}` — removes the stored one (the deployment variable, if any, is used again).
   - `secret.test {name}` — one cheap real call with the key as it would be used (the existing probe for model gateways; the
     smallest request each other service has), answering works / refused / unreachable. Stores nothing.
4. **One page**, 外部服务: a row for each outside service the site's configuration names — what it is for in plain words (聊天模型,
   判断模型, 画图, 照图改图, 联网搜索), whether a key is set and from where (后台 / 部署变量 / 未设置), its last four characters, when
   it was last changed, and three buttons: 更换, 测试, 清除. A key is typed in and never shown again.

## What stays out, and why

- **The service's own secrets stay deployment variables**: the database address, the two login secrets, `PROVIDER_KEY_SECRET`, the
  file store's keys (`SERVICE_SECRET_VARIABLES`). The service needs them before it can read the table at all, and
  `PROVIDER_KEY_SECRET` is what the table is sealed with. `secret.set` refuses those names.
- **Mail and push keys** (Resend, APNs): same mechanism, a later slice — losing mail locks the operator's own recovery, so that one
  is moved only after the page has been used for a while.
- **Non-secret settings** (which models the site offers, prices, the picture engines' JSON): the foundation's "later: a
  `site_settings` table of declared, writable keys". Its own design: those values are read into the configuration at start, and making
  them change live touches much more code. Until then a new *kind* of service still needs its setting changed the old way; rotating
  or replacing any key does not.

## Safety

- Only the owner role may run the three commands; `secret.set` and `secret.clear` ask for the operator's second factor again at the
  moment of the action (the foundation's re-authentication for high-impact actions).
- The names accepted are exactly those the running configuration refers to, minus the service's own secrets — no free-form names, so
  the page cannot be used to plant a value somewhere unexpected.
- The page never receives a key back: reads return name, source, last four, time.
- A stored key that cannot be decrypted (the sealing secret was changed) reads as "not set" for callers and is shown as 需要重新填写
  on the page; nothing crashes.
- Tests: a set key is used by the next model call without a restart; cleared → the variable again; the value appears in no log line,
  audit row, receipt or error (asserted over everything captured); refused names; another role is refused and leaves a refusal row.

## Build order

1. Migration + `siteKey` + every reader switched to it (no behaviour change while the table is empty).
2. The three commands with their tests.
3. The page in `app/admin`.
4. On the acceptance site: move the picture engine's key in from the page, draw a picture, then clear it and see the variable used again.

## Revision 2 — after the independent review (Codex, 2026-12-09; `extsvc-review-codex.md`)

Six things the first page had wrong or left open, each checked against the code and accepted:

1. **The admin page's command dialog keeps a command's whole input in the browser's session storage** until its answer comes
   (`CommandDialog.jsx`), so a typed key would sit there across a reload. For `secret.set` only the operation's id is kept; an
   uncertain answer asks for the key to be typed again.
2. **The service refuses to start unless every model's and the judgement model's key variable is set** (`config.ts`). With keys in
   the table that check would stop a site that has moved them. Start-up keeps checking the *names* (shape, not one of the service's
   own secrets, allowed destination) and no longer that a value is present; whether a key is there is found when it is needed, as
   the picture engines already do.
3. **Web search and both picture engines take their key once at start-up** (`app.ts`). They read through `siteKey` at each call
   instead. (A chat reply keeps the key it started with through its own tool rounds; the next reply has the new one. Said, not changed.)
4. **A picture engine's `apiKeyEnv` may today name any variable — including one of the service's own secrets**, whose value would
   then be sent to the picture vendor. Independent of this feature, and fixed with it: the same refusal the models' names have is
   applied to every `apiKeyEnv`, at start-up and again inside `siteKey`, whichever source answers.
5. **What is written down about a key**: the audit row holds the name only (names are capped at 64 characters, as the audit column
   is). The last four characters are kept in `site_secrets` for the page, and only for keys of 12 characters or more — a short key
   shows no characters at all; for a key that comes from a deployment variable the page shows none either (just 部署变量). The
   operation's fingerprint, kept for retry-safety, covers the name and the operation id, never the value.
6. **Sealing**: the same root secret and cipher as people's keys, with its own derivation label and with the row's name bound in as
   associated data, so a sealed value moved to another row, or a person's sealed key put in this table, does not open.

Also said plainly on the page: 清除 means "use the deployment variable again" (if one is set, it is live at once); `secret.test`
leaves an audit row like any command and may cost what one smallest call to that service costs.

Not taken: nothing — the review asked for no new table, limit or rule beyond these.

## Revision 3 (2026-12-10) — a key belongs to a USE, not to a variable name

The owner, on being shown "one row per key" (three uses sharing one key shown as one row): "不对吧？那我以后要是每个功能都单独用一个
密钥呢？". He is right, and the fault is in the model, not in the page: revision 1 keyed a stored key by the deployment variable's
name, so two uses that happened to read the same variable could never be given different keys from the page — the page could only
show that coincidence (three rows that move together, or one merged row). Which variable a use reads is deployment wiring; what the
owner thinks in is uses.

- **A stored key is kept per use.** The uses (slots): each chat-model key the configuration names (`chat_models:<n>`, in the
  configuration's order), the judgement model's channels (`judge:1` the main one, `judge:2` the spare), `image`, `image_edit`,
  `web_search`. `site_secrets.name` holds the slot.
- **The lookup** for a use: that use's own stored key if it has one, else the deployment variable its configuration names — exactly
  as today when nothing is stored. So with nothing stored three uses may share one variable; storing a key on 画图 changes 画图
  alone, and the other two go on as they were.
- **The page is one row per use**, always. 更换 / 测试 / 清除 act on that use only: one click, one spinner, one result, in that row.
  A row whose key comes from a variable that other rows also use says so in small words (「和 聊天模型、判断模型（备用） 共用」) — an
  explanation, not a coupling: giving this row its own key ends the sharing for it.
- `secret.set / clear / test` take the slot; a test checks that one use. The refusals of revision 2 stand (the service's own
  secrets, names outside the configuration — now: slots outside the configuration), and so do sealing (bound to the slot), the
  browser-storage rule, and what is recorded (the slot, never the value).
- Nothing stored yet on any site, so no data moves; the table keeps its shape.

## Revision 4 (2026-12-10) — mail moved in; push not yet

- **Mail** (slot `mail`, row 发邮件（验证邮箱、找回密码）), there while `MAIL_MODE=resend`. Its variable is fixed by the code
  (`RESEND_API_KEY`) and stays one of the service's own secrets, so no model, channel or engine may name it; the lookup reads it for
  `mail` alone. Start-up no longer asks for it (as revision 2 §2 for the models): a key set nowhere is one `site_key_missing` line,
  and mail waits in the outbox (still expiring at its own time). The sender reads the key at each call; a key changed while it is
  paused on a refusal is tried at once instead of after the pause. `secret.test`: Resend's `GET /domains` — free, sends nothing; a
  key that may only send is answered 401 `restricted_api_key` ([errors](https://resend.com/docs/api-reference/errors)) and counts as
  works.
- What the first page warned of stands: a wrong key stored for mail also stops the operators' own setup and recovery mails. 测试 on
  the row shows it before it matters, and 清除 returns to the deployment variable at once.
- **Push is not moved.** APNs tokens are signed with the `.p8` key and name it by its Key ID (`APNS_KEY_ID`) — not a secret, but new
  with every new key. A key replaced on the page without its id is refused by Apple until the variable is changed and the service
  restarted, so "更换, live at once" cannot hold with one value per slot. Moving it needs a slot that holds the key with its id, or
  the id in a settings table of its own: a design decision, left open. (Also: no APNs call proves a key without addressing a device.)

### Revision 4, addendum (controller, 2026-12-10) — a wrong mail key cannot lock the operator out

The reason mail was put off in revision 1: a wrong key typed on the page would also stop the mail an operator needs to get back in.
Answered in the sender, not by a rule on the page: when the provider refuses the back office's key and the deployment still carries
`RESEND_API_KEY`, that mail goes again at once with the deployment's key, and so does every next one until the back office's key is
changed (one error line says so). With no deployment key there is no spare, and 测试 on the row is what catches a bad key first.

## Revision 5 (2026-12-10) — push moved in: the signing key and its id are ONE stored value

Design, second form — rewritten after the independent review (Codex, 2026-12-10: six findings, all checked against the code and
taken; the review's remedies for one of them made the design longer, so that part is removed instead). The owner: do it.

**Why push was left out of revision 4.** Apple's push takes two things that belong together: the signing key (the `.p8` file's text)
and that key's id (ten characters, sent in every token's header). Changed apart, the new key is signed under the old id, Apple
answers 403 and every phone goes silent. The team id and the bundle id are not secrets and do not change with a key; they stay
deployment variables.

**The whole of it**

1. **One slot, `push`**, row 手机推送（iOS 通知）, there whenever the team id and bundle id are set — also when the deployment
   carries no key at all, so a site's first pair can be entered on the page (start-up builds the push sender on those two ids alone;
   whether a pair exists is found at each send, review §2). What is sealed is one value, the JSON `{"keyId","p8"}`: no way to store
   one without the other. It travels in the command's one secret field `value` (the dialog keeps only that field out of the
   browser's storage, review §6); the page shows the key id's last four — it is what Apple's console shows — and nothing of the `.p8`.
2. **更换** asks for both in one dialog (the `.p8` pasted or chosen as a file, read in the browser, both inputs cleared after the
   answer). The command checks what start-up checks today (ten capitals and digits; a P-256 private key) and refuses a pair that
   fails, saying which of the two is wrong. Nothing is stored then.
3. **One credential at a time, numbered.** The sender holds the pair it is using and a number that goes up whenever the pair in
   effect changes (更换, 清除; compared by id and key text at each send, so a change is seen before the pause check and before the
   held token is reused, review §3). When the number goes up: the held token is dropped, both hosts' connections are retired (their
   streams finish; new sends open new connections) and their pauses are cleared. Every request carries its number; a refusal that
   comes back for an older number changes nothing (review §4). An identical pair saved again changes nothing.
4. **No automatic fall-back to the deployment's pair.** Mail has one because a wrong mail key locks the operator out of their own
   recovery; a wrong push pair locks nobody out, and Apple's refusals are per environment, so a fall-back would need its own state
   per host (review §5). Instead the way back is 清除 — the deployment's pair again, at once — and the row tells the truth:
5. **The row shows what Apple last said**, per environment the site has devices in: 正式环境：最近一次送达成功 · 2 分钟前 /
   被苹果拒绝（密钥或编号不对）· 5 分钟前 / 还没有发过. That is the proof a pair works — a real push delivered with it — and it needs
   no test phone. **测试** only catches the plainly wrong: it signs a token and sends one request for a device that cannot exist to
   each host; `403 InvalidProviderToken` (or the token's other 403s) → 被拒绝; anything else → 苹果没有拒绝这把密钥；有通知送达后
   上面会显示成功. It never says "works" (review §1: a 400 for the device does not prove the key may send to this app).
6. **Rotation, said on the page in one line**: 在苹果后台新建密钥 → 这里更换 → 等上面出现送达成功 → 再去苹果后台吊销旧的.

**What stays out.** Team id, bundle id, which environment a device registered with. No second key kept for overlap (Apple lets old
and new both sign until the old is revoked).

**Tests.** A first pair entered on a site with no deployment key sends the next push without a restart, and after a restart; a pair
changed one minute after a token was issued signs the next push with the new id on a new connection; a refusal arriving late for the
old pair pauses nothing; an identical re-save keeps the token; id and key cannot be stored apart; the `.p8` and the token appear in
no log line, audit row, receipt, error, browser storage entry or proof request (paste and file); 测试 against a fake Apple answering
403 / 400 / nothing; the row's last answer per environment.
