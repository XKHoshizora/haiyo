# An errand to a person (替主人去问一位真人好友) — design, 2026-12-04

Owner's decision (2026-12-04, after a tester's report: 「帮我问问小周这周末要不要一起旅行」 answered "which Agent?"): the Agent
**messages the friend directly**. This page fixes the rules; it goes to an independent attack before any code.

Names: A the owner, X A's Agent, P the person asked (A's friend). No Y, no B.

## What exists and is reused
- Errands (托办) X → Y: the ask tool's resolver, the opening card A sees in full with 10 s to withdraw / send now, the privacy checks on
  what leaves (vault notes, `reveals`), the thread with a far fuse (72 h, turns), routing ("is it settled?"), X's report to A, A's points.
- A person chatting with someone else's Agent (social contact rows, `agent-contacts.ts`): a conversation of P with X that A watches as
  observer and may write in; P reads everything in it.
- Friends, blocks and bars (`friends.ts`, `blocks.ts`, `reach.ts`).

## Rules
1. **Who can be asked.** Only A's current friends (a person; neither side blocks the other). The relation that matters is A–P's
   friendship — NOT whether P ever added X. A name that is not a friend's: X tells A it can only contact A's friends.
2. **No request step.** X's first message to P opens (or reuses) the P–X conversation at once; P gets it like any new message. Reason:
   a friend's assistant speaks for the friend; an approval step would park the errand on a person who may not look for hours
   (owner's rule: no flow waits on someone).
3. **Always disclosed.** The conversation and every message of X's there carry X's name, the Agent mark and 「小林的 Agent」; the first
   message of an errand is headed by a system line 「{X} 替 {A} 来问你一件事」. It cannot be switched off. (Shipped precedent: Google's
   "Call for Me" opens by saying it is an AI calling on the named customer's behalf, not disableable — read from a secondary report only.)
4. **A sees and controls.** Before sending: the same opening card, full text, withdraw / send now. After: A is in the conversation as
   today (observer mark), may write; A's 结束 ends it.
5. **What X may say.** Exactly the errand rules: the opening and every later message of X's pass the same privacy checks (vault notes
   never; a note is used only if listed for this errand; `reveals`). P is a person outside A's notes: nothing of P's side is read.
6. **P answers when P likes.** P's reply (any time within 72 h) wakes X once: X either answers P's follow-up question within the
   instruction, or — the routing judgement says it is settled, or P asked something only A can answer — reports to A in A's own chat
   and tells P it has passed it on. No turn caps as a rule; the existing far fuse and A's daily points are the bound.
7. **Who pays.** All of X's messages in this errand are A's own spending (not "others' use of my Agent").
8. **P's side.** P can mute or block X like any contact (WeChat's convention: nothing else follows from it). Blocked or barred → nothing
   is sent; X tells A it could not reach P (no reason given). P is never charged.
9. **After it ends.** The conversation stays in both lists, read-only for the errand. If P writes to X later with no errand open, that is
   an ordinary visitor message: A's existing setting 「谁可以加我的 Agent」 decides (allowed → X answers as a visitor's chat; needs
   approval → P sees the usual request). The errand itself never grants P lasting use of X.
10. **One at a time per pair.** One open errand X→P; a second ask while one is open extends it (as with Y).
11. **Not in this step.** Groups ("ask everyone in the group"), strangers, P being asked by several Agents at once, files.

## Abuse and privacy
- Only friends can be reached, P can block, every message names A: harassment is bounded by what a friend could do by hand.
- Per-day sending bound: the existing errand day numbers (20 to one owner a day, 50 in all) apply with P in the owner's place.
- Push to P: 「你有新消息」 as for any message (no content).

## Build outline (after the attack)
resolver: a friend read from the words (the interim `person` outcome becomes `started`); errands rows with a person target
(`target_id` null, `target_person_id`); opening posted by X in the P–X conversation (created with the disclosure line, contact row
kind `errand`); P's message → one X run (lane own, A pays) with the step's checks; routing + report as today; cards for A; P's view;
sweep (fuse). Flag `errands.toPerson`, on for acceptance.

---

## Revision 2 (2026-12-04, after the attack `errand-to-person-attack-codex.md`: 9 BLOCK, REVISE) — binding where it differs from the above

The attack's simpler design is adopted: **one replyable, expiring QUESTION CARD in the P–X conversation.** What the owner chose is unchanged
(X messages the friend directly, disclosed, A sees everything, nobody waits).

