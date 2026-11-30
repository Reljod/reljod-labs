import "server-only";
import type { ExpressionBuilder, InferResult } from "kysely";
import { type Database, type DB, database, jsonb, type Row, sql } from "@/db";
import type { Json } from "@/db/types.generated";
import type { Owner } from "@/features/access/domain/owner";
import type { AuditUsage } from "../../domain/audit";
import { isUuid } from "../../domain/ids";
import type { ApprovalRisk } from "../../domain/permissions";
import type { PipelineId } from "../../domain/pipeline";
import type { FindingDraft } from "../../domain/pipelines/apply";
import { pipelineOf, subjectOf } from "../../domain/pipelines/index";
import type { Outcome } from "../../domain/rules";
import {
  ACTIVE_RUN_STATUSES,
  type ApprovalStatus,
  type ApprovalView,
  type Draft,
  type Finding,
  type RunStatus,
  type RunSummary,
  type RunView,
  type StartedVia,
  type StepStatus,
  type StepView,
} from "../../domain/run";
import { auditIn } from "../audit";
import type { ApprovalClaim, RunRepository } from "../ports";
import { iso, isoOrNull } from "../time";

/*
 * The Runs' rows: `harness.runs`, `run_steps`, `findings` and `approvals`.
 * Every query names the Owner as well as the id, so nothing here reaches
 * another Workspace even when handed a wrong id. Status changes on a Run are
 * guarded on it still being active, so a Step that finishes after a Stop
 * cannot bring the Run back to life.
 *
 * The status, kind and jsonb columns are written only here, from the domain
 * types they are read back as.
 */

/** A Run with who started it. */
const runs = (db: Database) =>
  db
    .selectFrom("harness.runs as r")
    .innerJoin("harness.staff as s", "s.id", "r.started_by")
    .select([
      "r.id",
      "r.session_id",
      "r.pipeline_id",
      "r.workflow_run_id",
      "r.status",
      "r.input",
      "r.result",
      "r.rule_versions",
      "r.started_by",
      "s.name as started_by_name",
      "r.started_via",
      "r.error",
      "r.created_at",
      "r.updated_at",
      "r.finished_at",
    ]);

type RunSelected = InferResult<ReturnType<typeof runs>>[number];

/** A Run's row, its text and jsonb columns read as what this module writes into them. */
type RunRow = Omit<
  RunSelected,
  | "pipeline_id"
  | "status"
  | "input"
  | "result"
  | "rule_versions"
  | "started_via"
> & {
  pipeline_id: PipelineId;
  status: RunStatus;
  input: Record<string, unknown>;
  result: Record<string, unknown> | null;
  rule_versions: Record<string, number>;
  started_via: StartedVia;
};

const runRow = (row: RunSelected): RunRow => row as RunRow;

function summaryOf(row: RunRow): RunSummary {
  return {
    id: row.id,
    pipelineId: row.pipeline_id,
    sessionId: row.session_id,
    status: row.status,
    subject: subjectOf(row.pipeline_id, row.input ?? {}, row.result),
    startedBy: { id: row.started_by, name: row.started_by_name },
    startedVia: row.started_via,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    finishedAt: isoOrNull(row.finished_at),
  };
}

/** The Run's row with who started it, or null when it is not the Owner's. */
export async function runRowOf(
  db: Database,
  owner: Owner,
  runId: string,
): Promise<RunRow | null> {
  if (!isUuid(runId)) return null;
  const row = await runs(db)
    .where("r.owner", "=", owner)
    .where("r.id", "=", runId)
    .executeTakeFirst();
  return row ? runRow(row) : null;
}

export type { RunRow };

const FINDING_COLUMNS = [
  "id",
  "rule_id",
  "rule_version",
  "step_id",
  "met",
  "outcome",
  "summary",
  "compared",
  "created_at",
] as const;

type FindingRow = Pick<
  Row<"harness.findings">,
  (typeof FINDING_COLUMNS)[number]
>;

