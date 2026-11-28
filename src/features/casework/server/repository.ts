import "server-only";
import type { UpdateObject } from "kysely";
import { type DB, database, jsonb, type Row, sql } from "@/db";
import type { Json } from "@/db/types.generated";
import type { Owner } from "@/features/access/domain/owner";
import type { Scenario } from "../domain/case-file";
import type { JobId } from "../domain/jobs";
import type { ModelSettings, Purpose } from "../domain/model-config";
import type { PipelineId } from "../domain/pipelines";
import type { Answer } from "../domain/run-events";
import type { RunDocument, RunState, SourceFormat } from "../domain/run-state";

/*
 * Rows are read as the tables have them and handed out as the `…Row` types
 * below: the same columns, with the jsonb and text columns narrowed to the
 * shapes this repository writes.
 */

/** The one row an `insert ... returning` gives back. */
function one<T>(found: readonly T[]): T {
  const [row] = found;
  if (row === undefined) throw new Error("Query returned no data");
  return row;
}

/**
 * A `jsonb` value as JSON (an array would otherwise go as a Postgres array).
 * Whatever reaches it is JSON-serialisable app data.
 */
const json = (value: unknown) => jsonb(value as Json);

/** A nullable `jsonb` value: SQL null for null, the JSON otherwise. */
function jsonbOrNull(value: unknown) {
  return value === null || value === undefined ? null : json(value);
}

const UUID = /^[0-9a-f-]{36}$/i;

// Sessions ---------------------------------------------------------------------

export type SessionRow = Omit<
  Row<"casework.sessions">,
  "owner" | "model_overrides"
> & {
  /** Null for Desks from before Owners, and for the outside MCP client's desk. */
  owner: Owner | null;
  model_overrides: Partial<Record<Purpose, Partial<ModelSettings>>>;
};

const asSession = (row: Row<"casework.sessions">) => row as SessionRow;

export async function createSession(visitorHash: string, owner: Owner | null) {
  return one(
    await database()
      .insertInto("casework.sessions")
      .values({ visitor_hash: visitorHash, owner })
      .returning("id")
      .execute(),
  ).id;
}

export async function getSession(id: string) {
  if (!UUID.test(id)) return null;
  const session = await database()
    .selectFrom("casework.sessions")
    .selectAll()
    .where("id", "=", id)
    .limit(1)
    .executeTakeFirst();
  return session ? asSession(session) : null;
}

/** An Owner's Desks, newest activity first: the ones they can go back to. */
export async function sessionsOf(owner: Owner, limit: number) {
  const sessions = await database()
    .selectFrom("casework.sessions")
    .selectAll()
    .where("owner", "=", owner)
    .orderBy("last_active_at", "desc")
    .limit(limit)
    .execute();
  return sessions.map(asSession);
}

/**
 * The Desk a request works in, in one query: the Owner's Desk with the
 * browser's remembered id, else the Owner's latest. Null when they have none.
 * Never another Owner's: the id only breaks the tie among the Owner's own.
 */
export async function openSessionOf(owner: Owner, preferredId: string | null) {
  const preferred = preferredId && UUID.test(preferredId) ? preferredId : null;
  const session = await database()
    .selectFrom("casework.sessions")
    .selectAll()
    .where("owner", "=", owner)
    .orderBy(
      (eb) => sql<boolean>`(${eb.ref("id")} = ${preferred}::uuid) is true`,
      "desc",
    )
    .orderBy("last_active_at", "desc")
    .limit(1)
    .executeTakeFirst();
  return session ? asSession(session) : null;
}

