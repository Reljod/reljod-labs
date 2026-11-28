#!/usr/bin/env node
// The migration rules, checked from git alone (no Docker, a second or two).
// Run by the pre-push hook (.githooks/pre-push) and by the db workflow; the
// rules and their reasons are in docs/engineering/database.md.
//
//   node scripts/db/check.mjs [--base <git ref>]
//
// --base defaults to where this branch left origin/main. Checked:
//   1. every file in supabase/migrations is committed (a global gitignore
//      drops *.sql, so a migration can silently stay behind);
//   2. names are <14-digit version>_<snake_case>.sql;
//   3. atlas.sum matches the files (Atlas refuses to apply otherwise);
//   2b. there is at most one *_baseline.sql;
//   4. a migration already on the base is never edited or deleted, except
//      by the one-time reset (a base with no baseline yet) that moves it to
//      supabase/archive/ and adds the baseline;
//   5. a new migration's version is above every version on the base, so
//      files apply in the order they merge;
//   6. a new migration enables row level security on every table it creates;
//   7. Squawk finds nothing in a new migration (.squawk.toml);
//   8. no file outside scripts/db/raw-sql-allowlist.txt reaches Postgres
//      through raw postgres.js (new code uses the typed client, src/db), and
//      the allowlist names no file that no longer needs it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  atlasSum,
  MIGRATIONS,
  MIGRATIONS_REL,
  migrationFiles,
  ROOT,
  run,
} from "./lib.mjs";

const args = process.argv.slice(2);
const base = args.includes("--base")
  ? args[args.indexOf("--base") + 1]
  : mergeBase();
const errors = [];
const fail = (message) => errors.push(message);
const git = (...a) => run("git", ["-C", ROOT, ...a], { quiet: true }).stdout;

const files = migrationFiles();
const version = (file) => file.split("_")[0];

// 1. Committed.
const tracked = new Set(
  git("ls-files", "--", MIGRATIONS_REL).split("\n").filter(Boolean),
);
for (const file of [...files, "atlas.sum"]) {
  if (!tracked.has(`${MIGRATIONS_REL}/${file}`))
    fail(
      `${MIGRATIONS_REL}/${file} is not committed. The global gitignore drops *.sql: \`git add -f ${MIGRATIONS_REL}/${file}\`.`,
    );
}

// 2. Names.
for (const file of files) {
  if (!/^\d{14}_[a-z0-9]+(_[a-z0-9]+)*\.sql$/.test(file))
    fail(
      `${file}: name it <YYYYMMDDHHMMSS>_<snake_case>.sql (\`pnpm db:new <name>\` does).`,
    );
}
const seen = new Map();
for (const file of files) {
  if (seen.has(version(file)))
    fail(
      `${file} and ${seen.get(version(file))} share version ${version(file)}.`,
    );
  seen.set(version(file), file);
}
// One baseline, ever: live.mjs records it as applied, and a second one would
// be a way around checks 4 to 7.
const baselines = files.filter((f) => /_baseline\.sql$/.test(f));
if (baselines.length > 1)
  fail(
    `${baselines.join(", ")}: there is one baseline, ${baselines[0]}. Name the others for what they change.`,
  );

// 3. atlas.sum.
let sum = "";
try {
  sum = readFileSync(join(MIGRATIONS, "atlas.sum"), "utf8");
} catch {}
if (sum !== atlasSum(files))
  fail(
    `${MIGRATIONS_REL}/atlas.sum is out of date: run \`pnpm db:hash\` and commit it.`,
  );

