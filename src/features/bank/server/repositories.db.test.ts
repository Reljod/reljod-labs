import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Owner } from "@/features/access/domain/owner";
import type { Staff } from "../domain/staff";

vi.mock("server-only", () => ({}));

/**
 * The bank's server-side repositories (Teller Sessions, the Workflow run log,
 * the outbox kick, Growth) against a real Postgres built from the migrations,
 * through the bank's typed client. Skipped unless BANK_TEST_DATABASE_URL is
 * set (`pnpm test:bank-db`). The ledger itself is core/bank.db.test.ts.
 *
 * The bank answers with timestamps as `toISOString()` writes them (UTC,
 * milliseconds, `Z`); these tests hold the typed client to that, and to
 * leaving the keys inside jsonb values as they were written.
 */
const url = process.env.BANK_TEST_DATABASE_URL;

const OWNER = `host:${randomUUID()}` as Owner;
const OTHER = `host:${randomUUID()}` as Owner;
/** Growth triages the e2e Owner's requests without a model and never files them. */
const E2E = "e2e" as Owner;

const ISO_Z = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

describe.skipIf(!url)("the bank's repositories, on Postgres", () => {
  let mod: {
    client: typeof import("../core/client");
    seed: typeof import("../core/seed");
    engine: typeof import("../core/engine");
    database: typeof import("./database");
    sessions: typeof import("./sessions");
    runLog: typeof import("./run-log");
    outbox: typeof import("./outbox");
    growth: typeof import("./growth");
  };
  const teller = new Map<Owner, Staff>();
  const db = () => mod.database.bankDb();

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    mod = {
      client: await import("../core/client"),
      seed: await import("../core/seed"),
      engine: await import("../core/engine"),
      database: await import("./database"),
      sessions: await import("./sessions"),
      runLog: await import("./run-log"),
      outbox: await import("./outbox"),
      growth: await import("./growth"),
    };
    for (const owner of [OWNER, OTHER, E2E]) {
      await db().deleteFrom("bank.banks").where("owner", "=", owner).execute();
      mod.seed.forgetBank(owner);
      await mod.seed.ensureBank(db(), owner);
      const staff = await db()
        .selectFrom("bank.staff")
        .select(["id", "key", "name", "title", "role", "initials"])
        .where("owner", "=", owner)
        .where("role", "=", "teller")
        .$narrowType<{ role: Staff["role"] }>()
        .executeTakeFirstOrThrow();
      teller.set(owner, staff);
    }
  }, 60_000);

  afterAll(async () => {
    if (!mod) return;
    await db()
      .deleteFrom("bank.banks")
      .where("owner", "in", [OWNER, OTHER, E2E])
      .execute();
    await db().destroy();
  });

  const customerOf = async (owner: Owner) =>
    (
      await db()
        .selectFrom("bank.customers")
        .select("id")
        .where("owner", "=", owner)
        .orderBy("number")
        .executeTakeFirstOrThrow()
    ).id;

  it("keeps a Teller conversation per Owner, soft-deletes it, and answers in the bank's forms", async () => {
    const { sessionRepository: sessions } = mod.sessions;
    const staffId = teller.get(OWNER)?.id ?? "";
    const mine = await customerOf(OWNER);
    const theirs = await customerOf(OTHER);

    const session = await sessions.create(OWNER, staffId, mine);
    expect(session.customerId).toBe(mine);
    expect(session.staffId).toBe(staffId);
    expect(session.createdAt).toMatch(ISO_Z);
    expect(session.updatedAt).toMatch(ISO_Z);
    // Another Owner's customer is not taken.
    expect((await sessions.create(OWNER, staffId, theirs)).customerId).toBe(
      null,
    );
    expect(await sessions.count(OWNER)).toBe(2);
    expect((await sessions.list(OWNER)).map((item) => item.id)).toContain(
      session.id,
    );
    expect(await sessions.find(OTHER, session.id)).toBe(null);

    const renamed = await sessions.rename(OWNER, session.id, "Mara's savings");
    expect(renamed?.title).toBe("Mara's savings");
    expect(await sessions.rename(OTHER, session.id, "x")).toBe(null);

    const parts = [
      {
        type: "tool" as const,
        id: "call_1",
        name: "get_customer",
        args: { customer_id: mine },
        ok: true,
        summary: "Read",
      },
    ];
    const first = await sessions.append({
      owner: OWNER,
      sessionId: session.id,
      role: "teller",
      content: "Here is Mara.",
      parts: parts as never,
      usage: {
        model: "test/model",
        inputTokens: 10.4,
        outputTokens: 2.6,
        costUsd: 0.0012,
      },
    });
    expect(first).toBeTruthy();
    // Another Owner cannot write into it.
    expect(
      await sessions.append({
        owner: OTHER,
        sessionId: session.id,
        role: "person",
        content: "hello",
      }),
    ).toBe(null);
    const messages = await sessions.messages(OWNER, session.id);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      id: first,
      role: "teller",
      content: "Here is Mara.",
      model: "test/model",
      inputTokens: 10,
      outputTokens: 3,
      costUsd: 0.0012,
    });
    // The keys inside a jsonb value stay as they were written.
    expect(messages[0]?.parts).toEqual(parts);
    expect(messages[0]?.createdAt).toMatch(ISO_Z);
    expect(await sessions.messages(OTHER, session.id)).toEqual([]);
    const moved = await sessions.find(OWNER, session.id);
    expect((moved?.updatedAt ?? "") >= session.updatedAt).toBe(true);

    expect(await sessions.remove(OTHER, session.id)).toBe(false);
    expect(await sessions.remove(OWNER, session.id)).toBe(true);
    expect(await sessions.remove(OWNER, session.id)).toBe(false);
    expect(await sessions.find(OWNER, session.id)).toBe(null);
    expect(await sessions.messages(OWNER, session.id)).toEqual([]);
    expect(
      await sessions.append({
        owner: OWNER,
        sessionId: session.id,
        role: "person",
        content: "still there?",
      }),
    ).toBe(null);
    expect(await sessions.count(OWNER)).toBe(1);
    expect(await sessions.confirmations(OWNER, session.id)).toEqual([]);
  });

  it("records a Workflow run once per outbox message, keeps its newest 60 lines, and ends it with its message", async () => {
    const { enqueue } = await import("../core/ledger");
    const outboxId = await enqueue(db(), OWNER, "notify", { test: "run-log" });
    const input = {
      owner: OWNER,
      outboxId,
      kind: "notify",
      subject: "A test run",
      runId: "wrun_1",
    };
    const id = await mod.runLog.openRun(input);
    expect(await mod.runLog.openRun({ ...input, runId: "wrun_2" })).toBe(id);
    for (let line = 0; line < 62; line += 1) {
      await mod.runLog.noteRun({
        owner: OWNER,
        id,
        step: `step-${line}`,
        note: "looked",
        status: line === 61 ? "sleeping" : "running",
        wakeAt: line === 61 ? "2026-12-01T00:00:00.000Z" : null,
      });
    }
    // Another Owner's note does nothing.
    await mod.runLog.noteRun({ owner: OTHER, id, step: "x", note: "x" });
    const run = await db()
      .selectFrom("bank.workflow_runs")
      .select(["runId", "status", "wakeAt", "steps"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    const steps = run.steps as { name: string; at: string; note: string }[];
    expect(run.runId).toBe("wrun_2");
    expect(run.status).toBe("sleeping");
    expect(run.wakeAt).toBe("2026-12-01T00:00:00.000Z");
    expect(steps).toHaveLength(60);
    expect(steps[0]?.name).toBe("step-2");
    expect(steps.at(-1)).toMatchObject({ name: "step-61", note: "looked" });
    expect(steps.at(-1)?.at).toMatch(ISO_Z);

    await mod.runLog.closeRun({
      owner: OWNER,
      id,
      outboxId,
      status: "failed",
      detail: "It broke",
    });
    const [ended, message] = await Promise.all([
      db()
        .selectFrom("bank.workflow_runs")
        .select(["status", "detail", "wakeAt", "endedAt"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow(),
      db()
        .selectFrom("bank.outbox")
        .select(["status", "lastError", "finishedAt"])
        .where("id", "=", outboxId)
        .executeTakeFirstOrThrow(),
    ]);
    expect(ended).toMatchObject({
      status: "failed",
      detail: "It broke",
      wakeAt: null,
    });
    expect(ended.endedAt).toMatch(ISO_Z);
    expect(message).toMatchObject({ status: "failed", lastError: "It broke" });
    expect(message.finishedAt).toMatch(ISO_Z);
  });

  it("owes end-of-day once for a date the real clock crossed", async () => {
    await db()
      .updateTable("bank.banks")
      .set({ eodThrough: "2000-01-01" })
      .where("owner", "=", OTHER)
      .execute();
    // No Workflow world runs here: the start fails and the message waits, as after a crash.
    await mod.outbox.kick(OTHER);
    await mod.outbox.kick(OTHER);
    const owed = await db()
      .selectFrom("bank.outbox")
      .select(["topic", "payload", "status"])
      .where("owner", "=", OTHER)
      .where("topic", "=", "clock.advanced")
      .execute();
    const today = (
      await db()
        .selectNoFrom(mod.client.bankToday(OTHER).as("today"))
        .executeTakeFirstOrThrow()
    ).today;
    expect(owed).toHaveLength(1);
    expect(owed[0]?.payload).toEqual({
      through: new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000)
        .toISOString()
        .slice(0, 10),
    });
    expect(["pending", "dispatched"]).toContain(owed[0]?.status);
  });

  it("triages a Growth request, tells the person once it is live, and shows the Changelog", async () => {
    const { sessionRepository: sessions } = mod.sessions;
    const staff = teller.get(E2E) as Staff;
    const session = await sessions.create(E2E, staff.id, null);
    const raised = await mod.engine.runWrite(
      db(),
      { owner: E2E, staff, via: "app", sessionId: session.id },
      "raise_request",
      {
        kind: "feature",
        title: "Show the interest rate on the savings card",
        want: "The savings account card should show its interest rate next to the balance.",
      },
      { idempotencyKey: randomUUID() },
    );
    if (raised.status !== "done") throw new Error(raised.status);
    const requestId = (raised.result as { requestId: string }).requestId;

    expect(await mod.growth.triageRequest(E2E, requestId)).toMatchObject({
      proceed: true,
    });
    // Triaged again: nothing more happens.
    expect(await mod.growth.triageRequest(E2E, requestId)).toEqual({
      proceed: true,
      note: "Already triaged",
    });
    expect(await mod.growth.fileIssue(E2E, requestId)).toEqual({
      filed: false,
      note: "e2e: triaged, not filed",
    });
    const triaged = await db()
      .selectFrom("bank.growth_requests")
      .select(["status", "statusNote", "triage", "issueNumber", "syncedAt"])
      .where("id", "=", requestId)
      .executeTakeFirstOrThrow();
    expect(triaged.status).toBe("triaged");
    expect(triaged.statusNote).toMatch(/Not filed/);
    expect(triaged.issueNumber).toBe(null);
    expect(triaged.syncedAt).toBe(null);
    expect(triaged.triage).toMatchObject({ inScope: true, kind: "feature" });

    await db()
      .updateTable("bank.growth_requests")
      .set({ status: "live", prNumber: 4242, prUrl: "https://example/pr/4242" })
      .where("id", "=", requestId)
      .execute();
    expect(await mod.growth.tellLive(E2E, requestId)).toMatch(/^Told/);
    expect(await mod.growth.tellLive(E2E, requestId)).toBe("Already told");
    const told = await sessions.messages(E2E, session.id);
    expect(told).toHaveLength(1);
    expect(told[0]?.role).toBe("teller");
    expect(told[0]?.content).toMatch(/pull request #4242/);
    expect(told[0]?.parts).toEqual([
      {
        type: "growth",
        requestId,
        prNumber: 4242,
        prUrl: "https://example/pr/4242",
      },
    ]);

    const view = await mod.growth.growthView(E2E);
    const mine = view.requests.find((item) => item.id === requestId);
    expect(mine).toMatchObject({ status: "live", prNumber: 4242 });
    expect(mine?.createdAt).toMatch(ISO_Z);
    const learned = view.changelog.find((item) => item.id === requestId);
    expect(learned).toMatchObject({ mine: true, prNumber: 4242 });
    expect(learned?.learnedAt).toMatch(ISO_Z);
    // Another Owner sees what the bank learned, not as theirs.
    const theirs = await mod.growth.growthView(OTHER);
    expect(theirs.requests.find((item) => item.id === requestId)).toBe(
      undefined,
    );
    expect(theirs.changelog.find((item) => item.id === requestId)?.mine).toBe(
      false,
    );
  });
});
