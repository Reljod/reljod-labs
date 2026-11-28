import "server-only";
import type { InferResult } from "kysely";
import { database, jsonb, sql } from "@/db";
import type { Json } from "@/db/types.generated";
import { MAX_ATTACHMENT_NOTES } from "../domain/attachments";
import { isUuid } from "../domain/ids";
import type { SourceKind, SourceStatus } from "../domain/knowledge";
import { LIMITS } from "../domain/limits";
import {
  type MessagePart,
  type MessageRole,
  type MessageView,
  SESSION_PREVIEW_CHARS,
  type SessionStatus,
  type SessionSummary,
} from "../domain/session";
import { auditIn } from "./audit";
import type { SessionRepository } from "./ports";
import { iso } from "./time";

/*
 * Sessions and their messages in `harness.sessions` and `harness.messages`.
 * Every query names the Owner. The checks (whose Session it is, the caps)
 * are the Sessions service's; a write and its Audit event share one
 * transaction here.
 */

/** A Session with its Staff member, the columns `summaryOf` reads but the preview. */
const sessionsWithStaff = () =>
  database()
    .selectFrom("harness.sessions as s")
    .innerJoin("harness.staff as st", "st.id", "s.staff_id")
    .select([
      "s.id",
      "s.title",
      "s.status",
      "s.staff_id",
      "s.created_at",
      "s.updated_at",
      "st.name as staff_name",
      "st.initials as staff_initials",
    ]);

type SessionRow = InferResult<ReturnType<typeof sessionsWithStaff>>[number] & {
  preview: string | null;
};

const summaryOf = (row: SessionRow): SessionSummary => ({
  id: row.id,
  title: row.title,
  // Written only by this module and the Sessions service, from SessionStatus.
  status: row.status as SessionStatus,
  staff: {
    id: row.staff_id,
    name: row.staff_name,
    initials: row.staff_initials,
  },
  preview: (row.preview ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, SESSION_PREVIEW_CHARS),
  createdAt: iso(row.created_at),
  updatedAt: iso(row.updated_at),
});

/** The file name a stored Source ends in (`…/penhallow-leaving-cayman.md`). */
const fileNameOf = (path: string | null): string | null =>
  path ? (path.split("/").pop() ?? null) : null;

/** How many attached Sources a Session's list reads. */
const ATTACHMENTS_READ = MAX_ATTACHMENT_NOTES * 3;

