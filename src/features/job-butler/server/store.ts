import "server-only";
import { z } from "zod";
import {
  type Database,
  database,
  jsonb,
  type Row,
  type RowUpdate,
  sql,
} from "@/db";
import type { JsonObject } from "@/db/types.generated";
import type { Owner } from "@/features/access/domain/owner";
import { LIMITS } from "../domain/limits";
import type {
  Activity,
  Actor,
  Application,
  ApplicationChange,
  Memory,
  MemoryKind,
  Pick,
  Status,
  WorkMode,
} from "../domain/model";
import { type EventNote, type Store, StoreFull } from "./ports";

const picksSchema = z.array(
  z.object({ applicationId: z.string(), why: z.string(), act: z.string() }),
);

function toApplication(row: Row<"job_butler.applications">): Application {
  return {
    id: row.id,
    company: row.company,
    role: row.role,
    country: row.country,
    city: row.city,
    status: row.status as Status,
    open: row.open,
    watch: row.watch,
    workMode: row.work_mode as WorkMode | null,
    pay: row.pay,
    sourceUrl: row.source_url,
    appliedOn: row.applied_on,
    nextStep: row.next_step,
    nextOn: row.next_on,
    note: row.note,
    fit: row.fit,
    checkedAt: row.checked_at,
    changedAt: row.changed_at,
    fresh: row.seen_at === null || row.seen_at < row.changed_at,
  };
}

function toMemory(row: Row<"job_butler.memories">): Memory {
  return {
    id: row.id,
    kind: row.kind as MemoryKind,
    body: row.body,
    weight: row.weight,
    pinned: row.pinned,
    source: row.source as Actor,
    uses: row.uses,
    createdAt: row.created_at,
  };
}

function toActivity(row: Row<"job_butler.events">): Activity {
  return {
    id: String(row.id),
    actor: row.actor as Actor,
    action: row.action,
    summary: row.summary,
    applicationId: row.application_id,
    at: row.created_at,
  };
}

/** The columns a change sets, in the table's names. */
function columnsOf(change: ApplicationChange & { checkedAt?: string }) {
  const map = {
    status: change.status,
    open: change.open,
    watch: change.watch,
    work_mode: change.workMode,
    pay: change.pay,
    source_url: change.sourceUrl,
    applied_on: change.appliedOn,
    next_step: change.nextStep,
    next_on: change.nextOn,
    note: change.note,
    city: change.city,
    checked_at: change.checkedAt,
  };
  return Object.fromEntries(
    Object.entries(map).filter(([, value]) => value !== undefined),
  );
}

/**
 * Creates the Owner's Desk if it is new and locks it for the rest of the
 * transaction, so one Owner's writes take their caps one at a time.
 */
async function lockDesk(db: Database, owner: Owner) {
  await db
    .insertInto("job_butler.desks")
    .values({ owner })
    .onConflict((c) => c.column("owner").doNothing())
    .execute();
  await db
    .selectFrom("job_butler.desks")
    .select("owner")
    .where("owner", "=", owner)
    .forUpdate()
    .execute();
}

async function count(
  query: Promise<{ n: string | number | bigint } | undefined>,
): Promise<number> {
  return Number((await query)?.n ?? 0);
}

/** Records the write's Event, once the Owner's writes today leave room for it. */
async function record(db: Database, owner: Owner, note: EventNote) {
  const today = await count(
    db
      .selectFrom("job_butler.events")
      .select((e) => e.fn.countAll<string>().as("n"))
      .where("owner", "=", owner)
      .where("created_at", ">", sql<string>`now() - interval '1 day'`)
      .executeTakeFirst(),
  );
  if (today >= LIMITS.writesPerDay) throw new StoreFull("writes");
  await db
    .insertInto("job_butler.events")
    .values({
      owner,
      actor: note.actor,
      action: note.action,
      summary: note.summary.slice(0, 300),
      application_id: note.applicationId ?? null,
      detail: jsonb((note.detail ?? {}) as JsonObject),
    })
    .execute();
}

const live = (db: Database, owner: Owner) =>
  db
    .selectFrom("job_butler.applications")
    .selectAll()
    .where("owner", "=", owner)
    .where("deleted_at", "is", null);

