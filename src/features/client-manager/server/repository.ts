import "server-only";
import type { Expression, ExpressionBuilder } from "kysely";
import { type Database, database, jsonb, type Row, sql } from "@/db";
import type { Json } from "@/db/types.generated";
import type { Owner } from "@/features/access/domain/owner";
import { type EdgeScope, isUuid } from "../domain/api";
import type {
  BuildStats,
  Persona,
  SourceKind,
  TraversalStep,
  Usage,
} from "../domain/events";
import {
  type AppliedRepair,
  type DraftEdge,
  type DraftGraph,
  type DraftNode,
  type NodeType,
  ROOT_KEY,
} from "../domain/graph";
import type { Usage24h } from "../domain/limits";
import type { CallContext } from "./llm";

/*
 * Every read and write of the `client_manager` schema, through the typed
 * client. The SQL functions (`search_nodes`, `expand_nodes`,
 * `connect_nodes`), the jsonb aggregates and `= any(...)` over arrays stay
 * typed `sql` fragments; everything else is the builder. Timestamps come
 * back as ISO strings (`2026-11-27T10:00:00.123456+00:00`); the services
 * answer them in `toISOString()` form (`iso`).
 */

/** App data as a `jsonb` value: JSON-serialisable by construction. */
const json = (value: unknown) => jsonb(value as Json);

/** An integer count, as `count(*)::int` read it. */
const countOf = <D, T extends keyof D>(eb: ExpressionBuilder<D, T>) =>
  eb.cast<number>(eb.fn.countAll(), "integer");

/** `(values (…), (…)) as alias(columns)`: a list of rows to join an update to. */
function valuesList<R extends Record<string, unknown>, A extends string>(
  rows: R[],
  alias: A,
) {
  const keys = Object.keys(rows[0] ?? {});
  const values = sql.join(
    rows.map((row) => sql`(${sql.join(keys.map((key) => row[key]))})`),
  );
  return sql<R>`(values ${values})`.as<A>(
    sql`${sql.ref(alias)}(${sql.join(keys.map((key) => sql.ref(key)))})`,
  );
}

// Clients ---------------------------------------------------------------------

/** A client's row, its words and Persona narrowed to what this module writes. */
export type ClientRow = Omit<
  Row<"client_manager.clients">,
  "status" | "persona" | "portrait_source"
> & {
  status: "building" | "ready" | "failed";
  persona: Persona | null;
  portrait_source: "generated" | "uploaded" | null;
};

export async function createClientRow(
  input: {
    name: string;
    owner: Owner | null;
    isSample: boolean;
    visitorHash: string;
  },
  db: Database = database(),
): Promise<string> {
  const row = await db
    .insertInto("client_manager.clients")
    .values({
      name: input.name,
      owner: input.owner,
      is_sample: input.isSample,
      visitor_hash: input.visitorHash,
    })
    .returning("id")
    .executeTakeFirst();
  if (!row) throw new Error("Client was not created");
  // The client is the Root of their own graph from the start.
  await db
    .insertInto("client_manager.nodes")
    .values({
      client_id: row.id,
      key: ROOT_KEY,
      label: input.name,
      type: "person",
      category: "profile.personal",
      is_root: true,
      confidence: 1,
    })
    .execute();
  return row.id;
}

export async function getClient(id: string): Promise<ClientRow | null> {
  if (!isUuid(id)) return null;
  const row = await database()
    .selectFrom("client_manager.clients")
    .selectAll()
    .where("id", "=", id)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  // `status`, `persona` and `portrait_source` are written only by this module.
  return (row as ClientRow | undefined) ?? null;
}

export type CatalogRow = ClientRow & {
  node_count: number;
  edge_count: number;
  branch_counts: Record<string, number>;
  last_build_status: string | null;
};

export async function listCatalog(owner: Owner | null): Promise<CatalogRow[]> {
  const rows = await database()
    .selectFrom("client_manager.clients as c")
    .selectAll("c")
    .select((eb) => [
      eb
        .selectFrom("client_manager.nodes as n")
        .select((inner) => countOf(inner).as("total"))
        .whereRef("n.client_id", "=", "c.id")
        .$asScalar()
        .as("node_count"),
      eb
        .selectFrom("client_manager.edges as e")
        .select((inner) => countOf(inner).as("total"))
        .whereRef("e.client_id", "=", "c.id")
        .$asScalar()
        .as("edge_count"),
      sql<Record<string, number>>`coalesce((
        select jsonb_object_agg(branch, total) from (
          select split_part(category, '.', 1) as branch, count(*)::int as total
          from client_manager.nodes n where n.client_id = ${eb.ref("c.id")} and not n.is_root
          group by 1
        ) b
      ), '{}'::jsonb)`.as("branch_counts"),
      eb
        .selectFrom("client_manager.builds as b")
        .select("b.status")
        .whereRef("b.client_id", "=", "c.id")
        .orderBy("b.created_at", "desc")
        .limit(1)
        .as("last_build_status"),
    ])
    .where("c.deleted_at", "is", null)
    // Samples, and the Owner's own clients when there is an Owner.
    .where((eb) =>
      owner === null
        ? eb.ref("c.is_sample")
        : eb.or([eb.ref("c.is_sample"), eb("c.owner", "=", owner)]),
    )
    .orderBy("c.is_sample")
    .orderBy("c.created_at", "desc")
    .limit(60)
    .execute();
  return rows as CatalogRow[];
}

export async function setClientStatus(id: string, status: ClientRow["status"]) {
  await database()
    .updateTable("client_manager.clients")
    .set({ status, updated_at: sql<string>`now()` })
    .where("id", "=", id)
    .execute();
}

export async function setPersona(id: string, persona: Persona) {
  await database()
    .updateTable("client_manager.clients")
    .set({ persona: json(persona), updated_at: sql<string>`now()` })
    .where("id", "=", id)
    .execute();
}

export async function setPortrait(
  id: string,
  path: string,
  source: "generated" | "uploaded",
) {
  await database()
    .updateTable("client_manager.clients")
    .set({
      portrait_path: path,
      portrait_source: source,
      updated_at: sql<string>`now()`,
    })
    .where("id", "=", id)
    .execute();
}

/**
 * Marks a client deleted: every read stops seeing it at once, and its rows
 * and Storage files go later, in `purgeDeletedClients` (or with the client's
 * own expiry). A person's delete never removes data on the spot.
 */
export async function deleteClient(id: string) {
  await database()
    .updateTable("client_manager.clients")
    .set({ deleted_at: sql<string>`now()` })
    .where("id", "=", id)
    .where("deleted_at", "is", null)
    .execute();
}