/** An Owner's Desks, newest activity first, each with what it has spent, in one query. */
export async function sessionsWithSpend(owner: Owner, limit: number) {
  const sessions = await database()
    .selectFrom("casework.sessions as s")
    .selectAll("s")
    .select((eb) =>
      eb
        .selectFrom("casework.model_calls as c")
        .select((inner) =>
          inner
            .cast<number>(
              inner.fn.coalesce(inner.fn.sum("c.cost_usd"), sql.lit(0)),
              "float8",
            )
            .as("spend"),
        )
        .whereRef("c.session_id", "=", "s.id")
        .$asScalar()
        .$notNull()
        .as("spend_usd"),
    )
    .where("s.owner", "=", owner)
    .orderBy("s.last_active_at", "desc")
    .limit(limit)
    .execute();
  return sessions as (SessionRow & { spend_usd: number })[];
}

/** Marks a desk as used now, and names it after its first request. */
export async function touchSession(session: SessionRow, title?: string) {
  const now = new Date().toISOString();
  await database()
    .updateTable("casework.sessions")
    .set({
      last_active_at: now,
      ...(!session.title && title ? { title: title.slice(0, 80) } : {}),
    })
    .where("id", "=", session.id)
    .execute();
}

export async function setModelOverrides(
  sessionId: string,
  overrides: SessionRow["model_overrides"],
) {
  await database()
    .updateTable("casework.sessions")
    .set({ model_overrides: json(overrides) })
    .where("id", "=", sessionId)
    .execute();
}

export async function orgModelSettings() {
  const settings = await database()
    .selectFrom("casework.model_settings")
    .selectAll()
    .execute();
  return Object.fromEntries(
    settings.map((row) => [
      row.purpose,
      {
        model: row.model,
        reasoning: row.reasoning as ModelSettings["reasoning"],
        // `numeric`: a string from Postgres.
        temperature: row.temperature === null ? null : Number(row.temperature),
        maxOutputTokens: row.max_output_tokens,
      },
    ]),
  ) as Partial<Record<Purpose, Partial<ModelSettings>>>;
}

// The Cabinet -------------------------------------------------------------------

export type DocumentRow = Omit<
  Row<"casework.documents">,
  "source_format" | "label"
> & {
  source_format: SourceFormat;
  /** Synthetic Documents only: the fields a correct Read returns. */
  label?: Record<string, unknown> | null;
};

export type CaseFileRow = Omit<
  Pick<
    Row<"casework.case_files">,
    "slug" | "scenario" | "title" | "summary" | "as_of" | "split" | "position"
  >,
  "scenario" | "split"
> & {
  scenario: Scenario;
  split: "train" | "validation" | "test";
};

/** Every Document column but `label`; a fixed list. */
const DOCUMENT_COLUMNS = [
  "id",
  "case_file_slug",
  "session_id",
  "name",
  "media_type",
  "source_format",
  "storage_path",
  "page_paths",
  "size_bytes",
  "label_kind",
  "created_at",
] as const;
const LABELLED_DOCUMENT_COLUMNS = [...DOCUMENT_COLUMNS, "label"] as const;

const asDocuments = (
  rows: Pick<Row<"casework.documents">, (typeof DOCUMENT_COLUMNS)[number]>[],
) => rows as DocumentRow[];

export async function loadCaseFiles() {
  const files = await database()
    .selectFrom("casework.case_files")
    .select([
      "slug",
      "scenario",
      "title",
      "summary",
      "as_of",
      "split",
      "position",
    ])
    .orderBy("position")
    .execute();
  return files as CaseFileRow[];
}

export async function loadCabinetDocuments(sessionId: string) {
  return asDocuments(
    await database()
      .selectFrom("casework.documents")
      .select(LABELLED_DOCUMENT_COLUMNS)
      .where((eb) =>
        eb.or([
          eb("case_file_slug", "is not", null),
          eb("session_id", "=", sessionId),
        ]),
      )
      .orderBy("name")
      .execute(),
  );
}

/** The Case files' synthetic Documents: shared seed data, the same for everyone. */
export async function loadSeedDocuments() {
  return asDocuments(
    await database()
      .selectFrom("casework.documents")
      .select(LABELLED_DOCUMENT_COLUMNS)
      .where("case_file_slug", "is not", null)
      .orderBy("name")
      .execute(),
  );
}

