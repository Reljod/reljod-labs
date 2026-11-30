import "server-only";
import { database, jsonb, type Row, sql } from "@/db";
import type { Json } from "@/db/types.generated";
import type { Message, MessagePart, MessageUsage } from "../domain/chat";
import { isUuid } from "../domain/ids";
import type { Caller, ConversationRepository } from "./ports";
import { iso, trailIn } from "./trail";

const MESSAGE_COLUMNS = [
  "id",
  "role",
  "content",
  "parts",
  "usage",
  "created_at",
] as const;

type MessageRow = Pick<
  Row<"canvas.messages">,
  (typeof MESSAGE_COLUMNS)[number]
>;

// `role`, `parts` and `usage` are written only by fileQuestion and fileAnswer below.
const messageOf = (row: MessageRow): Message => ({
  id: row.id,
  role: row.role as Message["role"],
  content: row.content,
  parts: (row.parts ?? []) as MessagePart[],
  usage: row.usage as Omit<MessageUsage, "type"> | null,
  createdAt: iso(row.created_at),
});

/** Conversations and their messages in Postgres, every statement scoped to the Owner. */
export const conversationRepository: ConversationRepository = {
  async list(owner, limit) {
    const rows = await database()
      .selectFrom("canvas.conversations as c")
      .leftJoinLateral(
        (eb) =>
          eb
            .selectFrom("canvas.views as v")
            .select((eb) => eb.fn.countAll().as("n"))
            .whereRef("v.conversation_id", "=", "c.id")
            .where("v.deleted_at", "is", null)
            .as("v"),
        (join) => join.onTrue(),
      )
      .select((eb) => [
        "c.id",
        "c.title",
        "c.updated_at",
        sql<number>`coalesce(${eb.ref("v.n")}, 0)::int`.as("views"),
      ])
      .where("c.owner", "=", owner)
      .where("c.deleted_at", "is", null)
      .orderBy("c.updated_at", "desc")
      .limit(limit)
      .execute();
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      views: row.views,
      updatedAt: iso(row.updated_at),
    }));
  },

  async exists(owner, id) {
    if (!isUuid(id)) return false;
    const found = await database()
      .selectFrom("canvas.conversations")
      .select(sql<number>`1`.as("found"))
      .where("id", "=", id)
      .where("owner", "=", owner)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    return Boolean(found);
  },

  async messages(owner, id) {
    if (!isUuid(id)) return [];
    const rows = await database()
      .selectFrom("canvas.messages")
      .select(MESSAGE_COLUMNS)
      .where("conversation_id", "=", id)
      .where("owner", "=", owner)
      .orderBy("created_at")
      .limit(200)
      .execute();
    return rows.map(messageOf);
  },

  async fileQuestion(caller, input, admitNew, events) {
    return database()
      .transaction()
      .execute(async (tx) => {
        let conversationId = input.conversationId;
        let title = input.title;
        let started = false;
        if (conversationId !== undefined) {
          if (!isUuid(conversationId)) return null;
          const row = await tx
            .updateTable("canvas.conversations")
            .set({ updated_at: sql<string>`now()` })
            .where("id", "=", conversationId)
            .where("owner", "=", caller.owner)
            .where("deleted_at", "is", null)
            .returning("title")
            .executeTakeFirst();
          if (!row) return null;
          title = row.title;
        } else {
          await sql`select pg_advisory_xact_lock(hashtextextended(${`canvas:conversations:${caller.owner}`}, 0))`.execute(
            tx,
          );
          const count = await tx
            .selectFrom("canvas.conversations")
            .select(sql<number>`count(*)::int`.as("n"))
            .where("owner", "=", caller.owner)
            .where("deleted_at", "is", null)
            .executeTakeFirst();
          admitNew(count?.n ?? 0);
          const row = await tx
            .insertInto("canvas.conversations")
            .values({ owner: caller.owner, title })
            .returning("id")
            .executeTakeFirstOrThrow();
          conversationId = row.id;
          started = true;
        }
        const message = await tx
          .insertInto("canvas.messages")
          .values({
            owner: caller.owner,
            conversation_id: conversationId,
            role: "person",
            content: input.text,
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        const filed: Caller = {
          ...caller,
          conversationId,
          questionId: message.id,
        };
        const out = { conversationId, questionId: message.id, title };
        for (const event of events(out, started))
          await trailIn(tx, filed, event);
        return out;
      });
  },

  async fileAnswer(caller, answer) {
    const conversationId = caller.conversationId;
    if (!isUuid(conversationId)) return null;
    // One statement: the message and the Conversation's new time together.
    const row = await database()
      .with("touched", (db) =>
        db
          .updateTable("canvas.conversations")
          .set({ updated_at: sql<string>`now()` })
          .where("id", "=", conversationId)
          .where("owner", "=", caller.owner),
      )
      .insertInto("canvas.messages")
      .values({
        owner: caller.owner,
        conversation_id: conversationId,
        role: "analyst",
        content: answer.content,
        parts: jsonb(answer.parts as Json),
        usage: answer.usage ? jsonb(answer.usage as Json) : null,
      })
      .returning("id")
      .executeTakeFirst();
    return row?.id ?? null;
  },

  async sandboxMs(owner, questionId) {
    if (!isUuid(questionId)) return 0;
    const row = await database()
      .selectFrom("canvas.messages")
      .select("sandbox_ms")
      .where("id", "=", questionId)
      .where("owner", "=", owner)
      .executeTakeFirst();
    return row?.sandbox_ms ?? 0;
  },

  async spendSandbox(owner, questionId, ms) {
    if (!isUuid(questionId)) return;
    await database()
      .updateTable("canvas.messages")
      .set((eb) => ({ sandbox_ms: eb("sandbox_ms", "+", Math.round(ms)) }))
      .where("id", "=", questionId)
      .where("owner", "=", owner)
      .execute();
  },

  async softDelete(caller, id, event) {
    if (!isUuid(id)) return false;
    return database()
      .transaction()
      .execute(async (tx) => {
        const row = await tx
          .selectFrom("canvas.conversations")
          .select("title")
          .where("id", "=", id)
          .where("owner", "=", caller.owner)
          .where("deleted_at", "is", null)
          .forUpdate()
          .executeTakeFirst();
        if (!row) return false;
        await tx
          .updateTable("canvas.views as v")
          .set({ deleted_at: sql<string>`now()` })
          .where("v.conversation_id", "=", id)
          .where("v.owner", "=", caller.owner)
          .where("v.deleted_at", "is", null)
          .where((eb) =>
            eb.not(
              eb.exists(
                eb
                  .selectFrom("canvas.board_items as i")
                  .select(sql<number>`1`.as("one"))
                  .whereRef("i.view_id", "=", "v.id"),
              ),
            ),
          )
          .execute();
        await tx
          .updateTable("canvas.conversations")
          .set({ deleted_at: sql<string>`now()` })
          .where("id", "=", id)
          .where("owner", "=", caller.owner)
          .execute();
        await trailIn(tx, caller, event(row.title));
        return true;
      });
  },
};
