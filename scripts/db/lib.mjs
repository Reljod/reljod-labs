// Shared helpers for the database scripts in scripts/db/. Everything runs in
// Docker with pinned images, so a local run and CI give the same answer.
// docs/engineering/database.md explains the workflow these scripts enforce.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const MIGRATIONS = join(ROOT, "supabase", "migrations");
export const MIGRATIONS_REL = "supabase/migrations";

/** The live project's Postgres build. Bump it when Supabase upgrades the project. */
export const POSTGRES_IMAGE = "supabase/postgres:17.11.0.018";
/** Atlas applies, reverts and tracks the migrations. Its advisory lock key is pinned in the DDL guard. */
export const ATLAS_IMAGE = "arigaio/atlas:1.4.1";
/** pg_dump for the drift check: the client must be at least the server's major version. */
export const PG_CLIENT_IMAGE = "postgres:17";

/** Schemas Supabase owns. Everything else in the database is the app's and is checked. */
export const PLATFORM_SCHEMAS = [
  "auth",
  "storage",
  "realtime",
  "_realtime",
  "extensions",
  "graphql",
  "graphql_public",
  "vault",
  "pgbouncer",
  "pgsodium",
  "pgsodium_masks",
  "cron",
  "net",
  "supabase_functions",
  "supabase_migrations",
  "_analytics",
  "_supavisor",
  "information_schema",
  "atlas_schema_revisions",
  "public",
];

/** Run a command, throwing with its output on failure. Never echoes the environment. */
export function run(
  cmd,
  args,
  { env, input, quiet = false, allowFail = false } = {},
) {
  const res = spawnSync(cmd, args, {
    env: { ...process.env, ...env },
    input,
    maxBuffer: 1 << 30,
    encoding: "utf8",
  });
  if (res.error) throw res.error;
  if (res.status !== 0 && !allowFail) {
    const err = new Error(
      `${cmd} ${args[0] ?? ""} failed (exit ${res.status})\n${scrub(res.stderr || res.stdout)}`,
    );
    err.status = res.status;
    throw err;
  }
  if (!quiet && res.stderr) process.stderr.write(scrub(res.stderr));
  return res;
}

/** Remove anything that looks like a connection string's password before it reaches a log. */
export function scrub(text) {
  return String(text ?? "").replace(
    /(postgres(?:ql)?:\/\/[^:/\s]+:)[^@\s]+@/g,
    "$1***@",
  );
}

export function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * A throwaway Supabase Postgres in Docker with what Supabase's own services
 * would have created (supabase/dev/platform.sql). Returns its URL and a stop().
 */
export function startDevDb({ name = `labs-db-${process.pid}`, port } = {}) {
  const hostPort = port ?? 20000 + Math.floor(Math.random() * 20000);
  run("docker", ["rm", "-f", name], { quiet: true, allowFail: true });
  run(
    "docker",
    [
      "run",
      "-d",
      "--rm",
      "--name",
      name,
      "-p",
      `127.0.0.1:${hostPort}:5432`,
      "-e",
      "POSTGRES_PASSWORD=postgres",
      POSTGRES_IMAGE,
    ],
    { quiet: true },
  );
  const stop = () =>
    run("docker", ["stop", name], { quiet: true, allowFail: true });
  try {
    // The image restarts Postgres once after its init scripts; wait for a query, twice.
    let ready = 0;
    for (let i = 0; i < 120 && ready < 2; i += 1) {
      const ok = run(
        "docker",
        [
          "exec",
          name,
          "psql",
          "-U",
          "postgres",
          "-h",
          "127.0.0.1",
          "-Atc",
          "select 1",
        ],
        {
          quiet: true,
          allowFail: true,
        },
      );
      ready = ok.status === 0 ? ready + 1 : 0;
      sleep(1000);
    }
    if (ready < 2) throw new Error("the dev database did not start");
    psqlIn(
      name,
      readFileSync(join(ROOT, "supabase", "dev", "platform.sql"), "utf8"),
      { user: "supabase_admin" },
    );
  } catch (error) {
    stop();
    throw error;
  }
  return {
    name,
    url: `postgres://postgres:postgres@127.0.0.1:${hostPort}/postgres?sslmode=disable`,
    stop,
  };
}

/** Run SQL inside the dev container, in one transaction, stopping on the first error. */
export function psqlIn(
  container,
  sql,
  { user = "postgres", db = "postgres" } = {},
) {
  return run(
    "docker",
    [
      "exec",
      "-i",
      "-e",
      "PGPASSWORD=postgres",
      container,
      "psql",
      "-U",
      user,
      "-h",
      "127.0.0.1",
      "-d",
      db,
      "-q",
      "-1",
      "-v",
      "ON_ERROR_STOP=1",
      "-At",
    ],
    { input: sql, quiet: true },
  ).stdout;
}

