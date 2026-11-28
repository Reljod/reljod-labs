import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Owner } from "@/features/access/domain/owner";
import type { DraftGraph } from "../domain/graph";

vi.mock("server-only", () => ({}));

/**
 * Client Manager's repository against a real Postgres built from the
 * migrations (with `vector` and `pgrouting`), through the typed client.
 * Skipped unless DEMO_TEST_DATABASE_URL is set
 * (`node scripts/db/test-db.mjs <this file>`). Every row belongs to this
 * run's own Owners and is removed afterwards.
 */
const url = process.env.DEMO_TEST_DATABASE_URL;

const OWNER = `host:${randomUUID()}` as Owner;
const OTHER = `host:${randomUUID()}` as Owner;
const VISITOR = `v-${randomUUID()}`;

const PG_TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?\+00:00$/;

describe.skipIf(!url)("Client Manager's repository, on Postgres", () => {
  let repo: typeof import("./repository");
  let caps: typeof import("./caps");
  let db: typeof import("@/db");
  let clientId = "";
  let buildId = "";
  let sourceId = "";

  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    repo = await import("./repository");
    caps = await import("./caps");
    db = await import("@/db");
  });

  afterAll(async () => {
    if (!db) return;
    const client = db.database();
    await client
      .deleteFrom("client_manager.threads")
      .where("owner", "in", [OWNER, OTHER])
      .execute();
    await client
      .deleteFrom("client_manager.clients")
      .where("owner", "in", [OWNER, OTHER])
      .execute();
    await client.destroy();
  });

  it("creates a client with its Root, and lists it only for its Owner", async () => {
    clientId = await caps.pgCaps.take(
      { hash: VISITOR, trusted: false },
      OWNER,
      "build",
      (tx) =>
        repo.createClientRow(
          {
            name: "Elena Marsh",
            owner: OWNER,
            isSample: false,
            visitorHash: VISITOR,
          },
          tx,
        ),
    );
    const row = await repo.getClient(clientId);
    expect(row).toMatchObject({
      id: clientId,
      owner: OWNER,
      status: "building",
      deleted_at: null,
    });
    expect(row?.created_at).toMatch(PG_TIMESTAMP);
    expect(await repo.getClient("not-a-uuid")).toBeNull();

    await repo.setClientStatus(clientId, "ready");
    await repo.setPersona(clientId, { headline: "h" } as never);
    await repo.setPortrait(clientId, "p.png", "uploaded");
    const [mine] = (await repo.listCatalog(OWNER)).filter(
      (item) => item.id === clientId,
    );
    expect(mine).toMatchObject({
      status: "ready",
      persona: { headline: "h" },
      portrait_source: "uploaded",
      node_count: 1,
      edge_count: 0,
      branch_counts: {},
      last_build_status: null,
    });
    expect(
      (await repo.listCatalog(OTHER)).some((item) => item.id === clientId),
    ).toBe(false);
    expect(
      (await repo.listCatalog(null)).some((item) => item.id === clientId),
    ).toBe(false);
  });

  it("runs a Build: claim once, Sources, a graph, embeddings and spend", async () => {
    buildId = await repo.createBuild({
      clientId,
      trigger: "intake",
      visitorHash: VISITOR,
    });
    expect(await repo.claimBuild(buildId)).toBe(true);
    expect(await repo.claimBuild(buildId)).toBe(false);
    expect(await repo.buildWithClient(buildId)).toMatchObject({
      id: buildId,
      status: "running",
      client_owner: OWNER,
      client_is_sample: false,
    });

    const [source] = await repo.createSources([
      {
        clientId,
        buildId,
        kind: "note",
        name: "note.txt",
        mediaType: "text/plain",
        storagePath: null,
        byteSize: 10,
        text: null,
      },
    ]);
    sourceId = source?.id ?? "";
    expect(source).toMatchObject({ kind: "note", text: null });
    await repo.setSourceTexts([
      { id: sourceId, text: "Elena banks with Tidewater." },
    ]);
    await repo.setSourcePath(sourceId, "sources/note.txt");
    const [ofBuild] = await repo.sourcesOfBuild(buildId);
    expect(ofBuild).toMatchObject({
      text: "Elena banks with Tidewater.",
      storage_path: "sources/note.txt",
    });
    const [ofClient] = await repo.sourcesOfClient(clientId);
    expect(ofClient?.chars).toBe(27);

    const graph: DraftGraph = {
      nodes: [
        {
          key: "client",
          label: "Not the name",
          type: "person",
          category: "profile.personal" as never,
          summary: "The client",
          attributes: {},
          confidence: 1,
          evidence: [],
        },
        {
          key: "tidewater",
          label: "Tidewater Bank",
          type: "organization",
          category: "wealth.accounts" as never,
          summary: "Her bank",
          attributes: { city: "Port Meridia" },
          confidence: 0.75,
          evidence: [{ sourceId, quote: "banks with Tidewater" }],
        },
      ],
      edges: [
        {
          from: "client",
          to: "tidewater",
          relation: "BANKS_WITH",
          label: "banks with",
          confidence: 0.5,
          evidence: [{ sourceId, quote: "banks with" }],
        },
      ],
    };
    await repo.commitGraph(clientId, graph);
    const loaded = await repo.loadGraph(clientId);
    // The Root keeps its own label; the rest are as drafted.
    expect(loaded.nodes.map((node) => node.label)).toEqual([
      "Elena Marsh",
      "Tidewater Bank",
    ]);
    expect(loaded.nodes[1]).toMatchObject({
      attributes: { city: "Port Meridia" },
      evidence: [{ sourceId, quote: "banks with Tidewater" }],
    });
    expect(loaded.edges).toHaveLength(1);
    expect(loaded.edges[0]?.evidence).toHaveLength(1);
    // Committing again is idempotent.
    await repo.commitGraph(clientId, graph);
    expect((await repo.loadGraph(clientId)).edges).toHaveLength(1);

    const unembedded = await repo.nodesWithoutEmbedding(clientId);
    expect(unembedded).toHaveLength(2);
    await repo.setEmbeddings(
      unembedded.map((node, index) => ({
        id: node.id,
        embedding: Array.from({ length: 768 }, (_, i) => (i === index ? 1 : 0)),
      })),
    );
    expect(await repo.nodesWithoutEmbedding(clientId)).toEqual([]);

    await repo.recordRepairs(buildId, 1, [
      {
        op: "remove_node",
        key: "x",
        reason: "r",
        by: "check",
        touches: ["x"],
      },
    ]);
    await repo.recordModelCall(
      { clientId, buildId, visitorHash: VISITOR, owner: OWNER },
      {
        purpose: "extract",
        model: "m",
        inputTokens: 100,
        outputTokens: 50,
        costUsd: 0.25,
        ms: 9,
      },
    );
    expect(await repo.buildSpend(buildId)).toEqual({ cost: 0.25, tokens: 150 });
    await repo.updateBuild(buildId, {
      status: "completed",
      stats: { nodes: 2 } as never,
    });
    const done = await repo.latestBuild(clientId);
    expect(done).toMatchObject({ status: "completed", stats: { nodes: 2 } });
    expect(done?.finished_at).toMatch(PG_TIMESTAMP);
    await repo.updateBuild(buildId, { error: "late" });
    expect(await repo.getBuild(buildId)).toMatchObject({
      status: "completed",
      error: "late",
      stats: { nodes: 2 },
    });
  });

  it("walks the graph: search, expand, connect, and the reads by Key", async () => {
    const graph = await repo.loadGraph(clientId);
    const root = graph.nodes.find((node) => node.key === "client");
    const bank = graph.nodes.find((node) => node.key === "tidewater");
    if (!root?.id || !bank?.id) throw new Error("graph not loaded");

    const words = await repo.searchNodesAcross(
      [clientId],
      "Tidewater",
      null,
      5,
    );
    expect(words[0]).toMatchObject({ client_id: clientId, key: "tidewater" });
    const vector = Array.from({ length: 768 }, (_, i) => (i === 1 ? 1 : 0));
    const both = await repo.searchNodesAcross([clientId], "bank", vector, 5);
    expect(both.length).toBeGreaterThan(0);
    expect(typeof both[0]?.score).toBe("number");

    expect(
      await repo.nodesByClientKeys([{ clientId, key: "tidewater" }]),
    ).toEqual([
      { client_id: clientId, key: "tidewater", label: "Tidewater Bank" },
    ]);

    const expanded = await repo.expandNodes(clientId, [root.id], 1);
    expect(expanded.map((node) => node.key).sort()).toEqual([
      "client",
      "tidewater",
    ]);
    const path = await repo.connectNodes(clientId, root.id, bank.id);
    expect(path.map((step) => step.key)).toEqual(["client", "tidewater"]);

    expect(
      (await repo.nodesByKeys(clientId, ["tidewater"])).map((n) => n.label),
    ).toEqual(["Tidewater Bank"]);
    expect(
      (await repo.nodesInCategory(clientId, "wealth")).map((n) => n.key),
    ).toEqual(["tidewater"]);
    expect(
      (await repo.nodesInCategory(clientId, "wealth.accounts")).map(
        (n) => n.key,
      ),
    ).toEqual(["tidewater"]);
    expect(await repo.nodesInCategory(clientId, "profile")).toEqual([]);
    const among = await repo.edgesAmong(clientId, [root.id, bank.id]);
    expect(among).toMatchObject([
      { from_key: "client", to_key: "tidewater", relation: "BANKS_WITH" },
    ]);
    expect(await repo.edgesByIds(clientId, [among[0]?.id ?? 0])).toEqual(among);
    expect(await repo.evidenceForKeys(clientId, ["tidewater"])).toEqual([
      {
        key: "tidewater",
        quote: "banks with Tidewater",
        source_id: sourceId,
        source_name: "note.txt",
        source_kind: "note",
      },
    ]);
    expect(await repo.categoryCounts(clientId)).toEqual([
      { category: "wealth.accounts", total: 1 },
    ]);
    expect(await repo.factsPerSource(clientId)).toEqual([
      { source_id: sourceId, total: 2 },
    ]);
  });

  it("reads the Client file and its lazy views", async () => {
    const file = await repo.clientFile(clientId);
    expect(file).toMatchObject({
      id: clientId,
      cost: 0.25,
      tokens: 150,
      edges: 1,
      build: { id: buildId, status: "completed", trigger: "intake" },
    });
    expect(file?.nodes.map((node) => node.key)).toEqual([
      "client",
      "tidewater",
    ]);
    expect(file?.nodes[1]).toMatchObject({
      attributes: { city: "Port Meridia" },
      source_ids: [sourceId],
      quotes: 1,
    });
    expect(file?.sources).toMatchObject([
      { id: sourceId, chars: 27, facts: 2, kind: "note" },
    ]);
    expect(Date.parse(file?.sources[0]?.created_at ?? "")).not.toBeNaN();

    for (const scope of [
      { kind: "root" },
      { kind: "branch", id: "wealth" },
      { kind: "leaf", id: "wealth.accounts" },
      { kind: "node", key: "tidewater" },
    ] as const) {
      expect(await repo.edgesInScope(clientId, scope)).toMatchObject([
        { relation: "BANKS_WITH", quotes: 1 },
      ]);
    }
    expect(
      await repo.edgesInScope(clientId, { kind: "branch", id: "career" }),
    ).toEqual([]);

    const detail = await repo.nodeDetail(clientId, "tidewater");
    expect(detail?.node).toMatchObject({ key: "tidewater", is_root: false });
    expect(detail?.evidence).toEqual([
      { source_id: sourceId, quote: "banks with Tidewater" },
    ]);
    expect(detail?.edges[0]).toMatchObject({
      quotes: 0,
      evidence: [{ source_id: sourceId, quote: "banks with" }],
    });
    expect(await repo.nodeDetail(clientId, "nobody")).toBeNull();

    const source = await repo.sourceDetail(clientId, sourceId);
    expect(source?.source.created_at).toMatch(PG_TIMESTAMP);
    expect(source?.facts).toHaveLength(2);
    expect(source?.facts.map((fact) => fact.confidence).sort()).toEqual([
      0.5, 0.75,
    ]);
  });

  it("counts the caps' usage", async () => {
    await repo.addMessage({
      clientId,
      owner: OWNER,
      role: "user",
      mode: "ask",
      content: "Who?",
      visitorHash: VISITOR,
    });
    const usage = await repo.usageFor(db.database(), {
      visitorHash: VISITOR,
      owner: OWNER,
    });
    expect(usage).toMatchObject({
      hourBuilds: 1,
      hourAsks: 1,
      hourResearch: 0,
      visitorCost: 0.25,
      ownerCost: 0.25,
    });
    expect(usage.allBuilds).toBeGreaterThanOrEqual(1);
    expect(
      (await repo.usageFor(db.database(), { visitorHash: "x", owner: null }))
        .ownerCost,
    ).toBe(0);
    const since = new Date(Date.now() - 60_000);
    expect(await repo.usageSince(VISITOR, since)).toEqual({
      builds: 1,
      messages: 1,
      cost: 0.25,
    });
    expect((await repo.usageSince(null, since)).builds).toBeGreaterThanOrEqual(
      1,
    );
    expect(await repo.usageSince(VISITOR, new Date())).toEqual({
      builds: 0,
      messages: 0,
      cost: 0,
    });
  });

  it("keeps Threads to their Owner, and decides a proposal once", async () => {
    const thread = await repo.createThread({
      owner: OWNER,
      clientId,
      visitorHash: VISITOR,
    });
    expect(thread).toMatchObject({ title: "New chat", client_id: clientId });
    const messageId = await repo.addThreadMessage({
      threadId: thread.id,
      owner: OWNER,
      clientId,
      role: "assistant",
      mode: "research",
      content: "Found one",
      traversal: { trail: [], cited: [] },
      proposal: { status: "open" },
      visitorHash: VISITOR,
    });
    await repo.updateThread(thread.id, { title: "Banks" });
    await repo.updateThread(thread.id, {});
    const [listed] = await repo.listThreads(OWNER);
    expect(listed).toMatchObject({
      id: thread.id,
      title: "Banks",
      client_name: "Elena Marsh",
      preview: "Found one",
    });
    expect(await repo.listThreads(OTHER)).toEqual([]);
    const [message] = await repo.threadMessages(thread.id, OWNER);
    expect(message).toMatchObject({
      id: messageId,
      mode: "research",
      traversal: { trail: [], cited: [] },
    });
    expect(await repo.threadMessages(thread.id, OTHER)).toEqual([]);
    expect(await repo.threadHistory(thread.id, OWNER)).toEqual([
      { role: "assistant", content: "Found one" },
    ]);
    expect(await repo.decideProposal(messageId, { status: "accepted" })).toBe(
      true,
    );
    expect(await repo.decideProposal(messageId, { status: "declined" })).toBe(
      false,
    );
    await repo.setProposal(messageId, { status: "applied" });
    expect(
      (await repo.getThreadMessage(thread.id, messageId))?.proposal,
    ).toEqual({ status: "applied" });

    await repo.updateThread(thread.id, { clientId: null });
    expect((await repo.getThread(thread.id))?.client_id).toBeNull();
    await repo.deleteThread(thread.id);
    expect(await repo.getThread(thread.id)).toBeNull();
  });

  it("soft-deletes a client and purges it only once deleted", async () => {
    await repo.purgeClient(clientId);
    expect(await repo.getClient(clientId)).not.toBeNull();
    await repo.deleteClient(clientId);
    expect(await repo.getClient(clientId)).toBeNull();
    expect(await repo.clientFile(clientId)).toBeNull();
    expect(await repo.buildWithClient(buildId)).toBeNull();
    // Deleted just now and not about to expire: not yet.
    expect(
      (await repo.clientsToPurge(1000)).some((row) => row.id === clientId),
    ).toBe(false);
    await db
      .database()
      .updateTable("client_manager.clients")
      .set({ deleted_at: new Date(Date.now() - 31 * 86_400_000).toISOString() })
      .where("id", "=", clientId)
      .execute();
    expect(
      (await repo.clientsToPurge(1000)).some((row) => row.id === clientId),
    ).toBe(true);
    await repo.purgeClient(clientId);
    expect(await repo.loadGraph(clientId)).toEqual({ nodes: [], edges: [] });
  });
});
