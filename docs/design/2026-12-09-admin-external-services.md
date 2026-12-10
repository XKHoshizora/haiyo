# 外部服务 — the site's keys for outside services, kept in the back office

Status: design for review (2026-12-09). Builds on `2026-12-07-admin-foundation.md` (the dispatcher, audit, operator login).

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
