import "server-only";
import { database, sql } from "@/db";
import {
  applyChecks,
  type FindingDraft,
  paramOf,
} from "../../domain/pipelines/apply";
import {
  DELINQUENCY_CHECKS,
  interestRate,
  rowsFor,
} from "../../domain/pipelines/checks/delinquency";
import {
  dayAfterPeriod,
  formatPeriod,
  periodStart,
} from "../../domain/pipelines/dates";
import {
  type ArrearsRow,
  arrearsTotals,
  type ComputeFacts,
  entriesOf,
  type PeriodEmployer,
  type PeriodFacts,
} from "../../domain/pipelines/delinquency-report";
import {
  chaserPlan,
  finishDraft,
  regulatorReportPlan,
} from "../../domain/pipelines/drafts";
import type { Draft } from "../../domain/run";
import { writeDraftBody } from "./model";
import {
  type ApprovalOutcome,
  type Deps,
  type Executor,
  type FanOut,
  outputOf,
  type PipelineRunner,
  type RunContext,
  StepProblem,
} from "./types";

const PIPELINE = "delinquency_report" as const;

type CheckOutput = { findings: FindingDraft[]; notMet: number };
type ComputeOutput = {
  rows: ArrearsRow[];
  totals: ReturnType<typeof arrearsTotals>;
  reportableOn: string;
  reportBy: string;
  ratePct: number;
  findings: FindingDraft[];
};
type DraftOutput = { drafts: Draft[]; risk: "low" | "high"; fallback: boolean };

const period = (ctx: RunContext) => ctx.input.period as string;

const loadPeriod: Executor = async (ctx) => {
  const db = database();
  const start = periodStart(period(ctx));
  const [employers, totals, remittances] = await Promise.all([
    db
      .selectFrom("harness.employers")
      .select(["id", "code", "name", "status", "contact_email"])
      .where("owner", "=", ctx.owner)
      .orderBy("code")
      .execute(),
    db
      .selectFrom("harness.schedules as s")
      .leftJoin("harness.schedule_lines as l", (join) =>
        join
          .onRef("l.schedule_id", "=", "s.id")
          .onRef("l.owner", "=", "s.owner"),
      )
      .select((eb) => [
        "s.employer_id",
        // A `numeric` sum: the client reads it as a string.
        sql<string>`coalesce(sum(${eb.ref("l.employee_kyd")} + ${eb.ref("l.employer_kyd")} + ${eb.ref("l.voluntary_kyd")}), 0)`.as(
          "total",
        ),
      ])
      .where("s.owner", "=", ctx.owner)
      .where("s.period", "=", start)
      .groupBy("s.employer_id")
      .execute(),
    db
      .selectFrom("harness.remittances")
      .select(["employer_id", "amount_kyd", "received_on", "reference"])
      .where("owner", "=", ctx.owner)
      .where("period", "=", start)
      .orderBy("received_on")
      .execute(),
  ]);
  const totalBy = new Map(
    totals.map((row) => [row.employer_id, Number(row.total)]),
  );
  const facts: PeriodFacts = {
    asOf: ctx.asOf,
    period: period(ctx),
    employers: employers.map(
      (employer): PeriodEmployer => ({
        employerId: employer.id,
        code: employer.code,
        name: employer.name,
        status: employer.status,
        contactEmail: employer.contact_email,
        scheduleTotalKyd: totalBy.get(employer.id) ?? null,
        remittances: remittances
          .filter((row) => row.employer_id === employer.id)
          .map((row) => ({
            amountKyd: Number(row.amount_kyd),
            receivedOn: row.received_on,
            reference: row.reference,
          })),
      }),
    ),
  };
  if (facts.employers.length === 0)
    throw new StepProblem("The plan has no Employers.");
  return {
    output: facts,
    summary: `${facts.employers.length} Employers, ${totals.length} Schedules and ${remittances.length} remittances for ${formatPeriod(period(ctx))}.`,
  };
};

