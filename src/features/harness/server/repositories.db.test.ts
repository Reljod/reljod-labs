import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Owner } from "@/features/access/domain/owner";
import type { OwnedAuditInput } from "./ports";

vi.mock("server-only", () => ({}));

/**
 * Harness's repositories against a real Postgres built from the migrations,
 * through the typed client. Skipped unless DEMO_TEST_DATABASE_URL is set
 * (`node scripts/db/test-db.mjs <this file>`). Every row belongs to this
 * run's own Owners; their Workspaces are removed afterwards.
 *
 * Harness's answers carry timestamps as `toISOString()` writes them (UTC,
 * milliseconds, `Z`) and dates as `YYYY-MM-DD`, from the days its own pool
 * read `Date`s; these tests hold the typed client to that.
 */
const url = process.env.DEMO_TEST_DATABASE_URL;

const OWNER = `host:${randomUUID()}` as Owner;
const OTHER = `host:${randomUUID()}` as Owner;

const ISO_Z = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const DAY = /^\d{4}-\d\d-\d\d$/;

const event =
  (action: OwnedAuditInput["action"], extra: Partial<OwnedAuditInput> = {}) =>
  (): OwnedAuditInput => ({
    owner: OWNER,
    actor: { kind: "system" },
    action,
    summary: `test ${action}`,
    ...extra,
  });

