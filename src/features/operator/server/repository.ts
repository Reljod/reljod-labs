import "server-only";
import type { UpdateObject } from "kysely";
import { type Database, type DB, database, jsonb, type Row, sql } from "@/db";
import type { Json } from "@/db/types.generated";
import type { Owner } from "@/features/access/domain/owner";
import type { Finding, Verdict } from "../domain/checks";
import {
  type Driver,
  EMPTY_METRICS,
  isOver,
  type ManifestSummary,
  type ModelId,
  type PendingApproval,
  type RulebookVersion,
  type RunEvent,
  type RunEventInput,
  type RunMetrics,
  type RunStatus,
  type RunSummary,
  type StopReason,
} from "../domain/contract";
import { STALE_RUN_MINUTES } from "../domain/limits";
import type { ManifestRow } from "../domain/manifest";
import {
  DEFAULT_RULEBOOK,
  type Rulebook,
  rulebookSchema,
} from "../domain/rules";

/*
 * Every read and write of the `operator` schema, through the typed client.
 * Each function that touches an Owner's data takes the Owner and filters by
 * it (ADR 0011); the ones that take only a run id are for the workflow, which
 * was handed that id by a function that already checked the Owner.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Check an id from a URL, a tool call or a cookie before it reaches a `uuid` column. */
function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

/** App data as a `jsonb` value: JSON-serialisable by construction. */
const json = (value: unknown) => jsonb(value as Json);

/** An advisory lock held until the transaction ends. */
const lock = (db: Database, key: string) =>
  sql`select pg_advisory_xact_lock(hashtext(${key}))`.execute(db);

/** A timestamp as the Operator's answers carry it: `toISOString()`'s UTC form with a `Z`. */
const iso = (value: string): string => new Date(value).toISOString();

/** The states of a Run still going. */
const GOING = ["queued", "running", "paused"] as const;

// Rulebooks -------------------------------------------------------------------------------

/** A stored Rulebook, read back through the schema; anything that no longer fits falls to the Default. */
function asRulebook(value: unknown): Rulebook {
  const parsed = rulebookSchema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_RULEBOOK;
}

export async function currentRulebook(
  owner: Owner,
): Promise<{ version: number; rulebook: Rulebook }> {
  const row = await database()
    .selectFrom("operator.rulebooks")
    .select(["version", "rulebook"])
    .where("owner", "=", owner)
    .orderBy("version", "desc")
    .limit(1)
    .executeTakeFirst();
  return row
    ? { version: row.version, rulebook: asRulebook(row.rulebook) }
    : { version: 0, rulebook: DEFAULT_RULEBOOK };
}

/** Every version, newest first, then the Default. The first is the current one. */
export async function rulebookVersions(
  owner: Owner,
): Promise<RulebookVersion[]> {
  const rows = await database()
    .selectFrom("operator.rulebooks")
    .select(["version", "rulebook", "note", "created_at"])
    .where("owner", "=", owner)
    .orderBy("version", "desc")
    .limit(100)
    .execute();
  return [
    ...rows.map((row) => ({
      version: row.version,
      rulebook: asRulebook(row.rulebook),
      note: row.note,
      createdAt: iso(row.created_at),
    })),
    {
      version: 0,
      rulebook: DEFAULT_RULEBOOK,
      note: "Default",
      createdAt: null,
    },
  ];
}

/** Saves the next version, counted and inserted under one lock. A null cap skips the count. */
export async function insertRulebook(
  owner: Owner,
  rulebook: Rulebook,
  note: string | null,
  dailyCap: number | null,
): Promise<{ version: number } | { refusal: string }> {
  return database()
    .transaction()
    .execute(async (tx) => {
      await lock(tx, `operator-rulebook:${owner}`);
      if (dailyCap !== null) {
        const { count } = await tx
          .selectFrom("operator.rulebooks")
          .select((eb) =>
            eb.cast<number>(eb.fn.countAll(), "integer").as("count"),
          )
          .where("owner", "=", owner)
          .where("created_at", ">", sql<string>`now() - interval '1 day'`)
          .executeTakeFirstOrThrow();
        if (count >= dailyCap)
          return {
            refusal: `That's ${dailyCap} Rulebook versions today. Try again tomorrow.`,
          };
      }
      const row = await tx
        .insertInto("operator.rulebooks")
        .columns(["owner", "version", "rulebook", "note"])
        .expression((eb) =>
          eb
            .selectFrom("operator.rulebooks")
            .select((s) => [
              s.val(owner).as("owner"),
              sql<number>`coalesce(max(${s.ref("version")}), 0) + 1`.as(
                "version",
              ),
              json(rulebook).as("rulebook"),
              s.val(note).as("note"),
            ])
            .where("owner", "=", owner),
        )
        .returning("version")
        .executeTakeFirstOrThrow();
      return { version: row.version };
    });
}