function findStep(stepId: "find_missing" | "find_late"): Executor {
  return async (ctx, deps) => {
    const findings = applyChecks({
      pipelineId: PIPELINE,
      stepId,
      checks: DELINQUENCY_CHECKS[stepId],
      facts: outputOf<PeriodFacts>(deps, "load_period"),
      states: ctx.states,
      asOf: ctx.asOf,
    });
    const notMet = findings.filter((finding) => !finding.met).length;
    return {
      output: { findings, notMet } satisfies CheckOutput,
      findings,
      skipped: findings.length === 0,
      summary: `${findings.length} Rule${findings.length === 1 ? "" : "s"} checked, ${notMet} not met.`,
    };
  };
}

const dueDayOf = (ctx: RunContext) =>
  Number(paramOf(ctx.states, "dr.missing", "dueDay") ?? 15);

const compute: Executor = async (ctx, deps) => {
  const found = ["find_missing", "find_late"].flatMap((stepId) =>
    deps[stepId] ? outputOf<CheckOutput>(deps, stepId).findings : [],
  );
  const facts: ComputeFacts = {
    asOf: ctx.asOf,
    period: period(ctx),
    dueDay: dueDayOf(ctx),
    entries: entriesOf(found),
  };
  const findings = applyChecks({
    pipelineId: PIPELINE,
    stepId: "compute",
    checks: DELINQUENCY_CHECKS.compute,
    facts,
    states: ctx.states,
    asOf: ctx.asOf,
  });
  const interest = ctx.states["dr.interest"];
  const ratePct =
    // Not yet in force (null) or switched off: no interest is charged.
    interest === null || interest?.enabled === false
      ? 0
      : interestRate({
          primeRate: paramOf(ctx.states, "dr.interest", "primeRate"),
          margin: paramOf(ctx.states, "dr.interest", "margin"),
        });
  const rows = rowsFor(facts, ratePct);
  const output: ComputeOutput = {
    rows,
    totals: arrearsTotals(rows),
    reportableOn: dayAfterPeriod(
      period(ctx),
      2,
      Number(paramOf(ctx.states, "dr.report-deadline", "reportableDay") ?? 15),
    ),
    reportBy: dayAfterPeriod(
      period(ctx),
      2,
      Number(paramOf(ctx.states, "dr.report-deadline", "reportDay") ?? 20),
    ),
    ratePct,
    findings,
  };
  return {
    output,
    findings,
    summary: `${output.totals.employers} Employer${output.totals.employers === 1 ? "" : "s"} late or unpaid; arrears CI$${output.totals.arrearsKyd.toFixed(2)}, interest CI$${output.totals.interestKyd.toFixed(2)}.`,
  };
};

const draftReport: Executor = async (ctx, deps) => {
  const computed = outputOf<ComputeOutput>(deps, "compute");
  const plan = regulatorReportPlan({
    period: period(ctx),
    rows: computed.rows,
    reportBy: computed.reportBy,
    asOf: ctx.asOf,
  });
  const context = [
    `Month: ${formatPeriod(period(ctx))}. Report due by ${computed.reportBy}.`,
    ...computed.rows.map((row) => `- ${row.name} (${row.code}): ${row.kind}`),
    ...computed.findings
      .filter((finding) => !finding.met)
      .map((finding) => `Finding: ${finding.summary}`),
  ].join("\n");
  const body = await writeDraftBody({ plan, context, stubbed: ctx.stubbed });
  const written = finishDraft(plan, body.value, "draft_report");
  return {
    output: {
      drafts: [written],
      risk: "high",
      fallback: body.fallback,
    } satisfies DraftOutput,
    usage: body.usage,
    summary: `Drafted the report to the Director${body.fallback ? " from the template" : ""}.`,
  };
};

type ChaserItem = {
  employer: { code: string; name: string; contactEmail: string | null };
  rows: ArrearsRow[];
};

