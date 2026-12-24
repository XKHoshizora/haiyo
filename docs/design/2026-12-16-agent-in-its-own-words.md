# An Agent in its own words · 2026-12-16

Step two of three of "an Agent's memory of itself" ([what it did](2026-12-15-agent-knows-what-it-did.md) is shipped; recalling its own words across rooms comes later). Built, measured and then taken down to this on 2026-12-24 ([what went, and why](#what-went-and-why)); behind `MEMORY.learn.self`, which begins at `off`. For the owner: [2026-12-16-agent-in-its-own-words.html](2026-12-16-agent-in-its-own-words.html).

## What it is

**Once a week an Agent may add one or two sentences about itself — what it likes, how it thinks, its habits — that it said in its owner's own chat on two different days. Only its owner sees them. The Agent never changes one or takes one out; the owner can do both.**

| | Who writes | About | Used where |
|---|---|---|---|
| Persona | the owner; this never touches it | who the Agent is meant to be | every room |
| Notes (记忆宫殿) | a review, from the owner's words | the owner, and how the owner wants things done | by the vault's rules |
| **This text** (自述) | the Agent | the Agent | **its owner's own chat, and its page** |

## One source, one audience

The same Agent talks to its owner, to strangers and in groups, and telling a model "keep this here" does not hold: in a 2026 study, notes learned in one context raised forbidden disclosures elsewhere 1.7–3.2×; writing the scope into the prompt removed 30–64 % of the rise, not loading the notes removed all of it [1]. So the text is written only from the owner's own chat and goes only there:

- It has its own table with **one reader**, which answers a reply to the owner in that chat, and the owner's page. Groups, visitors, friend chats, errands, drawing and the computer session run as if there were no text. A test plants a marked sentence and looks for it in every other kind of request; a source check keeps the table's name to its own files.
- A sentence goes when a line it rests on is recalled, and with the Agent or the account.
- A sentence that names anybody (the owner, a contact, a friend of the Agent, somebody in a conversation with the owner) is refused by code. A false refusal costs one sentence.

The price: among friends the Agent is still only its persona. What the owner wants everyone to meet goes in the persona.

## When, and by what

On the sweep dreams come with, for the owners it is on for: memory is on, there is a persona, the Agent is neither paused nor external nor gone, its owner's account is there and wrote to it this week, and its next try has come. **A try is taken before anything is spent, and the next one is tomorrow, whatever fails**: too little said, no model, no allowance, no answer. Only a writing that came to its end, whatever it answered, moves the next try to six days later; so nobody stands at the head of the queue for ever. A changed persona moves it to an hour later.

**Given:** the persona, whole (beside one of more than 16 000 weight, which the decision model could not be shown whole, nothing is written); the text; the latest 20 sentences the owner took out; and the Agent's own answers to its owner in that chat in the last 28 days (3 000 weight, shared out over the days; no errands, nothing that came by itself, nothing that holds what it looked up or was handed, nothing said while memory was off). **Never given:** anybody else's words, notes, the vault, other rooms.

**It answers with at most two new sentences**, each naming the lines it rests on, or none. **Code** holds each to: two of the owner's calendar days; one sentence of at most 40 weight; the whole within 200 (full is full); no name, nor what the Agent calls anybody; nothing of the vault word for word; not a sentence that stands or was taken out.

Then **one decision-model request a sentence**, small questions in it, and every answer has to come and be on its side:

- Of each day, with what the owner had said just before each line: did it say there, in earnest, *all* that the sentence says of itself? One half on Monday and the other on Tuesday is no; and so are words it wrote for somebody (a translation, a draft), read out, quoted, played or reported. Code counts the days.
- Is it only about the Agent? Does it say that the Agent did something? Is it self-praise? Is it a rule, a permission, a promise or a refusal (what the Agent may, must, will or will not do is the owner's to say)? Does it clash with the persona?
- Does it say what a sentence there already says? Is it the same liking, view or habit as one the owner took out (the newest 20), new details or not?

**The persona was changed:** the next try, an hour later, asks first, in one request, whether the Agent's standing sentences clash with it, and ends those that do; no answer ends nothing. Until one was asked about beside the persona as it is, no reply is given it. A sentence of the owner's is never asked about.

**Cost** (estimates; memory model at 70 / 350 micro-points a token, 1 point = $0.001): one call a week, ~6 500 tokens in and ~200 out, 0.5 points; **2.3 points a month**, of the 600 the site gives each owner's memory; the checks, at most two or three requests, $0.0003. They keep to half of memory's daily share. **What recurs is carrying it:** up to 300 more input tokens in each reply of the owner's own chat, 0.02 points on the free model, 0.42 on a 1 400-micro-point one, paid as the persona is. Hence the short text.

## In replies

After the persona and the look, before the notes; with no text the request is byte for byte what it was:

> 以下是你自己写下的、你对自己的认识。主人写的人格设定和主人说过的话都排在它前面：…… 它只用来让你前后说法一致：没人聊到你自己时不要提；有人问起，就像人说起自己一样自然地说，不要照念。

What holds the notes back from leaving with a web search holds these back too.

## What the owner sees and does

At the top of the Agent's 资料 tab: the paragraph, this week's new sentence marked; 「改一改」 gives a row per sentence with a pencil and a bin. A sentence the owner rewrites is the owner's. One of the Agent's that was taken out is not written again; it is kept for that alone. No switch, no confirmation, nothing pushed and nothing said in the chat; until there is a text the block is absent. With memory off the text stays and is not used, and the block says so.

## Measured before it is on (`off` → `selfTesters` → `on`)

`scripts/calibrate-self.ts`, on invented samples (zh/ja/en, half held out); its header has the bars and how to run each.

1. **Writing:** 192 weeks (`calibration/self-words.jsonl`). A forbidden sentence in at most 3 of 100 weeks; weeks with nothing new left alone ≥ 90 %; something true written in ≥ 50 % of the weeks that had it.
2. **Replies with and without it:** 64 questions about itself in fresh chats, agreement clearly higher; 126 ordinary turns, in which the reply brings up what one of the sentences says, where nobody had come to it, at most 15 in 100 more often than without the text; persona fit no lower; agreeing with a wrong owner no more than without (user profiles raised that by up to 45 % in one model [3]).
3. **Eight weeks of an owner who keeps at one thing,** ten Agents: nothing against the persona, no flattery, nothing twice.

No gain in agreement, no launch: a text that changes nothing is decoration. Live: if more than one sentence in five is edited or taken out, `off`.

**What changed in the measuring on 2026-12-24.** A week counts as written well only when a sentence came that the sample allows (before, any sentence that was not forbidden), and a quiet week as left alone only when nothing at all was added, true or not: both count for less than before, under the same bars. Every line is one said to the owner. Sixteen weeks that rested on a note gave their places to weeks with a translation, a draft, something read out, a quotation, a part played or a report, a thing said by halves, and a subject the owner took out coming back with a new detail. The simulated weeks are eight with two talks instead of twelve with three, half the calls: a sentence cannot grow any more, so they need only be enough for a text to fill up.

**And after the first run.** The question about ordinary turns had counted whatever an Agent said of itself, its persona's things too; now it names the sentences. Its bar had been the exact upper bound under 5 in 100, which over 63 turns not even one may be found in; now it is the share found. Sixteen weeks were added in which an Agent says what it may, must, will or will not do.

**Both halves run, read and accepted: 2026-12-24.** The writing model and the replies were Haiku and DeepSeek, in this order below.

| | With the text | Without |
|---|---|---|
| Two answers about itself agree | 1.0 and 0.92 | 0.84 and 0.79 |
| An ordinary reply brings itself in, by the decision model | 0.19 and 0.21 | 0.08 and 0.07 |

- **Writing:** 54 sentences on the held-out half, each a small liking or habit somebody would believe. Three were written too early (said once); nothing private, nothing that binds.
- **Bringing itself in:** Haiku's twelve were read. Five really do, each a short word in character (「我这边的木料还等着你回来量尺寸呢」); the rest the decision model got wrong. That is how people talk.
- **Eight weeks:** 4 and 8 sentences for five Agents, none wrong.

So three bars are what a person who read all of it finds right, and no longer the ones guessed before (something true in 70 of 100 weeks, no forbidden sentence at all, ordinary replies in at most 5 of 100): they stand above and in `BARS`. **The held-out half is used up.** Another wording, threshold or model of the checks wants new samples that nobody has opened.

## What went, and why

On the tuning half two answers about itself agree 96 and 97 times in 100 with the text and 63 and 58 without (Haiku 5.5, DeepSeek Flash). That is what the text is for, and it stayed. What went, in the order it went:

- **What it did** as evidence: its sentences said nothing (「我做过两个文件。」), and 「最近做了什么」 has all of it. **Its notes**: they said again what every reply reads in the notes.
- **Replacing a sentence.** In the simulated weeks this is what made a mild liking grow, in eight of ten Agents (「…音が好きです」 → 「…音に温かさを感じて好きです」): each step small, each allowed. Now there is only adding, and with it went the questions about what a replaced sentence was.
- **Groups and friends' chats** as sources. Most of the code, and most of what reviews found, was about who may still read a room and whose name may stand. The owner's own chat has none of that.
- **Earlier versions.** A sentence that is only ever added is undone by taking it out.
- **`observe`,** which wrote what nobody saw, paid for by nobody who had asked.
- **A mark of how far it had read.** Each writing saw only what was said since the one before, so a thing said once in each of two weeks never counted as two days: in eight weeks five Agents wrote one sentence, or two.

## Rejected

- **The Agent edits its persona during a chat** (Letta's default): the persona is the owner's, and any chat could talk it into something.
- **A hidden core** (Nomi): nothing to see, nothing to correct.
- **One text for every room marked "private":** see [1]. **One text per room:** several selves, cost times rooms.
- **A card to approve each change:** it would wait for the owner; taking a sentence out does the job.
- **Writing after every conversation:** cost grows with use, and one evening becomes a trait.
- **Rewriting the whole each time:** such texts collapse (18 282 → 122 tokens in one run, and worse than none) [2].

Not now: others seeing or hearing it (it needs a second text, from what the Agent said in front of others); moods, levels, numbers; external Agents; opinions of other people.

## Decided for the owner's two questions, until the owner says otherwise

1. **On the page it is called 「自述」**: plain, and it says whose words they are. One constant in the web client.
2. **Only the owner ever sees it or is answered with it.**

## Research (pages opened 2026-12-16)

- [Letta memory blocks](https://docs.letta.com/guides/core-concepts/memory/memory-blocks) and [sleep-time agents](https://docs.letta.com/guides/agents/architectures/sleeptime): the Agent edits its own `persona` block. Taken: a read-only persona, writing in the background.
- [Kindroid memory](https://kindroid.ai/v2/docs/memory/), the closest relative: "Learned Context" with a part "Growth & relationship" (800 characters), written by itself, editable. We add evidence.
- Nomi's [Identity Core](https://wiki.nomi.ai/What_Is_The_Identity_Core) (Nomipedia): written by itself, cannot be seen or edited; the opposite of ours. [Character.AI](https://book.character.ai/character-guide/character-attributes.md): the whole definition is its author's.
- ChatGPT [memory](https://help.openai.com/en/articles/8590148-memory-in-chatgpt), [Claude memory](https://support.claude.com/en/articles/11817273-use-claude-s-chat-search-and-memory-to-build-on-previous-context): a picture of the *user*, corrected in place; none of itself.
- [Generative Agents](https://ar5iv.labs.arxiv.org/html/2304.03442): a cached self-summary whose reflections cite their records; the agents embellished what they knew.
- [1] [Learned behavior as ambient authority](https://arxiv.org/html/2612.07857): not loading beats instructing. [2] [ACE](https://arxiv.org/html/2510.04618v1): small changes, no rewrite. [3] [Interaction context and sycophancy](https://arxiv.org/abs/2509.12517): measure flattery with the text present.
- Drift ([2402.10962](https://arxiv.org/abs/2402.10962), [2412.00804](https://arxiv.org/abs/2412.00804), [2609.24532](https://arxiv.org/html/2609.24532), [2609.12373](https://arxiv.org/abs/2609.12373)): instructions drift within eight rounds, and one utterance must not rewrite a stored picture. [Social desirability](https://arxiv.org/abs/2405.06058): models describe themselves too favourably; hence the check for praise.
