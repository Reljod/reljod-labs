# The database: migrations, the typed client and drift

Read this before you change the schema, add a table, or write a query. The short rules are in the root `AGENTS.md` ("Migrations" and "Queries"); this page has the workflow, the checks that enforce it, and the reasons.

## The rules

1. **The schema changes only through a migration.** A file in `supabase/migrations/`, reviewed in a pull request, merged, then applied by the `db-apply` workflow. Nothing else changes the live schema: not the Supabase MCP's `apply_migration` or `execute_sql`, not the dashboard's SQL or table editor, not a script. The database refuses those itself (the DDL guard below).
2. **A merged migration is never edited or deleted.** To change or undo it, add a new one.
3. **Queries go through the typed client** (`database()` from `@/db`). Table and column names, and the type of every value read or written, are checked against the migrations at compile time.

## Why: the 2026-11-28 reset

Migrations used to be applied by hand with the Supabase MCP, which stamped each with its own timestamp. By 2026-11-28 the live history matched the files in neither versions nor names: entries split, renamed or with no file, two files sharing one version, nine merged files never applied, and grants on three functions that no file made. No tool could tell what live was from the files, so the history was reset:

- `supabase/migrations/20261128190000_baseline.sql` is the live schema of that day (pg_dump of the 17 app schemas, plus the pg_cron jobs, Storage buckets and `access.owned_tables` rows the old files seeded). The live project records it as applied and never runs it; fresh databases (local, CI, type generation) run it.
- The 53 old files are in `supabase/archive/migrations-2026-11/`, to read, never to run (its README lists exactly what differed).
- `…190100` to `…190900` are the nine unapplied index files, `…191000_fix_live_drift.sql` removes the drift the baseline carried over, `…191100_ddl_guard.sql` installs the guard.

The baseline was proved before it was committed: replayed into a fresh Supabase Postgres, it dumps identical to live, except one constraint Postgres prints differently after parsing its own output (which `fix_live_drift` recreates).

## Changing the schema

```sh
pnpm db:new prism_rate_hits_model     # creates supabase/migrations/<version>_prism_rate_hits_model.sql, git add -f's it
# write the SQL
pnpm db:hash                          # atlas.sum
pnpm db:types                         # regenerate src/db/types.generated.ts from a fresh database; commit it
pnpm db:check                         # the rules below, in seconds, no Docker
pnpm typecheck                        # every query the change breaks fails here
```

A migration:

- opens with `set lock_timeout` and `set statement_timeout` (the template does it). Atlas runs each file in one transaction.
- enables row level security on every table it creates (`alter table <t> enable row level security;`). Every app table has it.
- registers a new top-level Owner table in `access.owned_tables` (`docs/engineering/access.md`).
- is additive first. The deployed code must keep working while the migration is applied and before the new code ships: add a column nullable or with a default, backfill, switch the code, and only drop the old column in a later migration.
- passes Squawk (`.squawk.toml`). Squawk flags statements that lock a live table (an index built without `concurrently`, a constraint added without `not valid`, a NOT NULL column with no default). When a flagged statement is safe (a table of a few hundred rows), say so in a comment and silence that rule for the file: `-- squawk-ignore-file <rule>`.
- carries a version above everything merged. If `main` moved past your version while the branch was open, rename the file to a new version (`pnpm db:new` picks one) and re-run `pnpm db:hash`.

## The checks

| Check | Where | What it refuses |
| --- | --- | --- |
| `scripts/db/check.mjs` | pre-push hook, `db` workflow (`rules`) | an uncommitted migration (the global gitignore drops `*.sql`), a bad name or a shared version, a stale `atlas.sum`, an edited or deleted merged migration, a version not after `main`'s newest, a table without row level security, a Squawk finding, raw postgres.js outside `src/db/` |
| `scripts/db/dev.mjs --check` | `db` workflow (`schema`) | migrations that do not apply, in order, to a fresh Supabase Postgres |
| `scripts/db/types.mjs --check` | pre-push (when migrations change and Docker runs), `db` workflow | `src/db/types.generated.ts` out of step with the migrations |
| `scripts/db/guard.test.mjs` | `db` workflow | a DDL guard that lets a change through outside a migration run, or blocks one inside |
| `scripts/db/drift.mjs` | `db-drift` workflow (nightly), before and after every `db-apply` | a live schema that is not exactly the migration files |

