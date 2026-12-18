-- job butler: the Job Butler product's tables, and the site flags that hide it.
--
-- Job Butler tracks one person's job applications on a world map. Every row
-- hangs off a Desk, one per Owner (a Host, or a Guest pass), so each Owner
-- starts blank and the purge cron takes a whole Desk with one registered
-- table. `site.flags` holds switches the whole site reads; `job_butler` is
-- off, which keeps the product to Hosts until it is turned on.
--
-- Applied to the live project only by the db-apply workflow. Never edit this
-- file once it is merged: change the schema again with a new migration.
set lock_timeout = '5s';
set statement_timeout = '60s';

-- Every index here is on a table this file creates, so nothing is locked.
-- squawk-ignore-file require-concurrent-index-creation

create schema site;

create table site.flags (
  key text primary key check (key ~ '^[a-z][a-z0-9_]{0,39}$'),
  enabled boolean not null default false,
  note text check (char_length(note) <= 200),
  updated_at timestamptz not null default now()
);
alter table site.flags enable row level security;

insert into site.flags (key, enabled, note)
values ('job_butler', false, 'Shows Job Butler to Guests and on the landing page.');

create schema job_butler;

-- One per Owner: the root every other Job Butler row cascades from.
create table job_butler.desks (
  owner text primary key check (char_length(owner) between 1 and 80),
  digest_cap smallint not null default 3 check (digest_cap between 1 and 7),
  curator_on boolean not null default true,
  curated_at timestamptz,
  created_at timestamptz not null default now()
);
alter table job_butler.desks enable row level security;
insert into access.owned_tables values ('job_butler.desks') on conflict do nothing;

create table job_butler.applications (
  id uuid primary key default gen_random_uuid(),
  owner text not null references job_butler.desks (owner) on delete cascade,
  company text not null check (char_length(company) between 1 and 120),
  role text not null check (char_length(role) between 1 and 160),
  country text not null check (country ~ '^[A-Z]{2}$'),
  city text check (char_length(city) between 1 and 80),
  status text not null default 'watching' check (
    status in ('watching', 'applied', 'screening', 'interview', 'offer', 'rejected', 'closed')
  ),
  open boolean not null default true,
  watch boolean not null default false,
  work_mode text check (work_mode in ('remote', 'hybrid', 'onsite')),
  pay text check (char_length(pay) <= 80),
  source_url text check (char_length(source_url) <= 500 and source_url ~ '^https?://'),
  applied_on date,
  next_step text check (char_length(next_step) <= 200),
  next_on date,
  note text check (char_length(note) <= 2000),
  fit smallint check (fit between 0 and 100),
  checked_at timestamptz,
  changed_at timestamptz not null default now(),
  seen_at timestamptz,
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);
alter table job_butler.applications enable row level security;
create index applications_owner_changed_idx
  on job_butler.applications (owner, changed_at desc)
  where deleted_at is null;
-- The same posting twice is one Application: upserts match on this.
create unique index applications_owner_posting_key
  on job_butler.applications (owner, lower(company), lower(role), country)
  where deleted_at is null;

create table job_butler.memories (
  id uuid primary key default gen_random_uuid(),
  owner text not null references job_butler.desks (owner) on delete cascade,
  kind text not null check (kind in ('want', 'avoid', 'rule')),
  body text not null check (char_length(body) between 1 and 200),
  weight smallint not null default 3 check (weight between 1 and 5),
  pinned boolean not null default false,
  source text not null check (source in ('you', 'claude', 'curator')),
  uses integer not null default 0,
  created_at timestamptz not null default now(),
  forgotten_at timestamptz
);
alter table job_butler.memories enable row level security;
create index memories_owner_idx
  on job_butler.memories (owner, created_at desc)
  where forgotten_at is null;

-- Today's short list: what the Curator picked, and how many it held back.
create table job_butler.digests (
  owner text not null references job_butler.desks (owner) on delete cascade,
  day date not null,
  picks jsonb not null default '[]'::jsonb,
  held_back integer not null default 0 check (held_back >= 0),
  model text,
  created_at timestamptz not null default now(),
  primary key (owner, day)
);
alter table job_butler.digests enable row level security;

-- What happened, by whom: append-only, and gone only with its Desk.
create table job_butler.events (
  id bigint generated always as identity primary key,
  owner text not null references job_butler.desks (owner) on delete cascade,
  application_id uuid,
  actor text not null check (actor in ('claude', 'curator', 'you')),
  action text not null check (char_length(action) between 1 and 60),
  summary text not null check (char_length(summary) between 1 and 300),
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
alter table job_butler.events enable row level security;
create index events_owner_created_idx
  on job_butler.events (owner, created_at desc);

create function job_butler.events_append_only() returns trigger
  language plpgsql
  set search_path to ''
as $$
begin
  if tg_op = 'DELETE' then
    if not exists (select 1 from job_butler.desks d where d.owner = old.owner) then
      return old;
    end if;
    raise exception 'job_butler.events is append-only: an event goes only with its Desk'
      using errcode = 'integrity_constraint_violation';
  end if;
  raise exception 'job_butler.events is append-only: % is refused', tg_op
    using errcode = 'integrity_constraint_violation';
end;
$$;

create trigger events_append_only
  before update or delete on job_butler.events
  for each row execute function job_butler.events_append_only();

create trigger events_no_truncate
  before truncate on job_butler.events
  for each statement execute function job_butler.events_append_only();
