import "server-only";
import type { InferResult } from "kysely";
import { type Database, sql } from "@/db";
import type { Owner } from "@/features/access/domain/owner";
import { isUuid } from "../../domain/ids";
import type {
  ConflictSide,
  ConflictView,
  Passage,
  PassageHit,
  Resolution,
  SourceKind,
  SourceStatus,
  SourceView,
} from "../../domain/knowledge";
import { iso, isoOrNull } from "../time";

/**
 * Reads of the Knowledge base's tables and how a row becomes what the API
 * answers. Every read takes the Owner. The kind, status and Resolution
 * columns are written only from their domain unions. `date` columns read as
 * `YYYY-MM-DD`, so no time zone shifts them.
 */

// Sources ------------------------------------------------------------------------

const sources = (db: Database) =>
  db
    .selectFrom("harness.sources as s")
    .leftJoin("harness.staff as st", "st.id", "s.added_by")
    .select((eb) => [
      "s.id",
      "s.title",
      "s.kind",
      "s.bytes",
      "s.is_seed",
      "s.status",
      "s.error",
      "s.added_by",
      "st.name as added_by_name",
      "s.session_id",
      "s.document_date",
      eb
        .selectFrom("harness.passages as p")
        .select(sql<number>`count(*)::int`.as("n"))
        .whereRef("p.source_id", "=", "s.id")
        .as("passages"),
      eb
        .selectFrom("harness.conflicts as c")
        .innerJoin("harness.passages as p", (join) =>
          join.on((on) =>
            on("p.id", "in", [
              on.ref("c.new_passage_id"),
              on.ref("c.old_passage_id"),
            ]),
          ),
        )
        .select((c) =>
          sql<number>`count(distinct ${c.ref("c.id")})::int`.as("n"),
        )
        .whereRef("p.source_id", "=", "s.id")
        .where("c.status", "=", "open")
        .where((c) =>
          c.exists(
            c
              .selectFrom("harness.passages as cp")
              .innerJoin("harness.sources as cs", "cs.id", "cp.source_id")
              .select(sql<number>`1`.as("one"))
              .where("cp.id", "in", [
                c.ref("c.new_passage_id"),
                c.ref("c.old_passage_id"),
              ])
              .whereRef("cp.id", "<>", "p.id")
              .where("cs.deleted_at", "is", null),
          ),
        )
        .as("open_conflicts"),
      "s.created_at",
    ]);

type SourceRow = InferResult<ReturnType<typeof sources>>[number];

const sourceOf = (row: SourceRow): SourceView => ({
  id: row.id,
  title: row.title,
  kind: row.kind as SourceKind,
  bytes: Number(row.bytes),
  isSeed: row.is_seed,
  status: row.status as SourceStatus,
  error: row.error,
  addedBy:
    row.added_by && row.added_by_name
      ? { id: row.added_by, name: row.added_by_name }
      : null,
  sessionId: row.session_id,
  documentDate: row.document_date,
  // A count is never null; the types say a scalar subquery may be.
  passages: row.passages ?? 0,
  openConflicts: row.open_conflicts ?? 0,
  createdAt: iso(row.created_at),
});

/** A read for longer than this is a read that died: it is failed so it can be tried again. */
export const STALE_READING_MINUTES = 3;

/** The Owner's Sources, newest first and seed Sources after; or just one, by id. */
export async function loadSources(
  db: Database,
  owner: Owner,
  id?: string,
): Promise<SourceView[]> {
  if (id !== undefined && !isUuid(id)) return [];
  let query = sources(db)
    .where("s.owner", "=", owner)
    .where("s.deleted_at", "is", null);
  if (id !== undefined) query = query.where("s.id", "=", id);
  const rows = await query
    .orderBy("s.is_seed")
    .orderBy("s.created_at", "desc")
    .orderBy("s.title")
    .execute();
  return rows.map(sourceOf);
}

export async function loadSource(
  db: Database,
  owner: Owner,
  id: string,
): Promise<SourceView | null> {
  return (await loadSources(db, owner, id))[0] ?? null;
}

// Passages -----------------------------------------------------------------------

export async function loadPassages(
  db: Database,
  owner: Owner,
  sourceId: string,
): Promise<Passage[]> {
  if (!isUuid(sourceId)) return [];
  const rows = await db
    .selectFrom("harness.passages")
    .select([
      "id",
      "source_id",
      "ordinal",
      "heading",
      "body",
      "superseded_by",
      "superseded_at",
    ])
    .where("owner", "=", owner)
    .where("source_id", "=", sourceId)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom("harness.sources as s")
          .select(sql<number>`1`.as("one"))
          .where("s.id", "=", sourceId)
          .where("s.owner", "=", owner)
          .where("s.deleted_at", "is", null),
      ),
    )
    .orderBy("ordinal")
    .execute();
  return rows.map((row) => ({
    id: row.id,
    sourceId: row.source_id,
    ordinal: row.ordinal,
    heading: row.heading,
    body: row.body,
    supersededBy: row.superseded_by,
    supersededAt: isoOrNull(row.superseded_at),
  }));
}