/** Clients deleted long enough ago (or about to expire anyway) to purge. */
export async function clientsToPurge(limit: number) {
  return database()
    .selectFrom("client_manager.clients")
    .select("id")
    .where("deleted_at", "is not", null)
    .where((eb) =>
      eb.or([
        eb("deleted_at", "<", sql<string>`now() - interval '30 days'`),
        eb("expires_at", "<", sql<string>`now() + interval '1 day'`),
      ]),
    )
    .orderBy("deleted_at")
    .limit(limit)
    .execute();
}

/** Removes a deleted client's rows for good; everything under it cascades. */
export async function purgeClient(id: string) {
  await database()
    .deleteFrom("client_manager.clients")
    .where("id", "=", id)
    .where("deleted_at", "is not", null)
    .execute();
}

// Builds and Sources ------------------------------------------------------------

/** A Build's row, its words and stats narrowed to what this module writes. */
export type BuildRow = Omit<
  Row<"client_manager.builds">,
  "trigger" | "status" | "stats"
> & {
  trigger: "intake" | "addition";
  status: "queued" | "running" | "completed" | "failed" | "stopped";
  stats: BuildStats | null;
};

export async function createBuild(
  input: {
    clientId: string;
    trigger: BuildRow["trigger"];
    visitorHash: string;
  },
  db: Database = database(),
): Promise<string> {
  const row = await db
    .insertInto("client_manager.builds")
    .values({
      client_id: input.clientId,
      trigger: input.trigger,
      visitor_hash: input.visitorHash,
    })
    .returning("id")
    .executeTakeFirst();
  if (!row) throw new Error("Build was not created");
  return row.id;
}

/**
 * Moves a Build from queued to running, once: of two concurrent starts, only
 * the one that gets the row back may start a workflow.
 */
export async function claimBuild(id: string): Promise<boolean> {
  const rows = await database()
    .updateTable("client_manager.builds")
    .set({ status: "running" })
    .where("id", "=", id)
    .where("status", "=", "queued")
    .returning("id")
    .execute();
  return rows.length > 0;
}

export async function getBuild(id: string): Promise<BuildRow | null> {
  if (!isUuid(id)) return null;
  const row = await database()
    .selectFrom("client_manager.builds")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirst();
  return (row as BuildRow | undefined) ?? null;
}

/** A Build with who its client belongs to, in one statement; none once the client is deleted. */
export async function buildWithClient(
  id: string,
): Promise<
  (BuildRow & { client_owner: string | null; client_is_sample: boolean }) | null
> {
  if (!isUuid(id)) return null;
  const row = await database()
    .selectFrom("client_manager.builds as b")
    .innerJoin("client_manager.clients as c", (join) =>
      join.onRef("c.id", "=", "b.client_id").on("c.deleted_at", "is", null),
    )
    .selectAll("b")
    .select(["c.owner as client_owner", "c.is_sample as client_is_sample"])
    .where("b.id", "=", id)
    .executeTakeFirst();
  return (
    (row as
      | (BuildRow & { client_owner: string | null; client_is_sample: boolean })
      | undefined) ?? null
  );
}

const ENDED = ["completed", "failed", "stopped"];

export async function updateBuild(
  id: string,
  patch: {
    status?: BuildRow["status"];
    workflowRunId?: string;
    stats?: BuildStats;
    error?: string;
  },
) {
  // A field left out keeps its value (it was `coalesce(new, old)`); an ended
  // status stamps `finished_at`.
  const ended = patch.status !== undefined && ENDED.includes(patch.status);
  const values = {
    status: patch.status,
    workflow_run_id: patch.workflowRunId,
    stats: patch.stats ? json(patch.stats) : undefined,
    error: patch.error,
    finished_at: ended ? sql<string>`now()` : undefined,
  };
  if (Object.values(values).every((value) => value === undefined)) return;
  await database()
    .updateTable("client_manager.builds")
    .set(values)
    .where("id", "=", id)
    .execute();
}

export async function latestBuild(clientId: string): Promise<BuildRow | null> {
  const row = await database()
    .selectFrom("client_manager.builds")
    .selectAll()
    .where("client_id", "=", clientId)
    .orderBy("created_at", "desc")
    .limit(1)
    .executeTakeFirst();
  return (row as BuildRow | undefined) ?? null;
}

/** A Source's row without its timestamp, its kind narrowed. */
export type SourceRow = Omit<
  Row<"client_manager.sources">,
  "kind" | "created_at"
> & {
  kind: SourceKind;
};

const SOURCE_COLUMNS = [
  "id",
  "client_id",
  "build_id",
  "kind",
  "name",
  "media_type",
  "storage_path",
  "byte_size",
  "text",
] as const;

export async function createSources(
  rows: {
    clientId: string;
    buildId: string;
    kind: SourceKind;
    name: string;
    mediaType: string;
    storagePath: string | null;
    byteSize: number;
    text: string | null;
  }[],
): Promise<SourceRow[]> {
  if (rows.length === 0) return [];
  const created = await database()
    .insertInto("client_manager.sources")
    .values(
      rows.map((row) => ({
        client_id: row.clientId,
        build_id: row.buildId,
        kind: row.kind,
        name: row.name,
        media_type: row.mediaType,
        storage_path: row.storagePath,
        byte_size: row.byteSize,
        text: row.text,
      })),
    )
    .returning(SOURCE_COLUMNS)
    .execute();
  return created as SourceRow[];
}

export async function sourcesOfBuild(buildId: string): Promise<SourceRow[]> {
  const rows = await database()
    .selectFrom("client_manager.sources")
    .select(SOURCE_COLUMNS)
    .where("build_id", "=", buildId)
    .orderBy("created_at")
    .orderBy("name")
    .execute();
  return rows as SourceRow[];
}

export async function sourcesOfClient(clientId: string) {
  const rows = await database()
    .selectFrom("client_manager.sources")
    .select((eb) => [
      "id",
      "client_id",
      "build_id",
      "kind",
      "name",
      "media_type",
      "storage_path",
      "byte_size",
      sql<number>`coalesce(char_length(${eb.ref("text")}), 0)::int`.as("chars"),
      "created_at",
    ])
    .where("client_id", "=", clientId)
    .orderBy("created_at")
    .orderBy("name")
    .execute();
  return rows as (Omit<SourceRow, "text"> & {
    chars: number;
    created_at: string;
  })[];
}

