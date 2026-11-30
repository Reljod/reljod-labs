#!/usr/bin/env node
// Starts a migration: `pnpm db:new <snake_case_name>`.
// Writes supabase/migrations/<UTC timestamp>_<name>.sql with the settings every
// migration opens with, `git add -f`s it (the global gitignore drops *.sql)
// and updates atlas.sum. Then write the SQL and run `pnpm db:hash` again.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  atlasSum,
  MIGRATIONS,
  MIGRATIONS_REL,
  migrationFiles,
  ROOT,
  run,
} from "./lib.mjs";

const name = process.argv[2];
if (!name || !/^[a-z0-9]+(_[a-z0-9]+)*$/.test(name)) {
  console.error(
    "Usage: pnpm db:new <snake_case_name>, e.g. pnpm db:new prism_rate_hits_model",
  );
  process.exit(64);
}
const now = new Date();
let version = now.toISOString().replace(/\D/g, "").slice(0, 14);
// Always after the newest file, even if a clock or a merged branch is ahead.
const newest = migrationFiles()
  .map((f) => f.split("_")[0])
  .sort()
  .at(-1);
if (newest && version <= newest) version = String(BigInt(newest) + 100n);
const file = `${version}_${name}.sql`;
const path = join(MIGRATIONS, file);
if (existsSync(path)) {
  console.error(`${file} already exists.`);
  process.exit(1);
}
writeFileSync(
  path,
  `-- ${name.replaceAll("_", " ")}: what this changes and why.
--
-- Applied to the live project only by the db-apply workflow. Never edit this
-- file once it is merged: change the schema again with a new migration.
set lock_timeout = '5s';
set statement_timeout = '60s';

`,
);
writeFileSync(join(MIGRATIONS, "atlas.sum"), atlasSum());
run(
  "git",
  [
    "-C",
    ROOT,
    "add",
    "-f",
    `${MIGRATIONS_REL}/${file}`,
    `${MIGRATIONS_REL}/atlas.sum`,
  ],
  { quiet: true },
);
console.log(`${MIGRATIONS_REL}/${file}`);
console.error(
  "Write the SQL, then `pnpm db:hash`, `pnpm db:types` and `pnpm db:check`.",
);
