# Locking what people write: measured

A spike; nothing ships. Scripts: `scripts/spikes/sealed/`. PostgreSQL 16.16, a shared and busy machine, synthetic zh/ja/en messages (mean 334 bytes). Times are ms, **quiet (10th of 100) / median**: compare across a row, not with a server.

**A**: the service seals (AES-256-GCM as `src/providers/crypto.ts`, a data key per conversation, wrapped by a master key outside the database). **A in place**: the same, the sealed text standing where the text stood, opened at the one door in `src/db.ts`. **B**: the database opens with a key lent to the session (pgcrypto).

## 1. What holds words

Places = where SQL reads the words inside an expression.

| Most important first | Places | Held by |
|---|---|---|
| `messages.body` (`whispers.body`: structure only): `text` | 64 in 33 files (about 40 fetch, 12 ask "empty?", 6 join) | trigram index |
| … `card`, `attachments`, `attachment`, `sentence`, `lines`, `toolCalls`, `webSources`, `pictureNote` | 25 | 2 indexes on file names; trigger on `card` |
| … `reasoning`, `queries`, `material` | 0 or removed whole: easy to forget | – |
| `message_cards.search_text` | 0 | trigram index |
| `agent_notes`, `owner_notes`, `agent_hearsay`, `agent_manners` `.text` | 0, 0, 0, 1 | length checks |
| `conversation_summaries.text`, `.items`; `lesson_digests.text` | 0, 2, 2 | length checks |
| `agents.persona`, `intro`, `field`; `persona_proposals.*` | 1 (`persona-aid.ts:312` compares) | – |
| `contact_remarks.remark`; `agent_appellations.appellation` | 7, 4: compared, searched for in messages | length checks |
| `errands.opening_text`; `errand_reports.text`; `errand_extensions.held_text`; `agent_timers.what`, `said`; `memory_changes.ops` | 1, 0, 8, 0, 7 ("null?" or structure) | length, null checks |
| `agent_runs.timed`; `agent_looks.description`; `agent_reports.note`, `look_reports.note`; `external_*` texts; `image_generations.subject` | 19 (ids only), 0, 12, 1, 1 | length checks |
| `attachments.name`, `preview`, `made`; `conversations.title`; `mail_outbox.*`; the file store | 4, 2, 0 | – |

**Stays plain:** ids, sequence, times, sender, kind, counts, the body's structural keys (SQL filters by them); handles and display names (public, searched); sign-in e-mail. So who talks with whom, when and how much stays visible. **Must also change:** `messages.client_fingerprint` is an unkeyed SHA-256 of the whole request (`send.ts:64-71`): whoever holds the table can confirm a guessed message. No table queues pushes. All places: `inventory.mjs --list`.

## 2. The two ways

| 100,000 rows | plain | A | A in place | B, raw AES | B, PGP |
|---|---|---|---|---|---|
| table + trigram index, MB | 43.5 + 164 | 45.8 + 0 | 64.9 + 0 | 45.5 + 0 | 49.5 + 0 |
| page of 50 | 2.3 / 11 | 3.0 / 9.0 | 4.9 / 10.1 | 2.5 / 8.9 | 2.6 / 8.8 |
| Agent's context, 200 | 6.2 / 13.1 | 9.0 / 17.6 | 19.4 / 32.4 | 6.7 / 13.6 | 11 / 17.9 |
| 30 conversations, last line | 1.9 / 8.0 | 2.5 / 8.7 | 3.1 / 10.5 | 2.2 / 9.0 | 2.6 / 9.4 |
| one message in (disk wait left out) | 1.4 / 4.5 | 1.4 / 4.2 | 1.4 / 4.3 | 1.6 / 5.6 | 1.4 / 3.9 |
| **1,000,000 rows:** page; context | 3.2 / 13.4; 9.4 / 26.5 | 4.0 / 15.6; 10.9 / 29.1 | not run | 2.4 / 7.6; 8.3 / 22.9 | not run |
| code (upper bound) | – | 273 statements, 92 files | 100 writes in 48 files, the door, ~10 comparisons | as in place, plus functions and views | same |