/** The text read from several Sources, in one statement. */
export async function setSourceTexts(rows: { id: string; text: string }[]) {
  if (rows.length === 0) return;
  await database()
    .updateTable("client_manager.sources as s")
    .from(
      valuesList(
        rows.map((row) => ({ id: row.id, text: row.text })),
        "v",
      ),
    )
    .set((eb) => ({ text: eb.ref("v.text") }))
    .where((eb) => sql<boolean>`${eb.ref("s.id")} = ${eb.ref("v.id")}::uuid`)
    .execute();
}

export async function setSourcePath(id: string, path: string) {
  await database()
    .updateTable("client_manager.sources")
    .set({ storage_path: path })
    .where("id", "=", id)
    .execute();
}

// The graph ---------------------------------------------------------------------

const NODE_COLUMNS = [
  "id",
  "key",
  "label",
  "type",
  "category",
  "summary",
  "attributes",
  "confidence",
] as const;

/** An Edge with its ends' Keys: the shape every Edge read here answers. */
const edgesWithKeys = () =>
  database()
    .selectFrom("client_manager.edges as e")
    .innerJoin("client_manager.nodes as s", "s.id", "e.source_id")
    .innerJoin("client_manager.nodes as t", "t.id", "e.target_id")
    .select([
      "e.id",
      "s.key as from_key",
      "t.key as to_key",
      "e.relation",
      "e.label",
      "e.confidence",
    ]);

/** The committed graph, in the Draft shape a Build or the view works with. */
export async function loadGraph(clientId: string): Promise<DraftGraph> {
  const [nodes, edges, evidence] = await Promise.all([
    database()
      .selectFrom("client_manager.nodes")
      .select(NODE_COLUMNS)
      .where("client_id", "=", clientId)
      .orderBy("id")
      .execute(),
    edgesWithKeys()
      .where("e.client_id", "=", clientId)
      .orderBy("e.id")
      .execute(),
    database()
      .selectFrom("client_manager.evidence")
      .select(["node_id", "edge_id", "source_id", "quote"])
      .where("client_id", "=", clientId)
      .orderBy("id")
      .execute(),
  ]);
  const nodeEvidence = new Map<number, DraftNode["evidence"]>();
  const edgeEvidence = new Map<number, DraftEdge["evidence"]>();
  for (const row of evidence) {
    const target =
      row.node_id !== null
        ? (nodeEvidence.get(row.node_id) ??
          nodeEvidence.set(row.node_id, []).get(row.node_id))
        : row.edge_id !== null
          ? (edgeEvidence.get(row.edge_id) ??
            edgeEvidence.set(row.edge_id, []).get(row.edge_id))
          : undefined;
    target?.push({ sourceId: row.source_id, quote: row.quote });
  }
  return {
    nodes: nodes.map((row) => ({
      id: row.id,
      key: row.key,
      label: row.label,
      // `type` and `category` are written only by `commitGraph`, from a Draft.
      type: row.type as NodeType,
      category: row.category as DraftNode["category"],
      summary: row.summary,
      attributes: asRecord(row.attributes),
      confidence: row.confidence,
      evidence: nodeEvidence.get(row.id) ?? [],
    })),
    edges: edges.map((row) => ({
      id: row.id,
      from: row.from_key,
      to: row.to_key,
      relation: row.relation,
      label: row.label,
      confidence: row.confidence,
      evidence: edgeEvidence.get(row.id) ?? [],
    })),
  };
}

/**
 * Makes Postgres hold exactly the Draft graph, in one transaction. Nodes are
 * matched by Key; one whose words changed loses its embedding, so the Embed
 * job indexes it again. Evidence is rewritten from the Draft, which carries
 * every quote, old and new.
 */
export async function commitGraph(clientId: string, graph: DraftGraph) {
  await database()
    .transaction()
    .execute(async (tx) => {
      const keys = graph.nodes.map((node) => node.key);
      await tx
        .deleteFrom("client_manager.nodes")
        .where("client_id", "=", clientId)
        .where("is_root", "=", false)
        .where((eb) => sql<boolean>`${eb.ref("key")} <> all(${keys})`)
        .execute();
      const ids = await tx
        .insertInto("client_manager.nodes")
        .values(
          graph.nodes.map((node) => ({
            client_id: clientId,
            key: node.key,
            label: node.label.slice(0, 200),
            type: node.type,
            category: node.category,
            summary: node.summary.slice(0, 1000),
            attributes: json(node.attributes),
            confidence: node.confidence,
            is_root: node.key === ROOT_KEY,
          })),
        )
        .onConflict((conflict) =>
          conflict.columns(["client_id", "key"]).doUpdateSet((eb) => {
            const old = (column: "is_root" | "label" | "category") =>
              eb.ref(`client_manager.nodes.${column}`);
            return {
              label: sql<string>`case when ${old("is_root")} then ${old("label")} else ${eb.ref("excluded.label")} end`,
              type: eb.ref("excluded.type"),
              category: sql<string>`case when ${old("is_root")} then ${old("category")} else ${eb.ref("excluded.category")} end`,
              summary: eb.ref("excluded.summary"),
              attributes: eb.ref("excluded.attributes"),
              confidence: eb.ref("excluded.confidence"),
              embedding: sql<string | null>`case
                when ${eb.ref("client_manager.nodes.label")} is distinct from ${eb.ref("excluded.label")}
                  or ${eb.ref("client_manager.nodes.summary")} is distinct from ${eb.ref("excluded.summary")}
                  or ${eb.ref("client_manager.nodes.attributes")} is distinct from ${eb.ref("excluded.attributes")}
                  or ${eb.ref("client_manager.nodes.category")} is distinct from ${eb.ref("excluded.category")}
                then null else ${eb.ref("client_manager.nodes.embedding")} end`,
              updated_at: sql<string>`now()`,
            };
          }),
        )
        .returning(["id", "key"])
        .execute();
      const idOf = new Map(ids.map((row) => [row.key, row.id]));

      await tx
        .deleteFrom("client_manager.edges")
        .where("client_id", "=", clientId)
        .execute();
      const edgeValues = graph.edges.flatMap((edge) => {
        const source = idOf.get(edge.from);
        const target = idOf.get(edge.to);
        return source && target && source !== target
          ? [
              {
                client_id: clientId,
                source_id: source,
                target_id: target,
                relation: edge.relation,
                label: edge.label.slice(0, 120),
                confidence: edge.confidence,
              },
            ]
          : [];
      });
      const edgeIds =
        edgeValues.length > 0
          ? await tx
              .insertInto("client_manager.edges")
              .values(edgeValues)
              .onConflict((conflict) => conflict.doNothing())
              .returning(["id", "source_id", "target_id", "relation"])
              .execute()
          : [];
      const edgeIdOf = new Map(
        edgeIds.map((row) => [
          `${row.source_id}|${row.relation}|${row.target_id}`,
          row.id,
        ]),
      );

      await tx
        .deleteFrom("client_manager.evidence")
        .where("client_id", "=", clientId)
        .execute();
      const validSources = new Set(
        (
          await tx
            .selectFrom("client_manager.sources")
            .select("id")
            .where("client_id", "=", clientId)
            .execute()
        ).map((row) => row.id),
      );
      const evidenceValues = [
        ...graph.nodes.flatMap((node) =>
          node.evidence
            .filter((item) => validSources.has(item.sourceId))
            .map((item) => ({
              client_id: clientId,
              node_id: idOf.get(node.key) ?? null,
              edge_id: null,
              source_id: item.sourceId,
              quote: item.quote.slice(0, 600),
            })),
        ),
        ...graph.edges.flatMap((edge) => {
          const id = edgeIdOf.get(
            `${idOf.get(edge.from)}|${edge.relation}|${idOf.get(edge.to)}`,
          );
          return id
            ? edge.evidence
                .filter((item) => validSources.has(item.sourceId))
                .map((item) => ({
                  client_id: clientId,
                  node_id: null,
                  edge_id: id,
                  source_id: item.sourceId,
                  quote: item.quote.slice(0, 600),
                }))
            : [];
        }),
      ].filter((row) => row.node_id !== null || row.edge_id !== null);
      for (let index = 0; index < evidenceValues.length; index += 500) {
        await tx
          .insertInto("client_manager.evidence")
          .values(evidenceValues.slice(index, index + 500))
          .execute();
      }
    });
}

