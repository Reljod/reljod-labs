import "server-only";
import { getRun, start } from "workflow/api";
import { HookConflictError } from "workflow/errors";
import type { Owner } from "@/features/access/domain/owner";
import { type BankRow, bankToday, type Json, sql } from "../core/client";
import type { Topic } from "../core/ledger";
import type { BankDate } from "../domain/dates";
import { bankDb } from "./database";
import {
  bankClearPayment,
  bankDisburseLoan,
  bankEndOfDay,
  bankGenerateStatement,
  bankGrow,
  bankNotify,
  bankReviewAlert,
} from "./workflows";

/*
 * The transactional outbox, dispatched. A command writes its message in the
 * transaction of its ledger write (`enqueue` in core/ledger.ts). Here the
 * messages are claimed (SKIP LOCKED, so two dispatchers never take the same
 * one) and each starts one Workflow run.
 *
 * Exactly once: the start is keyed on the message id (a start Hook token).
 * If this function dies after `start()` and before it records the run, the
 * message is claimed again a minute later, the second `start()` is refused
 * with the first run's id, and that id is recorded. A committed write always
 * reaches its Workflow; it never reaches it twice.
 */

/** A claimed message: its topic is one of `Topic`, its payload what `enqueue` wrote. */
type Row = Pick<BankRow<"bank.outbox">, "id"> & {
  topic: Topic;
  payload: Record<string, string>;
};

const token = (id: number) => `bank-outbox:${id}`;

async function launch(owner: Owner, row: Row) {
  const message = { owner, outboxId: row.id };
  const options = {
    experimental_hook: {
      token: token(row.id),
      experimental_minRetention: "30d" as const,
    },
  };
  const p = row.payload;
  switch (row.topic) {
    case "payment.clear":
      return start(bankClearPayment, [message, String(p.paymentId)], options);
    case "alert.review":
      return start(bankReviewAlert, [message, String(p.alertId)], options);
    case "loan.disburse":
      return start(bankDisburseLoan, [message, String(p.loanId)], options);
    case "statement.generate":
      return start(
        bankGenerateStatement,
        [
          message,
          String(p.accountId),
          p.periodStart as BankDate,
          p.periodEnd as BankDate,
        ],
        options,
      );
    case "clock.advanced":
      return start(bankEndOfDay, [message, p.through as BankDate], options);
    case "notify":
      return start(bankNotify, [message, String(p.notificationId)], options);
    case "growth.triage":
      return start(bankGrow, [message, String(p.requestId)], options);
  }
}

/**
 * Starts a Workflow for each waiting message of an Owner. Returns how many
 * it started. Safe to call often and from several places at once.
 */
export async function dispatchOutbox(owner: Owner): Promise<number> {
  const db = bankDb();
  // `bank.claim_outbox(p_owner, p_limit) returns setof bank.outbox`: up to 25
  // pending messages, claimed with `for update skip locked`.
  const { rows } = await sql<Row>`
    select id, topic, payload from bank.claim_outbox(${owner}, 25)`.execute(db);
  let started = 0;
  for (const row of rows) {
    try {
      let runId: string;
      try {
        runId = (await launch(owner, row)).runId;
      } catch (error) {
        if (!HookConflictError.is(error)) throw error;
        // Already started by an earlier attempt: record that run.
        runId = error.conflictingRunId ?? "";
      }
      await db
        .updateTable("bank.outbox")
        .set({ status: "dispatched", runId })
        .where("id", "=", row.id)
        .where("status", "=", "pending")
        .execute();
      started += 1;
    } catch (error) {
      console.error("[bank] outbox", row.topic, error);
      await db
        .updateTable("bank.outbox")
        .set((eb) => ({
          lastError:
            error instanceof Error
              ? error.message.slice(0, 300)
              : "start failed",
          status: eb
            .case()
            .when("attempts", ">=", 8)
            .then(sql<string>`'failed'`)
            .else(eb.ref("status"))
            .end(),
        }))
        .where("id", "=", row.id)
        .execute();
    }
  }
  return started;
}

/**
 * Wakes every sleeping run of an Owner, so each looks at the bank again
 * now: called after the clock is fast-forwarded and after a decision a run
 * is waiting for. Best effort: a run that is not woken still wakes itself.
 */
export async function wakeSleepers(owner: Owner): Promise<number> {
  const runs = await bankDb()
    .selectFrom("bank.workflow_runs")
    .select("runId")
    .where("owner", "=", owner)
    .where("status", "in", ["sleeping", "waiting"])
    .where("runId", "is not", null)
    // A Growth run waits on GitHub, not on the bank's clock: waking it only spends API calls.
    .where("kind", "<>", "growth")
    .execute();
  let woken = 0;
  await Promise.all(
    runs.map(async (run) => {
      try {
        const { stoppedCount } = await getRun(run.runId as string).wakeUp();
        woken += stoppedCount;
      } catch {
        // Ended meanwhile, or not sleeping after all.
      }
    }),
  );
  return woken;
}

/**
 * Everything a committed write may have left to do: owe end-of-day for a
 * date that ended by itself (the real clock crossed midnight), then start
 * the waiting Workflows. Call it after a write, and when Operations is read.
 */
export async function kick(
  owner: Owner,
  options: { wake?: boolean } = {},
): Promise<void> {
  try {
    await bankDb()
      .insertInto("bank.outbox")
      .columns(["owner", "topic", "payload"])
      .expression((eb) =>
        eb
          .selectFrom("bank.banks as k")
          .select([
            eb.val(owner).as("owner"),
            sql<string>`'clock.advanced'`.as("topic"),
            sql<Json>`jsonb_build_object('through', (${bankToday(owner)} - 1)::text)`.as(
              "payload",
            ),
          ])
          .where("k.owner", "=", owner)
          .where("k.eodThrough", "<", sql<string>`${bankToday(owner)} - 1`)
          .where((sub) =>
            sub.not(
              sub.exists(
                sub
                  .selectFrom("bank.outbox as o")
                  .select(sql<number>`1`.as("one"))
                  .where("o.owner", "=", owner)
                  .where("o.topic", "=", "clock.advanced")
                  .where("o.status", "in", ["pending", "dispatched"]),
              ),
            ),
          ),
      )
      .execute();
    await dispatchOutbox(owner);
    if (options.wake) await wakeSleepers(owner);
  } catch (error) {
    // The write is committed and its message is in the outbox: it is picked
    // up by the next kick. Never fail the request that committed it.
    console.error("[bank] kick", error);
  }
}
