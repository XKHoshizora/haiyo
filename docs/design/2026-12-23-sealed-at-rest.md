# What people write is locked where it lies

Design, 2026-12-23, after two reviews. The owner: people will not accept that we can read their messages by looking. Done before strangers
are let in. Measured first: `2026-12-23-sealed-measured.md`. Paths are under `app/service/src`.

## What it gives

Nobody who opens our database, a backup, a disk or a log can read a message, a note or a file. In the back office one sees only what somebody
reported, under the logged five-minute grant that exists. The running service opens words for the person they belong to, for the Agent that
answers, and for a search. Whoever runs the servers and writes a program for it still could, and so could somebody who can *write* to the
live database; the privacy notice says so. (Chats that even the program cannot open are a later question, for chats between people only;
nothing here is in their way.)

## How

**One key.** `TEXT_KEYS`, a service variable of its own, `1:<32 random bytes>`; the last listed locks, all listed open. Without it, or when a known
token kept in the database does not open with it, neither the service nor a command starts: a wrong key must not get as far as writing. (The token
is kept by the first start that locks, one instance at a time, not before: until then a mistyped key has done no harm.) No key per chat: kept
beside what it locks, or derived from the same master, it opens for the same people, and a backup holds it too. The price: a new key means
rewriting rows and files, a pass of its own, and what was erased stays openable in a backup until that backup expires, as today.

**One form.** `seal(text)` gives a token: a mark nobody types (U+FDD0, a noncharacter; not a private-use one, where old encodings have
characters of their own), the key's number, nonce, tag, ciphertext (AES-256-GCM as in
`providers/crypto.ts`), an end mark. Empty stays empty and null stays null. A token stands exactly where the words stood.

**Every string is locked unless its key is listed.** `sealBody(body)` walks a message's body and locks each string in it; shape, numbers, flags and
the strings under listed keys (ids, kinds, times: what SQL filters by) stay. So a card still has its options, a message its files, `ops` its list,
and the SQL that reads shape does not change. `toolCalls`, `queries` and `material`, which no SQL looks into, are locked as one piece. A key somebody adds next
year is locked without their thinking of it.

**One door.** One subclass of `pg.Client`, used by every pool of the service (`db.ts`, the sign-in library's, the back office's), so transactions have it too.
- *Out:* its type parsers for text, text arrays and JSON open every token they meet, also in the middle of a string, once, never what comes out of
  one. The 273 reading statements do not change; one release reads old rows and new ones alike; `note || $2` goes on working. A token that does not
  open becomes 「（这段内容打不开了）」 with a second mark behind it (U+FDD2; a one-piece token becomes absent) and an event in the log: a parser that throws
  would close the whole chat for one bad row. **A parameter with that sentence and its mark is refused**, so nothing ever saves the sentence over words that a
  restored key could still open: not the job, and no code that reads, changes and writes back.
- *In:* somebody with a stolen backup and an ordinary account could otherwise paste a token into their own name and have us open it. So `seal` writes
  a random word, made at each start, behind the mark; the client takes it off, and drops every other sign of the lock from a parameter, whole token or half.
  Nobody meets an error; the pasted thing stays the gibberish it is.

**What is locked is one list, and it exists.** `WORDS_PLAN` (`accounts/erase.ts:251`) already names every column with words, and its test fails on an
undecided one. Each entry gets "locked" or "stays, because …", and the tables it leaves out (erasure deletes them whole) come in.
- Stays readable: who, where, when, kind, how many; display names, handles, an Agent's public introduction and field; the sign-in address; file size
  and type; the erasures list (ids and hashes: it must be readable after a restore).
