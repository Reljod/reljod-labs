import "server-only";
import type { Owner } from "@/features/access/domain/owner";
import { isUuid } from "../core/client";
import { ensureBank, forgetBank } from "../core/seed";
import type { Staff } from "../domain/staff";
import { bankDb } from "./database";
import type { StaffRepository } from "./ports";

const staffColumns = [
  "id",
  "key",
  "name",
  "title",
  "role",
  "initials",
] as const;

function listStaff(owner: Owner): Promise<Staff[]> {
  return bankDb()
    .selectFrom("bank.staff")
    .select(staffColumns)
    .where("owner", "=", owner)
    .orderBy("createdAt")
    .orderBy("key")
    .$narrowType<{ role: Staff["role"] }>()
    .execute();
}

/** The Owner's Staff in `bank.staff`, with the bank opened (and seeded) on first use. */
export const staffRepository: StaffRepository = {
  async open(owner) {
    // `ensureBank` is a no-op after the first call per instance, so the two run together.
    const [, staff] = await Promise.all([
      ensureBank(bankDb(), owner),
      listStaff(owner),
    ]);
    if (staff.length > 0) return staff;
    // A new bank (the read raced its seed), or one purged since: seed and read again.
    forgetBank(owner);
    await ensureBank(bankDb(), owner);
    return listStaff(owner);
  },

  async find(owner, staffId) {
    if (!isUuid(staffId)) return null;
    const staff = await bankDb()
      .selectFrom("bank.staff")
      .select(staffColumns)
      .where("owner", "=", owner)
      .where("id", "=", staffId)
      .$narrowType<{ role: Staff["role"] }>()
      .executeTakeFirst();
    return staff ?? null;
  },
};