/** One desk's own uploads. */
export async function loadUploads(sessionId: string) {
  return asDocuments(
    await database()
      .selectFrom("casework.documents")
      .select(LABELLED_DOCUMENT_COLUMNS)
      .where("session_id", "=", sessionId)
      .orderBy("name")
      .execute(),
  );
}

/** Documents by id that this session may use: the Cabinet's, or its own uploads. */
export async function documentsByIds(ids: string[], sessionId: string | null) {
  const valid = ids.filter((id) => UUID.test(id));
  if (valid.length === 0) return [];
  const found = asDocuments(
    await database()
      .selectFrom("casework.documents")
      .select(DOCUMENT_COLUMNS)
      .where("id", "in", valid)
      .execute(),
  );
  return found.filter(
    (document) => document.case_file_slug || document.session_id === sessionId,
  );
}

/**
 * Documents on file that could meet a Need: ones of a wanted Kind in the same
 * Case files as the Run's Documents, and this desk's uploads (whose Kind is
 * not known until sorted). Never ones already in the Run.
 */
export async function candidateDocuments(
  sessionId: string | null,
  runDocumentIds: string[],
  kinds: string[],
) {
  const inRun = await documentsByIds(runDocumentIds, sessionId);
  const slugs = [
    ...new Set(
      inRun.flatMap((row) => (row.case_file_slug ? [row.case_file_slug] : [])),
    ),
  ];
  const documents = () =>
    database().selectFrom("casework.documents").select(DOCUMENT_COLUMNS);
  const [filed, uploaded] = await Promise.all([
    slugs.length > 0 && kinds.length > 0
      ? documents()
          .where("case_file_slug", "in", slugs)
          .where("label_kind", "in", kinds)
          .execute()
      : Promise.resolve([]),
    sessionId
      ? documents().where("session_id", "=", sessionId).execute()
      : Promise.resolve([]),
  ]);
  const taken = new Set(runDocumentIds);
  return [...filed, ...uploaded]
    .filter((row) => !taken.has(row.id))
    .slice(0, 6)
    .map((row) => ({ id: row.id, name: row.name }));
}

export function toRunDocument(row: DocumentRow): RunDocument {
  return {
    id: row.id,
    name: row.name,
    mediaType: row.media_type,
    sourceFormat: row.source_format,
    pageCount: Math.max(1, row.page_paths.length),
    storagePath: row.storage_path,
    pagePaths: row.page_paths,
  };
}

/** The review date for a set of Documents: their case files' date, or today. */
export async function asOfFor(documents: DocumentRow[]) {
  const slugs = [
    ...new Set(
      documents.flatMap((row) =>
        row.case_file_slug ? [row.case_file_slug] : [],
      ),
    ),
  ];
  if (slugs.length === 0) return new Date().toISOString().slice(0, 10);
  const dates = await database()
    .selectFrom("casework.case_files")
    .select("as_of")
    .where("slug", "in", slugs)
    .execute();
  return (
    dates
      .map((row) => row.as_of)
      .sort()
      .at(-1) ?? new Date().toISOString().slice(0, 10)
  );
}

export type NewUpload = {
  sessionId: string;
  name: string;
  mediaType: string;
  sourceFormat: SourceFormat;
  storagePath: string;
  pagePaths: string[];
  sizeBytes: number;
};

/**
 * Records uploads as Documents in one statement, in the order given. An
 * upload's path is recorded once (a unique index): a ticket used twice at the
 * same moment records nothing the second time, and is left out of the answer.
 */
export async function insertUploads(
  inputs: NewUpload[],
): Promise<DocumentRow[]> {
  if (inputs.length === 0) return [];
  const created = asDocuments(
    await database()
      .insertInto("casework.documents")
      .values(
        inputs.map((input) => ({
          session_id: input.sessionId,
          name: input.name,
          media_type: input.mediaType,
          source_format: input.sourceFormat,
          storage_path: input.storagePath,
          page_paths: input.pagePaths,
          size_bytes: input.sizeBytes,
        })),
      )
      .onConflict((conflict) => conflict.doNothing())
      .returning(DOCUMENT_COLUMNS)
      .execute(),
  );
  const byPath = new Map(created.map((row) => [row.storage_path, row]));
  return inputs.flatMap((input) => byPath.get(input.storagePath) ?? []);
}