const kept = (db: Database, owner: Owner) =>
  db
    .selectFrom("job_butler.memories")
    .selectAll()
    .where("owner", "=", owner)
    .where("forgotten_at", "is", null);

/** Job Butler's Postgres adapter: every statement is scoped to the Owner. */
export const postgresStore: Store = {
  async read(owner, activityShown) {
    const db = database();
    const [desk, apps, memories, digest, events] = await Promise.all([
      db
        .selectFrom("job_butler.desks")
        .selectAll()
        .where("owner", "=", owner)
        .executeTakeFirst(),
      live(db, owner).orderBy("changed_at", "desc").execute(),
      kept(db, owner).orderBy("created_at").execute(),
      db
        .selectFrom("job_butler.digests")
        .selectAll()
        .where("owner", "=", owner)
        .orderBy("day", "desc")
        .limit(1)
        .executeTakeFirst(),
      db
        .selectFrom("job_butler.events")
        .selectAll()
        .where("owner", "=", owner)
        .orderBy("created_at", "desc")
        .limit(activityShown)
        .execute(),
    ]);
    const picks = digest ? picksSchema.safeParse(digest.picks) : null;
    return {
      applications: apps.map(toApplication),
      memories: memories.map(toMemory),
      digest: digest
        ? {
            day: digest.day,
            picks: picks?.success ? (picks.data as Pick[]) : [],
            heldBack: digest.held_back,
            model: digest.model,
          }
        : null,
      activity: events.map(toActivity),
      settings: {
        digestCap: desk?.digest_cap ?? LIMITS.digestCap,
        curatorOn: desk?.curator_on ?? true,
        curatedAt: desk?.curated_at ?? null,
      },
    };
  },

  async applications(owner) {
    const rows = await live(database(), owner)
      .orderBy("changed_at", "desc")
      .execute();
    return rows.map(toApplication);
  },

  async application(owner, id) {
    const row = await live(database(), owner)
      .where("id", "=", id)
      .executeTakeFirst();
    return row ? toApplication(row) : null;
  },

  upsertApplication(owner, fields, seen, event) {
    return database()
      .transaction()
      .execute(async (tx) => {
        await lockDesk(tx, owner);
        const existing = await live(tx, owner)
          .where(sql`lower(company)`, "=", fields.company.toLowerCase())
          .where(sql`lower(role)`, "=", fields.role.toLowerCase())
          .where("country", "=", fields.country)
          .forUpdate()
          .executeTakeFirst();
        if (!existing) await roomForApplication(tx, owner);
        const stamp = sql<string>`now()`;
        const row = existing
          ? await tx
              .updateTable("job_butler.applications")
              .set({
                ...columnsOf(fields),
                changed_at: stamp,
                ...(seen ? { seen_at: stamp } : {}),
              })
              .where("id", "=", existing.id)
              .returningAll()
              .executeTakeFirstOrThrow()
          : await tx
              .insertInto("job_butler.applications")
              .values({
                owner,
                company: fields.company,
                role: fields.role,
                country: fields.country,
                ...columnsOf(fields),
                seen_at: seen ? stamp : null,
              })
              .returningAll()
              .executeTakeFirstOrThrow();
        const application = toApplication(row);
        await record(tx, owner, event(application, !existing));
        return { application, created: !existing };
      });
  },

  changeApplication(owner, id, change, event) {
    return database()
      .transaction()
      .execute(async (tx) => {
        await lockDesk(tx, owner);
        const { seen, ...rest } = change;
        const columns = columnsOf(rest);
        const stamp = sql<string>`now()`;
        // Marking seen, or Claude's Watch check finding nothing new, is not a change.
        const changes = Object.keys(columns).some((c) => c !== "checked_at");
        const row = await tx
          .updateTable("job_butler.applications")
          .set({
            ...columns,
            ...(changes ? { changed_at: stamp } : {}),
            ...(seen ? { seen_at: stamp } : {}),
          })
          .where("owner", "=", owner)
          .where("id", "=", id)
          .where("deleted_at", "is", null)
          .returningAll()
          .executeTakeFirst();
        if (!row) return null;
        const application = toApplication(row);
        await record(tx, owner, event(application));
        return application;
      });
  },

  archiveApplication(owner, id, event) {
    return database()
      .transaction()
      .execute(async (tx) => {
        await lockDesk(tx, owner);
        const row = await tx
          .updateTable("job_butler.applications")
          .set({ deleted_at: sql<string>`now()` })
          .where("owner", "=", owner)
          .where("id", "=", id)
          .where("deleted_at", "is", null)
          .returning("id")
          .executeTakeFirst();
        if (!row) return false;
        await record(tx, owner, { ...event, applicationId: id });
        return true;
      });
  },

  addMemory(owner, fields, source, event) {
    return database()
      .transaction()
      .execute(async (tx) => {
        await lockDesk(tx, owner);
        await roomForMemory(tx, owner, true);
        const row = await tx
          .insertInto("job_butler.memories")
          .values({
            owner,
            kind: fields.kind,
            body: fields.body,
            weight: fields.weight ?? 3,
            pinned: fields.pinned ?? false,
            source,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        await record(tx, owner, event);
        return toMemory(row);
      });
  },

  changeMemory: (owner, id, change, event) =>
    memoryWrite(owner, id, event, change, "kept"),

  forgetMemory: (owner, id, event) =>
    memoryWrite(
      owner,
      id,
      event,
      { forgotten_at: new Date().toISOString() },
      "kept",
    ),

  restoreMemory: (owner, id, event) =>
    memoryWrite(owner, id, event, { forgotten_at: null }, "forgotten"),

  async memories(owner) {
    const rows = await kept(database(), owner).orderBy("created_at").execute();
    return rows.map(toMemory);
  },

  async activity(owner, limit) {
    const rows = await database()
      .selectFrom("job_butler.events")
      .selectAll()
      .where("owner", "=", owner)
      .orderBy("created_at", "desc")
      .limit(limit)
      .execute();
    return rows.map(toActivity);
  },
};

function memoryWrite(
  owner: Owner,
  id: string,
  event: (m: Memory) => EventNote,
  set: RowUpdate<"job_butler.memories">,
  from: "kept" | "forgotten",
) {
  return database()
    .transaction()
    .execute(async (tx) => {
      await lockDesk(tx, owner);
      // Restoring a Memory adds one back, so it takes the same cap as remembering.
      if (from === "forgotten") await roomForMemory(tx, owner, false);
      const row = await tx
        .updateTable("job_butler.memories")
        .set(set)
        .where("owner", "=", owner)
        .where("id", "=", id)
        .where("forgotten_at", from === "kept" ? "is" : "is not", null)
        .returningAll()
        .executeTakeFirst();
      if (!row) return null;
      const memory = toMemory(row);
      await record(tx, owner, event(memory));
      return memory;
    });
}

async function roomForApplication(db: Database, owner: Owner) {
  const all = (deleted: boolean) =>
    count(
      db
        .selectFrom("job_butler.applications")
        .select((e) => e.fn.countAll<string>().as("n"))
        .where("owner", "=", owner)
        .$if(!deleted, (q) => q.where("deleted_at", "is", null))
        .executeTakeFirst(),
    );
  const [live, kept] = await Promise.all([all(false), all(true)]);
  if (live >= LIMITS.applicationsPerOwner) throw new StoreFull("applications");
  if (kept >= LIMITS.applicationsKept) throw new StoreFull("applicationsKept");
}

async function roomForMemory(db: Database, owner: Owner, adding: boolean) {
  const all = (forgotten: boolean) =>
    count(
      db
        .selectFrom("job_butler.memories")
        .select((e) => e.fn.countAll<string>().as("n"))
        .where("owner", "=", owner)
        .$if(!forgotten, (q) => q.where("forgotten_at", "is", null))
        .executeTakeFirst(),
    );
  const [kept, everything] = await Promise.all([all(false), all(true)]);
  if (kept >= LIMITS.memoriesPerOwner) throw new StoreFull("memories");
  if (adding && everything >= LIMITS.memoriesKept)
    throw new StoreFull("memoriesKept");
}
