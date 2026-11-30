import "server-only";
import { type Database, database, jsonb, type Row, sql } from "@/db";
import type { Json } from "@/db/types.generated";
import type { Owner } from "@/features/access/domain/owner";
import {
  type CallState,
  NEW_CALL_STATE,
  type RecordWrite,
} from "../domain/backoffice";
import type {
  Actor,
  CallEvent,
  CallStatus,
  CallSummary,
  CallView,
  EventData,
  EventType,
  Line,
  Scenario,
  Wrapup,
} from "../domain/contract";
import { LIMITS } from "../domain/limits";
import type { RealtimeUsage } from "../domain/models";
import {
  type Rulebook,
  type RuleVersionRow,
  resolveRulebook,
} from "../domain/rules";
import {
  type BackOfficeRecord,
  RECORD_SCHEMAS,
  SEED_VERSION,
  seedRecords,
} from "../domain/world";

/**
 * Everything Switchboard keeps, read and written here and nowhere else,
 * through the typed client. Every function takes the Owner and scopes by it
 * (ADR 0011).
 */

/** App data as a `jsonb` value: JSON-serialisable by construction. */
export const json = (value: unknown) => jsonb(value as Json);

/** A timestamp as Switchboard's answers carry it: `toISOString()`'s UTC form with a `Z`. */
export const iso = (value: string): string => new Date(value).toISOString();

/** Takes the Owner's Workspace row for the transaction: the first lock of every write. */
export async function lockWorkspace(tx: Database, owner: Owner) {
  await tx
    .selectFrom("switchboard.workspaces")
    .select(sql<number>`1`.as("one"))
    .where("owner", "=", owner)
    .forUpdate()
    .execute();
}

// Workspace -------------------------------------------------------------------------------

/** The seed in one statement (its references are unique), not one insert per Record. */
async function seed(tx: Database, owner: Owner) {
  const records = seedRecords().map(({ kind, ref, data }) => ({
    kind,
    ref,
    data,
  }));
  await tx
    .insertInto("switchboard.records")
    .columns(["owner", "kind", "ref", "data"])
    .expression(
      sql`select ${owner}, seed.kind, seed.ref, seed.data
        from jsonb_to_recordset(${json(records)}) as seed(kind text, ref text, data jsonb)`,
    )
    .onConflict((conflict) =>
      conflict.columns(["owner", "kind", "ref"]).doUpdateSet((eb) => ({
        data: eb.ref("excluded.data"),
        call_id: null,
        updated_at: sql<string>`now()`,
      })),
    )
    .execute();
  await tx
    .updateTable("switchboard.workspaces")
    .set({ seeded_at: sql<string>`now()`, seed_version: SEED_VERSION })
    .where("owner", "=", owner)
    .execute();
}

/** Creates the Owner's Workspace with its Back office on first use. */
export async function ensureWorkspace(owner: Owner) {
  const row = await database()
    .selectFrom("switchboard.workspaces")
    .select("seed_version")
    .where("owner", "=", owner)
    .where("seeded_at", "is not", null)
    .executeTakeFirst();
  if (row && row.seed_version >= SEED_VERSION) return;
  await database()
    .transaction()
    .execute(async (tx) => {
      await tx
        .insertInto("switchboard.workspaces")
        .values({ owner })
        .onConflict((conflict) => conflict.column("owner").doNothing())
        .execute();
      const locked = await tx
        .selectFrom("switchboard.workspaces")
        .select((eb) => [
          "seed_version",
          eb("seeded_at", "is not", null).as("seeded"),
        ])
        .where("owner", "=", owner)
        .forUpdate()
        .executeTakeFirst();
      if (locked?.seeded && locked.seed_version >= SEED_VERSION) return;
      await seed(tx, owner);
    });
}

/**
 * Puts the Back office back to its seed. Calls, Rules and the trail stay.
 * The Records it replaces are not destroyed: they move to
 * `switchboard.records_archive`, marked with when they were set aside, and
 * the purge cron removes them after 30 days. (Refs restart from the seed, so
 * the old rows cannot stay in `records` under the same keys.)
 */
export async function resetRecords(owner: Owner): Promise<boolean> {
  return database()
    .transaction()
    .execute(async (tx) => {
      await lockWorkspace(tx, owner);
      // A live Call's state points at Records (who is verified, its callback):
      // pulling them out from under it would leave the Call and its Wrap-up
      // reading a different Back office than the one it ran on.
      const live = await tx
        .selectFrom("switchboard.calls")
        .select("id")
        .where("owner", "=", owner)
        .where("status", "=", "live")
        .limit(1)
        .executeTakeFirst();
      if (live) return false;
      await tx
        .insertInto("switchboard.records_archive")
        .columns([
          "id",
          "owner",
          "kind",
          "ref",
          "data",
          "call_id",
          "created_at",
          "updated_at",
          "deleted_at",
        ])
        .expression((eb) =>
          eb
            .selectFrom("switchboard.records")
            .select([
              "id",
              "owner",
              "kind",
              "ref",
              "data",
              "call_id",
              "created_at",
              "updated_at",
              sql<string>`now()`.as("deleted_at"),
            ])
            .where("owner", "=", owner),
        )
        .execute();
      await tx
        .deleteFrom("switchboard.records")
        .where("owner", "=", owner)
        .execute();
      await tx
        .updateTable("switchboard.workspaces")
        .set({ ref_seq: 0 })
        .where("owner", "=", owner)
        .execute();
      await seed(tx, owner);
      await emit(tx, owner, null, "owner", "world.reset", {});
      return true;
    });
}