export async function insertUpload(
  input: NewUpload,
): Promise<DocumentRow | null> {
  return (await insertUploads([input]))[0] ?? null;
}

/** Which of these Storage paths are already recorded as uploads of the Desk. */
export async function recordedUploadPaths(
  sessionId: string,
  paths: string[],
): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  const found = await database()
    .selectFrom("casework.documents")
    .select("storage_path")
    .where("session_id", "=", sessionId)
    .where("storage_path", "in", paths)
    .execute();
  return new Set(found.map((row) => row.storage_path));
}

export async function countUploads(sessionId: string) {
  const row = await database()
    .selectFrom("casework.documents")
    .select((eb) => eb.cast<number>(eb.fn.countAll(), "integer").as("count"))
    .where("session_id", "=", sessionId)
    .executeTakeFirst();
  return row?.count ?? 0;
}

// Messages ------------------------------------------------------------------------

/** A tool call the Specialist made, as a Message keeps it. */
type ToolCallRecord = {
  name: string;
  input: unknown;
  output?: unknown;
  ok?: boolean;
  summary?: string;
};

export type MessageRow = Omit<
  Row<"casework.messages">,
  "role" | "tool_calls"
> & {
  role: "user" | "specialist";
  tool_calls: ToolCallRecord[];
};

export async function addMessage(input: {
  sessionId: string;
  role: MessageRow["role"];
  text: string;
  documentIds?: string[];
  runId?: string | null;
  toolCalls?: MessageRow["tool_calls"];
}) {
  return one(
    await database()
      .insertInto("casework.messages")
      .values({
        session_id: input.sessionId,
        role: input.role,
        text: input.text,
        document_ids: input.documentIds ?? [],
        run_id: input.runId ?? null,
        tool_calls: json(input.toolCalls ?? []),
      })
      .returning("id")
      .execute(),
  ).id;
}

export async function loadMessages(sessionId: string, limit = 40) {
  const recent = await database()
    .selectFrom("casework.messages")
    .selectAll()
    .where("session_id", "=", sessionId)
    .orderBy("id", "desc")
    .limit(limit)
    .execute();
  return (recent as MessageRow[]).reverse();
}

// Runs ----------------------------------------------------------------------------

export type RunRow = Omit<
  Row<"casework.runs">,
  "pipeline" | "jobs" | "status" | "state"
> & {
  pipeline: PipelineId | null;
  jobs: JobId[];
  status: "queued" | "running" | "waiting" | "completed" | "failed" | "stopped";
  state: RunState | null;
};

const asRuns = (rows: Row<"casework.runs">[]) => rows as RunRow[];

/** Why a Run was not created: the Desk has one going, or a rate limit. */
export type RunRefusal =
  | "active"
  | "visitor"
  | "day"
  | "owner_spend"
  | "session_spend";

const RUN_REFUSALS: readonly RunRefusal[] = [
  "active",
  "visitor",
  "day",
  "owner_spend",
  "session_spend",
];

/**
 * Creates a Run, counted against the rate limits and the one-Run-per-Desk
 * rule and inserted in one transaction under an advisory lock
 * (`casework.create_run`). `limits` null skips the rate limits (the e2e suite).
 */
