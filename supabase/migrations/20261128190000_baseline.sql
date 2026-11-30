-- Baseline: the whole schema of the live reljod-labs project as it stood on
-- 2026-11-28 (UTC), replacing the 53 migrations before it (kept, never run, in
-- supabase/archive/migrations-2026-11/). Their recorded history on the live
-- project did not match the files (versions restamped by the Supabase MCP,
-- renamed and split entries, nine files never applied), so the history was
-- reset here; docs/engineering/database.md has the reasons and the procedure.
--
-- The live project is marked as already at this version (atlas migrate apply
-- --baseline); this file only runs on fresh databases: local checks, CI and
-- type generation. Do not edit it. Change the schema with a new migration.
--
-- Contents, all read from the live project:
--   1. the extensions the app relies on;
--   2. pg_dump --schema-only of the app's schemas (tables, functions,
--      triggers, policies, grants, default privileges);
--   3. the rows the old migrations seeded: access.owned_tables, the Storage
--      buckets and the pg_cron jobs.
-- squawk-ignore-file


-- 1. Extensions -----------------------------------------------------------------

create extension if not exists pg_cron;
create extension if not exists pgcrypto with schema extensions;
create extension if not exists "uuid-ossp" with schema extensions;
create extension if not exists vector with schema extensions;
create extension if not exists pgrouting with schema extensions cascade;


-- 2. Schemas ---------------------------------------------------------------------

--
-- PostgreSQL database dump
--

-- Dumped from database version 17.11
-- Dumped by pg_dump version 17.12 (Debian 17.12-1.pgdg13+1)

SET LOCAL statement_timeout = 0;
SET LOCAL lock_timeout = 0;
SET LOCAL idle_in_transaction_session_timeout = 0;
SET LOCAL transaction_timeout = 0;
SET LOCAL client_encoding = 'UTF8';
SET LOCAL standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', true);
SET LOCAL check_function_bodies = false;
SET LOCAL xmloption = content;
SET LOCAL client_min_messages = warning;
SET LOCAL row_security = off;

--
-- Name: access; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA access;

--
-- Name: bank; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA bank;

--
-- Name: canvas; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA canvas;

--
-- Name: casework; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA casework;

--
-- Name: client_manager; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA client_manager;

--
-- Name: document_compliance; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA document_compliance;

--
-- Name: floorwalk; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA floorwalk;

--
-- Name: harness; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA harness;

--
-- Name: helio; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA helio;

--
-- Name: ledger; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA ledger;

--
-- Name: loupe; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA loupe;

--
-- Name: name_extraction; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA name_extraction;

--
-- Name: operator; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA operator;

--
-- Name: prism; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA prism;

--
-- Name: process_transfer; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA process_transfer;

--
-- Name: switchboard; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA switchboard;

--
-- Name: vellum; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA vellum;

--
-- Name: enqueue_owner_storage(text); Type: FUNCTION; Schema: access; Owner: -
--

CREATE FUNCTION access.enqueue_owner_storage(p_owner text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $_$
declare
  harness_owner text;
begin
  if p_owner is null or p_owner = '' then
    return;
  end if;

  -- Folders named after the Owner.
  -- Harness: `owners/<owner, lowercased, first ':' to '-', [a-z0-9-] only>/`.
  harness_owner := regexp_replace(
    regexp_replace(lower(p_owner), ':', '-'), '[^a-z0-9-]', '', 'g'
  );
  if harness_owner <> '' then
    perform access.enqueue_storage_purge('harness', 'owners/' || harness_owner || '/');
  end if;
  -- Handover: `recordings/<owner, first ':' to '-'>/`.
  perform access.enqueue_storage_purge(
    'process-transfer', 'recordings/' || regexp_replace(p_owner, ':', '-') || '/'
  );
  -- Loupe: Uploads and Examination files under a hashed Owner folder.
  perform access.enqueue_storage_purge('loupe', 'u/' || access.owner_folder('loupe', p_owner) || '/');
  perform access.enqueue_storage_purge('loupe', 'x/' || access.owner_folder('loupe', p_owner) || '/');
  -- Sieve: `uploads/<hashed Owner>/`.
  perform access.enqueue_storage_purge(
    'name-extraction', 'uploads/' || access.owner_folder('name-extraction', p_owner) || '/'
  );
  -- Operator: Manifests under a hashed Owner folder.
  perform access.enqueue_storage_purge(
    'operator', 'manifests/' || access.owner_folder('operator', p_owner) || '/'
  );

  -- Folders named after one of the Owner's rows, read before they go.
  perform access.enqueue_storage_from(
    'casework', 'casework.sessions',
    $q$select 'uploads/' || s.id::text || '/' from casework.sessions s where s.owner = $1$q$,
    p_owner
  );
  perform access.enqueue_storage_from(
    'client-manager', 'client_manager.clients',
    $q$select 'clients/' || c.id::text || '/' from client_manager.clients c where c.owner = $1$q$,
    p_owner
  );
  perform access.enqueue_storage_from(
    'operator', 'operator.runs',
    $q$select 'frames/' || r.id::text || '/' from operator.runs r where r.owner = $1$q$,
    p_owner
  );
  perform access.enqueue_storage_from(
    'canvas', 'canvas.uploads',
    $q$select u.storage_path from canvas.uploads u where u.owner = $1$q$,
    p_owner
  );
  -- Floorwalk's uploads (`uploads/<hour>/<owner>/`) expire within hours on
  -- their own, so they are not queued here.
end;
$_$;

--
-- Name: enqueue_storage_from(text, text, text, text); Type: FUNCTION; Schema: access; Owner: -
--

CREATE FUNCTION access.enqueue_storage_from(p_bucket text, p_table text, p_query text, p_owner text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  if to_regclass(p_table) is null then
    return;
  end if;
  execute format(
    'insert into access.storage_purge (bucket, prefix)
     select %L, q.prefix from (%s) q (prefix)
     where q.prefix is not null
       and char_length(q.prefix) between 3 and 1024
       and q.prefix ~ ''^[^/]+/[^/]+''
       and position(''..'' in q.prefix) = 0
     on conflict (bucket, prefix) do nothing',
    p_bucket,
    p_query
  ) using p_owner;
end;
$$;

--
-- Name: enqueue_storage_purge(text, text); Type: FUNCTION; Schema: access; Owner: -
--

CREATE FUNCTION access.enqueue_storage_purge(p_bucket text, p_prefix text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  if p_bucket is null or p_prefix is null
    or char_length(p_bucket) not between 1 and 100
    or char_length(p_prefix) not between 3 and 1024
    or p_prefix !~ '^[^/]+/[^/]+'
    or position('..' in p_prefix) > 0 then
    return;
  end if;
  insert into access.storage_purge (bucket, prefix)
  values (p_bucket, p_prefix)
  on conflict (bucket, prefix) do nothing;
end;
$$;

--
-- Name: owner_folder(text, text); Type: FUNCTION; Schema: access; Owner: -
--

CREATE FUNCTION access.owner_folder(p_demo text, p_owner text) RETURNS text
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
  select left(encode(sha256(convert_to(p_demo || ':' || p_owner, 'UTF8')), 'hex'), 32)
$$;

--
-- Name: purge_deleted_guest_passes(); Type: FUNCTION; Schema: access; Owner: -
--

CREATE FUNCTION access.purge_deleted_guest_passes() RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  pass_id uuid;
  purged integer := 0;
begin
  for pass_id in
    select gp.id
    from access.guest_passes gp
    where gp.deleted_at < now() - interval '30 days'
  loop
    perform access.purge_owner('guest:' || pass_id::text);
    delete from access.guest_passes gp where gp.id = pass_id;
    purged := purged + 1;
  end loop;
  return purged;
end;
$$;

--
-- Name: purge_owner(text); Type: FUNCTION; Schema: access; Owner: -
--

CREATE FUNCTION access.purge_owner(p_owner text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $_$
declare
  owned regclass;
begin
  if p_owner is null or p_owner = '' then
    return;
  end if;
  perform access.enqueue_owner_storage(p_owner);
  for owned in select ot.table_name from access.owned_tables ot loop
    execute format('delete from %s where owner = $1', owned) using p_owner;
  end loop;
end;
$_$;

--
-- Name: redeem_guest_pass(text, uuid, text); Type: FUNCTION; Schema: access; Owner: -
--

CREATE FUNCTION access.redeem_guest_pass(p_code_hash text, p_user_id uuid, p_visitor_hash text) RETURNS TABLE(pass_id uuid, pass_label text, pass_expires_at timestamp with time zone)
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  pass access.guest_passes%rowtype;
  taken integer;
begin
  select gp.* into pass
  from access.guest_passes gp
  where gp.code_hash = p_code_hash
  for update;

  if not found
    or pass.deleted_at is not null
    or pass.revoked_at is not null
    or pass.expires_at <= now() then
    return;
  end if;

  select count(*) into taken
  from access.guest_sessions gs
  where gs.guest_pass_id = pass.id and gs.user_id <> p_user_id;

  if taken >= pass.max_devices then
    return;
  end if;

  insert into access.guest_sessions as gs (user_id, guest_pass_id, visitor_hash)
  values (p_user_id, pass.id, p_visitor_hash)
  on conflict (user_id) do update
    set guest_pass_id = excluded.guest_pass_id,
        visitor_hash = excluded.visitor_hash,
        created_at = now();

  return query select pass.id, pass.label, pass.expires_at;
end;
$$;

--
-- Name: redeem_oauth_code(text, timestamp with time zone); Type: FUNCTION; Schema: access; Owner: -
--

CREATE FUNCTION access.redeem_oauth_code(p_code_hash text, p_expires_at timestamp with time zone) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  claimed text;
begin
  delete from access.redeemed_oauth_codes rc
  where rc.expires_at < now() - interval '1 hour';

  insert into access.redeemed_oauth_codes (code_hash, expires_at)
  values (p_code_hash, p_expires_at)
  on conflict (code_hash) do nothing
  returning code_hash into claimed;

  return claimed is not null;
end;
$$;

--
-- Name: storage_purge_batch(integer, integer); Type: FUNCTION; Schema: access; Owner: -
--

CREATE FUNCTION access.storage_purge_batch(p_rows integer DEFAULT 20, p_objects integer DEFAULT 500) RETURNS TABLE(bucket text, name text)
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  job record;
begin
  for job in
    select q.id, q.bucket, q.prefix
    from access.storage_purge q
    order by q.queued_at, q.id
    limit greatest(1, least(coalesce(p_rows, 20), 100))
    for update skip locked
  loop
    if not exists (
      select 1 from storage.objects o
      where o.bucket_id = job.bucket
        and case
          when right(job.prefix, 1) = '/' then starts_with(o.name, job.prefix)
          else o.name = job.prefix
        end
    ) then
      delete from access.storage_purge q where q.id = job.id;
    end if;
  end loop;

  return query
    select o.bucket_id::text, o.name::text
    from access.storage_purge q
    join storage.objects o
      on o.bucket_id = q.bucket
      and case
        when right(q.prefix, 1) = '/' then starts_with(o.name, q.prefix)
        else o.name = q.prefix
      end
    order by q.queued_at, q.id, o.name
    limit greatest(1, least(coalesce(p_objects, 500), 1000));
end;
$$;

--
-- Name: take_attempt(text, text, integer, integer, integer); Type: FUNCTION; Schema: access; Owner: -
--

CREATE FUNCTION access.take_attempt(p_visitor_hash text, p_kind text, p_window_minutes integer, p_max_failed integer, p_global_max_failed integer DEFAULT NULL::integer) RETURNS bigint
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  since timestamptz;
  failed integer;
  attempt_id bigint;
begin
  if p_visitor_hash is null or p_visitor_hash = ''
    or p_kind is null or p_kind not in ('code', 'sign_in')
    or p_window_minutes is null or p_window_minutes < 1
    or p_max_failed is null or p_max_failed < 1
    or (p_global_max_failed is not null and p_global_max_failed < 1) then
    raise exception 'take_attempt: bad arguments';
  end if;

  -- One lock per kind, so both the visitor's count and the global count are
  -- exact. Tries at the door are few; serialising them costs nothing.
  perform pg_advisory_xact_lock(hashtext('access.attempts'), hashtext(p_kind));

  since := now() - make_interval(mins => p_window_minutes);

  select count(*) into failed
  from access.attempts a
  where a.visitor_hash = p_visitor_hash
    and a.kind = p_kind
    and not a.succeeded
    and a.created_at >= since;
  if failed >= p_max_failed then
    return null;
  end if;

  if p_global_max_failed is not null then
    select count(*) into failed
    from access.attempts a
    where a.kind = p_kind
      and not a.succeeded
      and a.created_at >= since;
    if failed >= p_global_max_failed then
      return null;
    end if;
  end if;

  insert into access.attempts (visitor_hash, kind, succeeded)
  values (p_visitor_hash, p_kind, false)
  returning id into attempt_id;
  return attempt_id;
end;
$$;

--
-- Name: accounts_open_balance(); Type: FUNCTION; Schema: bank; Owner: -
--

CREATE FUNCTION bank.accounts_open_balance() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  insert into bank.account_balances (account_id, owner) values (new.id, new.owner);
  return new;
end;
$$;

--
-- Name: append_only(); Type: FUNCTION; Schema: bank; Owner: -
--

CREATE FUNCTION bank.append_only() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  if tg_op = 'DELETE' then
    if not exists (select 1 from bank.banks b where b.owner = old.owner) then
      return old;
    end if;
  end if;
  raise exception 'bank.% is append-only: % is refused', tg_table_name, tg_op
    using errcode = 'integrity_constraint_violation';
end;
$$;

--
-- Name: available(uuid); Type: FUNCTION; Schema: bank; Owner: -
--

CREATE FUNCTION bank.available(p_account uuid) RETURNS bigint
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  select b.credits - b.debits - b.held + a.overdraft_limit
  from bank.account_balances b
  join bank.accounts a on a.id = b.account_id
  where b.account_id = p_account
$$;

--
-- Name: begin_command(text, text, text, text); Type: FUNCTION; Schema: bank; Owner: -
--

CREATE FUNCTION bank.begin_command(p_owner text, p_key text, p_command text, p_fingerprint text) RETURNS jsonb
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_row bank.commands;
begin
  insert into bank.commands (owner, key, command, fingerprint)
  values (p_owner, p_key, p_command, p_fingerprint)
  on conflict (owner, key) do nothing;
  if found then
    return null;
  end if;
  select * into v_row from bank.commands c where c.owner = p_owner and c.key = p_key;
  if v_row.command <> p_command or v_row.fingerprint <> p_fingerprint then
    raise exception 'That idempotency key was already used for a different request'
      using errcode = 'BK409';
  end if;
  if v_row.result is null then
    raise exception 'That request is still being processed' using errcode = 'BK409';
  end if;
  return v_row.result;
end;
$$;

SET LOCAL default_tablespace = '';

SET LOCAL default_table_access_method = heap;

--
-- Name: outbox; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.outbox (
    id bigint NOT NULL,
    owner text NOT NULL,
    topic text NOT NULL,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    run_id text,
    last_error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    claimed_at timestamp with time zone,
    finished_at timestamp with time zone,
    CONSTRAINT outbox_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'dispatched'::text, 'done'::text, 'failed'::text])))
);

--
-- Name: claim_outbox(text, integer); Type: FUNCTION; Schema: bank; Owner: -
--

CREATE FUNCTION bank.claim_outbox(p_owner text, p_limit integer) RETURNS SETOF bank.outbox
    LANGUAGE sql
    SET search_path TO ''
    AS $$
  update bank.outbox o
  set claimed_at = now(), attempts = o.attempts + 1
  where o.id in (
    select c.id from bank.outbox c
    where c.owner = p_owner
      and c.status = 'pending'
      and (c.claimed_at is null or c.claimed_at < now() - interval '60 seconds')
      and c.attempts < 8
    order by c.id
    limit p_limit
    for update skip locked
  )
  returning o.*
$$;

--
-- Name: end_hold(text, uuid, text); Type: FUNCTION; Schema: bank; Owner: -
--

CREATE FUNCTION bank.end_hold(p_owner text, p_hold uuid, p_status text) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_hold bank.holds;
begin
  if p_status not in ('captured', 'released', 'expired') then
    raise exception 'Unknown hold status %', p_status using errcode = 'BK400';
  end if;
  select * into v_hold from bank.holds h where h.id = p_hold and h.owner = p_owner;
  if not found then
    raise exception 'No such hold' using errcode = 'BK404';
  end if;
  perform bank.lock_accounts(p_owner, array[v_hold.account_id]);
  update bank.holds h set status = p_status, ended_at = now()
  where h.id = p_hold and h.status = 'active';
  if not found then
    return false;
  end if;
  update bank.account_balances b set held = b.held - v_hold.amount
  where b.account_id = v_hold.account_id;
  return true;
end;
$$;

--
-- Name: entry_must_balance(); Type: FUNCTION; Schema: bank; Owner: -
--

CREATE FUNCTION bank.entry_must_balance() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_debits bigint;
  v_credits bigint;
  v_count int;
begin
  select coalesce(sum(p.amount) filter (where p.direction = 'D'), 0),
         coalesce(sum(p.amount) filter (where p.direction = 'C'), 0),
         count(*)
  into v_debits, v_credits, v_count
  from bank.postings p where p.entry_id = new.id;
  if v_count < 2 or v_debits <> v_credits then
    raise exception 'bank.journal_entries: entry % does not balance (debits %, credits %, % postings)',
      new.id, v_debits, v_credits, v_count
      using errcode = 'integrity_constraint_violation';
  end if;
  return null;
end;
$$;

--
-- Name: finish_command(text, text, jsonb); Type: FUNCTION; Schema: bank; Owner: -
--

CREATE FUNCTION bank.finish_command(p_owner text, p_key text, p_result jsonb) RETURNS void
    LANGUAGE sql
    SET search_path TO ''
    AS $$
  update bank.commands c set result = p_result
  where c.owner = p_owner and c.key = p_key
$$;

--
-- Name: lock_accounts(text, uuid[]); Type: FUNCTION; Schema: bank; Owner: -
--

CREATE FUNCTION bank.lock_accounts(p_owner text, p_accounts uuid[]) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_wanted int;
  v_locked int;
begin
  select count(distinct a) into v_wanted from unnest(p_accounts) a;
  select count(*) into v_locked from (
    select b.account_id
    from bank.account_balances b
    where b.owner = p_owner and b.account_id = any (p_accounts)
    order by b.account_id
    for update
  ) locked;
  if v_locked <> v_wanted then
    raise exception 'An account in this request is not in this bank'
      using errcode = 'BK404';
  end if;
end;
$$;

--
-- Name: next_seq(text, text); Type: FUNCTION; Schema: bank; Owner: -
--

CREATE FUNCTION bank.next_seq(p_owner text, p_name text) RETURNS bigint
    LANGUAGE sql
    SET search_path TO ''
    AS $$
  insert into bank.counters as c (owner, name, value)
  values (p_owner, p_name, 1)
  on conflict (owner, name) do update set value = c.value + 1
  returning value
$$;

--
-- Name: now(text); Type: FUNCTION; Schema: bank; Owner: -
--

CREATE FUNCTION bank.now(p_owner text) RETURNS timestamp with time zone
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  select now() + make_interval(secs => coalesce(
    (select b.clock_offset_seconds from bank.banks b where b.owner = p_owner), 0))
$$;

--
-- Name: place_hold(text, uuid, bigint, text, text, date); Type: FUNCTION; Schema: bank; Owner: -
--

CREATE FUNCTION bank.place_hold(p_owner text, p_account uuid, p_amount bigint, p_kind text, p_ref text, p_expires date DEFAULT NULL::date) RETURNS uuid
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_account bank.accounts;
  v_hold uuid;
begin
  if p_amount is null or p_amount <= 0 then
    raise exception 'A hold needs a positive amount' using errcode = 'BK400';
  end if;
  perform bank.lock_accounts(p_owner, array[p_account]);
  select * into v_account from bank.accounts a where a.id = p_account;
  if v_account.kind not in ('current', 'savings') then
    raise exception 'Holds are placed on current and savings accounts only'
      using errcode = 'BK400';
  end if;
  if v_account.status <> 'open' then
    raise exception 'Account % is %', v_account.number, v_account.status
      using errcode = 'BK002';
  end if;
  if bank.available(p_account) < p_amount then
    raise exception 'Insufficient funds in account %', v_account.number
      using errcode = 'BK001';
  end if;
  insert into bank.holds (owner, account_id, amount, kind, ref, placed_on, expires_on)
  values (p_owner, p_account, p_amount, p_kind, coalesce(p_ref, ''),
          bank.today(p_owner), p_expires)
  returning id into v_hold;
  update bank.account_balances b set held = b.held + p_amount
  where b.account_id = p_account;
  return v_hold;
end;
$$;

--
-- Name: post_entries(text, jsonb); Type: FUNCTION; Schema: bank; Owner: -
--

CREATE FUNCTION bank.post_entries(p_owner text, p_entries jsonb) RETURNS bigint[]
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_ids bigint[] := '{}';
  e jsonb;
begin
  for e in select value from jsonb_array_elements(p_entries) with ordinality as t (value, n) order by n
  loop
    v_ids := v_ids || bank.post_entry(
      p_owner, e ->> 'kind', e ->> 'description', e -> 'postings',
      coalesce(e -> 'opts', '{}'::jsonb));
  end loop;
  return v_ids;
end;
$$;

--
-- Name: post_entry(text, text, text, jsonb, jsonb); Type: FUNCTION; Schema: bank; Owner: -
--

CREATE FUNCTION bank.post_entry(p_owner text, p_kind text, p_description text, p_postings jsonb, p_opts jsonb DEFAULT '{}'::jsonb) RETURNS bigint
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_ids uuid[];
  v_entry bigint;
  v_debits bigint;
  v_credits bigint;
  v_count int;
  v_force boolean := coalesce((p_opts ->> 'force')::boolean, false);
  v_allow_frozen boolean := coalesce((p_opts ->> 'allow_frozen')::boolean, false);
  v_date date := coalesce((p_opts ->> 'entry_date')::date, bank.today(p_owner));
  r record;
begin
  if v_date > bank.today(p_owner) then
    raise exception 'An entry cannot be dated after the bank''s own date' using errcode = 'BK400';
  end if;
  if jsonb_typeof(p_postings) <> 'array' then
    raise exception 'Postings must be a list' using errcode = 'BK400';
  end if;
  select coalesce(sum((p ->> 'amount')::bigint) filter (where p ->> 'dir' = 'D'), 0),
         coalesce(sum((p ->> 'amount')::bigint) filter (where p ->> 'dir' = 'C'), 0),
         count(*),
         array_agg(distinct (p ->> 'account')::uuid)
  into v_debits, v_credits, v_count, v_ids
  from jsonb_array_elements(p_postings) p;
  if v_count < 2 or v_debits <> v_credits or v_debits <= 0 then
    raise exception 'The entry does not balance (debits %, credits %)', v_debits, v_credits
      using errcode = 'BK400';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_postings) p
    where p ->> 'dir' not in ('D', 'C') or (p ->> 'amount')::bigint <= 0
  ) then
    raise exception 'Every posting needs a side and a positive amount' using errcode = 'BK400';
  end if;

  perform bank.lock_accounts(p_owner, v_ids);

  if p_opts ? 'capture_hold' then
    perform bank.end_hold(p_owner, (p_opts ->> 'capture_hold')::uuid, 'captured');
  end if;

  for r in
    select a.id, a.number, a.kind, a.status, a.matures_on,
           coalesce(sum((p ->> 'amount')::bigint) filter (where p ->> 'dir' = 'D'), 0) as debit,
           coalesce(sum((p ->> 'amount')::bigint) filter (where p ->> 'dir' = 'C'), 0) as credit
    from jsonb_array_elements(p_postings) p
    join bank.accounts a on a.id = (p ->> 'account')::uuid
    group by a.id
  loop
    if r.status = 'closed' then
      raise exception 'Account % is closed', r.number using errcode = 'BK002';
    end if;
    if r.kind in ('current', 'savings', 'term') and r.debit > r.credit then
      if r.status = 'frozen' and not v_allow_frozen then
        raise exception 'Account % is frozen', r.number using errcode = 'BK002';
      end if;
      if not v_force and bank.available(r.id) < r.debit - r.credit then
        raise exception 'Insufficient funds in account %', r.number using errcode = 'BK001';
      end if;
    end if;
  end loop;

  insert into bank.journal_entries (
    owner, entry_date, kind, description, ref, reverses_entry_id, staff_id, via
  ) values (
    p_owner, v_date, p_kind, left(p_description, 200),
    coalesce(p_opts -> 'ref', '{}'::jsonb),
    (p_opts ->> 'reverses')::bigint,
    (p_opts ->> 'staff_id')::uuid,
    coalesce(p_opts ->> 'via', 'system')
  ) returning id into v_entry;

  insert into bank.postings (entry_id, owner, account_id, direction, amount)
  select v_entry, p_owner, (p ->> 'account')::uuid, p ->> 'dir', (p ->> 'amount')::bigint
  from jsonb_array_elements(p_postings) with ordinality as t (p, n)
  order by n;

  return v_entry;
end;
$$;

--
-- Name: postings_apply(); Type: FUNCTION; Schema: bank; Owner: -
--

CREATE FUNCTION bank.postings_apply() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_entry bank.journal_entries;
begin
  select * into v_entry from bank.journal_entries e where e.id = new.entry_id;
  if v_entry.txid <> txid_current() then
    raise exception 'bank.postings: entry % is sealed, postings cannot be added later', new.entry_id
      using errcode = 'integrity_constraint_violation';
  end if;
  if v_entry.owner <> new.owner then
    raise exception 'bank.postings: posting and entry belong to different Owners'
      using errcode = 'integrity_constraint_violation';
  end if;
  update bank.account_balances b
  set debits = b.debits + case when new.direction = 'D' then new.amount else 0 end,
      credits = b.credits + case when new.direction = 'C' then new.amount else 0 end
  where b.account_id = new.account_id and b.owner = new.owner;
  if not found then
    raise exception 'bank.postings: account % is not in this bank', new.account_id
      using errcode = 'integrity_constraint_violation';
  end if;
  return new;
end;
$$;

--
-- Name: reconcile(text); Type: FUNCTION; Schema: bank; Owner: -
--

CREATE FUNCTION bank.reconcile(p_owner text) RETURNS TABLE(account_id uuid, number text, problem text, materialised bigint, ledger bigint)
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  with sums as (
    select p.account_id,
           coalesce(sum(p.amount) filter (where p.direction = 'D'), 0) as debits,
           coalesce(sum(p.amount) filter (where p.direction = 'C'), 0) as credits
    from bank.postings p where p.owner = p_owner group by p.account_id
  ),
  held as (
    select h.account_id, sum(h.amount) as held
    from bank.holds h where h.owner = p_owner and h.status = 'active'
    group by h.account_id
  ),
  facts as (
    select a.id, a.number, b.debits, b.credits, b.held,
           coalesce(s.debits, 0) as l_debits, coalesce(s.credits, 0) as l_credits,
           coalesce(h.held, 0) as l_held
    from bank.accounts a
    join bank.account_balances b on b.account_id = a.id
    left join sums s on s.account_id = a.id
    left join held h on h.account_id = a.id
    where a.owner = p_owner
  )
  select f.id, f.number, 'debits', f.debits, f.l_debits from facts f where f.debits <> f.l_debits
  union all
  select f.id, f.number, 'credits', f.credits, f.l_credits from facts f where f.credits <> f.l_credits
  union all
  select f.id, f.number, 'held', f.held, f.l_held from facts f where f.held <> f.l_held
$$;

--
-- Name: today(text); Type: FUNCTION; Schema: bank; Owner: -
--

CREATE FUNCTION bank.today(p_owner text) RETURNS date
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  select (bank.now(p_owner) at time zone 'UTC')::date
$$;

--
-- Name: events_append_only(); Type: FUNCTION; Schema: canvas; Owner: -
--

CREATE FUNCTION canvas.events_append_only() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  if tg_op = 'DELETE' then
    if not exists (
      select 1 from canvas.workspaces w where w.owner = old.owner
    ) then
      return old;
    end if;
    raise exception 'canvas.events is append-only: an event goes only with its Workspace'
      using errcode = 'integrity_constraint_violation';
  end if;
  raise exception 'canvas.events is append-only: % is refused', tg_op
    using errcode = 'integrity_constraint_violation';
end;
$$;

--
-- Name: create_run(uuid, text, text[], uuid[], text, integer, integer, text, numeric, numeric); Type: FUNCTION; Schema: casework; Owner: -
--

CREATE FUNCTION casework.create_run(p_session_id uuid, p_pipeline text, p_jobs text[], p_document_ids uuid[], p_visitor_hash text, p_per_visitor_per_hour integer, p_per_day integer, p_owner text, p_owner_spend_per_day numeric, p_session_spend numeric) RETURNS TABLE(run_id uuid, refusal text)
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  used integer;
  spent numeric;
  created uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('casework:runs', 0));

  -- One Run going per Desk. A Run older than 45 minutes has lost its
  -- workflow; the app closes those before it gets here.
  if exists (
    select 1 from casework.runs r
    where r.session_id = p_session_id
      and r.status in ('queued', 'running', 'waiting')
      and r.created_at > now() - interval '45 minutes'
  ) then
    return query select null::uuid, 'active'::text;
    return;
  end if;

  if p_per_visitor_per_hour is not null then
    select count(*) into used
    from casework.runs r
    where r.visitor_hash = p_visitor_hash
      and r.created_at > now() - interval '1 hour';
    if used >= p_per_visitor_per_hour then
      return query select null::uuid, 'visitor'::text;
      return;
    end if;
  end if;

  if p_per_day is not null then
    select count(*) into used
    from casework.runs r
    where r.created_at > now() - interval '1 day';
    if used >= p_per_day then
      return query select null::uuid, 'day'::text;
      return;
    end if;
  end if;

  -- The spend caps, under the same lock, so two Runs cannot both start on
  -- the last dollar. Spend lands as model calls finish, so a Run already
  -- going may still take a little past a cap (at most one Run per Desk).
  if p_owner_spend_per_day is not null and p_owner is not null then
    spent := casework.owner_spend_usd(p_owner, now() - interval '1 day');
    if spent >= p_owner_spend_per_day then
      return query select null::uuid, 'owner_spend'::text;
      return;
    end if;
  end if;

  if p_session_spend is not null then
    select coalesce(sum(c.cost_usd), 0) into spent
    from casework.model_calls c
    where c.session_id = p_session_id;
    if spent >= p_session_spend then
      return query select null::uuid, 'session_spend'::text;
      return;
    end if;
  end if;

  insert into casework.runs (session_id, pipeline, jobs, document_ids, visitor_hash)
  values (p_session_id, p_pipeline, p_jobs, p_document_ids, p_visitor_hash)
  returning id into created;

  return query select created, null::text;
end;
$$;

--
-- Name: owner_spend_usd(text, timestamp with time zone); Type: FUNCTION; Schema: casework; Owner: -
--

CREATE FUNCTION casework.owner_spend_usd(p_owner text, p_since timestamp with time zone) RETURNS numeric
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  select coalesce(sum(c.cost_usd), 0)
  from casework.sessions s
  join casework.model_calls c on c.session_id = s.id
  where s.owner = p_owner and c.created_at > p_since
$$;

--
-- Name: take_chat_turn(uuid, text, text, integer, integer, numeric, numeric); Type: FUNCTION; Schema: casework; Owner: -
--

CREATE FUNCTION casework.take_chat_turn(p_session_id uuid, p_owner text, p_visitor_hash text, p_per_visitor_per_hour integer, p_turns_per_day integer, p_owner_spend_per_day numeric, p_session_spend numeric) RETURNS TABLE(taken boolean, refusal text)
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  used numeric;
begin
  -- One lock for the demo's chat: the daily turn cap is global.
  perform pg_advisory_xact_lock(hashtextextended('casework:chat', 0));

  if p_per_visitor_per_hour is not null then
    select count(*) into used
    from casework.chat_turns t
    where t.visitor_hash = p_visitor_hash
      and t.created_at > now() - interval '1 hour';
    if used >= p_per_visitor_per_hour then
      return query select false, 'visitor'::text;
      return;
    end if;
  end if;

  if p_turns_per_day is not null then
    select count(*) into used
    from casework.chat_turns t
    where t.created_at > now() - interval '1 day';
    if used >= p_turns_per_day then
      return query select false, 'day'::text;
      return;
    end if;
  end if;

  if p_owner_spend_per_day is not null and p_owner is not null then
    used := casework.owner_spend_usd(p_owner, now() - interval '1 day');
    if used >= p_owner_spend_per_day then
      return query select false, 'owner_spend'::text;
      return;
    end if;
  end if;

  if p_session_spend is not null then
    select coalesce(sum(c.cost_usd), 0) into used
    from casework.model_calls c
    where c.session_id = p_session_id;
    if used >= p_session_spend then
      return query select false, 'session_spend'::text;
      return;
    end if;
  end if;

  insert into casework.chat_turns (session_id, owner, visitor_hash)
  values (p_session_id, p_owner, p_visitor_hash);

  return query select true, null::text;
end;
$$;

--
-- Name: connect_nodes(uuid, bigint, bigint); Type: FUNCTION; Schema: client_manager; Owner: -
--

CREATE FUNCTION client_manager.connect_nodes(p_client uuid, p_from bigint, p_to bigint) RETURNS TABLE(step integer, node_id bigint, edge_id bigint)
    LANGUAGE plpgsql STABLE
    SET search_path TO 'extensions', 'public'
    AS $$
begin
  return query
  select d.path_seq, d.node, nullif(d.edge, -1)
  from pgr_dijkstra(
    format(
      'select id, source_id as source, target_id as target,
              (1.5 - confidence * 0.5)::float8 as cost,
              (1.5 - confidence * 0.5)::float8 as reverse_cost
         from client_manager.edges where client_id = %L',
      p_client
    ),
    p_from,
    p_to,
    directed => false
  ) d
  order by d.path_seq;
end;
$$;

--
-- Name: expand_nodes(uuid, bigint[], integer, integer); Type: FUNCTION; Schema: client_manager; Owner: -
--

CREATE FUNCTION client_manager.expand_nodes(p_client uuid, p_seeds bigint[], p_hops integer DEFAULT 2, p_limit integer DEFAULT 40) RETURNS TABLE(node_id bigint, edge_id bigint, depth double precision)
    LANGUAGE plpgsql STABLE
    SET search_path TO 'extensions', 'public'
    AS $_$
declare
  v_root bigint;
begin
  select id into v_root from client_manager.nodes
  where client_id = p_client and is_root;
  if v_root = any(p_seeds) then
    v_root := null;
  end if;
  return query
  select distinct on (reached.node_id) reached.node_id, reached.edge_id, reached.depth
  from (
    select case when d.node < 0 then v_root else d.node end as node_id,
           nullif(d.edge, -1) as edge_id,
           d.agg_cost as depth
    from pgr_drivingDistance(
      format(
        'select id,
                case when source_id = %2$s then -id else source_id end as source,
                case when target_id = %2$s then -id else target_id end as target,
                1.0::float8 as cost, 1.0::float8 as reverse_cost
           from client_manager.edges where client_id = %1$L',
        p_client,
        coalesce(v_root, 0)
      ),
      p_seeds,
      greatest(1, least(p_hops, 3))::float8,
      directed => false,
      equicost => true
    ) d
  ) reached
  order by reached.node_id, reached.depth
  limit greatest(1, least(p_limit, 120));
end;
$_$;

--
-- Name: search_nodes(uuid, text, extensions.vector, integer); Type: FUNCTION; Schema: client_manager; Owner: -
--

CREATE FUNCTION client_manager.search_nodes(p_client uuid, p_query text, p_embedding extensions.vector, p_limit integer DEFAULT 8) RETURNS TABLE(node_id bigint, score double precision, semantic double precision, lexical real)
    LANGUAGE sql STABLE
    SET search_path TO 'extensions', 'public'
    AS $$
  with terms as (
    select nullif(
      array_to_string(array(
        select quote_literal(lexeme) || ':*'
        from unnest(to_tsvector('english', p_query))
      ), ' | '),
      ''
    ) as tsq
  ),
  semantic as (
    select n.id, 1 - (n.embedding <=> p_embedding) as similarity,
           row_number() over (order by n.embedding <=> p_embedding) as rank
    from client_manager.nodes n
    where n.client_id = p_client and n.embedding is not null and p_embedding is not null
    order by n.embedding <=> p_embedding
    limit 30
  ),
  lexical as (
    select n.id, ts_rank_cd(n.search, to_tsquery('english', t.tsq)) as rank_score,
           row_number() over (order by ts_rank_cd(n.search, to_tsquery('english', t.tsq)) desc) as rank
    from client_manager.nodes n, terms t
    where n.client_id = p_client and t.tsq is not null
      and n.search @@ to_tsquery('english', t.tsq)
    order by rank_score desc
    limit 30
  )
  select coalesce(s.id, l.id) as node_id,
         coalesce(1.0 / (60 + s.rank), 0) + coalesce(1.0 / (60 + l.rank), 0) as score,
         s.similarity as semantic,
         l.rank_score as lexical
  from semantic s
  full join lexical l on l.id = s.id
  order by score desc, node_id
  limit greatest(1, least(p_limit, 25));
$$;

--
-- Name: append_audit_event(text, uuid, text, text, text, text, jsonb, text, integer, integer, numeric); Type: FUNCTION; Schema: document_compliance; Owner: -
--

CREATE FUNCTION document_compliance.append_audit_event(p_owner text, p_run_id uuid, p_actor_kind text, p_actor_label text, p_action text, p_summary text, p_details jsonb DEFAULT '{}'::jsonb, p_model text DEFAULT NULL::text, p_input_tokens integer DEFAULT NULL::integer, p_output_tokens integer DEFAULT NULL::integer, p_cost_usd numeric DEFAULT NULL::numeric) RETURNS bigint
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  event_id bigint;
begin
  insert into document_compliance.audit_trails (owner)
  values (p_owner)
  on conflict (owner) do nothing;

  insert into document_compliance.audit_events (
    owner, run_id, actor_kind, actor_label, action, summary, details,
    model, input_tokens, output_tokens, cost_usd
  )
  values (
    p_owner, p_run_id, p_actor_kind, left(p_actor_label, 120), p_action,
    left(p_summary, 500), coalesce(p_details, '{}'::jsonb),
    p_model, p_input_tokens, p_output_tokens, p_cost_usd
  )
  returning id into event_id;
  return event_id;
end;
$$;

--
-- Name: audit_events_append_only(); Type: FUNCTION; Schema: document_compliance; Owner: -
--

CREATE FUNCTION document_compliance.audit_events_append_only() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  if tg_op = 'DELETE' then
    if not exists (
      select 1 from document_compliance.audit_trails t where t.owner = old.owner
    ) then
      return old;
    end if;
    raise exception 'document_compliance.audit_events is append-only: an Audit event goes only with its trail'
      using errcode = 'integrity_constraint_violation';
  end if;
  raise exception 'document_compliance.audit_events is append-only: % is refused', tg_op
    using errcode = 'integrity_constraint_violation';
end;
$$;

--
-- Name: create_prescreen_run(text, text, text, text, text, jsonb, jsonb, text, integer, integer); Type: FUNCTION; Schema: document_compliance; Owner: -
--

CREATE FUNCTION document_compliance.create_prescreen_run(p_owner text, p_visitor_hash text, p_pack_slug text, p_rulebook_id text, p_rulebook_version text, p_client_declaration jsonb, p_rules_applied jsonb, p_model text, p_per_visitor_per_hour integer, p_per_day integer) RETURNS TABLE(run_id uuid, refusal text)
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  used integer;
  created uuid;
begin
  -- One lock for the whole demo: the daily cap is global, and runs start
  -- seldom enough that serialising their start costs nothing.
  perform pg_advisory_xact_lock(hashtextextended('document_compliance:runs', 0));

  if p_per_visitor_per_hour is not null then
    select count(*) into used
    from document_compliance.prescreen_runs r
    where r.visitor_hash = p_visitor_hash
      and r.created_at > now() - interval '1 hour';
    if used >= p_per_visitor_per_hour then
      return query select null::uuid, 'visitor'::text;
      return;
    end if;
  end if;

  if p_per_day is not null then
    select count(*) into used
    from document_compliance.prescreen_runs r
    where r.created_at > now() - interval '1 day';
    if used >= p_per_day then
      return query select null::uuid, 'day'::text;
      return;
    end if;
  end if;

  insert into document_compliance.prescreen_runs (
    pack_slug, rulebook_id, rulebook_version, client_declaration,
    rules_applied, visitor_hash, owner, model, status
  ) values (
    p_pack_slug, p_rulebook_id, p_rulebook_version, p_client_declaration,
    p_rules_applied, p_visitor_hash, p_owner, p_model, 'queued'
  )
  returning id into created;

  return query select created, null::text;
end;
$$;

--
-- Name: record_evaluation(text, uuid, jsonb, jsonb, text, text, jsonb, integer); Type: FUNCTION; Schema: document_compliance; Owner: -
--

CREATE FUNCTION document_compliance.record_evaluation(p_owner text, p_run_id uuid, p_rules_applied jsonb, p_findings jsonb, p_created_by text, p_summary text, p_details jsonb, p_max integer) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  next_number integer;
begin
  -- Locks the run, so two re-evaluations at once take turns.
  perform 1 from document_compliance.prescreen_runs r
  where r.id = p_run_id and r.owner = p_owner and r.status = 'completed'
  for update;
  if not found then
    raise exception 'run_not_found' using errcode = 'P0001';
  end if;

  select coalesce(max(e.number), 1) + 1 into next_number
  from document_compliance.evaluations e
  where e.run_id = p_run_id;
  if next_number - 1 > p_max then
    raise exception 'limit_reached' using errcode = 'P0001';
  end if;

  insert into document_compliance.evaluations (
    run_id, number, rules_applied, findings, created_by
  )
  values (p_run_id, next_number, p_rules_applied, p_findings, left(p_created_by, 120));

  perform document_compliance.append_audit_event(
    p_owner, p_run_id, 'person', p_created_by, 'run.reevaluated', p_summary,
    coalesce(p_details, '{}'::jsonb) || jsonb_build_object('evaluation', next_number)
  );
  return next_number;
end;
$$;

--
-- Name: record_review(text, uuid, integer, text, text, text, text, text, text, jsonb, integer); Type: FUNCTION; Schema: document_compliance; Owner: -
--

CREATE FUNCTION document_compliance.record_review(p_owner text, p_run_id uuid, p_evaluation integer, p_requirement_id text, p_finding_outcome text, p_outcome text, p_note text, p_reviewer text, p_summary text, p_details jsonb, p_max integer) RETURNS bigint
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  review_id bigint;
begin
  perform 1 from document_compliance.prescreen_runs r
  where r.id = p_run_id and r.owner = p_owner and r.status = 'completed'
  for update;
  if not found then
    raise exception 'run_not_found' using errcode = 'P0001';
  end if;

  -- The decision is on the Evaluation the Reviewer looked at; if a
  -- re-evaluation has replaced it, it is stale. Checked under the run lock
  -- that record_evaluation also takes.
  if p_evaluation <> (
    select coalesce(max(e.number), 1) from document_compliance.evaluations e
    where e.run_id = p_run_id
  ) then
    raise exception 'stale_evaluation' using errcode = 'P0001';
  end if;

  if (
    select count(*) from document_compliance.finding_reviews fr
    where fr.run_id = p_run_id
  ) >= p_max then
    raise exception 'limit_reached' using errcode = 'P0001';
  end if;

  insert into document_compliance.finding_reviews (
    run_id, evaluation, requirement_id, finding_outcome, outcome, note, reviewer
  )
  values (
    p_run_id, p_evaluation, p_requirement_id, p_finding_outcome, p_outcome,
    p_note, left(p_reviewer, 120)
  )
  returning id into review_id;

  perform document_compliance.append_audit_event(
    p_owner, p_run_id, 'person', p_reviewer, 'finding.reviewed', p_summary,
    coalesce(p_details, '{}'::jsonb) || jsonb_build_object('reviewId', review_id)
  );
  return review_id;
end;
$$;

--
-- Name: save_rule_version(text, text, boolean, jsonb, integer, text, text, jsonb, integer); Type: FUNCTION; Schema: document_compliance; Owner: -
--

CREATE FUNCTION document_compliance.save_rule_version(p_owner text, p_rule_id text, p_enabled boolean, p_params jsonb, p_restored_from integer, p_saved_by text, p_summary text, p_details jsonb, p_max_per_hour integer) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  next_version integer;
begin
  -- One writer per Owner and Rule at a time, so Versions never collide.
  perform pg_advisory_xact_lock(hashtext('document_compliance.rule:' || p_owner || ':' || p_rule_id));

  if (
    select count(*) from document_compliance.rule_versions rv
    where rv.owner = p_owner and rv.created_at > now() - interval '1 hour'
  ) >= p_max_per_hour then
    raise exception 'limit_reached' using errcode = 'P0001';
  end if;

  select coalesce(max(rv.version), 0) + 1 into next_version
  from document_compliance.rule_versions rv
  where rv.owner = p_owner and rv.rule_id = p_rule_id;

  insert into document_compliance.rule_versions (
    owner, rule_id, version, enabled, params, restored_from, saved_by
  )
  values (
    p_owner, p_rule_id, next_version, p_enabled, p_params, p_restored_from,
    left(p_saved_by, 120)
  );

  perform document_compliance.append_audit_event(
    p_owner, null, 'person', p_saved_by,
    case when p_restored_from is null then 'rule.saved' else 'rule.restored' end,
    p_summary,
    coalesce(p_details, '{}'::jsonb) || jsonb_build_object('ruleId', p_rule_id, 'version', next_version)
  );
  return next_version;
end;
$$;

--
-- Name: audit_events_append_only(); Type: FUNCTION; Schema: harness; Owner: -
--

CREATE FUNCTION harness.audit_events_append_only() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  if tg_op = 'DELETE' then
    if not exists (
      select 1 from harness.workspaces w where w.owner = old.owner
    ) then
      return old;
    end if;
    raise exception 'harness.audit_events is append-only: an Audit event goes only with its Workspace'
      using errcode = 'integrity_constraint_violation';
  end if;
  raise exception 'harness.audit_events is append-only: % is refused', tg_op
    using errcode = 'integrity_constraint_violation';
end;
$$;

--
-- Name: search_passages(text, text, extensions.vector, integer); Type: FUNCTION; Schema: harness; Owner: -
--

CREATE FUNCTION harness.search_passages(p_owner text, p_query text, p_embedding extensions.vector, p_limit integer DEFAULT 8) RETURNS TABLE(passage_id bigint, source_id uuid, source_title text, source_kind text, document_date date, ordinal integer, heading text, body text, score double precision, semantic double precision, lexical real, conflict_open boolean)
    LANGUAGE sql STABLE
    SET search_path TO 'extensions', 'public'
    AS $$
  with terms as (
    select nullif(
      array_to_string(array(
        -- Quoted for tsquery by hand: quote_literal would write E'..' for a
        -- lexeme with a backslash, and tsquery would read the E as a word.
        select '''' || replace(replace(lexeme, '\', '\\'), '''', '''''') || ''':*'
        from unnest(to_tsvector('english', p_query))
      ), ' | '),
      ''
    ) as tsq
  ),
  live as (
    select p.id, p.embedding, p.search
    from harness.passages p
    join harness.sources s on s.id = p.source_id
    where p.owner = p_owner and s.owner = p_owner
      and s.status = 'ready'
      and s.deleted_at is null
      and p.superseded_by is null
  ),
  semantic as (
    select l.id, 1 - (l.embedding <=> p_embedding) as similarity,
           row_number() over (order by l.embedding <=> p_embedding) as rank
    from live l
    where l.embedding is not null and p_embedding is not null
    order by l.embedding <=> p_embedding
    limit 30
  ),
  lexical as (
    select l.id, ts_rank_cd(l.search, to_tsquery('english', t.tsq)) as rank_score,
           row_number() over (order by ts_rank_cd(l.search, to_tsquery('english', t.tsq)) desc) as rank
    from live l, terms t
    where t.tsq is not null
      and l.search @@ to_tsquery('english', t.tsq)
    order by rank_score desc
    limit 30
  ),
  fused as (
    select coalesce(s.id, l.id) as id,
           coalesce(1.0 / (60 + s.rank), 0) + coalesce(1.0 / (60 + l.rank), 0) as score,
           s.similarity as semantic,
           l.rank_score as lexical
    from semantic s
    full join lexical l on l.id = s.id
    order by score desc, id
    limit greatest(1, least(p_limit, 25))
  )
  select p.id, p.source_id, src.title, src.kind, src.document_date,
         p.ordinal, p.heading, p.body,
         f.score::double precision, f.semantic, f.lexical,
         exists (
           select 1 from harness.conflicts c
           where c.status = 'open'
             and (c.new_passage_id = p.id or c.old_passage_id = p.id)
             and not exists (
               select 1 from harness.passages cp
               join harness.sources cs on cs.id = cp.source_id
               where cp.id in (c.new_passage_id, c.old_passage_id)
                 and cs.deleted_at is not null
             )
         )
  from fused f
  join harness.passages p on p.id = f.id
  join harness.sources src on src.id = p.source_id
  order by f.score desc, p.id;
$$;

--
-- Name: take_rate_hit(text, integer, integer, boolean); Type: FUNCTION; Schema: ledger; Owner: -
--

CREATE FUNCTION ledger.take_rate_hit(p_visitor_hash text, p_per_hour integer, p_per_day integer, p_take boolean DEFAULT true) RETURNS text
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  visitor_used integer;
  site_used integer;
begin
  if p_take then
    perform pg_advisory_xact_lock(hashtextextended('ledger:rate_hits', 0));
  end if;

  select count(*) into visitor_used
  from ledger.rate_hits rh
  where rh.visitor_hash = p_visitor_hash
    and rh.created_at > now() - interval '1 hour';
  if visitor_used >= p_per_hour then
    return 'visitor';
  end if;

  select count(*) into site_used
  from ledger.rate_hits rh
  where rh.created_at > now() - interval '1 day';
  if site_used >= p_per_day then
    return 'site';
  end if;

  if p_take then
    insert into ledger.rate_hits (visitor_hash) values (p_visitor_hash);
  end if;
  return null;
end;
$$;

--
-- Name: audit_events_append_only(); Type: FUNCTION; Schema: loupe; Owner: -
--

CREATE FUNCTION loupe.audit_events_append_only() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  if tg_op = 'DELETE' then
    if not exists (select 1 from loupe.owners o where o.owner = old.owner) then
      return old;
    end if;
    raise exception 'loupe.audit_events is append-only: an Audit event goes only with its Owner'
      using errcode = 'integrity_constraint_violation';
  end if;
  raise exception 'loupe.audit_events is append-only: % is refused', tg_op
    using errcode = 'integrity_constraint_violation';
end;
$$;

--
-- Name: examination_events_append_only(); Type: FUNCTION; Schema: loupe; Owner: -
--

CREATE FUNCTION loupe.examination_events_append_only() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  if tg_op = 'DELETE' then
    if not exists (
      select 1 from loupe.examinations e where e.id = old.examination_id
    ) then
      return old;
    end if;
    raise exception 'loupe.examination_events is append-only: an event goes only with its Examination'
      using errcode = 'integrity_constraint_violation';
  end if;
  raise exception 'loupe.examination_events is append-only: % is refused', tg_op
    using errcode = 'integrity_constraint_violation';
end;
$$;

--
-- Name: create_run(text, text, text, integer, jsonb, jsonb, integer, jsonb, integer, integer, integer); Type: FUNCTION; Schema: name_extraction; Owner: -
--

CREATE FUNCTION name_extraction.create_run(p_owner text, p_visitor_hash text, p_title text, p_pages integer, p_source jsonb, p_models jsonb, p_rulebook_version integer, p_rulebook jsonb, p_per_owner_per_day integer, p_per_visitor_per_hour integer, p_active_per_owner integer) RETURNS TABLE(run_id uuid, refusal text)
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  used integer;
  created uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('name_extraction:owner:' || p_owner, 0));
  perform pg_advisory_xact_lock(hashtextextended('name_extraction:visitor:' || p_visitor_hash, 0));

  if p_active_per_owner is not null then
    select count(*) into used
    from name_extraction.runs r
    where r.owner = p_owner
      and r.status in ('queued', 'running')
      and r.started_at > now() - interval '45 minutes';
    if used >= p_active_per_owner then
      return query select null::uuid, format(
        'You already have %s run%s going. Stop one or let it finish first.',
        used, case when used = 1 then '' else 's' end
      );
      return;
    end if;
  end if;

  if p_per_owner_per_day is not null then
    select count(*) into used
    from name_extraction.runs r
    where r.owner = p_owner and r.started_at > now() - interval '1 day';
    if used >= p_per_owner_per_day then
      return query select null::uuid, format(
        'That''s %s runs today, the demo''s daily limit. Try again tomorrow.', used
      );
      return;
    end if;
  end if;

  if p_per_visitor_per_hour is not null then
    select count(*) into used
    from name_extraction.runs r
    where r.visitor_hash = p_visitor_hash and r.started_at > now() - interval '1 hour';
    if used >= p_per_visitor_per_hour then
      return query select null::uuid, format(
        'That''s %s runs this hour. Give Sieve a breather and try again later.', used
      );
      return;
    end if;
  end if;

  insert into name_extraction.runs (
    owner, visitor_hash, title, pages, source, models, rulebook_version, rulebook
  ) values (
    p_owner, p_visitor_hash, p_title, p_pages, p_source, p_models,
    p_rulebook_version, p_rulebook
  )
  returning id into created;

  return query select created, null::text;
end;
$$;

--
-- Name: run_events_append_only(); Type: FUNCTION; Schema: name_extraction; Owner: -
--

CREATE FUNCTION name_extraction.run_events_append_only() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  if tg_op = 'DELETE' then
    if not exists (
      select 1 from name_extraction.runs r where r.id = old.run_id
    ) then
      return old;
    end if;
    raise exception 'name_extraction.run_events is append-only: an event goes only with its Run'
      using errcode = 'integrity_constraint_violation';
  end if;
  raise exception 'name_extraction.run_events is append-only: % is refused', tg_op
    using errcode = 'integrity_constraint_violation';
end;
$$;

--
-- Name: save_rulebook(text, jsonb, text, integer); Type: FUNCTION; Schema: name_extraction; Owner: -
--

CREATE FUNCTION name_extraction.save_rulebook(p_owner text, p_rulebook jsonb, p_note text, p_per_owner_per_day integer) RETURNS TABLE(version integer, refusal text)
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  used integer;
  next_version integer;
begin
  perform pg_advisory_xact_lock(hashtextextended('name_extraction:rulebook:' || p_owner, 0));
  if p_per_owner_per_day is not null then
    select count(*) into used
    from name_extraction.rulebooks rb
    where rb.owner = p_owner and rb.created_at > now() - interval '1 day';
    if used >= p_per_owner_per_day then
      return query select null::integer, format(
        'That''s %s Rulebook saves today, the demo''s daily limit. Try again tomorrow.', used
      );
      return;
    end if;
  end if;
  select coalesce(max(rb.version), 0) + 1 into next_version
  from name_extraction.rulebooks rb
  where rb.owner = p_owner;
  insert into name_extraction.rulebooks (owner, version, rulebook, note)
  values (p_owner, next_version, p_rulebook, p_note);
  return query select next_version, null::text;
end;
$$;

--
-- Name: run_events_append_only(); Type: FUNCTION; Schema: operator; Owner: -
--

CREATE FUNCTION operator.run_events_append_only() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  if tg_op = 'DELETE' then
    if not exists (select 1 from operator.runs r where r.id = old.run_id) then
      return old;
    end if;
    raise exception 'operator.run_events is append-only: an event goes only with its Run'
      using errcode = 'integrity_constraint_violation';
  end if;
  raise exception 'operator.run_events is append-only: % is refused', tg_op
    using errcode = 'integrity_constraint_violation';
end;
$$;

--
-- Name: refuse_audit_update(); Type: FUNCTION; Schema: process_transfer; Owner: -
--

CREATE FUNCTION process_transfer.refuse_audit_update() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  raise exception 'process_transfer.audit_events is append-only';
end;
$$;

--
-- Name: events_append_only(); Type: FUNCTION; Schema: switchboard; Owner: -
--

CREATE FUNCTION switchboard.events_append_only() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  if tg_op = 'DELETE' then
    if not exists (
      select 1 from switchboard.workspaces w where w.owner = old.owner
    ) then
      return old;
    end if;
    raise exception 'switchboard.events is append-only: an event goes only with its Workspace'
      using errcode = 'integrity_constraint_violation';
  end if;
  raise exception 'switchboard.events is append-only: % is refused', tg_op
    using errcode = 'integrity_constraint_violation';
end;
$$;

--
-- Name: attempts; Type: TABLE; Schema: access; Owner: -
--

CREATE TABLE access.attempts (
    id bigint NOT NULL,
    visitor_hash text NOT NULL,
    kind text NOT NULL,
    succeeded boolean NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT attempts_kind_check CHECK ((kind = ANY (ARRAY['code'::text, 'sign_in'::text])))
);

--
-- Name: attempts_id_seq; Type: SEQUENCE; Schema: access; Owner: -
--

ALTER TABLE access.attempts ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME access.attempts_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: guest_passes; Type: TABLE; Schema: access; Owner: -
--

CREATE TABLE access.guest_passes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    label text NOT NULL,
    code_hash text NOT NULL,
    created_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    max_devices integer NOT NULL,
    revoked_at timestamp with time zone,
    renewed_at timestamp with time zone,
    deleted_at timestamp with time zone,
    CONSTRAINT guest_passes_duration_check CHECK (((expires_at > created_at) AND (expires_at <= (COALESCE(renewed_at, created_at) + '7 days'::interval)))),
    CONSTRAINT guest_passes_label_check CHECK (((char_length(label) >= 1) AND (char_length(label) <= 60))),
    CONSTRAINT guest_passes_max_devices_check CHECK (((max_devices >= 1) AND (max_devices <= 5)))
);

--
-- Name: guest_sessions; Type: TABLE; Schema: access; Owner: -
--

CREATE TABLE access.guest_sessions (
    user_id uuid NOT NULL,
    guest_pass_id uuid NOT NULL,
    visitor_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: owned_tables; Type: TABLE; Schema: access; Owner: -
--

CREATE TABLE access.owned_tables (
    table_name regclass NOT NULL
);

--
-- Name: redeemed_oauth_codes; Type: TABLE; Schema: access; Owner: -
--

CREATE TABLE access.redeemed_oauth_codes (
    code_hash text NOT NULL,
    expires_at timestamp with time zone NOT NULL
);

--
-- Name: storage_purge; Type: TABLE; Schema: access; Owner: -
--

CREATE TABLE access.storage_purge (
    id bigint NOT NULL,
    bucket text NOT NULL,
    prefix text NOT NULL,
    queued_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT storage_purge_bucket_check CHECK (((char_length(bucket) >= 1) AND (char_length(bucket) <= 100))),
    CONSTRAINT storage_purge_prefix_check CHECK ((((char_length(prefix) >= 3) AND (char_length(prefix) <= 1024)) AND (prefix ~ '^[^/]+/[^/]+'::text) AND (POSITION(('..'::text) IN (prefix)) = 0)))
);

--
-- Name: storage_purge_id_seq; Type: SEQUENCE; Schema: access; Owner: -
--

ALTER TABLE access.storage_purge ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME access.storage_purge_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: token_epochs; Type: TABLE; Schema: access; Owner: -
--

CREATE TABLE access.token_epochs (
    owner text NOT NULL,
    not_before timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: account_balances; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.account_balances (
    account_id uuid NOT NULL,
    owner text NOT NULL,
    debits bigint DEFAULT 0 NOT NULL,
    credits bigint DEFAULT 0 NOT NULL,
    held bigint DEFAULT 0 NOT NULL,
    CONSTRAINT account_balances_credits_check CHECK ((credits >= 0)),
    CONSTRAINT account_balances_debits_check CHECK ((debits >= 0)),
    CONSTRAINT account_balances_held_check CHECK ((held >= 0))
);

--
-- Name: accounts; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.accounts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    customer_id uuid,
    number text NOT NULL,
    kind text NOT NULL,
    normal_side text NOT NULL,
    gl_code text,
    name text NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    overdraft_limit bigint DEFAULT 0 NOT NULL,
    rate_bps integer DEFAULT 0 NOT NULL,
    interest_carry bigint DEFAULT 0 NOT NULL,
    interest_accrued bigint DEFAULT 0 NOT NULL,
    term_months integer,
    matures_on date,
    payout_account_id uuid,
    opened_on date NOT NULL,
    closed_on date,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT accounts_check CHECK (((kind = 'gl'::text) = (customer_id IS NULL))),
    CONSTRAINT accounts_check1 CHECK (((kind = 'gl'::text) = (gl_code IS NOT NULL))),
    CONSTRAINT accounts_interest_accrued_check CHECK ((interest_accrued >= 0)),
    CONSTRAINT accounts_kind_check CHECK ((kind = ANY (ARRAY['current'::text, 'savings'::text, 'term'::text, 'loan'::text, 'gl'::text]))),
    CONSTRAINT accounts_normal_side_check CHECK ((normal_side = ANY (ARRAY['D'::text, 'C'::text]))),
    CONSTRAINT accounts_overdraft_limit_check CHECK ((overdraft_limit >= 0)),
    CONSTRAINT accounts_rate_bps_check CHECK (((rate_bps >= 0) AND (rate_bps <= 5000))),
    CONSTRAINT accounts_status_check CHECK ((status = ANY (ARRAY['open'::text, 'frozen'::text, 'closed'::text])))
);

--
-- Name: alerts; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.alerts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    customer_id uuid,
    account_id uuid,
    payment_id uuid,
    card_authorisation_id uuid,
    severity text NOT NULL,
    holding boolean DEFAULT false NOT NULL,
    findings jsonb NOT NULL,
    summary text NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    decided_by uuid,
    decision_note text DEFAULT ''::text NOT NULL,
    raised_at timestamp with time zone NOT NULL,
    review_by timestamp with time zone,
    decided_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT alerts_severity_check CHECK ((severity = ANY (ARRAY['low'::text, 'medium'::text, 'high'::text]))),
    CONSTRAINT alerts_status_check CHECK ((status = ANY (ARRAY['open'::text, 'released'::text, 'rejected'::text, 'timed_out'::text, 'noted'::text])))
);

--
-- Name: approvals; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.approvals (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    command text NOT NULL,
    input jsonb NOT NULL,
    summary text NOT NULL,
    reason text NOT NULL,
    amount bigint,
    requested_by uuid NOT NULL,
    requested_via text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    decided_by uuid,
    decision_note text DEFAULT ''::text NOT NULL,
    result jsonb,
    session_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    decided_at timestamp with time zone,
    CONSTRAINT approvals_check CHECK (((decided_by IS NULL) OR (decided_by <> requested_by))),
    CONSTRAINT approvals_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text, 'expired'::text, 'failed'::text])))
);

--
-- Name: audit_events; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.audit_events (
    id bigint NOT NULL,
    owner text NOT NULL,
    actor_kind text NOT NULL,
    staff_id uuid,
    actor_label text NOT NULL,
    via text NOT NULL,
    action text NOT NULL,
    target_kind text,
    target_id text,
    summary text NOT NULL,
    detail jsonb DEFAULT '{}'::jsonb NOT NULL,
    session_id uuid,
    model text,
    input_tokens integer,
    output_tokens integer,
    cost_usd numeric(12,6),
    bank_time timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT audit_events_actor_kind_check CHECK ((actor_kind = ANY (ARRAY['staff'::text, 'teller'::text, 'client'::text, 'system'::text])))
);

--
-- Name: audit_events_id_seq; Type: SEQUENCE; Schema: bank; Owner: -
--

ALTER TABLE bank.audit_events ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME bank.audit_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: banks; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.banks (
    owner text NOT NULL,
    name text DEFAULT 'Tidewater Bank'::text NOT NULL,
    clock_offset_seconds bigint DEFAULT 0 NOT NULL,
    eod_through date,
    seed_version integer DEFAULT 0 NOT NULL,
    seeded_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT banks_clock_offset_seconds_check CHECK ((clock_offset_seconds >= 0))
);

--
-- Name: card_authorisations; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.card_authorisations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    card_id uuid NOT NULL,
    account_id uuid NOT NULL,
    merchant text NOT NULL,
    category text DEFAULT 'retail'::text NOT NULL,
    channel text DEFAULT 'in_store'::text NOT NULL,
    amount bigint NOT NULL,
    status text NOT NULL,
    decline_code text,
    decline_reason text,
    hold_id uuid,
    entry_id bigint,
    authorised_on date NOT NULL,
    settled_on date,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT card_authorisations_amount_check CHECK ((amount > 0)),
    CONSTRAINT card_authorisations_channel_check CHECK ((channel = ANY (ARRAY['in_store'::text, 'online'::text]))),
    CONSTRAINT card_authorisations_status_check CHECK ((status = ANY (ARRAY['authorised'::text, 'declined'::text, 'settled'::text, 'reversed'::text, 'expired'::text])))
);

--
-- Name: cards; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.cards (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    customer_id uuid NOT NULL,
    account_id uuid NOT NULL,
    token text NOT NULL,
    last_four text NOT NULL,
    name_on_card text NOT NULL,
    expires_on date NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    per_transaction_limit bigint NOT NULL,
    daily_limit bigint NOT NULL,
    online_enabled boolean DEFAULT true NOT NULL,
    issued_on date NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT cards_daily_limit_check CHECK ((daily_limit > 0)),
    CONSTRAINT cards_last_four_check CHECK ((last_four ~ '^[0-9]{4}$'::text)),
    CONSTRAINT cards_per_transaction_limit_check CHECK ((per_transaction_limit > 0)),
    CONSTRAINT cards_status_check CHECK ((status = ANY (ARRAY['active'::text, 'frozen'::text, 'cancelled'::text])))
);

--
-- Name: commands; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.commands (
    owner text NOT NULL,
    key text NOT NULL,
    command text NOT NULL,
    fingerprint text NOT NULL,
    result jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT commands_key_check CHECK (((length(key) >= 8) AND (length(key) <= 120)))
);

--
-- Name: confirmations; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.confirmations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    command text NOT NULL,
    input jsonb NOT NULL,
    summary text NOT NULL,
    requested_via text NOT NULL,
    staff_id uuid NOT NULL,
    session_id uuid,
    status text DEFAULT 'pending'::text NOT NULL,
    result jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    decided_at timestamp with time zone,
    CONSTRAINT confirmations_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'confirmed'::text, 'declined'::text, 'expired'::text, 'failed'::text])))
);

--
-- Name: counters; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.counters (
    owner text NOT NULL,
    name text NOT NULL,
    value bigint DEFAULT 0 NOT NULL
);

--
-- Name: customers; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.customers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    number text NOT NULL,
    name text NOT NULL,
    email text DEFAULT ''::text NOT NULL,
    phone text DEFAULT ''::text NOT NULL,
    address text DEFAULT ''::text NOT NULL,
    date_of_birth date,
    occupation text DEFAULT ''::text NOT NULL,
    monthly_income bigint DEFAULT 0 NOT NULL,
    kyc_status text DEFAULT 'pending'::text NOT NULL,
    kyc_note text DEFAULT ''::text NOT NULL,
    risk text DEFAULT 'standard'::text NOT NULL,
    is_seed boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT customers_kyc_status_check CHECK ((kyc_status = ANY (ARRAY['pending'::text, 'verified'::text, 'rejected'::text]))),
    CONSTRAINT customers_monthly_income_check CHECK ((monthly_income >= 0)),
    CONSTRAINT customers_risk_check CHECK ((risk = ANY (ARRAY['low'::text, 'standard'::text, 'high'::text])))
);

--
-- Name: disputes; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.disputes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    customer_id uuid NOT NULL,
    account_id uuid NOT NULL,
    entry_id bigint NOT NULL,
    amount bigint NOT NULL,
    reason text NOT NULL,
    detail text DEFAULT ''::text NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    provisional_entry_id bigint,
    resolution_entry_id bigint,
    resolution_note text DEFAULT ''::text NOT NULL,
    opened_on date NOT NULL,
    resolved_on date,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT disputes_amount_check CHECK ((amount > 0)),
    CONSTRAINT disputes_status_check CHECK ((status = ANY (ARRAY['open'::text, 'upheld'::text, 'rejected'::text])))
);

--
-- Name: growth_requests; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.growth_requests (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    kind text NOT NULL,
    title text NOT NULL,
    want text NOT NULL,
    evidence text DEFAULT ''::text NOT NULL,
    session_id uuid,
    staff_id uuid,
    via text DEFAULT 'chat'::text NOT NULL,
    status text DEFAULT 'requested'::text NOT NULL,
    status_note text DEFAULT ''::text NOT NULL,
    triage jsonb DEFAULT '{}'::jsonb NOT NULL,
    duplicate_of uuid,
    issue_number integer,
    issue_url text,
    pr_number integer,
    pr_url text,
    merge_sha text,
    told_at timestamp with time zone,
    synced_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    issue_filed_at timestamp with time zone,
    CONSTRAINT growth_requests_kind_check CHECK ((kind = ANY (ARRAY['feature'::text, 'bug'::text]))),
    CONSTRAINT growth_requests_status_check CHECK ((status = ANY (ARRAY['requested'::text, 'triaged'::text, 'refused'::text, 'duplicate'::text, 'issue'::text, 'pr'::text, 'merged'::text, 'live'::text, 'closed'::text])))
);

--
-- Name: holds; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.holds (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    account_id uuid NOT NULL,
    amount bigint NOT NULL,
    kind text NOT NULL,
    ref text DEFAULT ''::text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    placed_on date NOT NULL,
    expires_on date,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    ended_at timestamp with time zone,
    CONSTRAINT holds_amount_check CHECK ((amount > 0)),
    CONSTRAINT holds_kind_check CHECK ((kind = ANY (ARRAY['card'::text, 'review'::text, 'approval'::text]))),
    CONSTRAINT holds_status_check CHECK ((status = ANY (ARRAY['active'::text, 'captured'::text, 'released'::text, 'expired'::text])))
);

--
-- Name: journal_entries; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.journal_entries (
    id bigint NOT NULL,
    owner text NOT NULL,
    entry_date date NOT NULL,
    kind text NOT NULL,
    description text NOT NULL,
    ref jsonb DEFAULT '{}'::jsonb NOT NULL,
    reverses_entry_id bigint,
    staff_id uuid,
    via text DEFAULT 'system'::text NOT NULL,
    txid bigint DEFAULT txid_current() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: journal_entries_id_seq; Type: SEQUENCE; Schema: bank; Owner: -
--

ALTER TABLE bank.journal_entries ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME bank.journal_entries_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: loan_instalments; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.loan_instalments (
    loan_id uuid NOT NULL,
    owner text NOT NULL,
    n integer NOT NULL,
    due_on date NOT NULL,
    principal bigint NOT NULL,
    interest bigint NOT NULL,
    payment bigint NOT NULL,
    balance_after bigint NOT NULL,
    status text DEFAULT 'due'::text NOT NULL,
    paid_on date,
    entry_id bigint,
    CONSTRAINT loan_instalments_status_check CHECK ((status = ANY (ARRAY['due'::text, 'paid'::text, 'missed'::text])))
);

--
-- Name: loans; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.loans (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    customer_id uuid NOT NULL,
    number text NOT NULL,
    purpose text DEFAULT ''::text NOT NULL,
    principal bigint NOT NULL,
    rate_bps integer NOT NULL,
    term_months integer NOT NULL,
    monthly_payment bigint DEFAULT 0 NOT NULL,
    declared_income bigint NOT NULL,
    declared_expenses bigint NOT NULL,
    status text NOT NULL,
    decision jsonb DEFAULT '{}'::jsonb NOT NULL,
    loan_account_id uuid,
    disburse_account_id uuid NOT NULL,
    arrears bigint DEFAULT 0 NOT NULL,
    applied_on date NOT NULL,
    disbursed_on date,
    closed_on date,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT loans_arrears_check CHECK ((arrears >= 0)),
    CONSTRAINT loans_declared_expenses_check CHECK ((declared_expenses >= 0)),
    CONSTRAINT loans_declared_income_check CHECK ((declared_income >= 0)),
    CONSTRAINT loans_principal_check CHECK ((principal > 0)),
    CONSTRAINT loans_rate_bps_check CHECK (((rate_bps >= 0) AND (rate_bps <= 5000))),
    CONSTRAINT loans_status_check CHECK ((status = ANY (ARRAY['declined'::text, 'offered'::text, 'accepted'::text, 'active'::text, 'arrears'::text, 'closed'::text, 'withdrawn'::text]))),
    CONSTRAINT loans_term_months_check CHECK (((term_months >= 1) AND (term_months <= 120)))
);

--
-- Name: messages; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.messages (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    session_id uuid NOT NULL,
    owner text NOT NULL,
    role text NOT NULL,
    content text NOT NULL,
    parts jsonb DEFAULT '[]'::jsonb NOT NULL,
    model text,
    input_tokens integer,
    output_tokens integer,
    cost_usd numeric(12,6),
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT messages_role_check CHECK ((role = ANY (ARRAY['person'::text, 'teller'::text, 'system'::text])))
);

--
-- Name: notifications; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.notifications (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    customer_id uuid,
    kind text NOT NULL,
    title text NOT NULL,
    body text NOT NULL,
    delivered jsonb DEFAULT '[]'::jsonb NOT NULL,
    read_at timestamp with time zone,
    bank_time timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: outbox_id_seq; Type: SEQUENCE; Schema: bank; Owner: -
--

ALTER TABLE bank.outbox ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME bank.outbox_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: payees; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.payees (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    customer_id uuid NOT NULL,
    name text NOT NULL,
    kind text DEFAULT 'person'::text NOT NULL,
    bank_code text NOT NULL,
    account_number text NOT NULL,
    reference text DEFAULT ''::text NOT NULL,
    first_paid_on date,
    created_on date NOT NULL,
    removed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT payees_kind_check CHECK ((kind = ANY (ARRAY['person'::text, 'biller'::text])))
);

--
-- Name: payments; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.payments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    kind text NOT NULL,
    from_account_id uuid,
    to_account_id uuid,
    payee_id uuid,
    counterparty text DEFAULT ''::text NOT NULL,
    amount bigint NOT NULL,
    fee bigint DEFAULT 0 NOT NULL,
    reference text DEFAULT ''::text NOT NULL,
    status text NOT NULL,
    status_reason text DEFAULT ''::text NOT NULL,
    submitted_on date NOT NULL,
    settles_on date,
    settled_on date,
    hold_id uuid,
    entry_id bigint,
    settle_entry_id bigint,
    standing_order_id uuid,
    staff_id uuid,
    via text DEFAULT 'app'::text NOT NULL,
    bank_time timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT payments_amount_check CHECK ((amount > 0)),
    CONSTRAINT payments_fee_check CHECK ((fee >= 0)),
    CONSTRAINT payments_kind_check CHECK ((kind = ANY (ARRAY['internal'::text, 'external'::text, 'bill'::text, 'incoming'::text]))),
    CONSTRAINT payments_status_check CHECK ((status = ANY (ARRAY['held'::text, 'clearing'::text, 'settled'::text, 'returned'::text, 'rejected'::text, 'reversed'::text])))
);

--
-- Name: postings; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.postings (
    id bigint NOT NULL,
    entry_id bigint NOT NULL,
    owner text NOT NULL,
    account_id uuid NOT NULL,
    direction text NOT NULL,
    amount bigint NOT NULL,
    CONSTRAINT postings_amount_check CHECK (((amount > 0) AND (amount <= '1000000000000'::bigint))),
    CONSTRAINT postings_direction_check CHECK ((direction = ANY (ARRAY['D'::text, 'C'::text])))
);

--
-- Name: postings_id_seq; Type: SEQUENCE; Schema: bank; Owner: -
--

ALTER TABLE bank.postings ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME bank.postings_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: rate_hits; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.rate_hits (
    id bigint NOT NULL,
    owner text NOT NULL,
    visitor_hash text NOT NULL,
    kind text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: rate_hits_id_seq; Type: SEQUENCE; Schema: bank; Owner: -
--

ALTER TABLE bank.rate_hits ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME bank.rate_hits_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: rule_versions; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.rule_versions (
    owner text NOT NULL,
    rule_id text NOT NULL,
    version integer NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    params jsonb NOT NULL,
    note text DEFAULT ''::text NOT NULL,
    staff_id uuid,
    staff_name text DEFAULT ''::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: sessions; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    staff_id uuid NOT NULL,
    customer_id uuid,
    title text DEFAULT 'New conversation'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone
);

--
-- Name: staff; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.staff (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    key text NOT NULL,
    name text NOT NULL,
    title text NOT NULL,
    role text NOT NULL,
    initials text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT staff_role_check CHECK ((role = ANY (ARRAY['teller'::text, 'supervisor'::text, 'compliance'::text])))
);

--
-- Name: standing_orders; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.standing_orders (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    from_account_id uuid NOT NULL,
    to_account_id uuid,
    payee_id uuid,
    amount bigint NOT NULL,
    frequency text NOT NULL,
    next_run_on date NOT NULL,
    ends_on date,
    reference text DEFAULT ''::text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    runs integer DEFAULT 0 NOT NULL,
    last_result text DEFAULT ''::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT standing_orders_amount_check CHECK ((amount > 0)),
    CONSTRAINT standing_orders_check CHECK (((to_account_id IS NULL) <> (payee_id IS NULL))),
    CONSTRAINT standing_orders_frequency_check CHECK ((frequency = ANY (ARRAY['once'::text, 'weekly'::text, 'monthly'::text]))),
    CONSTRAINT standing_orders_status_check CHECK ((status = ANY (ARRAY['active'::text, 'ended'::text, 'cancelled'::text])))
);

--
-- Name: statements; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.statements (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    account_id uuid NOT NULL,
    period_start date NOT NULL,
    period_end date NOT NULL,
    body jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: workflow_runs; Type: TABLE; Schema: bank; Owner: -
--

CREATE TABLE bank.workflow_runs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    outbox_id bigint,
    kind text NOT NULL,
    subject text DEFAULT ''::text NOT NULL,
    run_id text,
    status text DEFAULT 'running'::text NOT NULL,
    wake_at timestamp with time zone,
    steps jsonb DEFAULT '[]'::jsonb NOT NULL,
    detail text DEFAULT ''::text NOT NULL,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    ended_at timestamp with time zone,
    CONSTRAINT workflow_runs_status_check CHECK ((status = ANY (ARRAY['running'::text, 'sleeping'::text, 'waiting'::text, 'completed'::text, 'failed'::text, 'cancelled'::text])))
);

--
-- Name: board_items; Type: TABLE; Schema: canvas; Owner: -
--

CREATE TABLE canvas.board_items (
    board_id uuid NOT NULL,
    view_id uuid NOT NULL,
    owner text NOT NULL,
    "position" integer NOT NULL,
    span integer DEFAULT 1 NOT NULL,
    CONSTRAINT board_items_position_check CHECK (("position" >= 0)),
    CONSTRAINT board_items_span_check CHECK ((span = ANY (ARRAY[1, 2])))
);

--
-- Name: boards; Type: TABLE; Schema: canvas; Owner: -
--

CREATE TABLE canvas.boards (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    name text NOT NULL,
    schedule_minutes integer,
    schedule_left integer DEFAULT 0 NOT NULL,
    schedule_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT boards_name_check CHECK (((char_length(name) >= 1) AND (char_length(name) <= 80))),
    CONSTRAINT boards_schedule_left_check CHECK ((schedule_left >= 0)),
    CONSTRAINT boards_schedule_minutes_check CHECK ((schedule_minutes >= 1))
);

--
-- Name: conversations; Type: TABLE; Schema: canvas; Owner: -
--

CREATE TABLE canvas.conversations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    title text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT conversations_title_check CHECK (((char_length(title) >= 1) AND (char_length(title) <= 120)))
);

--
-- Name: events; Type: TABLE; Schema: canvas; Owner: -
--

CREATE TABLE canvas.events (
    id bigint NOT NULL,
    owner text NOT NULL,
    conversation_id uuid,
    question_id uuid,
    view_id uuid,
    board_id uuid,
    actor_kind text NOT NULL,
    action text NOT NULL,
    summary text NOT NULL,
    detail jsonb DEFAULT '{}'::jsonb NOT NULL,
    model text,
    input_tokens integer,
    output_tokens integer,
    cost_usd numeric(12,6),
    ms integer,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT events_action_check CHECK ((action ~ '^[a-z_]+\.[a-z_]+$'::text)),
    CONSTRAINT events_actor_kind_check CHECK ((actor_kind = ANY (ARRAY['person'::text, 'analyst'::text, 'client'::text, 'system'::text]))),
    CONSTRAINT events_cost_usd_check CHECK ((cost_usd >= (0)::numeric)),
    CONSTRAINT events_input_tokens_check CHECK ((input_tokens >= 0)),
    CONSTRAINT events_ms_check CHECK ((ms >= 0)),
    CONSTRAINT events_output_tokens_check CHECK ((output_tokens >= 0))
);

--
-- Name: events_id_seq; Type: SEQUENCE; Schema: canvas; Owner: -
--

ALTER TABLE canvas.events ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME canvas.events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: messages; Type: TABLE; Schema: canvas; Owner: -
--

CREATE TABLE canvas.messages (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    conversation_id uuid NOT NULL,
    role text NOT NULL,
    content text NOT NULL,
    parts jsonb DEFAULT '[]'::jsonb NOT NULL,
    usage jsonb,
    sandbox_ms integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT messages_role_check CHECK ((role = ANY (ARRAY['person'::text, 'analyst'::text]))),
    CONSTRAINT messages_sandbox_ms_check CHECK ((sandbox_ms >= 0))
);

--
-- Name: rate_hits; Type: TABLE; Schema: canvas; Owner: -
--

CREATE TABLE canvas.rate_hits (
    id bigint NOT NULL,
    owner text NOT NULL,
    visitor_hash text NOT NULL,
    kind text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT rate_hits_kind_check CHECK ((kind = ANY (ARRAY['question'::text, 'run'::text, 'refresh'::text, 'upload'::text])))
);

--
-- Name: rate_hits_id_seq; Type: SEQUENCE; Schema: canvas; Owner: -
--

ALTER TABLE canvas.rate_hits ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME canvas.rate_hits_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: refreshes; Type: TABLE; Schema: canvas; Owner: -
--

CREATE TABLE canvas.refreshes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    board_id uuid NOT NULL,
    status text NOT NULL,
    trigger text NOT NULL,
    workflow_run_id text,
    report jsonb DEFAULT '[]'::jsonb NOT NULL,
    error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone,
    CONSTRAINT refreshes_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'completed'::text, 'failed'::text]))),
    CONSTRAINT refreshes_trigger_check CHECK ((trigger = ANY (ARRAY['manual'::text, 'schedule'::text])))
);

--
-- Name: rulebooks; Type: TABLE; Schema: canvas; Owner: -
--

CREATE TABLE canvas.rulebooks (
    owner text NOT NULL,
    version integer NOT NULL,
    rules jsonb NOT NULL,
    changed text[] DEFAULT '{}'::text[] NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT rulebooks_version_check CHECK ((version >= 1))
);

--
-- Name: sandbox_images; Type: TABLE; Schema: canvas; Owner: -
--

CREATE TABLE canvas.sandbox_images (
    key text NOT NULL,
    snapshot_id text,
    status text NOT NULL,
    claimed_at timestamp with time zone DEFAULT now() NOT NULL,
    built_at timestamp with time zone,
    CONSTRAINT sandbox_images_key_check CHECK (((char_length(key) >= 1) AND (char_length(key) <= 120))),
    CONSTRAINT sandbox_images_status_check CHECK ((status = ANY (ARRAY['building'::text, 'ready'::text])))
);

--
-- Name: uploads; Type: TABLE; Schema: canvas; Owner: -
--

CREATE TABLE canvas.uploads (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    name text NOT NULL,
    table_name text NOT NULL,
    format text NOT NULL,
    bytes bigint NOT NULL,
    storage_path text NOT NULL,
    status text NOT NULL,
    profile jsonb,
    error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT uploads_bytes_check CHECK ((bytes >= 0)),
    CONSTRAINT uploads_format_check CHECK ((format = ANY (ARRAY['csv'::text, 'parquet'::text]))),
    CONSTRAINT uploads_name_check CHECK (((char_length(name) >= 1) AND (char_length(name) <= 120))),
    CONSTRAINT uploads_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'ready'::text, 'failed'::text]))),
    CONSTRAINT uploads_table_name_check CHECK ((table_name ~ '^up_[a-z0-9_]{1,48}$'::text))
);

--
-- Name: views; Type: TABLE; Schema: canvas; Owner: -
--

CREATE TABLE canvas.views (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    conversation_id uuid,
    spec jsonb NOT NULL,
    params jsonb DEFAULT '{}'::jsonb NOT NULL,
    result jsonb NOT NULL,
    verification jsonb NOT NULL,
    findings jsonb DEFAULT '[]'::jsonb NOT NULL,
    status text NOT NULL,
    rulebook_version integer NOT NULL,
    work jsonb NOT NULL,
    guarded jsonb NOT NULL,
    revision integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT views_revision_check CHECK ((revision >= 1)),
    CONSTRAINT views_rulebook_version_check CHECK ((rulebook_version >= 0)),
    CONSTRAINT views_status_check CHECK ((status = ANY (ARRAY['verified'::text, 'flagged'::text])))
);

--
-- Name: workspaces; Type: TABLE; Schema: canvas; Owner: -
--

CREATE TABLE canvas.workspaces (
    owner text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT workspaces_owner_check CHECK (((char_length(owner) >= 1) AND (char_length(owner) <= 80)))
);

--
-- Name: case_files; Type: TABLE; Schema: casework; Owner: -
--

CREATE TABLE casework.case_files (
    slug text NOT NULL,
    scenario text NOT NULL,
    title text NOT NULL,
    summary text NOT NULL,
    as_of date NOT NULL,
    expected jsonb NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    split text DEFAULT 'train'::text NOT NULL,
    CONSTRAINT case_files_scenario_check CHECK ((scenario = ANY (ARRAY['pension_withdrawal'::text, 'employer_onboarding'::text, 'structure_review'::text, 'screening_review'::text]))),
    CONSTRAINT case_files_split_check CHECK ((split = ANY (ARRAY['train'::text, 'validation'::text, 'test'::text])))
);

--
-- Name: chat_turns; Type: TABLE; Schema: casework; Owner: -
--

CREATE TABLE casework.chat_turns (
    id bigint NOT NULL,
    session_id uuid NOT NULL,
    owner text,
    visitor_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: chat_turns_id_seq; Type: SEQUENCE; Schema: casework; Owner: -
--

ALTER TABLE casework.chat_turns ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME casework.chat_turns_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: documents; Type: TABLE; Schema: casework; Owner: -
--

CREATE TABLE casework.documents (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    case_file_slug text,
    session_id uuid,
    name text NOT NULL,
    media_type text NOT NULL,
    source_format text NOT NULL,
    storage_path text NOT NULL,
    page_paths text[] DEFAULT '{}'::text[] NOT NULL,
    size_bytes integer DEFAULT 0 NOT NULL,
    label_kind text,
    label jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT documents_check CHECK (((case_file_slug IS NULL) <> (session_id IS NULL))),
    CONSTRAINT documents_name_check CHECK (((char_length(name) >= 1) AND (char_length(name) <= 200))),
    CONSTRAINT documents_source_format_check CHECK ((source_format = ANY (ARRAY['pdf_digital'::text, 'pdf_scanned'::text, 'image'::text, 'csv'::text])))
);

--
-- Name: job_runs; Type: TABLE; Schema: casework; Owner: -
--

CREATE TABLE casework.job_runs (
    id bigint NOT NULL,
    run_id uuid NOT NULL,
    job text NOT NULL,
    "position" integer NOT NULL,
    status text NOT NULL,
    summary text,
    output jsonb,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone,
    CONSTRAINT job_runs_status_check CHECK ((status = ANY (ARRAY['running'::text, 'waiting'::text, 'done'::text, 'skipped'::text, 'failed'::text, 'stopped'::text])))
);

--
-- Name: job_runs_id_seq; Type: SEQUENCE; Schema: casework; Owner: -
--

ALTER TABLE casework.job_runs ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME casework.job_runs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: messages; Type: TABLE; Schema: casework; Owner: -
--

CREATE TABLE casework.messages (
    id bigint NOT NULL,
    session_id uuid NOT NULL,
    role text NOT NULL,
    text text NOT NULL,
    document_ids uuid[] DEFAULT '{}'::uuid[] NOT NULL,
    run_id uuid,
    tool_calls jsonb DEFAULT '[]'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT messages_role_check CHECK ((role = ANY (ARRAY['user'::text, 'specialist'::text])))
);

--
-- Name: messages_id_seq; Type: SEQUENCE; Schema: casework; Owner: -
--

ALTER TABLE casework.messages ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME casework.messages_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: model_calls; Type: TABLE; Schema: casework; Owner: -
--

CREATE TABLE casework.model_calls (
    id bigint NOT NULL,
    session_id uuid,
    run_id uuid,
    purpose text NOT NULL,
    model text NOT NULL,
    input_tokens integer DEFAULT 0 NOT NULL,
    output_tokens integer DEFAULT 0 NOT NULL,
    reasoning_tokens integer DEFAULT 0 NOT NULL,
    cached_input_tokens integer DEFAULT 0 NOT NULL,
    cost_usd numeric(12,6) DEFAULT 0 NOT NULL,
    latency_ms integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: model_calls_id_seq; Type: SEQUENCE; Schema: casework; Owner: -
--

ALTER TABLE casework.model_calls ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME casework.model_calls_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: model_settings; Type: TABLE; Schema: casework; Owner: -
--

CREATE TABLE casework.model_settings (
    purpose text NOT NULL,
    model text NOT NULL,
    reasoning text,
    temperature numeric(3,2),
    max_output_tokens integer,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT model_settings_max_output_tokens_check CHECK ((max_output_tokens > 0)),
    CONSTRAINT model_settings_reasoning_check CHECK ((reasoning = ANY (ARRAY['none'::text, 'minimal'::text, 'low'::text, 'medium'::text, 'high'::text]))),
    CONSTRAINT model_settings_temperature_check CHECK (((temperature >= (0)::numeric) AND (temperature <= (2)::numeric)))
);

--
-- Name: questions; Type: TABLE; Schema: casework; Owner: -
--

CREATE TABLE casework.questions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    run_id uuid NOT NULL,
    job text NOT NULL,
    token text NOT NULL,
    prompt text NOT NULL,
    wants jsonb NOT NULL,
    answer jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    answered_at timestamp with time zone
);

--
-- Name: runs; Type: TABLE; Schema: casework; Owner: -
--

CREATE TABLE casework.runs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    session_id uuid,
    pipeline text,
    jobs text[] NOT NULL,
    document_ids uuid[] DEFAULT '{}'::uuid[] NOT NULL,
    status text DEFAULT 'queued'::text NOT NULL,
    workflow_run_id text,
    state jsonb,
    recommendation text,
    error text,
    visitor_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    CONSTRAINT runs_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'waiting'::text, 'completed'::text, 'failed'::text, 'stopped'::text])))
);

--
-- Name: sessions; Type: TABLE; Schema: casework; Owner: -
--

CREATE TABLE casework.sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    visitor_hash text NOT NULL,
    model_overrides jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone DEFAULT (now() + '30 days'::interval) NOT NULL,
    title text,
    last_active_at timestamp with time zone DEFAULT now() NOT NULL,
    owner text
);

--
-- Name: builds; Type: TABLE; Schema: client_manager; Owner: -
--

CREATE TABLE client_manager.builds (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    client_id uuid NOT NULL,
    workflow_run_id text,
    trigger text NOT NULL,
    status text DEFAULT 'queued'::text NOT NULL,
    stats jsonb,
    error text,
    visitor_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone,
    CONSTRAINT builds_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'completed'::text, 'failed'::text, 'stopped'::text]))),
    CONSTRAINT builds_trigger_check CHECK ((trigger = ANY (ARRAY['intake'::text, 'addition'::text])))
);

--
-- Name: clients; Type: TABLE; Schema: client_manager; Owner: -
--

CREATE TABLE client_manager.clients (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    session_id uuid,
    is_sample boolean DEFAULT false NOT NULL,
    name text NOT NULL,
    status text DEFAULT 'building'::text NOT NULL,
    persona jsonb,
    portrait_path text,
    portrait_source text,
    visitor_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone DEFAULT (now() + '30 days'::interval) NOT NULL,
    owner text,
    deleted_at timestamp with time zone,
    CONSTRAINT clients_name_check CHECK (((char_length(name) >= 1) AND (char_length(name) <= 120))),
    CONSTRAINT clients_portrait_source_check CHECK ((portrait_source = ANY (ARRAY['generated'::text, 'uploaded'::text]))),
    CONSTRAINT clients_status_check CHECK ((status = ANY (ARRAY['building'::text, 'ready'::text, 'failed'::text])))
);

--
-- Name: edges; Type: TABLE; Schema: client_manager; Owner: -
--

CREATE TABLE client_manager.edges (
    id bigint NOT NULL,
    client_id uuid NOT NULL,
    source_id bigint NOT NULL,
    target_id bigint NOT NULL,
    relation text NOT NULL,
    label text NOT NULL,
    confidence real DEFAULT 0.5 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT edges_check CHECK ((source_id <> target_id)),
    CONSTRAINT edges_relation_check CHECK ((relation ~ '^[A-Z0-9_]+$'::text))
);

--
-- Name: edges_id_seq; Type: SEQUENCE; Schema: client_manager; Owner: -
--

ALTER TABLE client_manager.edges ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME client_manager.edges_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: evidence; Type: TABLE; Schema: client_manager; Owner: -
--

CREATE TABLE client_manager.evidence (
    id bigint NOT NULL,
    client_id uuid NOT NULL,
    node_id bigint,
    edge_id bigint,
    source_id uuid NOT NULL,
    quote text DEFAULT ''::text NOT NULL,
    CONSTRAINT evidence_check CHECK (((node_id IS NULL) <> (edge_id IS NULL)))
);

--
-- Name: evidence_id_seq; Type: SEQUENCE; Schema: client_manager; Owner: -
--

ALTER TABLE client_manager.evidence ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME client_manager.evidence_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: messages; Type: TABLE; Schema: client_manager; Owner: -
--

CREATE TABLE client_manager.messages (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    client_id uuid,
    session_id uuid,
    role text NOT NULL,
    mode text NOT NULL,
    content text NOT NULL,
    traversal jsonb,
    build_id uuid,
    visitor_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    thread_id uuid,
    proposal jsonb,
    owner text,
    CONSTRAINT messages_mode_check CHECK ((mode = ANY (ARRAY['ask'::text, 'add'::text, 'build'::text, 'research'::text]))),
    CONSTRAINT messages_role_check CHECK ((role = ANY (ARRAY['user'::text, 'assistant'::text])))
);

--
-- Name: model_calls; Type: TABLE; Schema: client_manager; Owner: -
--

CREATE TABLE client_manager.model_calls (
    id bigint NOT NULL,
    client_id uuid,
    build_id uuid,
    purpose text NOT NULL,
    model text NOT NULL,
    input_tokens integer DEFAULT 0 NOT NULL,
    output_tokens integer DEFAULT 0 NOT NULL,
    cost_usd numeric(12,6),
    latency_ms integer DEFAULT 0 NOT NULL,
    visitor_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    owner text
);

--
-- Name: model_calls_id_seq; Type: SEQUENCE; Schema: client_manager; Owner: -
--

ALTER TABLE client_manager.model_calls ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME client_manager.model_calls_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: nodes; Type: TABLE; Schema: client_manager; Owner: -
--

CREATE TABLE client_manager.nodes (
    id bigint NOT NULL,
    client_id uuid NOT NULL,
    key text NOT NULL,
    label text NOT NULL,
    type text NOT NULL,
    category text NOT NULL,
    summary text DEFAULT ''::text NOT NULL,
    attributes jsonb DEFAULT '{}'::jsonb NOT NULL,
    confidence real DEFAULT 0.5 NOT NULL,
    is_root boolean DEFAULT false NOT NULL,
    embedding extensions.vector(768),
    search tsvector GENERATED ALWAYS AS (((setweight(to_tsvector('english'::regconfig, label), 'A'::"char") || setweight(to_tsvector('english'::regconfig, summary), 'B'::"char")) || jsonb_to_tsvector('english'::regconfig, attributes, '["string"]'::jsonb))) STORED,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT nodes_category_check CHECK ((category ~ '^[a-z]+\.[a-z_]+$'::text))
);

--
-- Name: nodes_id_seq; Type: SEQUENCE; Schema: client_manager; Owner: -
--

ALTER TABLE client_manager.nodes ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME client_manager.nodes_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: repairs; Type: TABLE; Schema: client_manager; Owner: -
--

CREATE TABLE client_manager.repairs (
    id bigint NOT NULL,
    build_id uuid NOT NULL,
    round integer NOT NULL,
    by text NOT NULL,
    op text NOT NULL,
    detail jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT repairs_by_check CHECK ((by = ANY (ARRAY['check'::text, 'critic'::text])))
);

--
-- Name: repairs_id_seq; Type: SEQUENCE; Schema: client_manager; Owner: -
--

ALTER TABLE client_manager.repairs ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME client_manager.repairs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: sources; Type: TABLE; Schema: client_manager; Owner: -
--

CREATE TABLE client_manager.sources (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    client_id uuid NOT NULL,
    build_id uuid,
    kind text NOT NULL,
    name text NOT NULL,
    media_type text NOT NULL,
    storage_path text,
    byte_size integer DEFAULT 0 NOT NULL,
    text text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT sources_kind_check CHECK ((kind = ANY (ARRAY['note'::text, 'pdf'::text, 'image'::text, 'sheet'::text, 'doc'::text, 'text'::text, 'web'::text])))
);

--
-- Name: threads; Type: TABLE; Schema: client_manager; Owner: -
--

CREATE TABLE client_manager.threads (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    session_id uuid,
    client_id uuid,
    title text DEFAULT 'New chat'::text NOT NULL,
    visitor_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    owner text,
    deleted_at timestamp with time zone,
    CONSTRAINT threads_title_check CHECK (((char_length(title) >= 1) AND (char_length(title) <= 120)))
);

--
-- Name: audit_events; Type: TABLE; Schema: document_compliance; Owner: -
--

CREATE TABLE document_compliance.audit_events (
    id bigint NOT NULL,
    owner text NOT NULL,
    run_id uuid,
    actor_kind text NOT NULL,
    actor_label text NOT NULL,
    action text NOT NULL,
    summary text NOT NULL,
    details jsonb DEFAULT '{}'::jsonb NOT NULL,
    model text,
    input_tokens integer,
    output_tokens integer,
    cost_usd numeric(12,6),
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT audit_events_action_check CHECK ((action = ANY (ARRAY['run.started'::text, 'document.read'::text, 'run.finished'::text, 'run.failed'::text, 'rule.saved'::text, 'rule.restored'::text, 'run.reevaluated'::text, 'finding.reviewed'::text]))),
    CONSTRAINT audit_events_actor_kind_check CHECK ((actor_kind = ANY (ARRAY['person'::text, 'model'::text, 'system'::text]))),
    CONSTRAINT audit_events_actor_label_check CHECK (((char_length(actor_label) >= 1) AND (char_length(actor_label) <= 120))),
    CONSTRAINT audit_events_cost_usd_check CHECK ((cost_usd >= (0)::numeric)),
    CONSTRAINT audit_events_input_tokens_check CHECK ((input_tokens >= 0)),
    CONSTRAINT audit_events_output_tokens_check CHECK ((output_tokens >= 0)),
    CONSTRAINT audit_events_summary_check CHECK (((char_length(summary) >= 1) AND (char_length(summary) <= 500)))
);

--
-- Name: audit_events_id_seq; Type: SEQUENCE; Schema: document_compliance; Owner: -
--

ALTER TABLE document_compliance.audit_events ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME document_compliance.audit_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: audit_trails; Type: TABLE; Schema: document_compliance; Owner: -
--

CREATE TABLE document_compliance.audit_trails (
    owner text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT audit_trails_owner_check CHECK (((char_length(owner) >= 1) AND (char_length(owner) <= 80)))
);

--
-- Name: documents; Type: TABLE; Schema: document_compliance; Owner: -
--

CREATE TABLE document_compliance.documents (
    id bigint NOT NULL,
    run_id uuid NOT NULL,
    kind text NOT NULL,
    storage_path text NOT NULL,
    media_type text NOT NULL,
    source_format text NOT NULL,
    parser text NOT NULL,
    page_count integer NOT NULL,
    model text,
    provider text,
    input_tokens integer,
    output_tokens integer,
    reasoning_tokens integer,
    cached_input_tokens integer,
    cost_usd numeric(12,6),
    parse_ms integer,
    read_ms integer,
    raw_output jsonb,
    CONSTRAINT documents_cached_input_tokens_check CHECK ((cached_input_tokens >= 0)),
    CONSTRAINT documents_cost_usd_check CHECK ((cost_usd >= (0)::numeric)),
    CONSTRAINT documents_input_tokens_check CHECK ((input_tokens >= 0)),
    CONSTRAINT documents_kind_check CHECK ((kind = ANY (ARRAY['identity_document'::text, 'proof_of_address'::text, 'certified_copy'::text]))),
    CONSTRAINT documents_output_tokens_check CHECK ((output_tokens >= 0)),
    CONSTRAINT documents_page_count_check CHECK ((page_count > 0)),
    CONSTRAINT documents_parse_ms_check CHECK ((parse_ms >= 0)),
    CONSTRAINT documents_parser_check CHECK ((parser = ANY (ARRAY['paddleocr'::text, 'opendataloader_pdf'::text, 'tesseract'::text, 'pdfjs'::text]))),
    CONSTRAINT documents_read_ms_check CHECK ((read_ms >= 0)),
    CONSTRAINT documents_reasoning_tokens_check CHECK ((reasoning_tokens >= 0)),
    CONSTRAINT documents_source_format_check CHECK ((source_format = ANY (ARRAY['image'::text, 'pdf_digital'::text, 'pdf_scanned'::text])))
);

--
-- Name: documents_id_seq; Type: SEQUENCE; Schema: document_compliance; Owner: -
--

ALTER TABLE document_compliance.documents ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME document_compliance.documents_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: evaluations; Type: TABLE; Schema: document_compliance; Owner: -
--

CREATE TABLE document_compliance.evaluations (
    id bigint NOT NULL,
    run_id uuid NOT NULL,
    number integer NOT NULL,
    rules_applied jsonb NOT NULL,
    findings jsonb NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT evaluations_created_by_check CHECK (((char_length(created_by) >= 1) AND (char_length(created_by) <= 120))),
    CONSTRAINT evaluations_number_check CHECK ((number > 1))
);

--
-- Name: evaluations_id_seq; Type: SEQUENCE; Schema: document_compliance; Owner: -
--

ALTER TABLE document_compliance.evaluations ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME document_compliance.evaluations_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: extracted_field_spans; Type: TABLE; Schema: document_compliance; Owner: -
--

CREATE TABLE document_compliance.extracted_field_spans (
    extracted_field_id bigint NOT NULL,
    span_id bigint NOT NULL
);

--
-- Name: extracted_fields; Type: TABLE; Schema: document_compliance; Owner: -
--

CREATE TABLE document_compliance.extracted_fields (
    id bigint NOT NULL,
    document_id bigint NOT NULL,
    name text NOT NULL,
    value text NOT NULL,
    normalized_value text,
    confidence real,
    verified boolean NOT NULL,
    CONSTRAINT extracted_fields_confidence_check CHECK (((confidence >= (0)::double precision) AND (confidence <= (1)::double precision)))
);

--
-- Name: extracted_fields_id_seq; Type: SEQUENCE; Schema: document_compliance; Owner: -
--

ALTER TABLE document_compliance.extracted_fields ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME document_compliance.extracted_fields_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: finding_evidence; Type: TABLE; Schema: document_compliance; Owner: -
--

CREATE TABLE document_compliance.finding_evidence (
    id bigint NOT NULL,
    finding_id bigint NOT NULL,
    document_id bigint NOT NULL,
    extracted_field_id bigint,
    span_id bigint
);

--
-- Name: finding_evidence_id_seq; Type: SEQUENCE; Schema: document_compliance; Owner: -
--

ALTER TABLE document_compliance.finding_evidence ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME document_compliance.finding_evidence_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: finding_reviews; Type: TABLE; Schema: document_compliance; Owner: -
--

CREATE TABLE document_compliance.finding_reviews (
    id bigint NOT NULL,
    run_id uuid NOT NULL,
    evaluation integer NOT NULL,
    requirement_id text NOT NULL,
    finding_outcome text NOT NULL,
    outcome text NOT NULL,
    note text NOT NULL,
    reviewer text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT finding_reviews_evaluation_check CHECK ((evaluation > 0)),
    CONSTRAINT finding_reviews_finding_outcome_check CHECK ((finding_outcome = ANY (ARRAY['pass'::text, 'fail'::text, 'needs_review'::text]))),
    CONSTRAINT finding_reviews_note_check CHECK (((char_length(note) >= 3) AND (char_length(note) <= 1000))),
    CONSTRAINT finding_reviews_outcome_check CHECK ((outcome = ANY (ARRAY['pass'::text, 'fail'::text]))),
    CONSTRAINT finding_reviews_requirement_id_check CHECK (((char_length(requirement_id) >= 1) AND (char_length(requirement_id) <= 64))),
    CONSTRAINT finding_reviews_reviewer_check CHECK (((char_length(reviewer) >= 1) AND (char_length(reviewer) <= 120)))
);

--
-- Name: finding_reviews_id_seq; Type: SEQUENCE; Schema: document_compliance; Owner: -
--

ALTER TABLE document_compliance.finding_reviews ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME document_compliance.finding_reviews_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: findings; Type: TABLE; Schema: document_compliance; Owner: -
--

CREATE TABLE document_compliance.findings (
    id bigint NOT NULL,
    run_id uuid NOT NULL,
    requirement_id text NOT NULL,
    outcome text NOT NULL,
    reason text NOT NULL,
    CONSTRAINT findings_outcome_check CHECK ((outcome = ANY (ARRAY['pass'::text, 'fail'::text, 'needs_review'::text])))
);

--
-- Name: findings_id_seq; Type: SEQUENCE; Schema: document_compliance; Owner: -
--

ALTER TABLE document_compliance.findings ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME document_compliance.findings_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: prescreen_runs; Type: TABLE; Schema: document_compliance; Owner: -
--

CREATE TABLE document_compliance.prescreen_runs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    pack_slug text NOT NULL,
    rulebook_id text NOT NULL,
    rulebook_version text NOT NULL,
    client_declaration jsonb NOT NULL,
    status text DEFAULT 'queued'::text NOT NULL,
    model text,
    error text,
    visitor_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    expires_at timestamp with time zone DEFAULT (now() + '30 days'::interval) NOT NULL,
    workflow_run_id text,
    session_id text,
    owner text,
    rules_applied jsonb,
    CONSTRAINT prescreen_runs_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'parsing'::text, 'extracting'::text, 'evaluating'::text, 'completed'::text, 'failed'::text])))
);

--
-- Name: rule_versions; Type: TABLE; Schema: document_compliance; Owner: -
--

CREATE TABLE document_compliance.rule_versions (
    id bigint NOT NULL,
    owner text NOT NULL,
    rule_id text NOT NULL,
    version integer NOT NULL,
    enabled boolean NOT NULL,
    params jsonb DEFAULT '{}'::jsonb NOT NULL,
    restored_from integer,
    saved_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT rule_versions_owner_check CHECK (((char_length(owner) >= 1) AND (char_length(owner) <= 80))),
    CONSTRAINT rule_versions_restored_from_check CHECK ((restored_from >= 0)),
    CONSTRAINT rule_versions_rule_id_check CHECK (((char_length(rule_id) >= 1) AND (char_length(rule_id) <= 64))),
    CONSTRAINT rule_versions_saved_by_check CHECK (((char_length(saved_by) >= 1) AND (char_length(saved_by) <= 120))),
    CONSTRAINT rule_versions_version_check CHECK ((version > 0))
);

--
-- Name: rule_versions_id_seq; Type: SEQUENCE; Schema: document_compliance; Owner: -
--

ALTER TABLE document_compliance.rule_versions ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME document_compliance.rule_versions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: spans; Type: TABLE; Schema: document_compliance; Owner: -
--

CREATE TABLE document_compliance.spans (
    id bigint NOT NULL,
    document_id bigint NOT NULL,
    ref text NOT NULL,
    page integer NOT NULL,
    text text NOT NULL,
    granularity text NOT NULL,
    x0 real NOT NULL,
    y0 real NOT NULL,
    x1 real NOT NULL,
    y1 real NOT NULL,
    confidence real,
    CONSTRAINT spans_check CHECK (((x0 <= x1) AND (y0 <= y1))),
    CONSTRAINT spans_confidence_check CHECK (((confidence >= (0)::double precision) AND (confidence <= (1)::double precision))),
    CONSTRAINT spans_granularity_check CHECK ((granularity = ANY (ARRAY['word'::text, 'line'::text, 'element'::text]))),
    CONSTRAINT spans_page_check CHECK ((page > 0)),
    CONSTRAINT spans_x0_check CHECK (((x0 >= (0)::double precision) AND (x0 <= (1)::double precision))),
    CONSTRAINT spans_x1_check CHECK (((x1 >= (0)::double precision) AND (x1 <= (1)::double precision))),
    CONSTRAINT spans_y0_check CHECK (((y0 >= (0)::double precision) AND (y0 <= (1)::double precision))),
    CONSTRAINT spans_y1_check CHECK (((y1 >= (0)::double precision) AND (y1 <= (1)::double precision)))
);

--
-- Name: spans_id_seq; Type: SEQUENCE; Schema: document_compliance; Owner: -
--

ALTER TABLE document_compliance.spans ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME document_compliance.spans_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: rate_hits; Type: TABLE; Schema: floorwalk; Owner: -
--

CREATE TABLE floorwalk.rate_hits (
    id bigint NOT NULL,
    visitor_hash text NOT NULL,
    kind text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT rate_hits_kind_check CHECK ((kind = ANY (ARRAY['walk'::text, 'ask'::text, 'upload'::text])))
);

--
-- Name: rate_hits_id_seq; Type: SEQUENCE; Schema: floorwalk; Owner: -
--

ALTER TABLE floorwalk.rate_hits ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME floorwalk.rate_hits_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: approvals; Type: TABLE; Schema: harness; Owner: -
--

CREATE TABLE harness.approvals (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    run_id uuid NOT NULL,
    owner text NOT NULL,
    kind text NOT NULL,
    risk text NOT NULL,
    title text NOT NULL,
    draft jsonb DEFAULT '{}'::jsonb NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    hook_token text,
    requested_at timestamp with time zone DEFAULT now() NOT NULL,
    decided_by uuid,
    decided_at timestamp with time zone,
    note text,
    CONSTRAINT approvals_check CHECK (((status = ANY (ARRAY['approved'::text, 'returned'::text])) = (decided_by IS NOT NULL))),
    CONSTRAINT approvals_note_check CHECK ((char_length(note) <= 1000)),
    CONSTRAINT approvals_risk_check CHECK ((risk = ANY (ARRAY['low'::text, 'high'::text]))),
    CONSTRAINT approvals_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'approved'::text, 'returned'::text, 'expired'::text])))
);

--
-- Name: audit_events; Type: TABLE; Schema: harness; Owner: -
--

CREATE TABLE harness.audit_events (
    id bigint NOT NULL,
    owner text NOT NULL,
    session_id uuid,
    run_id uuid,
    actor_kind text NOT NULL,
    staff_id uuid,
    actor_label text NOT NULL,
    action text NOT NULL,
    target_kind text,
    target_id text,
    summary text NOT NULL,
    detail jsonb DEFAULT '{}'::jsonb NOT NULL,
    model text,
    input_tokens integer,
    output_tokens integer,
    cost_usd numeric(12,6),
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT audit_events_action_check CHECK ((action ~ '^[a-z_]+\.[a-z_]+$'::text)),
    CONSTRAINT audit_events_actor_kind_check CHECK ((actor_kind = ANY (ARRAY['staff'::text, 'agent'::text, 'system'::text]))),
    CONSTRAINT audit_events_check CHECK (((actor_kind = 'staff'::text) = (staff_id IS NOT NULL))),
    CONSTRAINT audit_events_cost_usd_check CHECK ((cost_usd >= (0)::numeric)),
    CONSTRAINT audit_events_input_tokens_check CHECK ((input_tokens >= 0)),
    CONSTRAINT audit_events_output_tokens_check CHECK ((output_tokens >= 0))
);

--
-- Name: audit_events_id_seq; Type: SEQUENCE; Schema: harness; Owner: -
--

ALTER TABLE harness.audit_events ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME harness.audit_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: conflicts; Type: TABLE; Schema: harness; Owner: -
--

CREATE TABLE harness.conflicts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    new_passage_id bigint NOT NULL,
    old_passage_id bigint NOT NULL,
    summary text NOT NULL,
    proposal text NOT NULL,
    reasoning text,
    status text DEFAULT 'open'::text NOT NULL,
    resolution text,
    decided_by uuid,
    decided_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT conflicts_check CHECK ((new_passage_id <> old_passage_id)),
    CONSTRAINT conflicts_check1 CHECK (((status = 'resolved'::text) = (resolution IS NOT NULL))),
    CONSTRAINT conflicts_proposal_check CHECK ((proposal = ANY (ARRAY['supersede'::text, 'keep_both'::text, 'set_aside'::text]))),
    CONSTRAINT conflicts_resolution_check CHECK ((resolution = ANY (ARRAY['supersede'::text, 'keep_both'::text, 'set_aside'::text]))),
    CONSTRAINT conflicts_status_check CHECK ((status = ANY (ARRAY['open'::text, 'resolved'::text])))
);

--
-- Name: employers; Type: TABLE; Schema: harness; Owner: -
--

CREATE TABLE harness.employers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    joined_on date,
    contact_email text,
    CONSTRAINT employers_code_check CHECK (((char_length(code) >= 1) AND (char_length(code) <= 20))),
    CONSTRAINT employers_name_check CHECK (((char_length(name) >= 1) AND (char_length(name) <= 160))),
    CONSTRAINT employers_status_check CHECK ((status = ANY (ARRAY['active'::text, 'delinquent'::text, 'suspended'::text, 'closed'::text])))
);

--
-- Name: findings; Type: TABLE; Schema: harness; Owner: -
--

CREATE TABLE harness.findings (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    run_id uuid NOT NULL,
    owner text NOT NULL,
    rule_id text NOT NULL,
    rule_version integer NOT NULL,
    step_id text NOT NULL,
    met boolean NOT NULL,
    outcome text NOT NULL,
    summary text NOT NULL,
    compared jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT findings_outcome_check CHECK ((outcome = ANY (ARRAY['block'::text, 'refer'::text, 'warn'::text]))),
    CONSTRAINT findings_rule_version_check CHECK ((rule_version >= 0))
);

--
-- Name: member_requests; Type: TABLE; Schema: harness; Owner: -
--

CREATE TABLE harness.member_requests (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    member_id uuid NOT NULL,
    kind text NOT NULL,
    received_on date NOT NULL,
    status text DEFAULT 'received'::text NOT NULL,
    amount_kyd numeric(14,2),
    details jsonb DEFAULT '{}'::jsonb NOT NULL,
    run_id uuid,
    CONSTRAINT member_requests_amount_kyd_check CHECK ((amount_kyd >= (0)::numeric)),
    CONSTRAINT member_requests_kind_check CHECK ((kind = ANY (ARRAY['transfer_out'::text, 'cessation_of_residence'::text, 'property'::text, 'retirement'::text, 'death'::text]))),
    CONSTRAINT member_requests_status_check CHECK ((status = ANY (ARRAY['received'::text, 'in_review'::text, 'approved'::text, 'returned'::text, 'paid'::text, 'closed'::text])))
);

--
-- Name: members; Type: TABLE; Schema: harness; Owner: -
--

CREATE TABLE harness.members (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    employer_id uuid,
    member_no text NOT NULL,
    full_name text NOT NULL,
    date_of_birth date,
    nationality text,
    caymanian boolean DEFAULT false NOT NULL,
    residency_status text,
    left_cayman_on date,
    employment_ended_on date,
    last_contribution_on date,
    balance_kyd numeric(14,2) DEFAULT 0 NOT NULL,
    vested boolean DEFAULT true NOT NULL,
    email text,
    address text,
    status text DEFAULT 'active'::text NOT NULL,
    started_work_on date,
    CONSTRAINT members_balance_kyd_check CHECK ((balance_kyd >= (0)::numeric)),
    CONSTRAINT members_full_name_check CHECK (((char_length(full_name) >= 1) AND (char_length(full_name) <= 160))),
    CONSTRAINT members_member_no_check CHECK (((char_length(member_no) >= 1) AND (char_length(member_no) <= 20))),
    CONSTRAINT members_status_check CHECK ((status = ANY (ARRAY['active'::text, 'inactive'::text, 'deferred'::text, 'retired'::text, 'deceased'::text, 'closed'::text])))
);

--
-- Name: messages; Type: TABLE; Schema: harness; Owner: -
--

CREATE TABLE harness.messages (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    session_id uuid NOT NULL,
    owner text NOT NULL,
    role text NOT NULL,
    staff_id uuid,
    content text DEFAULT ''::text NOT NULL,
    parts jsonb DEFAULT '[]'::jsonb NOT NULL,
    model text,
    input_tokens integer,
    output_tokens integer,
    cost_usd numeric(12,6),
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT messages_check CHECK (((role = 'staff'::text) = (staff_id IS NOT NULL))),
    CONSTRAINT messages_cost_usd_check CHECK ((cost_usd >= (0)::numeric)),
    CONSTRAINT messages_input_tokens_check CHECK ((input_tokens >= 0)),
    CONSTRAINT messages_output_tokens_check CHECK ((output_tokens >= 0)),
    CONSTRAINT messages_role_check CHECK ((role = ANY (ARRAY['staff'::text, 'agent'::text])))
);

--
-- Name: passages; Type: TABLE; Schema: harness; Owner: -
--

CREATE TABLE harness.passages (
    id bigint NOT NULL,
    source_id uuid NOT NULL,
    owner text NOT NULL,
    ordinal integer NOT NULL,
    heading text,
    body text NOT NULL,
    embedding extensions.vector(768),
    search tsvector GENERATED ALWAYS AS (to_tsvector('english'::regconfig, ((COALESCE(heading, ''::text) || ' '::text) || body))) STORED,
    superseded_by bigint,
    superseded_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT passages_body_check CHECK (((char_length(body) >= 1) AND (char_length(body) <= 8000))),
    CONSTRAINT passages_check CHECK (((superseded_by IS NULL) OR (superseded_by <> id))),
    CONSTRAINT passages_ordinal_check CHECK ((ordinal >= 0))
);

--
-- Name: passages_id_seq; Type: SEQUENCE; Schema: harness; Owner: -
--

ALTER TABLE harness.passages ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME harness.passages_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: rate_hits; Type: TABLE; Schema: harness; Owner: -
--

CREATE TABLE harness.rate_hits (
    id bigint NOT NULL,
    owner text NOT NULL,
    visitor_hash text NOT NULL,
    kind text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT rate_hits_kind_check CHECK ((kind = ANY (ARRAY['message'::text, 'run'::text, 'source'::text, 'sandbox_command'::text, 'search'::text])))
);

--
-- Name: rate_hits_id_seq; Type: SEQUENCE; Schema: harness; Owner: -
--

ALTER TABLE harness.rate_hits ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME harness.rate_hits_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: remittances; Type: TABLE; Schema: harness; Owner: -
--

CREATE TABLE harness.remittances (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    employer_id uuid NOT NULL,
    period date NOT NULL,
    amount_kyd numeric(14,2) NOT NULL,
    received_on date NOT NULL,
    reference text,
    CONSTRAINT remittances_amount_kyd_check CHECK ((amount_kyd >= (0)::numeric)),
    CONSTRAINT remittances_period_check CHECK ((EXTRACT(day FROM period) = (1)::numeric))
);

--
-- Name: rule_versions; Type: TABLE; Schema: harness; Owner: -
--

CREATE TABLE harness.rule_versions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    rule_id text NOT NULL,
    version integer NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    params jsonb DEFAULT '{}'::jsonb NOT NULL,
    outcome text NOT NULL,
    effective_from date NOT NULL,
    saved_by uuid NOT NULL,
    note text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT rule_versions_note_check CHECK ((char_length(note) <= 500)),
    CONSTRAINT rule_versions_outcome_check CHECK ((outcome = ANY (ARRAY['block'::text, 'refer'::text, 'warn'::text]))),
    CONSTRAINT rule_versions_params_check CHECK ((jsonb_typeof(params) = 'object'::text)),
    CONSTRAINT rule_versions_rule_id_check CHECK (((char_length(rule_id) >= 1) AND (char_length(rule_id) <= 80))),
    CONSTRAINT rule_versions_version_check CHECK ((version >= 1))
);

--
-- Name: run_steps; Type: TABLE; Schema: harness; Owner: -
--

CREATE TABLE harness.run_steps (
    run_id uuid NOT NULL,
    step_id text NOT NULL,
    owner text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    started_at timestamp with time zone,
    finished_at timestamp with time zone,
    output jsonb,
    error text,
    model text,
    input_tokens integer,
    output_tokens integer,
    cost_usd numeric(12,6),
    CONSTRAINT run_steps_cost_usd_check CHECK ((cost_usd >= (0)::numeric)),
    CONSTRAINT run_steps_input_tokens_check CHECK ((input_tokens >= 0)),
    CONSTRAINT run_steps_output_tokens_check CHECK ((output_tokens >= 0)),
    CONSTRAINT run_steps_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'running'::text, 'done'::text, 'failed'::text, 'skipped'::text])))
);

--
-- Name: runs; Type: TABLE; Schema: harness; Owner: -
--

CREATE TABLE harness.runs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    session_id uuid,
    pipeline_id text NOT NULL,
    workflow_run_id text,
    status text DEFAULT 'queued'::text NOT NULL,
    input jsonb DEFAULT '{}'::jsonb NOT NULL,
    result jsonb,
    rule_versions jsonb DEFAULT '{}'::jsonb NOT NULL,
    started_by uuid NOT NULL,
    started_via text NOT NULL,
    error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone,
    CONSTRAINT runs_pipeline_id_check CHECK ((pipeline_id = ANY (ARRAY['member_request'::text, 'contribution_processing'::text, 'delinquency_report'::text]))),
    CONSTRAINT runs_rule_versions_check CHECK ((jsonb_typeof(rule_versions) = 'object'::text)),
    CONSTRAINT runs_started_via_check CHECK ((started_via = ANY (ARRAY['chat'::text, 'mcp'::text, 'app'::text, 'demo'::text]))),
    CONSTRAINT runs_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'waiting_approval'::text, 'completed'::text, 'returned'::text, 'failed'::text, 'stopped'::text])))
);

--
-- Name: sandboxes; Type: TABLE; Schema: harness; Owner: -
--

CREATE TABLE harness.sandboxes (
    session_id uuid NOT NULL,
    owner text NOT NULL,
    container text NOT NULL,
    status text DEFAULT 'starting'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_used_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT sandboxes_status_check CHECK ((status = ANY (ARRAY['starting'::text, 'ready'::text, 'stopped'::text])))
);

--
-- Name: schedule_lines; Type: TABLE; Schema: harness; Owner: -
--

CREATE TABLE harness.schedule_lines (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    schedule_id uuid NOT NULL,
    owner text NOT NULL,
    member_no text NOT NULL,
    member_name text NOT NULL,
    earnings_kyd numeric(14,2) NOT NULL,
    employee_kyd numeric(14,2) NOT NULL,
    employer_kyd numeric(14,2) NOT NULL,
    voluntary_kyd numeric(14,2) DEFAULT 0 NOT NULL,
    CONSTRAINT schedule_lines_earnings_kyd_check CHECK ((earnings_kyd >= (0)::numeric)),
    CONSTRAINT schedule_lines_employee_kyd_check CHECK ((employee_kyd >= (0)::numeric)),
    CONSTRAINT schedule_lines_employer_kyd_check CHECK ((employer_kyd >= (0)::numeric)),
    CONSTRAINT schedule_lines_voluntary_kyd_check CHECK ((voluntary_kyd >= (0)::numeric))
);

--
-- Name: schedules; Type: TABLE; Schema: harness; Owner: -
--

CREATE TABLE harness.schedules (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    employer_id uuid NOT NULL,
    period date NOT NULL,
    source_id uuid,
    received_on date,
    status text DEFAULT 'received'::text NOT NULL,
    CONSTRAINT schedules_period_check CHECK ((EXTRACT(day FROM period) = (1)::numeric)),
    CONSTRAINT schedules_status_check CHECK ((status = ANY (ARRAY['received'::text, 'processing'::text, 'reconciled'::text, 'queried'::text, 'rejected'::text])))
);

--
-- Name: sessions; Type: TABLE; Schema: harness; Owner: -
--

CREATE TABLE harness.sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    staff_id uuid NOT NULL,
    title text DEFAULT 'New session'::text NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT sessions_status_check CHECK ((status = ANY (ARRAY['open'::text, 'closed'::text]))),
    CONSTRAINT sessions_title_check CHECK (((char_length(title) >= 1) AND (char_length(title) <= 120)))
);

--
-- Name: skill_versions; Type: TABLE; Schema: harness; Owner: -
--

CREATE TABLE harness.skill_versions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    skill_id text NOT NULL,
    version integer NOT NULL,
    name text NOT NULL,
    description text NOT NULL,
    body text NOT NULL,
    saved_by uuid NOT NULL,
    note text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT skill_versions_body_check CHECK ((char_length(body) <= 60000)),
    CONSTRAINT skill_versions_description_check CHECK (((char_length(description) >= 1) AND (char_length(description) <= 1024))),
    CONSTRAINT skill_versions_name_check CHECK (((name ~ '^[a-z0-9]+(-[a-z0-9]+)*$'::text) AND (char_length(name) <= 64))),
    CONSTRAINT skill_versions_note_check CHECK ((char_length(note) <= 500)),
    CONSTRAINT skill_versions_skill_id_check CHECK (((skill_id ~ '^[a-z0-9]+(-[a-z0-9]+)*$'::text) AND (char_length(skill_id) <= 64))),
    CONSTRAINT skill_versions_version_check CHECK ((version >= 1))
);

--
-- Name: sources; Type: TABLE; Schema: harness; Owner: -
--

CREATE TABLE harness.sources (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    title text NOT NULL,
    kind text NOT NULL,
    storage_path text,
    bytes bigint DEFAULT 0 NOT NULL,
    is_seed boolean DEFAULT false NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    error text,
    added_by uuid,
    session_id uuid,
    document_date date,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    extracted_text text,
    reading_at timestamp with time zone,
    read_attempts smallint DEFAULT 0 NOT NULL,
    seed_key text,
    deleted_at timestamp with time zone,
    CONSTRAINT sources_bytes_check CHECK ((bytes >= 0)),
    CONSTRAINT sources_extracted_text_check CHECK (((extracted_text IS NULL) OR (char_length(extracted_text) <= 400000))),
    CONSTRAINT sources_kind_check CHECK ((kind = ANY (ARRAY['pdf'::text, 'sheet'::text, 'csv'::text, 'doc'::text, 'text'::text, 'web'::text]))),
    CONSTRAINT sources_seed_key_check CHECK (((seed_key IS NULL) OR ((char_length(seed_key) >= 1) AND (char_length(seed_key) <= 80)))),
    CONSTRAINT sources_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'reading'::text, 'ready'::text, 'failed'::text]))),
    CONSTRAINT sources_title_check CHECK (((char_length(title) >= 1) AND (char_length(title) <= 200)))
);

--
-- Name: staff; Type: TABLE; Schema: harness; Owner: -
--

CREATE TABLE harness.staff (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    key text NOT NULL,
    name text NOT NULL,
    title text NOT NULL,
    role text NOT NULL,
    initials text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT staff_initials_check CHECK (((char_length(initials) >= 1) AND (char_length(initials) <= 3))),
    CONSTRAINT staff_key_check CHECK ((key ~ '^[a-z0-9-]{1,40}$'::text)),
    CONSTRAINT staff_name_check CHECK (((char_length(name) >= 1) AND (char_length(name) <= 80))),
    CONSTRAINT staff_role_check CHECK ((role = ANY (ARRAY['user'::text, 'admin'::text]))),
    CONSTRAINT staff_title_check CHECK (((char_length(title) >= 1) AND (char_length(title) <= 80)))
);

--
-- Name: workspaces; Type: TABLE; Schema: harness; Owner: -
--

CREATE TABLE harness.workspaces (
    owner text NOT NULL,
    seeded_at timestamp with time zone,
    seed_version integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT workspaces_owner_check CHECK (((char_length(owner) >= 1) AND (char_length(owner) <= 80))),
    CONSTRAINT workspaces_seed_version_check CHECK ((seed_version >= 0))
);

--
-- Name: rate_hits; Type: TABLE; Schema: helio; Owner: -
--

CREATE TABLE helio.rate_hits (
    id bigint NOT NULL,
    visitor_hash text NOT NULL,
    bucket text NOT NULL,
    units integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT rate_hits_bucket_check CHECK ((bucket = ANY (ARRAY['image'::text, 'director'::text]))),
    CONSTRAINT rate_hits_units_check CHECK (((units >= 1) AND (units <= 10))),
    CONSTRAINT rate_hits_visitor_hash_check CHECK (((char_length(visitor_hash) >= 1) AND (char_length(visitor_hash) <= 128)))
);

--
-- Name: rate_hits_id_seq; Type: SEQUENCE; Schema: helio; Owner: -
--

ALTER TABLE helio.rate_hits ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME helio.rate_hits_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: ask_sessions; Type: TABLE; Schema: ledger; Owner: -
--

CREATE TABLE ledger.ask_sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    visitor_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone DEFAULT (now() + '90 days'::interval) NOT NULL,
    owner text
);

--
-- Name: builds; Type: TABLE; Schema: ledger; Owner: -
--

CREATE TABLE ledger.builds (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    ask_session_id uuid NOT NULL,
    "position" integer NOT NULL,
    question text NOT NULL,
    build_plan jsonb NOT NULL,
    model text NOT NULL,
    visitor_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT builds_question_check CHECK (((char_length(question) >= 1) AND (char_length(question) <= 300)))
);

--
-- Name: rate_hits; Type: TABLE; Schema: ledger; Owner: -
--

CREATE TABLE ledger.rate_hits (
    id bigint NOT NULL,
    visitor_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: rate_hits_id_seq; Type: SEQUENCE; Schema: ledger; Owner: -
--

ALTER TABLE ledger.rate_hits ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME ledger.rate_hits_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: audit_events; Type: TABLE; Schema: loupe; Owner: -
--

CREATE TABLE loupe.audit_events (
    id bigint NOT NULL,
    owner text NOT NULL,
    at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    action text NOT NULL,
    via text NOT NULL,
    detail jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT audit_events_action_check CHECK ((action = ANY (ARRAY['examination.started'::text, 'examination.stopped'::text, 'examination.reevaluated'::text, 'check.run'::text, 'rulebook.saved'::text, 'upload.created'::text, 'forgery.created'::text, 'token.minted'::text]))),
    CONSTRAINT audit_events_via_check CHECK ((via = ANY (ARRAY['app'::text, 'mcp'::text])))
);

--
-- Name: audit_events_id_seq; Type: SEQUENCE; Schema: loupe; Owner: -
--

ALTER TABLE loupe.audit_events ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME loupe.audit_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: examination_events; Type: TABLE; Schema: loupe; Owner: -
--

CREATE TABLE loupe.examination_events (
    seq bigint NOT NULL,
    examination_id uuid NOT NULL,
    at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    type text NOT NULL,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT examination_events_type_check CHECK ((type ~ '^[a-z]+$'::text))
);

--
-- Name: examination_events_seq_seq; Type: SEQUENCE; Schema: loupe; Owner: -
--

ALTER TABLE loupe.examination_events ALTER COLUMN seq ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME loupe.examination_events_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: examinations; Type: TABLE; Schema: loupe; Owner: -
--

CREATE TABLE loupe.examinations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    title text NOT NULL,
    kind text NOT NULL,
    format text NOT NULL,
    source jsonb NOT NULL,
    is_forgery boolean DEFAULT false NOT NULL,
    status text DEFAULT 'queued'::text NOT NULL,
    model text NOT NULL,
    examiner boolean DEFAULT true NOT NULL,
    rulebook_version integer NOT NULL,
    rulebook jsonb NOT NULL,
    workflow_run_id text,
    cost_usd numeric(12,6) DEFAULT 0 NOT NULL,
    pages jsonb DEFAULT '[]'::jsonb NOT NULL,
    state jsonb DEFAULT '{}'::jsonb NOT NULL,
    findings jsonb DEFAULT '[]'::jsonb NOT NULL,
    verdict jsonb,
    score jsonb,
    gate jsonb,
    stopped_by text,
    error text,
    visitor_hash text NOT NULL,
    via text DEFAULT 'app'::text NOT NULL,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    ended_at timestamp with time zone,
    CONSTRAINT examinations_cost_usd_check CHECK ((cost_usd >= (0)::numeric)),
    CONSTRAINT examinations_format_check CHECK ((format = ANY (ARRAY['pdf'::text, 'image'::text]))),
    CONSTRAINT examinations_kind_check CHECK ((kind = ANY (ARRAY['payslip'::text, 'bank_statement'::text, 'utility_bill'::text, 'invoice'::text, 'id_card'::text, 'other'::text]))),
    CONSTRAINT examinations_rulebook_version_check CHECK ((rulebook_version >= 0)),
    CONSTRAINT examinations_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'completed'::text, 'failed'::text, 'stopped'::text]))),
    CONSTRAINT examinations_stopped_by_check CHECK (((stopped_by IS NULL) OR (stopped_by = ANY (ARRAY['turns'::text, 'cost'::text, 'idle'::text])))),
    CONSTRAINT examinations_title_check CHECK (((char_length(title) >= 1) AND (char_length(title) <= 120))),
    CONSTRAINT examinations_via_check CHECK ((via = ANY (ARRAY['app'::text, 'mcp'::text])))
);

--
-- Name: model_calls; Type: TABLE; Schema: loupe; Owner: -
--

CREATE TABLE loupe.model_calls (
    id bigint NOT NULL,
    examination_id uuid NOT NULL,
    model text NOT NULL,
    input_tokens integer DEFAULT 0 NOT NULL,
    output_tokens integer DEFAULT 0 NOT NULL,
    cached_input_tokens integer DEFAULT 0 NOT NULL,
    cost_usd numeric(12,6) DEFAULT 0 NOT NULL,
    latency_ms integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT model_calls_cached_input_tokens_check CHECK ((cached_input_tokens >= 0)),
    CONSTRAINT model_calls_cost_usd_check CHECK ((cost_usd >= (0)::numeric)),
    CONSTRAINT model_calls_input_tokens_check CHECK ((input_tokens >= 0)),
    CONSTRAINT model_calls_latency_ms_check CHECK ((latency_ms >= 0)),
    CONSTRAINT model_calls_output_tokens_check CHECK ((output_tokens >= 0))
);

--
-- Name: model_calls_id_seq; Type: SEQUENCE; Schema: loupe; Owner: -
--

ALTER TABLE loupe.model_calls ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME loupe.model_calls_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: owners; Type: TABLE; Schema: loupe; Owner: -
--

CREATE TABLE loupe.owners (
    owner text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT owners_owner_check CHECK (((char_length(owner) >= 1) AND (char_length(owner) <= 80)))
);

--
-- Name: rate_events; Type: TABLE; Schema: loupe; Owner: -
--

CREATE TABLE loupe.rate_events (
    id bigint NOT NULL,
    owner text NOT NULL,
    visitor_hash text NOT NULL,
    kind text NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT rate_events_kind_check CHECK ((kind = ANY (ARRAY['check'::text, 'reevaluate'::text, 'token'::text])))
);

--
-- Name: rate_events_id_seq; Type: SEQUENCE; Schema: loupe; Owner: -
--

ALTER TABLE loupe.rate_events ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME loupe.rate_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: rulebooks; Type: TABLE; Schema: loupe; Owner: -
--

CREATE TABLE loupe.rulebooks (
    id bigint NOT NULL,
    owner text NOT NULL,
    version integer NOT NULL,
    rulebook jsonb NOT NULL,
    note text,
    changes jsonb DEFAULT '[]'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT rulebooks_note_check CHECK (((note IS NULL) OR (char_length(note) <= 500))),
    CONSTRAINT rulebooks_version_check CHECK ((version > 0))
);

--
-- Name: rulebooks_id_seq; Type: SEQUENCE; Schema: loupe; Owner: -
--

ALTER TABLE loupe.rulebooks ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME loupe.rulebooks_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: toolkit_snapshots; Type: TABLE; Schema: loupe; Owner: -
--

CREATE TABLE loupe.toolkit_snapshots (
    requirements_hash text NOT NULL,
    snapshot_id text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT toolkit_snapshots_requirements_hash_check CHECK (((char_length(requirements_hash) >= 8) AND (char_length(requirements_hash) <= 80)))
);

--
-- Name: uploads; Type: TABLE; Schema: loupe; Owner: -
--

CREATE TABLE loupe.uploads (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    title text NOT NULL,
    kind text NOT NULL,
    format text NOT NULL,
    content_type text NOT NULL,
    bytes bigint NOT NULL,
    storage_path text NOT NULL,
    forgery jsonb,
    visitor_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT uploads_bytes_check CHECK (((bytes >= 1) AND (bytes <= 12582912))),
    CONSTRAINT uploads_content_type_check CHECK ((content_type = ANY (ARRAY['application/pdf'::text, 'image/jpeg'::text, 'image/png'::text, 'image/webp'::text]))),
    CONSTRAINT uploads_format_check CHECK ((format = ANY (ARRAY['pdf'::text, 'image'::text]))),
    CONSTRAINT uploads_kind_check CHECK ((kind = ANY (ARRAY['payslip'::text, 'bank_statement'::text, 'utility_bill'::text, 'invoice'::text, 'id_card'::text, 'other'::text]))),
    CONSTRAINT uploads_title_check CHECK (((char_length(title) >= 1) AND (char_length(title) <= 120)))
);

--
-- Name: model_calls; Type: TABLE; Schema: name_extraction; Owner: -
--

CREATE TABLE name_extraction.model_calls (
    id bigint NOT NULL,
    run_id uuid NOT NULL,
    purpose text NOT NULL,
    model text NOT NULL,
    input_tokens integer DEFAULT 0 NOT NULL,
    output_tokens integer DEFAULT 0 NOT NULL,
    cached_input_tokens integer DEFAULT 0 NOT NULL,
    cost_usd numeric(12,6) DEFAULT 0 NOT NULL,
    latency_ms integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT model_calls_cached_input_tokens_check CHECK ((cached_input_tokens >= 0)),
    CONSTRAINT model_calls_cost_usd_check CHECK ((cost_usd >= (0)::numeric)),
    CONSTRAINT model_calls_input_tokens_check CHECK ((input_tokens >= 0)),
    CONSTRAINT model_calls_latency_ms_check CHECK ((latency_ms >= 0)),
    CONSTRAINT model_calls_output_tokens_check CHECK ((output_tokens >= 0)),
    CONSTRAINT model_calls_purpose_check CHECK ((purpose = ANY (ARRAY['analyst'::text, 'reader'::text])))
);

--
-- Name: model_calls_id_seq; Type: SEQUENCE; Schema: name_extraction; Owner: -
--

ALTER TABLE name_extraction.model_calls ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME name_extraction.model_calls_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: rulebooks; Type: TABLE; Schema: name_extraction; Owner: -
--

CREATE TABLE name_extraction.rulebooks (
    id bigint NOT NULL,
    owner text NOT NULL,
    version integer NOT NULL,
    rulebook jsonb NOT NULL,
    note text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT rulebooks_note_check CHECK (((note IS NULL) OR (char_length(note) <= 500))),
    CONSTRAINT rulebooks_owner_check CHECK (((char_length(owner) >= 1) AND (char_length(owner) <= 80))),
    CONSTRAINT rulebooks_version_check CHECK ((version > 0))
);

--
-- Name: rulebooks_id_seq; Type: SEQUENCE; Schema: name_extraction; Owner: -
--

ALTER TABLE name_extraction.rulebooks ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME name_extraction.rulebooks_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: run_events; Type: TABLE; Schema: name_extraction; Owner: -
--

CREATE TABLE name_extraction.run_events (
    seq bigint NOT NULL,
    run_id uuid NOT NULL,
    at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    type text NOT NULL,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT run_events_type_check CHECK ((type ~ '^[a-z]+$'::text))
);

--
-- Name: run_events_seq_seq; Type: SEQUENCE; Schema: name_extraction; Owner: -
--

ALTER TABLE name_extraction.run_events ALTER COLUMN seq ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME name_extraction.run_events_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: runs; Type: TABLE; Schema: name_extraction; Owner: -
--

CREATE TABLE name_extraction.runs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    title text NOT NULL,
    pages integer NOT NULL,
    source jsonb NOT NULL,
    status text DEFAULT 'queued'::text NOT NULL,
    models jsonb NOT NULL,
    rulebook_version integer NOT NULL,
    rulebook jsonb NOT NULL,
    workflow_run_id text,
    cost_usd numeric(12,6) DEFAULT 0 NOT NULL,
    names jsonb DEFAULT '[]'::jsonb NOT NULL,
    score jsonb,
    error text,
    gate_passed boolean,
    stopped_by text,
    visitor_hash text NOT NULL,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    ended_at timestamp with time zone,
    CONSTRAINT runs_cost_usd_check CHECK ((cost_usd >= (0)::numeric)),
    CONSTRAINT runs_owner_check CHECK (((char_length(owner) >= 1) AND (char_length(owner) <= 80))),
    CONSTRAINT runs_pages_check CHECK (((pages >= 1) AND (pages <= 500))),
    CONSTRAINT runs_rulebook_version_check CHECK ((rulebook_version >= 0)),
    CONSTRAINT runs_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'completed'::text, 'failed'::text, 'stopped'::text]))),
    CONSTRAINT runs_stopped_by_check CHECK (((stopped_by IS NULL) OR (stopped_by = ANY (ARRAY['turns'::text, 'cost'::text, 'idle'::text]))))
);

--
-- Name: uploads; Type: TABLE; Schema: name_extraction; Owner: -
--

CREATE TABLE name_extraction.uploads (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    title text NOT NULL,
    pages integer NOT NULL,
    storage_path text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT uploads_owner_check CHECK (((char_length(owner) >= 1) AND (char_length(owner) <= 80))),
    CONSTRAINT uploads_pages_check CHECK (((pages >= 1) AND (pages <= 500))),
    CONSTRAINT uploads_title_check CHECK (((char_length(title) >= 1) AND (char_length(title) <= 200)))
);

--
-- Name: approvals; Type: TABLE; Schema: operator; Owner: -
--

CREATE TABLE operator.approvals (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    run_id uuid NOT NULL,
    fingerprint text NOT NULL,
    pending jsonb NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    hook_token text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    decided_at timestamp with time zone,
    CONSTRAINT approvals_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'approved'::text, 'refused'::text, 'expired'::text])))
);

--
-- Name: manifests; Type: TABLE; Schema: operator; Owner: -
--

CREATE TABLE operator.manifests (
    id uuid NOT NULL,
    owner text NOT NULL,
    name text NOT NULL,
    kind text NOT NULL,
    storage_path text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    body text,
    parsed jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT manifests_kind_check CHECK ((kind = ANY (ARRAY['csv'::text, 'pdf'::text]))),
    CONSTRAINT manifests_name_check CHECK ((char_length(name) <= 200)),
    CONSTRAINT manifests_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'read'::text, 'failed'::text])))
);

--
-- Name: rulebooks; Type: TABLE; Schema: operator; Owner: -
--

CREATE TABLE operator.rulebooks (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    version integer NOT NULL,
    rulebook jsonb NOT NULL,
    note text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT rulebooks_note_check CHECK (((note IS NULL) OR (char_length(note) <= 500))),
    CONSTRAINT rulebooks_version_check CHECK ((version >= 1))
);

--
-- Name: run_events; Type: TABLE; Schema: operator; Owner: -
--

CREATE TABLE operator.run_events (
    seq bigint NOT NULL,
    run_id uuid NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL,
    type text NOT NULL,
    data jsonb NOT NULL
);

--
-- Name: run_events_seq_seq; Type: SEQUENCE; Schema: operator; Owner: -
--

ALTER TABLE operator.run_events ALTER COLUMN seq ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME operator.run_events_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: runs; Type: TABLE; Schema: operator; Owner: -
--

CREATE TABLE operator.runs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    visitor_hash text NOT NULL,
    driver text NOT NULL,
    task_id text,
    title text NOT NULL,
    brief text NOT NULL,
    manifest_id uuid,
    manifest_name text,
    model text,
    rulebook_version integer NOT NULL,
    rulebook jsonb NOT NULL,
    stubbed boolean DEFAULT false NOT NULL,
    status text DEFAULT 'queued'::text NOT NULL,
    stopped_by text,
    verdict text,
    findings jsonb DEFAULT '[]'::jsonb NOT NULL,
    metrics jsonb DEFAULT '{}'::jsonb NOT NULL,
    cost_usd numeric(10,6) DEFAULT 0 NOT NULL,
    error text,
    summary text,
    workflow_run_id text,
    screen_secret text,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    ended_at timestamp with time zone,
    client_busy_until timestamp with time zone,
    CONSTRAINT runs_driver_check CHECK ((driver = ANY (ARRAY['operator'::text, 'client'::text, 'hand'::text]))),
    CONSTRAINT runs_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'paused'::text, 'completed'::text, 'failed'::text, 'stopped'::text]))),
    CONSTRAINT runs_stopped_by_check CHECK (((stopped_by IS NULL) OR (stopped_by = ANY (ARRAY['finish'::text, 'turns'::text, 'actions'::text, 'cost'::text, 'time'::text, 'idle'::text])))),
    CONSTRAINT runs_verdict_check CHECK (((verdict IS NULL) OR (verdict = ANY (ARRAY['correct'::text, 'incorrect'::text, 'unverified'::text]))))
);

--
-- Name: rate_hits; Type: TABLE; Schema: prism; Owner: -
--

CREATE TABLE prism.rate_hits (
    id bigint NOT NULL,
    owner text NOT NULL,
    visitor_hash text NOT NULL,
    kind text NOT NULL,
    units integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT rate_hits_kind_check CHECK ((kind = ANY (ARRAY['refract'::text, 'tribunal'::text, 'cascade'::text]))),
    CONSTRAINT rate_hits_owner_check CHECK (((char_length(owner) >= 1) AND (char_length(owner) <= 80))),
    CONSTRAINT rate_hits_units_check CHECK (((units >= 1) AND (units <= 32))),
    CONSTRAINT rate_hits_visitor_hash_check CHECK (((char_length(visitor_hash) >= 1) AND (char_length(visitor_hash) <= 128)))
);

--
-- Name: rate_hits_id_seq; Type: SEQUENCE; Schema: prism; Owner: -
--

ALTER TABLE prism.rate_hits ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME prism.rate_hits_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: audit_events; Type: TABLE; Schema: process_transfer; Owner: -
--

CREATE TABLE process_transfer.audit_events (
    id bigint NOT NULL,
    owner text NOT NULL,
    actor text NOT NULL,
    action text NOT NULL,
    run_id uuid,
    summary text NOT NULL,
    detail jsonb DEFAULT '{}'::jsonb NOT NULL,
    visitor_hash text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT audit_events_actor_check CHECK ((actor = ANY (ARRAY['person'::text, 'pipeline'::text])))
);

--
-- Name: audit_events_id_seq; Type: SEQUENCE; Schema: process_transfer; Owner: -
--

ALTER TABLE process_transfer.audit_events ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME process_transfer.audit_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: model_calls; Type: TABLE; Schema: process_transfer; Owner: -
--

CREATE TABLE process_transfer.model_calls (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    run_id uuid NOT NULL,
    purpose text NOT NULL,
    label text NOT NULL,
    model text NOT NULL,
    input_tokens integer DEFAULT 0 NOT NULL,
    output_tokens integer DEFAULT 0 NOT NULL,
    cost_usd numeric(12,6) DEFAULT 0 NOT NULL,
    ms integer DEFAULT 0 NOT NULL,
    generation integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT model_calls_purpose_check CHECK ((purpose = ANY (ARRAY['watch'::text, 'write'::text, 'review'::text])))
);

--
-- Name: runs; Type: TABLE; Schema: process_transfer; Owner: -
--

CREATE TABLE process_transfer.runs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    visitor_hash text NOT NULL,
    source_kind text NOT NULL,
    sample_slug text,
    recording_path text,
    recording_name text,
    recording_type text,
    status text DEFAULT 'queued'::text NOT NULL,
    title text DEFAULT ''::text NOT NULL,
    workflow_run_id text,
    stages jsonb DEFAULT '[]'::jsonb NOT NULL,
    watch jsonb,
    process jsonb,
    process_checks jsonb DEFAULT '[]'::jsonb NOT NULL,
    process_findings jsonb DEFAULT '[]'::jsonb NOT NULL,
    rounds jsonb DEFAULT '[]'::jsonb NOT NULL,
    approval jsonb,
    grounding jsonb,
    rules jsonb DEFAULT '[]'::jsonb NOT NULL,
    rules_version integer DEFAULT 0 NOT NULL,
    models jsonb DEFAULT '{}'::jsonb NOT NULL,
    logs jsonb DEFAULT '[]'::jsonb NOT NULL,
    cost_usd numeric(12,6) DEFAULT 0 NOT NULL,
    redos integer DEFAULT 0 NOT NULL,
    error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    CONSTRAINT runs_check CHECK ((((source_kind = 'sample'::text) AND (sample_slug IS NOT NULL)) OR ((source_kind = 'upload'::text) AND (recording_path IS NOT NULL)))),
    CONSTRAINT runs_source_kind_check CHECK ((source_kind = ANY (ARRAY['sample'::text, 'upload'::text]))),
    CONSTRAINT runs_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'completed'::text, 'failed'::text, 'stopped'::text])))
);

--
-- Name: settings; Type: TABLE; Schema: process_transfer; Owner: -
--

CREATE TABLE process_transfer.settings (
    owner text NOT NULL,
    rule_overrides jsonb DEFAULT '{}'::jsonb NOT NULL,
    models jsonb DEFAULT '{}'::jsonb NOT NULL,
    version integer DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: calls; Type: TABLE; Schema: switchboard; Owner: -
--

CREATE TABLE switchboard.calls (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    line text NOT NULL,
    origin text DEFAULT 'app'::text NOT NULL,
    status text DEFAULT 'live'::text NOT NULL,
    end_reason text,
    model text NOT NULL,
    scenario jsonb DEFAULT '{}'::jsonb NOT NULL,
    rulebook jsonb NOT NULL,
    state jsonb DEFAULT '{}'::jsonb NOT NULL,
    consent_audio boolean DEFAULT false NOT NULL,
    audio_path text,
    usage jsonb DEFAULT '{}'::jsonb NOT NULL,
    cost_usd numeric(10,6) DEFAULT 0 NOT NULL,
    wrapup jsonb,
    wrapup_status text DEFAULT 'none'::text NOT NULL,
    workflow_run_id text,
    deadline_at timestamp with time zone NOT NULL,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    ended_at timestamp with time zone,
    CONSTRAINT calls_audio_path_check CHECK (((audio_path IS NULL) OR (char_length(audio_path) <= 300))),
    CONSTRAINT calls_cost_usd_check CHECK ((cost_usd >= (0)::numeric)),
    CONSTRAINT calls_end_reason_check CHECK (((end_reason IS NULL) OR (char_length(end_reason) <= 200))),
    CONSTRAINT calls_line_check CHECK ((line = ANY (ARRAY['voice'::text, 'text'::text]))),
    CONSTRAINT calls_model_check CHECK (((char_length(model) >= 1) AND (char_length(model) <= 120))),
    CONSTRAINT calls_origin_check CHECK ((origin = ANY (ARRAY['app'::text, 'mcp'::text]))),
    CONSTRAINT calls_status_check CHECK ((status = ANY (ARRAY['live'::text, 'ended'::text, 'cut_off'::text, 'failed'::text]))),
    CONSTRAINT calls_wrapup_status_check CHECK ((wrapup_status = ANY (ARRAY['none'::text, 'running'::text, 'done'::text, 'failed'::text])))
);

--
-- Name: events; Type: TABLE; Schema: switchboard; Owner: -
--

CREATE TABLE switchboard.events (
    id bigint NOT NULL,
    owner text NOT NULL,
    call_id uuid,
    actor text NOT NULL,
    type text NOT NULL,
    data jsonb DEFAULT '{}'::jsonb NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT events_actor_check CHECK ((actor = ANY (ARRAY['caller'::text, 'agent'::text, 'system'::text, 'owner'::text, 'client'::text, 'supervisor'::text]))),
    CONSTRAINT events_type_check CHECK ((type ~ '^[a-z][a-z_.]{0,59}$'::text))
);

--
-- Name: events_id_seq; Type: SEQUENCE; Schema: switchboard; Owner: -
--

ALTER TABLE switchboard.events ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME switchboard.events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: rate_hits; Type: TABLE; Schema: switchboard; Owner: -
--

CREATE TABLE switchboard.rate_hits (
    id bigint NOT NULL,
    owner text NOT NULL,
    visitor_hash text NOT NULL,
    kind text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT rate_hits_kind_check CHECK ((kind = ANY (ARRAY['call'::text, 'turn'::text, 'supervisor'::text, 'sandbox'::text, 'voice'::text])))
);

--
-- Name: rate_hits_id_seq; Type: SEQUENCE; Schema: switchboard; Owner: -
--

ALTER TABLE switchboard.rate_hits ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME switchboard.rate_hits_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: records; Type: TABLE; Schema: switchboard; Owner: -
--

CREATE TABLE switchboard.records (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner text NOT NULL,
    kind text NOT NULL,
    ref text NOT NULL,
    data jsonb NOT NULL,
    call_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT records_kind_check CHECK ((kind = ANY (ARRAY['booking'::text, 'disruption'::text, 'compensation'::text, 'lost_property'::text, 'assistance'::text, 'handoff'::text, 'callback'::text, 'confirmation'::text]))),
    CONSTRAINT records_ref_check CHECK (((char_length(ref) >= 1) AND (char_length(ref) <= 40)))
);

--
-- Name: records_archive; Type: TABLE; Schema: switchboard; Owner: -
--

CREATE TABLE switchboard.records_archive (
    id uuid NOT NULL,
    owner text NOT NULL,
    kind text NOT NULL,
    ref text NOT NULL,
    data jsonb NOT NULL,
    call_id uuid,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    deleted_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: rule_versions; Type: TABLE; Schema: switchboard; Owner: -
--

CREATE TABLE switchboard.rule_versions (
    id bigint NOT NULL,
    owner text NOT NULL,
    rule_id text NOT NULL,
    version integer NOT NULL,
    enabled boolean NOT NULL,
    params jsonb NOT NULL,
    note text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT rule_versions_note_check CHECK (((note IS NULL) OR (char_length(note) <= 200))),
    CONSTRAINT rule_versions_rule_id_check CHECK ((rule_id ~ '^[a-z][a-z_.]{0,59}$'::text)),
    CONSTRAINT rule_versions_version_check CHECK ((version >= 2))
);

--
-- Name: rule_versions_id_seq; Type: SEQUENCE; Schema: switchboard; Owner: -
--

ALTER TABLE switchboard.rule_versions ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME switchboard.rule_versions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: workspaces; Type: TABLE; Schema: switchboard; Owner: -
--

CREATE TABLE switchboard.workspaces (
    owner text NOT NULL,
    seeded_at timestamp with time zone,
    seed_version integer DEFAULT 0 NOT NULL,
    ref_seq integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT workspaces_owner_check CHECK (((char_length(owner) >= 1) AND (char_length(owner) <= 80))),
    CONSTRAINT workspaces_ref_seq_check CHECK ((ref_seq >= 0)),
    CONSTRAINT workspaces_seed_version_check CHECK ((seed_version >= 0))
);

--
-- Name: rate_hits; Type: TABLE; Schema: vellum; Owner: -
--

CREATE TABLE vellum.rate_hits (
    id bigint NOT NULL,
    visitor_hash text NOT NULL,
    kind text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT rate_hits_kind_check CHECK ((kind = 'pass'::text))
);

--
-- Name: rate_hits_id_seq; Type: SEQUENCE; Schema: vellum; Owner: -
--

ALTER TABLE vellum.rate_hits ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME vellum.rate_hits_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: attempts attempts_pkey; Type: CONSTRAINT; Schema: access; Owner: -
--

ALTER TABLE ONLY access.attempts
    ADD CONSTRAINT attempts_pkey PRIMARY KEY (id);

--
-- Name: guest_passes guest_passes_code_hash_key; Type: CONSTRAINT; Schema: access; Owner: -
--

ALTER TABLE ONLY access.guest_passes
    ADD CONSTRAINT guest_passes_code_hash_key UNIQUE (code_hash);

--
-- Name: guest_passes guest_passes_pkey; Type: CONSTRAINT; Schema: access; Owner: -
--

ALTER TABLE ONLY access.guest_passes
    ADD CONSTRAINT guest_passes_pkey PRIMARY KEY (id);

--
-- Name: guest_sessions guest_sessions_pkey; Type: CONSTRAINT; Schema: access; Owner: -
--

ALTER TABLE ONLY access.guest_sessions
    ADD CONSTRAINT guest_sessions_pkey PRIMARY KEY (user_id);

--
-- Name: owned_tables owned_tables_pkey; Type: CONSTRAINT; Schema: access; Owner: -
--

ALTER TABLE ONLY access.owned_tables
    ADD CONSTRAINT owned_tables_pkey PRIMARY KEY (table_name);

--
-- Name: redeemed_oauth_codes redeemed_oauth_codes_pkey; Type: CONSTRAINT; Schema: access; Owner: -
--

ALTER TABLE ONLY access.redeemed_oauth_codes
    ADD CONSTRAINT redeemed_oauth_codes_pkey PRIMARY KEY (code_hash);

--
-- Name: storage_purge storage_purge_bucket_prefix_key; Type: CONSTRAINT; Schema: access; Owner: -
--

ALTER TABLE ONLY access.storage_purge
    ADD CONSTRAINT storage_purge_bucket_prefix_key UNIQUE (bucket, prefix);

--
-- Name: storage_purge storage_purge_pkey; Type: CONSTRAINT; Schema: access; Owner: -
--

ALTER TABLE ONLY access.storage_purge
    ADD CONSTRAINT storage_purge_pkey PRIMARY KEY (id);

--
-- Name: token_epochs token_epochs_pkey; Type: CONSTRAINT; Schema: access; Owner: -
--

ALTER TABLE ONLY access.token_epochs
    ADD CONSTRAINT token_epochs_pkey PRIMARY KEY (owner);

--
-- Name: account_balances account_balances_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.account_balances
    ADD CONSTRAINT account_balances_pkey PRIMARY KEY (account_id);

--
-- Name: accounts accounts_owner_gl_code_key; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.accounts
    ADD CONSTRAINT accounts_owner_gl_code_key UNIQUE (owner, gl_code);

--
-- Name: accounts accounts_owner_number_key; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.accounts
    ADD CONSTRAINT accounts_owner_number_key UNIQUE (owner, number);

--
-- Name: accounts accounts_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.accounts
    ADD CONSTRAINT accounts_pkey PRIMARY KEY (id);

--
-- Name: alerts alerts_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.alerts
    ADD CONSTRAINT alerts_pkey PRIMARY KEY (id);

--
-- Name: approvals approvals_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.approvals
    ADD CONSTRAINT approvals_pkey PRIMARY KEY (id);

--
-- Name: audit_events audit_events_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.audit_events
    ADD CONSTRAINT audit_events_pkey PRIMARY KEY (id);

--
-- Name: banks banks_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.banks
    ADD CONSTRAINT banks_pkey PRIMARY KEY (owner);

--
-- Name: card_authorisations card_authorisations_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.card_authorisations
    ADD CONSTRAINT card_authorisations_pkey PRIMARY KEY (id);

--
-- Name: cards cards_owner_token_key; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.cards
    ADD CONSTRAINT cards_owner_token_key UNIQUE (owner, token);

--
-- Name: cards cards_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.cards
    ADD CONSTRAINT cards_pkey PRIMARY KEY (id);

--
-- Name: commands commands_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.commands
    ADD CONSTRAINT commands_pkey PRIMARY KEY (owner, key);

--
-- Name: confirmations confirmations_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.confirmations
    ADD CONSTRAINT confirmations_pkey PRIMARY KEY (id);

--
-- Name: counters counters_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.counters
    ADD CONSTRAINT counters_pkey PRIMARY KEY (owner, name);

--
-- Name: customers customers_owner_number_key; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.customers
    ADD CONSTRAINT customers_owner_number_key UNIQUE (owner, number);

--
-- Name: customers customers_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.customers
    ADD CONSTRAINT customers_pkey PRIMARY KEY (id);

--
-- Name: disputes disputes_owner_entry_id_account_id_key; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.disputes
    ADD CONSTRAINT disputes_owner_entry_id_account_id_key UNIQUE (owner, entry_id, account_id);

--
-- Name: disputes disputes_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.disputes
    ADD CONSTRAINT disputes_pkey PRIMARY KEY (id);

--
-- Name: growth_requests growth_requests_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.growth_requests
    ADD CONSTRAINT growth_requests_pkey PRIMARY KEY (id);

--
-- Name: holds holds_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.holds
    ADD CONSTRAINT holds_pkey PRIMARY KEY (id);

--
-- Name: journal_entries journal_entries_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.journal_entries
    ADD CONSTRAINT journal_entries_pkey PRIMARY KEY (id);

--
-- Name: journal_entries journal_entries_reverses_entry_id_key; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.journal_entries
    ADD CONSTRAINT journal_entries_reverses_entry_id_key UNIQUE (reverses_entry_id);

--
-- Name: loan_instalments loan_instalments_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.loan_instalments
    ADD CONSTRAINT loan_instalments_pkey PRIMARY KEY (loan_id, n);

--
-- Name: loans loans_owner_number_key; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.loans
    ADD CONSTRAINT loans_owner_number_key UNIQUE (owner, number);

--
-- Name: loans loans_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.loans
    ADD CONSTRAINT loans_pkey PRIMARY KEY (id);

--
-- Name: messages messages_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.messages
    ADD CONSTRAINT messages_pkey PRIMARY KEY (id);

--
-- Name: notifications notifications_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.notifications
    ADD CONSTRAINT notifications_pkey PRIMARY KEY (id);

--
-- Name: outbox outbox_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.outbox
    ADD CONSTRAINT outbox_pkey PRIMARY KEY (id);

--
-- Name: payees payees_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.payees
    ADD CONSTRAINT payees_pkey PRIMARY KEY (id);

--
-- Name: payments payments_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.payments
    ADD CONSTRAINT payments_pkey PRIMARY KEY (id);

--
-- Name: postings postings_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.postings
    ADD CONSTRAINT postings_pkey PRIMARY KEY (id);

--
-- Name: rate_hits rate_hits_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.rate_hits
    ADD CONSTRAINT rate_hits_pkey PRIMARY KEY (id);

--
-- Name: rule_versions rule_versions_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.rule_versions
    ADD CONSTRAINT rule_versions_pkey PRIMARY KEY (owner, rule_id, version);

--
-- Name: sessions sessions_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.sessions
    ADD CONSTRAINT sessions_pkey PRIMARY KEY (id);

--
-- Name: staff staff_owner_key_key; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.staff
    ADD CONSTRAINT staff_owner_key_key UNIQUE (owner, key);

--
-- Name: staff staff_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.staff
    ADD CONSTRAINT staff_pkey PRIMARY KEY (id);

--
-- Name: standing_orders standing_orders_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.standing_orders
    ADD CONSTRAINT standing_orders_pkey PRIMARY KEY (id);

--
-- Name: statements statements_account_id_period_start_period_end_key; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.statements
    ADD CONSTRAINT statements_account_id_period_start_period_end_key UNIQUE (account_id, period_start, period_end);

--
-- Name: statements statements_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.statements
    ADD CONSTRAINT statements_pkey PRIMARY KEY (id);

--
-- Name: workflow_runs workflow_runs_pkey; Type: CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.workflow_runs
    ADD CONSTRAINT workflow_runs_pkey PRIMARY KEY (id);

--
-- Name: board_items board_items_pkey; Type: CONSTRAINT; Schema: canvas; Owner: -
--

ALTER TABLE ONLY canvas.board_items
    ADD CONSTRAINT board_items_pkey PRIMARY KEY (board_id, view_id);

--
-- Name: boards boards_pkey; Type: CONSTRAINT; Schema: canvas; Owner: -
--

ALTER TABLE ONLY canvas.boards
    ADD CONSTRAINT boards_pkey PRIMARY KEY (id);

--
-- Name: conversations conversations_pkey; Type: CONSTRAINT; Schema: canvas; Owner: -
--

ALTER TABLE ONLY canvas.conversations
    ADD CONSTRAINT conversations_pkey PRIMARY KEY (id);

--
-- Name: events events_pkey; Type: CONSTRAINT; Schema: canvas; Owner: -
--

ALTER TABLE ONLY canvas.events
    ADD CONSTRAINT events_pkey PRIMARY KEY (id);

--
-- Name: messages messages_pkey; Type: CONSTRAINT; Schema: canvas; Owner: -
--

ALTER TABLE ONLY canvas.messages
    ADD CONSTRAINT messages_pkey PRIMARY KEY (id);

--
-- Name: rate_hits rate_hits_pkey; Type: CONSTRAINT; Schema: canvas; Owner: -
--

ALTER TABLE ONLY canvas.rate_hits
    ADD CONSTRAINT rate_hits_pkey PRIMARY KEY (id);

--
-- Name: refreshes refreshes_pkey; Type: CONSTRAINT; Schema: canvas; Owner: -
--

ALTER TABLE ONLY canvas.refreshes
    ADD CONSTRAINT refreshes_pkey PRIMARY KEY (id);

--
-- Name: rulebooks rulebooks_pkey; Type: CONSTRAINT; Schema: canvas; Owner: -
--

ALTER TABLE ONLY canvas.rulebooks
    ADD CONSTRAINT rulebooks_pkey PRIMARY KEY (owner, version);

--
-- Name: sandbox_images sandbox_images_pkey; Type: CONSTRAINT; Schema: canvas; Owner: -
--

ALTER TABLE ONLY canvas.sandbox_images
    ADD CONSTRAINT sandbox_images_pkey PRIMARY KEY (key);

--
-- Name: uploads uploads_owner_table_name_key; Type: CONSTRAINT; Schema: canvas; Owner: -
--

ALTER TABLE ONLY canvas.uploads
    ADD CONSTRAINT uploads_owner_table_name_key UNIQUE (owner, table_name);

--
-- Name: uploads uploads_pkey; Type: CONSTRAINT; Schema: canvas; Owner: -
--

ALTER TABLE ONLY canvas.uploads
    ADD CONSTRAINT uploads_pkey PRIMARY KEY (id);

--
-- Name: views views_pkey; Type: CONSTRAINT; Schema: canvas; Owner: -
--

ALTER TABLE ONLY canvas.views
    ADD CONSTRAINT views_pkey PRIMARY KEY (id);

--
-- Name: workspaces workspaces_pkey; Type: CONSTRAINT; Schema: canvas; Owner: -
--

ALTER TABLE ONLY canvas.workspaces
    ADD CONSTRAINT workspaces_pkey PRIMARY KEY (owner);

--
-- Name: case_files case_files_pkey; Type: CONSTRAINT; Schema: casework; Owner: -
--

ALTER TABLE ONLY casework.case_files
    ADD CONSTRAINT case_files_pkey PRIMARY KEY (slug);

--
-- Name: chat_turns chat_turns_pkey; Type: CONSTRAINT; Schema: casework; Owner: -
--

ALTER TABLE ONLY casework.chat_turns
    ADD CONSTRAINT chat_turns_pkey PRIMARY KEY (id);

--
-- Name: documents documents_pkey; Type: CONSTRAINT; Schema: casework; Owner: -
--

ALTER TABLE ONLY casework.documents
    ADD CONSTRAINT documents_pkey PRIMARY KEY (id);

--
-- Name: job_runs job_runs_pkey; Type: CONSTRAINT; Schema: casework; Owner: -
--

ALTER TABLE ONLY casework.job_runs
    ADD CONSTRAINT job_runs_pkey PRIMARY KEY (id);

--
-- Name: job_runs job_runs_run_id_position_key; Type: CONSTRAINT; Schema: casework; Owner: -
--

ALTER TABLE ONLY casework.job_runs
    ADD CONSTRAINT job_runs_run_id_position_key UNIQUE (run_id, "position");

--
-- Name: messages messages_pkey; Type: CONSTRAINT; Schema: casework; Owner: -
--

ALTER TABLE ONLY casework.messages
    ADD CONSTRAINT messages_pkey PRIMARY KEY (id);

--
-- Name: model_calls model_calls_pkey; Type: CONSTRAINT; Schema: casework; Owner: -
--

ALTER TABLE ONLY casework.model_calls
    ADD CONSTRAINT model_calls_pkey PRIMARY KEY (id);

--
-- Name: model_settings model_settings_pkey; Type: CONSTRAINT; Schema: casework; Owner: -
--

ALTER TABLE ONLY casework.model_settings
    ADD CONSTRAINT model_settings_pkey PRIMARY KEY (purpose);

--
-- Name: questions questions_pkey; Type: CONSTRAINT; Schema: casework; Owner: -
--

ALTER TABLE ONLY casework.questions
    ADD CONSTRAINT questions_pkey PRIMARY KEY (id);

--
-- Name: questions questions_token_key; Type: CONSTRAINT; Schema: casework; Owner: -
--

ALTER TABLE ONLY casework.questions
    ADD CONSTRAINT questions_token_key UNIQUE (token);

--
-- Name: runs runs_pkey; Type: CONSTRAINT; Schema: casework; Owner: -
--

ALTER TABLE ONLY casework.runs
    ADD CONSTRAINT runs_pkey PRIMARY KEY (id);

--
-- Name: sessions sessions_pkey; Type: CONSTRAINT; Schema: casework; Owner: -
--

ALTER TABLE ONLY casework.sessions
    ADD CONSTRAINT sessions_pkey PRIMARY KEY (id);

--
-- Name: builds builds_pkey; Type: CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.builds
    ADD CONSTRAINT builds_pkey PRIMARY KEY (id);

--
-- Name: clients clients_pkey; Type: CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.clients
    ADD CONSTRAINT clients_pkey PRIMARY KEY (id);

--
-- Name: edges edges_client_id_source_id_target_id_relation_key; Type: CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.edges
    ADD CONSTRAINT edges_client_id_source_id_target_id_relation_key UNIQUE (client_id, source_id, target_id, relation);

--
-- Name: edges edges_pkey; Type: CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.edges
    ADD CONSTRAINT edges_pkey PRIMARY KEY (id);

--
-- Name: evidence evidence_pkey; Type: CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.evidence
    ADD CONSTRAINT evidence_pkey PRIMARY KEY (id);

--
-- Name: messages messages_pkey; Type: CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.messages
    ADD CONSTRAINT messages_pkey PRIMARY KEY (id);

--
-- Name: model_calls model_calls_pkey; Type: CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.model_calls
    ADD CONSTRAINT model_calls_pkey PRIMARY KEY (id);

--
-- Name: nodes nodes_client_id_key_key; Type: CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.nodes
    ADD CONSTRAINT nodes_client_id_key_key UNIQUE (client_id, key);

--
-- Name: nodes nodes_pkey; Type: CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.nodes
    ADD CONSTRAINT nodes_pkey PRIMARY KEY (id);

--
-- Name: repairs repairs_pkey; Type: CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.repairs
    ADD CONSTRAINT repairs_pkey PRIMARY KEY (id);

--
-- Name: sources sources_pkey; Type: CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.sources
    ADD CONSTRAINT sources_pkey PRIMARY KEY (id);

--
-- Name: threads threads_pkey; Type: CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.threads
    ADD CONSTRAINT threads_pkey PRIMARY KEY (id);

--
-- Name: audit_events audit_events_pkey; Type: CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.audit_events
    ADD CONSTRAINT audit_events_pkey PRIMARY KEY (id);

--
-- Name: audit_trails audit_trails_pkey; Type: CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.audit_trails
    ADD CONSTRAINT audit_trails_pkey PRIMARY KEY (owner);

--
-- Name: documents documents_pkey; Type: CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.documents
    ADD CONSTRAINT documents_pkey PRIMARY KEY (id);

--
-- Name: evaluations evaluations_pkey; Type: CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.evaluations
    ADD CONSTRAINT evaluations_pkey PRIMARY KEY (id);

--
-- Name: evaluations evaluations_run_id_number_key; Type: CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.evaluations
    ADD CONSTRAINT evaluations_run_id_number_key UNIQUE (run_id, number);

--
-- Name: extracted_field_spans extracted_field_spans_pkey; Type: CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.extracted_field_spans
    ADD CONSTRAINT extracted_field_spans_pkey PRIMARY KEY (extracted_field_id, span_id);

--
-- Name: extracted_fields extracted_fields_document_id_name_key; Type: CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.extracted_fields
    ADD CONSTRAINT extracted_fields_document_id_name_key UNIQUE (document_id, name);

--
-- Name: extracted_fields extracted_fields_pkey; Type: CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.extracted_fields
    ADD CONSTRAINT extracted_fields_pkey PRIMARY KEY (id);

--
-- Name: finding_evidence finding_evidence_pkey; Type: CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.finding_evidence
    ADD CONSTRAINT finding_evidence_pkey PRIMARY KEY (id);

--
-- Name: finding_reviews finding_reviews_pkey; Type: CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.finding_reviews
    ADD CONSTRAINT finding_reviews_pkey PRIMARY KEY (id);

--
-- Name: findings findings_pkey; Type: CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.findings
    ADD CONSTRAINT findings_pkey PRIMARY KEY (id);

--
-- Name: findings findings_run_id_requirement_id_key; Type: CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.findings
    ADD CONSTRAINT findings_run_id_requirement_id_key UNIQUE (run_id, requirement_id);

--
-- Name: prescreen_runs prescreen_runs_pkey; Type: CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.prescreen_runs
    ADD CONSTRAINT prescreen_runs_pkey PRIMARY KEY (id);

--
-- Name: rule_versions rule_versions_owner_rule_id_version_key; Type: CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.rule_versions
    ADD CONSTRAINT rule_versions_owner_rule_id_version_key UNIQUE (owner, rule_id, version);

--
-- Name: rule_versions rule_versions_pkey; Type: CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.rule_versions
    ADD CONSTRAINT rule_versions_pkey PRIMARY KEY (id);

--
-- Name: spans spans_document_id_ref_key; Type: CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.spans
    ADD CONSTRAINT spans_document_id_ref_key UNIQUE (document_id, ref);

--
-- Name: spans spans_pkey; Type: CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.spans
    ADD CONSTRAINT spans_pkey PRIMARY KEY (id);

--
-- Name: rate_hits rate_hits_pkey; Type: CONSTRAINT; Schema: floorwalk; Owner: -
--

ALTER TABLE ONLY floorwalk.rate_hits
    ADD CONSTRAINT rate_hits_pkey PRIMARY KEY (id);

--
-- Name: approvals approvals_pkey; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.approvals
    ADD CONSTRAINT approvals_pkey PRIMARY KEY (id);

--
-- Name: audit_events audit_events_pkey; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.audit_events
    ADD CONSTRAINT audit_events_pkey PRIMARY KEY (id);

--
-- Name: conflicts conflicts_new_passage_id_old_passage_id_key; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.conflicts
    ADD CONSTRAINT conflicts_new_passage_id_old_passage_id_key UNIQUE (new_passage_id, old_passage_id);

--
-- Name: conflicts conflicts_pkey; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.conflicts
    ADD CONSTRAINT conflicts_pkey PRIMARY KEY (id);

--
-- Name: employers employers_owner_code_key; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.employers
    ADD CONSTRAINT employers_owner_code_key UNIQUE (owner, code);

--
-- Name: employers employers_pkey; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.employers
    ADD CONSTRAINT employers_pkey PRIMARY KEY (id);

--
-- Name: findings findings_pkey; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.findings
    ADD CONSTRAINT findings_pkey PRIMARY KEY (id);

--
-- Name: findings findings_run_id_rule_id_key; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.findings
    ADD CONSTRAINT findings_run_id_rule_id_key UNIQUE (run_id, rule_id);

--
-- Name: member_requests member_requests_pkey; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.member_requests
    ADD CONSTRAINT member_requests_pkey PRIMARY KEY (id);

--
-- Name: members members_owner_member_no_key; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.members
    ADD CONSTRAINT members_owner_member_no_key UNIQUE (owner, member_no);

--
-- Name: members members_pkey; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.members
    ADD CONSTRAINT members_pkey PRIMARY KEY (id);

--
-- Name: messages messages_pkey; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.messages
    ADD CONSTRAINT messages_pkey PRIMARY KEY (id);

--
-- Name: passages passages_pkey; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.passages
    ADD CONSTRAINT passages_pkey PRIMARY KEY (id);

--
-- Name: passages passages_source_id_ordinal_key; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.passages
    ADD CONSTRAINT passages_source_id_ordinal_key UNIQUE (source_id, ordinal);

--
-- Name: rate_hits rate_hits_pkey; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.rate_hits
    ADD CONSTRAINT rate_hits_pkey PRIMARY KEY (id);

--
-- Name: remittances remittances_pkey; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.remittances
    ADD CONSTRAINT remittances_pkey PRIMARY KEY (id);

--
-- Name: rule_versions rule_versions_owner_rule_id_version_key; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.rule_versions
    ADD CONSTRAINT rule_versions_owner_rule_id_version_key UNIQUE (owner, rule_id, version);

--
-- Name: rule_versions rule_versions_pkey; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.rule_versions
    ADD CONSTRAINT rule_versions_pkey PRIMARY KEY (id);

--
-- Name: run_steps run_steps_pkey; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.run_steps
    ADD CONSTRAINT run_steps_pkey PRIMARY KEY (run_id, step_id);

--
-- Name: runs runs_pkey; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.runs
    ADD CONSTRAINT runs_pkey PRIMARY KEY (id);

--
-- Name: sandboxes sandboxes_pkey; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.sandboxes
    ADD CONSTRAINT sandboxes_pkey PRIMARY KEY (session_id);

--
-- Name: schedule_lines schedule_lines_pkey; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.schedule_lines
    ADD CONSTRAINT schedule_lines_pkey PRIMARY KEY (id);

--
-- Name: schedules schedules_owner_employer_id_period_key; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.schedules
    ADD CONSTRAINT schedules_owner_employer_id_period_key UNIQUE (owner, employer_id, period);

--
-- Name: schedules schedules_pkey; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.schedules
    ADD CONSTRAINT schedules_pkey PRIMARY KEY (id);

--
-- Name: sessions sessions_pkey; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.sessions
    ADD CONSTRAINT sessions_pkey PRIMARY KEY (id);

--
-- Name: skill_versions skill_versions_owner_skill_id_version_key; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.skill_versions
    ADD CONSTRAINT skill_versions_owner_skill_id_version_key UNIQUE (owner, skill_id, version);

--
-- Name: skill_versions skill_versions_pkey; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.skill_versions
    ADD CONSTRAINT skill_versions_pkey PRIMARY KEY (id);

--
-- Name: sources sources_pkey; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.sources
    ADD CONSTRAINT sources_pkey PRIMARY KEY (id);

--
-- Name: staff staff_owner_key_key; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.staff
    ADD CONSTRAINT staff_owner_key_key UNIQUE (owner, key);

--
-- Name: staff staff_pkey; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.staff
    ADD CONSTRAINT staff_pkey PRIMARY KEY (id);

--
-- Name: workspaces workspaces_pkey; Type: CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.workspaces
    ADD CONSTRAINT workspaces_pkey PRIMARY KEY (owner);

--
-- Name: rate_hits rate_hits_pkey; Type: CONSTRAINT; Schema: helio; Owner: -
--

ALTER TABLE ONLY helio.rate_hits
    ADD CONSTRAINT rate_hits_pkey PRIMARY KEY (id);

--
-- Name: ask_sessions ask_sessions_pkey; Type: CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.ask_sessions
    ADD CONSTRAINT ask_sessions_pkey PRIMARY KEY (id);

--
-- Name: builds builds_ask_session_id_position_key; Type: CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.builds
    ADD CONSTRAINT builds_ask_session_id_position_key UNIQUE (ask_session_id, "position");

--
-- Name: builds builds_pkey; Type: CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.builds
    ADD CONSTRAINT builds_pkey PRIMARY KEY (id);

--
-- Name: rate_hits rate_hits_pkey; Type: CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.rate_hits
    ADD CONSTRAINT rate_hits_pkey PRIMARY KEY (id);

--
-- Name: audit_events audit_events_pkey; Type: CONSTRAINT; Schema: loupe; Owner: -
--

ALTER TABLE ONLY loupe.audit_events
    ADD CONSTRAINT audit_events_pkey PRIMARY KEY (id);

--
-- Name: examination_events examination_events_pkey; Type: CONSTRAINT; Schema: loupe; Owner: -
--

ALTER TABLE ONLY loupe.examination_events
    ADD CONSTRAINT examination_events_pkey PRIMARY KEY (seq);

--
-- Name: examinations examinations_pkey; Type: CONSTRAINT; Schema: loupe; Owner: -
--

ALTER TABLE ONLY loupe.examinations
    ADD CONSTRAINT examinations_pkey PRIMARY KEY (id);

--
-- Name: model_calls model_calls_pkey; Type: CONSTRAINT; Schema: loupe; Owner: -
--

ALTER TABLE ONLY loupe.model_calls
    ADD CONSTRAINT model_calls_pkey PRIMARY KEY (id);

--
-- Name: owners owners_pkey; Type: CONSTRAINT; Schema: loupe; Owner: -
--

ALTER TABLE ONLY loupe.owners
    ADD CONSTRAINT owners_pkey PRIMARY KEY (owner);

--
-- Name: rate_events rate_events_pkey; Type: CONSTRAINT; Schema: loupe; Owner: -
--

ALTER TABLE ONLY loupe.rate_events
    ADD CONSTRAINT rate_events_pkey PRIMARY KEY (id);

--
-- Name: rulebooks rulebooks_owner_version_key; Type: CONSTRAINT; Schema: loupe; Owner: -
--

ALTER TABLE ONLY loupe.rulebooks
    ADD CONSTRAINT rulebooks_owner_version_key UNIQUE (owner, version);

--
-- Name: rulebooks rulebooks_pkey; Type: CONSTRAINT; Schema: loupe; Owner: -
--

ALTER TABLE ONLY loupe.rulebooks
    ADD CONSTRAINT rulebooks_pkey PRIMARY KEY (id);

--
-- Name: toolkit_snapshots toolkit_snapshots_pkey; Type: CONSTRAINT; Schema: loupe; Owner: -
--

ALTER TABLE ONLY loupe.toolkit_snapshots
    ADD CONSTRAINT toolkit_snapshots_pkey PRIMARY KEY (requirements_hash);

--
-- Name: uploads uploads_pkey; Type: CONSTRAINT; Schema: loupe; Owner: -
--

ALTER TABLE ONLY loupe.uploads
    ADD CONSTRAINT uploads_pkey PRIMARY KEY (id);

--
-- Name: uploads uploads_storage_path_key; Type: CONSTRAINT; Schema: loupe; Owner: -
--

ALTER TABLE ONLY loupe.uploads
    ADD CONSTRAINT uploads_storage_path_key UNIQUE (storage_path);

--
-- Name: model_calls model_calls_pkey; Type: CONSTRAINT; Schema: name_extraction; Owner: -
--

ALTER TABLE ONLY name_extraction.model_calls
    ADD CONSTRAINT model_calls_pkey PRIMARY KEY (id);

--
-- Name: rulebooks rulebooks_owner_version_key; Type: CONSTRAINT; Schema: name_extraction; Owner: -
--

ALTER TABLE ONLY name_extraction.rulebooks
    ADD CONSTRAINT rulebooks_owner_version_key UNIQUE (owner, version);

--
-- Name: rulebooks rulebooks_pkey; Type: CONSTRAINT; Schema: name_extraction; Owner: -
--

ALTER TABLE ONLY name_extraction.rulebooks
    ADD CONSTRAINT rulebooks_pkey PRIMARY KEY (id);

--
-- Name: run_events run_events_pkey; Type: CONSTRAINT; Schema: name_extraction; Owner: -
--

ALTER TABLE ONLY name_extraction.run_events
    ADD CONSTRAINT run_events_pkey PRIMARY KEY (seq);

--
-- Name: runs runs_pkey; Type: CONSTRAINT; Schema: name_extraction; Owner: -
--

ALTER TABLE ONLY name_extraction.runs
    ADD CONSTRAINT runs_pkey PRIMARY KEY (id);

--
-- Name: uploads uploads_pkey; Type: CONSTRAINT; Schema: name_extraction; Owner: -
--

ALTER TABLE ONLY name_extraction.uploads
    ADD CONSTRAINT uploads_pkey PRIMARY KEY (id);

--
-- Name: uploads uploads_storage_path_key; Type: CONSTRAINT; Schema: name_extraction; Owner: -
--

ALTER TABLE ONLY name_extraction.uploads
    ADD CONSTRAINT uploads_storage_path_key UNIQUE (storage_path);

--
-- Name: approvals approvals_pkey; Type: CONSTRAINT; Schema: operator; Owner: -
--

ALTER TABLE ONLY operator.approvals
    ADD CONSTRAINT approvals_pkey PRIMARY KEY (id);

--
-- Name: manifests manifests_pkey; Type: CONSTRAINT; Schema: operator; Owner: -
--

ALTER TABLE ONLY operator.manifests
    ADD CONSTRAINT manifests_pkey PRIMARY KEY (id);

--
-- Name: rulebooks rulebooks_owner_version_key; Type: CONSTRAINT; Schema: operator; Owner: -
--

ALTER TABLE ONLY operator.rulebooks
    ADD CONSTRAINT rulebooks_owner_version_key UNIQUE (owner, version);

--
-- Name: rulebooks rulebooks_pkey; Type: CONSTRAINT; Schema: operator; Owner: -
--

ALTER TABLE ONLY operator.rulebooks
    ADD CONSTRAINT rulebooks_pkey PRIMARY KEY (id);

--
-- Name: run_events run_events_pkey; Type: CONSTRAINT; Schema: operator; Owner: -
--

ALTER TABLE ONLY operator.run_events
    ADD CONSTRAINT run_events_pkey PRIMARY KEY (seq);

--
-- Name: runs runs_pkey; Type: CONSTRAINT; Schema: operator; Owner: -
--

ALTER TABLE ONLY operator.runs
    ADD CONSTRAINT runs_pkey PRIMARY KEY (id);

--
-- Name: rate_hits rate_hits_pkey; Type: CONSTRAINT; Schema: prism; Owner: -
--

ALTER TABLE ONLY prism.rate_hits
    ADD CONSTRAINT rate_hits_pkey PRIMARY KEY (id);

--
-- Name: audit_events audit_events_pkey; Type: CONSTRAINT; Schema: process_transfer; Owner: -
--

ALTER TABLE ONLY process_transfer.audit_events
    ADD CONSTRAINT audit_events_pkey PRIMARY KEY (id);

--
-- Name: model_calls model_calls_pkey; Type: CONSTRAINT; Schema: process_transfer; Owner: -
--

ALTER TABLE ONLY process_transfer.model_calls
    ADD CONSTRAINT model_calls_pkey PRIMARY KEY (id);

--
-- Name: runs runs_pkey; Type: CONSTRAINT; Schema: process_transfer; Owner: -
--

ALTER TABLE ONLY process_transfer.runs
    ADD CONSTRAINT runs_pkey PRIMARY KEY (id);

--
-- Name: settings settings_pkey; Type: CONSTRAINT; Schema: process_transfer; Owner: -
--

ALTER TABLE ONLY process_transfer.settings
    ADD CONSTRAINT settings_pkey PRIMARY KEY (owner);

--
-- Name: calls calls_pkey; Type: CONSTRAINT; Schema: switchboard; Owner: -
--

ALTER TABLE ONLY switchboard.calls
    ADD CONSTRAINT calls_pkey PRIMARY KEY (id);

--
-- Name: events events_pkey; Type: CONSTRAINT; Schema: switchboard; Owner: -
--

ALTER TABLE ONLY switchboard.events
    ADD CONSTRAINT events_pkey PRIMARY KEY (id);

--
-- Name: rate_hits rate_hits_pkey; Type: CONSTRAINT; Schema: switchboard; Owner: -
--

ALTER TABLE ONLY switchboard.rate_hits
    ADD CONSTRAINT rate_hits_pkey PRIMARY KEY (id);

--
-- Name: records_archive records_archive_pkey; Type: CONSTRAINT; Schema: switchboard; Owner: -
--

ALTER TABLE ONLY switchboard.records_archive
    ADD CONSTRAINT records_archive_pkey PRIMARY KEY (id, deleted_at);

--
-- Name: records records_owner_kind_ref_key; Type: CONSTRAINT; Schema: switchboard; Owner: -
--

ALTER TABLE ONLY switchboard.records
    ADD CONSTRAINT records_owner_kind_ref_key UNIQUE (owner, kind, ref);

--
-- Name: records records_pkey; Type: CONSTRAINT; Schema: switchboard; Owner: -
--

ALTER TABLE ONLY switchboard.records
    ADD CONSTRAINT records_pkey PRIMARY KEY (id);

--
-- Name: rule_versions rule_versions_owner_rule_id_version_key; Type: CONSTRAINT; Schema: switchboard; Owner: -
--

ALTER TABLE ONLY switchboard.rule_versions
    ADD CONSTRAINT rule_versions_owner_rule_id_version_key UNIQUE (owner, rule_id, version);

--
-- Name: rule_versions rule_versions_pkey; Type: CONSTRAINT; Schema: switchboard; Owner: -
--

ALTER TABLE ONLY switchboard.rule_versions
    ADD CONSTRAINT rule_versions_pkey PRIMARY KEY (id);

--
-- Name: workspaces workspaces_pkey; Type: CONSTRAINT; Schema: switchboard; Owner: -
--

ALTER TABLE ONLY switchboard.workspaces
    ADD CONSTRAINT workspaces_pkey PRIMARY KEY (owner);

--
-- Name: rate_hits rate_hits_pkey; Type: CONSTRAINT; Schema: vellum; Owner: -
--

ALTER TABLE ONLY vellum.rate_hits
    ADD CONSTRAINT rate_hits_pkey PRIMARY KEY (id);

--
-- Name: attempts_created_at_idx; Type: INDEX; Schema: access; Owner: -
--

CREATE INDEX attempts_created_at_idx ON access.attempts USING btree (created_at);

--
-- Name: attempts_kind_created_at_failed_idx; Type: INDEX; Schema: access; Owner: -
--

CREATE INDEX attempts_kind_created_at_failed_idx ON access.attempts USING btree (kind, created_at) WHERE (NOT succeeded);

--
-- Name: attempts_visitor_hash_kind_created_at_idx; Type: INDEX; Schema: access; Owner: -
--

CREATE INDEX attempts_visitor_hash_kind_created_at_idx ON access.attempts USING btree (visitor_hash, kind, created_at);

--
-- Name: guest_passes_created_by_idx; Type: INDEX; Schema: access; Owner: -
--

CREATE INDEX guest_passes_created_by_idx ON access.guest_passes USING btree (created_by);

--
-- Name: guest_passes_deleted_at_idx; Type: INDEX; Schema: access; Owner: -
--

CREATE INDEX guest_passes_deleted_at_idx ON access.guest_passes USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);

--
-- Name: guest_passes_expires_at_idx; Type: INDEX; Schema: access; Owner: -
--

CREATE INDEX guest_passes_expires_at_idx ON access.guest_passes USING btree (expires_at);

--
-- Name: guest_sessions_guest_pass_id_idx; Type: INDEX; Schema: access; Owner: -
--

CREATE INDEX guest_sessions_guest_pass_id_idx ON access.guest_sessions USING btree (guest_pass_id);

--
-- Name: redeemed_oauth_codes_expires_at_idx; Type: INDEX; Schema: access; Owner: -
--

CREATE INDEX redeemed_oauth_codes_expires_at_idx ON access.redeemed_oauth_codes USING btree (expires_at);

--
-- Name: storage_purge_queued_at_idx; Type: INDEX; Schema: access; Owner: -
--

CREATE INDEX storage_purge_queued_at_idx ON access.storage_purge USING btree (queued_at, id);

--
-- Name: accounts_customer_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX accounts_customer_idx ON bank.accounts USING btree (owner, customer_id);

--
-- Name: alerts_open_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX alerts_open_idx ON bank.alerts USING btree (owner) WHERE (status = 'open'::text);

--
-- Name: alerts_owner_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX alerts_owner_idx ON bank.alerts USING btree (owner, created_at DESC);

--
-- Name: approvals_owner_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX approvals_owner_idx ON bank.approvals USING btree (owner, created_at DESC);

--
-- Name: audit_events_owner_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX audit_events_owner_idx ON bank.audit_events USING btree (owner, id DESC);

--
-- Name: audit_events_session_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX audit_events_session_idx ON bank.audit_events USING btree (session_id, id DESC) WHERE (session_id IS NOT NULL);

--
-- Name: card_authorisations_card_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX card_authorisations_card_idx ON bank.card_authorisations USING btree (card_id, created_at DESC);

--
-- Name: card_authorisations_open_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX card_authorisations_open_idx ON bank.card_authorisations USING btree (owner, authorised_on) WHERE (status = 'authorised'::text);

--
-- Name: cards_account_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX cards_account_idx ON bank.cards USING btree (owner, account_id);

--
-- Name: confirmations_owner_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX confirmations_owner_idx ON bank.confirmations USING btree (owner, created_at DESC);

--
-- Name: customers_owner_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX customers_owner_idx ON bank.customers USING btree (owner, created_at);

--
-- Name: growth_requests_issue_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX growth_requests_issue_idx ON bank.growth_requests USING btree (issue_number) WHERE (issue_number IS NOT NULL);

--
-- Name: growth_requests_owner_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX growth_requests_owner_idx ON bank.growth_requests USING btree (owner, created_at DESC);

--
-- Name: holds_account_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX holds_account_idx ON bank.holds USING btree (account_id) WHERE (status = 'active'::text);

--
-- Name: holds_owner_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX holds_owner_idx ON bank.holds USING btree (owner, created_at DESC);

--
-- Name: journal_entries_owner_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX journal_entries_owner_idx ON bank.journal_entries USING btree (owner, id DESC);

--
-- Name: loan_instalments_due_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX loan_instalments_due_idx ON bank.loan_instalments USING btree (owner, due_on) WHERE (status <> 'paid'::text);

--
-- Name: loans_customer_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX loans_customer_idx ON bank.loans USING btree (owner, customer_id);

--
-- Name: messages_session_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX messages_session_idx ON bank.messages USING btree (session_id, created_at);

--
-- Name: notifications_owner_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX notifications_owner_idx ON bank.notifications USING btree (owner, created_at DESC);

--
-- Name: outbox_pending_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX outbox_pending_idx ON bank.outbox USING btree (owner, id) WHERE (status = ANY (ARRAY['pending'::text, 'dispatched'::text]));

--
-- Name: payees_customer_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX payees_customer_idx ON bank.payees USING btree (owner, customer_id);

--
-- Name: payments_clearing_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX payments_clearing_idx ON bank.payments USING btree (owner, settles_on) WHERE (status = 'clearing'::text);

--
-- Name: payments_from_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX payments_from_idx ON bank.payments USING btree (from_account_id, created_at DESC);

--
-- Name: payments_owner_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX payments_owner_idx ON bank.payments USING btree (owner, created_at DESC);

--
-- Name: postings_account_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX postings_account_idx ON bank.postings USING btree (account_id, id DESC);

--
-- Name: postings_entry_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX postings_entry_idx ON bank.postings USING btree (entry_id);

--
-- Name: rate_hits_created_at_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX rate_hits_created_at_idx ON bank.rate_hits USING btree (created_at);

--
-- Name: rate_hits_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX rate_hits_idx ON bank.rate_hits USING btree (visitor_hash, kind, created_at DESC);

--
-- Name: sessions_deleted_at_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX sessions_deleted_at_idx ON bank.sessions USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);

--
-- Name: sessions_owner_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX sessions_owner_idx ON bank.sessions USING btree (owner, updated_at DESC);

--
-- Name: standing_orders_due_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX standing_orders_due_idx ON bank.standing_orders USING btree (owner, next_run_on) WHERE (status = 'active'::text);

--
-- Name: workflow_runs_active_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX workflow_runs_active_idx ON bank.workflow_runs USING btree (owner) WHERE (status = ANY (ARRAY['running'::text, 'sleeping'::text, 'waiting'::text]));

--
-- Name: workflow_runs_outbox_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE UNIQUE INDEX workflow_runs_outbox_idx ON bank.workflow_runs USING btree (outbox_id);

--
-- Name: workflow_runs_owner_idx; Type: INDEX; Schema: bank; Owner: -
--

CREATE INDEX workflow_runs_owner_idx ON bank.workflow_runs USING btree (owner, started_at DESC);

--
-- Name: board_items_owner_idx; Type: INDEX; Schema: canvas; Owner: -
--

CREATE INDEX board_items_owner_idx ON canvas.board_items USING btree (owner);

--
-- Name: board_items_view_idx; Type: INDEX; Schema: canvas; Owner: -
--

CREATE INDEX board_items_view_idx ON canvas.board_items USING btree (view_id);

--
-- Name: boards_owner_idx; Type: INDEX; Schema: canvas; Owner: -
--

CREATE INDEX boards_owner_idx ON canvas.boards USING btree (owner, updated_at DESC);

--
-- Name: conversations_deleted_idx; Type: INDEX; Schema: canvas; Owner: -
--

CREATE INDEX conversations_deleted_idx ON canvas.conversations USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);

--
-- Name: conversations_owner_idx; Type: INDEX; Schema: canvas; Owner: -
--

CREATE INDEX conversations_owner_idx ON canvas.conversations USING btree (owner, updated_at DESC);

--
-- Name: events_owner_idx; Type: INDEX; Schema: canvas; Owner: -
--

CREATE INDEX events_owner_idx ON canvas.events USING btree (owner, id DESC);

--
-- Name: events_question_idx; Type: INDEX; Schema: canvas; Owner: -
--

CREATE INDEX events_question_idx ON canvas.events USING btree (owner, question_id, id);

--
-- Name: events_view_idx; Type: INDEX; Schema: canvas; Owner: -
--

CREATE INDEX events_view_idx ON canvas.events USING btree (owner, view_id, id);

--
-- Name: messages_conversation_idx; Type: INDEX; Schema: canvas; Owner: -
--

CREATE INDEX messages_conversation_idx ON canvas.messages USING btree (conversation_id, created_at);

--
-- Name: messages_owner_idx; Type: INDEX; Schema: canvas; Owner: -
--

CREATE INDEX messages_owner_idx ON canvas.messages USING btree (owner);

--
-- Name: rate_hits_owner_idx; Type: INDEX; Schema: canvas; Owner: -
--

CREATE INDEX rate_hits_owner_idx ON canvas.rate_hits USING btree (owner);

--
-- Name: rate_hits_visitor_idx; Type: INDEX; Schema: canvas; Owner: -
--

CREATE INDEX rate_hits_visitor_idx ON canvas.rate_hits USING btree (visitor_hash, kind, created_at DESC);

--
-- Name: refreshes_board_idx; Type: INDEX; Schema: canvas; Owner: -
--

CREATE INDEX refreshes_board_idx ON canvas.refreshes USING btree (board_id, created_at DESC);

--
-- Name: refreshes_owner_idx; Type: INDEX; Schema: canvas; Owner: -
--

CREATE INDEX refreshes_owner_idx ON canvas.refreshes USING btree (owner);

--
-- Name: uploads_owner_idx; Type: INDEX; Schema: canvas; Owner: -
--

CREATE INDEX uploads_owner_idx ON canvas.uploads USING btree (owner, created_at DESC);

--
-- Name: views_conversation_idx; Type: INDEX; Schema: canvas; Owner: -
--

CREATE INDEX views_conversation_idx ON canvas.views USING btree (conversation_id, created_at);

--
-- Name: views_deleted_idx; Type: INDEX; Schema: canvas; Owner: -
--

CREATE INDEX views_deleted_idx ON canvas.views USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);

--
-- Name: views_owner_idx; Type: INDEX; Schema: canvas; Owner: -
--

CREATE INDEX views_owner_idx ON canvas.views USING btree (owner, created_at DESC);

--
-- Name: chat_turns_created_at_idx; Type: INDEX; Schema: casework; Owner: -
--

CREATE INDEX chat_turns_created_at_idx ON casework.chat_turns USING btree (created_at);

--
-- Name: chat_turns_session_id_idx; Type: INDEX; Schema: casework; Owner: -
--

CREATE INDEX chat_turns_session_id_idx ON casework.chat_turns USING btree (session_id);

--
-- Name: chat_turns_visitor_hash_created_at_idx; Type: INDEX; Schema: casework; Owner: -
--

CREATE INDEX chat_turns_visitor_hash_created_at_idx ON casework.chat_turns USING btree (visitor_hash, created_at);

--
-- Name: documents_case_file_slug_idx; Type: INDEX; Schema: casework; Owner: -
--

CREATE INDEX documents_case_file_slug_idx ON casework.documents USING btree (case_file_slug);

--
-- Name: documents_session_id_idx; Type: INDEX; Schema: casework; Owner: -
--

CREATE INDEX documents_session_id_idx ON casework.documents USING btree (session_id);

--
-- Name: documents_upload_storage_path_key; Type: INDEX; Schema: casework; Owner: -
--

CREATE UNIQUE INDEX documents_upload_storage_path_key ON casework.documents USING btree (storage_path) WHERE (session_id IS NOT NULL);

--
-- Name: messages_session_id_idx; Type: INDEX; Schema: casework; Owner: -
--

CREATE INDEX messages_session_id_idx ON casework.messages USING btree (session_id, id);

--
-- Name: model_calls_created_at_idx; Type: INDEX; Schema: casework; Owner: -
--

CREATE INDEX model_calls_created_at_idx ON casework.model_calls USING btree (created_at);

--
-- Name: model_calls_run_id_idx; Type: INDEX; Schema: casework; Owner: -
--

CREATE INDEX model_calls_run_id_idx ON casework.model_calls USING btree (run_id);

--
-- Name: model_calls_session_id_created_at_idx; Type: INDEX; Schema: casework; Owner: -
--

CREATE INDEX model_calls_session_id_created_at_idx ON casework.model_calls USING btree (session_id, created_at);

--
-- Name: model_calls_session_id_idx; Type: INDEX; Schema: casework; Owner: -
--

CREATE INDEX model_calls_session_id_idx ON casework.model_calls USING btree (session_id);

--
-- Name: questions_run_id_idx; Type: INDEX; Schema: casework; Owner: -
--

CREATE INDEX questions_run_id_idx ON casework.questions USING btree (run_id);

--
-- Name: runs_created_at_idx; Type: INDEX; Schema: casework; Owner: -
--

CREATE INDEX runs_created_at_idx ON casework.runs USING btree (created_at);

--
-- Name: runs_session_id_idx; Type: INDEX; Schema: casework; Owner: -
--

CREATE INDEX runs_session_id_idx ON casework.runs USING btree (session_id, created_at);

--
-- Name: runs_visitor_hash_created_at_idx; Type: INDEX; Schema: casework; Owner: -
--

CREATE INDEX runs_visitor_hash_created_at_idx ON casework.runs USING btree (visitor_hash, created_at);

--
-- Name: sessions_expires_at_idx; Type: INDEX; Schema: casework; Owner: -
--

CREATE INDEX sessions_expires_at_idx ON casework.sessions USING btree (expires_at);

--
-- Name: sessions_owner_last_active_at_idx; Type: INDEX; Schema: casework; Owner: -
--

CREATE INDEX sessions_owner_last_active_at_idx ON casework.sessions USING btree (owner, last_active_at DESC) WHERE (owner IS NOT NULL);

--
-- Name: builds_client_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX builds_client_idx ON client_manager.builds USING btree (client_id, created_at DESC);

--
-- Name: builds_created_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX builds_created_idx ON client_manager.builds USING btree (created_at);

--
-- Name: builds_visitor_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX builds_visitor_idx ON client_manager.builds USING btree (visitor_hash, created_at);

--
-- Name: clients_deleted_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX clients_deleted_idx ON client_manager.clients USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);

--
-- Name: clients_expires_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX clients_expires_idx ON client_manager.clients USING btree (expires_at) WHERE (NOT is_sample);

--
-- Name: clients_owner_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX clients_owner_idx ON client_manager.clients USING btree (owner, created_at DESC) WHERE (owner IS NOT NULL);

--
-- Name: clients_sample_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX clients_sample_idx ON client_manager.clients USING btree (created_at) WHERE is_sample;

--
-- Name: clients_session_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX clients_session_idx ON client_manager.clients USING btree (session_id, created_at DESC);

--
-- Name: clients_visitor_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX clients_visitor_idx ON client_manager.clients USING btree (visitor_hash, created_at);

--
-- Name: edges_client_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX edges_client_idx ON client_manager.edges USING btree (client_id);

--
-- Name: edges_source_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX edges_source_idx ON client_manager.edges USING btree (source_id);

--
-- Name: edges_target_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX edges_target_idx ON client_manager.edges USING btree (target_id);

--
-- Name: evidence_client_source_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX evidence_client_source_idx ON client_manager.evidence USING btree (client_id, source_id);

--
-- Name: evidence_edge_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX evidence_edge_idx ON client_manager.evidence USING btree (edge_id);

--
-- Name: evidence_node_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX evidence_node_idx ON client_manager.evidence USING btree (node_id);

--
-- Name: evidence_source_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX evidence_source_idx ON client_manager.evidence USING btree (source_id);

--
-- Name: messages_asks_created_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX messages_asks_created_idx ON client_manager.messages USING btree (created_at) WHERE ((role = 'user'::text) AND (mode = ANY (ARRAY['ask'::text, 'research'::text])));

--
-- Name: messages_thread_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX messages_thread_idx ON client_manager.messages USING btree (client_id, session_id, created_at);

--
-- Name: messages_thread_idx2; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX messages_thread_idx2 ON client_manager.messages USING btree (thread_id, created_at) WHERE (thread_id IS NOT NULL);

--
-- Name: messages_visitor_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX messages_visitor_idx ON client_manager.messages USING btree (visitor_hash, created_at);

--
-- Name: model_calls_build_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX model_calls_build_idx ON client_manager.model_calls USING btree (build_id);

--
-- Name: model_calls_client_created_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX model_calls_client_created_idx ON client_manager.model_calls USING btree (client_id, created_at) WHERE (client_id IS NOT NULL);

--
-- Name: model_calls_client_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX model_calls_client_idx ON client_manager.model_calls USING btree (client_id);

--
-- Name: model_calls_created_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX model_calls_created_idx ON client_manager.model_calls USING btree (created_at);

--
-- Name: model_calls_owner_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX model_calls_owner_idx ON client_manager.model_calls USING btree (owner, created_at) WHERE (owner IS NOT NULL);

--
-- Name: model_calls_visitor_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX model_calls_visitor_idx ON client_manager.model_calls USING btree (visitor_hash, created_at);

--
-- Name: nodes_client_category_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX nodes_client_category_idx ON client_manager.nodes USING btree (client_id, category);

--
-- Name: nodes_embedding_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX nodes_embedding_idx ON client_manager.nodes USING hnsw (embedding extensions.vector_cosine_ops);

--
-- Name: nodes_search_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX nodes_search_idx ON client_manager.nodes USING gin (search);

--
-- Name: repairs_build_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX repairs_build_idx ON client_manager.repairs USING btree (build_id);

--
-- Name: sources_client_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX sources_client_idx ON client_manager.sources USING btree (client_id);

--
-- Name: threads_deleted_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX threads_deleted_idx ON client_manager.threads USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);

--
-- Name: threads_owner_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX threads_owner_idx ON client_manager.threads USING btree (owner, updated_at DESC) WHERE (owner IS NOT NULL);

--
-- Name: threads_session_idx; Type: INDEX; Schema: client_manager; Owner: -
--

CREATE INDEX threads_session_idx ON client_manager.threads USING btree (session_id, updated_at DESC);

--
-- Name: audit_events_owner_id_idx; Type: INDEX; Schema: document_compliance; Owner: -
--

CREATE INDEX audit_events_owner_id_idx ON document_compliance.audit_events USING btree (owner, id DESC);

--
-- Name: audit_events_owner_run_idx; Type: INDEX; Schema: document_compliance; Owner: -
--

CREATE INDEX audit_events_owner_run_idx ON document_compliance.audit_events USING btree (owner, run_id, id DESC) WHERE (run_id IS NOT NULL);

--
-- Name: documents_run_id_idx; Type: INDEX; Schema: document_compliance; Owner: -
--

CREATE INDEX documents_run_id_idx ON document_compliance.documents USING btree (run_id);

--
-- Name: extracted_field_spans_span_id_idx; Type: INDEX; Schema: document_compliance; Owner: -
--

CREATE INDEX extracted_field_spans_span_id_idx ON document_compliance.extracted_field_spans USING btree (span_id);

--
-- Name: finding_evidence_document_id_idx; Type: INDEX; Schema: document_compliance; Owner: -
--

CREATE INDEX finding_evidence_document_id_idx ON document_compliance.finding_evidence USING btree (document_id);

--
-- Name: finding_evidence_extracted_field_id_idx; Type: INDEX; Schema: document_compliance; Owner: -
--

CREATE INDEX finding_evidence_extracted_field_id_idx ON document_compliance.finding_evidence USING btree (extracted_field_id);

--
-- Name: finding_evidence_finding_id_idx; Type: INDEX; Schema: document_compliance; Owner: -
--

CREATE INDEX finding_evidence_finding_id_idx ON document_compliance.finding_evidence USING btree (finding_id);

--
-- Name: finding_evidence_span_id_idx; Type: INDEX; Schema: document_compliance; Owner: -
--

CREATE INDEX finding_evidence_span_id_idx ON document_compliance.finding_evidence USING btree (span_id);

--
-- Name: finding_reviews_run_id_idx; Type: INDEX; Schema: document_compliance; Owner: -
--

CREATE INDEX finding_reviews_run_id_idx ON document_compliance.finding_reviews USING btree (run_id, id);

--
-- Name: prescreen_runs_created_at_idx; Type: INDEX; Schema: document_compliance; Owner: -
--

CREATE INDEX prescreen_runs_created_at_idx ON document_compliance.prescreen_runs USING btree (created_at);

--
-- Name: prescreen_runs_expires_at_idx; Type: INDEX; Schema: document_compliance; Owner: -
--

CREATE INDEX prescreen_runs_expires_at_idx ON document_compliance.prescreen_runs USING btree (expires_at);

--
-- Name: prescreen_runs_owner_created_at_idx; Type: INDEX; Schema: document_compliance; Owner: -
--

CREATE INDEX prescreen_runs_owner_created_at_idx ON document_compliance.prescreen_runs USING btree (owner, created_at DESC) WHERE (owner IS NOT NULL);

--
-- Name: prescreen_runs_pack_slug_completed_idx; Type: INDEX; Schema: document_compliance; Owner: -
--

CREATE INDEX prescreen_runs_pack_slug_completed_idx ON document_compliance.prescreen_runs USING btree (pack_slug, completed_at DESC) WHERE (status = 'completed'::text);

--
-- Name: prescreen_runs_session_id_created_at_idx; Type: INDEX; Schema: document_compliance; Owner: -
--

CREATE INDEX prescreen_runs_session_id_created_at_idx ON document_compliance.prescreen_runs USING btree (session_id, created_at DESC) WHERE (session_id IS NOT NULL);

--
-- Name: prescreen_runs_visitor_hash_created_at_idx; Type: INDEX; Schema: document_compliance; Owner: -
--

CREATE INDEX prescreen_runs_visitor_hash_created_at_idx ON document_compliance.prescreen_runs USING btree (visitor_hash, created_at);

--
-- Name: rule_versions_owner_created_at_idx; Type: INDEX; Schema: document_compliance; Owner: -
--

CREATE INDEX rule_versions_owner_created_at_idx ON document_compliance.rule_versions USING btree (owner, created_at DESC);

--
-- Name: rate_hits_created_idx; Type: INDEX; Schema: floorwalk; Owner: -
--

CREATE INDEX rate_hits_created_idx ON floorwalk.rate_hits USING btree (created_at);

--
-- Name: rate_hits_visitor_idx; Type: INDEX; Schema: floorwalk; Owner: -
--

CREATE INDEX rate_hits_visitor_idx ON floorwalk.rate_hits USING btree (visitor_hash, kind, created_at DESC);

--
-- Name: approvals_pending_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX approvals_pending_idx ON harness.approvals USING btree (owner, requested_at DESC) WHERE (status = 'pending'::text);

--
-- Name: approvals_run_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX approvals_run_idx ON harness.approvals USING btree (run_id, requested_at);

--
-- Name: audit_events_owner_id_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX audit_events_owner_id_idx ON harness.audit_events USING btree (owner, id DESC);

--
-- Name: audit_events_owner_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX audit_events_owner_idx ON harness.audit_events USING btree (owner, created_at DESC);

--
-- Name: audit_events_session_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX audit_events_session_idx ON harness.audit_events USING btree (owner, session_id, id);

--
-- Name: conflicts_old_passage_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX conflicts_old_passage_idx ON harness.conflicts USING btree (old_passage_id);

--
-- Name: conflicts_owner_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX conflicts_owner_idx ON harness.conflicts USING btree (owner, status, created_at DESC);

--
-- Name: findings_run_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX findings_run_idx ON harness.findings USING btree (run_id, created_at);

--
-- Name: member_requests_member_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX member_requests_member_idx ON harness.member_requests USING btree (member_id);

--
-- Name: member_requests_owner_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX member_requests_owner_idx ON harness.member_requests USING btree (owner, received_on DESC);

--
-- Name: members_employer_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX members_employer_idx ON harness.members USING btree (employer_id);

--
-- Name: members_name_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX members_name_idx ON harness.members USING btree (owner, lower(full_name));

--
-- Name: messages_owner_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX messages_owner_idx ON harness.messages USING btree (owner, created_at DESC);

--
-- Name: messages_session_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX messages_session_idx ON harness.messages USING btree (session_id, created_at, id);

--
-- Name: passages_embedding_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX passages_embedding_idx ON harness.passages USING hnsw (embedding extensions.vector_cosine_ops);

--
-- Name: passages_owner_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX passages_owner_idx ON harness.passages USING btree (owner, source_id);

--
-- Name: passages_search_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX passages_search_idx ON harness.passages USING gin (search);

--
-- Name: passages_superseded_by_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX passages_superseded_by_idx ON harness.passages USING btree (superseded_by) WHERE (superseded_by IS NOT NULL);

--
-- Name: passages_unembedded_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX passages_unembedded_idx ON harness.passages USING btree (owner, id) WHERE (embedding IS NULL);

--
-- Name: rate_hits_owner_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX rate_hits_owner_idx ON harness.rate_hits USING btree (owner);

--
-- Name: rate_hits_visitor_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX rate_hits_visitor_idx ON harness.rate_hits USING btree (visitor_hash, kind, created_at DESC);

--
-- Name: remittances_employer_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX remittances_employer_idx ON harness.remittances USING btree (employer_id, period DESC);

--
-- Name: remittances_owner_period_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX remittances_owner_period_idx ON harness.remittances USING btree (owner, period);

--
-- Name: runs_active_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX runs_active_idx ON harness.runs USING btree (owner) WHERE (status = ANY (ARRAY['queued'::text, 'running'::text, 'waiting_approval'::text]));

--
-- Name: runs_owner_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX runs_owner_idx ON harness.runs USING btree (owner, created_at DESC);

--
-- Name: runs_session_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX runs_session_idx ON harness.runs USING btree (session_id, created_at DESC) WHERE (session_id IS NOT NULL);

--
-- Name: sandboxes_owner_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX sandboxes_owner_idx ON harness.sandboxes USING btree (owner);

--
-- Name: schedule_lines_member_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX schedule_lines_member_idx ON harness.schedule_lines USING btree (owner, member_no);

--
-- Name: schedule_lines_schedule_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX schedule_lines_schedule_idx ON harness.schedule_lines USING btree (schedule_id);

--
-- Name: schedules_employer_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX schedules_employer_idx ON harness.schedules USING btree (employer_id, period DESC);

--
-- Name: schedules_owner_period_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX schedules_owner_period_idx ON harness.schedules USING btree (owner, period);

--
-- Name: sessions_owner_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX sessions_owner_idx ON harness.sessions USING btree (owner, updated_at DESC);

--
-- Name: sessions_staff_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX sessions_staff_idx ON harness.sessions USING btree (staff_id, updated_at DESC);

--
-- Name: sources_deleted_at_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX sources_deleted_at_idx ON harness.sources USING btree (owner, deleted_at) WHERE (deleted_at IS NOT NULL);

--
-- Name: sources_owner_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX sources_owner_idx ON harness.sources USING btree (owner, created_at DESC);

--
-- Name: sources_seed_key_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE UNIQUE INDEX sources_seed_key_idx ON harness.sources USING btree (owner, seed_key) WHERE (seed_key IS NOT NULL);

--
-- Name: sources_session_idx; Type: INDEX; Schema: harness; Owner: -
--

CREATE INDEX sources_session_idx ON harness.sources USING btree (session_id) WHERE (session_id IS NOT NULL);

--
-- Name: rate_hits_bucket_created_idx; Type: INDEX; Schema: helio; Owner: -
--

CREATE INDEX rate_hits_bucket_created_idx ON helio.rate_hits USING btree (bucket, created_at DESC);

--
-- Name: rate_hits_visitor_bucket_idx; Type: INDEX; Schema: helio; Owner: -
--

CREATE INDEX rate_hits_visitor_bucket_idx ON helio.rate_hits USING btree (visitor_hash, bucket, created_at DESC);

--
-- Name: ask_sessions_expires_at_idx; Type: INDEX; Schema: ledger; Owner: -
--

CREATE INDEX ask_sessions_expires_at_idx ON ledger.ask_sessions USING btree (expires_at);

--
-- Name: ask_sessions_owner_created_at_idx; Type: INDEX; Schema: ledger; Owner: -
--

CREATE INDEX ask_sessions_owner_created_at_idx ON ledger.ask_sessions USING btree (owner, created_at DESC) WHERE (owner IS NOT NULL);

--
-- Name: builds_created_at_idx; Type: INDEX; Schema: ledger; Owner: -
--

CREATE INDEX builds_created_at_idx ON ledger.builds USING btree (created_at);

--
-- Name: builds_visitor_hash_created_at_idx; Type: INDEX; Schema: ledger; Owner: -
--

CREATE INDEX builds_visitor_hash_created_at_idx ON ledger.builds USING btree (visitor_hash, created_at);

--
-- Name: rate_hits_created_at_idx; Type: INDEX; Schema: ledger; Owner: -
--

CREATE INDEX rate_hits_created_at_idx ON ledger.rate_hits USING btree (created_at);

--
-- Name: rate_hits_visitor_hash_created_at_idx; Type: INDEX; Schema: ledger; Owner: -
--

CREATE INDEX rate_hits_visitor_hash_created_at_idx ON ledger.rate_hits USING btree (visitor_hash, created_at DESC);

--
-- Name: audit_events_owner_id_idx; Type: INDEX; Schema: loupe; Owner: -
--

CREATE INDEX audit_events_owner_id_idx ON loupe.audit_events USING btree (owner, id DESC);

--
-- Name: examination_events_examination_id_seq_idx; Type: INDEX; Schema: loupe; Owner: -
--

CREATE INDEX examination_events_examination_id_seq_idx ON loupe.examination_events USING btree (examination_id, seq);

--
-- Name: examinations_owner_started_at_idx; Type: INDEX; Schema: loupe; Owner: -
--

CREATE INDEX examinations_owner_started_at_idx ON loupe.examinations USING btree (owner, started_at DESC);

--
-- Name: examinations_visitor_hash_started_at_idx; Type: INDEX; Schema: loupe; Owner: -
--

CREATE INDEX examinations_visitor_hash_started_at_idx ON loupe.examinations USING btree (visitor_hash, started_at);

--
-- Name: model_calls_examination_id_idx; Type: INDEX; Schema: loupe; Owner: -
--

CREATE INDEX model_calls_examination_id_idx ON loupe.model_calls USING btree (examination_id);

--
-- Name: rate_events_owner_kind_at_idx; Type: INDEX; Schema: loupe; Owner: -
--

CREATE INDEX rate_events_owner_kind_at_idx ON loupe.rate_events USING btree (owner, kind, at);

--
-- Name: rate_events_visitor_kind_at_idx; Type: INDEX; Schema: loupe; Owner: -
--

CREATE INDEX rate_events_visitor_kind_at_idx ON loupe.rate_events USING btree (visitor_hash, kind, at);

--
-- Name: uploads_owner_created_at_idx; Type: INDEX; Schema: loupe; Owner: -
--

CREATE INDEX uploads_owner_created_at_idx ON loupe.uploads USING btree (owner, created_at DESC);

--
-- Name: model_calls_run_id_idx; Type: INDEX; Schema: name_extraction; Owner: -
--

CREATE INDEX model_calls_run_id_idx ON name_extraction.model_calls USING btree (run_id);

--
-- Name: run_events_run_id_seq_idx; Type: INDEX; Schema: name_extraction; Owner: -
--

CREATE INDEX run_events_run_id_seq_idx ON name_extraction.run_events USING btree (run_id, seq);

--
-- Name: runs_owner_started_at_idx; Type: INDEX; Schema: name_extraction; Owner: -
--

CREATE INDEX runs_owner_started_at_idx ON name_extraction.runs USING btree (owner, started_at DESC);

--
-- Name: runs_started_at_idx; Type: INDEX; Schema: name_extraction; Owner: -
--

CREATE INDEX runs_started_at_idx ON name_extraction.runs USING btree (started_at);

--
-- Name: runs_visitor_hash_started_at_idx; Type: INDEX; Schema: name_extraction; Owner: -
--

CREATE INDEX runs_visitor_hash_started_at_idx ON name_extraction.runs USING btree (visitor_hash, started_at);

--
-- Name: uploads_owner_created_at_idx; Type: INDEX; Schema: name_extraction; Owner: -
--

CREATE INDEX uploads_owner_created_at_idx ON name_extraction.uploads USING btree (owner, created_at DESC);

--
-- Name: approvals_run_idx; Type: INDEX; Schema: operator; Owner: -
--

CREATE INDEX approvals_run_idx ON operator.approvals USING btree (run_id, created_at);

--
-- Name: manifests_owner_idx; Type: INDEX; Schema: operator; Owner: -
--

CREATE INDEX manifests_owner_idx ON operator.manifests USING btree (owner, created_at DESC);

--
-- Name: run_events_run_idx; Type: INDEX; Schema: operator; Owner: -
--

CREATE INDEX run_events_run_idx ON operator.run_events USING btree (run_id, seq);

--
-- Name: runs_owner_idx; Type: INDEX; Schema: operator; Owner: -
--

CREATE INDEX runs_owner_idx ON operator.runs USING btree (owner, started_at DESC);

--
-- Name: runs_visitor_idx; Type: INDEX; Schema: operator; Owner: -
--

CREATE INDEX runs_visitor_idx ON operator.runs USING btree (visitor_hash, started_at DESC);

--
-- Name: rate_hits_created_idx; Type: INDEX; Schema: prism; Owner: -
--

CREATE INDEX rate_hits_created_idx ON prism.rate_hits USING btree (created_at);

--
-- Name: rate_hits_owner_idx; Type: INDEX; Schema: prism; Owner: -
--

CREATE INDEX rate_hits_owner_idx ON prism.rate_hits USING btree (owner);

--
-- Name: rate_hits_visitor_idx; Type: INDEX; Schema: prism; Owner: -
--

CREATE INDEX rate_hits_visitor_idx ON prism.rate_hits USING btree (visitor_hash, kind, created_at DESC);

--
-- Name: audit_events_owner_idx; Type: INDEX; Schema: process_transfer; Owner: -
--

CREATE INDEX audit_events_owner_idx ON process_transfer.audit_events USING btree (owner, id DESC);

--
-- Name: audit_events_run_idx; Type: INDEX; Schema: process_transfer; Owner: -
--

CREATE INDEX audit_events_run_idx ON process_transfer.audit_events USING btree (owner, run_id, id DESC) WHERE (run_id IS NOT NULL);

--
-- Name: audit_events_work_idx; Type: INDEX; Schema: process_transfer; Owner: -
--

CREATE INDEX audit_events_work_idx ON process_transfer.audit_events USING btree (created_at DESC, action) WHERE (action = ANY (ARRAY['run.started'::text, 'deck.redone'::text]));

--
-- Name: model_calls_run_idx; Type: INDEX; Schema: process_transfer; Owner: -
--

CREATE INDEX model_calls_run_idx ON process_transfer.model_calls USING btree (run_id, created_at);

--
-- Name: runs_one_active_idx; Type: INDEX; Schema: process_transfer; Owner: -
--

CREATE UNIQUE INDEX runs_one_active_idx ON process_transfer.runs USING btree (owner) WHERE (status = ANY (ARRAY['queued'::text, 'running'::text]));

--
-- Name: runs_owner_idx; Type: INDEX; Schema: process_transfer; Owner: -
--

CREATE INDEX runs_owner_idx ON process_transfer.runs USING btree (owner, created_at DESC);

--
-- Name: calls_live_idx; Type: INDEX; Schema: switchboard; Owner: -
--

CREATE INDEX calls_live_idx ON switchboard.calls USING btree (owner) WHERE (status = 'live'::text);

--
-- Name: calls_owner_idx; Type: INDEX; Schema: switchboard; Owner: -
--

CREATE INDEX calls_owner_idx ON switchboard.calls USING btree (owner, started_at DESC);

--
-- Name: events_call_idx; Type: INDEX; Schema: switchboard; Owner: -
--

CREATE INDEX events_call_idx ON switchboard.events USING btree (call_id, id) WHERE (call_id IS NOT NULL);

--
-- Name: events_owner_idx; Type: INDEX; Schema: switchboard; Owner: -
--

CREATE INDEX events_owner_idx ON switchboard.events USING btree (owner, id DESC);

--
-- Name: rate_hits_kind_created_idx; Type: INDEX; Schema: switchboard; Owner: -
--

CREATE INDEX rate_hits_kind_created_idx ON switchboard.rate_hits USING btree (kind, created_at DESC);

--
-- Name: rate_hits_owner_idx; Type: INDEX; Schema: switchboard; Owner: -
--

CREATE INDEX rate_hits_owner_idx ON switchboard.rate_hits USING btree (owner);

--
-- Name: rate_hits_owner_kind_idx; Type: INDEX; Schema: switchboard; Owner: -
--

CREATE INDEX rate_hits_owner_kind_idx ON switchboard.rate_hits USING btree (owner, kind, created_at DESC);

--
-- Name: rate_hits_visitor_idx; Type: INDEX; Schema: switchboard; Owner: -
--

CREATE INDEX rate_hits_visitor_idx ON switchboard.rate_hits USING btree (visitor_hash, kind, created_at DESC);

--
-- Name: records_archive_deleted_idx; Type: INDEX; Schema: switchboard; Owner: -
--

CREATE INDEX records_archive_deleted_idx ON switchboard.records_archive USING btree (deleted_at);

--
-- Name: records_archive_owner_idx; Type: INDEX; Schema: switchboard; Owner: -
--

CREATE INDEX records_archive_owner_idx ON switchboard.records_archive USING btree (owner, deleted_at DESC);

--
-- Name: records_call_idx; Type: INDEX; Schema: switchboard; Owner: -
--

CREATE INDEX records_call_idx ON switchboard.records USING btree (call_id) WHERE (call_id IS NOT NULL);

--
-- Name: records_owner_kind_idx; Type: INDEX; Schema: switchboard; Owner: -
--

CREATE INDEX records_owner_kind_idx ON switchboard.records USING btree (owner, kind, updated_at DESC);

--
-- Name: rate_hits_created_idx; Type: INDEX; Schema: vellum; Owner: -
--

CREATE INDEX rate_hits_created_idx ON vellum.rate_hits USING btree (created_at);

--
-- Name: rate_hits_visitor_idx; Type: INDEX; Schema: vellum; Owner: -
--

CREATE INDEX rate_hits_visitor_idx ON vellum.rate_hits USING btree (visitor_hash, kind, created_at DESC);

--
-- Name: accounts accounts_open_balance; Type: TRIGGER; Schema: bank; Owner: -
--

CREATE TRIGGER accounts_open_balance AFTER INSERT ON bank.accounts FOR EACH ROW EXECUTE FUNCTION bank.accounts_open_balance();

--
-- Name: audit_events audit_events_no_delete; Type: TRIGGER; Schema: bank; Owner: -
--

CREATE TRIGGER audit_events_no_delete BEFORE DELETE ON bank.audit_events FOR EACH ROW EXECUTE FUNCTION bank.append_only();

--
-- Name: audit_events audit_events_no_truncate; Type: TRIGGER; Schema: bank; Owner: -
--

CREATE TRIGGER audit_events_no_truncate BEFORE TRUNCATE ON bank.audit_events FOR EACH STATEMENT EXECUTE FUNCTION bank.append_only();

--
-- Name: audit_events audit_events_no_update; Type: TRIGGER; Schema: bank; Owner: -
--

CREATE TRIGGER audit_events_no_update BEFORE UPDATE ON bank.audit_events FOR EACH ROW EXECUTE FUNCTION bank.append_only();

--
-- Name: journal_entries journal_entries_balanced; Type: TRIGGER; Schema: bank; Owner: -
--

CREATE CONSTRAINT TRIGGER journal_entries_balanced AFTER INSERT ON bank.journal_entries DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bank.entry_must_balance();

--
-- Name: journal_entries journal_entries_no_delete; Type: TRIGGER; Schema: bank; Owner: -
--

CREATE TRIGGER journal_entries_no_delete BEFORE DELETE ON bank.journal_entries FOR EACH ROW EXECUTE FUNCTION bank.append_only();

--
-- Name: journal_entries journal_entries_no_truncate; Type: TRIGGER; Schema: bank; Owner: -
--

CREATE TRIGGER journal_entries_no_truncate BEFORE TRUNCATE ON bank.journal_entries FOR EACH STATEMENT EXECUTE FUNCTION bank.append_only();

--
-- Name: journal_entries journal_entries_no_update; Type: TRIGGER; Schema: bank; Owner: -
--

CREATE TRIGGER journal_entries_no_update BEFORE UPDATE ON bank.journal_entries FOR EACH ROW EXECUTE FUNCTION bank.append_only();

--
-- Name: postings postings_apply; Type: TRIGGER; Schema: bank; Owner: -
--

CREATE TRIGGER postings_apply AFTER INSERT ON bank.postings FOR EACH ROW EXECUTE FUNCTION bank.postings_apply();

--
-- Name: postings postings_no_delete; Type: TRIGGER; Schema: bank; Owner: -
--

CREATE TRIGGER postings_no_delete BEFORE DELETE ON bank.postings FOR EACH ROW EXECUTE FUNCTION bank.append_only();

--
-- Name: postings postings_no_truncate; Type: TRIGGER; Schema: bank; Owner: -
--

CREATE TRIGGER postings_no_truncate BEFORE TRUNCATE ON bank.postings FOR EACH STATEMENT EXECUTE FUNCTION bank.append_only();

--
-- Name: postings postings_no_update; Type: TRIGGER; Schema: bank; Owner: -
--

CREATE TRIGGER postings_no_update BEFORE UPDATE ON bank.postings FOR EACH ROW EXECUTE FUNCTION bank.append_only();

--
-- Name: events events_no_delete; Type: TRIGGER; Schema: canvas; Owner: -
--

CREATE TRIGGER events_no_delete BEFORE DELETE ON canvas.events FOR EACH ROW EXECUTE FUNCTION canvas.events_append_only();

--
-- Name: events events_no_truncate; Type: TRIGGER; Schema: canvas; Owner: -
--

CREATE TRIGGER events_no_truncate BEFORE TRUNCATE ON canvas.events FOR EACH STATEMENT EXECUTE FUNCTION canvas.events_append_only();

--
-- Name: events events_no_update; Type: TRIGGER; Schema: canvas; Owner: -
--

CREATE TRIGGER events_no_update BEFORE UPDATE ON canvas.events FOR EACH ROW EXECUTE FUNCTION canvas.events_append_only();

--
-- Name: audit_events audit_events_no_delete; Type: TRIGGER; Schema: document_compliance; Owner: -
--

CREATE TRIGGER audit_events_no_delete BEFORE DELETE ON document_compliance.audit_events FOR EACH ROW EXECUTE FUNCTION document_compliance.audit_events_append_only();

--
-- Name: audit_events audit_events_no_truncate; Type: TRIGGER; Schema: document_compliance; Owner: -
--

CREATE TRIGGER audit_events_no_truncate BEFORE TRUNCATE ON document_compliance.audit_events FOR EACH STATEMENT EXECUTE FUNCTION document_compliance.audit_events_append_only();

--
-- Name: audit_events audit_events_no_update; Type: TRIGGER; Schema: document_compliance; Owner: -
--

CREATE TRIGGER audit_events_no_update BEFORE UPDATE ON document_compliance.audit_events FOR EACH ROW EXECUTE FUNCTION document_compliance.audit_events_append_only();

--
-- Name: audit_events audit_events_no_delete; Type: TRIGGER; Schema: harness; Owner: -
--

CREATE TRIGGER audit_events_no_delete BEFORE DELETE ON harness.audit_events FOR EACH ROW EXECUTE FUNCTION harness.audit_events_append_only();

--
-- Name: audit_events audit_events_no_truncate; Type: TRIGGER; Schema: harness; Owner: -
--

CREATE TRIGGER audit_events_no_truncate BEFORE TRUNCATE ON harness.audit_events FOR EACH STATEMENT EXECUTE FUNCTION harness.audit_events_append_only();

--
-- Name: audit_events audit_events_no_update; Type: TRIGGER; Schema: harness; Owner: -
--

CREATE TRIGGER audit_events_no_update BEFORE UPDATE ON harness.audit_events FOR EACH ROW EXECUTE FUNCTION harness.audit_events_append_only();

--
-- Name: audit_events audit_events_no_delete; Type: TRIGGER; Schema: loupe; Owner: -
--

CREATE TRIGGER audit_events_no_delete BEFORE DELETE ON loupe.audit_events FOR EACH ROW EXECUTE FUNCTION loupe.audit_events_append_only();

--
-- Name: audit_events audit_events_no_truncate; Type: TRIGGER; Schema: loupe; Owner: -
--

CREATE TRIGGER audit_events_no_truncate BEFORE TRUNCATE ON loupe.audit_events FOR EACH STATEMENT EXECUTE FUNCTION loupe.audit_events_append_only();

--
-- Name: audit_events audit_events_no_update; Type: TRIGGER; Schema: loupe; Owner: -
--

CREATE TRIGGER audit_events_no_update BEFORE UPDATE ON loupe.audit_events FOR EACH ROW EXECUTE FUNCTION loupe.audit_events_append_only();

--
-- Name: examination_events examination_events_no_delete; Type: TRIGGER; Schema: loupe; Owner: -
--

CREATE TRIGGER examination_events_no_delete BEFORE DELETE ON loupe.examination_events FOR EACH ROW EXECUTE FUNCTION loupe.examination_events_append_only();

--
-- Name: examination_events examination_events_no_truncate; Type: TRIGGER; Schema: loupe; Owner: -
--

CREATE TRIGGER examination_events_no_truncate BEFORE TRUNCATE ON loupe.examination_events FOR EACH STATEMENT EXECUTE FUNCTION loupe.examination_events_append_only();

--
-- Name: examination_events examination_events_no_update; Type: TRIGGER; Schema: loupe; Owner: -
--

CREATE TRIGGER examination_events_no_update BEFORE UPDATE ON loupe.examination_events FOR EACH ROW EXECUTE FUNCTION loupe.examination_events_append_only();

--
-- Name: run_events run_events_no_delete; Type: TRIGGER; Schema: name_extraction; Owner: -
--

CREATE TRIGGER run_events_no_delete BEFORE DELETE ON name_extraction.run_events FOR EACH ROW EXECUTE FUNCTION name_extraction.run_events_append_only();

--
-- Name: run_events run_events_no_truncate; Type: TRIGGER; Schema: name_extraction; Owner: -
--

CREATE TRIGGER run_events_no_truncate BEFORE TRUNCATE ON name_extraction.run_events FOR EACH STATEMENT EXECUTE FUNCTION name_extraction.run_events_append_only();

--
-- Name: run_events run_events_no_update; Type: TRIGGER; Schema: name_extraction; Owner: -
--

CREATE TRIGGER run_events_no_update BEFORE UPDATE ON name_extraction.run_events FOR EACH ROW EXECUTE FUNCTION name_extraction.run_events_append_only();

--
-- Name: run_events run_events_no_delete; Type: TRIGGER; Schema: operator; Owner: -
--

CREATE TRIGGER run_events_no_delete BEFORE DELETE ON operator.run_events FOR EACH ROW EXECUTE FUNCTION operator.run_events_append_only();

--
-- Name: run_events run_events_no_truncate; Type: TRIGGER; Schema: operator; Owner: -
--

CREATE TRIGGER run_events_no_truncate BEFORE TRUNCATE ON operator.run_events FOR EACH STATEMENT EXECUTE FUNCTION operator.run_events_append_only();

--
-- Name: run_events run_events_no_update; Type: TRIGGER; Schema: operator; Owner: -
--

CREATE TRIGGER run_events_no_update BEFORE UPDATE ON operator.run_events FOR EACH ROW EXECUTE FUNCTION operator.run_events_append_only();

--
-- Name: audit_events audit_events_append_only; Type: TRIGGER; Schema: process_transfer; Owner: -
--

CREATE TRIGGER audit_events_append_only BEFORE UPDATE ON process_transfer.audit_events FOR EACH ROW EXECUTE FUNCTION process_transfer.refuse_audit_update();

--
-- Name: audit_events audit_events_no_truncate; Type: TRIGGER; Schema: process_transfer; Owner: -
--

CREATE TRIGGER audit_events_no_truncate BEFORE TRUNCATE ON process_transfer.audit_events FOR EACH STATEMENT EXECUTE FUNCTION process_transfer.refuse_audit_update();

--
-- Name: events events_no_delete; Type: TRIGGER; Schema: switchboard; Owner: -
--

CREATE TRIGGER events_no_delete BEFORE DELETE ON switchboard.events FOR EACH ROW EXECUTE FUNCTION switchboard.events_append_only();

--
-- Name: events events_no_truncate; Type: TRIGGER; Schema: switchboard; Owner: -
--

CREATE TRIGGER events_no_truncate BEFORE TRUNCATE ON switchboard.events FOR EACH STATEMENT EXECUTE FUNCTION switchboard.events_append_only();

--
-- Name: events events_no_update; Type: TRIGGER; Schema: switchboard; Owner: -
--

CREATE TRIGGER events_no_update BEFORE UPDATE ON switchboard.events FOR EACH ROW EXECUTE FUNCTION switchboard.events_append_only();

--
-- Name: guest_passes guest_passes_created_by_fkey; Type: FK CONSTRAINT; Schema: access; Owner: -
--

ALTER TABLE ONLY access.guest_passes
    ADD CONSTRAINT guest_passes_created_by_fkey FOREIGN KEY (created_by) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: guest_sessions guest_sessions_guest_pass_id_fkey; Type: FK CONSTRAINT; Schema: access; Owner: -
--

ALTER TABLE ONLY access.guest_sessions
    ADD CONSTRAINT guest_sessions_guest_pass_id_fkey FOREIGN KEY (guest_pass_id) REFERENCES access.guest_passes(id) ON DELETE CASCADE;

--
-- Name: guest_sessions guest_sessions_user_id_fkey; Type: FK CONSTRAINT; Schema: access; Owner: -
--

ALTER TABLE ONLY access.guest_sessions
    ADD CONSTRAINT guest_sessions_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;

--
-- Name: account_balances account_balances_account_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.account_balances
    ADD CONSTRAINT account_balances_account_id_fkey FOREIGN KEY (account_id) REFERENCES bank.accounts(id) ON DELETE CASCADE;

--
-- Name: accounts accounts_customer_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.accounts
    ADD CONSTRAINT accounts_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES bank.customers(id) ON DELETE CASCADE;

--
-- Name: accounts accounts_owner_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.accounts
    ADD CONSTRAINT accounts_owner_fkey FOREIGN KEY (owner) REFERENCES bank.banks(owner) ON DELETE CASCADE;

--
-- Name: accounts accounts_payout_account_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.accounts
    ADD CONSTRAINT accounts_payout_account_id_fkey FOREIGN KEY (payout_account_id) REFERENCES bank.accounts(id) ON DELETE CASCADE;

--
-- Name: alerts alerts_account_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.alerts
    ADD CONSTRAINT alerts_account_id_fkey FOREIGN KEY (account_id) REFERENCES bank.accounts(id) ON DELETE CASCADE;

--
-- Name: alerts alerts_card_authorisation_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.alerts
    ADD CONSTRAINT alerts_card_authorisation_id_fkey FOREIGN KEY (card_authorisation_id) REFERENCES bank.card_authorisations(id) ON DELETE CASCADE;

--
-- Name: alerts alerts_customer_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.alerts
    ADD CONSTRAINT alerts_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES bank.customers(id) ON DELETE CASCADE;

--
-- Name: alerts alerts_owner_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.alerts
    ADD CONSTRAINT alerts_owner_fkey FOREIGN KEY (owner) REFERENCES bank.banks(owner) ON DELETE CASCADE;

--
-- Name: alerts alerts_payment_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.alerts
    ADD CONSTRAINT alerts_payment_id_fkey FOREIGN KEY (payment_id) REFERENCES bank.payments(id) ON DELETE CASCADE;

--
-- Name: approvals approvals_owner_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.approvals
    ADD CONSTRAINT approvals_owner_fkey FOREIGN KEY (owner) REFERENCES bank.banks(owner) ON DELETE CASCADE;

--
-- Name: audit_events audit_events_owner_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.audit_events
    ADD CONSTRAINT audit_events_owner_fkey FOREIGN KEY (owner) REFERENCES bank.banks(owner) ON DELETE CASCADE;

--
-- Name: card_authorisations card_authorisations_account_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.card_authorisations
    ADD CONSTRAINT card_authorisations_account_id_fkey FOREIGN KEY (account_id) REFERENCES bank.accounts(id) ON DELETE CASCADE;

--
-- Name: card_authorisations card_authorisations_card_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.card_authorisations
    ADD CONSTRAINT card_authorisations_card_id_fkey FOREIGN KEY (card_id) REFERENCES bank.cards(id) ON DELETE CASCADE;

--
-- Name: card_authorisations card_authorisations_entry_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.card_authorisations
    ADD CONSTRAINT card_authorisations_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES bank.journal_entries(id) ON DELETE CASCADE;

--
-- Name: card_authorisations card_authorisations_hold_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.card_authorisations
    ADD CONSTRAINT card_authorisations_hold_id_fkey FOREIGN KEY (hold_id) REFERENCES bank.holds(id) ON DELETE CASCADE;

--
-- Name: card_authorisations card_authorisations_owner_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.card_authorisations
    ADD CONSTRAINT card_authorisations_owner_fkey FOREIGN KEY (owner) REFERENCES bank.banks(owner) ON DELETE CASCADE;

--
-- Name: cards cards_account_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.cards
    ADD CONSTRAINT cards_account_id_fkey FOREIGN KEY (account_id) REFERENCES bank.accounts(id) ON DELETE CASCADE;

--
-- Name: cards cards_customer_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.cards
    ADD CONSTRAINT cards_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES bank.customers(id) ON DELETE CASCADE;

--
-- Name: cards cards_owner_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.cards
    ADD CONSTRAINT cards_owner_fkey FOREIGN KEY (owner) REFERENCES bank.banks(owner) ON DELETE CASCADE;

--
-- Name: commands commands_owner_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.commands
    ADD CONSTRAINT commands_owner_fkey FOREIGN KEY (owner) REFERENCES bank.banks(owner) ON DELETE CASCADE;

--
-- Name: confirmations confirmations_owner_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.confirmations
    ADD CONSTRAINT confirmations_owner_fkey FOREIGN KEY (owner) REFERENCES bank.banks(owner) ON DELETE CASCADE;

--
-- Name: counters counters_owner_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.counters
    ADD CONSTRAINT counters_owner_fkey FOREIGN KEY (owner) REFERENCES bank.banks(owner) ON DELETE CASCADE;

--
-- Name: customers customers_owner_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.customers
    ADD CONSTRAINT customers_owner_fkey FOREIGN KEY (owner) REFERENCES bank.banks(owner) ON DELETE CASCADE;

--
-- Name: disputes disputes_account_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.disputes
    ADD CONSTRAINT disputes_account_id_fkey FOREIGN KEY (account_id) REFERENCES bank.accounts(id) ON DELETE CASCADE;

--
-- Name: disputes disputes_customer_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.disputes
    ADD CONSTRAINT disputes_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES bank.customers(id) ON DELETE CASCADE;

--
-- Name: disputes disputes_entry_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.disputes
    ADD CONSTRAINT disputes_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES bank.journal_entries(id) ON DELETE CASCADE;

--
-- Name: disputes disputes_owner_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.disputes
    ADD CONSTRAINT disputes_owner_fkey FOREIGN KEY (owner) REFERENCES bank.banks(owner) ON DELETE CASCADE;

--
-- Name: disputes disputes_provisional_entry_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.disputes
    ADD CONSTRAINT disputes_provisional_entry_id_fkey FOREIGN KEY (provisional_entry_id) REFERENCES bank.journal_entries(id) ON DELETE CASCADE;

--
-- Name: disputes disputes_resolution_entry_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.disputes
    ADD CONSTRAINT disputes_resolution_entry_id_fkey FOREIGN KEY (resolution_entry_id) REFERENCES bank.journal_entries(id) ON DELETE CASCADE;

--
-- Name: growth_requests growth_requests_duplicate_of_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.growth_requests
    ADD CONSTRAINT growth_requests_duplicate_of_fkey FOREIGN KEY (duplicate_of) REFERENCES bank.growth_requests(id) ON DELETE SET NULL;

--
-- Name: growth_requests growth_requests_owner_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.growth_requests
    ADD CONSTRAINT growth_requests_owner_fkey FOREIGN KEY (owner) REFERENCES bank.banks(owner) ON DELETE CASCADE;

--
-- Name: holds holds_account_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.holds
    ADD CONSTRAINT holds_account_id_fkey FOREIGN KEY (account_id) REFERENCES bank.accounts(id) ON DELETE CASCADE;

--
-- Name: holds holds_owner_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.holds
    ADD CONSTRAINT holds_owner_fkey FOREIGN KEY (owner) REFERENCES bank.banks(owner) ON DELETE CASCADE;

--
-- Name: journal_entries journal_entries_owner_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.journal_entries
    ADD CONSTRAINT journal_entries_owner_fkey FOREIGN KEY (owner) REFERENCES bank.banks(owner) ON DELETE CASCADE;

--
-- Name: journal_entries journal_entries_reverses_entry_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.journal_entries
    ADD CONSTRAINT journal_entries_reverses_entry_id_fkey FOREIGN KEY (reverses_entry_id) REFERENCES bank.journal_entries(id) ON DELETE CASCADE;

--
-- Name: loan_instalments loan_instalments_entry_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.loan_instalments
    ADD CONSTRAINT loan_instalments_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES bank.journal_entries(id) ON DELETE CASCADE;

--
-- Name: loan_instalments loan_instalments_loan_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.loan_instalments
    ADD CONSTRAINT loan_instalments_loan_id_fkey FOREIGN KEY (loan_id) REFERENCES bank.loans(id) ON DELETE CASCADE;

--
-- Name: loans loans_customer_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.loans
    ADD CONSTRAINT loans_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES bank.customers(id) ON DELETE CASCADE;

--
-- Name: loans loans_disburse_account_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.loans
    ADD CONSTRAINT loans_disburse_account_id_fkey FOREIGN KEY (disburse_account_id) REFERENCES bank.accounts(id) ON DELETE CASCADE;

--
-- Name: loans loans_loan_account_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.loans
    ADD CONSTRAINT loans_loan_account_id_fkey FOREIGN KEY (loan_account_id) REFERENCES bank.accounts(id) ON DELETE CASCADE;

--
-- Name: loans loans_owner_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.loans
    ADD CONSTRAINT loans_owner_fkey FOREIGN KEY (owner) REFERENCES bank.banks(owner) ON DELETE CASCADE;

--
-- Name: messages messages_session_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.messages
    ADD CONSTRAINT messages_session_id_fkey FOREIGN KEY (session_id) REFERENCES bank.sessions(id) ON DELETE CASCADE;

--
-- Name: notifications notifications_customer_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.notifications
    ADD CONSTRAINT notifications_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES bank.customers(id) ON DELETE CASCADE;

--
-- Name: notifications notifications_owner_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.notifications
    ADD CONSTRAINT notifications_owner_fkey FOREIGN KEY (owner) REFERENCES bank.banks(owner) ON DELETE CASCADE;

--
-- Name: outbox outbox_owner_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.outbox
    ADD CONSTRAINT outbox_owner_fkey FOREIGN KEY (owner) REFERENCES bank.banks(owner) ON DELETE CASCADE;

--
-- Name: payees payees_customer_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.payees
    ADD CONSTRAINT payees_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES bank.customers(id) ON DELETE CASCADE;

--
-- Name: payees payees_owner_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.payees
    ADD CONSTRAINT payees_owner_fkey FOREIGN KEY (owner) REFERENCES bank.banks(owner) ON DELETE CASCADE;

--
-- Name: payments payments_entry_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.payments
    ADD CONSTRAINT payments_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES bank.journal_entries(id) ON DELETE CASCADE;

--
-- Name: payments payments_from_account_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.payments
    ADD CONSTRAINT payments_from_account_id_fkey FOREIGN KEY (from_account_id) REFERENCES bank.accounts(id) ON DELETE CASCADE;

--
-- Name: payments payments_hold_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.payments
    ADD CONSTRAINT payments_hold_id_fkey FOREIGN KEY (hold_id) REFERENCES bank.holds(id) ON DELETE CASCADE;

--
-- Name: payments payments_owner_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.payments
    ADD CONSTRAINT payments_owner_fkey FOREIGN KEY (owner) REFERENCES bank.banks(owner) ON DELETE CASCADE;

--
-- Name: payments payments_payee_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.payments
    ADD CONSTRAINT payments_payee_id_fkey FOREIGN KEY (payee_id) REFERENCES bank.payees(id) ON DELETE SET NULL;

--
-- Name: payments payments_settle_entry_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.payments
    ADD CONSTRAINT payments_settle_entry_id_fkey FOREIGN KEY (settle_entry_id) REFERENCES bank.journal_entries(id) ON DELETE CASCADE;

--
-- Name: payments payments_standing_order_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.payments
    ADD CONSTRAINT payments_standing_order_id_fkey FOREIGN KEY (standing_order_id) REFERENCES bank.standing_orders(id) ON DELETE SET NULL;

--
-- Name: payments payments_to_account_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.payments
    ADD CONSTRAINT payments_to_account_id_fkey FOREIGN KEY (to_account_id) REFERENCES bank.accounts(id) ON DELETE CASCADE;

--
-- Name: postings postings_account_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.postings
    ADD CONSTRAINT postings_account_id_fkey FOREIGN KEY (account_id) REFERENCES bank.accounts(id) ON DELETE CASCADE;

--
-- Name: postings postings_entry_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.postings
    ADD CONSTRAINT postings_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES bank.journal_entries(id) ON DELETE CASCADE;

--
-- Name: rule_versions rule_versions_owner_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.rule_versions
    ADD CONSTRAINT rule_versions_owner_fkey FOREIGN KEY (owner) REFERENCES bank.banks(owner) ON DELETE CASCADE;

--
-- Name: sessions sessions_customer_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.sessions
    ADD CONSTRAINT sessions_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES bank.customers(id) ON DELETE SET NULL;

--
-- Name: sessions sessions_owner_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.sessions
    ADD CONSTRAINT sessions_owner_fkey FOREIGN KEY (owner) REFERENCES bank.banks(owner) ON DELETE CASCADE;

--
-- Name: staff staff_owner_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.staff
    ADD CONSTRAINT staff_owner_fkey FOREIGN KEY (owner) REFERENCES bank.banks(owner) ON DELETE CASCADE;

--
-- Name: standing_orders standing_orders_from_account_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.standing_orders
    ADD CONSTRAINT standing_orders_from_account_id_fkey FOREIGN KEY (from_account_id) REFERENCES bank.accounts(id) ON DELETE CASCADE;

--
-- Name: standing_orders standing_orders_owner_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.standing_orders
    ADD CONSTRAINT standing_orders_owner_fkey FOREIGN KEY (owner) REFERENCES bank.banks(owner) ON DELETE CASCADE;

--
-- Name: standing_orders standing_orders_payee_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.standing_orders
    ADD CONSTRAINT standing_orders_payee_id_fkey FOREIGN KEY (payee_id) REFERENCES bank.payees(id) ON DELETE CASCADE;

--
-- Name: standing_orders standing_orders_to_account_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.standing_orders
    ADD CONSTRAINT standing_orders_to_account_id_fkey FOREIGN KEY (to_account_id) REFERENCES bank.accounts(id) ON DELETE CASCADE;

--
-- Name: statements statements_account_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.statements
    ADD CONSTRAINT statements_account_id_fkey FOREIGN KEY (account_id) REFERENCES bank.accounts(id) ON DELETE CASCADE;

--
-- Name: statements statements_owner_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.statements
    ADD CONSTRAINT statements_owner_fkey FOREIGN KEY (owner) REFERENCES bank.banks(owner) ON DELETE CASCADE;

--
-- Name: workflow_runs workflow_runs_outbox_id_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.workflow_runs
    ADD CONSTRAINT workflow_runs_outbox_id_fkey FOREIGN KEY (outbox_id) REFERENCES bank.outbox(id) ON DELETE SET NULL;

--
-- Name: workflow_runs workflow_runs_owner_fkey; Type: FK CONSTRAINT; Schema: bank; Owner: -
--

ALTER TABLE ONLY bank.workflow_runs
    ADD CONSTRAINT workflow_runs_owner_fkey FOREIGN KEY (owner) REFERENCES bank.banks(owner) ON DELETE CASCADE;

--
-- Name: board_items board_items_board_id_fkey; Type: FK CONSTRAINT; Schema: canvas; Owner: -
--

ALTER TABLE ONLY canvas.board_items
    ADD CONSTRAINT board_items_board_id_fkey FOREIGN KEY (board_id) REFERENCES canvas.boards(id) ON DELETE CASCADE;

--
-- Name: board_items board_items_owner_fkey; Type: FK CONSTRAINT; Schema: canvas; Owner: -
--

ALTER TABLE ONLY canvas.board_items
    ADD CONSTRAINT board_items_owner_fkey FOREIGN KEY (owner) REFERENCES canvas.workspaces(owner) ON DELETE CASCADE;

--
-- Name: board_items board_items_view_id_fkey; Type: FK CONSTRAINT; Schema: canvas; Owner: -
--

ALTER TABLE ONLY canvas.board_items
    ADD CONSTRAINT board_items_view_id_fkey FOREIGN KEY (view_id) REFERENCES canvas.views(id) ON DELETE CASCADE;

--
-- Name: boards boards_owner_fkey; Type: FK CONSTRAINT; Schema: canvas; Owner: -
--

ALTER TABLE ONLY canvas.boards
    ADD CONSTRAINT boards_owner_fkey FOREIGN KEY (owner) REFERENCES canvas.workspaces(owner) ON DELETE CASCADE;

--
-- Name: conversations conversations_owner_fkey; Type: FK CONSTRAINT; Schema: canvas; Owner: -
--

ALTER TABLE ONLY canvas.conversations
    ADD CONSTRAINT conversations_owner_fkey FOREIGN KEY (owner) REFERENCES canvas.workspaces(owner) ON DELETE CASCADE;

--
-- Name: events events_owner_fkey; Type: FK CONSTRAINT; Schema: canvas; Owner: -
--

ALTER TABLE ONLY canvas.events
    ADD CONSTRAINT events_owner_fkey FOREIGN KEY (owner) REFERENCES canvas.workspaces(owner) ON DELETE CASCADE;

--
-- Name: messages messages_conversation_id_fkey; Type: FK CONSTRAINT; Schema: canvas; Owner: -
--

ALTER TABLE ONLY canvas.messages
    ADD CONSTRAINT messages_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES canvas.conversations(id) ON DELETE CASCADE;

--
-- Name: messages messages_owner_fkey; Type: FK CONSTRAINT; Schema: canvas; Owner: -
--

ALTER TABLE ONLY canvas.messages
    ADD CONSTRAINT messages_owner_fkey FOREIGN KEY (owner) REFERENCES canvas.workspaces(owner) ON DELETE CASCADE;

--
-- Name: rate_hits rate_hits_owner_fkey; Type: FK CONSTRAINT; Schema: canvas; Owner: -
--

ALTER TABLE ONLY canvas.rate_hits
    ADD CONSTRAINT rate_hits_owner_fkey FOREIGN KEY (owner) REFERENCES canvas.workspaces(owner) ON DELETE CASCADE;

--
-- Name: refreshes refreshes_board_id_fkey; Type: FK CONSTRAINT; Schema: canvas; Owner: -
--

ALTER TABLE ONLY canvas.refreshes
    ADD CONSTRAINT refreshes_board_id_fkey FOREIGN KEY (board_id) REFERENCES canvas.boards(id) ON DELETE CASCADE;

--
-- Name: refreshes refreshes_owner_fkey; Type: FK CONSTRAINT; Schema: canvas; Owner: -
--

ALTER TABLE ONLY canvas.refreshes
    ADD CONSTRAINT refreshes_owner_fkey FOREIGN KEY (owner) REFERENCES canvas.workspaces(owner) ON DELETE CASCADE;

--
-- Name: rulebooks rulebooks_owner_fkey; Type: FK CONSTRAINT; Schema: canvas; Owner: -
--

ALTER TABLE ONLY canvas.rulebooks
    ADD CONSTRAINT rulebooks_owner_fkey FOREIGN KEY (owner) REFERENCES canvas.workspaces(owner) ON DELETE CASCADE;

--
-- Name: uploads uploads_owner_fkey; Type: FK CONSTRAINT; Schema: canvas; Owner: -
--

ALTER TABLE ONLY canvas.uploads
    ADD CONSTRAINT uploads_owner_fkey FOREIGN KEY (owner) REFERENCES canvas.workspaces(owner) ON DELETE CASCADE;

--
-- Name: views views_conversation_id_fkey; Type: FK CONSTRAINT; Schema: canvas; Owner: -
--

ALTER TABLE ONLY canvas.views
    ADD CONSTRAINT views_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES canvas.conversations(id) ON DELETE SET NULL;

--
-- Name: views views_owner_fkey; Type: FK CONSTRAINT; Schema: canvas; Owner: -
--

ALTER TABLE ONLY canvas.views
    ADD CONSTRAINT views_owner_fkey FOREIGN KEY (owner) REFERENCES canvas.workspaces(owner) ON DELETE CASCADE;

--
-- Name: chat_turns chat_turns_session_id_fkey; Type: FK CONSTRAINT; Schema: casework; Owner: -
--

ALTER TABLE ONLY casework.chat_turns
    ADD CONSTRAINT chat_turns_session_id_fkey FOREIGN KEY (session_id) REFERENCES casework.sessions(id) ON DELETE CASCADE;

--
-- Name: documents documents_case_file_slug_fkey; Type: FK CONSTRAINT; Schema: casework; Owner: -
--

ALTER TABLE ONLY casework.documents
    ADD CONSTRAINT documents_case_file_slug_fkey FOREIGN KEY (case_file_slug) REFERENCES casework.case_files(slug) ON DELETE CASCADE;

--
-- Name: documents documents_session_id_fkey; Type: FK CONSTRAINT; Schema: casework; Owner: -
--

ALTER TABLE ONLY casework.documents
    ADD CONSTRAINT documents_session_id_fkey FOREIGN KEY (session_id) REFERENCES casework.sessions(id) ON DELETE CASCADE;

--
-- Name: job_runs job_runs_run_id_fkey; Type: FK CONSTRAINT; Schema: casework; Owner: -
--

ALTER TABLE ONLY casework.job_runs
    ADD CONSTRAINT job_runs_run_id_fkey FOREIGN KEY (run_id) REFERENCES casework.runs(id) ON DELETE CASCADE;

--
-- Name: messages messages_session_id_fkey; Type: FK CONSTRAINT; Schema: casework; Owner: -
--

ALTER TABLE ONLY casework.messages
    ADD CONSTRAINT messages_session_id_fkey FOREIGN KEY (session_id) REFERENCES casework.sessions(id) ON DELETE CASCADE;

--
-- Name: model_calls model_calls_run_id_fkey; Type: FK CONSTRAINT; Schema: casework; Owner: -
--

ALTER TABLE ONLY casework.model_calls
    ADD CONSTRAINT model_calls_run_id_fkey FOREIGN KEY (run_id) REFERENCES casework.runs(id) ON DELETE CASCADE;

--
-- Name: model_calls model_calls_session_id_fkey; Type: FK CONSTRAINT; Schema: casework; Owner: -
--

ALTER TABLE ONLY casework.model_calls
    ADD CONSTRAINT model_calls_session_id_fkey FOREIGN KEY (session_id) REFERENCES casework.sessions(id) ON DELETE CASCADE;

--
-- Name: questions questions_run_id_fkey; Type: FK CONSTRAINT; Schema: casework; Owner: -
--

ALTER TABLE ONLY casework.questions
    ADD CONSTRAINT questions_run_id_fkey FOREIGN KEY (run_id) REFERENCES casework.runs(id) ON DELETE CASCADE;

--
-- Name: runs runs_session_id_fkey; Type: FK CONSTRAINT; Schema: casework; Owner: -
--

ALTER TABLE ONLY casework.runs
    ADD CONSTRAINT runs_session_id_fkey FOREIGN KEY (session_id) REFERENCES casework.sessions(id) ON DELETE CASCADE;

--
-- Name: builds builds_client_id_fkey; Type: FK CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.builds
    ADD CONSTRAINT builds_client_id_fkey FOREIGN KEY (client_id) REFERENCES client_manager.clients(id) ON DELETE CASCADE;

--
-- Name: edges edges_client_id_fkey; Type: FK CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.edges
    ADD CONSTRAINT edges_client_id_fkey FOREIGN KEY (client_id) REFERENCES client_manager.clients(id) ON DELETE CASCADE;

--
-- Name: edges edges_source_id_fkey; Type: FK CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.edges
    ADD CONSTRAINT edges_source_id_fkey FOREIGN KEY (source_id) REFERENCES client_manager.nodes(id) ON DELETE CASCADE;

--
-- Name: edges edges_target_id_fkey; Type: FK CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.edges
    ADD CONSTRAINT edges_target_id_fkey FOREIGN KEY (target_id) REFERENCES client_manager.nodes(id) ON DELETE CASCADE;

--
-- Name: evidence evidence_client_id_fkey; Type: FK CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.evidence
    ADD CONSTRAINT evidence_client_id_fkey FOREIGN KEY (client_id) REFERENCES client_manager.clients(id) ON DELETE CASCADE;

--
-- Name: evidence evidence_edge_id_fkey; Type: FK CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.evidence
    ADD CONSTRAINT evidence_edge_id_fkey FOREIGN KEY (edge_id) REFERENCES client_manager.edges(id) ON DELETE CASCADE;

--
-- Name: evidence evidence_node_id_fkey; Type: FK CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.evidence
    ADD CONSTRAINT evidence_node_id_fkey FOREIGN KEY (node_id) REFERENCES client_manager.nodes(id) ON DELETE CASCADE;

--
-- Name: evidence evidence_source_id_fkey; Type: FK CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.evidence
    ADD CONSTRAINT evidence_source_id_fkey FOREIGN KEY (source_id) REFERENCES client_manager.sources(id) ON DELETE CASCADE;

--
-- Name: messages messages_build_id_fkey; Type: FK CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.messages
    ADD CONSTRAINT messages_build_id_fkey FOREIGN KEY (build_id) REFERENCES client_manager.builds(id) ON DELETE SET NULL;

--
-- Name: messages messages_client_id_fkey; Type: FK CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.messages
    ADD CONSTRAINT messages_client_id_fkey FOREIGN KEY (client_id) REFERENCES client_manager.clients(id) ON DELETE CASCADE;

--
-- Name: messages messages_thread_id_fkey; Type: FK CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.messages
    ADD CONSTRAINT messages_thread_id_fkey FOREIGN KEY (thread_id) REFERENCES client_manager.threads(id) ON DELETE CASCADE;

--
-- Name: model_calls model_calls_build_id_fkey; Type: FK CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.model_calls
    ADD CONSTRAINT model_calls_build_id_fkey FOREIGN KEY (build_id) REFERENCES client_manager.builds(id) ON DELETE SET NULL;

--
-- Name: model_calls model_calls_client_id_fkey; Type: FK CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.model_calls
    ADD CONSTRAINT model_calls_client_id_fkey FOREIGN KEY (client_id) REFERENCES client_manager.clients(id) ON DELETE CASCADE;

--
-- Name: nodes nodes_client_id_fkey; Type: FK CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.nodes
    ADD CONSTRAINT nodes_client_id_fkey FOREIGN KEY (client_id) REFERENCES client_manager.clients(id) ON DELETE CASCADE;

--
-- Name: repairs repairs_build_id_fkey; Type: FK CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.repairs
    ADD CONSTRAINT repairs_build_id_fkey FOREIGN KEY (build_id) REFERENCES client_manager.builds(id) ON DELETE CASCADE;

--
-- Name: sources sources_build_id_fkey; Type: FK CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.sources
    ADD CONSTRAINT sources_build_id_fkey FOREIGN KEY (build_id) REFERENCES client_manager.builds(id) ON DELETE SET NULL;

--
-- Name: sources sources_client_id_fkey; Type: FK CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.sources
    ADD CONSTRAINT sources_client_id_fkey FOREIGN KEY (client_id) REFERENCES client_manager.clients(id) ON DELETE CASCADE;

--
-- Name: threads threads_client_id_fkey; Type: FK CONSTRAINT; Schema: client_manager; Owner: -
--

ALTER TABLE ONLY client_manager.threads
    ADD CONSTRAINT threads_client_id_fkey FOREIGN KEY (client_id) REFERENCES client_manager.clients(id) ON DELETE SET NULL;

--
-- Name: audit_events audit_events_owner_fkey; Type: FK CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.audit_events
    ADD CONSTRAINT audit_events_owner_fkey FOREIGN KEY (owner) REFERENCES document_compliance.audit_trails(owner) ON DELETE CASCADE;

--
-- Name: documents documents_run_id_fkey; Type: FK CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.documents
    ADD CONSTRAINT documents_run_id_fkey FOREIGN KEY (run_id) REFERENCES document_compliance.prescreen_runs(id) ON DELETE CASCADE;

--
-- Name: evaluations evaluations_run_id_fkey; Type: FK CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.evaluations
    ADD CONSTRAINT evaluations_run_id_fkey FOREIGN KEY (run_id) REFERENCES document_compliance.prescreen_runs(id) ON DELETE CASCADE;

--
-- Name: extracted_field_spans extracted_field_spans_extracted_field_id_fkey; Type: FK CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.extracted_field_spans
    ADD CONSTRAINT extracted_field_spans_extracted_field_id_fkey FOREIGN KEY (extracted_field_id) REFERENCES document_compliance.extracted_fields(id) ON DELETE CASCADE;

--
-- Name: extracted_field_spans extracted_field_spans_span_id_fkey; Type: FK CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.extracted_field_spans
    ADD CONSTRAINT extracted_field_spans_span_id_fkey FOREIGN KEY (span_id) REFERENCES document_compliance.spans(id) ON DELETE CASCADE;

--
-- Name: extracted_fields extracted_fields_document_id_fkey; Type: FK CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.extracted_fields
    ADD CONSTRAINT extracted_fields_document_id_fkey FOREIGN KEY (document_id) REFERENCES document_compliance.documents(id) ON DELETE CASCADE;

--
-- Name: finding_evidence finding_evidence_document_id_fkey; Type: FK CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.finding_evidence
    ADD CONSTRAINT finding_evidence_document_id_fkey FOREIGN KEY (document_id) REFERENCES document_compliance.documents(id) ON DELETE CASCADE;

--
-- Name: finding_evidence finding_evidence_extracted_field_id_fkey; Type: FK CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.finding_evidence
    ADD CONSTRAINT finding_evidence_extracted_field_id_fkey FOREIGN KEY (extracted_field_id) REFERENCES document_compliance.extracted_fields(id) ON DELETE CASCADE;

--
-- Name: finding_evidence finding_evidence_finding_id_fkey; Type: FK CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.finding_evidence
    ADD CONSTRAINT finding_evidence_finding_id_fkey FOREIGN KEY (finding_id) REFERENCES document_compliance.findings(id) ON DELETE CASCADE;

--
-- Name: finding_evidence finding_evidence_span_id_fkey; Type: FK CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.finding_evidence
    ADD CONSTRAINT finding_evidence_span_id_fkey FOREIGN KEY (span_id) REFERENCES document_compliance.spans(id) ON DELETE CASCADE;

--
-- Name: finding_reviews finding_reviews_run_id_fkey; Type: FK CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.finding_reviews
    ADD CONSTRAINT finding_reviews_run_id_fkey FOREIGN KEY (run_id) REFERENCES document_compliance.prescreen_runs(id) ON DELETE CASCADE;

--
-- Name: findings findings_run_id_fkey; Type: FK CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.findings
    ADD CONSTRAINT findings_run_id_fkey FOREIGN KEY (run_id) REFERENCES document_compliance.prescreen_runs(id) ON DELETE CASCADE;

--
-- Name: spans spans_document_id_fkey; Type: FK CONSTRAINT; Schema: document_compliance; Owner: -
--

ALTER TABLE ONLY document_compliance.spans
    ADD CONSTRAINT spans_document_id_fkey FOREIGN KEY (document_id) REFERENCES document_compliance.documents(id) ON DELETE CASCADE;

--
-- Name: approvals approvals_decided_by_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.approvals
    ADD CONSTRAINT approvals_decided_by_fkey FOREIGN KEY (decided_by) REFERENCES harness.staff(id);

--
-- Name: approvals approvals_owner_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.approvals
    ADD CONSTRAINT approvals_owner_fkey FOREIGN KEY (owner) REFERENCES harness.workspaces(owner) ON DELETE CASCADE;

--
-- Name: approvals approvals_run_id_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.approvals
    ADD CONSTRAINT approvals_run_id_fkey FOREIGN KEY (run_id) REFERENCES harness.runs(id) ON DELETE CASCADE;

--
-- Name: audit_events audit_events_owner_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.audit_events
    ADD CONSTRAINT audit_events_owner_fkey FOREIGN KEY (owner) REFERENCES harness.workspaces(owner) ON DELETE CASCADE;

--
-- Name: conflicts conflicts_decided_by_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.conflicts
    ADD CONSTRAINT conflicts_decided_by_fkey FOREIGN KEY (decided_by) REFERENCES harness.staff(id);

--
-- Name: conflicts conflicts_new_passage_id_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.conflicts
    ADD CONSTRAINT conflicts_new_passage_id_fkey FOREIGN KEY (new_passage_id) REFERENCES harness.passages(id) ON DELETE CASCADE;

--
-- Name: conflicts conflicts_old_passage_id_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.conflicts
    ADD CONSTRAINT conflicts_old_passage_id_fkey FOREIGN KEY (old_passage_id) REFERENCES harness.passages(id) ON DELETE CASCADE;

--
-- Name: conflicts conflicts_owner_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.conflicts
    ADD CONSTRAINT conflicts_owner_fkey FOREIGN KEY (owner) REFERENCES harness.workspaces(owner) ON DELETE CASCADE;

--
-- Name: employers employers_owner_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.employers
    ADD CONSTRAINT employers_owner_fkey FOREIGN KEY (owner) REFERENCES harness.workspaces(owner) ON DELETE CASCADE;

--
-- Name: findings findings_owner_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.findings
    ADD CONSTRAINT findings_owner_fkey FOREIGN KEY (owner) REFERENCES harness.workspaces(owner) ON DELETE CASCADE;

--
-- Name: findings findings_run_id_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.findings
    ADD CONSTRAINT findings_run_id_fkey FOREIGN KEY (run_id) REFERENCES harness.runs(id) ON DELETE CASCADE;

--
-- Name: member_requests member_requests_member_id_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.member_requests
    ADD CONSTRAINT member_requests_member_id_fkey FOREIGN KEY (member_id) REFERENCES harness.members(id) ON DELETE CASCADE;

--
-- Name: member_requests member_requests_owner_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.member_requests
    ADD CONSTRAINT member_requests_owner_fkey FOREIGN KEY (owner) REFERENCES harness.workspaces(owner) ON DELETE CASCADE;

--
-- Name: member_requests member_requests_run_id_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.member_requests
    ADD CONSTRAINT member_requests_run_id_fkey FOREIGN KEY (run_id) REFERENCES harness.runs(id) ON DELETE SET NULL;

--
-- Name: members members_employer_id_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.members
    ADD CONSTRAINT members_employer_id_fkey FOREIGN KEY (employer_id) REFERENCES harness.employers(id) ON DELETE SET NULL;

--
-- Name: members members_owner_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.members
    ADD CONSTRAINT members_owner_fkey FOREIGN KEY (owner) REFERENCES harness.workspaces(owner) ON DELETE CASCADE;

--
-- Name: messages messages_owner_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.messages
    ADD CONSTRAINT messages_owner_fkey FOREIGN KEY (owner) REFERENCES harness.workspaces(owner) ON DELETE CASCADE;

--
-- Name: messages messages_session_id_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.messages
    ADD CONSTRAINT messages_session_id_fkey FOREIGN KEY (session_id) REFERENCES harness.sessions(id) ON DELETE CASCADE;

--
-- Name: messages messages_staff_id_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.messages
    ADD CONSTRAINT messages_staff_id_fkey FOREIGN KEY (staff_id) REFERENCES harness.staff(id);

--
-- Name: passages passages_owner_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.passages
    ADD CONSTRAINT passages_owner_fkey FOREIGN KEY (owner) REFERENCES harness.workspaces(owner) ON DELETE CASCADE;

--
-- Name: passages passages_source_id_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.passages
    ADD CONSTRAINT passages_source_id_fkey FOREIGN KEY (source_id) REFERENCES harness.sources(id) ON DELETE CASCADE;

--
-- Name: passages passages_superseded_by_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.passages
    ADD CONSTRAINT passages_superseded_by_fkey FOREIGN KEY (superseded_by) REFERENCES harness.passages(id) ON DELETE SET NULL;

--
-- Name: rate_hits rate_hits_owner_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.rate_hits
    ADD CONSTRAINT rate_hits_owner_fkey FOREIGN KEY (owner) REFERENCES harness.workspaces(owner) ON DELETE CASCADE;

--
-- Name: remittances remittances_employer_id_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.remittances
    ADD CONSTRAINT remittances_employer_id_fkey FOREIGN KEY (employer_id) REFERENCES harness.employers(id) ON DELETE CASCADE;

--
-- Name: remittances remittances_owner_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.remittances
    ADD CONSTRAINT remittances_owner_fkey FOREIGN KEY (owner) REFERENCES harness.workspaces(owner) ON DELETE CASCADE;

--
-- Name: rule_versions rule_versions_owner_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.rule_versions
    ADD CONSTRAINT rule_versions_owner_fkey FOREIGN KEY (owner) REFERENCES harness.workspaces(owner) ON DELETE CASCADE;

--
-- Name: rule_versions rule_versions_saved_by_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.rule_versions
    ADD CONSTRAINT rule_versions_saved_by_fkey FOREIGN KEY (saved_by) REFERENCES harness.staff(id);

--
-- Name: run_steps run_steps_owner_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.run_steps
    ADD CONSTRAINT run_steps_owner_fkey FOREIGN KEY (owner) REFERENCES harness.workspaces(owner) ON DELETE CASCADE;

--
-- Name: run_steps run_steps_run_id_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.run_steps
    ADD CONSTRAINT run_steps_run_id_fkey FOREIGN KEY (run_id) REFERENCES harness.runs(id) ON DELETE CASCADE;

--
-- Name: runs runs_owner_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.runs
    ADD CONSTRAINT runs_owner_fkey FOREIGN KEY (owner) REFERENCES harness.workspaces(owner) ON DELETE CASCADE;

--
-- Name: runs runs_session_id_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.runs
    ADD CONSTRAINT runs_session_id_fkey FOREIGN KEY (session_id) REFERENCES harness.sessions(id) ON DELETE SET NULL;

--
-- Name: runs runs_started_by_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.runs
    ADD CONSTRAINT runs_started_by_fkey FOREIGN KEY (started_by) REFERENCES harness.staff(id);

--
-- Name: sandboxes sandboxes_owner_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.sandboxes
    ADD CONSTRAINT sandboxes_owner_fkey FOREIGN KEY (owner) REFERENCES harness.workspaces(owner) ON DELETE CASCADE;

--
-- Name: sandboxes sandboxes_session_id_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.sandboxes
    ADD CONSTRAINT sandboxes_session_id_fkey FOREIGN KEY (session_id) REFERENCES harness.sessions(id) ON DELETE CASCADE;

--
-- Name: schedule_lines schedule_lines_owner_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.schedule_lines
    ADD CONSTRAINT schedule_lines_owner_fkey FOREIGN KEY (owner) REFERENCES harness.workspaces(owner) ON DELETE CASCADE;

--
-- Name: schedule_lines schedule_lines_schedule_id_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.schedule_lines
    ADD CONSTRAINT schedule_lines_schedule_id_fkey FOREIGN KEY (schedule_id) REFERENCES harness.schedules(id) ON DELETE CASCADE;

--
-- Name: schedules schedules_employer_id_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.schedules
    ADD CONSTRAINT schedules_employer_id_fkey FOREIGN KEY (employer_id) REFERENCES harness.employers(id) ON DELETE CASCADE;

--
-- Name: schedules schedules_owner_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.schedules
    ADD CONSTRAINT schedules_owner_fkey FOREIGN KEY (owner) REFERENCES harness.workspaces(owner) ON DELETE CASCADE;

--
-- Name: schedules schedules_source_id_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.schedules
    ADD CONSTRAINT schedules_source_id_fkey FOREIGN KEY (source_id) REFERENCES harness.sources(id) ON DELETE SET NULL;

--
-- Name: sessions sessions_owner_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.sessions
    ADD CONSTRAINT sessions_owner_fkey FOREIGN KEY (owner) REFERENCES harness.workspaces(owner) ON DELETE CASCADE;

--
-- Name: sessions sessions_staff_id_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.sessions
    ADD CONSTRAINT sessions_staff_id_fkey FOREIGN KEY (staff_id) REFERENCES harness.staff(id);

--
-- Name: skill_versions skill_versions_owner_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.skill_versions
    ADD CONSTRAINT skill_versions_owner_fkey FOREIGN KEY (owner) REFERENCES harness.workspaces(owner) ON DELETE CASCADE;

--
-- Name: skill_versions skill_versions_saved_by_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.skill_versions
    ADD CONSTRAINT skill_versions_saved_by_fkey FOREIGN KEY (saved_by) REFERENCES harness.staff(id);

--
-- Name: sources sources_added_by_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.sources
    ADD CONSTRAINT sources_added_by_fkey FOREIGN KEY (added_by) REFERENCES harness.staff(id);

--
-- Name: sources sources_owner_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.sources
    ADD CONSTRAINT sources_owner_fkey FOREIGN KEY (owner) REFERENCES harness.workspaces(owner) ON DELETE CASCADE;

--
-- Name: sources sources_session_id_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.sources
    ADD CONSTRAINT sources_session_id_fkey FOREIGN KEY (session_id) REFERENCES harness.sessions(id) ON DELETE SET NULL;

--
-- Name: staff staff_owner_fkey; Type: FK CONSTRAINT; Schema: harness; Owner: -
--

ALTER TABLE ONLY harness.staff
    ADD CONSTRAINT staff_owner_fkey FOREIGN KEY (owner) REFERENCES harness.workspaces(owner) ON DELETE CASCADE;

--
-- Name: builds builds_ask_session_id_fkey; Type: FK CONSTRAINT; Schema: ledger; Owner: -
--

ALTER TABLE ONLY ledger.builds
    ADD CONSTRAINT builds_ask_session_id_fkey FOREIGN KEY (ask_session_id) REFERENCES ledger.ask_sessions(id) ON DELETE CASCADE;

--
-- Name: audit_events audit_events_owner_fkey; Type: FK CONSTRAINT; Schema: loupe; Owner: -
--

ALTER TABLE ONLY loupe.audit_events
    ADD CONSTRAINT audit_events_owner_fkey FOREIGN KEY (owner) REFERENCES loupe.owners(owner) ON DELETE CASCADE;

--
-- Name: examination_events examination_events_examination_id_fkey; Type: FK CONSTRAINT; Schema: loupe; Owner: -
--

ALTER TABLE ONLY loupe.examination_events
    ADD CONSTRAINT examination_events_examination_id_fkey FOREIGN KEY (examination_id) REFERENCES loupe.examinations(id) ON DELETE CASCADE;

--
-- Name: examinations examinations_owner_fkey; Type: FK CONSTRAINT; Schema: loupe; Owner: -
--

ALTER TABLE ONLY loupe.examinations
    ADD CONSTRAINT examinations_owner_fkey FOREIGN KEY (owner) REFERENCES loupe.owners(owner) ON DELETE CASCADE;

--
-- Name: model_calls model_calls_examination_id_fkey; Type: FK CONSTRAINT; Schema: loupe; Owner: -
--

ALTER TABLE ONLY loupe.model_calls
    ADD CONSTRAINT model_calls_examination_id_fkey FOREIGN KEY (examination_id) REFERENCES loupe.examinations(id) ON DELETE CASCADE;

--
-- Name: rate_events rate_events_owner_fkey; Type: FK CONSTRAINT; Schema: loupe; Owner: -
--

ALTER TABLE ONLY loupe.rate_events
    ADD CONSTRAINT rate_events_owner_fkey FOREIGN KEY (owner) REFERENCES loupe.owners(owner) ON DELETE CASCADE;

--
-- Name: rulebooks rulebooks_owner_fkey; Type: FK CONSTRAINT; Schema: loupe; Owner: -
--

ALTER TABLE ONLY loupe.rulebooks
    ADD CONSTRAINT rulebooks_owner_fkey FOREIGN KEY (owner) REFERENCES loupe.owners(owner) ON DELETE CASCADE;

--
-- Name: uploads uploads_owner_fkey; Type: FK CONSTRAINT; Schema: loupe; Owner: -
--

ALTER TABLE ONLY loupe.uploads
    ADD CONSTRAINT uploads_owner_fkey FOREIGN KEY (owner) REFERENCES loupe.owners(owner) ON DELETE CASCADE;

--
-- Name: model_calls model_calls_run_id_fkey; Type: FK CONSTRAINT; Schema: name_extraction; Owner: -
--

ALTER TABLE ONLY name_extraction.model_calls
    ADD CONSTRAINT model_calls_run_id_fkey FOREIGN KEY (run_id) REFERENCES name_extraction.runs(id) ON DELETE CASCADE;

--
-- Name: run_events run_events_run_id_fkey; Type: FK CONSTRAINT; Schema: name_extraction; Owner: -
--

ALTER TABLE ONLY name_extraction.run_events
    ADD CONSTRAINT run_events_run_id_fkey FOREIGN KEY (run_id) REFERENCES name_extraction.runs(id) ON DELETE CASCADE;

--
-- Name: approvals approvals_run_id_fkey; Type: FK CONSTRAINT; Schema: operator; Owner: -
--

ALTER TABLE ONLY operator.approvals
    ADD CONSTRAINT approvals_run_id_fkey FOREIGN KEY (run_id) REFERENCES operator.runs(id) ON DELETE CASCADE;

--
-- Name: run_events run_events_run_id_fkey; Type: FK CONSTRAINT; Schema: operator; Owner: -
--

ALTER TABLE ONLY operator.run_events
    ADD CONSTRAINT run_events_run_id_fkey FOREIGN KEY (run_id) REFERENCES operator.runs(id) ON DELETE CASCADE;

--
-- Name: runs runs_manifest_id_fkey; Type: FK CONSTRAINT; Schema: operator; Owner: -
--

ALTER TABLE ONLY operator.runs
    ADD CONSTRAINT runs_manifest_id_fkey FOREIGN KEY (manifest_id) REFERENCES operator.manifests(id) ON DELETE SET NULL;

--
-- Name: model_calls model_calls_run_id_fkey; Type: FK CONSTRAINT; Schema: process_transfer; Owner: -
--

ALTER TABLE ONLY process_transfer.model_calls
    ADD CONSTRAINT model_calls_run_id_fkey FOREIGN KEY (run_id) REFERENCES process_transfer.runs(id) ON DELETE CASCADE;

--
-- Name: calls calls_owner_fkey; Type: FK CONSTRAINT; Schema: switchboard; Owner: -
--

ALTER TABLE ONLY switchboard.calls
    ADD CONSTRAINT calls_owner_fkey FOREIGN KEY (owner) REFERENCES switchboard.workspaces(owner) ON DELETE CASCADE;

--
-- Name: events events_owner_fkey; Type: FK CONSTRAINT; Schema: switchboard; Owner: -
--

ALTER TABLE ONLY switchboard.events
    ADD CONSTRAINT events_owner_fkey FOREIGN KEY (owner) REFERENCES switchboard.workspaces(owner) ON DELETE CASCADE;

--
-- Name: rate_hits rate_hits_owner_fkey; Type: FK CONSTRAINT; Schema: switchboard; Owner: -
--

ALTER TABLE ONLY switchboard.rate_hits
    ADD CONSTRAINT rate_hits_owner_fkey FOREIGN KEY (owner) REFERENCES switchboard.workspaces(owner) ON DELETE CASCADE;

--
-- Name: records_archive records_archive_owner_fkey; Type: FK CONSTRAINT; Schema: switchboard; Owner: -
--

ALTER TABLE ONLY switchboard.records_archive
    ADD CONSTRAINT records_archive_owner_fkey FOREIGN KEY (owner) REFERENCES switchboard.workspaces(owner) ON DELETE CASCADE;

--
-- Name: records records_owner_fkey; Type: FK CONSTRAINT; Schema: switchboard; Owner: -
--

ALTER TABLE ONLY switchboard.records
    ADD CONSTRAINT records_owner_fkey FOREIGN KEY (owner) REFERENCES switchboard.workspaces(owner) ON DELETE CASCADE;

--
-- Name: rule_versions rule_versions_owner_fkey; Type: FK CONSTRAINT; Schema: switchboard; Owner: -
--

ALTER TABLE ONLY switchboard.rule_versions
    ADD CONSTRAINT rule_versions_owner_fkey FOREIGN KEY (owner) REFERENCES switchboard.workspaces(owner) ON DELETE CASCADE;

--
-- Name: attempts; Type: ROW SECURITY; Schema: access; Owner: -
--

ALTER TABLE access.attempts ENABLE ROW LEVEL SECURITY;

--
-- Name: guest_passes; Type: ROW SECURITY; Schema: access; Owner: -
--

ALTER TABLE access.guest_passes ENABLE ROW LEVEL SECURITY;

--
-- Name: guest_sessions; Type: ROW SECURITY; Schema: access; Owner: -
--

ALTER TABLE access.guest_sessions ENABLE ROW LEVEL SECURITY;

--
-- Name: owned_tables; Type: ROW SECURITY; Schema: access; Owner: -
--

ALTER TABLE access.owned_tables ENABLE ROW LEVEL SECURITY;

--
-- Name: redeemed_oauth_codes; Type: ROW SECURITY; Schema: access; Owner: -
--

ALTER TABLE access.redeemed_oauth_codes ENABLE ROW LEVEL SECURITY;

--
-- Name: storage_purge; Type: ROW SECURITY; Schema: access; Owner: -
--

ALTER TABLE access.storage_purge ENABLE ROW LEVEL SECURITY;

--
-- Name: token_epochs; Type: ROW SECURITY; Schema: access; Owner: -
--

ALTER TABLE access.token_epochs ENABLE ROW LEVEL SECURITY;

--
-- Name: account_balances; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.account_balances ENABLE ROW LEVEL SECURITY;

--
-- Name: accounts; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.accounts ENABLE ROW LEVEL SECURITY;

--
-- Name: alerts; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.alerts ENABLE ROW LEVEL SECURITY;

--
-- Name: approvals; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.approvals ENABLE ROW LEVEL SECURITY;

--
-- Name: audit_events; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.audit_events ENABLE ROW LEVEL SECURITY;

--
-- Name: banks; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.banks ENABLE ROW LEVEL SECURITY;

--
-- Name: card_authorisations; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.card_authorisations ENABLE ROW LEVEL SECURITY;

--
-- Name: cards; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.cards ENABLE ROW LEVEL SECURITY;

--
-- Name: commands; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.commands ENABLE ROW LEVEL SECURITY;

--
-- Name: confirmations; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.confirmations ENABLE ROW LEVEL SECURITY;

--
-- Name: counters; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.counters ENABLE ROW LEVEL SECURITY;

--
-- Name: customers; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.customers ENABLE ROW LEVEL SECURITY;

--
-- Name: disputes; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.disputes ENABLE ROW LEVEL SECURITY;

--
-- Name: growth_requests; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.growth_requests ENABLE ROW LEVEL SECURITY;

--
-- Name: holds; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.holds ENABLE ROW LEVEL SECURITY;

--
-- Name: journal_entries; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.journal_entries ENABLE ROW LEVEL SECURITY;

--
-- Name: loan_instalments; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.loan_instalments ENABLE ROW LEVEL SECURITY;

--
-- Name: loans; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.loans ENABLE ROW LEVEL SECURITY;

--
-- Name: messages; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.messages ENABLE ROW LEVEL SECURITY;

--
-- Name: notifications; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.notifications ENABLE ROW LEVEL SECURITY;

--
-- Name: outbox; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.outbox ENABLE ROW LEVEL SECURITY;

--
-- Name: payees; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.payees ENABLE ROW LEVEL SECURITY;

--
-- Name: payments; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.payments ENABLE ROW LEVEL SECURITY;

--
-- Name: postings; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.postings ENABLE ROW LEVEL SECURITY;

--
-- Name: rate_hits; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.rate_hits ENABLE ROW LEVEL SECURITY;

--
-- Name: rule_versions; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.rule_versions ENABLE ROW LEVEL SECURITY;

--
-- Name: sessions; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.sessions ENABLE ROW LEVEL SECURITY;

--
-- Name: staff; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.staff ENABLE ROW LEVEL SECURITY;

--
-- Name: standing_orders; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.standing_orders ENABLE ROW LEVEL SECURITY;

--
-- Name: statements; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.statements ENABLE ROW LEVEL SECURITY;

--
-- Name: workflow_runs; Type: ROW SECURITY; Schema: bank; Owner: -
--

ALTER TABLE bank.workflow_runs ENABLE ROW LEVEL SECURITY;

--
-- Name: board_items; Type: ROW SECURITY; Schema: canvas; Owner: -
--

ALTER TABLE canvas.board_items ENABLE ROW LEVEL SECURITY;

--
-- Name: boards; Type: ROW SECURITY; Schema: canvas; Owner: -
--

ALTER TABLE canvas.boards ENABLE ROW LEVEL SECURITY;

--
-- Name: conversations; Type: ROW SECURITY; Schema: canvas; Owner: -
--

ALTER TABLE canvas.conversations ENABLE ROW LEVEL SECURITY;

--
-- Name: events; Type: ROW SECURITY; Schema: canvas; Owner: -
--

ALTER TABLE canvas.events ENABLE ROW LEVEL SECURITY;

--
-- Name: messages; Type: ROW SECURITY; Schema: canvas; Owner: -
--

ALTER TABLE canvas.messages ENABLE ROW LEVEL SECURITY;

--
-- Name: rate_hits; Type: ROW SECURITY; Schema: canvas; Owner: -
--

ALTER TABLE canvas.rate_hits ENABLE ROW LEVEL SECURITY;

--
-- Name: refreshes; Type: ROW SECURITY; Schema: canvas; Owner: -
--

ALTER TABLE canvas.refreshes ENABLE ROW LEVEL SECURITY;

--
-- Name: rulebooks; Type: ROW SECURITY; Schema: canvas; Owner: -
--

ALTER TABLE canvas.rulebooks ENABLE ROW LEVEL SECURITY;

--
-- Name: sandbox_images; Type: ROW SECURITY; Schema: canvas; Owner: -
--

ALTER TABLE canvas.sandbox_images ENABLE ROW LEVEL SECURITY;

--
-- Name: uploads; Type: ROW SECURITY; Schema: canvas; Owner: -
--

ALTER TABLE canvas.uploads ENABLE ROW LEVEL SECURITY;

--
-- Name: views; Type: ROW SECURITY; Schema: canvas; Owner: -
--

ALTER TABLE canvas.views ENABLE ROW LEVEL SECURITY;

--
-- Name: workspaces; Type: ROW SECURITY; Schema: canvas; Owner: -
--

ALTER TABLE canvas.workspaces ENABLE ROW LEVEL SECURITY;

--
-- Name: case_files; Type: ROW SECURITY; Schema: casework; Owner: -
--

ALTER TABLE casework.case_files ENABLE ROW LEVEL SECURITY;

--
-- Name: chat_turns; Type: ROW SECURITY; Schema: casework; Owner: -
--

ALTER TABLE casework.chat_turns ENABLE ROW LEVEL SECURITY;

--
-- Name: documents; Type: ROW SECURITY; Schema: casework; Owner: -
--

ALTER TABLE casework.documents ENABLE ROW LEVEL SECURITY;

--
-- Name: job_runs; Type: ROW SECURITY; Schema: casework; Owner: -
--

ALTER TABLE casework.job_runs ENABLE ROW LEVEL SECURITY;

--
-- Name: messages; Type: ROW SECURITY; Schema: casework; Owner: -
--

ALTER TABLE casework.messages ENABLE ROW LEVEL SECURITY;

--
-- Name: model_calls; Type: ROW SECURITY; Schema: casework; Owner: -
--

ALTER TABLE casework.model_calls ENABLE ROW LEVEL SECURITY;

--
-- Name: model_settings; Type: ROW SECURITY; Schema: casework; Owner: -
--

ALTER TABLE casework.model_settings ENABLE ROW LEVEL SECURITY;

--
-- Name: questions; Type: ROW SECURITY; Schema: casework; Owner: -
--

ALTER TABLE casework.questions ENABLE ROW LEVEL SECURITY;

--
-- Name: runs; Type: ROW SECURITY; Schema: casework; Owner: -
--

ALTER TABLE casework.runs ENABLE ROW LEVEL SECURITY;

--
-- Name: sessions; Type: ROW SECURITY; Schema: casework; Owner: -
--

ALTER TABLE casework.sessions ENABLE ROW LEVEL SECURITY;

--
-- Name: builds; Type: ROW SECURITY; Schema: client_manager; Owner: -
--

ALTER TABLE client_manager.builds ENABLE ROW LEVEL SECURITY;

--
-- Name: clients; Type: ROW SECURITY; Schema: client_manager; Owner: -
--

ALTER TABLE client_manager.clients ENABLE ROW LEVEL SECURITY;

--
-- Name: edges; Type: ROW SECURITY; Schema: client_manager; Owner: -
--

ALTER TABLE client_manager.edges ENABLE ROW LEVEL SECURITY;

--
-- Name: evidence; Type: ROW SECURITY; Schema: client_manager; Owner: -
--

ALTER TABLE client_manager.evidence ENABLE ROW LEVEL SECURITY;

--
-- Name: messages; Type: ROW SECURITY; Schema: client_manager; Owner: -
--

ALTER TABLE client_manager.messages ENABLE ROW LEVEL SECURITY;

--
-- Name: model_calls; Type: ROW SECURITY; Schema: client_manager; Owner: -
--

ALTER TABLE client_manager.model_calls ENABLE ROW LEVEL SECURITY;

--
-- Name: nodes; Type: ROW SECURITY; Schema: client_manager; Owner: -
--

ALTER TABLE client_manager.nodes ENABLE ROW LEVEL SECURITY;

--
-- Name: repairs; Type: ROW SECURITY; Schema: client_manager; Owner: -
--

ALTER TABLE client_manager.repairs ENABLE ROW LEVEL SECURITY;

--
-- Name: sources; Type: ROW SECURITY; Schema: client_manager; Owner: -
--

ALTER TABLE client_manager.sources ENABLE ROW LEVEL SECURITY;

--
-- Name: threads; Type: ROW SECURITY; Schema: client_manager; Owner: -
--

ALTER TABLE client_manager.threads ENABLE ROW LEVEL SECURITY;

--
-- Name: audit_events; Type: ROW SECURITY; Schema: document_compliance; Owner: -
--

ALTER TABLE document_compliance.audit_events ENABLE ROW LEVEL SECURITY;

--
-- Name: audit_trails; Type: ROW SECURITY; Schema: document_compliance; Owner: -
--

ALTER TABLE document_compliance.audit_trails ENABLE ROW LEVEL SECURITY;

--
-- Name: documents; Type: ROW SECURITY; Schema: document_compliance; Owner: -
--

ALTER TABLE document_compliance.documents ENABLE ROW LEVEL SECURITY;

--
-- Name: evaluations; Type: ROW SECURITY; Schema: document_compliance; Owner: -
--

ALTER TABLE document_compliance.evaluations ENABLE ROW LEVEL SECURITY;

--
-- Name: extracted_field_spans; Type: ROW SECURITY; Schema: document_compliance; Owner: -
--

ALTER TABLE document_compliance.extracted_field_spans ENABLE ROW LEVEL SECURITY;

--
-- Name: extracted_fields; Type: ROW SECURITY; Schema: document_compliance; Owner: -
--

ALTER TABLE document_compliance.extracted_fields ENABLE ROW LEVEL SECURITY;

--
-- Name: finding_evidence; Type: ROW SECURITY; Schema: document_compliance; Owner: -
--

ALTER TABLE document_compliance.finding_evidence ENABLE ROW LEVEL SECURITY;

--
-- Name: finding_reviews; Type: ROW SECURITY; Schema: document_compliance; Owner: -
--

ALTER TABLE document_compliance.finding_reviews ENABLE ROW LEVEL SECURITY;

--
-- Name: findings; Type: ROW SECURITY; Schema: document_compliance; Owner: -
--

ALTER TABLE document_compliance.findings ENABLE ROW LEVEL SECURITY;

--
-- Name: prescreen_runs; Type: ROW SECURITY; Schema: document_compliance; Owner: -
--

ALTER TABLE document_compliance.prescreen_runs ENABLE ROW LEVEL SECURITY;

--
-- Name: rule_versions; Type: ROW SECURITY; Schema: document_compliance; Owner: -
--

ALTER TABLE document_compliance.rule_versions ENABLE ROW LEVEL SECURITY;

--
-- Name: spans; Type: ROW SECURITY; Schema: document_compliance; Owner: -
--

ALTER TABLE document_compliance.spans ENABLE ROW LEVEL SECURITY;

--
-- Name: rate_hits; Type: ROW SECURITY; Schema: floorwalk; Owner: -
--

ALTER TABLE floorwalk.rate_hits ENABLE ROW LEVEL SECURITY;

--
-- Name: approvals; Type: ROW SECURITY; Schema: harness; Owner: -
--

ALTER TABLE harness.approvals ENABLE ROW LEVEL SECURITY;

--
-- Name: audit_events; Type: ROW SECURITY; Schema: harness; Owner: -
--

ALTER TABLE harness.audit_events ENABLE ROW LEVEL SECURITY;

--
-- Name: conflicts; Type: ROW SECURITY; Schema: harness; Owner: -
--

ALTER TABLE harness.conflicts ENABLE ROW LEVEL SECURITY;

--
-- Name: employers; Type: ROW SECURITY; Schema: harness; Owner: -
--

ALTER TABLE harness.employers ENABLE ROW LEVEL SECURITY;

--
-- Name: findings; Type: ROW SECURITY; Schema: harness; Owner: -
--

ALTER TABLE harness.findings ENABLE ROW LEVEL SECURITY;

--
-- Name: member_requests; Type: ROW SECURITY; Schema: harness; Owner: -
--

ALTER TABLE harness.member_requests ENABLE ROW LEVEL SECURITY;

--
-- Name: members; Type: ROW SECURITY; Schema: harness; Owner: -
--

ALTER TABLE harness.members ENABLE ROW LEVEL SECURITY;

--
-- Name: messages; Type: ROW SECURITY; Schema: harness; Owner: -
--

ALTER TABLE harness.messages ENABLE ROW LEVEL SECURITY;

--
-- Name: passages; Type: ROW SECURITY; Schema: harness; Owner: -
--

ALTER TABLE harness.passages ENABLE ROW LEVEL SECURITY;

--
-- Name: rate_hits; Type: ROW SECURITY; Schema: harness; Owner: -
--

ALTER TABLE harness.rate_hits ENABLE ROW LEVEL SECURITY;

--
-- Name: remittances; Type: ROW SECURITY; Schema: harness; Owner: -
--

ALTER TABLE harness.remittances ENABLE ROW LEVEL SECURITY;

--
-- Name: rule_versions; Type: ROW SECURITY; Schema: harness; Owner: -
--

ALTER TABLE harness.rule_versions ENABLE ROW LEVEL SECURITY;

--
-- Name: run_steps; Type: ROW SECURITY; Schema: harness; Owner: -
--

ALTER TABLE harness.run_steps ENABLE ROW LEVEL SECURITY;

--
-- Name: runs; Type: ROW SECURITY; Schema: harness; Owner: -
--

ALTER TABLE harness.runs ENABLE ROW LEVEL SECURITY;

--
-- Name: sandboxes; Type: ROW SECURITY; Schema: harness; Owner: -
--

ALTER TABLE harness.sandboxes ENABLE ROW LEVEL SECURITY;

--
-- Name: schedule_lines; Type: ROW SECURITY; Schema: harness; Owner: -
--

ALTER TABLE harness.schedule_lines ENABLE ROW LEVEL SECURITY;

--
-- Name: schedules; Type: ROW SECURITY; Schema: harness; Owner: -
--

ALTER TABLE harness.schedules ENABLE ROW LEVEL SECURITY;

--
-- Name: sessions; Type: ROW SECURITY; Schema: harness; Owner: -
--

ALTER TABLE harness.sessions ENABLE ROW LEVEL SECURITY;

--
-- Name: skill_versions; Type: ROW SECURITY; Schema: harness; Owner: -
--

ALTER TABLE harness.skill_versions ENABLE ROW LEVEL SECURITY;

--
-- Name: sources; Type: ROW SECURITY; Schema: harness; Owner: -
--

ALTER TABLE harness.sources ENABLE ROW LEVEL SECURITY;

--
-- Name: staff; Type: ROW SECURITY; Schema: harness; Owner: -
--

ALTER TABLE harness.staff ENABLE ROW LEVEL SECURITY;

--
-- Name: workspaces; Type: ROW SECURITY; Schema: harness; Owner: -
--

ALTER TABLE harness.workspaces ENABLE ROW LEVEL SECURITY;

--
-- Name: rate_hits; Type: ROW SECURITY; Schema: helio; Owner: -
--

ALTER TABLE helio.rate_hits ENABLE ROW LEVEL SECURITY;

--
-- Name: ask_sessions; Type: ROW SECURITY; Schema: ledger; Owner: -
--

ALTER TABLE ledger.ask_sessions ENABLE ROW LEVEL SECURITY;

--
-- Name: builds; Type: ROW SECURITY; Schema: ledger; Owner: -
--

ALTER TABLE ledger.builds ENABLE ROW LEVEL SECURITY;

--
-- Name: rate_hits; Type: ROW SECURITY; Schema: ledger; Owner: -
--

ALTER TABLE ledger.rate_hits ENABLE ROW LEVEL SECURITY;

--
-- Name: audit_events; Type: ROW SECURITY; Schema: loupe; Owner: -
--

ALTER TABLE loupe.audit_events ENABLE ROW LEVEL SECURITY;

--
-- Name: examination_events; Type: ROW SECURITY; Schema: loupe; Owner: -
--

ALTER TABLE loupe.examination_events ENABLE ROW LEVEL SECURITY;

--
-- Name: examinations; Type: ROW SECURITY; Schema: loupe; Owner: -
--

ALTER TABLE loupe.examinations ENABLE ROW LEVEL SECURITY;

--
-- Name: model_calls; Type: ROW SECURITY; Schema: loupe; Owner: -
--

ALTER TABLE loupe.model_calls ENABLE ROW LEVEL SECURITY;

--
-- Name: owners; Type: ROW SECURITY; Schema: loupe; Owner: -
--

ALTER TABLE loupe.owners ENABLE ROW LEVEL SECURITY;

--
-- Name: rate_events; Type: ROW SECURITY; Schema: loupe; Owner: -
--

ALTER TABLE loupe.rate_events ENABLE ROW LEVEL SECURITY;

--
-- Name: rulebooks; Type: ROW SECURITY; Schema: loupe; Owner: -
--

ALTER TABLE loupe.rulebooks ENABLE ROW LEVEL SECURITY;

--
-- Name: toolkit_snapshots; Type: ROW SECURITY; Schema: loupe; Owner: -
--

ALTER TABLE loupe.toolkit_snapshots ENABLE ROW LEVEL SECURITY;

--
-- Name: uploads; Type: ROW SECURITY; Schema: loupe; Owner: -
--

ALTER TABLE loupe.uploads ENABLE ROW LEVEL SECURITY;

--
-- Name: model_calls; Type: ROW SECURITY; Schema: name_extraction; Owner: -
--

ALTER TABLE name_extraction.model_calls ENABLE ROW LEVEL SECURITY;

--
-- Name: rulebooks; Type: ROW SECURITY; Schema: name_extraction; Owner: -
--

ALTER TABLE name_extraction.rulebooks ENABLE ROW LEVEL SECURITY;

--
-- Name: run_events; Type: ROW SECURITY; Schema: name_extraction; Owner: -
--

ALTER TABLE name_extraction.run_events ENABLE ROW LEVEL SECURITY;

--
-- Name: runs; Type: ROW SECURITY; Schema: name_extraction; Owner: -
--

ALTER TABLE name_extraction.runs ENABLE ROW LEVEL SECURITY;

--
-- Name: uploads; Type: ROW SECURITY; Schema: name_extraction; Owner: -
--

ALTER TABLE name_extraction.uploads ENABLE ROW LEVEL SECURITY;

--
-- Name: approvals; Type: ROW SECURITY; Schema: operator; Owner: -
--

ALTER TABLE operator.approvals ENABLE ROW LEVEL SECURITY;

--
-- Name: manifests; Type: ROW SECURITY; Schema: operator; Owner: -
--

ALTER TABLE operator.manifests ENABLE ROW LEVEL SECURITY;

--
-- Name: rulebooks; Type: ROW SECURITY; Schema: operator; Owner: -
--

ALTER TABLE operator.rulebooks ENABLE ROW LEVEL SECURITY;

--
-- Name: run_events; Type: ROW SECURITY; Schema: operator; Owner: -
--

ALTER TABLE operator.run_events ENABLE ROW LEVEL SECURITY;

--
-- Name: runs; Type: ROW SECURITY; Schema: operator; Owner: -
--

ALTER TABLE operator.runs ENABLE ROW LEVEL SECURITY;

--
-- Name: rate_hits; Type: ROW SECURITY; Schema: prism; Owner: -
--

ALTER TABLE prism.rate_hits ENABLE ROW LEVEL SECURITY;

--
-- Name: audit_events; Type: ROW SECURITY; Schema: process_transfer; Owner: -
--

ALTER TABLE process_transfer.audit_events ENABLE ROW LEVEL SECURITY;

--
-- Name: model_calls; Type: ROW SECURITY; Schema: process_transfer; Owner: -
--

ALTER TABLE process_transfer.model_calls ENABLE ROW LEVEL SECURITY;

--
-- Name: runs; Type: ROW SECURITY; Schema: process_transfer; Owner: -
--

ALTER TABLE process_transfer.runs ENABLE ROW LEVEL SECURITY;

--
-- Name: settings; Type: ROW SECURITY; Schema: process_transfer; Owner: -
--

ALTER TABLE process_transfer.settings ENABLE ROW LEVEL SECURITY;

--
-- Name: calls; Type: ROW SECURITY; Schema: switchboard; Owner: -
--

ALTER TABLE switchboard.calls ENABLE ROW LEVEL SECURITY;

--
-- Name: events; Type: ROW SECURITY; Schema: switchboard; Owner: -
--

ALTER TABLE switchboard.events ENABLE ROW LEVEL SECURITY;

--
-- Name: rate_hits; Type: ROW SECURITY; Schema: switchboard; Owner: -
--

ALTER TABLE switchboard.rate_hits ENABLE ROW LEVEL SECURITY;

--
-- Name: records; Type: ROW SECURITY; Schema: switchboard; Owner: -
--

ALTER TABLE switchboard.records ENABLE ROW LEVEL SECURITY;

--
-- Name: records_archive; Type: ROW SECURITY; Schema: switchboard; Owner: -
--

ALTER TABLE switchboard.records_archive ENABLE ROW LEVEL SECURITY;

--
-- Name: rule_versions; Type: ROW SECURITY; Schema: switchboard; Owner: -
--

ALTER TABLE switchboard.rule_versions ENABLE ROW LEVEL SECURITY;

--
-- Name: workspaces; Type: ROW SECURITY; Schema: switchboard; Owner: -
--

ALTER TABLE switchboard.workspaces ENABLE ROW LEVEL SECURITY;

--
-- Name: rate_hits; Type: ROW SECURITY; Schema: vellum; Owner: -
--

ALTER TABLE vellum.rate_hits ENABLE ROW LEVEL SECURITY;

--
-- Name: SCHEMA access; Type: ACL; Schema: -; Owner: -
--

GRANT USAGE ON SCHEMA access TO service_role;

--
-- Name: SCHEMA casework; Type: ACL; Schema: -; Owner: -
--

GRANT USAGE ON SCHEMA casework TO service_role;

--
-- Name: SCHEMA document_compliance; Type: ACL; Schema: -; Owner: -
--

GRANT USAGE ON SCHEMA document_compliance TO service_role;

--
-- Name: SCHEMA ledger; Type: ACL; Schema: -; Owner: -
--

GRANT USAGE ON SCHEMA ledger TO service_role;

--
-- Name: SCHEMA name_extraction; Type: ACL; Schema: -; Owner: -
--

GRANT USAGE ON SCHEMA name_extraction TO service_role;

--
-- Name: SCHEMA process_transfer; Type: ACL; Schema: -; Owner: -
--

GRANT USAGE ON SCHEMA process_transfer TO service_role;

--
-- Name: FUNCTION enqueue_owner_storage(p_owner text); Type: ACL; Schema: access; Owner: -
--

REVOKE ALL ON FUNCTION access.enqueue_owner_storage(p_owner text) FROM PUBLIC;
GRANT ALL ON FUNCTION access.enqueue_owner_storage(p_owner text) TO service_role;

--
-- Name: FUNCTION enqueue_storage_from(p_bucket text, p_table text, p_query text, p_owner text); Type: ACL; Schema: access; Owner: -
--

REVOKE ALL ON FUNCTION access.enqueue_storage_from(p_bucket text, p_table text, p_query text, p_owner text) FROM PUBLIC;
GRANT ALL ON FUNCTION access.enqueue_storage_from(p_bucket text, p_table text, p_query text, p_owner text) TO service_role;

--
-- Name: FUNCTION enqueue_storage_purge(p_bucket text, p_prefix text); Type: ACL; Schema: access; Owner: -
--

REVOKE ALL ON FUNCTION access.enqueue_storage_purge(p_bucket text, p_prefix text) FROM PUBLIC;
GRANT ALL ON FUNCTION access.enqueue_storage_purge(p_bucket text, p_prefix text) TO service_role;

--
-- Name: FUNCTION owner_folder(p_demo text, p_owner text); Type: ACL; Schema: access; Owner: -
--

REVOKE ALL ON FUNCTION access.owner_folder(p_demo text, p_owner text) FROM PUBLIC;
GRANT ALL ON FUNCTION access.owner_folder(p_demo text, p_owner text) TO service_role;

--
-- Name: FUNCTION purge_deleted_guest_passes(); Type: ACL; Schema: access; Owner: -
--

REVOKE ALL ON FUNCTION access.purge_deleted_guest_passes() FROM PUBLIC;
GRANT ALL ON FUNCTION access.purge_deleted_guest_passes() TO service_role;

--
-- Name: FUNCTION purge_owner(p_owner text); Type: ACL; Schema: access; Owner: -
--

REVOKE ALL ON FUNCTION access.purge_owner(p_owner text) FROM PUBLIC;
GRANT ALL ON FUNCTION access.purge_owner(p_owner text) TO service_role;

--
-- Name: FUNCTION redeem_guest_pass(p_code_hash text, p_user_id uuid, p_visitor_hash text); Type: ACL; Schema: access; Owner: -
--

REVOKE ALL ON FUNCTION access.redeem_guest_pass(p_code_hash text, p_user_id uuid, p_visitor_hash text) FROM PUBLIC;
GRANT ALL ON FUNCTION access.redeem_guest_pass(p_code_hash text, p_user_id uuid, p_visitor_hash text) TO service_role;

--
-- Name: FUNCTION redeem_oauth_code(p_code_hash text, p_expires_at timestamp with time zone); Type: ACL; Schema: access; Owner: -
--

REVOKE ALL ON FUNCTION access.redeem_oauth_code(p_code_hash text, p_expires_at timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION access.redeem_oauth_code(p_code_hash text, p_expires_at timestamp with time zone) TO service_role;

--
-- Name: FUNCTION storage_purge_batch(p_rows integer, p_objects integer); Type: ACL; Schema: access; Owner: -
--

REVOKE ALL ON FUNCTION access.storage_purge_batch(p_rows integer, p_objects integer) FROM PUBLIC;
GRANT ALL ON FUNCTION access.storage_purge_batch(p_rows integer, p_objects integer) TO service_role;

--
-- Name: FUNCTION take_attempt(p_visitor_hash text, p_kind text, p_window_minutes integer, p_max_failed integer, p_global_max_failed integer); Type: ACL; Schema: access; Owner: -
--

REVOKE ALL ON FUNCTION access.take_attempt(p_visitor_hash text, p_kind text, p_window_minutes integer, p_max_failed integer, p_global_max_failed integer) FROM PUBLIC;
GRANT ALL ON FUNCTION access.take_attempt(p_visitor_hash text, p_kind text, p_window_minutes integer, p_max_failed integer, p_global_max_failed integer) TO service_role;

--
-- Name: FUNCTION accounts_open_balance(); Type: ACL; Schema: bank; Owner: -
--

REVOKE ALL ON FUNCTION bank.accounts_open_balance() FROM PUBLIC;

--
-- Name: FUNCTION append_only(); Type: ACL; Schema: bank; Owner: -
--

REVOKE ALL ON FUNCTION bank.append_only() FROM PUBLIC;

--
-- Name: FUNCTION available(p_account uuid); Type: ACL; Schema: bank; Owner: -
--

REVOKE ALL ON FUNCTION bank.available(p_account uuid) FROM PUBLIC;

--
-- Name: FUNCTION begin_command(p_owner text, p_key text, p_command text, p_fingerprint text); Type: ACL; Schema: bank; Owner: -
--

REVOKE ALL ON FUNCTION bank.begin_command(p_owner text, p_key text, p_command text, p_fingerprint text) FROM PUBLIC;

--
-- Name: FUNCTION claim_outbox(p_owner text, p_limit integer); Type: ACL; Schema: bank; Owner: -
--

REVOKE ALL ON FUNCTION bank.claim_outbox(p_owner text, p_limit integer) FROM PUBLIC;

--
-- Name: FUNCTION end_hold(p_owner text, p_hold uuid, p_status text); Type: ACL; Schema: bank; Owner: -
--

REVOKE ALL ON FUNCTION bank.end_hold(p_owner text, p_hold uuid, p_status text) FROM PUBLIC;

--
-- Name: FUNCTION entry_must_balance(); Type: ACL; Schema: bank; Owner: -
--

REVOKE ALL ON FUNCTION bank.entry_must_balance() FROM PUBLIC;

--
-- Name: FUNCTION finish_command(p_owner text, p_key text, p_result jsonb); Type: ACL; Schema: bank; Owner: -
--

REVOKE ALL ON FUNCTION bank.finish_command(p_owner text, p_key text, p_result jsonb) FROM PUBLIC;

--
-- Name: FUNCTION lock_accounts(p_owner text, p_accounts uuid[]); Type: ACL; Schema: bank; Owner: -
--

REVOKE ALL ON FUNCTION bank.lock_accounts(p_owner text, p_accounts uuid[]) FROM PUBLIC;

--
-- Name: FUNCTION next_seq(p_owner text, p_name text); Type: ACL; Schema: bank; Owner: -
--

REVOKE ALL ON FUNCTION bank.next_seq(p_owner text, p_name text) FROM PUBLIC;

--
-- Name: FUNCTION now(p_owner text); Type: ACL; Schema: bank; Owner: -
--

REVOKE ALL ON FUNCTION bank.now(p_owner text) FROM PUBLIC;

--
-- Name: FUNCTION place_hold(p_owner text, p_account uuid, p_amount bigint, p_kind text, p_ref text, p_expires date); Type: ACL; Schema: bank; Owner: -
--

REVOKE ALL ON FUNCTION bank.place_hold(p_owner text, p_account uuid, p_amount bigint, p_kind text, p_ref text, p_expires date) FROM PUBLIC;

--
-- Name: FUNCTION post_entries(p_owner text, p_entries jsonb); Type: ACL; Schema: bank; Owner: -
--

REVOKE ALL ON FUNCTION bank.post_entries(p_owner text, p_entries jsonb) FROM PUBLIC;

--
-- Name: FUNCTION post_entry(p_owner text, p_kind text, p_description text, p_postings jsonb, p_opts jsonb); Type: ACL; Schema: bank; Owner: -
--

REVOKE ALL ON FUNCTION bank.post_entry(p_owner text, p_kind text, p_description text, p_postings jsonb, p_opts jsonb) FROM PUBLIC;

--
-- Name: FUNCTION postings_apply(); Type: ACL; Schema: bank; Owner: -
--

REVOKE ALL ON FUNCTION bank.postings_apply() FROM PUBLIC;

--
-- Name: FUNCTION reconcile(p_owner text); Type: ACL; Schema: bank; Owner: -
--

REVOKE ALL ON FUNCTION bank.reconcile(p_owner text) FROM PUBLIC;

--
-- Name: FUNCTION today(p_owner text); Type: ACL; Schema: bank; Owner: -
--

REVOKE ALL ON FUNCTION bank.today(p_owner text) FROM PUBLIC;

--
-- Name: FUNCTION events_append_only(); Type: ACL; Schema: canvas; Owner: -
--

REVOKE ALL ON FUNCTION canvas.events_append_only() FROM PUBLIC;

--
-- Name: FUNCTION create_run(p_session_id uuid, p_pipeline text, p_jobs text[], p_document_ids uuid[], p_visitor_hash text, p_per_visitor_per_hour integer, p_per_day integer, p_owner text, p_owner_spend_per_day numeric, p_session_spend numeric); Type: ACL; Schema: casework; Owner: -
--

REVOKE ALL ON FUNCTION casework.create_run(p_session_id uuid, p_pipeline text, p_jobs text[], p_document_ids uuid[], p_visitor_hash text, p_per_visitor_per_hour integer, p_per_day integer, p_owner text, p_owner_spend_per_day numeric, p_session_spend numeric) FROM PUBLIC;
GRANT ALL ON FUNCTION casework.create_run(p_session_id uuid, p_pipeline text, p_jobs text[], p_document_ids uuid[], p_visitor_hash text, p_per_visitor_per_hour integer, p_per_day integer, p_owner text, p_owner_spend_per_day numeric, p_session_spend numeric) TO service_role;

--
-- Name: FUNCTION owner_spend_usd(p_owner text, p_since timestamp with time zone); Type: ACL; Schema: casework; Owner: -
--

REVOKE ALL ON FUNCTION casework.owner_spend_usd(p_owner text, p_since timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION casework.owner_spend_usd(p_owner text, p_since timestamp with time zone) TO service_role;

--
-- Name: FUNCTION take_chat_turn(p_session_id uuid, p_owner text, p_visitor_hash text, p_per_visitor_per_hour integer, p_turns_per_day integer, p_owner_spend_per_day numeric, p_session_spend numeric); Type: ACL; Schema: casework; Owner: -
--

REVOKE ALL ON FUNCTION casework.take_chat_turn(p_session_id uuid, p_owner text, p_visitor_hash text, p_per_visitor_per_hour integer, p_turns_per_day integer, p_owner_spend_per_day numeric, p_session_spend numeric) FROM PUBLIC;
GRANT ALL ON FUNCTION casework.take_chat_turn(p_session_id uuid, p_owner text, p_visitor_hash text, p_per_visitor_per_hour integer, p_turns_per_day integer, p_owner_spend_per_day numeric, p_session_spend numeric) TO service_role;

--
-- Name: FUNCTION connect_nodes(p_client uuid, p_from bigint, p_to bigint); Type: ACL; Schema: client_manager; Owner: -
--

REVOKE ALL ON FUNCTION client_manager.connect_nodes(p_client uuid, p_from bigint, p_to bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION client_manager.connect_nodes(p_client uuid, p_from bigint, p_to bigint) TO anon;
GRANT ALL ON FUNCTION client_manager.connect_nodes(p_client uuid, p_from bigint, p_to bigint) TO authenticated;
GRANT ALL ON FUNCTION client_manager.connect_nodes(p_client uuid, p_from bigint, p_to bigint) TO service_role;

--
-- Name: FUNCTION expand_nodes(p_client uuid, p_seeds bigint[], p_hops integer, p_limit integer); Type: ACL; Schema: client_manager; Owner: -
--

REVOKE ALL ON FUNCTION client_manager.expand_nodes(p_client uuid, p_seeds bigint[], p_hops integer, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION client_manager.expand_nodes(p_client uuid, p_seeds bigint[], p_hops integer, p_limit integer) TO anon;
GRANT ALL ON FUNCTION client_manager.expand_nodes(p_client uuid, p_seeds bigint[], p_hops integer, p_limit integer) TO authenticated;
GRANT ALL ON FUNCTION client_manager.expand_nodes(p_client uuid, p_seeds bigint[], p_hops integer, p_limit integer) TO service_role;

--
-- Name: FUNCTION search_nodes(p_client uuid, p_query text, p_embedding extensions.vector, p_limit integer); Type: ACL; Schema: client_manager; Owner: -
--

REVOKE ALL ON FUNCTION client_manager.search_nodes(p_client uuid, p_query text, p_embedding extensions.vector, p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION client_manager.search_nodes(p_client uuid, p_query text, p_embedding extensions.vector, p_limit integer) TO anon;
GRANT ALL ON FUNCTION client_manager.search_nodes(p_client uuid, p_query text, p_embedding extensions.vector, p_limit integer) TO authenticated;
GRANT ALL ON FUNCTION client_manager.search_nodes(p_client uuid, p_query text, p_embedding extensions.vector, p_limit integer) TO service_role;

--
-- Name: FUNCTION append_audit_event(p_owner text, p_run_id uuid, p_actor_kind text, p_actor_label text, p_action text, p_summary text, p_details jsonb, p_model text, p_input_tokens integer, p_output_tokens integer, p_cost_usd numeric); Type: ACL; Schema: document_compliance; Owner: -
--

REVOKE ALL ON FUNCTION document_compliance.append_audit_event(p_owner text, p_run_id uuid, p_actor_kind text, p_actor_label text, p_action text, p_summary text, p_details jsonb, p_model text, p_input_tokens integer, p_output_tokens integer, p_cost_usd numeric) FROM PUBLIC;
GRANT ALL ON FUNCTION document_compliance.append_audit_event(p_owner text, p_run_id uuid, p_actor_kind text, p_actor_label text, p_action text, p_summary text, p_details jsonb, p_model text, p_input_tokens integer, p_output_tokens integer, p_cost_usd numeric) TO service_role;

--
-- Name: FUNCTION audit_events_append_only(); Type: ACL; Schema: document_compliance; Owner: -
--

REVOKE ALL ON FUNCTION document_compliance.audit_events_append_only() FROM PUBLIC;

--
-- Name: FUNCTION create_prescreen_run(p_owner text, p_visitor_hash text, p_pack_slug text, p_rulebook_id text, p_rulebook_version text, p_client_declaration jsonb, p_rules_applied jsonb, p_model text, p_per_visitor_per_hour integer, p_per_day integer); Type: ACL; Schema: document_compliance; Owner: -
--

REVOKE ALL ON FUNCTION document_compliance.create_prescreen_run(p_owner text, p_visitor_hash text, p_pack_slug text, p_rulebook_id text, p_rulebook_version text, p_client_declaration jsonb, p_rules_applied jsonb, p_model text, p_per_visitor_per_hour integer, p_per_day integer) FROM PUBLIC;
GRANT ALL ON FUNCTION document_compliance.create_prescreen_run(p_owner text, p_visitor_hash text, p_pack_slug text, p_rulebook_id text, p_rulebook_version text, p_client_declaration jsonb, p_rules_applied jsonb, p_model text, p_per_visitor_per_hour integer, p_per_day integer) TO service_role;

--
-- Name: FUNCTION record_evaluation(p_owner text, p_run_id uuid, p_rules_applied jsonb, p_findings jsonb, p_created_by text, p_summary text, p_details jsonb, p_max integer); Type: ACL; Schema: document_compliance; Owner: -
--

REVOKE ALL ON FUNCTION document_compliance.record_evaluation(p_owner text, p_run_id uuid, p_rules_applied jsonb, p_findings jsonb, p_created_by text, p_summary text, p_details jsonb, p_max integer) FROM PUBLIC;
GRANT ALL ON FUNCTION document_compliance.record_evaluation(p_owner text, p_run_id uuid, p_rules_applied jsonb, p_findings jsonb, p_created_by text, p_summary text, p_details jsonb, p_max integer) TO service_role;

--
-- Name: FUNCTION record_review(p_owner text, p_run_id uuid, p_evaluation integer, p_requirement_id text, p_finding_outcome text, p_outcome text, p_note text, p_reviewer text, p_summary text, p_details jsonb, p_max integer); Type: ACL; Schema: document_compliance; Owner: -
--

REVOKE ALL ON FUNCTION document_compliance.record_review(p_owner text, p_run_id uuid, p_evaluation integer, p_requirement_id text, p_finding_outcome text, p_outcome text, p_note text, p_reviewer text, p_summary text, p_details jsonb, p_max integer) FROM PUBLIC;
GRANT ALL ON FUNCTION document_compliance.record_review(p_owner text, p_run_id uuid, p_evaluation integer, p_requirement_id text, p_finding_outcome text, p_outcome text, p_note text, p_reviewer text, p_summary text, p_details jsonb, p_max integer) TO service_role;

--
-- Name: FUNCTION save_rule_version(p_owner text, p_rule_id text, p_enabled boolean, p_params jsonb, p_restored_from integer, p_saved_by text, p_summary text, p_details jsonb, p_max_per_hour integer); Type: ACL; Schema: document_compliance; Owner: -
--

REVOKE ALL ON FUNCTION document_compliance.save_rule_version(p_owner text, p_rule_id text, p_enabled boolean, p_params jsonb, p_restored_from integer, p_saved_by text, p_summary text, p_details jsonb, p_max_per_hour integer) FROM PUBLIC;
GRANT ALL ON FUNCTION document_compliance.save_rule_version(p_owner text, p_rule_id text, p_enabled boolean, p_params jsonb, p_restored_from integer, p_saved_by text, p_summary text, p_details jsonb, p_max_per_hour integer) TO service_role;

--
-- Name: FUNCTION audit_events_append_only(); Type: ACL; Schema: harness; Owner: -
--

REVOKE ALL ON FUNCTION harness.audit_events_append_only() FROM PUBLIC;

--
-- Name: FUNCTION search_passages(p_owner text, p_query text, p_embedding extensions.vector, p_limit integer); Type: ACL; Schema: harness; Owner: -
--

REVOKE ALL ON FUNCTION harness.search_passages(p_owner text, p_query text, p_embedding extensions.vector, p_limit integer) FROM PUBLIC;

--
-- Name: FUNCTION take_rate_hit(p_visitor_hash text, p_per_hour integer, p_per_day integer, p_take boolean); Type: ACL; Schema: ledger; Owner: -
--

REVOKE ALL ON FUNCTION ledger.take_rate_hit(p_visitor_hash text, p_per_hour integer, p_per_day integer, p_take boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION ledger.take_rate_hit(p_visitor_hash text, p_per_hour integer, p_per_day integer, p_take boolean) TO service_role;

--
-- Name: FUNCTION audit_events_append_only(); Type: ACL; Schema: loupe; Owner: -
--

REVOKE ALL ON FUNCTION loupe.audit_events_append_only() FROM PUBLIC;

--
-- Name: FUNCTION examination_events_append_only(); Type: ACL; Schema: loupe; Owner: -
--

REVOKE ALL ON FUNCTION loupe.examination_events_append_only() FROM PUBLIC;

--
-- Name: FUNCTION create_run(p_owner text, p_visitor_hash text, p_title text, p_pages integer, p_source jsonb, p_models jsonb, p_rulebook_version integer, p_rulebook jsonb, p_per_owner_per_day integer, p_per_visitor_per_hour integer, p_active_per_owner integer); Type: ACL; Schema: name_extraction; Owner: -
--

REVOKE ALL ON FUNCTION name_extraction.create_run(p_owner text, p_visitor_hash text, p_title text, p_pages integer, p_source jsonb, p_models jsonb, p_rulebook_version integer, p_rulebook jsonb, p_per_owner_per_day integer, p_per_visitor_per_hour integer, p_active_per_owner integer) FROM PUBLIC;
GRANT ALL ON FUNCTION name_extraction.create_run(p_owner text, p_visitor_hash text, p_title text, p_pages integer, p_source jsonb, p_models jsonb, p_rulebook_version integer, p_rulebook jsonb, p_per_owner_per_day integer, p_per_visitor_per_hour integer, p_active_per_owner integer) TO service_role;

--
-- Name: FUNCTION run_events_append_only(); Type: ACL; Schema: name_extraction; Owner: -
--

REVOKE ALL ON FUNCTION name_extraction.run_events_append_only() FROM PUBLIC;

--
-- Name: FUNCTION save_rulebook(p_owner text, p_rulebook jsonb, p_note text, p_per_owner_per_day integer); Type: ACL; Schema: name_extraction; Owner: -
--

REVOKE ALL ON FUNCTION name_extraction.save_rulebook(p_owner text, p_rulebook jsonb, p_note text, p_per_owner_per_day integer) FROM PUBLIC;
GRANT ALL ON FUNCTION name_extraction.save_rulebook(p_owner text, p_rulebook jsonb, p_note text, p_per_owner_per_day integer) TO service_role;

--
-- Name: FUNCTION run_events_append_only(); Type: ACL; Schema: operator; Owner: -
--

REVOKE ALL ON FUNCTION operator.run_events_append_only() FROM PUBLIC;

--
-- Name: FUNCTION refuse_audit_update(); Type: ACL; Schema: process_transfer; Owner: -
--

REVOKE ALL ON FUNCTION process_transfer.refuse_audit_update() FROM PUBLIC;

--
-- Name: FUNCTION events_append_only(); Type: ACL; Schema: switchboard; Owner: -
--

REVOKE ALL ON FUNCTION switchboard.events_append_only() FROM PUBLIC;

--
-- Name: TABLE attempts; Type: ACL; Schema: access; Owner: -
--

GRANT ALL ON TABLE access.attempts TO service_role;

--
-- Name: TABLE guest_passes; Type: ACL; Schema: access; Owner: -
--

GRANT ALL ON TABLE access.guest_passes TO service_role;

--
-- Name: TABLE guest_sessions; Type: ACL; Schema: access; Owner: -
--

GRANT ALL ON TABLE access.guest_sessions TO service_role;

--
-- Name: TABLE owned_tables; Type: ACL; Schema: access; Owner: -
--

GRANT ALL ON TABLE access.owned_tables TO service_role;

--
-- Name: TABLE redeemed_oauth_codes; Type: ACL; Schema: access; Owner: -
--

GRANT ALL ON TABLE access.redeemed_oauth_codes TO service_role;

--
-- Name: TABLE storage_purge; Type: ACL; Schema: access; Owner: -
--

GRANT ALL ON TABLE access.storage_purge TO service_role;

--
-- Name: TABLE token_epochs; Type: ACL; Schema: access; Owner: -
--

GRANT ALL ON TABLE access.token_epochs TO service_role;

--
-- Name: TABLE case_files; Type: ACL; Schema: casework; Owner: -
--

GRANT ALL ON TABLE casework.case_files TO service_role;

--
-- Name: TABLE chat_turns; Type: ACL; Schema: casework; Owner: -
--

GRANT ALL ON TABLE casework.chat_turns TO service_role;

--
-- Name: SEQUENCE chat_turns_id_seq; Type: ACL; Schema: casework; Owner: -
--

GRANT ALL ON SEQUENCE casework.chat_turns_id_seq TO service_role;

--
-- Name: TABLE documents; Type: ACL; Schema: casework; Owner: -
--

GRANT ALL ON TABLE casework.documents TO service_role;

--
-- Name: TABLE job_runs; Type: ACL; Schema: casework; Owner: -
--

GRANT ALL ON TABLE casework.job_runs TO service_role;

--
-- Name: SEQUENCE job_runs_id_seq; Type: ACL; Schema: casework; Owner: -
--

GRANT ALL ON SEQUENCE casework.job_runs_id_seq TO service_role;

--
-- Name: TABLE messages; Type: ACL; Schema: casework; Owner: -
--

GRANT ALL ON TABLE casework.messages TO service_role;

--
-- Name: SEQUENCE messages_id_seq; Type: ACL; Schema: casework; Owner: -
--

GRANT ALL ON SEQUENCE casework.messages_id_seq TO service_role;

--
-- Name: TABLE model_calls; Type: ACL; Schema: casework; Owner: -
--

GRANT ALL ON TABLE casework.model_calls TO service_role;

--
-- Name: SEQUENCE model_calls_id_seq; Type: ACL; Schema: casework; Owner: -
--

GRANT ALL ON SEQUENCE casework.model_calls_id_seq TO service_role;

--
-- Name: TABLE model_settings; Type: ACL; Schema: casework; Owner: -
--

GRANT ALL ON TABLE casework.model_settings TO service_role;

--
-- Name: TABLE questions; Type: ACL; Schema: casework; Owner: -
--

GRANT ALL ON TABLE casework.questions TO service_role;

--
-- Name: TABLE runs; Type: ACL; Schema: casework; Owner: -
--

GRANT ALL ON TABLE casework.runs TO service_role;

--
-- Name: TABLE sessions; Type: ACL; Schema: casework; Owner: -
--

GRANT ALL ON TABLE casework.sessions TO service_role;

--
-- Name: TABLE audit_events; Type: ACL; Schema: document_compliance; Owner: -
--

GRANT ALL ON TABLE document_compliance.audit_events TO service_role;

--
-- Name: SEQUENCE audit_events_id_seq; Type: ACL; Schema: document_compliance; Owner: -
--

GRANT ALL ON SEQUENCE document_compliance.audit_events_id_seq TO service_role;

--
-- Name: TABLE audit_trails; Type: ACL; Schema: document_compliance; Owner: -
--

GRANT ALL ON TABLE document_compliance.audit_trails TO service_role;

--
-- Name: TABLE documents; Type: ACL; Schema: document_compliance; Owner: -
--

GRANT ALL ON TABLE document_compliance.documents TO service_role;

--
-- Name: SEQUENCE documents_id_seq; Type: ACL; Schema: document_compliance; Owner: -
--

GRANT ALL ON SEQUENCE document_compliance.documents_id_seq TO service_role;

--
-- Name: TABLE evaluations; Type: ACL; Schema: document_compliance; Owner: -
--

GRANT ALL ON TABLE document_compliance.evaluations TO service_role;

--
-- Name: SEQUENCE evaluations_id_seq; Type: ACL; Schema: document_compliance; Owner: -
--

GRANT ALL ON SEQUENCE document_compliance.evaluations_id_seq TO service_role;

--
-- Name: TABLE extracted_field_spans; Type: ACL; Schema: document_compliance; Owner: -
--

GRANT ALL ON TABLE document_compliance.extracted_field_spans TO service_role;

--
-- Name: TABLE extracted_fields; Type: ACL; Schema: document_compliance; Owner: -
--

GRANT ALL ON TABLE document_compliance.extracted_fields TO service_role;

--
-- Name: SEQUENCE extracted_fields_id_seq; Type: ACL; Schema: document_compliance; Owner: -
--

GRANT ALL ON SEQUENCE document_compliance.extracted_fields_id_seq TO service_role;

--
-- Name: TABLE finding_evidence; Type: ACL; Schema: document_compliance; Owner: -
--

GRANT ALL ON TABLE document_compliance.finding_evidence TO service_role;

--
-- Name: SEQUENCE finding_evidence_id_seq; Type: ACL; Schema: document_compliance; Owner: -
--

GRANT ALL ON SEQUENCE document_compliance.finding_evidence_id_seq TO service_role;

--
-- Name: TABLE finding_reviews; Type: ACL; Schema: document_compliance; Owner: -
--

GRANT ALL ON TABLE document_compliance.finding_reviews TO service_role;

--
-- Name: SEQUENCE finding_reviews_id_seq; Type: ACL; Schema: document_compliance; Owner: -
--

GRANT ALL ON SEQUENCE document_compliance.finding_reviews_id_seq TO service_role;

--
-- Name: TABLE findings; Type: ACL; Schema: document_compliance; Owner: -
--

GRANT ALL ON TABLE document_compliance.findings TO service_role;

--
-- Name: SEQUENCE findings_id_seq; Type: ACL; Schema: document_compliance; Owner: -
--

GRANT ALL ON SEQUENCE document_compliance.findings_id_seq TO service_role;

--
-- Name: TABLE prescreen_runs; Type: ACL; Schema: document_compliance; Owner: -
--

GRANT ALL ON TABLE document_compliance.prescreen_runs TO service_role;

--
-- Name: TABLE rule_versions; Type: ACL; Schema: document_compliance; Owner: -
--

GRANT ALL ON TABLE document_compliance.rule_versions TO service_role;

--
-- Name: SEQUENCE rule_versions_id_seq; Type: ACL; Schema: document_compliance; Owner: -
--

GRANT ALL ON SEQUENCE document_compliance.rule_versions_id_seq TO service_role;

--
-- Name: TABLE spans; Type: ACL; Schema: document_compliance; Owner: -
--

GRANT ALL ON TABLE document_compliance.spans TO service_role;

--
-- Name: SEQUENCE spans_id_seq; Type: ACL; Schema: document_compliance; Owner: -
--

GRANT ALL ON SEQUENCE document_compliance.spans_id_seq TO service_role;

--
-- Name: TABLE ask_sessions; Type: ACL; Schema: ledger; Owner: -
--

GRANT ALL ON TABLE ledger.ask_sessions TO service_role;

--
-- Name: TABLE builds; Type: ACL; Schema: ledger; Owner: -
--

GRANT ALL ON TABLE ledger.builds TO service_role;

--
-- Name: TABLE rate_hits; Type: ACL; Schema: ledger; Owner: -
--

GRANT ALL ON TABLE ledger.rate_hits TO service_role;

--
-- Name: TABLE model_calls; Type: ACL; Schema: name_extraction; Owner: -
--

GRANT ALL ON TABLE name_extraction.model_calls TO service_role;

--
-- Name: SEQUENCE model_calls_id_seq; Type: ACL; Schema: name_extraction; Owner: -
--

GRANT ALL ON SEQUENCE name_extraction.model_calls_id_seq TO service_role;

--
-- Name: TABLE rulebooks; Type: ACL; Schema: name_extraction; Owner: -
--

GRANT ALL ON TABLE name_extraction.rulebooks TO service_role;

--
-- Name: SEQUENCE rulebooks_id_seq; Type: ACL; Schema: name_extraction; Owner: -
--

GRANT ALL ON SEQUENCE name_extraction.rulebooks_id_seq TO service_role;

--
-- Name: TABLE run_events; Type: ACL; Schema: name_extraction; Owner: -
--

GRANT SELECT,INSERT,REFERENCES,DELETE,TRIGGER,MAINTAIN ON TABLE name_extraction.run_events TO service_role;

--
-- Name: SEQUENCE run_events_seq_seq; Type: ACL; Schema: name_extraction; Owner: -
--

GRANT ALL ON SEQUENCE name_extraction.run_events_seq_seq TO service_role;

--
-- Name: TABLE runs; Type: ACL; Schema: name_extraction; Owner: -
--

GRANT ALL ON TABLE name_extraction.runs TO service_role;

--
-- Name: TABLE uploads; Type: ACL; Schema: name_extraction; Owner: -
--

GRANT ALL ON TABLE name_extraction.uploads TO service_role;

--
-- Name: TABLE audit_events; Type: ACL; Schema: process_transfer; Owner: -
--

GRANT ALL ON TABLE process_transfer.audit_events TO service_role;

--
-- Name: SEQUENCE audit_events_id_seq; Type: ACL; Schema: process_transfer; Owner: -
--

GRANT ALL ON SEQUENCE process_transfer.audit_events_id_seq TO service_role;

--
-- Name: TABLE model_calls; Type: ACL; Schema: process_transfer; Owner: -
--

GRANT ALL ON TABLE process_transfer.model_calls TO service_role;

--
-- Name: TABLE runs; Type: ACL; Schema: process_transfer; Owner: -
--

GRANT ALL ON TABLE process_transfer.runs TO service_role;

--
-- Name: TABLE settings; Type: ACL; Schema: process_transfer; Owner: -
--

GRANT ALL ON TABLE process_transfer.settings TO service_role;

--
-- Name: TABLE records_archive; Type: ACL; Schema: switchboard; Owner: -
--

GRANT ALL ON TABLE switchboard.records_archive TO service_role;

--
-- Name: DEFAULT PRIVILEGES FOR TABLES; Type: DEFAULT ACL; Schema: access; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA access GRANT ALL ON TABLES TO service_role;

--
-- Name: DEFAULT PRIVILEGES FOR SEQUENCES; Type: DEFAULT ACL; Schema: casework; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA casework GRANT ALL ON SEQUENCES TO service_role;

--
-- Name: DEFAULT PRIVILEGES FOR TABLES; Type: DEFAULT ACL; Schema: casework; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA casework GRANT ALL ON TABLES TO service_role;

--
-- Name: DEFAULT PRIVILEGES FOR SEQUENCES; Type: DEFAULT ACL; Schema: document_compliance; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA document_compliance GRANT ALL ON SEQUENCES TO service_role;

--
-- Name: DEFAULT PRIVILEGES FOR TABLES; Type: DEFAULT ACL; Schema: document_compliance; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA document_compliance GRANT ALL ON TABLES TO service_role;

--
-- Name: DEFAULT PRIVILEGES FOR TABLES; Type: DEFAULT ACL; Schema: ledger; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA ledger GRANT ALL ON TABLES TO service_role;

--
-- Name: DEFAULT PRIVILEGES FOR SEQUENCES; Type: DEFAULT ACL; Schema: name_extraction; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA name_extraction GRANT ALL ON SEQUENCES TO service_role;

--
-- Name: DEFAULT PRIVILEGES FOR TABLES; Type: DEFAULT ACL; Schema: name_extraction; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA name_extraction GRANT ALL ON TABLES TO service_role;

--
-- PostgreSQL database dump complete
--


-- 3. Seeded rows -----------------------------------------------------------------

-- Reset the search path pg_dump emptied, for the unqualified calls below.
SELECT pg_catalog.set_config('search_path', 'public, extensions', true);

INSERT INTO access.owned_tables (table_name) VALUES ('casework.sessions');
INSERT INTO access.owned_tables (table_name) VALUES ('client_manager.clients');
INSERT INTO access.owned_tables (table_name) VALUES ('client_manager.threads');
INSERT INTO access.owned_tables (table_name) VALUES ('client_manager.messages');
INSERT INTO access.owned_tables (table_name) VALUES ('document_compliance.prescreen_runs');
INSERT INTO access.owned_tables (table_name) VALUES ('ledger.ask_sessions');
INSERT INTO access.owned_tables (table_name) VALUES ('harness.workspaces');
INSERT INTO access.owned_tables (table_name) VALUES ('name_extraction.rulebooks');
INSERT INTO access.owned_tables (table_name) VALUES ('name_extraction.uploads');
INSERT INTO access.owned_tables (table_name) VALUES ('name_extraction.runs');
INSERT INTO access.owned_tables (table_name) VALUES ('document_compliance.rule_versions');
INSERT INTO access.owned_tables (table_name) VALUES ('document_compliance.audit_trails');
INSERT INTO access.owned_tables (table_name) VALUES ('process_transfer.runs');
INSERT INTO access.owned_tables (table_name) VALUES ('process_transfer.settings');
INSERT INTO access.owned_tables (table_name) VALUES ('process_transfer.audit_events');
INSERT INTO access.owned_tables (table_name) VALUES ('loupe.owners');
INSERT INTO access.owned_tables (table_name) VALUES ('operator.runs');
INSERT INTO access.owned_tables (table_name) VALUES ('operator.rulebooks');
INSERT INTO access.owned_tables (table_name) VALUES ('operator.manifests');
INSERT INTO access.owned_tables (table_name) VALUES ('bank.banks');
INSERT INTO access.owned_tables (table_name) VALUES ('switchboard.workspaces');
INSERT INTO access.owned_tables (table_name) VALUES ('canvas.workspaces');
INSERT INTO access.owned_tables (table_name) VALUES ('prism.rate_hits');
INSERT INTO access.owned_tables (table_name) VALUES ('bank.rate_hits');
INSERT INTO access.owned_tables (table_name) VALUES ('access.token_epochs');

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values ('bank', 'bank', 'f', 5242880, null) on conflict (id) do nothing;
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values ('canvas', 'canvas', 'f', 20971520, null) on conflict (id) do nothing;
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values ('casework', 'casework', 'f', 10485760, '{application/pdf,text/csv,image/jpeg,image/png}'::text[]) on conflict (id) do nothing;
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values ('client-manager', 'client-manager', 'f', 10485760, null) on conflict (id) do nothing;
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values ('document-compliance', 'document-compliance', 'f', 10485760, '{image/png,image/jpeg,application/pdf}'::text[]) on conflict (id) do nothing;
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values ('floorwalk', 'floorwalk', 'f', 26214400, '{video/mp4,video/quicktime}'::text[]) on conflict (id) do nothing;
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values ('harness', 'harness', 'f', 10485760, null) on conflict (id) do nothing;
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values ('loupe', 'loupe', 'f', 12582912, null) on conflict (id) do nothing;
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values ('name-extraction', 'name-extraction', 'f', 26214400, '{application/json}'::text[]) on conflict (id) do nothing;
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values ('operator', 'operator', 'f', 2097152, null) on conflict (id) do nothing;
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values ('process-transfer', 'process-transfer', 'f', 18874368, '{video/mp4,video/quicktime}'::text[]) on conflict (id) do nothing;
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values ('switchboard', 'switchboard', 'f', 26214400, '{audio/webm,audio/ogg,audio/mp4,audio/wav}'::text[]) on conflict (id) do nothing;

select cron.schedule('access-delete-ended-guest-passes', '43 3 * * *', '
  update access.guest_passes
  set deleted_at = now()
  where deleted_at is null
    and least(coalesce(revoked_at, expires_at), expires_at) < now() - interval ''30 days''
  ');
select cron.schedule('access-delete-old-attempts', '41 3 * * *', 'delete from access.attempts where created_at < now() - interval ''1 day''');
select cron.schedule('access-delete-spent-guests', '47 3 * * *', '
  delete from auth.users u
  where u.is_anonymous
    and u.created_at < now() - interval ''1 day''
    and not exists (
      select 1
      from access.guest_sessions gs
      join access.guest_passes gp on gp.id = gs.guest_pass_id
      where gs.user_id = u.id
        and gp.deleted_at is null
        and gp.revoked_at is null
        and gp.expires_at > now()
    )
  ');
select cron.schedule('access-purge-deleted-guest-passes', '45 3 * * *', 'select access.purge_deleted_guest_passes()');
select cron.schedule('bank-delete-old-rate-hits', '41 3 * * *', 'delete from bank.rate_hits where created_at < now() - interval ''1 day''');
select cron.schedule('bank-purge-deleted-sessions', '23 3 * * *', 'delete from bank.sessions where deleted_at < now() - interval ''30 days''');
select cron.schedule('canvas-delete-old-rate-hits', '53 3 * * *', 'delete from canvas.rate_hits where created_at < now() - interval ''1 day''');
select cron.schedule('canvas-purge-deleted', '27 4 * * *', '
        delete from canvas.views where deleted_at < now() - interval ''30 days'';
        delete from canvas.conversations where deleted_at < now() - interval ''30 days'';
      ');
select cron.schedule('casework-delete-expired-sessions', '41 3 * * *', 'delete from casework.sessions where expires_at < now()');
select cron.schedule('client-manager-delete-expired-clients', '41 3 * * *', 'delete from client_manager.clients where not is_sample and expires_at < now()');
select cron.schedule('client-manager-purge-deleted-threads', '23 4 * * *', 'delete from client_manager.threads where deleted_at < now() - interval ''30 days''');
select cron.schedule('document-compliance-delete-expired-runs', '17 3 * * *', 'delete from document_compliance.prescreen_runs where expires_at < now()');
select cron.schedule('harness-delete-old-rate-hits', '49 3 * * *', 'delete from harness.rate_hits where created_at < now() - interval ''1 day''');
select cron.schedule('harness-purge-removed-sources', '51 3 * * *', 'delete from harness.sources where deleted_at < now() - interval ''30 days'' and storage_path is null');
select cron.schedule('helio-delete-old-rate-hits', '17 4 * * *', 'delete from helio.rate_hits where created_at < now() - interval ''2 days''');
select cron.schedule('ledger-delete-expired-ask-sessions', '23 3 * * *', 'delete from ledger.ask_sessions where expires_at < now()');
select cron.schedule('ledger-delete-old-rate-hits', '27 3 * * *', 'delete from ledger.rate_hits where created_at < now() - interval ''2 days''');
select cron.schedule('loupe-rate-events-cleanup', '17 * * * *', 'delete from loupe.rate_events where at < now() - interval ''2 days''');
select cron.schedule('prism-delete-old-rate-hits', '17 4 * * *', 'delete from prism.rate_hits where created_at < now() - interval ''1 day''');
select cron.schedule('switchboard-delete-old-rate-hits', '33 4 * * *', 'delete from switchboard.rate_hits where created_at < now() - interval ''2 days''');
select cron.schedule('switchboard-purge-archived-records', '31 4 * * *', 'delete from switchboard.records_archive where deleted_at < now() - interval ''30 days''');
