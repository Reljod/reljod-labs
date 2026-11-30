import "server-only";
import { database, sql } from "@/db";
import type { Owner } from "@/features/access/domain/owner";
import { SEED_STAFF } from "../domain/staff";
import { seedKnowledge } from "./seed/knowledge";
import { seedRecords } from "./seed/records";

/**
 * The seed a Workspace should hold. Raise it when `SEED_STAFF`, `seedRecords`
 * or `seedKnowledge` grows; Workspaces on an older number are topped up the
 * next time they are opened. The number only decides whether to run the
 * seeders: each of them adds only what is missing (by Staff key, Employer
 * code, Member number, seed Source key), so a fresh Workspace gets everything
 * once and a top-up never duplicates.
 */
export const SEED_VERSION = 1;

/** Owners this function instance has already seen seeded, to skip the check. */
const seeded = new Set<Owner>();

/** Forget that an Owner was seeded: their Workspace turned out to be gone. */
export function forgetWorkspace(owner: Owner) {
  seeded.delete(owner);
}

/**
 * Makes sure the Owner's Workspace exists and holds the current seed: the
 * Workspace row, the seed Staff, then the records and the Knowledge base.
 * Safe to call on every request and from several at once: the row is created
 * with `on conflict do nothing`, then locked, and the seed runs in that one
 * transaction, so a second caller waits and finds it done. True when this
 * call seeded it: its Passages then wait for embeddings, which the caller
 * schedules off the response (no model call holds the seed's lock).
 */
export async function ensureWorkspace(owner: Owner): Promise<boolean> {
  if (seeded.has(owner)) return false;
  const existing = await database()
    .selectFrom("harness.workspaces")
    .select("seed_version")
    .where("owner", "=", owner)
    .executeTakeFirst();
  if (existing && existing.seed_version >= SEED_VERSION) {
    seeded.add(owner);
    return false;
  }

  const ran = await database()
    .transaction()
    .execute(async (tx) => {
      await tx
        .insertInto("harness.workspaces")
        .values({ owner })
        .onConflict((oc) => oc.column("owner").doNothing())
        .execute();
      const row = await tx
        .selectFrom("harness.workspaces")
        .select("seed_version")
        .where("owner", "=", owner)
        .forUpdate()
        .executeTakeFirst();
      const from = row?.seed_version ?? 0;
      if (from >= SEED_VERSION) return false;

      for (const member of SEED_STAFF) {
        await tx
          .insertInto("harness.staff")
          .values({
            owner,
            key: member.key,
            name: member.name,
            title: member.title,
            role: member.role,
            initials: member.initials,
          })
          .onConflict((oc) => oc.columns(["owner", "key"]).doNothing())
          .execute();
      }
      await seedRecords(tx, owner);
      await seedKnowledge(tx, owner);
      await tx
        .updateTable("harness.workspaces")
        .set((eb) => ({
          seed_version: SEED_VERSION,
          seeded_at: eb.fn.coalesce("seeded_at", sql<string>`now()`),
        }))
        .where("owner", "=", owner)
        .execute();
      return true;
    });
  seeded.add(owner);
  return ran;
}
