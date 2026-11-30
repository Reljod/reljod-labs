#!/usr/bin/env node
// Runs database tests against a fresh database built from every migration
// (the same build as CI and `pnpm db:dev`), then stops it.
//
//   node scripts/db/test-db.mjs <vitest paths...>     *.db.test.ts files
//   node scripts/db/test-db.mjs --sql <file.sql>      a plain SQL test
//
// The vitest run sees the database as DEMO_TEST_DATABASE_URL and
// BANK_TEST_DATABASE_URL (each *.db.test.ts skips itself without one).
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { applyMigrations, psqlIn, ROOT, startDevDb } from "./lib.mjs";

const args = process.argv.slice(2);
const sqlIndex = args.indexOf("--sql");
const sqlFile = sqlIndex >= 0 ? args[sqlIndex + 1] : undefined;
const paths = args.filter(
  (a, i) => a !== "--sql" && (sqlIndex < 0 || i !== sqlIndex + 1),
);

const db = startDevDb();
let status = 0;
try {
  applyMigrations(db.url, ["--allow-dirty"]);
  if (sqlFile) {
    const out = psqlIn(db.name, readFileSync(join(ROOT, sqlFile), "utf8"));
    if (out.trim()) console.log(out.trim());
  }
  if (paths.length) {
    const res = spawnSync(
      join(ROOT, "node_modules", ".bin", "vitest"),
      ["run", ...paths],
      {
        stdio: "inherit",
        env: {
          ...process.env,
          DEMO_TEST_DATABASE_URL: db.url,
          BANK_TEST_DATABASE_URL: db.url,
        },
      },
    );
    status = res.status ?? 1;
  }
} catch (error) {
  console.error(error.message);
  status = 1;
} finally {
  db.stop();
}
process.exit(status);
