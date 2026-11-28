import "server-only";
import { type Database, database, type Row } from "@/db";
import type { Owner } from "@/features/access/domain/owner";
import type {
  EmployerResponse,
  MemberRequestListResponse,
  MemberResponse,
} from "../domain/api";
import { isUuid } from "../domain/ids";
import type {
  Employer,
  EmployerStatus,
  Member,
  MemberRequest,
  MemberRequestKind,
  MemberRequestStatus,
  MemberStatus,
  Schedule,
  ScheduleStatus,
} from "../domain/records";

/*
 * Read-only lookups of the plan's records, each scoped to the Owner. The
 * routes under `/api/harness/records`, the Pipelines' own Steps and the MCP
 * server's record tools call these. The client reads `date` columns as
 * `YYYY-MM-DD`, so no time zone shifts them.
 *
 * The status and kind columns are written only by the seed and the
 * Pipelines, from the unions in `domain/records.ts`.
 */

const LIST_LIMIT = 200;

const money = (value: string | number | null) =>
  value === null ? 0 : Number(value);

const EMPLOYER_COLUMNS = [
  "id",
  "code",
  "name",
  "status",
  "joined_on",
  "contact_email",
] as const;

type EmployerRow = Pick<
  Row<"harness.employers">,
  (typeof EMPLOYER_COLUMNS)[number]
>;

export const employerOf = (row: EmployerRow): Employer => ({
  id: row.id,
  code: row.code,
  name: row.name,
  status: row.status as EmployerStatus,
  joinedOn: row.joined_on,
  contactEmail: row.contact_email,
});

/** The columns `memberOf` reads. */
const MEMBER_COLUMNS = [
  "m.id",
  "m.employer_id",
  "m.member_no",
  "m.full_name",
  "m.date_of_birth",
  "m.nationality",
  "m.caymanian",
  "m.residency_status",
  "m.left_cayman_on",
  "m.employment_ended_on",
  "m.last_contribution_on",
  "m.balance_kyd",
  "m.vested",
  "m.email",
  "m.address",
  "m.status",
] as const;

type MemberRow = Omit<Row<"harness.members">, "owner" | "started_work_on">;

export const memberOf = (row: MemberRow): Member => ({
  id: row.id,
  employerId: row.employer_id,
  memberNo: row.member_no,
  fullName: row.full_name,
  dateOfBirth: row.date_of_birth,
  nationality: row.nationality,
  caymanian: row.caymanian,
  residencyStatus: row.residency_status,
  leftCaymanOn: row.left_cayman_on,
  employmentEndedOn: row.employment_ended_on,
  lastContributionOn: row.last_contribution_on,
  balanceKyd: money(row.balance_kyd),
  vested: row.vested,
  email: row.email,
  address: row.address,
  status: row.status as MemberStatus,
});

const members = (db: Database) =>
  db.selectFrom("harness.members as m").select(MEMBER_COLUMNS);

const REQUEST_COLUMNS = [
  "r.id",
  "r.member_id",
  "r.kind",
  "r.received_on",
  "r.status",
  "r.amount_kyd",
  "r.details",
  "r.run_id",
] as const;

type RequestRow = Omit<Row<"harness.member_requests">, "owner">;

const requestOf = (row: RequestRow): MemberRequest => ({
  id: row.id,
  memberId: row.member_id,
  kind: row.kind as MemberRequestKind,
  receivedOn: row.received_on,
  status: row.status as MemberRequestStatus,
  amountKyd: row.amount_kyd === null ? null : Number(row.amount_kyd),
  details: (row.details ?? {}) as Record<string, unknown>,
  runId: row.run_id,
});

/** Escapes `%`, `_` and `\` for a LIKE pattern. */
const likeOf = (text: string) => `%${text.replace(/[\\%_]/g, "\\$&")}%`;

const clampLimit = (limit: number | undefined, fallback: number) =>
  Math.max(1, Math.min(Math.trunc(limit ?? fallback) || fallback, LIST_LIMIT));