const findingOf = (row: FindingRow): Finding => ({
  id: row.id,
  ruleId: row.rule_id,
  ruleVersion: row.rule_version,
  stepId: row.step_id,
  met: row.met,
  outcome: row.outcome as Outcome,
  summary: row.summary,
  compared: (row.compared ?? {}) as Record<string, unknown>,
  createdAt: iso(row.created_at),
});

/** An Approval with who decided it. */
const approvals = (db: Database) =>
  db
    .selectFrom("harness.approvals as a")
    .leftJoin("harness.staff as s", "s.id", "a.decided_by")
    .select([
      "a.id",
      "a.run_id",
      "a.kind",
      "a.risk",
      "a.title",
      "a.draft",
      "a.status",
      "a.hook_token",
      "a.requested_at",
      "a.decided_by",
      "s.name as decided_by_name",
      "a.decided_at",
      "a.note",
    ]);

type ApprovalRow = InferResult<ReturnType<typeof approvals>>[number];

export const approvalOf = (row: ApprovalRow): ApprovalView => ({
  id: row.id,
  // Every Pipeline has one Approval Step, and it is called `approval`.
  stepId: "approval",
  kind: row.kind,
  risk: row.risk as ApprovalRisk,
  title: row.title,
  draft: row.draft as Draft,
  status: row.status as ApprovalStatus,
  requestedAt: iso(row.requested_at),
  decidedBy:
    row.decided_by && row.decided_by_name
      ? { id: row.decided_by, name: row.decided_by_name }
      : null,
  decidedAt: isoOrNull(row.decided_at),
  note: row.note,
});

type StepRow = Omit<Row<"harness.run_steps">, "owner" | "run_id">;

const usageOfRow = (row: StepRow): AuditUsage | null =>
  row.model
    ? {
        model: row.model,
        inputTokens: row.input_tokens ?? 0,
        outputTokens: row.output_tokens ?? 0,
        costUsd: row.cost_usd === null ? null : Number(row.cost_usd),
      }
    : null;

function draftsIn(output: unknown): Draft[] {
  if (!output || typeof output !== "object") return [];
  const drafts = (output as { drafts?: unknown }).drafts;
  return Array.isArray(drafts) ? (drafts as Draft[]) : [];
}

/** A Run with everything the Pipeline view draws, or null when it is not the Owner's. */
export async function loadRunView(
  owner: Owner,
  runId: string,
): Promise<RunView | null> {
  if (!isUuid(runId)) return null;
  const db = database();
  // Every read names the Owner, so the four start together: one round, not
  // the Run's row first and its parts after.
  const [row, steps, findings, approvalRows] = await Promise.all([
    runRowOf(db, owner, runId),
    db
      .selectFrom("harness.run_steps")
      .select([
        "step_id",
        "status",
        "started_at",
        "finished_at",
        "output",
        "error",
        "model",
        "input_tokens",
        "output_tokens",
        "cost_usd",
      ])
      .where("owner", "=", owner)
      .where("run_id", "=", runId)
      .execute(),
    db
      .selectFrom("harness.findings")
      .select(FINDING_COLUMNS)
      .where("owner", "=", owner)
      .where("run_id", "=", runId)
      .orderBy("created_at")
      .orderBy("rule_id")
      .execute(),
    approvals(db)
      .where("a.owner", "=", owner)
      .where("a.run_id", "=", runId)
      .orderBy("a.requested_at")
      .execute(),
  ]);
  if (!row) return null;
  const spec = pipelineOf(row.pipeline_id);
  const byId = new Map(steps.map((step) => [step.step_id, step]));
  const order = spec
    ? spec.steps.map((step) => step.id)
    : steps.map((step) => step.step_id);
  const stepViews: StepView[] = order.map((stepId) => {
    const step = byId.get(stepId);
    return {
      stepId,
      status: (step?.status ?? "pending") as StepStatus,
      startedAt: isoOrNull(step?.started_at ?? null),
      finishedAt: isoOrNull(step?.finished_at ?? null),
      output: step?.output ?? null,
      error: step?.error ?? null,
      usage: step ? usageOfRow(step) : null,
    };
  });
  return {
    ...summaryOf(row),
    input: row.input ?? {},
    result: row.result,
    error: row.error,
    ruleVersions: row.rule_versions ?? {},
    steps: stepViews,
    findings: findings.map(findingOf),
    approvals: approvalRows.map(approvalOf),
    drafts: stepViews.flatMap((step) => draftsIn(step.output)),
  };
}

