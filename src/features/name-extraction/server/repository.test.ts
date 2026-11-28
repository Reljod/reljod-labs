import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

/**
 * A stand-in for the typed client: compiles each query as the real one does
 * (its text with `$n` placeholders and its parameters), records it, and
 * answers the next canned result.
 */
const fake = await vi.hoisted(async () =>
  (await import("@/db/testing")).recordingDatabase(),
);

vi.mock("@/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db")>()),
  database: () => fake.db,
}));

const repo = await import("./repository");

const RUN_ID = "0b6f6f3e-7c4a-4c1e-9f61-2b1a7d0c9e11";
const last = () => {
  const query = fake.queries[fake.queries.length - 1];
  return { text: query?.sql ?? "", values: query?.parameters ?? [] };
};

beforeEach(() => {
  fake.queries.length = 0;
  fake.replies.length = 0;
});

describe("a Run patch", () => {
  it("drops keys outside the allowlist, so no other column reaches the SQL", async () => {
    await repo.updateRun(RUN_ID, {
      status: "running",
      owner: "host:someone-else",
    } as never);
    expect(last().text).toBe(
      'update "name_extraction"."runs" set "status" = $1 where "id" = $2',
    );
    expect(last().values).toEqual(["running", RUN_ID]);
  });

  it("ends only a Run still going and says whether this call ended it", async () => {
    fake.replies.push([{ id: RUN_ID }]);
    expect(await repo.endRunIfGoing(RUN_ID, { status: "stopped" })).toBe(true);
    const call = last();
    expect(call.text).toContain(`"status" in ('queued', 'running')`);
    expect(call.text).toContain('returning "id"');

    fake.replies.push([]);
    expect(await repo.endRunIfGoing(RUN_ID, { status: "stopped" })).toBe(false);
  });
});

describe("owner scoping", () => {
  it("scopes a Run and an Upload by id and Owner, and refuses a bad id", async () => {
    expect(await repo.ownedRun("e2e", "not-a-uuid")).toBeNull();
    expect(fake.queries).toHaveLength(0);

    await repo.ownedRun("e2e", RUN_ID);
    expect(last().text).toContain('where "id" = $1 and "owner" = $2');
    // The third is the `limit 1`.
    expect(last().values).toEqual([RUN_ID, "e2e", 1]);

    await repo.ownedUpload("e2e", RUN_ID);
    expect(last().text).toContain('"name_extraction"."uploads"');
    expect(last().text).toContain('where "id" = $1 and "owner" = $2');
    expect(last().values).toEqual([RUN_ID, "e2e", 1]);
  });
});
