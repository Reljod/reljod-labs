import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Owner } from "@/features/access/domain/owner";
import type { ModelChoice } from "../domain/models";
import type { StageState } from "../domain/run";

vi.mock("server-only", () => ({}));

/**
 * Handover's repository against a real Postgres built from the migrations,
 * through the typed client. Skipped unless DEMO_TEST_DATABASE_URL is set
 * (`node scripts/db/test-db.mjs <this file>`). Every row belongs to this
 * run's own Owners and is removed afterwards.
 *
 * Handover's answers carry timestamps as `toISOString()` writes them (UTC,
 * milliseconds, `Z`), from the days its own pool read `Date`s; these tests
 * hold the typed client to that.
 */
const url = process.env.DEMO_TEST_DATABASE_URL;

const OWNER = `host:${randomUUID()}` as Owner;
const OTHER = `host:${randomUUID()}` as Owner;

const ISO_Z = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

const MODELS: ModelChoice = {
  watch: "google/gemini-3.8-flash",
  write: "anthropic/claude-haiku-5.5",
  review: "google/gemini-3.8-flash",
};

const stages = (): StageState[] =>
  [
    { id: "watch", status: "done" },
    { id: "verify", status: "running" },
    { id: "design", status: "pending" },
  ] as unknown as StageState[];

