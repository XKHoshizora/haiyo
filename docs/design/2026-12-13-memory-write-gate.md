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
  "turns": [
    { "who": "owner", "text": "…" },
    { "who": "assistant", "text": "…", "sent_picture": true }
  ],
  "note": "the candidate note"
}
```

- `turns` is the reviewed topic in order, each turn attributed **by account** (as `ReviewInput` already has it), so a "yes" stays next to what it confirmed. `who` is `owner` — the reviewing Agent's owner, in a group too, for either room — or `assistant`; in a group other speakers are `other`. Only the owner's turns are evidence; the rest is context, and the instructions say so.
- A turn that carried a picture says so (`sent_picture`, from the message's attachments): the fact, never the bytes. Today the review reads text only, so this is new plumbing from `readReview` to the gate.
- No name or form of address appears in the questions: they speak of 「这个人」 and 「他的 AI 助手」. Nothing else goes in — no persona, no other notes, no room sizes.

### Questions — four reasons to keep (Noul each; one judgement each; no period of time in any)

Measured on the real decision model (below), the first set — two "belongs to this exchange" questions plus one broad "holds beyond it" — did not work: the broad question said yes to most one-off notes, so almost nothing was caught. What works is asking only for **reasons to keep**, each narrow:

| Key | True when |
|---|---|
| `general` | In their own lines this person **says in so many words that it is not only this once** — always, usually, every time, from now on — rather than speaking only of the item or task in front of them. |
| `fact` | `note` states **a fact about this person's own life or circumstances** (health, work, family, home, a pet, a plan or coming event) — not an opinion about something in this conversation, not a way they want the assistant to work. |
| `taste` | This person is describing **what they themselves like or dislike, or how they usually are** — speaking about themselves, not giving a verdict on one thing produced or shown in this conversation. |
| `save_asked` | This person **asks the assistant to keep this for later** (any wording, any language). "Remember to leave the watermark off this picture" is a direction for the task, not this. |

The exact texts are the ones measured (`.claude/verify-jev-gate.mjs` at freeze; they move into memory/sort.ts unchanged). The owner's ruling: **no stated period**. A trip next week is a `fact` and is kept; when it stops mattering is the existing review's and the dream's job.

### The table (code)

**A candidate is kept when any of the four reaches 0.5** — a reason to keep is at least as likely as not. It is not kept only when all four are below 0.5. A missing or malformed answer, no decision model, the owner's daily checks used up, a failed call: kept, counted `gate_unjudged`. A note too many has 「撤销」 under it; a thing silently not remembered has nothing.

- `remove`, `merge`, `lock`, `seen`, `used`: untouched.
- `replace`: the review is told to fold a related new detail into an existing note, so a one-task detail can ride in on one. Version 1 judges adds only and **counts** replaces whose new text the gate would have dropped (`gate_replace_would_drop`). If that count is not near zero in observation, the replace's added detail is gated next; not built on a guess.
- What the person sees: nothing new. A window whose candidates were all not kept shows no 「记下了」 line, exactly like a review that answered "nothing".

### The review's own text (same change)

- Second sentence becomes: most conversations leave nothing **new** to note; when no operation applies (a `seen` for a fact said again and a `used` still do), `{"ops":[]}` is the answer.
- 「不该记的」 gains the two classes, each with one example: what the owner thought of one result; how they wanted one task done.
- 「该记的：主人的偏好」 becomes preferences **stated as general** or shown across the conversation, not a reaction to one thing.

Fewer bad candidates upstream means fewer judgements; the gate remains the thing that decides. **This text changes together with `on`, not during observation** — changing it earlier would alter live writes before anything was counted; until then the revised text is evaluated on replayed samples only.

## Measuring before it decides anything

1. **Samples** — `calibration/memory-gate.jsonl` and a held-out file, written for this (never from real conversations): about 240 windows across Chinese, Japanese and English, each with the candidate a review would plausibly produce and its label. Classes: reaction to one result; single-task instruction; taste stated in general; one-mention fact (allergy, job, birthday); time-bound fact (a trip, an exam); correction "from now on" vs. "this time"; explicit "remember this"; mixed windows (a reaction **and** a standing fact).
2. **Controls the owner asked for** — the same sentence under different forms of address and Agent self-names (主人 / 哥哥 / a name; 本小姐 / 我), paired; the answers must not move.
3. **Wordings** — two or three variants per question sent as separate questions over the same state in one request; each sample is labelled per question and for the final outcome. Wording **and thresholds** are frozen on the tuning file before the held-out file is opened. No wording written to fix one sample.
4. **Thresholds** — start at 0.7 / 0.3; choose so that on the held-out file no one-mention fact, time-bound fact or explicit ask is dropped, then report how many of the two bad classes are caught. If the two goals cannot both be met, the gate ships catching fewer.
5. `scripts/calibrate-memory.mjs --check` gains the file, as the other memory questions have.

### Result (2026-12-14, jev-latest)

- Samples: 160 tuning + 80 held out (lane/memgate, written by Gemini; invented, three languages, nine classes, address controls). Wordings and the threshold were frozen on the tuning file after three rounds; the held-out file was asked once.
- **Tuning (160): 0 of 96 should-keep notes dropped; 51 of 64 one-off notes caught.**
- **Held out (80): 0 of 48 should-keep notes dropped; 25 of 32 one-off notes caught (78%).** What still gets through: a few "this time…" corrections and task directions that read like a taste, and mixed windows. The lowest should-keep note scored 0.78 on its best reason, so the 0.5 line has room.
- Address controls (same content, different forms of address and self-names): largest spread 0.15 (tuning) and 0.08 (held out); no outcome changed.
- A stricter line (0.6–0.7) catches more on these files (30 of 32 held out) with still no wrong drop; not taken — the margin for things said once matters more than the last few one-offs.

## Turning it on

- `MEMORY.writeGate`: `observe` (default at first) → `on`. In `observe` every candidate is judged and **written as today**; counters record `gate_candidates`, `gate_would_drop`, `gate_replace_would_drop`, `gate_kept_asked`, `gate_unjudged` (memory/stats.ts — counts only, never text). The gate asks **after** the duplicate and vault judgements of the same answer, so observation never takes a judgement a live write needed; with the day's allowance gone it does not ask.
- After a few days on the acceptance site: accuracy comes from the calibration (the counters cannot show it); the counters show the gate runs, how often it would act and how often it cannot judge. With both in order, switch to `on` and tell the owner. No switch for the person; this is not a personal choice.
- Cost: one decision request per candidate (a review usually has zero to two). The owner's daily judgement allowance already exists; a gate that cannot ask writes as today.

## Not in this design

- "Seen twice before it counts" (staging): loses things said once; not adopted.
- Letting the chatting model save with a tool: slower replies, same over-saving; the background review stays.
- Forgetting time-bound facts when they pass: existing review/dream; separate if it proves weak.
- The Agent's memory of itself (the owner's idea of 2026-12-13): its own page.

## Review (Codex 6.2, 2026-12-14) — what changed

Adopted: ordered attributed turns with a picture flag instead of two loose arrays; `owner` defined for groups and both rooms; `one_item` no longer requires the assistant to have produced the item; `this_task` is one judgement and `save_asked` means "keep for later"; dropping needs three settled answers; the empty answer is for "no operation applies"; observation leaves the live text and the live allowance alone; thresholds frozen before the held-out file. Not built yet, counted first: gating a `replace`'s added detail.
