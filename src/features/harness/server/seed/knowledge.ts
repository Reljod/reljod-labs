import "server-only";
import type { Database } from "@/db";
import type { Owner } from "@/features/access/domain/owner";
import { SEED_SOURCES, seedPassages } from "../../domain/knowledge/seed";

/**
 * Seeds a new Workspace's Knowledge base: the seed Sources (`is_seed`) and
 * their Passages (`domain/knowledge/seed.ts`).
 *
 * Called by `ensureWorkspace` inside the transaction that holds the
 * Workspace's row lock, so it is quick and calls no model: Passages go in
 * with no embedding (full-text search already finds them) and
 * the Knowledge service's `backfill` embeds them after the response. Every insert is
 * keyed on `seed_key`, so running it twice, or topping up a Workspace on an
 * older seed, adds only what is missing.
 */
export async function seedKnowledge(tx: Database, owner: Owner): Promise<void> {
  for (const source of SEED_SOURCES) {
    if (!source.text) continue;
    const row = await tx
      .insertInto("harness.sources")
      .values({
        owner,
        title: source.title,
        kind: source.kind,
        bytes: source.text.length,
        is_seed: true,
        status: "ready",
        document_date: source.documentDate,
        seed_key: source.key,
        extracted_text: source.text,
      })
      .onConflict((oc) =>
        oc
          .column("owner")
          .column("seed_key")
          .where("seed_key", "is not", null)
          .doNothing(),
      )
      .returning("id")
      .executeTakeFirst();
    // Already there: its Passages are too.
    if (!row) continue;
    const passages = seedPassages(source);
    if (passages.length === 0) continue;
    await tx
      .insertInto("harness.passages")
      .values(
        passages.map((passage, ordinal) => ({
          source_id: row.id,
          owner,
          ordinal,
          heading: passage.heading,
          body: passage.body,
        })),
      )
      .execute();
  }
}
