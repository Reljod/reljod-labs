import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Owner } from "@/features/access/domain/owner";

vi.mock("server-only", () => ({}));

/**
 * Switchboard's database adapters (`store.ts`, `calls.ts`, `rules.ts`,
 * `wrapup-store.ts`, the voice cap in `caps.ts`) against a real Postgres
 * built from the migrations, through the typed client. Skipped unless
 * DEMO_TEST_DATABASE_URL is set (`node scripts/db/test-db.mjs <this file>`).
 * Every row belongs to this run's own Owners and is removed afterwards.
 *
 * Switchboard's answers carry timestamps as `toISOString()` writes them (UTC,
 * milliseconds, `Z`), from the days its own pool read `Date`s; these tests
 * hold the typed client to that.
 */
const url = process.env.DEMO_TEST_DATABASE_URL;

const OWNER = `host:${randomUUID()}` as Owner;
const OTHER = `host:${randomUUID()}` as Owner;
const VISITOR = { hash: `v-${randomUUID()}`, trusted: false };

const ISO_Z = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const BOOKING = "MR-7K2Q9F";

describe.skipIf(!url)("Switchboard's store, on Postgres", () => {
  let store: typeof import("./store");
  let calls: typeof import("./calls");
  let rules: typeof import("./rules");
  let wrapup: typeof import("./wrapup-store");
  let caps: typeof import("./caps");
  let db: typeof import("@/db");

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    process.env.RATE_LIMIT_SALT ??= "test-salt";
    store = await import("./store");
    calls = await import("./calls");
    rules = await import("./rules");
    wrapup = await import("./wrapup-store");
    caps = await import("./caps");
    db = await import("@/db");
    await store.ensureWorkspace(OWNER);
  });

  afterAll(async () => {
    if (!db) return;
    const client = db.database();
    for (const table of [
      "switchboard.records_archive",
      "switchboard.rate_hits",
      "switchboard.workspaces",
    ] as const) {
      await client
        .deleteFrom(table)
        .where("owner", "in", [OWNER, OTHER])
        .execute();
    }
    await client.destroy();
  });

  it("seeds the Back office once, scoped to its Owner", async () => {
    const records = await store.listRecords(OWNER);
    expect(records.length).toBeGreaterThan(3);
    expect(records[0]?.createdAt).toMatch(ISO_Z);
    expect(records[0]?.updatedAt).toMatch(ISO_Z);
    expect(await store.bookingExists(OWNER, BOOKING)).toBe(true);
    expect(await store.bookingExists(OTHER, BOOKING)).toBe(false);
    expect(await store.listRecords(OTHER)).toEqual([]);
    await store.ensureWorkspace(OWNER);
    expect(await store.listRecords(OWNER)).toHaveLength(records.length);
  });

  it("versions a Rule under its cap, with its Event", async () => {
    const edit = {
      ruleId: "refund.limits",
      enabled: true,
      params: { a: 1 },
      note: "n",
    };
    expect(await rules.addRuleVersion(OWNER, edit, 3)).toBe(2);
    expect(await rules.addRuleVersion(OWNER, edit, 3)).toBe(3);
    expect(await rules.addRuleVersion(OWNER, edit, 2)).toBeNull();
    const rows = await store.ruleRows(OWNER);
    expect(rows.map((row) => row.version)).toEqual([3, 2]);
    expect(rows[0]).toMatchObject({ params: { a: 1 }, note: "n" });
    expect(rows[0]?.createdAt).toMatch(ISO_Z);
    const [saved] = await store.trail(OWNER, { limit: 1 });
    expect(saved).toMatchObject({ type: "rule.saved", callId: null });
    expect(saved?.at).toMatch(ISO_Z);
  });

  it("runs a Call: open, a tool call, reports, a Turn, cost, end", async () => {
    const opened = await calls.openCall({
      owner: OWNER,
      line: "text",
      origin: "app",
      model: "m",
      scenario: { kind: "own", bookingRef: BOOKING, issue: "delay" },
      consentAudio: true,
    });
    const call = opened.call;
    expect(opened.replaced).toEqual([]);
    expect(call).toMatchObject({
      line: "text",
      status: "live",
      consentAudio: false,
      costUsd: 0,
      endedAt: null,
    });
    expect(call.deadlineAt).toMatch(ISO_Z);
    expect(call.startedAt).toMatch(ISO_Z);
    expect(Date.parse(call.deadlineAt)).toBeGreaterThan(Date.now());
    expect(await store.liveCallId(OWNER)).toBe(call.id);
    await calls.attachRun(call.id, "wf-1");
    expect((await store.callRow(OWNER, call.id))?.workflow_run_id).toBe("wf-1");
    expect(await store.callRow(OTHER, call.id)).toBeNull();

    const tool = await calls.toolCall({
      owner: OWNER,
      callId: call.id,
      toolCallId: "t-1",
      name: "find_booking",
      args: { reference: BOOKING },
    });
    expect(tool.events.map((event) => event.type)).toEqual([
      "tool.called",
      "tool.result",
    ]);
    // An unverified Caller's lookup is refused: the Call's list counts it.
    expect(tool.ok).toBe(false);
    expect((await store.callRow(OWNER, call.id))?.state.toolCalls).toBe(1);

    const report = await calls.reportEvents(OWNER, call.id, [
      { type: "turn.caller", text: "Hello", via: "voice", atMs: 1 } as never,
      { type: "usage", usage: { inputTokens: 10, outputTokens: 5 } } as never,
    ]);
    expect(report).toMatchObject({ accepted: 2, status: "live", cut: false });
    expect(await calls.recordTurn(OWNER, call.id, "agent", "Hi")).toBe(
      "recorded",
    );
    const total = await calls.addCost(OWNER, call.id, 0.01);
    expect(total).toBeCloseTo(report.costUsd + 0.01, 6);
    expect(await calls.addCost(OTHER, call.id, 1)).toBe(0);

    const events = await store.callEvents(OWNER, call.id);
    expect(events.map((event) => event.type)).toEqual([
      "call.started",
      "tool.called",
      "tool.result",
      "turn.caller",
      "usage",
      "turn.agent",
    ]);
    expect(
      await store.callEvents(OWNER, call.id, db.database(), events[4]?.id),
    ).toHaveLength(1);

    // A live Call keeps the Back office as it is.
    expect(await store.resetRecords(OWNER)).toBe(false);

    const ended = await calls.endCall(OWNER, call.id, "caller");
    expect(ended.status).toBe("ended");
    expect(ended.endedAt).toMatch(ISO_Z);
    expect((await calls.endCall(OWNER, call.id, "caller")).status).toBe(
      "ended",
    );
    expect(await calls.recordTurn(OWNER, call.id, "agent", "Late")).toBe(
      "over",
    );
    expect(await calls.cutOffIfLive(OWNER, call.id, "x")).toBe(false);

    const [listed] = await store.listCalls(OWNER);
    expect(listed).toMatchObject({ id: call.id, status: "ended", refusals: 1 });
    expect(listed?.costUsd).toBeCloseTo(total, 6);
  });

  it("wraps a Call up once", async () => {
    const callId = await store.liveCallId(OWNER);
    expect(callId).toBeNull();
    const [last] = await store.listCalls(OWNER, 1);
    if (!last) throw new Error("no Call");
    expect(await wrapup.openWrapup(OWNER, last.id)).toBe(true);
    const note = {
      summary: "Summary",
      actions: [],
      promises: [],
      sentiment: "neutral",
      analysis: null,
      model: "m",
      costUsd: 0.5,
    } as never;
    expect(await wrapup.saveWrapup(OWNER, last.id, note)).toBeNull();
    expect(await wrapup.openWrapup(OWNER, last.id)).toBe(false);
    const done = await store.callRow(OWNER, last.id);
    expect(done?.wrapup_status).toBe("done");
    expect(done?.wrapup?.summary).toBe("Summary");
    expect(Number(done?.cost_usd)).toBeCloseTo(last.costUsd + 0.5, 6);
    await wrapup.failWrapup(OWNER, last.id, "late");
    expect((await store.callRow(OWNER, last.id))?.wrapup_status).toBe("done");
  });

  it("archives the Back office on a reset and seeds it again", async () => {
    const before = await store.listRecords(OWNER);
    expect(await store.resetRecords(OWNER)).toBe(true);
    const archived = await db
      .database()
      .selectFrom("switchboard.records_archive")
      .select(["id", "deleted_at"])
      .where("owner", "=", OWNER)
      .execute();
    expect(archived.map((row) => row.id).sort()).toEqual(
      before.map((record) => record.id).sort(),
    );
    expect((await store.listRecords(OWNER)).length).toBeGreaterThan(3);
    const [reset] = await store.trail(OWNER, { limit: 1 });
    expect(reset?.type).toBe("world.reset");
  });

  it("takes a voice Call's call and voice places together", async () => {
    await caps.switchboardRate.takeVoiceCall({
      owner: OWNER,
      visitor: VISITOR,
    });
    const hits = await db
      .database()
      .selectFrom("switchboard.rate_hits")
      .select("kind")
      .where("owner", "=", OWNER)
      .orderBy("kind")
      .execute();
    expect(hits.map((hit) => hit.kind)).toEqual(["call", "voice"]);
  });
});