/** Atlas in Docker, with the repo mounted at /w. `url` and `devUrl` go in through the environment. */
export function atlas(
  args,
  { url, devUrl, allowFail = false, quiet = false } = {},
) {
  const env = {};
  // As the calling user, so files Atlas writes (atlas.sum) stay theirs.
  const user =
    typeof process.getuid === "function"
      ? ["--user", `${process.getuid()}:${process.getgid()}`]
      : [];
  const dockerArgs = [
    "run",
    "--rm",
    "--network",
    "host",
    ...user,
    "-e",
    "HOME=/tmp",
    "-v",
    `${ROOT}:/w`,
    "-w",
    "/w",
  ];
  const atlasArgs = [...args];
  if (url) {
    env.ATLAS_URL = url;
    dockerArgs.push("-e", "ATLAS_URL");
  }
  if (devUrl) {
    env.ATLAS_DEV_URL = devUrl;
    dockerArgs.push("-e", "ATLAS_DEV_URL");
  }
  // Atlas has no flag that reads a URL from the environment, so a tiny shell
  // inside the container expands it; the URL never appears in `ps` on the host.
  const script = `exec /atlas "$@"${url ? ' --url "$ATLAS_URL"' : ""}${devUrl ? ' --dev-url "$ATLAS_DEV_URL"' : ""}`;
  const res = run(
    "docker",
    [
      ...dockerArgs,
      "--entrypoint",
      "/bin/sh",
      ATLAS_IMAGE.replace(/:([\d.]+)$/, ":$1-alpine"),
      "-c",
      script,
      "atlas",
      ...atlasArgs,
    ],
    { env, allowFail },
  );
  if (!quiet) process.stdout.write(scrub(res.stdout));
  return res;
}

/** Apply every pending migration to `url` with Atlas (advisory lock, one transaction per file). */
export function applyMigrations(url, extra = [], { quiet = true } = {}) {
  return atlas(
    [
      "migrate",
      "apply",
      "--dir",
      `file://${MIGRATIONS_REL}`,
      "--lock-timeout",
      "60s",
      ...extra,
    ],
    { url, quiet },
  );
}

/** Names of the app's schemas in the database at `url`. */
export function appSchemas(url) {
  const list = PLATFORM_SCHEMAS.map((s) => `'${s}'`).join(",");
  const out = pgClient(
    "psql",
    [
      "-Atc",
      `select nspname from pg_namespace where nspname !~ '^pg_' and nspname not in (${list}) order by 1`,
    ],
    url,
  );
  return out.split("\n").filter(Boolean);
}

/** psql / pg_dump from the pinned client image; the URL goes in through the environment. */
export function pgClient(tool, args, url) {
  return run(
    "docker",
    [
      "run",
      "--rm",
      "-i",
      "--network",
      "host",
      "-e",
      "PGURL",
      PG_CLIENT_IMAGE,
      "sh",
      "-c",
      `${tool} "$PGURL" "$@"`,
      "sh",
      ...args,
    ],
    { env: { PGURL: url }, quiet: true },
  ).stdout;
}

/**
 * The comparable text of a schema: pg_dump --schema-only of the given
 * schemas, without the lines that change between two dumps of the same
 * schema (comments, session settings, pg_dump's \restrict key).
 */
export function schemaFingerprint(url, schemas) {
  const dump = pgClient(
    "pg_dump",
    ["--schema-only", "--no-owner", ...schemas.map((s) => `--schema=${s}`)],
    url,
  );
  return dump
    .split("\n")
    .filter(
      (l) =>
        l.trim() !== "" &&
        !/^--|^SET |^SELECT pg_catalog\.set_config|^\\(un)?restrict /.test(l),
    )
    .join("\n");
}

/** Migration files in apply order. */
export function migrationFiles() {
  return readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith(".sql"))
    .sort();
}

/**
 * atlas.sum as Atlas writes it: a running SHA-256 over every file's name and
 * contents in order, one line per file, and a sum of those lines on top. Kept
 * here so the pre-push check needs no Docker; scripts/db/lib.test.mjs pins it
 * to Atlas's own output.
 */
export function atlasSum(
  files = migrationFiles(),
  readFile = (f) => readFileSync(join(MIGRATIONS, f)),
) {
  const running = createHash("sha256");
  const lines = [];
  for (const file of files) {
    running.update(file);
    running.update(readFile(file));
    lines.push([file, running.copy().digest("base64")]);
  }
  const total = createHash("sha256");
  for (const [file, hash] of lines) {
    total.update(file);
    total.update(hash);
  }
  return `h1:${total.digest("base64")}\n${lines.map(([f, h]) => `${f} h1:${h}`).join("\n")}\n`;
}
