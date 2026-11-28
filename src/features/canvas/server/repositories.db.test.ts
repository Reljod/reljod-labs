import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Owner } from "@/features/access/domain/owner";
import type { Caller, ViewValues } from "./ports";

vi.mock("server-only", () => ({}));

/**
 * Canvas's repositories against a real Postgres built from the migrations,
 * through the typed client. Skipped unless DEMO_TEST_DATABASE_URL is set
 * (`node scripts/db/test-db.mjs <this file>`). Every row belongs to this
 * run's own Owners; their Workspaces are removed afterwards. Timestamps come
 * back as `toISOString()` writes them; jsonb columns as the values written.
 */
const url = process.env.DEMO_TEST_DATABASE_URL;

const OWNER = `host:${randomUUID()}` as Owner;
const OTHER = `host:${randomUUID()}` as Owner;
const ISO_Z = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

const caller: Caller = {
  owner: OWNER,
  visitor: { hash: "canvas-db-test", trusted: true },
  actor: "person",
};

const values = (title: string): ViewValues =>
  ({
    spec: { grammar: "canvas.view/1", title },
    params: { year: 2024 },
    result: { columns: ["a"], rows: [[1]] },
    verification: { verified: true },
    findings: [],
    status: "verified",
    rulebookVersion: 0,
    work: { sql: "select 1" },
    guarded: { statement: "select 1" },
  }) as never;

