import "server-only";
import type { UpdateObject } from "kysely";
import { type DB, database, jsonb, sql } from "@/db";
import type { Json } from "@/db/types.generated";
import type { Owner } from "@/features/access/domain/owner";
import type { ModelCall, ModelChoice } from "../domain/models";
import type { CheckResult, Rule } from "../domain/rules";
import type {
  Approval,
  AuditAction,
  AuditEvent,
  RunLog,
  RunPatch,
  RunStatus,
  RunSummary,
  StageState,
} from "../domain/run";
import {
  type ActiveRun,
  iso,
  type RunRow,
  type SettingsRow,
  sourceOf,
} from "./run-row";

export type { ActiveRun, RunRow, SettingsRow };

/*
 * Every list and every load by id here takes the Owner and filters on it in
 * SQL. The only reads without an Owner are the pipeline's own (`pipeline*`),
 * which take a Run id the server wrote into the workflow's input itself.
 */

/** Logs kept on a Run's row; the stream has them all. */
const MAX_LOGS = 300;

/** App data as a `jsonb` value: JSON-serialisable by construction. */
const json = (value: unknown) => jsonb(value as Json);

/** The columns that say a Run is still going. */
const GOING = ["queued", "running"] as const;

// Runs -------------------------------------------------------------------------

export async function createRun(input: {
  owner: Owner;
  visitorHash: string;
  source:
    | { kind: "sample"; slug: string }
    | { kind: "upload"; path: string; name: string; type: string };
  title: string;
  stages: StageState[];
  rules: Rule[];
  rulesVersion: number;
  models: ModelChoice;
}): Promise<string> {
  const { source } = input;
  const row = await database()
    .insertInto("process_transfer.runs")
    .values({
      owner: input.owner,
      visitor_hash: input.visitorHash,
      source_kind: source.kind,
      sample_slug: source.kind === "sample" ? source.slug : null,
      recording_path: source.kind === "upload" ? source.path : null,
      recording_name: source.kind === "upload" ? source.name : null,
      recording_type: source.kind === "upload" ? source.type : null,
      title: input.title,
      stages: json(input.stages),
      rules: json(input.rules),
      rules_version: input.rulesVersion,
      models: json(input.models),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One of the Owner's Runs, or null. An id that is not a uuid is simply not found. */
export async function ownedRun(
  owner: Owner,
  id: string,
): Promise<RunRow | null> {
  if (typeof id !== "string" || !UUID.test(id)) return null;
  const row = await database()
    .selectFrom("process_transfer.runs")
    .selectAll()
    .where("id", "=", id)
    .where("owner", "=", owner)
    .executeTakeFirst();
  // The jsonb columns hold what this module wrote: RunRow's shapes.
  return (row as RunRow | undefined) ?? null;
}

/** The pipeline's own read of the Run it is working on. */
export async function pipelineRun(id: string): Promise<RunRow | null> {
  const row = await database()
    .selectFrom("process_transfer.runs")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirst();
  return (row as RunRow | undefined) ?? null;
}

/** The Run's status as this generation of its pipeline sees it: null once a Redo has replaced it. */
export async function pipelineStatus(
  id: string,
  generation: number,
): Promise<RunStatus | null> {
  const row = await database()
    .selectFrom("process_transfer.runs")
    .select("status")
    .where("id", "=", id)
    .where("redos", "=", generation)
    .executeTakeFirst();
  // Written only from RunStatus.
  return (row?.status as RunStatus | undefined) ?? null;
}

/** Starts a generation of the pipeline: false when the Run was stopped or redone meanwhile. */
export async function claimRun(id: string, generation: number) {
  const rows = await database()
    .updateTable("process_transfer.runs")
    .set({ status: "running" })
    .where("id", "=", id)
    .where("redos", "=", generation)
    .where("status", "in", GOING)
    .returning("id")
    .execute();
  return rows.length > 0;
}

/** The unique index that keeps one active Run per Owner was hit. */
export function isActiveRunConflict(error: unknown) {
  const pg = error as { code?: string; constraint_name?: string } | null;
  return pg?.code === "23505" && pg.constraint_name === "runs_one_active_idx";
}

export async function listRuns(
  owner: Owner,
  limit = 50,
): Promise<RunSummary[]> {
  const rows = await database()
    .selectFrom("process_transfer.runs")
    .select((eb) => [
      "id",
      "title",
      "status",
      "source_kind",
      "sample_slug",
      "recording_name",
      "created_at",
      "cost_usd",
      sql<number | null>`case when ${eb.ref("process")} is null then null
        else jsonb_array_length(${eb.ref("process")} -> 'steps') end`.as(
        "steps",
      ),
      sql<
        number | null
      >`case when jsonb_array_length(${eb.ref("rounds")}) = 0 then null
        else jsonb_array_length(${eb.ref("rounds")} -> -1 -> 'deck' -> 'slides') end`.as(
        "slides",
      ),
      sql<string | null>`${eb.ref("approval")} ->> 'status'`.as(
        "approval_status",
      ),
    ])
    .where("owner", "=", owner)
    .orderBy("created_at", "desc")
    .limit(limit)
    .execute();
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    // Written only from RunStatus, the source kinds and Approval.
    status: row.status as RunStatus,
    source: sourceOf(
      row as Pick<RunRow, "source_kind" | "sample_slug" | "recording_name">,
    ),
    createdAt: iso(row.created_at),
    costUsd: Number(row.cost_usd),
    steps: row.steps,
    slides: row.slides,
    approval: row.approval_status as Approval["status"] | null,
  }));
}