/**
 * A row of `harness.search_passages(...)` (and of the Conflict check's
 * neighbour search), typed from the function's `returns table`: bigint as a
 * number, `date` as `YYYY-MM-DD`, `double precision` and `real` as numbers.
 */
export type HitRow = {
  passage_id: number;
  source_id: string;
  source_title: string;
  source_kind: string;
  document_date: string | null;
  ordinal: number;
  heading: string | null;
  body: string;
  score: number;
  semantic: number | null;
  lexical: number | null;
  conflict_open: boolean;
};

export const hitOf = (row: HitRow): PassageHit => ({
  passageId: Number(row.passage_id),
  sourceId: row.source_id,
  sourceTitle: row.source_title,
  sourceKind: row.source_kind as SourceKind,
  documentDate:
    row.document_date === null ? null : row.document_date.slice(0, 10),
  ordinal: row.ordinal,
  heading: row.heading,
  body: row.body,
  score: Number(row.score),
  semantic: row.semantic === null ? null : Number(row.semantic),
  lexical: row.lexical === null ? null : Number(row.lexical),
  conflictOpen: row.conflict_open,
});

// Conflicts ----------------------------------------------------------------------

const conflicts = (db: Database) =>
  db
    .selectFrom("harness.conflicts as c")
    .innerJoin("harness.passages as np", "np.id", "c.new_passage_id")
    .innerJoin("harness.sources as ns", "ns.id", "np.source_id")
    .innerJoin("harness.passages as op", "op.id", "c.old_passage_id")
    .innerJoin("harness.sources as os", "os.id", "op.source_id")
    .leftJoin("harness.staff as st", "st.id", "c.decided_by")
    .select([
      "c.id",
      "c.summary",
      "c.proposal",
      "c.reasoning",
      "c.status",
      "c.resolution",
      "c.decided_by",
      "st.name as decided_by_name",
      "c.decided_at",
      "c.created_at",
      "np.id as n_id",
      "np.source_id as n_source",
      "ns.title as n_title",
      "ns.document_date as n_date",
      "np.heading as n_heading",
      "np.body as n_body",
      "op.id as o_id",
      "op.source_id as o_source",
      "os.title as o_title",
      "os.document_date as o_date",
      "op.heading as o_heading",
      "op.body as o_body",
    ]);

type ConflictRow = InferResult<ReturnType<typeof conflicts>>[number];

const sideOf = (
  passage: [number, string, string, string | null, string | null, string],
): ConflictSide => ({
  passageId: Number(passage[0]),
  sourceId: passage[1],
  sourceTitle: passage[2],
  documentDate: passage[3],
  heading: passage[4],
  body: passage[5],
});

const conflictOf = (row: ConflictRow): ConflictView => ({
  id: row.id,
  newPassage: sideOf([
    row.n_id,
    row.n_source,
    row.n_title,
    row.n_date,
    row.n_heading,
    row.n_body,
  ]),
  oldPassage: sideOf([
    row.o_id,
    row.o_source,
    row.o_title,
    row.o_date,
    row.o_heading,
    row.o_body,
  ]),
  summary: row.summary,
  proposal: row.proposal as Resolution,
  reasoning: row.reasoning,
  status: row.status as ConflictView["status"],
  resolution: row.resolution as Resolution | null,
  decidedBy:
    row.decided_by && row.decided_by_name
      ? { id: row.decided_by, name: row.decided_by_name }
      : null,
  decidedAt: isoOrNull(row.decided_at),
  createdAt: iso(row.created_at),
});

/** The Owner's Conflicts, open first then newest; or one by id; or those that touch one Source. */
export async function loadConflicts(
  db: Database,
  owner: Owner,
  filter: {
    id?: string;
    status?: "open" | "resolved" | null;
    sourceId?: string;
  } = {},
): Promise<ConflictView[]> {
  if (filter.id !== undefined && !isUuid(filter.id)) return [];
  if (filter.sourceId !== undefined && !isUuid(filter.sourceId)) return [];
  const { id, status, sourceId } = filter;
  let query = conflicts(db)
    .where("c.owner", "=", owner)
    .where("ns.deleted_at", "is", null)
    .where("os.deleted_at", "is", null);
  if (id !== undefined) query = query.where("c.id", "=", id);
  if (status) query = query.where("c.status", "=", status);
  if (sourceId !== undefined)
    query = query.where((eb) =>
      eb.or([
        eb("np.source_id", "=", sourceId),
        eb("op.source_id", "=", sourceId),
      ]),
    );
  const rows = await query
    .orderBy((eb) => eb("c.status", "=", "open"), "desc")
    .orderBy("c.created_at", "desc")
    .orderBy("c.id")
    .execute();
  return rows.map(conflictOf);
}