describe.skipIf(!url)("Handover's repository, on Postgres", () => {
  let repo: typeof import("./repository");
  let db: typeof import("@/db");

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    repo = await import("./repository");
    db = await import("@/db");
  });

  afterAll(async () => {
    if (!db) return;
    const client = db.database();
    for (const table of [
      "process_transfer.runs",
      "process_transfer.settings",
      "process_transfer.audit_events",
    ] as const) {
      await client
        .deleteFrom(table)
        .where("owner", "in", [OWNER, OTHER])
        .execute();
    }
    await client.destroy();
  });

  const start = () =>
    repo.createRun({
      owner: OWNER,
      visitorHash: "v",
      source: { kind: "sample", slug: "s" },
      title: "First",
      stages: stages(),
      rules: [],
      rulesVersion: 2,
      models: MODELS,
    });

  it("creates a Run, reads it by Owner, and keeps one going per Owner", async () => {
    const id = await start();
    const row = await repo.ownedRun(OWNER, id);
    expect(row).toMatchObject({
      id,
      status: "queued",
      source_kind: "sample",
      rules_version: 2,
      models: MODELS,
    });
    expect(row?.stages).toHaveLength(3);
    expect(await repo.ownedRun(OTHER, id)).toBeNull();
    expect(await repo.ownedRun(OWNER, "not-a-uuid")).toBeNull();
    expect((await repo.pipelineRun(id))?.id).toBe(id);

    const [active] = await repo.activeRuns(OWNER);
    expect(active?.id).toBe(id);
    expect(typeof active?.started_at).toBe("string");

    const second = await start().catch((error: unknown) => error);
    expect(repo.isActiveRunConflict(second)).toBe(true);

    const [listed] = await repo.listRuns(OWNER);
    expect(listed).toMatchObject({
      id,
      source: { kind: "sample", slug: "s" },
      costUsd: 0,
      steps: null,
      slides: null,
      approval: null,
    });
    expect(listed?.createdAt).toMatch(ISO_Z);

    expect(await repo.claimRun(id, 0)).toBe(true);
    expect(await repo.claimRun(id, 1)).toBe(false);
    expect(await repo.pipelineStatus(id, 0)).toBe("running");

    expect(
      await repo.patchRun(id, 0, {
        title: "Renamed",
        process: { steps: [{}, {}] } as never,
      }),
    ).toBe(true);
    expect(await repo.patchRun(id, 0, {})).toBe(true);
    expect(await repo.patchRun(id, 1, { title: "Stale" })).toBe(false);
    await repo.appendLogs(id, 0, [{ at: 1, level: "info", text: "one" }]);
    await repo.setRunFields(id, { workflow_run_id: "wf-1" });

    const { call, runCostUsd } = await repo.recordModelCall(id, {
      purpose: "watch",
      label: "Watch",
      model: "m",
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.25,
      ms: 7,
      generation: 0,
    });
    expect(call.at).toMatch(ISO_Z);
    expect(runCostUsd).toBe(0.25);

    const withCalls = await repo.ownedRunWithCalls(OWNER, id);
    expect(withCalls?.row).toMatchObject({
      title: "Renamed",
      workflow_run_id: "wf-1",
      logs: [{ at: 1, level: "info", text: "one" }],
    });
    expect(withCalls?.calls).toEqual([call]);
    expect(await repo.ownedRunWithCalls(OTHER, id)).toBeNull();

    const stopped = await repo.markStopped(id, OWNER, "Stopped.");
    expect(stopped?.status).toBe("stopped");
    expect(stopped?.error).toBe("Stopped.");
    expect(typeof stopped?.completed_at).toBe("string");
    expect(stopped?.stages.map((stage) => stage.status)).toEqual([
      "done",
      "failed",
      "skipped",
    ]);
    expect(await repo.markStopped(id, OWNER)).toBeNull();
    expect(await repo.patchRun(id, 0, { title: "Late" })).toBe(false);

    // Verify never finished, so no Redo; once it has, the next generation.
    const redo = {
      id,
      owner: OWNER,
      stages: stages(),
      rules: [],
      rulesVersion: 3,
      models: MODELS,
    };
    expect(await repo.resetForRedo(redo)).toBeNull();
    await db
      .database()
      .updateTable("process_transfer.runs")
      .set({
        stages: db.jsonb([{ id: "verify", status: "done" }]),
      })
      .where("id", "=", id)
      .execute();
    expect(await repo.resetForRedo({ ...redo, owner: OTHER })).toBeNull();
    expect(await repo.resetForRedo(redo)).toBe(1);
    expect(await repo.ownedRun(OWNER, id)).toMatchObject({
      status: "queued",
      rules_version: 3,
      completed_at: null,
      rounds: [],
    });
  });

  it("counts the caps on paid work", async () => {
    await repo.insertAudit({
      owner: OWNER,
      actor: "person",
      action: "run.started",
      runId: null,
      summary: "x".repeat(600),
      visitorHash: "v",
    });
    const totals = await repo.workTotals(OWNER, "v");
    expect(totals.ownerSpentToday).toBe(0.25);
    expect(totals.visitorStartsLastHour).toBeGreaterThanOrEqual(1);
    expect(totals.startsToday).toBeGreaterThanOrEqual(1);
    expect((await repo.workTotals(OTHER, "nobody")).ownerSpentToday).toBe(0);

    const [line] = await repo.listAuditEvents(OWNER, { limit: 5 });
    expect(line).toMatchObject({
      actor: "person",
      action: "run.started",
      detail: {},
    });
    expect(line?.summary).toHaveLength(500);
    expect(line?.at).toMatch(ISO_Z);
    expect(
      await repo.listAuditEvents(OWNER, { before: line?.id, limit: 5 }),
    ).toEqual([]);
    expect(await repo.listAuditEvents(OTHER, { limit: 5 })).toEqual([]);
  });

  it("saves and edits settings, bumping their version", async () => {
    expect(await repo.settingsOf(OWNER)).toBeNull();
    const first = await repo.saveSettings(OWNER, { models: MODELS });
    expect(first).toEqual({
      owner: OWNER,
      rule_overrides: {},
      models: MODELS,
      version: 1,
    });
    const second = await repo.saveSettings(OWNER, { ruleOverrides: { a: 1 } });
    expect(second).toMatchObject({
      rule_overrides: { a: 1 },
      models: MODELS,
      version: 2,
    });
    const { before, after } = await repo.editRuleOverrides(
      OWNER,
      (current) => ({
        ...(current as object),
        b: 2,
      }),
    );
    expect(before.version).toBe(2);
    expect(after).toMatchObject({ rule_overrides: { a: 1, b: 2 }, version: 3 });
    expect(await repo.settingsOf(OWNER)).toEqual(after);

    const fresh = await repo.editRuleOverrides(OTHER, () => ({ c: 3 }));
    expect(fresh.before).toMatchObject({ rule_overrides: {}, version: 0 });
    expect(fresh.after).toMatchObject({ rule_overrides: { c: 3 }, version: 1 });
  });
});
