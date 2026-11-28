import "server-only";
import type postgres from "postgres";
import { postgresPool } from "@/db/connect";
import { dbStats } from "./db-stats";

/*
 * The shared postgres.js pool. New code queries through the typed client
 * (`database()` from `@/db`), which runs on this same pool; `db()`, `Db` and
 * `jsonb` stay only for the features still on raw postgres.js
 * (`scripts/db/raw-sql-allowlist.txt`).
 */

export { isoTimestamp } from "@/db/connect";
export { dbStats } from "./db-stats";

/**
 * The one Supabase Postgres database every demo reaches directly
 * (`DATABASE_URL`, the transaction pooler on port 6543). Read lazily so
 * `next build` works without secrets; the value is never logged.
 */
export function databaseUrl(): string {
  const value = process.env.DATABASE_URL;
  if (!value) throw new Error("Missing environment variable DATABASE_URL");
  return value;
}

/**
 * A small pool for one function instance on `DATABASE_URL`, with the
 * Supavisor settings and value shapes of `postgresPool` (`src/db/connect.ts`).
 */
export function createPool(max = 4) {
  return postgresPool(databaseUrl(), {
    max,
    debug: dbStats.enabled ? dbStats.count : undefined,
  });
}

export type Pool = ReturnType<typeof createPool>;

let shared: Pool | undefined;

/**
 * The one pool of this function instance, shared by every feature whose rows
 * come back in the default shape. A pool per feature held up to 4
 * connections each, so one warm instance serving several demos kept a dozen
 * pooler connections open; one pool of 6 serves them all.
 */
export function db(): Pool {
  shared ??= createPool(6);
  return shared;
}

/** The pool, or a transaction on it: what a function takes when it may run inside either. */
export type Db =
  | Pool
  | postgres.TransactionSql<Pool extends postgres.Sql<infer T> ? T : never>;

/** A value for a `jsonb` column or argument. */
export function jsonb(db: Db, value: unknown) {
  return db.json(value as never);
}
