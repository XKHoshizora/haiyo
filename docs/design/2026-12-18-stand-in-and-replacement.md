# When a site model fails, and when a better one comes · 2026-12-18

Slice 3 of [2026-12-16-admin-models-and-services.md](2026-12-16-admin-models-and-services.md), made simpler. It replaces that page's "Busy" and "Replacing keeps the site model's id" wherever they differ.

## One idea

An entry of a site model may name **another site model** that answers in its place:

- `instead: "<id>"` — always (换成另一个模型). The operator replaced it.
- `standIn: "<id>"` — only while the model itself does not answer (备用).

Nothing else moves. Agents, memory choices and jobs keep the id they chose; no row of anybody's is edited. Taking it back is removing the field, or restoring an earlier version. Because the model that answers is a site model with its own id, everything learned (token ratio, refused fields, recordings) stays keyed by that id and is right without any change. The earlier plan (a new route under the old id) needed all of that keyed anew.

## Who may take over whom: one rule, `mayTakeOver(a, b)`

`b` is another model on the list, offered to everybody or 不给新的人选, not itself replaced; and it can do what `a` can: sees pictures, reads PDFs, uses tools whenever `a` does; and no company behind `b` may train on what it is sent, or forbids serving others, unless the same already holds for `a`. People chose `a` with those facts in view; nobody is moved to a vendor that trains without choosing it. A model at 不花点数 takes a stand-in only among 不花点数 ones (else a fault would silently cost people points, or cost the site without bound).

Both pages list only models that pass; the command checks again; so does the builder (a pair that no longer passes is ignored with one log line, and the model answers for itself). The small-judgement model is not a site model and is untouched.

## What people pay

Never more than for the model they chose: the cheaper of the two for an ordinary reply (the same estimate as on the page), with the pot (免费/付费) of the chosen model, or 免费 if the new one is. The site pays the rest. Only one exception: a 不花点数 model replaced for good by one that costs something costs that one's points, said before saving. A run keeps the price it was admitted at, as today.

## Where it is read

- **Replacement** is applied when the list is built (`site-config.ts buildSite`): the entry's `SiteModel` becomes `b`'s (address, abilities, window, name) under the old id, with the terms above and `as: b.id`. So the picker, saving an Agent, admission, memory, looks and the recipients' notice see it with no code of their own. It is offered to no new people. `resolve.ts` uses `as ?? id` for the upstream and the name in records, so the line under a reply and the usage page name the model that really answered. Replacing `b` later re-points everything that named `b`.
- **Stand-in** is applied where a site model is resolved (`siteCallable`): if `a` is resting and `b` is not and has its key, `b` is called, on `a`'s terms. One hop only.

## Resting

In memory, per process, by the model called; nothing typed, nothing stored; cleared by any publication or key change. Fed by the gateway at the end of every call to a site model:

- 429: rests as long as the vendor's `Retry-After` says, at most 10 minutes; without it, 60 s.
- a refused key, or a model the vendor does not serve: rests 10 minutes.
- two failures in a row of any other kind (5xx, no connection, time-out): 60 s, doubling to 10 minutes.
- a call that answers clears it. A call stopped by us, a too long input and a refused recording say nothing.

Resting only chooses the stand-in. A model without one is called as always, so a wrong guess can never silence the site. After the rest the next call goes to the model itself again.

**The reply that meets the failure.** It ends and is tried again by today's automatic retry, which already exists for exactly this, but at once instead of after 20 s when the model now resolves to another one. A refused key or model also becomes a passing failure in that case. No reply changes model halfway, and no new kind of retry is made. One failed 5xx rests nothing, so its retry waits as today; the second one goes to the stand-in.

## The page (模型与功能)

- A model's drawer gets 备用模型 (a list, 不设) and 换成另一个模型. Both show per choice: name, company, about how many points a reply costs.
- Replacing says before saving: "用着 A 的 12 个 Agent 会改由 B 回答，大家付的点数不会变多。随时可以换回来。" and, when it is so, "差价由站点付" . After: the row of A reads "已由 B 代替" with 换回来.
- A stand-in from the same connection says "同一家：那家坏了会一起停".
- On top, only while something is wrong: "A 现在连不上（14:02 起），正由 B 回答" or "…没有备用，大家暂时收不到回复", and "密钥被拒绝" with the way to 供应商.

People: the picker says 由 X 处理，出故障时由 Y 处理; the recipients' notice lists the stand-in's company with its purposes from the day it is set. The editor of an Agent on a replaced model says once, in place: "原来的 A 已换成 B". No push, no mail to people.

## Not built

Priorities, several stand-ins, load sharing, a health history, probing calls, moving Agents' rows, mails (slice 5).
