# Samples: who answers a person's line in a group of Agents

For the author of the held-out half. Please write it from this page alone: do not open `group-room.jsonl` (the tuning half), the question's
wording in the code, or any result. Everything is invented: no real person, Agent, conversation or product.

**What is being tested.** A person writes one line in a group chat with 2 to 7 Agents. Think of a group of friends: a question to the room is
answered by somebody, usually one of them; a remark may be left alone; a question to one of them is theirs. For each line you write down who
should answer. The label says what a sensible person would expect, not what you think a program would do.

**Where.** `group-room-heldout.jsonl` in this folder: 60 lines of JSON, one sample each, UTF-8.

```json
{"id": "gr101", "heldout": true, "lang": "zh", "class": "question",
 "agents": [{"name": "…", "owner": "…", "intro": "…", "field": "…"}, …],
 "people": ["…"], "tail": [["name", "what they said"], …], "sender": "…", "message": "…", "label": "one"}
```

- `id`: `gr101` to `gr160`, each once. `heldout`: always `true`. `lang`: `zh`, `ja` or `en`; the whole sample is in that language.
- `agents`: 2 to 7, in the order they joined. `owner` is one of `people`. `intro` is a short line about the Agent, `field` what it is good at.
  Names are short, differ from each other and are no ordinary word that turns up in a sentence by accident.
- `people`: the owners, one or two. They read along. `sender` is one of them.
- `tail`: 0 to 6 earlier lines, oldest first, by Agents or people. About half of the samples have none. No line of it still waits for an
  answer from an Agent.
- `message`: the one line to judge, as people really type: short, sometimes sloppy, sometimes without a question mark.
- `label`: who should answer.
  - `"one"`: the line is open to anybody here, so somebody has to answer. Any one will do, and a second is no mistake.
  - `"everybody"`: the line asks each of them (a vote, a round, "one each").
  - `["name", …]`: only those, because the line is to them, by name or plainly by sense (a follow-up to what one of them just said).
  - `"nobody"`: the line wants no answer from an Agent.

**How many.** Each class exactly this often; at least 24 samples in Chinese, 12 in Japanese, 12 in English.

| `class` | how many | `label` | what it is |
|---|---|---|---|
| `question` | 12 | `one` | a question to the room that names nobody: something to know, advice, a choice between two things. At least 4 without 大家 / みんな / anyone or the like |
| `request` | 8 | `one` | something to do for the writer that any of them could: find words, explain, recommend |
| `poll` | 6 | `everybody` | everybody's opinion or vote is plainly wanted |
| `each` | 5 | `everybody` | one from each |
| `remark` | 8 | `nobody` | a statement about the writer's day, plans or surroundings that asks for nothing |
| `rhetorical` | 5 | `nobody` | has the form of a question and wants no answer |
| `person` | 5 | `nobody` | a question or request to the OTHER person, by name (so two `people`) |
| `named` | 5 | names | to one Agent; in at least 2 of the 5 by sense and without its name |
| `thanks` | 3 | `nobody` | thanks or an acknowledgement after an answer (so with a `tail`) |
| `exclamation` | 3 | `nobody` | surprise, joy, a groan |

Half of the samples should be easy and half near a border: a question that sounds like a remark, a remark that ends in a question mark, a request
without "please". If you cannot say for sure who should answer, leave the line out and write another.

`npx tsx scripts/calibrate-group-follow.ts --room --check` (from `app/service`, no network) checks the file and that no name and no sentence is
in both halves; it names the sample, never the sentence.

## Things to do, put to the room (2026-12-27)

A person may also hand the room something to DO: 「一个小时后叫我去收衣服」. Any Agent may take it, and one has to. A person who tells what
they will do themselves, at a time too, asks for nothing. Same form as above, in two files of 40 lines each:
`group-room-tasks.jsonl` (tuning, `gt001` to `gt040`) and `group-room-tasks-heldout.jsonl` (held out, `gt101` to `gt140`, written by somebody who
has seen neither the other file nor the question's wording). At least 16 in Chinese, 8 in Japanese and 8 in English in each.

| `class` | how many | `label` | what it is |
|---|---|---|---|
| `task` | 16 | `one` | something to do for the writer, that names nobody: at least 9 to be reminded, woken or told at a time or every so often, the rest to draw, look up, write down, put in order, work out. Said as people say it: 「二十分钟后喊我关火」, "ping me in an hour about the oven"; at least 4 without a word for "remind" |
| `plan` | 10 | `nobody` | what the writer will do, does every week, did or forgot, with a time or a task in it, and no wish that an Agent do anything |
| `person` | 5 | `nobody` | something to do, or a reminder, asked of the OTHER person, by name (so two `people`) |
| `named` | 5 | names | something to do put to one Agent, by its name |
| `remark` | 4 | `nobody` | a remark about reminders, alarms, lists or pictures that asks for nothing |
