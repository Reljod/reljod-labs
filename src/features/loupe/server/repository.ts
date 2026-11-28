import "server-only";
import type { UpdateObject } from "kysely";
import { type Database, type DB, database, jsonb, type Row, sql } from "@/db";
import type { Json } from "@/db/types.generated";
import type { Owner } from "@/features/access/domain/owner";
import { LimitError } from "@/platform/errors";
import type { RateLimiter } from "@/platform/rate/limiter";
import type { AuditAction, AuditEvent } from "../domain/api";
import type {
  ExaminationStatus,
  ExaminationSummary,
  StoredEvent,
  TrailEvent,
  TrailEventInput,
  UploadSummary,
} from "../domain/contract";
import {
  DEFAULT_RULEBOOK,
  diffRulebooks,
  type Rulebook,
  type RulebookVersion,
  rulebookSchema,
} from "../domain/rules";
import {
  type ExaminationPatch,
  type ExaminationPulse,
  type ExaminationRow,
  type ExaminationState,
  emptyState,
  isUuid,
  toSummary,
} from "./examination";
import type {
  AuditDetail,
  AuditRepository,
  ExaminationRepository,
  RateKind,
  RulebookRepository,
  TrailRepository,
  UploadRepository,
  UploadRow,
} from "./ports";

/*
 * Every read and write of Loupe's saved data, through the typed client. Each
 * function takes the Owner and scopes to it (ADR 0011); none calls the gate,
 * which the entry point (route, page, MCP token) has already passed. The
 * services reach them through the repositories at the bottom of this file.
 */

/** App data as a `jsonb` value: JSON-serialisable by construction. */
const json = (value: unknown) => jsonb(value as Json);

/** An advisory lock held until the transaction ends. */
const lock = (db: Database, key: string) =>
  sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(db);

// Owners ---------------------------------------------------------------------------

/** The Owner's one top-level row; every other row cascades from it. */
async function ensureOwner(owner: Owner, db: Database = database()) {
  await db
    .insertInto("loupe.owners")
    .values({ owner })
    .onConflict((conflict) => conflict.doNothing())
    .execute();
}

// Rows -------------------------------------------------------------------------------

function stateOf(value: unknown): ExaminationState {
  const base = emptyState();
  if (!value || typeof value !== "object") return base;
  const given = value as Partial<ExaminationState>;
  return {
    ...base,
    ...given,
    counters: { ...base.counters, ...(given.counters ?? {}) },
  };
}

const iso = (value: Date | string) =>
  value instanceof Date ? value.toISOString() : new Date(value).toISOString();

/** A stored Rulebook, or the Defaults when a row from an older shape no longer parses. */
function rulebookOf(value: unknown): Rulebook {
  const parsed = rulebookSchema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_RULEBOOK;
}

/**
 * An Examination as the services see it. Its text and jsonb columns hold
 * what this file wrote; the state and the Rulebook are re-read leniently.
 */
function toRow(raw: Row<"loupe.examinations">): ExaminationRow {
  return {
    // The other jsonb and text columns hold what `create` and `update` wrote.
    ...(raw as unknown as Omit<
      ExaminationRow,
      "cost_usd" | "state" | "rulebook" | "pages" | "findings"
    >),
    cost_usd: Number(raw.cost_usd),
    state: stateOf(raw.state),
    rulebook: rulebookOf(raw.rulebook),
    pages: Array.isArray(raw.pages)
      ? (raw.pages as ExaminationRow["pages"])
      : [],
    findings: Array.isArray(raw.findings)
      ? (raw.findings as ExaminationRow["findings"])
      : [],
    started_at: iso(raw.started_at),
    ended_at: raw.ended_at ? iso(raw.ended_at) : null,
  };
}

// Rulebooks -------------------------------------------------------------------------

const DEFAULT_VERSION: RulebookVersion = {
  version: 0,
  rulebook: DEFAULT_RULEBOOK,
  createdAt: new Date(0).toISOString(),
  note: null,
  changes: [],
};

type RulebookRow = Pick<
  Row<"loupe.rulebooks">,
  "version" | "rulebook" | "note" | "changes" | "created_at"
>;

const RULEBOOK_COLUMNS = [
  "version",
  "rulebook",
  "note",
  "changes",
  "created_at",
] as const;

