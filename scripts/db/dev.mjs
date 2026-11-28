#!/usr/bin/env node
// A throwaway local database built from the migrations, the same way CI
// builds it: the pinned Supabase Postgres image, the Storage stand-in
// (supabase/dev/platform.sql), then `atlas migrate apply` of every file.
//
//   pnpm db:dev            start it, print DATABASE_URL, stop on Ctrl-C
//   pnpm db:dev --check    build it, report, stop (proves the files replay)
//
// It never touches the live project.
import { applyMigrations, startDevDb } from "./lib.mjs";

const check = process.argv.includes("--check");
const db = startDevDb({
  name: check ? undefined : "labs-db-dev",
  port: check ? undefined : 54322,
});
try {
  // A fresh Supabase database already holds Supabase's schemas (auth,
  // storage, ...), which Atlas calls dirty; the app's are not there yet.
  applyMigrations(db.url, ["--allow-dirty"]);
} catch (error) {
  db.stop();
  console.error(error.message);
  process.exit(1);
}
if (check) {
  db.stop();
  console.error("All migrations apply to a fresh database.");
  process.exit(0);
}
console.log(`DATABASE_URL=${db.url}`);
console.error(`Container ${db.name} is running. Ctrl-C stops it.`);
process.on("SIGINT", () => {
  db.stop();
  process.exit(0);
});
setInterval(() => {}, 1 << 30);
