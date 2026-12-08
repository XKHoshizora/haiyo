# Picture retry (重新生成 on a failed picture card)

Owner's decision, 2026-12-08: the failed card's own 「重新生成」 is used. Design written before the code; an independent reviewer reads the diff.

## Design (E)

1. **What a press is.** The Agent's owner asks for the same picture again: a NEW reply run answering the same owner message `T` (the
   message the failed reply drew for), queued like the owner's 重试 of a failed run — `lane own`, the owner as caller, the owner's
   message as its one call (`covers_seq = T`, `call_seqs = [T]`), `owner_retry` (never retried by the system on its own) — plus
   `redraw_seq = T`. It is a full reply: the Agent is called again with the conversation up to `T` and speaks again; its new picture
   (or its failure) arrives in a NEW message, as every reply's does. Nothing is changed in the old message and nothing is posted in
   anyone's name.
2. **The ledger.** `image_generations.n` (the attempt; the key is already `(agent, conversation, trigger_seq, n)`, held at `n = 1` by
   093's check) may be above 1 (migration 112). `recordFor` reads the latest attempt. A reply that may draw answers from that record as
   today, except a redraw run (`redraw_seq`): when the latest record is another run's and ended without a picture that may be tried
   again (`failed`, `unknown`, `void`, `discarded`), it reserves attempt `n + 1` — a reservation exactly as a first attempt's (pots
   check, site fuse, breaker, time), captured with its own reply's message. The earlier record is never touched.
3. **Who.** Only the Agent's owner: the tool draws only for a message the owner wrote, so the one who asked is the owner. The route is
   the owner's (404 for anyone else, as 重试); the page gives the card a button only for the owner (`onRetry`), never for others.
4. **When.** After a reply whose note is `not_made` or `unavailable` and that names `T` (`pictureFor`; a card stored before has no
   button), which is the latest attempt for `T` — no later reply for `T` shows a card (its picture or a failed card; one that drew nothing,
   points short or a description held back, leaves this card the one to press, on the page and at the route alike) — and whose latest
   record is not `refused`, `stored`, `captured` or open. Not after `refused`, `vault`, `no_points` (400). Never two
   attempts in flight: a queued or running reply of the Agent there refuses the press (409 `busy_run`), and the key refuses a second
   `n + 1`. No numeric cap: each press is one paid attempt; the owner's points bound it.
5. **Checks** (in `retryRun`'s order, same codes): the conversation's row and the Agent's, its standing with it (404 for an external
   Agent / `agent_deleted` / `agent_paused`), `busy_run`, the reply and its note (400 `invalid_request`), a later attempt or a record that
   may not be redrawn (409 `nothing_to_retry`), the model's route (409 `model_gone`), whether its reply could draw now — the port's
   reads for its offer and its drawing (409 `pictures_off`, `model_cannot_draw`, `pictures_unavailable`) — and the owner's own-lane
   rate (429). Admission of the run itself is the ordinary one (it runs as any reply: points, limits, model).
6. **Where a second charge or a free picture cannot arise.** A record is charged once, at capture, exactly what it reserved
   (`image_generations_charge`; the state leaves `stored` under its row lock). A new attempt is a new record with its own reservation
   and capture. A redraw never follows a stored or captured picture (route and tool both refuse). An attempt that stores nothing
   closes without charge. Two attempts cannot reserve the same `n`. The redraw run's model tokens are charged as any reply's.
7. **The page.** The reply carries `pictureFor: T` (every reader) when its run drew; the run carries `redraws: T` while it is a redraw.
   A press: the card goes to waiting at once (the component's retry, `start()`), the route is called; refused, the card fails again and
   the reason is said (the app's error texts). While the redraw runs the card waits (also after a reload: `redraws`); its bubble shows
   no box of its own. When the new reply lands, the new picture develops there (a loader of its own) or the new failed card shows; the
   old reply's card, no longer the latest attempt, becomes one quiet line: 「没画成，已重新画」 — never a second failed card.
8. **The Agent's sentence.** `IMAGE_NOT_MADE` says the fact: the owner can press 重新生成 on the card, or ask again.
