import "server-only";
import { database, jsonb, sql } from "@/db";
import type { RuleRepository, SavedRuleVersion } from "./ports";

/** Rule Versions in `document_compliance.rule_versions`, through the typed client. */
export const ruleRepository: RuleRepository = {
  async versions(owner, ruleId) {
    const rows: SavedRuleVersion[] = await database()
      .selectFrom("document_compliance.rule_versions")
      .select([
        "rule_id as ruleId",
        "version",
        "enabled",
        "params",
        "restored_from as restoredFrom",
        "saved_by as savedBy",
        "created_at as savedAt",
      ])
      .where((eb) =>
        eb.and([
          eb("owner", "=", owner),
          ...(ruleId ? [eb("rule_id", "=", ruleId)] : []),
        ]),
      )
      .orderBy("version", "desc")
      .execute();
    return rows;
  },

  async saveVersion(input) {
    try {
      // `save_rule_version` returns the new version (integer).
      const { rows } = await sql<{ version: number }>`
        select document_compliance.save_rule_version(
          p_owner => ${input.owner},
          p_rule_id => ${input.ruleId},
          p_enabled => ${input.enabled},
          p_params => ${jsonb(input.params)},
          p_restored_from => ${input.restoredFrom}::integer,
          p_saved_by => ${input.savedBy},
          p_summary => ${input.summary},
          p_details => ${jsonb(input.details)},
          p_max_per_hour => ${input.maxPerHour}::integer
        ) as version`.execute(database());
      return { version: Number(rows[0]?.version) };
    } catch (error) {
      if (error instanceof Error && error.message.includes("limit_reached")) {
        return { refusal: "limit" };
      }
      throw error;
    }
  },
};