describe.skipIf(!url)("Harness's repositories, on Postgres", () => {
  let mod: {
    workspace: typeof import("./workspace");
    staff: typeof import("./staff");
    sessions: typeof import("./sessions");
    audit: typeof import("./audit");
    rules: typeof import("./rules");
    skills: typeof import("./skills");
    records: typeof import("./records");
    store: typeof import("./pipelines/store");
    knowledge: typeof import("./knowledge/repository");
    sourceFile: typeof import("./pipelines/source-file");
    db: typeof import("@/db");
  };
  let staffId = "";
  let adminId = "";

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    mod = {
      workspace: await import("./workspace"),
      staff: await import("./staff"),
      sessions: await import("./sessions"),
      audit: await import("./audit"),
      rules: await import("./rules"),
      skills: await import("./skills"),
      records: await import("./records"),
      store: await import("./pipelines/store"),
      knowledge: await import("./knowledge/repository"),
      sourceFile: await import("./pipelines/source-file"),
      db: await import("@/db"),
    };
    expect(await mod.workspace.ensureWorkspace(OWNER)).toBe(true);
    const staff = await mod.staff.listStaff(OWNER);
    staffId = staff.find((member) => member.role === "user")?.id ?? "";
    adminId = staff.find((member) => member.role === "admin")?.id ?? "";
  });

  afterAll(async () => {
    if (!mod) return;
    const db = mod.db.database();
    // The Audit trail goes only with its Workspace, which takes every table with it.
    await db
      .deleteFrom("harness.workspaces")
      .where("owner", "in", [OWNER, OTHER])
      .execute();
    await db.destroy();
  });

  it("seeds the Workspace once, and lists users before admins", async () => {
    expect(await mod.workspace.ensureWorkspace(OWNER)).toBe(false);
    const staff = await mod.staff.listStaff(OWNER);
    expect(staff.length).toBeGreaterThan(1);
    const firstAdmin = staff.findIndex((member) => member.role === "admin");
    expect(staff.slice(firstAdmin).every((m) => m.role === "admin")).toBe(true);
    expect(await mod.staff.ownedStaff(OWNER, staffId)).toMatchObject({
      id: staffId,
    });
    expect(await mod.staff.ownedStaff(OTHER, staffId)).toBeNull();
    expect(await mod.staff.ownedStaff(OWNER, "not-a-uuid")).toBeNull();
  });

  it("opens, renames and fills a Session, with its events", async () => {
    const repo = mod.sessions.sessionRepository;
    const [seedSource] = await mod.knowledge.knowledgeRepository.sources(OWNER);
    if (!seedSource) throw new Error("no seed Source");
    const sessionId = await repo.create({
      owner: OWNER,
      staffId,
      title: "First",
      max: 10,
      event: (id) => event("session.created", { sessionId: id })(),
    });
    if (!sessionId) throw new Error("Session refused");
    await repo.rename(
      OWNER,
      sessionId,
      "Renamed",
      event("session.renamed", { sessionId })(),
    );
    const saved = await repo.append({
      owner: OWNER,
      sessionId,
      title: "Renamed",
      message: {
        role: "staff",
        staff: { id: staffId } as never,
        content: "Hello   there",
        parts: [
          {
            type: "attachment",
            sourceId: seedSource.id,
            name: "x.md",
            kind: "text",
            bytes: 1,
          },
        ],
        usage: {
          model: "m",
          inputTokens: 2.4,
          outputTokens: 3.6,
          costUsd: 0.5,
        },
      },
      event: (id) =>
        event("message.sent", { sessionId, target: { kind: "message", id } })(),
    });
    expect(saved.createdAt).toMatch(ISO_Z);

    const owned = await repo.owned(OWNER, sessionId);
    expect(owned).toMatchObject({ title: "Renamed", preview: "" });
    expect(owned?.createdAt).toMatch(ISO_Z);
    expect(await repo.owned(OTHER, sessionId)).toBeNull();

    const [listed] = await repo.list(OWNER, staffId);
    expect(listed).toMatchObject({ id: sessionId, preview: "Hello there" });
    expect(listed?.updatedAt).toMatch(ISO_Z);

    const [message] = await repo.messages(OWNER, sessionId);
    expect(message).toMatchObject({
      role: "staff",
      content: "Hello   there",
      usage: { model: "m", inputTokens: 2, outputTokens: 4, costUsd: 0.5 },
    });
    expect(message?.parts).toHaveLength(1);
    expect(message?.createdAt).toMatch(ISO_Z);

    const attached = await repo.attachments(OWNER, sessionId);
    expect(attached.map((a) => a.sourceId)).toContain(seedSource.id);

    const page = await mod.audit.auditRepository.page({
      owner: OWNER,
      staffId,
      scope: "own",
      mine: false,
      sessionId,
      actorKind: null,
      action: "session.renamed",
      before: null,
      limit: 10,
    });
    expect(page.events).toHaveLength(1);
    expect(page.events[0]).toMatchObject({
      sessionTitle: "Renamed",
      action: "session.renamed",
      actorKind: "system",
    });
    expect(page.events[0]?.createdAt).toMatch(ISO_Z);
    const all = await mod.audit.auditRepository.page({
      owner: OWNER,
      staffId: adminId,
      scope: "workspace",
      mine: false,
      sessionId: null,
      actorKind: null,
      action: null,
      before: null,
      limit: 1,
    });
    expect(all.events).toHaveLength(1);
    expect(all.nextBefore).toBe(all.events[0]?.id);
    // An admin's own Sessions hold none of these.
    const mine = await mod.audit.auditRepository.page({
      owner: OWNER,
      staffId: adminId,
      scope: "workspace",
      mine: true,
      sessionId: null,
      actorKind: null,
      action: null,
      before: null,
      limit: 10,
    });
    expect(mine.events).toHaveLength(0);
  });

  it("saves Rule and Skill Versions", async () => {
    const before = await mod.rules.listRules(OWNER, "member_request");
    const rule = before[0];
    if (!rule) throw new Error("no Rule");
    expect(rule.savedAt).toBeNull();
    const view = await mod.rules.ruleRepository.saveVersion(
      OWNER,
      rule.spec.id,
      staffId,
      ({ current }) => ({
        state: {
          ...current,
          enabled: !current.enabled,
          effectiveFrom: "2020-01-01",
        },
        note: "test",
        event: event("rule.saved", {
          target: { kind: "rule", id: rule.spec.id },
        }),
      }),
    );
    expect(view.state).toMatchObject({
      version: 1,
      effectiveFrom: "2020-01-01",
    });
    expect(view.savedAt).toMatch(ISO_Z);
    const [version] = await mod.rules.ruleRepository.history(
      OWNER,
      rule.spec.id,
    );
    expect(version).toMatchObject({ version: 1, note: "test" });
    expect(version?.createdAt).toMatch(ISO_Z);
    const states = await mod.rules.ruleRepository.statesAsOf(
      OWNER,
      "member_request",
      "2026-01-01",
    );
    expect(states[rule.spec.id]).toMatchObject({ version: 1 });

    const skill = await mod.skills.skillRepository.saveVersion(
      OWNER,
      "member-request",
      staffId,
      ({ current }) => ({
        text: { ...current, body: `${current.body}\nMore.` },
        note: null,
        event: event("skill.saved"),
      }),
    );
    expect(skill.version).toBe(1);
    const [skillVersion] = await mod.skills.skillRepository.history(
      OWNER,
      "member-request",
    );
    expect(skillVersion?.createdAt).toMatch(ISO_Z);
    const listed = await mod.skills.listSkills(OWNER);
    expect(listed.find((s) => s.id === "member-request")?.version).toBe(1);
  });

  it("reads the seeded records, dates as YYYY-MM-DD", async () => {
    const employers = await mod.records.listEmployers(OWNER);
    const employer = employers[0];
    if (!employer) throw new Error("no Employer");
    const byCode = await mod.records.getEmployer(
      OWNER,
      employer.code.toLowerCase(),
    );
    expect(byCode?.employer.id).toBe(employer.id);
    const byId = await mod.records.getEmployer(OWNER, employer.id);
    expect(byId?.schedules).toEqual(byCode?.schedules);
    const schedules = await mod.records.listSchedules(OWNER);
    expect(schedules.length).toBeGreaterThan(0);
    for (const schedule of schedules) expect(schedule.period).toMatch(/-01$/);
    const one = schedules[0];
    if (!one) throw new Error("no Schedule");
    const filtered = await mod.records.listSchedules(OWNER, {
      employerId: one.employerId,
      period: one.period.slice(0, 7),
    });
    expect(filtered.map((s) => s.id)).toEqual([one.id]);

    const members = await mod.records.findMembers(OWNER, { limit: 500 });
    expect(members.length).toBeGreaterThan(0);
    const member = members.find((m) => m.dateOfBirth) ?? members[0];
    if (!member) throw new Error("no Member");
    if (member.dateOfBirth) expect(member.dateOfBirth).toMatch(DAY);
    const found = await mod.records.findMembers(OWNER, {
      q: member.memberNo.toLowerCase(),
    });
    expect(found.map((m) => m.id)).toContain(member.id);
    expect(await mod.records.findMembers(OWNER, { q: "100%_" })).toEqual([]);
    const got = await mod.records.getMember(
      OWNER,
      member.memberNo.toLowerCase(),
    );
    expect(got?.member).toEqual(member);
    expect(await mod.records.getMember(OTHER, member.id)).toBeNull();

    const requests = await mod.records.listMemberRequests(OWNER);
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) expect(request.receivedOn).toMatch(DAY);

    const ids = (await mod.knowledge.knowledgeRepository.sources(OWNER)).map(
      (source) => source.id,
    );
    const metas = await mod.sourceFile.sourcesOf(
      OWNER,
      ids.slice(0, 2).reverse(),
    );
    expect(metas.map((meta) => meta.id)).toEqual(ids.slice(0, 2).reverse());
    expect(metas[0]?.addedOn).toMatch(DAY);
  });

  it("runs a Run through its Steps, Findings and Approval", async () => {
    const runs = mod.store.runRepository;
    const started = await runs.insert({
      owner: OWNER,
      sessionId: null,
      pipelineId: "member_request",
      input: { memberNo: "M-1" },
      ruleVersions: { a: 1 },
      startedBy: staffId,
      via: "app",
      stepIds: ["intake", "classify"],
      max: 5,
      event: (runId) => event("run.started", { runId })(),
    });
    if (!("runId" in started)) throw new Error("Run refused");
    const { runId } = started;
    expect(await runs.busy(OWNER)).toBe(1);
    await runs.setWorkflow(OWNER, runId, "wf-1");
    expect(await mod.store.setRunStatus(OWNER, runId, "running")).toBe(true);
    await mod.store.markStepRunning(OWNER, runId, "intake");
    await mod.store.markStepFinished(OWNER, runId, "intake", {
      status: "done",
      output: {
        drafts: [
          { kind: "letter", title: "T", to: null, body: "b", stepId: "intake" },
        ],
      },
      usage: { model: "m", inputTokens: 1, outputTokens: 2, costUsd: 0.25 },
    });
    const findings = await mod.store.saveFindings(OWNER, runId, [
      {
        ruleId: "r2",
        ruleVersion: 0,
        stepId: "intake",
        met: true,
        outcome: "block",
        summary: "ok",
        compared: { a: 1 },
      },
      {
        ruleId: "r1",
        ruleVersion: 1,
        stepId: "intake",
        met: false,
        outcome: "warn",
        summary: "no",
        compared: {},
      },
    ] as never);
    expect(findings.map((f) => f.ruleId)).toEqual(["r2", "r1"]);
    expect(findings[0]?.createdAt).toMatch(ISO_Z);
    const approval = await mod.store.openApproval(OWNER, runId, {
      kind: "letter",
      risk: "high",
      title: "Approve",
      draft: {
        kind: "letter",
        title: "T",
        to: null,
        body: "b",
        stepId: "draft",
      },
      hookToken: "hook-1",
    });
    expect(approval.requestedAt).toMatch(ISO_Z);
    const again = await mod.store.openApproval(OWNER, runId, {
      kind: "letter",
      risk: "high",
      title: "Approve",
      draft: {
        kind: "letter",
        title: "T",
        to: null,
        body: "b",
        stepId: "draft",
      },
      hookToken: "hook-1",
    });
    expect(again.id).toBe(approval.id);

    const view = await runs.view(OWNER, runId);
    expect(view).toMatchObject({
      status: "running",
      input: { memberNo: "M-1" },
      ruleVersions: { a: 1 },
      finishedAt: null,
    });
    expect(view?.createdAt).toMatch(ISO_Z);
    const intake = view?.steps.find((step) => step.stepId === "intake");
    expect(intake).toMatchObject({
      status: "done",
      usage: { model: "m", inputTokens: 1, outputTokens: 2, costUsd: 0.25 },
    });
    expect(intake?.startedAt).toMatch(ISO_Z);
    expect(view?.drafts).toHaveLength(1);
    expect(view?.approvals[0]?.decidedAt).toBeNull();
    expect(await runs.view(OTHER, runId)).toBeNull();
    expect((await runs.list(OWNER, {})).map((run) => run.id)).toContain(runId);
    expect((await runs.row(OWNER, runId))?.workflow_run_id).toBe("wf-1");

    const decided = await runs.decide(OWNER, approval.id, (claim) => {
      expect(claim).toMatchObject({
        runId,
        runStatus: "running",
        risk: "high",
      });
      return {
        status: "approved",
        note: "fine",
        decidedBy: adminId,
        event: event("approval.decided", { runId })(),
      };
    });
    expect(decided.applied).toBe(true);
    const twice = await runs.decide(OWNER, approval.id, () => ({
      status: "approved",
      note: null,
      decidedBy: adminId,
      event: event("approval.decided", { runId })(),
    }));
    expect(twice.applied).toBe(false);
    const after = await mod.store.approvalByToken(OWNER, runId, "hook-1");
    expect(after?.decidedAt).toMatch(ISO_Z);
    expect(after?.decidedBy?.id).toBe(adminId);

    await runs.markStopped(OWNER, runId, "Stopped");
    const stopped = await runs.view(OWNER, runId);
    expect(stopped).toMatchObject({ status: "stopped", error: "Stopped" });
    expect(stopped?.finishedAt).toMatch(ISO_Z);
    expect(await mod.store.setRunStatus(OWNER, runId, "completed")).toBe(false);
    expect(await runs.busy(OWNER)).toBe(0);
  });

  it("files, searches, settles and removes Sources", async () => {
    const repo = mod.knowledge.knowledgeRepository;
    const seeded = await repo.sources(OWNER);
    expect(seeded.length).toBeGreaterThan(0);
    expect(seeded[0]?.createdAt).toMatch(ISO_Z);
    expect(await repo.count(OWNER)).toBe(seeded.length);
    const seed = seeded.find((source) => source.passages > 0);
    if (!seed) throw new Error("no seed Passages");
    if (seed.documentDate) expect(seed.documentDate).toMatch(DAY);
    const seedPassages = await repo.passages(OWNER, seed.id);
    const old = seedPassages[0];
    if (!old) throw new Error("no Passage");
    expect(old.supersededAt).toBeNull();

    const sourceId = randomUUID();
    await repo.insert(OWNER, {
      id: sourceId,
      title: "New circular",
      kind: "text",
      bytes: 10,
      storagePath: null,
      text: "The notice period is 45 days.",
      documentDate: null,
      sessionId: null,
      addedBy: staffId,
    });
    expect(await repo.textRow(OTHER, sourceId)).toBeNull();
    const claimed = await repo.claim(OWNER, sourceId, 3);
    expect(claimed).toMatchObject({
      id: sourceId,
      kind: "text",
      document_date: null,
    });
    expect(await repo.claim(OWNER, sourceId, 3)).toBeNull();
    const vector = Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0));
    const inserted = await repo.savePassages({
      owner: OWNER,
      sourceId,
      passages: [
        { heading: "Notice", body: "The notice period is 45 days." },
        { heading: null, body: "Other text." },
      ],
      vectors: [vector, null],
      documentDate: "2026-02-01",
    });
    expect(inserted.map((p) => p.ordinal)).toEqual([0, 1]);
    const conflicts = await repo.file({
      owner: OWNER,
      sourceId,
      found: [
        {
          newPassageId: inserted[0]?.id ?? 0,
          oldPassageId: old.id,
          summary: "Different notice",
          proposal: "supersede",
          reasoning: "r",
          usage: null,
        },
      ],
      event: (sessionId) => event("source.added", { sessionId })(),
      conflictEvent: () => event("conflict.found")(),
    });
    expect(conflicts).toHaveLength(1);
    const filed = await repo.source(OWNER, sourceId);
    expect(filed).toMatchObject({
      status: "ready",
      documentDate: "2026-02-01",
      passages: 2,
      openConflicts: 1,
    });

    const [conflict] = await repo.conflicts(OWNER, { sourceId });
    expect(conflict).toMatchObject({ status: "open", decidedAt: null });
    expect(conflict?.createdAt).toMatch(ISO_Z);
    expect(conflict?.newPassage.documentDate).toBe("2026-02-01");

    const hits = await repo.search(OWNER, "notice period", vector, 5);
    expect(hits.map((hit) => hit.sourceId)).toContain(sourceId);
    expect(hits.find((hit) => hit.sourceId === sourceId)?.documentDate).toBe(
      "2026-02-01",
    );
    expect(await repo.hasUnembedded(OWNER)).toBe(true);
    const waiting = await repo.unembedded(OWNER, 500);
    expect(waiting.map((p) => p.id)).toContain(inserted[1]?.id);
    await repo.setEmbeddings(
      waiting.map((passage) => ({ id: passage.id, embedding: vector })),
    );
    expect(await repo.hasUnembedded(OWNER)).toBe(false);

    const settled = await repo.settle({
      owner: OWNER,
      conflictId: conflict?.id ?? "",
      decidedBy: adminId,
      resolution: "supersede",
      plan: (row) => {
        expect(row).toMatchObject({ status: "open", oldPassageId: old.id });
        return {
          supersede: { passageId: old.id, by: inserted[0]?.id ?? 0 },
          event: event("conflict.resolved")(),
        };
      },
    });
    expect(settled).toBe(true);
    const superseded = (await repo.passages(OWNER, seed.id)).find(
      (p) => p.id === old.id,
    );
    expect(superseded?.supersededAt).toMatch(ISO_Z);
    const [resolved] = await repo.conflicts(OWNER, { status: "resolved" });
    expect(resolved?.decidedAt).toMatch(ISO_Z);

    let restored = -1;
    await repo.remove({
      owner: OWNER,
      sourceId,
      check: (row) => expect(row).toEqual({ isSeed: false }),
      event: (_row, count) => {
        restored = count;
        return event("source.removed")();
      },
    });
    expect(restored).toBe(1);
    expect(await repo.source(OWNER, sourceId)).toBeNull();
    expect(await repo.count(OWNER)).toBe(seeded.length);
    expect(await repo.conflicts(OWNER, { sourceId })).toEqual([]);

    // Nothing is old enough to sweep yet.
    expect(await repo.sweep(OWNER)).toEqual([]);
    await repo.clearStale(OWNER);
  });
});