/** The Workspace's Runs, newest first. */
export async function listRunSummaries(
  owner: Owner,
  filter: { sessionId?: string | null; limit?: number },
): Promise<RunSummary[]> {
  if (filter.sessionId && !isUuid(filter.sessionId)) return [];
  const limit = Math.max(
    1,
    Math.min(Math.trunc(filter.limit ?? 50) || 50, 200),
  );
  let query = runs(database()).where("r.owner", "=", owner);
  if (filter.sessionId)
    query = query.where("r.session_id", "=", filter.sessionId);
  const rows = await query
    .orderBy("r.created_at", "desc")
    .limit(limit)
    .execute();
  return rows.map((row) => summaryOf(runRow(row)));
}

// Writes ---------------------------------------------------------------------------------

/** Moves an active Run to a new status; does nothing once it has ended. Returns whether it moved. */
export async function setRunStatus(
  owner: Owner,
  runId: string,
  status: RunStatus,
  extra: {
    result?: Record<string, unknown> | null;
    error?: string | null;
  } = {},
): Promise<boolean> {
  const ending = !ACTIVE_RUN_STATUSES.includes(status);
  const rows = await database()
    .updateTable("harness.runs")
    .set((eb) => ({
      status,
      updated_at: sql<string>`now()`,
      ...(extra.result !== undefined
        ? {
            result: extra.result === null ? null : jsonb(extra.result as Json),
          }
        : {}),
      ...(extra.error !== undefined
        ? { error: extra.error?.slice(0, 1000) ?? null }
        : {}),
      finished_at: ending ? sql<string>`now()` : eb.ref("finished_at"),
    }))
    .where("owner", "=", owner)
    .where("id", "=", runId)
    .where("status", "in", ACTIVE_RUN_STATUSES)
    .returning("id")
    .execute();
  return rows.length > 0;
}

export async function markStepRunning(
  owner: Owner,
  runId: string,
  stepId: string,
) {
  await database()
    .insertInto("harness.run_steps")
    .values({
      run_id: runId,
      step_id: stepId,
      owner,
      status: "running",
      started_at: sql<string>`now()`,
    })
    .onConflict((oc) =>
      oc.columns(["run_id", "step_id"]).doUpdateSet({
        status: "running",
        started_at: sql<string>`now()`,
        finished_at: null,
        error: null,
      }),
    )
    .execute();
}

export async function markStepFinished(
  owner: Owner,
  runId: string,
  stepId: string,
  done: {
    status: "done" | "skipped" | "failed";
    output?: unknown;
    error?: string | null;
    usage?: AuditUsage | null;
  },
) {
  const usage = done.usage ?? null;
  await database()
    .insertInto("harness.run_steps")
    .values({
      run_id: runId,
      step_id: stepId,
      owner,
      status: done.status,
      started_at: sql<string>`now()`,
      finished_at: sql<string>`now()`,
      output: done.output === undefined ? null : jsonb(done.output as Json),
      error: done.error?.slice(0, 1000) ?? null,
      model: usage?.model ?? null,
      input_tokens: usage ? Math.round(usage.inputTokens) : null,
      output_tokens: usage ? Math.round(usage.outputTokens) : null,
      cost_usd: usage?.costUsd ?? null,
    })
    .onConflict((oc) =>
      oc.columns(["run_id", "step_id"]).doUpdateSet((eb) => ({
        status: eb.ref("excluded.status"),
        started_at: eb.fn.coalesce(
          "harness.run_steps.started_at",
          "excluded.started_at",
        ),
        finished_at: eb.ref("excluded.finished_at"),
        output: eb.ref("excluded.output"),
        error: eb.ref("excluded.error"),
        model: eb.ref("excluded.model"),
        input_tokens: eb.ref("excluded.input_tokens"),
        output_tokens: eb.ref("excluded.output_tokens"),
        cost_usd: eb.ref("excluded.cost_usd"),
      })),
    )
    .execute();
}

