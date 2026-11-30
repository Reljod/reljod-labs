import type { Owner } from "@/features/access/domain/owner";
import { type ActorKind, redactDetail } from "../domain/audit";
import { type Actor, actorKind, actorLabel, staffIdOf } from "./actor";
import { bankNow, type Db, isUuid, type Json, jsonb } from "./client";

export type AuditInput = {
  action: string;
  summary: string;
  target?: { kind: string; id: string } | null;
  detail?: Record<string, unknown>;
  usage?: {
    model: string;
    inputTokens: number;
    outputTokens: number;
    costUsd: number | null;
  } | null;
};

type Who =
  | { actor: Actor }
  | { owner: Owner; system: string; sessionId?: string | null };

/**
 * Writes one Audit event on the given connection. Inside a transaction it
 * stands or falls with the write it records, which is how every command
 * uses it. `bank.audit_events` refuses UPDATE and DELETE.
 */
export async function auditIn(
  db: Db,
  who: Who,
  input: AuditInput,
): Promise<number> {
  const owner = "actor" in who ? who.actor.owner : who.owner;
  const kind: ActorKind = "actor" in who ? actorKind(who.actor) : "system";
  const label = "actor" in who ? actorLabel(who.actor) : who.system;
  const staffId = "actor" in who ? staffIdOf(who.actor) : null;
  const via = "actor" in who ? who.actor.via : "workflow";
  const sessionId = "actor" in who ? who.actor.sessionId : who.sessionId;
  const usage = input.usage ?? null;
  const row = await db
    .insertInto("bank.audit_events")
    .values({
      owner,
      actorKind: kind,
      staffId,
      actorLabel: label,
      via,
      action: input.action,
      targetKind: input.target?.kind ?? null,
      targetId: input.target?.id ?? null,
      summary: input.summary.slice(0, 300),
      detail: jsonb(redactDetail(input.detail ?? {}) as Json),
      sessionId: isUuid(sessionId) ? sessionId : null,
      model: usage?.model ?? null,
      inputTokens: usage ? Math.round(usage.inputTokens) : null,
      outputTokens: usage ? Math.round(usage.outputTokens) : null,
      costUsd: usage?.costUsd ?? null,
      bankTime: bankNow(owner),
    })
    .returning("id")
    .executeTakeFirst();
  if (!row) throw new Error("Audit event was not written");
  return row.id;
}
