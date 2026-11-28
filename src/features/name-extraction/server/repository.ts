import "server-only";
import type { UpdateObject } from "kysely";
import { type DB, database, jsonb, type Row, sql } from "@/db";
import type { Json } from "@/db/types.generated";
import type { Owner } from "@/features/access/domain/owner";
import {
  DEFAULT_RULEBOOK,
  type DocumentSource,
  type ExtractedName,
  type ModelChoice,
  type Purpose,
  type Rulebook,
  type RulebookVersion,
  type RunEventInput,
  type RunStatus,
  rulebookSchema,
} from "../domain/contract";
import {
  isUuid,
  type RunRow,
  type StoredEvent,
  type UploadRow,
} from "./run-row";

export type { RunRow, StoredEvent, UploadRow } from "./run-row";
export { isOver, isUuid, toSummary } from "./run-row";

/*
 * Rows are read as the table has them and handed out as `RunRow` /
 * `UploadRow`: the same columns, with the jsonb and text columns in the
 * shapes this repository wrote (`run-row.ts`).
 */
const asRun = (row: Row<"name_extraction.runs">) => row as RunRow;
const asUpload = (row: Row<"name_extraction.uploads">) => row as UploadRow;

// Runs ------------------------------------------------------------------------------

/**
 * Creates a Run row if the Owner and visitor are under their limits, under
 * one advisory lock (no race between the count and the insert). Null limits
 * skip the check (the e2e suite).
 */
export async function createRun(input: {
  owner: Owner;
  visitorHash: string;
  title: string;
  pages: number;
  source: DocumentSource;
  models: ModelChoice;
  rulebookVersion: number;
  rulebook: Rulebook;
  limits: {
    perOwnerPerDay: number;
    perVisitorPerHour: number;
    activePerOwner: number;
  } | null;
}): Promise<{ runId: string } | { refusal: string }> {
  // `name_extraction.create_run` returns table(run_id uuid, refusal text).
  const { rows } = await sql<{ run_id: string | null; refusal: string | null }>`
    select run_id, refusal from name_extraction.create_run(
      p_owner => ${input.owner}::text,
      p_visitor_hash => ${input.visitorHash}::text,
      p_title => ${input.title.slice(0, 200)}::text,
      p_pages => ${input.pages}::integer,
      p_source => ${jsonb(input.source)},
      p_models => ${jsonb(input.models)},
      p_rulebook_version => ${input.rulebookVersion}::integer,
      p_rulebook => ${jsonb(input.rulebook)},
      p_per_owner_per_day => ${input.limits?.perOwnerPerDay ?? null}::integer,
      p_per_visitor_per_hour => ${input.limits?.perVisitorPerHour ?? null}::integer,
      p_active_per_owner => ${input.limits?.activePerOwner ?? null}::integer
    )
  `.execute(database());
  const row = rows[0];
  if (row?.run_id) return { runId: row.run_id };
  return { refusal: row?.refusal ?? "The run could not be started." };
}

/** The columns a patch may set on a Run: a fixed list, so no other key reaches the SQL. */
const RUN_PATCH_COLUMNS = [
  "status",
  "workflow_run_id",
  "names",
  "score",
  "error",
  "ended_at",
  "cost_usd",
  "gate_passed",
  "stopped_by",
] as const;

type RunPatch = Partial<Pick<RunRow, (typeof RUN_PATCH_COLUMNS)[number]>>;
/** What an update of a Run sets: values, or expressions (`jsonb(...)`). */
type RunUpdate = UpdateObject<DB, "name_extraction.runs">;

/**
 * A patch as the values an update sets: only the allowlisted columns,
 * undefined keys dropped (as the Data API's JSON body dropped them), and the
 * jsonb columns sent as JSON (an array would otherwise go as a Postgres
 * array). A null stays SQL null, not JSON `null`.
 */
function runSetValues(patch: RunPatch): RunUpdate {
  const json = (value: Json | undefined) =>
    value === undefined ? undefined : value === null ? null : jsonb(value);
  // Every allowlisted column, so a new one cannot be left out here.
  const values: Required<{
    [column in (typeof RUN_PATCH_COLUMNS)[number]]: RunUpdate[column];
  }> = {
    status: patch.status,
    workflow_run_id: patch.workflow_run_id,
    names: json(patch.names),
    score: json(patch.score),
    error: patch.error,
    ended_at: patch.ended_at,
    cost_usd: patch.cost_usd,
    gate_passed: patch.gate_passed,
    stopped_by: patch.stopped_by,
  };
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined),
  );
}

export async function updateRun(
  runId: string,
  patch: Partial<
    Pick<
      RunRow,
      | "status"
      | "workflow_run_id"
      | "names"
      | "score"
      | "error"
      | "ended_at"
      | "cost_usd"
    >
  >,
) {
  const values = runSetValues(patch);
  if (Object.keys(values).length === 0) return;
  await database()
    .updateTable("name_extraction.runs")
    .set(values)
    .where("id", "=", runId)
    .execute();
}