/**
 * Saves a Step's Findings. One per Rule per Run (`unique (run_id, rule_id)`):
 * a retried Step overwrites its own, so a retry never doubles them.
 */
export async function saveFindings(
  owner: Owner,
  runId: string,
  drafts: FindingDraft[],
): Promise<Finding[]> {
  if (drafts.length === 0) return [];
  const rows = await database()
    .insertInto("harness.findings")
    .values(
      drafts.map((finding) => ({
        run_id: runId,
        owner,
        rule_id: finding.ruleId,
        rule_version: finding.ruleVersion,
        step_id: finding.stepId,
        met: finding.met,
        outcome: finding.outcome,
        summary: finding.summary.slice(0, 2000),
        compared: jsonb(finding.compared as Json),
      })),
    )
    .onConflict((oc) =>
      oc.columns(["run_id", "rule_id"]).doUpdateSet((eb) => ({
        rule_version: eb.ref("excluded.rule_version"),
        step_id: eb.ref("excluded.step_id"),
        met: eb.ref("excluded.met"),
        outcome: eb.ref("excluded.outcome"),
        summary: eb.ref("excluded.summary"),
        compared: eb.ref("excluded.compared"),
      })),
    )
    .returning(FINDING_COLUMNS)
    .execute();
  const order = new Map(
    drafts.map((finding, index) => [finding.ruleId, index]),
  );
  return rows
    .map(findingOf)
    .sort((a, b) => (order.get(a.ruleId) ?? 0) - (order.get(b.ruleId) ?? 0));
}

/** Opens the Approval a Run waits on. A retried Step finds the one it already opened. */
export async function openApproval(
  owner: Owner,
  runId: string,
  input: {
    kind: string;
    risk: ApprovalRisk;
    title: string;
    draft: Draft;
    hookToken: string;
  },
): Promise<ApprovalView> {
  const db = database();
  const existing = await db
    .selectFrom("harness.approvals")
    .select("id")
    .where("owner", "=", owner)
    .where("run_id", "=", runId)
    .where("hook_token", "=", input.hookToken)
    .executeTakeFirst();
  if (!existing) {
    await db
      .insertInto("harness.approvals")
      .values({
        run_id: runId,
        owner,
        kind: input.kind,
        risk: input.risk,
        title: input.title.slice(0, 300),
        draft: jsonb(input.draft as Json),
        hook_token: input.hookToken,
      })
      .execute();
  }
  const approval = await approvalByToken(owner, runId, input.hookToken);
  if (!approval) throw new Error("The Approval was not saved");
  return approval;
}

export async function approvalByToken(
  owner: Owner,
  runId: string,
  hookToken: string,
): Promise<ApprovalView | null> {
  const row = await approvals(database())
    .where("a.owner", "=", owner)
    .where("a.run_id", "=", runId)
    .where("a.hook_token", "=", hookToken)
    .executeTakeFirst();
  return row ? approvalOf(row) : null;
}

/** Marks a pending Approval expired. Returns false when a person decided it first. */
export async function expireApproval(
  owner: Owner,
  approvalId: string,
): Promise<boolean> {
  const rows = await database()
    .updateTable("harness.approvals")
    .set({ status: "expired" })
    .where("owner", "=", owner)
    .where("id", "=", approvalId)
    .where("status", "=", "pending")
    .returning("id")
    .execute();
  return rows.length > 0;
}

/** Expires every pending Approval of a Run: a stopped Run can no longer be approved. */
export async function expireRunApprovals(
  db: Database,
  owner: Owner,
  runId: string,
) {
  await db
    .updateTable("harness.approvals")
    .set({ status: "expired" })
    .where("owner", "=", owner)
    .where("run_id", "=", runId)
    .where("status", "=", "pending")
    .execute();
}

