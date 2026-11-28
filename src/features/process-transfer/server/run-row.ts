import type { Row } from "@/db";
import type { ModelCall, ModelChoice } from "../domain/models";
import type { Process, Watch } from "../domain/process";
import type { CheckResult, ReviewFinding, Rule } from "../domain/rules";
import type {
  Approval,
  DeckRound,
  RunLog,
  RunSource,
  RunStatus,
  RunView,
  StageState,
} from "../domain/run";

/*
 * The shape of a `process_transfer.runs` row as the repository reads it, and
 * how it becomes the `RunView` the screen shows. Plain types and a mapping,
 * so the services and their tests use them without a database.
 */

/**
 * A `process_transfer.runs` row, its constrained words and jsonb columns
 * narrowed to what this feature writes into them. Timestamps are ISO strings
 * (`2026-11-27T10:00:00.123456+00:00`), as the typed client reads them.
 */
export type RunRow = Omit<Row<"process_transfer.runs">, keyof RunJson> &
  RunJson;

type RunJson = {
  source_kind: "sample" | "upload";
  status: RunStatus;
  stages: StageState[];
  watch: Watch | null;
  process: Process | null;
  process_checks: CheckResult[];
  process_findings: ReviewFinding[];
  rounds: DeckRound[];
  approval: Approval | null;
  /** The grounding Check as Verify computed it; kept for every later Redo. */
  grounding: CheckResult | null;
  rules: Rule[];
  models: ModelChoice;
  logs: RunLog[];
};

/** What the one-active-Run gate needs of a Run still going: never its jsonb columns. */
export type ActiveRun = Pick<RunRow, "id" | "title" | "started_at">;

export type SettingsRow = Pick<
  Row<"process_transfer.settings">,
  "owner" | "rule_overrides" | "models" | "version"
>;

/** A timestamp as Handover's answers carry it: `toISOString()`'s UTC form with a `Z`. */
export const iso = (value: string): string => new Date(value).toISOString();

export function sourceOf(
  row: Pick<RunRow, "source_kind" | "sample_slug" | "recording_name">,
): RunSource {
  return row.source_kind === "sample"
    ? { kind: "sample", slug: row.sample_slug ?? "" }
    : { kind: "upload", name: row.recording_name ?? "Recording" };
}

export function toRunView(
  row: RunRow,
  calls: ModelCall[],
  videoUrl: string | null,
): RunView {
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    source: sourceOf(row),
    videoUrl,
    createdAt: iso(row.created_at),
    completedAt: row.completed_at === null ? null : iso(row.completed_at),
    stages: row.stages,
    watch: row.watch,
    process: row.process,
    processChecks: row.process_checks,
    processFindings: row.process_findings,
    rounds: row.rounds,
    approval: row.approval,
    calls,
    costUsd: Number(row.cost_usd),
    rules: row.rules,
    rulesVersion: row.rules_version,
    models: row.models,
    logs: row.logs,
    error: row.error,
  };
}
