import "server-only";
import { dbStats } from "@/server/db-stats";
import { type BankDatabase, openBankDatabase } from "../core/client";
import { env } from "./env";

let instance: BankDatabase | undefined;

/**
 * The bank's typed client, built once per function instance. It is not the
 * shared `database()`: it runs on the bank's own pool, whose rows come back
 * camelCased with its own type parsers (core/pool.ts, core/client.ts). Its
 * statements count toward `DB_STATS=1`.
 */
export function bankDb(): BankDatabase {
  instance ??= openBankDatabase(env.databaseUrl(), 4, {
    debug: dbStats.enabled ? dbStats.count : undefined,
  });
  return instance;
}
