import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Owner } from "@/features/access/domain/owner";

vi.mock("server-only", () => ({}));

/**
 * Job Butler's store and service against a real Postgres built from the
 * migrations. Skipped unless DEMO_TEST_DATABASE_URL is set
 * (`node scripts/db/test-db.mjs <this file>`). Each run uses its own Owners.
 */
const url = process.env.DEMO_TEST_DATABASE_URL;
const OWNER = `host:${randomUUID()}` as Owner;
const OTHER = `guest:${randomUUID()}` as Owner;
const FULL = `guest:${randomUUID()}` as Owner;

describe.skipIf(!url)("Job Butler on Postgres", () => {
  let mod: {
    service: typeof import("./service");
    store: typeof import("./store");
    db: typeof import("@/db");
  };
  let butler: import("./service").JobButlerService;

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    mod = {
      service: await import("./service"),
      store: await import("./store"),
      db: await import("@/db"),
    };
    butler = mod.service.createJobButlerService({
      store: mod.store.postgresStore,
      clock: { now: () => new Date() },
    });
  });

  afterAll(async () => {
    if (!mod) return;
    const db = mod.db.database();
    await db
      .deleteFrom("job_butler.desks")
      .where("owner", "in", [OWNER, OTHER, FULL])
      .execute();
    await db.destroy();
  });

  it("starts a new Owner blank", async () => {
    const view = await butler.overview(OTHER);
    expect(view.applications).toEqual([]);
    expect(view.memories).toEqual([]);
    expect(view.activity).toEqual([]);
    expect(view.digest?.picks).toEqual([]);
  });

  it("keeps each Owner's Applications to that Owner", async () => {
    const { application, created } = await butler.upsert(OWNER, "claude", {
      company: "Kestrel",
      role: "Platform engineer",
      country: "au",
      city: "Sydney",
    });
    expect(created).toBe(true);
    expect(application.country).toBe("AU");
    expect(application.fresh).toBe(true);
    expect((await butler.overview(OTHER)).applications).toEqual([]);
    await expect(
      butler.update(OTHER, "you", application.id, { watch: true }),
    ).rejects.toThrow("isn't here");
  });

  it("matches the same posting instead of adding it twice", async () => {
    const again = await butler.upsert(OWNER, "claude", {
      company: "kestrel",
      role: "PLATFORM ENGINEER",
      country: "AU",
      status: "applied",
    });
    expect(again.created).toBe(false);
    expect(again.application.status).toBe("applied");
    expect(await butler.applications(OWNER)).toHaveLength(1);
  });

  it("records who changed what, and marking seen clears fresh", async () => {
    const [app] = await butler.applications(OWNER);
    const seen = await butler.markSeen(OWNER, "you", app.id);
    expect(seen.fresh).toBe(false);
    const view = await butler.overview(OWNER);
    expect(view.activity.map((e) => [e.actor, e.action])).toEqual([
      ["you", "applications_seen"],
      ["claude", "applications_upsert"],
      ["claude", "applications_upsert"],
    ]);
  });

  it("refuses to change or delete an Event while its Desk stands", async () => {
    const db = mod.db.database();
    await expect(
      db.deleteFrom("job_butler.events").where("owner", "=", OWNER).execute(),
    ).rejects.toThrow("append-only");
  });

  it("forgets and remembers a Memory again", async () => {
    const m = await butler.remember(OWNER, "you", {
      kind: "want",
      body: "Hybrid or remote",
    });
    await butler.forget(OWNER, "you", m.id);
    expect(await butler.memories(OWNER)).toEqual([]);
    await butler.unforget(OWNER, "you", m.id);
    expect((await butler.memories(OWNER)).map((x) => x.id)).toEqual([m.id]);
  });

  it("refuses TRUNCATE on the Events too", async () => {
    const db = mod.db.database();
    await expect(
      mod.db.sql`truncate job_butler.events`.execute(db),
    ).rejects.toThrow("append-only");
  });

  it("takes only web links as a posting's source", async () => {
    await expect(
      butler.upsert(OWNER, "claude", {
        company: "Kestrel",
        role: "Platform engineer",
        country: "AU",
        sourceUrl: "javascript:alert(1)",
      }),
    ).rejects.toThrow();
    const db = mod.db.database();
    await expect(
      db
        .insertInto("job_butler.applications")
        .values({
          owner: OWNER,
          company: "Sly",
          role: "Any",
          country: "AU",
          source_url: "data:text/html,hi",
        })
        .execute(),
    ).rejects.toThrow("check");
  });

  it("reports a Watch round without touching the person's note", async () => {
    const { application } = await butler.upsert(OWNER, "you", {
      company: "Harbour",
      role: "Data engineer",
      country: "NZ",
      note: "Met them at a meetup",
    });
    const closed = await butler.reportWatch(OWNER, "claude", application.id, {
      open: false,
      finding: "The listing is gone",
    });
    expect(closed.open).toBe(false);
    expect(closed.note).toBe("Met them at a meetup");
    const reopened = await butler.reportWatch(OWNER, "claude", application.id, {
      open: true,
    });
    expect(reopened.open).toBe(true);
    const { activity } = await butler.overview(OWNER);
    expect(activity[0].summary).toBe("Harbour: the posting has reopened");
  });

  it("holds the Memory cap when a forgotten one comes back", async () => {
    const { LIMITS } = await import("../domain/limits");
    const db = mod.db.database();
    await db.insertInto("job_butler.desks").values({ owner: FULL }).execute();
    await db
      .insertInto("job_butler.memories")
      .values(
        Array.from({ length: LIMITS.memoriesPerOwner }, (_, i) => ({
          owner: FULL,
          kind: "want",
          body: `Want ${i}`,
          source: "you",
        })),
      )
      .execute();
    const [first] = await butler.memories(FULL);
    await butler.forget(FULL, "you", first.id);
    await butler.remember(FULL, "you", { kind: "avoid", body: "Night shifts" });
    await expect(butler.unforget(FULL, "you", first.id)).rejects.toThrow(
      `${LIMITS.memoriesPerOwner} Memories`,
    );
    await expect(
      butler.remember(FULL, "you", { kind: "want", body: "One more" }),
    ).rejects.toThrow(`${LIMITS.memoriesPerOwner} Memories`);
  });

  it("lets a full Desk make room: archived and forgotten rows do not count", async () => {
    const { LIMITS } = await import("../domain/limits");
    const db = mod.db.database();
    const ROOMY = "guest:66666666-6666-4666-8666-666666666666";
    await db.insertInto("job_butler.desks").values({ owner: ROOMY }).execute();
    await db
      .insertInto("job_butler.applications")
      .values(
        Array.from({ length: LIMITS.applicationsPerOwner }, (_, i) => ({
          owner: ROOMY,
          company: `Co ${i}`,
          role: "Engineer",
          country: "AU",
        })),
      )
      .execute();
    const extra = { company: "One more", role: "Engineer", country: "NZ" };
    await expect(butler.upsert(ROOMY, "you", extra)).rejects.toThrow(
      `${LIMITS.applicationsPerOwner} Applications`,
    );
    // Archive past every old total and the Desk still takes a new one.
    const [first] = await butler.applications(ROOMY);
    await butler.archive(ROOMY, "you", first.id);
    const { created } = await butler.upsert(ROOMY, "you", extra);
    expect(created).toBe(true);
    await mod.db.sql`select access.purge_owner(${ROOMY})`.execute(db);
  });

  it("purges a whole Desk through access.purge_owner", async () => {
    const db = mod.db.database();
    await mod.db.sql`select access.purge_owner(${OWNER})`.execute(db);
    const left = await db
      .selectFrom("job_butler.events")
      .select("id")
      .where("owner", "=", OWNER)
      .execute();
    expect(left).toEqual([]);
    expect(await butler.applications(OWNER)).toEqual([]);
  });
});
