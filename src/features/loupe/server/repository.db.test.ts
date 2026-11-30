import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Owner } from "@/features/access/domain/owner";
import { DEFAULT_RULEBOOK, type Rulebook } from "../domain/rules";
import type { NewExamination } from "./ports";

/**
 * Loupe's repository against a real Postgres with the migrations applied
 * (`pnpm test:demo-db`). Skipped unless DEMO_TEST_DATABASE_URL is set. Every
 * row hangs off a random Owner (all of Loupe cascades from `loupe.owners`)
 * or a random Toolkit hash, and only those are deleted afterwards.
 */
const url = process.env.DEMO_TEST_DATABASE_URL;

vi.mock("server-only", () => ({}));

const OWNER = `host:${randomUUID()}` as Owner;
const OTHER = `host:${randomUUID()}` as Owner;
const VISITOR = `loupe-db-test-${randomUUID()}`;
const HASH = `loupe-db-test-${randomUUID()}`;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/;

const edited: Rulebook = {
  ...DEFAULT_RULEBOOK,
  rules: {
    ...DEFAULT_RULEBOOK.rules,
    "pdf.annotations": {
      ...DEFAULT_RULEBOOK.rules["pdf.annotations"],
      enabled: !DEFAULT_RULEBOOK.rules["pdf.annotations"].enabled,
    },
  },
};

