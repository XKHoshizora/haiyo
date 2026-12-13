# Room for the conversation — remember the gist, keep the last exchanges word for word

2026-12-13, rewritten after the owner's rulings of the same day. Second of the harness improvements (after the run summary,
`2026-12-13-run-diagnostics.md`).

## The owner's rulings

- No "start a new topic" and no "lower the thinking level" button: a chat between people has no second window, and the
  owner's settings are not ours to change. Withdrawn.
- Compress the context, as the mature agents do, in a way that fits a chat product: seamless, nothing to tap.
- While the context is being compressed, the chat shows it: one line of words and a motion that lets the person see the long
  conversation being distilled, keeps the space continuous, and makes nothing vanish abruptly.
- The default window for a model nothing is known of must follow what current models have, not a number from years ago.

## Why

A reply is planned by taking the output limit with its thinking allowance, the system text with the notes, the tool
definitions and a reserve for their results — and the conversation gets what is left, promised only 200 tokens of the newest
message. When history does not fit it is left out and nobody is told: on 2026-12-13 an Agent asked "which thing do you mean?"
one minute after being told. The rolling summary that would have carried the gist is written only AFTER a reply that already
left history out.

## How a person does it

The last things said are remembered word for word. What was said earlier is remembered as its gist. A detail that will not
come back is looked up. And when someone notices they have lost the thread, they think back for a moment before answering.
The Agent already does the first three (history, the rolling summary, the search tool). This design adds the fourth, and
makes the first a promise.

## The rule

1. **The floor.** The newest message of the person asking and the two exchanges before it (a person's turn, the Agent's
   answer, the tool facts replayed beside it) are shown word for word, where the conversation has them. In a group: the
   asker's message, what it replies to or mentions, and that asker's last exchanges with this Agent. Capped at half the
   window; above the cap the newest message is cut as today.
2. **Everything older is carried as the gist** — the rolling summary — whenever it does not fit word for word.
3. **Thinking back.** When the plan would leave out messages that no summary covers yet, the summary is brought up to date
   FIRST, in the run, and then the reply is planned with it. One summary call, on the site's summary model, charged as the
   rolling summary is charged today; at most once per reply. When the summary cannot be made (no allowance, the model
   fails, it takes longer than its bound) the reply goes on as today and the model is told that earlier messages are not
   shown — never a failed reply because of it.
4. **Order of giving room back**, only when even the floor plus the gist does not fit: the notes about other people → the
   reserve for tool results down to one ordinary result → the thinking allowance down to the lowest level's (the level
   asked stays the Agent's setting; the run records the level it ran at) → the tools, and the model is told why.
5. **The model is told what is so**: that what precedes the shown messages is carried as a gist (or is not shown), and that
   it can be looked up when the search tool is offered. It answers in its own words.

A reply whose first plan already holds everything is planned exactly as today.

## What the person sees

Only the Agent's owner sees any of it, and only in a conversation where they can see the Agent's own lines (their own chat
with it; in a group, the line under its reply).

- **While it thinks back** (own chat): the Agent's "is replying" row says 「正在回想前面的对话…」 in place of the usual
  activity words, and the motion below plays. This is interface status, like 「正在思考」 — not something the Agent says.
- **Afterwards**: under the reply, beside 「查了 1 次聊天记录」, a line 「回想了前面的对话」; tapping it opens the gist as
  the Agent holds it (the owner may already read the rolling summary; this is the same text).
- **Nothing is removed from the chat.** The person's history stays whole and scrollable; what is compressed is what the
  Agent is shown, never what the person sees.

### The motion (own chat, phone and web)

Goal: the person sees a long conversation being distilled, the space stays continuous, nothing jumps.

1. A hairline with a small mark appears between the last message that is being folded into the gist and the first that
   stays word for word — it grows from the centre outwards (240 ms).
2. The messages above the line that are on screen draw together towards the line: each eases to 96 % scale and 55 %
   opacity, staggered from the line upwards by 40 ms, as if being gathered (420 ms, ease-out). Their positions do not
   change: no layout shift, the scroll offset is untouched.
3. A soft band of light travels up through them once and fades — the "being read" pass (600 ms). While the summary call
   runs, the mark on the line breathes slowly (opacity 0.55 ↔ 1, 1.6 s).
