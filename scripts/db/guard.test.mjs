#!/usr/bin/env node
// Proves the DDL guard (supabase/migrations/*_ddl_guard.sql) on a fresh
// database built from the migrations: a schema change outside an Atlas run is
// refused, one inside an Atlas run goes through and is logged, and the
// pinned Atlas still takes the lock key the guard looks for. Runs in CI
// (db workflow) and with `pnpm db:test-guard`. Never touches the live project.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyMigrations,
  atlas,
  migrationFiles,
  psqlIn,
  ROOT,
  startDevDb,
} from "./lib.mjs";

const db = startDevDb();
const failures = [];
const expect = (name, fn) => {
  try {
    fn();
    console.error(`ok   ${name}`);
  } catch (error) {
    failures.push(name);
    console.error(
      `FAIL ${name}\n     ${error.message.split("\n").slice(0, 3).join("\n     ")}`,
    );
  }
};
const sql = (text, user = "postgres") => psqlIn(db.name, text, { user });
const refused = (text, user) => {
  try {
    sql(text, user);
  } catch (error) {
    if (
      /refused: the schema changes only through a migration/.test(error.message)
    )
      return;
    throw new Error(`refused for another reason: ${error.message}`);
  }
  throw new Error("was allowed");
};

try {
  applyMigrations(db.url, ["--allow-dirty"]);

  expect("CREATE TABLE in an app schema is refused", () =>
    refused("create table prism.guard_probe (id int);"),
  );
  expect("ALTER TABLE is refused", () =>
    refused("alter table prism.rate_hits add column guard_probe int;"),
  );
  expect("CREATE INDEX is refused", () =>
    refused("create index guard_probe on prism.rate_hits (owner);"),
  );
  expect("DROP TABLE is refused", () => refused("drop table prism.rate_hits;"));
  expect("CREATE OR REPLACE FUNCTION is refused", () =>
    refused(
      "create or replace function prism.guard_probe() returns int language sql as 'select 1';",
    ),
  );
  expect("GRANT is refused", () =>
    refused("grant select on prism.rate_hits to anon;"),
  );
  expect("REVOKE is refused", () =>
    refused("revoke select on prism.rate_hits from service_role;"),
  );
  expect("CREATE SCHEMA is refused", () =>
    refused("create schema guard_probe;"),
  );
  expect("COMMENT is refused", () =>
    refused("comment on table prism.rate_hits is 'probe';"),
  );
  expect("rows still read and write", () =>
    sql(
      "insert into prism.rate_hits (owner, visitor_hash, kind) values ('e2e', 'probe', 'refract'); delete from prism.rate_hits where visitor_hash = 'probe';",
    ),
  );
  expect("temporary tables still work", () =>
    sql("create temp table guard_probe (id int); drop table guard_probe;"),
  );
  expect("public stays Supabase's to manage", () =>
    sql(
      "create table public.guard_probe (id int); drop table public.guard_probe;",
    ),
  );
  expect("Supabase's own roles are not guarded", () =>
    sql(
      "create table prism.guard_platform (id int); drop table prism.guard_platform;",
      "supabase_admin",
    ),
  );
  expect("access.ddl_log is append-only", () => {
    try {
      sql(
        "insert into access.ddl_log (migrating, command_tag) values (false, 'probe'); update access.ddl_log set command_tag = 'x';",
      );
    } catch (error) {
      if (/append-only/.test(error.message)) return;
      throw error;
    }
    throw new Error("update was allowed");
  });

  expect("a migration applied by Atlas goes through and is logged", () => {
    const dir = mkdtempSync(join(ROOT, ".guard-test-"));
    try {
      const migrations = join(dir, "m");
      mkdirSync(migrations);
      for (const file of migrationFiles())
        writeFileSync(join(migrations, file), "-- applied already\n");
      writeFileSync(
        join(migrations, "29991231000000_guard_probe.sql"),
        "create table prism.guard_probe (id int primary key);\nalter table prism.guard_probe enable row level security;\n",
      );
      const rel = dir.slice(ROOT.length + 1);
      atlas(["migrate", "hash", "--dir", `file://${rel}/m`]);
      atlas(["migrate", "apply", "--dir", `file://${rel}/m`], { url: db.url });
      const logged = sql(
        "select count(*) from access.ddl_log where object_identity = 'prism.guard_probe' and migrating;",
      ).trim();
      if (Number(logged) < 1)
        throw new Error(`expected a ddl_log row, found ${logged}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
} finally {
  db.stop();
}

if (failures.length) {
  console.error(`\n${failures.length} guard check(s) failed.`);
  process.exit(1);
}
console.error("\nThe DDL guard holds.");