export async function activeRuns(owner: Owner): Promise<ActiveRun[]> {
  return database()
    .selectFrom("process_transfer.runs")
    .select(["id", "title", "started_at"])
    .where("owner", "=", owner)
    .where("status", "in", GOING)
    .orderBy("created_at", "desc")
    .execute();
}

/** What an update of a Run sets: values, or expressions (`jsonb(...)`). */
type RunUpdate = UpdateObject<DB, "process_transfer.runs">;

const PATCH_COLUMNS = {
  title: "title",
  status: "status",
  stages: "stages",
  watch: "watch",
  process: "process",
  processChecks: "process_checks",
  processFindings: "process_findings",
  rounds: "rounds",
  approval: "approval",
  completedAt: "completed_at",
  error: "error",
} as const satisfies Partial<Record<keyof RunPatch, keyof RunUpdate>>;

const JSON_COLUMNS = new Set<string>([
  "stages",
  "watch",
  "process",
  "process_checks",
  "process_findings",
  "rounds",
  "approval",
]);

/**
 * Writes a patch the workflow streamed onto the row, with any columns only
 * the row keeps (`rowOnly`). Cost is not taken from the patch: it is added
 * up in SQL as each call is recorded. Returns false, having written nothing,
 * when the Run is no longer going or a Redo replaced this generation.
 */
export async function patchRun(
  id: string,
  generation: number,
  patch: RunPatch,
  rowOnly: { grounding?: CheckResult | null } = {},
): Promise<boolean> {
  const row: Record<string, unknown> = {};
  if ("grounding" in rowOnly) {
    row.grounding = rowOnly.grounding ? json(rowOnly.grounding) : null;
  }
  for (const [key, column] of Object.entries(PATCH_COLUMNS)) {
    if (!(key in patch)) continue;
    // A key given as undefined writes null, as the pool's `undefined: null` did.
    const value = patch[key as keyof RunPatch] ?? null;
    row[column] =
      JSON_COLUMNS.has(column) && value !== null ? json(value) : value;
  }
  if (Object.keys(row).length === 0) {
    // Nothing to write (a log line, a cost): still answer whether this pass
    // owns a going Run, so a stale step's lines reach neither row nor stream.
    const going = await database()
      .selectFrom("process_transfer.runs")
      .select(sql<number>`1`.as("one"))
      .where("id", "=", id)
      .where("redos", "=", generation)
      .where("status", "in", GOING)
      .execute();
    return going.length > 0;
  }
  // One statement, applied only while this pass still owns a going Run: a
  // Stop, a stale-run failure or a Redo in between makes it a no-op.
  const applied = await database()
    .updateTable("process_transfer.runs")
    // Keys from PATCH_COLUMNS and `grounding` only, never the caller's.
    .set(row as RunUpdate)
    .where("id", "=", id)
    .where("redos", "=", generation)
    .where("status", "in", GOING)
    .returning("id")
    .execute();
  return applied.length > 0;
}

