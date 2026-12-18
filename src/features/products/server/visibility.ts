import "server-only";
import { database } from "@/db";
import type { Access } from "@/features/access/server/gate";
import { NotFoundError } from "@/platform/errors";
import { PRODUCTS, type Product, type ProductFlag } from "../domain/catalog";

/**
 * The site flags that are on, read fresh on every call: turning one off in
 * Supabase hides its product on the next request, with no deploy and no
 * cache to wait out.
 */
export async function flagsOn(keys: readonly string[]): Promise<Set<string>> {
  if (!keys.length) return new Set();
  const rows = await database()
    .selectFrom("site.flags")
    .select("key")
    .where("key", "in", keys)
    .where("enabled", "=", true)
    .execute();
  return new Set(rows.map((r) => r.key));
}

/**
 * The products this visitor may see: all of them for a Host, the flagged-on
 * ones for a Guest, and none for a visitor without Access, who could not open
 * one anyway (and so costs no database read).
 */
export async function visibleProducts(
  access: Access | null,
): Promise<Product[]> {
  if (!access) return [];
  if (access.kind !== "guest") return [...PRODUCTS];
  const on = await flagsOn(PRODUCTS.map((p) => p.flag));
  return PRODUCTS.filter((p) => on.has(p.flag));
}

/** Whether this Access may open the product at all. */
export async function mayOpen(
  access: Access,
  flag: ProductFlag,
): Promise<boolean> {
  if (access.kind === "host" || access.kind === "e2e") return true;
  return (await flagsOn([flag])).has(flag);
}

/**
 * The product gate for routes and pages: a hidden product answers 404, as
 * if it did not exist, never 403.
 */
export async function requireProduct(access: Access, flag: ProductFlag) {
  if (!(await mayOpen(access, flag))) throw new NotFoundError("Not found.");
}