/** Members whose name or number matches `q` (all of them, up to `limit`, when it is empty). */
export async function findMembers(
  owner: Owner,
  filter: { q?: string; employerId?: string | null; limit?: number } = {},
): Promise<Member[]> {
  const q = filter.q?.trim().slice(0, 80) ?? "";
  if (filter.employerId && !isUuid(filter.employerId)) return [];
  let query = members(database()).where("m.owner", "=", owner);
  if (q !== "") {
    const like = likeOf(q);
    query = query.where((eb) =>
      eb.or([
        eb("m.full_name", "ilike", like),
        eb("m.member_no", "ilike", like),
      ]),
    );
  }
  if (filter.employerId)
    query = query.where("m.employer_id", "=", filter.employerId);
  const rows = await query
    .orderBy("m.full_name")
    .limit(clampLimit(filter.limit, 50))
    .execute();
  return rows.map(memberOf);
}

/** A Member by id or number, scoped to the Owner; null when there is none. */
export async function memberByIdOrNo(
  db: Database,
  owner: Owner,
  idOrMemberNo: string,
): Promise<Member | null> {
  const key = idOrMemberNo.trim();
  if (!key) return null;
  const row = await members(db)
    .where("m.owner", "=", owner)
    .where((eb) =>
      isUuid(key)
        ? eb("m.id", "=", key)
        : eb(
            eb.fn("upper", ["m.member_no"]),
            "=",
            eb.fn("upper", [eb.val(key)]),
          ),
    )
    .limit(1)
    .executeTakeFirst();
  return row ? memberOf(row) : null;
}

/** A Member by id or by member number, with their Employer and Member requests; null when not in the Workspace. */
export async function getMember(
  owner: Owner,
  idOrMemberNo: string,
): Promise<MemberResponse | null> {
  const db = database();
  const member = await memberByIdOrNo(db, owner, idOrMemberNo);
  if (!member) return null;
  const [employer, requests] = await Promise.all([
    member.employerId
      ? db
          .selectFrom("harness.employers")
          .select(EMPLOYER_COLUMNS)
          .where("owner", "=", owner)
          .where("id", "=", member.employerId)
          .executeTakeFirst()
      : Promise.resolve(undefined),
    db
      .selectFrom("harness.member_requests as r")
      .select(REQUEST_COLUMNS)
      .where("r.owner", "=", owner)
      .where("r.member_id", "=", member.id)
      .orderBy("r.received_on", "desc")
      .orderBy("r.id")
      .execute(),
  ]);
  return {
    member,
    employer: employer ? employerOf(employer) : null,
    requests: requests.map(requestOf),
  };
}

/** The plan's Employers, by name. */
export async function listEmployers(owner: Owner): Promise<Employer[]> {
  const rows = await database()
    .selectFrom("harness.employers")
    .select(EMPLOYER_COLUMNS)
    .where("owner", "=", owner)
    .orderBy("name")
    .execute();
  return rows.map(employerOf);
}

/** An Employer by id or code, scoped to the Owner. */
export async function employerByIdOrCode(
  db: Database,
  owner: Owner,
  idOrCode: string,
): Promise<Employer | null> {
  const key = idOrCode.trim();
  if (!key) return null;
  const row = await db
    .selectFrom("harness.employers")
    .select(EMPLOYER_COLUMNS)
    .where("owner", "=", owner)
    .where((eb) =>
      isUuid(key)
        ? eb("id", "=", key)
        : eb(eb.fn("upper", ["code"]), "=", eb.fn("upper", [eb.val(key)])),
    )
    .executeTakeFirst();
  return row ? employerOf(row) : null;
}

/** An Employer by id or by code, with its Schedules (lines included); null when not in the Workspace. */
export async function getEmployer(
  owner: Owner,
  idOrCode: string,
): Promise<EmployerResponse | null> {
  // By id, the Employer and its Schedules are read together; by code, the
  // Schedules wait for the id.
  const key = idOrCode.trim();
  const [employer, early] = await Promise.all([
    employerByIdOrCode(database(), owner, key),
    isUuid(key) ? listSchedules(owner, { employerId: key }) : null,
  ]);
  if (!employer) return null;
  return {
    employer,
    schedules:
      early ?? (await listSchedules(owner, { employerId: employer.id })),
  };
}

