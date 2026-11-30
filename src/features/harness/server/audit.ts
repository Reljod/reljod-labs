import "server-only";
import { type Database, database, jsonb, type Row } from "@/db";
import type { Json } from "@/db/types.generated";
import {
  type ActorKind,
  type AuditAction,
  type AuditEvent,
  actorLabel,
  isAuditAction,
  redactDetail,
} from "../domain/audit";
import { isUuid } from "../domain/ids";
import type { AuditLog, AuditRepository, OwnedAuditInput } from "./ports";
import { iso } from "./time";

export type { OwnedAuditInput };

type AuditRow = Omit<Row<"harness.audit_events">, "owner"> & {
  session_title?: string | null;
};

// `actor_kind`, `action` and `detail` are written only by `insert` below, which checks them.
const eventOf = (row: AuditRow): AuditEvent => ({
  id: row.id,
  sessionId: row.session_id,
  sessionTitle: row.session_title ?? null,
  runId: row.run_id,
  actorKind: row.actor_kind as ActorKind,
  staffId: row.staff_id,
  actorLabel: row.actor_label,
  action: row.action as AuditAction,
  targetKind: row.target_kind,
  targetId: row.target_id,
  summary: row.summary,
  detail: (row.detail ?? {}) as Record<string, unknown>,
  model: row.model,
  inputTokens: row.input_tokens,
  outputTokens: row.output_tokens,
  costUsd: row.cost_usd === null ? null : Number(row.cost_usd),
  createdAt: iso(row.created_at),
});

const SUMMARY_CHARS = 300;

async function insert(db: Database, input: OwnedAuditInput): Promise<number> {
  if (!isAuditAction(input.action)) {
    throw new Error(`Unknown Audit action "${String(input.action)}"`);
  }
  const usage = input.usage ?? null;
  const row = await db
    .insertInto("harness.audit_events")
    .values({
      owner: input.owner,
      session_id: isUuid(input.sessionId) ? input.sessionId : null,
      run_id: isUuid(input.runId) ? input.runId : null,
      actor_kind: input.actor.kind,
      staff_id: input.actor.kind === "staff" ? input.actor.staff.id : null,
      actor_label: actorLabel(input.actor),
      action: input.action,
      target_kind: input.target?.kind ?? null,
      target_id: input.target?.id ?? null,
      summary: input.summary.slice(0, SUMMARY_CHARS),
      detail: jsonb(redactDetail(input.detail) as Json),
      model: usage?.model ?? null,
      input_tokens: usage ? Math.round(usage.inputTokens) : null,
      output_tokens: usage ? Math.round(usage.outputTokens) : null,
      cost_usd: usage?.costUsd ?? null,
    })
    .returning("id")
    .executeTakeFirst();
  if (!row) throw new Error("Audit event was not written");
  return row.id;
}

/**
 * Writes one Audit event (ADR 0018). Every server function that writes calls
 * this, or `auditIn`, in the same function that does the work.
 *
 * It does not throw into the caller in production: the work it records has
 * already happened, and failing a chat turn or a Run because the trail's
 * insert failed would lose the work and still not record it. The failure is
 * logged (action and Owner kind only, never the details) and null is
 * returned. Outside production it throws, so an unknown action or a schema
 * drift is seen the first time it runs.
 *
 * Best effort is only for events written after the fact. When the event and
 * the work must stand or fall together, do not use this:
 * - with a row to share a transaction (`run.started`, a Rule saved, an
 *   Approval decided, a Conflict settled), use `auditIn` in it;
 * - with none (`mcp.connected`, `sandbox.command`), use `auditStrict` before
 *   the work, and do not do the work if it throws.
 */
export async function audit(input: OwnedAuditInput): Promise<number | null> {
  try {
    return await insert(database(), input);
  } catch (error) {
    if (process.env.NODE_ENV !== "production") throw error;
    console.error("[harness] audit failed", input.action, error);
    return null;
  }
}

/**
 * Writes one Audit event inside the caller's transaction. Always throws on
 * failure, so the write it records is rolled back with it.
 */
export async function auditIn(
  tx: Database,
  input: OwnedAuditInput,
): Promise<number> {
  return insert(tx, input);
}

/** Writes several Audit events in order, with `audit`'s failure rule. */
export async function auditMany(
  inputs: OwnedAuditInput[],
): Promise<(number | null)[]> {
  const ids: (number | null)[] = [];
  for (const input of inputs) ids.push(await audit(input));
  return ids;
}

/**
 * One page of the Audit trail, newest first, for the scope the Audit
 * service chose from the reader's Role: `workspace` reads every event,
 * `own` only the events of the reader's own Sessions, whatever filter is
 * sent. `nextBefore` is null at the end of the trail.
 */
const page: AuditRepository["page"] = async (filter) => {
  if (filter.sessionId && !isUuid(filter.sessionId)) {
    return { events: [], nextBefore: null };
  }
  const whole = filter.scope === "workspace";
  const { limit, before } = filter;
  const ownSessions = database()
    .selectFrom("harness.sessions as s")
    .select("s.id")
    .where("s.owner", "=", filter.owner)
    .where("s.staff_id", "=", filter.staffId);
  let query = database()
    .selectFrom("harness.audit_events as e")
    .leftJoin("harness.sessions as ss", (join) =>
      join
        .onRef("ss.id", "=", "e.session_id")
        .onRef("ss.owner", "=", "e.owner"),
    )
    .select([
      "e.id",
      "e.session_id",
      "e.run_id",
      "e.actor_kind",
      "e.staff_id",
      "e.actor_label",
      "e.action",
      "e.target_kind",
      "e.target_id",
      "e.summary",
      "e.detail",
      "e.model",
      "e.input_tokens",
      "e.output_tokens",
      "e.cost_usd",
      "e.created_at",
      "ss.title as session_title",
    ])
    .where("e.owner", "=", filter.owner);
  if (!whole) query = query.where("e.session_id", "in", ownSessions);
  if (whole && filter.mine)
    query = query.where("e.session_id", "in", ownSessions);
  if (filter.sessionId)
    query = query.where("e.session_id", "=", filter.sessionId);
  if (filter.actorKind)
    query = query.where("e.actor_kind", "=", filter.actorKind);
  if (filter.action) query = query.where("e.action", "=", filter.action);
  if (before !== null) query = query.where("e.id", "<", before);
  const rows = await query
    .orderBy("e.id", "desc")
    .limit(limit + 1)
    .execute();
  const shown = rows.slice(0, limit);
  return {
    events: shown.map(eventOf),
    nextBefore: rows.length > limit ? (shown.at(-1)?.id ?? null) : null,
  };
};

export const auditRepository: AuditRepository = { page };

/**
 * Writes one Audit event and throws if it cannot, in production too. For an
 * action that has no transaction to share and must not happen untraced (a
 * Sandbox command): write the event first, and do the action only if this
 * returned.
 */
export async function auditStrict(
  input: Parameters<typeof audit>[0],
): Promise<void> {
  await insert(database(), input);
}

/** The Audit trail as the services write it. */
export const auditLog: AuditLog = { record: audit, strict: auditStrict };
