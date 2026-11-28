import type { Owner } from "@/features/access/domain/owner";
import {
  type Params,
  type Rulebook,
  type RuleVersion,
  resolveRulebook,
} from "../domain/rules";
import { bankNow, bankToday, type Db } from "./client";

const versionColumns = [
  "ruleId",
  "version",
  "enabled",
  "params",
  "note",
  "staffName",
  "createdAt",
] as const;

/** The Rulebook an Owner's bank runs on right now: Defaults and their latest Versions. */
export async function loadRulebook(db: Db, owner: Owner): Promise<Rulebook> {
  const rows = await db
    .selectFrom("bank.rule_versions")
    .distinctOn("ruleId")
    .select(versionColumns)
    .where("owner", "=", owner)
    .orderBy("ruleId")
    .orderBy("version", "desc")
    // `params` is the Rule's own shape; `resolveRulebook` validates it.
    .$narrowType<{ params: Params }>()
    .execute();
  return resolveRulebook(rows);
}

export async function ruleHistory(
  db: Db,
  owner: Owner,
  ruleId: string,
): Promise<RuleVersion[]> {
  return db
    .selectFrom("bank.rule_versions")
    .select(versionColumns)
    .where("owner", "=", owner)
    .where("ruleId", "=", ruleId)
    .orderBy("version", "desc")
    .$narrowType<{ params: Params }>()
    .execute();
}

/** The bank's clock, read once per command. */
export async function bankClock(
  db: Db,
  owner: Owner,
): Promise<{ now: string; today: string }> {
  const row = await db
    .selectNoFrom([bankNow(owner).as("now"), bankToday(owner).as("today")])
    .executeTakeFirst();
  if (!row) throw new Error("The bank has no clock");
  return row;
}