/** Schedules with their lines, newest month first. `period` is the month's first day (`YYYY-MM-01`). */
export async function listSchedules(
  owner: Owner,
  filter: { employerId?: string | null; period?: string | null } = {},
): Promise<Schedule[]> {
  const db = database();
  if (filter.employerId && !isUuid(filter.employerId)) return [];
  const period =
    filter.period && /^\d{4}-\d{2}(-01)?$/.test(filter.period)
      ? `${filter.period.slice(0, 7)}-01`
      : null;
  let query = db
    .selectFrom("harness.schedules")
    .select([
      "id",
      "employer_id",
      "period",
      "source_id",
      "received_on",
      "status",
    ])
    .where("owner", "=", owner);
  if (filter.employerId)
    query = query.where("employer_id", "=", filter.employerId);
  if (period) query = query.where("period", "=", period);
  const schedules = await query
    .orderBy("period", "desc")
    .orderBy("employer_id")
    .limit(LIST_LIMIT)
    .execute();
  if (schedules.length === 0) return [];
  const lines = await db
    .selectFrom("harness.schedule_lines")
    .select([
      "id",
      "schedule_id",
      "member_no",
      "member_name",
      "earnings_kyd",
      "employee_kyd",
      "employer_kyd",
      "voluntary_kyd",
    ])
    .where("owner", "=", owner)
    .where(
      "schedule_id",
      "in",
      schedules.map((schedule) => schedule.id),
    )
    .orderBy("member_no")
    .orderBy("id")
    .execute();
  const bySchedule = new Map<string, Schedule["lines"]>();
  for (const line of lines) {
    const list = bySchedule.get(line.schedule_id) ?? [];
    list.push({
      id: line.id,
      memberNo: line.member_no,
      memberName: line.member_name,
      earningsKyd: Number(line.earnings_kyd),
      employeeKyd: Number(line.employee_kyd),
      employerKyd: Number(line.employer_kyd),
      voluntaryKyd: Number(line.voluntary_kyd),
    });
    bySchedule.set(line.schedule_id, list);
  }
  return schedules.map((schedule) => ({
    id: schedule.id,
    employerId: schedule.employer_id,
    period: schedule.period,
    sourceId: schedule.source_id,
    receivedOn: schedule.received_on,
    status: schedule.status as ScheduleStatus,
    lines: bySchedule.get(schedule.id) ?? [],
  }));
}

/** Member requests, newest first, each with its Member's number and name. */
export async function listMemberRequests(
  owner: Owner,
  filter: {
    kind?: MemberRequestKind | null;
    memberId?: string | null;
    status?: MemberRequestStatus | null;
  } = {},
): Promise<MemberRequestListResponse["requests"]> {
  if (filter.memberId && !isUuid(filter.memberId)) return [];
  let query = database()
    .selectFrom("harness.member_requests as r")
    .innerJoin("harness.members as m", (join) =>
      join.onRef("m.id", "=", "r.member_id").onRef("m.owner", "=", "r.owner"),
    )
    .select([...REQUEST_COLUMNS, "m.member_no", "m.full_name"])
    .where("r.owner", "=", owner);
  if (filter.kind) query = query.where("r.kind", "=", filter.kind);
  if (filter.memberId) query = query.where("r.member_id", "=", filter.memberId);
  if (filter.status) query = query.where("r.status", "=", filter.status);
  const rows = await query
    .orderBy("r.received_on", "desc")
    .orderBy("r.id")
    .limit(LIST_LIMIT)
    .execute();
  return rows.map((row) => ({
    ...requestOf(row),
    member: { memberNo: row.member_no, fullName: row.full_name },
  }));
}