const draftChasers: FanOut<ChaserItem, { draft: Draft; fallback: boolean }> = {
  items: (_ctx, deps) => {
    const computed = outputOf<ComputeOutput>(deps, "compute");
    const facts = outputOf<PeriodFacts>(deps, "load_period");
    const codes = [...new Set(computed.rows.map((row) => row.code))];
    return codes.map((code) => {
      const employer = facts.employers.find((item) => item.code === code);
      const rows = computed.rows.filter((row) => row.code === code);
      return {
        employer: {
          code,
          name: employer?.name ?? rows[0]?.name ?? code,
          contactEmail: employer?.contactEmail ?? null,
        },
        rows,
      };
    });
  },
  one: async (ctx, item) => {
    const plan = chaserPlan({
      period: period(ctx),
      employer: item.employer,
      rows: item.rows,
    });
    const body = await writeDraftBody({
      plan,
      context: `Employer: ${item.employer.name}. Month: ${formatPeriod(period(ctx))}.\n${item.rows.map((row) => `- ${row.kind}, ${row.daysLate} days`).join("\n")}`,
      stubbed: ctx.stubbed,
    });
    return {
      value: {
        draft: finishDraft(plan, body.value, "draft_chasers"),
        fallback: body.fallback,
      },
      usage: body.usage,
      fallback: body.fallback,
    };
  },
  combine: (_ctx, values) => ({
    output: {
      drafts: values.map((value) => value.draft),
      risk: "low",
      fallback: values.some((value) => value.fallback),
    } satisfies DraftOutput,
    skipped: values.length === 0,
    summary:
      values.length === 0
        ? "No Employer to chase."
        : `Drafted ${values.length} chaser${values.length === 1 ? "" : "s"}.`,
  }),
};

const file: Executor = async (ctx, deps) => {
  const approval = outputOf<ApprovalOutcome>(deps, "approval");
  if (approval.decision !== "approve") {
    return {
      output: { filed: false },
      skipped: true,
      summary: "Nothing filed: the report was not approved.",
    };
  }
  const computed = outputOf<ComputeOutput>(deps, "compute");
  const reportable = [
    ...new Set(
      computed.rows
        .filter((row) => row.reportable)
        .map((row) => row.employerId),
    ),
  ];
  if (reportable.length > 0) {
    await database()
      .updateTable("harness.employers")
      .set({ status: "delinquent" })
      .where("owner", "=", ctx.owner)
      .where("id", "in", reportable)
      .where("status", "=", "active")
      .execute();
  }
  const chasers = deps.draft_chasers
    ? outputOf<DraftOutput>(deps, "draft_chasers").drafts.length
    : 0;
  return {
    output: {
      filed: true,
      filedOn: ctx.asOf,
      reportedEmployers: computed.rows
        .filter((row) => row.reportable)
        .map((row) => row.code),
      chasers,
    },
    summary: `Filed the report for ${formatPeriod(period(ctx))}: ${reportable.length} Employer${reportable.length === 1 ? "" : "s"} marked delinquent, ${chasers} chaser${chasers === 1 ? "" : "s"} ready to send.`,
  };
};

export const DELINQUENCY_RUNNER: PipelineRunner = {
  steps: {
    load_period: loadPeriod,
    find_missing: findStep("find_missing"),
    find_late: findStep("find_late"),
    compute,
    draft_report: draftReport,
    file,
  },
  fanOut: { draft_chasers: draftChasers as FanOut<unknown, unknown> },
  approval: (_ctx, deps: Deps) => {
    const report = outputOf<DraftOutput>(deps, "draft_report").drafts[0];
    if (!report) throw new StepProblem("There is no report to approve.");
    const chasers = deps.draft_chasers
      ? outputOf<DraftOutput>(deps, "draft_chasers").drafts.length
      : 0;
    return {
      kind: report.kind,
      title:
        chasers > 0
          ? `${report.title} and ${chasers} chaser${chasers === 1 ? "" : "s"}`
          : report.title,
      risk: "high",
      draft: report,
    };
  },
  result: (ctx, outputs) => {
    const computed = outputs.compute as ComputeOutput | undefined;
    const filed = outputs.file as { filed?: boolean } | undefined;
    return {
      period: period(ctx),
      employers: computed?.totals.employers ?? null,
      reportableEmployers: computed?.totals.reportableEmployers ?? null,
      arrearsKyd: computed?.totals.arrearsKyd ?? null,
      interestKyd: computed?.totals.interestKyd ?? null,
      reportBy: computed?.reportBy ?? null,
      filed: filed?.filed ?? false,
    };
  },
};