export async function nodesWithoutEmbedding(clientId: string) {
  const rows = await database()
    .selectFrom("client_manager.nodes")
    .select(["id", "key", "label", "category", "summary", "attributes", "type"])
    .where("client_id", "=", clientId)
    .where("embedding", "is", null)
    .orderBy("id")
    .limit(400)
    .execute();
  return rows as (Omit<(typeof rows)[number], "attributes"> & {
    attributes: Record<string, string>;
  })[];
}

export async function setEmbeddings(
  rows: { id: number; embedding: number[] }[],
) {
  if (rows.length === 0) return;
  await database()
    .updateTable("client_manager.nodes as n")
    .from(
      valuesList(
        rows.map((row) => ({
          id: row.id,
          embedding: `[${row.embedding.join(",")}]`,
        })),
        "v",
      ),
    )
    .set((eb) => ({
      embedding: sql<string>`${eb.ref("v.embedding")}::extensions.vector`,
    }))
    .where((eb) => sql<boolean>`${eb.ref("n.id")} = ${eb.ref("v.id")}::bigint`)
    .execute();
}

export async function recordRepairs(
  buildId: string,
  round: number,
  repairs: AppliedRepair[],
) {
  if (repairs.length === 0) return;
  await database()
    .insertInto("client_manager.repairs")
    .values(
      repairs.map(({ by, op, touches: _touches, ...detail }) => ({
        build_id: buildId,
        round,
        by,
        op,
        detail: json(detail),
      })),
    )
    .execute();
}

// Traversal ---------------------------------------------------------------------

/** A Node as the traversal reads it, its attributes as written (`Record<string, string>`). */
export type GraphNodeRow = Omit<
  Pick<Row<"client_manager.nodes">, (typeof NODE_COLUMNS)[number]>,
  "attributes"
> & { attributes: Record<string, string> };

/** The Node columns `GraphNodeRow` holds, of the Nodes table aliased `n`. */
const N_COLUMNS = NODE_COLUMNS.map((column) => `n.${column}` as const);

/**
 * A search of several clients at once, in one statement: `search_nodes` per
 * client in a lateral join, not one query per client of the book.
 */
export async function searchNodesAcross(
  clientIds: string[],
  query: string,
  embedding: number[] | null,
  limit: number,
) {
  if (clientIds.length === 0) return [];
  // No vector (none made, or an empty one): words alone.
  const vector = embedding?.length ? `[${embedding.join(",")}]` : null;
  const { rows } = await sql<
    GraphNodeRow & {
      client_id: string;
      // client_manager.search_nodes: score and semantic are float8, lexical real.
      score: number;
      semantic: number | null;
      lexical: number | null;
    }
  >`
    select c.client_id, n.id, n.key, n.label, n.type, n.category, n.summary, n.attributes,
      n.confidence, s.score, s.semantic, s.lexical
    from unnest(${clientIds}::uuid[]) as c(client_id)
    cross join lateral client_manager.search_nodes(
      c.client_id, ${query}, ${vector}::extensions.vector, ${limit}) s
    join client_manager.nodes n on n.id = s.node_id
    order by s.score desc`.execute(database());
  return rows;
}

/** The labels of cited Nodes, for any number of clients, in one statement. */
export async function nodesByClientKeys(
  refs: { clientId: string; key: string }[],
) {
  if (refs.length === 0) return [];
  const { rows } = await sql<
    Pick<Row<"client_manager.nodes">, "client_id" | "key" | "label">
  >`
    select n.client_id, n.key, n.label
    from client_manager.nodes n
    join unnest(${refs.map((ref) => ref.clientId)}::uuid[], ${refs.map((ref) => ref.key)}::text[])
      as r(client_id, key) on r.client_id = n.client_id and r.key = n.key`.execute(
    database(),
  );
  return rows;
}

export async function expandNodes(
  clientId: string,
  seedIds: number[],
  hops: number,
  limit = 40,
) {
  const rows = await database()
    .selectFrom(
      // client_manager.expand_nodes returns (node_id bigint, edge_id bigint, depth double precision).
      sql<{
        node_id: number;
        edge_id: number | null;
        depth: number;
      }>`client_manager.expand_nodes(${clientId}, ${seedIds}::bigint[], ${hops}, ${limit})`.as(
        "x",
      ),
    )
    .innerJoin("client_manager.nodes as n", "n.id", "x.node_id")
    .select([...N_COLUMNS, "x.depth", "x.edge_id"])
    .orderBy("x.depth")
    .orderBy("n.id")
    .execute();
  return rows as (GraphNodeRow & { depth: number; edge_id: number | null })[];
}

export async function connectNodes(
  clientId: string,
  fromId: number,
  toId: number,
) {
  return database()
    .selectFrom(
      // client_manager.connect_nodes returns (step integer, node_id bigint, edge_id bigint).
      sql<{
        step: number;
        node_id: number;
        edge_id: number | null;
      }>`client_manager.connect_nodes(${clientId}, ${fromId}, ${toId})`.as("c"),
    )
    .innerJoin("client_manager.nodes as n", "n.id", "c.node_id")
    .select(["c.step", "n.key", "n.label", "c.edge_id"])
    .orderBy("c.step")
    .execute();
}

