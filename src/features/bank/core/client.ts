import {
  CamelCasePlugin,
  type Insertable,
  Kysely,
  type RawBuilder,
  type Selectable,
  sql,
  type Transaction,
} from "kysely";
import { PostgresJSDialect } from "kysely-postgres-js";
import { postgresPool } from "@/db/connect";
import type { DB } from "@/db/types.generated";
import type { Owner } from "@/features/access/domain/owner";
import type { BankDate } from "../domain/dates";

/*
 * The bank's typed client. Kysely over the bank's own pool, typed
 * by the generated schema (`src/db/types.generated.ts`, from the migrations)
 * restricted to the `bank` schema, with every column name camelCased:
 *
 *   - the domain reads camelCase rows everywhere (`row.glCode`), as it did when
 *     postgres.js camelCased them, and now the compiler checks each one;
 *   - `CamelCasePlugin` writes `glCode` as `gl_code` in the SQL and reads
 *     `gl_code` back as `glCode`, for builder queries and `sql` fragments
 *     alike. It leaves the keys inside jsonb values alone
 *     (`maintainNestedObjectKeys`), as postgres.js did;
 *   - a table outside `bank` does not compile: the bank's code reaches no
 *     other schema.
 *
 * Inside a `sql` fragment names are not translated: write SQL's snake_case
 * there, or reference a column with `eb.ref("a.glCode")`.
 */

type CamelCase<S extends string> = S extends `${infer Head}_${infer Tail}`
  ? `${Head}${Capitalize<CamelCase<Tail>>}`
  : S;

type SnakeCase<S extends string> = S extends `${infer First}${infer Rest}`
  ? `${First extends Lowercase<First> ? First : `_${Lowercase<First>}`}${SnakeCase<Rest>}`
  : S;

type CamelColumns<Row> = {
  [Column in keyof Row & string as CamelCase<Column>]: Row[Column];
};

/** A table of the bank's schema, schema-qualified: `"bank.accounts"`. */
export type BankTable = Extract<keyof DB, `bank.${string}`>;

/** The bank's tables as its client sees them: camelCase columns. */
export type BankDB = { [Table in BankTable]: CamelColumns<DB[Table]> };

/*
 * Every bank column survives the trip: the plugin snake_cases the camelCase
 * name back to exactly the column's name. A column that would not (`line_1`
 * becomes `line1`, then `line1`) fails to compile here.
 */
type LossyColumn = {
  [Table in BankTable]: {
    [Column in keyof DB[Table] & string]: SnakeCase<
      CamelCase<Column>
    > extends Column
      ? never
      : Column;
  }[keyof DB[Table] & string];
}[BankTable];
const everyColumnRoundTrips: [LossyColumn] extends [never]
  ? true
  : LossyColumn = true;
void everyColumnRoundTrips;

/** The bank's client. */
export type BankDatabase = Kysely<BankDB>;
/** A transaction on it: what a command's handlers run in. */
export type Tx = Transaction<BankDB>;
/** The client, or a transaction on it: what a function takes when it may run inside either. */
export type Db = BankDatabase | Tx;

/** A bank row as a select returns it (camelCase). */
export type BankRow<Table extends BankTable> = Selectable<BankDB[Table]>;
/** What an insert into a bank table takes. */
export type NewBankRow<Table extends BankTable> = Insertable<BankDB[Table]>;

/**
 * The bank's typed client on a pool of its own; `destroy()` ends the pool.
 * The pool is the shared one's settings and value shapes (`postgresPool`:
 * Supavisor's prepared statements off and one query per connection, bigint
 * as a number, `date` as `YYYY-MM-DD`), except that `timestamptz` reads as
 * `Date#toISOString()` (`2026-11-27T10:00:00.123Z`), the form the bank's API
 * has always answered with. `debug` is the benchmark's statement counter
 * (`dbStats.count`), passed in so this file stays free of server-only imports
 * for the database tests.
 */
export function openBankDatabase(
  url: string,
  max = 4,
  options: { debug?: () => void } = {},
): BankDatabase {
  return new Kysely<BankDB>({
    dialect: new PostgresJSDialect({
      postgres: postgresPool(url, {
        max,
        debug: options.debug,
        timestamptz: "utc",
      }),
    }),
    plugins: [new CamelCasePlugin({ maintainNestedObjectKeys: true })],
  });
}

/** `bank.now(owner)`: the Owner's bank time (`returns timestamptz`). */
export const bankNow = (owner: Owner): RawBuilder<string> =>
  sql<string>`bank.now(${owner})`;

/** `bank.today(owner)`: the Owner's bank date (`returns date`). */
export const bankToday = (owner: Owner): RawBuilder<BankDate> =>
  sql<BankDate>`bank.today(${owner})`;

/**
 * Runs `work` in a savepoint of `tx`: if it throws, what it wrote is rolled
 * back, the transaction carries on and the error is thrown on. As
 * postgres.js's `tx.savepoint` did, a savepoint that succeeds is not released
 * (it ends with the transaction).
 */
export async function inSavepoint<T>(
  tx: Tx,
  name: string,
  work: () => Promise<T>,
): Promise<T> {
  const savepoint = sql.id(name);
  await sql`savepoint ${savepoint}`.execute(tx);
  try {
    return await work();
  } catch (error) {
    // The work's error is the one to classify. If the rollback fails too (the
    // connection is gone), the transaction fails anyway; keep the first error.
    await sql`rollback to savepoint ${savepoint}`.execute(tx).catch(() => {});
    throw error;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

export type { NotNull } from "kysely";
export { type Json, jsonb } from "@/db/connect";
export { sql };