/** Fields only the server sets: never from a stream. */
export async function setRunFields(
  id: string,
  fields: Partial<
    Pick<RunRow, "workflow_run_id" | "status" | "error" | "completed_at">
  >,
) {
  const values: RunUpdate = {};
  // A key given as undefined writes null, as the pool's `undefined: null` did.
  if ("workflow_run_id" in fields)
    values.workflow_run_id = fields.workflow_run_id ?? null;
  if ("status" in fields && fields.status !== undefined)
    values.status = fields.status;
  if ("error" in fields) values.error = fields.error ?? null;
  if ("completed_at" in fields)
    values.completed_at = fields.completed_at ?? null;
  if (Object.keys(values).length === 0) return;
  // Only a Run that is still going: a Stop that got there first stands.
  await database()
    .updateTable("process_transfer.runs")
    .set(values)
    .where("id", "=", id)
    .where("status", "in", GOING)
    .execute();
}

/**
 * Ends a Run that is still going, whatever else happened to it: stopped by
 * the person, or failed when its pipeline stopped responding. A stage that
 * was running is marked failed with the reason, the rest skipped. Returns
 * the row as it now is, or null when it was not going.
 */
export async function markStopped(
  id: string,
  owner: Owner,
  reason = "Stopped by the person.",
  status: "stopped" | "failed" = "stopped",
): Promise<RunRow | null> {
  const row = await database()
    .updateTable("process_transfer.runs")
    .set((eb) => ({
      status,
      completed_at: sql<string>`coalesce(${eb.ref("completed_at")}, now())`,
      error: sql<string>`coalesce(${eb.ref("error")}, ${reason})`,
      stages: sql<Json>`coalesce((
        select jsonb_agg(
          case
            when stage ->> 'status' = 'running' then stage
              || jsonb_build_object('status', 'failed', 'summary', ${reason}::text)
            when stage ->> 'status' = 'pending' then stage
              || '{"status": "skipped"}'::jsonb
            else stage end
          order by position)
        from jsonb_array_elements(${eb.ref("stages")}) with ordinality as s(stage, position)
      ), ${eb.ref("stages")})`,
    }))
    .where("id", "=", id)
    .where("owner", "=", owner)
    .where("status", "in", GOING)
    .returningAll()
    .executeTakeFirst();
  return (row as RunRow | undefined) ?? null;
}

/**
 * Puts a finished Run back to Design for a Redo, under new Rules and models.
 * Only a Run whose Process was verified qualifies. Returns the new
 * generation (the Run's `redos`), or null when the Run did not qualify.
 */
export async function resetForRedo(input: {
  id: string;
  owner: Owner;
  stages: StageState[];
  rules: Rule[];
  rulesVersion: number;
  models: ModelChoice;
}): Promise<number | null> {
  const row = await database()
    .updateTable("process_transfer.runs")
    .set((eb) => ({
      status: "queued",
      rounds: sql<Json>`'[]'::jsonb`,
      approval: null,
      completed_at: null,
      error: null,
      workflow_run_id: null,
      stages: json(input.stages),
      rules: json(input.rules),
      rules_version: input.rulesVersion,
      models: json(input.models),
      redos: eb("redos", "+", 1),
      started_at: sql<string>`now()`,
    }))
    .where("id", "=", input.id)
    .where("owner", "=", input.owner)
    .where("status", "in", ["completed", "failed", "stopped"])
    .where("process", "is not", null)
    .where(
      (eb) => sql<boolean>`exists (
        select 1 from jsonb_array_elements(${eb.ref("stages")}) as s(stage)
        where stage ->> 'id' = 'verify' and stage ->> 'status' = 'done'
      )`,
    )
    .returning("redos")
    .executeTakeFirst();
  return row?.redos ?? null;
}

export async function appendLogs(
  id: string,
  generation: number,
  logs: RunLog[],
) {
  if (logs.length === 0) return;
  await database()
    .updateTable("process_transfer.runs")
    .set((eb) => ({
      logs: sql<Json>`(
        select coalesce(jsonb_agg(entry order by position), '[]'::jsonb)
        from jsonb_array_elements(${eb.ref("logs")} || ${json(logs)}) with ordinality as t(entry, position)
        where position > jsonb_array_length(${eb.ref("logs")} || ${json(logs)}) - ${MAX_LOGS}
      )`,
    }))
    .where("id", "=", id)
    .where("redos", "=", generation)
    .execute();
}

// Model calls --------------------------------------------------------------------

