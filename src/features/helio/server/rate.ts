import "server-only";
import { database, sql } from "@/db";
import { LimitError } from "@/platform/errors";
import { LIMITS } from "../domain/limits";
import type { HelioRate, RateBucket } from "./ports";

function bucketLimits(bucket: RateBucket) {
  return bucket === "image"
    ? {
        hourLimit: LIMITS.imageCallsPerHour,
        dayLimit: LIMITS.imageCallsPerDayGlobal,
      }
    : {
        hourLimit: LIMITS.directorCallsPerHour,
        dayLimit: LIMITS.directorCallsPerDayGlobal,
      };
}

/**
 * Whether `units` more calls of one bucket fit under the visitor's hour and
 * everyone's day: the refusal to show, or null. Pure; exported for its test.
 */
export function rateRefusal(input: {
  bucket: RateBucket;
  units: number;
  visitorUsedHour: number;
  globalUsedDay: number;
}): string | null {
  const { hourLimit, dayLimit } = bucketLimits(input.bucket);
  if (input.visitorUsedHour + input.units > hourLimit)
    return `Hourly ${input.bucket} limit reached (${hourLimit}/hr). Try again in a few minutes.`;
  if (input.globalUsedDay + input.units > dayLimit)
    return "Daily studio quota reached across visitors. Please try again tomorrow.";
  return null;
}

/**
 * Helio's caps over `helio.rate_hits` (`bucket`, `units`). Not the shared
 * `pgRateLimiter`, which takes one kind per call: a Shoot spends from both
 * buckets, and every bucket must be checked inside ONE transaction before
 * any hit is inserted, so a refusal on the second never spends the first.
 * Locks are taken in a fixed order so two multi-bucket takes never deadlock.
 */
export const pgHelioRate: HelioRate = {
  async take(who, spend) {
    if (who.trusted) return;
    const ordered = (Object.entries(spend) as [RateBucket, number][])
      .map(
        ([bucket, units]) =>
          [bucket, Math.max(1, Math.min(10, Math.floor(units)))] as const,
      )
      .sort(([a], [b]) => a.localeCompare(b));
    if (ordered.length === 0) return;

    const refusal = await database()
      .transaction()
      .execute(async (trx) => {
        for (const [bucket] of ordered) {
          await sql`select pg_advisory_xact_lock(hashtextextended(${`helio:global:${bucket}`}, 0))`.execute(
            trx,
          );
          await sql`select pg_advisory_xact_lock(hashtextextended(${`helio:visitor:${who.hash}:${bucket}`}, 0))`.execute(
            trx,
          );
        }
        // One query counts every bucket's hour and day.
        const rows = await trx
          .selectFrom("helio.rate_hits")
          .select((eb) => [
            "bucket",
            eb
              .cast<number>(
                eb.fn.coalesce(
                  eb.fn
                    .sum<number>("units")
                    .filterWhere((filter) =>
                      filter.and([
                        filter("visitor_hash", "=", who.hash),
                        filter(
                          "created_at",
                          ">",
                          sql<string>`now() - interval '1 hour'`,
                        ),
                      ]),
                    ),
                  sql.lit(0),
                ),
                "integer",
              )
              .as("visitor_used"),
            eb
              .cast<number>(
                eb.fn.coalesce(eb.fn.sum<number>("units"), sql.lit(0)),
                "integer",
              )
              .as("global_used"),
          ])
          .where(
            "bucket",
            "in",
            ordered.map(([bucket]) => bucket),
          )
          .where("created_at", ">", sql<string>`now() - interval '24 hours'`)
          .groupBy("bucket")
          .execute();
        const used = new Map(rows.map((row) => [row.bucket, row]));
        for (const [bucket, units] of ordered) {
          const message = rateRefusal({
            bucket,
            units,
            visitorUsedHour: used.get(bucket)?.visitor_used ?? 0,
            globalUsedDay: used.get(bucket)?.global_used ?? 0,
          });
          if (message) return message;
        }
        // Every bucket fits: record them all in the same transaction.
        await trx
          .insertInto("helio.rate_hits")
          .values(
            ordered.map(([bucket, units]) => ({
              visitor_hash: who.hash,
              bucket,
              units,
            })),
          )
          .execute();
        return null;
      });
    if (refusal) throw new LimitError(refusal);
  },
};
