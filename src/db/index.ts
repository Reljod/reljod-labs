import "server-only";
import {
  type Insertable,
  Kysely,
  type RawBuilder,
  type Selectable,
  sql,
  type Transaction,
  type Updateable,
} from "kysely";
import { PostgresJSDialect } from "kysely-postgres-js";
import { db as sharedPool } from "@/server/postgres";
import type { DB } from "./types.generated";

/**
 * The typed database client: Kysely over the shared postgres.js pool
 * (`src/server/postgres.ts`), so it reuses that pool's connections, its
 * Supavisor settings (prepared statements off, one query per connection)
 * and its value shapes (bigint as number, timestamps as ISO strings, dates as
 * `YYYY-MM-DD`). Every table, column and value type comes from `DB`, which
 * `pnpm db:types` generates from the migrations; a query that names a table
 * or column the migrations do not have does not compile.
 *
 * Column names stay snake_case, as in SQL and in the rows the pool returns.
 * Rules and reasons: docs/engineering/database.md.
 */
export function database(): Kysely<DB> {
  instance ??= new Kysely<DB>({
    dialect: new PostgresJSDialect({ postgres: sharedPool() }),
  });
  return instance;
}

let instance: Kysely<DB> | undefined;

/** The client, or a transaction on it: what a function takes when it may run inside either. */
export type Database = Kysely<DB> | Transaction<DB>;

/** A table's name, schema-qualified: `"prism.rate_hits"`. */
export type Table = keyof DB;
/** A row as a select returns it. */
export type Row<T extends Table> = Selectable<DB[T]>;
/** What an insert takes: generated and defaulted columns are optional. */
export type NewRow<T extends Table> = Insertable<DB[T]>;
/** What an update takes: every column optional. */
export type RowUpdate<T extends Table> = Updateable<DB[T]>;

/**
 * A value for a `jsonb` column or argument, cast to jsonb (the pool sends it as JSON).
 * Typed by what it carries, so a column overridden with its own JSON type
 * (scripts/db/types.mjs, JSON_COLUMNS) only takes that shape.
 */
export function jsonb<T>(value: T): RawBuilder<T> {
  // The value itself, not JSON text: postgres.js asks Postgres for each
  // untyped parameter's type and serializes by it, so `$1::jsonb` gets
  // JSON.stringify(value) once. Sending JSON.stringify(value) here would
  // store a jsonb string holding the JSON (`"{\"a\":1}"`), not the object.
  return sql<T>`${value}::jsonb`;
}

export { sql };
export type { DB };
