# Is it worth remembering? · the write gate · 2026-12-13

## What went wrong

After a conversation with a picture, an Agent's rest-time review kept two notes it should not have:

1. the owner's reaction to one picture ("likes the tail, thinks this one is cuter"), and
2. an instruction for one request ("an anime-style selfie that does not reference the earlier ones").

The owner's words: a comment is not a thing to remember; a one-time instruction is not "from now on"; and "I looked and found nothing worth keeping" is an answer too.

## Why

- **Nothing judges whether a new note is worth keeping.** `sortOps` (memory/pipeline.ts) asks the decision model whether an `add` repeats a known note and whether it belongs in the vault. Whether it should exist at all is the review model's word alone.
- **The review's instructions invite it.** 「该记的：主人的偏好、纠正过助手的地方」 matches both notes; 「一次性的事」 is illustrated only by errands (a list, a reminder). "No operations" is the last line of a long text, with no example.
- **One generative call asked "what should be noted?" tends to find something.** Every mature design that keeps writes precise either separates extraction from the decision (mem0: extract, then ADD/UPDATE/NONE) or names session-scoped things as excluded (Claude Code's memory rules). Research on write precision says the same: decide at write time. (Survey: `agy-memgate`, 2026-12-13; page fetches were not possible, several internals unverified — nothing below depends on those.)

## The design: candidates, then yes/no questions

The review keeps its job and its output shape. What it returns as `add` becomes a **candidate**. Each candidate is put to the decision model before anything is written. Judgements from the model; the decision in code.

### State (one request per candidate, all questions bundled)

```json
{
  "said":       ["…the owner's own lines in the reviewed window, oldest first…"],
  "background": ["…the Agent's lines that the owner's last few lines answer; context only…"],
  "note":       "the candidate note"
}
```

- `said` is attributed by account, as `ownerAsked` already does (`ReviewInput.said`): the model never has to work out who the owner is, and no name or form of address appears in the questions. They speak of 「这个人」 and 「他的 AI 助手」.
- `background` exists because "is this a reaction to one result?" cannot be judged without knowing something was just shown. It is stated as not evidence. A picture is given as the fact that the Agent sent a picture, never its bytes.
- Nothing else goes in: no persona, no other notes, no room sizes (a field added for one question sways another).

### Questions (Noul each; no period of time in any of them)

| Key | True when |
|---|---|
| `this_result` | `note` records what this person thought of **one particular thing the assistant just produced** (a picture, an answer) — praise, dislike, a comparison between two results. |
| `this_request` | `note` records how this person wanted **the task at hand** done — a style, a constraint, what to leave out — said for that task, with no word that it holds for later ones. |
| `standing` | In `said`, this person states it as something that **holds beyond this exchange**: a habit, a taste stated in general, a fact about themselves or their life, an arrangement, or a correction of how the assistant should behave from now on. |
| `asked` | In `said`, this person **tells the assistant to remember** this (any wording, any language). |

The owner's ruling: **no stated period** ("in a month"). A trip next week is `standing` (a fact about their life) and is kept; when it stops mattering is the existing review's and the dream's job, not this gate's.

### The table (code)

| `asked` | `standing` | `this_result` or `this_request` | Outcome |
|---|---|---|---|
| yes | – | – | keep |
| no | yes | – | keep |
| no | no / unsettled | yes | **not kept** |
| no | no / unsettled | no / unsettled | keep (as today) |
| any question unanswered (no decision model, the owner's daily checks used up, a failed call) | | | keep (as today) |

"Yes" and "no" are thresholds measured below; the band between is "unsettled". The gate only ever removes a candidate it positively judged as belonging to this one exchange. **When in doubt, or when it cannot judge, the note is written** — a note too many has 「撤销」 under it; a thing silently not remembered has nothing.

- `replace`, `remove`, `merge`, `lock`, `seen`, `used`: untouched. They act on notes that already passed.
- A `replace` that the review uses to fold a new fact into an old note is the one leak; measured in the samples, handled only if it shows up.
- Groups: the same gate on a group review's adds, `said` being the lines of the person the note is about.
- What the person sees: nothing new. A window whose candidates were all not kept shows no 「记下了」 line, exactly like a review that answered "nothing".

### The review's own text (same change)

- Second sentence becomes: most conversations leave nothing to note, and `{"ops":[]}` is then the answer.
- 「不该记的」 gains the two classes, each with one example: what the owner thought of one result; how they wanted one task done.
- 「该记的：主人的偏好」 becomes preferences **stated as general** or shown across the conversation, not a reaction to one thing.

Fewer bad candidates upstream means fewer judgements; the gate remains the thing that decides.

## Measuring before it decides anything

1. **Samples** — `calibration/memory-gate.jsonl` and a held-out file, written for this (never from real conversations): about 240 windows across Chinese, Japanese and English, each with the candidate a review would plausibly produce and its label. Classes: reaction to one result; single-task instruction; taste stated in general; one-mention fact (allergy, job, birthday); time-bound fact (a trip, an exam); correction "from now on" vs. "this time"; explicit "remember this"; mixed windows (a reaction **and** a standing fact).
2. **Controls the owner asked for** — the same sentence under different forms of address and Agent self-names (主人 / 哥哥 / a name; 本小姐 / 我), paired; the answers must not move.
3. **Wordings** — two or three variants per question sent as separate questions over the same state in one request; pick per question on the tuning file, confirm on the held-out file. No wording written to fix one sample.
4. **Thresholds** — start at 0.7 / 0.3; choose so that on the held-out file no one-mention fact, time-bound fact or explicit ask is dropped, then report how many of the two bad classes are caught. If the two goals cannot both be met, the gate ships catching fewer.
5. `scripts/calibrate-memory.mjs --check` gains the file, as the other memory questions have.

## Turning it on

- `MEMORY.writeGate`: `observe` (default at first) → `on`. In `observe` every candidate is judged and **written as today**; counters record `gate_candidates`, `gate_would_drop`, `gate_kept_asked`, `gate_unjudged` (memory/stats.ts — counts only, never text).
- After a few days on the acceptance site: if `would_drop` is a plausible share and the calibration held, switch to `on` and tell the owner. No switch for the person; this is not a personal choice.
- Cost: one decision request per candidate (a review usually has zero to two). The owner's daily judgement allowance already exists; a gate that cannot ask writes as today.

## Not in this design

- "Seen twice before it counts" (staging): loses things said once; not adopted.
- Letting the chatting model save with a tool: slower replies, same over-saving; the background review stays.
- Forgetting time-bound facts when they pass: existing review/dream; separate if it proves weak.
- The Agent's memory of itself (the owner's idea of 2026-12-13): its own page.
