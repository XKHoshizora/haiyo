# What a reply was shown — a content-free record per model call

2026-12-13. First of the harness improvements the owner agreed to (order: this record → keep the last two exchanges and tell
the model about its room → every forced final and dropped tool has a reason → "automatic or the owner's choice" for a model's
facts → size the thinking reserve after measuring).

## Why

On 2026-12-13 an Agent answered "I cannot see the earlier conversation" in a conversation of twelve messages, and did not draw a
picture it was asked for. The cause (a model saved with a 16,000 window at the highest thinking level) took hours to find,
because nothing recorded what the model had been shown: `agent_runs.input_estimate` is null whenever tools are offered, the
worker logs one boolean for "final", and the plan's own account (`BuiltContext.stamps`, `shownFrom`) is thrown away.

Every later improvement in the list changes how room is divided. Without this record none of them can be checked on the
acceptance site.

## The rule that binds it

Message text, names, personas, notes, tool inputs and outputs, model answers and provider bodies are never stored or logged
(standing rule). This record holds numbers, sequence numbers, booleans and identifiers from fixed lists — nothing a person
wrote and nothing a model wrote.

## What is recorded (rewritten smaller after the design review, 2026-12-13-run-diagnostics.review.md)

The review's point: the worker does not observe every wire request (the gateway retries inside one call), the plan's stamps
carry text, and seq ranges and tool names can identify what was said. So: ONE summary per run, of scalars the code already
holds, each named after where it comes from.

A nullable `agent_runs.diagnostics` jsonb (with a version number). Collected in memory during the run; written once, after
settlement has committed and the reply's notifications are out, by one best-effort update that nothing awaits. A crash or a
failed write leaves it null ("unknown"); nothing is ever replayed to fill it. Cleared after 30 days by the existing sweep and
whenever its conversation or account is erased; gone with its run.

| Field | What it is, and where it is read |
|---|---|
| `window_tokens`, `window_basis` | the window the run was planned in and why: `site`, `saved`, `catalogue`, `default` (models/resolve.ts, at the branch that decides) |
| `output_cap`, `thinking_allowance` | the output limit admitted and the part of it added for the thinking level (resolve.ts `outputLimit`) |
| `reasoning_asked`, `reasoning_sent` | the Agent's level and the level the call ran at |
| `system_tokens`, `history_budget`, `tool_reservation` | the plan's estimates: system text, what was left for the conversation, what was held back for tool definitions and results |
| `shown_entries`, `summary_backlog`, `summary_carried` | entries of the conversation the first call showed; messages already left to the rolling summary; whether a summary stood in |
| `tools_offered`, `tools_removed_for_room` | how many tools the first call offered; whether all were removed because the newest message would not fit otherwise |
| `drawing` | one of `unavailable`, `removed_for_room`, `offered`, `omitted_by_gateway`, `invoked` |
| `tool_rounds`, `forced_final` | rounds made; why a final was forced: `spend`, `rounds`, `repeat`, `malformed`, `room`, or null — the first that matched, in the order the code tests them today |
| `plain_fallback` | whether a later round was refused and the reply was asked again without tools |
| `cache_read_tokens`, `cache_write_tokens` (version 9, written only while `REPLY.promptCache` is on; off, the record is version 8) | the vendor's own count of the input all the reply's calls read from a prompt cache and wrote to one: a part of the input charged, never added to it; null when no call reported one |

No seq numbers, no tool names, no model names, no counts of notes, no provider strings. The forced-final reason is OBSERVED:
the order of the tests, the single `extend`, the prompts and the metering do not change.

## Who reads it

A back-office read by run id for operators (the existing permission that lets an operator see a person's usage), and the run's
line on the person's usage screen opens it as a small table. No daily counters, no owner-facing warning yet: the second item of
the list (keep the last two exchanges, tell the model about its room) brings the warning and reads this record.

## How it is checked

- The incident as a fixture: a provider model resolved at a 16,000 window at the highest level, a conversation whose message
  weights are fixed, a scripted tool round → `window_basis: default`, a small `history_budget`, `shown_entries` 1,
  `forced_final: room`. The same conversation at the catalogue's window → every entry shown, no forced final.
- A test that validates a written record against a closed schema: keys, types and enum values — so nothing a person or a
  model wrote can enter it by a later change (keys included).
- The write: after settlement; a failing write changes nothing for the reply; a run erased before a late write is not
  repopulated.
- On the acceptance site after deploy: a reply with tools, then read its record in the back office.