export async function createRun(input: {
  sessionId: string;
  pipeline: PipelineId | null;
  jobs: JobId[];
  documentIds: string[];
  visitorHash: string;
  owner: string | null;
  limits: {
    perVisitorPerHour: number;
    perDay: number;
    ownerSpendPerDay: number;
    sessionSpend: number;
  } | null;
}): Promise<{ runId: string } | { refusal: RunRefusal }> {
  // `casework.create_run` returns table(run_id uuid, refusal text).
  const { rows } = await sql<{ run_id: string | null; refusal: string | null }>`
    select run_id, refusal from casework.create_run(
      p_session_id => ${input.sessionId}::uuid,
      p_pipeline => ${input.pipeline}::text,
      p_jobs => ${input.jobs}::text[],
      p_document_ids => ${input.documentIds}::uuid[],
      p_visitor_hash => ${input.visitorHash}::text,
      p_per_visitor_per_hour => ${input.limits?.perVisitorPerHour ?? null}::integer,
      p_per_day => ${input.limits?.perDay ?? null}::integer,
      p_owner => ${input.owner}::text,
      p_owner_spend_per_day => ${input.limits?.ownerSpendPerDay ?? null}::numeric,
      p_session_spend => ${input.limits?.sessionSpend ?? null}::numeric
    )`.execute(database());
  const row = rows[0];
  if (row?.run_id) return { runId: row.run_id };
  const refusal = RUN_REFUSALS.find((known) => known === row?.refusal);
  return { refusal: refusal ?? "day" };
}

/** Which cap refused a chat turn. */
export type ChatRefusal = "visitor" | "day" | "owner_spend" | "session_spend";

/**
 * Takes one chat turn before the Specialist's model is called: the caps are
 * checked and the turn recorded in one transaction under an advisory lock
 * (`casework.take_chat_turn`). `limits` null skips them (the e2e suite).
 */
export async function takeChatTurn(input: {
  session: SessionRow;
  limits: {
    perVisitorPerHour: number;
    perDay: number;
    ownerSpendPerDay: number;
    sessionSpend: number;
  } | null;
}): Promise<{ taken: true } | { refusal: ChatRefusal }> {
  // `casework.take_chat_turn` returns table(taken boolean, refusal text).
  const { rows } = await sql<{ taken: boolean; refusal: string | null }>`
    select taken, refusal from casework.take_chat_turn(
      p_session_id => ${input.session.id}::uuid,
      p_owner => ${input.session.owner}::text,
      p_visitor_hash => ${input.session.visitor_hash}::text,
      p_per_visitor_per_hour => ${input.limits?.perVisitorPerHour ?? null}::integer,
      p_turns_per_day => ${input.limits?.perDay ?? null}::integer,
      p_owner_spend_per_day => ${input.limits?.ownerSpendPerDay ?? null}::numeric,
      p_session_spend => ${input.limits?.sessionSpend ?? null}::numeric
    )`.execute(database());
  const row = rows[0];
  if (row?.taken) return { taken: true };
  const refusal = row?.refusal;
  return {
    refusal:
      refusal === "visitor" ||
      refusal === "owner_spend" ||
      refusal === "session_spend"
        ? refusal
        : "day",
  };
}

/** USD the Owner's Desks have spent on models since a time, all Desks together. */
export async function ownerSpendUsd(owner: Owner, since: Date) {
  // `casework.owner_spend_usd` returns numeric: a string from Postgres.
  const { rows } = await sql<{ spend: string | null }>`
    select casework.owner_spend_usd(
      p_owner => ${owner}::text,
      p_since => ${since.toISOString()}::timestamptz
    ) as spend`.execute(database());
  return Number(rows[0]?.spend ?? 0);
}

type RunPatch = Partial<
  Pick<
    RunRow,
    | "status"
    | "workflow_run_id"
    | "state"
    | "recommendation"
    | "error"
    | "completed_at"
    | "pipeline"
    | "jobs"
    | "document_ids"
  >
>;

/** What an update of a Run sets: values, or expressions (`jsonb(...)`). */
type RunUpdate = UpdateObject<DB, "casework.runs">;

/** The columns `updateRun` may set: a fixed list, never the caller's keys. */
const RUN_PATCH_COLUMNS = [
  "status",
  "workflow_run_id",
  "state",
  "recommendation",
  "error",
  "completed_at",
  "pipeline",
  "jobs",
  "document_ids",
] as const satisfies readonly (keyof RunPatch)[];