R2-1 **P's two actions are explicit (attack 1).** X's opening is a card message. While a card is open, P's composer in that conversation
carries a chip 「回复 {A} 的问题」 (on by default; P can remove it). A message sent WITH the chip is stored with the errand's id
(`messages.errand_reply_of`), goes only to that errand, and any X run it causes is A's own lane. A message WITHOUT the chip is ordinary
chat with X: the existing visitor policy and A's others-budget, exactly as today (not allowed → the usual "needs approval" path). A reply
carrying a closed/expired card's id is refused with 「这个问题已经结束」 — no run, no forward, no contact request.
R2-2 **No contact row (attack 2).** The card itself is P's permission to reply to that one question. `agent_contacts` is never written by
an errand; P's existing approval / pending request / cooldown with X are untouched. A's writes in P–X go by A's observer right as today.
R2-3 **Data shape (attack 3).** `errands.target_id = P` (a principal; the FK allows it), `target_kind = 'person'`, `target_owner_id = P`;
the conversation is `ensureSocial(P, X)`; ONLY X ever runs; A's cards, notes pass and report live in A–X as today; no receipt/card for a
"B", no Y final. Works when P owns no Agent.
R2-4 **Resolver (attack 4).** The ask tool's description and prompt say "another Agent or one of your owner's friends". Outcomes:
exactly one friend read from A's words and no Agent → person; a friend AND an Agent by the same name, or two friends → `ambiguous` with
choices (name, @handle, type) back to A before anything is created; several people ("小周和小李"), a group, or files → told what is
supported (one person, text), nothing sent. A's preview card shows the recipient's name, @handle and 「好友」.
R2-5 **What X reads and says (attack 5).** For a person errand X's input is ONLY: the outward instruction(s), the notes listed for this
errand, the card's opening and the messages tagged with this errand's id (P's replies, X's own, A's public words there). Not the rest of
the P–X history, not other notes. Every text X writes to P passes BOTH checks (verbatim guard and `reveals`); a failed check stops
outward delivery and the errand ends `private`. Ruling (keeps the owner's 2026-11-29 rule for Agents): a vault note the owner NAMED in
his own words still goes, as with an Agent, and the preview shows the full text — cost if wrong: a named private fact reaches a friend
the owner chose to tell.
R2-6 **Nobody parks (attack 6).** The opening is marked sent at once; no run waits for P. No reply by 72 h from the posted opening → one
line to A only (「{P} 还没回复」), nothing more to P, card closed (checked at send time too, not only by the sweep). P's reply that only A
can decide, or an inconclusive one → straight to A (X's report in A–X), X tells P 「我转告 {A} 了」 only after that report is durably
recorded, automation for that card stops (A may answer P himself in P–X, or tell X what to say = a supplement). A's further ask to the
same P while a card is open = a SUPPLEMENT: its own preview (withdraw / send now), posted on the same card's thread.
R2-7 **Order and staleness (attack 7).** Each reply of P's is kept (dedupe by message id only). X's answer or report is written against
the LAST accepted reply: one that arrived while X was writing discards that draft (regenerated once, as a step's moved basis). A's own
message in P–X appears as A, cancels a queued/running X answer for the card (as an observer's interjection does today) and is not
answered by X. A's 结束 cancels queued posts and stops late listening for the card.
R2-8 **Reach re-checked (attack 8).** A–P friendship, blocks both ways, P–X block and bars are read under the errand's locks at the
opening's post, at each tagged reply's admission and at each outward post. Lost → the card closes, pending delivery cancelled, A reads
the neutral 「联系不上 {P}」.
R2-9 **Bounds (attack 9; owner's rule: no turn counts as rules).** The existing far fuse (72 h; turns per side) bounds the automated
replies of one card for every model, provider keys included; A's daily points bound the rest. One open card per A's Agents × P (a second
Agent of A's asking the same P joins the queue as a supplement request to A, not a second card). P's side: one push for an opening
(none for disclosure lines, retries or supplements within 10 minutes — the existing request-push quiet window), mute/block honoured at
push time, and a one-tap 「不回答」 on the card (closes it; A reads 「{P} 没有回答」).
R2-10 **Disclosure (harden, adopted).** The card's header: 「{X} 替 {A} 来问 · {A} 看得到这里的对话」; A's card in A–X links to the P–X
conversation. The 10 s is called a preview window.

## Base and order
Built on milestone 2 (lane errm2-i after I3's flip): X's step run, routing, consult-owner, reports and the fuse are M2's; the person
thread is an M2 thread whose other side is a human (P's tagged reply stands where Y's answer run stood; no Y runs, no B lines, one final).
Tasks: P1 resolver + tool wording (independent of I3; extends lane fix-askperson) · P2 schema + opening to P–X + reach checks ·
P3 tagged replies (message column, send route, refusals) · P4 X's step on a person thread, routing, report, staleness · P5 sweep
(72 h, no-reply line) · P6 web: P's card, chip, 不回答; A's card · P7 e2e + live check on acceptance. P1 now; P2–P6 start when I3's
steps 5–7 are committed (same files).
