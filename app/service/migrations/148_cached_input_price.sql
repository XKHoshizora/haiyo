-- Up Migration
-- Input a vendor read from its prompt cache (REPLY.promptCache; README, Calling a model, Prompt caching) costs the site a fraction of
-- other input. A site model may have a price of its own for it (`SITE_MODELS` `cachedInputMicroPerToken`); absent, it costs what any
-- input costs, as before:
--  - `agent_runs.cached_input_micro_per_token`: that price as the run was admitted at it, written with the two others (migration 124);
--    null for a model without one, a provider's model and every run admitted before this migration (those settle as before).
--  - `usage_records.cache_read_tokens`, `cache_write_tokens`: what the upstream said the call read from a cache and wrote to one, parts of
--    `input_tokens`; null when it said nothing or the usage was estimated.
-- No existing row changes.
alter table agent_runs
  add column cached_input_micro_per_token bigint check (cached_input_micro_per_token is null or cached_input_micro_per_token >= 0);
alter table usage_records
  add column cache_read_tokens integer check (cache_read_tokens is null or cache_read_tokens >= 0),
  add column cache_write_tokens integer check (cache_write_tokens is null or cache_write_tokens >= 0);

-- Down Migration
-- The runs forget their price for cached input: one still running settles its cached input at the input price. The usage records forget
-- what was read from a cache and written to one; their charges stay as they were. No other row changes.
alter table usage_records drop column cache_write_tokens, drop column cache_read_tokens;
alter table agent_runs drop column cached_input_micro_per_token;
