import "server-only";
import { database, jsonb, type Row, sql } from "@/db";
import type { Access } from "@/features/access/server/gate";
import {
  ACTOR_KINDS,
  type ActorKind,
  type AuditActor,
  type AuditEventView,
  isAuditAction,
  trimDetails,
} from "../domain/audit";
import { asNumber } from "../metrics";
import type { AuditLog } from "./ports";

/** Who a person is in the trail. A Host's name is their own to edit, so it is shown, never trusted. */
export function actorOf(access: Access): AuditActor {
  switch (access.kind) {
    case "host":
      return { kind: "person", label: access.name.trim() || "Host" };
    case "guest":
      return { kind: "person", label: `Guest · ${access.label}` };
    case "e2e":
      return { kind: "person", label: "E2E suite" };
  }
}

/** The columns the trail shows; never `owner`, which scoped the read. */
const EVENT_COLUMNS = [
  "id",
  "run_id",
  "actor_kind",
  "actor_label",
  "action",
  "summary",
  "details",
  "model",
  "input_tokens",
  "output_tokens",
  "cost_usd",
  "created_at",
] as const;

type EventRow = Pick<
  Row<"document_compliance.audit_events">,
  (typeof EVENT_COLUMNS)[number]
>;

function eventView(row: EventRow): AuditEventView | null {
  if (!isAuditAction(row.action)) return null;
  const kind = (ACTOR_KINDS as readonly string[]).includes(row.actor_kind)
    ? (row.actor_kind as ActorKind)
    : "system";
  const hasUsage =
    row.model !== null || row.input_tokens !== null || row.cost_usd !== null;
  return {
    id: row.id,
    at: row.created_at,
    action: row.action,
    actor: { kind, label: row.actor_label },
    runId: row.run_id,
    summary: row.summary,
    details:
      typeof row.details === "object" && row.details !== null
        ? (row.details as Record<string, unknown>)
        : {},
    usage: hasUsage
      ? {
          model: row.model,
          inputTokens: row.input_tokens,
          outputTokens: row.output_tokens,
          costUsd: asNumber(row.cost_usd),
        }
      : null,
  };
}

export const AUDIT_PAGE_SIZE = 50;

/**
 * The Owner's append-only Audit trail (ADR 0018). Events are appended
 * through `append_audit_event`; the database refuses UPDATE and DELETE.
 */
export const auditLog: AuditLog = {
  async append(input) {
    try {
      // `append_audit_event` returns the event's id (bigint); nothing reads it.
      await sql`
        select document_compliance.append_audit_event(
          p_owner => ${input.owner},
          p_run_id => ${input.runId}::uuid,
          p_actor_kind => ${input.actor.kind},
          p_actor_label => ${input.actor.label},
          p_action => ${input.action},
          p_summary => ${input.summary},
          p_details => ${jsonb(trimDetails(input.details ?? {}))},
          p_model => ${input.usage?.model ?? null}::text,
          p_input_tokens => ${input.usage?.inputTokens ?? null}::integer,
          p_output_tokens => ${input.usage?.outputTokens ?? null}::integer,
          p_cost_usd => ${input.usage?.costUsd ?? null}::numeric
        )`.execute(database());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Could not write the Audit event: ${message}`);
    }
  },

  /** An Owner's trail, newest first, optionally for one run or one action. */
  async list(owner, filter) {
    const limit = Math.min(Math.max(filter.limit ?? AUDIT_PAGE_SIZE, 1), 500);
    const rows = await database()
      .selectFrom("document_compliance.audit_events")
      .select(EVENT_COLUMNS)
      .where((eb) => {
        const { runId, action, before } = filter;
        return eb.and([
          eb("owner", "=", owner),
          ...(runId ? [eb("run_id", "=", runId)] : []),
          ...(action ? [eb("action", "=", action)] : []),
          ...(before ? [eb("id", "<", before)] : []),
        ]);
      })
      .orderBy("id", "desc")
      .limit(limit + 1)
      .execute();
    const page = rows.slice(0, limit);
    return {
      events: page.flatMap((row) => eventView(row) ?? []),
      before: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
    };
  },
};