// Records ---------------------------------------------------------------------------------

const toRecord = (
  row: Pick<
    Row<"switchboard.records">,
    "id" | "kind" | "ref" | "data" | "call_id" | "created_at" | "updated_at"
  >,
): BackOfficeRecord =>
  // `kind` and `data` are written only by `writeRecords` and the seed, through RECORD_SCHEMAS.
  ({
    id: row.id,
    kind: row.kind,
    ref: row.ref,
    data: row.data,
    callId: row.call_id,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  }) as BackOfficeRecord;

export async function listRecords(owner: Owner, db: Database = database()) {
  const rows = await db
    .selectFrom("switchboard.records")
    .select([
      "id",
      "kind",
      "ref",
      "data",
      "call_id",
      "created_at",
      "updated_at",
    ])
    .where("owner", "=", owner)
    .orderBy("updated_at", "desc")
    .orderBy("ref")
    .execute();
  return rows.map(toRecord);
}

/** Writes what a tool call changed. Each Record is checked against its kind's schema. */
export async function writeRecords(
  tx: Database,
  owner: Owner,
  callId: string | null,
  writes: RecordWrite[],
) {
  for (const write of writes) {
    const data = RECORD_SCHEMAS[write.kind].parse(write.data);
    await tx
      .insertInto("switchboard.records")
      .values({
        owner,
        kind: write.kind,
        ref: write.ref,
        data: json(data),
        call_id: callId,
      })
      .onConflict((conflict) =>
        conflict.columns(["owner", "kind", "ref"]).doUpdateSet((eb) => ({
          data: eb.ref("excluded.data"),
          call_id: eb.ref("excluded.call_id"),
          updated_at: sql<string>`now()`,
        })),
      )
      .execute();
  }
}

// Rules -----------------------------------------------------------------------------------

export async function ruleRows(owner: Owner, db: Database = database()) {
  const rows = await db
    .selectFrom("switchboard.rule_versions")
    .select(["rule_id", "version", "enabled", "params", "note", "created_at"])
    .where("owner", "=", owner)
    .orderBy("rule_id")
    .orderBy("version", "desc")
    .execute();
  return rows.map(
    (row): RuleVersionRow => ({
      ruleId: row.rule_id,
      version: row.version,
      enabled: row.enabled,
      // Written only by `addRuleVersion`, from a checked edit's params.
      params: row.params as Record<string, unknown>,
      note: row.note,
      createdAt: iso(row.created_at),
    }),
  );
}

export async function rulebookOf(
  owner: Owner,
  db: Database = database(),
): Promise<Rulebook> {
  return resolveRulebook(await ruleRows(owner, db));
}

// Events: the append-only trail -------------------------------------------------------------

const EVENT_COLUMNS = ["id", "call_id", "actor", "type", "data", "at"] as const;

const toEvent = (
  row: Pick<Row<"switchboard.events">, (typeof EVENT_COLUMNS)[number]>,
): CallEvent =>
  // `actor`, `type` and `data` are written only by `emit`, from an EventData.
  ({
    id: row.id,
    callId: row.call_id,
    actor: row.actor,
    type: row.type,
    data: row.data,
    at: iso(row.at),
  }) as CallEvent;

/** Appends one Event. Inside a transaction it lands with the write it records. */
export async function emit<T extends EventType>(
  db: Database,
  owner: Owner,
  callId: string | null,
  actor: Actor,
  type: T,
  data: EventData[T],
): Promise<CallEvent<T>> {
  const row = await db
    .insertInto("switchboard.events")
    .values({ owner, call_id: callId, actor, type, data: json(data) })
    .returning(EVENT_COLUMNS)
    .executeTakeFirstOrThrow();
  return toEvent(row) as CallEvent<T>;
}

export async function callEvents(
  owner: Owner,
  callId: string,
  db: Database = database(),
  afterId = 0,
) {
  const rows = await db
    .selectFrom("switchboard.events")
    .select(EVENT_COLUMNS)
    .where("owner", "=", owner)
    .where("call_id", "=", callId)
    .where("id", ">", afterId)
    .orderBy("id")
    .limit(LIMITS.eventsPerCall + 500)
    .execute();
  return rows.map(toEvent);
}

