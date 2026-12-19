# 管理员 — adding and managing operators in the back office · 2026-12-19

The owner, 2026-12-19, on "the back office has no way to add a second operator": 「这个是需要的」. Until now the only ways were two
maintenance commands on the host (`operator:bootstrap`, only when no operator exists; `operator:recover`), and the acceptance site's
test operator had to be made by a one-off script.

## What the earlier designs said, and what changes

`2026-12-07-admin-foundation.md` §4.4 deferred "other roles, operator management UI, owner-resets-operator" until a second operator,
and put two gates before one: passkeys or an access proxy in front of the admin host, and a runtime database role that is not the
owner's. `2026-12-11-admin-viewer-operator.md` was parked on those gates. Their reason: a second login is a second way in, and the
service's database credential is the owner's whatever a role says.

This page builds the **management** (the third thing §4.4 wanted before a second operator). It does not claim the two gates are met.
What it changes is who decides: the owner can now add an operator himself, on a page, and is told plainly on that page what a second
operator can do. The gates stay on the hardening list for production with their reason; on the acceptance site (test data only) a
second operator exists already by the owner's yes.

## The whole of it

**One role for now: 所有者.** The other four roles in code hold no permission, so an operator of such a role could do nothing; they are
not offered. A narrower role is designed when a real person with a narrower job appears (the parked viewer page shows it is not small).
So: an operator added here can do everything the owner can, and the page says so before adding.

**A page 管理员** (menu, with `operators.manage`): a table of every operator — name, login mail, 状态 (正常 / 已停用 / 还没设置密码),
added when, last signed in — with 「我」 on one's own row, and one button 添加管理员.

**Four commands**, through the dispatcher like every other (audited, replay-safe, one transaction):

| Command | Input | Does | Refused when |
|---|---|---|---|
| `operator.add` | mail, name | a login without a password, the `operators` row (owner), a single-use setup link mailed to that address | the address is an operator already (`operator_exists`); the setup mail cannot be queued |
| `operator.disable` | operator id | disabled; every session of theirs ends; **an unused setup or reset link of theirs stops working** | oneself (`own_account`); the last active owner (`last_owner`) |
| `operator.restore` | operator id | active again; signs in with what they had | — |
| `operator.reset` | operator id | sessions end, password, authenticator and backup codes void, a new setup link mailed, and the notice the recovery command sends | oneself; a disabled operator |

No role-change command (one role). No delete: an operator's audit rows name their id for ever; disabling is the end of an operator.

**Reuse.** `bootstrapOwner`, `recoverOwner` and `changeOperator` (`admin/operators.ts`) already do each of these for maintenance. Their
bodies are lifted into `addOperator(t, op, {email, name})` and `resetOperator(t, op, operatorId)` taking the caller's transaction; the
maintenance commands and the new dispatcher commands call the same functions. `changeOperator` is called as it is (it has had no
production caller). The dispatcher's context gains the operators' auth instance (`OperatorAuth`), which the routes already hold.
A command's setup mail is required as in bootstrap (`requireSetupMailQueued`): a login nobody can enter is not made.

**Mails.** The setup link to the new or reset operator (existing mail). To every active owner, the actor included, kind
`operator_action` (slice 5's table gains four lines): 新增了一位管理员 / 一位管理员被停用 / 被恢复 / 被重置, with that operator's login
mail — an operator's address is the one thing these mails may name of a person, because the owners must know who can now sign in.

**What the page says before adding** (in the dialog, not a checkbox): 「新管理员和你一样，可以发放点数、更换密钥、处理举报、添加和
停用管理员。添加后会给这个邮箱发一封设置密码的邮件，每一步操作都会记录，并发邮件通知所有管理员。」

## What stays owed (hardening, with the reason)

- Passkeys or an access proxy in front of the admin host, and a runtime database role that is not the owner's: before a second
  **human** operator in production. This page does not block on them; the owner is told in the report.
- Narrower roles; two-person approval above an amount.

## What could go wrong

| Danger | Why it cannot |
|---|---|
| The last owner locked out | `changeOperator` refuses `last_owner` and `own_account`; reset is never of oneself (the maintenance recovery stays for that) |
| A disabled operator comes back through an old link | Disabling deletes their `reset-password:` verifications; setting a password checks the operator is active |
| Adding with a typo'd address | The login cannot be entered without the mail; disable it and add again. No link is ever shown on a page |
| A stolen session adds an operator | Every active owner is mailed at once, with the address; disabling is one tap |
| Two owners disable each other at once | The owners' rows are locked in id order; the second is refused `last_owner` |
| The mail cannot be queued | The command is refused with nothing made (bootstrap's rule) |

## Tests

Service: each command through HTTP as an owner (made, mailed, audited, owners' notice once and not on replay); `operator_exists`;
`own_account`; `last_owner` with two owners racing; a disabled operator's sessions end and their unused setup link no longer sets a
password; restore signs in again; reset voids password and factors and mails; the maintenance commands still pass their tests through
the lifted functions; an operator without `operators.manage` is refused (a non-owner role row made by the test). Admin: the page lists,
the dialog's sentence, each action's dialog, own row has no actions. Looked at by Claude on the acceptance back office with its own test
operator: add a throwaway operator, see the mails in the outbox, disable it.

## Size

Service ≈ 250 lines + tests ≈ 350; admin ≈ 220 + tests ≈ 120. No migration expected.