4. When the gist is ready the messages ease back to full size and opacity (300 ms) and the line settles into a quiet
   divider 「更早的对话 · {Agent 的名字} 已经整理好啦」. Tapping it opens the gist. The divider stays where it is as the
   conversation goes on, and moves down the next time the Agent thinks back.

If the summary could not be made the line fades out and nothing remains. With "reduce motion" on: no scale, no band — the
line appears, the status words show, the divider settles. If the folded messages are not on screen (the person is at the
bottom of a long chat, the usual case) only the status words and, once done, the divider above are there — nothing scrolls
by itself. Colours and radii are the theme's; the band is the accent at low opacity; dark mode by tokens.

## The default window

The default for a provider model nothing is known of was 16,000 — below 95 % of the 638 chat models in the catalogue of
2026-12-13 (lower quartile 131,072; median 262,144; Anthropic's smallest 200,000, xAI's 256,000, Moonshot's 131,072).

- The default becomes **the lower quartile of the chat models in the catalogue the service holds**, rounded down to a
  thousand (today 131,000), recomputed whenever the catalogue is refreshed (hourly). `PROVIDER_DEFAULT_CONTEXT_TOKENS`
  remains as an override for an operator who wants a fixed number; unset, the quartile is used. A model saved with the old
  default (16,000) or with no size is "nobody chose": it follows the catalogue's own entry, else this default.
- **When the guess is too big** — an upstream answers that the request is too long (its status and the fixed list of
  phrases the gateway already recognises for length) on the FIRST call of a reply, before anything was streamed: the reply
  is planned once more at half the window and sent again, once. The size that worked is remembered for that provider's
  model (as tool refusals are remembered, with their expiry) so the next reply starts there. A second refusal is the
  reply's failure, as today.

## What is recorded

The run summary (`agent_runs.diagnostics`, a new version) gains: `gist_made` (the summary was brought up to date in this
run), `gist_outcome` (`made`, `no_allowance`, `failed`, `timeout`, or null), `floor_kept`, `room_given_back` (the steps of
rule 4 taken, from the fixed list), `window_retry` (the reply was planned again at a smaller window). No text.

## What is not here

- No button, no setting, no switch, no limit of rounds or counts.
- No change to what the person's chat holds or shows of the past, to search, or to the rolling summary's own job after a
  reply (it keeps running; thinking back uses the same writer).
- No summary of a summary beyond what the rolling summary already does.

## How it is checked

- The incident (a window that cannot hold twelve messages at the highest level): the reply thinks back once, then shows the
  gist and the last two exchanges word for word, the tools stay; the status words and the divider appear for the owner; the
  run summary says `gist_made`, `floor_kept`.
- No allowance / summary model down / too slow: the reply is made without the gist, the model is told earlier messages are
  not shown, no divider, `gist_outcome` says which.
- A window of ordinary size: byte-identical plans to today's (the golden tests do not move); no summary call.
- A group: the asker's floor is kept; another member sees nothing of it; the line under the reply is the owner's only.
- An upstream that refuses the first call for length: one more call at half the window, the size remembered; a second
  refusal fails as today; a refusal after streaming began is not retried.
- The default follows a refreshed catalogue; an operator's fixed number wins.
- Money: one summary charge at most per reply, as the rolling summary's; the hold equals the plan used.
- The motion: reduced-motion variant; no layout shift (the scroll offset before and after is equal); nothing plays for a
  non-owner; the divider opens the gist.

## After the design review (2026-12-13-room-for-the-conversation.review.md) — these replace what is above where they differ

- **Cut: rule 4's ladder** (notes → result reserve → thinking allowance → tools). With the floor, the gist and a default
  window that follows current models, a reply that still does not fit is planned as today. One mechanism less; the run
  summaries will say whether it is ever needed.
- **Cut: the divider opening the gist.** The owner has no gist view today, and one needs its own access rules (ownership,
  membership, visibility over the whole range it covers). The divider and the line under the reply are words only for now.
- **Thinking back runs between the preview and admission**, never inside the planning transaction: commit the preview, see
  that messages no summary covers would be left out, try the existing writer (its slot, cap, threshold, cooldown, allowance,
  its own `purpose = memory` run and charge), then lock again, read the summary again and plan. If a summary job for the
  conversation is running or there is no capacity, go on with the gist that is there. The reply's own finish hook does not start a second
  paid attempt. The writer's final write also checks its lease, which it omits today.
- **The floor is reserved before rendering**: entries marked in answered order before equal-role turns merge and before
  attachments take room; the newest first, then up to two whole exchanges, within half the window, the oldest whole unit
  dropped first; an album's admission as today. In a group the asker's exchanges are found by the addressed calls, the
  quoted message and the posting run's `call_seqs`.
- **The model is told what reached it**, on affected plans only (the system object of an ordinary reply is the same
  object as today), in the measured system text, with the no-tools variant carrying the same facts.
- **Who sees it is enforced by the service**: the owner-only `run` event carries the activity and a provisional place;
  the ordinary activity push goes to every member and is not used. The divider's place is the summary's `uptoSeq` — a
  logical line ("the gist covers up to here"), which may sit above bubbles that were also shown word for word.
- **"Nobody chose" is stored as absence**: a provider model's `contextTokens` is omitted when automatic; every number
  entered is kept, 16,000 included; stored 16,000 of before is migrated to absent (pre-launch data; the intent cannot be
  recovered). Order: the owner's number → the catalogue's entry for the model → the operator's override or the catalogue's
  lower quartile (131,000 on the vendored snapshot), published with each accepted snapshot. The effective size goes to the
  picker and the display; an automatic field stays blank in the form.
- **The length retry needs a positive classification**: an explicit context-overflow code or an unambiguous input-length
  phrase, on the first request, before anything started (the gateway's `started`), and only for a GUESSED window. Half the
  window, once, on the same admitted run; the size that worked is remembered by route for six hours in bounded memory.
- **The run summary** gains `gist_outcome` (`made`, `no_allowance`, `busy`, `failed`, `timeout`, null), `floor_kept`,
  `window_retry` — not `gist_made` (it is `gist_outcome = made`).

Build order: 1 automatic sizing · 2 the floor and telling the model · 3 thinking back and what the owner sees · 4 the
length retry.

## The owner's rulings of the same evening

- **No five-second bound on thinking back** (the review's proposal, withdrawn). It either succeeds or fails: it fails when
  the summary call fails or runs into the timeout every such call already has — no number of its own. A bound of seconds
  would cut most recalls of a long conversation short and bring back the very reply this design removes; and the wait is
  visible (the status words and the motion). A stop is a stop; a summary already being written for the conversation is not
  waited for (the gist that is there is used).
- **The mark on the line is icon A**: four points drawn into a core, one after another, the core pulsing as each arrives;
  when the gist is ready the points are gone and the core stays as the divider's mark. The words carry a light passing left
  to right and the two hairlines a short light running towards the centre while it works (prototype v2 of 2026-12-13).
- **The divider's words** (owner, 2026-12-13): 「更早的对话 · {Agent 的名字} 已经整理好啦」 — not 「记住了大意」.
- **The words, one verb throughout** (proposed by the controller at the owner's request, 2026-12-13; these replace every earlier wording on this page): while it works 「正在整理前面的对话」 (the replying row: 「正在整理前面的对话…」); the divider when done 「前面的对话，{Agent 的名字} 已经整理好啦」; under the reply 「整理了前面的对话」.
- **One way to recover room, not two** (owner, 2026-12-13: "why not do as the mature projects do — they have already met this"). Pi and FreeHand have a single path: what does not fit is compacted and the request is sent again, whether the planner found it out or the upstream said so. So a length refusal does ONE thing — it makes the window known to be smaller (and remembers it) — and the reply then goes through the ordinary planning again, where "what would be left out is tidied into the gist first, the floor is kept" already lives. There is no separate "plan at half and drop what does not fit" path; slice 4 shipped as that only because it was built before slice 3, and it is folded into the ordinary path when slice 3 merges.
- **A size the form prefilled is not a choice** (owner, 2026-12-13): the web's sync prefills a model's window from the catalogue and saved it as if the owner had entered it (21 of 23 models on the acceptance site, all equal to the catalogue's value). The form shows the catalogue's size and saves a number only when the owner changes it; stored sizes equal to the catalogue's entry for the model are turned into automatic (no behaviour changes: they are that value already), so they follow the catalogue from then on.
