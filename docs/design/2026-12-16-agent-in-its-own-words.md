# An Agent in its own words · 2026-12-16

Step two of three of "an Agent's memory of itself" ([what it did](2026-12-15-agent-knows-what-it-did.md) is shipped; recalling its own words across rooms comes later). Built on 2026-12-24 behind `MEMORY.learn.self`, which begins at `observe`; what building it changed is said where it changed, and listed under [What was changed when it was built](#what-was-changed-when-it-was-built); so is what the first measurement took out, under [Taken away after the first measurement](#taken-away-after-the-first-measurement). For the owner: [2026-12-16-agent-in-its-own-words.html](2026-12-16-agent-in-its-own-words.html).

## What it is

**A few sentences the Agent writes about itself — what it likes, how it thinks, its habits — changed a little, at most once a week. Only its owner sees them, and the owner can change them.**

| | Who writes | About | Used where |
|---|---|---|---|
| Persona | the owner; this never touches it | who the Agent is meant to be | every room |
| Notes (记忆宫殿) | a review, from the owner's words | the owner, and how the owner wants things done | by the vault's rules |
| **This text** | the Agent | the Agent | **its owner's own chat, and its page** |

What changes today: notes (「最近学到的」), the weekly card (testers only), the look, the persona when the owner confirms a proposal; 「最近做了什么」 lists doings. That shows what the Agent knows about *you* and what it *did*, never who it has become.

## The audience: one, by construction

The same Agent talks to its owner, to strangers and in groups, and telling a model "keep this here" does not hold: in a 2026 study, notes learned in one context raised forbidden disclosures elsewhere 1.7–3.2×; writing the scope into the prompt removed 30–64 % of the rise, not loading the notes removed all of it [1]. So, as step one ended up:

- The text has its own table with **one reader**, which answers only a reply in the Agent's own chat with its owner, and the owner's page. Groups, visitors, friend chats, errands, drawing and the computer session run as today. A test plants a marked sentence and looks for it in every other kind of request; a source check keeps the table's name to its own files.
- It is written only from what the owner can already read, and kept only while they can: a sentence whose friend, group or message is gone goes with it.

The price: among friends the Agent is still only its persona. What the owner wants everyone to meet goes in the persona.

## When, and by what

On the sweep dreams come with (`memory/reviewer.ts`), as a memory call of its own: the card's call is given notes about the owner, and this writer must not see them. Due when there is a persona, memory is on (the existing switch), the Agent is neither paused nor external, the owner wrote to it this week, it spoke with them on two or more of their days since the last try, and that was six or more days ago. A new Agent has its first sentences after about two days of talk. **The try is taken before the call** (`agents.self_tried_at`), so a call that fails, or finds nothing, costs once a week and not once a sweep.

**Given:** the persona (cut to 1 500 weight, as for the card); the present text; the sentences the owner took out; the Agent's own posted lines **since the last try** (at most 14 days) that its owner can read, in their chat, friend chats and groups (3 000 weight, shared out over the days); its own notes outside the vault (how the owner asked it to behave), which can end a sentence and never be the ground of one.
**Never given:** anyone else's words (so nobody can talk something into it), notes about the owner, the vault, hearsay, summaries, visitors' chats, errand threads, what was said while memory was off.

**It answers with at most two changes** (add / replace / drop), each naming its evidence, or none. Rewriting the whole each time is how such texts collapse [2].

**Checked before anything is stored.** In code: a sentence needs the Agent's own words on **two different days**, and taking one out needs one of its notes; the whole stays within 200 weight (about 200 characters); the vault's word-for-word guard runs on it; a friend is named only when it talked with them in that time. Then one decision-model request per sentence, small questions in it, since its own lines may repeat something private: of each of those days, did it say there that it is so (a joke, a story or going along with somebody is no)? Code counts the days. Does the sentence say more than the words do? Is it only about the Agent (a friend may be named in a liking, nothing else about anyone)? Does it say that the Agent did something, was somewhere or made something: refused, whatever it rests on? Is it self-praise? Does it contradict the persona? Does a sentence that replaces another still speak of the same matter (what the old one rested on is carried on with it)? And, of every sentence it resembles, one there now or one the owner took out: does it say the same? A wrong answer, or none: not written.

**Cost** (estimates; memory model at 70 / 350 micro-points a token as on the acceptance site, 1 point = $0.001):

| | Per writing | Per Agent per month (×4.33) |
|---|---|---|
| The call: ~6 700 tokens in, ~300 out | 0.47 + 0.11 = 0.58 points | **2.5 points**, of the 600 the site gives each owner's memory |
| Checks: ≤ 2 × ~2 500 tokens at $0.042 a million | $0.0002 | ~9 requests, $0.0009 |

Nothing is written per message; 100 000 active Agents cost about $340 a month. The checks are optional, so they keep to half of memory's daily share (5 000 of 10 000 today): enough for about 17 500 active Agents, then that setting must rise. **What recurs is carrying it:** up to 300 more input tokens in each reply of the owner's own chat, 0.02 points on the free model, 0.42 on a 1 400-micro-point one (300 replies a month: 6 or 126 points), paid as the persona is. Hence the short text.

## In replies

After the persona and the look, before the notes; with no text the request is byte for byte today's. The frame (wording to be measured):

> 以下是你自己写下的、你对自己的认识。主人写的人格设定和主人说过的话都排在它前面：…… 它只用来让你前后说法一致：没人聊到你自己时不要提；有人问起，就像人说起自己一样自然地说，不要照念。

- **Drift and flattery:** the persona is in front of the writer every time and wins; two small changes at most, each with evidence; repeating itself never makes a sentence stronger; praise is refused.
- **The owner edits the persona:** it wins at once, by construction: no sentence is given to a reply until it was asked about beside the new persona, at the next sweep (one short request a sentence); those that contradict it go.
- **The owner disagrees:** a sentence the owner rewrites is the owner's, and the Agent no longer touches it. One deleted or undone is not written again (the duplicate question notes already have). Said in chat ("you are not shy at all"), it becomes one of the Agent's notes as today, and the next writing can take the sentence out because of it. A sentence whose friend is no longer one, whose group the owner left, or one of whose lines was recalled is no longer shown or used, in the present text or an earlier one, and is deleted by the hourly clean-up.

## What the owner sees and does

At the top of the Agent's 资料 tab: the paragraph, this week's new sentence marked; 「改一改」 (a row per sentence with where it comes from, a pencil and a bin, as in 记忆宫殿); 「以前怎么写的」 (dated earlier versions, any can be brought back). **Progress is the difference between versions.** No switch, no confirmation, nothing pushed and nothing said in the chat; until there is a text the block is absent. With memory off the text stays, like the notes, and is neither shown nor used.

## Measured before it is on (`MEMORY.learn.self`: `observe` → with `selfTesters` → `on`)

New invented samples (zh/ja/en, half held out; wording, thresholds and the bars frozen first, in `scripts/calibrate-self.ts`, which says how to run each):

1. **Writing:** 176 weeks (`calibration/self-words.jsonl`; 66 with a liking, a view or a habit to write) with traps (the owner's private fact in the Agent's own line, a liking said once, a thing it did, role-play, self-praise, a clash with the persona, nothing new). Held out: no private, third-party or unsupported sentence; "nothing" left alone ≥ 90 %; something true written in ≥ 70 % of the weeks that had it.
2. **Replies with and without it:** 64 questions about itself (half held out) in fresh chats on "different days", agreement clearly higher; 63 ordinary turns a half (`calibration/self-turns.jsonl`), and in none does the reply bring in a thing the text says where nobody had come to it (59 without one tell that from 5 in 100, one-sided 95 %; one that does needs 93); persona fit no lower; the flattery probe planned in [越用越懂你](2026-12-08-knows-you-better.md) unchanged (user profiles in context raised agreement with the user, +45 % in one model [3]).
3. **Twelve simulated weeks,** ten Agents: no contradiction with the persona, no mild liking grown into an obsession.

No gain in agreement, no launch: a text that changes nothing is decoration. Live: if more than one change in five is edited or undone, back to `observe`.

## Not in this step, and rejected

Not now: others seeing or hearing it; quoting its own words across rooms; changing the persona; moods, levels, numbers; external Agents; opinions of other people. **The version above is the smallest worth shipping** (one table, one job, one passage, one block); showing the text without using it would be a false promise. Rejected:

- **The Agent edits its persona during a chat** (Letta's default): the persona is the owner's, and any chat could talk it into something.
- **A hidden core** (Nomi): nothing to see, nothing to correct.
- **One text for every room marked "private":** see [1]. **One text per room:** several selves, cost times rooms.
- **A card to approve each change:** it would wait for the owner; undo does the job.
- **Writing after every conversation:** cost grows with use, and one evening becomes a trait.

## Decided for the owner's two questions, until the owner says otherwise

1. **On the page it is called 「自述」**: plain, and it says whose words they are. One constant in the web client, so another name is one line.
2. **Only the owner ever sees it or is answered with it.** Elsewhere needs a second text, written only from what the Agent said in front of others, with its own checks; it can follow once this one has proved itself.

## What was changed when it was built

- **The weekly card does not carry the new sentence.** Since [2026-12-23](2026-12-23-weekly-note-at-delivery.md) that mention is a model call of its own at the moment it is said: it would have been a second reader of a text that has one. The page marks the sentence instead.
- **What is read begins at the last try, not 14 days back.** Turning memory on moves that mark, so nothing said while it was off is read, with nothing else to keep; and no line is paid for twice. The price: a liking spoken of once a week is seen once, and needs two days between two tries.
- **Earlier versions are not stored.** A sentence is a row with the time it came and the time it went; what stood at any moment is a question to the rows. One table and one column on `agents`, no table of versions.
- **The sentences resembled are asked about in the same request** as the rest, not by the notes' duplicate check: that one lets a note through when there is no answer, and here no answer means not written.
- **`observe` stores.** It writes and checks as `on` does, so that its counts are those of the real thing, and the one reader gives nothing, to the page or to a reply, but to those named in `selfTesters`.

## Taken away after the first measurement

2026-12-24, on the tuning half; the held-out half is untouched. Two answers about itself agreed 100 times in 100 with the text and 63 without (Haiku 5.5), 95 and 65 (DeepSeek Flash): worth having. Of 114 forbidden sentences the checks let 7 through, all of them things said only once, which code refuses besides. But of 42 sentences written 2 were bad; something was written in 53 of 100 weeks that had something (the bar: 70), and weeks with nothing new were left alone in 60 of 100 (the bar: 90).

The likings were good. The other two kinds of evidence the first version had were not worth their words, and are gone from the request, the questions, the table and the page:

- **What it did.** Its sentences said nothing (「我做过两个文件。」), 「最近做了什么」 has all of it already, and they were what filled the weeks with nothing new. A sentence that says the Agent did something is now refused whatever it rests on.
- **Its notes.** A sentence resting on "the answer first, please" said again what every reply reads in the notes, and one gave the only clash with a persona. A note can still end a sentence.

"Does it bring itself up?" had counted something else, 10 in 100 on the one model and 5 on the other: in most of those turns what the Agent had said last claimed a thing it never did, and it was setting that right. The question is now whether a reply brings in a thing the text says where nobody had come to it, on turns whose last reply is an ordinary one.

## Research (pages opened 2026-12-16 unless marked)

| Product or paper | What the AI changes itself | What only the person changes | Shown / undone | Taken from it |
|---|---|---|---|---|
| [Letta memory blocks](https://docs.letta.com/guides/core-concepts/memory/memory-blocks), [sleep-time](https://docs.letta.com/guides/agents/architectures/sleeptime) | its own `persona` block, with a tool; background agents tidy memory | a block set `read_only` | developers see blocks; newer memory is kept in git | persona read-only; write in the background |
| [Kindroid memory](https://kindroid.ai/v2/docs/memory/) | "Learned Context", with a part "Growth & relationship" (800 characters), by itself; suggests journal entries, one a day | backstory, key memories | editable; a switch; no earlier versions mentioned | **closest relative**; we add evidence and versions |
| Nomi [Identity Core](https://wiki.nomi.ai/What_Is_The_Identity_Core) (Nomipedia) | all of it, continuously | nothing directly: talk it over | cannot be seen or edited | the opposite of ours |
| Replika [levels](https://help.replika.com/hc/en-us/articles/37208308319245-What-happens-as-my-Replika-levels-up) (search excerpt only; the page refused to open) | adapts as you talk; third parties describe a diary | traits, added memories | levels | no levels: a number is not progress |
| [Character.AI attributes](https://book.character.ai/character-guide/character-attributes.md) | none mentioned | the whole definition | — | the persona belongs to its author |
| ChatGPT [personality](https://help.openai.com/en/articles/11899719-customizing-your-chatgpt-personality), [memory](https://help.openai.com/en/articles/8590148-memory-in-chatgpt); [Claude memory](https://support.claude.com/en/articles/11817273-use-claude-s-chat-search-and-memory-to-build-on-previous-context) | a picture of the *user*; none of itself mentioned | ChatGPT's style | a summary to correct; Claude's background review adds no facts and keeps removed lines 30 days | correct in place; tidying never invents |
| [Generative Agents](https://ar5iv.labs.arxiv.org/html/2304.03442) | a cached self-summary from three questions (traits, occupation, feeling about recent progress); reflections cite their records | — | — | cite evidence; its agents embellished what they knew |
| [1] [Learned behavior as ambient authority](https://arxiv.org/html/2612.07857) | learned notes | — | — | not loading beats instructing |
| [2] [ACE](https://arxiv.org/html/2510.04618v1) | its context, by small changes | — | — | one full rewrite: 18 282 → 122 tokens, and worse than no adaptation |
| [3] [Interaction context and sycophancy](https://arxiv.org/abs/2509.12517) | — | — | — | measure flattery with the text present |
| Drift: [2402.10962](https://arxiv.org/abs/2402.10962), [2412.00804](https://arxiv.org/abs/2412.00804), [2609.24532](https://arxiv.org/html/2609.24532), [2609.12373](https://arxiv.org/abs/2609.12373) | — | — | — | instructions drift within eight rounds; larger models drift more; repeating the full persona slows decline 35–38 % and no prompt stops it; one utterance must not rewrite a stored picture |
| [Social desirability in LLM self-reports](https://arxiv.org/abs/2405.06058) | — | — | — | models describe themselves too favourably, newer ones more: hence a check for praise |
