import "server-only";
import { database, type Row } from "@/db";
import type { Owner } from "@/features/access/domain/owner";
import { isUuid } from "../domain/ids";
import type { Role, Staff } from "../domain/staff";

const STAFF_COLUMNS = [
  "id",
  "key",
  "name",
  "title",
  "role",
  "initials",
] as const;

type StaffRow = Pick<Row<"harness.staff">, (typeof STAFF_COLUMNS)[number]>;

const staffOf = (row: StaffRow): Staff => ({
  id: row.id,
  key: row.key,
  name: row.name,
  title: row.title,
  // Seeded from SEED_STAFF, whose Roles are the only ones written.
  role: row.role as Role,
  initials: row.initials,
});

/** The Workspace's Staff: users first, then admins, in the order they were seeded. */
export async function listStaff(owner: Owner): Promise<Staff[]> {
  const rows = await database()
    .selectFrom("harness.staff")
    .select(STAFF_COLUMNS)
    .where("owner", "=", owner)
    .orderBy((eb) => eb("role", "=", "admin"))
    .orderBy("created_at")
    .orderBy("key")
    .execute();
  return rows.map(staffOf);
}

/** One of the Owner's Staff, or null: an id from a cookie, a token or a request is never trusted until it passes here. */
export async function ownedStaff(
  owner: Owner,
  staffId: unknown,
): Promise<Staff | null> {
  if (!isUuid(staffId)) return null;
  const row = await database()
    .selectFrom("harness.staff")
    .select(STAFF_COLUMNS)
    .where("owner", "=", owner)
    .where("id", "=", staffId)
    .executeTakeFirst();
  return row ? staffOf(row) : null;
}