export async function updateRun(runId: string, patch: RunPatch) {
  // Every allowlisted column, so a new one cannot be left out here.
  const all: Required<{
    [column in (typeof RUN_PATCH_COLUMNS)[number]]: RunUpdate[column];
  }> = {
    status: patch.status,
    workflow_run_id: patch.workflow_run_id,
    state: patch.state === undefined ? undefined : jsonbOrNull(patch.state),
    recommendation: patch.recommendation,
    error: patch.error,
    completed_at: patch.completed_at,
    pipeline: patch.pipeline,
    // Arrays: Postgres types them from the column (text[], uuid[]).
    jobs: patch.jobs,
    document_ids: patch.document_ids,
  };
  // Like the JSON body supabase-js sent: a key left undefined is not written.
  const values: RunUpdate = Object.fromEntries(
    Object.entries(all).filter(([, value]) => value !== undefined),
  );
  if (Object.keys(values).length === 0) return;
  await database()
    .updateTable("casework.runs")
    .set(values)
    .where("id", "=", runId)
    .execute();
}

export async function getRun(runId: string) {
  if (!UUID.test(runId)) return null;
  const run = await database()
    .selectFrom("casework.runs")
    .selectAll()
    .where("id", "=", runId)
    .limit(1)
    .executeTakeFirst();
  return run ? (run as RunRow) : null;
}

export async function runsForSession(sessionId: string) {
  return asRuns(
    await database()
      .selectFrom("casework.runs")
      .selectAll()
      .where("session_id", "=", sessionId)
      .orderBy("created_at", "desc")
      .limit(20)
      .execute(),
  );
}

/** A session's latest Runs with what each cost so far, in one query. */
export async function runsWithCosts(sessionId: string) {
  const runs = await database()
    .selectFrom("casework.runs as r")
    .leftJoinLateral(
      (eb) =>
        eb
          .selectFrom("casework.model_calls as m")
          .select((inner) => [
            inner.fn.sum("m.cost_usd").as("cost_usd"),
            inner.fn.countAll().as("calls"),
          ])
          .whereRef("m.run_id", "=", "r.id")
          .as("c"),
      (join) => join.onTrue(),
    )
    .selectAll("r")
    .select((eb) => [
      eb
        .cast<number>(eb.fn.coalesce("c.cost_usd", sql.lit(0)), "float8")
        .as("cost_usd"),
      eb
        .cast<number>(eb.fn.coalesce("c.calls", sql.lit(0)), "integer")
        .as("calls"),
    ])
    .where("r.session_id", "=", sessionId)
    .orderBy("r.created_at", "desc")
    .limit(20)
    .execute();
  return runs as (RunRow & { cost_usd: number; calls: number })[];
}

/** Runs of a session that are still going: queued, running or waiting on the person. */
export async function activeRuns(sessionId: string) {
  return asRuns(
    await database()
      .selectFrom("casework.runs")
      .selectAll()
      .where("session_id", "=", sessionId)
      .where("status", "in", ["queued", "running", "waiting"])
      .orderBy("created_at", "desc")
      .execute(),
  );
}

export async function recordJobRun(input: {
  runId: string;
  position: number;
  job: JobId;
  status: "running" | "waiting" | "done" | "skipped" | "failed" | "stopped";
  summary?: string;
  output?: unknown;
}) {
  const finishedAt =
    input.status === "running" || input.status === "waiting"
      ? null
      : new Date().toISOString();
  await database()
    .insertInto("casework.job_runs")
    .values({
      run_id: input.runId,
      position: input.position,
      job: input.job,
      status: input.status,
      summary: input.summary ?? null,
      output: jsonbOrNull(input.output),
      finished_at: finishedAt,
    })
    .onConflict((conflict) =>
      conflict.columns(["run_id", "position"]).doUpdateSet((eb) => ({
        job: eb.ref("excluded.job"),
        status: eb.ref("excluded.status"),
        summary: eb.ref("excluded.summary"),
        output: eb.ref("excluded.output"),
        finished_at: eb.ref("excluded.finished_at"),
      })),
    )
    .execute();
}

