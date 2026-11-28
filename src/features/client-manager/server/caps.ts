import "server-only";
import { database, sql } from "@/db";
import { LimitError } from "@/platform/errors";
import { refusalFor } from "../domain/limits";
import type { Caps } from "./ports";
import { usageFor } from "./repository";

/**
 * Client Manager's caps in Postgres. Not `pgRateLimiter`: a place is held by
 * the row it pays for (a Build, a question) and the caps include the day's
 * spend per visitor and per Owner, so the count reads those tables and the
 * insert of the holding row runs in the same locked transaction.
 */
export const pgCaps: Caps = {
  async check(visitor, kind, owner) {
    if (visitor.trusted) return;
    const usage = await usageFor(database(), {
      visitorHash: visitor.hash,
      owner,
    });
    const refusal = refusalFor(kind, usage);
    if (refusal) throw new LimitError(refusal);
  },

  async take(visitor, owner, kind, hold) {
    if (visitor.trusted) return hold(database());
    const global = kind === "build" ? "build" : "ask";
    // Always in this order (visitor, Owner, global), so two takes never deadlock.
    return database()
      .transaction()
      .execute(async (tx) => {
        const lock = (key: string) =>
          sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(
            tx,
          );
        await lock(`cm:visitor:${visitor.hash}`);
        if (owner) await lock(`cm:owner:${owner}`);
        await lock(`cm:all:${global}`);
        const usage = await usageFor(tx, { visitorHash: visitor.hash, owner });
        const refusal = refusalFor(kind, usage);
        if (refusal) throw new LimitError(refusal);
        return hold(tx);
      });
  },
};
