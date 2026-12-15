-- Up Migration
-- Provider models have their own learned facts. A site model comes from the deployment, so
-- remember its refusals separately from the operator's audited settings. The route digest covers
-- the site id, interface, address and wire model. Neither the address nor a key is stored here.
create table site_effort_refusals (
  route text not null,
  effort text not null check (effort in ('none', 'low', 'medium', 'high', 'xhigh', 'max')),
  primary key (route, effort)
);

-- Down Migration
drop table site_effort_refusals;