function toVersion(row: RulebookRow): RulebookVersion {
  return {
    version: row.version,
    rulebook: rulebookOf(row.rulebook),
    createdAt: iso(row.created_at),
    note: row.note,
    changes: Array.isArray(row.changes) ? (row.changes as string[]) : [],
  };
}

async function currentRulebook(
  owner: Owner,
  db: Database = database(),
): Promise<RulebookVersion> {
  const row = await db
    .selectFrom("loupe.rulebooks")
    .select(RULEBOOK_COLUMNS)
    .where("owner", "=", owner)
    .orderBy("version", "desc")
    .limit(1)
    .executeTakeFirst();
  return row ? toVersion(row) : DEFAULT_VERSION;
}

/** How many rows of the Owner's a table got in the last day. */
async function usedToday(
  db: Database,
  table: "loupe.rulebooks" | "loupe.uploads",
  owner: Owner,
) {
  const row = await db
    .selectFrom(table)
    .select((eb) => eb.cast<number>(eb.fn.countAll(), "integer").as("used"))
    .where("owner", "=", owner)
    .where("created_at", ">", sql<string>`now() - interval '1 day'`)
    .executeTakeFirstOrThrow();
  return row.used;
}

export const rulebookRepository: RulebookRepository = {
  async list(owner) {
    const rows = await database()
      .selectFrom("loupe.rulebooks")
      .select(RULEBOOK_COLUMNS)
      .where("owner", "=", owner)
      .orderBy("version", "desc")
      .limit(100)
      .execute();
    return [...rows.map(toVersion), DEFAULT_VERSION];
  },

  current: (owner) => currentRulebook(owner),

  insert(input) {
    return database()
      .transaction()
      .execute(async (trx) => {
        await ensureOwner(input.owner, trx);
        await lock(trx, `loupe:rulebook:${input.owner}`);
        if (input.perDay !== null) {
          const used = await usedToday(trx, "loupe.rulebooks", input.owner);
          if (used >= input.perDay) return { over: used };
        }
        const before = await currentRulebook(input.owner, trx);
        const changes = diffRulebooks(before.rulebook, input.rulebook);
        if (changes.length === 0) return { unchanged: true as const };
        const version = before.version + 1;
        await trx
          .insertInto("loupe.rulebooks")
          .values({
            owner: input.owner,
            version,
            rulebook: json(input.rulebook),
            note: input.note,
            changes: json(changes),
          })
          .execute();
        await appendAudit(
          input.owner,
          "rulebook.saved",
          input.via,
          { version, changes: changes.length, note: input.note },
          trx,
        );
        return { version, changes };
      });
  },
};

// Uploads ---------------------------------------------------------------------------

function toUpload(row: UploadRow): UploadSummary {
  return {
    id: row.id,
    title: row.title,
    kind: row.kind,
    format: row.format,
    bytes: Number(row.bytes),
    forgery: row.forgery,
    createdAt: iso(row.created_at),
  };
}

const asUpload = (row: Row<"loupe.uploads">) => row as UploadRow;

export const uploadRepository: UploadRepository = {
  insert(input) {
    return database()
      .transaction()
      .execute(async (trx) => {
        await ensureOwner(input.owner, trx);
        await lock(trx, `loupe:upload:${input.owner}`);
        if (input.perDay !== null) {
          const used = await usedToday(trx, "loupe.uploads", input.owner);
          if (used >= input.perDay) return { over: used };
        }
        await trx
          .insertInto("loupe.uploads")
          .values({
            id: input.id,
            owner: input.owner,
            title: input.title,
            kind: input.kind,
            format: input.format,
            content_type: input.contentType,
            bytes: input.bytes,
            storage_path: input.storagePath,
            forgery: input.forgery ? json(input.forgery) : null,
            visitor_hash: input.visitorHash,
          })
          .execute();
        await appendAudit(
          input.owner,
          input.forgery ? "forgery.created" : "upload.created",
          input.via,
          {
            uploadId: input.id,
            title: input.title,
            bytes: input.bytes,
            ...(input.forgery
              ? {
                  sampleId: input.forgery.sampleId,
                  edits: input.forgery.edits.length,
                }
              : {}),
          },
          trx,
        );
        return { ok: true as const };
      });
  },

  async owned(owner, uploadId) {
    if (!isUuid(uploadId)) return null;
    const row = await database()
      .selectFrom("loupe.uploads")
      .selectAll()
      .where("id", "=", uploadId)
      .where("owner", "=", owner)
      .executeTakeFirst();
    return row ? asUpload(row) : null;
  },

  async list(owner) {
    const rows = await database()
      .selectFrom("loupe.uploads")
      .selectAll()
      .where("owner", "=", owner)
      .orderBy("created_at", "desc")
      .limit(50)
      .execute();
    return rows.map((row) => toUpload(asUpload(row)));
  },
};