// 4 and 5. Against the base.
if (base) {
  const changes = git(
    "diff",
    "--name-status",
    "--no-renames",
    `${base}...HEAD`,
    "--",
    MIGRATIONS_REL,
    "supabase/archive",
  )
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [status, path] = line.split("\t");
      return { status, path };
    });
  const archived = new Set(
    changes
      .filter((c) => c.status === "A" && c.path.startsWith("supabase/archive/"))
      .map((c) => c.path.split("/").at(-1)),
  );
  const baseFiles = git("ls-tree", "--name-only", base, `${MIGRATIONS_REL}/`)
    .split("\n")
    .map((p) => p.split("/").at(-1))
    .filter((f) => f?.endsWith(".sql"));
  // The reset is a one-time exception: it holds only while the base has no
  // baseline yet. Once one is merged, every later PR sees it on the base, so
  // a new file named `*_baseline.sql` gets every check like any other.
  const BASELINE_FILE = /^\d{14}_baseline\.sql$/;
  const baseHasBaseline = baseFiles.some((f) => BASELINE_FILE.test(f));
  const addsBaseline =
    !baseHasBaseline &&
    changes.some(
      (c) =>
        c.status === "A" &&
        c.path.startsWith(`${MIGRATIONS_REL}/`) &&
        BASELINE_FILE.test(c.path.split("/").at(-1)),
    );
  const baseMax = baseFiles.map(version).sort().at(-1) ?? "";

  for (const { status, path } of changes) {
    if (!path.startsWith(`${MIGRATIONS_REL}/`) || !path.endsWith(".sql"))
      continue;
    const file = path.split("/").at(-1);
    if (status === "M")
      fail(
        `${path} is already on ${base} and was edited. Never edit a migration: add a new one.`,
      );
    if (status === "D" && !(addsBaseline && archived.has(file)))
      fail(
        `${path} is already on ${base} and was deleted. Never delete a migration: add one that undoes it.`,
      );
  }
  const added = changes.filter(
    (c) =>
      c.status === "A" &&
      c.path.startsWith(`${MIGRATIONS_REL}/`) &&
      c.path.endsWith(".sql"),
  );
  for (const { path } of added) {
    const file = path.split("/").at(-1);
    if (!addsBaseline && version(file) <= baseMax)
      fail(
        `${file}: version ${version(file)} is not after ${baseMax}, the newest migration on ${base}. Rename it to a new version (\`pnpm db:new\`) so it applies after what is merged.`,
      );
  }

  // 6 and 7. New migrations only; the baseline is a dump of what was already live.
  const fresh = added
    .map((c) => c.path)
    .filter((p) => !(addsBaseline && BASELINE_FILE.test(p.split("/").at(-1))));
  for (const path of fresh) {
    const text = stripComments(readFileSync(join(ROOT, path), "utf8"));
    for (const [, table] of text.matchAll(
      /create\s+table\s+(?:if\s+not\s+exists\s+)?([a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*)/gi,
    )) {
      const rls = new RegExp(
        `alter\\s+table\\s+(?:if\\s+exists\\s+)?(?:only\\s+)?${table.replace(".", "\\.")}\\s+enable\\s+row\\s+level\\s+security`,
        "i",
      );
      if (!rls.test(text))
        fail(
          `${path}: creates ${table} without \`alter table ${table} enable row level security;\`.`,
        );
    }
  }
  if (fresh.length) {
    const squawk = run(
      join(ROOT, "node_modules", ".bin", "squawk"),
      [
        "--config",
        join(ROOT, ".squawk.toml"),
        ...fresh.map((p) => join(ROOT, p)),
      ],
      { allowFail: true, quiet: true, env: { NO_COLOR: "1" } },
    );
    if (squawk.status !== 0)
      fail(
        `Squawk found problems in the new migrations:\n${squawk.stdout}${squawk.stderr}`,
      );
  }
}

// 8. Raw postgres.js, ratcheted.
const allowlistPath = join(ROOT, "scripts", "db", "raw-sql-allowlist.txt");
const allowlist = new Set(
  readFileSync(allowlistPath, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#")),
);
const sources = git(
  "ls-files",
  "--cached",
  "--others",
  "--exclude-standard",
  "--",
  "src",
  "scripts",
  "e2e",
)
  .split("\n")
  // src/db is the typed client itself; it is built on the shared pool.
  // src/server/postgres.ts is that pool (postgres.js by definition).
  .filter(
    (p) =>
      /\.(ts|tsx|mts|mjs)$/.test(p) &&
      !p.startsWith("scripts/db/") &&
      !p.startsWith("src/db/") &&
      p !== "src/server/postgres.ts",
  );
const RAW =
  /from\s+["'](postgres|@\/server\/postgres|(?:\.{1,2}\/)+(?:[\w-]+\/)*db)["']/;
const raw = new Set();
for (const path of sources) {
  let text = "";
  try {
    text = readFileSync(join(ROOT, path), "utf8");
  } catch {
    continue;
  }
  if (RAW.test(text)) raw.add(path);
}
for (const path of raw) {
  if (!allowlist.has(path))
    fail(
      `${path} uses raw postgres.js. Query through the typed client instead (\`database()\` from "@/db", docs/engineering/database.md).`,
    );
}
for (const path of allowlist) {
  if (!raw.has(path))
    fail(
      `${path} no longer uses raw postgres.js: remove it from scripts/db/raw-sql-allowlist.txt.`,
    );
}

if (errors.length) {
  console.error(`Migration check failed:\n\n- ${errors.join("\n- ")}\n`);
  process.exit(1);
}
console.error(
  `Migration check passed (${files.length} migrations${base ? `, against ${base}` : ""}).`,
);

function mergeBase() {
  for (const ref of ["origin/main", "main"]) {
    const res = run("git", ["-C", ROOT, "merge-base", "HEAD", ref], {
      allowFail: true,
      quiet: true,
    });
    if (res.status === 0) return res.stdout.trim();
  }
  return "";
}

function stripComments(sql) {
  return sql.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
}