// Manifests -------------------------------------------------------------------------------

export type ManifestParsed = {
  vessel?: string;
  voyage?: string;
  lines: ManifestRow[];
  problems: string[];
};

/** A Manifest's row as the services read it: its words and its parse narrowed. */
export type ManifestRecord = Omit<
  Row<"operator.manifests">,
  "created_at" | "kind" | "status" | "parsed"
> & {
  kind: "csv" | "pdf";
  status: "pending" | "read" | "failed";
  parsed: ManifestParsed | null;
};

const MANIFEST_COLUMNS = [
  "id",
  "owner",
  "name",
  "kind",
  "storage_path",
  "status",
  "body",
  "parsed",
] as const;

export async function countManifestsSince(owner: Owner, since: Date) {
  const { count } = await database()
    .selectFrom("operator.manifests")
    .select((eb) => eb.cast<number>(eb.fn.countAll(), "integer").as("count"))
    .where("owner", "=", owner)
    .where("created_at", ">", since.toISOString())
    .executeTakeFirstOrThrow();
  return count;
}

export async function insertManifest(input: {
  id: string;
  owner: Owner;
  name: string;
  kind: "csv" | "pdf";
  storagePath: string;
}) {
  await database()
    .insertInto("operator.manifests")
    .values({
      id: input.id,
      owner: input.owner,
      name: input.name,
      kind: input.kind,
      storage_path: input.storagePath,
    })
    .execute();
}

export async function ownedManifest(
  owner: Owner,
  id: string,
): Promise<ManifestRecord | null> {
  if (!isUuid(id)) return null;
  const row = await database()
    .selectFrom("operator.manifests")
    .select(MANIFEST_COLUMNS)
    .where("id", "=", id)
    .where("owner", "=", owner)
    .executeTakeFirst();
  // `kind`, `status` and `parsed` are written only by this module, in these shapes.
  return (row as ManifestRecord | undefined) ?? null;
}

export async function saveManifestRead(
  id: string,
  body: string,
  parsed: ManifestParsed,
) {
  await database()
    .updateTable("operator.manifests")
    .set({ status: "read", body, parsed: json(parsed) })
    .where("id", "=", id)
    .execute();
}

export async function failManifest(id: string) {
  await database()
    .updateTable("operator.manifests")
    .set({ status: "failed" })
    .where("id", "=", id)
    .execute();
}

export function manifestSummary(row: ManifestRecord): ManifestSummary {
  return {
    id: row.id,
    name: row.name,
    rows: row.parsed?.lines.length ?? 0,
    vessel: row.parsed?.vessel ?? null,
    voyage: row.parsed?.voyage ?? null,
    problems: row.parsed?.problems ?? [],
  };
}

export async function manifestsOf(owner: Owner): Promise<ManifestSummary[]> {
  const rows = await database()
    .selectFrom("operator.manifests")
    .select(MANIFEST_COLUMNS)
    .where("owner", "=", owner)
    .where("status", "=", "read")
    .orderBy("created_at", "desc")
    .limit(30)
    .execute();
  return (rows as ManifestRecord[]).map(manifestSummary);
}

// Runs ------------------------------------------------------------------------------------

/**
 * A Run's row as the services read it: every column but the client call's
 * lease, its words and jsonb narrowed to what this module writes, and the
 * pending Approval when the query joined it. Timestamps are ISO strings.
 */
export type RunRow = Omit<
  Row<"operator.runs">,
  "client_busy_until" | keyof RunWords
> &
  RunWords & {
    /** The pending Approval, when the query joined it. */
    pending?: PendingApproval | null;
  };

