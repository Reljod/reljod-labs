import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from "kysely";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { jsonb } = await import("./index");

// Compiles only; no database.
const offline = new Kysely<Record<string, never>>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
});

describe("jsonb", () => {
  it.each([
    [{ a: 1, b: [true, null] }, '{"a":1,"b":[true,null]}'],
    [[{ id: 1 }], '[{"id":1}]'],
    [[true, false], "[true,false]"],
    [true, "true"],
    ["text", '"text"'],
    [3, "3"],
    [null, "null"],
  ])("sends %j as JSON text cast through text", (value, text) => {
    const compiled = jsonb(value).compile(offline);
    expect(compiled.sql).toBe("$1::text::jsonb");
    expect(compiled.parameters).toEqual([text]);
  });

  it("sends undefined as SQL null, not the string undefined", () => {
    expect(jsonb(undefined).compile(offline).parameters).toEqual([null]);
  });
});