At a million rows the trigram index was left out for want of disk (164 MB per 100,000).

**Where B is weaker, tried (`exposed.mjs`):** whoever owns the database replaced the opening function and got key and words from the service's next read; the plan of the lending statement shows the key (so `auto_explain` would); a sort of opened words spilled 19 MB of them to disk; raw AES opened a changed byte without complaint. Hidden: `pg_stat_activity` when the key is a parameter, other sessions' settings. Not tried: `log_statement` (by its settings the server would log the key), `pg_stat_statements`, crash dumps. An index over opened words stores them plain, so B does not save search either.

**A in place** left 9 of 14 query shapes of the service working untouched; cutting, searching and comparing (5) must move. Its price: the door opens any sealed text it meets, so it must refuse a parameter that carries one it did not just make, or a thief with write access could have it opened in a display name.

## 3. Search (newest 51 hits; median ms)

| Messages of the person | Today | Service opens rows, newest first | B opens in the database | Blind index, one key |
|---|---|---|---|---|
| 1,000 | 4–122 | 50–139 | 23–52 | 2–33 |
| 20,000: common word; worst | 18; 64 | **71; 2,116** | 316; 477 | 70; 70 |
| 200,000: common word; worst | 12; 53 | **70; 13,761** | 890; 1,086 | 36; 50 |

Today's limit is 3 s: opening every row reaches it at some 30,000–40,000 messages here, half of it on the service's only thread. A blind index is 162 MB (today's: 317) and costs 1.2 ms a message, but misses parts of words and most single characters. With one key, counting alone put 81% of the 100 commonest pieces within three ranks of their true place (synthetic text on both sides, which is kind to the attacker). A key per conversation gives 20% at 250 messages, but takes 540 MB, and for 400 conversations Postgres did not use it (13 s).

## 4. Keys

- **Where:** a service variable of its own beside `PROVIDER_KEY_SECRET`, never on the Postgres service. This shuts out the database console, a dump, a backup, the disk. It does **not** shut out whoever holds the Railway account, who can read the service's variables or open a shell in it (from memory, not checked). A key service elsewhere adds a record and an off switch, not a wall.
- **Changing it:** 100,000 data keys rewrapped in 12 s, no message touched.
- **Losing it** loses every text for good. Keep it in two places away from the backups; a backup is useless without the master key of its day.
- **Deleting an account** destroys the person's keys and those of chats only they were in. Older backups still hold the wrapped keys, so the erasure list (`erase.ts:662-705`) stays; destruction is final once the old master key is gone too.

## 5. Files

One wrapper round `createBlobStore` (64 KiB pieces, a tag each): +0.02% size; a range stays one request; 409 of 409 reads right; a changed byte is refused. 100 MB costs 0.92 s of processor instead of 0.38 in, 1.33 instead of 0.52 out; the wait for the disk hid any other difference. The reader process gets bytes on stdin and does not change; there are no direct bucket links to break; previews are table columns.

## 6. Moving over

A release that reads both forms and writes sealed; then batches; then the rewrite. 100,000 messages took 19–24 s while another connection read and wrote; its page took 5.6–10 ms (5.5–7.2 alone). **`vacuum full` is not enough:** it carried over 30,000 of 100,000 plain rows in one run and all 20,000 in another, without an error, because a transaction was open in another database of the server. Copying the live rows into a new table carried none. Backups and WAL from before hold plain words until destroyed. Acceptance: convert, copy, drop the old backups.

## Recommendation

**A, in place**, a data key per conversation and one per person for the rest; search by opening rows newest first off the main thread, stopping at 3 s and saying how far back it looked; no blind index until somebody needs it. **Weakest point:** the master key sits on the same Railway account, so "nobody can open it by looking" holds for the database, backups and disks, not for whoever runs the servers. The privacy notice must say so.