type RunWords = {
  driver: Driver;
  model: ModelId | null;
  rulebook: unknown;
  status: RunStatus;
  stopped_by: StopReason | null;
  verdict: Verdict | null;
  findings: Finding[];
  metrics: Partial<RunMetrics>;
};

/** A Run with its pending Approval: what `RunRow` holds. */
const runsWithPending = () =>
  database()
    .selectFrom("operator.runs as r")
    .select([
      "r.id",
      "r.owner",
      "r.visitor_hash",
      "r.driver",
      "r.task_id",
      "r.title",
      "r.brief",
      "r.manifest_id",
      "r.manifest_name",
      "r.model",
      "r.rulebook_version",
      "r.rulebook",
      "r.stubbed",
      "r.status",
      "r.stopped_by",
      "r.verdict",
      "r.findings",
      "r.metrics",
      "r.cost_usd",
      "r.error",
      "r.summary",
      "r.workflow_run_id",
      "r.screen_secret",
      "r.started_at",
      "r.ended_at",
    ])
    .select((eb) =>
      eb
        .selectFrom("operator.approvals as a")
        .select("a.pending")
        .whereRef("a.run_id", "=", "r.id")
        .where("a.status", "=", "pending")
        .orderBy("a.created_at", "desc")
        .limit(1)
        .as("pending"),
    );

/** The columns and pending Approval of `runsWithPending`, as the services read them. */
const asRunRow = (row: unknown) => row as RunRow;

export type RunLimits = {
  perVisitorPerHour: number;
  perOwnerPerDay: number;
  activePerOwner: number;
};

export type NewRun = {
  owner: Owner;
  visitorHash: string;
  driver: Driver;
  taskId: string | null;
  title: string;
  brief: string;
  manifestId: string | null;
  manifestName: string | null;
  model: ModelId | null;
  rulebookVersion: number;
  rulebook: Rulebook;
  stubbed: boolean;
  screenSecret: string | null;
  /** A hand Run is over when it is filed. */
  finished?: {
    verdict: Verdict;
    findings: Finding[];
    metrics: RunMetrics;
  };
  limits: RunLimits | null;
};

/**
 * Inserts a Run under the limits, counted and inserted under one lock per
 * Owner so two starts cannot both pass the count. Null limits (the e2e
 * bypass) skip the counts but not the one-live-Screen rule's lock.
 */