- `errand_marks.key` holds names and remarks in base64, inside a key searched by prefix. The names are looked for again in the owner's reply
  (`errands/resolve.ts:499`), so they cannot be hashed: what is remembered moves to an ordinary, locked column, and the key keeps ids alone
  (`forgetAsked`, `errands/askback.ts:186`, must still find an erased person's).
- Easy to miss, so named here:
  `agent_runs.errand_basis`, `memory_changes.ops`, `errand_extensions.held_*`, `agent_looks.description`, `image_generations.subject`,
  `attachments.name`, `preview`, `made`, `admin_operations.receipt`, the desk's commands, subject and both bodies of `mail_outbox`.
- A column that anything compares with a fixed word (an index, a check, a trigger, a `where`) holds the service's own codes and stays readable:
  `agent_runs.error` is one, and the only one that looked like words. `tests/words-list.test.ts` reads the schema for another. Words that share
  a column with codes would get a column of their own.
- `message_cards.search_text` is deleted: the card has the words.
- Plain hashes of words can be guessed at: the fingerprint (`messages/send.ts:64`), `external_desk_turns.hash` and `saidSha256` become HMAC(old hash). The old
  form is accepted too, or a message retried across the deploy would be refused.
- **Password-reset links** lie readable in `verification.identifier` (and in the mail): whoever reads the table can ask for one and walk into any
  account. The table keeps a hash; the three places that look one up hash first (`auth/auth.ts:678`, `accounts/accounts.ts:70`, `admin/routes.ts:282`).

**What moves out of SQL** (about 20 statements): cutting; looking up a remark or an appellation (that person's few rows are read and compared here, sorted
before they are limited); the persona comparison (`memory/persona-aid.ts:312`); the name an erasure replaces (`accounts/erase.ts:527`). Length checks on
locked columns go: the schemas hold them. Two tokens of one sentence are never equal, so whatever compares locked words, joins them to open ones or
sorts by them moves too. Found when part 1 was reviewed:
- `accounts/erase.ts:759` looks for a name in a receipt with `strpos`; `agents/look-moderation.ts:42` and `social/reports.ts:32-35` append open words
  to what may be a token;
- a timer's `what` is compared (`agents/timers/store.ts:136-138`, `218`) and is part of the unique index `agent_timers_one_per_ask`: two of one ask would
  both be let in. The index needs something equal for equal words, such as an HMAC of `what` in a column of its own;
- remarks: `principals/remarks.ts:39`, `62`, `74-79` (`position`, `char_length`, `group by`) and `149-150` (`is distinct from`);
- `agents/store.ts:541` (`appellation <> excluded.appellation`: only saves a write) and `demo.ts:235` (a chat found by its title).

And what reads words, lets a model rewrite them and saves the result (a memory's upkeep) must leave a row alone whose words did not open: the door
knows the sentence by the mark behind it, and a model's text no longer has the mark.

**Search.** No index over words: beside locked text it gives them away. The service reads the person's messages newest first, in batches, opens and looks,
for up to 2 seconds a request, a person's first for half a second. The page then says how far back it has looked and goes on by itself while the person stays on it; the next request
starts after the last row looked at, hit or not. A batch takes a connection and gives it back; batches of all searches take turns; nobody is told
"busy", and going on is not counted as a new search. An Agent's search that stopped says up to when it looked, as a fact in its result. Each chat is read by itself,
newest first, and the chats are merged, on an index on `(conversation_id, created_at)`; **measure first** a person with 1,000 messages in a site of a million, and one with 200,000 of them.

**Files.** A wrapper round `createBlobStore`: a header with version and nonce, pieces of 64 KiB, each with its own tag and its number, so a range is still
one exact range and a piece cannot be moved. Old files are read as they are and rewritten by the job. A range is read of the very file whose
header was read (the store's own name for that version), or begins again. While the job writes a file it holds the row lock of the file's record
(`pending_blobs`), which every deletion takes first: a file deleted at that moment stays deleted, and a job cut off leaves the record for the sweep.

**A job that never retires.** For each locked column a partial index holds only the rows with words that are not locked. What that means is one immutable
SQL function (named with its schema, or a dump does not restore): any string, but under a listed key, that is not made of whole tokens. It looks
at the strings themselves, not at a sign that somebody locked them: a tap's body may hold nothing but its two numbers (`migrations/161:6`), and a later
`jsonb_set` or `note || …` would leave the sign standing over open words. The list of keys is written once and a test holds both sides to it. The index
is empty when all is well, so looking costs nothing at any size. The job locks what it finds, a batch at a time, under a row lock. That converts an
old site; later, a row there means a writer was forgotten: the job locks it and the operators' page names the column. The browser tests end by asking
that all these indexes are empty. (A new key is another pass, by the number in the token.) One copy of the service does it at a time. What cannot
be locked is passed over, counted and tried again, and nothing is called done while there is any. Files have no such index: after a whole
pass each one looks again at what was stored since an hour before the last, for the version before may have been put back for a while.

## Moving over

1. A release with the door, the key and `TEXT_SEAL=read`: opens tokens, writes none. Its migration drops the length checks and makes the indexes.
2. The setting goes: new words are locked, the job converts the rest, then the word indexes are dropped. From here the only step back is
   `TEXT_SEAL=read`; the release before 1 would show tokens as text.
3. A dump is restored into a new database and the old one is deleted with its backups. (`vacuum full` silently kept thousands of plain rows.)

A new site starts at 2, with nothing to convert.

## What the owner does once

Keeps the key in the password manager too. Without it every message is lost for good.

## Done when

- a script that knows the test accounts' words finds none in a dump of the acceptance database, its files, its mails and a day of its logs;
- a token pasted as a message, a name, a remark, a group's name, an Agent's introduction and a file's name is never opened;
- the service, web and browser suites pass; a page of 50 and a reply's context cost at most 15 ms more than today;
- the notice, in three languages, says what is locked, who could still open it, that a reported message is shown to the operators, how long backups
  live, and that an Agent's model provider reads what the Agent reads.
