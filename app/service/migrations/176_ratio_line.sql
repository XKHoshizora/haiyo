-- Up Migration
-- What a model counts for a text's weight, apart from what its vendor or a relay adds to every request (metering/tokens.ts
-- `learnRatio`): the running means, the spread and the joint spread of what replies were estimated at and what was reported for them.
alter table token_ratios
  add column line_samples int not null default 0 check (line_samples >= 0),
  add column est_mean double precision not null default 0,
  add column rep_mean double precision not null default 0,
  add column est_var double precision not null default 0,
  add column est_cov double precision not null default 0;

-- A row that learned before this starts from the last twenty replies it learned from, as far as their usage is kept (a count held to
-- what `learnRatio` holds it to); the ratio itself stays. With none kept it is read by its ratio until replies have been seen again.
update token_ratios t
   set line_samples = s.n, est_mean = s.est_mean, rep_mean = s.rep_mean, est_var = s.est_var, est_cov = s.est_cov
  from (select key, count(*)::int as n, avg(est) as est_mean, avg(rep) as rep_mean, var_pop(est) as est_var, covar_pop(rep, est) as est_cov
          from (select r.ratio_key as key, r.input_estimate::float8 as est, least(u.input_tokens, 2 * r.input_estimate + 8000)::float8 as rep,
                       row_number() over (partition by r.ratio_key order by r.created_at desc) as newest
                  from agent_runs r
                  join usage_records u on u.run_id = r.id
                 where r.input_estimate >= 200 and r.ratio_key is not null and not u.estimated and u.forgiven_micro = 0 and u.input_tokens > 0) seen
         where newest <= 20
         group by key) s
 where t.key = s.key;

-- Down Migration
alter table token_ratios
  drop column line_samples,
  drop column est_mean,
  drop column rep_mean,
  drop column est_var,
  drop column est_cov;
