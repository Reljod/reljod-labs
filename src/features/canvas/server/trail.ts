import "server-only";
import { type Database, database, jsonb, type Row as RowOf } from "@/db";
import type { Json } from "@/db/types.generated";
import { isUuid } from "../domain/ids";
import { LIMITS } from "../domain/limits";
import {
  type ActorKind,
  isTrailAction,
  redactDetail,
  type TrailAction,
  type TrailEvent,
} from "../domain/trail";
import type { Caller, TrailInput, TrailRepository } from "./ports";

type Row = Pick<RowOf<"canvas.events">, (typeof EVENT_COLUMNS)[number]>;

const EVENT_COLUMNS = [
  "id",
  "conversation_id",
  "question_id",
  "view_id",
  "board_id",
  "actor_kind",
  "action",
  "summary",
  "detail",
  "model",
  "input_tokens",
  "output_tokens",
  "cost_usd",
  "ms",
  "created_at",
] as const;

/** A timestamp as `toISOString()` writes it, whatever the pool parsed it into. */
export const iso = (value: string | Date) => new Date(value).toISOString();

const eventOf = (row: Row): TrailEvent => ({
  id: row.id,
  conversationId: row.conversation_id,
  questionId: row.question_id,
  viewId: row.view_id,
  boardId: row.board_id,
  // Written only through trailIn, which checks the action and the actor.
  actorKind: row.actor_kind as ActorKind,
  action: row.action as TrailAction,
  summary: row.summary,
  detail: (row.detail ?? {}) as Record<string, unknown>,
  model: row.model,
  inputTokens: row.input_tokens,
  outputTokens: row.output_tokens,
  costUsd: row.cost_usd === null ? null : Number(row.cost_usd),
  ms: row.ms,
  createdAt: iso(row.created_at),
});

/** Inside a transaction: the write and its event stand or fall together. */
export async function trailIn(
  tx: Database,
  caller: Caller,
  input: TrailInput,
): Promise<number> {
  if (!isTrailAction(input.action))
    throw new Error(`Unknown Trail action "${String(input.action)}"`);
  const row = await tx
    .insertInto("canvas.events")
    .values({
      owner: caller.owner,
      conversation_id: isUuid(caller.conversationId)
        ? caller.conversationId
        : null,
      question_id: isUuid(caller.questionId) ? caller.questionId : null,
      view_id: isUuid(input.viewId) ? input.viewId : null,
      board_id: isUuid(input.boardId) ? input.boardId : null,
      actor_kind: input.actor ?? caller.actor,
      action: input.action,
      summary: input.summary.slice(0, 300),
      detail: jsonb(redactDetail(input.detail) as Json),
      model: input.usage?.model ?? null,
      input_tokens: input.usage ? Math.round(input.usage.inputTokens) : null,
      output_tokens: input.usage ? Math.round(input.usage.outputTokens) : null,
      cost_usd: input.usage?.costUsd ?? null,
      ms: input.ms === undefined ? null : Math.max(0, Math.round(input.ms)),
    })
    .returning("id")
    .executeTakeFirst();
  if (!row) throw new Error("Trail event was not written");
  return row.id;
}

/** The Trail in Postgres (`canvas.events`, which refuses UPDATE and DELETE). */
export const trailRepository: TrailRepository = {
  /**
   * Best effort in production: the work it records has already happened,
   * so a failed insert is logged (action only) and the caller carries on.
   * Outside production it throws, so an unknown action or a schema drift
   * shows the first time it runs.
   */
  async record(caller, input) {
    try {
      return await trailIn(database(), caller, input);
    } catch (error) {
      if (process.env.NODE_ENV !== "production") throw error;
      console.error("[canvas] trail failed", input.action, error);
      return null;
    }
  },

  strict: (caller, input) => trailIn(database(), caller, input),

  async list(owner, filter) {
    const limit = Math.min(filter.limit ?? LIMITS.trailPageSize, 500);
    let query = database()
      .selectFrom("canvas.events")
      .select(EVENT_COLUMNS)
      .where("owner", "=", owner);
    if (isUuid(filter.conversationId))
      query = query.where("conversation_id", "=", filter.conversationId);
    if (isUuid(filter.questionId))
      query = query.where("question_id", "=", filter.questionId);
    if (isUuid(filter.viewId))
      query = query.where("view_id", "=", filter.viewId);
    if (isUuid(filter.boardId))
      query = query.where("board_id", "=", filter.boardId);
    if (filter.before) query = query.where("id", "<", filter.before);
    const rows = await query.orderBy("id", "desc").limit(limit).execute();
    return rows.map(eventOf);
  },
};