/** The Workspace's trail, newest first. */
export async function trail(
  owner: Owner,
  input: { before?: number; limit?: number },
) {
  const limit = Math.min(200, Math.max(1, input.limit ?? 100));
  let query = database()
    .selectFrom("switchboard.events")
    .select(EVENT_COLUMNS)
    .where("owner", "=", owner)
    .where("type", "<>", "session.log");
  if (input.before) query = query.where("id", "<", input.before);
  const rows = await query.orderBy("id", "desc").limit(limit).execute();
  return rows.map(toEvent);
}

// Calls -----------------------------------------------------------------------------------

/**
 * A Call's row, its words and jsonb narrowed to what this module writes.
 * Timestamps are ISO strings (`2026-11-27T10:00:00.123456+00:00`).
 */
export type CallRow = Omit<Row<"switchboard.calls">, keyof CallWords> &
  CallWords;

type CallWords = {
  owner: Owner;
  line: Line;
  origin: "app" | "mcp";
  status: CallStatus;
  scenario: Scenario;
  rulebook: Rulebook;
  state: Partial<CallState>;
  usage: RealtimeUsage;
  wrapup: Wrapup | null;
  wrapup_status: CallView["wrapupStatus"];
};

/** A row `selectAll` read from `switchboard.calls`, as the Call it holds. */
export const asCallRow = (row: Row<"switchboard.calls">) =>
  row as unknown as CallRow;

export const toCall = (row: CallRow): CallView => ({
  id: row.id,
  line: row.line,
  origin: row.origin,
  status: row.status,
  endReason: row.end_reason,
  model: row.model,
  scenario: row.scenario,
  rulebook: row.rulebook,
  state: { ...NEW_CALL_STATE, ...row.state },
  consentAudio: row.consent_audio,
  hasAudio: Boolean(row.audio_path),
  usage: row.usage,
  costUsd: Number(row.cost_usd),
  wrapup: row.wrapup,
  wrapupStatus: row.wrapup_status,
  deadlineAt: iso(row.deadline_at),
  startedAt: iso(row.started_at),
  endedAt: row.ended_at === null ? null : iso(row.ended_at),
});

/** One of the Owner's Calls, or null. `lock` takes the row for the transaction. */
export async function callRow(
  owner: Owner,
  id: string,
  db: Database = database(),
  lock = false,
): Promise<CallRow | null> {
  let query = db
    .selectFrom("switchboard.calls")
    .selectAll()
    .where("owner", "=", owner)
    .where("id", "=", id);
  if (lock) query = query.forUpdate();
  const row = await query.executeTakeFirst();
  return row ? asCallRow(row) : null;
}

export async function bookingExists(owner: Owner, reference: string) {
  const found = await database()
    .selectFrom("switchboard.records")
    .select("ref")
    .where("owner", "=", owner)
    .where("kind", "=", "booking")
    .where("ref", "=", reference)
    .executeTakeFirst();
  return Boolean(found);
}

/** The Owner's newest live Call, if any. */
export async function liveCallId(owner: Owner) {
  const row = await database()
    .selectFrom("switchboard.calls")
    .select("id")
    .where("owner", "=", owner)
    .where("status", "=", "live")
    .orderBy("started_at", "desc")
    .limit(1)
    .executeTakeFirst();
  return row?.id ?? null;
}

export async function liveCallRows(owner: Owner, db: Database = database()) {
  const rows = await db
    .selectFrom("switchboard.calls")
    .selectAll()
    .where("owner", "=", owner)
    .where("status", "=", "live")
    .orderBy("started_at", "desc")
    .execute();
  return rows.map(asCallRow);
}

export async function listCalls(
  owner: Owner,
  limit: number = LIMITS.historyCalls,
) {
  const rows = await database()
    .selectFrom("switchboard.calls as c")
    .selectAll("c")
    .select((eb) =>
      eb
        .selectFrom("switchboard.events as e")
        .select((inner) =>
          inner.cast<number>(inner.fn.countAll(), "integer").as("n"),
        )
        .whereRef("e.call_id", "=", "c.id")
        .where("e.type", "=", "tool.result")
        .where(
          (inner) =>
            sql<boolean>`jsonb_array_length(${inner.ref("e.data")} -> 'refusal') > 0`,
        )
        .$asScalar()
        .as("refusals"),
    )
    .where("c.owner", "=", owner)
    .orderBy("c.started_at", "desc")
    .limit(limit)
    .execute();
  return rows.map(({ refusals, ...row }): CallSummary => {
    const call = toCall(asCallRow(row));
    return {
      id: call.id,
      line: call.line,
      origin: call.origin,
      status: call.status,
      model: call.model,
      scenario: call.scenario,
      costUsd: call.costUsd,
      wrapupStatus: call.wrapupStatus,
      startedAt: call.startedAt,
      endedAt: call.endedAt,
      headline: call.wrapup?.summary ?? null,
      // A scalar count: never null, but typed as a subquery's result.
      refusals: refusals ?? 0,
      score: call.wrapup
        ? {
            passed: call.wrapup.scorecard.passed,
            failed: call.wrapup.scorecard.failed,
          }
        : null,
    };
  });
}
