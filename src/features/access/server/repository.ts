import "server-only";
import { database, type Row, sql } from "@/db";
import { LIMITS } from "../domain/guest-pass";
import { pgCode, UNDEFINED_FUNCTION } from "./pg-errors";
import { supabase } from "./supabase";

export type AttemptKind = "code" | "sign_in";

const PASS_COLUMNS = [
  "id",
  "label",
  "created_at",
  "expires_at",
  "max_devices",
  "revoked_at",
  "renewed_at",
  "deleted_at",
] as const;

/** A Guest pass as the app sees it: every column but its code's hash and creator. */
export type GuestPassRow = Pick<
  Row<"access.guest_passes">,
  (typeof PASS_COLUMNS)[number]
>;

/** The pass columns, read through the alias `p`. */
const PASS_COLUMNS_OF_P = PASS_COLUMNS.map((column) => `p.${column}` as const);

/** Runs a query, and names what failed when it does. */
async function attempt<T>(what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${what}: ${message}`, { cause: error });
  }
}

/**
 * The Guest pass an anonymous Auth user is on, whatever state it is in. One
 * query (the pass joined through `guest_sessions.guest_pass_id`): the proxy
 * and every demo entry point ask this on every request.
 */
export async function guestPassOf(
  userId: string,
): Promise<GuestPassRow | null> {
  const pass = await attempt("Could not load the Guest pass", () =>
    database()
      .selectFrom("access.guest_sessions as s")
      .innerJoin("access.guest_passes as p", "p.id", "s.guest_pass_id")
      .select(PASS_COLUMNS_OF_P)
      .where("s.user_id", "=", userId)
      .limit(1)
      .executeTakeFirst(),
  );
  return pass ?? null;
}

/**
 * Whether a code would be accepted right now. Only a first look, so that a
 * wrong code never creates an Auth user; `redeem` decides under a lock.
 * Mirrors the checks in `access.redeem_guest_pass`: change them together.
 */
export async function codeLooksGood(codeHash: string, userId: string | null) {
  // One round trip: the pass by its code (unique), with the other devices on it.
  const pass = await attempt("Could not look up the Guest code", () =>
    database()
      .selectFrom("access.guest_passes as p")
      .select((eb) => [
        "p.expires_at",
        "p.max_devices",
        "p.revoked_at",
        "p.deleted_at",
        eb
          .selectFrom("access.guest_sessions as s")
          .select((inner) =>
            inner.cast<number>(inner.fn.countAll(), "integer").as("n"),
          )
          .whereRef("s.guest_pass_id", "=", "p.id")
          .$if(userId !== null, (query) =>
            query.where("s.user_id", "<>", userId as string),
          )
          .$asScalar()
          .$notNull()
          .as("others"),
      ])
      .where("p.code_hash", "=", codeHash)
      .executeTakeFirst(),
  );
  if (
    !pass ||
    pass.deleted_at ||
    pass.revoked_at ||
    Date.parse(pass.expires_at) <= Date.now()
  )
    return false;
  return pass.others < pass.max_devices;
}

/** Binds an Auth user to the pass the code names. Null when it is refused. */
export async function redeem(input: {
  codeHash: string;
  userId: string;
  visitorHash: string;
}) {
  // `access.redeem_guest_pass` returns table(pass_id uuid, pass_label text,
  // pass_expires_at timestamptz).
  const { rows } = await attempt("Could not redeem the Guest code", () =>
    sql<{ pass_id: string; pass_expires_at: string }>`
      select pass_id, pass_expires_at from access.redeem_guest_pass(
        p_code_hash => ${input.codeHash}::text,
        p_user_id => ${input.userId}::uuid,
        p_visitor_hash => ${input.visitorHash}::text
      )`.execute(database()),
  );
  const row = rows[0];
  return row ? { passId: row.pass_id, expiresAt: row.pass_expires_at } : null;
}

/** Removes an anonymous Auth user that ended up with no Guest pass. */
export async function deleteGuest(userId: string) {
  const { error } = await supabase().auth.admin.deleteUser(userId);
  if (error) console.error("[access] could not delete a spent Guest", error);
}

export async function countLivePasses() {
  const row = await attempt("Could not count Guest passes", () =>
    database()
      .selectFrom("access.guest_passes")
      .select((eb) => eb.cast<number>(eb.fn.countAll(), "integer").as("count"))
      .where("revoked_at", "is", null)
      .where("deleted_at", "is", null)
      .where("expires_at", ">", sql<string>`now()`)
      .executeTakeFirst(),
  );
  return row?.count ?? 0;
}

export async function insertGuestPass(input: {
  label: string;
  codeHash: string;
  createdBy: string;
  expiresAt: Date;
  maxDevices: number;
}) {
  const pass = await attempt("Could not create the Guest pass", () =>
    database()
      .insertInto("access.guest_passes")
      .values({
        label: input.label,
        code_hash: input.codeHash,
        created_by: input.createdBy,
        expires_at: input.expiresAt.toISOString(),
        max_devices: input.maxDevices,
      })
      .returning(PASS_COLUMNS)
      .executeTakeFirst(),
  );
  if (!pass) throw new Error("Could not create the Guest pass: no row");
  return pass;
}

/** The newest Guest passes, each with how many browsers redeemed it. */
export async function listGuestPasses() {
  return attempt("Could not list Guest passes", () =>
    database()
      .selectFrom("access.guest_passes as p")
      .select((eb) => [
        ...PASS_COLUMNS_OF_P,
        eb
          .selectFrom("access.guest_sessions as s")
          .select((inner) =>
            inner.cast<number>(inner.fn.countAll(), "integer").as("n"),
          )
          .whereRef("s.guest_pass_id", "=", "p.id")
          .$asScalar()
          .$notNull()
          .as("devices"),
      ])
      .orderBy("p.created_at", "desc")
      .limit(100)
      .execute(),
  );
}

export async function revokeGuestPass(id: string) {
  await attempt("Could not revoke the Guest pass", () =>
    database()
      .updateTable("access.guest_passes")
      .set({ revoked_at: sql<string>`now()` })
      .where("id", "=", id)
      .where("revoked_at", "is", null)
      .execute(),
  );
}

/** The pass, if it is one of the Host's to manage. */
export async function guestPassById(id: string): Promise<GuestPassRow | null> {
  const pass = await attempt("Could not load the Guest pass", () =>
    database()
      .selectFrom("access.guest_passes")
      .select(PASS_COLUMNS)
      .where("id", "=", id)
      .executeTakeFirst(),
  );
  return pass ?? null;
}

/**
 * Moves a pass's end and lifts a revoke, so an ended pass works again. Its
 * Guests' data was kept under the pass, so it is all still there.
 */
export async function extendGuestPass(id: string, expiresAt: Date, now: Date) {
  await attempt("Could not extend the Guest pass", () =>
    database()
      .updateTable("access.guest_passes")
      .set({
        expires_at: expiresAt.toISOString(),
        renewed_at: now.toISOString(),
        revoked_at: null,
      })
      .where("id", "=", id)
      .where("deleted_at", "is", null)
      .execute(),
  );
}

/**
 * Gives a pass a new Guest code. Every device on the old code is signed out
 * (its Guest session ends; the anonymous user is cleaned up by cron), so the
 * pass's devices are free again. The data stays with the pass. Both writes
 * are one transaction: an old device is never left on a pass whose code
 * changed under it.
 */
export async function replaceGuestCode(id: string, codeHash: string) {
  await attempt("Could not replace the Guest code", () =>
    database()
      .transaction()
      .execute(async (trx) => {
        await trx
          .updateTable("access.guest_passes")
          .set({ code_hash: codeHash })
          .where("id", "=", id)
          .where("deleted_at", "is", null)
          .execute();
        await trx
          .deleteFrom("access.guest_sessions")
          .where("guest_pass_id", "=", id)
          .execute();
      }),
  );
}

/** Marks a pass deleted. It and its Guests' data are purged 30 days later. */
export async function markGuestPassDeleted(id: string) {
  await attempt("Could not delete the Guest pass", () =>
    database()
      .updateTable("access.guest_passes")
      .set({ deleted_at: sql<string>`now()` })
      .where("id", "=", id)
      .where("deleted_at", "is", null)
      .execute(),
  );
}

/** Takes a deleted pass back before it is purged, as it was when deleted. */
export async function restoreGuestPass(id: string) {
  await attempt("Could not restore the Guest pass", () =>
    database()
      .updateTable("access.guest_passes")
      .set({ deleted_at: null })
      .where("id", "=", id)
      .execute(),
  );
}

/**
 * Takes one try at the door, or refuses it: null when this visitor has been
 * wrong `LIMITS.failedAttempts` times in the window, or (for Guest codes) when
 * everyone together has been wrong `LIMITS.globalFailedCodeAttempts` times.
 * The count and the insert are one step under a lock (`access.take_attempt`),
 * so a burst cannot slip past the count. The try is recorded as failed; call
 * `settleAttempt` when it succeeds. Host sign-ins carry no global cap, so a
 * flood of wrong Guest codes never locks the Host out.
 */
export async function takeAttempt(
  visitorHash: string,
  kind: AttemptKind,
): Promise<number | null> {
  let rows: { id: number | null }[];
  try {
    // `access.take_attempt` returns bigint (read as a number), null on a refusal.
    ({ rows } = await sql<{ id: number | null }>`
      select access.take_attempt(
        p_visitor_hash => ${visitorHash}::text,
        p_kind => ${kind}::text,
        p_window_minutes => ${LIMITS.attemptWindowMinutes}::integer,
        p_max_failed => ${LIMITS.failedAttempts}::integer,
        p_global_max_failed => ${kind === "code" ? LIMITS.globalFailedCodeAttempts : null}::integer
      ) as id`.execute(database()));
  } catch (error) {
    if (pgCode(error) === UNDEFINED_FUNCTION) {
      // The migration that adds it is not applied yet: count, then insert.
      console.warn(
        "[access] access.take_attempt is missing; counting unlocked",
      );
      if (await tooManyAttempts(visitorHash, kind)) return null;
      return insertFailedAttempt(visitorHash, kind);
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not take the attempt: ${message}`, { cause: error });
  }
  const id = rows[0]?.id;
  return id === null || id === undefined ? null : Number(id);
}

