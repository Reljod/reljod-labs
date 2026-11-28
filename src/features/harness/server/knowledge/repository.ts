import "server-only";
import { type Database, database, sql } from "@/db";
import type { Owner } from "@/features/access/domain/owner";
import { isUuid } from "../../domain/ids";
import type { SourceKind } from "../../domain/knowledge";
import { auditIn } from "../audit";
import { SourceChangedError } from "../errors";
import { toVector } from "../llm";
import type { KnowledgeRepository } from "../ports";
import {
  type HitRow,
  hitOf,
  loadConflicts,
  loadPassages,
  loadSource,
  loadSources,
  STALE_READING_MINUTES,
} from "./views";

/*
 * The Knowledge base's SQL (ADR 0016): `harness.sources`, `passages` and
 * `conflicts`. Every query names the Owner and leaves removed Sources out.
 * The rules (who may, the caps, what a Resolution does) are the Knowledge
 * service's; a write and its event share one transaction here. A Source's
 * `kind` is written only from SourceKind.
 */

/** How many stale pending or long-removed Sources one sweep deletes; the rest wait for the next. */
export const STALE_BATCH = 20;
/** Days a removed Source is kept (hidden) before it is purged with its Passages and file. */
export const REMOVED_SOURCE_DAYS = 30;

const minutesAgo = (minutes: number) =>
  sql<string>`now() - make_interval(mins => ${minutes})`;

/** The columns a Source's text is read from. */
const TEXT_COLUMNS = [
  "id",
  "title",
  "kind",
  "storage_path",
  "extracted_text",
] as const;

/**
 * Sources registered long ago whose file never came (one attached in a
 * Session is kept for a month: it may be read again when the Session is
 * reopened), and Sources removed more than `REMOVED_SOURCE_DAYS` ago, with
 * their Passages and Conflicts (by cascade). A batch of each, and each
 * delete is limited to its batch, so every row deleted has its file removed
 * by the caller (no orphaned files).
 */
async function sweep(db: Database, owner: Owner): Promise<string[]> {
  const rows = await db
    .with("stale", (q) =>
      q
        .deleteFrom("harness.sources")
        .where("owner", "=", owner)
        .where(
          "id",
          "in",
          q
            .selectFrom("harness.sources")
            .select("id")
            .where("owner", "=", owner)
            .where("status", "=", "pending")
            .where((eb) => eb.not(eb.ref("is_seed")))
            .where("deleted_at", "is", null)
            .where((eb) =>
              eb(
                "created_at",
                "<",
                sql<string>`now() - case when ${eb.ref("session_id")} is null
                  then interval '1 day' else interval '30 days' end`,
              ),
            )
            .orderBy("created_at")
            .limit(STALE_BATCH),
        )
        .returning("storage_path"),
    )
    .with("purged", (q) =>
      q
        .deleteFrom("harness.sources")
        .where("owner", "=", owner)
        .where(
          "id",
          "in",
          q
            .selectFrom("harness.sources")
            .select("id")
            .where("owner", "=", owner)
            .where("deleted_at", "is not", null)
            .where(
              "deleted_at",
              "<",
              sql<string>`now() - make_interval(days => ${REMOVED_SOURCE_DAYS})`,
            )
            .orderBy("deleted_at")
            .limit(STALE_BATCH),
        )
        .returning("storage_path"),
    )
    .selectFrom("stale")
    .select("storage_path")
    .unionAll((eb) => eb.selectFrom("purged").select("storage_path"))
    .execute();
  return rows.flatMap((row) => (row.storage_path ? [row.storage_path] : []));
}

/** Still ours, under lock? A removed or taken-over Source is left alone. */
async function lockReading(tx: Database, owner: Owner, sourceId: string) {
  const mine = await tx
    .selectFrom("harness.sources")
    .select(["id", "session_id"])
    .where("id", "=", sourceId)
    .where("owner", "=", owner)
    .where("status", "=", "reading")
    .where("deleted_at", "is", null)
    .forUpdate()
    .executeTakeFirst();
  return mine ?? null;
}

