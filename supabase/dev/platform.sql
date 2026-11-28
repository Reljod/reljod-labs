-- What Supabase's own services create in a real project and the
-- `supabase/postgres` image does not: the Storage tables. Applied only to
-- throwaway databases (local checks, CI, type generation), never to the live
-- project, before the migrations. The columns are the ones our migrations and
-- code touch, with the live project's types. Keep it in step with
-- `storage.buckets` / `storage.objects` if a migration starts using another
-- column.

create table if not exists storage.buckets (
  id text primary key,
  name text not null,
  owner uuid,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  public boolean default false,
  file_size_limit bigint,
  allowed_mime_types text[],
  owner_id text
);

create table if not exists storage.objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id text references storage.buckets (id),
  name text,
  owner uuid,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  last_accessed_at timestamptz default now(),
  metadata jsonb,
  path_tokens text[],
  version text,
  owner_id text,
  user_metadata jsonb
);

-- The image's auth.users predates Supabase Auth's later migrations; the
-- columns our code and tests read are added here.
alter table auth.users add column if not exists is_anonymous boolean not null default false;

grant usage on schema storage to postgres, service_role;
grant all on storage.buckets, storage.objects to postgres, service_role;