// Questions -----------------------------------------------------------------------

/** What a Question asks for. */
type QuestionWants = {
  kinds: string[];
  options: { value: string; label: string }[];
  /** Documents on file that look like what is wanted. */
  suggestions?: { id: string; name: string }[];
};

export type QuestionRow = Omit<
  Row<"casework.questions">,
  "job" | "wants" | "answer"
> & {
  job: JobId;
  wants: QuestionWants;
  answer: Answer | null;
};

export async function createQuestion(input: {
  runId: string;
  job: JobId;
  token: string;
  prompt: string;
  wants: QuestionRow["wants"];
}) {
  return one(
    await database()
      .insertInto("casework.questions")
      .values({
        run_id: input.runId,
        job: input.job,
        token: input.token,
        prompt: input.prompt,
        wants: json(input.wants),
      })
      .onConflict((conflict) =>
        conflict.column("token").doUpdateSet((eb) => ({
          run_id: eb.ref("excluded.run_id"),
          job: eb.ref("excluded.job"),
          prompt: eb.ref("excluded.prompt"),
          wants: eb.ref("excluded.wants"),
        })),
      )
      .returning("id")
      .execute(),
  ).id;
}

export async function getQuestion(id: string) {
  if (!UUID.test(id)) return null;
  const question = await database()
    .selectFrom("casework.questions")
    .selectAll()
    .where("id", "=", id)
    .limit(1)
    .executeTakeFirst();
  return question ? (question as QuestionRow) : null;
}

/** A Question with the Desk of its Run, in one query, to check it is the caller's. */
export async function questionWithDesk(id: string) {
  if (!UUID.test(id)) return null;
  const question = await database()
    .selectFrom("casework.questions as q")
    .innerJoin("casework.runs as r", "r.id", "q.run_id")
    .selectAll("q")
    .select("r.session_id")
    .where("q.id", "=", id)
    .limit(1)
    .executeTakeFirst();
  return question
    ? (question as QuestionRow & { session_id: string | null })
    : null;
}

export async function openQuestions(runIds: string[]) {
  if (runIds.length === 0) return [];
  const questions = await database()
    .selectFrom("casework.questions")
    .selectAll()
    .where("run_id", "in", runIds)
    .where("answered_at", "is", null)
    .orderBy("created_at")
    .execute();
  return questions as QuestionRow[];
}

export async function markAnswered(questionId: string, answer: Answer) {
  await database()
    .updateTable("casework.questions")
    .set({ answer: json(answer), answered_at: new Date().toISOString() })
    .where("id", "=", questionId)
    .where("answered_at", "is", null)
    .execute();
}

// Spend ---------------------------------------------------------------------------

export async function recordModelCall(input: {
  sessionId: string | null;
  runId: string | null;
  purpose: Purpose;
  model: string;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedInputTokens: number;
  costUsd: number;
  latencyMs: number;
}) {
  await database()
    .insertInto("casework.model_calls")
    .values({
      session_id: input.sessionId,
      run_id: input.runId,
      purpose: input.purpose,
      model: input.model,
      input_tokens: input.inputTokens,
      output_tokens: input.outputTokens,
      reasoning_tokens: input.reasoningTokens,
      cached_input_tokens: input.cachedInputTokens,
      cost_usd: Number(input.costUsd.toFixed(6)),
      latency_ms: input.latencyMs,
    })
    .execute();
}

/** A Desk's spend on one purpose and model. */
export type SpendRow = {
  purpose: Purpose;
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
};