export async function nodesByKeys(clientId: string, keys: string[]) {
  if (keys.length === 0) return [];
  const rows = await database()
    .selectFrom("client_manager.nodes")
    .select(NODE_COLUMNS)
    .where("client_id", "=", clientId)
    .where((eb) => sql<boolean>`${eb.ref("key")} = any(${keys})`)
    .execute();
  return rows as GraphNodeRow[];
}

export async function nodesInCategory(clientId: string, category: string) {
  const branch = !category.includes(".");
  const rows = await database()
    .selectFrom("client_manager.nodes")
    .select(NODE_COLUMNS)
    .where("client_id", "=", clientId)
    .where("is_root", "=", false)
    .where((eb) =>
      branch
        ? sql<boolean>`split_part(${eb.ref("category")}, '.', 1) = ${category}`
        : eb("category", "=", category),
    )
    .orderBy("id")
    .limit(40)
    .execute();
  return rows as GraphNodeRow[];
}

/** Edges among a set of Nodes, with their Keys and the SQL the trace shows. */
export async function edgesAmong(clientId: string, ids: number[]) {
  if (ids.length === 0) return [];
  return edgesWithKeys()
    .where("e.client_id", "=", clientId)
    .where((eb) =>
      eb.and([
        sql<boolean>`${eb.ref("e.source_id")} = any(${ids}::bigint[])`,
        sql<boolean>`${eb.ref("e.target_id")} = any(${ids}::bigint[])`,
      ]),
    )
    .execute();
}

export async function edgesByIds(clientId: string, ids: number[]) {
  if (ids.length === 0) return [];
  return edgesWithKeys()
    .where("e.client_id", "=", clientId)
    .where((eb) => sql<boolean>`${eb.ref("e.id")} = any(${ids}::bigint[])`)
    .execute();
}

/** The quotes of Nodes by Key, so they are read beside the Nodes, not after them. */
export async function evidenceForKeys(clientId: string, keys: string[]) {
  if (keys.length === 0) return [];
  return database()
    .selectFrom("client_manager.nodes as n")
    .innerJoin("client_manager.evidence as v", "v.node_id", "n.id")
    .innerJoin("client_manager.sources as s", "s.id", "v.source_id")
    .select([
      "n.key",
      "v.quote",
      "s.id as source_id",
      "s.name as source_name",
      "s.kind as source_kind",
    ])
    .where("n.client_id", "=", clientId)
    .where((eb) => sql<boolean>`${eb.ref("n.key")} = any(${keys})`)
    .orderBy("v.id")
    .execute();
}

export async function categoryCounts(clientId: string) {
  return database()
    .selectFrom("client_manager.nodes")
    .select((eb) => ["category", countOf(eb).as("total")])
    .where("client_id", "=", clientId)
    .where("is_root", "=", false)
    .groupBy("category")
    .orderBy("category")
    .execute();
}

// Conversation ------------------------------------------------------------------

export type MessageRow = {
  id: string;
  role: "user" | "assistant";
  mode: "ask" | "add" | "build";
  content: string;
  traversal: {
    steps: { step: TraversalStep; sql: string; ms: number }[];
    cited: string[];
    reasoning?: string;
  } | null;
  build_id: string | null;
  created_at: string;
};

export async function addMessage(input: {
  clientId: string;
  /** Null for a sample client's Build messages. */
  owner: Owner | null;
  role: MessageRow["role"];
  mode: MessageRow["mode"];
  content: string;
  traversal?: MessageRow["traversal"];
  buildId?: string | null;
  visitorHash: string;
}): Promise<string> {
  const row = await database()
    .insertInto("client_manager.messages")
    .values({
      client_id: input.clientId,
      owner: input.owner,
      role: input.role,
      mode: input.mode,
      content: input.content,
      traversal: input.traversal ? json(input.traversal) : null,
      build_id: input.buildId ?? null,
      visitor_hash: input.visitorHash,
    })
    .returning("id")
    .executeTakeFirst();
  if (!row) throw new Error("Message was not saved");
  return row.id;
}

// Limits ------------------------------------------------------------------------

export async function recordModelCall(context: CallContext, usage: Usage) {
  await database()
    .insertInto("client_manager.model_calls")
    .values({
      client_id: context.clientId,
      build_id: context.buildId,
      owner: context.owner ?? null,
      purpose: usage.purpose,
      model: usage.model,
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
      cost_usd: usage.costUsd,
      latency_ms: usage.ms,
      visitor_hash: context.visitorHash,
    })
    .execute();
}

/** A sum of `cost_usd`, never null, as a JS number (`coalesce(sum(…), 0)::float8`). */
const spent = (column: Expression<unknown>) =>
  sql<number>`coalesce(sum(${column}), 0)::float8`;

/**
 * Everything the caps read, in one round trip. Run inside the transaction
 * that holds the caps' advisory locks (`takeLimit` in `service.ts`), so the
 * count and the insert that follows cannot interleave with another request.
 * An Owner's spend is the calls tagged with them plus every call on one of
 * their clients (Builds run in a workflow that knows the client, not the
 * Owner).
 */
export async function usageFor(
  db: Database,
  who: { visitorHash: string; owner: string | null },
): Promise<Usage24h> {
  const hourAgo = sql<string>`now() - interval '1 hour'`;
  const dayAgo = sql<string>`now() - interval '1 day'`;
  const builds = () =>
    db
      .selectFrom("client_manager.builds")
      .select((eb) => countOf(eb).as("total"));
  const questions = () =>
    db
      .selectFrom("client_manager.messages")
      .select((eb) => countOf(eb).as("total"))
      .where("role", "=", "user");
  const row = await db
    .selectNoFrom((eb) => [
      builds()
        .where("visitor_hash", "=", who.visitorHash)
        .where("created_at", ">=", hourAgo)
        .$asScalar()
        .as("hourBuilds"),
      questions()
        .where("mode", "in", ["ask", "research"])
        .where("visitor_hash", "=", who.visitorHash)
        .where("created_at", ">=", hourAgo)
        .$asScalar()
        .as("hourAsks"),
      questions()
        .where("mode", "=", "research")
        .where("visitor_hash", "=", who.visitorHash)
        .where("created_at", ">=", hourAgo)
        .$asScalar()
        .as("hourResearch"),
      eb
        .selectFrom("client_manager.model_calls")
        .select((inner) => spent(inner.ref("cost_usd")).as("total"))
        .where("visitor_hash", "=", who.visitorHash)
        .where("created_at", ">=", dayAgo)
        .$asScalar()
        .as("visitorCost"),
      eb
        .selectFrom("client_manager.model_calls as m")
        .select((inner) => spent(inner.ref("m.cost_usd")).as("total"))
        .where("m.created_at", ">=", dayAgo)
        .where((inner) =>
          inner.or([
            inner("m.owner", "=", who.owner),
            inner(
              "m.client_id",
              "in",
              inner
                .selectFrom("client_manager.clients as c")
                .select("c.id")
                .where("c.owner", "=", who.owner),
            ),
          ]),
        )
        .$asScalar()
        .as("ownerCost"),
      builds().where("created_at", ">=", dayAgo).$asScalar().as("allBuilds"),
      questions()
        .where("mode", "in", ["ask", "research"])
        .where("created_at", ">=", dayAgo)
        .$asScalar()
        .as("allAsks"),
    ])
    .executeTakeFirst();
  return (
    row ?? {
      hourBuilds: 0,
      hourAsks: 0,
      hourResearch: 0,
      visitorCost: 0,
      ownerCost: 0,
      allBuilds: 0,
      allAsks: 0,
    }
  );
}

