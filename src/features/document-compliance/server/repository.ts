import "server-only";
import { jsonBuildObject } from "kysely/helpers/postgres";
import { database, jsonb, type Row, sql } from "@/db";
import type { Json } from "@/db/types.generated";
import type { Owner } from "@/features/access/domain/owner";
import { fieldChecks } from "../domain/field-checks";
import type { ReviewView } from "../domain/review";
import type { RequirementId } from "../domain/rulebook";
import { parseAppliedRules, rulebookFromApplied } from "../domain/rules";
import type {
  ClientDeclaration,
  DocumentJudgments,
  DocumentKind,
  FieldName,
  Finding,
  Outcome,
} from "../domain/types";
import { asNumber, type DocumentMetrics, runTotals } from "../metrics";
import { findPack, storagePath } from "../packs";
import {
  asExtracted,
  type DocumentView,
  type EvaluationView,
  type FindingView,
  type RunView,
  type SessionRunView,
} from "../view";
import type { RunRepository, SavedDocument } from "./ports";
import { packPageUrls } from "./supabase";

/*
 * Rows come from the typed client. A text column the schema constrains to a
 * few words (a run's status, a Document's kind, a Finding's outcome) is read
 * as those words, which only this repository and the database functions
 * write.
 */
type RunRow = Omit<Row<"document_compliance.prescreen_runs">, "status"> & {
  status: RunView["status"];
};
type DocumentRow = Omit<Row<"document_compliance.documents">, "kind"> & {
  kind: DocumentKind;
};
type FindingRow = Omit<Row<"document_compliance.findings">, "outcome"> & {
  outcome: Outcome;
};

/** Rows per multi-row insert, well under Postgres's 65,535 parameters a statement. */
const INSERT_BATCH = 1000;

function batches<T>(items: T[]): T[][] {
  const out: T[][] = [];
  for (let start = 0; start < items.length; start += INSERT_BATCH) {
    out.push(items.slice(start, start + INSERT_BATCH));
  }
  return out;
}

/** What the database functions raise when they refuse, by the word in their message. */
const raised = (error: unknown, word: string) =>
  error instanceof Error && error.message.includes(word);

/** A Document's metrics columns, as the Session list and the run view read them. */
type MetricRow = Pick<
  Row<"document_compliance.documents">,
  | "model"
  | "provider"
  | "input_tokens"
  | "output_tokens"
  | "reasoning_tokens"
  | "cached_input_tokens"
  | "parse_ms"
  | "read_ms"
> & {
  /** `numeric`: a string read from the column, a number read through JSON. */
  cost_usd: string | number | null;
};

/** Null for a Document saved before run metrics were kept (ADR 0007). */
function documentMetrics(row: MetricRow): DocumentMetrics | null {
  // `?? null` too: a database without the metrics columns returns none at all.
  if ((row.read_ms ?? null) === null && (row.model ?? null) === null) {
    return null;
  }
  return {
    model: row.model ?? null,
    provider: row.provider ?? null,
    inputTokens: row.input_tokens ?? null,
    outputTokens: row.output_tokens ?? null,
    reasoningTokens: row.reasoning_tokens ?? null,
    cachedInputTokens: row.cached_input_tokens ?? null,
    costUsd: asNumber(row.cost_usd),
    parseMs: row.parse_ms ?? null,
    readMs: row.read_ms ?? null,
  };
}

function storedJudgments(raw: unknown): DocumentJudgments | null {
  if (typeof raw !== "object" || raw === null || !("judgments" in raw)) {
    return null;
  }
  const judgments = (raw as { judgments: unknown }).judgments;
  if (typeof judgments !== "object" || judgments === null) return null;
  const value = judgments as Partial<DocumentJudgments>;
  return {
    legible: value.legible !== false,
    tamperingSuspected: value.tamperingSuspected === true,
    tamperingSpanRefs: Array.isArray(value.tamperingSpanRefs)
      ? value.tamperingSpanRefs.filter((ref) => typeof ref === "string")
      : [],
    signaturePresent:
      typeof value.signaturePresent === "boolean"
        ? value.signaturePresent
        : null,
    notes: typeof value.notes === "string" ? value.notes : "",
  };
}