/** Closes whatever a stopped Run left open: its unfinished jobs and unanswered questions. */
export async function closeStoppedRun(runId: string) {
  const now = new Date().toISOString();
  await Promise.all([
    database()
      .updateTable("casework.job_runs")
      .set({ status: "stopped", finished_at: now })
      .where("run_id", "=", runId)
      .where("status", "in", ["running", "waiting"])
      .execute(),
    database()
      .updateTable("casework.questions")
      .set({ answer: json({ skip: true, text: "Stopped" }), answered_at: now })
      .where("run_id", "=", runId)
      .where("answered_at", "is", null)
      .execute(),
  ]);
}

/** Total spend per session, summed in the database. */
export async function spendBySession(sessionIds: string[]) {
  const totals = new Map<string, number>();
  if (sessionIds.length === 0) return totals;
  const rows = await database()
    .selectFrom("casework.model_calls")
    .select((eb) => [
      "session_id",
      eb.cast<number>(eb.fn.sum("cost_usd"), "float8").as("cost_usd"),
    ])
    .where("session_id", "in", sessionIds)
    .groupBy("session_id")
    .$narrowType<{ session_id: string }>()
    .execute();
  for (const row of rows) totals.set(row.session_id, Number(row.cost_usd));
  return totals;
}

/** A session's spend, by purpose and model, grouped in the database. */
export async function sessionSpend(sessionId: string): Promise<SpendRow[]> {
  const rows = await database()
    .selectFrom("casework.model_calls")
    .select((eb) => [
      "purpose",
      "model",
      eb.cast<number>(eb.fn.countAll(), "integer").as("calls"),
      eb
        .cast<number>(
          eb.fn.coalesce(eb.fn.sum("input_tokens"), sql.lit(0)),
          "float8",
        )
        .as("inputTokens"),
      eb
        .cast<number>(
          eb.fn.coalesce(eb.fn.sum("output_tokens"), sql.lit(0)),
          "float8",
        )
        .as("outputTokens"),
      eb
        .cast<number>(
          eb.fn.coalesce(eb.fn.sum("cost_usd"), sql.lit(0)),
          "float8",
        )
        .as("costUsd"),
    ])
    .where("session_id", "=", sessionId)
    .groupBy(["purpose", "model"])
    .execute();
  return rows.map((row) => ({
    ...row,
    purpose: row.purpose as Purpose,
    inputTokens: Number(row.inputTokens),
    outputTokens: Number(row.outputTokens),
    costUsd: Number(row.costUsd),
  }));
}

/** The labelled Kind and fields of Documents, for the stubbed Reader of the e2e suite. */
export async function documentLabels(ids: string[]) {
  const valid = ids.filter((id) => UUID.test(id));
  if (valid.length === 0) return new Map<string, DocumentLabel>();
  const rows = await database()
    .selectFrom("casework.documents")
    .select(["id", "label_kind", "label"])
    .where("id", "in", valid)
    .execute();
  return new Map(
    rows.map((row) => [
      row.id,
      {
        label_kind: row.label_kind,
        label: (row.label as DocumentLabel["label"]) ?? null,
      },
    ]),
  );
}

export type DocumentLabel = Pick<DocumentRow, "label_kind"> & {
  label: Record<string, unknown> | null;
};

/** The visitor hash of the outside MCP client's one shared desk. */
const EXTERNAL_VISITOR = "mcp-external";

/** The session an outside MCP client works in: one shared desk, created on first use. */
export async function externalSession() {
  // A failed lookup falls through to a new desk, as it did on the Data API,
  // but is logged rather than hidden. The bearer token is never part of it.
  const found = await database()
    .selectFrom("casework.sessions")
    .select("id")
    .where("visitor_hash", "=", EXTERNAL_VISITOR)
    .orderBy("created_at", "desc")
    .limit(1)
    .execute()
    .catch((error: unknown) => {
      console.error(
        "Casework: could not look up the outside MCP client's desk",
        error instanceof Error ? error.message : error,
      );
      return [];
    });
  return found[0]?.id ?? createSession(EXTERNAL_VISITOR, null);
}