export async function usageSince(visitorHash: string | null, since: Date) {
  const from = since.toISOString();
  const builds = database()
    .selectFrom("client_manager.builds")
    .select((eb) => countOf(eb).as("total"))
    .where("created_at", ">=", from);
  const messages = database()
    .selectFrom("client_manager.messages")
    .select((eb) => countOf(eb).as("total"))
    .where("role", "=", "user")
    .where("mode", "in", ["ask", "research"])
    .where("created_at", ">=", from);
  const calls = database()
    .selectFrom("client_manager.model_calls")
    .select((eb) => spent(eb.ref("cost_usd")).as("total"))
    .where("created_at", ">=", from);
  const row = await database()
    .selectNoFrom([
      (visitorHash === null
        ? builds
        : builds.where("visitor_hash", "=", visitorHash)
      )
        .$asScalar()
        .as("builds"),
      (visitorHash === null
        ? messages
        : messages.where("visitor_hash", "=", visitorHash)
      )
        .$asScalar()
        .as("messages"),
      (visitorHash === null
        ? calls
        : calls.where("visitor_hash", "=", visitorHash)
      )
        .$asScalar()
        .as("cost"),
    ])
    .executeTakeFirst();
  return row ?? { builds: 0, messages: 0, cost: 0 };
}

/** The latest Build as the Client file's header shows it. */
type LatestBuild = Pick<
  BuildRow,
  "id" | "status" | "trigger" | "stats" | "error"
> | null;

export async function buildSpend(buildId: string) {
  const row = await database()
    .selectFrom("client_manager.model_calls")
    .select((eb) => [
      spent(eb.ref("cost_usd")).as("cost"),
      sql<number>`coalesce(sum(${eb.ref("input_tokens")} + ${eb.ref("output_tokens")}), 0)::int`.as(
        "tokens",
      ),
    ])
    .where("build_id", "=", buildId)
    .executeTakeFirst();
  return row ?? { cost: 0, tokens: 0 };
}

