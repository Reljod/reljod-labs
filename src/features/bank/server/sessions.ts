import "server-only";
import { type Json, jsonb, sql } from "../core/client";
import { listConfirmations } from "../core/reads";
import type { MessageView } from "../domain/chat";
import { LIMITS } from "../domain/limits";
import { bankDb } from "./database";
import type { SessionRepository } from "./ports";

/**
 * Chat Sessions with the Teller, in `bank.sessions` and `bank.messages`.
 * Every statement is scoped to the Owner and skips soft-deleted Sessions
 * (`deleted_at`); the `bank-purge-deleted-sessions` cron deletes them with
 * their messages 30 days later. Callers pass ids already checked as uuids.
 */

const columns = [
  "id",
  "title",
  "staffId",
  "customerId",
  "createdAt",
  "updatedAt",
] as const;

export const sessionRepository: SessionRepository = {
  async list(owner) {
    return bankDb()
      .selectFrom("bank.sessions")
      .select(columns)
      .where("owner", "=", owner)
      .where("deletedAt", "is", null)
      .orderBy("updatedAt", "desc")
      .limit(LIMITS.sessionsPerBank)
      .execute();
  },

  async find(owner, sessionId) {
    const session = await bankDb()
      .selectFrom("bank.sessions")
      .select(columns)
      .where("owner", "=", owner)
      .where("id", "=", sessionId)
      .where("deletedAt", "is", null)
      .executeTakeFirst();
    return session ?? null;
  },

  async count(owner) {
    const row = await bankDb()
      .selectFrom("bank.sessions")
      .select(sql<number>`count(*)::int`.as("count"))
      .where("owner", "=", owner)
      .where("deletedAt", "is", null)
      .executeTakeFirst();
    return row?.count ?? 0;
  },

  async create(owner, staffId, customerId) {
    // The customer is taken only when it is this Owner's; otherwise none.
    const db = bankDb();
    const session = await db
      .insertInto("bank.sessions")
      .columns(["owner", "staffId", "customerId"])
      .expression(
        db.selectNoFrom((eb) => [
          eb.val(owner).as("owner"),
          eb.val(staffId).as("staffId"),
          eb
            .selectFrom("bank.customers")
            .select("id")
            .where("owner", "=", owner)
            .where("id", "=", customerId)
            .$asScalar()
            .as("customerId"),
        ]),
      )
      .returning(columns)
      .executeTakeFirst();
    if (!session) throw new Error("The conversation was not created");
    return session;
  },

  async remove(owner, sessionId) {
    const rows = await bankDb()
      .updateTable("bank.sessions")
      .set({ deletedAt: sql<string>`now()` })
      .where("owner", "=", owner)
      .where("id", "=", sessionId)
      .where("deletedAt", "is", null)
      .returning("id")
      .execute();
    return rows.length > 0;
  },

  async rename(owner, sessionId, title) {
    const session = await bankDb()
      .updateTable("bank.sessions")
      .set({ title, updatedAt: sql<string>`now()` })
      .where("owner", "=", owner)
      .where("id", "=", sessionId)
      .where("deletedAt", "is", null)
      .returning(columns)
      .executeTakeFirst();
    return session ?? null;
  },

  async messages(owner, sessionId) {
    const rows = await bankDb()
      .selectFrom("bank.messages as m")
      .select([
        "id",
        "role",
        "content",
        "parts",
        "model",
        "inputTokens",
        "outputTokens",
        "costUsd",
        "createdAt",
      ])
      .where("m.owner", "=", owner)
      .where("m.sessionId", "=", sessionId)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("bank.sessions as s")
            .select(sql<number>`1`.as("one"))
            .whereRef("s.id", "=", "m.sessionId")
            .where("s.owner", "=", owner)
            .where("s.deletedAt", "is", null),
        ),
      )
      .orderBy("createdAt")
      .orderBy("id")
      .limit(400)
      .$narrowType<{ role: MessageView["role"] }>()
      .execute();
    return rows.map(
      (row): MessageView => ({
        ...row,
        // Written only by `append` and `tellLive`, as `MessagePart`s.
        parts: row.parts as MessageView["parts"],
        costUsd: row.costUsd === null ? null : Number(row.costUsd),
      }),
    );
  },

  async append(input) {
    // One statement: the message, and the Session moved to the top of the list.
    const row = await bankDb()
      .with("session", (db) =>
        db
          .updateTable("bank.sessions")
          .set({ updatedAt: sql<string>`now()` })
          .where("owner", "=", input.owner)
          .where("id", "=", input.sessionId)
          .where("deletedAt", "is", null)
          .returning("id"),
      )
      .insertInto("bank.messages")
      .columns([
        "sessionId",
        "owner",
        "role",
        "content",
        "parts",
        "model",
        "inputTokens",
        "outputTokens",
        "costUsd",
      ])
      .expression((eb) =>
        eb
          .selectFrom("session as s")
          .select([
            "s.id",
            eb.val(input.owner).as("owner"),
            eb.val(input.role).as("role"),
            eb.val(input.content).as("content"),
            jsonb((input.parts ?? []) as unknown as Json).as("parts"),
            eb.val(input.usage?.model ?? null).as("model"),
            eb
              .val(input.usage ? Math.round(input.usage.inputTokens) : null)
              .as("inputTokens"),
            eb
              .val(input.usage ? Math.round(input.usage.outputTokens) : null)
              .as("outputTokens"),
            eb.val(input.usage?.costUsd ?? null).as("costUsd"),
          ]),
      )
      .returning("id")
      .executeTakeFirst();
    return row?.id ?? null;
  },

  async confirmations(owner, sessionId) {
    return (await listConfirmations(bankDb(), owner, { sessionId }))
      .confirmations;
  },
};