/**
 * Ends a Run that is still going, and only then: a Run that already ended
 * keeps its status (a late "stopped" never overwrites "completed"). True when
 * this call ended it, so only that caller writes the `end` event.
 */
export async function endRunIfGoing(
  runId: string,
  patch: Partial<
    Pick<
      RunRow,
      | "status"
      | "error"
      | "names"
      | "score"
      | "cost_usd"
      | "gate_passed"
      | "stopped_by"
    >
  >,
): Promise<boolean> {
  const values = runSetValues({
    ...patch,
    ended_at: new Date().toISOString(),
  });
  const ended = await database()
    .updateTable("name_extraction.runs")
    .set(values)
    .where("id", "=", runId)
    .where("status", "in", [sql.lit("queued"), sql.lit("running")])
    .returning("id")
    .execute();
  return ended.length > 0;
}

/** A Run by id, with no Owner check: for the workflow and the stream only. */
export async function getRunRow(runId: string): Promise<RunRow | null> {
  if (!isUuid(runId)) return null;
  const run = await database()
    .selectFrom("name_extraction.runs")
    .selectAll()
    .where("id", "=", runId)
    .limit(1)
    .executeTakeFirst();
  return run ? asRun(run) : null;
}

/** A Run, if the Owner owns it. */
export async function ownedRun(
  owner: Owner,
  runId: string,
): Promise<RunRow | null> {
  if (!isUuid(runId)) return null;
  const run = await database()
    .selectFrom("name_extraction.runs")
    .selectAll()
    .where("id", "=", runId)
    .where("owner", "=", owner)
    .limit(1)
    .executeTakeFirst();
  return run ? asRun(run) : null;
}

export async function runsOf(owner: Owner, limit = 50): Promise<RunRow[]> {
  const runs = await database()
    .selectFrom("name_extraction.runs")
    .selectAll()
    .where("owner", "=", owner)
    .orderBy("started_at", "desc")
    .limit(limit)
    .execute();
  return runs.map(asRun);
}

/** Whether a Run was stopped: the workflow checks it between turns. */
export async function runStatus(runId: string): Promise<RunStatus | null> {
  const row = await database()
    .selectFrom("name_extraction.runs")
    .select("status")
    .where("id", "=", runId)
    .limit(1)
    .executeTakeFirst();
  return (row?.status as RunStatus | undefined) ?? null;
}

// Events (the Audit trail) ------------------------------------------------------------

type EventRow = Pick<
  Row<"name_extraction.run_events">,
  "seq" | "at" | "type" | "payload"
>;

const toEvent = (row: EventRow): StoredEvent =>
  ({
    ...(row.payload as Record<string, unknown>),
    type: row.type,
    at: Date.parse(row.at),
    seq: Number(row.seq),
  }) as StoredEvent;

/** Appends events in order. The trail is append-only: never updated or deleted. */
export async function insertEvents(
  runId: string,
  events: (RunEventInput & { at?: number })[],
) {
  if (events.length === 0) return;
  // One multi-row insert: the rows take their seqs in this order.
  await database()
    .insertInto("name_extraction.run_events")
    .values(
      events.map(({ type, at, ...payload }) => ({
        run_id: runId,
        type,
        at: new Date(at ?? Date.now()).toISOString(),
        // Sent as JSON text; a tool call's `input` is whatever the model sent.
        payload: jsonb(payload as Json),
      })),
    )
    .execute();
}

/** A Run's events after a cursor, in order. */
export async function eventsAfter(
  runId: string,
  afterSeq: number,
  limit = 500,
): Promise<StoredEvent[]> {
  const page = await database()
    .selectFrom("name_extraction.run_events")
    .select(["seq", "at", "type", "payload"])
    .where("run_id", "=", runId)
    .where("seq", ">", afterSeq)
    .orderBy("seq", "asc")
    .limit(limit)
    .execute();
  return page.map(toEvent);
}

/** Every event of a Run, in pages of 1000 (keeps each read bounded). */
export async function allEvents(runId: string, max = 20_000) {
  const events: StoredEvent[] = [];
  let after = 0;
  while (events.length < max) {
    const page = await eventsAfter(runId, after, 1000);
    events.push(...page);
    if (page.length < 1000) break;
    after = page[page.length - 1].seq;
  }
  return events;
}

/** The Register in a Run's latest `names` event, or null when it has none yet. */
export async function latestNames(
  runId: string,
): Promise<ExtractedName[] | null> {
  const row = await database()
    .selectFrom("name_extraction.run_events")
    .select(["seq", "at", "type", "payload"])
    .where("run_id", "=", runId)
    .where("type", "=", sql.lit("names"))
    .orderBy("seq", "desc")
    .limit(1)
    .executeTakeFirst();
  if (!row) return null;
  const event = toEvent(row);
  return event.type === "names" && Array.isArray(event.names)
    ? event.names
    : null;
}

// Model calls ---------------------------------------------------------------------------