/**
 * Records a call and adds its cost to the Run, whatever state the Run is in:
 * a call that returns after a Stop or a Redo was still paid for. Returns the
 * Run's new total.
 */
export async function recordModelCall(
  runId: string,
  call: Omit<ModelCall, "id" | "at">,
): Promise<{ call: ModelCall; runCostUsd: number }> {
  const row = await database()
    .insertInto("process_transfer.model_calls")
    .values({
      run_id: runId,
      purpose: call.purpose,
      label: call.label,
      model: call.model,
      input_tokens: call.inputTokens,
      output_tokens: call.outputTokens,
      cost_usd: call.costUsd,
      ms: call.ms,
      generation: call.generation ?? 0,
    })
    .returning(["id", "created_at"])
    .executeTakeFirstOrThrow();
  const run = await database()
    .updateTable("process_transfer.runs")
    // numeric: sent as text, as the pool sent a number.
    .set((eb) => ({ cost_usd: eb("cost_usd", "+", String(call.costUsd)) }))
    .where("id", "=", runId)
    .returning("cost_usd")
    .executeTakeFirst();
  return {
    call: { ...call, id: row.id, at: iso(row.created_at) },
    runCostUsd: Number(run?.cost_usd ?? 0),
  };
}

/**
 * One of the Owner's Runs with its model calls, in one statement (the calls
 * as a json array, ordered as they were made), or null.
 */
export async function ownedRunWithCalls(
  owner: Owner,
  id: string,
): Promise<{ row: RunRow; calls: ModelCall[] } | null> {
  if (typeof id !== "string" || !UUID.test(id)) return null;
  const found = await database()
    .selectFrom("process_transfer.runs as r")
    .selectAll("r")
    .select((eb) =>
      // Each call in ModelCall's shape: cost as a number, `at` as toISOString() writes it.
      sql<ModelCall[]>`coalesce((
        select json_agg(json_build_object(
          'id', c.id, 'purpose', c.purpose, 'label', c.label, 'model', c.model,
          'inputTokens', c.input_tokens, 'outputTokens', c.output_tokens,
          'costUsd', c.cost_usd::float8, 'ms', c.ms, 'generation', c.generation,
          'at', to_char(c.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ) order by c.created_at, c.id)
        from process_transfer.model_calls c where c.run_id = ${eb.ref("r.id")}
      ), '[]'::json)`.as("calls"),
    )
    .where("r.id", "=", id)
    .where("r.owner", "=", owner)
    .executeTakeFirst();
  if (!found) return null;
  const { calls, ...row } = found;
  return { row: row as RunRow, calls };
}

/** What the caps on paid work count, in one statement (`WorkCounts` without the active Run). */
export async function workTotals(
  owner: Owner,
  visitorHash: string,
): Promise<{
  ownerSpentToday: number;
  visitorStartsLastHour: number;
  startsToday: number;
}> {
  const dayAgo = sql<string>`now() - interval '1 day'`;
  const row = await database()
    .selectFrom("process_transfer.audit_events")
    .select((eb) => [
      eb
        .selectFrom("process_transfer.model_calls as c")
        .innerJoin("process_transfer.runs as r", "r.id", "c.run_id")
        .select((inner) => inner.fn.sum<string | null>("c.cost_usd").as("sum"))
        .where("r.owner", "=", owner)
        .where("c.created_at", ">", dayAgo)
        .as("spent"),
      eb
        .cast<number>(
          eb.fn
            .countAll()
            .filterWhere((filter) =>
              filter.and([
                filter("visitor_hash", "=", visitorHash),
                filter(
                  "created_at",
                  ">",
                  sql<string>`now() - interval '1 hour'`,
                ),
              ]),
            ),
          "integer",
        )
        .as("visitor_hour"),
      eb.cast<number>(eb.fn.countAll(), "integer").as("day"),
    ])
    .where("action", "in", ["run.started", "deck.redone"])
    .where("created_at", ">", dayAgo)
    .executeTakeFirst();
  return {
    ownerSpentToday: Number(row?.spent ?? 0),
    visitorStartsLastHour: row?.visitor_hour ?? 0,
    startsToday: row?.day ?? 0,
  };
}

// Settings ---------------------------------------------------------------------

const SETTINGS_COLUMNS = [
  "owner",
  "rule_overrides",
  "models",
  "version",
] as const;

