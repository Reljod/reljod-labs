import "server-only";
import type { ExpressionBuilder, Kysely } from "kysely";
import { type DB, database, type NewRow, sql } from "@/db";
import type { Owner } from "@/features/access/domain/owner";
import { LimitError } from "../errors";
import type { Visitor } from "../request/visitor";

/**
 * A ceiling on paid work. `visitor` counts one visitor's hits, `everyone`
 * the whole demo's; the window is the last hour or day. `message` is what
 * the visitor is told when it refuses.
 */
export type Cap<K extends string = never> = {
  scope: "visitor" | "everyone";
  window: "hour" | "day";
  max: number;
  message: string;
  /**
   * Kinds counted together against this cap (Prism's one daily ceiling for
   * all its kinds); just the kind being taken when left out.
   */
  across?: readonly K[];
};

/** The contract every feature's rate limits are reached through, so services can be tested without a database. */
export interface RateLimiter<K extends string> {
  /**
   * Counts `units` (1 unless said) against every cap of `kind`, or throws a
   * LimitError naming the first cap it would pass. All caps are checked
   * before anything is recorded, so a refusal spends nothing. The e2e suite
   * (a trusted visitor) is never limited.
   */
  take(
    kind: K,
    who: Visitor,
    options?: { units?: number; owner?: Owner },
  ): Promise<void>;
  /** Units the visitor has used of each kind in the last hour. */
  used(who: Visitor, kinds: readonly K[]): Promise<Record<K, number>>;
}

/** Every `<schema>.rate_hits` table the migrations have. */
export type RateHitsTable = Extract<keyof DB, `${string}.rate_hits`>;

type Config<K extends string> = {
  /** `<schema>.rate_hits`: `visitor_hash`, the kind column, `created_at`. */
  table: RateHitsTable;
  /** The column naming what was spent (`kind`, or Helio's `bucket`). */
  kindColumn?: "kind" | "bucket";
  /** The table has a `units` column (Prism, Helio); otherwise one row is one unit. */
  units?: boolean;
  /** The table has an `owner` column (a workspace foreign key) that must be filled. */
  owner?: boolean;
  caps: Record<K, readonly Cap<K>[]>;
  /** The typed client; the shared one unless a test gives its own. */
  db?: () => Kysely<DB>;
};

/**
 * The advisory lock a take of `kind` queues on. Requests that could take the
 * same last place must share it: every kind that shares a cap queues on one
 * lock for the schema, a kind with an everyone-cap on one for the kind, and
 * otherwise only one visitor's takes of that kind queue together. Exported
 * so a feature's own multi-cap take (Switchboard's voice Call) locks the
 * same key as the shared limiter for the cap they share.
 */
export function capLock<K extends string>(
  schema: string,
  kind: K,
  who: Visitor,
  caps: readonly Cap<K>[],
): string {
  if (caps.some((cap) => cap.across)) return `${schema}:*`;
  if (caps.some((cap) => cap.scope === "everyone")) return `${schema}:${kind}`;
  return `${schema}:${kind}:${who.hash}`;
}

/**
 * Old hits are deleted on about one take in `SWEEP_EVERY`, not on every one:
 * the sweep is a write and a scan, and the windows only ever look back a day.
 */
const SWEEP_EVERY = 25;

/**
 * Rate limits in Postgres (never process memory: Vercel runs many instances).
 * The count and the insert run in one transaction under an advisory lock per
 * kind, so two requests at once can never both take the last place
 * (`docs/engineering/conventions.md`, "A rate limit lives in the database").
 * One query counts every window and scope together.
 */
