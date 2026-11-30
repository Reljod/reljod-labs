#!/usr/bin/env node
// Is the live database exactly what the migration files say it is?
//
//   LIVE_DATABASE_URL=... node scripts/db/drift.mjs
//   node --env-file=.env.local scripts/db/drift.mjs --url-env DATABASE_URL
//
// 1. Reads the live project's migration history (Atlas's revision table):
//    files merged but not applied are reported as pending, and a live
//    history that names a version no file has is drift.
// 2. Builds a fresh database from the files up to the live version, the same
//    way CI does, and compares it with the live one: pg_dump --schema-only of
//    every app schema (tables, columns, indexes, constraints, functions,
//    triggers, policies, grants) plus the rows migrations seed (pg_cron jobs,
//    Storage buckets, access.owned_tables).
//
// Exit 0: in sync. Exit 1: drift (the differences are printed). Exit 2:
// pending files (applied state is consistent, but main is ahead of live).
// Read-only against the live project: it runs SELECTs, pg_dump and
// `atlas migrate status`, never a write.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appSchemas,
  atlas,
  MIGRATIONS_REL,
  migrationFiles,
  pgClient,
  run,
  schemaFingerprint,
  startDevDb,
} from "./lib.mjs";

const args = process.argv.slice(2);
const urlEnv = args.includes("--url-env")
  ? args[args.indexOf("--url-env") + 1]
  : "LIVE_DATABASE_URL";
const raw = process.env[urlEnv];
if (!raw) {
  console.error(
    `Set ${urlEnv} to the live database URL (session pooler or direct, never printed).`,
  );
  process.exit(64);
}
const live = new URL(raw);
// pg_dump and Atlas's lock need a session: the transaction pooler (6543)
// serves neither, the session pooler on the same host listens on 5432.
if (live.port === "6543") live.port = "5432";
if (!live.searchParams.has("sslmode"))
  live.searchParams.set("sslmode", "require");
const liveUrl = live.toString();

const version = (file) => file.split("_")[0];
const files = migrationFiles();
const fileVersions = new Set(files.map(version));

// 1. The live history.
const hasHistory =
  pgClient(
    "psql",
    [
      "-Atc",
      "select to_regclass('atlas_schema_revisions.atlas_schema_revisions') is not null",
    ],
    liveUrl,
  ).trim() === "t";
const history = hasHistory
  ? pgClient(
      "psql",
      [
        "-Atc",
        `select coalesce(string_agg(version || ':' || (applied = total)::text || ':' || coalesce(error, ''), ',' order by version), '')
         from atlas_schema_revisions.atlas_schema_revisions where version not like '.%'`,
      ],
      liveUrl,
    ).trim()
  : "none";
// --assume-version: compare as if the history said this version (the
// baseline action's check, before any history exists).
const assumed = args.includes("--assume-version")
  ? args[args.indexOf("--assume-version") + 1]
  : undefined;
if (history === "none" && !assumed) {
  console.error(
    "The live project has no Atlas migration history: it was never baselined (docs/engineering/database.md).",
  );
  process.exit(1);
}
const applied = (assumed ? `${assumed}:true:` : history)
  .split(",")
  .filter(Boolean)
  .map((entry) => {
    const [v, complete, error] = entry.split(":");
    return { version: v, complete: complete === "true", error };
  });
const problems = [];
for (const row of applied) {
  if (!fileVersions.has(row.version))
    problems.push(
      `live history has version ${row.version}, which no file in ${MIGRATIONS_REL} has`,
    );
  if (!row.complete)
    problems.push(
      `version ${row.version} is only partly applied${row.error ? `: ${row.error}` : ""}`,
    );
}
const liveVersion = applied
  .map((r) => r.version)
  .sort()
  .at(-1);
const pending = files.filter((f) => version(f) > liveVersion);

// 2. The schema the files produce up to the live version, against the live one.
const db = startDevDb();
let differences = "";
try {
  atlas(
    [
      "migrate",
      "apply",
      "--dir",
      `file://${MIGRATIONS_REL}`,
      "--allow-dirty",
      "--to-version",
      liveVersion,
    ],
    { url: db.url, quiet: true },
  );
  const schemas = [
    ...new Set([...appSchemas(db.url), ...appSchemas(liveUrl)]),
  ].sort();
  const expected = `${schemaFingerprint(db.url, schemas)}\n${seededRows(db.url)}`;
  const actual = `${schemaFingerprint(liveUrl, schemas)}\n${seededRows(liveUrl)}`;
  if (expected !== actual) differences = diff(expected, actual);
} finally {
  db.stop();
}

if (problems.length)
  console.error(`Migration history:\n  - ${problems.join("\n  - ")}`);
if (differences) {
  console.error(
    "The live schema differs from the migration files ('-' files, '+' live):\n",
  );
  console.error(differences);
}
if (problems.length || differences) process.exit(1);
if (pending.length) {
  console.error(
    `In sync at ${liveVersion}. Pending, merged but not applied:\n  ${pending.join("\n  ")}`,
  );
  process.exit(2);
}
console.error(
  `In sync: the live schema is exactly the migration files up to ${liveVersion}.`,
);

/**
 * What migrations create outside pg_dump's reach, in a stable order: the rows
 * they seed (pg_cron jobs, Storage buckets, the Owner registry) and the app's
 * event triggers (the DDL guard), which are global objects pg_dump --schema
 * leaves out. A disabled or dropped guard is drift.
 */
function seededRows(url) {
  return pgClient(
    "psql",
    [
      "-Atc",
      `select 'cron ' || jobname || ' ' || schedule || ' ' || active || ' ' || md5(command) from cron.job
       union all select 'bucket ' || id || ' ' || public || ' ' || coalesce(file_size_limit::text, '-') || ' ' || coalesce(allowed_mime_types::text, '-') from storage.buckets
       union all select 'owned ' || t::text from access.owned_tables t
       union all select 'event trigger ' || evtname || ' ' || evtevent || ' ' || evtfoid::regproc::text || ' ' || evtenabled::text
         from pg_event_trigger where evtname like 'labs\\_%'
       order by 1`,
    ],
    url,
  );
}

function diff(a, b) {
  const dir = mkdtempSync(join(tmpdir(), "labs-drift-"));
  writeFileSync(join(dir, "files.sql"), a);
  writeFileSync(join(dir, "live.sql"), b);
  const res = run(
    "git",
    [
      "diff",
      "--no-index",
      "--no-color",
      "-U2",
      join(dir, "files.sql"),
      join(dir, "live.sql"),
    ],
    {
      allowFail: true,
      quiet: true,
    },
  );
  return res.stdout.split("\n").slice(4).join("\n");
}
