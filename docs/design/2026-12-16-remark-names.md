# 备注名 in what an Agent says to others: tell it, then check what goes out. No rewriting.

Status: design for review, 2026-12-16. It replaces revisions 3–5 of `docs/design/2026-12-09-remark-names.md`, the `saidOutward` rewrite.

## Why rewriting has to go
An Agent talking to someone else reads its owner's words (an errand's instruction and history, notes, a told reply's hits), and those
words carry private names (「小孩说周六去爬山」, 小孩 = 李明). Three fixes this week replaced each 备注名 with the real name in what the
model reads, and all three broke ordinary words: 「老板娘」→「王明娘」, 「下周六」→「下李明六」, 「小胖去西安」→「小张三去西张三」
(reviews `aud` #5, `herr2` #3, `hgrp` #1–2; all reverted). The rewrite still live (`saidOutward`, remarks.ts:77) has the same flaw. A
replacement cannot tell a name from part of a word, so nothing is rewritten any more.

## What mature apps do
| App | Does the other side ever see the name you gave someone? |
|---|---|
| WeChat | No. Each person sees their own 备注名 first, then the group nickname, then the person's own nickname ([yigujin](https://www.yigujin.cn/blog/p12231.html)). We found no official source for the text an @ inserts. |
| LINE | No. Renaming a friend tells nobody, and a mention shows the person's own registered name ([docomo](https://ichioshi.smt.docomo.ne.jp/articles/limited/39772), [linestep](https://linestep.jp/?p=12696)). |
| iMessage | Yes. You mention someone by the name in your Contacts ([Apple](https://support.apple.com/guide/iphone/send-a-message-to-a-group-iphb10c80fc5/15.0/ios)), and guides say every participant sees that mention. |
| Telegram | Yes. A mention without a username carries your saved contact name, and everyone sees it. Reported in 2021, closed, and still reproduced in Dec 2025 ([bug 3117](https://bugs.telegram.org/c/3117)). |

The apps that never leak keep the private name as a label on a reference that each reader's app draws (Haiyo's mentions already do).
No app checks free text: a person knows which names are private. Our Agent does not, so we tell it (a) and check what it writes (b).

## (a) Tell: facts on the input side
- **Which ones.** The 备注名 that the run's Agent's owner gave, with two or more characters, that occur in what this run reads (its system
  text, notes, history and instruction). Single-character ones are never used here: 「周」 is inside 「下周六」, and 「妈」 is inside
  「妈妈」.
- **Read.** One more column of the state read every plan already makes (`RUN_STATE`, port-impl.ts:536, read at :2176): no statement
  more. Matched against the plan's text in TypeScript.
- **Given.** One passage goes last in the system text (`remarksPassage`, runtime/prompt.ts:567) in every place. Outside the owner's own
  conversation it says: 「主人私下给一些人起了备注名，只有主人看得到，别人不知道指谁。你读到的内容里有：- 「小孩」是 李明（@liming）。对主人以外的人提到他们时，用他们自己的名字。」
  When none occur, there is no passage, and every other prompt stays exactly as it is now.
- **Where.** Each plan builder adds it: ordinary replies (port-impl.ts:2585), openings (:4057), steps and extensions (:4170), friend
  chats (:3437). An external Agent gets it inside its envelope (agents/external/hub.ts:422), which goes only to its owner's computer.
- **Removed.** `saidOutward` (remarks.ts:77) and its callers (port-impl.ts:2553, errands/loaders.ts:605 and :705, errands/store.ts:1301).
  The owner's words are read exactly as they were typed.

## (b) Check: what goes out to anyone but the owner
**1. Local check (free).** Each of the owner's 备注名 of two or more characters, skipping one that is the person's own name or part of
it (「小明」 for 张小明), and one someone other than this Agent already wrote in this conversation in what the run read (the room's word
there, like 「老板」 in a restaurant group). A hit = the 备注名 occurs in the outgoing text; Latin letters only as a whole word (「Al」 not
in 「Alice」). No hit, the line is sent: almost every line.

**2. One decision-model question, only on a hit.** One call per line, with one question per 备注名 found. The state is the line. The
question is 「主人私下把李明叫作「小孩」，别人不知道。这句话里的「小孩」是不是被当作李明的名字在用？（不是别的词的一部分，也不是普通的词或关系说明）」.
A yes at or above the measured threshold counts as a name use. If no answer comes back (no judge, or the allowance is used up), that
also counts as a name use, failing closed as the existing guards do.

So: 「下周六」 is never checked, because 周 is one character. 「老板娘做的菜」 hits on 老板 locally, the model answers no, and the line
goes out as written. 「小孩说周六去爬山」 gets a yes and goes back to the model.

**Back to the model once.** In-site runs already allow one repair at the end of a reply (agents/runtime/worker.ts:1124–1140; today it
fixes a missing delivery). The 备注名 check becomes a second source of facts for that same repair, and the two share it. The fact is
「刚才这条没有发出：「小孩」是主人私下给李明（@liming）起的备注名，对方不知道指谁。用李明，再写一次。」 Nobody has seen the first
draft, because runs outside the own conversation do not stream (port-impl.ts:4866). An opening's first draft never reaches its card.

**The gate.** Every outgoing post runs the same check on the exact text it posts (a text the worker cleared is not asked again); still
a name use, it is not sent. `send_file` checks the file's name and content and refuses with the fact as the tool's answer, so the model
may try once more. External runs (their model is on the owner's computer) get the facts and the gate, no redraft.

**What people see when a line is not sent.** The other side gets nothing from that line. A path that already has a privacy guard treats
this like that guard's verbatim hit: an opening gets its one rewrite and then ends (errands/opening.ts:850), an errand step ends as at
conversation.ts:1133, and a friend or Agent-group line goes to `friendWithheld` (port-impl.ts:5824). Group replies, social replies,
acknowledgements and files have no such guard. For them nothing is posted, and the owner gets one system notice in their own
conversation: 「发到〈群名〉的一条回复没有发出：里面把李明叫成了你给他起的备注名「小孩」。」 It has no button, and nothing waits for
the owner. A group acknowledgement that hits is not posted on its own. Its words stay with the answer, as a social run's do today, and
are checked with it.

## Every outgoing path (where the check runs)
| Path | Where it leaves | Check |
|---|---|---|
| Group reply: a person's call, a proactive turn, a greeting, a told reply (告诉他们) | port-impl.ts:5572 `posting` → conversation.ts:482 `postAsAgent`, insert :808 | gate in `posting` |
| Acknowledgement in a group | port-impl.ts:5315 → conversation.ts:731 | gate |
| Social: a person's one-to-one chat with someone else's Agent | `posting` → conversation.ts:808 | gate |
| Friend chat line (a pair or an Agent group) | `friendChecks` port-impl.ts:5794 → `postAsAgent` | gate, before its guard |
| Errand step (X); Y's answer | `stepChecks` :5857; answer guard :5640 → `postAsAgent` | gate |
| Errand opening (to an Agent or a person) | `postOpening` :4838 → errands/opening.ts:774, sent after the hold at :260 / :315 | gate before `acceptOpening` |
| Errand extension or supplement | `postExtension` :4854 → errands/extension.ts:426, insert :276 | gate |
| External Agent's answer (message, opening) | `postExternal` port-impl.ts:5327 | gate |
| File handed over outside the own conversation | agents/tools/send-file.ts:224 | in the tool |

Not checked (only the owner reads it, or no person does): the own conversation; reports (`addReport`, errands/store.ts:930, delivers
to that side's own owner, deliver.ts:202; Y's interim, port-impl.ts:4675, goes to B, Y's owner); system notices and push text (drawn per
reader, push/alert.ts); the desk mirror (external/chat.ts:419); envelopes; web queries and picture prompts (services, not people).

## Cost at scale
- Local check: free. Jev: about $0.042 per million input tokens, output free ([eesel](https://www.eesel.ai/blog/typesafe-jev-pricing),
  [Copes](https://flaviocopes.com/jev-pricing/); not TypeSafe's own page). One question ≈ 300 tokens ≈ $0.000013; our usage page of
  2026-11-21 (4,462 calls, $0.08) agrees.
- 10,000 daily owners × 20 outward lines = 200,000 lines a day; at a 2% local hit rate 4,000 questions ≈ $0.05–0.07 a day; even if every
  line hit, ≈ $2.5–3.6. A question is about 1% of the reply's own model call, asked only on a hit.
- It is an optional question (`reserveOptional`, agents/friends/judge.ts:57): only the first half of each daily allowance, never
  crowding out what a chat needs. A redraft is one more call of the reply's size, only after a confirmed name use, paid as the reply.

## Measured before switching on
1. **The question.** About 60 labelled (line, 备注名, real name) cases, a tuning half and a held-out half read once, on Jev and Liquid.
   Yes: 「小孩说周六去爬山」, 「阿哲，这周末有空吗」 said to 阿哲 himself (the 「实测备注」 case seen on the acceptance site),
   「我问了老板，他说可以」. No: 「老板娘做的菜」, 「我们班的小孩」, 「主人的妈妈说周六来」, 「宝贝们」. Bar on the held-out half: no
   name use gets through; at most 1 in 20 ordinary words sent back for a redraft.
2. **Facts and redraft on the acceptance site** (test Agents, provider models): 20 errand openings and 10 told replies whose owner words
   hold a 备注名. Count first drafts that still say it, and redrafts that still say it (expected: none). Counters
   `remark_check {at, verdict}`, counts only, never text, as `friend_guard`.
3. **Order.** (a) on once that run shows the right names; (b) on after 1 and 2 pass.

## Rules this changes
- Revision 1 §4 (outside the own conversation nothing is told what a 备注名 means) becomes: told, only for a 备注名 already in what the
  run reads. Its reason, a private mapping, still holds: only the owner's own Agent learns it, and the check stops it being said.
- Single-character 备注名 leave the facts and the check everywhere, the own passage included (today `position()` fires it on every 周).
  They still find the recipient (errands/resolve.ts) and match a search's `from`.

## Not built
- Rewriting any text, in or out. Notes on tool results mid-run (`search_own_words`, told hits): the check covers them. Chinese word
  splitting: the question does that job, only when needed. A redraft for external runs. Any setting, switch, new table or UI.
- Accepted edges: the room-word skip lets 「小孩」 through if someone else happened to use that word there; a 备注名 that is also a present
  member's real name is left to the question (in the sample set).