/** An empty `json` array, where an aggregate over no rows gives null. */
const NONE = sql<never[]>`'[]'::json`;

/**
 * An Owner's run, whole; null when it is missing or someone else's. Every
 * query is scoped to the Owner through the run, so they all start at once:
 * one round of the pool, not a run lookup and then its children.
 */
async function loadRun(runId: string, owner: Owner): Promise<RunView | null> {
  const db = database();
  const [found, documentRows, spans, fields, findingRows] = await Promise.all([
    db
      .selectFrom("document_compliance.prescreen_runs as r")
      .selectAll("r")
      .select((eb) => [
        eb.fn
          .coalesce(
            eb
              .selectFrom("document_compliance.evaluations as e")
              .select((agg) =>
                agg.fn
                  .jsonAgg(
                    jsonBuildObject({
                      number: agg.ref("e.number"),
                      rules_applied: agg.ref("e.rules_applied"),
                      findings: agg.ref("e.findings"),
                      created_by: agg.ref("e.created_by"),
                      created_at: agg.ref("e.created_at"),
                    }),
                  )
                  .orderBy("e.number")
                  .as("evaluations"),
              )
              .whereRef("e.run_id", "=", "r.id")
              .$asScalar(),
            NONE,
          )
          .as("evaluations"),
        eb.fn
          .coalesce(
            eb
              .selectFrom("document_compliance.finding_reviews as v")
              .select((agg) =>
                agg.fn
                  .jsonAgg(
                    jsonBuildObject({
                      evaluation: agg.ref("v.evaluation"),
                      requirement_id: agg.ref("v.requirement_id"),
                      finding_outcome: agg.ref("v.finding_outcome"),
                      outcome: agg.ref("v.outcome"),
                      note: agg.ref("v.note"),
                      reviewer: agg.ref("v.reviewer"),
                      created_at: agg.ref("v.created_at"),
                    }),
                  )
                  .orderBy("v.id")
                  .as("reviews"),
              )
              .whereRef("v.run_id", "=", "r.id")
              .$asScalar(),
            NONE,
          )
          .as("reviews"),
      ])
      .where("r.id", "=", runId)
      .where("r.owner", "=", owner)
      .executeTakeFirst(),
    db
      .selectFrom("document_compliance.documents as d")
      .innerJoin("document_compliance.prescreen_runs as r", "r.id", "d.run_id")
      .selectAll("d")
      .where("d.run_id", "=", runId)
      .where("r.owner", "=", owner)
      .orderBy("d.id")
      .execute(),
    db
      .selectFrom("document_compliance.spans as s")
      .innerJoin("document_compliance.documents as d", "d.id", "s.document_id")
      .innerJoin("document_compliance.prescreen_runs as r", "r.id", "d.run_id")
      .selectAll("s")
      .where("d.run_id", "=", runId)
      .where("r.owner", "=", owner)
      .orderBy("s.id")
      .execute(),
    db
      .selectFrom("document_compliance.extracted_fields as f")
      .innerJoin("document_compliance.documents as d", "d.id", "f.document_id")
      .innerJoin("document_compliance.prescreen_runs as r", "r.id", "d.run_id")
      .leftJoin(
        "document_compliance.extracted_field_spans as l",
        "l.extracted_field_id",
        "f.id",
      )
      .leftJoin("document_compliance.spans as s", "s.id", "l.span_id")
      .selectAll("f")
      .select((eb) =>
        eb.fn
          .coalesce(
            eb.fn
              .jsonAgg("s.ref")
              .orderBy("l.span_id")
              .filterWhere("s.id", "is not", null),
            sql<string[]>`'[]'::json`,
          )
          .$castTo<string[]>()
          .as("span_refs"),
      )
      .where("d.run_id", "=", runId)
      .where("r.owner", "=", owner)
      .groupBy("f.id")
      .orderBy("f.id")
      .execute(),
    db
      .selectFrom("document_compliance.findings as f")
      .innerJoin("document_compliance.prescreen_runs as r", "r.id", "f.run_id")
      .leftJoin(
        "document_compliance.finding_evidence as e",
        "e.finding_id",
        "f.id",
      )
      .selectAll("f")
      .select((eb) =>
        eb.fn
          .coalesce(
            eb.fn
              .jsonAgg(
                jsonBuildObject({
                  document_id: eb.ref("e.document_id"),
                  extracted_field_id: eb.ref("e.extracted_field_id"),
                  span_id: eb.ref("e.span_id"),
                }),
              )
              .orderBy("e.id")
              .filterWhere("e.id", "is not", null),
            NONE,
          )
          // Only Evidence rows that exist: their columns as the table has them.
          .$castTo<
            Pick<
              Row<"document_compliance.finding_evidence">,
              "document_id" | "extracted_field_id" | "span_id"
            >[]
          >()
          .as("evidence"),
      )
      .where("f.run_id", "=", runId)
      .where("r.owner", "=", owner)
      .groupBy("f.id")
      .orderBy("f.id")
      .execute(),
  ]);
  if (!found) return null;
  const run = found as RunRow & typeof found;
  const documents = documentRows as DocumentRow[];
  const findings = findingRows as (FindingRow & (typeof findingRows)[number])[];
  const pack = findPack(run.pack_slug);
  // Shared seed files: signed once and reused, so this is usually no request at all.
  const urls = await packPageUrls(
    pack?.documents.flatMap((document) =>
      document.pages.map((page) => storagePath(pack.slug, page)),
    ) ?? [],
  );

  const refBySpanId = new Map(spans.map((span) => [span.id, span.ref]));
  const kindByDocumentId = new Map(
    documents.map((document) => [document.id, document.kind]),
  );
  const fieldNameById = new Map(
    fields.map((field) => [field.id, field.name as FieldName]),
  );

  const rulesApplied = parseAppliedRules(run.rules_applied ?? null);
  const rulebook = rulebookFromApplied(rulesApplied);
  const runFindings = rulebook.requirements.flatMap(
    (requirement): FindingView[] => {
      const finding = findings.find(
        (row) => row.requirement_id === requirement.id,
      );
      if (!finding) return [];
      const grouped = new Map<string, FindingView["evidence"][number]>();
      for (const row of finding.evidence) {
        const documentKind = kindByDocumentId.get(row.document_id);
        if (!documentKind) continue;
        const fieldName = row.extracted_field_id
          ? (fieldNameById.get(row.extracted_field_id) ?? null)
          : null;
        const key = `${documentKind}:${fieldName ?? ""}`;
        const entry = grouped.get(key) ?? {
          documentKind,
          fieldName,
          spanRefs: [],
        };
        const ref = row.span_id ? refBySpanId.get(row.span_id) : undefined;
        if (ref) entry.spanRefs.push(ref);
        grouped.set(key, entry);
      }
      return [
        {
          requirementId: requirement.id,
          title: requirement.title,
          outcome: finding.outcome,
          reason: finding.reason,
          evidence: [...grouped.values()],
        },
      ];
    },
  );

  // Judgments are not stored; suspected tampering survives as the spans the
  // no-tampering Finding cites, which is all a Field check needs.
  const tamperingRefs = (kind: DocumentKind) =>
    runFindings
      .find((finding) => finding.requirementId === "no-tampering")
      ?.evidence.filter((item) => item.documentKind === kind && !item.fieldName)
      .flatMap((item) => item.spanRefs) ?? [];
  const prescreenDate = pack?.prescreenDate ?? "";
  const declaration = run.client_declaration as ClientDeclaration;
  const checkContext = { rulebook, prescreenDate, declaration };

  const runDocuments: DocumentView[] = documents.map((document) => {
    const documentFields = fields
      .filter((field) => field.document_id === document.id)
      .map((field) => ({
        name: field.name as FieldName,
        value: field.value,
        verified: field.verified,
        confidence: field.confidence,
        spanRefs: field.span_refs,
      }));
    const tampering = tamperingRefs(document.kind);
    // Runs saved with the model's raw answer keep its judgments; older ones
    // rebuild suspected tampering from the no-tampering Finding.
    const judgments = storedJudgments(document.raw_output) ?? {
      legible: true,
      tamperingSuspected: tampering.length > 0,
      tamperingSpanRefs: tampering,
      signaturePresent: null,
      notes: "",
    };
    return {
      kind: document.kind,
      parser: document.parser,
      pageCount: document.page_count,
      pages: (
        pack?.documents.find((candidate) => candidate.kind === document.kind)
          ?.pages ?? []
      ).map((file, index) => ({
        page: index + 1,
        imageUrl: urls.get(storagePath(run.pack_slug, file)) ?? "",
      })),
      spans: spans
        .filter((span) => span.document_id === document.id)
        .map((span) => ({
          ref: span.ref,
          page: span.page,
          text: span.text,
          box: { x0: span.x0, y0: span.y0, x1: span.x1, y1: span.y1 },
          confidence: span.confidence,
        })),
      fields: documentFields,
      judgments,
      metrics: documentMetrics(document),
      raw: document.raw_output ?? null,
      checks: fieldChecks(
        asExtracted({ kind: document.kind, fields: documentFields, judgments }),
        checkContext,
      ),
    };
  });

  const evaluations: EvaluationView[] = [
    {
      number: 1,
      createdAt: run.completed_at ?? run.created_at,
      createdBy: null,
      rules: rulebook.applied,
      findings: runFindings,
      checks: runDocuments.flatMap((document) => document.checks),
    },
    ...run.evaluations.map((evaluation): EvaluationView => {
      const evaluationRulebook = rulebookFromApplied(
        parseAppliedRules(evaluation.rules_applied),
      );
      return {
        number: evaluation.number,
        // json_build_object prints a timestamptz in ISO form already.
        createdAt: evaluation.created_at,
        createdBy: evaluation.created_by,
        rules: evaluationRulebook.applied,
        findings: Array.isArray(evaluation.findings)
          ? (evaluation.findings as FindingView[])
          : [],
        checks: runDocuments.flatMap((document) =>
          fieldChecks(asExtracted(document), {
            rulebook: evaluationRulebook,
            prescreenDate,
            declaration,
          }),
        ),
      };
    }),
  ];

  const reviews: ReviewView[] = run.reviews.map((row) => ({
    requirementId: row.requirement_id as RequirementId,
    evaluation: row.evaluation,
    // Constrained by the table to these words; written by `record_review`.
    findingOutcome: row.finding_outcome as ReviewView["findingOutcome"],
    outcome: row.outcome as ReviewView["outcome"],
    note: row.note,
    reviewer: row.reviewer,
    at: row.created_at,
  }));

  return {
    id: run.id,
    packSlug: run.pack_slug,
    status: run.status,
    error: run.error,
    model: run.model,
    createdAt: run.created_at,
    completedAt: run.completed_at,
    prescreenDate,
    documents: runDocuments,
    findings: runFindings,
    evaluations,
    reviews,
  };
}

