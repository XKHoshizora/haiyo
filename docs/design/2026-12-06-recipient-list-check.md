# The recipient, checked against the list of those named (2026-12-06)

One page. Owner's remark on the acceptance notes: a friend whose name is an everyday word (周末) is drafted to by 「问老王这周末有空吗」 —
"this should be solved by design, e.g. list the friends and ask the decision model".

## What is wrong today
The ask tool finds every known name that occurs in the owner's words (circle Agents, and since errands to a person, friends) and asks the
judgement model about EACH NAME ALONE: "is the assistant asked to contact `who`?" (`INTENT`, pass at `intentAt` 0.4). The model sees one
name and never sees who else is there. When the real recipient is someone we do not know (老王 is no friend), or is another name in the
same sentence, a word that merely looks like a name scores high on its own:

| owner's words | known names in it | today, each alone | wanted |
|---|---|---|---|
| 问老王这周末有空吗 | 周末 (friend) | 周末 0.66 → drafted to 周末 | nobody known |
| 问老王这周末有空吗 | 老王, 周末 | 老王 0.93, 周末 0.70 → asks back "which of the two" | 老王 |
| May I ask what time it is? Also tell Tom I'm late | May, Tom | May 0.98, Tom 0.99 → asks back | Tom |
| 帮我问问小周的团子，小周什么时候回来 | 团子 (小周's Agent), 小周 | 团子 0.89, 小周 0.51 → asks back | 团子 |
| 老张说屋里阳光不够，你帮我问问物业 | 老张, 阳光 | 阳光 0.41 → drafted to 阳光 | nobody known |

## The change
One more question per ask, asked ONCE with everyone at the table — `WHO`: the state is the owner's words; the options are the known names
that occur in them, each with who that is (你的好友 / 小林的 AI 助手 / 你自己的另一个 AI 助手), plus `other` (the one to contact is
someone not listed) and `nobody` (nobody is to be contacted now). Its answer is a probability per listed name.

It is used as a **second reading that can only take a name away**, never add one:
a name is the recipient only if it passes `INTENT` alone (as today) **and** `WHO` gives it at least `whoAt`. `INTENT` keeps deciding
several recipients (each name on its own merits: 「问问小周和老王」 passes both — a single-choice `WHO` splits them 0.60 / 0.33, which is
why `WHO` alone is not the judge); `WHO` removes the name that is "only a word here" or "only mentioned to the real recipient" (those score
0.00–0.04 in `WHO`).

Everything after the reading is unchanged: none left → the answer a turn naming nobody known gets; one → the preview card; two → the
ask-back. `WHO` is asked only when at least one name passed `INTENT` (so most turns cost nothing more; an ask costs one more cheap call).
No answer from `WHO` (budget, outage) → today's behaviour (the name stands; the preview card still names the recipient).

## Feasibility run (controller, 54 new synthetic sentences with 1–3 known names, zh / ja / en; production `INTENT`; model jev-latest)
| reading | wrongly drafted or asked back | real request missed |
|---|---|---|
| today: `INTENT` alone at 0.4 | 5 | 0 |
| `WHO` alone at 0.5 | 0 | 5 (two recipients; a known and an unknown one together) |
| **`INTENT` ≥ 0.4 and `WHO` ≥ 0.1** | **0** | **0** |
A feasibility run, not a measurement: `whoAt` is set only from a bench with a held-out half (rule: zero wrong pass on what `WHO` is for —
a name taken away wrongly is a missed request, so the rule here is the reverse of `intentAt`'s: **zero real recipients taken away, then
the most false ones removed**).

## Not in this change
Listing ALL of the owner's friends so that a nickname (老周 for 周明) can be matched: a different risk (a name that is not in the words at
all is chosen) — its own experiment later. The Agent-only path gets the same check (the table's third and fourth rows are Agent cases).

## Build
J3, after the pattern of J2 (the continuation judgement): the `WHO` question in `judge.ts` with dynamic options; `ERRANDS.whoAt` =
`threshold(null)` (closed: with null, no call and today's behaviour); wired in the resolver after `INTENT`; its own usage bucket; a bench
`calibration/errand-who.jsonl` (240 items, half held out; classes: common-word name alone / beside the real recipient, mentioned to the
recipient, the recipient's owner named, two real recipients, known + unknown recipient, plain single, no request at all); `--measure who`.
The controller measures and sets `whoAt`.

## Revision 2 — after the attack (Codex, `who-design-attack-codex.md`: REDESIGN, 9 BLOCK). What changes
R2-1 **Measure three readings on one bench BEFORE wiring anything** (attack 12, 2, 9). (a) today: `INTENT` per name; (b) `INTENT` per name AND `WHO` once (this page); (c) `INTENT` per name with the OTHER matched names added to its state (`others`), no second question — zero extra calls. The bench decides; (c) wins a tie (cheaper, simpler).
R2-2 **Nothing of the owner's circle goes into the question's options** (attack 4): `WHO`'s options are FIXED — `n1` … `n4` ("the 1st … 4th of `named`"), `other`, `nobody`; the matched spans go into the JSON state `{ said, named: [...] }` as typed, in order of first occurrence; who a name is (friend, whose Agent) is NOT sent. More than four matched names: no `WHO` (today's cap and ask-back already answer).
R2-3 **It judges typed names, not identities** (attack 3): one option per matched key; two friends of one name stay one key and the existing narrowing/ask-back decides between them; an owner's name that narrows an Agent (「小林的阿默」) keeps narrowing whatever `WHO` says of 小林 — `WHO` only removes a key from the RECIPIENTS.
R2-4 **Not on a clarification's reply** (attack 6): a reply to an ask-back is read as today.
R2-5 **The answer is read whole or not at all** (attack 5, 8): every option given a probability, summing to about 1; else no answer. No answer → today's reading stands (controller's ruling against the attack's "unavailable": the preview card names the recipient and holds 10 s, and an ask that fails because a second opinion was unreachable is worse than today — cost if wrong: today's behaviour during an outage). The disposition per key is stored with the instruction; a retry replays it, no second call.
R2-6 **What a removed key becomes** (attack 1): as if it were not in the words — the rule P1's fix B already set for a person key that fails `INTENT`; what the turn then is (`not_named`, an unnamed continuation judged by `CONTINUES`, …) is the existing path's business, unchanged.
R2-7 **The bench** (attack 7, 9): 300 items, half held out, split by name and by sentence template so a name or a template is on one side only; labels: the SET of recipients among the matched names, plus a flag `ambiguous` for sentences a careful reader could take either way (「问问周末有空吗」 with a friend 周末) — ambiguous items are reported apart and never count as an error either way. Classes add: two and three real recipients (joint and "separately"), a known and an unknown recipient together, a name inside a longer name, honorifics and nicknames on a matched name (周末哥, 夏目さん), a handle beside a name, negation and quotation, the same sentence with its names in the other order (option order must not matter), four matched names.
R2-8 **The rule that chooses** `whoAt` (or accepts (c)): on the tuning half, ZERO real recipients removed that today's reading passes; then the most false ones removed; the lowest threshold among ties; frozen before the held-out half is read once. A new wrong dispatch, a lost recipient, or fewer than half of today's false passes removed → nothing ships (`whoAt` stays null).

## Measured (controller, 2026-12-06; bench `calibration/errand-who.jsonl`, 300 items; model jev-latest)
| reading | tuning half: real recipients lost / false ones passed / sentences right | held-out half (read once, at the step frozen before) |
|---|---|---|
| (a) today, `INTENT` ≥ 0.40 | 2 / 23 / 123 of 146 | 0 / 18 / 131 of 147 |
| (b) `INTENT` ≥ 0.40 and `WHO` ≥ 0.02 (the only step that loses no real one) | 2 / 11 / 134 | 0 / 8 / 139 |
| **(c) `INTENT` with the other names in its state, ≥ 0.60** | **2 / 1 / 144** | **0 / 1 / 146** |
(c) wins on both halves with NO second question and no extra call: 22 of 23 (tuning) and 17 of 18 (held out) false recipients gone, no real one lost that today passes (the 2 lost on the tuning half are lost today too: two joint-recipient sentences). `WHO` as a single choice splits joint recipients and helps half as much. **Chosen: (c).** `WHO` is not built. What is left to do before it ships: the original `intent` bench measured again with the new wording (its single-name items have `others: []`) — `intentAt` must hold zero wrong pass there too.