The pre-push hook is installed by `pnpm install` (`prepare` sets `core.hooksPath` to `.githooks`). `git push --no-verify` skips it, but the same check runs in CI.

## Applying to the live project

Only the `db-apply` workflow does it (Actions tab, on `main`). The `supabase-live` environment holds `LIVE_DATABASE_URL` and waits for the owner's approval.

1. Run `status`: the live history, and whether live matches the files.
2. Run `apply` with `dry_run` on: it prints the SQL it would send.
3. Run `apply` with `dry_run` off. It refuses if live has drifted. Atlas takes an advisory lock (a second run waits, never races), applies each pending file in its own transaction, and records the version and hash of each in `atlas_schema_revisions.atlas_schema_revisions`. Then the drift check runs again and the job fails unless live is exactly the files.

Agents never run `db-apply` and never hold `LIVE_DATABASE_URL`. Ask the owner: "migration `<file>` is merged; run db-apply". `AGENTS.md` says when.

### Undoing a change

Write a new migration that reverses it, and ship it like any other. For a change that only added things (a column, a table, an index), first roll the code back with Vercel's instant rollback: the old code ignores the new column, so there is usually no hurry to touch the schema at all. A migration that destroyed data (dropped a column, deleted rows) cannot be undone by any migration; only Supabase's point-in-time recovery brings the data back. This is why drops come last, in their own migration, after the code stopped using what they drop.

There is no `atlas migrate down`: Atlas plans a revert by replaying the files into an empty scratch database, and the baseline needs Supabase's roles and schemas, which an empty database does not have.

## The DDL guard

`20261128191100_ddl_guard.sql` installs two event triggers on the live project (and every fresh database). Any `CREATE`, `ALTER`, `DROP`, `COMMENT` on an object in an app schema, and any `GRANT`, `REVOKE` or `ALTER DEFAULT PRIVILEGES`, is refused unless a migration run is in progress, which it detects by Atlas's advisory lock (`pg_advisory_lock(2686470616)`, held for a whole `atlas migrate apply`). The error says to write a migration.

- Not guarded: Supabase's own roles (Auth, Storage, Realtime migrate their schemas), Supabase's schemas and `public`, temporary tables, objects an extension creates.
- Every change it allows goes into `access.ddl_log` (append-only): who, which application and what (only changes made during a migration run get in).
- It stops accidents: an agent or a person changing the live schema in passing. It does not stop someone determined: they can take that lock themselves or drop the trigger (event triggers do not fire on event-trigger commands). Both show up in the nightly drift check, which compares the triggers too.
- The pinned Atlas version is part of the contract: `guard.test.mjs` fails if a new Atlas takes a different lock key. Bump `ATLAS_IMAGE` in `scripts/db/lib.mjs` only with that test green, and update the key in a new migration if it changed.

## When the drift check fails

The `db-drift` workflow opens (or comments on) a `db-drift` issue with the differences, `-` for what the files say and `+` for what live has.

- Live has something the files do not (a hotfix made outside a migration): write a migration with exactly that SQL, merge it, and record it as applied without running it. That last step is an Atlas `migrate set` done by the owner. Then look in `access.ddl_log` for who made the change and close the path it came through.
- The files have something live does not: a merged migration was never applied (the check reports those as pending, not drift), or one was undone by hand. Apply it, or add a migration that removes it.
- A disabled or missing `labs_ddl_guard` trigger is drift too. Re-enable it with a migration.

## Queries: the typed client

```ts
import { database, jsonb, type Database, type Row } from "@/db";

const hits = await database()
  .selectFrom("prism.rate_hits")                 // a table the migrations do not have does not compile
  .select(["kind", "units", "created_at"])       // nor a column of another table
  .where("visitor_hash", "=", who.hash)
  .where("created_at", ">", sql<string>`now() - interval '1 hour'`)
  .execute();                                    // { kind: string; units: number; created_at: string }[]

await database().transaction().execute(async (trx) => {
  await sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(trx);
  await trx.insertInto("prism.rate_hits").values({ owner, visitor_hash: who.hash, kind }).execute();
});
```

