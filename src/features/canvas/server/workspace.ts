import "server-only";
import { database } from "@/db";
import type { Owner } from "@/features/access/domain/owner";
import type { WorkspaceRepository } from "./ports";

const known = new Set<string>();

/** The Owner's Workspace row, which everything they save hangs off. */
export const workspaceRepository: WorkspaceRepository = {
  async ensure(owner: Owner) {
    if (known.has(owner)) return;
    await database()
      .insertInto("canvas.workspaces")
      .values({ owner })
      .onConflict((oc) => oc.column("owner").doNothing())
      .execute();
    // A purged Owner would need the row again; the set only saves a round trip per instance.
    if (known.size > 500) known.clear();
    known.add(owner);
  },
};
