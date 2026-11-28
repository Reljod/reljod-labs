import "server-only";
import { database, jsonb, sql } from "@/db";
import { normaliseRulebook } from "../domain/rules";
import type { RulebookRepository } from "./ports";
import { iso, trailIn } from "./trail";

/** The Owner's Rulebook Versions in Postgres (`canvas.rulebooks`, keyed by owner and version). */
export const rulebookRepository: RulebookRepository = {
  async latest(owner) {
    const row = await database()
      .selectFrom("canvas.rulebooks")
      .select(["version", "rules", "changed", "created_at"])
      .where("owner", "=", owner)
      .orderBy("version", "desc")
      .limit(1)
      .executeTakeFirst();
    if (!row) return null;
    return {
      version: row.version,
      rulebook: normaliseRulebook(row.rules),
      changed: row.changed,
      savedAt: iso(row.created_at),
    };
  },

  async history(owner, limit) {
    const rows = await database()
      .selectFrom("canvas.rulebooks")
      .select(["version", "changed", "created_at"])
      .where("owner", "=", owner)
      .orderBy("version", "desc")
      .limit(limit)
      .execute();
    return rows.map((row) => ({
      version: row.version,
      changed: row.changed,
      savedAt: iso(row.created_at),
    }));
  },

  async save(caller, rulebook, changed, event) {
    return database()
      .transaction()
      .execute(async (tx) => {
        // One Version at a time per Owner, so two saves cannot take the same number.
        await sql`select pg_advisory_xact_lock(hashtextextended(${`canvas:rules:${caller.owner}`}, 0))`.execute(
          tx,
        );
        const latest = await tx
          .selectFrom("canvas.rulebooks")
          .select(sql<number>`coalesce(max(version), 0)::int`.as("version"))
          .where("owner", "=", caller.owner)
          .executeTakeFirst();
        const version = (latest?.version ?? 0) + 1;
        const row = await tx
          .insertInto("canvas.rulebooks")
          .values({
            owner: caller.owner,
            version,
            rules: jsonb(rulebook),
            changed,
          })
          .returning("created_at")
          .executeTakeFirstOrThrow();
        await trailIn(tx, caller, event(version));
        return { version, rulebook, changed, savedAt: iso(row.created_at) };
      });
  },
};
