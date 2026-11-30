-- Brings the live project back to what the reviewed migrations said, for the
-- two differences the baseline carried over from it (found by comparing the
-- old 53 files, replayed, with the live schema on 2026-11-28):
--
-- 1. Three Client Manager functions had EXECUTE granted to anon,
--    authenticated and service_role on the live project only. The migration
--    that made them revoked all from PUBLIC and granted nothing; the extra
--    grants came from outside the migrations. Neither role can reach the
--    client_manager schema (no USAGE), so nothing was exposed, but the grants
--    go. The app calls these functions as `postgres`, which owns them.
--
-- 2. access.storage_purge_prefix_check was printed by pg_dump with a nesting
--    that Postgres does not print back the same way after it parses it, so a
--    database built from the baseline and the live one would never compare
--    equal. Recreating the constraint from the same expression gives both the
--    same stored form. The queue table holds a handful of rows; the check is
--    the one it already had.
--
-- squawk-ignore-file ban-drop-constraint, constraint-missing-not-valid
set lock_timeout = '5s';
set statement_timeout = '60s';

revoke all on function client_manager.connect_nodes(uuid, bigint, bigint) from anon, authenticated, service_role;
revoke all on function client_manager.expand_nodes(uuid, bigint[], integer, integer) from anon, authenticated, service_role;
revoke all on function client_manager.search_nodes(uuid, text, extensions.vector, integer) from anon, authenticated, service_role;

alter table access.storage_purge
  drop constraint storage_purge_prefix_check,
  add constraint storage_purge_prefix_check check (
    char_length(prefix) >= 3
    and char_length(prefix) <= 1024
    and prefix ~ '^[^/]+/[^/]+'
    and position('..' in prefix) = 0
  );
