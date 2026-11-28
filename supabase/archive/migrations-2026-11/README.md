# Migrations before the 2026-11-28 reset

These 53 files were `supabase/migrations/` until the history was reset. They
are kept to read, never to run: nothing applies this folder.

Why the reset: the live project's recorded history did not match these
files. The Supabase MCP's `apply_migration` stamped each one with its own
timestamp, some were applied split or under other names, two temporary
migrations ran that no file holds, two files shared version
`20261110120000`, and the last nine (`20261128*`) were merged but never
applied. Replaying the files and comparing the result with the live schema
(pg_dump of every app schema) showed the drift was small: those nine index
files, extra EXECUTE grants on three Client Manager functions, one column
order and one constraint's stored form.

What replaced them, in `supabase/migrations/`:

- `20261128190000_baseline.sql`: the live schema of 2026-11-28 (pg_dump of
  the 17 app schemas) plus the rows these files seeded (pg_cron jobs, Storage
  buckets, `access.owned_tables`). The live project is marked as already at
  this version; the file only runs on fresh databases.
- `20261128190100` to `20261128190900`: the nine unapplied index files,
  renumbered after the baseline, with lock and statement timeouts.
- `20261128191000_fix_live_drift.sql`: revokes the stray grants and
  recreates the constraint, so live and files compare equal.
- `20261128191100_ddl_guard.sql`: refuses schema changes outside a
  migration run.

How it was built and how the history is kept from drifting again:
`docs/engineering/database.md`.