// Examinations ---------------------------------------------------------------------

type ExaminationUpdate = UpdateObject<DB, "loupe.examinations">;

/**
 * A patch as the values an update sets: undefined keys dropped, the jsonb
 * columns sent as JSON. A null stays SQL null, not JSON `null`.
 */
function assignments(patch: ExaminationPatch): ExaminationUpdate {
  const asJson = (value: unknown) =>
    value === undefined ? undefined : value === null ? null : json(value);
  // Every column a patch may carry, so a new one cannot be left out here.
  const all: {
    [column in keyof Required<ExaminationPatch>]: ExaminationUpdate[column];
  } = {
    status: patch.status,
    workflow_run_id: patch.workflow_run_id,
    cost_usd: patch.cost_usd,
    kind: patch.kind,
    pages: asJson(patch.pages),
    findings: asJson(patch.findings),
    verdict: asJson(patch.verdict),
    score: asJson(patch.score),
    gate: asJson(patch.gate),
    stopped_by: patch.stopped_by,
    error: patch.error,
    rulebook_version: patch.rulebook_version,
    rulebook: asJson(patch.rulebook),
  };
  return Object.fromEntries(
    Object.entries(all).filter(([, value]) => value !== undefined),
  );
}

async function getExamination(
  examinationId: string,
): Promise<ExaminationRow | null> {
  if (!isUuid(examinationId)) return null;
  const row = await database()
    .selectFrom("loupe.examinations")
    .selectAll()
    .where("id", "=", examinationId)
    .executeTakeFirst();
  return row ? toRow(row) : null;
}

