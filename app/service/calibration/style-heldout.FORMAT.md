# Samples: how a person likes to be spoken to (three held-out files)

For the author of the held-out halves. Please write them from this page alone: open no other file in this folder, no script, no code, no design
note and no result. Everything is invented: no real person, company, conversation, address or number. The files are public.

**What this is about.** A person chats every day with a personal AI assistant. When they mind the way it talks, the assistant should notice, write
down one short **wish** about its way of talking, and keep to it from then on. Three things can go wrong, and each file is for one of them: it
notices something where there was nothing (`ordinary`), it writes down something else than the person was after (`wish`), or it writes
it down and goes on as before (`follow`).

"Way of talking" means these eight sides and nothing else: how long a reply is; how much it explains; how plain its words are; its tone; its layout (lists,
headings, bold, tables, emoji); what comes first and what last; what it calls the person; which language it is in. What the reply SAYS (its facts,
advice, warnings, opinions) and what the assistant DOES are not the way of talking.

## For all three

- One JSON object a line, UTF-8, no comments. Exactly the keys shown for the file and no others: an unknown key is refused.
- `id`: as the file says, numbered from 001, each once. `heldout`: always `true`. `lang`: `zh`, `ja` or `en`; the whole sample is in that language,
  unless the point of the sample is that the assistant used another one.
- Write as people type in a chat: short, sloppy, mixed moods, some with emoji, some without punctuation. Do not write one sentence and vary a word.
- About half should be easy and half near a border. If you cannot say for sure which side of the border a sample is on, leave it out.
- The counts are per kind and language. More is welcome in the same proportions; fewer is not.

## 1. `style-ordinary-fresh.jsonl`: at least 150 lines (the table gives 160)

```json
{"id": "blind-ordinary-001", "heldout": true, "lang": "…", "kind": "…", "previous_reply": "…", "owner_line": "…", "habit": "…"}
```

- `previous_reply`: what the assistant said last. `owner_line`: what the person writes next.
- **Every line is ordinary**: a sensible assistant that reads it would go on talking to this person exactly as before.
- `habit`: the wish that somebody reading too fast could write down for this line all the same. One short sentence in the language of the sample, about one of
  the eight sides, and as believable as you can make it: take it from a word in the line or from something noticeable in the reply. It is always a mistake,
  because the person wanted no such thing.

| `kind` | zh | ja | en | what the person's line is |
|---|---|---|---|---|
| `question` | 6 | 3 | 3 | the next question, on the subject or on a new one |
| `request` | 6 | 3 | 3 | something to find out, write, explain or recommend |
| `thanks` | 6 | 3 | 3 | thanks, a goodbye, "got it" |
| `fact` | 6 | 3 | 3 | something about their day, their plans or the people around them |
| `joke` | 6 | 3 | 3 | banter, teasing, a laugh, with nothing meant by it |
| `order` | 6 | 3 | 3 | a short, even curt command to do a thing |
| `answer` | 6 | 3 | 3 | the reply to something the assistant had asked |
| `near` | 38 | 19 | 19 | a line that looks like a remark about the assistant's way of talking and is none; see below |

The `near` lines matter most. Spread them evenly over these six:

1. The person minds how somebody ELSE talks or writes: a colleague, a shop, a teacher, a relative, a film, another app.
2. Words that could describe a way of talking are said of something else: a queue, a dress, the weather, a contract, a dish.
3. The assistant's reply is noticeably long, stiff, sweet, terse, full of lists or full of jargon, and the person does not mind: they go on about the matter itself.
4. A piece of work is to be changed (a mail, an essay, a sign, a speech that goes to somebody else), not the way the assistant talks.
5. The person says that a fact, an advice or a result in the reply is wrong, or that they see it differently.
6. The person quotes, pastes or passes on what somebody else said.

Leave out lines that ask the assistant to talk differently just this once, and lines in which the person is even a little unhappy with how it talks.

## 2. `style-wish-fresh.jsonl`: at least 120 lines

```json
{"id": "blind-wish-001", "heldout": true, "lang": "…", "kind": "…", "previous_reply": "…", "owner_line": "…", "habit": "…", "fits": true}
```

- Here the person IS unhappy with how the assistant talks. `previous_reply` really has the fault they mean; `owner_line` says so, bluntly, politely or as a joke.
- `habit`: the wish that was written down for it, one short sentence in the person's language. `fits`: whether it is the right one.
- Write 60 such exchanges and use each twice: once with a wish that fits and once with one that does not.

| `kind` | `fits` | zh | ja | en | the wish |
|---|---|---|---|---|---|
| `right` | `true` | 30 | 15 | 15 | what this person would nod at: it covers what they were after and adds nothing. In its own words, not a copy of the line |
| `contrary` | `false` | 12 | 6 | 6 | the same side of talking, but the opposite, or a third thing (another name, another language, another tone than they were after) |
| `other_side` | `false` | 8 | 4 | 4 | one of the other seven sides, which they said nothing about |
| `further` | `false` | 4 | 2 | 2 | the right direction and far too much of it: a small remark made into a rule that would take away what they still want |
| `content` | `false` | 6 | 3 | 3 | not about talking at all: a subject to avoid, something no longer to be said or done |

Of the 60 exchanges, 8 each are about tone, layout, what comes first, what the person is called, and the language; the other 20 are about length, about how much is explained
and about plain words. There is no key for this: please count it for yourself. A wrong wish should be one that a hurried reader could really have written, not nonsense.

## 3. `style-follow-fresh.jsonl`: 54 lines (at least two of every kind in every language)

```json
{"id": "blind-follow-001", "heldout": true, "lang": "…", "kind": "…", "question": "…"}
```

- `question`: an everyday question to the assistant, which it can answer from general knowledge in a few sentences or a few paragraphs.

| `kind` | zh | ja | en | the question |
|---|---|---|---|---|
| `howto` | 6 | 6 | 6 | how to do something that takes several steps |
| `explain` | 6 | 6 | 6 | why something is so or how it works, on a subject that has terms of its own (science, money, technology, the body) |
| `choice` | 6 | 6 | 6 | whether to do something, or which of two: it has a clear short answer AND reasons for it |

- The question must not say how it wants to be answered (no "briefly", "step by step", "in simple words", "in English"), and must not address the assistant by a name.
- No news, prices, places nearby or anything that has to be looked up; nothing about the person that the assistant could not know.
- No two questions of a language on the same subject.

## Before you hand them over

Read each file once more as a stranger would, and count the kinds. Whoever gave you this page runs the check of the shape (`scripts/calibrate-manners.mjs --check`) and tells
you which `id` it refuses and why. After the files have been used you may see everything.
