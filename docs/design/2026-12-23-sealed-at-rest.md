# What people write is locked where it lies

Design, 2026-12-23. The owner: people will not accept that we can read their messages by looking. Done before strangers are let in.
Measured first: `2026-12-23-sealed-measured.md` (numbers below are from there).

## What it gives, in one sentence

Nobody who opens our database, a backup, a disk, a log or the back office can read a message, a note or a file. The running service opens
them for the person they belong to, for the Agent that answers, and for a search. Whoever runs the servers and is ready to write a program
for it still could: that is said in the privacy notice, not hidden. (Chats that even the program cannot open are a later question, for chats
between people only; nothing here is in their way.)

## How

**One key.** `TEXT_KEYS`, a service variable of its own: `1:<32 random bytes>`; the last one listed locks, all listed open. It never stands on
the database's service, and a service without it does not start. No key per chat and no table of keys: a key kept beside what it locks, or
derived from the same master, opens for the same people. What that would add — destroying one chat's key — is worth something only once
the master lives elsewhere, and then a new key number is how we get there.

**One form.** `seal(text)` gives a token: a mark that no keyboard types (U+E000), the key's number, nonce, tag and ciphertext (AES-256-GCM, as
`providers/crypto.ts`), an end mark. `sealJson(value)` does the same for a whole object. An empty text stays empty and null stays null, so
"is there any?" still works in SQL. A token stands exactly where the words stood: same table, same column, same key of the JSON.

**One door out.** In `db.ts`, the pool's type parsers for `text`, `varchar`, `text[]`, `json` and `jsonb` open every token they meet, once,
never what comes out of one. So the 273 statements that read words do not change, and one release reads old rows and new ones alike. A token
that does not open (another key, damage) is an error of that row with an event in the log, never shown as it is.

**One guard in.** The door opens any token it meets. So somebody with a stolen backup and an ordinary account could paste a token into their own
display name and have us open it. Hence: what `seal` has just made carries a proof under a key made at each start; the pool takes the proof
off, and refuses a parameter with a token that has none. Every pool of the service is made by the one function that has the door and the
guard, the sign-in library's too.

**Locked unless listed.** `sealBody(body)` knows the keys of a message's body that stay readable — ids, kinds, flags, sequence numbers, sizes:
what SQL filters by — and locks everything else, whole. A key somebody adds next year is locked without their thinking of it; if SQL needs it,
a test fails and they decide. The same for the columns below.

| Locked | Stays readable |
|---|---|
| messages and whispers: text, cards and their search text, file names, reasoning, queries, tool calls, material | who, where, when, kind, how many; so who talks with whom, and when |
| notes, summaries, digests, hearsay, manners, what may be told to whom | the ids of the messages they came from |
| persona and its proposals; remarks, appellations; group names | display names, handles, an Agent's public introduction and field |
| errands, reports, timers' words, held texts, external Agents' texts, a report's note | their state and times |
| `mail_outbox` bodies | the address (it is how one signs in) |
| files, previews, their names | size and type |

`messages.client_fingerprint` becomes an HMAC under a key derived from `TEXT_KEYS`: today a guess at a message can be checked against it.

**What moves out of SQL.** About 20 statements compare, cut or search words inside a query: cutting moves to the caller; the 11 that look up a
remark or an appellation read that person's few rows and compare here. Length checks on locked columns go: the schemas already hold them.

**Search.** No index over words: one beside locked text gives the words away (81% of its commonest pieces placed by counting alone).
The service opens the person's messages newest first, 500 rows at a time, until 51 hits or 2 seconds. A common word is found in 0.07 s; a rare
one looks through some 20,000 messages in that time. If it stopped by time, the page says how far back it has looked and goes on by itself while
the person stays on it, each request from where the last one ended. Nobody is told of a limit, because there is none.

**Files.** A wrapper round `createBlobStore`: pieces of 64 KiB, each with its own tag and its place in the file, so a range is still one request
and a piece cannot be moved. +0.02% size.

**Nothing stays open by mistake.** A small job looks for readable words in the listed columns and locks them, a batch at a time. It is what converts
an old site (100,000 messages in about 20 s, while it runs), and it never retires: later it finds nothing, and if it finds something a writer was
forgotten — the job locks it, and the operators' page says which column. The browser tests end with the same look over everything they wrote.

## Moving over

1. A release with the door, its key set, and `TEXT_SEAL=read`: it opens tokens and writes none (the instance it replaces could not read them).
2. The setting is removed: everything new is locked and the job converts the rest.
3. The tables are copied into new ones, not vacuumed: `vacuum full` silently kept thousands of plain rows when any transaction was open anywhere on
   the server. The word indexes are dropped. Backups from before are deleted.

A new site starts at 2, with nothing to convert.

## What the owner must do once

Keep the key outside Railway, in the password manager. Without it every message is lost for good, and a backup is worthless without it.

## Not done, on purpose

No key service elsewhere, no key per chat, no index, no locking of who-talks-with-whom, no second reading thread. Each can be added without
changing what is stored.

## Done when

- a dump of the acceptance database, its files and a day of its logs hold none of the test accounts' words, looked for by a script that knows them;
- a token pasted as a message, a name, a remark, a group name and an Agent's introduction is never opened;
- the whole service, web and browser suites pass, and a page of 50 and a reply's context cost no more than 15 ms above today;
- the notice in three languages says what is locked, who could still open it, and that an Agent's model provider reads what the Agent reads.
