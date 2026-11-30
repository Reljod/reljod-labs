import "server-only";
import { database } from "@/db";
import type { Owner } from "@/features/access/domain/owner";
import { emit, json, lockWorkspace } from "./store";

/**
 * Saves a checked edit of one Rule as its next Version, with its Event, under
 * the Workspace lock. Null when the Rule already keeps `max` Versions. Rules
 * are data (the ADR 0015 shape): the Default is Version 1 in code, an edit is
 * a row, and the next Call starts under the new Rulebook.
 */
export async function addRuleVersion(
  owner: Owner,
  edit: {
    ruleId: string;
    enabled: boolean;
    params: Record<string, unknown>;
    note: string | null;
  },
  max: number,
): Promise<number | null> {
  return database()
    .transaction()
    .execute(async (tx) => {
      await lockWorkspace(tx, owner);
      const row = await tx
        .selectFrom("switchboard.rule_versions")
        .select((eb) => [
          eb.fn.max<number | null>("version").as("latest"),
          eb.cast<number>(eb.fn.countAll(), "integer").as("count"),
        ])
        .where("owner", "=", owner)
        .where("rule_id", "=", edit.ruleId)
        .executeTakeFirst();
      if ((row?.count ?? 0) >= max) return null;
      const next = Math.max(1, row?.latest ?? 1) + 1;
      await tx
        .insertInto("switchboard.rule_versions")
        .values({
          owner,
          rule_id: edit.ruleId,
          version: next,
          enabled: edit.enabled,
          params: json(edit.params),
          note: edit.note,
        })
        .execute();
      await emit(tx, owner, null, "owner", "rule.saved", {
        ruleId: edit.ruleId,
        version: next,
        enabled: edit.enabled,
        note: edit.note,
      });
      return next;
    });
}
