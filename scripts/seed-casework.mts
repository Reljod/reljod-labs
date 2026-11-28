/**
 * Uploads the rendered casework Cabinet to Supabase Storage and records its
 * case files, documents and labels. Idempotent: each case is replaced whole.
 *
 *   node fixtures/casework/render.mjs   # render first
 *   pnpm seed:casework
 *
 * Needs DATABASE_URL (the `casework` tables, reached directly) and
 * SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (Storage only).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "@supabase/supabase-js";
// Node runs this file as is, so the import names the `.ts` file; tsc only checks it.
// @ts-expect-error TS5097: an import ending in .ts needs allowImportingTsExtensions.
import { connect, type Json, jsonb } from "../src/db/connect.ts";

const ROOT = join(import.meta.dirname, "../fixtures/casework");
const OUT = join(ROOT, "out");
const BUCKET = "casework";
const SCENARIO_ORDER = [
  "pension_withdrawal",
  "employer_onboarding",
  "structure_review",
  "screening_review",
];

type ManifestDocument = {
  name: string;
  kind: string;
  label: Record<string, unknown>;
  file: string;
  mediaType: string;
  sourceFormat: string;
  pages: string[];
};
type ManifestCase = {
  slug: string;
  scenario: string;
  title: string;
  summary: string;
  asOf: string;
  expected: unknown;
  documents: ManifestDocument[];
};

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
const databaseUrl = process.env.DATABASE_URL;
if (!url || !key || !databaseUrl)
  throw new Error(
    "Set DATABASE_URL, SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY",
  );
/** Storage only: the `casework` bucket. */
const storage = createClient(url, key, {
  auth: { persistSession: false },
}).storage;
// The app's pool settings (Supavisor, the transaction pooler), one connection.
const db = connect(databaseUrl);

const manifest: { cases: ManifestCase[] } = JSON.parse(
  readFileSync(join(OUT, "manifest.json"), "utf8"),
);
const splits: Record<string, string> = JSON.parse(
  readFileSync(join(ROOT, "splits.json"), "utf8"),
);

const ordered = [...manifest.cases].sort(
  (a, b) =>
    SCENARIO_ORDER.indexOf(a.scenario) - SCENARIO_ORDER.indexOf(b.scenario) ||
    a.slug.localeCompare(b.slug),
);

const contentType = (file: string) =>
  file.endsWith(".pdf")
    ? "application/pdf"
    : file.endsWith(".csv")
      ? "text/csv"
      : "image/jpeg";

/** Storage keys allow a narrow alphabet, so file names are slugged. */
const safe = (file: string) =>
  file
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-");

async function upload(path: string, file: string) {
  const body = readFileSync(file);
  const { error } = await storage
    .from(BUCKET)
    .upload(path, body, { contentType: contentType(file), upsert: true });
  if (error) throw new Error(`${path}: ${error.message}`);
}

async function pool<T>(
  items: T[],
  size: number,
  work: (item: T) => Promise<void>,
) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: size }, async () => {
      for (let item = queue.shift(); item; item = queue.shift())
        await work(item);
    }),
  );
}

let documents = 0;
for (const [position, item] of ordered.entries()) {
  const folder = join(OUT, item.scenario, item.slug);
  const prefix = `cabinet/${item.scenario}/${item.slug}`;

  await db
    .insertInto("casework.case_files")
    .values({
      slug: item.slug,
      scenario: item.scenario,
      title: item.title,
      summary: item.summary,
      as_of: item.asOf,
      expected: jsonb(item.expected as Json),
      split: splits[item.slug] ?? "train",
      position,
    })
    .onConflict((conflict) =>
      conflict.column("slug").doUpdateSet((eb) => ({
        scenario: eb.ref("excluded.scenario"),
        title: eb.ref("excluded.title"),
        summary: eb.ref("excluded.summary"),
        as_of: eb.ref("excluded.as_of"),
        expected: eb.ref("excluded.expected"),
        split: eb.ref("excluded.split"),
        position: eb.ref("excluded.position"),
      })),
    )
    .execute();
  await db
    .deleteFrom("casework.documents")
    .where("case_file_slug", "=", item.slug)
    .execute();

  const files = [
    ...new Set(
      item.documents.flatMap((document) => [document.file, ...document.pages]),
    ),
  ];
  await pool(files, 6, (file) =>
    upload(`${prefix}/${safe(file)}`, join(folder, file)),
  );

  // One statement, as before: a Case file's Documents land together or not at all.
  if (item.documents.length > 0)
    await db
      .insertInto("casework.documents")
      .values(
        item.documents.map((document) => ({
          case_file_slug: item.slug,
          name: document.name,
          media_type: document.mediaType,
          source_format: document.sourceFormat,
          storage_path: `${prefix}/${safe(document.file)}`,
          page_paths: document.pages.map((page) => `${prefix}/${safe(page)}`),
          size_bytes: readFileSync(join(folder, document.file)).byteLength,
          label_kind: document.kind,
          label: jsonb(document.label as Json),
        })),
      )
      .execute();
  documents += item.documents.length;
  console.log(
    `✓ ${item.scenario}/${item.slug} (${item.documents.length}, ${splits[item.slug]})`,
  );
}

// Case files no longer in the manifest.
const existing = await db
  .selectFrom("casework.case_files")
  .select("slug")
  .execute();
const stale = existing
  .map((row) => row.slug)
  .filter((slug) => !manifest.cases.some((item) => item.slug === slug));
if (stale.length > 0)
  await db
    .deleteFrom("casework.case_files")
    .where("slug", "in", stale)
    .execute();

console.log(`${ordered.length} case files, ${documents} documents seeded`);
await db.destroy();
