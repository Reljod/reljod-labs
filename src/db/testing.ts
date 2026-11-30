import {
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from "kysely";
import type { DB } from "./types.generated";

/*
 * A typed client for unit tests that never reaches a database: every
 * statement is compiled exactly as the real client compiles it (Postgres
 * dialect), recorded, and answered by the test. Tests mock `@/db` with it:
 *
 *   const fake = await vi.hoisted(async () =>
 *     (await import("@/db/testing")).recordingDatabase());
 *   vi.mock("@/db", async (importOriginal) => ({
 *     ...(await importOriginal<typeof import("@/db")>()),
 *     database: () => fake.db,
 *   }));
 */

/** One statement as the database would get it: `$1` placeholders, quoted names. */
export type RecordedQuery = { sql: string; parameters: readonly unknown[] };

/** Rows to return, or an error to throw. */
export type Reply = readonly unknown[] | Error;

export type RecordingDatabase = {
  db: Kysely<DB>;
  /** Every statement in order; a transaction adds `begin` and `commit` (or `rollback`). */
  queries: RecordedQuery[];
  /** Answers taken in turn by the statements (not the transaction markers); none left answers `[]`. */
  replies: Reply[];
};

/**
 * `respond` answers each statement instead of `replies` when given (a fake
 * over a table, say); throwing from it fails the statement.
 */
export function recordingDatabase(
  respond?: (query: RecordedQuery) => Reply | Promise<Reply>,
): RecordingDatabase {
  const queries: RecordedQuery[] = [];
  const replies: Reply[] = [];
  const marker = (sql: string) => {
    queries.push({ sql, parameters: [] });
  };
  const connection: DatabaseConnection = {
    async executeQuery<R>(compiled: CompiledQuery) {
      const query = { sql: compiled.sql, parameters: compiled.parameters };
      queries.push(query);
      const reply = respond ? await respond(query) : (replies.shift() ?? []);
      if (reply instanceof Error) throw reply;
      return { rows: reply as R[] };
    },
    // biome-ignore lint/correctness/useYield: nothing streams in a unit test
    async *streamQuery() {
      throw new Error("recordingDatabase does not stream");
    },
  };
  const driver: Driver = {
    init: async () => {},
    acquireConnection: async () => connection,
    beginTransaction: async () => marker("begin"),
    commitTransaction: async () => marker("commit"),
    rollbackTransaction: async () => marker("rollback"),
    releaseConnection: async () => {},
    destroy: async () => {},
  };
  const db = new Kysely<DB>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (kysely) => new PostgresIntrospector(kysely),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  return { db, queries, replies };
}

/** A statement's text with its whitespace collapsed, for comparing. */
export const flat = (sql: string) => sql.replace(/\s+/g, " ").trim();
