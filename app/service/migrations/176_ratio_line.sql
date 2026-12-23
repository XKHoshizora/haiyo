-- Up Migration
-- What a model counts for a text's weight, apart from what its vendor or a relay adds to every request (metering/tokens.ts
-- `learnRatio`): the running means, the spread and the joint spread of what replies were estimated at and what was reported for them.
-- A row that learned before this keeps its ratio, and is read by it until enough replies have been seen since.
alter table token_ratios
  add column line_samples int not null default 0 check (line_samples >= 0),
  add column est_mean double precision not null default 0,
  add column rep_mean double precision not null default 0,
  add column est_var double precision not null default 0,
  add column est_cov double precision not null default 0;

-- Down Migration
alter table token_ratios
  drop column line_samples,
  drop column est_mean,
  drop column rep_mean,
  drop column est_var,
  drop column est_cov;