export type { ApprovalRow };

// The Runs service's repository --------------------------------------------------------

/** A Run still `queued` or `running` this long after its last change has lost its workflow. */
const STALE_RUNNING = "1 hour";
/** A Run waiting this long has outlived its Approval's wait (24 hours). */
const STALE_WAITING = "25 hours";

const quietFor = (interval: string) =>
  sql<string>`now() - ${interval}::interval`;

/**
 * A Run that still holds one of the Workspace's places: active and not
 * stale. One predicate for the check before the hourly unit is taken and the
 * count under the lock, so a Workspace refused under the lock was refused
 * before spending a unit too.
 */
const holdsPlace = (eb: ExpressionBuilder<DB, "harness.runs">) =>
  eb.and([
    eb("status", "in", ACTIVE_RUN_STATUSES),
    eb.not(
      eb.and([
        eb("status", "in", ["queued", "running"]),
        eb("updated_at", "<", quietFor(STALE_RUNNING)),
      ]),
    ),
    eb.not(
      eb.and([
        eb("status", "=", "waiting_approval"),
        eb("updated_at", "<", quietFor(STALE_WAITING)),
      ]),
    ),
  ]);

/**
 * The escape hatch for Runs whose workflow died: a Run that went quiet past
 * its limit is closed, so it cannot hold a place forever. A swept Run that
 * was waiting for an Approval has that Approval expired too, so nobody can
 * decide a Draft whose Run is over.
 */
async function sweepStaleRuns(tx: Database, owner: Owner): Promise<void> {
  await tx
    .updateTable("harness.runs")
    .set({
      status: "failed",
      error: "The Run lost its workflow.",
      finished_at: sql<string>`now()`,
      updated_at: sql<string>`now()`,
    })
    .where("owner", "=", owner)
    .where("status", "in", ["queued", "running"])
    .where("updated_at", "<", quietFor(STALE_RUNNING))
    .execute();
  await tx
    .with("waited", (db) =>
      db
        .updateTable("harness.runs")
        .set({
          status: "stopped",
          error: "The Approval was not decided in time.",
          finished_at: sql<string>`now()`,
          updated_at: sql<string>`now()`,
        })
        .where("owner", "=", owner)
        .where("status", "=", "waiting_approval")
        .where("updated_at", "<", quietFor(STALE_WAITING))
        .returning("id"),
    )
    .updateTable("harness.approvals")
    .set({ status: "expired" })
    .where("owner", "=", owner)
    .where("status", "=", "pending")
    .where((eb) =>
      eb("run_id", "in", eb.selectFrom("waited").select("waited.id")),
    )
    .execute();
}

/** An Approval with its Run's facts, for a decision. */
const claims = (db: Database) =>
  db
    .selectFrom("harness.approvals as a")
    .innerJoin("harness.runs as r", (join) =>
      join.onRef("r.id", "=", "a.run_id").onRef("r.owner", "=", "a.owner"),
    )
    .select([
      "a.id",
      "a.run_id",
      "a.risk",
      "a.status",
      "a.hook_token",
      "a.title",
      "a.kind",
      "r.started_by",
      "r.session_id",
      "r.status as run_status",
      "r.workflow_run_id",
    ]);

const claimOf = (
  row: InferResult<ReturnType<typeof claims>>[number],
): ApprovalClaim => ({
  id: row.id,
  runId: row.run_id,
  risk: row.risk as ApprovalRisk,
  status: row.status,
  hookToken: row.hook_token,
  title: row.title,
  kind: row.kind,
  startedBy: row.started_by,
  sessionId: row.session_id,
  runStatus: row.run_status as RunStatus,
  workflowRunId: row.workflow_run_id,
});