/** `update harness.passages … from (values …)`: sets many embeddings in one statement. */
const valuesList = (rows: [string, string][]) =>
  sql.join(rows.map(([key, vector]) => sql`(${key}, ${vector})`));

export const knowledgeRepository: KnowledgeRepository = {
  async clearStale(owner) {
    await database()
      .updateTable("harness.sources")
      .set({ status: "failed", error: "Reading was interrupted. Try again." })
      .where("owner", "=", owner)
      .where("status", "=", "reading")
      .where((eb) => eb.not(eb.ref("is_seed")))
      .where("deleted_at", "is", null)
      .where("reading_at", "<", minutesAgo(STALE_READING_MINUTES + 2))
      .execute();
  },

  sources: (owner) => loadSources(database(), owner),
  source: (owner, sourceId) => loadSource(database(), owner, sourceId),
  passages: (owner, sourceId) => loadPassages(database(), owner, sourceId),

  async textRow(owner, sourceId) {
    if (!isUuid(sourceId)) return null;
    const row = await database()
      .selectFrom("harness.sources")
      .select(TEXT_COLUMNS)
      .where("id", "=", sourceId)
      .where("owner", "=", owner)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    return row ? { ...row, kind: row.kind as SourceKind } : null;
  },

  async count(owner) {
    const row = await database()
      .selectFrom("harness.sources")
      .select(sql<number>`count(*)::int`.as("n"))
      .where("owner", "=", owner)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    return row?.n ?? 0;
  },

  sweep: (owner) => sweep(database(), owner),

  async insert(owner, source) {
    await database()
      .insertInto("harness.sources")
      .values({
        id: source.id,
        owner,
        title: source.title,
        kind: source.kind,
        storage_path: source.storagePath,
        bytes: source.bytes,
        status: "pending",
        added_by: source.addedBy,
        session_id: source.sessionId,
        document_date: source.documentDate,
        extracted_text: source.text,
      })
      .execute();
  },

  async dropPending(owner, sourceId) {
    await database()
      .deleteFrom("harness.sources")
      .where("id", "=", sourceId)
      .where("owner", "=", owner)
      .where("status", "=", "pending")
      .execute();
  },

  async claim(owner, sourceId, maxReads) {
    if (!isUuid(sourceId)) return null;
    const row = await database()
      .updateTable("harness.sources")
      .set((eb) => ({
        status: "reading",
        error: null,
        reading_at: sql<string>`now()`,
        read_attempts: eb("read_attempts", "+", 1),
      }))
      .where("id", "=", sourceId)
      .where("owner", "=", owner)
      .where((eb) => eb.not(eb.ref("is_seed")))
      .where("deleted_at", "is", null)
      .where("read_attempts", "<", maxReads)
      .where((eb) =>
        eb.or([
          eb("status", "in", ["pending", "failed"]),
          eb.and([
            eb("status", "=", "reading"),
            eb("reading_at", "<", minutesAgo(STALE_READING_MINUTES)),
          ]),
        ]),
      )
      // `document_date` is a `date`: it reads as YYYY-MM-DD.
      .returning([...TEXT_COLUMNS, "document_date"])
      .executeTakeFirst();
    return row ? { ...row, kind: row.kind as SourceKind } : null;
  },

  async fail(owner, sourceId, message) {
    await database()
      .updateTable("harness.sources")
      .set({ status: "failed", error: message })
      .where("id", "=", sourceId)
      .where("owner", "=", owner)
      .where("status", "=", "reading")
      .execute();
  },

  async savePassages({ owner, sourceId, passages, vectors, documentDate }) {
    return database()
      .transaction()
      .execute(async (tx) => {
        if (!(await lockReading(tx, owner, sourceId)))
          throw new SourceChangedError();
        // A retry starts from nothing: its old Passages (and their Conflicts) go.
        await tx
          .deleteFrom("harness.passages")
          .where("source_id", "=", sourceId)
          .execute();
        const rows = await tx
          .insertInto("harness.passages")
          .values(
            passages.map((passage, ordinal) => ({
              source_id: sourceId,
              owner,
              ordinal,
              heading: passage.heading,
              body: passage.body,
            })),
          )
          .returning(["id", "ordinal", "heading", "body"])
          .execute();
        const embedded = vectors.flatMap((vector, ordinal) =>
          vector
            ? [[String(ordinal), toVector(vector)] as [string, string]]
            : [],
        );
        if (embedded.length > 0) {
          // A `vector` cast from a VALUES list: no builder for either.
          await sql`
            update harness.passages p set embedding = v.embedding::extensions.vector
            from (values ${valuesList(embedded)}) as v(ordinal, embedding)
            where p.source_id = ${sourceId} and p.ordinal = v.ordinal::int`.execute(
            tx,
          );
        }
        if (documentDate) {
          await tx
            .updateTable("harness.sources")
            .set({ document_date: documentDate })
            .where("id", "=", sourceId)
            .where("document_date", "is", null)
            .execute();
        }
        return rows.map((row) => ({ ...row, id: Number(row.id) }));
      });
  },

  async file({ owner, sourceId, found, event, conflictEvent }) {
    return database()
      .transaction()
      .execute(async (tx) => {
        const mine = await lockReading(tx, owner, sourceId);
        if (!mine) throw new SourceChangedError();
        const saved: { id: string; found: (typeof found)[number] }[] = [];
        for (const conflict of found) {
          const row = await tx
            .insertInto("harness.conflicts")
            .values({
              owner,
              new_passage_id: conflict.newPassageId,
              old_passage_id: conflict.oldPassageId,
              summary: conflict.summary,
              proposal: conflict.proposal,
              reasoning: conflict.reasoning,
            })
            .onConflict((oc) =>
              oc.columns(["new_passage_id", "old_passage_id"]).doNothing(),
            )
            .returning("id")
            .executeTakeFirst();
          if (row) saved.push({ id: row.id, found: conflict });
        }
        await tx
          .updateTable("harness.sources")
          .set({ status: "ready", error: null })
          .where("id", "=", sourceId)
          .where("owner", "=", owner)
          .execute();
        await auditIn(tx, event(mine.session_id, saved.length));
        for (const conflict of saved) {
          await auditIn(
            tx,
            conflictEvent(mine.session_id, conflict.id, conflict.found),
          );
        }
        return saved.map((conflict) => conflict.id);
      });
  },

  async remove({ owner, sourceId, check, event }) {
    if (!isUuid(sourceId)) {
      check(null);
      return;
    }
    await database()
      .transaction()
      .execute(async (tx) => {
        const row = await tx
          .selectFrom("harness.sources")
          .select(["id", "title", "is_seed", "kind", "session_id"])
          .where("id", "=", sourceId)
          .where("owner", "=", owner)
          .where("deleted_at", "is", null)
          .forUpdate()
          .executeTakeFirst();
        check(row ? { isSeed: row.is_seed } : null);
        if (!row) return;
        await tx
          .updateTable("harness.sources")
          .set({ deleted_at: sql<string>`now()` })
          .where("id", "=", row.id)
          .where("owner", "=", owner)
          .where("deleted_at", "is", null)
          .execute();
        // Passages it superseded lost their replacement: they stand again.
        const restored = await tx
          .updateTable("harness.passages")
          .set({ superseded_by: null, superseded_at: null })
          .where("owner", "=", owner)
          .where(
            "superseded_by",
            "in",
            tx
              .selectFrom("harness.passages")
              .select("id")
              .where("owner", "=", owner)
              .where("source_id", "=", row.id),
          )
          .returning("id")
          .execute();
        await auditIn(
          tx,
          event(
            {
              id: row.id,
              title: row.title,
              kind: row.kind,
              sessionId: row.session_id,
            },
            restored.length,
          ),
        );
      });
  },

  conflicts: (owner, filter = {}) =>
    loadConflicts(database(), owner, {
      ...filter,
      status: filter.status ?? null,
    }),

  async settle({ owner, conflictId, decidedBy, resolution, plan }) {
    return database()
      .transaction()
      .execute(async (tx) => {
        const row = isUuid(conflictId)
          ? await tx
              .selectFrom("harness.conflicts as c")
              .select([
                "c.id",
                "c.status",
                "c.new_passage_id",
                "c.old_passage_id",
              ])
              .where("c.id", "=", conflictId)
              .where("c.owner", "=", owner)
              // A Conflict on a removed Source is gone with it.
              .where((eb) =>
                eb.not(
                  eb.exists(
                    eb
                      .selectFrom("harness.passages as p")
                      .innerJoin("harness.sources as s", "s.id", "p.source_id")
                      .select(sql<number>`1`.as("one"))
                      .where("p.id", "in", [
                        eb.ref("c.new_passage_id"),
                        eb.ref("c.old_passage_id"),
                      ])
                      .where("s.deleted_at", "is not", null),
                  ),
                ),
              )
              .forUpdate("c")
              .executeTakeFirst()
          : undefined;
        const decided = plan(
          row
            ? {
                // Written only as 'open' (its default) or 'resolved' below.
                status: row.status as "open" | "resolved",
                newPassageId: Number(row.new_passage_id),
                oldPassageId: Number(row.old_passage_id),
              }
            : null,
        );
        if (!row) throw new Error("A missing Conflict was not refused.");
        const claimed = await tx
          .updateTable("harness.conflicts")
          .set({
            status: "resolved",
            resolution,
            decided_by: decidedBy,
            decided_at: sql<string>`now()`,
          })
          .where("id", "=", row.id)
          .where("status", "=", "open")
          .returning("id")
          .execute();
        if (claimed.length === 0) return false;
        if (decided.supersede) {
          await tx
            .updateTable("harness.passages")
            .set({
              superseded_by: decided.supersede.by,
              superseded_at: sql<string>`now()`,
            })
            .where("id", "=", decided.supersede.passageId)
            .where("owner", "=", owner)
            .where("superseded_by", "is", null)
            .execute();
        }
        await auditIn(tx, decided.event);
        return true;
      });
  },

  async search(owner, text, vector, count) {
    // A SQL function (`returns table`), typed from what it returns.
    const { rows } = await sql<HitRow>`
      select * from harness.search_passages(
        ${owner}, ${text}, ${vector ? toVector(vector) : null}::extensions.vector, ${count})`.execute(
      database(),
    );
    return rows.map(hitOf);
  },

  async hasUnembedded(owner) {
    const row = await database()
      .selectNoFrom((eb) =>
        eb
          .exists(
            eb
              .selectFrom("harness.passages as p")
              .innerJoin("harness.sources as s", "s.id", "p.source_id")
              .select(sql<number>`1`.as("one"))
              .where("p.owner", "=", owner)
              .where("p.embedding", "is", null)
              .where("s.deleted_at", "is", null),
          )
          .as("found"),
      )
      .executeTakeFirst();
    return Boolean(row?.found ?? false);
  },

  async unembedded(owner, limit) {
    return database()
      .selectFrom("harness.passages as p")
      .innerJoin("harness.sources as s", "s.id", "p.source_id")
      .select(["p.id", "p.heading", "p.body"])
      .where("p.owner", "=", owner)
      .where("p.embedding", "is", null)
      .where("s.status", "=", "ready")
      .where("s.deleted_at", "is", null)
      .orderBy("p.id")
      .limit(limit)
      .execute();
  },

  async setEmbeddings(rows) {
    if (rows.length === 0) return;
    const values = rows.map(
      (row) => [String(row.id), toVector(row.embedding)] as [string, string],
    );
    // A `vector` cast from a VALUES list: no builder for either.
    await sql`
      update harness.passages p set embedding = v.embedding::extensions.vector
      from (values ${valuesList(values)}) as v(id, embedding)
      where p.id = v.id::bigint and p.embedding is null`.execute(database());
  },
};