export const sessionRepository: SessionRepository = {
  async list(owner, staffId) {
    const rows = await sessionsWithStaff()
      .leftJoinLateral(
        (eb) =>
          eb
            .selectFrom("harness.messages as m")
            .select((m) =>
              sql<string>`left(${m.ref("m.content")}, 200)`.as("content"),
            )
            .whereRef("m.session_id", "=", "s.id")
            .orderBy("m.created_at", "desc")
            .orderBy("m.id", "desc")
            .limit(1)
            .as("last"),
        (join) => join.onTrue(),
      )
      .select("last.content as preview")
      .where("s.owner", "=", owner)
      .where("s.staff_id", "=", staffId)
      .orderBy("s.updated_at", "desc")
      .limit(LIMITS.sessionsPerWorkspace)
      .execute();
    return rows.map(summaryOf);
  },

  async owned(owner, sessionId) {
    if (!isUuid(sessionId)) return null;
    const row = await sessionsWithStaff()
      .where("s.owner", "=", owner)
      .where("s.id", "=", sessionId)
      .executeTakeFirst();
    return row ? summaryOf({ ...row, preview: null }) : null;
  },

  async create({ owner, staffId, title, max, event }) {
    return database()
      .transaction()
      .execute(async (tx) => {
        // Serialise this Workspace's opens, so two at once cannot both take the last place.
        await tx
          .selectFrom("harness.workspaces")
          .select(sql<number>`1`.as("one"))
          .where("owner", "=", owner)
          .forUpdate()
          .execute();
        const count = await tx
          .selectFrom("harness.sessions")
          .select(sql<number>`count(*)::int`.as("sessions"))
          .where("owner", "=", owner)
          .executeTakeFirst();
        if ((count?.sessions ?? 0) >= max) return null;
        const row = await tx
          .insertInto("harness.sessions")
          .values({ owner, staff_id: staffId, title })
          .returning("id")
          .executeTakeFirst();
        if (!row) throw new Error("Session was not created");
        await auditIn(tx, event(row.id));
        return row.id;
      });
  },

  async rename(owner, sessionId, title, event) {
    await database()
      .transaction()
      .execute(async (tx) => {
        await tx
          .updateTable("harness.sessions")
          .set({ title, updated_at: sql<string>`now()` })
          .where("owner", "=", owner)
          .where("id", "=", sessionId)
          .execute();
        await auditIn(tx, event);
      });
  },

  async messages(owner, sessionId) {
    if (!isUuid(sessionId)) return [];
    const rows = await database()
      .selectFrom("harness.messages as m")
      .leftJoin("harness.staff as st", "st.id", "m.staff_id")
      .select([
        "m.id",
        "m.session_id",
        "m.role",
        "m.staff_id",
        "m.content",
        "m.parts",
        "m.model",
        "m.input_tokens",
        "m.output_tokens",
        "m.cost_usd",
        "m.created_at",
        "st.name as staff_name",
        "st.initials as staff_initials",
      ])
      .where("m.owner", "=", owner)
      .where("m.session_id", "=", sessionId)
      .orderBy("m.created_at")
      .orderBy("m.id")
      .execute();
    return rows.map(
      (row): MessageView => ({
        id: row.id,
        sessionId: row.session_id,
        // `role` and `parts` are written only by `append`, from a NewMessage.
        role: row.role as MessageRole,
        staff:
          row.staff_id && row.staff_name
            ? {
                id: row.staff_id,
                name: row.staff_name,
                initials: row.staff_initials ?? "",
              }
            : null,
        content: row.content,
        parts: (row.parts ?? []) as MessagePart[],
        usage: row.model
          ? {
              model: row.model,
              inputTokens: row.input_tokens ?? 0,
              outputTokens: row.output_tokens ?? 0,
              costUsd: row.cost_usd === null ? null : Number(row.cost_usd),
            }
          : null,
        createdAt: iso(row.created_at),
      }),
    );
  },

  async append({ owner, sessionId, title, message, event }) {
    const { usage, staff } = message;
    const row = await database()
      .transaction()
      .execute(async (tx) => {
        const inserted = await tx
          .insertInto("harness.messages")
          .values({
            session_id: sessionId,
            owner,
            role: message.role,
            staff_id: staff?.id ?? null,
            content: message.content,
            parts: jsonb(message.parts as Json),
            model: usage?.model ?? null,
            input_tokens: usage ? Math.round(usage.inputTokens) : null,
            output_tokens: usage ? Math.round(usage.outputTokens) : null,
            cost_usd: usage?.costUsd ?? null,
          })
          .returning(["id", "created_at"])
          .executeTakeFirst();
        if (!inserted) throw new Error("Message was not saved");
        await tx
          .updateTable("harness.sessions")
          .set({ title, updated_at: sql<string>`now()` })
          .where("owner", "=", owner)
          .where("id", "=", sessionId)
          .execute();
        await auditIn(tx, event(inserted.id));
        return inserted;
      });
    return { id: row.id, createdAt: iso(row.created_at) };
  },

  /**
   * The Sources attached in one Session: uploaded in it (`session_id`), or
   * carried by its Staff messages (a Source attached from the Knowledge base
   * keeps its own `session_id`). Newest first.
   */
  async attachments(owner, sessionId) {
    if (!isUuid(sessionId)) return [];
    // The ids the Session's attachment parts carry: a set-returning function the builder cannot join.
    const carried = sql<string>`(
      select (part ->> 'sourceId')::uuid
      from harness.messages m,
           jsonb_array_elements(m.parts) part
      where m.owner = ${owner}
        and m.session_id = ${sessionId}
        and part ->> 'type' = 'attachment'
        and part ->> 'sourceId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    )`;
    const rows = await database()
      .selectFrom("harness.sources as s")
      .select(["s.id", "s.title", "s.kind", "s.status", "s.storage_path"])
      .where("s.owner", "=", owner)
      .where("s.deleted_at", "is", null)
      .where((eb) =>
        eb.or([eb("s.session_id", "=", sessionId), eb("s.id", "in", carried)]),
      )
      .orderBy("s.created_at", "desc")
      .limit(ATTACHMENTS_READ)
      .execute();
    return rows.map((row) => ({
      sourceId: row.id,
      title: row.title,
      fileName: fileNameOf(row.storage_path),
      // Written only from SourceKind and SourceStatus.
      kind: row.kind as SourceKind,
      status: row.status as SourceStatus,
    }));
  },
};