export const runRepository: RunRepository = {
  async busy(owner) {
    const row = await database()
      .selectFrom("harness.runs")
      .select(sql<number>`count(*)::int`.as("busy"))
      .where("owner", "=", owner)
      .where(holdsPlace)
      .executeTakeFirst();
    return row?.busy ?? 0;
  },

  async insert(input) {
    const { owner } = input;
    return database()
      .transaction()
      .execute(async (tx) => {
        // One Run starts at a time per Workspace, so two cannot both take the last place.
        await sql`select pg_advisory_xact_lock(hashtext(${`harness-runs:${owner}`}))`.execute(
          tx,
        );
        await sweepStaleRuns(tx, owner);
        const counted = await tx
          .selectFrom("harness.runs")
          .select(sql<number>`count(*)::int`.as("active"))
          .where("owner", "=", owner)
          .where(holdsPlace)
          .executeTakeFirst();
        const active = counted?.active ?? 0;
        if (active >= input.max) return { busy: active };
        const row = await tx
          .insertInto("harness.runs")
          .values({
            owner,
            session_id: input.sessionId,
            pipeline_id: input.pipelineId,
            status: "queued",
            input: jsonb(input.input as Json),
            rule_versions: jsonb(input.ruleVersions),
            started_by: input.startedBy,
            started_via: input.via,
          })
          .returning("id")
          .executeTakeFirst();
        if (!row) throw new Error("The Run was not saved");
        await tx
          .insertInto("harness.run_steps")
          .values(
            input.stepIds.map((stepId) => ({
              run_id: row.id,
              step_id: stepId,
              owner,
              status: "pending",
            })),
          )
          .execute();
        // In the same transaction: no Run starts (and spends) without its event.
        await auditIn(tx, input.event(row.id));
        return { runId: row.id };
      });
  },

  async setWorkflow(owner, runId, workflowRunId) {
    await database()
      .updateTable("harness.runs")
      .set({ workflow_run_id: workflowRunId })
      .where("owner", "=", owner)
      .where("id", "=", runId)
      .execute();
  },

  setStatus: (owner, runId, status, extra) =>
    setRunStatus(owner, runId, status, extra),
  row: (owner, runId) => runRowOf(database(), owner, runId),
  view: loadRunView,
  list: listRunSummaries,

  async markStopped(owner, runId, error) {
    await database()
      .transaction()
      .execute(async (tx) => {
        await tx
          .updateTable("harness.runs")
          .set((eb) => ({
            status: "stopped",
            finished_at: sql<string>`now()`,
            updated_at: sql<string>`now()`,
            error: eb.fn.coalesce("error", eb.val(error)),
          }))
          .where("owner", "=", owner)
          .where("id", "=", runId)
          .where("status", "in", ACTIVE_RUN_STATUSES)
          .execute();
        await tx
          .updateTable("harness.run_steps")
          .set({ status: "skipped", finished_at: sql<string>`now()` })
          .where("owner", "=", owner)
          .where("run_id", "=", runId)
          .where("status", "=", "running")
          .execute();
        await expireRunApprovals(tx, owner, runId);
      });
  },

  async decide(owner, approvalId, decide) {
    if (!isUuid(approvalId)) {
      decide(null);
      throw new Error("A missing Approval was not refused.");
    }
    return database()
      .transaction()
      .execute(async (tx) => {
        const row = await claims(tx)
          .where("a.owner", "=", owner)
          .where("a.id", "=", approvalId)
          .forUpdate("a")
          .executeTakeFirst();
        const claim = row ? claimOf(row) : null;
        const decision = decide(claim);
        if (!claim) throw new Error("A missing Approval was not refused.");
        // Claimed in the update too, so a double click decides once.
        const updated = await tx
          .updateTable("harness.approvals")
          .set({
            status: decision.status,
            decided_by: decision.decidedBy,
            decided_at: sql<string>`now()`,
            note: decision.note,
          })
          .where("owner", "=", owner)
          .where("id", "=", claim.id)
          .where("status", "=", "pending")
          .returning("id")
          .execute();
        if (updated.length === 0) return { claim, applied: false };
        await auditIn(tx, decision.event);
        return { claim, applied: true };
      });
  },
};
