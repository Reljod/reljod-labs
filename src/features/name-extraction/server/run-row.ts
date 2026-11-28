/**
 * The stored shapes of a Run, an Upload and an event, and what is worked out
 * from a row. Pure, so the services and their tests use them without the
 * database.
 */
import type { Row } from "@/db";
import type { Owner } from "@/features/access/domain/owner";
import {
  DEFAULT_MODELS,
  type DocumentSource,
  type ExtractedName,
  type ModelChoice,
  modelChoiceSchema,
  type Rulebook,
  type RunEvent,
  type RunStatus,
  type RunSummary,
  type Score,
  type StopReason,
} from "../domain/contract";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: unknown): value is string =>
  typeof value === "string" && UUID.test(value);

/**
 * A Run as stored: the columns of `name_extraction.runs`, with its jsonb and
 * text columns in the shapes this feature writes (`toSummary` re-checks the
 * Models; the rest is only ever written by this repository).
 * `gate_passed` is the Done gate's verdict at the end (null when ended
 * outside the workflow); `stopped_by` why the harness wound a completed Run
 * up early, if it did.
 */
export type RunRow = Omit<
  Row<"name_extraction.runs">,
  | "owner"
  | "source"
  | "status"
  | "models"
  | "rulebook"
  | "cost_usd"
  | "names"
  | "score"
  | "stopped_by"
> & {
  owner: Owner;
  source: DocumentSource;
  status: RunStatus;
  models: ModelChoice;
  rulebook: Rulebook;
  /** numeric: read as a string, written as a number. */
  cost_usd: string | number;
  names: ExtractedName[];
  score: Score | null;
  stopped_by: StopReason | null;
};

export type UploadRow = Omit<Row<"name_extraction.uploads">, "owner"> & {
  owner: Owner;
};

/** An Audit trail event with its seq: the cursor a stream resumes from. */
export type StoredEvent = RunEvent & { seq: number };

export function isOver(status: RunStatus) {
  return status === "completed" || status === "failed" || status === "stopped";
}

export function toSummary(row: RunRow): RunSummary {
  const models = modelChoiceSchema.safeParse(row.models);
  return {
    id: row.id,
    title: row.title,
    pages: row.pages,
    source: row.source,
    status: row.status,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    models: models.success ? models.data : DEFAULT_MODELS,
    rulebookVersion: row.rulebook_version,
    costUsd: Number(row.cost_usd) || 0,
    names: Array.isArray(row.names) ? row.names.length : 0,
    score: row.score ?? null,
    gatePassed: row.gate_passed ?? null,
    stoppedBy: row.stopped_by ?? null,
  };
}