- `database()` is Kysely over the shared postgres.js pool (`src/server/postgres.ts`): the same connections, Supavisor settings and value shapes. bigint comes back as a number, `timestamptz` and `timestamp` as ISO strings, `date` as `YYYY-MM-DD`, `numeric` as a string, `jsonb` as parsed JSON. The generated types say exactly that (`scripts/db/types.mjs`, `TYPE_MAPPING`).
- Column names stay snake_case, as in the SQL and the migrations.
- A function that may run inside a transaction takes `db: Database`. Row types come from the table: `Row<"prism.rate_hits">`, `NewRow<…>`, `RowUpdate<…>`. Never write a row type by hand.
- `sql` fragments are for what the builder cannot say (advisory locks, `interval`, a call to a SQL function). Whatever a fragment contains is not checked, so keep it small, reference columns with `eb.ref("column")`, and type its result with what the column is (`sql<string>`), not a guess.
- `jsonb` columns are `Json` unless a column has its own type. Give one a type in `JSON_COLUMNS` (`scripts/db/types.mjs`), pointing at a zod schema's inferred type, and parse the value with that schema where it is read, because old rows and rows other code wrote may not match. Write with `jsonb(value)`.
- A SQL function (`bank.post_entry`, `access.purge_owner`) is called with `sql`, its result typed from the function's `returns`.
- `jsonb(value)` sends `JSON.stringify(value)` cast through `text` to `jsonb`, so any value (an object, an array, a boolean, a string) is stored as that JSON, encoded once. Never pass it `JSON.stringify(value)` yourself, which would store a jsonb string holding the JSON.
- A column a check constraint limits to a few words (`status`, `kind`) is `string` in the generated types. A feature that hands rows out with those words narrows the row type from `Row<…>` (`Omit<Row<"loupe.uploads">, "kind"> & { kind: DocumentKind }`), never by writing the row again.
- Code outside Next (the e2e suite, `scripts/*.mts` under plain Node) cannot import `@/db` (`server-only`). It uses `connect(url)` from `src/db/connect.ts`: the same pool settings on a pool of its own, ended with `destroy()`. A script run by Node names the file with its `.ts` extension (`../src/db/connect.ts`, with the `@ts-expect-error TS5097` comment other scripts carry).
- Unit tests mock `@/db` with `recordingDatabase()` from `src/db/testing.ts`: a client that compiles each statement as Postgres would get it, records it and answers from the test, so a test can assert the SQL and its parameters.

### No raw postgres.js

Every query in the repo went through the typed client by 2026-11-29 (the ports in PRs #97 to #100). `scripts/db/check.mjs` refuses any file that imports `postgres` or `@/server/postgres` (statically or with `import()`) outside `src/db/` and the pool itself, so a query whose rows nothing checks cannot come back. Two exceptions: a `*.db.test.ts` may use the raw pool to set up and read back fixtures, and only e2e, `scripts/` and the Bank's client may open a pool of their own through `@/db/connect`. A unit test fakes the database with `recordingDatabase()` (`src/db/testing.ts`), which records each statement compiled as Postgres receives it; a repository's real behaviour is tested by its `*.db.test.ts` against a fresh database (`pnpm test:demo-db`, `pnpm test:bank-db`).

## Local databases

`pnpm db:dev` starts a fresh Supabase Postgres on `127.0.0.1:54322` with every migration applied (the pinned image, `supabase/dev/platform.sql` for the Storage tables Supabase's services would create, then `atlas migrate apply`) and prints its `DATABASE_URL`. `pnpm test:demo-db`, `pnpm test:bank-db` and `pnpm test:sql` build their own and stop them. None of them touch the live project.

## One-time setup (the owner)

1. **Environment `supabase-live`**: required reviewer (you), deployment branches `main` only, secret `LIVE_DATABASE_URL` = the session pooler URL (port 5432, `aws-…pooler.supabase.com`), never the transaction pooler (6543), because Atlas's lock needs a session.
2. **Environment `supabase-readonly`**: deployment branches `main` only, no reviewer, secret `LIVE_READONLY_DATABASE_URL` for a role that can read everything and change nothing:
   ```sql
   create role labs_drift login bypassrls password '<generated>' in role pg_read_all_data;
   ```
   `bypassrls` because the drift check reads seeded rows from tables with row level security (`cron.job` shows a role only its own jobs, and every app table has RLS); without it the check sees no rows and reports drift every night. Through the session pooler the user name is `labs_drift.<project-ref>`. (A role is a global object: event triggers do not see `create role`, and no migration should hold a password.)
3. **Label `db-drift`** for the drift issue.
4. Once: run `db-apply` with `baseline` (dry run, then for real), then `apply` (dry run, then for real) for the files after it.
5. Make `db / rules` and `db / schema` required checks on `main`.
