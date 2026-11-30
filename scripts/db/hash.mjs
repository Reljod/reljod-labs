#!/usr/bin/env node
// Rewrites supabase/migrations/atlas.sum after a migration is added or
// written (`pnpm db:hash`), the same file `atlas migrate hash` writes.
// It only ever needs to change for a file that is not merged yet: the check
// refuses edits to merged migrations.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { atlasSum, MIGRATIONS, MIGRATIONS_REL } from "./lib.mjs";

writeFileSync(join(MIGRATIONS, "atlas.sum"), atlasSum());
console.error(`${MIGRATIONS_REL}/atlas.sum updated.`);
