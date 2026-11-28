import { Kysely, type RawBuilder, sql } from "kysely";
import { PostgresJSDialect } from "kysely-postgres-js";
import postgres from "postgres";
import type { DB } from "./types.generated";

export type { Json } from "./types.generated";

/*
 * The pool settings and the typed client, without `server-only`, so code that
 * runs outside Next (the e2e suite, `scripts/*.mts` under plain Node) builds
 * exactly the pool the app does. The app reaches it through `database()`
 * (`./index.ts`) and `createPool()` (`src/server/postgres.ts`); nothing here
 * reads the environment. Relative imports only, so Node can load it as is.
 */

/**
 * A postgres.js pool set up for Supabase's transaction pooler (Supavisor):
 * prepared statements off, and one query per connection at a time
 * (postgres.js pipelines by default and Supavisor stalls on that).
 *
 * Values come back in the shape the Data API (PostgREST) gave, so code moved
 * off supabase-js reads the same rows: bigint (identity) columns as numbers,
 * `timestamptz` as an ISO 8601 string with its microseconds and offset
 * (`2026-11-27T10:00:00.123456+00:00`), `timestamp` the same without the
 * offset, and `date` as `YYYY-MM-DD`. `undefined` is sent as null.
 *
 * `debug` is called once per statement (the benchmark's counter).
 *
 * `timestamptz: "utc"` reads `timestamptz` as `Date#toISOString()` instead
 * (`2026-11-27T10:00:00.123Z`): the form the bank's API has always answered
 * with (`src/features/bank/core/client.ts`).
 */
export function postgresPool(
  url: string,
  {
    max = 4,
    debug,
    timestamptz = "offset",
  }: { max?: number; debug?: () => void; timestamptz?: "offset" | "utc" } = {},
) {
  return postgres(url, {
    prepare: false,
    max_pipeline: 1,
    max,
    idle_timeout: 20,
    connect_timeout: 15,
    onnotice: () => {},
    debug,
    types: {
      bigint: {
        to: 20,
        from: [20],
        serialize: (value: number) => String(value),
        parse: (value: string) => Number(value),
      },
      timestamptz: {
        to: 1184,
        from: [1184],
        serialize: (value: string | Date) =>
          value instanceof Date ? value.toISOString() : value,
        parse:
          timestamptz === "utc"
            ? (value: string) => new Date(value).toISOString()
            : isoTimestamp,
      },
      timestamp: {
        to: 1114,
        from: [1114],
        serialize: (value: string | Date) =>
          value instanceof Date ? value.toISOString() : value,
        parse: isoTimestamp,
      },
      date: {
        to: 1082,
        from: [1082],
        serialize: (value: string) => value,
        parse: (value: string) => value,
      },
    },
    transform: { undefined: null },
  });
}

export type PostgresPool = ReturnType<typeof postgresPool>;

/**
 * Postgres prints `2026-11-27 10:00:00.123456+00`; the Data API printed
 * `2026-11-27T10:00:00.123456+00:00`. Exported for its test.
 */
export function isoTimestamp(value: string): string {
  return value
    .replace(" ", "T")
    .replace(/([+-]\d\d)$/, "$1:00")
    .replace(/([+-]\d\d)(\d\d)$/, "$1:$2");
}

/**
 * A value for a `jsonb` column or argument.
 * Typed by what it carries, so a column overridden with its own JSON type
 * (scripts/db/types.mjs, JSON_COLUMNS) only takes that shape.
 */
export function jsonb<T>(value: T): RawBuilder<T> {
  // JSON text cast through `text`, so the parameter's type is fixed whatever
  // the value: postgres.js serializes by the type Postgres reports, sends a
  // string to a `text` parameter as it is, and never encodes it a second
  // time. (`${value}::jsonb` encodes objects once but sends a boolean, a Date
  // or an array of either as its own type, which then fails or stores the
  // wrong value.)
  return sql<T>`${JSON.stringify(value) ?? null}::text::jsonb`;
}

/** The typed client over a pool someone else owns (and ends). */
export function kysely(pool: PostgresPool): Kysely<DB> {
  return new Kysely<DB>({ dialect: new PostgresJSDialect({ postgres: pool }) });
}

/**
 * The typed client on a pool of its own, for code outside Next (the e2e
 * suite, seed scripts). One connection unless said; `destroy()` ends it.
 */
export function connect(url: string, max = 1): Kysely<DB> {
  return kysely(postgresPool(url, { max }));
}