/**
 * An Owner's runs, newest first, each with its cost and Finding counts, in
 * one query: each run's Documents and Findings are folded in by index.
 */
async function listOwnerRuns(
  owner: Owner,
  limit = 20,
): Promise<SessionRunView[]> {
  const rows = await database()
    .selectFrom("document_compliance.prescreen_runs as r")
    .select((eb) => [
      "r.id",
      "r.pack_slug",
      "r.status",
      "r.created_at",
      "r.completed_at",
      "r.model",
      eb.fn
        .coalesce(
          eb
            .selectFrom("document_compliance.documents as d")
            .select((agg) =>
              agg.fn
                .jsonAgg(
                  jsonBuildObject({
                    model: agg.ref("d.model"),
                    provider: agg.ref("d.provider"),
                    input_tokens: agg.ref("d.input_tokens"),
                    output_tokens: agg.ref("d.output_tokens"),
                    reasoning_tokens: agg.ref("d.reasoning_tokens"),
                    cached_input_tokens: agg.ref("d.cached_input_tokens"),
                    cost_usd: agg.ref("d.cost_usd"),
                    parse_ms: agg.ref("d.parse_ms"),
                    read_ms: agg.ref("d.read_ms"),
                  }),
                )
                .orderBy("d.id")
                .as("metrics"),
            )
            .whereRef("d.run_id", "=", "r.id")
            .$asScalar(),
          NONE,
        )
        .$castTo<MetricRow[]>()
        .as("metrics"),
      eb
        .selectFrom("document_compliance.findings as f")
        .select((agg) => {
          const counted = (outcome: Outcome) =>
            agg.fn.countAll<number>().filterWhere("f.outcome", "=", outcome);
          return jsonBuildObject({
            pass: counted("pass"),
            fail: counted("fail"),
            needs_review: counted("needs_review"),
          }).as("counts");
        })
        .whereRef("f.run_id", "=", "r.id")
        .$asScalar()
        .$notNull()
        .as("counts"),
    ])
    .where("r.owner", "=", owner)
    .orderBy("r.created_at", "desc")
    .limit(limit)
    .execute();
  return rows.map((run) => {
    const totals = runTotals(run.metrics.map(documentMetrics));
    return {
      id: run.id,
      packSlug: run.pack_slug,
      status: run.status as RunView["status"],
      createdAt: run.created_at,
      completedAt: run.completed_at,
      model: totals.models[0] ?? run.model,
      costUsd: totals.costUsd,
      tokens: totals.inputTokens + totals.outputTokens,
      counts: run.counts,
    };
  });
}

