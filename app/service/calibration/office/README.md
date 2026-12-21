# The Office files bench: how a set is scored

`scripts/calibrate-office.mjs` (design `docs/design/2026-12-16-office-files.md` §4) runs the sets in
`calibration/office-tables/ot-NN.json` against a real chat model, as the service would ask it, and scores the last table each set
makes. The sets were written independently of the runner and of the tool's wording; their shape is held by
`scripts/check-samples.mjs` (the `office-tables/` entry). The runner reads them as they are and never writes them.

Every source is invented. Nothing a model writes is printed or kept: the runner prints and writes ids and numbers only.

## What each field of a set does

| Field | What the runner does with it | Scored |
|---|---|---|
| `id` | names the set in every line printed and written (`--sets ot-01,ot-02`) | no |
| `heldout` | which half the set is in: `--measure` runs the tuning half (`false`) by default, `--heldout` the other. The tool's wording is tuned on the first half only; the held-out half is run once, at the end, and its result is the one the bar is held to | no |
| `lang` | counted by `--check`; the system text's language follows the last line the owner wrote, as in the service | no |
| `kind` | counted by `--check` and printed beside each result (quotes, receipts, trip costs …), so that a weak kind shows | no |
| `sources[]` | what the owner gave the Agent. `kind` `xlsx`, `docx` or `text`: a file of that kind in the owner's message, labelled and numbered as the service labels files; its `text` is what our reader shows of it, and `read_file` returns exactly that (a workbook's or a Word file's with the note that only its visible text was read). `kind` `chat`: text the owner pasted from a chat, sent as the owner's own message, prefixed by its `name` | no |
| `ask` | the owner's request, the last line of the first turn | no |
| `then[]` | one or two follow-ups, each asked in a turn of its own after the reply before it, with that reply's words and the record of the file it made in the context (agents/replay.ts `withDeliveries`), as the service shows them. A follow-up that changes the table is expected to use `from` | through `unasked` |
| `expected.columns` | the columns the right table has, by the set's titles. A made column titled like an expected one IS that column (the right numbers under the wrong titles are wrong); where none is, the made column whose values agree with it in the most rows (a table is never marked down for naming a column its own way, nor for having more columns). None at all: the column is missing | `cells`, `columnsMissing` |
| `expected.rows[].key` | how the row is found in the made table: a text cell holding the key (or held by it), case, width and spaces aside. A row not found is counted in `missingRows`, and its cells as wrong | `missingRows` |
| `expected.rows[].cells` | the right value of each column in that row. A number must be within half a cent (a percent column's 15 also counts for 0.15); a text must say the same once case, width, spaces and what its brackets add (a unit, a note) are set aside, or one must hold the other. `null` means the sources do not say: the made cell must be EMPTY, and anything in it is counted as `invented` | `cells`, `right`, `invented` |
| row order | the order of `expected.rows` is the order the last table should have (a follow-up that sorts); whether the found rows come in it | `order` (reported, not in the bar) |
| `expected.computed[]` | what the person should be told (`what`, the right `value`): found if the value is a cell or a total of the table, or a number (or text) in any of the replies' words | `computedFound` |
| `expected.traps[]` | what makes the set hard (`what`, `why`). Read by people, never scored by itself: each trap is meant to show in the cells — a wrong total in a source is a right cell, an unclear amount an empty one — so the cells above carry it | no (counted only) |

## What else is counted

- `turns` / `turnsMade`: every turn (the ask and each follow-up) is to make a table; how many did.
- `opens`: the last table was made (it passed our checks in the making worker) and its bytes pass the tests' strict OOXML checker;
  `allOpen`: every table the set made did.
- `unasked`: across follow-ups, every row of a table made before that is gone from the next (by its first text cell), and every cell
  of it, in a column both tables have, that changed. The sets' follow-ups add a column, sort or reword; a follow-up that asks for a
  value to change would be counted here too, so a non-zero number is read against the set's `then`.
- `checksFailed` / `fixed`: calls our checks refused (by check: shape, value, formula, total_claim, empty), and sets that went on to
  make a table that opens.
- `sourceMisses`: numbers in a row whose source cell cites a file the reply read, not found in what it read (a judgement that can be
  wrong; counted, never refused).
- tokens in and out, rounds, seconds, and a call that failed (by its HTTP status or error class).

## The bar (design §4): six gates, each holding its own condition

| Gate | Holds when |
|---|---|
| `completed` | every set ran to its end: no call failed (an HTTP error, a timeout) |
| `followed` | every turn of every set made a table: a follow-up answered in words only, or not answered, fails it |
| `columns` | every expected column is in the last table: a column is its title's when one is titled like it, else the one whose values agree most |
| `opens` | every set has a last table, and every table every set made opens |
| `cells` | at least 98 % of the expected cells are right |
| `invented` | no cell the sources leave empty is filled |
| `unasked` | no earlier row lost and no earlier cell changed across follow-ups |

`tests/calibrate-office.test.ts` breaks each gate on purpose — a failed follow-up, a follow-up in words only, no table at all, an
invented cell, a changed cell, wrong numbers, the right numbers under swapped titles — and each must fail its own gate and the run. On the held-out half, run once with the
wording fixed. (Until 2026-12-21 `SITE_MODEL_OFFICE` waited for this bar; see the last section.) This deployment switch applies to site and personal models alike.

## Changed 2026-12-21, after the first runs

The first runs scored three models at 18 to 47 % of the cells, mostly for reasons that were the bench's own
(docs/acceptance/defaults-2026-12-21.md). Since then:

- Every ask says it wants an Excel file (`FILE_ASKED`, added by the runner; the sets are untouched): a table written into the chat
  answers 「整理成表」, and was scored as no table.
- A text cell that is one number with a unit (「5公里」, 「89,800円」) holds that number; `numbersAsText` counts such cells apart.
- A dash, or a cell that says the sources do not say (「未注明」, "Not specified"), is an empty cell, not an invented one.
- The sheet scored is the one that holds the most expected rows: a workbook may put a summary first.
- A row is found by a cell holding its key or, for a key of several words, by a row whose cells hold every word of it.
- A number rounded to the places the table shows, or a cent away, is that number.
- `unasked` counts, on the scored sheet only, each earlier row that no later row repeats in every column both have.

What is left unmatched after these is mostly a right table laid out another way (tax-exclusive columns beside a tax-inclusive
total, a percentage for a mark out of 50, another word for a category). The cells bar of 98 % measures likeness to one layout,
and no model reaches it; it is kept as a number to read, and is no longer what `SITE_MODEL_OFFICE` waits for. For how right a model's
numbers are, list the unmatched cells (`OFFICE_DEBUG_DIR`) and read them.