/** jsonb attributes, tolerating rows written as a JSON string. */
function asRecord(value: unknown): Record<string, string> {
  if (typeof value === "string") {
    try {
      return asRecord(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return value && typeof value === "object"
    ? (value as Record<string, string>)
    : {};
}

// Lazy views of one client ---------------------------------------------------------

export type NodeLiteRow = {
  id: number;
  key: string;
  label: string;
  type: NodeType;
  category: DraftNode["category"];
  summary: string;
  attributes: Record<string, string>;
  confidence: number;
  source_ids: string[];
  quotes: number;
};

/** A Source as the Client file lists it: no text, how long it is and how many facts it backs. */
export type SourceLiteRow = {
  id: string;
  build_id: string | null;
  kind: SourceKind;
  name: string;
  media_type: string;
  chars: number;
  facts: number;
  /** ISO 8601, as jsonb prints a timestamptz. */
  created_at: string;
};

/** A Client file's first frame, read in one statement (see `clientFile`). */
export type ClientFileRow = ClientRow & {
  nodes: Omit<NodeLiteRow, "id">[];
  sources: SourceLiteRow[];
  cost: number;
  tokens: number;
  edges: number;
  build: LatestBuild;
};

/**
 * The Client file's first frame in ONE statement: the client's row, every
 * Node without its quotes, the Sources with the facts each backs, spend, the
 * Edge total and the latest Build. It used to be the lookup, then four
 * queries on a pool of four: two database rounds. Not scoped here: the
 * service hands it only to an Owner who may see the client.
 */
export async function clientFile(id: string): Promise<ClientFileRow | null> {
  if (!isUuid(id)) return null;
  const row = await database()
    .selectFrom("client_manager.clients as c")
    .selectAll("c")
    .select((eb) => [
      // jsonb_build_object of the Nodes' own columns: NodeLiteRow without its id.
      sql<Omit<NodeLiteRow, "id">[]>`coalesce((
        select jsonb_agg(jsonb_build_object(
            'key', n.key, 'label', n.label, 'type', n.type, 'category', n.category,
            'summary', n.summary, 'attributes', n.attributes, 'confidence', n.confidence,
            'source_ids', coalesce(v.source_ids, '{}'), 'quotes', coalesce(v.quotes, 0))
          order by n.id)
        from client_manager.nodes n
        left join lateral (
          select array_agg(distinct e.source_id) as source_ids, count(*)::int as quotes
          from client_manager.evidence e where e.node_id = n.id
        ) v on true
        where n.client_id = ${eb.ref("c.id")}
      ), '[]'::jsonb)`.as("nodes"),
      sql<SourceLiteRow[]>`coalesce((
        select jsonb_agg(jsonb_build_object(
            'id', s.id, 'build_id', s.build_id, 'kind', s.kind, 'name', s.name,
            'media_type', s.media_type, 'chars', coalesce(char_length(s.text), 0),
            'facts', coalesce(f.total, 0), 'created_at', s.created_at)
          order by s.created_at, s.name)
        from client_manager.sources s
        left join (
          select source_id, count(*)::int as total from client_manager.evidence
          where client_id = ${eb.ref("c.id")} group by source_id
        ) f on f.source_id = s.id
        where s.client_id = ${eb.ref("c.id")}
      ), '[]'::jsonb)`.as("sources"),
      eb
        .selectFrom("client_manager.model_calls as m")
        .select((inner) => spent(inner.ref("m.cost_usd")).as("total"))
        .whereRef("m.client_id", "=", "c.id")
        .$asScalar()
        .as("cost"),
      eb
        .selectFrom("client_manager.model_calls as m")
        .select((inner) =>
          sql<number>`coalesce(sum(${inner.ref("m.input_tokens")} + ${inner.ref("m.output_tokens")}), 0)::int`.as(
            "total",
          ),
        )
        .whereRef("m.client_id", "=", "c.id")
        .$asScalar()
        .as("tokens"),
      eb
        .selectFrom("client_manager.edges as e")
        .select((inner) => countOf(inner).as("total"))
        .whereRef("e.client_id", "=", "c.id")
        .$asScalar()
        .as("edges"),
      sql<LatestBuild>`(select jsonb_build_object('id', b.id, 'status', b.status, 'trigger', b.trigger,
          'stats', b.stats, 'error', b.error)
        from client_manager.builds b where b.client_id = ${eb.ref("c.id")}
        order by b.created_at desc limit 1)`.as("build"),
    ])
    .where("c.id", "=", id)
    .where("c.deleted_at", "is", null)
    .executeTakeFirst();
  if (!row) return null;
  const file = row as ClientFileRow;
  return {
    ...file,
    nodes: file.nodes.map((node) => ({
      ...node,
      attributes: asRecord(node.attributes),
    })),
  };
}

export type EdgeLiteRow = {
  id: number;
  from_key: string;
  to_key: string;
  relation: string;
  label: string;
  confidence: number;
  quotes: number;
};

/**
 * The Edges one part of the map needs: those touching the client, a Branch,
 * a leaf Category or one Node. The map asks for more as you open things.
 */
export async function edgesInScope(
  clientId: string,
  scope: EdgeScope,
): Promise<EdgeLiteRow[]> {
  return edgesWithKeys()
    .select((eb) =>
      eb
        .selectFrom("client_manager.evidence as v")
        .select((inner) => countOf(inner).as("total"))
        .whereRef("v.edge_id", "=", "e.id")
        .$asScalar()
        .as("quotes"),
    )
    .where("e.client_id", "=", clientId)
    .where((eb) => {
      switch (scope.kind) {
        case "root":
          return eb.or([eb.ref("s.is_root"), eb.ref("t.is_root")]);
        case "branch":
          return eb.or([
            sql<boolean>`split_part(${eb.ref("s.category")}, '.', 1) = ${scope.id}`,
            sql<boolean>`split_part(${eb.ref("t.category")}, '.', 1) = ${scope.id}`,
          ]);
        case "leaf":
          return eb.or([
            eb("s.category", "=", scope.id),
            eb("t.category", "=", scope.id),
          ]);
        case "node":
          return eb.or([
            eb("s.key", "=", scope.key),
            eb("t.key", "=", scope.key),
          ]);
      }
    })
    .orderBy("e.confidence", "desc")
    .orderBy("e.id")
    .limit(400)
    .execute();
}

/** One Node in full: what it says, the quotes it stands on, and every link with its own quotes. */
export async function nodeDetail(clientId: string, key: string) {
  // The Node, its quotes and its links by Key, all at once: one round, not
  // the Node's id first and then the rest.
  const [node, evidence, edges] = await Promise.all([
    database()
      .selectFrom("client_manager.nodes")
      .select([...NODE_COLUMNS, "is_root"])
      .where("client_id", "=", clientId)
      .where("key", "=", key)
      .executeTakeFirst(),
    database()
      .selectFrom("client_manager.evidence as v")
      .innerJoin("client_manager.nodes as n", "n.id", "v.node_id")
      .select(["v.source_id", "v.quote"])
      .where("n.client_id", "=", clientId)
      .where("n.key", "=", key)
      .orderBy("v.id")
      .limit(40)
      .execute(),
    edgesWithKeys()
      .select((eb) => [
        sql<number>`0`.as("quotes"),
        sql<
          { source_id: string; quote: string }[] | null
        >`(select jsonb_agg(jsonb_build_object('source_id', v.source_id, 'quote', v.quote))
           from client_manager.evidence v where v.edge_id = ${eb.ref("e.id")})`.as(
          "evidence",
        ),
      ])
      .where("e.client_id", "=", clientId)
      .where((eb) => eb.or([eb("s.key", "=", key), eb("t.key", "=", key)]))
      .orderBy("e.confidence", "desc")
      .limit(120)
      .execute(),
  ]);
  if (!node) return null;
  return {
    node: { ...node, attributes: asRecord(node.attributes) },
    evidence,
    edges,
  };
}

/** A Source's full text and every fact that stands on it, in one round. */
export async function sourceDetail(clientId: string, sourceId: string) {
  if (!isUuid(sourceId)) return null;
  const [source, facts] = await Promise.all([
    database()
      .selectFrom("client_manager.sources")
      .select([...SOURCE_COLUMNS, "created_at"])
      .where("client_id", "=", clientId)
      .where("id", "=", sourceId)
      .executeTakeFirst(),
    sourceFacts(clientId, sourceId),
  ]);
  return source
    ? { source: source as SourceRow & { created_at: string }, facts }
    : null;
}

function sourceFacts(clientId: string, sourceId: string) {
  return database()
    .selectFrom("client_manager.evidence as v")
    .leftJoin("client_manager.nodes as n", "n.id", "v.node_id")
    .leftJoin("client_manager.edges as e", "e.id", "v.edge_id")
    .leftJoin("client_manager.nodes as s", "s.id", "e.source_id")
    .leftJoin("client_manager.nodes as t", "t.id", "e.target_id")
    .select((eb) => [
      "v.quote",
      "n.key as node_key",
      "n.label as node_label",
      "n.category",
      sql<number>`coalesce(${eb.ref("n.confidence")}, ${eb.ref("e.confidence")}, 0.5)`.as(
        "confidence",
      ),
      "e.label as edge_label",
      "s.label as from_label",
      "t.label as to_label",
    ])
    .where("v.source_id", "=", sourceId)
    .where("v.client_id", "=", clientId)
    .orderBy("v.id")
    .limit(300)
    .execute();
}

/** How many facts each Source of a client backs. */
export async function factsPerSource(clientId: string) {
  return database()
    .selectFrom("client_manager.evidence")
    .select((eb) => ["source_id", countOf(eb).as("total")])
    .where("client_id", "=", clientId)
    .groupBy("source_id")
    .execute();
}

// Threads -------------------------------------------------------------------------

export type ThreadRow = Pick<
  Row<"client_manager.threads">,
  "id" | "owner" | "client_id" | "title" | "created_at" | "updated_at"
>;

export async function createThread(input: {
  owner: Owner;
  clientId: string | null;
  title?: string;
  visitorHash: string;
}): Promise<ThreadRow> {
  const row = await database()
    .insertInto("client_manager.threads")
    .values({
      owner: input.owner,
      client_id: input.clientId,
      title: input.title ?? "New chat",
      visitor_hash: input.visitorHash,
    })
    .returning([
      "id",
      "owner",
      "client_id",
      "title",
      "created_at",
      "updated_at",
    ])
    .executeTakeFirst();
  if (!row) throw new Error("Thread was not created");
  return row;
}

/** Threads with their client, a deleted client reading as none (as the old cascade, set null, did). */
const threadsWithClient = () =>
  database()
    .selectFrom("client_manager.threads as t")
    .leftJoin("client_manager.clients as c", (join) =>
      join.onRef("c.id", "=", "t.client_id").on("c.deleted_at", "is", null),
    )
    .select([
      "t.id",
      "t.owner",
      "c.id as client_id",
      "t.title",
      "t.created_at",
      "t.updated_at",
    ])
    .where("t.deleted_at", "is", null);

export async function getThread(id: string): Promise<ThreadRow | null> {
  if (!isUuid(id)) return null;
  const row = await threadsWithClient()
    .where("t.id", "=", id)
    .executeTakeFirst();
  return row ?? null;
}

export async function listThreads(owner: Owner) {
  return threadsWithClient()
    .select((eb) => [
      "c.name as client_name",
      eb
        .selectFrom("client_manager.messages as m")
        .select("m.content")
        .whereRef("m.thread_id", "=", "t.id")
        .where("m.role", "=", "assistant")
        .orderBy("m.created_at", "desc")
        .limit(1)
        .as("preview"),
    ])
    .where("t.owner", "=", owner)
    .orderBy("t.updated_at", "desc")
    .limit(100)
    .execute();
}

export async function updateThread(
  id: string,
  patch: { title?: string; clientId?: string | null },
) {
  // A title left out (or null) keeps the old one; a client is set only when given.
  await database()
    .updateTable("client_manager.threads")
    .set({
      title: patch.title ?? undefined,
      client_id: patch.clientId !== undefined ? patch.clientId : undefined,
      updated_at: sql<string>`now()`,
    })
    .where("id", "=", id)
    .execute();
}

/** Marks a Thread deleted; the purge cron removes it (and its messages) after 30 days. */
export async function deleteThread(id: string) {
  await database()
    .updateTable("client_manager.threads")
    .set({ deleted_at: sql<string>`now()` })
    .where("id", "=", id)
    .where("deleted_at", "is", null)
    .execute();
}

export type ThreadMessageRow = {
  id: string;
  role: "user" | "assistant";
  mode: MessageRow["mode"] | "research";
  content: string;
  client_id: string | null;
  traversal: {
    trail?: unknown[];
    cited?: unknown[];
    reasoning?: string;
  } | null;
  proposal: unknown;
  build_id: string | null;
  created_at: string;
};

export async function addThreadMessage(
  input: {
    threadId: string;
    owner: Owner;
    clientId: string | null;
    role: "user" | "assistant";
    mode: "ask" | "research";
    content: string;
    traversal?: ThreadMessageRow["traversal"];
    proposal?: unknown;
    buildId?: string | null;
    visitorHash: string;
  },
  db: Database = database(),
): Promise<string> {
  const row = await db
    .insertInto("client_manager.messages")
    .values({
      thread_id: input.threadId,
      client_id: input.clientId,
      owner: input.owner,
      role: input.role,
      mode: input.mode,
      content: input.content,
      traversal: input.traversal ? json(input.traversal) : null,
      proposal: input.proposal ? json(input.proposal) : null,
      build_id: input.buildId ?? null,
      visitor_hash: input.visitorHash,
    })
    .returning("id")
    .executeTakeFirst();
  if (!row) throw new Error("Message was not saved");
  await db
    .updateTable("client_manager.threads")
    .set({ updated_at: sql<string>`now()` })
    .where("id", "=", input.threadId)
    .execute();
  return row.id;
}

const MESSAGE_COLUMNS = [
  "id",
  "role",
  "mode",
  "content",
  "client_id",
  "traversal",
  "proposal",
  "build_id",
  "created_at",
] as const;

/**
 * A Thread's messages, only when the Thread is the Owner's, so they can be
 * read beside the Thread's own row instead of after it.
 */
export async function threadMessages(threadId: string, owner: Owner) {
  if (!isUuid(threadId)) return [];
  const rows = await database()
    .selectFrom("client_manager.messages as m")
    .innerJoin("client_manager.threads as t", "t.id", "m.thread_id")
    .select(MESSAGE_COLUMNS.map((column) => `m.${column}` as const))
    .where("m.thread_id", "=", threadId)
    .where("t.owner", "=", owner)
    .where("t.deleted_at", "is", null)
    .orderBy("m.created_at")
    .orderBy("m.role", "desc")
    .limit(300)
    .execute();
  // `role`, `mode` and `traversal` are written only by this module, in these shapes.
  return rows as ThreadMessageRow[];
}

/** The Thread's last messages, only when the Thread is the Owner's own. */
export async function threadHistory(
  threadId: string,
  owner: Owner,
  limit = 10,
) {
  const rows = await database()
    .selectFrom("client_manager.messages as m")
    .innerJoin("client_manager.threads as t", "t.id", "m.thread_id")
    .select(["m.role", "m.content"])
    .where("m.thread_id", "=", threadId)
    .where("t.owner", "=", owner)
    .where("t.deleted_at", "is", null)
    .orderBy("m.created_at", "desc")
    .limit(limit)
    .execute();
  return (rows as { role: "user" | "assistant"; content: string }[]).reverse();
}

export async function getThreadMessage(threadId: string, messageId: string) {
  if (!isUuid(messageId)) return null;
  const row = await database()
    .selectFrom("client_manager.messages")
    .select(MESSAGE_COLUMNS)
    .where("thread_id", "=", threadId)
    .where("id", "=", messageId)
    .executeTakeFirst();
  return (row as ThreadMessageRow | undefined) ?? null;
}

/** Moves a proposal from open to decided, once: of two clicks, one wins. */
export async function decideProposal(
  messageId: string,
  proposal: unknown,
): Promise<boolean> {
  const rows = await database()
    .updateTable("client_manager.messages")
    .set({ proposal: json(proposal) })
    .where("id", "=", messageId)
    .where((eb) => sql<boolean>`${eb.ref("proposal")}->>'status' = 'open'`)
    .returning("id")
    .execute();
  return rows.length > 0;
}

export async function setProposal(messageId: string, proposal: unknown) {
  await database()
    .updateTable("client_manager.messages")
    .set({ proposal: json(proposal) })
    .where("id", "=", messageId)
    .execute();
}
