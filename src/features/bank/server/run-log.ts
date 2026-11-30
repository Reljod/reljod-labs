import "server-only";
import type { Owner } from "@/features/access/domain/owner";
import { type Json, jsonb, sql } from "../core/client";
import { bankDb } from "./database";

/**
 * The bank's own record of its Workflow runs (`bank.workflow_runs`), which
 * Operations shows live: what each run is for, the steps it has taken and
 * what it is sleeping until. Called only from Workflow steps.
 */

/** Opens (or finds) the record of the run that handles one outbox message. */
export async function openRun(input: {
  owner: Owner;
  outboxId: number;
  kind: string;
  subject: string;
  runId: string;
}): Promise<string> {
  const row = await bankDb()
    .insertInto("bank.workflow_runs")
    .values({
      owner: input.owner,
      outboxId: input.outboxId,
      kind: input.kind,
      subject: input.subject.slice(0, 120),
      runId: input.runId,
    })
    .onConflict((oc) =>
      oc
        .column("outboxId")
        .doUpdateSet((eb) => ({ runId: eb.ref("excluded.runId") })),
    )
    .returning("id")
    .executeTakeFirst();
  if (!row) throw new Error("The run was not recorded");
  return row.id;
}

/** Adds a line to a run's trail, and says what it is doing now. */
export async function noteRun(input: {
  owner: Owner;
  id: string;
  step: string;
  note: string;
  status?: "running" | "sleeping" | "waiting";
  wakeAt?: string | null;
}): Promise<void> {
  const line = {
    name: input.step,
    at: new Date().toISOString(),
    note: input.note.slice(0, 240),
  };
  await bankDb()
    .updateTable("bank.workflow_runs")
    .set((eb) => ({
      // The trail keeps its newest 60 lines.
      steps: sql<Json>`(case when jsonb_array_length(${eb.ref("steps")}) >= 60 then ${eb.ref("steps")} - 0 else ${eb.ref("steps")} end) || ${jsonb(line)}`,
      status: input.status ?? "running",
      wakeAt: input.wakeAt ?? null,
    }))
    .where("owner", "=", input.owner)
    .where("id", "=", input.id)
    .where("status", "in", ["running", "sleeping", "waiting"])
    .execute();
}

/** Ends a run's record and its outbox message together. */
export async function closeRun(input: {
  owner: Owner;
  id: string;
  outboxId: number;
  status: "completed" | "failed";
  detail: string;
}): Promise<void> {
  await bankDb()
    .transaction()
    .execute(async (tx) => {
      await tx
        .updateTable("bank.workflow_runs")
        .set({
          status: input.status,
          detail: input.detail.slice(0, 300),
          wakeAt: null,
          endedAt: sql<string>`now()`,
        })
        .where("owner", "=", input.owner)
        .where("id", "=", input.id)
        .execute();
      await tx
        .updateTable("bank.outbox")
        .set({
          status: input.status === "completed" ? "done" : "failed",
          lastError:
            input.status === "failed" ? input.detail.slice(0, 300) : null,
          finishedAt: sql<string>`now()`,
        })
        .where("owner", "=", input.owner)
        .where("id", "=", input.outboxId)
        .execute();
    });
}
