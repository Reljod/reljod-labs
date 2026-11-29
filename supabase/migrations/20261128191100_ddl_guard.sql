-- The schema changes only through a migration (docs/engineering/database.md).
--
-- Two event triggers refuse any DDL on the app's schemas, and any GRANT,
-- REVOKE or ALTER DEFAULT PRIVILEGES (Postgres does not say which schema those
-- touch), unless a migration run is in progress. A run is in progress while
-- `atlas migrate apply` (or `migrate down`) holds its advisory lock: Atlas
-- takes pg_advisory_lock(2686470616) on its own connection for the whole run
-- (pinned Atlas version, scripts/db/lib.mjs; scripts/db/guard.test.mjs fails if
-- the key changes). So the Supabase MCP's apply_migration and execute_sql,
-- the dashboard's SQL and table editors, and the app's own connections are
-- refused, and a migration applied by the db-apply workflow is not.
--
-- What it stops: accidental drift, an agent or a person changing the live
-- schema outside a reviewed migration. What it cannot stop: someone who takes
-- that lock on purpose, or drops the trigger (event triggers do not fire on
-- event-trigger commands). Both leave a trace the nightly drift check reports
-- (the trigger's absence is drift; access.ddl_log keeps every allowed change).
--
-- Not guarded: Supabase's own roles (its Auth, Storage and Realtime services
-- migrate their schemas), Supabase's schemas, `public`, temporary objects and
-- objects an extension creates.

set lock_timeout = '5s';
set statement_timeout = '60s';

create table access.ddl_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  session_role text not null default session_user,
  application_name text not null default coalesce(current_setting('application_name', true), ''),
  command_tag text not null,
  object_type text,
  object_identity text
);

comment on table access.ddl_log is
  'Every schema change the DDL guard let through, append-only. Changes outside a migration run never get here: the guard refuses them.';

alter table access.ddl_log enable row level security;
revoke all on access.ddl_log from public, anon, authenticated;

create function access.refuse_ddl_log_change() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'access.ddl_log is append-only';
end;
$$;

create trigger ddl_log_append_only
  before update or delete on access.ddl_log
  for each row execute function access.refuse_ddl_log_change();

create trigger ddl_log_no_truncate
  before truncate on access.ddl_log
  for each statement execute function access.refuse_ddl_log_change();

-- Supabase's service roles. Its platform upgrades run as supabase_admin, a
-- superuser, which event triggers owned by `postgres` do not fire for anyway.
create function access.ddl_guard_platform_role(p_role text) returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_role in (
    'supabase_admin',
    'supabase_auth_admin',
    'supabase_storage_admin',
    'supabase_realtime_admin',
    'supabase_replication_admin',
    'supabase_etl_admin',
    'supabase_functions_admin',
    'supabase_read_only_user'
  );
$$;

-- An app schema: anything that is not Postgres's or Supabase's. A schema a new
-- demo creates is guarded from its first migration on.
create function access.ddl_guard_app_schema(p_schema text) returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_schema is not null
    and p_schema !~ '^pg_'
    and p_schema not in (
      'information_schema', 'public', 'auth', 'storage', 'realtime', '_realtime',
      'extensions', 'graphql', 'graphql_public', 'vault', 'pgbouncer', 'pgsodium',
      'pgsodium_masks', 'cron', 'net', 'supabase_functions', 'supabase_migrations',
      '_analytics', '_supavisor', 'atlas_schema_revisions'
    );
$$;

create function access.ddl_guard_migrating() returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1 from pg_catalog.pg_locks
    where locktype = 'advisory'
      and classid = 0 and objid = 2686470616 and objsubid = 1
      and granted
      and database = (select oid from pg_catalog.pg_database where datname = pg_catalog.current_database())
  );
$$;

create function access.ddl_guard() returns event_trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  cmd record;
  migrating boolean := access.ddl_guard_migrating();
  target text;
begin
  if access.ddl_guard_platform_role(session_user) then
    return;
  end if;
  for cmd in select * from pg_catalog.pg_event_trigger_ddl_commands() loop
    continue when cmd.in_extension;
    target := case when cmd.object_type = 'schema' then cmd.object_identity else cmd.schema_name end;
    -- GRANT, REVOKE and ALTER DEFAULT PRIVILEGES do not report their schema.
    continue when target is null and cmd.command_tag not in ('GRANT', 'REVOKE', 'ALTER DEFAULT PRIVILEGES');
    continue when target is not null and not access.ddl_guard_app_schema(target);
    if not migrating then
      raise exception using
        errcode = 'insufficient_privilege',
        message = format('%s on %s refused: the schema changes only through a migration.', cmd.command_tag, coalesce(cmd.object_identity, 'a privilege')),
        hint = 'Add a file to supabase/migrations and let the db-apply workflow apply it (docs/engineering/database.md).';
    end if;
    insert into access.ddl_log (command_tag, object_type, object_identity)
    values (cmd.command_tag, cmd.object_type, cmd.object_identity);
  end loop;
end;
$$;

create function access.ddl_guard_drop() returns event_trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  obj record;
  migrating boolean := access.ddl_guard_migrating();
begin
  if access.ddl_guard_platform_role(session_user) then
    return;
  end if;
  for obj in select * from pg_catalog.pg_event_trigger_dropped_objects() where original and not is_temporary loop
    continue when not access.ddl_guard_app_schema(
      case when obj.object_type = 'schema' then obj.object_identity else obj.schema_name end
    );
    if not migrating then
      raise exception using
        errcode = 'insufficient_privilege',
        message = format('DROP %s %s refused: the schema changes only through a migration.', obj.object_type, obj.object_identity),
        hint = 'Add a file to supabase/migrations and let the db-apply workflow apply it (docs/engineering/database.md).';
    end if;
    insert into access.ddl_log (command_tag, object_type, object_identity)
    values ('DROP', obj.object_type, obj.object_identity);
  end loop;
end;
$$;

revoke all on function access.ddl_guard_platform_role(text) from public;
revoke all on function access.ddl_guard_app_schema(text) from public;
revoke all on function access.ddl_guard_migrating() from public;
revoke all on function access.ddl_guard() from public;
revoke all on function access.ddl_guard_drop() from public;
revoke all on function access.refuse_ddl_log_change() from public;

create event trigger labs_ddl_guard on ddl_command_end
  execute function access.ddl_guard();

create event trigger labs_ddl_guard_drop on sql_drop
  execute function access.ddl_guard_drop();
