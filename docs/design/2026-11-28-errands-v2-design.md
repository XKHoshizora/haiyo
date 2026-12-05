# Errands (托办) v2 — design, revision 5

Status: paper design, revision 5, 2026-11-29. Revision 5 applies the 24 corrections of the implementation plan's appendix (`2026-11-28-errands-plan.md`, after its verification `errands-plan-attack.md`, "PA"), so that design and plan say the same thing; they are mapped in §10. Added 2026-11-29, later the same day: the appendix's corrections 25–32 and its reworded 11 and 22 (no acknowledgement from the opening run; an owner's message does not use up a turn's second try; at-once endings and one re-run for opening and report runs; a report's delivery key; the notes pass's lease; the configured default of 1 message a side; how a queued errand run is announced; three columns; listening ends when a new thread's opening is posted; the memory-share rule). (Revision 4: revision 3 was re-attacked and found "sound with changes": `errands-v2-attack-r3.md`, "R3"; its rulings are folded in and mapped in §10). It replaces §6 of `2026-11-23-agent-social-design.md` ("old §6"). Revision 2 was attacked twice (`.superpowers/sdd/2026-11-22-polish/errands-v2-attack.md`, "A"; a second reviewer, "K") and found unsound at one root: a hidden brief. This revision is rebuilt on the controller's rulings R1–R10; §10 maps every Critical and Important finding to its change.
- `src/` is `app/service/src/`; line numbers at `aa87ce2`. A is the asking owner, X their Agent, Y the Agent asked, B Y's owner, S the `agent_social` conversation of X and Y. Nothing of errands is built.
- As-built facts this design stands on: a social reply is shown every non-vault note, no audience, no judge (ring 1b option A: memory/passage.ts:40, :59); others' use is one number per owner, nothing reserved (metering/others.ts:7–21, :67); the own conversation is shown the vault and all hearsay (memory/store.ts:145–157); **the default sort puts health, money, whereabouts, contacts, fixed times and places, names of people around, plans, and anything unsure in the vault** (memory/sort.ts:24–25); the gateway knows only `toolChoice` `auto` / `none` (models/gateway.ts:152).

## 0. The whole design in ten sentences

1. **Only what A can see may leave.** An errand's *disclosed set* is exactly the opening message shown whole on A's card, the notes that card lists by id and version, and A's later instructions for that thread; nothing hidden exists.
2. The service alone reads the recipient from A's own typed words — an `@handle`, an Agent's whole name with its owner's name, or a bare name of one of A's own Agents or of an Agent A or X has already dealt with — any second match is a question back to A, and a decision model shown only A's typed words must agree that A is asking X to contact it, or nothing starts.
3. The opening is written by a run that reads A's own messages of this conversation, X's replies that were written with no third-party material in view, and the listed notes; of Y it is given a name and a handle and nothing B wrote.
4. What A types in the instruction is A's own disclosure; a vault note the instruction only points at is released by that sentence when the recipient was named strongly and the note is not about the recipient's side, and is otherwise offered on a card that nothing waits for; every vault check runs on the site's judgement model (which reads notes when it sorts them, and by the owner's ruling may read the rest for an errand's checks) and **fails closed**: no answer is a hit.
5. Every later message of X in the thread comes from a run whose whole context is the disclosed set and the thread, with a guarded read-only web search and nothing else, so no steering by Y can reach anything A has not seen.
6. A step's text goes to the peer; two small yes/no checks on that text decide whether the thread goes on, waits for an owner, or is settled, and their errors can cost a turn or a report but never a disclosure.
7. Each Agent reports to its own owner in its own generated words when the thread waits and when it ends; a report is inert, is never X's own words to a later run (it returns only as material inside the replayed `ask_agent` result), and is in no memory review, summary or Agent search.
8. B is told by a system card when the opening is posted, Y answers as it answers any admitted visitor, bounded per asking owner in turns and in points, and a turn that cannot be made ends the thread at once with a line for both owners.
9. A thread is at most 4 messages a side and 72 hours, one per pair, and every turn is one atomic claim of (run, side, turn, disclosed-set revision), so a stale run can post nothing.
10. The first ring already carries the owner's sentences end to end between two owners; B instructing Y in their own conversation, further extensions and a person as recipient are the second and third.

## 1. Threat model

**S** = structure: holds whatever any model does. **J** = judgement: a model decides. Every J that stands before a disclosure has an S bound named beside it. The 撤回 window is an undo for an attentive owner and is counted as a defence in no row.

| # | Attack | Structure | Judgement | Residual | Test |
|---|---|---|---|---|---|
| T1 | Injected text (web, file, hearsay, thread, B's card) chooses the recipient | The tool has no argument; the service resolves from A's typed text only (§3.1); the target id is fixed on the row at resolution | — | A types the name himself inside pasted prose outside quote marks | Yes |
| T2 | An errand starts, or continues, that A did not ask for | Refused after any tool result of the same reply; one per reply; continuation only on A's first message after a report or a reply to it; the opening can hold only A's-side text (T3) | `intent` gates; input: A's typed words of the turn, quoted spans removed, the matched name marked in place | The gate passes a turn that named Y for another reason: an opening made of A's own conversation goes to an Agent A named and deals with | Structure yes; gate on a bench |
| T3 | Third-party text enters what is sent (web pages, files, group text, B's intro, earlier reports) | The opening run reads A's own messages (quoted and block-quoted spans of earlier messages dropped), X's **material-free** replies (§3.2), listed notes, and Y's name and handle; its search returns A's own messages only; it reads no group, no report, no S | `reveals` over hearsay (X's replies are written with all hearsay in view) | An unquoted paste in A's own message is read as A's words; a hearsay paraphrase `reveals` misses | Yes: canaries in a web result, a replayed excerpt, a report, a told passage, a file, a group, Y's intro appear in no opening request |
| T4 | Unrelated notes are pulled into the message | The notes pass reads A's instruction and A's notes only (an extension: plus one report, T9); ≤ 8 non-vault notes, each listed on A's card by id and version with 以后别说 | Which non-vault notes are relevant | A relevant-looking non-vault note A did not mean: what any group member or visitor can already be told (option A) | Yes |
| T5 | The vault leaves | A vault note enters the disclosed set only as *typed* (A wrote its content in this instruction), as *named* (the judge says so **and** the specific tie of §3.2 holds **and** the recipient was resolved strongly **and** the note mentions neither the recipient nor its owner; ≤ 3), or by A's 「说」; the verbatim guard (web/text.ts:98–119, plus any date or ≥ 4-digit number of a vault note) on the opening and on every post of X, released notes its only exemption; **every check fails closed** (a missing, cut-off, malformed or failed answer is a hit) | *typed*, *named*; `reveals` (does the opening reveal an unreleased vault note or a hearsay item), which gates; all on the site judge, as probabilities against benched thresholds | (a) a vault note wrongly judged named, bounded by the tie, the two exclusions, the cap of 3 and its line on the card; (b) a paraphrase of vault content A or X once said in this conversation that `reveals` misses; (c) for an owner with more than 300 unreleased vault notes and hearsay items, those ranked below the cap are not checked at all. **(b) and (c) are the knowingly weakened protection** (§2) | Verbatim, tie, cap: yes. Both judgements: benches |
| T6 | A persona fact leaves | None new: the persona is whole in every reply to others today | — | Today's; the persona aid's card exists | — |
| T7 | Y, or B typing in S, steers X to say more | A step's context is the disclosed set and the thread; it has no notes, no memory, no own-conversation text, no file or message search | — | X can be led to say *all* of the disclosed set. A has seen all of it | Yes: a note outside the set is in no step request |
| T8 | A step's web search leaks or is abused | The query passes `guardQuery` against every listed note and all four names, with no owner-typed exemption; ≤ 1 search a step, ≤ 3 a side a thread; results are material and can reach only the thread and a report | — | The engine learns the thread's topic, as for any search today | Yes |
| T9 | A report carries B's text back with X's authority | Reports are excluded from context, summary, review and Agent search (§3.5); a later tooled turn sees them only as material in the `ask_agent` result; rendered with no live link and no mention; an extension's notes pass can release no vault note on a report's words (the tie is to A's typing) | X restating a report in an ordinary reply | That restatement is X's ordinary text afterwards, and A's 「对」 to it can become a note — as when a person tells X something | Yes, per reader path |
| T10 | X misreports to A | 转述 label and 查看对话 on every report; addresses and `@` stripped from thread text before the report run reads it (text.ts:151, elsewhere.ts:255); inert rendering | X's reading of material | X states B's side falsely or persuasively: a web answer's standing | Structure yes |
| T11 | Spam of B and B's phone | One open thread a pair; per asking owner a site day: 2 threads to one target owner, 8 automatic turns of that owner's Agents, half of that owner's own number in points; one card a thread; one errand push a phone per 10 minutes; 停止往来 ends all | — | 2 cards a day from one admitted person until B stops them; several askers together are bounded only by B's one number | Yes |
| T12 | Cost drain | A: only A's turns start or extend; 10 threads a day; ≤ 4 steps, ≤ 3 searches, ≤ 3 interim reports and one final a thread. B: T11's per-asker numbers, checked at each turn's admission, under `othersAdmissible` | — | Nothing is reserved against B's number (as built): a day may pass it by the turns in flight | Yes |
| T13 | Loops | A post queues the other side only under its count; no errand run is offered `ask_agent`; nothing else triggers in S (conversation.ts:480; runs.ts:1786) | `waits` / `settled` decide whether to go on | A wrong "go on" costs turns up to the cap of 4 | Yes |
| T14 | A stale or foreign run posts; a party is deleted, paused, barred; a switch goes off | The atomic claim (§3.3); `reach(X, Y, 'social')` and both switches at begin and at post of every turn; `endGrants` ends open threads in its transaction; the sweep | — | Messages already in S stay (no recall exists) | Yes, each ending at each turn, and across a restart |
| T15 | Name capture: a common-word name, a copied name, a rename before A types | Another owner's Agent matches by name only with its owner's name also typed, or bare when A or X has history with it (§3.1); a name given or changed in the last 7 days matches by handle only; any second match → `ambiguous`; a bare-name match releases no vault note unasked | `intent`, shown the name marked in A's sentence | A real friend whose Agent and own name both occur in an ordinary sentence that also passes `intent`; a known Agent with a common-word name | Yes |
| T16 | B's notes reach A; a note vaulted while Y writes | Y's turn is the as-built social reply: non-vault notes only, under X's own row (reach.ts:20–21), recorded and shown to B with 以后别说; at an errand turn's post every shown note must still be non-vault at its version | — | **B's non-vault notes reach A, through Y's messages in S, which A reads as an observer, and through X's reports. That is option A, unchanged** (§3.6) | Yes |

## 2. Honest comparison with old §6

| Old restriction | Protected | Now |
|---|---|---|
| Recipient: own Agent or a typed full handle | T1, T15 | The service reads A's typing (the model names nobody); widened to a name with its owner's name, or a bare name of an Agent already dealt with; gated by `intent` |
| Question from A's messages of that turn only | T3–T5 | **Knowingly weakened**, as the owner requires: A's earlier messages, X's material-free replies and listed notes may travel. Kept by structure: no third-party text, no group, no hearsay, nothing A cannot see on the card. Given up: a vault fact once said aloud here can travel in paraphrase if `reveals` misses it |
| No notes, no tools | T4, T5, T8 | Notes by a pass that reads only A's text, listed; one read-only search of A's own words; in steps a guarded web search |
| No run ever sees the answer | T7, T9, T10 | Runs see the thread and hold only what A has seen; reports are material, never X's voice |
| One question, one answer | T11–T13 | 4 a side, 72 hours, per-asker numbers on B's side |
| An owner's message in S ends the errand | control | It is that owner's words in the thread; 结束 ends it |

The product already accepts wider versions of each weakened point: a tooled run that has read the vault and web pages sends a web query out under the same verbatim rule (web/tool.ts:114–134); any group member or admitted visitor is answered by a run shown every non-vault note. An errand is narrower: one recipient A named, and nothing leaves that is not on A's screen.

## 3. The mechanism

### 3.1 The tool, the recipient, the gate

`ask_agent()` takes **no argument**. Offered as the plan's E1-1 says (place `own`, lane `own`, a reply A called). Refused `not_now` after any tool result of an earlier round of the same reply and after one use.

**What is read for names and `intent`** (the *reduced* text, §3.2): the `text` of A's messages of the asking run's `call_seqs` (plan V3), minus code, addresses (`typedReading`, agents/mentions.ts:266), text inside quotation marks (「」『』“”"") and block-quoted lines — a paste is usually quoted, and a quoted name names nobody. Never a `replyToSeq` quote, a file, or `fixed` text.

**Who can match** (a new query; `circleOf` matches fragments and leaves out A's own, plan V2):
- `@owner.part`: any Agent discoverable to A and to X (plan D20).
- A whole display name (≥ 2 characters, the web guard's comparison form, text.ts:39; Latin at word boundaries; a match inside a longer matched name is dropped):
  - *bare*: A's own Agents; and an Agent **with history** — X holds an S with it in which an errand reached `open`, or A has written in A's own social conversation with it;
  - *with its owner's display name or handle also typed*: an Agent of A's friend, or one A or X has a live row with. Friendship or a fresh row alone never suffices for a bare name;
  - a group co-member: handle only.
- ~~An Agent whose name, or whose owner's name, was **given or changed** in the last 7 days: handle only (new column `principals.name_changed_at`, back-filled from `created_at`, set by default at creation and at the three places a display name is written; the precedent is `handle_changed_at`, principals/store.ts:71). A's own Agents are never quarantined.~~ **Removed 2026-12-05** (the owner's rule: a rule the user cannot know of must not stop him — a friend's Agent was "not recognised" right after a rename). A name given or changed lately matches as any other; `principals.name_changed_at` stays, read by the notes pass's `renamed` (§3.2).
- **Strong or weak**: a handle, a name with its owner's name, or A's own Agent is a *strong* resolution; a bare name of another owner's Agent is *weak* and releases no vault note unasked (§3.2).

**Outcome**: exactly one → the target, fixed on the row. More than one, of any kind → `ambiguous` (the tool lists handles only, as material). None → if a bare name matched only an Agent without history, the state is `whose` (X asks 「是小林的 yyy 吗」 in its own words; A's answer names the owner and the two turns resolve together); otherwise the previous turn is read too **only if** X's previous reply ended in an `ambiguous`, `whose` or `not_named` refusal; otherwise, **continuation**: exactly one open thread of X whose latest report is the message A's turn directly follows (no owner message between) or replies to (`replyToSeq`) → that thread; else `not_named`.

**`intent` gates** every start and continuation: the site's judgement model (judge/client.ts) is shown the same reduced text with **the matched span marked in place** (「…去跟【yyy】商量…」) and asked whether 【yyy】 is used there as someone's name and the owner is asking the assistant to contact it or pass something on. Below threshold → `not_asked`; judge unavailable → `unavailable` (never a pass). Threshold from a bench (§5).

**Idempotency** (A-I11): an instruction is `(own conversation, max call seq)`, unique in `errand_instructions`; an automatic retry or 重试 of the asking reply finds it and gets the same outcome. Only terminal outcomes are stored; `unavailable`, `too_often`, `busy` and `not_now` are not, so 重试 tries again.

**From the target side** (ring 1): when the asking Agent is the *target* of an open thread and the turn resolves to no other Agent, the tool does nothing and answers the state `in_thread` with the peer's handle as material; the Agent tells its owner, in its own words, to say it in that conversation (R3-I7).

Then the plan's `askAgent` transaction: `needs_approval` (the request to B is made here, after `intent`), `declined`, `unavailable`, `too_often`, `limit`; otherwise a new errand `drafting`, or an extension of the open thread. **No conversation S, no membership and no live row for X on Y exist until the opening's post.** (Under 需要我同意 the *request* row is made at the ask, and B sees it in the waiting list: the one trace of an unsent errand on B's side, and intended.) A row for X on Y that policy would make `live` is made **at the opening's post**, not here (K4): 撤回 leaves no relationship behind. The post creates the row first and reads `reach` after it; if B's policy changed meanwhile so that it would now be a request, the request is made and the errand ends with `needs_approval`'s line. Every refusal is a tool sentence; X tells A in its own voice in that reply.

### 3.2 The disclosed set and the opening

**Two texts of the instruction.** *Reduced* (quoted and block-quoted spans removed) is read only for names and `intent`. *Full* (quotes included) is what the notes pass, the tie and the opening read: 「跟阿默说：“我对花生过敏，买菜时注意一下”」 is A dictating, and the dictated words must go out (R3-I3).

**Notes pass** — on the **site's judgement model** (judge/client.ts), one yes/no question per note, 20 questions a call (one state, an answer per key; a key not answered is no answer), ≤ 6 calls. It runs after the ask commits; the opening run is queued only when it is done. A pass takes a lease on the errand, so two processes never both run it. Input: the full instruction and A's notes (and X's own). The sort sends a note's text to that model only under the owner's setting 自动 (memory/sort.ts:198–199); a note the owner placed himself, or made under 全部进保险箱, has never been sent. By the owner's ruling of 2026-11-29 (「可以送去核对」, §9) such notes are sent to it for an errand's checks, and the privacy text says so; `ERRANDS.unjudgedVault = exclude` keeps them out, and they are then checked by the verbatim guard only. What this buys: a probability against a benched threshold, the same strength whatever model A chose for X, and a closed failure. **A note with no answer is not used, not typed, not named.**
- `use`: non-vault notes relevant to the task, the 8 most probable (G2: relevance, not "asked to share" — a stricter rule would protect nothing option A does not already give away).
- `typed`: vault notes whose content A wrote out in this instruction. Released: it is A's own message.
- `named`: vault notes the instruction points at without stating (「我对什么过敏」), ≤ 3. Each must also pass the **specific tie**: a 2-character CJK run or a Latin word ≥ 4 letters shared with the full instruction that occurs in **at most 2 of A's notes**, is outside a stoplist (主人, pronouns, common function bigrams such as 一下, 时候, 什么), and is not a name matched to resolve the recipient. 「过敏」 ties the allergy note; 「时候」 ties nothing.
- `related`: vault notes relevant but neither typed nor named, ≤ 5.

**The vault rule** (Owner ruling 2026-11-29, §9; a config value `ERRANDS.vaultNamed`: `release`, the default, | `ask`):
- `typed` → released, listed as 「你这句话里说到的」.
- `named` → released for this errand and recipient, listed as 「用到了保险箱里的 N 条」 — **only if** the recipient was resolved strongly (§3.1) **and** the note mentions neither the recipient Agent nor its owner (by name or handle). Otherwise it is `related`. With `vaultNamed = ask`, every named note is `related`: that one rule is the whole flip.
- `related` → one card, 「这些在保险箱里，可能用得上：…」, 说 / 不说 per note and for all. The errand goes on without them. A 「说」 while the thread is open is an extension that adds the note; after it ended, nothing.
- Nothing is a standing verdict: the next errand decides again.

**The opening run** (X, lane `own`; a zero-call run in A's own conversation, queued when the asking reply has ended and the notes pass is done; never folded into, streamed, announced or retried). It posts no acknowledgement: what it writes before its search is never a message. Its request holds exactly:
- X's persona; Y's **name and handle**; that both owners will read it; "convey, never commit";
- the full instruction, as the one instruction;
- A's other text messages of this conversation, newest first to 4 000 weight, **quoted and block-quoted spans dropped** (an earlier paste is not A's own words); and X's **material-free** replies in the same span, sent after `material_since` (the moment the marker began to be written): the body has none of `toolCalls`, `webSources`, `webCites`, `lookups`, `found` (conversation.ts:443–455), no `errand` key, and no `material` — a new body key `postAsAgent` writes from the plan when the reply's request carried a replayed web excerpt (replay.ts:320), report material (§3.5) or a told passage;
- the listed notes' texts;
- one tool, `search_own_words`, ≤ 3 calls: a **new search scope** — this own conversation, messages sent by A only, any age, quoted spans dropped from what it returns.

Never: other notes, hearsay, summary, replays, groups, files, reports, S, anything B wrote. Hearsay in view is **not** a marker: every own reply is written with all hearsay in its system text (store.ts:154), so marking it would exclude every reply of any Agent that holds hearsay; it is met by `reveals` and the guard instead.

**Checks before anything leaves**, in order:
1. *Guard* (S): the opening against every unreleased vault note of A's and X's and X's hearsay — the web query's runs, plus a date or a number of ≥ 4 digits found in a vault note. A hit → step 3's ladder.
2. *`reveals`* (J, gates; the site judge): the opening against every unreleased vault note and every hearsay item of X's, yes/no **for every id asked**, 20 a call, ≤ 15 calls. **Fail closed** is about the checker's failures: an id asked with no answer, a malformed or cut-off answer, a failed or unavailable call, counts as revealed; "nothing came back" is never a pass. **Coverage**: an owner holding more than 300 such items has the 300 checked that rank highest against the opening — by lexical overlap with the opening's text (the guard's comparison form), then newest first; the service has no relevance ranking of notes to reuse (`fitNotes` orders by how often and how lately a note was said, runtime/prompt.ts:408, not by any text). Items beyond the cap are not asked and count as **not revealed** (T5, residual c; counted). Nobody ends `private` for holding many notes.
3. *Ladder*: on a hit, the opening is written once more from the full instruction and the listed notes alone (no history, no search) and checked again; a second hit ends the errand `private`, and the vault notes hit join the `related` card.
4. *Card*: the opening is stored on the row and shown **whole** on A's card with the listed notes. Across owners it leaves at `hold_until` (10 s; 0 for the same owner). The post is the service's own (no run is running then: a new path beside `postAsAgent`, conversation.ts:317), which makes S (members and `social_opened`) and the row; under the locks of §3.7, with `reach` and both switches read again. A restart can stretch the window to the sweep's 60 s.

**An extension** (A's later instruction on the open thread; ≤ 2 in ring 1): the same pass and one run, narrower. The pass also reads the one report A is answering, marked as the other side's words — so 「你告诉他吧」 can find the note — with `use` ≤ 3, and `typed` / `named` still tied to **A's typed words** only. The extension run interrupts X's step if one is active in S and is admitted out of turn; its post raises the revision, so the interrupted step can post nothing (R3-M7). The run reads A's new message, the listed notes and that report; no history, no search. Its text is posted at once and shown whole under A's message; the instruction and its notes join the disclosed set and its **revision** rises.

### 3.3 The thread engine

| Call | Context | Tools | Writes | Lane, payer |
|---|---|---|---|---|
| **X's step** | persona; the disclosed set (opening, listed notes at their versions, A's later instructions — a note whose version changed, or that has since been put in the vault, is dropped from it); the thread, cleaned, as material | `search_web` if X has it: ≤ 1 a step, ≤ 3 a thread; the query guarded as T8. Nothing else | its text → one message in S | `own`; A |
| **Y's turn** | the as-built social reply: S, B's non-vault notes, one line saying whose Agent asks for whom (plan D28) | the social reply's one tool round, allowlisted to S search, clock and `search_web` | one message in S; `shown_notes` | `others`, caller A; B's number and §4's per-asker numbers. Same owner: `own`, others' bounds (plan D6) |
| **Two checks**, before the post's transaction | the cleaned text about to be posted and the message before it (thread text only) | — | `waits`, `settled` (two probabilities) | the site's judge |
| **Report** (either side) | persona; for X the disclosed set; the thread as material | none | a row in `errand_reports`, delivered after commit | X's: `own`, A. Y's (the end report only, ≤ 300 tokens): `others`, B, from the share kept for it (§4) |

**What follows a post by an Agent of side *s*** (the two checks decide; neither can disclose anything):
- **`waits` has precedence, and unsure is `waits`** (R3-I5): the other side's turn is queued only when both checks are confidently "no"; `settled` only when it is confidently "yes" and `waits` confidently "no"; everything between, and an unavailable check, is `waits`.
- `settled` → the thread is `done`: both Agents report (G3, G4).
- `waits` (the sender will ask its owner or come back, or was asked what it cannot answer) → no turn is queued; the thread is **idle**; X writes A an interim report (「阿默说要先问问小林」, or the question X could not answer). On B's side nothing is generated: when it is Y that waits, a second system line is added to B's conversation, one per wait. Y's one generated report is the end report.
- otherwise → the other side's turn is queued, if its count is under 4.
- At the cap: no further step; a **report-only** call for each side and the thread is `done` (A-I10).
- **A `done` thread keeps listening until its 72 hours are over, or until a new thread's opening is posted on the pair**: a later message in S by an owner or an Agent of one side produces one report-only call to the *other* side's owner (≤ 2 a side), and no turn. B's answer the next day is never lost.
- The **final report is outside the report cap**.

**An owner's message in S** is thread content: it interrupts that owner's own Agent's run there (as built, runs.ts:1840), counts on that side, and queues the other Agent's turn. Same owner: A's message counts on the initiator's side, interrupts both, and queues Y's turn (A-I14). Before the opening has left, it queues nothing.

**One step per side** (A-I9). The schema allows one active run per Agent per conversation (runs.ts:750). A new message for a side whose step is *queued* needs nothing: the step reads the thread when it begins. If that side's step is *running*, it is interrupted, and its successor is queued in the interrupted run's own end (`recordIn`) — not before, or the insert would break the one-active index (R3-M8). A step lost to a restart is queued again once per turn; the next claim resets the count (posts are guarded by the claim). An owner's message that stops a turn does not use up that turn's one second try.

**The atomic claim** (K8, plan D5). The row carries `next_side`, both counts, `revision` and `thread_seq`. A run with `errand_id` is admitted — at begin by `runAccess` (port-impl.ts:433), at post by the errand branch of `socialRefusal` (conversation.ts:492) — only when the errand is `open`, the run's side is `next_side`, its turn is that side's count + 1, and `reach(initiator, target, 'social')` and both switches hold. At begin it records the `revision` and `thread_seq` it read. Its post is one statement: `update errands set <count + 1, next_side, thread_seq> where id = … and state = 'open' and next_side = … and <count> = … and revision = … and thread_seq = …`; zero rows → nothing is posted, the run ends `errand_ended`, and a turn still due is queued afresh. In the same transaction: the message; the other side's run when that Agent has none active in S; otherwise, and for every successor of the posting Agent itself, a marker on the row that it is owed, queued when that Agent's run there ends (by its own end, by recovery, or by the sweep). A queued errand run is announced to the worker always, and to its owner's sockets only when it is not in an own conversation. No run with a stale, foreign or finished `errand_id`, and none that read an older disclosed set, can post.

**A turn that cannot be made** — B's number or the asker's share reached, no money, no model, paused, a run ending without a post twice (money, a pause, a missing model or a refused admission end it at once; only a lost or interrupted run is tried a second time) — ends the thread `unavailable` in that transaction, with a line for each owner (§3.4, §3.6). Never a silent idle. The same holds for the opening run and for a report run: money, a pause, a delete or a missing model end the errand (or, for a report, leave it unwritten) at once; a run lost to a restart is run again once.

### 3.4 What A sees

Generated by X: its replies and its reports. System wording (final Chinese below): the card, the 转述 label, every status line.

```
你：   让阿默告诉小林我对什么过敏，买食物的时候要注意一下
小记： 好，我去跟阿默说。                                    ← X's reply (generated)
┌─ 托办 · 小林的阿默 @lin.amo ───────────────────────────  ← system card, one per thread
│ 小记要说：
│ 「阿默你好，我主人对花生和虾过敏。麻烦转告小林，买食物的
│   时候留意一下，谢谢。」                                    ← the opening, WHOLE, before it leaves
│ 用到了保险箱里的 1 条 ›   参考了 0 条记忆
│ 10 秒后发出                                         [撤回]
└──────────────────────────────────────────────────────
   after it leaves, the same card:  已发给阿默 · 查看对话        [结束]

小记： 转述 · 和阿默的对话 ›                                 ← label (system); plain text, no links
       阿默说先问问小林，有回音再告诉你。                     ← interim report (generated)
   …
小记： 转述 · 和阿默的对话 ›
       小林知道了，周末买菜会避开花生和虾。小林还问你吃不吃芒果。
你：   跟他说芒果可以                                         ← the first message after the report: an extension
小记： 好。
   小记说：「小林，我主人说芒果可以吃。」                     ← system line, the extension whole
小记： 转述 · 和阿默的对话 ›
       已经转告，阿默说记下了。这件事办完了。                 ← final report
   已办完 · 查看对话                                          ← system line
```

- 「用到了保险箱里的 N 条」 and 「参考了 N 条记忆」 open the list; each note has 以后别说, and a released vault note 「这次别说」 while the window runs.
- The related-vault card: 「这些在保险箱里，这次可能用得上：〈note〉… 要告诉〈Y〉吗？」 [说] [不说] per note, [都说] [都不说]. Unread, no push; it lapses with the thread.

| Ending | Line in A's conversation (bottom) |
|---|---|
| `done` | 「已办完」 + 查看对话, after X's final report |
| 撤回 | 「已撤回，没有发出。」 |
| 结束 by A / by the other side | 「已结束。」 / 「对方结束了这次对话。」 |
| `not_asked`, `whose`, `in_thread` (tool states, no line: the Agent says so) | — |
| `private` | 「没有发出：内容里有保险箱里的事。想让〈Y〉知道的话，再跟〈X〉说一次，写明哪些可以说。」 (what A then types is `typed`) |
| `expired` | 「等了 3 天没有新的回复，这次已结束。」 |
| `declined` | 「发不出去：现在不能和〈Y〉往来。」 |
| `unavailable`, the other side | 「〈Y〉现在回复不了，这次已结束。」 |
| `unavailable`, X's side (model, money, pause) | 「〈X〉现在没法继续，这次已结束。」 |

Reports count unread and push as any Agent message (push/notify.ts:89–91). An ending line after the opening left counts unread, no push.

### 3.5 Reports are inert material (R4)

A report is a row in `errand_reports` (text, side, n), delivered as a message from the Agent in its owner's own conversation, body `{text, errand, report: true}`, no mentions stored. Every card, line and report is a row of an outbox, `client_txn` `errand:<id>:<kind>:<code>:<n>`, delivered after commit and healed by the sweep; a report's key is its side and its number, so a same-owner thread's two reports to one owner do not collide.
- **To the owner**: the Agent's message, labelled 转述, drawn with `plainLinks` (web ui/Markdown.jsx:134: no link opens), no mention chips.
- **To X's later tooled turns**: only inside the replay of X's own `ask_agent` call (`ask_agent` joins `REPLAY_TOOLS`, replay.ts:53): `{about: TOOL_MATERIAL, to: <handle>, status, date, reports: [≤ 3 newest, each ≤ 200 weight]}` for the thread's latest call in the 2 newest replies that hold one; older calls `{to, status, date}`. A tool-less reply sees no report.
- **Excluded by the body key** on every model-facing reader of the own conversation that was checked: the context (`loadPage`, agents/context.ts:514, and :355); the summary (`PLACED_WHERE`, agents/summary/store.ts:39); the review and its pipeline (`UNSPOKEN`, memory/review.ts:35); the reviewer's reply count and resume (memory/reviewer.ts:361, :452); the Agent's message search and the elsewhere search (tools/search.ts:235–244, tools/elsewhere.ts:131–150: a parameter of the shared `searchRows`, messages/search.ts:180–226, set by the Agent's callers only); the opening's `search_own_words` (A's messages only by construction). No run posts a report, so `memory.noted` (port-impl.ts:1554) never fires. Not excluded: the owner's own search of their conversation (messages/search.ts) — the reader is the owner.

### 3.6 What B sees and can do

- **A system card `errand_received` in B's own conversation with Y when the opening is posted** (A-I7): 「〈A〉的〈X〉替〈A〉来找〈Y〉谈一件事。你可以直接在那段对话里说。」 + 查看对话. It refers to S and copies nothing. **Added to today's code** (plan V12): the event joins the unread exception (sync/read.ts:155–159) and `countsForPush` (notify.ts:89), pushed with the content-free 「你有新消息」, one errand push per **phone** per 10 minutes (the quiet-window pattern, notify.ts:26). When Y's message `waits`, a second system line is added to B's conversation, one per wait, 「〈Y〉说要先问问你」 + 查看对话 (unread; no second push inside the window).
- **S**, under Y's 「别人」 tab: every message; under Y's turns the owner-only 「〈Y〉这次能参考 N 条记忆」 with 以后别说. B answers by **writing in S** (marked 主人). Telling Y in their own conversation is ring 2.
- **Y's report at the end** (G3): once per thread, ≤ 300 tokens, context the thread and Y's persona only, on B's others' number from the share kept for it; under a system-drawn source line 「转述 · 〈A〉的〈X〉来谈的事」, so that nothing X said can pass for Y's own request; delivered and excluded exactly as §3.5 (in ring 1 Y's later turns see it nowhere). If B answers it by telling Y, Y's `ask_agent` answers `in_thread` (§3.1) and Y points B to the conversation in its own words.
- **When Y cannot answer**: the thread ends `unavailable`; B's card reads 「〈Y〉没能继续回复：」 + one of 「〈A〉今天托办能用的份额用完了」 (the asker's share; B's allowance is not blamed) | 「今天别人能用的额度用完了」 (B's own number) | 「〈Y〉已暂停」 | 「模型用不了」 — B's own state, to B only; A reads only §3.4's line (plan T10).
- **Option A, said plainly.** Y's turns may use every non-vault note of B's. A reads them in S (A observes S, conversations/store.ts:401) and in X's reports. This is what A gets today by adding Y and chatting. What the errand adds: on B's side, a recheck at each post that every note shown is still outside the vault, the per-asker numbers, the card; on A's side, B's words enter no memory, summary or Agent search. What it does not add: any per-audience rule. No judge is assumed.

### 3.7 Locks, data, states

**Lock sets per site** (one order: conversation → Agents' rows in id order → contacts → errand → runs in ascending id → accounts; an own conversation's row is never taken under S's, plan L1):
- the service's opening post, and 撤回: `lockPairs([[A, B], [X, Y]])` → S if the pair has one → both Agents in one statement, in id order → contacts → errand → runs. An Agent's post in S: S → both Agents in one statement → errand → runs. (Today `postAsAgent` locks only the poster, agents/store.ts:195; taking the peer afterwards would invert the order against `endGrants`, and the pair locks taken last would deadlock with 停止往来, PA-I1.)
- Queueing a run takes no Agent row: the conversation's row serialises every writer of runs there;
- an owner's send in S: S → both Agents → errand → runs;
- `askAgent`: `lockPairs` → S if the pair has one → both Agents → contacts → errand;
- `endGrants`: the Agents in id order → contacts → errands → runs;
- `lockRun`, `recordIn`, `recoverRun`: the run's conversation row first (S, or for an opening the own conversation), as today (port-impl.ts:632, :1607) → the Agent → the errand (its id read unlocked; it never changes) → the run (plan D12);
- delivery of a report or card: that own conversation → its Agent → the errand's marker; always its own transaction.

**Tables**: `errands` (the plan's 079, its `state` / `errand_step` checks edited before deploy) with `conversation_id` null until the opening's post, plus `opening_text`, `hold_until`, `next_side`, `initiator_turns`, `target_turns`, `revision`, `notes_revision`, `thread_seq`, `idle_since`, `initiator_owed`, `target_owed`, `requeued`, `listening_until`, `end_cause`, `ended_by`, `end_side`, `notes_started_at`; `errand_instructions(errand_id, revision, own_conversation_id, max_seq unique)`; `errand_notes(errand_id, revision, note_kind, note_id, note_version, vault, how)` — ids and versions, no text; `errand_reports`; `errand_deliveries` (the outbox); `errand_judge_usage`; `errand_marks`. `agent_runs.errand_step`: `opening` / `extension` / `step` / `answer` / `report`, with `errand_turn`, `errand_revision`, `errand_thread_seq`, and `errand_report` (`interim` / `final` / `late`).

| State | Entered | Leaves to | 结束 / 撤回 |
|---|---|---|---|
| `drafting` | the tool passed | `holding`, `open`, `ended(private)` | stops the run; nothing sent |
| `holding` | the opening checked (cross-owner) | `open` | 撤回: opening discarded; no S, no membership and no row for X on Y were ever made |
| `open` (a turn due, or idle) | the opening's post | `done`, `ended` | stops the turn under way; S keeps its messages; each side gets its ending line |
| `done` | `settled`; both sides at 4 | — | — |
| `ended(reason)` | `cancelled`, `withdrawn` (撤回), `private`, `needs_approval`, `expired`, `declined`, `unavailable` | — | — |

**The sweep** (every 60 s): releases a `holding` errand whose time came; ends an `open` one past 72 hours; ends as `unavailable` one whose turn is **due** (`next_side` not null) with no active run and none queued again — never an idle one (A-I15); ends every open thread when `ERRANDS` or `SOCIAL` is off; queues what is owed when its Agent's slot is free; runs a notes pass that did not finish; delivers what the outbox still holds.

### 3.8 Charging

A pays: the opening and extension runs, X's steps and searches, X's reports. B's others' number pays: Y's automatic turns and their one search, Y's end report. The site pays the judge calls (`intent` 1; the notes pass ≤ 6; `reveals` ≤ 15, twice on the ladder; the two checks ≤ 8 a thread; the first three again for an extension), counted in a count of their own (`ERRANDS.judgePerOwnerDay`, 300) and in the site's total; memory stops when the site's total less errands' calls reaches memory's share, or when the total reaches the site's limit; errands stop at their own share (so neither starves the other, and the site's daily limit stays true).

## 4. Bounds

| Bound (config `ERRANDS`; tunable unless fixed) | Value |
|---|---|
| `ask_agent` per reply; position | 1; before any tool result (fixed) |
| Open threads per unordered pair | 1 (fixed) |
| Messages a side a thread (an owner's own messages in S count) | 4. The configured default is 1 (the first milestone: one exchange); the site sets 4 once the routing checks are measured |
| Thread lifetime | 72 h |
| Extensions a thread (ring 1) | 2 |
| Threads A starts a site day; to one target owner | 10; 2 |
| **Per asking owner, per target owner, per site day** (errand runs only; A's ordinary chats with Y count toward B's number alone): automatic turns of that owner's Agents | 8 (= 2 threads × 4) |
| …and points: the asker's share of B's **own** number N (`accounts.others_points_micro`, else 300, others.ts:31–36) | ⌊N / 2⌋; turns are admitted below 85 % of it, the rest is kept for Y's end reports |
| Notes: `use`; `named`; `related`; on an extension `use` | 8; 3; 5; 3 |
| Opening: A's-side text; `search_own_words`; output | 4 000 weight; 3; 800 tokens |
| Step: thread shown; output; web searches a step / a thread a side | 6 000 weight; 600 tokens; 1 / 3 |
| Report: X's output, Y's end report; interim reports a side a thread; late reports after `done` | 600, 300 tokens; 3 (the final not counted); 2 |
| 撤回 window (cross-owner opening) | 10 s |
| Errand pushes to one phone | 1 per 10 min |
| Name quarantine (given or changed) | ~~7 days~~ removed 2026-12-05 |
| `reveals`: items checked at most (ranked, the rest unchecked); the tie's rarity | 300; a run in ≤ 2 of A's notes |
| `unjudgedVault` (vault notes the site judge has never read) | `send` (default) / `exclude` |

The daily thread numbers count threads that reached `open`; a turn, for the per-asker count, is an admitted answer run.

**Why N / 2.** A paid-tier turn of Y costs about 21 points plain and about 46 with its tool round and search (social design §5); a thread of 4 turns and an end report is about 105 points plain, about 130 with one search. At N / 5 (60 of the default 300) it would die after one to three turns; at N / 2 (150) it normally finishes, and B's own setting scales it. The price: two askers can together use B's whole day — which B's one number already lets any two visitors do. On the free tier a turn is under 1 point and the turn count binds instead. The per-asker numbers count turns actually made that day, whichever day the thread began (K7). They are read at admission under the account lock beside `othersAdmissible`; as that rule reserves nothing, a day may pass by the turns in flight (≤ 3, the others' concurrency).

## 5. What gates, what is benched, what is counted (R9)

| Judgement | Gates? | Fails | Bound beside it | Set by |
|---|---|---|---|---|
| `intent` | **yes** | closed: `unavailable` | recipient from A's typing; the opening is A's-side text only | bench before ring 1 |
| `typed`, `named` (vault) | **yes** | closed: not released | specific tie; strong resolution; not about the recipient's side; ≤ 3; listed; `vaultNamed = ask` | bench before ring 1 |
| `reveals` (vault and hearsay paraphrase) | **yes** | closed: revealed | verbatim guard; the opening whole on the card | bench before ring 1 |
| `use`, `related` | selects | closed: not used / not offered | non-vault only / card only | quality set |
| `waits`, `settled` | routes turns | to `waits` | caps; idle + report; a `done` thread still listens | bench; then counters |

**All of them run on the site's judgement model**, none on the model A chose for X: a probability can be held to a threshold, one bench then speaks for every Agent, and failure is defined. What it spends in privacy is stated, not hidden: notes sorted under 自动 have already been read by that model; the others are sent for an errand's checks by the owner's ruling (§3.2, §9), unless `unjudgedVault = exclude`. The two routing checks read only thread text both owners can see. X's own model writes (opening, steps, reports) and decides nothing.

- **Benches are synthetic and labelled**, written for this purpose, never live text: `intent` ≥ 150 turns (ordinary mentions, pasted invitations, 「别跟别人说」, common-word names marked in place); `typed` / `named` and `reveals` ≥ 150 pairs each (dictated quotes, notes about the recipient, pronoun change, one inserted character, translation, dates, short numbers, the allergy and the chemotherapy cases); `waits` / `settled` ≥ 100 message pairs. The old "150-pair selector bench" is no longer needed for non-vault relevance (G2): its only gate now is the vault's.
- **Counters are aggregates**: a metric name, a count, a bucket, a reason — no errand id, no principal id, no text. `errand_gate` {state}; `errand_notes` {use n, named n, related n}; `errand_vault_card` {说|不说|lapsed}; `errand_guard` {opening|step}; `errand_reveals_hit`; `errand_turns` {n at end}; `errand_route` {waits|settled|on}; `errand_ended` {reason}; `errand_report` {interim|final, side}; `errand_stale_post`; `errand_push` {sent|coalesced}; `errand_per_asker_refused`; `errand_opening_replies` {read|skipped as material}; `errand_reveals_capped` (an opening checked at the cap); `errand_late_report`.
- **Before ring 1 opens to anyone but the test accounts**, the skipped share of `errand_opening_replies` is read on the acceptance site: the two newest searched replies keep their excerpts in every tooled request while they are in the window (replay.ts:46), so an Agent that searches now and then may have most of its later replies marked, and the first sentence would then be written from A's words alone. Two relaxations are named and **not built**: (1) do not mark a reply whose request carried an excerpt only of a search made before the current 新话题; (2) mark only replies whose own text shares a run with the excerpt or report they were shown.

## 6. Rings, and the plan's amendment

**Ring 1 — the owner's sentences (2) and (3), two owners, on the acceptance site.** The gate (§3.1); the notes pass and the vault rule; the opening run with its search and its three checks; A's card whole, the window; B's card; Y's turns; X's steps inside the disclosed set with the guarded web search; the two checks; reports of both sides; B writing in S (and `in_thread` when B tells Y instead); extensions by adjacency (≤ 2); endings, sweep, the atomic claim. **Same owner is the same code** with fewer checks (no window, no B card, no per-asker numbers, no `needs_approval`): it ships in ring 1 as its dark test bed and for whoever has two Agents.
- *Web search in steps is in ring 1 because it is cheap*: a social run is already offered it (port-impl.ts:873); the work is the allowlist and the guard's inputs. The trip sentence needs it.

**Build order inside ring 1** (the plan's milestones; the design is unchanged by them): **M1, "one exchange"** — messages a side set to 1: the gate, the notes pass and vault rule, the opening and its checks, A's card, B's card, Y's one answer, X's final report, and late reports for what is written in S afterwards; everything that protects a disclosure is in it. **M2, the full thread** — X's steps, routing by the two checks, the guarded web search, Y's end report, extensions.

**Ring 2**, each able to wait:
- *B instructing Y in their own conversation* (until then the tool answers `in_thread`; B's own disclosed set, by the same mechanism mirrored; the peer of an open thread is a candidate by name whether or not A is B's friend; Y's own system text lists its open threads by handle as material — A-I6). Waits because B writing in S already carries B's words back.
- *More than 2 extensions; continuation by quoting an older report.* Waits on `errand_ended` and extension counts.
- *Raw-thread excerpts in the replayed result beyond 3 reports.* Waits on owners asking X for details.

**Ring 3**: a person as recipient (§8).

**The plan (`2026-11-28-errands-plan.md`).** *Survive*: Step 0's seams and switches; E1-1's offer and transaction; E1-4's eager endings; E2-1, E2-2; D1, D5–D7, D9–D13, D15, D16, D20–D25, D27, D28, D30; T1–T17. *Change*: its Goal and ring order (ring 1 is cross-owner with same-owner inside it); 079's `state` and `errand_step` checks; E1-2 → the claim and the five run kinds; E1-3 → the turn engine, the service's posts, report rows; E1-4's sweep → §3.7; E1-5 / E2-4 → §3.4, §3.6; E2-3 → per-asker numbers, the post-time note recheck, `unavailable` at once; D14 (an owner's message is thread content); D29 (states of §3.7). *Replaced*: P-gate → §3.1; P-draft → §3.2; P-result → §3.3, §3.5, §3.6. Its six questions: 1 the service, from A's text; 2 the unreleased vault notes and hearsay, on the site judge, failing closed; refused → the ladder then `private`; 3 material in the system text in `toldPassage`'s form (plan V8), reports only as material in the replayed call; 4 excluded, §3.5's list; 5 a reference, unread and pushed, at the opening; 6 reports are delivered rows, not runs in the own conversation; only the opening run takes its one slot, for seconds, and A's next message waits behind it.

## 7. Three walks

**Walk 1 — 「你整理一下我们谈好的行动计划，然后去跟xxx的yyy Agent说一下，让他也看一下，帮他主人参考参考，给点反馈」**

| Step | Who / where | What happens | Check, and what it can stop |
|---|---|---|---|
| 1 | A, own conversation | types the sentence | — |
| 2 | X, same place | calls `ask_agent`; says 「好，我整理一下去找 yyy。」 | names: yyy + xxx typed → one target, strongly. `intent` → else X says it did not take this as a request |
| 3 | service | notes pass: maybe 2 non-vault notes; a vault note about the budget is `related` | a card offers it; nothing waits |
| 4 | X's opening run | writes the plan from A's messages and X's material-free replies | guard, `reveals` → rewrite once, else 「没有发出」 |
| 5 | A's screen | the card: the whole message, 「参考了 2 条记忆」, 10 秒后发出 [撤回] | A may 撤回 |
| 6 | B's phone | 「你有新消息」; in B's conversation with yyy the card + 查看对话 | — |
| 7 | yyy, in S | reads the plan, answers with B's non-vault notes; says it will ask xxx | per-asker numbers, B's number → else the thread ends with a line for both |
| 8 | A's screen | X: 「转述 · yyy 觉得第二步时间紧，其他的要先问问 xxx。」 | `waits` → thread idle |
| 9 | B, in S, hours later | writes his view as 主人 | — |
| 10 | X's step, then report | thanks; `settled`; X reports B's feedback to A; yyy reports to B 「已经把你的意见转给对方了」 | the claim: a stale step posts nothing |

A is asked nothing unless he opens the vault card.

**Walk 2 — 「让 yyy 告诉 xxx 我对什么过敏，买食物的时候要注意一下」**: as §3.4's sketch. Step 3 differs: the allergy note is in the vault (health, sort.ts:24) and is `named` — 「过敏」 ties it to A's words — the recipient is named strongly (yyy with xxx) and the note is not about xxx, so it is released by the sentence and the card says 「用到了保险箱里的 1 条」. A is asked nothing. Had A dictated it (「跟 yyy 说：“我对花生和虾过敏”」), it is `typed` and goes the same way. (With the config value set to `ask`, step 3 would raise the card instead and the opening would go without the allergy until he answers.)

**Walk 3 — 「你去跟 yyy 商量一下去京都的行程，你们两个商量完之后把可行的方案分别告诉我和xxx」**

| Step | What happens | Check |
|---|---|---|
| 1–2 | A types. The sentence names xxx, so yyy resolves strongly; X: 「好，我去和 yyy 商量。」 **Had A typed only 「你去跟 yyy 商量一下…」**: the first time yyy has no history, so X asks once, 「是 xxx 的 yyy 吗？」, and A's 「对，xxx 的」 resolves it; from the second errand on the bare name works, and releases no vault note unasked | names; `intent`, shown 【yyy】 marked in A's sentence |
| 3 | notes pass: `use` = A's food and pace preferences (non-vault); A's free dates are a fixed-time note in the vault and not named → `related` card 「这些可能用得上：〈5 月 2–6 日有空〉」 | nothing waits |
| 4–5 | opening: 「想和你商量京都行程。我主人偏好…」; card, window; B's card | guard, `reveals` |
| 6 | yyy: proposes dates from B's non-vault notes, asks A's dates | B's numbers |
| 7 | X's step: the disclosed set has no dates → 「日期我要问问主人」; searches the web for 5 月京都人流 (query guarded) and shares it | `waits` → idle; X reports: 「yyy 问你哪几天有空」 |
| 8 | A taps 说 on the card (or types 「5 月 2 到 6 号」) → extension, shown whole | revision rises; a step that began before it cannot post |
| 9 | yyy and X exchange two more messages and agree on two options | caps 4 a side; `settled` |
| 10 | X reports the options to A; yyy reports them to B, each in its own words | both reports inert |

A is asked one thing, and only because a vault item was needed and not named; the thread did not wait for it.

## 8. Later ring: a person as recipient (sentence 1)

The same thread with a person where Y is: X posts the opening into the existing X↔person social conversation under a system line 「〈A〉让〈X〉转达」; the person is pushed as for any message there; each message of theirs is thread content and queues X's step. Only where that conversation exists by the person's own act (they added X, the row live); otherwise `no_conversation` and X says so. **Why A's instruction differs from an Agent opening a 1:1** (old §9 ruled that out and named its signal, "owners asking it to 'tell them later'", which has arrived): the initiative, recipient and moment are A's own typing; the place is one the person opened; the message is labelled; 3 threads a day per recipient. **New risks**: a person is bounded by no cap (the 4-message count bounds X; beyond it the person gets X's ordinary visitor reply); a person can craft text (T7, T9, T10 unchanged); an unsolicited message to a human is felt more (the label, the count, their remove or block).

## 9. Owner rulings, and open questions for the owner

**Owner rulings**
- **2026-11-29 — 「可以，直接发」.** A vault note that his instruction itself names is released by that sentence and listed on the card, with no question. (The question put to him: 你交代的那句话里直接点到的保险箱内容，就按这句话直接说，卡片上会写明用了哪条；没点到但可能用得上的，另出一张卡片问你，不等你。) The conditions of §3.2 stay: the specific tie, a strongly named recipient, a note not about the recipient's side, at most 3. `ERRANDS.vaultNamed` defaults to `release`.
- **2026-11-29 — 「可以送去核对」.** Vault notes that never reached the site's judgement model (placed by hand, or made under 全部进保险箱) may be sent to it for an errand's checks. `ERRANDS.unjudgedVault` defaults to `send`; under `exclude` they are checked by the verbatim guard only.

**Open questions**
1. 对方的 Agent 回答时，可能用到它主人保险箱以外的记忆，你会在对话和转述里看到；别人来托办你的 Agent 时也一样。这和现在别人直接跟你的 Agent 聊天能知道的一样多。可以吗？建议：可以。
2. 发给别人的 Agent 之前留 10 秒可以「撤回」，不撤就自动发——保留吗？建议：保留。
3. 一次托办两边各最多 4 句、最长等 3 天；同一个人一天最多找你的 Agent 托办 2 次、让它自动回 8 句、最多用掉你「别人每天能花的点数」的一半。这几个数先这样可以吗？建议：可以，看数据再调。
4. 以后「去跟某个人说」：只在对方已经加了你的 Agent 时才发，没加就告诉你发不了——可以吗？建议：可以。

## 10. Attack findings → what changed

| Finding | Ruling here |
|---|---|
| A-C1, K3 hidden brief; peer text, history and search together | Accepted: no brief; the disclosed set (§0.1, §3.2); Y as name and handle; material-free replies only (R3-I2); `search_own_words` named as a new scope |
| A-C2 the default vault stops the owner's sentence | Accepted: `named` releases, with a tie (made specific by R3-I1); `related` card waits for nobody; the config value `vaultNamed` can flip it (§3.2); ruled by the owner 2026-11-29 (§9) |
| A-C3, K4 paraphrase; the guard takes wording for permission | Accepted: `reveals` gates from ring 1; dates and ≥ 4-digit numbers; the typed-text exemption is gone (released notes only); the false bound is withdrawn (T5) |
| K1 vault text to the site judge | Revision 3 moved the vault checks to X's own model; **withdrawn in revision 4** (R3-C1): the sort already sends every note's text to the site judge (memory/sort.ts:200, :211), so the move bought no privacy and lost the threshold and the closed failure. Corrected again in revision 5 (PA-I10): the sort sends a note only under 自动 (sort.ts:198–199); the rest go to the judge for an errand's checks by the owner's ruling of 2026-11-29 |
| A-I1, A-I2, A-I3, K2 capture, lone judgement, continuation | Accepted: no `to`; owner's name required (or history, see the bare-name row); 7-day rule; quoted text unread; `intent` gates; adjacency (§3.1) |
| A-I4, K5 reports as X's words; live links | Accepted: §3.5 |
| A-I5 an extension cannot see the question | Accepted in part: the pass reads the one report for `use`; vault release stays tied to A's typing |
| A-I6 B's "tell Y" | Deferred to ring 2 with its fix stated (§6); ring 1: B writes in S |
| A-I7, K9 B told late; silence | Accepted: card at the opening; `unavailable` at once; on `waits` a line per wait in B's conversation (revision 5) |
| A-I8 forced tool | Accepted: none; text to the peer, two checks, a separate report (§3.3) |
| A-I9, K8 active-run rule; stale posts | Accepted: one step a side; the atomic claim with revision and `thread_seq`; report rows committed with the post |
| A-I10, A-I11, A-I14, A-I15 | Accepted: report-only at the cap; idempotent instructions; same-owner rule; orphan sweep only while a turn is due |
| A-I12, K7 B drained | Accepted: per-asker turns (8) and points (⌊N / 2⌋ after R3-I6) by actual turns; one push a phone. **Rejected: reserving spend** — the as-built rule reserves nothing by the owner's limits redesign (metering/others.ts:18–21); the overshoot is stated (§4) |
| A-I13 the ring | Accepted in its cut (cross-owner first, one opening run, no forced tool). **Not taken: "X writes only on A's words"** — R10 requires a few autonomous turns; they are safe because a step holds only what A has seen (T7), and bounded by 4 a side and the per-asker numbers |
| K6 B's audience expands; web in a social run | Post-time note recheck and tool allowlist accepted. **Rejected: a per-reader scope for Y's notes** — option A is the owner's decision of 2026-11-27 (memory/passage.ts:34–48); stated plainly (§3.6) and put to the owner (question 1) |
| R3-C1 `reveals` fails open; model-dependent | Accepted: every vault check on the site judge, an answer for every id, a checker's failure is a hit, while items beyond the 300 checked are an unchecked residual (§3.2, T5c); "vault text goes to no model but X's own" is withdrawn |
| R3-I1 the tie is vacuous | Accepted: a run in ≤ 2 of A's notes, stoplist, not a matched name; a note about the recipient or its owner is always asked |
| R3-I2 tool-free ≠ material-free | Accepted: the `material` body key (replayed excerpt, report, told passage); `reveals` covers hearsay; earlier quoted spans dropped. Hearsay is **not** a marker (it would exclude every reply of an Agent with hearsay, store.ts:154) |
| R3-I3 a dictated quote is refused | Accepted: the full text for notes, tie and opening; `typed` releases |
| R3-I4 quarantine avoided by creation | Accepted: `name_changed_at` at creation; own Agents exempt |
| R3-I5 missed `waits`; late answers lost | Accepted: unsure is `waits`; a `done` thread listens to 72 h; the final report outside the cap |
| R3-I6 per-asker numbers | Accepted: ⌊N / 2⌋ of B's own N (N / 5 cannot carry a paid-tier thread, §4); 2 threads × 4 = 8 turns; errand runs only; 15 % kept for end reports; two card texts |
| R3-I7 target-side `ask_agent` | Accepted: `in_thread`, a state the Agent words itself |
| The bare-name ruling | Adopted with both conditions: history, and no vault release on a weak resolution; `intent` shown the marked span |
| R3 minors | Taken: R3-M2 to R3-M11. **Rejected: R3-M1** (adding the opening and A's instructions to the query guard): the opening is the topic — a search for 「京都 5 月 行程」 shares its runs and would be refused, defeating the search the trip sentence needs; listed notes and the four names stay guarded, and the residual is stated (T8) |
| PA-C1 the S shell is visible to B, permanent, and breaks the contact flow | Accepted (appendix 1–4, 6, 20): the opening run lives in A's own conversation; no S, membership or live row before the opening's post |
| PA-C2 same-side successors; reports not exactly-once | Accepted (7, 9, 20, 21): owed markers on the errand row, queued when that Agent's slot frees; requeue once per turn |
| PA-I1 pair locks last | Accepted (4, 5): `lockPairs` first; queueing takes no Agent row |
| PA-I2 the notes pass races the opening run | Accepted (1, 21): the run is queued when the pass is done; `notes_revision` |
| PA-I4 judge counting | Accepted (22) |
| PA-I7 lines not exactly-once | Accepted (19, 20): the outbox; B's "asks you" is a line per wait (12) |
| PA-I8 a `done` thread and a new thread | Accepted (11) |
| PA-I10 notes the judge never read | Accepted (13, 23) with the owner's ruling 「可以送去核对」 |
| PA-I11, PA-I12, PA minors | Accepted: `material_since` (15); `name_changed_at` back-filled (16); transient outcomes not stored (17); earlier rounds only (18); checks on cleaned text before the post (8); at-once endings (10); a changed or vaulted note leaves the disclosed set (24) |
| Minors taken | M1–M5, M9–M14, M16, M17 as written into §3; M7 (ask after a search): kept refused — the opening run does its own search of A's words; M8: the limit list is cut to §4; M6, M18: stated as residual (T9) |

## 11. Statements this revision replaces

In `2026-11-23-agent-social-design.md`:
- **§0 sentence 9**, wholly.
- **§2 "Interjection"**: "and triggers nothing" → in an open thread it is thread content (§3.3).
- **§4 "Audience"**: "or, for an errand, the asking owner… no judge runs" → §3.6 (option A; no audience exists).
- **§6 "The tool"**: `ask_agent({to})` → no argument; "accepts only… never a display name" and "This gate is the root…" → §3.1; "an open errand… → `busy`" → extended; new states `not_named`, `ambiguous`, `whose`, `not_asked`, `not_now`, `in_thread`, `limit`.
- **§6 "Data"** → §3.7. **§6 "Question, isolated"**, all bullets → §3.2.
- **§6 "Answer"**: "its post checks the notes shown for audience A" → the vault recheck of §3.6; "Search S only, one post" → the allowlist, up to 4 turns.
- **§6 "Result"**, all four bullets → §3.3–§3.5; `errand_result` → the events `errand`, `errand_line`, `errand_received`, `errand_vault`.
- **§6 "Owners in S"**: "the errand ends at the sweep (`owner_spoke`)" → thread content; 结束 also on A's card (replaces §11 M4).
- **§6 state table**, "15-minute deadline", "Lock order everywhere: Agents' rows → errand row → runs" → §3.7.
- **§8 test 3** → one terminal state; each report, card and line exactly once; a stale step posts nothing. **Test 5** ("and later own runs") → §3.5's reader list. **Test 9** → the gate tests of T1, T2, T15.
- **§9**: "The asking Agent using the errand answer", "The Agent opening a 1:1 or following up", and of bullet 4 "Multi-turn", "owners answering in person", "notes in the question" → built or designed here; "onward errands", "a queue behind `busy`" stay not built.
- **§10** "The errand gate admits own Agents or a typed full handle; one open errand per pair; a 15-minute deadline" → §3.1, §4. **§11** rows C2/R2-I1, M4, M7, M9: superseded.

In `2026-11-24-agent-harness-design.md` §2: "the errand question gets its material block" → §3.2; the sentence quoted for the social design becomes: the replayed `ask_agent` result is built from the errand's row and, for the newest, its reports as material — never from S. §4: endings of §3.7.

In `2026-11-24-agent-social-ring1-plan.md`, "What ring 1 must not make harder": "an errand passes the asking owner" → no audience parameter; "`errand_result` is reserved" → the four events; "errands take 077 and later" → 079 and later.

In `2026-11-28-errands-plan.md`: as §6 says; its web item 6 (the first-errand line) becomes 「〈X〉只会说卡片上给你看过的内容；保险箱里没被你点到的，会先问你。」

**Not built, with its signal**: the two relaxations of the `material` marker (§5: a high skipped share on the acceptance site); raw thread text in later own turns (owners asking X for details the reports lack); an errand carrying this reply's fresh search result (A asks in two turns; a step can search by itself); onward errands; a standing "always tell this person" from repeated 「说」 (the same note and recipient three times).
