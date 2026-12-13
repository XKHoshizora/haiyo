-- Up Migration
-- Before launch, a blank field and an owner's 16000 were written alike. There is no way to recover which was meant.
-- Clear just that number once, preserving order and every other field (including what replies learned on each route).
update providers p
   set models = (
     select jsonb_agg(case when m -> 'contextTokens' = '16000'::jsonb then m - 'contextTokens' else m end order by ordinal)
       from jsonb_array_elements(p.models) with ordinality as model(m, ordinal)
   )
 where jsonb_typeof(p.models) = 'array' and p.models @> '[{"contextTokens":16000}]'::jsonb;

-- Down Migration
-- Restores nothing. Filling in every blank would invent a choice for models added or edited since the Up.
select 1;
