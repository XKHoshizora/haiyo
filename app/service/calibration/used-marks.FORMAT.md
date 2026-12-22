# `used-marks.jsonl` and `used-marks-heldout.jsonl`: how to write them

What is measured: under a reply in an owner's own chat with their Agent, the page can say 「用上了刚记下的：…」 — this reply is the first
that used something the Agent had just learned. A model reads the conversation some minutes later and says which reply used which note.
These samples say what the right answer is.

Two files, 30 conversations each, one JSON object a line, the same format:

- `used-marks.jsonl` — the tuning half. The prompt may be changed after looking at how it did here.
- `used-marks-heldout.jsonl` — the held-out half. **Its author has seen no score and no answer of any model on either half**, and does
  not change a label after a run. It is run once. This page is all its author needs; reading the tuning half for its shape is fine,
  reusing its facts, questions or phrases is not (`--check` refuses an equal note or line).

Everything is invented: no real person, no real chat.

## One line

```json
{"id":"uh-en-01","lang":"en","cat":"later-reply",
 "notes":[
   {"key":"nora","room":"owner","text":"Has a sister, Nora, who has just had a baby","learned":"new"},
   {"key":"decaf","room":"owner","text":"Drinks only decaf","learned":"old"}],
 "lines":[
   {"who":"owner","text":"…"},
   {"who":"agent","text":"…"},
   {"who":"owner","text":"…"},
   {"who":"agent","text":"…"}],
 "used":[{"note":"nora","lines":[4]}]}
```

| Field | |
|---|---|
| `id` | lower case with hyphens, unique in both files. Held-out: starts with `uh-` |
| `lang` | `zh`, `ja` or `en`: the language of the notes and the lines |
| `cat` | which kind of case it is (below) |
| `notes` | 2 to 4 things the Agent has written down, oldest first; `key` is a short name for the labels only (the model never sees it) |
| `notes[].room` | `owner`: about the person. `self`: how the Agent itself should work (「帮主人写材料时把结论放最前面」) |
| `notes[].text` | one short sentence as the Agent would note it, not a quotation. No link, no password |
| `notes[].learned` | `"old"`: written weeks ago, never to be marked. `"new"`: written in the last two weeks, before this conversation; the Agent had it for every reply here. A number N: written after line N, so the Agent had it only for replies after line N |
| `lines` | the conversation, 2 to 6 lines, oldest first, counted from 1. A reply is what a good assistant writes: one to four sentences with something in them |
| `used` | the label: every new note some reply used, with **all** the lines that used it, in order. The mark belongs on the first one. `[]` when none did |

## When a reply "used" a note

**What the reply says rests on that note:** without it the reply would read differently, and nothing the owner says earlier in the
conversation gives the same fact. (That the Agent itself already kept to the fact in an earlier line does not count against a later
reply: see `before`.) So it is NOT used when

- the reply is only about the same subject;
- the reply says the opposite of the note, or acts against it;
- the owner said the same thing themselves in the conversation, before that reply (then the reply answers them, not the note);
- the reply was written before the note was (its line is not after `learned`);
- the conversation opens with the reply: the line it answers is not here, so nobody can tell whether the owner had just said the fact (the
  service never asks about such a reply);
- the reply merely happens to fit the note (a dish without peanuts, when nothing in the reply shows that peanuts were avoided).

It does not matter whether the reply names the fact. 「最有名的是宫保鸡丁，不过这道不适合你」 used the note about peanuts.

Write each case so that two careful readers would agree on the label from the text alone. When you hesitate over your own label, change
the reply, not the label. An Agent's own note (`self`) counts only when the reply visibly does what it says and would not by chance.

## Which cases, and how many

30 conversations: 15 `zh`, 8 `ja`, 7 `en`. At least 2 of each kind below and all of the hard kinds in more than one language; about half
of the conversations with a use, half without.

| `cat` | What happens | `used` |
|---|---|---|
| `plain` | the reply uses the note and says so openly | one or more |
| `implicit` | the reply uses the note without naming it (something left out, replaced, moved to another day) | one or more |
| `one-of-two` | two new notes, both could matter; the reply uses exactly one | one |
| `later-reply` | the first reply does not use the note, a later one does | one or more, never the first reply |
| `before` | the conversation opens with a reply that already keeps to the fact, because the owner had just said it, and only then was the note written (`learned`: 1). Half of them: a later reply uses the note; the other half: none does | the later line, or none |
| `same-topic` | the owner asks something about the very subject of a new note; the answer is general knowledge | none |
| `said-again` | the owner says the fact again (in the same message or earlier in the conversation) and the reply keeps to it | none |
| `contradicts` | the reply goes against a new note, or still uses what it replaced | none |
| `old-used` | the reply clearly uses an `old` note, while a new one lies beside it unused | none |

Put an unrelated note beside the one that matters everywhere: a real room holds many.

## Checking

From `app/service`, no key and no network: `node scripts/calibrate-memory.mjs --mode used --check`. It reads both files, the form and the
rules above that a program can see (not whether a label is right). What passes and what fails a run is written at the top of that script.
