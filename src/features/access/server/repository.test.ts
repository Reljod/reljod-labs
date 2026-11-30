import { beforeEach, describe, expect, it, vi } from "vitest";
import { LIMITS } from "../domain/guest-pass";

/* A stand-in for the typed client: it compiles each statement as the real one
   does, records it, and answers in turn (rows, or an error it throws). */
const fake = await vi.hoisted(async () =>
  (await import("@/db/testing")).recordingDatabase(),
);
vi.mock("server-only", () => ({}));
vi.mock("./supabase", () => ({ supabase: vi.fn() }));
vi.mock("@/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db")>()),
  database: () => fake.db,
}));

const { flat } = await import("@/db/testing");
const {
  takeAttempt,
  settleAttempt,
  endGuestSession,
  codeLooksGood,
  replaceGuestCode,
} = await import("./repository");

/** The statements so far, whitespace collapsed. */
const queries = () =>
  fake.queries.map((query) => ({
    text: flat(query.sql),
    values: query.parameters,
  }));

function pgError(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

beforeEach(() => {
  fake.queries.length = 0;
  fake.replies.length = 0;
});

describe("takeAttempt", () => {
  it("asks the database to count and insert in one step, with the global cap for codes", async () => {
    fake.replies.push([{ id: 41 }]);
    expect(await takeAttempt("v", "code")).toBe(41);
    expect(queries()).toHaveLength(1);
    expect(queries()[0]?.text).toContain("access.take_attempt(");
    expect(queries()[0]?.values).toEqual([
      "v",
      "code",
      LIMITS.attemptWindowMinutes,
      LIMITS.failedAttempts,
      LIMITS.globalFailedCodeAttempts,
    ]);
  });

  it("never puts the Host's sign-in under the global cap", async () => {
    fake.replies.push([{ id: 7 }]);
    await takeAttempt("v", "sign_in");
    expect(queries()[0]?.values.at(-1)).toBeNull();
  });

  it("is refused when the database says so", async () => {
    fake.replies.push([{ id: null }]);
    expect(await takeAttempt("v", "code")).toBeNull();
  });

  it("fails loudly on a database error", async () => {
    fake.replies.push(pgError("XX000", "down"));
    await expect(takeAttempt("v", "code")).rejects.toThrow("down");
  });

  describe("before the migration is applied", () => {
    beforeEach(() => {
      fake.replies.push(pgError("42883", "function does not exist"));
    });

    it("refuses a visitor over the cap", async () => {
      fake.replies.push([{ mine: LIMITS.failedAttempts, everyone: 0 }]);
      expect(await takeAttempt("v", "code")).toBeNull();
    });

    it("refuses a code when everyone together is over the global cap", async () => {
      fake.replies.push([
        { mine: 0, everyone: LIMITS.globalFailedCodeAttempts },
      ]);
      expect(await takeAttempt("v", "code")).toBeNull();
    });

    it("never refuses the Host on the global count", async () => {
      fake.replies.push(
        [{ mine: 0, everyone: LIMITS.globalFailedCodeAttempts }],
        [{ id: 3 }],
      );
      expect(await takeAttempt("v", "sign_in")).toBe(3);
    });

    it("records the try as failed and returns its id", async () => {
      fake.replies.push([{ mine: 0, everyone: 0 }], [{ id: 9 }]);
      expect(await takeAttempt("v", "code")).toBe(9);
      const insert = queries()[2];
      expect(insert?.text).toContain('insert into "access"."attempts"');
      // Recorded as failed: `succeeded` is sent as false.
      expect(insert?.text).toContain('"succeeded"');
      expect(insert?.values).toEqual(["v", "code", false]);
    });
  });
});

describe("settleAttempt", () => {
  it("marks that one try succeeded", async () => {
    await settleAttempt(5);
    expect(queries()[0]?.text).toBe(
      'update "access"."attempts" set "succeeded" = $1 where "id" = $2',
    );
    expect(queries()[0]?.values).toEqual([true, 5]);
  });
});

describe("endGuestSession", () => {
  it("deletes only that user's Guest session", async () => {
    await endGuestSession("u1");
    expect(queries()[0]?.text).toBe(
      'delete from "access"."guest_sessions" where "user_id" = $1',
    );
    expect(queries()[0]?.values).toEqual(["u1"]);
  });
});

describe("replaceGuestCode", () => {
  it("signs out every device on the old code in the same transaction", async () => {
    await replaceGuestCode("p1", "new-hash");
    expect(queries().map((query) => query.text)).toEqual([
      "begin",
      'update "access"."guest_passes" set "code_hash" = $1 where "id" = $2 and "deleted_at" is null',
      'delete from "access"."guest_sessions" where "guest_pass_id" = $1',
      "commit",
    ]);
    expect(queries()[1]?.values).toEqual(["new-hash", "p1"]);
    expect(queries()[2]?.values).toEqual(["p1"]);
  });
});

describe("codeLooksGood", () => {
  const live = {
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    max_devices: 2,
    revoked_at: null,
    deleted_at: null,
    others: 0,
  };

  it("refuses an unknown, revoked, deleted or ended code in one query", async () => {
    for (const pass of [
      undefined,
      { ...live, revoked_at: "2026-11-27T00:00:00+00:00" },
      { ...live, deleted_at: "2026-11-27T00:00:00+00:00" },
      { ...live, expires_at: "2020-01-01T00:00:00+00:00" },
    ]) {
      fake.queries.length = 0;
      fake.replies.push(pass ? [pass] : []);
      expect(await codeLooksGood("h", null)).toBe(false);
      expect(queries()).toHaveLength(1);
    }
  });

  it("counts the other devices on the pass against its cap", async () => {
    fake.replies.push([{ ...live, others: 1 }]);
    expect(await codeLooksGood("h", "u1")).toBe(true);
    expect(queries()).toHaveLength(1);
    expect(queries()[0]?.text).toContain('and "s"."user_id" <> $1');
    expect(queries()[0]?.values).toEqual(["u1", "h"]);

    fake.queries.length = 0;
    fake.replies.push([{ ...live, others: 2 }]);
    expect(await codeLooksGood("h", null)).toBe(false);
    expect(queries()[0]?.text).not.toContain("user_id");
  });
});
