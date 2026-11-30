#!/usr/bin/env node
// The only way the live schema changes. Run by the db-apply workflow
// (.github/workflows/db-apply.yml), which holds LIVE_DATABASE_URL behind the
// `supabase-live` environment's required reviewer; not meant to be run by
// hand or by an agent (docs/engineering/database.md).
//
//   node scripts/db/live.mjs status
//   node scripts/db/live.mjs apply [--dry-run]
//   node scripts/db/live.mjs baseline          once, right after the reset
//
// Every action that writes first proves the live schema matches the files
// (scripts/db/drift.mjs) and refuses on drift, then proves it again after.
//
// There is no `down`: Atlas plans a revert by replaying the files into an
// empty scratch database, and the baseline needs Supabase's roles and
// schemas, which no empty database has. A revert is a new migration that
// undoes the change, reviewed and applied like any other.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  atlas,
  MIGRATIONS_REL,
  migrationFiles,
  pgClient,
  ROOT,
} from "./lib.mjs";

const [action, ...rest] = process.argv.slice(2);
const dryRun = rest.includes("--dry-run");
const raw = process.env.LIVE_DATABASE_URL;
if (!raw) {
  console.error("LIVE_DATABASE_URL is not set.");
  process.exit(64);
}
const live = new URL(raw);
// Atlas's advisory lock (and the DDL guard that looks for it) needs a session:
// never the transaction pooler.
if (live.port === "6543") live.port = "5432";
if (!live.searchParams.has("sslmode"))
  live.searchParams.set("sslmode", "require");
const url = live.toString();
const dir = ["--dir", `file://${MIGRATIONS_REL}`];
const BASELINE = migrationFiles()
  .find((f) => f.endsWith("_baseline.sql"))
  ?.split("_")[0];

const drift = (extra = []) =>
  spawnSync(
    process.execPath,
    [join(ROOT, "scripts", "db", "drift.mjs"), ...extra],
    {
      stdio: "inherit",
      env: { ...process.env, LIVE_DATABASE_URL: url },
    },
  ).status;

const hasHistory = () =>
  pgClient(
    "psql",
    [
      "-Atc",
      "select to_regclass('atlas_schema_revisions.atlas_schema_revisions') is not null",
    ],
    url,
  ).trim() === "t";

// drift.mjs: 0 in sync, 2 in sync with merged files pending, anything else
// (1 drift, a crash) refuses.
const consistent = (status) => status === 0 || status === 2;

const actions = {
  status() {
    if (!hasHistory()) {
      console.error(
        `No migration history yet: run the baseline action (marks ${BASELINE} as applied).`,
      );
      return 1;
    }
    atlas(["migrate", "status", ...dir], { url });
    return consistent(drift()) ? 0 : 1;
  },
  baseline() {
    if (hasHistory()) {
      console.error(
        "The live project already has a migration history; the baseline is set once.",
      );
      return 1;
    }
    // The live schema must be exactly the baseline before it is recorded as applied.
    if (!consistent(drift(["--assume-version", BASELINE]))) {
      console.error(
        "Refusing: the live schema does not match the baseline file.",
      );
      return 1;
    }
    if (dryRun) {
      console.error(`Dry run: would record ${BASELINE} as applied.`);
      return 0;
    }
    atlas(["migrate", "set", BASELINE, ...dir], { url });
    atlas(["migrate", "status", ...dir], { url });
    return 0;
  },
  apply() {
    if (!hasHistory()) {
      console.error("No migration history yet: run the baseline action first.");
      return 1;
    }
    if (!consistent(drift())) {
      console.error(
        "Refusing to apply: the live schema has drifted from the files. Fix the drift first.",
      );
      return 1;
    }
    atlas(
      [
        "migrate",
        "apply",
        ...dir,
        "--lock-timeout",
        "60s",
        ...(dryRun ? ["--dry-run"] : []),
      ],
      { url },
    );
    if (dryRun) return 0;
    // After an apply, nothing may be pending and nothing may differ.
    return drift() === 0 ? 0 : 1;
  },
};

if (!Object.hasOwn(actions, action)) {
  console.error("Usage: live.mjs <status|baseline|apply> [--dry-run]");
  process.exit(64);
}
process.exit(actions[action]());