export async function settingsOf(owner: Owner): Promise<SettingsRow | null> {
  const row = await database()
    .selectFrom("process_transfer.settings")
    .select(SETTINGS_COLUMNS)
    .where("owner", "=", owner)
    .executeTakeFirst();
  return row ?? null;
}

/** Saves an Owner's settings and bumps their version. */
export async function saveSettings(
  owner: Owner,
  input: { ruleOverrides?: unknown; models?: unknown },
): Promise<SettingsRow> {
  const given = (value: unknown) =>
    value === undefined ? sql<Json>`null::jsonb` : json(value);
  const overrides = given(input.ruleOverrides);
  const models = given(input.models);
  return database()
    .insertInto("process_transfer.settings")
    .values({
      owner,
      rule_overrides: sql<Json>`coalesce(${overrides}, '{}'::jsonb)`,
      models: sql<Json>`coalesce(${models}, '{}'::jsonb)`,
      version: 1,
    })
    .onConflict((conflict) =>
      conflict.column("owner").doUpdateSet((eb) => ({
        rule_overrides: sql<Json>`coalesce(${overrides}, ${eb.ref("process_transfer.settings.rule_overrides")})`,
        models: sql<Json>`coalesce(${models}, ${eb.ref("process_transfer.settings.models")})`,
        version: eb("process_transfer.settings.version", "+", 1),
        updated_at: sql<string>`now()`,
      })),
    )
    .returning(SETTINGS_COLUMNS)
    .executeTakeFirstOrThrow();
}

/**
 * Changes an Owner's Rule overrides in one transaction, with the row locked:
 * two Rules saved at the same moment each see the other's change instead of
 * the later one writing the whole map back without it.
 */
export async function editRuleOverrides(
  owner: Owner,
  edit: (current: unknown) => unknown,
): Promise<{ before: SettingsRow; after: SettingsRow }> {
  return database()
    .transaction()
    .execute(async (tx) => {
      await tx
        .insertInto("process_transfer.settings")
        .values({
          owner,
          rule_overrides: sql<Json>`'{}'::jsonb`,
          models: sql<Json>`'{}'::jsonb`,
          version: 0,
        })
        .onConflict((conflict) => conflict.column("owner").doNothing())
        .execute();
      const before = await tx
        .selectFrom("process_transfer.settings")
        .select(SETTINGS_COLUMNS)
        .where("owner", "=", owner)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const after = await tx
        .updateTable("process_transfer.settings")
        .set((eb) => ({
          rule_overrides: json(edit(before.rule_overrides)),
          version: eb("version", "+", 1),
          updated_at: sql<string>`now()`,
        }))
        .where("owner", "=", owner)
        .returning(SETTINGS_COLUMNS)
        .executeTakeFirstOrThrow();
      return { before, after };
    });
}

// Audit ------------------------------------------------------------------------

export async function insertAudit(input: {
  owner: string;
  actor: AuditEvent["actor"];
  action: AuditAction;
  runId: string | null;
  summary: string;
  detail?: Record<string, unknown>;
  visitorHash?: string | null;
}) {
  await database()
    .insertInto("process_transfer.audit_events")
    .values({
      owner: input.owner,
      actor: input.actor,
      action: input.action,
      run_id: input.runId,
      summary: input.summary.slice(0, 500),
      detail: json(input.detail ?? {}),
      visitor_hash: input.visitorHash ?? null,
    })
    .execute();
}

export async function listAuditEvents(
  owner: Owner,
  options: { before?: number; runId?: string; limit: number },
): Promise<AuditEvent[]> {
  let query = database()
    .selectFrom("process_transfer.audit_events")
    .select([
      "id",
      "created_at",
      "actor",
      "action",
      "run_id",
      "summary",
      "detail",
    ])
    .where("owner", "=", owner);
  if (options.before) query = query.where("id", "<", options.before);
  if (options.runId) query = query.where("run_id", "=", options.runId);
  const rows = await query.orderBy("id", "desc").limit(options.limit).execute();
  return rows.map((row) => ({
    id: row.id,
    at: iso(row.created_at),
    // Written only by insertAudit, from AuditEvent's words and a detail object.
    actor: row.actor as AuditEvent["actor"],
    action: row.action as AuditAction,
    runId: row.run_id,
    summary: row.summary,
    detail: row.detail as Record<string, unknown>,
  }));
}
