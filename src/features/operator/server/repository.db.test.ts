import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Owner } from "@/features/access/domain/owner";
import type { PendingApproval } from "../domain/contract";
import { DEFAULT_RULEBOOK } from "../domain/rules";

vi.mock("server-only", () => ({}));

/**
 * The Operator's repository against a real Postgres built from the
 * migrations, through the typed client. Skipped unless DEMO_TEST_DATABASE_URL
 * is set (`node scripts/db/test-db.mjs <this file>`). Every row belongs to
 * this run's own Owners and is removed afterwards (a Run takes its Trail and
 * Approvals with it).
 *
 * The Operator's answers carry timestamps as `toISOString()` writes them
 * (UTC, milliseconds, `Z`) and Trail times as epoch milliseconds, from the
 * days its own pool read `Date`s; these tests hold the typed client to that.
 */
const url = process.env.DEMO_TEST_DATABASE_URL;

const OWNER = `host:${randomUUID()}` as Owner;
const OTHER = `host:${randomUUID()}` as Owner;
const VISITOR = `v-${randomUUID()}`;

const ISO_Z = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

const LIMITS = { perVisitorPerHour: 5, perOwnerPerDay: 5, activePerOwner: 1 };

describe.skipIf(!url)("The Operator's repository, on Postgres", () => {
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
      "operator.runs",
      "operator.manifests",
      "operator.rulebooks",
    ] as const) {
      await client
        .deleteFrom(table)
        .where("owner", "in", [OWNER, OTHER])
        .execute();
    }
    await client.destroy();
  });

  const newRun = (
    overrides: Partial<Parameters<typeof repo.createRun>[0]> = {},
  ) =>
    repo.createRun({
      owner: OWNER,
      visitorHash: VISITOR,
      driver: "client",
      taskId: "release-and-berth",
      title: "Release",
      brief: "brief",
      manifestId: null,
      manifestName: null,
      model: null,
      rulebookVersion: 0,
      rulebook: DEFAULT_RULEBOOK,
      stubbed: true,
      screenSecret: "secret",
      limits: LIMITS,
      ...overrides,
    });

  it("versions Rulebooks under a daily cap", async () => {
    expect(await repo.currentRulebook(OWNER)).toEqual({
      version: 0,
      rulebook: DEFAULT_RULEBOOK,
    });
    expect(
      await repo.insertRulebook(OWNER, DEFAULT_RULEBOOK, "one", 2),
    ).toEqual({ version: 1 });
    expect(await repo.insertRulebook(OWNER, DEFAULT_RULEBOOK, null, 2)).toEqual(
      { version: 2 },
    );
    expect(
      await repo.insertRulebook(OWNER, DEFAULT_RULEBOOK, null, 2),
    ).toMatchObject({ refusal: expect.stringMatching(/2 Rulebook versions/) });
    expect(
      await repo.insertRulebook(OWNER, DEFAULT_RULEBOOK, null, null),
    ).toEqual({ version: 3 });
    expect((await repo.currentRulebook(OWNER)).version).toBe(3);
    const versions = await repo.rulebookVersions(OWNER);
    expect(versions.map((v) => v.version)).toEqual([3, 2, 1, 0]);
    expect(versions[2]).toMatchObject({ note: "one" });
    expect(versions[0]?.createdAt).toMatch(ISO_Z);
    expect(versions[3]?.createdAt).toBeNull();
    expect((await repo.currentRulebook(OTHER)).version).toBe(0);
  });

  it("stores, reads and lists Manifests by Owner", async () => {
    const id = randomUUID();
    const before = new Date(Date.now() - 60_000);
    await repo.insertManifest({
      id,
      owner: OWNER,
      name: "m.csv",
      kind: "csv",
      storagePath: `manifests/${id}.csv`,
    });
    expect(await repo.countManifestsSince(OWNER, before)).toBe(1);
    expect(await repo.countManifestsSince(OWNER, new Date())).toBe(0);
    expect(await repo.ownedManifest(OWNER, id)).toMatchObject({
      status: "pending",
      parsed: null,
    });
    expect(await repo.ownedManifest(OTHER, id)).toBeNull();
    expect(await repo.manifestsOf(OWNER)).toEqual([]);
    await repo.saveManifestRead(id, "body", {
      vessel: "V",
      lines: [],
      problems: ["p"],
    });
    expect(await repo.manifestsOf(OWNER)).toEqual([
      {
        id,
        name: "m.csv",
        rows: 0,
        vessel: "V",
        voyage: null,
        problems: ["p"],
      },
    ]);
    await repo.failManifest(id);
    expect((await repo.ownedManifest(OWNER, id))?.status).toBe("failed");
  });

  it("starts a Run under its limits, moves it, and ends it once", async () => {
    const created = await newRun();
    if (!("runId" in created)) throw new Error(created.refusal);
    const { runId } = created;
    expect(await newRun()).toMatchObject({
      refusal: expect.stringMatching(/already going/),
    });
    // A hand Run counts apart from the live ones.
    const hand = await newRun({
      driver: "hand",
      finished: {
        verdict: "correct",
        findings: [],
        metrics: { actions: 1 } as never,
      },
    });
    expect(hand).toHaveProperty("runId");
    expect(
      await repo.countHandRunsSince(VISITOR, new Date(Date.now() - 60_000)),
    ).toBe(1);

    const row = await repo.ownedRun(OWNER, runId);
    expect(row).toMatchObject({
      id: runId,
      status: "queued",
      driver: "client",
      cost_usd: "0.000000",
      pending: null,
      ended_at: null,
    });
    expect(row && !("client_busy_until" in row)).toBe(true);
    expect(await repo.ownedRun(OTHER, runId)).toBeNull();
    expect(await repo.isOwnedRun(OWNER, runId)).toBe(true);
    expect(await repo.isOwnedRun(OTHER, runId)).toBe(false);
    expect((await repo.getRunRow(runId))?.id).toBe(runId);
    expect(await repo.runStatus(runId)).toBe("queued");

    await repo.setWorkflowRun(runId, "wf-1");
    expect(await repo.moveRun(runId, ["queued"], "running")).toBe(true);
    expect(await repo.moveRun(runId, ["queued"], "paused")).toBe(false);
    await repo.updateRun(runId, {
      cost_usd: 0.125,
      metrics: { actions: 2 } as never,
      summary: "s",
    });

    expect(await repo.claimClientCall(runId)).toBe(true);
    expect(await repo.claimClientCall(runId)).toBe(false);
    await repo.releaseClientCall(runId);
    expect(await repo.claimClientCall(runId)).toBe(true);

    const approvalId = randomUUID();
    const pending = {
      approvalId,
      actionKind: "hold.release",
    } as unknown as PendingApproval;
    await repo.insertApproval({
      id: approvalId,
      runId,
      fingerprint: "f-1",
      pending,
      hookToken: "hook",
    });
    expect((await repo.ownedRun(OWNER, runId))?.pending).toEqual(pending);
    expect(await repo.approvalRow(runId, approvalId)).toEqual({
      id: approvalId,
      run_id: runId,
      fingerprint: "f-1",
      pending,
      status: "pending",
      hook_token: "hook",
    });
    expect(await repo.pausedMsOf(runId)).toBeGreaterThanOrEqual(0);
    expect(
      await repo.decideApprovalRow(runId, approvalId, "approved"),
    ).toMatchObject({ status: "approved" });
    expect(
      await repo.decideApprovalRow(runId, approvalId, "refused"),
    ).toBeNull();
    expect(await repo.approvedFingerprints(runId)).toEqual(["f-1"]);
    await repo.expirePending(runId);

    await repo.insertEvents(runId, [
      { type: "end", status: "completed" } as never,
      { type: "end", status: "failed" } as never,
    ]);
    const events = await repo.eventsAfter(runId, 0, 10);
    expect(events.map((e) => e.type)).toEqual(["end", "end"]);
    expect(typeof events[0]?.at).toBe("number");
    expect(Math.abs((events[0]?.at ?? 0) - Date.now())).toBeLessThan(60_000);
    expect(await repo.eventsAfter(runId, events[1]?.seq ?? 0, 10)).toEqual([]);

    expect(
      await repo.endRunIfGoing(runId, {
        status: "completed",
        verdict: "correct",
      }),
    ).toBe(true);
    expect(await repo.endRunIfGoing(runId, { status: "failed" })).toBe(false);
    await repo.updateRun(runId, { summary: "late" });

    const runs = await repo.runsOf(OWNER, 10);
    expect(runs).toHaveLength(2);
    const summary = runs.map(repo.toSummary).find((run) => run.id === runId);
    expect(summary).toMatchObject({
      status: "completed",
      verdict: "correct",
      costUsd: 0.125,
      pending: null,
    });
    expect(summary?.startedAt).toMatch(ISO_Z);
    expect(summary?.endedAt).toMatch(ISO_Z);
    expect((await repo.getRunRow(runId))?.summary).toBe("s");
  });
});