type EvidenceInsert = Omit<Row<"document_compliance.finding_evidence">, "id">;

/** One Evidence row per cited span, or one without a span when it cites none. */
function evidenceRowsOf(
  findings: Finding[],
  findingIds: Map<string, number>,
  saved: Map<DocumentKind, SavedDocument>,
): EvidenceInsert[] {
  return findings.flatMap((finding): EvidenceInsert[] => {
    const findingId = findingIds.get(finding.requirementId);
    if (!findingId) return [];
    return finding.evidence.flatMap((evidence): EvidenceInsert[] => {
      const document = saved.get(evidence.documentKind);
      if (!document) return [];
      const base = {
        finding_id: findingId,
        document_id: document.documentId,
        extracted_field_id: evidence.fieldName
          ? (document.fieldIds.get(evidence.fieldName) ?? null)
          : null,
      };
      const spanIds = evidence.spanRefs.flatMap((ref) => {
        const id = document.spanIds.get(ref);
        return id === undefined ? [] : [id];
      });
      return spanIds.length === 0
        ? [{ ...base, span_id: null }]
        : spanIds.map((spanId) => ({ ...base, span_id: spanId }));
    });
  });
}

/** The Pre-screen runs in the `document_compliance` schema, on the shared pool. */
export const runRepository: RunRepository = {
  async create(input) {
    // `create_prescreen_run` returns table(run_id uuid, refusal text).
    const { rows } = await sql<{
      run_id: string | null;
      refusal: string | null;
    }>`
      select run_id, refusal from document_compliance.create_prescreen_run(
        p_owner => ${input.owner}::text,
        p_visitor_hash => ${input.visitorHash}::text,
        p_pack_slug => ${input.packSlug}::text,
        p_rulebook_id => ${input.rulebook.id}::text,
        p_rulebook_version => ${input.rulebook.version}::text,
        p_client_declaration => ${jsonb(input.declaration)},
        p_rules_applied => ${jsonb(input.rulebook.applied)},
        p_model => ${input.model}::text,
        p_per_visitor_per_hour => ${input.limits?.perVisitorPerHour ?? null}::integer,
        p_per_day => ${input.limits?.perDay ?? null}::integer
      )`.execute(database());
    const row = rows[0];
    if (row?.run_id) return { runId: row.run_id };
    return { refusal: row?.refusal === "visitor" ? "visitor" : "day" };
  },

  async latestCompletedId(packSlug, owner) {
    const latest = await database()
      .selectFrom("document_compliance.prescreen_runs")
      .select("id")
      .where("owner", "=", owner)
      .where("pack_slug", "=", packSlug)
      .where("status", "=", "completed")
      .orderBy("completed_at", "desc")
      .limit(1)
      .executeTakeFirst();
    return latest?.id ?? null;
  },

  async setWorkflowRunId(runId, workflowRunId) {
    await database()
      .updateTable("document_compliance.prescreen_runs")
      .set({ workflow_run_id: workflowRunId })
      .where("id", "=", runId)
      .execute();
  },

  async setStatus(runId, status) {
    await database()
      .updateTable("document_compliance.prescreen_runs")
      .set({ status })
      .where("id", "=", runId)
      .execute();
  },

  async fail(runId, message) {
    await database()
      .updateTable("document_compliance.prescreen_runs")
      .set({ status: "failed", error: message.slice(0, 1000) })
      .where("id", "=", runId)
      .execute();
  },

  async workflowRunIdOf(runId, owner) {
    const run = await database()
      .selectFrom("document_compliance.prescreen_runs")
      .select("workflow_run_id")
      .where("id", "=", runId)
      .where("owner", "=", owner)
      .limit(1)
      .executeTakeFirst();
    return run?.workflow_run_id ?? null;
  },

  load: loadRun,

  list: (owner) => listOwnerRuns(owner),

  saveDocument(runId, meta, document) {
    // One transaction: a step that fails part-way and is retried leaves no
    // half-saved Document behind to collide with on `(document_id, ref)`.
    return database()
      .transaction()
      .execute(async (trx) => {
        const row = await trx
          .insertInto("document_compliance.documents")
          .values({
            run_id: runId,
            kind: document.kind,
            storage_path: meta.storagePath,
            media_type: meta.mediaType,
            source_format: meta.sourceFormat,
            parser: meta.parser,
            page_count: meta.pageCount,
            model: meta.usage.model,
            provider: meta.usage.provider,
            input_tokens: meta.usage.inputTokens,
            output_tokens: meta.usage.outputTokens,
            reasoning_tokens: meta.usage.reasoningTokens,
            cached_input_tokens: meta.usage.cachedInputTokens,
            cost_usd: meta.usage.costUsd,
            parse_ms: Math.round(meta.parseMs),
            read_ms: Math.round(meta.readMs),
            raw_output:
              meta.raw === null || meta.raw === undefined
                ? null
                : // The model's answer, as JSON.
                  jsonb(meta.raw as Json),
          })
          .returning("id")
          .executeTakeFirst();
        if (!row) throw new Error("Query returned no data");
        const documentId = row.id;

        const spanIds = new Map<string, number>();
        for (const batch of batches(document.spans)) {
          const values = batch.map((span) => ({
            document_id: documentId,
            ref: span.ref,
            page: span.page,
            text: span.text,
            granularity: span.granularity,
            x0: span.box.x0,
            y0: span.box.y0,
            x1: span.box.x1,
            y1: span.box.y1,
            confidence: span.confidence,
          }));
          const inserted = await trx
            .insertInto("document_compliance.spans")
            .values(values)
            .returning(["id", "ref"])
            .execute();
          for (const span of inserted) spanIds.set(span.ref, span.id);
        }

        const fieldIds = new Map<FieldName, number>();
        for (const batch of batches(document.fields)) {
          const values = batch.map((field) => ({
            document_id: documentId,
            name: field.name,
            value: field.value,
            confidence: field.confidence,
            verified: field.verified,
          }));
          const inserted = await trx
            .insertInto("document_compliance.extracted_fields")
            .values(values)
            .returning(["id", "name"])
            .execute();
          for (const field of inserted)
            fieldIds.set(field.name as FieldName, field.id);
        }

        const links = document.fields.flatMap((field) =>
          field.spanRefs.flatMap((ref) => {
            const spanId = spanIds.get(ref);
            const fieldId = fieldIds.get(field.name);
            return spanId && fieldId
              ? [{ extracted_field_id: fieldId, span_id: spanId }]
              : [];
          }),
        );
        for (const batch of batches(links)) {
          await trx
            .insertInto("document_compliance.extracted_field_spans")
            .values(batch)
            .execute();
        }

        return { documentId, spanIds, fieldIds };
      });
  },

  async saveFindings(runId, findings, saved) {
    // One transaction: the Findings, their Evidence and the completed status
    // land together, so a retried step never meets its own half-saved Findings.
    await database()
      .transaction()
      .execute(async (trx) => {
        const findingIds = new Map<string, number>();
        for (const batch of batches(findings)) {
          const values = batch.map((finding) => ({
            run_id: runId,
            requirement_id: finding.requirementId,
            outcome: finding.outcome,
            reason: finding.reason,
          }));
          const inserted = await trx
            .insertInto("document_compliance.findings")
            .values(values)
            .returning(["id", "requirement_id"])
            .execute();
          for (const row of inserted)
            findingIds.set(row.requirement_id, row.id);
        }
        const evidenceRows = evidenceRowsOf(findings, findingIds, saved);
        for (const batch of batches(evidenceRows)) {
          await trx
            .insertInto("document_compliance.finding_evidence")
            .values(batch)
            .execute();
        }
        await trx
          .updateTable("document_compliance.prescreen_runs")
          .set({ status: "completed", completed_at: new Date().toISOString() })
          .where("id", "=", runId)
          .execute();
      });
  },

  async recordEvaluation(input) {
    try {
      // `record_evaluation` returns the evaluation's number (integer).
      const { rows } = await sql<{ number: number }>`
        select document_compliance.record_evaluation(
          p_owner => ${input.owner},
          p_run_id => ${input.runId}::uuid,
          p_rules_applied => ${jsonb(input.rules)},
          p_findings => ${jsonb(input.findings)},
          p_created_by => ${input.createdBy},
          p_summary => ${input.summary},
          p_details => ${jsonb(input.details)},
          p_max => ${input.max}::integer
        ) as number`.execute(database());
      return { number: Number(rows[0]?.number) };
    } catch (error) {
      if (raised(error, "limit_reached")) return { refusal: "limit" };
      if (raised(error, "run_not_found")) return { refusal: "gone" };
      throw error;
    }
  },

  async recordReview(input) {
    try {
      // `record_review` returns the review's id (bigint); nothing reads it.
      await sql`
        select document_compliance.record_review(
          p_owner => ${input.owner},
          p_run_id => ${input.runId}::uuid,
          p_evaluation => ${input.evaluation}::integer,
          p_requirement_id => ${input.requirementId},
          p_finding_outcome => ${input.findingOutcome},
          p_outcome => ${input.outcome},
          p_note => ${input.note},
          p_reviewer => ${input.reviewer},
          p_summary => ${input.summary},
          p_details => ${jsonb(input.details)},
          p_max => ${input.max}::integer
        )`.execute(database());
      return null;
    } catch (error) {
      if (raised(error, "limit_reached")) return { refusal: "limit" };
      if (raised(error, "run_not_found")) return { refusal: "gone" };
      if (raised(error, "stale_evaluation")) return { refusal: "stale" };
      throw error;
    }
  },
};
