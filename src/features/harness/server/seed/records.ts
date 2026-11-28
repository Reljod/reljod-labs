import "server-only";
import { type Database, jsonb, sql } from "@/db";
import type { Json } from "@/db/types.generated";
import type { Owner } from "@/features/access/domain/owner";
import { isoOf, periodStart } from "../../domain/pipelines/dates";
import { buildSeedBook } from "../../domain/pipelines/seed-data";

/**
 * Seeds a new Workspace's records: the Employers, Members, Schedules,
 * Remittances and Member requests of the fictional Harbour Bank & Trust
 * pension plan, laid out relative to today (`buildSeedBook`), so the latest
 * month always has its problems in place.
 *
 * Called by `ensureWorkspace` inside the transaction that holds the
 * Workspace's row lock: a handful of multi-row inserts, no model. Like the
 * other seeders it adds only what is missing, whatever seed the Workspace
 * held before, so a raised `SEED_VERSION` tops it up: Employers and Members
 * insert `on conflict do nothing`, and the month-by-month records go in only
 * when the Workspace has none yet (they have no natural key to conflict
 * on). Needs migration
 * `20261117130000_harness_pipelines.sql` (`members.started_work_on`).
 */
export async function seedRecords(tx: Database, owner: Owner): Promise<void> {
  const book = buildSeedBook(isoOf(new Date()));

  await tx
    .insertInto("harness.employers")
    .values(
      book.employers.map((employer) => ({
        owner,
        code: employer.code,
        name: employer.name,
        status: employer.status,
        joined_on: employer.joinedOn,
        contact_email: employer.contactEmail,
      })),
    )
    .onConflict((oc) => oc.columns(["owner", "code"]).doNothing())
    .execute();
  const employers = await tx
    .selectFrom("harness.employers")
    .select(["id", "code"])
    .where("owner", "=", owner)
    .execute();
  const employerId = new Map(employers.map((row) => [row.code, row.id]));

  await tx
    .insertInto("harness.members")
    .values(
      book.members.map((member) => ({
        owner,
        employer_id: member.employerCode
          ? (employerId.get(member.employerCode) ?? null)
          : null,
        member_no: member.memberNo,
        full_name: member.fullName,
        date_of_birth: member.dateOfBirth,
        nationality: member.nationality,
        caymanian: member.caymanian,
        residency_status: member.residencyStatus,
        left_cayman_on: member.leftCaymanOn,
        employment_ended_on: member.employmentEndedOn,
        last_contribution_on: member.lastContributionOn,
        started_work_on: member.startedWorkOn,
        balance_kyd: member.balanceKyd,
        vested: member.vested,
        email: member.email,
        address: member.address,
        status: member.status,
      })),
    )
    .onConflict((oc) => oc.columns(["owner", "member_no"]).doNothing())
    .execute();

  const counted = await tx
    .selectFrom("harness.schedules")
    .select(sql<number>`count(*)::int`.as("count"))
    .where("owner", "=", owner)
    .executeTakeFirst();
  if ((counted?.count ?? 0) > 0) return;

  const schedules = await tx
    .insertInto("harness.schedules")
    .values(
      book.schedules.map((schedule) => ({
        owner,
        employer_id: employerId.get(schedule.employerCode) as string,
        period: periodStart(schedule.period),
        received_on: schedule.receivedOn,
        status: schedule.status,
      })),
    )
    // `date` reads back as YYYY-MM-DD, as `period::text` did.
    .returning(["id", "employer_id", "period"])
    .execute();
  const scheduleId = new Map(
    schedules.map((row) => [`${row.employer_id}/${row.period}`, row.id]),
  );
  const lines = book.schedules.flatMap((schedule) => {
    const id = scheduleId.get(
      `${employerId.get(schedule.employerCode)}/${periodStart(schedule.period)}`,
    );
    return id
      ? schedule.lines.map((line) => ({
          schedule_id: id,
          owner,
          member_no: line.memberNo,
          member_name: line.memberName,
          earnings_kyd: line.earningsKyd,
          employee_kyd: line.employeeKyd,
          employer_kyd: line.employerKyd,
          voluntary_kyd: line.voluntaryKyd,
        }))
      : [];
  });
  if (lines.length > 0) {
    await tx.insertInto("harness.schedule_lines").values(lines).execute();
  }

  await tx
    .insertInto("harness.remittances")
    .values(
      book.remittances.map((remittance) => ({
        owner,
        employer_id: employerId.get(remittance.employerCode) as string,
        period: periodStart(remittance.period),
        amount_kyd: remittance.amountKyd,
        received_on: remittance.receivedOn,
        reference: remittance.reference,
      })),
    )
    .execute();

  const members = await tx
    .selectFrom("harness.members")
    .select(["id", "member_no"])
    .where("owner", "=", owner)
    .where(
      "member_no",
      "in",
      book.requests.map((request) => request.memberNo),
    )
    .execute();
  const memberId = new Map(members.map((row) => [row.member_no, row.id]));
  const requests = book.requests.flatMap((request) => {
    const id = memberId.get(request.memberNo);
    return id
      ? [
          {
            owner,
            member_id: id,
            kind: request.kind,
            received_on: request.receivedOn,
            status: request.status,
            amount_kyd: request.amountKyd,
            details: jsonb(request.details as Json),
          },
        ]
      : [];
  });
  if (requests.length > 0) {
    await tx.insertInto("harness.member_requests").values(requests).execute();
  }
}
