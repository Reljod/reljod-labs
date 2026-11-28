import "server-only";
import { jsonBuildObject } from "kysely/helpers/postgres";
import { database, jsonb, type Row, sql } from "@/db";
import type { Owner } from "@/features/access/domain/owner";
import type { AskSessionView, StoredBuild } from "../domain/build-events";
import {
  type BuildPlan,
  finalizePlan,
  type RawBuildPlan,
} from "../domain/build-plan";

type BuildRow = Pick<
  Row<"ledger.builds">,
  "id" | "position" | "question" | "build_plan" | "created_at"
>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/*
 * Re-validated on read, so a source the site no longer shows is never
 * replayed. `build_plan` is jsonb the app wrote from a BuildPlan;
 * `finalizePlan` drops whatever no longer checks out.
 */
const toBuild = (row: BuildRow): StoredBuild => ({
  id: row.id,
  position: row.position,
  question: row.question,
  plan: finalizePlan(row.build_plan as RawBuildPlan),
  createdAt: row.created_at,
});

/** Run a query, naming what failed the way the callers' logs always have. */
async function attempt<T>(what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${what}: ${message}`, { cause: error });
  }
}

export async function createAskSession(input: {
  visitorHash: string;
  owner: Owner;
}) {
  const row = await attempt("Could not create an Ask session", () =>
    database()
      .insertInto("ledger.ask_sessions")
      .values({ visitor_hash: input.visitorHash, owner: input.owner })
      .returning("id")
      .executeTakeFirst(),
  );
  if (!row) throw new Error("Could not create an Ask session: no row");
  return row.id;
}

/** An Owner's Ask session; null when it is missing or someone else's. */
export async function loadAskSession(
  id: string,
  owner: Owner,
): Promise<AskSessionView | null> {
  if (!UUID.test(id)) return null;
  const row = await attempt(`Could not load Ask session ${id}`, () =>
    database()
      .selectFrom("ledger.ask_sessions as s")
      .select((eb) => [
        "s.id",
        eb.fn
          .coalesce(
            eb
              .selectFrom("ledger.builds as b")
              // json_agg's own `order by`: the Builds in position order.
              .select((inner) =>
                inner.fn
                  .jsonAgg(
                    jsonBuildObject({
                      id: inner.ref("b.id"),
                      position: inner.ref("b.position"),
                      question: inner.ref("b.question"),
                      build_plan: inner.ref("b.build_plan"),
                      created_at: inner.ref("b.created_at"),
                    }),
                  )
                  .orderBy("b.position")
                  .as("builds"),
              )
              .whereRef("b.ask_session_id", "=", "s.id")
              .$asScalar(),
            sql<never[]>`'[]'::json`,
          )
          .as("builds"),
      ])
      .where("s.id", "=", id)
      .where("s.owner", "=", owner)
      .executeTakeFirst(),
  );
  if (!row) return null;
  return { id: row.id, builds: row.builds.map(toBuild) };
}

export async function insertBuild(input: {
  askSessionId: string;
  question: string;
  plan: BuildPlan;
  model: string;
  visitorHash: string;
}): Promise<StoredBuild> {
  // The next position is the session's Build count; `unique (ask_session_id,
  // position)` refuses a second Build racing for the same one.
  const row = await attempt("Could not store the Build", () =>
    database()
      .insertInto("ledger.builds")
      .columns([
        "ask_session_id",
        "position",
        "question",
        "build_plan",
        "model",
        "visitor_hash",
      ])
      .expression((eb) =>
        eb
          .selectFrom("ledger.builds")
          .select((select) => [
            sql<string>`${input.askSessionId}::uuid`.as("ask_session_id"),
            select.cast<number>(select.fn.countAll(), "integer").as("position"),
            sql<string>`${input.question}::text`.as("question"),
            jsonb(input.plan).as("build_plan"),
            sql<string>`${input.model}::text`.as("model"),
            sql<string>`${input.visitorHash}::text`.as("visitor_hash"),
          ])
          .where("ask_session_id", "=", input.askSessionId),
      )
      .returning(["id", "position", "question", "build_plan", "created_at"])
      .executeTakeFirst(),
  );
  if (!row) throw new Error("Could not store the Build: no row");
  return toBuild(row);
}

/**
 * The Owner's newest Ask session that has an answer to show: where a limited
 * visitor lands. Null when they have none.
 */
export async function latestAnsweredSessionId(owner: Owner) {
  const row = await attempt("Could not find a stored session", () =>
    database()
      .selectFrom("ledger.builds as b")
      .innerJoin("ledger.ask_sessions as s", "s.id", "b.ask_session_id")
      .select("b.ask_session_id")
      .where("s.owner", "=", owner)
      .orderBy("b.created_at", "desc")
      .limit(1)
      .executeTakeFirst(),
  );
  return row?.ask_session_id ?? null;
}