describe.skipIf(!url)("Canvas's repositories, on Postgres", () => {
  let mod: {
    workspace: typeof import("./workspace");
    conversations: typeof import("./conversations");
    views: typeof import("./views");
    rules: typeof import("./rules");
    trail: typeof import("./trail");
    catalog: typeof import("./catalog");
    domainRules: typeof import("../domain/rules");
    db: typeof import("@/db");
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    mod = {
      workspace: await import("./workspace"),
      conversations: await import("./conversations"),
      views: await import("./views"),
      rules: await import("./rules"),
      trail: await import("./trail"),
      catalog: await import("./catalog"),
      domainRules: await import("../domain/rules"),
      db: await import("@/db"),
    };
    await mod.workspace.workspaceRepository.ensure(OWNER);
    await mod.workspace.workspaceRepository.ensure(OTHER);
  });

  afterAll(async () => {
    if (!mod) return;
    const db = mod.db.database();
    await db
      .deleteFrom("canvas.workspaces")
      .where("owner", "in", [OWNER, OTHER])
      .execute();
    await db.destroy();
  });

  it("files a Question and its answer, scoped to the Owner", async () => {
    const repo = mod.conversations.conversationRepository;
    const opens: number[] = [];
    const filed = await repo.fileQuestion(
      caller,
      { text: "How many?", title: "Counting" },
      (open) => opens.push(open),
      (out, started) => [
        {
          action: started ? "conversation.started" : "question.asked",
          summary: out.title,
        },
      ],
    );
    if (!filed) throw new Error("not filed");
    expect(opens).toEqual([0]);
    const asked = { ...caller, ...filed };
    const answerId = await repo.fileAnswer(asked, {
      content: "Three.",
      parts: [{ type: "text", text: "Three." }],
      usage: {
        model: "m",
        turns: 1,
        inputTokens: 1,
        outputTokens: 2,
        costUsd: null,
        sandboxMs: 0,
      },
    });
    expect(answerId).toBeTruthy();
    const again = await repo.fileQuestion(
      caller,
      { conversationId: filed.conversationId, text: "And now?", title: "x" },
      () => {
        throw new Error("not a new Conversation");
      },
      () => [{ action: "question.asked", summary: "again" }],
    );
    expect(again?.title).toBe("Counting");
    expect(
      await repo.fileQuestion(
        { ...caller, owner: OTHER },
        { conversationId: filed.conversationId, text: "?", title: "x" },
        () => {},
        () => [],
      ),
    ).toBeNull();

    const messages = await repo.messages(OWNER, filed.conversationId);
    expect(messages.map((m) => m.role)).toEqual([
      "person",
      "analyst",
      "person",
    ]);
    expect(messages[1]).toMatchObject({
      parts: [{ type: "text", text: "Three." }],
      usage: { model: "m", turns: 1 },
    });
    expect(messages[0]?.parts).toEqual([]);
    expect(messages[0]?.createdAt).toMatch(ISO_Z);
    expect(await repo.messages(OTHER, filed.conversationId)).toEqual([]);

    await repo.spendSandbox(OWNER, filed.questionId, 12.6);
    await repo.spendSandbox(OWNER, filed.questionId, 1);
    expect(await repo.sandboxMs(OWNER, filed.questionId)).toBe(14);
    expect(await repo.sandboxMs(OTHER, filed.questionId)).toBe(0);

    const view = await mod.views.viewRepository.insert(
      asked,
      values("A"),
      (id) => ({ action: "view.created", summary: "A", viewId: id }),
    );
    const [listed] = await repo.list(OWNER, 10);
    expect(listed).toMatchObject({ id: filed.conversationId, views: 1 });
    expect(listed?.updatedAt).toMatch(ISO_Z);
    expect(await repo.exists(OWNER, filed.conversationId)).toBe(true);
    expect(await repo.exists(OTHER, filed.conversationId)).toBe(false);

    expect(
      await repo.softDelete(caller, filed.conversationId, (title) => ({
        action: "conversation.deleted",
        summary: title,
      })),
    ).toBe(true);
    expect(await repo.exists(OWNER, filed.conversationId)).toBe(false);
    expect(await mod.views.viewRepository.get(OWNER, view.id)).toBeNull();
    expect(await repo.list(OWNER, 10)).toEqual([]);

    const trail = await mod.trail.trailRepository.list(OWNER, {
      conversationId: filed.conversationId,
    });
    // The delete's event names the Conversation only when the Caller does.
    expect(trail.map((e) => e.action)).toEqual([
      "view.created",
      "question.asked",
      "conversation.started",
    ]);
    expect(trail[0]?.createdAt).toMatch(ISO_Z);
    const older = await mod.trail.trailRepository.list(OWNER, {
      before: trail[0]?.id,
      limit: 1,
    });
    expect(older.map((e) => e.id)).toEqual([trail[1]?.id]);
    expect(
      await mod.trail.trailRepository.list(OWNER, { viewId: view.id }),
    ).toHaveLength(1);
  });

  it("saves, reads and updates Views", async () => {
    const repo = mod.views.viewRepository;
    const filed = await mod.conversations.conversationRepository.fileQuestion(
      caller,
      { text: "Views?", title: "Views" },
      () => {},
      () => [],
    );
    if (!filed) throw new Error("not filed");
    const asked = { ...caller, ...filed };
    const a = await repo.insert(asked, values("A"), () => ({
      action: "view.created",
      summary: "A",
    }));
    const b = await repo.insert(asked, values("B"), () => ({
      action: "view.created",
      summary: "B",
    }));
    expect(a).toMatchObject({
      conversationId: filed.conversationId,
      revision: 1,
      params: { year: 2024 },
      result: { columns: ["a"], rows: [[1]] },
      findings: [],
      status: "verified",
    });
    expect(a.createdAt).toMatch(ISO_Z);
    expect(await repo.get(OTHER, a.id)).toBeNull();
    expect(await repo.countInConversation(OWNER, filed.conversationId)).toBe(2);
    const inConversation = await repo.list(OWNER, filed.conversationId, 10);
    expect(inConversation.map((v) => v.id)).toEqual([a.id, b.id]);
    expect((await repo.list(OWNER, undefined, 1)).map((v) => v.id)).toEqual([
      b.id,
    ]);
    expect(await repo.list(OTHER, filed.conversationId, 10)).toEqual([]);
    const near = await repo.neighbours(OWNER, a, 10);
    expect(near.map((v) => v.id)).toEqual([b.id]);
    const loose = await repo.insert(caller, values("C"), () => ({
      action: "view.created",
      summary: "C",
    }));
    expect(loose.conversationId).toBeNull();
    expect(await repo.neighbours(OWNER, loose, 10)).toEqual([]);

    const updated = await repo.update(
      caller,
      a.id,
      { params: { year: 2025 }, status: "flagged" },
      { action: "view.updated", summary: "A" },
    );
    expect(updated).toMatchObject({
      revision: 2,
      params: { year: 2025 },
      status: "flagged",
      spec: a.spec,
    });
    expect(
      await repo.update(
        { ...caller, owner: OTHER },
        a.id,
        { status: "flagged" },
        { action: "view.updated", summary: "A" },
      ),
    ).toBeNull();
  });

  it("numbers Rulebook Versions and lists no Uploads", async () => {
    const repo = mod.rules.rulebookRepository;
    expect(await repo.latest(OWNER)).toBeNull();
    const rulebook = mod.domainRules.defaultRulebook();
    const first = await repo.save(caller, rulebook, ["a"], (version) => ({
      action: "rules.saved",
      summary: `v${version}`,
    }));
    const second = await repo.save(caller, rulebook, ["b"], () => ({
      action: "rules.saved",
      summary: "again",
    }));
    expect([first.version, second.version]).toEqual([1, 2]);
    expect(first.savedAt).toMatch(ISO_Z);
    const latest = await repo.latest(OWNER);
    expect(latest).toMatchObject({ version: 2, changed: ["b"], rulebook });
    expect((await repo.history(OWNER, 5)).map((v) => v.version)).toEqual([
      2, 1,
    ]);
    expect(await repo.latest(OTHER)).toBeNull();
    expect(await mod.catalog.uploadRepository.ready(OWNER)).toEqual([]);
  });
});