async function insertFailedAttempt(visitorHash: string, kind: AttemptKind) {
  const row = await attempt("Could not record the attempt", () =>
    database()
      .insertInto("access.attempts")
      .values({ visitor_hash: visitorHash, kind, succeeded: false })
      .returning("id")
      .executeTakeFirst(),
  );
  if (!row) throw new Error("Could not record the attempt: no row");
  return Number(row.id);
}

/** The try worked: it no longer counts against anyone. */
export async function settleAttempt(id: number) {
  await attempt("Could not record the attempt", () =>
    database()
      .updateTable("access.attempts")
      .set({ succeeded: true })
      .where("id", "=", id)
      .execute(),
  );
}

/**
 * The try never reached a guess (the door is not set up, or Auth is down),
 * so it is not counted at all.
 */
export async function releaseAttempt(id: number) {
  try {
    await database()
      .deleteFrom("access.attempts")
      .where("id", "=", id)
      .execute();
  } catch (error) {
    console.error("[access] could not release an attempt", error);
  }
}

/** Ends this anonymous user's Guest session, so its device is free again. */
export async function endGuestSession(userId: string) {
  await attempt("Could not end the Guest session", () =>
    database()
      .deleteFrom("access.guest_sessions")
      .where("user_id", "=", userId)
      .execute(),
  );
}

/** The unlocked fallback: whether this visitor (or everyone) was wrong too often. */
async function tooManyAttempts(visitorHash: string, kind: AttemptKind) {
  const since = new Date(
    Date.now() - LIMITS.attemptWindowMinutes * 60_000,
  ).toISOString();
  const counts = await attempt("Could not count attempts", () =>
    database()
      .selectFrom("access.attempts")
      .select((eb) => [
        eb
          .cast<number>(
            eb.fn.countAll().filterWhere("visitor_hash", "=", visitorHash),
            "integer",
          )
          .as("mine"),
        eb.cast<number>(eb.fn.countAll(), "integer").as("everyone"),
      ])
      .where("kind", "=", kind)
      .where("succeeded", "=", false)
      .where("created_at", ">=", since)
      .executeTakeFirst(),
  );
  if ((counts?.mine ?? 0) >= LIMITS.failedAttempts) return true;
  if (kind !== "code") return false;
  return (counts?.everyone ?? 0) >= LIMITS.globalFailedCodeAttempts;
}