export async function createRun(
  input: NewRun,
): Promise<{ runId: string } | { refusal: string }> {
  return database()
    .transaction()
    .execute(async (tx) => {
      await lock(tx, `operator-run:${input.owner}`);
      const live = input.driver !== "hand";
      if (input.limits) {
        const count = () =>
          tx
            .selectFrom("operator.runs")
            .select((eb) =>
              eb.cast<number>(eb.fn.countAll(), "integer").as("n"),
            );
        const counts = await tx
          .selectNoFrom([
            count()
              .where((eb) =>
                eb.and([
                  eb("visitor_hash", "=", input.visitorHash),
                  // Hand attempts and live Runs each count apart.
                  sql<boolean>`(${eb.ref("driver")} = 'hand') = ${!live}`,
                  eb("started_at", ">", sql<string>`now() - interval '1 hour'`),
                ]),
              )
              .$asScalar()
              .as("hour"),
            count()
              .where("owner", "=", input.owner)
              .where("driver", "<>", "hand")
              .where("started_at", ">", sql<string>`now() - interval '1 day'`)
              .$asScalar()
              .as("day"),
            count()
              .where("owner", "=", input.owner)
              .where("driver", "<>", "hand")
              .where("status", "in", GOING)
              .where(
                "started_at",
                ">",
                sql<string>`now() - make_interval(mins => ${STALE_RUN_MINUTES})`,
              )
              .$asScalar()
              .as("active"),
          ])
          .executeTakeFirstOrThrow();
        if (counts.hour >= input.limits.perVisitorPerHour)
          return {
            refusal: `That's ${input.limits.perVisitorPerHour} in the last hour. Try again later.`,
          };
        if (live && counts.day >= input.limits.perOwnerPerDay)
          return {
            refusal: `That's ${input.limits.perOwnerPerDay} Runs today. Try again tomorrow.`,
          };
        if (live && counts.active >= input.limits.activePerOwner)
          return {
            refusal:
              "A Run is already going. Watch it finish or stop it, then start another.",
          };
      }
      const done = input.finished;
      const row = await tx
        .insertInto("operator.runs")
        .values({
          owner: input.owner,
          visitor_hash: input.visitorHash,
          driver: input.driver,
          task_id: input.taskId,
          title: input.title,
          brief: input.brief,
          manifest_id: input.manifestId,
          manifest_name: input.manifestName,
          model: input.model,
          rulebook_version: input.rulebookVersion,
          rulebook: json(input.rulebook),
          stubbed: input.stubbed,
          screen_secret: input.screenSecret,
          status: done ? "completed" : "queued",
          verdict: done?.verdict ?? null,
          findings: json(done?.findings ?? []),
          metrics: json(done?.metrics ?? {}),
          ended_at: done ? sql<string>`now()` : null,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return { runId: row.id };
    });
}

/** A visitor's hand attempts since a time: the cheap check before a replay. */
export async function countHandRunsSince(visitorHash: string, since: Date) {
  const { count } = await database()
    .selectFrom("operator.runs")
    .select((eb) => eb.cast<number>(eb.fn.countAll(), "integer").as("count"))
    .where("visitor_hash", "=", visitorHash)
    .where("driver", "=", "hand")
    .where("started_at", ">", since.toISOString())
    .executeTakeFirstOrThrow();
  return count;
}

export async function ownedRun(
  owner: Owner,
  runId: string,
): Promise<RunRow | null> {
  if (!isUuid(runId)) return null;
  const row = await runsWithPending()
    .where("r.id", "=", runId)
    .where("r.owner", "=", owner)
    .executeTakeFirst();
  return row ? asRunRow(row) : null;
}

/** Whether the Run is the Owner's: one index probe, for reads that need no more of the row (a Frame). */
export async function isOwnedRun(owner: Owner, runId: string) {
  if (!isUuid(runId)) return false;
  const rows = await database()
    .selectFrom("operator.runs")
    .select(sql<number>`1`.as("one"))
    .where("id", "=", runId)
    .where("owner", "=", owner)
    .execute();
  return rows.length > 0;
}

/** For the workflow and the stream, which hold a run id a checked function gave them. */
export async function getRunRow(runId: string): Promise<RunRow | null> {
  if (!isUuid(runId)) return null;
  const row = await runsWithPending()
    .where("r.id", "=", runId)
    .executeTakeFirst();
  return row ? asRunRow(row) : null;
}

export async function runStatus(runId: string): Promise<RunStatus | null> {
  const row = await database()
    .selectFrom("operator.runs")
    .select("status")
    .where("id", "=", runId)
    .executeTakeFirst();
  // Written only from RunStatus.
  return (row?.status as RunStatus | undefined) ?? null;
}

export async function runsOf(owner: Owner, limit: number): Promise<RunRow[]> {
  const rows = await runsWithPending()
    .where("r.owner", "=", owner)
    .orderBy("r.started_at", "desc")
    .limit(limit)
    .execute();
  return rows.map(asRunRow);
}

export type RunPatch = Partial<{
  status: RunStatus;
  stopped_by: StopReason;
  verdict: Verdict;
  findings: Finding[];
  metrics: RunMetrics;
  cost_usd: number;
  error: string;
  summary: string;
  workflow_run_id: string;
}>;

/** What an update of a Run sets: values, or expressions (`jsonb(...)`). */
type RunUpdate = UpdateObject<DB, "operator.runs">;

/**
 * A patch as the values an update sets: its keys only, jsonb sent as JSON.
 * A key given as undefined writes null, as the pool's `undefined: null` did.
 */
function patchColumns(patch: RunPatch): RunUpdate {
  const { findings, metrics, cost_usd, ...plain } = patch;
  const values: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(plain)) values[key] = value ?? null;
  // numeric: sent as text, as the pool sent a number.
  if ("cost_usd" in patch)
    values.cost_usd = cost_usd === undefined ? null : String(cost_usd);
  if (findings !== undefined) values.findings = json(findings);
  if (metrics !== undefined) values.metrics = json(metrics);
  // Keys of RunPatch only, every one a column of operator.runs.
  return values as RunUpdate;
}

/** Updates a Run that is still going. A Run that ended keeps what it ended with. */
export async function updateRun(runId: string, patch: RunPatch) {
  const values = patchColumns(patch);
  if (Object.keys(values).length === 0) return;
  await database()
    .updateTable("operator.runs")
    .set(values)
    .where("id", "=", runId)
    .where("status", "in", GOING)
    .execute();
}

/** The workflow's id, written whatever the status: stop needs it even on a Run that just ended. */
export async function setWorkflowRun(runId: string, workflowRunId: string) {
  await database()
    .updateTable("operator.runs")
    .set({ workflow_run_id: workflowRunId })
    .where("id", "=", runId)
    .execute();
}

/**
 * Moves a Run between two going states (running and paused). False when the
 * Run is not in `from` any more: it ended, and whoever asked must not act.
 */
export async function moveRun(
  runId: string,
  from: RunStatus[],
  to: "running" | "paused",
): Promise<boolean> {
  const rows = await database()
    .updateTable("operator.runs")
    .set({ status: to })
    .where("id", "=", runId)
    .where("status", "in", from)
    .returning("id")
    .execute();
  return rows.length > 0;
}

/**
 * Ends a Run still going; a Run already ended keeps its status. True only for
 * the call that ended it.
 */
export async function endRunIfGoing(
  runId: string,
  patch: RunPatch & { status: "completed" | "failed" | "stopped" },
): Promise<boolean> {
  const rows = await database()
    .updateTable("operator.runs")
    .set({ ...patchColumns(patch), ended_at: sql<string>`now()` })
    .where("id", "=", runId)
    .where("status", "in", GOING)
    .returning("id")
    .execute();
  return rows.length > 0;
}

export function metricsOf(row: Pick<RunRow, "metrics">): RunMetrics {
  return { ...EMPTY_METRICS, ...(row.metrics ?? {}) };
}

export function toSummary(row: RunRow): RunSummary {
  return {
    id: row.id,
    driver: row.driver,
    taskId: row.task_id,
    title: row.title,
    brief: row.brief,
    manifestName: row.manifest_name,
    model: row.model,
    status: row.status,
    stoppedBy: row.stopped_by,
    verdict: row.verdict,
    error: row.error,
    costUsd: Number(row.cost_usd),
    metrics: metricsOf(row),
    rulebookVersion: row.rulebook_version,
    startedAt: iso(row.started_at),
    endedAt: row.ended_at ? iso(row.ended_at) : null,
    pending: isOver(row.status) ? null : (row.pending ?? null),
  };
}

export const runRulebook = (row: Pick<RunRow, "rulebook">) =>
  asRulebook(row.rulebook);

// Events: the Trail -----------------------------------------------------------------------

/** Appends events in order. Each is one row; the Trail is never edited. */
export async function insertEvents(runId: string, events: RunEventInput[]) {
  if (events.length === 0) return;
  await database()
    .insertInto("operator.run_events")
    .values(
      events.map((event) => ({
        run_id: runId,
        type: event.type,
        data: json(event),
      })),
    )
    .execute();
}

export async function eventsAfter(
  runId: string,
  after: number,
  limit: number,
): Promise<RunEvent[]> {
  const rows = await database()
    .selectFrom("operator.run_events")
    .select(["seq", "at", "data"])
    .where("run_id", "=", runId)
    .where("seq", ">", after)
    .orderBy("seq", "asc")
    .limit(limit)
    .execute();
  return rows.map(
    (row) =>
      // `data` is the RunEventInput `insertEvents` wrote.
      ({
        ...(row.data as RunEventInput),
        seq: row.seq,
        at: new Date(row.at).getTime(),
      }) as RunEvent,
  );
}

// Approvals -------------------------------------------------------------------------------

/** An Approval's row as the services read it: its status and pending Action narrowed. */
export type ApprovalRow = Omit<
  Row<"operator.approvals">,
  "created_at" | "decided_at" | "pending" | "status"
> & {
  pending: PendingApproval;
  status: "pending" | "approved" | "refused" | "expired";
};

const APPROVAL_COLUMNS = [
  "id",
  "run_id",
  "fingerprint",
  "pending",
  "status",
  "hook_token",
] as const;

export async function insertApproval(input: {
  id: string;
  runId: string;
  fingerprint: string;
  pending: PendingApproval;
  hookToken: string | null;
}) {
  await database()
    .insertInto("operator.approvals")
    .values({
      id: input.id,
      run_id: input.runId,
      fingerprint: input.fingerprint,
      pending: json(input.pending),
      hook_token: input.hookToken,
    })
    .execute();
}

/**
 * Decides an Approval that is still pending. Null when it was already decided
 * (a second click, or the harness expired it first): the first decision stands.
 */
export async function decideApprovalRow(
  runId: string,
  approvalId: string,
  status: "approved" | "refused" | "expired",
): Promise<ApprovalRow | null> {
  if (!isUuid(approvalId)) return null;
  const row = await database()
    .updateTable("operator.approvals")
    .set({ status, decided_at: sql<string>`now()` })
    .where("id", "=", approvalId)
    .where("run_id", "=", runId)
    .where("status", "=", "pending")
    .returning(APPROVAL_COLUMNS)
    .executeTakeFirst();
  // `pending` and `status` are written only by this module, in these shapes.
  return (row as ApprovalRow | undefined) ?? null;
}

export async function approvalRow(
  runId: string,
  approvalId: string,
): Promise<ApprovalRow | null> {
  if (!isUuid(approvalId)) return null;
  const row = await database()
    .selectFrom("operator.approvals")
    .select(APPROVAL_COLUMNS)
    .where("id", "=", approvalId)
    .where("run_id", "=", runId)
    .executeTakeFirst();
  return (row as ApprovalRow | undefined) ?? null;
}

/**
 * How long a Run has waited for people so far: the time from each Approval
 * opening to its decision, or to now for one still pending. A pause is the
 * harness's wait, not the driver's, so it is not counted against the Run's
 * time cap (the workflow does the same with its own clock).
 */
export async function pausedMsOf(runId: string): Promise<number> {
  const row = await database()
    .selectFrom("operator.approvals")
    .select((eb) =>
      sql<number>`coalesce(sum(
        extract(epoch from (coalesce(${eb.ref("decided_at")}, now()) - ${eb.ref("created_at")})) * 1000
      ), 0)::float8`.as("ms"),
    )
    .where("run_id", "=", runId)
    .executeTakeFirst();
  return Math.max(0, Math.round(row?.ms ?? 0));
}

/** How long one client call may hold its Run: longer than the slowest call (`run_code`, then the checks). */
export const CLIENT_CALL_LEASE_SECONDS = 120;

/**
 * Claims a client-driven Run for one MCP call. False when another call on
 * the same Run is still going (or the Run is not running): the caller must
 * not act. The claim is a lease, so a call whose function died frees it.
 */
export async function claimClientCall(runId: string): Promise<boolean> {
  const rows = await database()
    .updateTable("operator.runs")
    .set({
      client_busy_until: sql<string>`now() + make_interval(secs => ${CLIENT_CALL_LEASE_SECONDS})`,
    })
    .where("id", "=", runId)
    .where("driver", "=", "client")
    .where("status", "=", "running")
    .where((eb) =>
      eb.or([
        eb("client_busy_until", "is", null),
        eb("client_busy_until", "<", sql<string>`now()`),
      ]),
    )
    .returning("id")
    .execute();
  return rows.length > 0;
}

/** Frees a Run a client call claimed. Whatever the Run's status: a call that ended it frees it too. */
export async function releaseClientCall(runId: string) {
  await database()
    .updateTable("operator.runs")
    .set({ client_busy_until: null })
    .where("id", "=", runId)
    .execute();
}

/** Fingerprints a person approved in a Run, for the checks at the end. */
export async function approvedFingerprints(runId: string): Promise<string[]> {
  const rows = await database()
    .selectFrom("operator.approvals")
    .select("fingerprint")
    .where("run_id", "=", runId)
    .where("status", "=", "approved")
    .orderBy("created_at")
    .execute();
  return rows.map((row) => row.fingerprint);
}

/** Expires whatever is still pending when a Run ends, so nothing waits on a dead Run. */
export async function expirePending(runId: string) {
  await database()
    .updateTable("operator.approvals")
    .set({ status: "expired", decided_at: sql<string>`now()` })
    .where("run_id", "=", runId)
    .where("status", "=", "pending")
    .execute();
}