export function pgRateLimiter<K extends string>(
  config: Config<K>,
): RateLimiter<K> {
  const client = config.db ?? database;
  const { table } = config;
  const kindColumn = config.kindColumn ?? "kind";
  const schema = table.split(".")[0];
  const dayAgo = sql<string>`now() - interval '1 day'`;
  const hourAgo = sql<string>`now() - interval '1 hour'`;
  return {
    async take(kind, who, options = {}) {
      if (who.trusted) return;
      const caps = config.caps[kind];
      const units = Math.max(1, Math.floor(options.units ?? 1));
      const lock = capLock(schema, kind, who, caps);
      const kindsOf = (cap: Cap<K>): string[] => [...(cap.across ?? [kind])];
      const counted = [...new Set(caps.flatMap(kindsOf))];
      const refusal = await client()
        .transaction()
        .execute(async (trx) => {
          await sql`select pg_advisory_xact_lock(hashtextextended(${lock}, 0))`.execute(
            trx,
          );
          // One sweeper at a time per table: concurrent deletes could deadlock.
          if (Math.random() * SWEEP_EVERY < 1) {
            const { rows } = await sql<{ mine: boolean }>`
              select pg_try_advisory_xact_lock(hashtextextended(${`${schema}:sweep`}, 0)) as mine`.execute(
              trx,
            );
            if (rows[0]?.mine)
              await trx
                .deleteFrom(table)
                .where("created_at", "<", dayAgo)
                .execute();
          }
          // What one cap has used: a count (or a sum of units) over its hits.
          const amount = (
            eb: ExpressionBuilder<DB, RateHitsTable>,
            cap: Cap<K>,
          ) => {
            const where = eb.and([
              eb(eb.ref(kindColumn), "in", kindsOf(cap)),
              ...(cap.scope === "visitor"
                ? [eb("visitor_hash", "=", who.hash)]
                : []),
              ...(cap.window === "hour"
                ? [eb("created_at", ">", hourAgo)]
                : []),
            ]);
            return config.units
              ? eb.cast<number>(
                  eb.fn.coalesce(
                    eb.fn.sum<number>("units").filterWhere(where),
                    sql.lit(0),
                  ),
                  "integer",
                )
              : eb.cast<number>(eb.fn.countAll().filterWhere(where), "integer");
          };
          // One query counts every cap: a column per cap.
          const row = caps.length
            ? await trx
                .selectFrom(table)
                .select((eb) =>
                  caps.map((cap, index) => amount(eb, cap).as(`c${index}`)),
                )
                .where((eb) => eb(eb.ref(kindColumn), "in", counted))
                .where("created_at", ">", dayAgo)
                .executeTakeFirst()
            : undefined;
          const over = caps.find(
            (cap, index) => (row?.[`c${index}`] ?? 0) + units > cap.max,
          );
          if (over) return over.message;
          // The columns this table has, from the config: the kind column under
          // its name, `units` and `owner` only where the table has them.
          const hit: Record<string, unknown> = {
            visitor_hash: who.hash,
            [kindColumn]: kind,
          };
          if (config.units) hit.units = units;
          if (config.owner) hit.owner = options.owner ?? null;
          await trx
            .insertInto(table)
            .values(hit as NewRow<typeof table>)
            .execute();
          return null;
        });
      if (refusal) throw new LimitError(refusal);
    },

    async used(who, kinds) {
      const zero = Object.fromEntries(kinds.map((kind) => [kind, 0])) as Record<
        K,
        number
      >;
      if (who.trusted || kinds.length === 0) return zero;
      const rows = await client()
        .selectFrom(table)
        .select((eb) => [
          eb.ref(kindColumn).as("kind"),
          eb
            .cast<number>(
              config.units
                ? eb.fn.coalesce(eb.fn.sum<number>("units"), sql.lit(0))
                : eb.fn.countAll(),
              "integer",
            )
            .as("used"),
        ])
        .where("visitor_hash", "=", who.hash)
        .where("created_at", ">", hourAgo)
        .where((eb) => eb(eb.ref(kindColumn), "in", [...kinds]))
        .groupBy(kindColumn)
        .execute();
      for (const row of rows) zero[row.kind as K] = row.used;
      return zero;
    },
  };
}

/** A limiter that never refuses: for unit tests and stubbed containers. */
export const unlimited = <K extends string>(): RateLimiter<K> => ({
  take: async () => {},
  used: async (_who, kinds) =>
    Object.fromEntries(kinds.map((kind) => [kind, 0])) as Record<K, number>,
});