describe.skipIf(!url)("Loupe's repository, on Postgres", () => {
  let repo: typeof import("./repository");
  let sql: typeof import("@/server/postgres").db;

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    repo = await import("./repository");
    ({ db: sql } = await import("@/server/postgres"));
  });

  afterAll(async () => {
    if (!sql) return;
    // Everything else cascades from the Owners.
    await sql()`delete from loupe.owners where owner in (${OWNER}, ${OTHER})`;
    await sql()`delete from loupe.toolkit_snapshots where requirements_hash = ${HASH}`;
    await sql().end();
  });

  const examination = (overrides: Partial<NewExamination> = {}) =>
    repo.examinationRepository.create({
      owner: OWNER,
      visitorHash: VISITOR,
      title: "Payslip",
      kind: "payslip",
      format: "pdf",
      source: { kind: "sample", sampleId: "s-1" },
      isForgery: false,
      model: "test/model",
      driver: "examiner",
      origin: "http://localhost",
      stub: true,
      rulebookVersion: 0,
      rulebook: DEFAULT_RULEBOOK,
      via: "app",
      limits: null,
      ...overrides,
    });

  it("saves Rulebook versions per Owner, refusing an unchanged one and one past the cap", async () => {
    expect((await repo.rulebookRepository.current(OWNER)).version).toBe(0);
    const unchanged = await repo.rulebookRepository.insert({
      owner: OWNER,
      rulebook: DEFAULT_RULEBOOK,
      note: null,
      perDay: 5,
      via: "app",
    });
    expect(unchanged).toEqual({ unchanged: true });

    const saved = await repo.rulebookRepository.insert({
      owner: OWNER,
      rulebook: edited,
      note: "flip",
      perDay: 5,
      via: "app",
    });
    expect(saved).toMatchObject({ version: 1 });
    const current = await repo.rulebookRepository.current(OWNER);
    expect(current.version).toBe(1);
    expect(current.rulebook).toEqual(edited);
    expect(current.note).toBe("flip");
    expect(current.changes.length).toBeGreaterThan(0);
    expect(current.createdAt).toMatch(ISO);

    expect(
      await repo.rulebookRepository.insert({
        owner: OWNER,
        rulebook: DEFAULT_RULEBOOK,
        note: null,
        perDay: 1,
        via: "app",
      }),
    ).toEqual({ over: 1 });
    expect(
      (await repo.rulebookRepository.list(OWNER)).map((v) => v.version),
    ).toEqual([1, 0]);
    expect((await repo.rulebookRepository.current(OTHER)).version).toBe(0);
  });

  it("records an Upload for its Owner only", async () => {
    const id = randomUUID();
    expect(
      await repo.uploadRepository.insert({
        id,
        owner: OWNER,
        title: "Mine",
        kind: "payslip",
        format: "pdf",
        contentType: "application/pdf",
        bytes: 10,
        storagePath: `u/test/${id}.pdf`,
        forgery: null,
        visitorHash: VISITOR,
        perDay: 5,
        via: "app",
      }),
    ).toEqual({ ok: true });
    const row = await repo.uploadRepository.owned(OWNER, id);
    expect(row).toMatchObject({ id, owner: OWNER, bytes: 10, forgery: null });
    expect(await repo.uploadRepository.owned(OTHER, id)).toBeNull();
    const [listed] = await repo.uploadRepository.list(OWNER);
    expect(listed).toMatchObject({ id, title: "Mine", bytes: 10 });
    expect(listed?.createdAt).toMatch(ISO);
  });

  it("creates, reads, patches and ends an Examination, scoped to its Owner", async () => {
    const created = await examination();
    if (!("examinationId" in created)) throw new Error("refused");
    const id = created.examinationId;

    const row = await repo.examinationRepository.get(id);
    expect(row).toMatchObject({
      id,
      owner: OWNER,
      status: "queued",
      source: { kind: "sample", sampleId: "s-1" },
      rulebook: DEFAULT_RULEBOOK,
      cost_usd: 0,
      pages: [],
      findings: [],
    });
    expect(row?.state.stub).toBe(true);
    expect(row?.started_at).toMatch(ISO);
    expect(await repo.examinationRepository.owned(OTHER, id)).toBeNull();
    expect(await repo.examinationRepository.owns(OWNER, id)).toBe(true);
    expect(await repo.examinationRepository.owns(OTHER, id)).toBe(false);

    await repo.examinationRepository.update(id, {
      status: "running",
      cost_usd: 0.25,
      verdict: null,
    });
    expect(await repo.examinationRepository.pulse(id)).toMatchObject({
      id,
      owner: OWNER,
      status: "running",
      driver: "examiner",
      pageCount: 0,
      stub: true,
      origin: "http://localhost",
      verdict: null,
    });
    expect(await repo.examinationStatus(id)).toBe("running");

    const changed = await repo.examinationRepository.mutate(id, (current) => ({
      state: {
        ...current.state,
        looked: [1, 2],
      },
      result: "done",
    }));
    expect(changed).toMatchObject({ result: "done" });
    expect((await repo.examinationRepository.get(id))?.state.looked).toEqual([
      1, 2,
    ]);
    expect(
      await repo.examinationRepository.mutate(randomUUID(), () => ({
        refusal: "never",
      })),
    ).toEqual({ refusal: "No such Examination." });

    const [summary] = await repo.examinationRepository.list(OWNER);
    expect(summary).toMatchObject({ id });
    expect(await repo.examinationRepository.list(OTHER)).toEqual([]);

    expect(
      await repo.examinationRepository.endIfGoing(id, { status: "completed" }),
    ).toBe(true);
    expect(
      await repo.examinationRepository.endIfGoing(id, { status: "stopped" }),
    ).toBe(false);
    const ended = await repo.examinationRepository.get(id);
    expect(ended?.status).toBe("completed");
    expect(ended?.ended_at).toMatch(ISO);
    expect(ended?.cost_usd).toBe(0.25);
  });

  it("counts the Owner's active Examinations under the limits", async () => {
    const limits = {
      perOwnerPerDay: 100,
      perVisitorPerHour: 100,
      activePerOwner: 1,
      staleMs: 60_000,
    };
    const owner = OTHER;
    const first = await examination({ owner, limits });
    expect(first).toHaveProperty("examinationId");
    expect(await examination({ owner, limits })).toEqual({
      over: "active",
      count: 1,
    });
  });

  it("appends Trail events in order and reads them after a cursor", async () => {
    const created = await examination();
    if (!("examinationId" in created)) throw new Error("refused");
    const id = created.examinationId;
    await repo.trailRepository.append(id, [
      { type: "log", text: "one" },
      { type: "log", text: "two" },
    ] as never);
    const all = await repo.trailRepository.all(id);
    expect(all.map((event) => (event as { text?: string }).text)).toEqual([
      "one",
      "two",
    ]);
    expect(all[0]?.type).toBe("log");
    const first = all[0]?.seq ?? 0;
    const after = await repo.trailRepository.after(id, first);
    expect(after).toHaveLength(1);
    expect(after[0]?.seq).toBeGreaterThan(first);
    await repo.recordModelCall({
      examinationId: id,
      model: "test/model",
      inputTokens: 1,
      outputTokens: 2,
      cachedInputTokens: 0,
      costUsd: 0.000123,
      latencyMs: 10.4,
    });
  });

  it("keeps the Owner's Audit trail, newest first", async () => {
    const events = await repo.auditRepository.list(OWNER);
    expect(events.length).toBeGreaterThan(0);
    expect(events.map((event) => event.id)).toEqual(
      [...events.map((event) => event.id)].sort((a, b) => b - a),
    );
    expect(events.map((event) => event.action)).toContain("rulebook.saved");
    expect(events[0]?.at).toMatch(ISO);
    expect(events.every((event) => event.via === "app")).toBe(true);
  });

  it("caps per visitor and per Owner, and reports a visitor's use", async () => {
    const limiter = repo.loupeRateLimiter({
      check: { by: "visitor", limit: 1, windowHours: 1, what: "Checks" },
      reevaluate: { by: "owner", limit: 1, windowHours: 24, what: "runs" },
      token: { by: "owner", limit: 5, windowHours: 24, what: "tokens" },
    });
    const who = { hash: `${VISITOR}-rate`, trusted: false };
    await limiter.take("check", who, { owner: OWNER });
    await expect(limiter.take("check", who, { owner: OWNER })).rejects.toThrow(
      /1 Checks this hour/,
    );
    await limiter.take("reevaluate", who, { owner: OWNER });
    await expect(
      limiter.take(
        "reevaluate",
        { hash: `${VISITOR}-b`, trusted: false },
        {
          owner: OWNER,
        },
      ),
    ).rejects.toThrow(/1 runs today/);
    expect(await limiter.used(who, ["check", "reevaluate", "token"])).toEqual({
      check: 1,
      reevaluate: 1,
      token: 0,
    });
  });

  it("remembers, replaces and forgets a Toolkit snapshot", async () => {
    expect(await repo.snapshotFor(HASH)).toBeNull();
    await repo.saveSnapshot(HASH, "snap-1");
    await repo.saveSnapshot(HASH, "snap-2");
    expect(await repo.snapshotFor(HASH)).toBe("snap-2");
    await repo.forgetSnapshot(HASH);
    expect(await repo.snapshotFor(HASH)).toBeNull();
  });
});
