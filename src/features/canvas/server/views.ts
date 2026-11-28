import "server-only";
import type { UpdateObject } from "kysely";
import { type DB, database, jsonb, type Row, sql } from "@/db";
import type { Json } from "@/db/types.generated";
import { isUuid } from "../domain/ids";
import type { ViewWork } from "../domain/payload";
import type { CheckFinding } from "../domain/rules";
import type { Verification } from "../domain/verify";
import type { ParamValues, QueryResult, ViewSpec } from "../domain/view";
import type { Guarded, StoredView, ViewRepository, ViewValues } from "./ports";
import { iso, trailIn } from "./trail";

// Every jsonb column and the status are written only by insert and update below, from ViewValues.
const storedOf = (row: Row<"canvas.views">): StoredView => ({
  id: row.id,
  conversationId: row.conversation_id,
  revision: row.revision,
  spec: row.spec as ViewSpec,
  params: row.params as ParamValues,
  result: row.result as QueryResult,
  verification: row.verification as Verification,
  findings: row.findings as CheckFinding[],
  status: row.status as ViewValues["status"],
  rulebookVersion: row.rulebook_version,
  work: row.work as ViewWork,
  guarded: row.guarded as Guarded,
  createdAt: iso(row.created_at),
  updatedAt: iso(row.updated_at),
});

/** The columns a computed View writes. */
function valuesOf(
  values: Partial<ViewValues>,
): UpdateObject<DB, "canvas.views"> {
  const out: UpdateObject<DB, "canvas.views"> = {};
  if (values.spec) out.spec = jsonb(values.spec as Json);
  if (values.params) out.params = jsonb(values.params as Json);
  if (values.result) out.result = jsonb(values.result as Json);
  if (values.verification)
    out.verification = jsonb(values.verification as Json);
  if (values.findings) out.findings = jsonb(values.findings as Json);
  if (values.status) out.status = values.status;
  if (values.rulebookVersion !== undefined)
    out.rulebook_version = values.rulebookVersion;
  if (values.work) out.work = jsonb(values.work as Json);
  if (values.guarded) out.guarded = jsonb(values.guarded as Json);
  return out;
}

/** Views in Postgres; every read is scoped to the Owner and skips soft-deleted rows. */
export const viewRepository: ViewRepository = {
  async get(owner, id) {
    if (!isUuid(id)) return null;
    const row = await database()
      .selectFrom("canvas.views")
      .selectAll()
      .where("id", "=", id)
      .where("owner", "=", owner)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    return row ? storedOf(row) : null;
  },

  async list(owner, conversationId, limit) {
    // A Conversation named by something that is not an id holds nothing.
    if (conversationId !== undefined && !isUuid(conversationId)) return [];
    const rows = conversationId
      ? await database()
          .selectFrom("canvas.views as v")
          .innerJoin("canvas.conversations as c", (join) =>
            join
              .onRef("c.id", "=", "v.conversation_id")
              .on("c.owner", "=", owner)
              .on("c.deleted_at", "is", null),
          )
          .selectAll("v")
          .where("v.owner", "=", owner)
          .where("v.conversation_id", "=", conversationId)
          .where("v.deleted_at", "is", null)
          .orderBy("v.created_at")
          .limit(limit)
          .execute()
      : await database()
          .selectFrom("canvas.views")
          .selectAll()
          .where("owner", "=", owner)
          .where("deleted_at", "is", null)
          .orderBy("created_at", "desc")
          .limit(limit)
          .execute();
    return rows.map(storedOf);
  },

  async countInConversation(owner, conversationId) {
    if (!isUuid(conversationId)) return 0;
    const row = await database()
      .selectFrom("canvas.views")
      .select(sql<number>`count(*)::int`.as("n"))
      .where("owner", "=", owner)
      .where("conversation_id", "=", conversationId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    return row?.n ?? 0;
  },

  async neighbours(owner, view, limit) {
    const rows = await database()
      .selectFrom("canvas.views as v")
      .selectAll("v")
      .where("v.owner", "=", owner)
      .where("v.id", "<>", view.id)
      .where("v.deleted_at", "is", null)
      .where((eb) =>
        eb.or([
          eb.and([
            eb("v.conversation_id", "is not", null),
            // Sent as a parameter, so a null matches nothing, as before.
            eb("v.conversation_id", "=", view.conversationId),
            eb.exists(
              eb
                .selectFrom("canvas.conversations as c")
                .select(sql<number>`1`.as("one"))
                .whereRef("c.id", "=", "v.conversation_id")
                .where("c.deleted_at", "is", null),
            ),
          ]),
          eb.exists(
            eb
              .selectFrom("canvas.board_items as a")
              .innerJoin("canvas.board_items as b", "b.board_id", "a.board_id")
              .select(sql<number>`1`.as("one"))
              .where("a.view_id", "=", view.id)
              .whereRef("b.view_id", "=", "v.id"),
          ),
        ]),
      )
      .orderBy("v.created_at")
      .limit(limit)
      .execute();
    return rows.map(storedOf);
  },

  async insert(caller, values, event) {
    return database()
      .transaction()
      .execute(async (tx) => {
        const saved = await tx
          .insertInto("canvas.views")
          .values({
            owner: caller.owner,
            conversation_id: isUuid(caller.conversationId)
              ? caller.conversationId
              : null,
            spec: jsonb(values.spec as Json),
            params: jsonb(values.params as Json),
            result: jsonb(values.result as Json),
            verification: jsonb(values.verification as Json),
            findings: jsonb(values.findings as Json),
            status: values.status,
            rulebook_version: values.rulebookVersion,
            work: jsonb(values.work as Json),
            guarded: jsonb(values.guarded as Json),
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        await trailIn(tx, caller, event(saved.id));
        return storedOf(saved);
      });
  },

  async update(caller, id, values, event) {
    if (!isUuid(id)) return null;
    return database()
      .transaction()
      .execute(async (tx) => {
        const saved = await tx
          .updateTable("canvas.views")
          .set((eb) => ({
            ...valuesOf(values),
            revision: eb("revision", "+", 1),
            updated_at: sql<string>`now()`,
          }))
          .where("id", "=", id)
          .where("owner", "=", caller.owner)
          .where("deleted_at", "is", null)
          .returningAll()
          .executeTakeFirst();
        if (!saved) return null;
        await trailIn(tx, caller, event);
        return storedOf(saved);
      });
  },
};