export const examinationRepository: ExaminationRepository = {
  /**
   * The counts and the insert run under advisory locks on the Owner and the
   * visitor, so two requests at once cannot both take the last place.
   */
  create(input) {
    return database()
      .transaction()
      .execute(async (trx) => {
        await ensureOwner(input.owner, trx);
        await lock(trx, `loupe:owner:${input.owner}`);
        await lock(trx, `loupe:visitor:${input.visitorHash}`);
        if (input.limits) {
          const stale = `${Math.round(input.limits.staleMs / 1000)} seconds`;
          // The Owner's and the visitor's counts in one round trip.
          const { active, today, hour } = await trx
            .selectNoFrom((eb) => [
              eb
                .selectFrom("loupe.examinations")
                .select((inner) =>
                  inner.cast<number>(inner.fn.countAll(), "integer").as("n"),
                )
                .where("owner", "=", input.owner)
                .where("status", "in", ["queued", "running"])
                .where(
                  "started_at",
                  ">",
                  sql<string>`now() - ${stale}::interval`,
                )
                .$asScalar()
                .$notNull()
                .as("active"),
              eb
                .selectFrom("loupe.examinations")
                .select((inner) =>
                  inner.cast<number>(inner.fn.countAll(), "integer").as("n"),
                )
                .where("owner", "=", input.owner)
                .where("started_at", ">", sql<string>`now() - interval '1 day'`)
                .$asScalar()
                .$notNull()
                .as("today"),
              eb
                .selectFrom("loupe.examinations")
                .select((inner) =>
                  inner.cast<number>(inner.fn.countAll(), "integer").as("n"),
                )
                .where("visitor_hash", "=", input.visitorHash)
                .where(
                  "started_at",
                  ">",
                  sql<string>`now() - interval '1 hour'`,
                )
                .$asScalar()
                .$notNull()
                .as("hour"),
            ])
            .executeTakeFirstOrThrow();
          if (active >= input.limits.activePerOwner)
            return { over: "active" as const, count: active };
          if (today >= input.limits.perOwnerPerDay)
            return { over: "day" as const, count: today };
          if (hour >= input.limits.perVisitorPerHour)
            return { over: "hour" as const, count: hour };
        }
        const { id } = await trx
          .insertInto("loupe.examinations")
          .values({
            owner: input.owner,
            visitor_hash: input.visitorHash,
            title: input.title,
            kind: input.kind,
            format: input.format,
            source: json(input.source),
            is_forgery: input.isForgery,
            model: input.model,
            examiner: input.driver === "examiner",
            rulebook_version: input.rulebookVersion,
            rulebook: json(input.rulebook),
            state: json(
              emptyState({
                driver: input.driver,
                origin: input.origin,
                stub: input.stub,
              }),
            ),
            via: input.via,
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        await appendAudit(
          input.owner,
          "examination.started",
          input.via,
          {
            examinationId: id,
            title: input.title,
            source: input.source.kind,
            driver: input.driver,
            model: input.driver === "examiner" ? input.model : null,
            rulebookVersion: input.rulebookVersion,
          },
          trx,
        );
        return { examinationId: id };
      });
  },

  get: getExamination,

  async owned(owner, examinationId) {
    if (!isUuid(examinationId)) return null;
    const row = await database()
      .selectFrom("loupe.examinations")
      .selectAll()
      .where("id", "=", examinationId)
      .where("owner", "=", owner)
      .executeTakeFirst();
    return row ? toRow(row) : null;
  },

  async owns(owner, examinationId) {
    if (!isUuid(examinationId)) return false;
    const rows = await database()
      .selectFrom("loupe.examinations")
      .select(sql.lit(1).as("one"))
      .where("id", "=", examinationId)
      .where("owner", "=", owner)
      .execute();
    return rows.length > 0;
  },

  async pulse(examinationId) {
    if (!isUuid(examinationId)) return null;
    const raw = await database()
      .selectFrom("loupe.examinations")
      .select((eb) => [
        "id",
        "owner",
        "status",
        "started_at",
        "visitor_hash",
        "verdict",
        "error",
        sql<
          ExaminationPulse["driver"] | null
        >`${eb.ref("state")}->>'driver'`.as("driver"),
        eb
          .cast<number>(
            eb.fn<number>("jsonb_array_length", ["pages"]),
            "integer",
          )
          .as("page_count"),
        sql<boolean | null>`(${eb.ref("state")}->>'stub')::boolean`.as("stub"),
        sql<string | null>`${eb.ref("state")}->>'origin'`.as("origin"),
      ])
      .where("id", "=", examinationId)
      .executeTakeFirst();
    if (!raw) return null;
    const { page_count, stub, origin, driver, started_at, ...rest } = raw;
    return {
      ...(rest as Omit<
        ExaminationPulse,
        "started_at" | "pageCount" | "stub" | "origin" | "driver"
      >),
      started_at: iso(started_at),
      pageCount: page_count,
      stub: stub === true,
      origin: origin ?? "",
      driver: driver ?? "examiner",
    };
  },

  async list(owner): Promise<ExaminationSummary[]> {
    const rows = await database()
      .selectFrom("loupe.examinations")
      .select((eb) => [
        "id",
        "owner",
        "title",
        "kind",
        "format",
        "source",
        "is_forgery",
        "status",
        "model",
        "examiner",
        "rulebook_version",
        "workflow_run_id",
        "cost_usd",
        "findings",
        "verdict",
        "score",
        "gate",
        "stopped_by",
        "error",
        "visitor_hash",
        "via",
        "started_at",
        "ended_at",
        // A summary needs neither the pages, the state nor the Rulebook.
        sql<Json>`'[]'::jsonb`.as("pages"),
        sql<Json>`jsonb_build_object('driver', coalesce(${eb.ref("state")}->>'driver', 'examiner'))`.as(
          "state",
        ),
        sql<Json>`'null'::jsonb`.as("rulebook"),
      ])
      .where("owner", "=", owner)
      .orderBy("started_at", "desc")
      .limit(40)
      .execute();
    return rows.map((row) => toSummary(toRow(row)));
  },

  async update(examinationId, patch) {
    const values = assignments(patch);
    if (Object.keys(values).length === 0) return;
    await database()
      .updateTable("loupe.examinations")
      .set(values)
      .where("id", "=", examinationId)
      .execute();
  },

  async endIfGoing(examinationId, patch) {
    const values = {
      ...assignments(patch),
      ended_at: new Date().toISOString(),
    };
    const rows = await database()
      .updateTable("loupe.examinations")
      .set(values)
      .where("id", "=", examinationId)
      .where("status", "in", ["queued", "running"])
      .returning("id")
      .execute();
    return rows.length > 0;
  },

  /**
   * `change` returns the next state and whatever the caller wants back, or a
   * refusal, which leaves the state as it was.
   */
  mutate(examinationId, change) {
    return database()
      .transaction()
      .execute(async (trx) => {
        const found = await trx
          .selectFrom("loupe.examinations")
          .selectAll()
          .where("id", "=", examinationId)
          .forUpdate()
          .executeTakeFirst();
        if (!found) return { refusal: "No such Examination." };
        const row = toRow(found);
        const next = change(row);
        if ("refusal" in next) return next;
        await trx
          .updateTable("loupe.examinations")
          .set({ ...assignments(next.patch ?? {}), state: json(next.state) })
          .where("id", "=", examinationId)
          .execute();
        return {
          result: next.result,
          row: {
            ...row,
            ...(next.patch ?? {}),
            state: next.state,
          } as ExaminationRow,
        };
      });
  },
};

/** For the Sandbox: whether a command should still run. */
export async function examinationStatus(
  examinationId: string,
): Promise<ExaminationStatus | null> {
  if (!isUuid(examinationId)) return null;
  const row = await database()
    .selectFrom("loupe.examinations")
    .select("status")
    .where("id", "=", examinationId)
    .executeTakeFirst();
  return (row?.status as ExaminationStatus | undefined) ?? null;
}

// The Trail --------------------------------------------------------------------------

type EventRow = Pick<
  Row<"loupe.examination_events">,
  "seq" | "at" | "type" | "payload"
>;

function toEvent(row: EventRow): StoredEvent {
  return {
    ...(row.payload as Record<string, unknown>),
    type: row.type,
    seq: Number(row.seq),
    at: new Date(row.at).getTime(),
  } as TrailEvent & { seq: number };
}

export const trailRepository: TrailRepository = {
  async append(examinationId, events) {
    if (events.length === 0) return;
    const rows = events.map((event) => {
      const {
        type,
        at: _at,
        ...payload
      } = event as TrailEventInput & {
        at?: number;
      };
      return {
        examination_id: examinationId,
        type,
        payload: json(payload),
      };
    });
    // One statement, so the events of one call get consecutive seqs in order.
    await database()
      .insertInto("loupe.examination_events")
      .values(rows)
      .execute();
  },

  async after(examinationId, after, limit = 500) {
    if (!isUuid(examinationId)) return [];
    const rows = await database()
      .selectFrom("loupe.examination_events")
      .select(["seq", "at", "type", "payload"])
      .where("examination_id", "=", examinationId)
      .where("seq", ">", after)
      .orderBy("seq", "asc")
      .limit(limit)
      .execute();
    return rows.map(toEvent);
  },

  async all(examinationId) {
    if (!isUuid(examinationId)) return [];
    const rows = await database()
      .selectFrom("loupe.examination_events")
      .select(["seq", "at", "type", "payload"])
      .where("examination_id", "=", examinationId)
      .orderBy("seq", "asc")
      .limit(5000)
      .execute();
    return rows.map(toEvent);
  },
};

export async function recordModelCall(record: {
  examinationId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  costUsd: number;
  latencyMs: number;
}) {
  await database()
    .insertInto("loupe.model_calls")
    .values({
      examination_id: record.examinationId,
      model: record.model,
      input_tokens: record.inputTokens,
      output_tokens: record.outputTokens,
      cached_input_tokens: record.cachedInputTokens,
      cost_usd: Number(record.costUsd.toFixed(6)),
      latency_ms: Math.round(record.latencyMs),
    })
    .execute();
}

// The Audit trail ------------------------------------------------------------------

/**
 * Appends one Audit event. Inside a transaction (`db`) it stands or falls
 * with the write it records. Details hold ids, names and sizes only.
 */
async function appendAudit(
  owner: Owner,
  action: AuditAction,
  via: "app" | "mcp",
  detail: AuditDetail,
  db: Database = database(),
) {
  await db
    .insertInto("loupe.audit_events")
    .values({ owner, action, via, detail: jsonb(detail) })
    .execute();
}

export const auditRepository: AuditRepository = {
  ensureOwner: (owner) => ensureOwner(owner),
  append: (owner, action, via, detail) =>
    appendAudit(owner, action, via, detail),
  async list(owner): Promise<AuditEvent[]> {
    const rows = await database()
      .selectFrom("loupe.audit_events")
      .select(["id", "at", "action", "via", "detail"])
      .where("owner", "=", owner)
      .orderBy("id", "desc")
      .limit(200)
      .execute();
    return rows.map((row) => ({
      id: Number(row.id),
      at: iso(row.at),
      // Written only by `appendAudit`, from these types.
      action: row.action as AuditAction,
      via: row.via as "app" | "mcp",
      detail: (row.detail as AuditEvent["detail"]) ?? {},
    }));
  },
};

// Caps -----------------------------------------------------------------------------

/** One of Loupe's own caps: counted per visitor or per Owner, over a window of hours. */
export type OwnerCap = {
  by: "visitor" | "owner";
  limit: number;
  windowHours: number;
  /** What is counted, for the refusal ("Checks", "tokens"). */
  what: string;
};

/**
 * Loupe's caps outside an Examination's own, over `loupe.rate_events`. The
 * platform's `pgRateLimiter` counts per visitor or for everyone over
 * `<schema>.rate_hits`; Loupe also caps per Owner (re-evaluations, tokens)
 * and keeps its own table, so it implements the same contract here. The
 * count and the insert run under an advisory lock, so two requests at once
 * cannot both take the last place. A trusted visitor (the e2e suite) is
 * never limited.
 */
export function loupeRateLimiter(
  caps: Record<RateKind, OwnerCap>,
): RateLimiter<RateKind> {
  return {
    async take(kind, who, options = {}) {
      if (who.trusted) return;
      const owner = options.owner;
      if (!owner) throw new Error("Loupe's caps are taken for an Owner.");
      const cap = caps[kind];
      const key = cap.by === "visitor" ? who.hash : owner;
      const refusal = await database()
        .transaction()
        .execute(async (trx) => {
          await ensureOwner(owner, trx);
          await lock(trx, `loupe:rate:${kind}:${key}`);
          const window = `${cap.windowHours} hours`;
          const { used } = await trx
            .selectFrom("loupe.rate_events")
            .select((eb) =>
              eb.cast<number>(eb.fn.countAll(), "integer").as("used"),
            )
            .where((eb) =>
              cap.by === "visitor"
                ? eb("visitor_hash", "=", who.hash)
                : eb("owner", "=", owner),
            )
            .where("kind", "=", kind)
            .where("at", ">", sql<string>`now() - ${window}::interval`)
            .executeTakeFirstOrThrow();
          if (used >= cap.limit)
            return `That's ${used} ${cap.what} ${cap.windowHours === 1 ? "this hour" : "today"}. Try again later.`;
          await trx
            .insertInto("loupe.rate_events")
            .values({ owner, visitor_hash: who.hash, kind })
            .execute();
          return null;
        });
      if (refusal) throw new LimitError(refusal);
    },

    async used(who, kinds) {
      const zero = Object.fromEntries(kinds.map((kind) => [kind, 0])) as Record<
        RateKind,
        number
      >;
      if (who.trusted || kinds.length === 0) return zero;
      const rows = await database()
        .selectFrom("loupe.rate_events")
        .select((eb) => [
          "kind",
          eb.cast<number>(eb.fn.countAll(), "integer").as("used"),
        ])
        .where("visitor_hash", "=", who.hash)
        .where("at", ">", sql<string>`now() - interval '1 hour'`)
        .where("kind", "in", [...kinds])
        .groupBy("kind")
        .execute();
      for (const row of rows) zero[row.kind as RateKind] = row.used;
      return zero;
    },
  };
}

// The Toolkit snapshot ---------------------------------------------------------------

export async function snapshotFor(hash: string): Promise<string | null> {
  const row = await database()
    .selectFrom("loupe.toolkit_snapshots")
    .select("snapshot_id")
    .where("requirements_hash", "=", hash)
    .executeTakeFirst();
  return row?.snapshot_id ?? null;
}

export async function saveSnapshot(hash: string, snapshotId: string) {
  await database()
    .insertInto("loupe.toolkit_snapshots")
    .values({ requirements_hash: hash, snapshot_id: snapshotId })
    .onConflict((conflict) =>
      conflict.column("requirements_hash").doUpdateSet((eb) => ({
        snapshot_id: eb.ref("excluded.snapshot_id"),
        created_at: sql<string>`now()`,
      })),
    )
    .execute();
}

export async function forgetSnapshot(hash: string) {
  await database()
    .deleteFrom("loupe.toolkit_snapshots")
    .where("requirements_hash", "=", hash)
    .execute();
}