export async function recordModelCall(input: {
  runId: string;
  purpose: Purpose;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  costUsd: number;
  latencyMs: number;
}) {
  await database()
    .insertInto("name_extraction.model_calls")
    .values({
      run_id: input.runId,
      purpose: input.purpose,
      model: input.model,
      input_tokens: Math.max(0, Math.round(input.inputTokens)),
      output_tokens: Math.max(0, Math.round(input.outputTokens)),
      cached_input_tokens: Math.max(0, Math.round(input.cachedInputTokens)),
      cost_usd: Math.max(0, input.costUsd),
      latency_ms: Math.max(0, Math.round(input.latencyMs)),
    })
    .execute();
}

/** What a Run's model calls cost so far, in USD. */
export async function runSpend(runId: string) {
  const calls = await database()
    .selectFrom("name_extraction.model_calls")
    .select("cost_usd")
    .where("run_id", "=", runId)
    .execute();
  return calls.reduce((sum, call) => sum + (Number(call.cost_usd) || 0), 0);
}

// Rulebooks -------------------------------------------------------------------------------

type RulebookRow = Pick<
  Row<"name_extraction.rulebooks">,
  "version" | "rulebook" | "note" | "created_at"
>;

export const DEFAULT_VERSION: RulebookVersion = {
  version: 0,
  rulebook: DEFAULT_RULEBOOK,
  createdAt: new Date(0).toISOString(),
  note: null,
};

function toVersion(row: RulebookRow): RulebookVersion | null {
  const parsed = rulebookSchema.safeParse(row.rulebook);
  if (!parsed.success) return null;
  return {
    version: row.version,
    rulebook: parsed.data,
    createdAt: row.created_at,
    note: row.note,
  };
}

/** The Owner's current Rulebook: their latest version, or the default (version 0). */
export async function currentRulebook(owner: Owner): Promise<RulebookVersion> {
  const row = await database()
    .selectFrom("name_extraction.rulebooks")
    .select(["version", "rulebook", "note", "created_at"])
    .where("owner", "=", owner)
    .orderBy("version", "desc")
    .limit(1)
    .executeTakeFirst();
  return (row && toVersion(row)) ?? DEFAULT_VERSION;
}

/** Every version the Owner saved, newest first, then the default. */
export async function rulebookVersions(
  owner: Owner,
  limit = 100,
): Promise<RulebookVersion[]> {
  const saved = await database()
    .selectFrom("name_extraction.rulebooks")
    .select(["version", "rulebook", "note", "created_at"])
    .where("owner", "=", owner)
    .orderBy("version", "desc")
    .limit(limit)
    .execute();
  return [...saved.flatMap((row) => toVersion(row) ?? []), DEFAULT_VERSION];
}

/**
 * Saves the Owner's next Rulebook version if they are under the daily cap,
 * counted and inserted under one advisory lock. A null cap skips the check
 * (the e2e suite).
 */
export async function insertRulebook(
  owner: Owner,
  rulebook: Rulebook,
  note: string | null,
  perOwnerPerDay: number | null,
): Promise<{ version: number } | { refusal: string }> {
  // `name_extraction.save_rulebook` returns table(version integer, refusal text).
  const { rows } = await sql<{
    version: number | null;
    refusal: string | null;
  }>`
    select version, refusal from name_extraction.save_rulebook(
      p_owner => ${owner}::text,
      p_rulebook => ${jsonb(rulebook)},
      p_note => ${note}::text,
      p_per_owner_per_day => ${perOwnerPerDay}::integer
    )
  `.execute(database());
  const row = rows[0];
  if (row?.version) return { version: row.version };
  return { refusal: row?.refusal ?? "The Rulebook could not be saved." };
}

// Uploads -----------------------------------------------------------------------------------

export async function insertUpload(input: {
  id: string;
  owner: Owner;
  title: string;
  pages: number;
  storagePath: string;
}) {
  await database()
    .insertInto("name_extraction.uploads")
    .values({
      id: input.id,
      owner: input.owner,
      title: input.title,
      pages: input.pages,
      storage_path: input.storagePath,
    })
    .execute();
}

export async function ownedUpload(
  owner: Owner,
  uploadId: string,
): Promise<UploadRow | null> {
  if (!isUuid(uploadId)) return null;
  const row = await database()
    .selectFrom("name_extraction.uploads")
    .selectAll()
    .where("id", "=", uploadId)
    .where("owner", "=", owner)
    .limit(1)
    .executeTakeFirst();
  return row ? asUpload(row) : null;
}

/** An Upload by id with no Owner check: for the workflow, which got the id from an owned Run. */
export async function getUpload(uploadId: string): Promise<UploadRow | null> {
  if (!isUuid(uploadId)) return null;
  const row = await database()
    .selectFrom("name_extraction.uploads")
    .selectAll()
    .where("id", "=", uploadId)
    .limit(1)
    .executeTakeFirst();
  return row ? asUpload(row) : null;
}

export async function countUploadsSince(owner: Owner, since: Date) {
  const row = await database()
    .selectFrom("name_extraction.uploads")
    .select((eb) => eb.cast<number>(eb.fn.countAll(), "integer").as("count"))
    .where("owner", "=", owner)
    .where("created_at", ">=", since.toISOString())
    .executeTakeFirst();
  return row?.count ?? 0;
}
